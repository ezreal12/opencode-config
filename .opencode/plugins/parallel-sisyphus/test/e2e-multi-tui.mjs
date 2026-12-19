// Real `opencode run` E2E for multi-TUI isolation.
//
// Three DIFFERENT scenarios run at the same time. Each scenario starts TWO
// `opencode run` processes in ONE project, so they share one journal directory:
// that is the collision the production plugin must survive.
//
// Requirements proven per scenario:
//   - both processes exit 0;
//   - two distinct instance tokens were claimed;
//   - two distinct run.created events exist, one per token;
//   - every run reaches run_done;
//   - no torn journal line, no duplicate (run, seq), and no duplicate seq in one file.
//
// Run: node test/e2e-multi-tui.mjs
// Optional: PS_E2E_MODEL=opencode-go/deepseek-v4.1-flash PS_E2E_TIMEOUT_MS=900000

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..", "..");
const OPENCODE = process.env.OPENCODE_BIN || "opencode";
const MODEL = process.env.PS_E2E_MODEL || "opencode-go/deepseek-v4.1-flash";
const TIMEOUT_MS = Number(process.env.PS_E2E_TIMEOUT_MS || 900_000);
const GLOBAL_PLUGIN = path.join(os.homedir(), ".config", "opencode", "plugins", "parallel-sisyphus.js");
const GLOBAL_PLUGIN_BACKUP = `${GLOBAL_PLUGIN}.e2e-disabled-${process.pid}`;

const SCENARIOS = [
  {
    id: "flat-writes",
    a: planPrompt("left", "scenario-1/left.txt", "LEFT"),
    b: planPrompt("right", "scenario-1/right.txt", "RIGHT"),
  },
  {
    id: "nested-json",
    foreign: "concurrent-note.txt",
    a: planPrompt("alpha", "scenario-2/nested/alpha.json", '{"side":"alpha"}'),
    b: planPrompt("beta", "scenario-2/nested/beta.json", '{"side":"beta"}'),
  },
  {
    id: "markdown-pair",
    requireAccepted: true,
    a: planPrompt("intro", "scenario-3/intro.md", "# Intro\n\nA", { withVerify: true }),
    b: planPrompt("outro", "scenario-3/outro.md", "# Outro\n\nB", { withVerify: true }),
  },
];

function planPrompt(id, file, content, { withVerify = false } = {}) {
  return [
    `Use ps_plan with max_concurrent=2 and exactly two independent write tasks; set constraints to {"verification":"receipts"}.`,
    `Task 1: id "${id}", agent "Parallel-Worker", profile "write", write_scope ["${file}"], prompt "Create ${file} with exactly ${JSON.stringify(content)}", done_when "${file} exists and contains the requested content", artifacts ["${file}"].`,
    `Task 2: id "${id}-second", agent "Parallel-Worker", profile "write", write_scope ["${file}.second"], prompt "Create ${file}.second with exactly ${JSON.stringify(content + "-second")}", done_when "${file}.second exists and contains the requested content", artifacts ["${file}.second"].`,
    ...(withVerify ? [`Task 3: id "check", agent "Parallel-Worker", profile "verify", after ["${id}", "${id}-second"], prompt "Read ${file} and ${file}.second and verify their exact contents", done_when "both ${file} and ${file}.second exist and contain the requested content".`] : []),
    `Then call ps_start with the plan_id and call ps_wait(run_id, timeout_s=600) until reason=finished.`,
    `Do not write the files yourself; only the child tasks may write.`,
  ].join(" ");
}

