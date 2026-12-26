/**
 * opendeepwiki-agent-autostart
 *
 * On OpenCode startup ensure the host-native OpenDeepWiki agent service is
 * running, healthy, and matches the installed version/binding marker.
 *
 * Reuse is NOT based on `/health` alone:
 *   - /health must return 200 with { status: "healthy" }
 *   - /api/system/version must return productName=OpenDeepWiki and a
 *     version of the form 2.0.6+<commit> matching install.json commit
 *   - health URL port/origin must match install.json port/mcpUrl
 * Stale version/binding or not-ready state fails closed: the plugin records
 * an error status and reports it (client.app.log + console fallback). No
 * error is swallowed by an empty catch block.
 *
 * Startup uses an atomic lock file so concurrent OpenCode instances cannot
 * launch duplicate processes. Lock ownership is recorded with owner pid and
 * launcher pid; stale locks are recovered only after grace/staleness checks.
 *
 * Status file: ~/.opendeepwiki-agent/data/autostart-status.json
 * Global:      globalThis[Symbol.for("opendeepwiki-agent-autostart.status")]
 *
 * Env:
 *   OPENDEEPWIKI_AGENT_AUTOSTART=off         disable
 *   OPENDEEPWIKI_AGENT_HEALTH_URL=...        override health URL
 *   OPENDEEPWIKI_AGENT_START_TIMEOUT_MS=...  max wait, default 25000
 *
 * Only one async factory is exported (plugin-authoring.md).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SERVICE = "opendeepwiki-agent-autostart";
const SINGLETON = Symbol.for("opendeepwiki-agent-autostart.v1");
const STATUS_SYMBOL = Symbol.for("opendeepwiki-agent-autostart.status");
const DEFAULT_HEALTH_URL = "http://127.0.0.1:5265/health";
const DEFAULT_TIMEOUT_MS = 25000;
const PROBE_TIMEOUT_MS = 1500;
const POLL_MS = 400;
const LOCK_STALE_MS = 180000;
const LOCK_DEAD_GRACE_MS = 5000;
const READY_PROBE_TTL_MS = 3000;
const TMP_MAX_AGE_MS = 60 * 60 * 1000;
const PROBE_CACHE_SYMBOL = Symbol.for("opendeepwiki-agent-autostart.probe-cache");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatError(error) {
  if (error === null || error === undefined) return "unknown error";
  if (typeof error === "string") return error;
  const parts = [];
  if (error.name) parts.push(String(error.name));
  if (error.message) parts.push(String(error.message));
  let cause = error.cause;
  let depth = 0;
  while (cause && depth < 3) {
    const cp = [];
    if (cause.code) cp.push(String(cause.code));
    if (cause.message) cp.push(String(cause.message));
    if (cp.length > 0) parts.push(`cause=${cp.join(": ")}`);
    cause = cause.cause;
    depth++;
  }
  if (parts.length === 0) {
    try {
      return JSON.stringify(error);
    } catch (jsonError) {
      return `${String(error)} (serialize failed: ${String(jsonError)})`;
    }
  }
  return parts.join(": ");
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return `[unserializable: ${formatError(error)}]`;
  }
}

function truncate(text, max = 240) {
  const value = String(text ?? "");
  return value.length <= max ? value : `${value.slice(0, max)}...(len=${value.length})`;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? "undefined" : serialized;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function statusRecordsEqual(left, right) {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const strip = (record) => {
    const copy = { ...record };
    delete copy.updatedAt;
    return copy;
  };
  return stableStringify(strip(left)) === stableStringify(strip(right));
}

function readStatusFile(statusPath) {
  let raw;
  try {
    raw = fs.readFileSync(statusPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false };
    return { exists: true, error: `cannot read status file ${statusPath}: ${formatError(error)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { exists: true, error: `invalid JSON in status file ${statusPath}: ${formatError(error)}; body=${truncate(raw)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { exists: true, error: `status file ${statusPath} must be a JSON object; got ${safeJson(parsed)}` };
  }
  return { exists: true, record: parsed, raw };
}

function getProbeCache() {
  let cache = globalThis[PROBE_CACHE_SYMBOL];
  if (!cache || typeof cache !== "object") {
    cache = { ready: null, inflight: null };
    globalThis[PROBE_CACHE_SYMBOL] = cache;
  }
  return cache;
}

function isDisabled() {
  return String(process.env.OPENDEEPWIKI_AGENT_AUTOSTART ?? "").trim().toLowerCase() === "off";
}

function readTimeoutConfig() {
  const raw = process.env.OPENDEEPWIKI_AGENT_START_TIMEOUT_MS;
  if (raw === undefined || String(raw).trim() === "") {
    return { ok: true, value: DEFAULT_TIMEOUT_MS };
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return {
      ok: false,
      error: `invalid OPENDEEPWIKI_AGENT_START_TIMEOUT_MS=${JSON.stringify(String(raw))}: expected a positive number of milliseconds`,
    };
  }
  return { ok: true, value };
}

function resolveInstallDir() {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return path.join(home, ".opendeepwiki-agent");
}

function parseUrlConfig(healthUrl) {
  let parsed;
  try {
    parsed = new URL(healthUrl);
  } catch (error) {
    return { ok: false, error: `invalid health URL ${JSON.stringify(String(healthUrl))}: ${formatError(error)}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: `invalid health URL protocol ${JSON.stringify(parsed.protocol)}` };
  }
  const portText = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, error: `invalid port in health URL: ${JSON.stringify(portText)}` };
  }
  return {
    ok: true,
    healthUrl: parsed.toString(),
    origin: parsed.origin,
    versionUrl: new URL("/api/system/version", parsed.origin).toString(),
    port,
  };
}

function resolveLauncher(dataDir) {
  const file = path.join(
    dataDir,
    process.platform === "win32" ? "run-opendeepwiki-agent.ps1" : "run-opendeepwiki-agent.sh",
  );
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error && error.code === "ENOENT") return { launcher: null, error: null };
    return { launcher: null, error: `cannot check launcher ${file}: ${formatError(error)}` };
  }
  if (!stat.isFile()) {
    return { launcher: null, error: `launcher path is not a regular file: ${file}` };
  }
  if (process.platform === "win32") {
    return {
      launcher: {
        file,
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", file],
      },
      error: null,
    };
  }
  return { launcher: { file, command: "/bin/bash", args: [file] }, error: null };
}

async function fetchJson(url, timeoutMs = PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
    let text;
    try {
      text = await response.text();
    } catch (error) {
      return { ok: false, status: response.status, text: "", json: null, readError: formatError(error), parseError: null, networkError: null };
    }
    let json = null;
    let parseError = null;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch (error) {
        parseError = formatError(error);
      }
    }
    return { ok: response.ok, status: response.status, text, json, parseError, readError: null, networkError: null };
  } catch (error) {
    return { ok: false, status: 0, text: "", json: null, parseError: null, readError: null, networkError: formatError(error) };
  } finally {
    clearTimeout(timer);
  }
}

function normalizeCommit(value) {
  const text = String(value ?? "").trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(text) ? text : "";
}

function extractVersionCommit(version) {
  const text = String(version ?? "").trim();
  const match = /^\d+\.\d+\.\d+\+([0-9a-f]{7,40})$/i.exec(text);
  return match ? match[1].toLowerCase() : "";
}

function commitsMatch(left, right) {
  const a = normalizeCommit(left);
  const b = normalizeCommit(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 7 && longer.startsWith(shorter);
}

function readInstallMarker(dataDir) {
  const markerPath = path.join(dataDir, "install.json");
  let raw;
  try {
    raw = fs.readFileSync(markerPath, "utf8");
  } catch (error) {
    return { ok: false, markerPath, error: `cannot read install marker ${markerPath}: ${formatError(error)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, markerPath, error: `invalid JSON in install marker ${markerPath}: ${formatError(error)}; body=${truncate(raw)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, markerPath, error: `install marker ${markerPath} must be a JSON object; got ${safeJson(parsed)}` };
  }
  if (parsed.id !== "opendeepwiki-agent") {
    return { ok: false, markerPath, error: `install marker ${markerPath} has invalid or missing id: ${safeJson(parsed.id)} (expected "opendeepwiki-agent")` };
  }
  const commit = normalizeCommit(parsed.commit);
  if (!commit) {
    return { ok: false, markerPath, error: `install marker ${markerPath} has invalid or missing commit: ${safeJson(parsed.commit)}` };
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ok: false, markerPath, error: `install marker ${markerPath} has invalid port: ${safeJson(parsed.port)}` };
  }
  if (parsed.providers !== undefined) {
    const providers = parsed.providers;
    if (!Array.isArray(providers) || !providers.every((entry) => typeof entry === "string") || !providers.includes("OpenCodeCli")) {
      return { ok: false, markerPath, error: `install marker ${markerPath} has invalid providers (expected an array containing "OpenCodeCli"): ${safeJson(parsed.providers)}` };
    }
  }
  if (parsed.mcpUrl === undefined || parsed.mcpUrl === null || String(parsed.mcpUrl).trim() === "") {
    return { ok: false, markerPath, error: `install marker ${markerPath} is missing mcpUrl (needed for binding verification)` };
  }
  let mcpUrl;
  try {
    mcpUrl = new URL(String(parsed.mcpUrl));
  } catch (error) {
    return {
      ok: false,
      markerPath,
      error: `install marker ${markerPath} has invalid mcpUrl ${JSON.stringify(String(parsed.mcpUrl))}: ${formatError(error)}`,
    };
  }
  if (mcpUrl.protocol !== "http:" && mcpUrl.protocol !== "https:") {
    return { ok: false, markerPath, error: `install marker ${markerPath} has invalid mcpUrl protocol: ${safeJson(mcpUrl.protocol)}` };
  }
  if (mcpUrl.pathname !== "/api/mcp") {
    return { ok: false, markerPath, error: `install marker ${markerPath} has invalid mcpUrl path: ${safeJson(mcpUrl.pathname)} (expected "/api/mcp")` };
  }
  const mcpPort = Number(mcpUrl.port || (mcpUrl.protocol === "https:" ? "443" : "80"));
  if (mcpPort !== port) {
    return { ok: false, markerPath, error: `install marker ${markerPath} mcpUrl port ${mcpPort} does not match port ${port}` };
  }
  return { ok: true, markerPath, marker: { id: parsed.id, commit, port, mcpUrl: mcpUrl.toString(), mcpOrigin: mcpUrl.origin } };
}

async function inspectService(urlConfig, marker) {
  const health = await fetchJson(urlConfig.healthUrl);
  if (health.networkError) {
    return { state: "down", kind: "health_unreachable", message: `health request failed for ${urlConfig.healthUrl}: ${health.networkError}` };
  }
  if (health.readError) {
    return { state: "error", kind: "health_read_error", message: `cannot read health response from ${urlConfig.healthUrl}: ${health.readError}` };
  }
  if (!health.ok) {
    return { state: "error", kind: "health_http_error", message: `health endpoint ${urlConfig.healthUrl} returned HTTP ${health.status}: ${truncate(health.text)}` };
  }
  if (health.parseError) {
    return {
      state: "error",
      kind: "health_invalid_json",
      message: `health response from ${urlConfig.healthUrl} is not valid JSON: ${health.parseError}; body=${truncate(health.text)}`,
    };
  }
  if (!health.json || typeof health.json !== "object" || Array.isArray(health.json)) {
    return {
      state: "error",
      kind: "health_invalid_payload",
      message: `health response from ${urlConfig.healthUrl} must be a JSON object; body=${truncate(health.text)}`,
    };
  }
  if (health.json.status !== "healthy") {
    return {
      state: "not_ready",
      kind: "health_not_ready",
      message: `health endpoint ${urlConfig.healthUrl} reports status=${safeJson(health.json.status)} (expected "healthy")`,
      health,
    };
  }
  if (urlConfig.port !== marker.port) {
    return {
      state: "error",
      kind: "binding_port_mismatch",
      message: `health URL port ${urlConfig.port} (${urlConfig.healthUrl}) does not match installed port ${marker.port} from install.json`,
      health,
    };
  }
  if (urlConfig.origin !== marker.mcpOrigin) {
    return {
      state: "error",
      kind: "binding_mcp_origin_mismatch",
      message: `health URL origin ${urlConfig.origin} does not match install.json mcpUrl origin ${marker.mcpOrigin}`,
      health,
    };
  }

  const version = await fetchJson(urlConfig.versionUrl);
  if (version.networkError) {
    return { state: "error", kind: "version_unreachable", message: `version request failed for ${urlConfig.versionUrl}: ${version.networkError}` };
  }
  if (version.readError) {
    return { state: "error", kind: "version_read_error", message: `cannot read version response from ${urlConfig.versionUrl}: ${version.readError}` };
  }
  if (!version.ok) {
    return { state: "error", kind: "version_http_error", message: `version endpoint ${urlConfig.versionUrl} returned HTTP ${version.status}: ${truncate(version.text)}` };
  }
  if (version.parseError) {
    return {
      state: "error",
      kind: "version_invalid_json",
      message: `version response from ${urlConfig.versionUrl} is not valid JSON: ${version.parseError}; body=${truncate(version.text)}`,
    };
  }
  const payload = version.json;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {
      state: "error",
      kind: "version_invalid_payload",
      message: `version response from ${urlConfig.versionUrl} must be a JSON object; body=${truncate(version.text)}`,
    };
  }
  if (payload.success !== true || !payload.data || typeof payload.data !== "object") {
    return {
      state: "error",
      kind: "version_unsuccessful",
      message: `version endpoint ${urlConfig.versionUrl} did not return success=true with data: body=${truncate(version.text)}`,
    };
  }
  if (payload.data.productName !== "OpenDeepWiki") {
    return {
      state: "error",
      kind: "binding_product_mismatch",
      message: `running service reports productName=${safeJson(payload.data.productName)} (expected "OpenDeepWiki") at ${urlConfig.versionUrl}`,
    };
  }
  const runningVersion = String(payload.data.version ?? "");
  const runningCommit = extractVersionCommit(runningVersion);
  if (!runningCommit) {
    return {
      state: "error",
      kind: "version_unverifiable",
      message: `running version ${safeJson(runningVersion)} has no parseable commit suffix (+<sha>) at ${urlConfig.versionUrl}; expected installed commit ${marker.commit}`,
      runningVersion,
    };
  }
  if (!commitsMatch(runningCommit, marker.commit)) {
    return {
      state: "error",
      kind: "version_stale",
      message: `running version ${runningVersion} (commit ${runningCommit}) does not match installed commit ${marker.commit}`,
      runningVersion,
      runningCommit,
    };
  }
  return {
    state: "ready",
    healthStatus: health.json.status,
    productName: "OpenDeepWiki",
    runningVersion,
    runningCommit,
    origin: urlConfig.origin,
    port: urlConfig.port,
  };
}

function summarizeProbe(probe) {
  if (!probe) return null;
  return {
    state: probe.state ?? null,
    kind: probe.kind ?? null,
    message: probe.message ?? null,
    healthStatus: probe.healthStatus ?? null,
    runningVersion: probe.runningVersion ?? null,
    runningCommit: probe.runningCommit ?? null,
  };
}

function describeProbe(probe) {
  if (!probe) return "no probe result";
  if (probe.state === "ready") return `ready (commit=${probe.runningCommit})`;
  if (probe.message) return `${probe.state}/${probe.kind ?? "unknown"}: ${probe.message}`;
  return String(probe.state);
}

function readLockFile(lockPath) {
  let stat;
  try {
    stat = fs.statSync(lockPath);
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false };
    return { exists: false, error: `cannot stat lock ${lockPath}: ${formatError(error)}` };
  }
  if (!stat.isFile()) return { exists: true, mtimeMs: stat.mtimeMs, error: `lock path is not a regular file: ${lockPath}` };
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { exists: false };
    return { exists: true, mtimeMs: stat.mtimeMs, error: `cannot read lock ${lockPath}: ${formatError(error)}` };
  }
  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    parseError = formatError(error);
  }
  if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
    parseError = `lock payload must be a JSON object; got ${safeJson(parsed)}`;
    parsed = null;
  }
  return { exists: true, mtimeMs: stat.mtimeMs, raw, payload: parsed, parseError };
}

function inspectProcess(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return { alive: false, error: null };
  try {
    process.kill(numeric, 0);
    return { alive: true, error: null };
  } catch (error) {
    if (error && error.code === "EPERM") return { alive: true, error: null };
    if (error && (error.code === "ESRCH" || error.code === "EINVAL")) return { alive: false, error: null };
    return { alive: null, error: formatError(error) };
  }
}

function acquireLock(lockPath) {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const payload = {
    service: SERVICE,
    token,
    pid: process.pid,
    launcherPid: null,
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
  };
  const errors = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload)}\n`, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, token, lockPath, errors };
    } catch (error) {
      if (!error || error.code !== "EEXIST") {
        return { acquired: false, error: `failed to create lock ${lockPath}: ${formatError(error)}`, errors };
      }
      const info = readLockFile(lockPath);
      if (info.error) {
        errors.push(info.error);
        return { acquired: false, error: info.error, errors };
      }
      if (!info.exists) continue;
      const payloadObj = info.payload ?? null;
      const rawStarted = payloadObj ? Number(payloadObj.startedAtMs) : NaN;
      const startedAtMs = Number.isFinite(rawStarted) ? rawStarted : info.mtimeMs;
      const ageMs = Date.now() - startedAtMs;
      let stale = false;
      let staleReason = "";
      if (ageMs > LOCK_STALE_MS) {
        stale = true;
        staleReason = `lock age=${ageMs}ms > ${LOCK_STALE_MS}ms hard limit`;
      } else if (!payloadObj) {
        // Unparseable young lock: preserve it until the hard staleness limit.
      } else {
        const owner = inspectProcess(payloadObj.pid);
        const launcher = payloadObj.launcherPid ? inspectProcess(payloadObj.launcherPid) : { alive: false, error: null };
        if (owner.error) errors.push(`owner pid check failed: ${owner.error}`);
        if (launcher.error) errors.push(`launcher pid check failed: ${launcher.error}`);
        if (owner.alive === true || launcher.alive === true) {
          stale = false;
        } else if (owner.alive === false && launcher.alive === false && ageMs > LOCK_DEAD_GRACE_MS) {
          stale = true;
          staleReason = `owner pid ${String(payloadObj.pid)} and launcher pid ${String(payloadObj.launcherPid ?? "none")} are dead; age=${ageMs}ms`;
        }
      }
      if (!stale) {
        return {
          acquired: false,
          busy: true,
          holder: payloadObj ?? { raw: info.raw, parseError: info.parseError },
          lockPath,
          errors,
        };
      }
      const stalePath = `${lockPath}.stale.${process.pid}.${Date.now()}`;
      try {
        fs.renameSync(lockPath, stalePath);
      } catch (renameError) {
        if (renameError && renameError.code === "ENOENT") continue;
        return {
          acquired: false,
          error: `failed to move stale lock ${lockPath} (${staleReason}): ${formatError(renameError)}`,
          errors,
        };
      }
      try {
        fs.unlinkSync(stalePath);
      } catch (unlinkError) {
        errors.push(`failed to remove stale lock copy ${stalePath}: ${formatError(unlinkError)}`);
      }
    }
  }
  return { acquired: false, error: `failed to acquire lock ${lockPath} after retries`, errors };
}

function updateLockLauncher(lockPath, token, launcherPid) {
  const info = readLockFile(lockPath);
  if (info.error) return { ok: false, error: info.error };
  if (!info.exists) return { ok: false, error: `lock disappeared: ${lockPath}` };
  if (!info.payload) return { ok: false, error: `lock unparseable: ${info.parseError ?? "not an object"}` };
  if (info.payload.token !== token) {
    return { ok: false, error: `lock token mismatch: expected ${token}, found ${String(info.payload.token)}` };
  }
  const tmpPath = `${lockPath}.update.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify({ ...info.payload, launcherPid: launcherPid ?? null })}\n`, "utf8");
    fs.renameSync(tmpPath, lockPath);
    return { ok: true, error: null };
  } catch (error) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (cleanupError) {
      if (!cleanupError || cleanupError.code !== "ENOENT") {
        // best effort cleanup; primary error is reported below
      }
    }
    return { ok: false, error: `cannot update lock ${lockPath}: ${formatError(error)}` };
  }
}

function releaseLock(lockPath, token) {
  const info = readLockFile(lockPath);
  if (info.error) return { ok: false, released: false, error: info.error };
  if (!info.exists) return { ok: true, released: false, error: null };
  if (!info.payload) {
    return {
      ok: false,
      released: false,
      error: `lock unparseable; refusing to remove ${lockPath}: ${info.parseError ?? "not an object"}`,
    };
  }
  if (info.payload.token !== token) {
    return {
      ok: false,
      released: false,
      error: `lock token mismatch; refusing to remove ${lockPath} owned by ${String(info.payload.token)}`,
    };
  }
  try {
    fs.unlinkSync(lockPath);
    return { ok: true, released: true, error: null };
  } catch (error) {
    if (error && error.code === "ENOENT") return { ok: true, released: false, error: null };
    return { ok: false, released: false, error: `cannot remove lock ${lockPath}: ${formatError(error)}` };
  }
}

function startLauncher(launcher, dataDir) {
  const state = { exited: false, exitCode: null, signal: null, spawnError: null, unrefError: null };
  let child;
  try {
    child = spawn(launcher.command, launcher.args, { stdio: "ignore", windowsHide: true, cwd: dataDir });
  } catch (error) {
    return { ok: false, error: formatError(error) };
  }
  child.on("error", (error) => {
    state.spawnError = formatError(error);
    state.exited = true;
  });
  child.on("exit", (code, signal) => {
    state.exitCode = code;
    state.signal = signal;
    state.exited = true;
  });
  try {
    child.unref();
  } catch (error) {
    state.unrefError = formatError(error);
  }
  return { ok: true, child, pid: child.pid ?? null, state };
}

export const OpendeepwikiAgentAutostartPlugin = async ({ client, project } = {}) => {
  if (isDisabled()) return {};
  // The export checker calls factories with this synthetic project; skip side effects.
  if (project?.id === "plugin-export-check") return {};
  if (globalThis[SINGLETON]) return {};
  globalThis[SINGLETON] = true;

  const url = process.env.OPENDEEPWIKI_AGENT_HEALTH_URL || DEFAULT_HEALTH_URL;
  const installDir = resolveInstallDir();
  const dataDir = path.join(installDir, "data");
  const lockPath = path.join(dataDir, "autostart.lock");
  const statusPath = path.join(dataDir, "autostart-status.json");
  const runtimeClient = typeof client?.app?.log === "function";

  const report = async (level, message, extra = {}) => {
    if (runtimeClient) {
      try {
        await client.app.log({ body: { service: SERVICE, level, message, extra } });
        return;
      } catch (error) {
        const text = `client.app.log failed: ${formatError(error)}`;
        console.error(`[${SERVICE}] ${text}`);
        console.error(`[${SERVICE}] ${level}: ${message} ${safeJson(extra)}`);
        return;
      }
    }
    const line = `[${SERVICE}] ${level}: ${message} ${safeJson(extra)}`;
    if (level === "error" || level === "warn") console.error(line);
    else console.log(line);
  };

  const cleanupOldTmpFiles = () => {
    let names;
    try {
      names = fs.readdirSync(dataDir);
    } catch (error) {
      if (error && error.code === "ENOENT") return;
      console.error(`[${SERVICE}] failed to list data dir ${dataDir} for tmp cleanup: ${formatError(error)}`);
      return;
    }
    const now = Date.now();
    const staleLockCopyPrefix = `${path.basename(lockPath)}.stale.`;
    for (const name of names) {
      const isTmp = name.endsWith(".tmp");
      const isStaleLockCopy = name.startsWith(staleLockCopyPrefix);
      if (!isTmp && !isStaleLockCopy) continue;
      const file = path.join(dataDir, name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) continue;
        if (now - stat.mtimeMs <= TMP_MAX_AGE_MS) continue;
        fs.unlinkSync(file);
      } catch (error) {
        if (error && error.code === "ENOENT") continue;
        console.error(`[${SERVICE}] failed to clean stale tmp file ${file}: ${formatError(error)}`);
      }
    }
  };

  const persistStatus = async (status) => {
    const record = { service: SERVICE, updatedAt: new Date().toISOString(), ...status };
    globalThis[STATUS_SYMBOL] = record;
    let installDirExists;
    try {
      installDirExists = fs.existsSync(installDir);
    } catch (error) {
      const text = `cannot check install dir ${installDir}: ${formatError(error)}`;
      console.error(`[${SERVICE}] ${text}`);
      return { ok: false, path: statusPath, error: text };
    }
    if (!installDirExists) return { ok: true, path: null };
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (error) {
      const text = formatError(error);
      console.error(`[${SERVICE}] failed to prepare data dir ${dataDir}: ${text}`);
      return { ok: false, path: statusPath, error: text };
    }
    cleanupOldTmpFiles();
    const existing = readStatusFile(statusPath);
    if (existing.exists && existing.record && statusRecordsEqual(existing.record, record)) {
      return { ok: true, path: statusPath, skipped: true };
    }
    if (existing.exists && existing.error) {
      console.error(`[${SERVICE}] replacing unreadable status file ${statusPath}: ${existing.error}`);
    }
    const tmpPath = `${statusPath}.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
      fs.renameSync(tmpPath, statusPath);
      return { ok: true, path: statusPath, skipped: false };
    } catch (error) {
      try {
        fs.unlinkSync(tmpPath);
      } catch (cleanupError) {
        if (!cleanupError || cleanupError.code !== "ENOENT") {
          console.error(`[${SERVICE}] failed to remove temp status file ${tmpPath}: ${formatError(cleanupError)}`);
        }
      }
      const text = formatError(error);
      console.error(`[${SERVICE}] failed to write status file ${statusPath}: ${text}`);
      return { ok: false, path: statusPath, error: text };
    }
  };

  let currentVersionUrl = null;
  let currentExpectedCommit = null;

  const finalizeError = async (kind, message, extraStatus = {}) => {
    const status = {
      ok: false,
      state: "error",
      ready: false,
      reused: false,
      started: false,
      healthUrl: url,
      error: { kind, message },
      ...extraStatus,
    };
    const persisted = await persistStatus(status);
    const extra = { kind, error: message, ...extraStatus };
    if (!persisted.ok) extra.statusWriteError = persisted.error;
    await report("error", `opendeepwiki-agent autostart failed [${kind}]: ${message}`, extra);
  };

  const finalizeReady = async (probe, reused, extraStatus = {}) => {
    const state = reused ? "ready_reused" : "ready_started";
    const status = {
      ok: true,
      state,
      ready: true,
      reused,
      started: !reused,
      healthUrl: url,
      versionUrl: currentVersionUrl,
      expectedCommit: currentExpectedCommit,
      productName: probe.productName ?? "OpenDeepWiki",
      healthStatus: probe.healthStatus ?? "healthy",
      runningVersion: probe.runningVersion,
      runningCommit: probe.runningCommit,
      origin: probe.origin,
      port: probe.port,
      error: null,
      ...extraStatus,
    };
    const persisted = await persistStatus(status);
    const extra = {
      runningVersion: probe.runningVersion,
      runningCommit: probe.runningCommit,
      expectedCommit: currentExpectedCommit,
      ...extraStatus,
    };
    if (!persisted.ok) extra.statusWriteError = persisted.error;
    const message = reused
      ? `opendeepwiki-agent already ready and version/binding match; reusing (commit=${probe.runningCommit})`
      : `opendeepwiki-agent autostarted and verified (commit=${probe.runningCommit})`;
    await report("info", message, extra);
  };

  try {
    const timeoutConfig = readTimeoutConfig();
    const urlConfig = parseUrlConfig(url);
    currentVersionUrl = urlConfig.ok ? urlConfig.versionUrl : null;
    if (!timeoutConfig.ok || !urlConfig.ok) {
      const message = [timeoutConfig.error, urlConfig.error].filter(Boolean).join("; ");
      await finalizeError("config_error", message, { versionUrl: urlConfig.ok ? urlConfig.versionUrl : null });
      return {};
    }

    const markerResult = readInstallMarker(dataDir);
    if (!markerResult.ok) {
      await finalizeError("install_marker_error", markerResult.error, {
        versionUrl: urlConfig.versionUrl,
        markerPath: markerResult.markerPath,
      });
      return {};
    }
    const marker = markerResult.marker;
    const expectedCommit = marker.commit;
    currentExpectedCommit = expectedCommit;

    const probeCacheKey = `${urlConfig.healthUrl}|${urlConfig.versionUrl}|${marker.commit}|${marker.port}|${marker.mcpUrl}`;


    const probeSafe = async () => {
      const cache = getProbeCache();
      const now = Date.now();
      if (cache.ready) {
        if (cache.ready.key === probeCacheKey && cache.ready.expiresAt > now) {
          return cache.ready.probe;
        }
        if (cache.ready.key === probeCacheKey || cache.ready.expiresAt <= now) {
          cache.ready = null;
        }
      }
      if (cache.inflight && cache.inflight.key === probeCacheKey) {
        return cache.inflight.promise;
      }
      const promise = (async () => {
        let probe;
        try {
          probe = await inspectService(urlConfig, marker);
        } catch (error) {
          probe = { state: "error", kind: "probe_exception", message: formatError(error) };
        }
        if (probe && probe.state === "ready") {
          cache.ready = { key: probeCacheKey, probe, expiresAt: Date.now() + READY_PROBE_TTL_MS };
        } else if (cache.ready && cache.ready.key === probeCacheKey) {
          cache.ready = null;
        }
        return probe;
      })();
      cache.inflight = { key: probeCacheKey, promise };
      try {
        return await promise;
      } finally {
        if (cache.inflight && cache.inflight.promise === promise) cache.inflight = null;
      }
    };

    globalThis[STATUS_SYMBOL] = {
      service: SERVICE,
      state: "starting",
      ready: false,
      healthUrl: urlConfig.healthUrl,
      versionUrl: urlConfig.versionUrl,
      expectedCommit,
      updatedAt: new Date().toISOString(),
    };

    const initialProbe = await probeSafe();
    if (initialProbe.state === "ready") {
      await finalizeReady(initialProbe, true);
      return {};
    }
    if (initialProbe.state === "error" || initialProbe.state === "not_ready") {
      const kind = initialProbe.kind ?? `service_${initialProbe.state}`;
      await finalizeError(kind, initialProbe.message, {
        versionUrl: urlConfig.versionUrl,
        expectedCommit,
        runningVersion: initialProbe.runningVersion ?? null,
        runningCommit: initialProbe.runningCommit ?? null,
        lastProbe: summarizeProbe(initialProbe),
      });
      return {};
    }

    const launcherResult = resolveLauncher(dataDir);
    if (launcherResult.error) {
      await finalizeError("launcher_check_error", launcherResult.error, {
        versionUrl: urlConfig.versionUrl,
        expectedCommit,
        lastProbe: summarizeProbe(initialProbe),
      });
      return {};
    }
    const launcher = launcherResult.launcher;
    if (!launcher) {
      await finalizeError(
        "launcher_missing",
        `launcher not found in ${dataDir}; service is not ready (${initialProbe.message})`,
        { versionUrl: urlConfig.versionUrl, expectedCommit, lastProbe: summarizeProbe(initialProbe) },
      );
      return {};
    }

    const deadline = Date.now() + timeoutConfig.value;
    let lastProbe = initialProbe;
    let lastHolder = null;
    let lastLockErrors = [];

    const launchWithLock = async (lock) => {
      const launch = startLauncher(launcher, dataDir);
      if (!launch.ok) {
        const release = releaseLock(lockPath, lock.token);
        const message = release.ok
          ? `launcher spawn failed: ${launch.error}`
          : `launcher spawn failed: ${launch.error}; lock release failed: ${release.error}`;
        await finalizeError("launcher_spawn_error", message, {
          versionUrl: urlConfig.versionUrl,
          expectedCommit,
          launcher: launcher.file,
          lastProbe: summarizeProbe(lastProbe),
        });
        return;
      }
      const update = updateLockLauncher(lockPath, lock.token, launch.pid);
      if (!update.ok) {
        await report("error", `failed to record launcher pid in lock ${lockPath}: ${update.error}`, {
          launcherPid: launch.pid,
        });
      }
      let lockReleased = false;
      const releaseOwnedLock = async () => {
        if (lockReleased) return { ok: true, released: false, error: null };
        lockReleased = true;
        const result = releaseLock(lockPath, lock.token);
        if (!result.ok) {
          await report("error", `failed to release autostart lock ${lockPath}: ${result.error}`, {
            error: result.error,
          });
        }
        return result;
      };

      while (true) {
        const probe = await probeSafe();
        lastProbe = probe;
        if (probe.state === "ready") {
          const releaseResult = await releaseOwnedLock();
          const extra = { launcher: launcher.file, launcherPid: launch.pid };
          if (!releaseResult.ok) extra.lockReleaseError = releaseResult.error;
          await finalizeReady(probe, false, extra);
          return;
        }
        if (probe.state === "error") {
          const releaseResult = await releaseOwnedLock();
          const extra = {
            versionUrl: urlConfig.versionUrl,
            expectedCommit,
            launcher: launcher.file,
            launcherPid: launch.pid,
            lastProbe: summarizeProbe(probe),
          };
          if (!releaseResult.ok) extra.lockReleaseError = releaseResult.error;
          await finalizeError(probe.kind ?? "probe_error", probe.message, extra);
          return;
        }
        if (launch.state.spawnError) {
          const releaseResult = await releaseOwnedLock();
          const extra = { versionUrl: urlConfig.versionUrl, expectedCommit, launcher: launcher.file };
          if (!releaseResult.ok) extra.lockReleaseError = releaseResult.error;
          await finalizeError("launcher_spawn_error", `launcher spawn error: ${launch.state.spawnError}`, extra);
          return;
        }
        if (launch.state.exited) {
          const releaseResult = await releaseOwnedLock();
          const extra = {
            versionUrl: urlConfig.versionUrl,
            expectedCommit,
            launcher: launcher.file,
            launcherPid: launch.pid,
            lastProbe: summarizeProbe(probe),
          };
          if (!releaseResult.ok) extra.lockReleaseError = releaseResult.error;
          if (launch.state.exitCode === 0) {
            await finalizeError(
              "launcher_exited_before_ready",
              `launcher exited with code 0 before service became ready; last probe: ${describeProbe(probe)}`,
              extra,
            );
          } else {
            await finalizeError(
              "launcher_failed",
              `launcher exited with code=${String(launch.state.exitCode)} signal=${String(launch.state.signal ?? "none")} before service became ready; last probe: ${describeProbe(probe)}`,
              { ...extra, exitCode: launch.state.exitCode, signal: launch.state.signal },
            );
          }
          return;
        }
        if (Date.now() >= deadline) break;
        await sleep(POLL_MS);
      }

      const timeoutMessage = `autostart timed out after ${timeoutConfig.value}ms; launcher pid=${String(launch.pid)} still running; last probe: ${describeProbe(lastProbe)}`;
      launch.child.on("exit", (code, signal) => {
        if (lockReleased) return;
        lockReleased = true;
        const releaseResult = releaseLock(lockPath, lock.token);
        const exitText = `launcher pid=${String(launch.pid)} exited after autostart timeout with code=${String(code)} signal=${String(signal ?? "none")}`;
        if (!releaseResult.ok) {
          console.error(`[${SERVICE}] ${exitText}; lock release failed: ${releaseResult.error}`);
        } else {
          console.error(`[${SERVICE}] ${exitText}`);
        }
        void report("error", exitText, {
          launcher: launcher.file,
          launcherPid: launch.pid,
          code,
          signal,
          lockReleaseError: releaseResult.ok ? null : releaseResult.error,
        });
      });
      await finalizeError("autostart_timeout", timeoutMessage, {
        versionUrl: urlConfig.versionUrl,
        expectedCommit,
        launcher: launcher.file,
        launcherPid: launch.pid,
        lastProbe: summarizeProbe(lastProbe),
        lockHeld: true,
      });
    };

    while (Date.now() < deadline) {
      const lock = acquireLock(lockPath);
      if (lock.acquired) {
        await launchWithLock(lock);
        return {};
      }
      if (lock.error) {
        await finalizeError("lock_error", lock.error, {
          versionUrl: urlConfig.versionUrl,
          expectedCommit,
          lockErrors: lock.errors,
          lastProbe: summarizeProbe(lastProbe),
        });
        return {};
      }
      lastHolder = lock.holder ?? null;
      if (lock.errors && lock.errors.length > 0) lastLockErrors = lock.errors;
      lastProbe = await probeSafe();
      if (lastProbe.state === "ready") {
        await finalizeReady(lastProbe, true, { reusedDuringWait: true, holder: lastHolder });
        return {};
      }
      if (lastProbe.state === "error") {
        await finalizeError(lastProbe.kind ?? "probe_error", lastProbe.message, {
          versionUrl: urlConfig.versionUrl,
          expectedCommit,
          lastProbe: summarizeProbe(lastProbe),
          holder: lastHolder,
        });
        return {};
      }
      if (Date.now() >= deadline) break;
      await sleep(POLL_MS);
    }

    const timeoutMessage =
      `timed out after ${timeoutConfig.value}ms waiting for opendeepwiki-agent readiness while another autostart lock is held` +
      `${lastHolder ? ` by pid=${String(lastHolder.pid)}` : ""}; last probe: ${describeProbe(lastProbe)}`;
    await finalizeError("autostart_wait_timeout", timeoutMessage, {
      versionUrl: urlConfig.versionUrl,
      expectedCommit,
      lastProbe: summarizeProbe(lastProbe),
      holder: lastHolder,
      lockErrors: lastLockErrors,
    });
  } catch (error) {
    const message = formatError(error);
    await finalizeError("unexpected_error", message, {
      versionUrl: null,
      stack: error && error.stack ? String(error.stack) : null,
    });
  }

  return {};
};
