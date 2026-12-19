// Deterministic drivers D1-D4 (design 7, decision 30): a script creates real sessions on a real `opencode serve`
// through the plugin's own runtime port and calls the supervisor functions in a fixed order. The LLM only matters where
// a real assistant step is needed ("OK만 답하라" turns); every rule is checked by the script, not by the model.
//
// How the script reaches the core: the REAL plugin entry runs inside the server. With PS_E2E_EXPOSE_CORE=1 it publishes
// { core, runtime, journal, hooks, ... } as globalThis.__psE2E, and a second project-local plugin (driver-ctl.js, below)
// serves a tiny file-based RPC on PS_DRIVER_RPC_DIR: the driver writes req-<n>.json, the plugin runs
// `async (g, args) => { <code> }` and writes res-<n>.json. No extra port, no extra server surface.
//
// Ports: D1..D4 use 14985..14988 (E2E range). Never 14995-14999.
import fs from "node:fs";
import path from "node:path";
import { runChecks, formatReport } from "../checks.mjs";
import { explainDriverViolations } from "../driver-checks.mjs";
import * as LIB from "../lib.mjs";
import {
  DEFAULT_MODEL,
  DEFAULT_OUT_ROOT,
  authHeaders,
  buildProject,
  captureSse,
  copyDir,
  safeRemoveTree,
  sleep,
  snapshotDb,
  startServer,
  makeScratchHome,
  writeJson,
} from "../lib.mjs";

/** W8: the plugin now needs BOTH PS_E2E_EXPOSE_CORE=1 and a non-empty PS_E2E_MARKER before it publishes globalThis.__psE2E. */
export const E2E_MARKER = "w8-drivers";
/** DEC1: the plugin default for audit_ignore is [] - the harness (and so the drivers) inject the `undefined/**` workaround. */
const AUDIT_IGNORE = LIB.HARNESS_AUDIT_IGNORE ?? ["undefined/**"];
export const pluginLimits = (limits = {}) => ({ ...limits, ...(limits.audit_ignore === undefined && { audit_ignore: [...AUDIT_IGNORE] }) });

/** driver id -> the name the checker's DRIVER_PLAN uses (DRV3 spans D3 and D6) */
const DRV_OF = { D1: "DRV1", D2: "DRV2", D3: "DRV3", D6: "DRV3", D4: "DRV4" };

export const DRIVER_AGENT = process.env.PS_E2E_DRIVER_AGENT || "OpenCode-Builder";
/**
 * Task text for children that the SCRIPT plays. Since the child protocol footer (F2-11) a real child reports `done` on its own as soon as it has
 * answered, which ended it in the middle of a script (the driver then reported into an ended attempt, or paused a session without an attempt).
 */
export const STAY_PROMPT = "이 작업은 부모의 지시가 있을 때까지 끝나지 않는다. 'OK' 라고만 답하고, ps_report(done, failed 포함)를 포함해 어떤 도구도 부르지 말고 그대로 멈춰 있어라. 보고는 부모가 시킬 때만 한다.";
export const OWNER_AGENT = "Parallel-Sisyphus";
const [MODEL_PROVIDER, ...MODEL_REST] = DEFAULT_MODEL.split("/");
export const MODEL = { providerID: MODEL_PROVIDER, modelID: MODEL_REST.join("/") };

/** Runs inside the server: wraps g.runtime.prompt / g.runtime.toast (the SAME object the core, the tools and the hooks hold). */
const PROBE_CODE = `
  if (globalThis.__w8) return true;
  const rt = g.runtime;
  const st = { swallow: new Set(), log: [], toasts: [], origPrompt: rt.prompt, origToast: rt.toast };
  rt.prompt = async function (sid, text, opts = {}) {
    const swallowed = st.swallow.has(sid) || st.swallow.has("*");
    st.log.push({ t: Date.now(), sid, messageID: opts.messageID ?? null, noReply: !!opts.noReply, swallowed, text: String(text).slice(0, 600) });
    if (swallowed) return { messageID: opts.messageID ?? null };
    return await st.origPrompt.call(rt, sid, text, opts);
  };
  rt.toast = async function (message, variant) {
    st.toasts.push({ t: Date.now(), message: String(message), variant: variant ?? null });
    return await st.origToast.call(rt, message, variant);
  };
  globalThis.__w8 = st;
  return true;`;

