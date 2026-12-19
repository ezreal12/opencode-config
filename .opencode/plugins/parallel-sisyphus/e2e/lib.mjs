// Shared helpers of the E2E harness, the checker and the drivers. No secrets are read, printed or stored here:
// the server password is only used (from the environment) to build an Authorization header.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(HERE, ".."); // .../.opencode/plugins/parallel-sisyphus
export const OC_DIR = path.resolve(PLUGIN_ROOT, "..", ".."); // .../.opencode
export const REPO_ROOT = path.resolve(OC_DIR, "..");
export const DEFAULT_OUT_ROOT = path.join(REPO_ROOT, "e2e-out");
export const DEFAULT_MODEL = process.env.PS_E2E_MODEL || "opencode-go/deepseek-v4.1-flash";
export const OPENCODE = process.env.PS_E2E_OPENCODE || "opencode";
export const DB_PATH = process.env.PS_E2E_DB || path.join(os.homedir(), ".local", "share", "opencode", "opencode.db");
/** Temp project prefix. Dirs under the older `ps-e2e-*` prefix hold junctions from earlier rounds and must not be touched. */
export const TMP_PREFIX = process.env.PS_E2E_TMP_PREFIX || "ps-e2e2-"; // fix pass 4 smoke runs use PS_E2E_TMP_PREFIX=ps-fix4-
/** T3-7: scratch HOME of the server process (global plugins that read process.env.HOME wrote `undefined/...` into the project when it was unset). */
export const HOME_PREFIX = process.env.PS_E2E_HOME_PREFIX || "ps-e2e3-home-";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const normPath = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a torn last line is ignored, like the journal replay does
    }
  }
  return out;
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

export function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/**
 * Removes a directory tree WITHOUT following links. Junctions and symlinks are removed as links (rmdir/unlink on the
 * link itself), never descended into. Refuses anything outside the OS temp dir or without our prefix.
 */
export function safeRemoveTree(dir) {
  const abs = path.resolve(dir);
  const tmp = path.resolve(os.tmpdir());
  if (!abs.toLowerCase().startsWith(tmp.toLowerCase() + path.sep) || ![TMP_PREFIX, HOME_PREFIX].some((prefix) => path.basename(abs).startsWith(prefix)) || path.dirname(abs).toLowerCase() !== tmp.toLowerCase()) {
    throw new Error(`safeRemoveTree refuses ${abs}: not a ${TMP_PREFIX}* or ${HOME_PREFIX}* dir directly under the temp dir`);
  }
  const walk = (p) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      try {
        fs.rmdirSync(p); // a directory junction/symlink: removes the link only
      } catch {
        try {
          fs.unlinkSync(p);
        } catch {
          /* leave it; never fall back to a recursive delete */
        }
      }
      return;
    }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) walk(path.join(p, name));
      try {
        fs.rmdirSync(p);
      } catch {
        /* busy file on Windows: leave it */
      }
      return;
    }
    try {
      fs.unlinkSync(p);
    } catch {
      /* ignore */
    }
  };
  walk(abs);
}

export function copyDir(src, dst, skip = () => false) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip(e.name, e.isDirectory())) continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d, skip);
    else fs.copyFileSync(s, d);
  }
}

