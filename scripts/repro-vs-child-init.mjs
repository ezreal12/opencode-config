// Repro for Verifier-Engine entry initialization (task w05, 2026-12-21).
//
// Scenario: a workspace already has a live persisted instance token (another process owns it)
// plus a seeded journal event under that token.
//   baseline (pre-w05 entry):
//     claiming the live persisted token fails, the entry claims a fresh token and runs
//     core.recover(journal.loadAll()), so a new `_instances/<newToken>.json` and a new
//     `_global_<newToken>.jsonl` (supervisor_resumed from the replayed journal) are written.
//   after (w05 scoped/observer/lazy entry):
//     plugin load is a read-only observer: 0 files are created or changed; the first VS tool call
//     promotes via claimFreshToken (a new distinct token) without touching the live owner and the
//     VS tool returns normal output.
//
// Usage:
//   node scripts/repro-vs-child-init.mjs --baseline   # record child-init-baseline.json; exits non-zero on miss
//   node scripts/repro-vs-child-init.mjs              # verify baseline + record child-init-after.json; exits non-zero on miss
//
// Exit codes: 0 pass, 1 criteria not met.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSupervisor } from "../.opencode/plugins/verifier-engine/core.mjs";
import { createLease } from "../.opencode/plugins/verifier-engine/lease.mjs";
import { createForkProver } from "../.opencode/plugins/verifier-engine/fork-prover.mjs";
import { touched as touchedMs } from "../.opencode/plugins/verifier-engine/fsport.mjs";
import { createJournalStore } from "../.opencode/plugins/verifier-engine/journal.mjs";
import { createInServerRuntime } from "../.opencode/plugins/verifier-engine/runtime-inserver.mjs";
import { VerifierEnginePlugin } from "../.opencode/plugins/verifier-engine.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPRO_DIR = path.join(ROOT, ".opencode", "state", "odw-vs-fix-2026-12-21", "repro");
const BASELINE_FILE = path.join(REPRO_DIR, "child-init-baseline.json");
const AFTER_FILE = path.join(REPRO_DIR, "child-init-after.json");
const OWNER_TOKEN = "inst_reproowner";
const SEED_RUN_PREFIX = "run_inst_reproowner_";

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

function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    let names;
    try {
      names = fs.readdirSync(current).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(current, name);
      const rel = path.relative(dir, full).replace(/\\/g, "/");
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else out[rel] = fs.readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return out;
}

function makeDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-child-init-"));
  const workspace = path.join(root, "workspace");
  const jdir = path.join(root, "journal");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(jdir, { recursive: true });
  return {
    workspace,
    jdir,
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    },
  };
}

function seedLiveOwner(jdir) {
  const lease = createLease({ dir: jdir });
  lease.persistToken(OWNER_TOKEN);
  const claimed = lease.claimToken(OWNER_TOKEN, { ttlMs: 60_000 });
  if (!claimed.ok) throw new Error(`seed owner claim failed: ${claimed.reason}`);
  const journal = createJournalStore({ dir: jdir, clock: { now: () => 1_000 } });
  const ok = journal.append(
    `${SEED_RUN_PREFIX}1`,
    { seq: 1, t: 1_000, kind: "signal", run: `${SEED_RUN_PREFIX}1`, signal: "progress", note: "seed" },
    { sync: true },
  );
  if (!ok) throw new Error("seed journal append failed");
  return lease;
}

function makeClock() {
  return { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h) };
}

