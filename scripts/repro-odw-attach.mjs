#!/usr/bin/env node
/**
 * repro-odw-attach.mjs
 *
 * Reproduction for the OpenDeepWiki OpenCode CLI plugin-init explosion (task w09 / w11).
 *
 * It measures how many times the verifier-engine plugin initializes ("plugin init" lines
 * written through VS_LOG_FILE) for two OpenCode CLI usage patterns:
 *
 *   1. Plain `opencode run` x2
 *        baseline: every invocation boots its own process and initializes the plugin once
 *                  (1 init per call, 2 total).
 *   2. `opencode serve` x1 + `opencode run --attach <url>` x2
 *        started from a fresh temp directory on a random/separate port (never 4310).
 *        baseline records how many extra plugin inits the attach clients cause.
 *        after:    server initializes once, the two attach clients add 0 inits each.
 *
 * Modes:
 *   node scripts/repro-odw-attach.mjs --baseline   record repro/odw-baseline.json
 *                                                  (exit != 0 unless the baseline is reproduced)
 *   node scripts/repro-odw-attach.mjs              after verification (default)
 *                                                  checks the recorded baseline + after criteria
 *                                                  and writes repro/odw-after.json (exit != 0 on miss)
 *
 * Safety:
 *   - Every spawned child PID is tracked; cleanup terminates only those tracked PIDs
 *     (and their own process tree on Windows). It never enumerates or kills processes by
 *     name and never touches the 4310 hub or any other opencode process.
 *   - The `opencode serve` process runs in a fresh temp directory with a free TCP port
 *     separate from 4310/5265/4096, and the temp directory is removed.
 *   - The script does not read the shared OpenCode data/journal/DB and does not call any
 *     server over HTTP. It only uses the CLI stdout for the attach URL and a temp plugin log.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const stateDir = path.join(repoRoot, ".opencode", "state", "odw-vs-fix-2026-12-21", "repro");
const baselinePath = path.join(stateDir, "odw-baseline.json");
const afterPath = path.join(stateDir, "odw-after.json");

const PLUGIN_INIT_MARKER = "plugin init directory=";
const RUN_CALLS = 2;
const ATTACH_CALLS = 2;
const RUN_ARGS = ["run", "--session", "ses_doesnotexist", "hi"];
const ATTACH_SUFFIX = ["--session", "ses_doesnotexist", "hi"];
const SERVE_HOSTNAME = "127.0.0.1";
const RUN_TIMEOUT_MS = 60000;
const SERVE_READY_TIMEOUT_MS = 45000;
const SERVER_INIT_WAIT_MS = 45000;
const KILL_WAIT_MS = 5000;
const FORBIDDEN_PORTS = new Set([4310, 5265, 4096]);

function parseArgs(argv) {
  let mode = "after";
  for (const arg of argv) {
    if (arg === "--baseline") {
      mode = "baseline";
      continue;
    }
    if (arg === "--after") {
      mode = "after";
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      return { mode, help: true };
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return { mode, help: false };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readCount(logFile, marker) {
  try {
    const text = fs.readFileSync(logFile, "utf8");
    if (!text) return 0;
    return text.split(marker).length - 1;
  } catch {
    return 0;
  }
}

function buildChildEnv(extra) {
  const env = { ...process.env };
  // Drop parent-session / hub / shared-log markers so spawned CLI processes are independent.
  for (const key of Object.keys(env)) {
    if (
      key === "OPENCODE" ||
      key === "OPENCODE_PID" ||
      key === "OPENCODE_HUB" ||
      key === "OPENCODE_CONSOLE_TOKEN" ||
      key === "OPENCODE_SERVER_PASSWORD" ||
      key === "OPENCODE_SERVER_USERNAME" ||
      key === "VS_LOG_FILE" ||
      key === "VS_JOURNAL_DIR" ||
      key === "VS_INSTANCE_TOKEN"
    ) {
      delete env[key];
    }
  }
  env.OPENCODE_DISABLE_AUTOUPDATE = "1";
  return Object.assign(env, extra);
}

class ChildTracker {
  constructor() {
    this.children = [];
    this.pids = new Set();
  }

  spawn(command, args, options) {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    const entry = {
      child,
      pid: child.pid ?? null,
      command,
      args,
      closed: false,
      exitCode: null,
      signal: null,
    };
    this.children.push(entry);
    if (child.pid) this.pids.add(child.pid);
    child.on("close", (code, signal) => {
      entry.closed = true;
      entry.exitCode = code;
      entry.signal = signal;
    });
    return entry;
  }

  async terminate(entry) {
    if (!entry || !entry.pid) return;
    if (entry.closed && !isAlive(entry.pid)) return;
    try {
      if (process.platform === "win32") {
        // Targets only this tracked PID's own tree; no name-based matching.
        spawnSync("taskkill", ["/PID", String(entry.pid), "/T", "/F"], {
          windowsHide: true,
          timeout: 10000,
          stdio: "ignore",
        });
      } else {
        try {
          entry.child.kill("SIGTERM");
        } catch {}
      }
    } catch {}
    const deadline = Date.now() + KILL_WAIT_MS;
    while (Date.now() < deadline && !entry.closed && isAlive(entry.pid)) {
      await sleep(100);
    }
    if (isAlive(entry.pid) && !entry.closed) {
      try {
        entry.child.kill("SIGKILL");
      } catch {}
      if (process.platform !== "win32") {
        try {
          process.kill(entry.pid, "SIGKILL");
        } catch {}
      }
      const hardDeadline = Date.now() + KILL_WAIT_MS;
      while (Date.now() < hardDeadline && isAlive(entry.pid)) {
        await sleep(100);
      }
    }
  }

  async cleanup() {
    const results = [];
    for (const entry of this.children) {
      if (entry.pid && (isAlive(entry.pid) || !entry.closed)) {
        await this.terminate(entry);
      }
      results.push({
        pid: entry.pid,
        closed: entry.closed,
        exitCode: entry.exitCode,
        aliveAfter: entry.pid ? isAlive(entry.pid) : false,
      });
    }
    return results;
  }
}

function collectOutput(entry, limit = 65536) {
  const state = { stdout: "", stderr: "" };
  const append = (key) => (chunk) => {
    if (state[key].length < limit) {
      state[key] += chunk.toString("utf8");
      if (state[key].length > limit) state[key] = state[key].slice(0, limit);
    }
  };
  entry.child.stdout?.on("data", append("stdout"));
  entry.child.stderr?.on("data", append("stderr"));
  return state;
}

function waitForClose(entry, timeoutMs, onTimeout) {
  return new Promise((resolve) => {
    if (entry.closed) {
      resolve({ timedOut: false });
      return;
    }
    let settled = false;
    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ timedOut });
    };
    const timer = setTimeout(async () => {
      if (typeof onTimeout === "function") {
        try {
          await onTimeout();
        } catch {}
      }
      finish(true);
    }, timeoutMs);
    entry.child.once("close", () => finish(false));
    entry.child.once("error", () => finish(false));
  });
}

function parsePortFromUrl(url) {
  try {
    const parsed = new URL(url);
    return Number(parsed.port);
  } catch {
    return null;
  }
}

function readInstalledAgent() {
  const agentHome = path.join(os.homedir(), ".opendeepwiki-agent");
  const publishDir = path.join(agentHome, "publish");
  const installJsonPath = path.join(agentHome, "data", "install.json");
  let install = null;
  let installError = null;
  try {
    install = JSON.parse(fs.readFileSync(installJsonPath, "utf8"));
  } catch (error) {
    installError = String(error && error.message ? error.message : error);
  }
  return {
    agentHome,
    publishDir,
    agentHomeExists: fs.existsSync(agentHome),
    publishDirExists: fs.existsSync(publishDir),
    installJsonPath,
    installJsonReadable: install !== null,
    installError,
    install: install
      ? {
          id: install.id ?? null,
          commit: install.commit ?? null,
          ref: install.ref ?? null,
          port: install.port ?? null,
          mcpUrl: install.mcpUrl ?? null,
        }
      : null,
  };
}

function opencodeVersion(tracker, tempRoot) {
  const result = spawnSync("opencode", ["--version"], {
    cwd: tempRoot,
    env: buildChildEnv({}),
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return result.error ? null : text || null;
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("could not resolve a free TCP port")));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) reject(error);
        else if (FORBIDDEN_PORTS.has(port)) resolve(pickFreePort());
        else resolve(port);
      });
    });
  });
}

async function runPlainScenario(tracker, tempRoot) {
  const journalDir = path.join(tempRoot, "journal-run");
  fs.mkdirSync(journalDir, { recursive: true });
  const cwd = path.join(tempRoot, "run-cwd");
  fs.mkdirSync(cwd, { recursive: true });

  const perCallInits = [];
  const exitCodes = [];
  const durationsMs = [];
  const timedOut = [];
  const outputSnippets = [];

  for (let i = 0; i < RUN_CALLS; i++) {
    const logFile = path.join(tempRoot, `plugin-run-${i + 1}.log`);
    fs.writeFileSync(logFile, "", "utf8");
    const env = buildChildEnv({ VS_JOURNAL_DIR: journalDir, VS_LOG_FILE: logFile });
    const startedAt = Date.now();
    const entry = tracker.spawn("opencode", RUN_ARGS, { cwd, env });
    const output = collectOutput(entry);
    const { timedOut: to } = await waitForClose(entry, RUN_TIMEOUT_MS, () => tracker.terminate(entry));
    await sleep(150);
    perCallInits.push(readCount(logFile, PLUGIN_INIT_MARKER));
    exitCodes.push(entry.exitCode);
    durationsMs.push(Date.now() - startedAt);
    timedOut.push(to);
    outputSnippets.push({
      stdout: output.stdout.slice(0, 400),
      stderr: output.stderr.slice(0, 400),
      exitCode: entry.exitCode,
      timedOut: to,
    });
  }

  return {
    command: ["opencode", ...RUN_ARGS],
    calls: RUN_CALLS,
    perCallInits,
    totalInits: perCallInits.reduce((sum, n) => sum + n, 0),
    exitCodes,
    durationsMs,
    timedOut,
    outputSnippets,
  };
}

async function runAttachScenario(tracker, tempRoot, cleanupRef) {
  const journalDir = path.join(tempRoot, "journal-attach");
  fs.mkdirSync(journalDir, { recursive: true });
  const serverCwd = path.join(tempRoot, "server-cwd");
  fs.mkdirSync(serverCwd, { recursive: true });
  const serverLog = path.join(tempRoot, "plugin-serve.log");
  fs.writeFileSync(serverLog, "", "utf8");

  const port = await pickFreePort();
  const serveArgs = ["serve", "--hostname", SERVE_HOSTNAME, "--port", String(port)];
  const serverEnv = buildChildEnv({ VS_JOURNAL_DIR: journalDir, VS_LOG_FILE: serverLog });
  const serveEntry = tracker.spawn("opencode", serveArgs, { cwd: serverCwd, env: serverEnv });
  cleanupRef.serverPid = serveEntry.pid ?? null;
  const serveOutput = collectOutput(serveEntry);

  let url = null;
  const readyStartedAt = Date.now();
  const readyDeadline = readyStartedAt + SERVE_READY_TIMEOUT_MS;
  while (Date.now() < readyDeadline) {
    if (serveEntry.closed) break;
    const combined = `${serveOutput.stdout}\n${serveOutput.stderr}`;
    const match = combined.match(/http:\/\/127\.0\.0\.1:\d+/);
    if (match) {
      url = match[0];
      break;
    }
    await sleep(100);
  }
  const serverReadyMs = Date.now() - readyStartedAt;

  if (!url) {
    return {
      serveCommand: ["opencode", ...serveArgs],
      serverCwd: "tempdir",
      requestedPort: port,
      serverUrl: null,
      serverPort: null,
      serverReadyMs,
      serverInitsBeforeAttach: 0,
      serverInitsAfterAttach: [],
      serverInitsFinal: readCount(serverLog, PLUGIN_INIT_MARKER),
      attachCalls: 0,
      attachAdditionalInits: [],
      attachExitCodes: [],
      attachDurationsMs: [],
      attachTimedOut: [],
      attachOutputSnippets: [],
      totalInits: readCount(serverLog, PLUGIN_INIT_MARKER),
      serverOutput: `${serveOutput.stdout}${serveOutput.stderr}`.slice(0, 1500),
      error: "opencode serve did not print a loopback URL",
    };
  }

  const boundPort = parsePortFromUrl(url);
  const initStartedAt = Date.now();
  // The server can load plugins eagerly or lazily on the first request; give it a short
  // settle window here and check the final count after the attach calls below.
  await sleep(1500);
  const serverInitsBeforeAttach = readCount(serverLog, PLUGIN_INIT_MARKER);

  const attachAdditionalInits = [];
  const attachExitCodes = [];
  const attachDurationsMs = [];
  const attachTimedOut = [];
  const attachOutputSnippets = [];
  const serverInitsAfterAttach = [];

  for (let i = 0; i < ATTACH_CALLS; i++) {
    const logFile = path.join(tempRoot, `plugin-attach-${i + 1}.log`);
    fs.writeFileSync(logFile, "", "utf8");
    const attachEnv = buildChildEnv({ VS_JOURNAL_DIR: journalDir, VS_LOG_FILE: logFile });
    const startedAt = Date.now();
    const entry = tracker.spawn(
      "opencode",
      ["run", "--attach", url, ...ATTACH_SUFFIX],
      { cwd: serverCwd, env: attachEnv },
    );
    const output = collectOutput(entry);
    const { timedOut } = await waitForClose(entry, RUN_TIMEOUT_MS, () => tracker.terminate(entry));
    await sleep(200);
    attachAdditionalInits.push(readCount(logFile, PLUGIN_INIT_MARKER));
    attachExitCodes.push(entry.exitCode);
    attachDurationsMs.push(Date.now() - startedAt);
    attachTimedOut.push(timedOut);
    attachOutputSnippets.push({
      stdout: output.stdout.slice(0, 400),
      stderr: output.stderr.slice(0, 400),
      exitCode: entry.exitCode,
      timedOut,
    });
    const serverPollDeadline = Date.now() + 5000;
    while (Date.now() < serverPollDeadline && readCount(serverLog, PLUGIN_INIT_MARKER) === 0) {
      if (serveEntry.closed) break;
      await sleep(150);
    }
    serverInitsAfterAttach.push(readCount(serverLog, PLUGIN_INIT_MARKER));
  }

  const finalDeadline = Date.now() + SERVER_INIT_WAIT_MS;
  while (Date.now() < finalDeadline && readCount(serverLog, PLUGIN_INIT_MARKER) === 0) {
    if (serveEntry.closed) break;
    await sleep(200);
  }
  await sleep(300);
  const serverInitsFinal = readCount(serverLog, PLUGIN_INIT_MARKER);
  const serverInitWaitMs = Date.now() - initStartedAt;
  const attachTotal = attachAdditionalInits.reduce((sum, n) => sum + n, 0);
  return {
    serveCommand: ["opencode", ...serveArgs],
    serverCwd: "tempdir",
    requestedPort: port,
    serverUrl: url,
    serverPort: boundPort,
    serverInitWaitMs,
    serverInitsBeforeAttach,
    serverInitsAfterAttach,
    serverInitsFinal,
    serverExitedBeforeCleanup: serveEntry.closed,
    attachCalls: ATTACH_CALLS,
    attachAdditionalInits,
    attachExitCodes,
    attachDurationsMs,
    attachTimedOut,
    attachOutputSnippets,
    totalInits: serverInitsFinal + attachTotal,
    serverOutput: `${serveOutput.stdout}${serveOutput.stderr}`.slice(0, 800),
  };
}

async function runScenario() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "odw-attach-repro-"));
  const tracker = new ChildTracker();
  const cleanupRef = { serverPid: null };
  const installedAgent = readInstalledAgent();
  let metrics = null;
  let cleanup = null;
  let version = null;

  try {
    version = opencodeVersion(tracker, tempRoot);
    const run = await runPlainScenario(tracker, tempRoot);
    const attach = await runAttachScenario(tracker, tempRoot, cleanupRef);
    metrics = { run, attach };
  } finally {
    const trackedResults = await tracker.cleanup();
    cleanup = {
      serverPid: cleanupRef.serverPid,
      serverPidExited: cleanupRef.serverPid ? !isAlive(cleanupRef.serverPid) : true,
      tracked: trackedResults,
      allTrackedExited: trackedResults.every((item) => item.aliveAfter === false),
      tempDirRemoved: false,
    };
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      cleanup.tempDirRemoved = !fs.existsSync(tempRoot);
    } catch (error) {
      cleanup.tempDirRemoved = false;
      cleanup.tempDirError = String(error && error.message ? error.message : error);
    }
  }

  return { installedAgent, opencodeVersion: version, metrics, cleanup };
}

function validateEnvironment(installedAgent, metrics) {
  const failures = [];
  if (!installedAgent.agentHomeExists) {
    failures.push(`installed agent home missing: ${installedAgent.agentHome}`);
  }
  if (!installedAgent.publishDirExists) {
    failures.push(`installed agent publish dir missing: ${installedAgent.publishDir}`);
  }
  if (!installedAgent.installJsonReadable) {
    failures.push(`installed agent install.json unreadable: ${installedAgent.installError}`);
  }
  if (!metrics) {
    failures.push("scenario did not finish (no metrics collected)");
  }
  return failures;
}

function validateRunControl(run) {
  const failures = [];
  if (run.totalInits !== RUN_CALLS) {
    failures.push(`plain run: expected totalInits=${RUN_CALLS}, got ${run.totalInits}`);
  }
  if (!(run.perCallInits.length === RUN_CALLS && run.perCallInits.every((n) => n === 1))) {
    failures.push(
      `plain run: expected perCallInits=[1,1], got ${JSON.stringify(run.perCallInits)}`,
    );
  }
  if (run.timedOut.some(Boolean)) {
    failures.push(`plain run: timed out ${JSON.stringify(run.timedOut)}`);
  }
  return failures;
}

function validateAttachShape(attach) {
  const failures = [];
  if (!attach.serverUrl || !attach.serverPort) {
    failures.push(`attach: no server url/port: ${attach.error ?? "unknown"}`);
  }
  if (attach.serverPort && FORBIDDEN_PORTS.has(attach.serverPort)) {
    failures.push(`attach: server bound a forbidden/shared port ${attach.serverPort}`);
  }
  if (attach.requestedPort && attach.serverPort && attach.requestedPort !== attach.serverPort) {
    failures.push(`attach: requested port ${attach.requestedPort}, got ${attach.serverPort}`);
  }
  if (!(attach.attachCalls === ATTACH_CALLS)) {
    failures.push(`attach: expected attachCalls=${ATTACH_CALLS}, got ${attach.attachCalls}`);
  }
  if (attach.attachTimedOut?.some(Boolean)) {
    failures.push(`attach: timed out ${JSON.stringify(attach.attachTimedOut)}`);
  }
  return failures;
}


function validateCleanup(cleanup) {
  const failures = [];
  if (!cleanup.serverPidExited) {
    failures.push(`cleanup: tracked server pid ${cleanup.serverPid} is still alive`);
  }
  if (!cleanup.allTrackedExited) {
    failures.push(`cleanup: tracked children still alive: ${JSON.stringify(
      cleanup.tracked.filter((item) => item.aliveAfter),
    )}`);
  }
  if (!cleanup.tempDirRemoved) {
    failures.push("cleanup: temp dir was not removed");
  }
  return failures;
}

function validateBaseline(metrics) {
  const failures = [...validateRunControl(metrics.run), ...validateAttachShape(metrics.attach)];
  if (metrics.attach.serverInitsFinal !== 1) {
    failures.push(`baseline attach: expected serverInitsFinal=1, got ${metrics.attach.serverInitsFinal}`);
  }
  if (
    !(
      metrics.attach.attachAdditionalInits.length === ATTACH_CALLS &&
      metrics.attach.attachAdditionalInits.every((n) => n === 0)
    )
  ) {
    failures.push(
      `baseline attach: expected attachAdditionalInits=[0,0], got ${JSON.stringify(
        metrics.attach.attachAdditionalInits,
      )}`
    );
  }
  return failures;
}

function validateAfter(metrics) {
  const failures = [];
  failures.push(...validateRunControl(metrics.run));
  failures.push(...validateAttachShape(metrics.attach));
  if (metrics.attach.serverInitsFinal !== 1) {
    failures.push(`after: expected serverInitsFinal=1, got ${metrics.attach.serverInitsFinal}`);
  }
  if (
    !(
      metrics.attach.attachAdditionalInits.length === ATTACH_CALLS &&
      metrics.attach.attachAdditionalInits.every((n) => n === 0)
    )
  ) {
    failures.push(
      `after: expected attachAdditionalInits=[0,0], got ${JSON.stringify(
        metrics.attach.attachAdditionalInits,
      )}`
    );
  }
  return failures;
}

async function main() {
  const { mode, help } = parseArgs(process.argv.slice(2));
  if (help) {
    console.log("usage: node scripts/repro-odw-attach.mjs [--baseline|--after]");
    return;
  }

  const scenario = await runScenario();
  const failures = [];
  const checks = {};

  const envFailures = validateEnvironment(scenario.installedAgent, scenario.metrics);
  checks.environmentOk = envFailures.length === 0;
  if (envFailures.length > 0) failures.push(...envFailures);

  const cleanupFailures = validateCleanup(scenario.cleanup);
  checks.cleanupOk = cleanupFailures.length === 0;
  if (cleanupFailures.length > 0) failures.push(...cleanupFailures);

  let baselineRecord = null;
  if (mode === "baseline") {
    if (scenario.metrics) {
      const baselineFailures = validateBaseline(scenario.metrics);
      checks.baselineReproduced = baselineFailures.length === 0;
      if (baselineFailures.length > 0) failures.push(...baselineFailures);
    } else {
      checks.baselineReproduced = false;
    }
  } else {
    try {
      baselineRecord = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
      checks.baselineFile = true;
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
    if (scenario.metrics) {
      const afterFailures = validateAfter(scenario.metrics);
      checks.afterCriteriaMet = afterFailures.length === 0;
      if (afterFailures.length > 0) failures.push(...afterFailures);
    } else {
      checks.afterCriteriaMet = false;
    }
  }

  const record = {
    generatedAt: new Date().toISOString(),
    mode,
    scriptPath: path.relative(repoRoot, path.join(scriptDir, "repro-odw-attach.mjs")).replaceAll("\\", "/"),
    opencode: {
      command: "opencode",
      version: scenario.opencodeVersion,
      source: "PATH",
    },
    installedAgent: scenario.installedAgent,
    scenario: {
      run: {
        command: ["opencode", ...RUN_ARGS],
        calls: RUN_CALLS,
        note: "existing per-call `opencode run` pattern (plugin init measured through temp VS_LOG_FILE)",
      },
      attach: {
        serveCommand: scenario.metrics?.attach?.serveCommand ?? [
          "opencode",
          "serve",
          "--hostname",
          SERVE_HOSTNAME,
          "--port",
          "<free-port>",
        ],
        attachCalls: ATTACH_CALLS,
        serverCwd: "tempdir",
        portSelection: "free TCP port picked by script, never 4310/5265/4096",
        note: "shared server serve + run --attach pattern",
      },
    },
    metrics: scenario.metrics,
    cleanup: scenario.cleanup,
    checks,
    pass: failures.length === 0,
    failures,
  };

  const targetPath = mode === "baseline" ? baselinePath : afterPath;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");

  if (scenario.metrics) {
    const { run, attach } = scenario.metrics;
    console.log(
      `[repro-odw-attach] mode=${mode} pass=${record.pass} ` +
        `run.perCall=${JSON.stringify(run.perCallInits)} run.total=${run.totalInits} ` +
        `attach.serverInits=${attach.serverInitsFinal} attach.additional=${JSON.stringify(attach.attachAdditionalInits)} ` +
        `attach.port=${attach.serverPort} -> ${targetPath}`,
    );
  } else {
    console.log(`[repro-odw-attach] mode=${mode} pass=${record.pass} -> ${targetPath}`);
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(`[repro-odw-attach] FAIL: ${failure}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`[repro-odw-attach] fatal: ${error && error.stack ? error.stack : String(error)}`);
  process.exitCode = 1;
});