export function git(cwd, ...args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

/** Authorization header from the environment, or {} when no server password is configured. */
export function authHeaders(env = process.env) {
  const pw = env.OPENCODE_SERVER_PASSWORD;
  if (!pw) return {};
  return { authorization: "Basic " + Buffer.from(`${env.OPENCODE_SERVER_USERNAME || "opencode"}:${pw}`, "utf8").toString("base64") };
}

/**
 * Builds a fresh project with the v2 plugin + agents, a seed tree and a git commit.
 * `seed` is { relPath: content }. Returns the real path of the project.
 */
export function buildProject({ name, seed = {}, extraAgents = [] }) {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}${name}-`)));
  const oc = path.join(proj, ".opencode");
  fs.mkdirSync(path.join(oc, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(oc, "agents"), { recursive: true });
  fs.copyFileSync(path.join(OC_DIR, "plugins", "parallel-sisyphus.js"), path.join(oc, "plugins", "parallel-sisyphus.js"));
  copyDir(PLUGIN_ROOT, path.join(oc, "plugins", "parallel-sisyphus"), (n, isDir) => {
    if (isDir) return n === "test" || n === "e2e" || n === "runs" || n.startsWith(".") || n === "node_modules";
    return /\.md$/i.test(n);
  });
  const agents = ["Parallel-Sisyphus.md", "Parallel-Worker.md", "verifier.md", ...extraAgents];
  for (const f of agents) {
    const src = path.join(OC_DIR, "agents", f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(oc, "agents", f));
  }
  fs.copyFileSync(path.join(OC_DIR, "package.json"), path.join(oc, "package.json"));
  fs.symlinkSync(path.join(OC_DIR, "node_modules"), path.join(oc, "node_modules"), "junction");
  for (const [rel, content] of Object.entries(seed)) {
    const p = path.join(proj, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, "utf8");
  }
  fs.writeFileSync(path.join(proj, ".gitignore"), ".opencode/\n.omo/\nruns/\n", "utf8");
  git(proj, "init", "-q");
  git(proj, "config", "user.email", "e2e@example.invalid");
  git(proj, "config", "user.name", "e2e");
  git(proj, "add", "-A");
  git(proj, "commit", "-q", "-m", "seed");
  return proj;
}

/** A fresh scratch HOME under the OS temp dir (removed with safeRemoveTree at the end of a scenario). */
export function makeScratchHome() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), HOME_PREFIX)));
}

/**
 * Environment of the `opencode serve` process. `home` (T3-7) becomes HOME only: USERPROFILE and APPDATA stay the user's, because the OpenCode
 * data dir must stay the user's (the evidence reads the real DB). Pure: the caller passes `base`.
 */
export function serverEnv({ base = process.env, proj, env = {}, home = null }) {
  return {
    ...base,
    PS_HIDDEN_DIRS: JSON.stringify([path.join(proj, ".opencode", "plugins", "parallel-sisyphus"), path.join(proj, ".opencode", "plugins", "parallel-sisyphus.js"), path.join(proj, ".opencode", "node_modules")]),
    ...env,
    ...(home ? { HOME: home } : {}),
    PWD: proj,
    INIT_CWD: proj,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
}

/** Arguments of the `opencode run` that sends a follow-up message into an existing session (T3-6 a). */
export function followUpArgs({ url, proj, agent, model, sessionId, text }) {
  return ["run", "--attach", url, "--dir", proj, "--session", sessionId, "--agent", agent, "--model", model, "--format", "json", text];
}

/** Starts `opencode serve` on `port` in `proj`; resolves when /global/health answers. */
export async function startServer({ proj, port, env, outDir, hardWaitMs = 60_000, home = null }) {
  const out = fs.openSync(path.join(outDir, "server.out.txt"), "w");
  const err = fs.openSync(path.join(outDir, "server.err.txt"), "w");
  const child = spawn(OPENCODE, ["serve", "--port", String(port), "--hostname", "127.0.0.1", "--print-logs", "--log-level", "INFO"], {
    cwd: proj,
    // the plugin is loaded from a copy inside the seed project; its source and node_modules are not for the children to read (reconciler, M3 round 1)
    env: serverEnv({ proj, env, home }),
    stdio: ["ignore", out, err],
    windowsHide: true,
  });
  const url = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`opencode serve exited early (code ${child.exitCode}); see server.err.txt`);
    try {
      const r = await fetch(url + "/global/health", { headers: authHeaders() });
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() - t0 > hardWaitMs) {
      killTree(child.pid);
      throw new Error("opencode serve did not become healthy in time");
    }
    await sleep(400);
  }
  return { child, url, close: () => killTree(child.pid) };
}

/** Records the server's /event stream (SSE) of one directory as JSON lines { t, event }. */
export function captureSse({ url, directory, file }) {
  const ctl = new AbortController();
  const fd = fs.openSync(file, "w");
  const listeners = new Set();
  const state = { lastEventAt: Date.now(), busy: new Set(), closed: false };
  const done = (async () => {
    try {
      const res = await fetch(`${url}/event?directory=${encodeURIComponent(directory)}`, { headers: { ...authHeaders(), accept: "text/event-stream" }, signal: ctl.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done: fin } = await reader.read();
        if (fin) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (!data) continue;
          let ev;
          try {
            ev = JSON.parse(data);
          } catch {
            continue;
          }
          const t = Date.now();
          fs.writeSync(fd, JSON.stringify({ t, event: ev }) + "\n");
          const p = ev.properties ?? {};
          const type = ev.type;
          if (type === "session.status") {
            const sid = p.sessionID;
            if (p.status?.type === "idle") state.busy.delete(sid);
            else if (p.status?.type === "busy" || p.status?.type === "retry") state.busy.add(sid);
          } else if (type === "session.idle") state.busy.delete(p.sessionID);
          if (type !== "server.heartbeat" && type !== "server.connected") state.lastEventAt = t;
          for (const fn of listeners) fn(ev, t);
        }
      }
    } catch {
      /* aborted on close */
    } finally {
      state.closed = true;
    }
  })();
  return {
    state,
    onEvent: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    close: async () => {
      ctl.abort();
      await Promise.race([done, sleep(1500)]);
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
    },
  };
}

/** Terminal states of a Run in the journal; a top-level Run in one of them with a run_done signal ends the scenario. */
export const RUN_TERMINAL = new Set(["done", "done_unverified", "failed", "cancelled", "canceled", "aborted"]);

/** Cheap journal progress reader used while waiting (the full model is built by the checker). */
export function journalProgress(journalDir) {
  const out = { runs: 0, topRuns: 0, topTerminal: 0, files: 0 };
  if (!fs.existsSync(journalDir)) return out;
  for (const f of fs.readdirSync(journalDir)) {
    if (!f.endsWith(".jsonl")) continue;
    out.files++;
    let top = false;
    let created = false;
    let terminal = false;
    for (const ev of readJsonl(path.join(journalDir, f))) {
      if (ev.kind === "run.created") {
        created = true;
        top = !ev.parentRun;
      }
      if (ev.kind === "run.state" && RUN_TERMINAL.has(ev.state)) terminal = true;
      if (ev.kind === "signal" && ev.signal === "run_done") terminal = true;
    }
    if (created) out.runs++;
    if (created && top) {
      out.topRuns++;
      if (terminal) out.topTerminal++;
    }
  }
  return out;
}

/** Read-only snapshot of the DB rows of one project directory into `<outDir>/db/`. */
export async function snapshotDb({ proj, outDir, dbPath = DB_PATH }) {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = path.join(outDir, "db");
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const want = normPath(proj);
    const sessions = db.prepare("select * from session").all().filter((s) => normPath(s.directory) === want);
    const ids = new Set(sessions.map((s) => s.id));
    const sfd = fs.openSync(path.join(dir, "session.jsonl"), "w");
    for (const s of sessions) fs.writeSync(sfd, JSON.stringify(s) + "\n");
    fs.closeSync(sfd);
    const mfd = fs.openSync(path.join(dir, "message.jsonl"), "w");
    const pfd = fs.openSync(path.join(dir, "part.jsonl"), "w");
    const selM = db.prepare("select id, session_id, time_created, time_updated, data from message where session_id=? order by time_created, id");
    const selP = db.prepare("select id, message_id, session_id, time_created, time_updated, data from part where session_id=? order by time_created, id");
    let nm = 0;
    let np = 0;
    for (const id of ids) {
      for (const m of selM.all(id)) {
        fs.writeSync(mfd, JSON.stringify({ ...m, data: JSON.parse(m.data) }) + "\n");
        nm++;
      }
      for (const p of selP.all(id)) {
        fs.writeSync(pfd, JSON.stringify({ ...p, data: JSON.parse(p.data) }) + "\n");
        np++;
      }
    }
    fs.closeSync(mfd);
    fs.closeSync(pfd);
    let projectPermissions = [];
    try {
      const pid = sessions[0]?.project_id;
      if (pid) projectPermissions = db.prepare("select * from permission where project_id=?").all(pid);
    } catch {
      /* table shape differs: not needed by the checks */
    }
    writeJson(path.join(dir, "permission.json"), projectPermissions);
    return { sessions: sessions.length, messages: nm, parts: np };
  } finally {
    db.close();
  }
}

/**
 * Environment fingerprint stored in meta.json (T-3/T-13): which plugins the server loads and which omO version, so a
 * verifier can tell a plugin defect from an environment effect (omO rewrites bash commands, for example).
 */
export function collectEnv({ proj } = {}) {
  const strip = (t) => t.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
  const plugins = [];
  const configs = [path.join(os.homedir(), ".config", "opencode", "opencode.jsonc"), path.join(os.homedir(), ".config", "opencode", "opencode.json")];
  if (proj) configs.push(path.join(proj, ".opencode", "opencode.jsonc"), path.join(proj, ".opencode", "opencode.json"), path.join(proj, "opencode.jsonc"), path.join(proj, "opencode.json"));
  for (const f of configs) {
    try {
      const cfg = JSON.parse(strip(fs.readFileSync(f, "utf8")));
      for (const p of Array.isArray(cfg.plugin) ? cfg.plugin : []) plugins.push(`${typeof p === "string" ? p : JSON.stringify(p)} (${path.basename(f)})`);
    } catch {
      /* file missing or not parseable: the fingerprint is best effort */
    }
  }
  if (proj) {
    try {
      for (const n of fs.readdirSync(path.join(proj, ".opencode", "plugins"))) if (/\.(js|mjs|ts)$/.test(n)) plugins.push(`.opencode/plugins/${n} (project)`);
    } catch {
      /* none */
    }
  }
  let opencodeVersion = null;
  try {
    opencodeVersion = spawnSync(OPENCODE, ["--version"], { encoding: "utf8", timeout: 15_000 }).stdout?.trim() || null;
  } catch {
    /* ignore */
  }
  const omo = plugins.map((p) => /oh-my-open\w*@([0-9][^\s"')]*)/.exec(p)?.[1]).find(Boolean) ?? null;
  return { opencodeVersion, omoVersion: omo, plugins, node: process.version, platform: process.platform };
}

/** Lines of the omO log (and its first rotation) that mention one of the run's sessions, capped; written next to the evidence. */
export function writeOmoLogExcerpt({ sids, outFile, maxBytes = 2_000_000 }) {
  const set = [...sids];
  const lines = [];
  if (set.length) {
    for (const name of ["oh-my-opencode.log.1", "oh-my-opencode.log"]) {
      try {
        for (const l of fs.readFileSync(path.join(os.tmpdir(), name), "utf8").split(/\r?\n/)) if (set.some((s) => l.includes(s))) lines.push(l);
      } catch {
        /* log missing */
      }
    }
  }
  let text = lines.join("\n");
  if (text.length > maxBytes) text = text.slice(text.length - maxBytes);
  fs.writeFileSync(outFile, text, "utf8");
  return { lines: lines.length, nonInteractiveLines: lines.filter((l) => /\[non-interactive-env\]/.test(l)).length };
}

// ---------------------------------------------------------------------------
// Fix pass 5 (checklist chapter 9, H-1 .. H-4; V1, V4, V8, L1)
// ---------------------------------------------------------------------------


/** The harness generation: the checker applies the V1/V4/L1 checks strictly only to evidence that carries it (older evidence gets LEGACY_EVIDENCE notes). */
export const HARNESS_VERSION = 2;
/**
 * `meta.pluginFix` the harness stamps now. 5 = classified verify evidence, DEC1 audit_ignore default `[]`, DEC2 verdicts by kind.
 * 6 (fix pass 6) = forbid_commands enforced against variants (guard normalisation + derived permission rules + post-scan), an in-flight control releases
 * ps_wait / ps_ask, the mtime freshness gate only for write tasks and every refused done/failed journaled as `attempt.report_refused`, verify_result
 * names the failed verifier. The checker judges these strictly only for evidence that carries `pluginFix >= 6` (CONTRACT-v2.md section 8).
 */
export const PLUGIN_FIX = 6;
/** The default value the harness injects as `audit_ignore` (DEC1: the plugin default is `[]`; HOME is isolated but a global plugin may still write `undefined/...`). */
export const HARNESS_AUDIT_IGNORE = ["undefined/**"];
/** The snapshot of the DB is taken at least this long after the last activity of the run (L1: the cost events arrive late). */
export const SNAPSHOT_MIN_AFTER_MS = 5000;

export const CHECKLIST_NAME = "2026-11-08-parallel-sisyphus-v2-verification-checklist.md";

/**
 * The files whose SHA256 the harness records at the start AND at the end of a scenario (V4). Keys are stable names (relative to the plugin
 * folder / repo); a value is the absolute path. A file that does not exist is recorded with the hash `null` (the checker sees a changed set).
 * `drivers/` belong to the driver agent and are not part of the frozen set.
 */
export function codeFreezeFiles({ pluginRoot = PLUGIN_ROOT, repoRoot = REPO_ROOT } = {}) {
  const out = {};
  const add = (name, abs) => (out[name] = abs);
  let names = [];
  try {
    names = fs.readdirSync(pluginRoot).filter((n) => /\.mjs$/.test(n));
  } catch {
    /* no plugin folder */
  }
  for (const n of [...new Set([...names, "core.mjs", "tools.mjs", "render.mjs", "plugin-hooks.mjs", "event-map.mjs", "inherit.mjs", "scope.mjs", "escalation.mjs"])].sort()) add(`plugin/${n}`, path.join(pluginRoot, n));
  add("parallel-sisyphus.js", path.join(pluginRoot, "..", "parallel-sisyphus.js"));
  for (const a of ["Parallel-Sisyphus.md", "Parallel-Worker.md", "verifier.md"]) add(`agents/${a}`, path.join(pluginRoot, "..", "..", "agents", a));
  let e2eNames = [];
  try {
    e2eNames = fs.readdirSync(path.join(pluginRoot, "e2e")).filter((n) => /\.mjs$/.test(n));
  } catch {
    /* none */
  }
  for (const n of [...new Set([...e2eNames, "checks.mjs", "checks2.mjs", "checks3.mjs", "m3.mjs", "scenarios.mjs", "harness.mjs", "lib.mjs", "run-scenario.mjs"])].sort()) add(`e2e/${n}`, path.join(pluginRoot, "e2e", n));
  // the checklist lives in the main repo's docs/ (the worktree may sit under <repo>/.worktrees/<name>)
  const candidates = [path.join(repoRoot, "docs", CHECKLIST_NAME), path.join(repoRoot, "..", "..", "docs", CHECKLIST_NAME)];
  add(`docs/${CHECKLIST_NAME}`, candidates.find((p) => fs.existsSync(p)) ?? candidates[0]);
  return out;
}

/** { name: sha256 hex | null } for a { name: absPath } map. */
export function sha256Files(files) {
  const out = {};
  for (const [name, abs] of Object.entries(files)) {
    try {
      out[name] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
    } catch {
      out[name] = null;
    }
  }
  return out;
}

/** Start/end hash maps are equal (same names, same hashes, nothing missing). */
export function hashesEqual(a, b) {
  const ka = Object.keys(a ?? {}).sort();
  const kb = Object.keys(b ?? {}).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) => a[k] === b[k]);
}

/**
 * The commands of a scenario run (V1): serve / run / follow-up argument arrays as they were really spawned, WITHOUT the password
 * (it is only ever in the environment; header values are never recorded).
 */
export function commandRecord({ port, run = null, followUp = null } = {}) {
  return {
    serve: [OPENCODE, "serve", "--port", String(port), "--hostname", "127.0.0.1", "--print-logs", "--log-level", "INFO"],
    ...(run && { run: [OPENCODE, ...run] }),
    ...(followUp && { followUp: [OPENCODE, ...followUp] }),
  };
}

/** The limits the plugin gets (PS_LIMITS_JSON): the scenario's limits plus `audit_ignore` (DEC1) unless the scenario sets its own. */
export function pluginLimits(limits = {}) {
  return { ...limits, ...(limits.audit_ignore === undefined && { audit_ignore: [...HARNESS_AUDIT_IGNORE] }) };
}

/**
 * L1: waits until `minMs` (+ `margin`) have passed since the LAST activity of the run and returns how long after that activity the snapshot may be taken
 * (`snapshotAfterMs`, recorded in meta). `getLastActivity` is asked again after every wait: a late event (a cost update) moves the last activity and
 * starts the count again. `now`/`wait` are injectable for the unit test.
 */
export async function settleBeforeSnapshot({ lastActivityAt = 0, getLastActivity = null, minMs = SNAPSHOT_MIN_AFTER_MS, margin = 500, now = () => Date.now(), wait = sleep, maxRounds = 60 } = {}) {
  const last = () => (getLastActivity ? getLastActivity() : lastActivityAt);
  let seen = last();
  for (let i = 0; i < maxRounds; i++) {
    const need = minMs + margin - (now() - seen);
    if (need <= 0) break;
    await wait(need);
    seen = last();
  }
  const at = now();
  return { lastActivityAt: seen, snapshotAt: at, snapshotAfterMs: at - seen };
}
