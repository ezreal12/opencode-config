// verifier-loop-controller (v3)
//
// State machine driven entirely by a ledger file plus a strict first-line
// envelope on every dispatched `task`. No prose parsing, no conversation reads.
//
// Envelope line: VTL: {"v":1,"run_id":"...","phase":"work|verify","condition":null,"token":"..."}

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { tool } from "@opencode-ai/plugin";
import { fileURLToPath } from "node:url";

const SERVICE = "verifier-loop-controller";
const STATE_REL = path.join(".opencode", "state", "verifier-team-loop");
const LEDGER_VERSION = 3;
const MAX_CONDITIONS = 5; // track (a) Verifier-Team-Lead hard cap
const VERIFIER_SISYPHUS_AGENT = "Verifier-Sisyphus"; // track (b): cap is the engine tree cap
const ENGINE_CAP_FALLBACK = Object.freeze({ global_limit: 15, tree_task_max: 30, max_live_sessions: 45 });
const MAX_ROUNDS = 3;
const MAX_INJECTIONS = 20;
const EVENT_CAP = 80;
const WAIT_DEFAULT_S = 30;
const WAIT_CAP_S = 600;
const POLL_MS = 250;
const INJECT_THROTTLE_MS = 1500;
const WORK_TIMEOUT_DEFAULT_MS = 600000;
const WORK_TIMEOUT_MIN_MS = 100;
const WORK_TIMEOUT_MAX_MS = 3600000;
// Two-phase dispatch: a unit/condition is only `running` after child evidence.
const DISPATCHING = "dispatching";
const LIVE_DISPATCH_STATUS = new Set(["running", DISPATCHING]);
const DISPATCH_LEASE_MIN_MS = 100;
const MAX_DISPATCH_FAILURES = 3;
const DISPATCH_LEASE_MAX_MS = 3600000;
// Who owns a live child lease. A ledger restored by another process has no child
// evidence in this process, so its in-flight entries are closed as orphaned.
const PROCESS_BOOT = crypto.randomUUID();
const PROCESS_PID =
  typeof process !== "undefined" && process && Number.isInteger(process.pid) ? process.pid : 0;
// Real omO spawn refusal (oh-my-openagent dist) and an aborted task both arrive as
// the task tool's own result text; neither is a verifier outcome.
const SPAWN_BLOCK_MARKERS = ["Subagent spawn blocked", "maxLiveDescendantsPerRoot"];
const VERIFIER_AGENT = "Verifier-Team-Member";

const TERMINAL_STATUS = new Set(["pass", "fail", "blocked"]);
const FINISHED_PHASE = new Set(["done", "failed", "aborted", "closed"]);

// newRunId emits vtl-YYYYMMDD-HHMMSS with an optional collision suffix.
const RUN_ID_RE = /^vtl-\d{4}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-(?:[01]\d|2[0-3])[0-5]\d[0-5]\d(?:-(?:[2-9]|[1-9]\d{1,3}|10000))?$/;

function assertRunId(runId) {
  return typeof runId === "string" && RUN_ID_RE.test(runId);
}

function assertInside(root, target) {
  const base = path.resolve(root);
  return path.resolve(target).startsWith(base + path.sep);
}

const z = tool?.schema;

// ---------------------------------------------------------------------------
// primitives
// ---------------------------------------------------------------------------

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pad2(n) {
  const s = String(n);
  return s.length >= 2 ? s : "0" + s;
}

function compactStamp() {
  const d = new Date();
  return (
    String(d.getFullYear()) +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    "-" +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  );
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {}
}

function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    const corrupt = path.join(
      path.dirname(file),
      path.basename(file).replace(/\.json$/i, "") + ".corrupt-" + compactStamp() + ".json",
    );
    try {
      fs.renameSync(file, corrupt);
    } catch {}
    return { __corrupt: true };
  }
}

function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2), "utf8");
    try {
      fs.fsyncSync(fd);
    } catch {}
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dirFd = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dirFd);
    } catch {}
    fs.closeSync(dirFd);
  } catch {}
}

// ---------------------------------------------------------------------------
// cross-process write lock + lost-update-safe ledger merge
//
// Two OpenCode server processes (or a restart racing a still-running one) can
// write the same run's ledger.json and the shared current.json. An atomic
// rename serializes bytes but NOT a read-modify-write cycle: a stale process
// would clobber the newer file. saveLedger takes an O_EXCL lock file for the
// whole read-merge-write, so concurrent writers cannot lose an update, and it
// fails closed (throws) when the lock cannot be taken in time.
// ---------------------------------------------------------------------------

const WRITE_LOCK_NAME = "ledger.write.lock";

function lockTiming() {
  const pick = (name, fallback, min) => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
  };
  return {
    timeoutMs: pick("VTL_LOCK_TIMEOUT_MS", 2000, 1),
    retryMs: pick("VTL_LOCK_RETRY_MS", 20, 1),
    staleMs: pick("VTL_LOCK_STALE_MS", 30000, 1),
  };
}

// Synchronous sleep so the lock retry loop stays inside the synchronous save
// path. Atomics.wait on a SharedArrayBuffer is available in Node and blocks
// the current thread without a busy loop.
function sleepSync(ms) {
  const wait = Math.max(1, ms);
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  } catch {
    const end = Date.now() + wait;
    while (Date.now() < end) { /* busy-wait fallback */ }
  }
}

function reclaimStaleLock(lockPath, staleMs) {
  try {
    const st = fs.statSync(lockPath);
    if (Date.now() - st.mtimeMs <= staleMs) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function withStateWriteLock(directory, fn) {
  ensureDir(stateRoot(directory));
  const lockPath = path.join(stateRoot(directory), WRITE_LOCK_NAME);
  const { timeoutMs, retryMs, staleMs } = lockTiming();
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, "wx"); // O_CREAT | O_EXCL | O_WRONLY
      break;
    } catch (e) {
      if (!e || e.code !== "EEXIST") {
        throw toolError("ledger_lock_error", "cannot open " + WRITE_LOCK_NAME + ": " + (e && e.code ? e.code : String(e)));
      }
      if (reclaimStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw toolError("ledger_lock_timeout", "could not acquire " + WRITE_LOCK_NAME + " within " + timeoutMs + "ms");
      }
      sleepSync(Math.min(retryMs, Math.max(1, deadline - Date.now())));
    }
  }
  try {
    try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() })); } catch {}
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

function ledgerEventKey(e) {
  try { return JSON.stringify([e && e.at, e && e.type, e && e.detail]); }
  catch { return null; }
}

function mergeLedgerEvents(diskEvents, incomingEvents) {
  const disk = Array.isArray(diskEvents) ? diskEvents : [];
  const inc = Array.isArray(incomingEvents) ? incomingEvents : [];
  // Fast path: the on-disk list is a prefix of ours (single writer, normal case).
  let isPrefix = disk.length <= inc.length;
  if (isPrefix) {
    for (let i = 0; i < disk.length; i++) {
      if (ledgerEventKey(disk[i]) !== ledgerEventKey(inc[i])) { isPrefix = false; break; }
    }
  }
  if (isPrefix) return inc.slice();
  const out = disk.slice();
  const seen = new Set();
  for (const e of out) {
    const k = ledgerEventKey(e);
    if (k !== null) seen.add(k);
  }
  for (const e of inc) {
    const k = ledgerEventKey(e);
    if (k !== null && seen.has(k)) continue;
    if (k !== null) seen.add(k);
    out.push(e);
  }
  out.sort((a, b) => String((a && a.at) || "").localeCompare(String((b && b.at) || "")));
  return out.length > EVENT_CAP ? out.slice(out.length - EVENT_CAP) : out;
}

function mergeLedger(disk, incoming) {
  const out = { ...incoming };
  if (!disk || disk.__corrupt) return out;
  out.events = mergeLedgerEvents(disk.events, incoming.events);
  // Sticky flags: a stale writer must never clear a later terminal/applied/stop
  // state. Everything else keeps the caller's newer view.
  out.applied = Boolean(disk.applied) || Boolean(incoming.applied);
  out.user_stop = Boolean(disk.user_stop) || Boolean(incoming.user_stop);
  out.reported_at = disk.reported_at || incoming.reported_at || null;
  out.applied_evidence =
    disk.applied_evidence === undefined || disk.applied_evidence === null
      ? (incoming.applied_evidence === undefined ? null : incoming.applied_evidence)
      : disk.applied_evidence;
  if (FINISHED_PHASE.has(disk.phase) && !FINISHED_PHASE.has(incoming.phase)) out.phase = disk.phase;
  return out;
}

// ---------------------------------------------------------------------------
// engine caps + duplicate-load guard
// ---------------------------------------------------------------------------

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

// Read the concurrency / tree / session caps out of verifier-engine/core.mjs
// without importing it. Parsing keeps the controller usable when the engine
// file is not co-located (sandbox tests, global plugin load).
function parseEngineCaps(text) {
  if (typeof text !== "string" || text === "") return null;
  const pick = (key) => {
    const m = new RegExp(key + "\\s*:\\s*([0-9][0-9_]*)").exec(text);
    if (!m) return null;
    const n = Number(m[1].replace(/_/g, ""));
    return Number.isFinite(n) ? n : null;
  };
  const globalLimit = pick("global_limit");
  const treeTaskMax = pick("tree_task_max");
  const maxLiveSessions = pick("max_live_sessions");
  if (globalLimit === null || treeTaskMax === null || maxLiveSessions === null) return null;
  return { global_limit: globalLimit, tree_task_max: treeTaskMax, max_live_sessions: maxLiveSessions };
}

