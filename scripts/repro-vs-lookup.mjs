// Repro for the Verifier-Engine session lookup failure cache (task w03, 2026-12-21).
//
// Scenario: runtime.sessionInfo() always throws. Call hooks.ensure(sid) 100 times in a row.
//   baseline (before fix): 100 runtime lookups and 100 "session lookup failed" log lines.
//   after fix:             the failed lookup is negatively cached (TTL) and the failure log is rate-limited,
//                          so lookupCalls <= 2 and logCalls <= 2, and every ensure() still fails open (false).
//
// Usage:
//   node scripts/repro-vs-lookup.mjs --baseline   # record lookup-baseline.json (pre-fix); exits non-zero unless 100/100
//   node scripts/repro-vs-lookup.mjs              # verify baseline artifact + record lookup-after.json; exits non-zero on miss
//
// Exit codes: 0 pass, 1 criteria not met.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHooks } from "../.opencode/plugins/verifier-engine/plugin-hooks.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPRO_DIR = path.join(ROOT, ".opencode", "state", "odw-vs-fix-2026-12-21", "repro");
const BASELINE_FILE = path.join(REPRO_DIR, "lookup-baseline.json");
const AFTER_FILE = path.join(REPRO_DIR, "lookup-after.json");
const SID = "ses_lookup_fail";
const ITERATIONS = 100;

function makeClock() {
  let now = 1_000_000;
  const timeouts = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const handle = { at: now + ms, fn, done: false };
      timeouts.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.done = true;
    },
  };
}

async function runScenario() {
  let lookupCalls = 0;
  const logs = [];
  const registered = [];
  const core = {
    psContext: () => null,
    isPsSession: () => false,
    registerFork: (...args) => registered.push(args),
    restoreFromJournal: async () => false,
    guard: () => ({ allow: true }),
    onRuntime: () => {},
  };
  const runtime = {
    async sessionInfo() {
      lookupCalls++;
      throw new Error("lookup boom");
    },
  };
  const hooks = createHooks({ core, runtime, clock: makeClock(), log: (line) => logs.push(String(line)) });
  const results = [];
  for (let i = 0; i < ITERATIONS; i++) results.push(await hooks.ensure(SID));
  const failOpen = results.length === ITERATIONS && results.every((r) => r === false);
  return {
    ensureCalls: ITERATIONS,
    lookupCalls,
    logCalls: logs.length,
    failOpen,
    sampleLog: logs[0] ?? null,
    registered,
  };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

const baselineMode = process.argv.includes("--baseline");
const result = await runScenario();
const generatedAt = new Date().toISOString();

if (baselineMode) {
  const record = {
    phase: "baseline",
    generatedAt,
    scenario: "createHooks({runtime.sessionInfo throws}).ensure(sid) x100 sequential",
    ...result,
    expected: { baseline: { lookupCalls: 100, logCalls: 100 }, after: { lookupCallsMax: 2, logCallsMax: 2 } },
  };
  writeJson(BASELINE_FILE, record);
  const ok = result.failOpen && result.lookupCalls === 100 && result.logCalls === 100;
  console.log(`[baseline] ensureCalls=${result.ensureCalls} lookupCalls=${result.lookupCalls} logCalls=${result.logCalls} failOpen=${result.failOpen}`);
  console.log(`[baseline] wrote ${path.relative(ROOT, BASELINE_FILE)}`);
  if (!ok) {
    console.error("[baseline] MISMATCH: expected lookupCalls=100 logCalls=100 failOpen=true");
    process.exit(1);
  }
  process.exit(0);
}

const after = {
  phase: "after",
  generatedAt,
  scenario: "createHooks({runtime.sessionInfo throws}).ensure(sid) x100 sequential",
  ...result,
  expected: { after: { lookupCallsMax: 2, logCallsMax: 2 } },
};
writeJson(AFTER_FILE, after);
console.log(`[after] ensureCalls=${result.ensureCalls} lookupCalls=${result.lookupCalls} logCalls=${result.logCalls} failOpen=${result.failOpen}`);
console.log(`[after] wrote ${path.relative(ROOT, AFTER_FILE)}`);

let failed = false;

const baseline = readJson(BASELINE_FILE);
if (!baseline) {
  console.error(`[check] baseline NOT reproduced: ${path.relative(ROOT, BASELINE_FILE)} is missing or unreadable`);
  failed = true;
} else if (baseline.lookupCalls !== 100 || baseline.logCalls !== 100) {
  console.error(
    `[check] baseline NOT reproduced: expected lookupCalls=100 logCalls=100, got lookupCalls=${baseline.lookupCalls} logCalls=${baseline.logCalls}`,
  );
  failed = true;
} else {
  console.log(`[check] baseline ok: lookupCalls=${baseline.lookupCalls} logCalls=${baseline.logCalls}`);
}

if (!result.failOpen) {
  console.error("[check] after MISS: ensure() did not fail open (expected every result false)");
  failed = true;
}
if (result.lookupCalls > 2) {
  console.error(`[check] after MISS: lookupCalls=${result.lookupCalls} > 2`);
  failed = true;
}
if (result.logCalls > 2) {
  console.error(`[check] after MISS: logCalls=${result.logCalls} > 2`);
  failed = true;
}
if (!failed) console.log(`[check] after ok: lookupCalls=${result.lookupCalls} logCalls=${result.logCalls}`);

process.exit(failed ? 1 : 0);
