// Experience system - service recovery.
//
// exp_learn and retrieval speak HTTP to a local service (default
// http://127.0.0.1:18791). When that service is down the write path fails with
// ECONNREFUSED or a timeout, and the completion gate then blocks the turn.
// This module gives the agent a way to heal the service itself:
//
//   1. probe /health. A healthy service is never touched (idempotent);
//   2. otherwise start service.py with the SAME host, port and DB the plugin
//      already targets, detach it, and wait for /health;
//   3. report a machine-readable result so the agent can retry the original
//      call or report blocked.
//
// Every value comes from the plugin's own resolution (EXPERIENCE_SERVICE_URL /
// EXP_AGENT_URL, EXP_DB_PATH) so a redirected plugin (tests, isolated
// projects) recovers its own service and never the live one on 127.0.0.1:18791.
//
// Isolation switches:
//   EXP_SERVICE_SCRIPT       explicit service.py path (first candidate wins)
//   EXP_PYTHON               python executable (default: python on Windows,
//                            python3 elsewhere)
//   EXP_RECOVER_STATE_DIR    pid/log directory (default: DB directory)
//   EXP_RECOVER_TIMEOUT_MS   readiness wait (default 60000)
//   EXP_RECOVER_NO_WARM=1    start with --no-warm-model (fast start; the first
//                            /retrieve then pays the model load)

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveBaseUrl } from "./service.mjs";

export const RECOVER_TOOL = "exp_recover";
export const DEFAULT_RECOVER_TIMEOUT_MS = 120_000;
export const HEALTH_TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 250;

function envOf(env) {
  if (env && typeof env === "object") return env;
  return typeof process !== "undefined" && process.env ? process.env : {};
}

function firstValue(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (String(value).trim() === "") continue;
    return value;
  }
  return undefined;
}

function truthy(value) {
  if (value === undefined || value === null) return false;
  const text = String(value).trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(text);
}

export function defaultDbPath(env) {
  const e = envOf(env);
  if (process.platform === "win32") {
    const local = e.LOCALAPPDATA;
    if (local) return path.join(local, "opencode", "experience", "experience.db");
  }
  const home = e.HOME || e.USERPROFILE || os.homedir();
  return path.join(home, ".local", "share", "opencode", "experience", "experience.db");
}

// Resolve service.py. The plugin may run from any project directory, so the
// candidates cover: explicit env, the repo checkout in cwd, and the installer
// bundle under the OpenCode config directory.
export function serviceScriptCandidates({ env, directory } = {}) {
  const e = envOf(env);
  const home = e.HOME || e.USERPROFILE || os.homedir();
  const candidates = [];
  const explicit = firstValue(e.EXP_SERVICE_SCRIPT);
  if (explicit) candidates.push(path.resolve(String(explicit)));
  const cwd = directory || (process.cwd ? process.cwd() : ".");
  candidates.push(path.join(cwd, "scripts", "experience-system", "service.py"));
  candidates.push(path.join(home, ".config", "opencode", "experience-service", "service.py"));
  candidates.push(path.join(home, ".config", "opencode", "scripts", "experience-system", "service.py"));
  return [...new Set(candidates)];
}

export function resolveServiceTarget(options = {}) {
  const env = envOf(options.env);
  const base = resolveBaseUrl(options.baseUrl, env);
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    throw new Error(`experience-system: service base URL is not a URL: ${base}`);
  }
  const host = parsed.hostname;
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`experience-system: service URL has no usable port: ${base}`);
  }
  const dbPath = path.resolve(
    String(firstValue(options.dbPath, env.EXP_DB_PATH, defaultDbPath(env))),
  );
  const python = String(
    firstValue(
      options.python,
      env.EXP_PYTHON,
      process.platform === "win32" ? "python" : "python3",
    ),
  );
  const stateDir = path.resolve(
    String(firstValue(options.stateDir, env.EXP_RECOVER_STATE_DIR, path.dirname(dbPath))),
  );
  const rawTimeout = Number(firstValue(options.timeoutMs, env.EXP_RECOVER_TIMEOUT_MS));
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : DEFAULT_RECOVER_TIMEOUT_MS;
  const noWarm = truthy(firstValue(options.noWarm, env.EXP_RECOVER_NO_WARM));
  const candidates = serviceScriptCandidates({ env, directory: options.directory });
  const script = candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
  return { base, host, port, dbPath, python, stateDir, timeoutMs, noWarm, script, candidates };
}

