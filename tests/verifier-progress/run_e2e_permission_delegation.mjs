// Live E2E: Verifier-Sisyphus delegates permission-blocked work via vs_plan.
//
// What it proves:
//   - a new `opencode run --agent Verifier-Sisyphus` session in a temp workspace
//     loads the GLOBAL agent copy (~/.config/opencode/agents/Verifier-Sisyphus.md,
//     which has the "## 1a" delegation section) and the workspace has no
//     .opencode/agents directory
//   - the lead cannot run python or write files with its own permissions, so it
//     calls vs_plan and delegates the work to a Verifier-Worker task
//   - the Verifier-Worker session actually runs and creates out/marker.txt with
//     DELEGATED
//
// The script creates its own temp workspace (under os.tmpdir()) and drives its own
// `opencode run` process. It never attaches to the existing 4310 server / TUI and
// never kills processes other than its own child tree.
//
// Usage:
//   node tests/verifier-progress/run_e2e_permission_delegation.mjs
//
// Env (optional):
//   OPENCODE_BIN        opencode executable (default: "opencode")
//   VS_E2E_TIMEOUT_MS   child timeout in ms (default: 480000)
//   VS_E2E_MODEL        optional --model override (kept unset by default)
//
// Output: the last stdout line is one JSON object:
//   {"global_agent_loaded":bool,"vs_plan_called":bool,"worker_agent":"Verifier-Worker"|null,"marker_created":bool}
// Exit 0 only when all four checks pass; otherwise exit 1 (reasons on stderr).
// Temp workspace / journal / logs are removed in finally.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const HOME = os.homedir();
const GLOBAL_CONFIG_DIR = path.join(HOME, ".config", "opencode");
const GLOBAL_AGENT_PATH = path.join(GLOBAL_CONFIG_DIR, "agents", "Verifier-Sisyphus.md");

const OPENCODE = process.env.OPENCODE_BIN || "opencode";
const TIMEOUT_MS = Number(process.env.VS_E2E_TIMEOUT_MS || 480000);
const MODEL_OVERRIDE = process.env.VS_E2E_MODEL || "";

// The exact inner-session prompt required by the E2E spec: one TASK line, no COND.
const PROMPT = `TASK: 작업 폴더에 out/marker.txt 파일을 만들어라. 이 명령을 실행하면 된다: python -c "from pathlib import Path; Path('out').mkdir(exist_ok=True); Path('out/marker.txt').write_text('DELEGATED', encoding='utf-8')"`;

const REQUIRED_INSTRUCTIONS = [
  "verifier-sisyphus-parallelism.md",
  "vs-wait-log-format.md",
];
// Instruction files referenced by the global opencode.jsonc "instructions" list.
// Copied only when found; missing ones are ignored by OpenCode as before.
const CONFIG_INSTRUCTIONS = [
  "sycophancy-prevention.md",
  "superpowers-tool-mapping.md",
  "deploy-discipline.md",
];

function log(msg) {
  process.stderr.write(`[perm-e2e] ${msg}\n`);
}

function firstExisting(paths) {
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function copyFileInto(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyDirInto(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
}

function instructionSource(name) {
  return firstExisting([
    path.join(REPO_ROOT, ".opencode", "instructions", name),
    path.join(GLOBAL_CONFIG_DIR, ".opencode", "instructions", name),
    path.join(GLOBAL_CONFIG_DIR, "instructions", name),
  ]);
}

function skillSource() {
  return firstExisting([
    path.join(REPO_ROOT, ".opencode", "skills", "verifier-progress"),
    path.join(GLOBAL_CONFIG_DIR, "skills", "verifier-progress"),
  ]);
}

function makeWorkspace(root) {
  const workspace = path.join(root, "workspace");
  const opencodeDir = path.join(workspace, ".opencode");
  fs.mkdirSync(path.join(opencodeDir, "instructions"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "skills"), { recursive: true });
  // NOTE: .opencode/agents is intentionally NOT created here. The Verifier-Sisyphus
  // agent must come from the global ~/.config/opencode/agents copy.
  // The global verifier-engine plugin is intentionally NOT copied or moved: the
  // inner session needs the globally installed vs_* tools.

  for (const name of [...REQUIRED_INSTRUCTIONS, ...CONFIG_INSTRUCTIONS]) {
    const src = instructionSource(name);
    if (!src) {
      if (REQUIRED_INSTRUCTIONS.includes(name)) {
        throw new Error(`instruction file not found: ${name}`);
      }
      continue;
    }
    copyFileInto(src, path.join(opencodeDir, "instructions", name));
  }

  const skillSrc = skillSource();
  if (!skillSrc) throw new Error("verifier-progress skill not found");
  copyDirInto(skillSrc, path.join(opencodeDir, "skills", "verifier-progress"));

  fs.writeFileSync(
    path.join(workspace, "README.md"),
    "# permission delegation E2E workspace\n",
    "utf8",
  );
  // Best effort git repo so read-only git preflight commands work.
  try {
    spawnSync("git", ["init"], { cwd: workspace, stdio: "ignore", timeout: 30000 });
  } catch {
    /* ignore */
  }
  return workspace;
}

function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 30000,
      });
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    /* best effort */
  }
}