// ---------------------------------------------------------------------------
// baseline: pre-w05 entry behavior (run against the current modules)
// ---------------------------------------------------------------------------
async function runBaseline() {
  const dirs = makeDirs();
  try {
    const { workspace, jdir } = dirs;
    const ownerLease = seedLiveOwner(jdir);
    const tokenFile = path.join(jdir, "_instance-token");
    const ownerRecord = path.join(jdir, "_instances", `${OWNER_TOKEN}.json`);
    const tokenBefore = fs.readFileSync(tokenFile, "utf8");
    const ownerRecordBefore = fs.readFileSync(ownerRecord, "utf8");
    const before = snapshot(jdir);

    const clock = makeClock();
    const log = () => {};
    const lease = createLease({ dir: jdir });
    const ttlMs = 60_000;

    // The pre-w05 acquireInstanceLease: try the persisted token, then claim a fresh one.
    const saved = lease.loadToken();
    const savedClaim = saved ? lease.claimToken(saved, { ttlMs }) : { ok: false, reason: "missing" };
    let token;
    if (savedClaim.ok) {
      token = saved;
    } else {
      token = `inst_${crypto.randomBytes(10).toString("hex")}`;
      const claimed = lease.claimToken(token, { ttlMs });
      if (!claimed.ok) throw new Error(`baseline fresh claim failed: ${claimed.reason}`);
      // The pre-w05 entry persisted the new token only when no persisted token existed.
    }

    const journal = createJournalStore({ dir: jdir, clock });
    const runtime = createInServerRuntime({ client: {}, serverUrl: "http://127.0.0.1:1/", directory: workspace, clock });
    const core = createSupervisor({
      runtime,
      clock,
      journal,
      fs: {
        exists: (p) => fs.existsSync(path.isAbsolute(p) ? p : path.join(workspace, p)),
        touched: (p) => touchedMs(path.isAbsolute(p) ? p : path.join(workspace, p)),
      },
      limits: {},
      directory: workspace,
      rand: () => Math.random(),
      projectRoot: workspace,
      dataDirs: { journalDir: jdir, dataDir: workspace, hiddenDirs: [] },
      forkProver: createForkProver({ runtime, log }),
      instanceToken: token,
    });
    await core.recover(journal.loadAll());

    const after = snapshot(jdir);
    const created = Object.keys(after).filter((f) => !(f in before)).sort();
    const newTokenFiles = created.filter((f) => /^_instances\/[^/]+\.json$/.test(f));
    const newGlobalFiles = created.filter((f) => /^_global_.*\.jsonl$/.test(f));
    const distinctNewToken = newTokenFiles.length > 0 && newTokenFiles.every((f) => !f.includes(OWNER_TOKEN));
    const globalHasSupervisorResumed = newGlobalFiles.some((f) => /supervisor_resumed/.test(after[f]));
    const ownerRecordUnchanged = fs.readFileSync(ownerRecord, "utf8") === ownerRecordBefore;
    const tokenFileUnchanged = fs.readFileSync(tokenFile, "utf8") === tokenBefore;
    const ownerStillLive = ownerLease.heartbeat(OWNER_TOKEN, { generation: 0 }).ok;

    const failures = [];
    if (savedClaim.ok) failures.push("baseline: claiming the live persisted token unexpectedly succeeded");
    if (newTokenFiles.length !== 1) failures.push(`baseline: expected 1 new instance record, got ${newTokenFiles.length}`);
    if (!distinctNewToken) failures.push("baseline: new token is not distinct from the live owner");
    if (newGlobalFiles.length < 1) failures.push("baseline: no new _global journal was created");
    if (!globalHasSupervisorResumed) failures.push("baseline: replayed journal did not emit supervisor_resumed");
    if (!tokenFileUnchanged) failures.push("baseline: persisted token file changed");
    if (!ownerRecordUnchanged) failures.push("baseline: live owner record changed");
    if (!ownerStillLive) failures.push("baseline: live owner heartbeat stopped working");

    return {
      phase: "baseline",
      generatedAt: new Date().toISOString(),
      scenario: "live persisted token; pre-w05 entry claims a fresh token and core.recover(journal.loadAll())",
      ownerToken: OWNER_TOKEN,
      metrics: {
        newTokenCreated: newTokenFiles.length,
        newGlobalFiles: newGlobalFiles.length,
        distinctNewToken,
        globalHasSupervisorResumed,
        tokenFileUnchanged,
        ownerRecordUnchanged,
        ownerStillLive,
      },
      createdFiles: created,
      expected: {
        baseline: { newTokenCreated: 1, newGlobalFilesMin: 1, globalHasSupervisorResumed: true, tokenFileUnchanged: true },
        after: { observerCreatedFiles: 0, promotedTokenCreated: 1, toolCallWorks: true },
      },
      pass: failures.length === 0,
      failures,
    };
  } finally {
    dirs.cleanup();
  }
}