async function fetchJson(doFetch, url, init, timeoutMs) {
  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  const requestInit = controller ? { ...init, signal: controller.signal } : { ...init };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) controller.abort();
      const error = new Error(`experience-system: probe timed out after ${timeoutMs} ms`);
      error.name = "AbortError";
      reject(error);
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      Promise.resolve(doFetch(url, requestInit)),
      timeout,
    ]);
    const body = typeof response?.json === "function" ? await response.json() : null;
    return { ok: Boolean(response && response.ok === true), status: response?.status, body };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeHealth(base, { fetchImpl, timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  const doFetch = fetchImpl || (typeof fetch === "function" ? fetch : null);
  if (typeof doFetch !== "function") {
    return { ok: false, error: "no_fetch_implementation" };
  }
  try {
    const result = await fetchJson(doFetch, `${base}/health`, {}, timeoutMs);
    const healthy = result.ok && result.body && result.body.ok !== false;
    return healthy
      ? { ok: true, status: result.status, health: result.body }
      : { ok: false, status: result.status, health: result.body, error: `health_status_${result.status ?? "none"}` };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}

function openLogStreams(stateDir) {
  fs.mkdirSync(stateDir, { recursive: true });
  const outPath = path.join(stateDir, "service.out.log");
  const errPath = path.join(stateDir, "service.err.log");
  const outFd = fs.openSync(outPath, "a");
  const errFd = fs.openSync(errPath, "a");
  return { outFd, errFd, outPath, errPath };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Idempotent recovery: a healthy service is returned untouched.
export async function recoverService(options = {}) {
  const target = resolveServiceTarget(options);
  const fetchImpl = options.fetchImpl;
  const log = typeof options.log === "function" ? options.log : () => {};

  const before = await probeHealth(target.base, { fetchImpl });
  if (before.ok) {
    return {
      ok: true,
      action: "already_healthy",
      base: target.base,
      health: before.health ?? null,
    };
  }

  if (!target.script) {
    return {
      ok: false,
      action: "start_failed",
      base: target.base,
      error: "service_script_missing",
      hint: "run scripts/experience-system/install.ps1 (Windows) or re-run the installer so service.py is placed under the OpenCode config directory",
      searched: target.candidates,
    };
  }

  const args = [
    target.script,
    "--host",
    target.host,
    "--port",
    String(target.port),
    "--db",
    target.dbPath,
  ];
  if (target.noWarm) args.push("--no-warm-model");

  let streams;
  try {
    streams = openLogStreams(target.stateDir);
  } catch (error) {
    return {
      ok: false,
      action: "start_failed",
      base: target.base,
      error: `state_dir_unusable: ${String((error && error.message) || error)}`,
      hint: "set EXP_RECOVER_STATE_DIR to a writable directory",
    };
  }

  let child;
  try {
    child = spawn(target.python, args, {
      cwd: path.dirname(target.script),
      detached: true,
      windowsHide: true,
      stdio: ["ignore", streams.outFd, streams.errFd],
    });
    child.unref();
  } catch (error) {
    return {
      ok: false,
      action: "start_failed",
      base: target.base,
      error: `spawn_failed: ${String((error && error.message) || error)}`,
      hint: `check EXP_PYTHON (${target.python})`,
      out_log: streams.outPath,
      err_log: streams.errPath,
    };
  } finally {
    try {
      fs.closeSync(streams.outFd);
    } catch {}
    try {
      fs.closeSync(streams.errFd);
    } catch {}
  }

  if (child && typeof child.on === "function") {
    child.on("error", (error) => {
      log(`experience-system: recovered service spawn error: ${String((error && error.message) || error)}`);
    });
  }

  const deadline = Date.now() + target.timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    last = await probeHealth(target.base, { fetchImpl });
    if (last.ok) {
      // A service started with --no-warm-model loads the embedding model on the
      // first /learn or /retrieve, which can exceed the plugin's 10 s fetch
      // bound. Warm it now so the retried exp_learn finds a ready model.
      let warm = null;
      if (target.noWarm) {
        const doFetch = fetchImpl || (typeof fetch === "function" ? fetch : null);
        if (typeof doFetch === "function") {
          try {
            const remaining = Math.max(1000, deadline - Date.now());
            const warmed = await fetchJson(
              doFetch,
              `${target.base}/warmup`,
              {},
              remaining,
            );
            warm = { ok: warmed.ok, status: warmed.status ?? null };
          } catch (error) {
            warm = { ok: false, error: String((error && error.message) || error) };
          }
        }
      }
      try {
        fs.writeFileSync(path.join(target.stateDir, "service.pid"), String(child.pid), "ascii");
      } catch {}
      return {
        ok: true,
        action: "started",
        base: target.base,
        pid: child.pid,
        db: target.dbPath,
        health: last.health ?? null,
        ...(warm ? { warm } : {}),
        out_log: streams.outPath,
        err_log: streams.errPath,
      };
    }
  }

  // The process did not become healthy. Stop only the process we started.
  try {
    if (child && child.pid) process.kill(child.pid);
  } catch {}
  return {
    ok: false,
    action: "start_failed",
    base: target.base,
    pid: child?.pid ?? null,
    error: "health_timeout",
    hint: `service did not answer /health within ${target.timeoutMs} ms; read err_log`,
    out_log: streams.outPath,
    err_log: streams.errPath,
    last_probe: last,
  };
}

export async function stopService(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return { ok: false, error: "bad_pid" };
  try {
    process.kill(value);
    return { ok: true, pid: value };
  } catch (error) {
    return { ok: false, pid: value, error: String((error && error.message) || error) };
  }
}
