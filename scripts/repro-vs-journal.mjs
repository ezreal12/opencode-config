// Repro for the Verifier-Engine journal scoped load + stack-safe recover (task w04, 2026-12-21).
//
// Scenario:
//   - A journal folder holds ~200k events across several instance tokens (current token + 9 others + globals).
//   - baseline: journal.loadAll() reads every .jsonl file; 200k-event core.recover() throws RangeError
//               ("Maximum call stack size exceeded") because of spread calls (push(...filtered), Math.max(...arr)).
//   - after:    journal.loadForInstance(token) reads only the current token's files (run_<token>_*,
//               _global_<token>*), heap delta <= 50% of the baseline loadAll delta, and 200k-event
//               core.recover() completes with replay equality (no RangeError).
//
// Usage:
//   node scripts/repro-vs-journal.mjs --baseline   # record journal-baseline.json (pre-fix); exits non-zero unless baseline reproduced
//   node scripts/repro-vs-journal.mjs              # verify baseline artifact + record journal-after.json; exits non-zero on miss
//
// Exit codes: 0 pass, 1 criteria not met.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createJournalStore } from "../.opencode/plugins/verifier-engine/journal.mjs";
import { createSupervisor } from "../.opencode/plugins/verifier-engine/core.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPRO_DIR = path.join(ROOT, ".opencode", "state", "odw-vs-fix-2026-12-21", "repro");
const BASELINE_FILE = path.join(REPRO_DIR, "journal-baseline.json");
const AFTER_FILE = path.join(REPRO_DIR, "journal-after.json");
const TOKEN = "inst_w04repro";
const CURRENT_RUN_FILE = `run_${TOKEN}_1.jsonl`;
const CURRENT_GLOBAL_FILE = `_global_${TOKEN}.jsonl`;
const CURRENT_TOKEN_FILES = [CURRENT_GLOBAL_FILE, CURRENT_RUN_FILE].sort();
const CURRENT_RUN_EVENTS = 20_000;
const CURRENT_GLOBAL_EVENTS = 50;
const OTHER_TOKENS = 9;
const OTHER_RUN_EVENTS = 20_000;
const OTHER_GLOBAL_EVENTS = 50;
const TOTAL_JSONL_FILES = 1 + 1 + OTHER_TOKENS + 1;
const TOTAL_EVENTS = CURRENT_RUN_EVENTS + CURRENT_GLOBAL_EVENTS + OTHER_TOKENS * OTHER_RUN_EVENTS + OTHER_GLOBAL_EVENTS;
const CURRENT_TOKEN_EVENTS = CURRENT_RUN_EVENTS + CURRENT_GLOBAL_EVENTS;
const RECOVER_EVENTS = 200_000;
const HEAP_DELTA_RATIO_MAX = 0.5;

// ---------------------------------------------------------------------------
// child: measure one load mode in a fresh process (stable heap delta)
// ---------------------------------------------------------------------------
function parseChildArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dir" || arg === "--token" || arg === "--mode") out[arg.slice(2)] = argv[++i];
  }
  return out;
}