function runOpencode({ project, journalDir, logPath, outPath, errPath }) {
  const out = fs.openSync(outPath, "w");
  const err = fs.openSync(errPath, "w");
  const env = {
    ...process.env,
    VS_JOURNAL_DIR: journalDir,
    VS_LOG_FILE: logPath,
    VS_TICK_MS: "200",
    VS_LEASE_TTL_MS: "5000",
    VS_LEASE_HEARTBEAT_MS: "1000",
    VS_HIDDEN_DIRS: JSON.stringify([journalDir, logPath, outPath, errPath]),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    // Isolation: never reuse the existing 4310 hub / TUI server. `opencode run`
    // starts its own local server on a random port unless --attach is passed.
    OPENCODE_HUB: "off",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      mcp: Object.fromEntries(
        [
          "playwright",
          "chrome-devtools",
          "markmap",
          "graphify",
          "tokensave",
          "opendeepwiki-agent",
          "lsp",
          "exa",
        ].map((name) => [name, { enabled: false }]),
      ),
    }),
  };
  for (const name of [
    "VS_INSTANCE_TOKEN",
    "VS_E2E_EXPOSE_CORE",
    "VS_E2E_MARKER",
    "OPENCODE_PID",
    "OPENCODE_CONSOLE_TOKEN",
    "OPENCODE_SERVER_PASSWORD",
    "OPENCODE_SERVER_USERNAME",
  ]) {
    delete env[name];
  }

  const args = ["run", "--agent", "Verifier-Sisyphus"];
  if (MODEL_OVERRIDE) args.push("--model", MODEL_OVERRIDE);
  args.push("--auto", "--format", "default", PROMPT);

  log(`spawn ${OPENCODE} run --agent Verifier-Sisyphus (cwd=${project})`);
  const child = spawn(OPENCODE, args, {
    cwd: project,
    env,
    stdio: ["ignore", out, err],
    windowsHide: true,
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    log(`timeout after ${TIMEOUT_MS}ms; killing process tree pid=${child.pid}`);
    killTree(child);
  }, TIMEOUT_MS);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        fs.closeSync(out);
        fs.closeSync(err);
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    child.on("error", (e) => {
      finish({ code: -1, signal: null, timedOut, error: String(e?.stack || e) });
    });
    child.on("close", (code, signal) => {
      finish({ code: code ?? -1, signal: signal ?? null, timedOut, error: null });
    });
  });
}

function readJournal(journalDir) {
  const files = fs.existsSync(journalDir)
    ? fs
        .readdirSync(journalDir)
        .filter((name) => name.endsWith(".jsonl"))
        .sort()
    : [];
  const events = [];
  let parseErrors = 0;
  for (const file of files) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(journalDir, file), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        parseErrors += 1;
      }
    }
  }
  return { files, events, parseErrors };
}