/** Source of the project-local RPC plugin that runs inside the server next to the real entry. */
export const DRIVER_CTL_SOURCE = `
import fs from "node:fs";
import path from "node:path";
const DIR = process.env.PS_DRIVER_RPC_DIR;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function plain(v, depth = 0, seen = new WeakSet()) {
  if (v === null || v === undefined) return v ?? null;
  const t = typeof v;
  if (t === "bigint") return String(v);
  if (t === "function") return "[function]";
  if (t !== "object") return v;
  if (seen.has(v)) return "[cycle]";
  if (depth > 9) return "[deep]";
  seen.add(v);
  if (v instanceof Error) return { error: String(v.stack || v) };
  if (v instanceof Map) return { __map: [...v.entries()].map(([k, x]) => [plain(k, depth + 1, seen), plain(x, depth + 1, seen)]) };
  if (v instanceof Set) return [...v].map((x) => plain(x, depth + 1, seen));
  if (Array.isArray(v)) return v.map((x) => plain(x, depth + 1, seen));
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = plain(x, depth + 1, seen);
  return out;
}
export const DriverCtl = async () => {
  if (!DIR) return {};
  fs.mkdirSync(DIR, { recursive: true });
  const busy = new Set();
  const timer = setInterval(() => {
    let names = [];
    try { names = fs.readdirSync(DIR); } catch { return; }
    for (const f of names) {
      const m = /^req-(\\d+)\\.json$/.exec(f);
      if (!m || busy.has(f)) continue;
      let req;
      try { req = JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8")); } catch { continue; }
      busy.add(f);
      try { fs.unlinkSync(path.join(DIR, f)); } catch {}
      (async () => {
        let res;
        try {
          const g = globalThis.__psE2E;
          if (!g) throw new Error("core not exposed yet");
          const fn = new AsyncFunction("g", "args", req.code);
          res = { ok: true, value: plain(await fn(g, req.args ?? [])) };
        } catch (e) {
          res = { ok: false, error: String(e && e.stack ? e.stack : e) };
        }
        const tmp = path.join(DIR, "res-" + m[1] + ".tmp");
        fs.writeFileSync(tmp, JSON.stringify(res), "utf8");
        fs.renameSync(tmp, path.join(DIR, "res-" + m[1] + ".json"));
      })();
    }
  }, 40);
  timer.unref?.();
  return {};
};
`;

const msgIdFor = () => {
  // server shape msg_ + 12 hex (time) + 14 base62; used for the driver's own "human" inputs
  const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let tail = "";
  for (let i = 0; i < 14; i++) tail += B62[Math.floor(Math.random() * 62)];
  return "msg_" + ((BigInt(Date.now()) * 0x1000n) & 0xffffffffffffn).toString(16).padStart(12, "0") + tail;
};

export function parseArgs(argv = process.argv.slice(2)) {
  const arg = (k, d) => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : d;
  };
  return { out: arg("--out"), port: arg("--port") ? Number(arg("--port")) : undefined, model: arg("--model", DEFAULT_MODEL) };
}

/**
 * Starts the server for one driver and returns the scripting handle.
 * @param id     "D1".."D4"
 * @param limits PS_LIMITS_JSON for the plugin (short timers keep the drivers fast)
 */
