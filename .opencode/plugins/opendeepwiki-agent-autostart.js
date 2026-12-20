/**
 * opendeepwiki-agent-autostart
 *
 * When OpenCode starts an instance, make sure the global host-native
 * OpenDeepWiki agent service is running before MCP servers initialize.
 *
 * - Health URL is http://127.0.0.1:5265/health by default. If it is already
 *   healthy, the running server is reused and nothing is started.
 * - Otherwise the installed launcher
 *     ~/.opendeepwiki-agent/data/run-opendeepwiki-agent.ps1 (Windows)
 *     ~/.opendeepwiki-agent/data/run-opendeepwiki-agent.sh  (Linux/macOS)
 *   is spawned detached/hidden and this plugin waits (bounded) for /health.
 * - Fail-open: errors never block OpenCode startup.
 *
 * Env overrides:
 *   OPENDEEPWIKI_AGENT_AUTOSTART=off           disable the plugin
 *   OPENDEEPWIKI_AGENT_HEALTH_URL=...          override health URL
 *   OPENDEEPWIKI_AGENT_START_TIMEOUT_MS=...    max wait, default 25000
 *
 * Only one async factory is exported: OpenCode calls every function export as
 * a plugin factory. See .opencode/instructions/plugin-authoring.md.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SERVICE = "opendeepwiki-agent-autostart";
const SINGLETON = Symbol.for("opendeepwiki-agent-autostart.v1");
const DEFAULT_HEALTH_URL = "http://127.0.0.1:5265/health";
const DEFAULT_TIMEOUT_MS = 25000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDisabled() {
  return String(process.env.OPENDEEPWIKI_AGENT_AUTOSTART ?? "").toLowerCase() === "off";
}

function getTimeoutMs() {
  const raw = Number(process.env.OPENDEEPWIKI_AGENT_START_TIMEOUT_MS ?? "");
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
}

function resolveInstallDir() {
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return path.join(home, ".opendeepwiki-agent");
}

function resolveLauncher(dataDir) {
  if (process.platform === "win32") {
    const ps1 = path.join(dataDir, "run-opendeepwiki-agent.ps1");
    if (!fs.existsSync(ps1)) return null;
    return {
      file: ps1,
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-WindowStyle",
        "Hidden",
        "-File",
        ps1,
      ],
    };
  }
  const sh = path.join(dataDir, "run-opendeepwiki-agent.sh");
  if (!fs.existsSync(sh)) return null;
  return { file: sh, command: "/bin/bash", args: [sh] };
}

async function healthy(url, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function launchDetached(launcher, dataDir) {
  // detached:true on Windows made powershell.exe never start in our tests
  // (node/bun, stdio:"ignore"). The launcher itself starts dotnet via
  // Start-Process, so the long-lived server survives OpenCode exiting.
  const child = spawn(launcher.command, launcher.args, {
    stdio: "ignore",
    windowsHide: true,
    cwd: dataDir,
  });
  child.on("error", () => {});
  child.unref();
}

function acquireLock(dataDir) {
  const lockPath = path.join(dataDir, "autostart.lock");
  try {
    fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
    return lockPath;
  } catch {
    try {
      const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (ageMs > 120000) {
        fs.unlinkSync(lockPath);
        fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
        return lockPath;
      }
    } catch {}
    return null;
  }
}

function releaseLock(lockPath) {
  if (!lockPath) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {}
}

async function waitHealthy(url, deadline) {
  while (Date.now() < deadline) {
    if (await healthy(url)) return true;
    await sleep(400);
  }
  return healthy(url);
}

export const OpendeepwikiAgentAutostartPlugin = async ({ client } = {}) => {
  if (isDisabled()) return {};
  if (globalThis[SINGLETON]) return {};
  globalThis[SINGLETON] = true;

  const url = process.env.OPENDEEPWIKI_AGENT_HEALTH_URL || DEFAULT_HEALTH_URL;
  const installDir = resolveInstallDir();
  const dataDir = path.join(installDir, "data");
  const launcher = resolveLauncher(dataDir);
  const timeoutMs = getTimeoutMs();
  const runtimeClient = typeof client?.app?.log === "function";

  const report = async (level, message, extra = {}) => {
    try {
      await client?.app?.log?.({ body: { service: SERVICE, level, message, extra } });
    } catch {}
  };

  if (await healthy(url)) {
    await report("info", "opendeepwiki-agent already healthy; reusing", { url });
    return {};
  }

  if (!launcher) {
    await report("warn", "opendeepwiki-agent launcher not found; service not started", {
      url,
      expectedDir: dataDir,
    });
    return {};
  }

  // The plugin-export checker calls factories with a stub client and an 8s
  // timeout. Still start the launcher there, but do not wait for readiness.
  if (!runtimeClient) {
    launchDetached(launcher, dataDir);
    return {};
  }

  const lockPath = acquireLock(dataDir);
  try {
    if (!lockPath) {
      // Another OpenCode instance is already launching the service.
      if (await waitHealthy(url, Date.now() + timeoutMs)) {
        await report("info", "opendeepwiki-agent became healthy; reusing", { url });
      } else {
        await report("warn", "opendeepwiki-agent autostart wait timed out", { url });
      }
      return {};
    }

    launchDetached(launcher, dataDir);
    const deadline = Date.now() + timeoutMs;
    if (await waitHealthy(url, deadline)) {
      await report("info", "opendeepwiki-agent autostarted", { url, launcher: launcher.file });
    } else {
      await report("warn", "opendeepwiki-agent autostart timed out", {
        url,
        launcher: launcher.file,
        timeoutMs,
      });
    }
  } finally {
    releaseLock(lockPath);
  }

  return {};
};