function makeProject(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ps-e2e-${name}-`));
  fs.mkdirSync(path.join(root, ".opencode", "plugins"), { recursive: true });
  fs.mkdirSync(path.join(root, ".opencode", "agents"), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, ".opencode", "plugins", "parallel-sisyphus"), path.join(root, ".opencode", "plugins", "parallel-sisyphus"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, ".opencode", "plugins", "parallel-sisyphus.js"), path.join(root, ".opencode", "plugins", "parallel-sisyphus.js"));
  for (const agent of ["Parallel-Sisyphus.md", "Parallel-Worker.md"]) {
    fs.copyFileSync(path.join(REPO_ROOT, ".opencode", "agents", agent), path.join(root, ".opencode", "agents", agent));
  }
  fs.writeFileSync(path.join(root, "README.md"), "# E2E project\n", "utf8");
  const git = spawnSync("git", ["init"], { cwd: root, stdio: "ignore" });
  if (git.status !== 0) throw new Error(`git init failed in ${root}`);
  return root;
  return root;
}

function readToken(logPath) {
  try {
    const text = fs.readFileSync(logPath, "utf8");
    const m = [...text.matchAll(/plugin init .* token=(\S+) generation=/g)];
    return m.length ? m.at(-1)[1] : null;
  } catch {
    return null;
  }
}

function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGKILL");
  } catch { /* best effort */ }
}

function runOne(project, side, prompt) {
  const outPath = path.join(project, `run-${side}.out.txt`);
  const errPath = path.join(project, `run-${side}.err.txt`);
  const logPath = path.join(project, `plugin-${side}.log`);
  const out = fs.openSync(outPath, "w");
  const err = fs.openSync(errPath, "w");
  const env = {
    ...process.env,
    PS_JOURNAL_DIR: path.join(project, ".ps-journal"),
    PS_LOG_FILE: logPath,
    PS_TICK_MS: "200",
    PS_LEASE_TTL_MS: "5000",
    PS_LEASE_HEARTBEAT_MS: "1000",
    PS_HIDDEN_DIRS: JSON.stringify([".opencode", ".ps-journal"]),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      mcp: Object.fromEntries(["playwright", "chrome-devtools", "markmap", "lsp", "exa"].map((k) => [k, { enabled: false }])),
    }),
  };
  delete env.PS_INSTANCE_TOKEN;
  delete env.PS_E2E_EXPOSE_CORE;
  delete env.PS_E2E_MARKER;
  const args = ["run", "--agent", "Parallel-Sisyphus", "--model", MODEL, "--auto", "--format", "default", prompt];
  const child = spawn(OPENCODE, args, { cwd: project, env, stdio: ["ignore", out, err], windowsHide: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killTree(child); }, TIMEOUT_MS);
  return new Promise((resolve) => {
    child.on("error", (e) => {
      clearTimeout(timer);
      try { fs.closeSync(out); fs.closeSync(err); } catch { /* ignore */ }
      resolve({ side, code: -1, timedOut, error: String(e?.stack || e), outPath, errPath, logPath });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try { fs.closeSync(out); fs.closeSync(err); } catch { /* ignore */ }
      resolve({ side, code: code ?? -1, timedOut, outPath, errPath, logPath });
    });
  });
}

function readJournal(project) {
  const dir = path.join(project, ".ps-journal");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")) : [];
  const events = [];
  const torn = [];
  const duplicateSeq = [];
  for (const file of files) {
    const seen = new Set();
    const lines = fs.readFileSync(path.join(dir, file), "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i]) continue;
      let ev;
      try { ev = JSON.parse(lines[i]); } catch { torn.push(`${file}:${i + 1}`); continue; }
      if (Number.isFinite(ev.seq)) {
        if (seen.has(ev.seq)) duplicateSeq.push(`${file}:${ev.seq}`);
        seen.add(ev.seq);
      }
      events.push(ev);
    }
  }
  return { dir, files, events, torn, duplicateSeq };
}

/** Wait for the first run.created, then write a file from OUTSIDE PS. The audit must call it foreign. */
async function writeForeignAfterRun(project, file) {
  const dir = path.join(project, ".ps-journal");
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")) : [];
      if (files.some((n) => fs.readFileSync(path.join(dir, n), "utf8").includes('"kind":"run.created"'))) {
        fs.writeFileSync(path.join(project, file), "written by another process\n", "utf8");
        await new Promise((r) => setTimeout(r, 200));
        return;
      }
    } catch { /* keep waiting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
}

function validate(project, scenario, runs) {
  const failures = [];
  const journal = readJournal(project);
  const created = journal.events.filter((e) => e.kind === "run.created");
  const tokens = runs.map((r) => readToken(r.logPath));
  const runIds = created.map((e) => e.run);
  const instances = created.map((e) => e.instance);
  const terminal = new Set(journal.events.filter((e) => e.kind === "signal" && e.signal === "run_done").map((e) => e.run));
  const attempts = new Map();
  for (const e of journal.events) if (e.kind === "attempt.started" && e.run) attempts.set(e.run, (attempts.get(e.run) ?? 0) + 1);

  if (runs.some((r) => r.code !== 0)) failures.push(`process exit: ${runs.map((r) => `${r.side}=${r.code}${r.timedOut ? " timeout" : ""}`).join(", ")}`);
  if (tokens.some((t) => !t)) failures.push(`missing instance token: ${JSON.stringify(tokens)}`);
  if (new Set(tokens).size !== 2) failures.push(`instance tokens not distinct: ${JSON.stringify(tokens)}`);
  if (journal.torn.length) failures.push(`torn journal lines: ${journal.torn.join(", ")}`);
  if (journal.duplicateSeq.length) failures.push(`duplicate seq in one file: ${journal.duplicateSeq.join(", ")}`);
  if (created.length !== 2) failures.push(`expected 2 run.created, got ${created.length}`);
  if (new Set(runIds).size !== 2) failures.push(`run ids not distinct: ${JSON.stringify(runIds)}`);
  if (new Set(instances).size !== 2 || instances.some((i) => !i)) failures.push(`run instances not distinct/non-empty: ${JSON.stringify(instances)}`);
  for (const ev of created) {
    const planTasks = ev.plan?.tasks;
    if (!Array.isArray(planTasks) || planTasks.length < 2) failures.push(`run ${ev.run} plan has fewer than 2 tasks`);
    const embedded = /^run_(.+)_\d+$/.exec(ev.run ?? "")?.[1];
    if (embedded && embedded !== ev.instance) failures.push(`run ${ev.run} instance mismatch: ${ev.instance}`);
    if (!terminal.has(ev.run)) failures.push(`run ${ev.run} has no run_done`);
    if (!attempts.get(ev.run)) failures.push(`run ${ev.run} started no attempt`);
    const final = journal.events.filter((x) => x.run === ev.run && x.kind === "run.state" && ["done", "done_unverified", "failed", "cancelled"].includes(x.state)).at(-1);
    if (!final) failures.push(`run ${ev.run} has no terminal run.state`);
    else {
      if (!["accepted", "unverified", "rejected"].includes(final.acceptance)) failures.push(`run ${ev.run} has no valid acceptance: ${JSON.stringify(final.acceptance)}`);
      if (!["passed", "failed", "unverified", "skipped", "none"].includes(final.verification)) failures.push(`run ${ev.run} has no valid verification: ${JSON.stringify(final.verification)}`);
      if (final.state === "failed" && final.verified === true) failures.push(`run ${ev.run} is failed but verified`);
      // A foreign file written after one run's baseline can be in the other run's baseline;
      // the aggregate check below requires at least one run to have attributed it as foreign.
      if (scenario.foreign && (final.problems ?? []).some((p) => p.includes(scenario.foreign))) failures.push(`run ${ev.run} blamed the foreign change in problems`);
    }
  }
  const finals = created.map((ev) => journal.events.filter((x) => x.run === ev.run && x.kind === "run.state" && ["done", "done_unverified", "failed", "cancelled"].includes(x.state)).at(-1)).filter(Boolean);
  if (scenario.foreign && !finals.some((f) => (f.foreign_changes ?? []).includes(scenario.foreign))) failures.push(`no run recorded foreign change ${scenario.foreign}: ${JSON.stringify(finals.map((f) => f.foreign_changes))}`);
  if (scenario.foreign && finals.some((f) => (f.problems ?? []).some((p) => p.includes(scenario.foreign)))) failures.push(`a run blamed the foreign change ${scenario.foreign} in problems`);
  if (scenario.requireAccepted && !finals.some((f) => f.acceptance === "accepted" && f.verification === "passed")) failures.push(`no run reached accepted+passed: ${JSON.stringify(finals.map((f) => [f.run, f.acceptance, f.verification, f.problems]))}`);
  if (tokens.every(Boolean)) {
    const fromRuns = created.map((e) => e.instance).sort();
    const fromLogs = [...tokens].sort();
    if (JSON.stringify(fromRuns) !== JSON.stringify(fromLogs)) failures.push(`journal instances ${JSON.stringify(fromRuns)} != process tokens ${JSON.stringify(fromLogs)}`);
  }
  return {
    scenario: scenario.id,
    ok: failures.length === 0,
    failures,
    project,
    tokens,
    runIds,
    instances,
    files: journal.files,
    runCreated: created.length,
    runDone: created.filter((e) => terminal.has(e.run)).length,
    attempts: Object.fromEntries(attempts),
    finalStates: finals.map((f) => ({ run: f.run, state: f.state, acceptance: f.acceptance, verification: f.verification, foreign_changes: f.foreign_changes ?? [], problems: f.problems ?? [] })),
    torn: journal.torn.length,
    torn: journal.torn.length,
  };
}

async function runScenario(scenario) {
  const retries = Number(process.env.PS_E2E_RETRIES || 2);
  let last;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt) await new Promise((r) => setTimeout(r, 5_000));
    const project = makeProject(`${scenario.id}-${attempt}`);
    const foreign = scenario.foreign ? writeForeignAfterRun(project, scenario.foreign) : Promise.resolve();
    const [a, b] = await Promise.all([
      runOne(project, "a", scenario.a),
      runOne(project, "b", scenario.b),
    ]);
    await foreign;
    await new Promise((r) => setTimeout(r, 500));
    last = { ...validate(project, scenario, [a, b]), attempt: attempt + 1 };
    if (last.ok) return last;
    console.log(`RETRY ${scenario.id} attempt=${attempt + 1} failures=${last.failures.join(" | ")}`);
  }
  return last;
}

let backupMoved = false;
try {
  if (fs.existsSync(GLOBAL_PLUGIN)) {
    fs.renameSync(GLOBAL_PLUGIN, GLOBAL_PLUGIN_BACKUP);
    backupMoved = true;
  }
  const results = await Promise.all(SCENARIOS.map(runScenario));
  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"} ${r.scenario} attempt=${r.attempt} project=${r.project}`);
    console.log(`  tokens=${JSON.stringify(r.tokens)} runs=${JSON.stringify(r.runIds)} runDone=${r.runDone}/${r.runCreated} attempts=${JSON.stringify(r.attempts)} torn=${r.torn}`);
    for (const failure of r.failures) console.log(`  - ${failure}`);
  }
  const failed = results.filter((r) => !r.ok);
  if (process.env.PS_E2E_EVIDENCE) {
    const out = path.resolve(process.env.PS_E2E_EVIDENCE);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), results }, null, 2), "utf8");
    console.log(`EVIDENCE ${out}`);
  }
  process.exitCode = failed.length ? 1 : 0;
  process.exitCode = failed.length ? 1 : 0;
} finally {
  if (backupMoved) {
    try {
      fs.renameSync(GLOBAL_PLUGIN_BACKUP, GLOBAL_PLUGIN);
      console.log("RESTORED global parallel-sisyphus.js");
    } catch (e) {
      console.error(`FAILED TO RESTORE ${GLOBAL_PLUGIN} from ${GLOBAL_PLUGIN_BACKUP}: ${e?.message || e}`);
      process.exitCode = 2;
    }
  }
}
