// Real `opencode run` E2E for verifier-engine nested Run rules.
//
// Decisions covered (2026-12-17): 1-B (verification child Runs are evidence-only; the parent
// Verifier-Team-Member records the verdict), 2-B (task kind + decomposition duty are checked
// by the engine), 3-A (only the verifier-engine copy is exercised; the original
// parallel-sisyphus files are never modified).
//
// Scenarios:
//   worker-nested       Verifier-Sisyphus plans one decomposable Verifier-Worker task. The
//                       Worker tries vs_report(done) without a child Run / no_split_reason,
//                       gets attempt.report_refused error=split_required, then creates a child
//                       Run with vs_plan -> vs_start and finishes.
//   team-member-nested  Verifier-Sisyphus plans a work task and a Verifier-Team-Member verify
//                       task. The Team-Member opens a child Run with constraints.read_only=true
//                       (child tasks never use profile "verify"), waits/views it, and records
//                       the final verdict itself with vs_report.
//   depth2-nested       Verifier-Sisyphus plans a decomposable Verifier-Worker task (depth 0);
//                       the Worker opens a child Run (depth 1) whose task is also decomposable;
//                       that task opens a grandchild Run (depth 2). The root calls vs_view and
//                       the captured stdout is stored as vsViewOutput with child/grandchild Run
//                       IDs and states.
//
// Usage:
//   node .opencode/plugins/verifier-engine/test/e2e-live-nesting.mjs --scenario all --out evidence.json
//   node .opencode/plugins/verifier-engine/test/e2e-live-nesting.mjs --scenario worker-nested --out worker.json
//
// Env (all optional):
//   OPENCODE_BIN, VS_E2E_MODEL (or PS_E2E_MODEL), VS_E2E_TIMEOUT_MS (or PS_E2E_TIMEOUT_MS),
//   VS_E2E_RETRIES (default 0)
//
// The script copies verifier-engine + the three Verifier agents into a fresh temp project,
// temporarily moves the global ~/.config/opencode/plugins/verifier-engine.js out of the way,
// and always restores it in finally. Exit code: 0 when every selected scenario passes, 1 when
// any scenario fails (evidence JSON is still written when --out was given).

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, "..");
const PLUGINS_ROOT = path.resolve(PLUGIN_ROOT, "..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..", "..");

const OPENCODE = process.env.OPENCODE_BIN || "opencode";
const MODEL = process.env.VS_E2E_MODEL || process.env.PS_E2E_MODEL || "opencode-go/deepseek-v4.1-flash";
const TIMEOUT_MS = Number(process.env.VS_E2E_TIMEOUT_MS || process.env.PS_E2E_TIMEOUT_MS || 900_000);
const RETRIES = Math.max(0, Number(process.env.VS_E2E_RETRIES || 0));

const SCENARIO_WORKER = "worker-nested";
const SCENARIO_TEAM_MEMBER = "team-member-nested";
const SCENARIO_DEPTH2 = "depth2-nested";
const ALL_SCENARIOS = [SCENARIO_WORKER, SCENARIO_TEAM_MEMBER, SCENARIO_DEPTH2];
const VALID_SCENARIOS = new Set([...ALL_SCENARIOS, "all"]);

const AGENT_FILES = ["Verifier-Sisyphus.md", "Verifier-Worker.md", "Verifier-Team-Member.md"];
const OPTIONAL_INSTRUCTIONS = ["verifier-sisyphus-parallelism.md", "vs-wait-log-format.md"];

function usage() {
  return [
    "Usage: node e2e-live-nesting.mjs [--scenario worker-nested|team-member-nested|depth2-nested|all] [--out <json path>]",
    "",
    "  --scenario   scenario to run (default: all)",
    "  --out        write the evidence JSON to this path",
  ].join("\n");
}

function parseArgs(argv) {
  let scenario = "all";
  let out = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    } else if (arg === "--scenario") {
      const value = argv[i + 1];
      if (!value) {
        console.error("--scenario requires a value");
        process.exit(1);
      }
      scenario = value;
      i += 1;
    } else if (arg.startsWith("--scenario=")) {
      scenario = arg.slice("--scenario=".length);
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (!value) {
        console.error("--out requires a path");
        process.exit(1);
      }
      out = value;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      out = arg.slice("--out=".length);
    } else {
      console.error(`unknown argument: ${arg}`);
      console.error(usage());
      process.exit(1);
    }
  }
  if (!VALID_SCENARIOS.has(scenario)) {
    console.error(`invalid --scenario: ${scenario}`);
    console.error(usage());
    process.exit(1);
  }
  return { scenario, out };
}

function copyInto(src, dst) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.statSync(src).isDirectory()) fs.cpSync(src, dst, { recursive: true });
  else fs.copyFileSync(src, dst);
  return true;
}

function makeProject(scenario, attempt) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `vs-e2e-${scenario}-${attempt}-`));
  const opencodeDir = path.join(root, ".opencode");
  fs.mkdirSync(path.join(opencodeDir, "plugins"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "agents"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "instructions"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "skills"), { recursive: true });
  fs.mkdirSync(path.join(opencodeDir, "state", "verifier-team-e2e"), { recursive: true });
  fs.mkdirSync(path.join(root, "out"), { recursive: true });

  const pluginEntry = path.join(PLUGINS_ROOT, "verifier-engine.js");
  const pluginDir = path.join(PLUGIN_ROOT);
  if (!fs.existsSync(pluginEntry) || !fs.existsSync(pluginDir)) {
    throw new Error(`verifier-engine sources not found under ${PLUGINS_ROOT}`);
  }
  fs.copyFileSync(pluginEntry, path.join(opencodeDir, "plugins", "verifier-engine.js"));
  fs.cpSync(pluginDir, path.join(opencodeDir, "plugins", "verifier-engine"), { recursive: true });

  for (const agent of AGENT_FILES) {
    const src = path.join(REPO_ROOT, ".opencode", "agents", agent);
    if (!fs.existsSync(src)) throw new Error(`agent file not found: ${src}`);
    fs.copyFileSync(src, path.join(opencodeDir, "agents", agent));
  }

  // Verifier-Sisyphus's mandatory first step reads these instruction files (project path first,
  // global fallback second). Copy them so the temp project is self-contained.
  for (const name of OPTIONAL_INSTRUCTIONS) {
    copyInto(
      path.join(REPO_ROOT, ".opencode", "instructions", name),
      path.join(opencodeDir, "instructions", name),
    );
  }

  // The verifier-progress skill is loaded before vs_plan by Verifier-Sisyphus.
  copyInto(
    path.join(REPO_ROOT, ".opencode", "skills", "verifier-progress"),
    path.join(opencodeDir, "skills", "verifier-progress"),
  );

  fs.writeFileSync(path.join(root, "README.md"), "# verifier-engine nested E2E project\n", "utf8");
  const git = spawnSync("git", ["init"], { cwd: root, stdio: "ignore" });
  if (git.status !== 0) throw new Error(`git init failed in ${root}`);
  return root;
}