// ---------------------------------------------------------------------------
// after: w05 observer load + first VS tool call promotion
// ---------------------------------------------------------------------------
async function runAfter() {
  const dirs = makeDirs();
  const savedEnv = {};
  const setEnv = (key, value) => {
    savedEnv[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    const { workspace, jdir } = dirs;
    const logPath = path.join(workspace, "plugin.log");
    const ownerLease = seedLiveOwner(jdir);
    const tokenFile = path.join(jdir, "_instance-token");
    const ownerRecord = path.join(jdir, "_instances", `${OWNER_TOKEN}.json`);
    const tokenBefore = fs.readFileSync(tokenFile, "utf8");
    const ownerRecordBefore = fs.readFileSync(ownerRecord, "utf8");
    const before = snapshot(jdir);

    setEnv("VS_JOURNAL_DIR", jdir);
    setEnv("VS_LOG_FILE", logPath);
    setEnv("VS_LEASE_TTL_MS", "60000");
    setEnv("VS_LEASE_HEARTBEAT_MS", "30000");
    setEnv("VS_TICK_MS", "10000");
    setEnv("VS_INSTANCE_TOKEN", undefined);
    setEnv("VS_E2E_EXPOSE_CORE", undefined);
    setEnv("VS_E2E_MARKER", undefined);
    setEnv("VS_RETENTION_DAYS", "14");

    const hooks = await VerifierEnginePlugin({ client: {}, serverUrl: "http://127.0.0.1:1/", directory: workspace });
    const afterLoad = snapshot(jdir);
    const observerCreated = Object.keys(afterLoad).filter((f) => !(f in before) || afterLoad[f] !== before[f]).sort();
    const logAfterLoad = fs.readFileSync(logPath, "utf8");
    const observerLogSeen = /plugin observer directory=/.test(logAfterLoad);
    const initLoggedBeforeTool = /plugin init directory=/.test(logAfterLoad);

    // Observer hooks must not promote either.
    await hooks["tool.execute.before"]({ sessionID: "ses_repro_observer", tool: "bash" }, { args: { command: "echo hi" } });
    const afterHook = snapshot(jdir);
    const observerHookCreated = Object.keys(afterHook).filter((f) => !(f in before) || afterHook[f] !== before[f]).sort();

    // First VS tool call promotes.
    const toolOutput = await hooks.tool.vs_view.execute({ mode: "status" }, { sessionID: "ses_repro_promoted" });
    const toolCallWorks = typeof toolOutput === "string" && toolOutput.length > 0 && !toolOutput.startsWith("[error]");

    const afterPromotion = snapshot(jdir);
    const promotionCreated = Object.keys(afterPromotion).filter((f) => !(f in before) || afterPromotion[f] !== before[f]).sort();
    const newTokenFiles = promotionCreated.filter((f) => /^_instances\/[^/]+\.json$/.test(f));
    const distinctNewToken = newTokenFiles.length > 0 && newTokenFiles.every((f) => !f.includes(OWNER_TOKEN));
    const newToken = newTokenFiles.length ? path.basename(newTokenFiles[0], ".json") : null;
    const newGlobalFiles = promotionCreated.filter((f) => /^_global_.*\.jsonl$/.test(f));
    const globalBelongsToNewToken = newGlobalFiles.every((f) => newToken && f === `_global_${newToken}.jsonl`);
    const ownerGlobalCreated = promotionCreated.includes(`_global_${OWNER_TOKEN}.jsonl`);

    const tokenFileUnchanged = fs.readFileSync(tokenFile, "utf8") === tokenBefore;
    const ownerRecordUnchanged = fs.readFileSync(ownerRecord, "utf8") === ownerRecordBefore;
    const ownerStillLive = ownerLease.heartbeat(OWNER_TOKEN, { generation: 0 }).ok;
    const logAfterPromotion = fs.readFileSync(logPath, "utf8");
    const initLogSeen = /plugin init directory=/.test(logAfterPromotion);
    const modePromotedLogSeen = /mode=promoted/.test(logAfterPromotion);

    const baseline = readJson(BASELINE_FILE);
    const failures = [];
    if (!baseline) {
      failures.push(`baseline NOT reproduced: ${path.relative(ROOT, BASELINE_FILE)} is missing or unreadable`);
    } else {
      const m = baseline.metrics ?? {};
      if (m.newTokenCreated !== 1 || !(m.newGlobalFiles >= 1) || !m.globalHasSupervisorResumed || !m.tokenFileUnchanged) {
        failures.push(`baseline artifact mismatch: newTokenCreated=${m.newTokenCreated} newGlobalFiles=${m.newGlobalFiles} globalHasSupervisorResumed=${m.globalHasSupervisorResumed} tokenFileUnchanged=${m.tokenFileUnchanged}`);
      }
    }
    if (observerCreated.length !== 0) failures.push(`after: observer load created/changed ${observerCreated.length} files: ${observerCreated.join(",")}`);
    if (observerHookCreated.length !== 0) failures.push(`after: observer hook created/changed ${observerHookCreated.length} files: ${observerHookCreated.join(",")}`);
    if (!observerLogSeen) failures.push("after: observer load was not logged");
    if (initLoggedBeforeTool) failures.push("after: plugin init was logged before the first VS tool call");
    if (newTokenFiles.length !== 1) failures.push(`after: expected 1 promoted token record, got ${newTokenFiles.length}`);
    if (!distinctNewToken) failures.push("after: promoted token is not distinct from the live owner");
    if (!globalBelongsToNewToken) failures.push(`after: unexpected global journal files: ${newGlobalFiles.join(",")}`);
    if (ownerGlobalCreated) failures.push("after: owner token's global journal was created");
    if (!tokenFileUnchanged) failures.push("after: persisted live token file changed");
    if (!ownerRecordUnchanged) failures.push("after: live owner record changed");
    if (!ownerStillLive) failures.push("after: live owner heartbeat stopped working");
    if (!toolCallWorks) failures.push("after: first VS tool call did not return normal output");
    if (!initLogSeen) failures.push("after: first VS tool call was not logged as plugin init");
    if (!modePromotedLogSeen) failures.push("after: promotion mode was not logged");

    return {
      phase: "after",
      generatedAt: new Date().toISOString(),
      scenario: "live persisted token; plugin load is observer (0 files); first VS tool call promotes",
      ownerToken: OWNER_TOKEN,
      metrics: {
        observerCreatedFiles: observerCreated.length,
        observerHookCreatedFiles: observerHookCreated.length,
        observerLogSeen,
        initLoggedBeforeTool,
        promotedTokenCreated: newTokenFiles.length,
        distinctNewToken,
        newGlobalFiles: newGlobalFiles.length,
        globalBelongsToNewToken,
        ownerGlobalCreated,
        tokenFileUnchanged,
        ownerRecordUnchanged,
        ownerStillLive,
        toolCallWorks,
        initLogSeen,
        modePromotedLogSeen,
      },
      observerCreatedPaths: observerCreated,
      promotionCreatedFiles: promotionCreated,
      expected: {
        after: {
          observerCreatedFiles: 0,
          observerHookCreatedFiles: 0,
          promotedTokenCreated: 1,
          tokenFileUnchanged: true,
          ownerRecordUnchanged: true,
          ownerStillLive: true,
          toolCallWorks: true,
        },
      },
      checks: { baselineReproduced: failures.every((f) => !f.startsWith("baseline")), afterCriteriaMet: failures.length === 0 },
      pass: failures.length === 0,
      failures,
    };
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    dirs.cleanup();
  }
}

const baselineMode = process.argv.includes("--baseline");

if (baselineMode) {
  const record = await runBaseline();
  writeJson(BASELINE_FILE, record);
  console.log(
    `[baseline] newTokenCreated=${record.metrics.newTokenCreated} newGlobalFiles=${record.metrics.newGlobalFiles} ` +
      `globalHasSupervisorResumed=${record.metrics.globalHasSupervisorResumed} tokenFileUnchanged=${record.metrics.tokenFileUnchanged}`,
  );
  console.log(`[baseline] wrote ${path.relative(ROOT, BASELINE_FILE)}`);
  if (!record.pass) {
    for (const failure of record.failures) console.error(`[baseline] MISMATCH: ${failure}`);
    process.exit(1);
  }
  process.exit(0);
}

const after = await runAfter();
writeJson(AFTER_FILE, after);
console.log(
  `[after] observerCreatedFiles=${after.metrics.observerCreatedFiles} observerHookCreatedFiles=${after.metrics.observerHookCreatedFiles} ` +
    `promotedTokenCreated=${after.metrics.promotedTokenCreated} toolCallWorks=${after.metrics.toolCallWorks} ` +
    `tokenFileUnchanged=${after.metrics.tokenFileUnchanged} ownerStillLive=${after.metrics.ownerStillLive}`,
);
console.log(`[after] wrote ${path.relative(ROOT, AFTER_FILE)}`);
if (!after.pass) {
  for (const failure of after.failures) console.error(`[after] MISS: ${failure}`);
  process.exit(1);
}
console.log("[check] baseline reproduced and after criteria met");
process.exit(0);