function resolveEngineCaps(directory) {
  const candidates = [];
  if (typeof directory === "string" && directory !== "") {
    candidates.push(path.join(directory, ".opencode", "plugins", "verifier-engine", "core.mjs"));
  }
  try {
    candidates.push(fileURLToPath(new URL("./verifier-engine/core.mjs", import.meta.url)));
  } catch {}
  for (const file of candidates) {
    const caps = parseEngineCaps(readText(file));
    if (caps) return caps;
  }
  return { ...ENGINE_CAP_FALLBACK };
}

function conditionCapForAgent(agent, caps) {
  if (agent === VERIFIER_SISYPHUS_AGENT) {
    const engineCaps = caps && Number.isFinite(caps.tree_task_max) ? caps : ENGINE_CAP_FALLBACK;
    return engineCaps.tree_task_max;
  }
  return MAX_CONDITIONS;
}

const LOADED_DIRECTORIES_KEY = Symbol.for("verifier-loop-controller.loadedDirectories");

function loadedDirectories() {
  const store = globalThis;
  if (!(store[LOADED_DIRECTORIES_KEY] instanceof Set)) {
    store[LOADED_DIRECTORIES_KEY] = new Set();
  }
  return store[LOADED_DIRECTORIES_KEY];
}

function fileSize(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function stateRoot(directory) {
  return path.join(directory, STATE_REL);
}
function runRoot(directory, runId) {
  const target = path.join(stateRoot(directory), runId);
  if (!assertInside(directory, target)) throw toolError("path_escape", "run id escapes the state directory");
  return target;
}
function ledgerFile(directory, runId) {
  const file = path.join(runRoot(directory, runId), "ledger.json");
  if (!assertInside(directory, file)) throw toolError("path_escape", "ledger path escapes the state directory");
  return file;
}
function currentFile(directory) {
  return path.join(stateRoot(directory), "current.json");
}
function checklistAbs(directory, ledger, condition) {
  const runDir = runRoot(directory, ledger.run_id);
  const raw = String(condition?.checklist ?? "");
  if (raw === "") return path.join(runDir, "verify-checklist.md");
  if (path.isAbsolute(raw)) throw toolError("invalid_checklist", "checklist path must be relative");
  if (path.basename(raw) !== raw) throw toolError("invalid_checklist", "checklist path must be a bare file name");
  const abs = path.join(runDir, raw);
  if (!assertInside(runDir, abs)) throw toolError("invalid_checklist", "checklist path escapes the run directory");
  return abs;
}

function toolError(code, detail) {
  const err = new Error(`${SERVICE}: ${code}${detail ? " - " + detail : ""}`);
  err.code = code;
  return err;
}

function json(value) {
  return JSON.stringify(value, null, 2);
}

function indexOf(list, value) {
  for (let i = 0; i < list.length; i++) {
    if (list[i] === value) return i;
  }
  return -1;
}

function isValidConditionId(value) {
  if (typeof value !== "string") return false;
  const chars = [...value];
  if (chars.length < 2 || chars.length > 3) return false;
  if (chars[0] !== "C") return false;
  for (let i = 1; i < chars.length; i++) {
    const code = chars[i].charCodeAt(0);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

// A condition todo item is identified structurally: content must begin with
// "[R", then the first whitespace-delimited token after "]" must be a
// condition id. Character loop only.
function todoConditionId(content) {
  if (typeof content !== "string") return null;
  const chars = [...content];
  if (chars.length < 4) return null;
  if (chars[0] !== "[" || chars[1] !== "R") return null;
  let close = -1;
  for (let i = 2; i < chars.length; i++) {
    if (chars[i] === "]") {
      close = i;
      break;
    }
  }
  if (close === -1) return null;
  let i = close + 1;
  while (i < chars.length && (chars[i] === " " || chars[i] === "\t")) i++;
  const start = i;
  while (i < chars.length && chars[i] !== " " && chars[i] !== "\t") i++;
  if (i === start) return null;
  const token = chars.slice(start, i).join("");
  return isValidConditionId(token) ? token : null;
}

function workTimeoutMs() {
  const raw = process.env.VTL_WORK_TIMEOUT_MS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return WORK_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return WORK_TIMEOUT_DEFAULT_MS;
  const v = Math.floor(n);
  if (v < WORK_TIMEOUT_MIN_MS) return WORK_TIMEOUT_MIN_MS;
  if (v > WORK_TIMEOUT_MAX_MS) return WORK_TIMEOUT_MAX_MS;
  return v;
}

// The lease on a dispatch is the work timeout unless it is set explicitly. A
// unit whose lease runs out is redispatchable without a session restart.
function dispatchLeaseMs() {
  const raw = process.env.VTL_DISPATCH_LEASE_MS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return workTimeoutMs();
  const n = Number(raw);
  if (!Number.isFinite(n)) return workTimeoutMs();
  const v = Math.floor(n);
  if (v < DISPATCH_LEASE_MIN_MS) return DISPATCH_LEASE_MIN_MS;
  if (v > DISPATCH_LEASE_MAX_MS) return DISPATCH_LEASE_MAX_MS;
  return v;
}

function clipText(value, max) {
  const chars = [...String(value === undefined || value === null ? "" : value)];
  return chars.length <= max ? chars.join("") : chars.slice(0, Math.max(0, max - 1)).join("") + "…";
}

// Collect every string a task result can hide an error in (title, output, metadata).
function taskResultText(output) {
  const parts = [];
  const push = (value, depth) => {
    if (depth > 2 || value === undefined || value === null) return;
    if (typeof value === "string") {
      parts.push(value);
      return;
    }
    if (typeof value === "number" || typeof value === "boolean") return;
    if (Array.isArray(value)) {
      for (const item of value) push(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const key of Object.keys(value)) push(value[key], depth + 1);
    }
  };
  push(output, 0);
  return parts.join("\n");
}

// A task call that never spawned a child is a normal failure of the loop, not a
// verifier verdict. Report the real sentence so the ledger says why.
function classifyTaskOutcome(output) {
  const text = taskResultText(output);
  for (const marker of SPAWN_BLOCK_MARKERS) {
    const at = text.indexOf(marker);
    if (at === -1) continue;
    const line = text.slice(at).split("\n")[0];
    return { failed: true, code: "spawn_blocked", reason: clipText(line.trim(), 300) };
  }
  const match = /(?:\bTask\s+aborted\b|\bAborted\b)/i.exec(text);
  if (match) {
    return { failed: true, code: "aborted", reason: clipText(match[0], 120) };
  }
  return { failed: false, code: null, reason: null };
}

// ---------------------------------------------------------------------------
// envelope
// ---------------------------------------------------------------------------

function parseEnvelope(prompt) {
  if (typeof prompt !== "string" || prompt.length === 0) {
    return { ok: false, error: { code: "missing_envelope", message: "task prompt has no VTL envelope line" } };
  }

  const lines = prompt.split("\n");
  let firstIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== "") {
      firstIndex = i;
      break;
    }
  }
  if (firstIndex === -1) {
    return { ok: false, error: { code: "missing_envelope", message: "task prompt is empty" } };
  }

  const first = lines[firstIndex].trim();
  if (!first.startsWith("VTL:")) {
    return { ok: false, error: { code: "missing_envelope", message: "first non-empty line does not start with VTL:" } };
  }

  const rest = first.slice(4).trim();
  if (rest === "") {
    return { ok: false, error: { code: "invalid_json", message: "VTL line carries no JSON payload" } };
  }

  let raw;
  try {
    raw = JSON.parse(rest);
  } catch {
    return { ok: false, error: { code: "invalid_json", message: "VTL payload is not valid JSON" } };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: { code: "invalid_json", message: "VTL payload must be a JSON object" } };
  }

  if (raw.v !== 1) {
    return { ok: false, error: { code: "invalid_version", message: "envelope.v must be the number 1" } };
  }
  if (typeof raw.run_id !== "string" || raw.run_id.trim() === "") {
    return { ok: false, error: { code: "invalid_run_id", message: "envelope.run_id must be a non-empty string" } };
  }
  if (raw.phase !== "work" && raw.phase !== "verify") {
    return { ok: false, error: { code: "invalid_phase", message: "envelope.phase must be work or verify" } };
  }
  const condition = raw.condition === undefined ? null : raw.condition;
  if (condition !== null && !isValidConditionId(condition)) {
    return { ok: false, error: { code: "invalid_condition", message: "envelope.condition must be null or a condition id" } };
  }
  if (typeof raw.token !== "string") {
    return { ok: false, error: { code: "invalid_token", message: "envelope.token must be a string" } };
  }

  return {
    ok: true,
    envelope: { v: 1, run_id: raw.run_id, phase: raw.phase, condition, token: raw.token },
  };
}


// ---------------------------------------------------------------------------
// ledger helpers
// ---------------------------------------------------------------------------

function pushEvent(ledger, type, detail) {
  if (!Array.isArray(ledger.events)) ledger.events = [];
  ledger.events.push({ at: nowIso(), type, detail: detail === undefined ? null : detail });
  if (ledger.events.length > EVENT_CAP) {
    ledger.events = ledger.events.slice(ledger.events.length - EVENT_CAP);
  }
}

function newRunId(directory) {
  const base = "vtl-" + compactStamp();
  let id = base;
  let n = 2;
  while (fs.existsSync(runRoot(directory, id))) {
    id = base + "-" + n;
    n += 1;
    if (n > 9999) break;
  }
  return id;
}