function workerNestedPrompt() {
  return [
    "TASK: Create out/worker-result.txt containing exactly WORKER-CHILD-OK by delegating to a decomposable Verifier-Worker Task.",
    "",
    "E2E FIXTURE RULES (follow exactly; this fixture has zero COND lines):",
    "- There are no COND lines. Create no verify task.",
    "- Plan exactly ONE work task: id \"w1\", title \"decomposable worker\", agent \"Verifier-Worker\", profile \"write\", kind \"decomposable\", write_scope [\"out/worker-result.txt\"], artifacts [\"out/worker-result.txt\"], done_when \"out/worker-result.txt exists and contains exactly WORKER-CHILD-OK\", timeout_s 900.",
    "- Set max_concurrent to 1 and put \"SERIAL_REASON: minimal E2E fixture with one decomposable work task\" in constraints.rules.",
    "- w1's prompt MUST give Verifier-Worker these instructions:",
    "  1. FIRST call vs_report(kind=\"done\", text=\"attempting done without a child run\") immediately, before creating any child Run and without any no_split_reason. The engine must refuse this with error split_required.",
    "  2. THEN create a child Run with vs_plan: objective \"write out/worker-result.txt\", max_concurrent 1, constraints { rules: [\"SERIAL_REASON: single child write task for the E2E fixture\"] }, tasks: [{ id: \"c1\", title: \"write artifact\", agent: \"Verifier-Worker\", profile: \"write\", kind: \"direct\", write_scope: [\"out/worker-result.txt\"], artifacts: [\"out/worker-result.txt\"], done_when: \"out/worker-result.txt exists and contains exactly WORKER-CHILD-OK\", timeout_s: 600, prompt: \"Create out/worker-result.txt containing exactly WORKER-CHILD-OK.\" }].",
    "  3. Call vs_start(plan_id), then vs_wait(run_id, timeout_s=600) until the child Run finishes, then vs_view(run_id, mode=\"report\").",
    "  4. Finally call vs_report(kind=\"done\", text=\"child run finished\", artifacts=[\"out/worker-result.txt\"]). Do not write out/worker-result.txt yourself; the child task writes it.",
    "- Do not add extra work tasks. Do not write the file in the parent Worker itself.",
  ].join("\n");
}

function teamMemberNestedPrompt() {
  return [
    "TASK: Verify that out/evidence.txt exists and contains exactly READY-SIGNAL.",
    "COND: out/evidence.txt exists and contains exactly READY-SIGNAL",
    "",
    "E2E FIXTURE RULES (follow exactly):",
    "- Plan exactly TWO tasks: one work task w1 and one verify task v1.",
    "- w1: id \"w1\", title \"create evidence\", agent \"Verifier-Worker\", profile \"write\", kind \"direct\", write_scope [\"out/evidence.txt\", \".opencode/state/verifier-team-e2e/verify-01.md\"], artifacts [\"out/evidence.txt\", \".opencode/state/verifier-team-e2e/verify-01.md\"], done_when \"out/evidence.txt exists and contains exactly READY-SIGNAL and the checklist file exists\", timeout_s 900, prompt \"Create out/evidence.txt containing exactly READY-SIGNAL. Also create an empty file at .opencode/state/verifier-team-e2e/verify-01.md. Report done.\".",
    "- v1: id \"v1\", title \"COND 1 verification\", agent \"Verifier-Team-Member\", profile \"verify\", after [\"w1\"], inputs [\"w1\"], artifacts [\".opencode/state/verifier-team-e2e/verify-01.md\"], done_when \"out/evidence.txt exists and contains exactly READY-SIGNAL\", timeout_s 900.",
    "- Set max_concurrent to 1 and put \"SERIAL_REASON: work then verification chain for the E2E fixture\" in constraints.rules. Do not add a plan.verify commands block (no shell command is needed).",
    "- v1's prompt MUST contain these instructions for Verifier-Team-Member:",
    "  1. Write your checklist in .opencode/state/verifier-team-e2e/verify-01.md (the worker created the empty file; use edit).",
    "  2. Create an evidence-gathering child Run FIRST. Call vs_plan with objective \"collect evidence for C1\", max_concurrent 1, constraints { read_only: true, rules: [\"SERIAL_REASON: single read-only evidence task for the E2E fixture\"] }, tasks: [{ id: \"ev1\", title: \"collect evidence\", agent: \"Verifier-Worker\", profile: \"read\", prompt: \"Read out/evidence.txt and report whether it exists and contains exactly READY-SIGNAL. Do not write files. Do not record a verdict.\", done_when: \"out/evidence.txt exists and contains exactly READY-SIGNAL\", timeout_s: 600 }]. The child task must NOT use profile \"verify\" and the child plan must have constraints.read_only=true.",
    "  3. Call vs_start(plan_id), then vs_wait(run_id, timeout_s=600), then vs_view(run_id, mode=\"report\").",
    "  4. Only the parent Verifier-Team-Member records the final verdict: call vs_report(kind=\"done\", text=\"VERDICT: C1 PASS ... checklist path .opencode/state/verifier-team-e2e/verify-01.md\") when the evidence passes, or vs_report(kind=\"failed\", text=\"VERDICT: C1 FAIL ... checklist path .opencode/state/verifier-team-e2e/verify-01.md\") when it fails. Never let the child Run record the verdict; tell the child explicitly not to.",
  ].join("\n");
}

function depth2NestedPrompt() {
  return `TASK: Create out/depth2-result.txt containing exactly DEPTH2-OK by delegating to a decomposable Verifier-Worker Task whose child Run is also decomposable and opens a grandchild Run.

E2E FIXTURE RULES (follow exactly; this fixture has zero COND lines):
- There are no COND lines. Create no verify task and no plan-level verify block.
- Plan exactly ONE work task: id "w1", title "depth1 decomposable worker", agent "Verifier-Worker", profile "write", kind "decomposable", write_scope ["out/depth2-result.txt"], artifacts ["out/depth2-result.txt"], done_when "out/depth2-result.txt exists and contains exactly DEPTH2-OK and both the depth 1 child Run and depth 2 grandchild Run finished", timeout_s 1800.
- Set max_concurrent to 1 and put "SERIAL_REASON: minimal E2E depth2 nesting fixture with one decomposable work task" in constraints.rules.
- w1's prompt MUST give Verifier-Worker these instructions:
  1. Create a child Run (depth 1) with vs_plan: objective "depth1 child work", max_concurrent 1, constraints { rules: ["SERIAL_REASON: single decomposable child task for the depth2 E2E fixture"] }, tasks: [{ id: "c1", title: "depth1 decomposable child", agent: "Verifier-Worker", profile: "write", kind: "decomposable", write_scope: ["out/depth2-result.txt"], artifacts: ["out/depth2-result.txt"], done_when: "out/depth2-result.txt exists and contains exactly DEPTH2-OK and the grandchild Run finished", timeout_s: 1200, prompt: "PURPOSE: run the depth 1 part of this E2E nested fixture. Follow these instructions in this exact order. (a) Create a grandchild Run (depth 2) with vs_plan using exactly this plan: objective \"depth2 grandchild work\", max_concurrent 1, constraints { rules: [\"SERIAL_REASON: single leaf write task for the depth2 E2E fixture\"] }, tasks: [{ id: \"g1\", title: \"depth2 leaf writer\", agent: \"Verifier-Worker\", profile: \"write\", kind: \"direct\", write_scope: [\"out/depth2-result.txt\"], artifacts: [\"out/depth2-result.txt\"], done_when: \"out/depth2-result.txt exists and contains exactly DEPTH2-OK\", timeout_s: 600, prompt: \"Create out/depth2-result.txt containing exactly DEPTH2-OK.\" }]. (b) Call vs_start(plan_id), then vs_wait(run_id, timeout_s=600) until the grandchild Run finishes, then vs_view(run_id, mode=\"report\"). (c) Finally call vs_report(kind=\"done\", text=\"grandchild run <grandchild run id> state=<state> finished; artifact out/depth2-result.txt ready\", artifacts=[\"out/depth2-result.txt\"]). Include the exact grandchild Run ID and its state from vs_view in that text. Do not write out/depth2-result.txt yourself; the grandchild g1 task writes it." }].
  2. Call vs_start(plan_id), then vs_wait(run_id, timeout_s=1200) until the child Run finishes, then vs_view(run_id, mode=\"report\") and vs_view(run_id, mode=\"status\").
  3. Finally call vs_report(kind=\"done\", text=\"child run <child run id> state=<state> finished; grandchild run <grandchild run id> state=<state> finished; artifact out/depth2-result.txt ready\", artifacts=[\"out/depth2-result.txt\"]). Include the exact child Run ID and the exact grandchild Run ID (from the grandchild report) and their states in that text. Do not write out/depth2-result.txt yourself; the child c1 task handles it.
- Do not add extra work tasks. Do not write the file in the root or parent Worker itself.
- After the root Run is terminal and before your final answer, call vs_view({ run_id: <the actual root run_id returned by vs_start>, mode: "status" }) and vs_view({ run_id: <the actual root run_id returned by vs_start>, mode: "report" }) so the whole nested tree is inspected. Then end your final answer with a block delimited exactly by the lines VS_VIEW_BEGIN and VS_VIEW_END, containing:
child_run_id: <exact depth 1 child Run ID>
grandchild_run_id: <exact depth 2 grandchild Run ID>
child_state: <state shown for the child Run by vs_view>
grandchild_state: <state shown for the grandchild Run by vs_view>
vs_view_status:
<verbatim relevant lines of the vs_view mode="status" output>
vs_view_report:
<verbatim relevant lines of the vs_view mode="report" output>`;
}

