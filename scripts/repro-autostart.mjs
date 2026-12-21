#!/usr/bin/env node
/**
 * repro-autostart.mjs
 *
 * Reproduces the OpenDeepWiki autostart plugin behaviour for:
 *   1. 5 concurrent probes against a ready service
 *      - baseline: 10 HTTP requests (health+version per probe), 5 status writes,
 *        and stale `.tmp` files left behind
 *      - after fix: ready probe cache keeps requests <= 2, identical status writes
 *        are skipped so writes <= 1, and `.tmp` files older than 1 hour are removed
 *        (tmpAfter === 0)
 *   2. baseline recording (`--mode baseline`) and after verification (`--mode after`,
 *      also the default). Exits non-zero when the expected baseline is not reproduced
 *      or the after criteria are not met.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const pluginPath = path.join(repoRoot, ".opencode", "plugins", "opendeepwiki-agent-autostart.js");
const stateDir = path.join(repoRoot, ".opencode", "state", "odw-vs-fix-2026-12-21", "repro");
const baselinePath = path.join(stateDir, "autostart-baseline.json");
const afterPath = path.join(stateDir, "autostart-after.json");

const COMMIT = "e4068d0fb3aff95c1ea81bcb0547af3fee040305";
const CONCURRENT_PROBES = 5;
const STALE_TMP_AGE_MS = 2 * 60 * 60 * 1000;

function parseArgs(argv) {
  let mode = "after";
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode" || arg === "--out") {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a value`);
      if (arg === "--mode") mode = value;
      else outPath = value;
      continue;
    }
    if (arg === "--baseline") {
      mode = "baseline";
      continue;
    }
    if (arg === "--after") {
      mode = "after";
      continue;
    }
    if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length);
      continue;
    }
    if (arg.startsWith("--out=")) {
      outPath = arg.slice("--out=".length);
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  if (mode !== "baseline" && mode !== "after") {
    throw new Error(`invalid --mode ${JSON.stringify(mode)} (expected baseline|after)`);
  }
  return { mode, outPath };
}

function startMockService() {
  const counts = { health: 0, version: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/health") {
      counts.health += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "healthy", timestamp: new Date().toISOString() }));
      return;
    }
    if (url.pathname === "/api/system/version") {
      counts.version += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            productName: "OpenDeepWiki",
            version: `2.0.6+${COMMIT}`,
          },
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("mock server did not return a TCP address"));
        return;
      }
      resolve({
        port: address.port,
        counts,
        close: () =>
          new Promise((closeResolve) => {
            server.close(() => closeResolve());
          }),
      });
    });
  });
}

function restoreEnv(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function runScenario() {
  const service = await startMockService();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "odw-autostart-repro-"));
  const installDir = path.join(tmpHome, ".opendeepwiki-agent");
  const dataDir = path.join(installDir, "data");
  const origWriteFileSync = fs.writeFileSync;
  const savedEnv = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    OPENDEEPWIKI_AGENT_AUTOSTART: process.env.OPENDEEPWIKI_AGENT_AUTOSTART,
    OPENDEEPWIKI_AGENT_HEALTH_URL: process.env.OPENDEEPWIKI_AGENT_HEALTH_URL,
    OPENDEEPWIKI_AGENT_START_TIMEOUT_MS: process.env.OPENDEEPWIKI_AGENT_START_TIMEOUT_MS,
  };
  let writes = 0;
  const socketPaths = [];

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "install.json"),
      `${JSON.stringify(
        {
          id: "opendeepwiki-agent",
          commit: COMMIT,
          port: service.port,
          mcpUrl: `http://127.0.0.1:${service.port}/api/mcp`,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const staleTmp = path.join(dataDir, "autostart-status.json.99999.tmp");
    fs.writeFileSync(staleTmp, "stale-tmp-from-previous-run");
    const oldTime = new Date(Date.now() - STALE_TMP_AGE_MS);
    fs.utimesSync(staleTmp, oldTime, oldTime);

    process.env.USERPROFILE = tmpHome;
    process.env.HOME = tmpHome;
    process.env.OPENDEEPWIKI_AGENT_AUTOSTART = "";
    process.env.OPENDEEPWIKI_AGENT_HEALTH_URL = `http://127.0.0.1:${service.port}/health`;
    process.env.OPENDEEPWIKI_AGENT_START_TIMEOUT_MS = "3000";

    for (const key of [
      Symbol.for("opendeepwiki-agent-autostart.v1"),
      Symbol.for("opendeepwiki-agent-autostart.probe-cache"),
      Symbol.for("opendeepwiki-agent-autostart.status"),
    ]) {
      delete globalThis[key];
    }

    // Count status/lock/tmp writes performed by the plugin under the isolated data dir.
    const resolvedDataDir = path.resolve(dataDir);
    fs.writeFileSync = function patchedWriteFileSync(target, ...rest) {
      try {
        if (
          typeof target === "string" &&
          (path.resolve(target) === resolvedDataDir ||
            path.resolve(target).startsWith(`${resolvedDataDir}${path.sep}`))
        ) {
          writes += 1;
          socketPaths.push(path.relative(resolvedDataDir, target));
        }
      } catch (error) {
        // Instrumentation must never break the plugin call.
        origWriteFileSync.call(fs, path.join(os.tmpdir(), `odw-repro-instrument-error-${process.pid}.log`), String(error));
      }
      return origWriteFileSync.call(this, target, ...rest);
    };

    const pluginUrl = `${pathToFileURL(pluginPath).href}?repro=${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const mod = await import(pluginUrl);
    const plugin = mod.OpendeepwikiAgentAutostartPlugin;
    if (typeof plugin !== "function") {
      throw new Error(`plugin export OpendeepwikiAgentAutostartPlugin is not a function in ${pluginPath}`);
    }

    const client = { app: { log: async () => {} } };
    const calls = [];
    const startedAt = Date.now();
    for (let i = 0; i < CONCURRENT_PROBES; i++) {
      // Simulate a separate OpenCode process sharing the on-disk state but not the singleton flag.
      delete globalThis[Symbol.for("opendeepwiki-agent-autostart.v1")];
      calls.push(plugin({ client }));
    }
    await Promise.all(calls);
    const elapsedMs = Date.now() - startedAt;

    const statusPath = path.join(dataDir, "autostart-status.json");
    let status = null;
    try {
      status = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    } catch (error) {
      status = { parseError: String(error) };
    }
    const tmpFiles = fs.readdirSync(dataDir).filter((name) => name.endsWith(".tmp"));
    return {
      requests: service.counts.health + service.counts.version,
      healthRequests: service.counts.health,
      versionRequests: service.counts.version,
      writes,
      writtenPaths: socketPaths,
      tmpAfter: tmpFiles.length,
      tmpFiles,
      statusState: status ? status.state ?? null : null,
      statusOk: status ? status.ok ?? null : null,
      elapsedMs,
    };
  } finally {
    fs.writeFileSync = origWriteFileSync;
    restoreEnv(savedEnv);
    delete globalThis[Symbol.for("opendeepwiki-agent-autostart.v1")];
    delete globalThis[Symbol.for("opendeepwiki-agent-autostart.probe-cache")];
    delete globalThis[Symbol.for("opendeepwiki-agent-autostart.status")];
    await service.close();
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    } catch (error) {
      console.error(`failed to remove temp home ${tmpHome}: ${String(error)}`);
    }
  }
}

function validateBaseline(metrics) {
  const failures = [];
  if (metrics.requests !== 10) failures.push(`baseline requests expected 10, got ${metrics.requests}`);
  if (metrics.writes !== 5) failures.push(`baseline writes expected 5, got ${metrics.writes}`);
  if (!(metrics.tmpAfter >= 1)) failures.push(`baseline tmp expected >= 1, got ${metrics.tmpAfter}`);
  return failures;
}

function validateAfter(metrics) {
  const failures = [];
  if (!(metrics.requests <= 2)) failures.push(`after requests expected <= 2, got ${metrics.requests}`);
  if (!(metrics.writes <= 1)) failures.push(`after writes expected <= 1, got ${metrics.writes}`);
  if (metrics.tmpAfter !== 0) failures.push(`after tmp expected 0, got ${metrics.tmpAfter}`);
  if (metrics.statusState !== "ready_reused" || metrics.statusOk !== true) {
    failures.push(`after expected ready status, got state=${JSON.stringify(metrics.statusState)} ok=${JSON.stringify(metrics.statusOk)}`);
  }
  return failures;
}

async function main() {
  const { mode, outPath } = parseArgs(process.argv.slice(2));
  const metrics = await runScenario();
  const pluginSha256 = createHash("sha256").update(fs.readFileSync(pluginPath)).digest("hex");
  const failures = [];
  const checks = {};

  if (mode === "baseline") {
    const baselineFailures = validateBaseline(metrics);
    checks.baselineReproduced = baselineFailures.length === 0;
    if (baselineFailures.length > 0) failures.push(...baselineFailures);
  } else {
    let baselineRecord = null;
    try {
      baselineRecord = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    } catch (error) {
      checks.baselineFile = false;
      failures.push(`baseline record missing or unreadable at ${baselinePath}: ${String(error)}`);
    }
    if (baselineRecord) {
      const baselineMetrics = baselineRecord.metrics ?? baselineRecord;
      const baselineFailures = validateBaseline(baselineMetrics);
      checks.baselineReproduced = baselineFailures.length === 0;
      if (baselineFailures.length > 0) {
        failures.push(...baselineFailures.map((line) => `recorded ${line}`));
      }
    }
    const afterFailures = validateAfter(metrics);
    checks.afterCriteriaMet = afterFailures.length === 0;
    if (afterFailures.length > 0) failures.push(...afterFailures);
  }

  const record = {
    generatedAt: new Date().toISOString(),
    mode,
    pluginPath: path.relative(repoRoot, pluginPath).replaceAll("\\", "/"),
    pluginSha256,
    scenario: {
      concurrentProbes: CONCURRENT_PROBES,
      staleTmpSeeded: true,
      commit: COMMIT,
    },
    metrics,
    checks,
    pass: failures.length === 0,
    failures,
  };

  const targetPath = outPath ?? (mode === "baseline" ? baselinePath : afterPath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  console.log(
    `[repro-autostart] mode=${mode} pass=${record.pass} requests=${metrics.requests} ` +
      `writes=${metrics.writes} tmpAfter=${metrics.tmpAfter} status=${metrics.statusState} -> ${targetPath}`,
  );
  if (failures.length > 0) {
    for (const failure of failures) console.error(`[repro-autostart] FAIL: ${failure}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`[repro-autostart] fatal: ${error && error.stack ? error.stack : String(error)}`);
  process.exitCode = 1;
});