function normalizeConditions(input, maxConditions = MAX_CONDITIONS) {
  const raw = input === undefined || input === null ? [] : input;
  if (!Array.isArray(raw)) throw toolError("invalid_conditions", "conditions must be an array");
  if (raw.length > maxConditions) throw toolError("invalid_conditions", "at most " + maxConditions + " conditions");
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    let id = "C" + (i + 1);
    let text = "";
    if (typeof item === "string") {
      text = item.trim();
    } else if (item && typeof item === "object") {
      if (typeof item.id === "string" && item.id.trim() !== "") id = item.id.trim();
      text = typeof item.text === "string" ? item.text.trim() : "";
    } else {
      throw toolError("invalid_conditions", "condition " + (i + 1) + " must be a string or {id,text}");
    }
    if (!isValidConditionId(id)) {
      throw toolError("invalid_conditions", "invalid condition id " + id + " (expected C plus digits)");
    }
    if (text === "") {
      throw toolError("invalid_conditions", "condition " + id + " has empty text");
    }
    for (const prev of out) {
      if (prev.id === id) throw toolError("invalid_conditions", "duplicate condition id " + id);
      if (prev.text === text) throw toolError("invalid_conditions", "duplicate condition text for " + id);
    }
    out.push({ id, text });
  }
  return out;
}

function hashTask(task, conditions) {
  const joined = conditions
    .map((c) => c.id + " " + c.text)
    .sort()
    .join("\n");
  const normalized = String(task).trim().replace(/\s+/g, " ");
  return crypto.createHash("sha256").update(normalized + "\u0000" + joined, "utf8").digest("hex");
}

function readLedger(directory, runId) {
  if (!assertRunId(runId)) return null;
  let file;
  try {
    file = ledgerFile(directory, runId);
  } catch {
    return null;
  }
  const data = readJson(file);
  if (!data || data.__corrupt) {
    if (data && data.__corrupt) {
      try {
        console.error("[" + SERVICE + "] ledger_corrupt: " + runId);
      } catch {}
    }
    return null;
  }
  return data;
}

function saveLedger(directory, ledger) {
  if (!assertRunId(ledger.run_id)) throw toolError("invalid_run_id", "refusing to write an invalid run id");
  ledger.updated_at = nowIso();
  ledger.seq = Number(ledger.seq === undefined || ledger.seq === null ? 0 : ledger.seq) + 1;
  return withStateWriteLock(directory, () => {
    const disk = readJson(ledgerFile(directory, ledger.run_id));
    const outgoing = mergeLedger(disk, ledger);
    const diskSeq = disk && !disk.__corrupt ? Number(disk.seq || 0) : 0;
    outgoing.updated_at = nowIso();
    outgoing.seq = Math.max(Number(outgoing.seq || 0), diskSeq + 1);
    writeJsonAtomic(ledgerFile(directory, ledger.run_id), outgoing);
    writeJsonAtomic(currentFile(directory), {
      run_id: outgoing.run_id,
      session_id: outgoing.session_id,
      phase: outgoing.phase,
      updated_at: outgoing.updated_at,
    });
    // Keep the caller's in-memory object consistent with what the merge kept.
    Object.assign(ledger, outgoing);
    return ledger;
  });
}

function isActive(ledger) {
  return Boolean(ledger) && !ledger.user_stop && !FINISHED_PHASE.has(ledger.phase);
}

function findActiveBySession(directory, sessionID) {
  if (typeof sessionID !== "string" || sessionID === "") return null;
  const cur = readJson(currentFile(directory));
  if (cur && typeof cur.run_id === "string") {
    const hit = readLedger(directory, cur.run_id);
    if (hit && hit.session_id === sessionID && isActive(hit)) return hit;
  }
  let names = [];
  try {
    names = fs.readdirSync(stateRoot(directory));
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    if (!name.startsWith("vtl-")) continue;
    const ledger = readLedger(directory, name);
    if (!ledger || ledger.session_id !== sessionID || !isActive(ledger)) continue;
    if (best === null) {
      best = ledger;
      continue;
    }
    const a = String(best.created_at === undefined ? "" : best.created_at);
    const b = String(ledger.created_at === undefined ? "" : ledger.created_at);
    if (b > a) best = ledger;
    else if (b === a && String(ledger.run_id) > String(best.run_id)) best = ledger;
  }
  return best;
}

function getCondition(ledger, id) {
  if (!ledger || !Array.isArray(ledger.conditions)) return null;
  for (const c of ledger.conditions) if (c.id === id) return c;
  return null;
}

function checklistPresent(directory, ledger, condition) {
  return fileSize(checklistAbs(directory, ledger, condition)) > 0;
}

function allConditionsPass(ledger) {
  if (!ledger || !Array.isArray(ledger.conditions)) return false;
  for (const c of ledger.conditions) if (c.status !== "pass") return false;
  return true;
}

function allConditionsTerminal(ledger) {
  if (!ledger || !Array.isArray(ledger.conditions)) return false;
  for (const c of ledger.conditions) if (!TERMINAL_STATUS.has(c.status)) return false;
  return true;
}

// A recorded call only ever covers one in-flight entry. When a second call is
// dispatched for the same kind of work, the previous entry cannot still be
// executing (dispatch is synchronous), so it is released instead of being left
// running. This is the BUG-01 fix: a task call blocked between the ledger write
// and the tool run (for example by another plugin's before hook) no longer pins
// a running unit forever.
function releaseRunningUnit(ledger, unit, reason) {
  unit.status = "failed";
  unit.ended_ms = Date.now();
  unit.reason = reason;
  unit.lease_expires_ms = null;
  if (ledger.inflight && ledger.inflight[unit.id]) delete ledger.inflight[unit.id];
  return unit.id;
}

// A later call for the same kind of work proves the previous one is no longer
// executing (dispatch is synchronous), so it is released instead of pinning the
// barrier. Covers both the provisional `dispatching` phase and `running`.
function releaseSupersededWork(ledger, callID) {
  const released = [];
  for (const unit of ledger.work.units) {
    if (!LIVE_DISPATCH_STATUS.has(unit.status) || unit.id === callID) continue;
    released.push(releaseRunningUnit(ledger, unit, "superseded"));
  }
  for (const key of Object.keys(ledger.inflight)) {
    const inf = ledger.inflight[key];
    if (inf && inf.kind === "work" && key !== callID) {
      delete ledger.inflight[key];
      if (indexOf(released, key) === -1) released.push(key);
    }
  }
  return released;
}

// ---------------------------------------------------------------------------
// reconcile (pure mutation, caller saves)
// ---------------------------------------------------------------------------