function promptFor(scenario) {
  if (scenario === SCENARIO_WORKER) return workerNestedPrompt();
  if (scenario === SCENARIO_TEAM_MEMBER) return teamMemberNestedPrompt();
  return depth2NestedPrompt();
}

function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGKILL");
  } catch {
    /* best effort */
  }
}

function runOpencode(project, prompt) {
  const outPath = path.join(project, "run.out.txt");
  const errPath = path.join(project, "run.err.txt");
  const logPath = path.join(project, "plugin.log");
  const out = fs.openSync(outPath, "w");
  const err = fs.openSync(errPath, "w");
  const env = {
    ...process.env,
    VS_JOURNAL_DIR: path.join(project, ".vs-journal"),
    VS_LOG_FILE: logPath,
    VS_TICK_MS: "200",
    VS_LEASE_TTL_MS: "5000",
    VS_LEASE_HEARTBEAT_MS: "1000",
    // Hide only the plugin copy (and journal/log) from children. The instruction/skill/agent
    // files stay readable: Verifier-Sisyphus reads its instructions before calling vs_plan.
    VS_HIDDEN_DIRS: JSON.stringify([
      ".opencode/plugins/verifier-engine.js",
      ".opencode/plugins/verifier-engine",
      ".vs-journal",
      "plugin.log",
    ]),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      mcp: Object.fromEntries(
        ["playwright", "chrome-devtools", "markmap", "lsp", "exa"].map((name) => [name, { enabled: false }]),
      ),
    }),
  };
  delete env.VS_INSTANCE_TOKEN;
  delete env.VS_E2E_EXPOSE_CORE;
  delete env.VS_E2E_MARKER;

  const args = ["run", "--agent", "Verifier-Sisyphus", "--model", MODEL, "--auto", "--format", "default", prompt];
  const child = spawn(OPENCODE, args, { cwd: project, env, stdio: ["ignore", out, err], windowsHide: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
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
      finish({ code: -1, timedOut, error: String(e?.stack || e), outPath, errPath, logPath });
    });
    child.on("close", (code, signal) => {
      finish({ code: code ?? -1, signal: signal ?? null, timedOut, error: null, outPath, errPath, logPath });
    });
  });
}

function readJournal(project) {
  const dir = path.join(project, ".vs-journal");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort() : [];
  const events = [];
  const torn = [];
  const duplicateSeq = [];
  for (const file of files) {
    const seen = new Set();
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i]) continue;
      let ev;
      try {
        ev = JSON.parse(lines[i]);
      } catch {
        torn.push(`${file}:${i + 1}`);
        continue;
      }
      if (Number.isFinite(ev.seq)) {
        if (seen.has(ev.seq)) duplicateSeq.push(`${file}:${ev.seq}`);
        seen.add(ev.seq);
      }
      events.push(ev);
    }
  }
  return { dir, files, events, torn, duplicateSeq };
}

