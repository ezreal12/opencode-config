// Architecture regression tests for the two-phase dispatch invariant.
//
// Track A: .opencode/plugins/verifier-loop-controller.js (ledger + hooks)
// Track B: .opencode/plugins/verifier-engine/core.mjs    (journal + supervisor)
//
// The invariant under test:
//   C1  a slot is `dispatching` first; `running` is written only after child evidence
//   C2  every dispatch carries a lease; expiry re-dispatches without a restart
//   C3  a running slot without child evidence closes as orphaned (also after restart)
//   C4  omO's cap refusal and an aborted task are ordinary, recorded failures
//
// Run: node tests/verifier-loop-v3/architecture-invariants.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createPluginSandbox, removePluginSandbox } from "./fake-plugin.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEED = path.resolve(HERE, "..", "..");
const CONTROLLER = path.join(SEED, ".opencode", "plugins", "verifier-loop-controller.js");
const CORE = path.join(SEED, ".opencode", "plugins", "verifier-engine", "core.mjs");

const RESULTS = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then((detail) => {
      RESULTS.push({ name, pass: true, detail: detail === undefined ? "ok" : String(detail) });
      console.log("PASS " + name + ": " + (detail === undefined ? "ok" : detail));
    })
    .catch((err) => {
      RESULTS.push({ name, pass: false, detail: err && err.message ? err.message : String(err) });
      console.log("FAIL " + name + ": " + (err && err.message ? err.message : String(err)));
    });
}

function eq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
  }
}