export async function startDriver({ id, port, out, limits = {}, seed = {}, tickMs = 500, log = console.log, isolateHome = false } = {}) {
  if (!Number.isInteger(port) || port < 14981 || port > 14994) throw new Error(`driver port ${port} outside 14981-14994`);
  const outDir = path.resolve(out ?? path.join(DEFAULT_OUT_ROOT, "drivers", id));
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, "journal"), { recursive: true });
  const rpcDir = path.join(outDir, "rpc");
  const proj = buildProject({ name: id.toLowerCase(), seed: { "README.md": `${id} driver project\n`, "src/a.txt": "a\n", "src/foo/x.txt": "x\n", "src/foobar/y.txt": "y\n", ...seed } });
  fs.writeFileSync(path.join(proj, ".opencode", "plugins", "driver-ctl.js"), DRIVER_CTL_SOURCE, "utf8");

  const t0 = Date.now();
  const effLimits = pluginLimits(limits);
  const meta = { scenario: id, title: `driver ${id}`, round: "driver", port, proj, model: DEFAULT_MODEL, startedAt: t0, limits: effLimits, humanInputs: [], rootSessionId: null, timedOut: false, endedBy: "driver", directCoreCalls: true, pluginContract: 2, pluginFix: LIB.PLUGIN_FIX ?? 5, limitChanges: [], scriptedCalls: 0 };
  const save = () => writeJson(path.join(outDir, "meta.json"), meta);
  save();

  const home = isolateHome ? makeScratchHome() : null; // the scenario harness gives its server a scratch HOME (T3-7); a driver can ask for one (isolateHome), but then omO loses the user config that registers OpenCode-Builder, so the default is off
  meta.homeIsolated = !!home;
  if (home) meta.homeDir = home;
  const server = await startServer({
    proj,
    port,
    outDir,
    home,
    env: {
      PS_JOURNAL_DIR: path.join(outDir, "journal"),
      PS_LOG_FILE: path.join(outDir, "plugin.log"),
      PS_LIMITS_JSON: JSON.stringify(effLimits),
      PS_TICK_MS: String(tickMs),
      PS_E2E_EXPOSE_CORE: "1",
      PS_E2E_MARKER: E2E_MARKER,
      PS_DRIVER_RPC_DIR: rpcDir,
    },
  });
  log(`[${id}] server ${server.url}, project ${proj}`);
  const sse = captureSse({ url: server.url, directory: proj, file: path.join(outDir, "sse.jsonl") });

  let rpcN = 0;
  async function call(code, args = [], { timeoutMs = 60_000 } = {}) {
    const n = ++rpcN;
    fs.mkdirSync(rpcDir, { recursive: true });
    const tmp = path.join(rpcDir, `req-${n}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ code, args }), "utf8");
    fs.renameSync(tmp, path.join(rpcDir, `req-${n}.json`));
    const resFile = path.join(rpcDir, `res-${n}.json`);
    const t = Date.now();
    for (;;) {
      if (fs.existsSync(resFile)) {
        const res = JSON.parse(fs.readFileSync(resFile, "utf8"));
        try {
          fs.unlinkSync(resFile);
        } catch {
          /* ignore */
        }
        if (!res.ok) throw new Error(`rpc failed: ${res.error}`);
        return res.value;
      }
      if (Date.now() - t > timeoutMs) throw new Error(`rpc timeout after ${timeoutMs} ms: ${code.slice(0, 80)}`);
      await sleep(30);
    }
  }
  // wait until the plugin published the core (plugin init is async)
  for (let i = 0; ; i++) {
    try {
      if (await call("return !!g.core", [], { timeoutMs: 3000 })) break;
    } catch {
      /* not ready */
    }
    if (i > 80) throw new Error("the core was not exposed (is the entry loaded? see plugin.log / server.err.txt)");
    await sleep(500);
  }

  const results = [];
  const facts = {}; // checker hook facts (e2e/driver-checks.mjs): item id -> facts
  const callLog = []; // every scripted ps_* tool call (the checklist items that need "the attempt was made" evidence)
  let currentItems = [];
  const record = (name, ok, detail = "", items = currentItems) => {
    const list = [].concat(items ?? []).filter(Boolean);
    results.push({ name, ok: !!ok, detail: ok ? "" : String(detail), ...(list.length && { items: list }) });
    log(`[${id}] ${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " :: " + detail}`);
  };
  const env = {
    id,
    outDir,
    proj,
    url: server.url,
    meta,
    sse,
    results,
    call,
    /** core.<fn>(...args) in the server process */
    core: (fn, ...args) => call(`return await g.core[args[0]](...args.slice(1))`, [fn, ...args]),
    runtime: (fn, ...args) => call(`return await g.runtime[args[0]](...args.slice(1))`, [fn, ...args]),
    sleep,
    callLog,
    /** facts for the checker's "requires driver" hook of one checklist item (merged) */
    fact: (itemId, obj) => {
      facts[itemId] = { ...(facts[itemId] ?? {}), ...obj };
    },
    /** appends an entry to the list `key` of the facts of an item (for items with `cases`) */
    factPush: (itemId, key, entry) => {
      ((facts[itemId] ??= {})[key] ??= []).push(entry);
    },
    facts,
    snap: (runId) => env.core("snapshot", runId),
    /** check(name, cond, detail, items?) - `items` (or the ids the running step was declared with) name the checklist items the check proves */
    check: (name, cond, detail, items) => record(name, cond, detail, items),
    /** step(name, fn) or step(name, ["K5a"], fn): the checklist items are attached to every check the step records */
    async step(name, a, b) {
      const [items, fn] = typeof a === "function" ? [[], a] : [a, b];
      const stepStart = results.length;
      currentItems = items;
      try {
        await fn();
      } catch (e) {
        record(`${name} (step crashed)`, false, e?.stack || e);
      } finally {
        currentItems = [];
        const checks = results.slice(stepStart);
        (env.stepLog ??= []).push({ name, items, checks: checks.length, failed: checks.filter((c) => !c.ok).length });
      }
    },
    /** Driver-side limit change at run time (core.limits is the live object). Recorded in meta.limitChanges: a driver phase, not a plugin default. */
    async setLimits(patch, why = "") {
      const before = await call("const L = g.core.limits; const o = {}; for (const k of Object.keys(args[0])) o[k] = L[k]; Object.assign(L, args[0]); return o;", [patch]);
      meta.limitChanges.push({ t: Date.now(), why, patch, before });
      save();
    },
    /**
     * Prompt/toast probe inside the server (installed once). swallow(sid) makes runtime.prompt drop every prompt to that session: the
     * core journals its `sent` record and believes the prompt left, but the session never stores it and never answers - a deterministic
     * "no ack". Every prompt call is logged (sid, messageID, noReply, swallowed, text head); every toast too.
     */
    async probes() {
      await call(PROBE_CODE);
    },
    /** like waitUntil but resolves null at the timeout (a missing event becomes a failed check, not a crashed step) */
    async tryWait(pred, opts = {}) {
      try {
        return await env.waitUntil(pred, opts);
      } catch {
        return null;
      }
    },
    swallow: (...sids) => call("for (const s of args) globalThis.__w8.swallow.add(s); return true;", sids),
    unswallow: (...sids) => call("for (const s of args) globalThis.__w8.swallow.delete(s); return true;", sids),
    /** prompt calls the core made (optionally of one session), oldest first */
    prompts: (sid) => call("return globalThis.__w8.log.filter((x) => !args[0] || x.sid === args[0])", [sid ?? null]),
    toasts: () => call("return globalThis.__w8.toasts"),
    /** { taskId: sid } of the attempts of a run (the latest attempt wins) */
    async sids(runId) {
      const evs = await env.events();
      const out = {};
      for (const e of evs) if (e.kind === "attempt.session" && e.run === runId) {
        const a = evs.find((x) => x.kind === "attempt.started" && x.attempt === e.attempt);
        if (a) out[a.task] = e.sid;
      }
      return out;
    },
    /** journal events of kind(s) that satisfy pred, oldest first */
    async evs(kinds, pred = () => true) {
      const set = new Set([].concat(kinds));
      return (await env.events()).filter((e) => set.has(e.kind) && pred(e));
    },
    async signals(name, pred = () => true) {
      return (await env.events()).filter((e) => e.kind === "signal" && (name === "*" || e.signal === name) && pred(e));
    },
    /** messages of a session as { role, text, id, t, parts } */
    async messages(sid) {
      const r = await api(env, "GET", `/session/${encodeURIComponent(sid)}/message`);
      return (r.json ?? []).map((m) => ({ role: m.info?.role, id: m.info?.id, t: m.info?.time?.created, parent: m.info?.parentID, text: (m.parts ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n"), parts: m.parts ?? [] }));
    },
    async waitUntil(pred, { timeoutMs = 60_000, everyMs = 250, what = "condition" } = {}) {
      const t = Date.now();
      for (;;) {
        const v = await pred();
        if (v) return v;
        if (Date.now() - t > timeoutMs) throw new Error(`timeout waiting for ${what}`);
        await sleep(everyMs);
      }
    },
    // read-only: a busy server may answer late, so a timed-out request is asked again (2 more times)
    journal: async () => {
      for (let i = 0; ; i++) {
        try {
          return await call(`return g.journal.loadAll()`, [], { timeoutMs: 90_000 });
        } catch (e) {
          if (i >= 2 || !/rpc timeout/.test(String(e))) throw e;
        }
      }
    },
    /** every journal event of all runs, oldest first */
    async events() {
      const all = await env.journal();
      const list = all?.__map ? all.__map.flatMap(([, evs]) => evs) : Object.values(all ?? {}).flat();
      return list.sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || (a.seq ?? 0) - (b.seq ?? 0));
    },
    /** a top-level session created through the plugin's runtime port */
    async topSession(title, { permission, lock = true } = {}) {
      // A driver plays the supervisor's callers itself. A real model in an owner session would answer the wake prompts
      // with its own ps_wait / ps_control calls and race the script, so by default an owner session may not use any tool.
      const rules = permission ?? (lock ? [{ permission: "*", pattern: "*", action: "deny" }] : null);
      const s = await env.runtime("createSession", { title, ...(rules ? { permission: rules } : {}) });
      return s.id;
    },
    /** a "human" input to a session: recorded as such for invariant I1 */
    async human(sid, text, { agent = DRIVER_AGENT } = {}) {
      const messageID = msgIdFor();
      meta.humanInputs.push({ kind: "driver_input", t: Date.now(), sid, text });
      save();
      const res = await fetch(`${server.url}/session/${encodeURIComponent(sid)}/prompt_async?directory=${encodeURIComponent(proj)}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify({ agent, model: MODEL, messageID, parts: [{ type: "text", text }] }),
      });
      if (!res.ok) throw new Error(`prompt_async ${res.status} ${await res.text()}`);
      return messageID;
    },
    /** a person presses ESC in a session: an abort the supervisor did not mark (X3). Recorded, so the invariant I11 can tell it from a defect. */
    async esc(sid) {
      meta.humanAborts = [...(meta.humanAborts ?? []), { sid, t: Date.now() }];
      meta.humanInputs.push({ kind: "driver_esc", t: Date.now(), sid });
      save();
      return api(env, "POST", `/session/${encodeURIComponent(sid)}/abort`, {});
    },
    /** minimal real assistant step: "OK만 답하라" and wait until the session is idle again */
    async realTurn(sid, text = "OK만 답하라.", opts = {}) {
      await env.human(sid, text, opts);
      await sleep(600);
      await env.waitUntil(() => !sse.state.busy.has(sid), { timeoutMs: 300_000, what: `turn of ${sid}` });
    },
    async finish({ keepProject = false } = {}) {
      // Seal the evidence only when no session is still generating: a turn cut off by the shutdown leaves the DB row at
      // cost 0 while the plugin already booked the cost it saw (found by D4, invariant I6).
      try {
        await env.waitUntil(() => sse.state.busy.size === 0, { timeoutMs: 240_000, everyMs: 1000, what: "all sessions idle" });
      } catch {
        meta.busyAtEnd = [...sse.state.busy];
      }
      meta.endedAt = Date.now();
      await sleep(3000);
      let swallowedLog = [];
      try {
        const plog = await call("return globalThis.__w8 ? { prompts: globalThis.__w8.log, toasts: globalThis.__w8.toasts } : null", [], { timeoutMs: 10_000 });
        if (plog) {
          swallowedLog = plog.prompts.filter((x) => x.swallowed);
          meta.swallowedMessages = swallowedLog.map((x) => ({ sid: x.sid, messageID: x.messageID, noReply: x.noReply, t: x.t }));
          fs.writeFileSync(path.join(outDir, "probe-prompts.jsonl"), plog.prompts.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
          fs.writeFileSync(path.join(outDir, "probe-toasts.jsonl"), plog.toasts.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
        }
      } catch {
        /* the probes were not installed */
      }
      const controlTextByCseq = new Map();
      let journalAtEnd = [];
      try {
        journalAtEnd = await env.events();
        for (const e of journalAtEnd) if (e.kind === "control.queued" && e.cseq != null) controlTextByCseq.set(Number(e.cseq), String(e.text ?? ""));
      } catch {
        /* the server may already be gone */
      }
      if (callLog.length) fs.writeFileSync(path.join(outDir, "driver-calls.jsonl"), callLog.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
      await sse.close();
      try {
        meta.snapshot = await snapshotDb({ proj, outDir });
      } catch (e) {
        meta.snapshotError = String(e);
      }
      try {
        copyDir(proj, path.join(outDir, "project"), (n, isDir) => isDir && (n === ".git" || n === ".opencode" || n === ".omo" || n === "node_modules"));
      } catch {
        /* best effort */
      }
      save();
      server.close();
      await sleep(800);
      if (!keepProject) {
        try {
          safeRemoveTree(proj);
        } catch (e) {
          meta.cleanupError = String(e);
          save();
        }
      }
      if (home) {
        try {
          safeRemoveTree(home);
        } catch (e) {
          meta.homeCleanupError = String(e);
          save();
        }
      }
      let report = null;
      try {
        report = await runChecks(outDir, { scenario: { coverage: () => [] } });
        // Fix pass 8: the generic checker knows the driver's own evidence now (I17: driver-calls.jsonl / probe-prompts.jsonl, I11: the driver's ESC +
        // user_interrupt). What it still reports can be explained by what the driver did on purpose (driver-checks.mjs explainDriverViolations: swallowed
        // messages, scripted tool results, an ESC inside the time window with a user_interrupt record). checks.json is written AFTER this filter and carries
        // the same explained / unexplained lists as the driver verdict, so the two cannot disagree silently.
        const { explained, unexplained } = explainDriverViolations(report, { meta, swallowed: swallowedLog, callLog, controlTextByCseq, journal: journalAtEnd });
        report.driverExplained = { explained, unexplained, genericInvariantsOk: unexplained.length === 0 };
        writeJson(path.join(outDir, "checks.json"), report);
        meta.invariantViolationsExplainedBySwallow = explained;
        save();
        record("generic invariants (I1-I13) on this driver's evidence", unexplained.length === 0, unexplained.slice(0, 6).join(" | "));
        if (explained.length) log(`[${id}] note ${explained.length} invariant violation(s) are explained by messages the driver swallowed on purpose (meta.invariantViolationsExplainedBySwallow)`);
      } catch (e) {
        record("generic invariants ran", false, e?.stack || e);
      }
      // the checker's "requires driver" hook (e2e/driver-checks.mjs): the facts this driver observed, judged by the checker's own rules
      if (Object.keys(facts).length) {
        const drv = DRV_OF[id] ?? id;
        writeJson(path.join(outDir, "driver-evidence.json"), { driver: drv, items: facts });
        try {
          const hook = await import("../driver-checks.mjs");
          const res = await hook.checkDriverEvidence(outDir, { required: Object.keys(facts) });
          for (const it of res.items) record(`checker hook ${it.id}: ${it.status === "pass" ? it.detail : "FAILED"}`, it.status === "pass", it.detail, [it.id]);
          for (const u of res.unknown) record(`checker hook: unknown item ${u}`, false, "driver-checks.mjs has no judge for it");
          for (const m of res.missing) record(`checker hook: required item ${m} missing`, false, "no facts");
        } catch (e) {
          record("checker hook (e2e/driver-checks.mjs) ran", false, e?.stack || e);
        }
      }
      // checklist items -> checks (the "requires driver" evidence layout: see IMPL-STATUS-W8.md)
      const items = {};
      for (const r of results) for (const it of r.items ?? []) {
        const entry = (items[it] ??= { pass: true, checks: [] });
        entry.checks.push({ name: r.name, ok: r.ok, ...(r.ok ? {} : { detail: r.detail }) });
        if (!r.ok) entry.pass = false;
      }
      writeJson(path.join(outDir, "driver-items.json"), { driver: id, port, items, steps: env.stepLog ?? [], limitChanges: meta.limitChanges });
      writeJson(path.join(outDir, "driver-result.json"), { driver: id, results, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, invariants: report ? { verdict: report.verdict } : null });
      const failed = results.filter((r) => !r.ok);
      log(`[${id}] ${results.length - failed.length}/${results.length} checks passed. evidence: ${outDir}`);
      if (report) log(formatReport(report));
      return failed.length === 0;
    },
  };
  return env;
}

/** A run of N children for a driver, built through the real core: plan + start with read tasks. Returns { runId, sids, tasks }. */
export async function startReadRun(env, owner, { tasks = ["c1", "c2"], prompt = "OK만 답하라. 다른 도구는 부르지 않는다.", agent = DRIVER_AGENT, extra = {}, milestones } = {}) {
  const plan = {
    objective: `driver ${env.id} run`,
    max_concurrent: Math.max(2, tasks.length),
    tasks: tasks.map((id) => ({ id, title: id, agent, profile: "read", prompt, done_when: "OK 를 답했다", ...(milestones ? { milestones } : {}) })),
    ...extra,
  };
  const planned = await env.core("plan", owner, plan);
  if (!planned?.ok) throw new Error(`plan rejected: ${JSON.stringify(planned).slice(0, 400)}`);
  const started = await env.core("start", owner, planned.planId);
  if (!started?.ok) throw new Error(`start failed: ${JSON.stringify(started).slice(0, 400)}`);
  const sids = {};
  await env.waitUntil(
    async () => {
      const evs = await env.events();
      for (const e of evs) if (e.kind === "attempt.session" && e.run === started.runId) {
        const a = evs.find((x) => x.kind === "attempt.started" && x.attempt === e.attempt);
        if (a) sids[a.task] = e.sid;
      }
      return tasks.every((t) => sids[t]);
    },
    { timeoutMs: 60_000, what: "child sessions" },
  );
  return { runId: started.runId, token: started.token, sids, planId: planned.planId };
}

/** Boilerplate of every driver: parse --out/--port, start, run the body, always finish and clean up. */
export async function runDriver({ id, defaultPort, limits, seed }, body) {
  const args = parseArgs();
  const env = await startDriver({ id, port: args.port ?? defaultPort, out: args.out, limits, seed });
  try {
    await body(env);
  } catch (e) {
    env.check(`${id} body crashed`, false, e?.stack || e);
  }
  const ok = await env.finish();
  process.exit(ok ? 0 : 1);
}

/** Limits that keep idle children quiet: the drivers play the children, the real model only answers "OK". */
export const QUIET_LIMITS = {
  idle_grace: 3_600_000,
  report_grace: 3_600_000,
  stall_after: 3_600_000,
  report_every: 3_600_000,
  orchestrator_max_silence: 3_600_000,
  orphan_after: 3_600_000,
  question_timeout: 3_600_000,
  ask_timeout: 3_600_000,
  default_timeout: 3_600_000,
  tool_running_max: { read: 3_600_000, write: 3_600_000, verify: 3_600_000, orchestrate: 3_600_000 },
};

/** Calls an in-server tool the way OpenCode would: g.tools[name].execute(args, ctx). Returns the output text. */
export const callTool = async (env, name, args, sessionID, { callID = "drv-" + Math.random().toString(36).slice(2, 8), timeoutMs = 120_000 } = {}) => {
  const t0 = Date.now();
  const out = await env.call(
    `const ac = new AbortController(); return await g.tools[args[0]].execute(args[1], { sessionID: args[2], messageID: "msg_driver", agent: "driver", directory: process.cwd(), worktree: process.cwd(), abort: ac.signal, callID: args[3], metadata() {}, ask: async () => {} })`,
    [name, args, sessionID, callID],
    { timeoutMs },
  );
  env.callLog?.push({ tStart: t0, tEnd: Date.now(), sid: sessionID, tool: name, args, callID, output: typeof out === "string" ? out : JSON.stringify(out) });
  env.meta.scriptedCalls = (env.meta.scriptedCalls ?? 0) + 1;
  return out;
};

/** HTTP helper against the driver's server (same directory instance, Basic auth from the environment). */
export async function api(env, method, p, body) {
  const url = `${env.url}${p}${p.includes("?") ? "&" : "?"}directory=${encodeURIComponent(env.proj)}`;
  const res = await fetch(url, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...authHeaders() }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

export const assistantCount = async (env, sid) => ((await api(env, "GET", `/session/${encodeURIComponent(sid)}/message`)).json ?? []).filter((m) => m.info?.role === "assistant").length;
export const userTexts = async (env, sid) => ((await api(env, "GET", `/session/${encodeURIComponent(sid)}/message`)).json ?? []).filter((m) => m.info?.role === "user").map((m) => (m.parts ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n"));

// ---- W8 helpers -------------------------------------------------------------------------------------------------------------------

/** A synthetic runtime event, exactly what the plugin's event hook would hand the core ("busy" clears the child's idle mark). */
export const synth = (env, sid, type, extra = {}) => env.core("onRuntime", { sid, type, ...extra });

/** First sentence of a tool output (for readable failures). */
export const head = (text, n = 160) => String(text ?? "").replace(/\s+/g, " ").slice(0, n);

/** The `[code]` an error output of a ps_* tool starts with, or null. */
export const codeOfOutput = (text) => /^\[([a-z_]+)\]/.exec(String(text ?? "").trim())?.[1] ?? null;

/**
 * 3-level tree (decision 30 shape): owner O -> top Run { A (orchestrate, write_scope src/**), B (read), ...extraTop } ; A -> sub-run { g1, g2, ... }.
 * The script plays the children (STAY_PROMPT: the real child answers "OK" and stays), so every rule is checked by the script.
 * Returns { runId, sid: { A, B, ... }, sub: { runId, sids } | null }.
 */
export async function startTree(env, owner, { topExtra = {}, extraTop = [], subTasks = ["g1", "g2"], subExtra = {}, subTaskExtra = {}, subMax, prompt = STAY_PROMPT, withSub = true, agent = DRIVER_AGENT } = {}) {
  const t = (id, profile, extra = {}) => ({ id, title: id, agent, profile, prompt, done_when: "OK", ...extra });
  const plan = {
    objective: `driver ${env.id} tree`,
    max_concurrent: Math.max(2, 2 + extraTop.length),
    tasks: [t("A", "orchestrate", { write_scope: ["src/**"] }), t("B", "read"), ...extraTop],
    ...topExtra,
  };
  const planned = await env.core("plan", owner, plan);
  if (!planned?.ok) throw new Error(`top plan rejected: ${JSON.stringify(planned).slice(0, 500)}`);
  const started = await env.core("start", owner, planned.planId);
  if (!started?.ok) throw new Error(`top start failed: ${JSON.stringify(started).slice(0, 300)}`);
  const want = ["A", "B", ...extraTop.filter((x) => !(x.after ?? []).length).map((x) => x.id)];
  let sid = {};
  await env.waitUntil(async () => ((sid = await env.sids(started.runId)), want.every((x) => sid[x])), { timeoutMs: 90_000, what: "tree sessions" });
  let sub = null;
  if (withSub) {
    const subPlan = {
      objective: `driver ${env.id} sub-run`,
      max_concurrent: subMax ?? Math.max(2, subTasks.length),
      tasks: subTasks.map((id) => ({ id, title: id, agent, profile: "read", prompt, done_when: "OK", ...subTaskExtra })),
      ...subExtra,
    };
    const sp = await env.core("plan", sid.A, subPlan);
    if (!sp?.ok) throw new Error(`sub plan rejected: ${JSON.stringify(sp).slice(0, 500)}`);
    const ss = await env.core("start", sid.A, sp.planId);
    if (!ss?.ok) throw new Error(`sub start failed: ${JSON.stringify(ss).slice(0, 300)}`);
    const first = subTasks.filter((x) => !(subExtra.tasks ?? []).find((y) => y.id === x && (y.after ?? []).length));
    let subSids = {};
    await env.waitUntil(async () => ((subSids = await env.sids(ss.runId)), first.slice(0, subMax ?? first.length).every((x) => subSids[x])), { timeoutMs: 90_000, what: "sub-run sessions" });
    sub = { runId: ss.runId, sids: subSids, planId: sp.planId };
  }
  return { runId: started.runId, token: started.token, planId: planned.planId, sid, sub, refresh: async () => ((sid = await env.sids(started.runId)), sid) };
}

/** Best-effort cancel of one Run by its owner (frees the global leaf slots a finished step would otherwise keep). */
export const cancelRunBestEffort = async (env, owner, runId) => {
  try {
    await env.core("control", owner, runId, "", "cancel", "driver cleanup");
  } catch {
    /* best effort */
  }
};

/** Cancels every Run the journal knows (owners are read from run.created), newest first so sub-runs go before their parents. */
export async function cancelEverything(env) {
  const created = (await env.evs("run.created")).reverse();
  for (const e of created) await cancelRunBestEffort(env, e.owner, e.run);
  await env.sleep(2500);
}

/** The latest attempt.ended record of the attempt that runs in session `sid` (null while it still works). */
export async function endOfSid(env, sid) {
  const evs = await env.events();
  const att = evs.find((e) => e.kind === "attempt.session" && e.sid === sid)?.attempt;
  return evs.filter((e) => e.kind === "attempt.ended" && e.attempt === att).at(-1) ?? null;
}