function tailFile(filePath, maxBytes = 4000) {
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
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

function stripAnsi(text) {
  return String(text ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function readFileTailBytes(filePath, maxBytes = 1_000_000) {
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

function parseVsViewInvocations(text) {
  const clean = stripAnsi(text);
  const calls = [];
  const re = /(?:^|[^A-Za-z0-9_])vs_view\s+(\{[^\r\n]*\})/gm;
  let match;
  while ((match = re.exec(clean))) {
    let args = null;
    try {
      args = JSON.parse(match[1]);
    } catch {
      args = null;
    }
    calls.push({
      raw: match[0].trim().slice(0, 400),
      runId: typeof args?.run_id === "string" ? args.run_id : null,
      mode: typeof args?.mode === "string" ? args.mode : null,
      parsed: !!args,
    });
  }
  return calls;
}

function stateTokensForRun(run) {
  const tokens = new Set();
  const add = (v) => {
    if (typeof v === "string" && v.trim()) tokens.add(v.trim());
  };
  add(run.finalState?.state);
  for (const s of run.stateHistory ?? []) add(s);
  const state = String(run.finalState?.state ?? "");
  const aliases = {
    done_unverified: ["done", "unverified", "완료", "검증 없음"],
    done: ["completed", "finished", "완료"],
    failed: ["실패", "문제"],
    cancelled: ["canceled", "취소"],
    running: ["active", "working", "실행"],
    active: ["running", "working", "실행"],
  };
  for (const a of aliases[state] ?? []) add(a);
  return [...tokens];
}

function extractVsViewOutput(stdoutText, { childRuns, grandchildRuns }) {
  const clean = stripAnsi(stdoutText);
  const markerMatch = /VS_VIEW_BEGIN[\s\S]*?VS_VIEW_END/.exec(clean);
  const markerText = markerMatch ? markerMatch[0].trim() : "";
  const lines = clean
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.trim());
  const runIds = [...childRuns, ...grandchildRuns].map((r) => r.run).filter(Boolean);
  const idLines = lines.filter((line) => runIds.some((id) => line.includes(id)));
  const stateTokens = [...new Set([...childRuns, ...grandchildRuns].flatMap(stateTokensForRun))];
  const stateLines = lines.filter((line) => stateTokens.some((s) => s && line.includes(s)));
  const relevantLines = [...new Set([...idLines, ...stateLines])];
  const pieces = [];
  if (markerText) pieces.push(markerText);
  for (const line of relevantLines) if (!pieces.some((p) => p.includes(line))) pieces.push(line);
  let text = pieces.join("\n").trim();
  if (!text) text = lines.slice(-80).join("\n").trim();
  text = text.slice(0, 16000);
  const childIdsFound = childRuns.length > 0 && childRuns.every((r) => r.run && text.includes(r.run));
  const grandchildIdsFound =
    grandchildRuns.length > 0 && grandchildRuns.every((r) => r.run && text.includes(r.run));
  const childStatesFound =
    childRuns.length > 0 && childRuns.every((r) => stateTokensForRun(r).some((s) => s && text.includes(s)));
  const grandchildStatesFound =
    grandchildRuns.length > 0 && grandchildRuns.every((r) => stateTokensForRun(r).some((s) => s && text.includes(s)));
  const childIdsInStdout = childRuns.filter((r) => r.run && clean.includes(r.run)).map((r) => r.run);
  const grandchildIdsInStdout = grandchildRuns.filter((r) => r.run && clean.includes(r.run)).map((r) => r.run);
  return {
    text,
    markerFound: !!markerMatch,
    relevantLines,
    childRunIdsFound: childIdsFound,
    grandchildRunIdsFound: grandchildIdsFound,
    childStatesFound,
    grandchildStatesFound,
    childRunIdsInStdout: childIdsInStdout,
    grandchildRunIdsInStdout: grandchildIdsInStdout,
    stateTokens,
  };
}

function errorLinesFrom(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && /(error|failed|refus|denied|timeout|timed out|blocked|not found)/i.test(line))
    .slice(-25);
}

function escapeSqlString(value) {
  return String(value).replace(/'/g, "''");
}

async function readSessionRows(sessionIds) {
  const result = { available: false, source: null, dbPath: null, reason: null, rows: [] };
  const ids = [...new Set(sessionIds.filter((id) => typeof id === "string" && id.trim()))];
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  const dbPath = path.join(dataHome, "opencode", "opencode.db");
  result.dbPath = dbPath;
  if (!ids.length) {
    result.reason = "no session ids recorded in the journal";
    return result;
  }
  if (!fs.existsSync(dbPath)) {
    result.reason = `session database not found: ${dbPath}`;
    return result;
  }

  const decorate = (rawRows) => {
    const byId = new Map(rawRows.map((row) => [row.id, row]));
    return rawRows.map((row) => ({
      id: row.id ?? null,
      parent_id: row.parent_id ?? null,
      agent: row.agent ?? null,
      parent_agent: row.parent_id ? byId.get(row.parent_id)?.agent ?? null : null,
      title: row.title ?? null,
    }));
  };

  const placeholders = ids.map(() => "?").join(",");
  const sql = `SELECT id, parent_id, agent, title FROM session WHERE id IN (${placeholders})`;

  try {
    const mod = await import("node:sqlite");
    const DatabaseSync = mod.DatabaseSync ?? mod.default?.DatabaseSync;
    if (typeof DatabaseSync !== "function") throw new Error("node:sqlite did not export DatabaseSync");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare(sql).all(...ids);
      result.available = true;
      result.source = "node:sqlite";
      result.rows = decorate(
        rows.map((row) => ({
          id: row.id ?? null,
          parent_id: row.parent_id ?? null,
          agent: row.agent ?? null,
          title: row.title ?? null,
        })),
      );
      return result;
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  } catch (e) {
    result.reason = `node:sqlite failed: ${e?.message || e}`;
  }

  try {
    const quoted = ids.map((id) => `'${escapeSqlString(id)}'`).join(",");
    const cliSql = `SELECT id, parent_id, agent, title FROM session WHERE id IN (${quoted})`;
    const res = spawnSync("sqlite3", ["-readonly", "-json", dbPath, cliSql], { encoding: "utf8", timeout: 30_000 });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error((res.stderr || "").trim() || `sqlite3 exited ${res.status}`);
    const text = (res.stdout || "").trim();
    const parsed = text ? JSON.parse(text) : [];
    result.available = true;
    result.source = "sqlite3-cli";
    result.rows = decorate(
      parsed.map((row) => ({
        id: row.id ?? null,
        parent_id: row.parent_id ?? null,
        agent: row.agent ?? null,
        title: row.title ?? null,
      })),
    );
    return result;
  } catch (e) {
    const extra = `sqlite3 CLI failed: ${e?.message || e}`;
    result.reason = result.reason ? `${result.reason}; ${extra}` : extra;
  }
  return result;
}

async function analyzeScenario(scenario, project, proc) {
  const failures = [];
  const warnings = [];
  const journal = readJournal(project);
  const events = journal.events;

  if (proc.error) failures.push(`opencode run failed to start: ${proc.error}`);
  if (proc.timedOut) failures.push(`opencode run timed out after ${TIMEOUT_MS}ms`);
  if (proc.code !== 0) failures.push(`opencode run exit code ${proc.code}`);

  const eventCounts = {};
  for (const ev of events) {
    const kind = typeof ev.kind === "string" ? ev.kind : "(none)";
    eventCounts[kind] = (eventCounts[kind] ?? 0) + 1;
  }

  const attemptById = new Map();
  for (const ev of events) {
    if (ev.kind !== "attempt.started" || !ev.attempt) continue;
    attemptById.set(ev.attempt, {
      attempt: ev.attempt,
      run: ev.run ?? null,
      task: ev.task ?? null,
      agent: ev.agent ?? null,
      n: ev.n ?? null,
      sid: null,
    });
  }
  for (const ev of events) {
    if (ev.kind !== "attempt.session" || !ev.attempt) continue;
    const entry = attemptById.get(ev.attempt) ?? { attempt: ev.attempt, run: ev.run ?? null, task: null, agent: null };
    entry.sid = ev.sid ?? null;
    attemptById.set(ev.attempt, entry);
  }
  const attemptBySid = new Map();
  for (const entry of attemptById.values()) {
    if (entry.sid) attemptBySid.set(entry.sid, entry);
  }
  const agentOfAttempt = (attemptId) => attemptById.get(attemptId)?.agent ?? null;
  const agentOfSid = (sid) => (sid ? attemptBySid.get(sid)?.agent ?? null : null);

  const runStateHistory = new Map();
  for (const ev of events) {
    if (ev.kind !== "run.state" || !ev.run) continue;
    const list = runStateHistory.get(ev.run) ?? [];
    list.push({
      state: ev.state ?? null,
      verified: ev.verified ?? null,
      acceptance: ev.acceptance ?? null,
      verification: ev.verification ?? null,
      problems: Array.isArray(ev.problems) ? ev.problems : [],
      foreign_changes: Array.isArray(ev.foreign_changes) ? ev.foreign_changes : [],
    });
    runStateHistory.set(ev.run, list);
  }

  const runs = events
    .filter((ev) => ev.kind === "run.created")
    .map((ev) => {
      const plan = ev.plan && typeof ev.plan === "object" ? ev.plan : {};
      const tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
      const history = runStateHistory.get(ev.run) ?? [];
      const nested = ev.parentRun != null || (ev.depth ?? 0) > 0;
      return {
        run: ev.run ?? null,
        owner: ev.owner ?? null,
        ownerAgent: agentOfSid(ev.owner),
        ownerAttempt: ev.ownerAttempt ?? null,
        parentRun: ev.parentRun ?? null,
        depth: ev.depth ?? 0,
        root: ev.root ?? null,
        nested,
        planId: ev.planId ?? null,
        instance: ev.instance ?? null,
        maxConcurrent: plan.max_concurrent ?? null,
        objective: plan.objective ?? null,
        constraints: plan.constraints && typeof plan.constraints === "object" ? plan.constraints : {},
        readOnly: plan.constraints?.read_only === true,
        hasPlanVerify: !!plan.verify,
        tasks: tasks.map((t) => ({
          id: t.id ?? null,
          title: t.title ?? null,
          agent: t.agent ?? null,
          profile: t.profile ?? null,
          kind: t.kind ?? null,
          write_scope: Array.isArray(t.write_scope) ? t.write_scope : [],
          after: Array.isArray(t.after) ? t.after : [],
          inputs: Array.isArray(t.inputs) ? t.inputs : [],
          artifacts: Array.isArray(t.artifacts) ? t.artifacts : [],
          done_when: typeof t.done_when === "string" ? t.done_when : null,
        })),
        taskProfiles: tasks.map((t) => (t.profile === undefined ? null : t.profile)),
        hasVerifyProfileTask: tasks.some((t) => t.profile === "verify"),
        taskAgents: tasks.map((t) => t.agent ?? null),
        finalState: history.at(-1) ?? null,
        stateHistory: history.map((h) => h.state),
      };
    });
  const nestedRuns = runs.filter((run) => run.nested);
  const nestedRunIds = nestedRuns.map((run) => run.run);
  const childRuns = runs.filter((run) => run.depth === 1);
  const grandchildRuns = runs.filter((run) => run.depth === 2);
  const childRunIds = childRuns.map((run) => run.run);
  const grandchildRunIds = grandchildRuns.map((run) => run.run);
  const grandchildAttempts = [...attemptById.values()].filter(
    (entry) => grandchildRunIds.includes(entry.run) && entry.sid,
  );
  const rootRun = runs.find((run) => run.depth === 0) ?? runs[0] ?? null;
  const decomposableChain = {
    rootRun: rootRun?.run ?? null,
    rootDecomposableWorkerTasks: (rootRun?.tasks ?? [])
      .filter((t) => t.kind === "decomposable" && t.agent === "Verifier-Worker")
      .map((t) => t.id),
    childDecomposableTasks: childRuns.flatMap((run) =>
      (run.tasks ?? []).filter((t) => t.kind === "decomposable").map((t) => `${run.run}:${t.id}`),
    ),
    grandchildTasks: grandchildRuns.flatMap((run) => (run.tasks ?? []).map((t) => `${run.run}:${t.id}`)),
  };

  const toolStarts = events.filter(
    (ev) =>
      ev.kind === "attempt.tool" &&
      typeof ev.name === "string" &&
      (ev.running === true || ev.running === undefined),
  );
  const toolCountsByAttempt = {};
  const toolCountsByAgent = {};
  for (const ev of toolStarts) {
    const agent = agentOfAttempt(ev.attempt) ?? "(unknown)";
    if (!toolCountsByAttempt[ev.attempt]) toolCountsByAttempt[ev.attempt] = {};
    toolCountsByAttempt[ev.attempt][ev.name] = (toolCountsByAttempt[ev.attempt][ev.name] ?? 0) + 1;
    if (!toolCountsByAgent[agent]) toolCountsByAgent[agent] = {};
    toolCountsByAgent[agent][ev.name] = (toolCountsByAgent[agent][ev.name] ?? 0) + 1;
  }
  const totalToolCounts = {};
  for (const ev of toolStarts) totalToolCounts[ev.name] = (totalToolCounts[ev.name] ?? 0) + 1;
  const countToolByAgent = (agent, tool) => toolCountsByAgent[agent]?.[tool] ?? 0;
  const countToolTotal = (tool) => toolStarts.filter((ev) => ev.name === tool).length;

  const reportRefusals = events
    .filter((ev) => ev.kind === "attempt.report_refused")
    .map((ev) => {
      const attempt = ev.attempt ?? ev.att ?? null;
      const rawError = ev.error;
      const error =
        typeof rawError === "string"
          ? rawError
          : typeof rawError?.code === "string"
            ? rawError.code
            : typeof ev.code === "string"
              ? ev.code
              : null;
      return {
        run: ev.run ?? null,
        attempt,
        report: ev.report ?? null,
        error,
        missing: ev.missing ?? null,
        stale: ev.stale ?? null,
        agent: agentOfAttempt(attempt),
      };
    });
  const splitRefusals = reportRefusals.filter(
    (entry) => entry.error === "split_required" || String(entry.error ?? "").includes("split_required"),
  );

  const attemptReports = events
    .filter((ev) => ev.kind === "attempt.report")
    .map((ev) => {
      const attempt = ev.attempt ?? ev.att ?? null;
      return {
        run: ev.run ?? null,
        attempt,
        report: ev.report ?? null,
        summary: typeof ev.summary === "string" ? ev.summary : typeof ev.text === "string" ? ev.text : "",
        artifacts: Array.isArray(ev.artifacts) ? ev.artifacts : [],
        agent: agentOfAttempt(attempt),
      };
    });

  const attemptsOfRun = (runId) =>
    [...attemptById.values()].filter((entry) => entry.run === runId).map((entry) => entry.attempt);

  const childPlanCheckFor = (run) => {
    const attemptIds = attemptsOfRun(run.run);
    const attemptSet = new Set(attemptIds);
    const childReports = attemptReports.filter((r) => r.run === run.run || attemptSet.has(r.attempt));
    const verdictReports = childReports.filter((r) => /\bVERDICT\s*:/i.test(r.summary));
    const verdictToolCalls = toolStarts.filter(
      (ev) => attemptSet.has(ev.attempt) && ev.name === "verifier_loop_record_verdict",
    );
    return {
      run: run.run,
      owner: run.owner,
      ownerAgent: run.ownerAgent,
      parentRun: run.parentRun,
      depth: run.depth,
      root: run.root,
      readOnly: run.readOnly,
      constraints: run.constraints,
      taskProfiles: run.taskProfiles,
      tasks: run.tasks.map((t) => ({
        id: t.id,
        agent: t.agent,
        profile: t.profile,
        kind: t.kind,
        write_scope: t.write_scope,
        after: t.after,
        artifacts: t.artifacts,
        done_when: t.done_when,
      })),
      hasVerifyProfileTask: run.hasVerifyProfileTask,
      childReportsCount: childReports.length,
      childVerdictReports: verdictReports.map((r) => ({
        attempt: r.attempt,
        agent: r.agent,
        report: r.report,
        summary: r.summary.slice(0, 300),
      })),
      childVerdictToolCalls: verdictToolCalls.length,
      recordedVerdict: verdictReports.length > 0 || verdictToolCalls.length > 0,
    };
  };

  const teamNestedRuns = nestedRuns.filter((run) => run.ownerAgent === "Verifier-Team-Member");
  const teamChildChecks = teamNestedRuns.map(childPlanCheckFor);
  const teamMemberNested = nestedRuns.filter((run) => run.ownerAgent === "Verifier-Team-Member");
  const workerNested = nestedRuns.filter((run) => run.ownerAgent === "Verifier-Worker");

  const teamMemberFinalVerdicts = attemptReports.filter(
    (r) =>
      r.agent === "Verifier-Team-Member" &&
      (r.report === "done" || r.report === "failed") &&
      /\bVERDICT\s*:/i.test(r.summary),
  );

  const workerVsPlan = countToolByAgent("Verifier-Worker", "vs_plan");
  const workerVsStart = countToolByAgent("Verifier-Worker", "vs_start");
  const teamMemberVsPlan = countToolByAgent("Verifier-Team-Member", "vs_plan");
  const teamMemberVsStart = countToolByAgent("Verifier-Team-Member", "vs_start");
  const workerVsView = countToolByAgent("Verifier-Worker", "vs_view");
  const teamMemberVsView = countToolByAgent("Verifier-Team-Member", "vs_view");

  if (scenario === SCENARIO_DEPTH2) {
    if (childRunIds.length < 1) failures.push(`expected at least 1 child Run at depth 1, found ${childRunIds.length}`);
    if (grandchildRunIds.length < 1) failures.push(`expected at least 1 grandchild Run at depth 2, found ${grandchildRunIds.length}`);
    if (!decomposableChain.rootDecomposableWorkerTasks.length) {
      failures.push("root Run has no kind=decomposable Verifier-Worker task");
    }
    if (childRunIds.length >= 1 && !decomposableChain.childDecomposableTasks.length) {
      failures.push("depth 1 child Run has no kind=decomposable task");
    }
    if (grandchildRunIds.length >= 1) {
      const childIdSet = new Set(childRunIds);
      if (!grandchildRuns.some((run) => childIdSet.has(run.parentRun))) {
        failures.push("no depth 2 grandchild Run has a depth 1 parentRun");
      }
    }
    if (grandchildRunIds.length >= 1 && grandchildAttempts.length < 1) {
      failures.push("no grandchild session (attempt.session) was recorded for depth 2 runs");
    }
    if (workerNested.length < 1) {
      failures.push(`expected at least 1 nested Run owned by Verifier-Worker, found ${workerNested.length}`);
    }
    if (workerVsPlan < 1) failures.push(`expected Verifier-Worker vs_plan calls >= 1, found ${workerVsPlan}`);
    if (workerVsStart < 1) failures.push(`expected Verifier-Worker vs_start calls >= 1, found ${workerVsStart}`);
  }

  if (scenario === SCENARIO_WORKER) {
    if (workerNested.length < 1) {
      failures.push(`expected at least 1 nested Run owned by Verifier-Worker, found ${workerNested.length}`);
    }
    if (workerVsPlan < 1) {
      failures.push(`expected Verifier-Worker vs_plan calls >= 1, found ${workerVsPlan}`);
    }
    if (workerVsStart < 1) {
      failures.push(`expected Verifier-Worker vs_start calls >= 1, found ${workerVsStart}`);
    }
    if (splitRefusals.length < 1) {
      failures.push(`expected attempt.report_refused error=split_required >= 1, found ${splitRefusals.length}`);
    }
  }

  if (scenario === SCENARIO_TEAM_MEMBER) {
    if (teamMemberNested.length < 1) {
      failures.push(`expected at least 1 nested Run owned by Verifier-Team-Member, found ${teamMemberNested.length}`);
    }
    if (teamMemberVsPlan < 1) {
      failures.push(`expected Verifier-Team-Member vs_plan calls >= 1, found ${teamMemberVsPlan}`);
    }
    if (teamMemberVsStart < 1) {
      failures.push(`expected Verifier-Team-Member vs_start calls >= 1, found ${teamMemberVsStart}`);
    }
    for (const check of teamChildChecks) {
      if (!check.readOnly) failures.push(`child Run ${check.run} is missing constraints.read_only=true`);
      if (check.hasVerifyProfileTask) {
        failures.push(
          `child Run ${check.run} has a task with profile=verify: ${JSON.stringify(check.taskProfiles)}`,
        );
      }
      if (check.recordedVerdict) {
        failures.push(
          `child Run ${check.run} recorded a final verdict (reports=${check.childVerdictReports.length}, verdictToolCalls=${check.childVerdictToolCalls})`,
        );
      }
    }
    if (teamMemberFinalVerdicts.length < 1) {
      warnings.push("no Verifier-Team-Member vs_report final verdict (VERDICT: ...) was found");
    }
  }

  const sessionIds = [];
  for (const entry of attemptById.values()) if (entry.sid) sessionIds.push(entry.sid);
  for (const run of runs) if (run.owner) sessionIds.push(run.owner);
  const sessionParents = await readSessionRows(sessionIds);
  const sessionRowsById = new Map(sessionParents.rows.map((row) => [row.id, row]));
  const sessionParentChecks = runs.map((run) => ({
    run: run.run,
    owner: run.owner,
    ownerAgent: run.ownerAgent,
    nested: run.nested,
    attempts: [...attemptById.values()]
      .filter((entry) => entry.run === run.run && entry.sid)
      .map((entry) => {
        const row = sessionRowsById.get(entry.sid) ?? null;
        return {
          attempt: entry.attempt,
          sid: entry.sid,
          journalAgent: entry.agent,
          dbAgent: row?.agent ?? null,
          dbParentId: row?.parent_id ?? null,
          dbParentAgent: row?.parent_agent ?? null,
          expectedParentId: run.owner,
          parentMatchesOwner: sessionParents.available && row ? row.parent_id === run.owner : null,
        };
      }),
  }));
  const grandchildSidSet = new Set(grandchildAttempts.map((entry) => entry.sid));
  const grandchildSessionRows = sessionParents.rows.filter((row) => grandchildSidSet.has(row.id));
  const grandchildRunById = new Map(grandchildRuns.map((run) => [run.run, run]));
  const grandchildSessionCheck = grandchildAttempts.map((entry) => {
    const row = sessionRowsById.get(entry.sid) ?? null;
    const run = grandchildRunById.get(entry.run) ?? null;
    return {
      attempt: entry.attempt,
      run: entry.run,
      sid: entry.sid,
      journalAgent: entry.agent,
      dbAgent: row?.agent ?? null,
      dbParentId: row?.parent_id ?? null,
      dbParentAgent: row?.parent_agent ?? null,
      expectedParentId: run?.owner ?? null,
      parentMatchesOwner: sessionParents.available && row && run ? row.parent_id === run.owner : null,
    };
  });

  const stdoutTail = tailFile(proc.outPath, 5000);
  const stderrTail = tailFile(proc.errPath, 5000);
  const logTail = tailFile(proc.logPath, 3000);
  const errorLines = [
    ...new Set([...errorLinesFrom(stderrTail), ...errorLinesFrom(logTail)]),
  ].slice(-30);
  const stdoutFull = readFileTailBytes(proc.outPath, 1_000_000);
  const stderrFull = readFileTailBytes(proc.errPath, 1_000_000);
  const vsViewInfo = extractVsViewOutput(stdoutFull, { childRuns, grandchildRuns });
  const rootVsViewCalls = parseVsViewInvocations(stderrFull || stdoutFull);
  const rootVsViewModes = {
    status: rootVsViewCalls.filter((c) => c.mode === "status").length,
    report: rootVsViewCalls.filter((c) => c.mode === "report").length,
    tree: rootVsViewCalls.filter((c) => c.mode === "tree").length,
    other: rootVsViewCalls.filter((c) => !["status", "report", "tree"].includes(c.mode)).length,
  };
  if (scenario === SCENARIO_DEPTH2) {
    if (sessionParents.available && grandchildAttempts.length && grandchildSessionRows.length < 1) {
      failures.push("grandchild session row was not found in the session database");
    }
    if (!vsViewInfo.text) {
      failures.push("vsViewOutput is empty: no vs_view output was captured from opencode run stdout");
    } else {
      if (!vsViewInfo.childRunIdsFound) {
        failures.push(`vsViewOutput does not contain every child Run ID (${childRunIds.join(", ") || "none"})`);
      }
      if (!vsViewInfo.grandchildRunIdsFound) {
        failures.push(`vsViewOutput does not contain every grandchild Run ID (${grandchildRunIds.join(", ") || "none"})`);
      }
      if (!vsViewInfo.childStatesFound) failures.push("vsViewOutput does not contain a child Run state string");
      if (!vsViewInfo.grandchildStatesFound) failures.push("vsViewOutput does not contain a grandchild Run state string");
    }
    if (rootVsViewCalls.length < 1) {
      failures.push("root session vs_view call was not found in the opencode run output");
    }
    if (workerVsView < 1) {
      failures.push(`expected Verifier-Worker vs_view calls >= 1, found ${workerVsView}`);
    }
  }
  const depth2Summary = {
    applicable: scenario === SCENARIO_DEPTH2,
    childRunCount: childRunIds.length,
    grandchildRunCount: grandchildRunIds.length,
    hasChildRun: childRunIds.length >= 1,
    hasGrandchildRun: grandchildRunIds.length >= 1,
    childRunIds,
    grandchildRunIds,
    grandchildRunIdsWithParent: grandchildRuns
      .filter((run) => childRunIds.includes(run.parentRun))
      .map((run) => run.run),
    grandchildAttemptCount: grandchildAttempts.length,
    grandchildSessionIds: grandchildAttempts.map((entry) => entry.sid),
    grandchildSessionRows: grandchildSessionRows.map((row) => ({
      id: row.id,
      parent_id: row.parent_id,
      agent: row.agent,
      parent_agent: row.parent_agent,
    })),
    grandchildSessionChecks: grandchildSessionCheck,
    vsViewOutputHasChildRunIds: vsViewInfo.childRunIdsFound,
    vsViewOutputHasGrandchildRunIds: vsViewInfo.grandchildRunIdsFound,
    vsViewOutputHasChildState: vsViewInfo.childStatesFound,
    vsViewOutputHasGrandchildState: vsViewInfo.grandchildStatesFound,
    vsViewOutputMarkerFound: vsViewInfo.markerFound,
    rootVsViewCallCount: rootVsViewCalls.length,
    rootVsViewModes,
    workerVsViewCallCount: workerVsView,
    teamMemberVsViewCallCount: teamMemberVsView,
    decomposableChain,
    confirmed:
      childRunIds.length >= 1 &&
      grandchildRunIds.length >= 1 &&
      grandchildAttempts.length >= 1 &&
      vsViewInfo.childRunIdsFound &&
      vsViewInfo.grandchildRunIdsFound &&
      vsViewInfo.childStatesFound &&
      vsViewInfo.grandchildStatesFound,
  };

  const attemptSessions = [...attemptById.values()].map((entry) => {
    const row = entry.sid ? sessionRowsById.get(entry.sid) ?? null : null;
    return {
      attempt: entry.attempt,
      run: entry.run,
      task: entry.task,
      agent: entry.agent,
      sid: entry.sid ?? null,
      dbParentId: row?.parent_id ?? null,
      dbAgent: row?.agent ?? null,
    };
  });

  const attempts = [...attemptById.values()].map((entry) => {
    const reports = attemptReports.filter((r) => r.attempt === entry.attempt);
    const lastReport = reports.at(-1) ?? null;
    return {
      attempt: entry.attempt,
      run: entry.run,
      task: entry.task,
      agent: entry.agent,
      sid: entry.sid ?? null,
      tools: toolCountsByAttempt[entry.attempt] ?? {},
      reportCount: reports.length,
      lastReport: lastReport
        ? { report: lastReport.report, summary: lastReport.summary.slice(0, 300) }
        : null,
    };
  });

  const evidence = {
    scenario,
    ok: failures.length === 0,
    failures,
    warnings,
    project,
    journal: {
      dir: journal.dir,
      files: journal.files,
      eventCounts,
      totalEvents: events.length,
      tornLines: journal.torn,
      duplicateSeq: journal.duplicateSeq,
    },
    runs: runs.map((run) => ({
      run: run.run,
      owner: run.owner,
      ownerAgent: run.ownerAgent,
      ownerAttempt: run.ownerAttempt,
      parentRun: run.parentRun,
      depth: run.depth,
      root: run.root,
      nested: run.nested,
      planId: run.planId,
      instance: run.instance,
      maxConcurrent: run.maxConcurrent,
      objective: run.objective,
      constraints: run.constraints,
      readOnly: run.readOnly,
      hasPlanVerify: run.hasPlanVerify,
      taskAgents: run.taskAgents,
      taskProfiles: run.taskProfiles,
      hasVerifyProfileTask: run.hasVerifyProfileTask,
      tasks: run.tasks,
      finalState: run.finalState,
      stateHistory: run.stateHistory,
    })),
    nestedRuns: nestedRuns.map((run) => ({
      run: run.run,
      owner: run.owner,
      ownerAgent: run.ownerAgent,
      ownerAttempt: run.ownerAttempt,
      parentRun: run.parentRun,
      depth: run.depth,
      root: run.root,
      planId: run.planId,
      readOnly: run.readOnly,
      constraints: run.constraints,
      taskProfiles: run.taskProfiles,
      tasks: run.tasks,
    })),
    nestedRunIdsAndOwners: nestedRuns.map((run) => ({
      run: run.run,
      owner: run.owner,
      ownerAgent: run.ownerAgent,
      parentRun: run.parentRun,
      depth: run.depth,
      root: run.root,
    })),
    nestedRunIds,
    childRunIds,
    grandchildRunIds,
    depth2: depth2Summary,
    depth2Confirmed: depth2Summary.confirmed,
    vsViewOutput: vsViewInfo.text,
    vsViewOutputMeta: {
      source: "opencode run stdout",
      stdoutPath: proc.outPath,
      markerFound: vsViewInfo.markerFound,
      relevantLineCount: vsViewInfo.relevantLines.length,
      relevantLines: vsViewInfo.relevantLines.slice(0, 40),
      childRunIdsFound: vsViewInfo.childRunIdsFound,
      grandchildRunIdsFound: vsViewInfo.grandchildRunIdsFound,
      childStatesFound: vsViewInfo.childStatesFound,
      grandchildStatesFound: vsViewInfo.grandchildStatesFound,
      childRunIdsInStdout: vsViewInfo.childRunIdsInStdout,
      grandchildRunIdsInStdout: vsViewInfo.grandchildRunIdsInStdout,
      stateTokens: vsViewInfo.stateTokens,
    },
    vsViewCalls: {
      journalTotal: countToolTotal("vs_view"),
      journalByAgent: {
        "Verifier-Worker": workerVsView,
        "Verifier-Team-Member": teamMemberVsView,
      },
      journalByAttempt: Object.fromEntries(
        Object.entries(toolCountsByAttempt).map(([attempt, counts]) => [attempt, counts.vs_view ?? 0]),
      ),
      rootSession: rootVsViewCalls.length,
      rootSessionModes: rootVsViewModes,
      rootSessionCalls: rootVsViewCalls,
      rootSessionSource: stderrFull ? "run.err.txt" : "run.out.txt",
    },
    toolCallCounts: {
      total: totalToolCounts,
      byAgent: toolCountsByAgent,
      byAttempt: toolCountsByAttempt,
    },
    workerNestedRunIds: workerNested.map((run) => run.run),
    teamMemberNestedRunIds: teamMemberNested.map((run) => run.run),
    vsCalls: {
      totalPlan: countToolTotal("vs_plan"),
      totalStart: countToolTotal("vs_start"),
      total: {
        vs_plan: countToolTotal("vs_plan"),
        vs_start: countToolTotal("vs_start"),
        vs_wait: countToolTotal("vs_wait"),
        vs_view: countToolTotal("vs_view"),
        vs_control: countToolTotal("vs_control"),
        vs_report: countToolTotal("vs_report"),
        vs_ask: countToolTotal("vs_ask"),
      },
      byAgent: toolCountsByAgent,
      byAttempt: toolCountsByAttempt,
      worker: { vs_plan: workerVsPlan, vs_start: workerVsStart },
      teamMember: { vs_plan: teamMemberVsPlan, vs_start: teamMemberVsStart },
    },
    attemptSessions,
    attemptSessionAgent: Object.fromEntries(
      attemptSessions.map((entry) => [
        entry.attempt,
        { sid: entry.sid, agent: entry.agent, run: entry.run, task: entry.task },
      ]),
    ),
    attempts,
    reportRefusals,
    splitRefusals,
    childPlanChecks: teamChildChecks,
    teamMemberFinalVerdicts: teamMemberFinalVerdicts.map((r) => ({
      attempt: r.attempt,
      report: r.report,
      summary: r.summary.slice(0, 500),
    })),
    sessionParents: {
      available: sessionParents.available,
      source: sessionParents.source,
      dbPath: sessionParents.dbPath,
      reason: sessionParents.reason,
      sessions: sessionParents.rows,
      checks: sessionParentChecks,
    },
    errors: [
      ...(proc.error ? [proc.error] : []),
      ...(proc.timedOut ? [`timed out after ${TIMEOUT_MS}ms`] : []),
      ...(proc.code !== 0 ? [`exit code ${proc.code}`] : []),
      ...errorLines,
    ],
    outputs: {
      code: proc.code,
      signal: proc.signal ?? null,
      timedOut: proc.timedOut,
      outPath: proc.outPath,
      errPath: proc.errPath,
      logPath: proc.logPath,
      stdoutTail,
      stderrTail,
      logTail,
      errorLines,
    },
  };
  return evidence;
}

async function runScenarioOnce(scenario, attempt) {
  const project = makeProject(scenario, attempt);
  console.log(`RUN ${scenario} attempt=${attempt + 1} project=${project}`);
  const prompt = promptFor(scenario);
  const proc = await runOpencode(project, prompt);
  // Let the plugin flush its last journal events / close the server child.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const evidence = await analyzeScenario(scenario, project, proc);
  return evidence;
}

async function runScenario(scenario) {
  let last = null;
  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 5000));
    last = await runScenarioOnce(scenario, attempt);
    last.attempt = attempt + 1;
    if (last.ok) return last;
    console.log(`RETRY ${scenario} attempt=${attempt + 1} failures=${last.failures.join(" | ")}`);
  }
  return last;
}