function reconcile(directory, ledger) {
  if (!ledger || typeof ledger !== "object") return false;
  if (!Array.isArray(ledger.conditions)) ledger.conditions = [];
  if (!ledger.work || !Array.isArray(ledger.work.units)) ledger.work = { units: [] };
  if (!ledger.inflight || typeof ledger.inflight !== "object") ledger.inflight = {};
  let changed = false;
  const now = Date.now();
  const timeout = workTimeoutMs();
  const units = ledger.work.units;

  // A live dispatch owns a lease minted by THIS process. Missing entry, entry
  // from another process (a restart), or past its expiry means there is no
  // child behind the status: close it instead of blocking the loop.
  const ownedHere = (inf) =>
    !!inf && inf.boot_id === PROCESS_BOOT && Number(inf.pid) === PROCESS_PID;
  const expired = (inf) =>
    !inf ||
    !Number.isFinite(Number(inf.started_ms)) ||
    !Number.isFinite(Number(inf.lease_expires_ms)) ||
    now > Number(inf.lease_expires_ms) ||
    now - Number(inf.started_ms) > timeout;

  const closeUnit = (unit, reason) => {
    if (!LIVE_DISPATCH_STATUS.has(unit.status)) return;
    unit.status = "retryable";
    unit.ended_ms = now;
    unit.reason = reason;
    unit.lease_expires_ms = null;
    changed = true;
  };
  const closeCondition = (c, reason) => {
    if (!LIVE_DISPATCH_STATUS.has(c.status)) return;
    c.status = "retryable";
    c.reason = reason;
    c.lease_expires_ms = null;
    c.active_call_id = null;
    changed = true;
  };

  // 1. A unit/condition in running|dispatching needs live child evidence.
  for (const unit of units) {
    if (!LIVE_DISPATCH_STATUS.has(unit.status)) continue;
    const inf = ledger.inflight[unit.id];
    if (!inf) {
      closeUnit(unit, "orphaned");
      pushEvent(ledger, "orphan_closed", { unit: unit.id, reason: "no_child_evidence" });
      continue;
    }
    if (!ownedHere(inf)) {
      closeUnit(unit, "orphaned");
      delete ledger.inflight[unit.id];
      pushEvent(ledger, "orphan_closed", { unit: unit.id, reason: "foreign_process" });
      continue;
    }
    if (expired(inf)) {
      closeUnit(unit, "lease_expired");
      delete ledger.inflight[unit.id];
      pushEvent(ledger, "lease_expired", { unit: unit.id });
    }
  }
  for (const c of ledger.conditions) {
    if (!LIVE_DISPATCH_STATUS.has(c.status)) continue;
    let callId = c.active_call_id;
    // Older v3 ledgers carry no active_call_id; match their inflight entry.
    if (!callId) {
      for (const key of Object.keys(ledger.inflight)) {
        const inf = ledger.inflight[key];
        if (inf && inf.kind === "verify" && inf.condition_id === c.id) {
          callId = key;
          break;
        }
      }
    }
    const inf = callId ? ledger.inflight[callId] : null;
    if (!inf) {
      closeCondition(c, "orphaned");
      pushEvent(ledger, "orphan_closed", { condition_id: c.id, reason: "no_child_evidence" });
      continue;
    }
    if (!ownedHere(inf)) {
      closeCondition(c, "orphaned");
      delete ledger.inflight[callId];
      pushEvent(ledger, "orphan_closed", { condition_id: c.id, reason: "foreign_process" });
      continue;
    }
    if (expired(inf)) {
      closeCondition(c, "lease_expired");
      delete ledger.inflight[callId];
      pushEvent(ledger, "lease_expired", { condition_id: c.id });
    }
  }

  // 2. In-flight entries that are dead or expired release their target too.
  for (const callId of Object.keys(ledger.inflight)) {
    const inf = ledger.inflight[callId];
    const dead = !inf || !ownedHere(inf);
    if (!dead && !expired(inf)) continue;
    const reason = dead ? "orphaned" : "lease_expired";
    if (inf && inf.kind === "work") {
      for (const unit of units) if (unit.id === callId) closeUnit(unit, reason);
    } else if (inf && inf.kind === "verify") {
      const c = getCondition(ledger, inf.condition_id);
      if (c) closeCondition(c, reason);
    }
    delete ledger.inflight[callId];
    changed = true;
    pushEvent(ledger, dead ? "orphan_closed" : "lease_expired", { call_id: callId, reason });
  }

  // 3. A later dispatch for a condition/unit supersedes its earlier attempt.
  for (const c of ledger.conditions) {
    if (c.status === "retryable" && c.active_call_id) c.active_call_id = null;
  }

  let workRunning = false;
  for (const unit of units) if (LIVE_DISPATCH_STATUS.has(unit.status)) workRunning = true;

  if (ledger.phase === "workers" && !workRunning) {
    let settled = false;
    for (const unit of units) {
      if (Number(unit.round) === Number(ledger.round) && unit.status === "done") {
        settled = true;
      }
    }
    if (settled && ledger.conditions.length > 0) {
      for (const c of ledger.conditions) if (c.status === "pending") c.status = "ready";
      ledger.phase = "verifiers";
      changed = true;
    } else if (settled && ledger.conditions.length === 0) {
      ledger.phase = "report";
      changed = true;
    }
  }

  if (ledger.batch && Array.isArray(ledger.batch.ids)) {
    const batch = [];
    for (const id of ledger.batch.ids) {
      const c = getCondition(ledger, id);
      if (c) batch.push(c);
    }
    let running = false;
    for (const c of batch) if (LIVE_DISPATCH_STATUS.has(c.status)) running = true;
    if (!running && batch.length > 0) {
      let anyFail = false;
      let anyRetryable = false;
      let allPass = true;
      for (const c of batch) {
        if (c.status === "fail") anyFail = true;
        if (c.status === "retryable") anyRetryable = true;
        if (c.status !== "pass") allPass = false;
      }
      if (anyFail) {
        if (Number(ledger.round) >= Number(ledger.max_rounds)) {
          for (const c of batch) {
            if (!TERMINAL_STATUS.has(c.status)) {
              c.status = "blocked";
              c.reason = "rounds_exhausted";
              c.settled_at = nowIso();
            }
          }
          ledger.phase = "report";
          ledger.batch = null;
          pushEvent(ledger, "rounds_exhausted", { round: ledger.round });
          changed = true;
        } else {
          ledger.round = Number(ledger.round) + 1;
          for (const c of ledger.conditions) {
            if (c.status === "pass" || c.status === "fail" || c.status === "retryable") {
              c.prior_verdict = c.verdict === undefined ? null : c.verdict;
              c.prior_reason = c.reason === undefined ? null : c.reason;
              c.status = "pending";
              c.verdict = null;
              c.reason = null;
              c.token = null;
              c.token_hash = null;
              c.settled_at = null;
              c.dispatched_at = null;
              c.active_call_id = null;
              c.lease_expires_ms = null;
            }
          }
          ledger.batch = null;
          ledger.phase = "workers";
          ledger.applied = false;
          pushEvent(ledger, "reverify_round", { round: ledger.round });
          changed = true;
        }
      } else if (anyRetryable) {
        ledger.batch = null;
        ledger.phase = "verifiers";
        changed = true;
      } else if (allPass) {
        ledger.batch = null;
        ledger.phase = ledger.applied ? "report" : "apply";
        changed = true;
      }
    }
  }

  // A stale `report` phase can carry open conditions after a max-round FAIL.
  // The report gate can never pass in that state, so close them as blocked.
  if (ledger.phase === "report") {
    let repaired = false;
    for (const c of ledger.conditions) {
      if (!TERMINAL_STATUS.has(c.status)) {
        c.status = "blocked";
        c.reason = "report_with_open_conditions";
        c.settled_at = nowIso();
        repaired = true;
      }
    }
    if (repaired) {
      pushEvent(ledger, "stale_report_repaired", null);
      changed = true;
    }
  }

  if (
    !ledger.batch &&
    ledger.phase !== "workers" &&
    ledger.phase !== "apply" &&
    ledger.phase !== "report" &&
    ledger.phase !== "done" &&
    ledger.phase !== "failed"
  ) {
    let anyReady = false;
    let anyPending = false;
    for (const c of ledger.conditions) {
      if (c.status === "ready" || c.status === "retryable") anyReady = true;
      if (c.status === "pending") anyPending = true;
    }
    if (anyReady) {
      if (ledger.phase !== "verifiers") {
        ledger.phase = "verifiers";
        changed = true;
      }
    } else if (anyPending) {
      if (ledger.phase !== "workers") {
        ledger.phase = "workers";
        changed = true;
      }
    } else if (allConditionsPass(ledger)) {
      const target = ledger.applied ? "report" : "apply";
      if (ledger.phase !== target) {
        ledger.phase = target;
        changed = true;
      }
    }
  }

  return changed;
}

// ---------------------------------------------------------------------------
// next step
// ---------------------------------------------------------------------------

function nextStep(directory, ledger) {
  if (reconcile(directory, ledger)) {
    saveLedger(directory, ledger);
  }
  if (!isActive(ledger)) {
    return { action: "none", can_proceed: false, message: "No active run.", calls: [] };
  }
  for (const unit of ledger.work.units) {
    if (LIVE_DISPATCH_STATUS.has(unit.status)) {
      return { action: "wait", can_proceed: false, message: "Workers are running. Call verifier_loop_wait.", calls: [] };
    }
  }
  if (ledger.phase === "workers") {
    return {
      action: "work",
      can_proceed: true,
      message: "Dispatch one worker task with verifier_loop_next's call.",
      calls: [workCall(ledger)],
    };
  }
  if (ledger.phase === "verifiers") {
    const ready = [];
    for (const c of ledger.conditions) {
      if (LIVE_DISPATCH_STATUS.has(c.status)) {
        return { action: "wait", can_proceed: false, message: "Verifiers are running. Call verifier_loop_wait.", calls: [] };
      }
      if (c.status === "ready" || c.status === "retryable") ready.push(c.id);
    }
    if (ready.length > 0) {
      return {
        action: "begin_dispatch",
        can_proceed: true,
        message: "Call verifier_loop_begin_dispatch with these condition ids.",
        condition_ids: ready,
        calls: [],
      };
    }
  }
  if (ledger.phase === "apply") {
    return { action: "apply", can_proceed: true, message: "Dispatch the apply task.", calls: [applyCall(directory, ledger)] };
  }
  if (ledger.phase === "report") {
    return { action: "report", can_proceed: true, message: "Call verifier_loop_report.", calls: [] };
  }
  return { action: "none", can_proceed: false, message: "No action available.", calls: [] };
}

// ---------------------------------------------------------------------------
// task prompt builders
// ---------------------------------------------------------------------------

function workCall(ledger) {
  const envelope = JSON.stringify({ v: 1, run_id: ledger.run_id, phase: "work", condition: null, token: "" });
  const lines = ["VTL: " + envelope];
  lines.push("RUN: " + ledger.run_id);
  lines.push("You are the worker for this round. Do the task below.");
  lines.push("TASK (verbatim): " + ledger.task);
  if (ledger.conditions.length > 0) {
    lines.push("Acceptance conditions:");
    for (const c of ledger.conditions) lines.push("  " + c.id + ": " + c.text);
  }
  lines.push('Use category: quick. Use load_skills: ["fable-method"]. Set run_in_background: false.');
  lines.push("Do not call vs_report, ps_report, or any parent-report tool. Return a plain final message immediately after the change.");
  for (const c of ledger.conditions) {
    const failed = c.status === "fail" || c.verdict === "FAIL" || c.prior_verdict === "FAIL";
    const passed = c.status === "pass" || c.verdict === "PASS" || c.prior_verdict === "PASS";
    let reason = "";
    if (typeof c.reason === "string" && c.reason.trim() !== "") reason = c.reason.trim();
    else if (typeof c.prior_reason === "string" && c.prior_reason.trim() !== "") {
      reason = c.prior_reason.trim();
    }
    if (failed || (reason !== "" && !passed)) {
      lines.push(
        "FIX: " + c.id + " previous verdict FAIL - " + (reason === "" ? "no reason recorded" : reason) + ". Correct that failure.",
      );
    }
  }
  lines.push("Report exactly which files you created or changed.");
  return { kind: "work", description: "work: " + ledger.task.slice(0, 60), prompt: lines.join("\n") };
}

function verifyCall(ledger, c) {
  const envelope = JSON.stringify({ v: 1, run_id: ledger.run_id, phase: "verify", condition: c.id, token: c.token });
  const lines = ["VTL: " + envelope];
  lines.push("You are verifier " + c.id + " for run " + ledger.run_id + ".");
  lines.push("CONDITION (verbatim): " + c.text);
  lines.push("Checklist file: " + c.checklist);
  lines.push("Write the checklist. Run the checks.");
  lines.push('Then call verifier_loop_record_verdict with {run_id:"' + ledger.run_id + '", condition_id:"' + c.id + '", token:"' + c.token + '", verdict:"PASS" or "FAIL", reason:"..."}.');
  lines.push("Do not edit project files.");
  return { kind: "verify", description: "verify " + c.id, prompt: lines.join("\n") };
}