function countedFs(counter, readNames) {
  return new Proxy(fs, {
    get(target, prop) {
      if (prop === "readdirSync") {
        return (...args) => {
          counter.readdirCalls += 1;
          return target.readdirSync(...args);
        };
      }
      if (prop === "readFileSync") {
        return (...args) => {
          counter.readFileCalls += 1;
          try {
            readNames.push(path.basename(String(args[0])));
          } catch {
            /* path formatting is only instrumentation */
          }
          return target.readFileSync(...args);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function runChild() {
  const args = parseChildArgs(process.argv.slice(2));
  const dir = args.dir;
  const token = args.token;
  const mode = args.mode;
  if (!dir || !mode) throw new Error("child requires --dir and --mode");
  const counter = { readdirCalls: 0, readFileCalls: 0 };
  const readNames = [];
  if (typeof global.gc === "function") global.gc();
  const before = process.memoryUsage().heapUsed;
  const startedAt = performance.now();
  const store = createJournalStore({ dir, clock: { now: () => 0 }, fs: countedFs(counter, readNames) });
  const map = mode === "all" ? store.loadAll() : store.loadForInstance(token);
  const elapsedMs = performance.now() - startedAt;
  if (typeof global.gc === "function") global.gc();
  const after = process.memoryUsage().heapUsed;
  let eventsLoaded = 0;
  for (const list of map.values()) eventsLoaded += list.length;
  const result = {
    mode,
    token: token ?? null,
    heapDeltaBytes: after - before,
    elapsedMs: Math.round(elapsedMs * 10) / 10,
    filesRead: [...readNames].sort(),
    readFileCalls: counter.readFileCalls,
    readdirCalls: counter.readdirCalls,
    eventsLoaded,
    runsLoaded: map.size,
    lastError: store.lastError(),
  };
  process.stdout.write(JSON.stringify(result));
}

// ---------------------------------------------------------------------------
// dataset
// ---------------------------------------------------------------------------
function eventLine(runId, seq) {
  // Half signals (batched progress), half activity. Every line is a valid JSON object.
  if (seq % 2 === 0) {
    return JSON.stringify({
      seq,
      t: 1_000_000 + seq,
      kind: "signal",
      run: runId,
      task: "a",
      signal: "progress",
      cls: "batched",
      wake: false,
      note: "p",
    });
  }
  return JSON.stringify({
    seq,
    t: 1_000_000 + seq,
    kind: "attempt.activity",
    run: runId,
    task: "a",
    attempt: "att1",
  });
}

function writeRunFile(dir, name, runId, count) {
  const lines = new Array(count);
  for (let i = 0; i < count; i++) lines[i] = eventLine(runId, i + 1);
  fs.writeFileSync(path.join(dir, name), `${lines.join("\n")}\n`, "utf8");
}

function writeGlobalFile(dir, name, count) {
  const lines = new Array(count);
  for (let i = 0; i < count; i++) {
    lines[i] = JSON.stringify({ seq: i + 1, t: 2_000_000 + i, kind: "sent", sid: `ses_${name}_${i}` });
  }
  fs.writeFileSync(path.join(dir, name), `${lines.join("\n")}\n`, "utf8");
}

function createDataset(dir) {
  fs.mkdirSync(dir, { recursive: true });
  writeRunFile(dir, CURRENT_RUN_FILE, `run_${TOKEN}_1`, CURRENT_RUN_EVENTS);
  writeGlobalFile(dir, CURRENT_GLOBAL_FILE, CURRENT_GLOBAL_EVENTS);
  for (let i = 0; i < OTHER_TOKENS; i++) {
    writeRunFile(dir, `run_other${i}_1.jsonl`, `run_other${i}_1`, OTHER_RUN_EVENTS);
  }
  writeGlobalFile(dir, "_global_other0.jsonl", OTHER_GLOBAL_EVENTS);
}

function measureLoad(dir, mode) {
  const args = ["--expose-gc", fileURLToPath(import.meta.url), "--child", "--dir", dir, "--mode", mode];
  if (mode === "instance") args.push("--token", TOKEN);
  const proc = spawnSync(process.execPath, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) {
    throw new Error(`child mode=${mode} exited ${proc.status}: ${proc.stderr || proc.stdout}`);
  }
  try {
    return JSON.parse(proc.stdout);
  } catch (error) {
    throw new Error(`child mode=${mode} returned non-JSON: ${String(error)}; stdout=${proc.stdout}`);
  }
}

// ---------------------------------------------------------------------------
// 200k event recover replay
// ---------------------------------------------------------------------------
function buildRecoverEvents(total) {
  const run = "run_repro_recover";
  const plan = {
    objective: "recover stack safety",
    max_concurrent: 1,
    tasks: [
      {
        id: "a",
        title: "a",
        agent: "Verifier-Worker",
        profile: "read",
        prompt: "work a",
        done_when: "a done",
        timeout_s: 300,
      },
    ],
  };
  const events = [];
  events.push({ seq: 1, t: 1_000, kind: "run.created", run, owner: "ses_root", depth: 0, root: run, plan });
  events.push({ seq: 2, t: 1_001, kind: "attempt.started", run, task: "a", attempt: "att1", n: 1, agent: "Verifier-Worker", t: 1_001 });
  events.push({ seq: 3, t: 1_002, kind: "attempt.session", run, attempt: "att1", sid: "ses_child", t: 1_002 });
  for (let seq = 4; seq <= total; seq++) {
    if (seq % 2 === 0) {
      events.push({
        seq,
        t: 1_000 + seq,
        kind: "signal",
        run,
        attempt: "att1",
        task: "a",
        signal: "progress",
        cls: "batched",
        wake: false,
        from: "a",
        to: "root",
        by: "worker",
        note: "p",
      });
    } else {
      events.push({ seq, t: 1_000 + seq, kind: "attempt.activity", run, attempt: "att1", task: "a" });
    }
  }
  return { run, events };
}

async function runRecoverScenario() {
  const { run, events } = buildRecoverEvents(RECOVER_EVENTS);
  const appended = [];
  const clock = { now: () => 5_000_000, setTimeout: () => 0, clearTimeout: () => {} };
  const runtime = {
    async toast() {},
    async prompt() {},
    async abort() {},
    async sessionInfo() {
      return null;
    },
    async sessionAgent() {
      return null;
    },
  };
  const journal = {
    append(_runId, ev) {
      appended.push(ev);
      return true;
    },
    loadAll() {
      return new Map();
    },
    size() {
      return 0;
    },
  };
  const core = createSupervisor({
    runtime,
    clock,
    journal,
    fs: { exists: () => false },
    rand: () => 0.5,
    instanceToken: null,
  });
  let ok = false;
  let error = null;
  let replayEqual = false;
  let signalCount = 0;
  let snapshotTasks = 0;
  try {
    await core.recover(events);
    ok = true;
    signalCount = core.events(run).length;
    const live = core.snapshot(run);
    snapshotTasks = live?.tasks?.length ?? 0;
    const replayed = core.replay([...events, ...appended]);
    replayEqual = JSON.stringify(replayed.get(run) ?? null) === JSON.stringify(live ?? null);
  } catch (e) {
    error = `${e?.name ?? "Error"}: ${e?.message ?? String(e)}`;
  }
  return {
    events: RECOVER_EVENTS,
    ok,
    error,
    replayEqual,
    signalCount,
    snapshotTasks,
    appendedAfterRecover: appended.length,
  };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function validateBaselineMetrics(metrics) {
  const failures = [];
  const load = metrics?.loadAll;
  if (!load) {
    failures.push("baseline loadAll metrics missing");
    return failures;
  }
  if (load.filesRead.length !== TOTAL_JSONL_FILES) {
    failures.push(`baseline loadAll filesRead expected ${TOTAL_JSONL_FILES}, got ${load.filesRead.length}`);
  }
  if (load.eventsLoaded !== TOTAL_EVENTS) {
    failures.push(`baseline loadAll eventsLoaded expected ${TOTAL_EVENTS}, got ${load.eventsLoaded}`);
  }
  if (!(load.heapDeltaBytes > 0)) {
    failures.push(`baseline loadAll heapDeltaBytes expected > 0, got ${load.heapDeltaBytes}`);
  }
  const recover = metrics?.recover200k;
  if (!recover || recover.ok !== false || !/RangeError|Maximum call stack/i.test(String(recover.error ?? ""))) {
    failures.push(`baseline recover200k expected RangeError, got ok=${recover?.ok} error=${JSON.stringify(recover?.error)}`);
  }
  return failures;
}

function validateAfterMetrics(metrics, baseline) {
  const failures = [];
  const scoped = metrics?.scopedLoad;
  if (!scoped) {
    failures.push("after scopedLoad metrics missing");
    return failures;
  }
  if (JSON.stringify(scoped.filesRead) !== JSON.stringify(CURRENT_TOKEN_FILES)) {
    failures.push(`after scoped filesRead expected ${JSON.stringify(CURRENT_TOKEN_FILES)}, got ${JSON.stringify(scoped.filesRead)}`);
  }
  if (scoped.eventsLoaded !== CURRENT_TOKEN_EVENTS) {
    failures.push(`after scoped eventsLoaded expected ${CURRENT_TOKEN_EVENTS}, got ${scoped.eventsLoaded}`);
  }
  if (scoped.readdirCalls !== 1) {
    failures.push(`after scoped readdirCalls expected 1, got ${scoped.readdirCalls}`);
  }
  const baselineHeap = baseline?.metrics?.loadAll?.heapDeltaBytes;
  if (!(baselineHeap > 0)) {
    failures.push(`baseline heapDeltaBytes missing or non-positive: ${baselineHeap}`);
  } else {
    const ratio = scoped.heapDeltaBytes / baselineHeap;
    metrics.heapDeltaRatio = Math.round(ratio * 10000) / 10000;
    if (!(ratio <= HEAP_DELTA_RATIO_MAX)) {
      failures.push(`after heap delta ratio expected <= ${HEAP_DELTA_RATIO_MAX}, got ${metrics.heapDeltaRatio} (${scoped.heapDeltaBytes}/${baselineHeap})`);
    }
  }
  const recover = metrics?.recover200k;
  if (!recover || recover.ok !== true) {
    failures.push(`after recover200k expected ok=true, got ok=${recover?.ok} error=${JSON.stringify(recover?.error)}`);
  } else if (recover.replayEqual !== true) {
    failures.push("after recover200k replay equality failed");
  }
  return failures;
}

async function main() {
  if (process.argv.includes("--child")) {
    runChild();
    return;
  }
  const baselineMode = process.argv.includes("--baseline");
  const generatedAt = new Date().toISOString();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-journal-repro-"));
  const scenario = {
    token: TOKEN,
    currentTokenFiles: CURRENT_TOKEN_FILES,
    currentTokenEvents: CURRENT_TOKEN_EVENTS,
    totalJsonlFiles: TOTAL_JSONL_FILES,
    totalEvents: TOTAL_EVENTS,
    otherTokens: OTHER_TOKENS,
    recoverEvents: RECOVER_EVENTS,
    heapDeltaRatioMax: HEAP_DELTA_RATIO_MAX,
  };
  try {
    createDataset(tmpDir);
    const recover200k = await runRecoverScenario();

    if (baselineMode) {
      const loadAll = measureLoad(tmpDir, "all");
      const metrics = { loadAll, recover200k };
      const failures = validateBaselineMetrics(metrics);
      const record = {
        phase: "baseline",
        generatedAt,
        scenario,
        metrics,
        expected: {
          baseline: { loadAllReadsAllFiles: true, loadAllEvents: TOTAL_EVENTS, recover200kRangeError: true },
          after: { scopedReadsOnlyTokenFiles: true, heapDeltaRatioMax: HEAP_DELTA_RATIO_MAX, recover200kOk: true, replayEqual: true },
        },
        checks: { baselineReproduced: failures.length === 0 },
        pass: failures.length === 0,
        failures,
      };
      writeJson(BASELINE_FILE, record);
      console.log(
        `[baseline] loadAll files=${loadAll.filesRead.length}/${TOTAL_JSONL_FILES} events=${loadAll.eventsLoaded}/${TOTAL_EVENTS} ` +
          `heapDelta=${loadAll.heapDeltaBytes} elapsedMs=${loadAll.elapsedMs} recover200k.ok=${recover200k.ok} error=${JSON.stringify(recover200k.error)}`,
      );
      console.log(`[baseline] wrote ${path.relative(ROOT, BASELINE_FILE)}`);
      if (failures.length > 0) {
        for (const failure of failures) console.error(`[baseline] FAIL: ${failure}`);
        process.exit(1);
      }
      return;
    }

    const baseline = readJson(BASELINE_FILE);
    const failures = [];
    const checks = {};
    if (!baseline) {
      checks.baselineFile = false;
      failures.push(`baseline NOT reproduced: ${path.relative(ROOT, BASELINE_FILE)} is missing or unreadable`);
    } else {
      checks.baselineFile = true;
      const baselineFailures = validateBaselineMetrics(baseline.metrics);
      checks.baselineReproduced = baselineFailures.length === 0;
      if (baselineFailures.length > 0) {
        failures.push(...baselineFailures.map((line) => `recorded ${line}`));
      }
      if (baseline.scenario?.totalEvents !== TOTAL_EVENTS || baseline.scenario?.totalJsonlFiles !== TOTAL_JSONL_FILES) {
        checks.baselineScenarioMatch = false;
        failures.push("recorded baseline scenario does not match this repro dataset");
      } else {
        checks.baselineScenarioMatch = true;
      }
    }

    const scopedLoad = measureLoad(tmpDir, "instance");
    const metrics = { baseline: baseline?.metrics ?? null, scopedLoad, recover200k };
    const afterFailures = validateAfterMetrics(metrics, baseline);
    checks.afterCriteriaMet = afterFailures.length === 0;
    if (afterFailures.length > 0) failures.push(...afterFailures);

    const record = {
      phase: "after",
      generatedAt,
      scenario,
      metrics,
      checks,
      pass: failures.length === 0,
      failures,
    };
    writeJson(AFTER_FILE, record);
    console.log(
      `[after] scoped files=${scopedLoad.filesRead.length}/${CURRENT_TOKEN_FILES.length} events=${scopedLoad.eventsLoaded}/${CURRENT_TOKEN_EVENTS} ` +
        `heapDelta=${scopedLoad.heapDeltaBytes} baselineHeapDelta=${baseline?.metrics?.loadAll?.heapDeltaBytes} ratio=${metrics.heapDeltaRatio ?? "n/a"} ` +
        `recover200k.ok=${recover200k.ok} replayEqual=${recover200k.replayEqual}`,
    );
    console.log(`[after] wrote ${path.relative(ROOT, AFTER_FILE)}`);
    if (failures.length > 0) {
      for (const failure of failures) console.error(`[after] FAIL: ${failure}`);
      process.exit(1);
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
  }
}

await main();