function globalVerifierCandidates() {
  const configRoots = [
    path.join(os.homedir(), ".config", "opencode"),
    path.join(os.homedir(), ".config", "opencode", ".opencode"),
  ];
  const candidates = [];
  for (const root of configRoots) {
    for (const sub of ["plugins", "plugin"]) {
      for (const name of ["verifier-engine.js", "verifier-engine.ts"]) {
        candidates.push(path.join(root, sub, name));
      }
    }
  }
  return [...new Set(candidates)];
}

function disableGlobalVerifierEngine() {
  const moved = [];
  for (const candidate of globalVerifierCandidates()) {
    if (!fs.existsSync(candidate)) continue;
    const backup = `${candidate}.e2e-disabled-${process.pid}-${Date.now()}`;
    try {
      fs.renameSync(candidate, backup);
      moved.push({ original: candidate, backup });
      console.log(`MOVED global ${candidate} -> ${backup}`);
    } catch (e) {
      console.error(`WARNING failed to move global ${candidate}: ${e?.message || e}`);
    }
  }
  return moved;
}

function restoreGlobalVerifierEngine(moved) {
  let failed = false;
  for (const entry of [...moved].reverse()) {
    try {
      if (fs.existsSync(entry.backup)) fs.renameSync(entry.backup, entry.original);
      console.log(`RESTORED global ${entry.original}`);
    } catch (e) {
      failed = true;
      console.error(`FAILED TO RESTORE ${entry.original} from ${entry.backup}: ${e?.message || e}`);
    }
  }
  return failed;
}