function applyCall(root, ledger) {
  const envelope = JSON.stringify({ v: 1, run_id: ledger.run_id, phase: "work", condition: null, token: "" });
  const reportPath = path.join(runRoot(root, ledger.run_id), "apply-report.json");
  const lines = ["VTL: " + envelope];
  lines.push("RUN: " + ledger.run_id);
  lines.push("APPLY: every condition passed. Apply the verified change now.");
  lines.push('Write ' + reportPath + ' with {"changed_files":["..."],"check_summary":"..."}.');
  lines.push("An empty changed_files array means no change was applied and the run cannot complete.");
  lines.push("Then report exactly which files you changed and the check output.");
  return { kind: "apply", description: "apply: " + ledger.task.slice(0, 60), prompt: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// run lookup + table
// ---------------------------------------------------------------------------

function loadRun(directory, runId, sessionID) {
  if (typeof runId === "string" && runId !== "") return readLedger(directory, runId);
  return findActiveBySession(directory, sessionID);
}

function table(ledger) {
  const lines = [];
  if (!ledger || !Array.isArray(ledger.conditions)) return lines;
  for (const c of ledger.conditions) {
    const v = c.verdict === null || c.verdict === undefined || c.verdict === "" ? "-" : c.verdict;
    lines.push(c.id + " " + c.status + " attempts=" + (c.attempts || 0) + " verdict=" + v + " checklist=" + c.checklist);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// plugin factory
// ---------------------------------------------------------------------------

// OpenCode calls EVERY function export of a plugin module as a plugin factory.
// A helper export that returns null (parseEngineCaps) lands in the hook list and
// crashes every hook dispatch ("Unexpected server error"). So helpers are NOT
// exported; tests read them from this globalThis Symbol instead.
globalThis[Symbol.for("verifier-loop-controller.testHelpers")] = Object.freeze({
  parseEngineCaps,
  resolveEngineCaps,
  conditionCapForAgent,
  parseEnvelope,
  classifyTaskOutcome,
  dispatchLeaseMs,
  PROCESS_BOOT,
  PROCESS_PID,
  saveLedger,
  readLedger,
  mergeLedgerEvents,
});

export const VerifierLoopControllerPlugin = async (input = {}) => {
  const client = input.client;
  const directory = input.directory;
  const root = directory || process.cwd();

  if (!z) {
    try {
      console.error("[" + SERVICE + "] tool.schema is unavailable; controller is inert");
    } catch {}
    return {};
  }

  const loadKey = (() => {
    try {
      return path.resolve(root);
    } catch {
      return String(root);
    }
  })();
  const registry = loadedDirectories();
  if (registry.has(loadKey)) {
    // Duplicate-load guard: one controller per directory. A second instance is
    // inert, so one task call fires the before hook only once (condition_not_
    // verifiable cannot be reproduced by a double load).
    return {};
  }
  registry.add(loadKey);

  const engineCaps = resolveEngineCaps(root);

  // Restart reconcile: a ledger left by a previous process has no live child
  // evidence here, so its in-flight units are closed as orphaned on load.
  try {
    const current = readJson(currentFile(root));
    if (current && typeof current.run_id === "string") {
      const boot = readLedger(root, current.run_id);
      if (boot && reconcile(root, boot)) saveLedger(root, boot);
    }
  } catch {}

  function sid(ctx) {
    if (!ctx || typeof ctx !== "object") return undefined;
    if (typeof ctx.sessionID === "string") return ctx.sessionID;
    if (typeof ctx.session_id === "string") return ctx.session_id;
    return undefined;
  }

  function fail(code, message) {
    return json({ ok: false, error: { code, message } });
  }

  const openTool = tool({
    description:
      "Open a verifier-team-loop run. Conditions are capped at " + MAX_CONDITIONS + " for Verifier-Team-Lead and at the engine tree cap (" + engineCaps.tree_task_max + ") for Verifier-Sisyphus. Provide at least 1 condition, or none only with zero_authorized:true and a non-empty zero_reason.",
    args: {
      task: z.string(),
      conditions: z.array(z.string()).optional(),
      session_id: z.string().optional(),
      zero_authorized: z.boolean().optional(),
      zero_reason: z.string().optional(),
      close_previous: z.boolean().optional(),
    },
    async execute(args, ctx) {
      const sessionID =
        typeof args.session_id === "string" && args.session_id !== ""
          ? args.session_id
          : sid(ctx);
      const task = typeof args.task === "string" ? args.task.trim() : "";
      if (task === "") return fail("invalid_task", "task must be a non-empty string");

      const agent = ctx && typeof ctx.agent === "string" ? ctx.agent : "";
      const conditionCap = conditionCapForAgent(agent, engineCaps);


      let normalized;
      try {
        normalized = normalizeConditions(args.conditions, conditionCap);
      } catch (err) {
        return fail(err.code || "invalid_conditions", err.message);
      }
      if (normalized.length > conditionCap) {
        return fail("invalid_conditions", "at most " + conditionCap + " conditions");
      }
      if (normalized.length === 0) {
        const authorized = args.zero_authorized === true;
        const reason = typeof args.zero_reason === "string" ? args.zero_reason.trim() : "";
        if (!authorized || reason === "") {
          return fail("zero_not_authorized", "zero conditions requires zero_authorized:true and a non-empty zero_reason");
        }
      }
      const taskHash = hashTask(task, normalized);
      const active = findActiveBySession(root, sessionID);
      let forcedRunId = null;
      if (active) {
        const sameHash =
          typeof active.task_hash === "string" ? active.task_hash === taskHash : active.task === task;
        if (sameHash) {
          return json({
            ok: true,
            reused: true,
            run_id: active.run_id,
            phase: active.phase,
            session_id: active.session_id,
            table: table(active),
            next: nextStep(root, active),
          });
        }
        if (!allConditionsTerminal(active)) {
          return fail("task_conflict", "run " + active.run_id + " is active for a different task: " + active.task);
        }
        if (args.close_previous !== true) {
          return fail(
            "run_needs_close",
            "run " + active.run_id + " is terminal but still open; pass close_previous:true or call verifier_loop_close",
          );
        }
        forcedRunId = newRunId(root);
        active.phase = "closed";
        active.closed_at = nowIso();
        active.closed_by = "superseded";
        active.superseded_by = forcedRunId;
        active.close_reason = "superseded by a new task";
        pushEvent(active, "superseded", { superseded_by: forcedRunId });
        saveLedger(root, active);
      }

      const runId = forcedRunId || newRunId(root);
      ensureDir(runRoot(root, runId));
      const conditions = [];
      for (let i = 0; i < normalized.length; i++) {
        const c = normalized[i];
        conditions.push({
          id: c.id,
          ordinal: i + 1,
          text: c.text,
          status: "pending",
          attempts: 0,
          dispatch_failures: 0,
          token: null,
          checklist: "verify-" + pad2(i + 1) + ".md",
          verdict: null,
          reason: null,
          dispatched_at: null,
          settled_at: null,
          prior_verdict: null,
        });
      }
      const stamp = nowIso();
      const ledger = {
        version: LEDGER_VERSION,
        run_id: runId,
        session_id: sessionID === undefined ? null : sessionID,
        owner_session_id: sid(ctx) || null,
        task,
        phase: "workers",
        round: 1,
        max_rounds: MAX_ROUNDS,
        applied: false,
        task_hash: taskHash,
        applied_evidence: null,
        reported_at: null,
        zero_authorized_by_user: args.zero_authorized === true,
        zero_reason: args.zero_reason || null,
        verification_skipped: normalized.length === 0,
        conditions,
        work: { units: [] },
        batch: null,
        inflight: {},
        events: [],
        injections: 0,
        created_at: stamp,
        updated_at: stamp,
        seq: 0,
      };
      saveLedger(root, ledger);
      return json({
        ok: true,
        run_id: runId,
        phase: ledger.phase,
        session_id: ledger.session_id,
        table: table(ledger),
        next: nextStep(root, ledger),
        ledger_path: ledgerFile(root, runId),
      });
    },
  });

  const statusTool = tool({
    description: "Return the current verifier-loop phase, condition table, and next action.",
    args: {},
    async execute(args, ctx) {
      const ledger = loadRun(root, undefined, sid(ctx));
      if (!ledger) return fail("no_active_run", "no active verifier run for this session");
      if (reconcile(root, ledger)) saveLedger(root, ledger);
      return json({
        ok: true,
        run_id: ledger.run_id,
        phase: ledger.phase,
        round: ledger.round,
        applied: Boolean(ledger.applied),
        user_stop: Boolean(ledger.user_stop),
        table: table(ledger),
        next: nextStep(root, ledger),
      });
    },
  });

  const nextTool = tool({
    description: "Return the exact next action and the ready-to-send task calls.",
    args: { run_id: z.string().optional() },
    async execute(args, ctx) {
      const ledger = loadRun(root, args.run_id, sid(ctx));
      if (!ledger) return fail("no_active_run", "no active verifier run for this session");
      const nx = nextStep(root, ledger);
      return json({
        ok: true,
        run_id: ledger.run_id,
        phase: ledger.phase,
        action: nx.action,
        can_proceed: Boolean(nx.can_proceed),
        message: nx.message || "",
        condition_ids: nx.condition_ids || [],
        calls: nx.calls || [],
      });
    },
  });

  const beginDispatchTool = tool({
    description: "Freeze the verification batch and issue one verify call per ready condition.",
    args: {
      run_id: z.string().optional(),
      condition_ids: z.array(z.string()).optional(),
    },
    async execute(args, ctx) {
      const callerSession = sid(ctx);
      if (typeof callerSession !== "string" || !sessionsWithTodo.has(callerSession)) {
        return fail("todo_required_before_dispatch", "Call todowrite with the full list before dispatching.");
      }
      const ledger = loadRun(root, args.run_id, callerSession);
      if (!ledger) return fail("no_active_run", "no active verifier run for this session");
      if (ledger.user_stop) return fail("user_stopped", "the run was stopped by the user");
      if (reconcile(root, ledger)) saveLedger(root, ledger);
      if (ledger.phase !== "verifiers") return fail("wrong_phase", "phase is " + ledger.phase + "; dispatch needs verifiers");
      for (const unit of ledger.work.units) {
        if (LIVE_DISPATCH_STATUS.has(unit.status)) return fail("work_barrier", "a worker is still running");
      }
      for (const c of ledger.conditions) {
        if (LIVE_DISPATCH_STATUS.has(c.status)) return fail("verifications_running", "a verifier is already running");
      }
      if (ledger.batch) return fail("batch_in_flight", "a verification batch is already open");

      const readyIds = [];
      for (const c of ledger.conditions) {
        if (c.status === "ready" || c.status === "retryable") readyIds.push(c.id);
      }
      if (readyIds.length === 0) return fail("no_ready_conditions", "no condition is ready or retryable");

      let ids = readyIds.slice();
      if (Array.isArray(args.condition_ids) && args.condition_ids.length > 0) {
        ids = args.condition_ids.slice();
        for (const id of ids) {
          if (indexOf(readyIds, id) === -1) return fail("extra_conditions", "condition " + String(id) + " is not ready");
        }
        for (const id of readyIds) {
          if (indexOf(ids, id) === -1) return fail("missing_conditions", "condition " + id + " is missing from condition_ids");
        }
      }

      for (const id of ids) {
        const c = getCondition(ledger, id);
        if (!c) continue;
        const raw = crypto.randomUUID();
        c.token = raw;
        c.token_hash = crypto.createHash("sha256").update(raw, "utf8").digest("hex");
        c.status = "ready";
        c.token_used = false;
        c.dispatched_at = null;
        c.settled_at = null;
        c.verdict = null;
        c.reason = null;
      }
      ledger.batch = { id: crypto.randomUUID(), ids, opened_at: nowIso() };
      ledger.phase = "verifiers";
      pushEvent(ledger, "batch_opened", { ids });
      saveLedger(root, ledger);

      const calls = [];
      for (const id of ids) {
        const c = getCondition(ledger, id);
        if (c) calls.push(verifyCall(ledger, c));
      }
      // The raw token only travels in the verify prompt. The ledger keeps its hash,
      // so a verifier that reads ledger.json cannot harvest another condition's token.
      for (const id of ids) {
        const c = getCondition(ledger, id);
        if (c) c.token = null;
      }
      saveLedger(root, ledger);
      return json({ ok: true, run_id: ledger.run_id, batch_id: ledger.batch.id, condition_ids: ids, calls });
    },
  });

  const recordVerdictTool = tool({
    description: "Record exactly one PASS or FAIL verdict for a dispatched condition.",
    args: {
      run_id: z.string(),
      condition_id: z.string(),
      token: z.string(),
      verdict: z.string(),
      reason: z.string().optional(),
    },
    async execute(args, ctx) {
      const ledger = readLedger(root, args.run_id);
      if (!ledger) return fail("no_such_run", "no ledger for run " + args.run_id);
      if (!isActive(ledger)) return fail("run_not_active", "run " + args.run_id + " is not active");
      if (!ledger.batch || !Array.isArray(ledger.batch.ids) || indexOf(ledger.batch.ids, args.condition_id) === -1) {
        return fail("not_in_batch", "condition " + args.condition_id + " is not in the open batch");
      }
      const c = getCondition(ledger, args.condition_id);
      if (!c) return fail("unknown_condition", "no condition " + args.condition_id);
      const caller = sid(ctx);
      if (typeof caller !== "string" || caller === "") {
        return fail("verdict_no_session", "a verdict needs a caller session");
      }
      const owner = ledger.owner_session_id || ledger.session_id;
      if (caller === owner) {
        return fail("verifier_must_be_child", "the session that opened the loop cannot record a verdict");
      }
      if (!LIVE_DISPATCH_STATUS.has(c.status)) {
        return fail("condition_not_dispatched", "condition " + c.id + " is " + c.status + "; dispatch the verify task first");
      }
      const expected =
        typeof c.token_hash === "string" && c.token_hash !== ""
          ? c.token_hash
          : c.token
            ? crypto.createHash("sha256").update(String(c.token), "utf8").digest("hex")
            : null;
      const presented = crypto.createHash("sha256").update(String(args.token), "utf8").digest("hex");
      if (!expected || presented !== expected) {
        return fail("invalid_token", "token does not match the dispatched condition");
      }
      if (args.verdict !== "PASS" && args.verdict !== "FAIL") {
        return fail("invalid_verdict", "verdict must be exactly PASS or FAIL");
      }
      if (!checklistPresent(root, ledger, c)) {
        return fail("checklist_missing", "condition " + c.id + " has no checklist; write it before recording a verdict");
      }
      c.status = args.verdict === "PASS" ? "pass" : "fail";
      c.verdict = args.verdict;
      c.reason = args.reason || "";
      c.settled_at = nowIso();
      c.active_call_id = null;
      c.lease_expires_ms = null;
      for (const callId of Object.keys(ledger.inflight)) {
        const inf = ledger.inflight[callId];
        if (inf && inf.kind === "verify" && inf.condition_id === c.id) delete ledger.inflight[callId];
      }
      reconcile(root, ledger);
      saveLedger(root, ledger);
      return json({
        ok: true,
        run_id: ledger.run_id,
        condition_id: c.id,
        status: c.status,
        phase: ledger.phase,
        next: nextStep(root, ledger),
      });
    },
  });

  const waitTool = tool({
    description: "Wait until the loop can proceed or the timeout expires.",
    args: { run_id: z.string().optional(), timeout_s: z.number().optional() },
    async execute(args, ctx) {
      let timeout = Number(args.timeout_s === undefined ? WAIT_DEFAULT_S : args.timeout_s);
      if (!Number.isFinite(timeout)) timeout = WAIT_DEFAULT_S;
      timeout = Math.max(1, Math.min(WAIT_CAP_S, timeout));
      const deadline = Date.now() + timeout * 1000;
      let last = null;
      for (;;) {
        const ledger = loadRun(root, args.run_id, sid(ctx));
        if (!ledger) return fail("no_active_run", "no active verifier run for this session");
        if (reconcile(root, ledger)) saveLedger(root, ledger);
        const nx = nextStep(root, ledger);
        last = nx;
        if (nx.action !== "wait" || nx.can_proceed) {
          return json({
            ok: true,
            timed_out: false,
            run_id: ledger.run_id,
            phase: ledger.phase,
            action: nx.action,
            can_proceed: Boolean(nx.can_proceed),
            message: nx.message || "",
            condition_ids: nx.condition_ids || [],
            calls: nx.calls || [],
          });
        }
        if (Date.now() >= deadline) break;
        await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
      }
      const ledger = loadRun(root, args.run_id, sid(ctx));
      return json({
        ok: true,
        timed_out: true,
        run_id: ledger ? ledger.run_id : args.run_id,
        phase: ledger ? ledger.phase : null,
        action: last ? last.action : "wait",
        can_proceed: last ? Boolean(last.can_proceed) : false,
        message: last ? last.message || "" : "",
      });
    },
  });

  const reportTool = tool({
    description: "Report gate: true only when every condition is terminal and every checklist exists.",
    args: { run_id: z.string().optional() },
    async execute(args, ctx) {
      const ledger = loadRun(root, args.run_id, sid(ctx));
      if (!ledger) return fail("no_active_run", "no active verifier run for this session");
      if (reconcile(root, ledger)) saveLedger(root, ledger);
      const missing = [];
      const paths = [];
      for (const c of ledger.conditions) {
        const abs = checklistAbs(root, ledger, c);
        paths.push({ condition_id: c.id, path: abs });
        const listed = c.status === "pass" || c.status === "fail";
        if (listed && !checklistPresent(root, ledger, c)) missing.push({ condition_id: c.id, path: abs });
      }
      const terminal = allConditionsTerminal(ledger);
      const allPass = allConditionsPass(ledger);
      const zero = ledger.conditions.length === 0;
      const canReport = terminal && missing.length === 0;
      const evidenceOk =
        !ledger.applied ||
        (typeof ledger.applied_evidence === "string" &&
          ledger.applied_evidence !== "" &&
          fileSize(ledger.applied_evidence) > 0);
      const complete = canReport && allPass && ((ledger.applied && evidenceOk) || zero);
      if (canReport) {
        ledger.reported_at = nowIso();
        if (complete) ledger.phase = "done";
        else if (allPass && !ledger.applied && !zero) ledger.phase = "apply";
        else ledger.phase = "report";
        saveLedger(root, ledger);
      }
      return json({
        ok: true,
        run_id: ledger.run_id,
        can_report: canReport,
        complete,
        terminal,
        all_pass: allPass,
        applied: Boolean(ledger.applied),
        phase: ledger.phase,
        table: table(ledger),
        missing_checklists: missing,
        checklist_paths: paths,
      });
    },
  });

  const stopTool = tool({
    description: "Stop a run. Requires a USER_STOP marker file or VTL_USER_STOP=1.",
    args: { run_id: z.string().optional(), reason: z.string() },
    async execute(args, ctx) {
      const ledger = loadRun(root, args.run_id, sid(ctx));
      if (!ledger) return fail("no_active_run", "no active verifier run for this session");
      const marker = path.join(runRoot(root, ledger.run_id), "USER_STOP");
      const userOk = fs.existsSync(marker) || process.env.VTL_USER_STOP === "1";
      if (!userOk) return fail("stop_requires_user_marker", "create " + marker + " or set VTL_USER_STOP=1 to stop");
      for (const c of ledger.conditions) {
        if (c.status !== "pass" && c.status !== "fail" && c.status !== "blocked") {
          c.status = "blocked";
          c.reason = "user_stop";
        }
      }
      ledger.user_stop = true;
      ledger.stop_reason = args.reason;
      ledger.phase = "aborted";
      pushEvent(ledger, "user_stop", { reason: args.reason });
      saveLedger(root, ledger);
      return json({ ok: true, run_id: ledger.run_id, phase: ledger.phase, table: table(ledger) });
    },
  });

  const closeTool = tool({
    description: "Close a terminal run after it was reported: all conditions terminal, report recorded, every pass/fail checklist present.",
    args: { run_id: z.string().optional(), reason: z.string().optional() },
    async execute(args, ctx) {
      const ledger = loadRun(root, args.run_id, sid(ctx));
      if (!ledger) return fail("no_active_run", "no active verifier run for this session");
      if (reconcile(root, ledger)) saveLedger(root, ledger);
      if (!isActive(ledger)) return fail("run_not_active", "run " + ledger.run_id + " is not active");
      if (!allConditionsTerminal(ledger)) {
        return fail("conditions_not_terminal", "every condition must be pass, fail, or blocked");
      }
      if (typeof ledger.reported_at !== "string" || ledger.reported_at === "") {
        return fail("report_required", "call verifier_loop_report before closing");
      }
      for (const c of ledger.conditions) {
        if ((c.status === "pass" || c.status === "fail") && !checklistPresent(root, ledger, c)) {
          return fail("checklist_missing", "condition " + c.id + " has no checklist");
        }
      }
      ledger.phase = "closed";
      ledger.closed_at = nowIso();
      ledger.closed_by = "agent";
      ledger.close_reason = args.reason || "";
      pushEvent(ledger, "agent_close", { reason: ledger.close_reason });
      saveLedger(root, ledger);
      return json({ ok: true, run_id: ledger.run_id, phase: ledger.phase, table: table(ledger) });
    },
  });

  const requeueTool = tool({
    description: "Return a condition to verifiers when its checklist is missing, so it can be verified again.",
    args: { run_id: z.string().optional(), condition_id: z.string() },
    async execute(args, ctx) {
      const ledger = loadRun(root, args.run_id, sid(ctx));
      if (!ledger) return fail("no_active_run", "no active verifier run for this session");
      if (ledger.user_stop) return fail("user_stopped", "the run was stopped by the user");
      const c = getCondition(ledger, args.condition_id);
      if (!c) return fail("unknown_condition", "no condition " + args.condition_id);
      if (checklistPresent(root, ledger, c)) {
        return fail("checklist_present", "condition " + c.id + " already has a checklist");
      }
      c.status = "retryable";
      c.verdict = null;
      c.reason = "requeue_no_checklist";
      c.token = null;
      c.token_hash = null;
      ledger.batch = null;
      ledger.phase = "verifiers";
      pushEvent(ledger, "requeued", { condition_id: c.id });
      saveLedger(root, ledger);
      return json({ ok: true, run_id: ledger.run_id, condition_id: c.id, status: c.status, phase: ledger.phase });
    },
  });

  const lastInjectAt = new Map();
  // Progress gate: sessions that have written a non-empty todo list. Kept per
  // plugin instance; the todo contract is per session, not per run.
  const sessionsWithTodo = new Set();

  const beforeHook = async (input, output) => {
    const sessionID = input && input.sessionID;
    const toolName = input && input.tool;
    const args = (output && output.args) || {};

    // Mark on a non-empty todowrite before the ledger lookup, so a lead may
    // write its todo list either before or after verifier_loop_open.
    if (toolName === "todowrite") {
      const list = Array.isArray(args.todos)
        ? args.todos
        : Array.isArray(args.items)
          ? args.items
          : null;
      if (list && list.length > 0 && typeof sessionID === "string" && sessionID !== "") {
        sessionsWithTodo.add(sessionID);
      }
    }

    const ledger = findActiveBySession(root, sessionID);
    if (!ledger) return;

    if (toolName === "todowrite") {
      let openCount = 0;
      for (const c of ledger.conditions) if (!TERMINAL_STATUS.has(c.status)) openCount++;
      if (openCount > 0 && Array.isArray(args.todos) && args.todos.length === 0) {
        throw toolError("todo_clear_blocked", "conditions are still open; keep one condition item per todowrite");
      }
      if (Array.isArray(args.todos)) {
        for (const todo of args.todos) {
          const id = todoConditionId(todo && todo.content);
          if (!id) continue;
          const c = getCondition(ledger, id);
          if (!c) continue;
          const st = String((todo && todo.status) || "").toLowerCase();
          if ((st === "completed" || st === "cancelled") && !TERMINAL_STATUS.has(c.status)) {
            throw toolError("condition_todo_blocked", id + " is still " + c.status + "; only the verifier verdict moves it");
          }
        }
      }
      return;
    }

    if (toolName === "question") {
      const nx = nextStep(root, ledger);
      if (nx.can_proceed) {
        throw toolError("question_blocked", "next actions exist: " + nx.action + ". Execute them.");
      }
      return;
    }

    if (toolName !== "task") return;

    const parsed = parseEnvelope(args.prompt);
    if (!parsed.ok) {
      throw toolError(parsed.error.code, parsed.error.message + " Add the VTL line as the first non-empty line.");
    }
    const env = parsed.envelope;
    if (env.run_id !== ledger.run_id) {
      throw toolError("run_mismatch", "envelope run_id does not match the active run");
    }

    const callID = String((input && input.callID) || crypto.randomUUID());
    const now = Date.now();

    if (env.phase === "work") {
      if (ledger.phase === "workers") {
        const released = releaseSupersededWork(ledger, callID);
        if (released.length > 0) {
          pushEvent(ledger, "stale_work_released", { units: released, reason: "superseded" });
        }
        // Phase 1: provisional. `running` is written only after child evidence
        // (a session.created child, or a successful task result in the after hook).
        const lease = dispatchLeaseMs();
        ledger.work.units.push({
          id: callID,
          round: ledger.round,
          status: DISPATCHING,
          started_ms: now,
          running_at: null,
          ended_ms: null,
          reason: null,
          lease_expires_ms: now + lease,
          child_id: null,
        });
        ledger.inflight[callID] = {
          kind: "work",
          state: DISPATCHING,
          started_ms: now,
          lease_expires_ms: now + lease,
          pid: PROCESS_PID,
          boot_id: PROCESS_BOOT,
        };
        pushEvent(ledger, "dispatch_started", { kind: "work", call_id: callID });
        saveLedger(root, ledger);
        return;
      }
      if (ledger.phase === "apply") {
        if (!allConditionsPass(ledger) || ledger.applied) {
          throw toolError("apply_not_allowed", "apply requires every condition pass and applied:false");
        }
        for (const key of Object.keys(ledger.inflight)) {
          const inf = ledger.inflight[key];
          if (inf && inf.kind === "apply" && key !== callID) delete ledger.inflight[key];
        }
        const applyLease = dispatchLeaseMs();
        ledger.inflight[callID] = {
          kind: "apply",
          started_ms: now,
          lease_expires_ms: now + applyLease,
          pid: PROCESS_PID,
          boot_id: PROCESS_BOOT,
        };
        saveLedger(root, ledger);
        return;
      }
      throw toolError("work_wrong_phase", "work is not allowed in phase " + ledger.phase);
    }

    if (env.phase === "verify") {
      if (ledger.phase !== "verifiers") {
        throw toolError("verify_wrong_phase", "verify is not allowed in phase " + ledger.phase);
      }
      const c = getCondition(ledger, env.condition);
      if (!c) throw toolError("unknown_condition", "no condition " + String(env.condition));
      if (!ledger.batch || indexOf(ledger.batch.ids, c.id) === -1) {
        throw toolError("not_in_batch", "condition " + c.id + " is not in the open batch");
      }
      if (LIVE_DISPATCH_STATUS.has(c.status)) {
        let staleCall = null;
        for (const key of Object.keys(ledger.inflight)) {
          const inf = ledger.inflight[key];
          if (inf && inf.kind === "verify" && inf.condition_id === c.id && key !== callID) staleCall = key;
        }
        if (staleCall === null) {
          throw toolError("condition_not_verifiable", "condition " + c.id + " is " + c.status);
        }
        delete ledger.inflight[staleCall];
        c.status = "retryable";
        c.reason = "superseded";
        c.active_call_id = null;
        pushEvent(ledger, "stale_verify_released", { condition_id: c.id });
      }
      if (c.status !== "ready" && c.status !== "retryable") {
        throw toolError("condition_not_verifiable", "condition " + c.id + " is " + c.status);
      }
      const expected =
        typeof c.token_hash === "string" && c.token_hash !== ""
          ? c.token_hash
          : c.token
            ? crypto.createHash("sha256").update(String(c.token), "utf8").digest("hex")
            : null;
      const presented = crypto.createHash("sha256").update(String(env.token), "utf8").digest("hex");
      if (!expected || presented !== expected) {
        throw toolError("invalid_token", "token does not match the dispatched condition");
      }
      if ((c.dispatch_failures || 0) >= MAX_DISPATCH_FAILURES) {
        throw toolError(
          "dispatch_failure_limit",
          c.id + " failed to start " + c.dispatch_failures + " times. Restart the OpenCode TUI to clear the live-descendant cap, then open a new run."
        );
      }
      // Phase 1: provisional. Phase 2 (running) happens only on child evidence.
      const lease = dispatchLeaseMs();
      c.status = DISPATCHING;
      c.dispatched_at = nowIso();
      c.active_call_id = callID;
      c.lease_expires_ms = now + lease;
      ledger.inflight[callID] = {
        kind: "verify",
        condition_id: c.id,
        state: DISPATCHING,
        started_ms: now,
        lease_expires_ms: now + lease,
        pid: PROCESS_PID,
        boot_id: PROCESS_BOOT,
      };
      pushEvent(ledger, "dispatch_started", { kind: "verify", condition_id: c.id, call_id: callID });
      saveLedger(root, ledger);
      return;
    }
  };

  const afterHook = async (input, output) => {
    const ledger = findActiveBySession(root, input && input.sessionID);
    if (!ledger) return;
    const args = (input && input.args) || {};
    const parsed = parseEnvelope(args.prompt);
    if (!parsed.ok) return;
    const callID = String((input && input.callID) || "");
    const inf = ledger.inflight[callID];
    if (!inf) return;

    const outcome = classifyTaskOutcome(output);

    if (inf.kind === "work") {
      const unit = ledger.work.units.find((u) => u.id === callID);
      if (outcome.failed) {
        if (unit) {
          unit.status = "retryable";
          unit.reason = outcome.reason;
          unit.failure_code = outcome.code;
          unit.ended_ms = Date.now();
          unit.lease_expires_ms = null;
        }
        pushEvent(ledger, "dispatch_failed", { call_id: callID, code: outcome.code, reason: outcome.reason });
      } else if (unit && LIVE_DISPATCH_STATUS.has(unit.status)) {
        // Phase 2: the task returned, so the child existed and finished.
        unit.status = "running";
        unit.running_at = Date.now();
        unit.child_id = unit.child_id || null;
        pushEvent(ledger, "dispatch_confirmed", { call_id: callID, kind: "work" });
        unit.status = "done";
        unit.ended_ms = Date.now();
        unit.lease_expires_ms = null;
      }
      delete ledger.inflight[callID];
      reconcile(root, ledger);
      saveLedger(root, ledger);
      return;
    }

    if (inf.kind === "apply") {
      if (outcome.failed) {
        delete ledger.inflight[callID];
        pushEvent(ledger, "dispatch_failed", { call_id: callID, code: outcome.code, reason: outcome.reason });
        reconcile(root, ledger);
        saveLedger(root, ledger);
        return;
      }
      const reportPath = path.join(runRoot(root, ledger.run_id), "apply-report.json");
      const report = readJson(reportPath);
      const changed = (
        report && !report.__corrupt && Array.isArray(report.changed_files) ? report.changed_files : []
      ).filter((f) => typeof f === "string" && f.trim() !== "");
      delete ledger.inflight[callID];
      if (changed.length > 0) {
        ledger.applied = true;
        ledger.applied_evidence = reportPath;
        ledger.phase = "report";
        pushEvent(ledger, "applied", { changed_files: changed.length });
      } else {
        ledger.applied = false;
        ledger.applied_evidence = null;
        ledger.phase = "apply";
        pushEvent(ledger, "apply_unverified", null);
      }
      saveLedger(root, ledger);
      return;
    }

    if (inf.kind === "verify") {
      const c = getCondition(ledger, inf.condition_id);
      if (outcome.failed) {
        if (c && LIVE_DISPATCH_STATUS.has(c.status)) {
          c.dispatch_failures = (c.dispatch_failures || 0) + 1;
          c.failure_code = outcome.code;
          c.lease_expires_ms = null;
          c.active_call_id = null;
          if (c.dispatch_failures >= MAX_DISPATCH_FAILURES) {
            c.status = "blocked";
            c.verdict = null;
            c.reason = "dispatch failed " + c.dispatch_failures + " times: " + outcome.reason;
            c.settled_at = nowIso();
            c.failure_code = "dispatch_failure_limit";
            for (const other of ledger.conditions) {
              if (!TERMINAL_STATUS.has(other.status)) {
                other.status = "blocked";
                other.reason = "run aborted: dispatch_failure_limit";
                other.settled_at = nowIso();
              }
            }
            ledger.phase = "aborted";
            pushEvent(ledger, "run_aborted", { condition_id: c.id, reason: "dispatch_failure_limit" });
          } else {
            c.status = "retryable";
            c.reason = outcome.reason;
          }
        }
        pushEvent(ledger, "dispatch_failed", { call_id: callID, condition_id: inf.condition_id, code: outcome.code, reason: outcome.reason });
      } else if (c && LIVE_DISPATCH_STATUS.has(c.status)) {
        // Phase 2: the child existed. It finished without a verdict, so retry.
        c.status = "running";
        c.running_at = nowIso();
        pushEvent(ledger, "dispatch_confirmed", { call_id: callID, kind: "verify", condition_id: c.id });
        c.status = "retryable";
        c.reason = "no verdict recorded";
        c.lease_expires_ms = null;
        c.active_call_id = null;
      }
      delete ledger.inflight[callID];
      reconcile(root, ledger);
      saveLedger(root, ledger);
      return;
    }

    delete ledger.inflight[callID];
    saveLedger(root, ledger);
  };

  const onSessionIdle = async (event) => {
    const props = (event && event.properties) || {};
    const sessionID = props.sessionID || (props.info && props.info.sessionID) || (props.info && props.info.id);
    if (!sessionID) return;
    const ledger = findActiveBySession(root, sessionID);
    if (!ledger) return;
    if (reconcile(root, ledger)) saveLedger(root, ledger);
    if (!isActive(ledger)) return;
    if (ledger.applied && allConditionsPass(ledger)) return;
    const now = Date.now();
    const last = lastInjectAt.get(sessionID);
    if (now - (last === undefined ? 0 : last) < INJECT_THROTTLE_MS) return;
    if (Number(ledger.injections === undefined ? 0 : ledger.injections) >= MAX_INJECTIONS) return;
    const nx = nextStep(root, ledger);
    if (!nx.can_proceed) return;
    let label = "";
    if (nx.action === "work") label = "work";
    else if (nx.action === "begin_dispatch") label = "verify";
    else if (nx.action === "apply") label = "apply";
    else if (nx.action === "report") label = "report";
    else return;
    const cells = [];
    for (const c of ledger.conditions) cells.push(c.id + " " + c.status);
    const rows = cells.length > 0 ? cells.join(" | ") : "(no conditions - verification skipped)";
    const text =
      "[VERIFIER LOOP] run=" + ledger.run_id + " phase=" + ledger.phase + "\n" +
      rows + "\n" +
      "NEXT: " + label + "\n" +
      'Call verifier_loop_next({run_id:"' + ledger.run_id + '"}) for the exact calls.';
    ledger.injections = Number(ledger.injections === undefined ? 0 : ledger.injections) + 1;
    ledger.last_injected_at = nowIso();
    lastInjectAt.set(sessionID, now);
    saveLedger(root, ledger);
    const session = client && client.session;
    if (!session) return;
    const payload = {
      path: { id: sessionID },
      body: { parts: [{ type: "text", text, synthetic: true }] },
      query: { directory: root },
    };
    try {
      if (typeof session.promptAsync === "function") await session.promptAsync(payload);
      else if (typeof session.prompt === "function") await session.prompt(payload);
    } catch {}
    return;
  };

  // Child evidence: a session created under the run's owner is the only runtime
  // proof that a provisional `dispatching` slot really got a child. This moves
  // the slot to `running`; without it (or an after-hook success) a slot stays
  // provisional and its lease decides what happens next.
  const onSessionEvent = async (event) => {
    if (!event || event.type !== "session.created") return;
    const props = event.properties || {};
    const info = props.info || props.session || null;
    if (!info) return;
    const parentID =
      typeof info.parentID === "string" ? info.parentID : typeof info.parentId === "string" ? info.parentId : "";
    const childID = typeof info.id === "string" ? info.id : "";
    if (parentID === "" || childID === "") return;
    const ledger = findActiveBySession(root, parentID);
    if (!ledger) return;
    let changed = false;
    const live = (inf) => !!inf && inf.boot_id === PROCESS_BOOT && Number(inf.pid) === PROCESS_PID;
    for (const unit of ledger.work.units) {
      if (unit.status !== DISPATCHING) continue;
      const inf = ledger.inflight[unit.id];
      if (!live(inf)) continue;
      unit.status = "running";
      unit.running_at = Date.now();
      unit.child_id = childID;
      if (inf) inf.state = "running";
      pushEvent(ledger, "dispatch_confirmed", { unit: unit.id, child_id: childID });
      changed = true;
      break;
    }
    if (!changed) {
      for (const c of ledger.conditions) {
        if (c.status !== DISPATCHING) continue;
        const inf = c.active_call_id ? ledger.inflight[c.active_call_id] : null;
        if (!live(inf)) continue;
        c.status = "running";
        c.running_at = nowIso();
        c.child_id = childID;
        inf.state = "running";
        pushEvent(ledger, "dispatch_confirmed", { condition_id: c.id, child_id: childID });
        changed = true;
        break;
      }
    }
    if (changed) saveLedger(root, ledger);
  };

  return {
    tool: {
      verifier_loop_open: openTool,
      verifier_loop_status: statusTool,
      verifier_loop_next: nextTool,
      verifier_loop_begin_dispatch: beginDispatchTool,
      verifier_loop_record_verdict: recordVerdictTool,
      verifier_loop_wait: waitTool,
      verifier_loop_report: reportTool,
      verifier_loop_stop: stopTool,
      verifier_loop_close: closeTool,
      verifier_loop_requeue: requeueTool,
    },
    "tool.execute.before": beforeHook,
    "tool.execute.after": afterHook,
    event: async ({ event }) => {
      if (event && event.type === "session.idle") await onSessionIdle(event);
      else await onSessionEvent(event);
    },
  };
};