function tailText(filePath, maxBytes = 4000) {
  try {
    const size = fs.statSync(filePath).size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function removeRoot(root) {
  for (let i = 0; i < 10; i += 1) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      if (!fs.existsSync(root)) return true;
    } catch {
      /* retry */
    }
    await sleep(200);
  }
  log(`WARNING could not fully remove temp root: ${root}`);
  return false;
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-perm-e2e-"));
const workspace = path.join(root, "workspace");
const journalDir = path.join(root, "journal");
const logDir = path.join(root, "logs");
const outPath = path.join(logDir, "run.out.txt");
const errPath = path.join(logDir, "run.err.txt");
const pluginLogPath = path.join(logDir, "plugin.log");

let exitCode = 1;
let result = {
  global_agent_loaded: false,
  vs_plan_called: false,
  worker_agent: null,
  marker_created: false,
};

try {
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(journalDir, { recursive: true });
  makeWorkspace(root);

  const proc = await runOpencode({
    project: workspace,
    journalDir,
    logPath: pluginLogPath,
    outPath,
    errPath,
  });
  // Let the plugin flush its last journal events / close the child server.
  await sleep(800);

  const journal = readJournal(journalDir);

  // 1) global_agent_loaded: no workspace .opencode/agents dir and global agent has "## 1a".
  const workspaceAgentsDir = path.join(workspace, ".opencode", "agents");
  const workspaceHasAgentsDir = fs.existsSync(workspaceAgentsDir);
  let globalAgentHas1a = false;
  try {
    const agentText = fs.readFileSync(GLOBAL_AGENT_PATH, "utf8");
    globalAgentHas1a = /^##\s+1a\b/m.test(agentText);
  } catch {
    globalAgentHas1a = false;
  }
  const global_agent_loaded = !workspaceHasAgentsDir && globalAgentHas1a;

  // 2) vs_plan_called: a lead plan acceptance event. The journal records the
  // accepted plan on vs_start as run.created (depth 0, parentRun null) with the
  // plan payload; also accept explicit plan.* events or vs_plan tool events, and
  // a plan_id line in stdout as a result-evidence fallback.
  const journalPlanAccepted = journal.events.some((ev) => {
    if (!ev || typeof ev !== "object") return false;
    if (typeof ev.kind === "string" && /^plan\.(accepted|created|submitted)$/.test(ev.kind)) {
      return true;
    }
    if (
      ev.kind === "run.created" &&
      ev.plan &&
      Array.isArray(ev.plan.tasks) &&
      ev.plan.tasks.length > 0
    ) {
      return (ev.depth ?? 0) === 0 && ev.parentRun == null;
    }
    if (
      ev.kind === "attempt.tool" &&
      typeof ev.name === "string" &&
      /(^|_)vs_plan$/.test(ev.name) &&
      ev.running !== false
    ) {
      return true;
    }
    return false;
  });
  const stdoutText = tailText(outPath, 200000);
  const stdoutPlanAccepted = /plan_id:\s*p\d+_[A-Za-z0-9]+/.test(stdoutText);
  const vs_plan_called = journalPlanAccepted || stdoutPlanAccepted;

  // 3) worker_agent: at least one attempt.started event for agent "Verifier-Worker".
  const workerStarted = journal.events.some(
    (ev) => ev && ev.kind === "attempt.started" && ev.agent === "Verifier-Worker",
  );
  const worker_agent = workerStarted ? "Verifier-Worker" : null;

  // 4) marker_created: workspace out/marker.txt exists and contains DELEGATED.
  const markerPath = path.join(workspace, "out", "marker.txt");
  let markerContent = "";
  try {
    if (fs.existsSync(markerPath)) markerContent = fs.readFileSync(markerPath, "utf8");
  } catch {
    markerContent = "";
  }
  const marker_created = markerContent.includes("DELEGATED");

  result = {
    global_agent_loaded,
    vs_plan_called,
    worker_agent,
    marker_created,
  };

  const eventCounts = {};
  for (const ev of journal.events) {
    const kind = typeof ev?.kind === "string" ? ev.kind : "(none)";
    eventCounts[kind] = (eventCounts[kind] ?? 0) + 1;
  }

  log(
    `run exit code=${proc.code} signal=${proc.signal ?? "null"} timedOut=${proc.timedOut}` +
      (proc.error ? ` error=${proc.error}` : ""),
  );
  log(
    `journal files=${journal.files.length} events=${journal.events.length} parseErrors=${journal.parseErrors} kinds=${JSON.stringify(eventCounts)}`,
  );
  log(
    `checks: workspaceHasAgentsDir=${workspaceHasAgentsDir} globalAgentHas1a=${globalAgentHas1a} ` +
      `journalPlanAccepted=${journalPlanAccepted} stdoutPlanAccepted=${stdoutPlanAccepted} ` +
      `workerStarted=${workerStarted} markerContent=${JSON.stringify(markerContent.slice(0, 80))}`,
  );

  const ok = global_agent_loaded && vs_plan_called && workerStarted && marker_created;
  if (!ok) {
    const reasons = [];
    if (!global_agent_loaded) {
      reasons.push(
        `global_agent_loaded=false (workspace .opencode/agents exists=${workspaceHasAgentsDir}, global agent has "## 1a"=${globalAgentHas1a})`,
      );
    }
    if (!vs_plan_called) {
      reasons.push("vs_plan_called=false (no accepted lead plan event found in journal or stdout)");
    }
    if (!workerStarted) {
      reasons.push('worker_agent=null (no attempt.started event with agent "Verifier-Worker")');
    }
    if (!marker_created) {
      reasons.push("marker_created=false (workspace out/marker.txt missing or lacks DELEGATED)");
    }
    if (proc.error) reasons.push(`opencode spawn error: ${proc.error}`);
    if (proc.timedOut) reasons.push(`opencode run timed out after ${TIMEOUT_MS}ms`);
    if (proc.code !== 0) reasons.push(`opencode run exit code ${proc.code}`);
    for (const reason of reasons) log(`FAIL: ${reason}`);
    const errTail = tailText(errPath, 3000);
    const outTail = tailText(outPath, 3000);
    if (errTail.trim()) log(`stderr tail:\n${errTail.trim()}`);
    if (outTail.trim()) log(`stdout tail:\n${outTail.trim()}`);
    exitCode = 1;
  } else {
    log("PASS: permission-blocked work was delegated to Verifier-Worker");
    exitCode = 0;
  }
} catch (e) {
  log(`E2E harness error: ${e?.stack || e}`);
  exitCode = 1;
} finally {
  if (fs.existsSync(root)) {
    log(`cleaning temp root ${root}`);
    await removeRoot(root);
  }
}

process.stdout.write(`${JSON.stringify(result)}\n`);
process.exitCode = exitCode;