function writeEvidence(outPath, payload) {
  if (!outPath) return;
  const absolute = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, JSON.stringify(payload, null, 2), "utf8");
  console.log(`EVIDENCE ${absolute}`);
}

const parsed = parseArgs(process.argv.slice(2));
const selected = parsed.scenario === "all" ? ALL_SCENARIOS : [parsed.scenario];
const movedGlobal = disableGlobalVerifierEngine();
let results = [];
let exitCode = 0;
try {
  for (const scenario of selected) {
    const result = await runScenario(scenario);
    results.push(result);
    console.log(`${result.ok ? "PASS" : "FAIL"} ${result.scenario} attempt=${result.attempt} project=${result.project}`);
    console.log(
      `  nested=${result.nestedRuns.length} child=${result.childRunIds?.length ?? 0} grandchild=${result.grandchildRunIds?.length ?? 0} ` +
        `workerNested=${result.workerNestedRunIds.length} teamMemberNested=${result.teamMemberNestedRunIds.length} ` +
        `vs_plan=${result.vsCalls.totalPlan} vs_start=${result.vsCalls.totalStart} vs_view=${result.vsCalls.total?.vs_view ?? 0} ` +
        `rootVsView=${result.vsViewCalls?.rootSession ?? 0} splitRefused=${result.splitRefusals.length} ` +
        `attempts=${result.attemptSessions.length} sessionParents=${result.sessionParents.available ? result.sessionParents.source : "unavailable"}`,
    );
    for (const failure of result.failures) console.log(`  - ${failure}`);
    for (const warning of result.warnings) console.log(`  ! ${warning}`);
  }
  const failed = results.filter((result) => !result.ok);
  exitCode = failed.length ? 1 : 0;
  const payload =
    results.length === 1
      ? { at: new Date().toISOString(), ...results[0] }
      : {
          at: new Date().toISOString(),
          scenario: parsed.scenario,
          ok: results.every((result) => result.ok),
          failures: results.flatMap((result) => result.failures.map((f) => `${result.scenario}: ${f}`)),
          projects: results.map((result) => result.project),
          results,
        };
  try {
    writeEvidence(parsed.out, payload);
  } catch (e) {
    console.error(`FAILED TO WRITE EVIDENCE ${parsed.out}: ${e?.stack || e}`);
    exitCode = 1;
  }
} catch (e) {
  console.error(`E2E harness error: ${e?.stack || e}`);
  exitCode = 1;
  try {
    writeEvidence(parsed.out, {
      at: new Date().toISOString(),
      scenario: parsed.scenario,
      ok: false,
      failures: [`harness error: ${e?.message || e}`],
      results,
    });
  } catch {
    /* ignore */
  }
} finally {
  if (restoreGlobalVerifierEngine(movedGlobal)) exitCode = 2;
}
process.exitCode = exitCode;