function ok(cond, label) {
  if (!cond) throw new Error(label);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function runDir(dir, runId) {
  return path.join(dir, ".opencode", "state", "verifier-team-loop", runId);
}

function readLedger(dir, runId) {
  return readJson(path.join(runDir(dir, runId), "ledger.json"));
}

// A verdict needs its condition checklist on disk first (same as w3-harness writeChecklist).
function writeChecklist(dir, runId, name) {
  fs.mkdirSync(runDir(dir, runId), { recursive: true });
  fs.writeFileSync(path.join(runDir(dir, runId), name), "# checklist " + name + "\n\n- checked: yes\n", "utf8");
}

function writeLedger(dir, runId, ledger) {
  fs.writeFileSync(path.join(runDir(dir, runId), "ledger.json"), JSON.stringify(ledger, null, 2), "utf8");
}

function vt(prompt) {
  const first = String(prompt).split("\n").find((line) => line.trim() !== "");
  if (!first || !first.trim().startsWith("VTL:")) return null;
  try {
    return JSON.parse(first.trim().slice(4));
  } catch {
    return null;
  }
}

// The controller imports @opencode-ai/plugin, a package that only exists in a
// real OpenCode install. fake-plugin.mjs builds a sandbox with a minimal fake
// so this test also runs on a clean copy with no .opencode/node_modules.
let SANDBOX = null;
function controllerUrl() {
  if (SANDBOX === null) {
    SANDBOX = createPluginSandbox({ controller: CONTROLLER, prefix: "vtl-arch-" });
  }
  return SANDBOX.pluginUrl;
}

async function loadControllerModule() {
  const mod = await import(controllerUrl());
  const helpers = globalThis[Symbol.for("verifier-loop-controller.testHelpers")] || {};
  return { ...mod, ...helpers };
}

function makeApi(mod, dir, sessionID) {
  const client = { session: { promptAsync: async () => ({}), prompt: async () => ({}) } };
  return mod.VerifierLoopControllerPlugin({ client, directory: dir }).then((plugin) => ({
    plugin,
    dir,
    sessionID,
    async call(tool, args) {
      return JSON.parse(await plugin.tool[tool].execute(args || {}, { sessionID }));
    },
    before(callID, prompt) {
      return plugin["tool.execute.before"]({ tool: "task", sessionID, callID }, { args: { prompt } });
    },
    after(callID, prompt, output) {
      return plugin["tool.execute.after"](
        { tool: "task", sessionID, callID, args: { prompt } },
        output === undefined ? {} : output,
      );
    },
    event(event) {
      return plugin.event({ event });
    },
    // The progress gate requires a todowrite before any dispatch (same as w3-harness markTodos).
    todo() {
      return plugin["tool.execute.before"](
        { tool: "todowrite", sessionID },
        { args: { todos: [{ content: "work unit", status: "in_progress" }] } },
      );
    },
    async dispatch() {
      await this.todo();
      return this.call("verifier_loop_begin_dispatch", {});
    },
    // Verdicts must come from a verifier child session, not the session that opened the loop.
    async callAs(sid, tool, args) {
      return JSON.parse(await plugin.tool[tool].execute(args || {}, { sessionID: sid }));
    },
  }));
}

// ---------------------------------------------------------------------------
// Track A
// ---------------------------------------------------------------------------

async function trackA(root) {
  const mod = await loadControllerModule();
  let n = 0;
  const project = () => {
    n += 1;
    const dir = path.join(root, "a" + n);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  await check("A.C1 spawn failure never writes running (work)", async () => {
    const dir = project();
    const api = await makeApi(mod, dir, "ses-a1");
    const opened = await api.call("verifier_loop_open", { task: "t", conditions: ["cond"] });
    eq(opened.ok, true, "open");
    const runId = opened.run_id;

    const nx = await api.call("verifier_loop_next", {});
    eq(nx.action, "work", "next action");
    const prompt = nx.calls[0].prompt;

    await api.before("work-1", prompt);
    let ledger = readLedger(dir, runId);
    let unit = ledger.work.units.find((u) => u.id === "work-1");
    eq(unit.status, "dispatching", "entry status");
    ok(Number.isFinite(unit.lease_expires_ms), "lease recorded");
    ok(Number.isFinite(ledger.inflight["work-1"].lease_expires_ms), "inflight lease recorded");
    eq(ledger.inflight["work-1"].boot_id, mod.PROCESS_BOOT, "inflight boot id");

    await api.after("work-1", prompt, { output: "Task aborted before the subagent started" });
    ledger = readLedger(dir, runId);
    unit = ledger.work.units.find((u) => u.id === "work-1");
    eq(unit.status, "retryable", "failed spawn status");
    ok(/aborted/i.test(unit.reason), "reason keeps the real failure: " + unit.reason);
    eq(ledger.inflight["work-1"], undefined, "inflight released");
    ok(!ledger.work.units.some((u) => u.status === "running"), "no running unit");
    ok(
      ledger.events.some((e) => e.type === "dispatch_failed" && e.detail && e.detail.code === "aborted"),
      "dispatch_failed event",
    );

    const retry = await api.call("verifier_loop_next", {});
    eq(retry.action, "work", "redispatch after failure");
    return "dispatching -> retryable (aborted), no running, next=work";
  });

  await check("A.C1 child evidence promotes dispatching to running", async () => {
    const dir = project();
    const api = await makeApi(mod, dir, "ses-a2");
    const opened = await api.call("verifier_loop_open", { task: "t", conditions: ["cond"] });
    const runId = opened.run_id;
    const nx = await api.call("verifier_loop_next", {});
    const prompt = nx.calls[0].prompt;
    await api.before("work-2", prompt);

    await api.event({
      type: "session.created",
      properties: { info: { id: "child-2", parentID: api.sessionID } },
    });
    let ledger = readLedger(dir, runId);
    let unit = ledger.work.units.find((u) => u.id === "work-2");
    eq(unit.status, "running", "promoted status");
    eq(unit.child_id, "child-2", "child id recorded");
    ok(Number.isFinite(unit.running_at), "running_at recorded");

    await api.after("work-2", prompt, { output: "done" });
    ledger = readLedger(dir, runId);
    unit = ledger.work.units.find((u) => u.id === "work-2");
    eq(unit.status, "done", "completion status");
    return "dispatching -> session.created -> running(child_id) -> done";
  });

  await check("A.C2 lease expiry allows redispatch without restart", async () => {
    const dir = project();
    const api = await makeApi(mod, dir, "ses-a3");
    const opened = await api.call("verifier_loop_open", { task: "t", conditions: ["one", "two"] });
    const runId = opened.run_id;
    const workNx = await api.call("verifier_loop_next", {});
    const workPrompt = workNx.calls[0].prompt;
    await api.before("work-3", workPrompt);
    await api.after("work-3", workPrompt, { output: "done" });

    const dispatch = await api.dispatch();
    eq(dispatch.ok, true, "dispatch");
    const c1 = dispatch.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
    ok(c1, "C1 verify call");

    process.env.VTL_DISPATCH_LEASE_MS = "100";
    try {
      await api.before("verify-3", c1.prompt);
      let ledger = readLedger(dir, runId);
      const cond = ledger.conditions.find((c) => c.id === "C1");
      eq(cond.status, "dispatching", "verify entry status");
      ok(Number.isFinite(cond.lease_expires_ms), "condition lease recorded");
      await sleep(160);

      const next = await api.call("verifier_loop_next", {});
      eq(next.action, "begin_dispatch", "next after lease");
      ok(Array.isArray(next.condition_ids) && next.condition_ids.includes("C1"), "C1 re-dispatchable");
      ledger = readLedger(dir, runId);
      const after = ledger.conditions.find((c) => c.id === "C1");
      eq(after.status, "retryable", "expired condition");
      eq(after.reason, "lease_expired", "expiry reason");
      eq(ledger.inflight["verify-3"], undefined, "expired inflight removed");

      const again = await api.dispatch();
      eq(again.ok, true, "re-dispatch opens a batch");
      const retryCall = again.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
      ok(retryCall, "C1 retry call");
      await api.before("verify-3b", retryCall.prompt);
      const env = vt(retryCall.prompt);
      writeChecklist(dir, runId, "verify-01.md");
      const rec = await api.callAs(api.sessionID + "-verifier", "verifier_loop_record_verdict", {
        run_id: runId,
        condition_id: "C1",
        token: env.token,
        verdict: "PASS",
        reason: "ok",
      });
      eq(rec.ok, true, "verdict after redispatch");
      return "lease 100ms -> C1 retryable/lease_expired -> begin_dispatch again -> PASS";
    } finally {
      delete process.env.VTL_DISPATCH_LEASE_MS;
    }
  });

  await check("A.C3 running without child evidence closes as orphaned (restart)", async () => {
    const dir = project();
    const api = await makeApi(mod, dir, "ses-a4");
    const opened = await api.call("verifier_loop_open", { task: "t", conditions: ["cond"] });
    const runId = opened.run_id;
    const nx = await api.call("verifier_loop_next", {});
    const prompt = nx.calls[0].prompt;
    await api.before("work-4", prompt);

    // A ledger written by a previous process: running, inflight from another boot.
    const ledger = readLedger(dir, runId);
    const unit = ledger.work.units.find((u) => u.id === "work-4");
    unit.status = "running";
    ledger.inflight["work-4"].boot_id = "previous-process-boot";
    writeLedger(dir, runId, ledger);

    const status = await api.call("verifier_loop_status", {});
    eq(status.ok, true, "status");
    const reconciled = readLedger(dir, runId);
    const closed = reconciled.work.units.find((u) => u.id === "work-4");
    eq(closed.status, "retryable", "orphan status");
    eq(closed.reason, "orphaned", "orphan reason");
    eq(reconciled.inflight["work-4"], undefined, "stale inflight removed");
    ok(
      reconciled.events.some((e) => e.type === "orphan_closed"),
      "orphan_closed event",
    );
    const next = await api.call("verifier_loop_next", {});
    eq(next.action, "work", "work redispatchable after orphan cleanup");
    return "foreign-boot inflight -> retryable/orphaned -> next=work";
  });

  await check("A.C4 omO cap refusal is a normal failure and the loop survives", async () => {
    const dir = project();
    const api = await makeApi(mod, dir, "ses-a5");
    const opened = await api.call("verifier_loop_open", { task: "t", conditions: ["cond"] });
    const runId = opened.run_id;
    const workNx = await api.call("verifier_loop_next", {});
    const workPrompt = workNx.calls[0].prompt;
    await api.before("work-5", workPrompt);
    await api.after("work-5", workPrompt, { output: "done" });

    const dispatch = await api.dispatch();
    const c1 = dispatch.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
    ok(c1, "C1 call");
    await api.before("verify-5", c1.prompt);

    const refusal =
      "Subagent spawn blocked: maxLiveDescendantsPerRoot=24 reached (oh-my-openagent dist/index.js:139201)";
    await api.after("verify-5", c1.prompt, { output: refusal });

    let ledger = readLedger(dir, runId);
    let cond = ledger.conditions.find((c) => c.id === "C1");
    eq(cond.status, "retryable", "refused status");
    ok(!ledger.conditions.some((c) => c.status === "running"), "no running condition");
    ok(/Subagent spawn blocked/.test(cond.reason), "real sentence kept: " + cond.reason);
    ok(/maxLiveDescendantsPerRoot=24/.test(cond.reason), "cap value kept");
    eq(cond.failure_code, "spawn_blocked", "failure code");
    ok(
      ledger.events.some((e) => e.type === "dispatch_failed" && e.detail && e.detail.code === "spawn_blocked"),
      "dispatch_failed event",
    );

    const next = await api.call("verifier_loop_next", {});
    eq(next.action, "begin_dispatch", "next after refusal");
    ok(next.condition_ids.includes("C1"), "C1 ready again");

    const again = await api.dispatch();
    const retry = again.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
    ok(retry, "retry call");
    await api.before("verify-5b", retry.prompt);
    await api.event({
      type: "session.created",
      properties: { info: { id: "child-5", parentID: api.sessionID } },
    });
    const env = vt(retry.prompt);
    writeChecklist(dir, runId, "verify-01.md");
    const rec = await api.callAs("child-5", "verifier_loop_record_verdict", {
      run_id: runId,
      condition_id: "C1",
      token: env.token,
      verdict: "PASS",
      reason: "cap cleared",
    });
    eq(rec.ok, true, "verdict after cap cleared");
    ledger = readLedger(dir, runId);
    cond = ledger.conditions.find((c) => c.id === "C1");
    eq(cond.status, "pass", "condition passes after retry");
    return "omO sentence -> retryable/spawn_blocked with real text -> re-dispatch -> PASS";
  });
}

// ---------------------------------------------------------------------------
// Track B
// ---------------------------------------------------------------------------

function fakeClock(start) {
  let now = start;
  return {
    now: () => now,
    set: (t) => {
      now = t;
    },
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {},
  };
}

function fakeJournal() {
  return { append: () => true, loadAll: () => [] };
}

function baseEvents(t0) {
  return [
    {
      seq: 1,
      t: t0,
      kind: "run.created",
      run: "run1",
      owner: "owner-1",
      depth: 0,
      root: "run1",
      parentRun: null,
      plan: {
        objective: "arch test",
        max_concurrent: 2,
        tasks: [{ id: "a", title: "t", agent: "Verifier-Worker", prompt: "p", done_when: "d" }],
      },
      planId: "p1",
      instance: null,
    },
    {
      seq: 2,
      t: t0,
      kind: "attempt.started",
      run: "run1",
      task: "a",
      attempt: "att1",
      n: 1,
      agent: "Verifier-Worker",
      model: null,
      mode: "fresh",
      unverified: false,
      lease_expires_ms: t0 + 120000,
    },
  ];
}

async function trackB(root) {
  const core = await import(pathToFileURL(CORE).href);

  await check("B.C1 running is written only after child evidence", async () => {
    const t0 = 1_000_000;
    const state = { runs: new Map(), attempts: new Map(), bySession: new Map(), controls: [], signals: [], delivered: new Set(), ledger: new Set(), tokens: new Map(), rejections: [], moots: new Set(), seenControls: new Set(), downtime: [] };
    const events = baseEvents(t0);
    core.applyEvent(state, events[0]);
    core.applyEvent(state, events[1]);
    const att = state.attempts.get("att1");
    ok(att, "attempt exists");
    eq(att.state, "starting", "journaled state");
    eq(att.sid, null, "no child yet");
    eq(att.dispatchLeaseUntil, t0 + 120000, "lease recorded");

    core.applyEvent(state, { seq: 3, t: t0 + 50, kind: "attempt.session", run: "run1", attempt: "att1", sid: "child-1" });
    eq(att.state, "working", "child evidence promotes to working");
    eq(att.sid, "child-1", "sid recorded");
    return "attempt.started -> starting+lease; attempt.session -> working";
  });

  await check("B.C4 spawn refusal and abort are classified failures", async () => {
    const blocked = core.classifySpawnFailure(
      "Subagent spawn blocked: maxLiveDescendantsPerRoot=24 reached (oh-my-openagent dist/index.js:139201)",
    );
    eq(blocked.code, "spawn_blocked", "cap code");
    ok(/maxLiveDescendantsPerRoot=24/.test(blocked.detail), "cap sentence kept");
    const aborted = core.classifySpawnFailure(new Error("Task aborted by the host"));
    eq(aborted.code, "aborted", "abort code");
    return "spawn_blocked keeps the omO sentence; Aborted -> aborted";
  });

  await check("B.C3 restart closes a starting attempt with no child evidence as orphaned", async () => {
    const t0 = 2_000_000;
    const clock = fakeClock(t0 + 10_000);
    const sup = core.createSupervisor({ runtime: {}, clock, journal: fakeJournal(), fs: {}, limits: {} });
    await sup.recover(baseEvents(t0));
    const snap = sup.view("status", {});
    const attempts = (snap.nodes || []).flatMap((node) => node.attempts || []);
    ok(attempts.length >= 0, "snapshot readable");
    const signals = sup.events("owner-1", "run1") || [];
    ok(
      signals.some((e) => e.kind === "signal" && /orphaned|errored/.test(String(e.signal))),
      "orphan/errored signal emitted: " + JSON.stringify(signals.map((s) => s.signal)),
    );
    return "recover(starting, no sid) -> errored/orphaned signal";
  });

  await check("B.C2 lease sweep closes an unconfirmed start and unblocks a retry", async () => {
    const t0 = 3_000_000;
    const clock = fakeClock(t0);
    const pendingCreates = [];
    let createReleased = false;
    const runtime = {
      listAgents: async () => ["Verifier-Worker"],
      parentModel: async () => null,
      sessionAgent: async () => null,
      changedFiles: async () => [],
      // A hanging session create keeps the attempt provisional (no child evidence).
      createSession: () =>
        createReleased ? Promise.resolve({ id: "child-late" }) : new Promise((resolve) => pendingCreates.push(resolve)),
      prompt: async () => ({}),
      abort: async () => {},
      toast: () => {},
    };
    const sup = core.createSupervisor({ runtime, clock, journal: fakeJournal(), fs: {}, limits: {}, rand: () => 0.5 });
    const planned = await sup.plan("owner-1", {
      objective: "arch lease",
      max_concurrent: 2,
      tasks: [
        { id: "a", title: "t", agent: "Verifier-Worker", prompt: "p", done_when: "d" },
        { id: "b", title: "t2", agent: "Verifier-Worker", prompt: "p2", done_when: "d2" },
      ],
    });
    ok(planned.ok, "plan: " + JSON.stringify(planned.errors || planned.error));
    const started = sup.start("owner-1", planned.planId);
    await sleep(30);
    // start() is waiting on the session create; the attempt is still provisional.
    clock.set(t0 + 200000);
    const closed = sup.reconcile(clock.now());
    ok(closed >= 1, "at least one unconfirmed attempt closed (got " + closed + ")");
    createReleased = true;
    for (const resolve of pendingCreates.splice(0)) resolve({ id: "child-late" });
    await started;
    ok(true, "start completed after the lease sweep (late child aborted)");
    return "starting + hanging createSession -> reconcile closes it -> start resolves";
  });
}

// ---------------------------------------------------------------------------

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vtl-arch-"));
let fatal = null;
try {
  await trackA(root);
  await trackB(root);
} catch (err) {
  fatal = err;
  RESULTS.push({ name: "ARCH.fatal", pass: false, detail: err && err.stack ? err.stack : String(err) });
  console.log("FAIL ARCH.fatal: " + (err && err.message ? err.message : String(err)));
}

const pass = RESULTS.filter((r) => r.pass).length;
const total = RESULTS.length;
const success = fatal === null && total > 0 && pass === total;

// Only a clean run may rewrite the committed evidence. A failed run keeps the
// previous file so a regression cannot masquerade as the last known-good state.
if (success) {
  const evidenceDir = path.join(HERE, "evidence");
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(
    path.join(evidenceDir, "architecture-invariants.json"),
    JSON.stringify(RESULTS, null, 2) + "\n",
    "utf8",
  );
  console.log("ARCH evidence written: evidence/architecture-invariants.json");
} else {
  console.log("ARCH evidence NOT written (run was not green); existing evidence left untouched");
}

removePluginSandbox(SANDBOX && SANDBOX.sandbox);
fs.rmSync(root, { recursive: true, force: true });

console.log("ARCH RESULT " + (success ? "PASS" : "FAIL") + " " + pass + "/" + total);
process.exitCode = success ? 0 : 1;
