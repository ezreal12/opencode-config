// Verifier-Engine entry: scoped/observer/lazy initialization and first VS tool call promotion (w05).
// Run: node --test .opencode/plugins/verifier-engine/test/entry.lazy-init.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLease } from "../lease.mjs";
import { createJournalStore } from "../journal.mjs";
import { VerifierEnginePlugin } from "../../verifier-engine.js";

const SINGLETON = Symbol.for("verifier-engine.singleton.v1");

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return dir;
}

function snapshot(dir) {
  const out = {};
  const walk = (current) => {
    let names;
    try { names = fs.readdirSync(current).sort(); } catch { return; }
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

function setEnv(t, vars) {
  const saved = {};
  for (const [key, value] of Object.entries(vars)) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function cleanupSingleton(t, workspace) {
  t.after(() => {
    try { globalThis[SINGLETON]?.delete(workspace); } catch { /* best effort */ }
  });
}

function seedLiveOwner(jdir, ownerToken) {
  const lease = createLease({ dir: jdir });
  lease.persistToken(ownerToken);
  const claimed = lease.claimToken(ownerToken, { ttlMs: 60_000 });
  assert.equal(claimed.ok, true);
  const journal = createJournalStore({ dir: jdir, clock: { now: () => 1_000 } });
  const ok = journal.append(
    `run_${ownerToken}_1`,
    { seq: 1, t: 1_000, kind: "signal", run: `run_${ownerToken}_1`, signal: "progress", note: "seed" },
    { sync: true },
  );
  assert.equal(ok, true);
  return lease;
}

test("live persisted owner: plugin load is observer with 0 files; first VS tool call promotes", async (t) => {
  const workspace = tempDir(t, "vs-entry-ws-");
  const jdir = tempDir(t, "vs-entry-jdir-");
  const logPath = path.join(workspace, "plugin.log");
  const ownerToken = "inst_ownerlive";
  const ownerLease = seedLiveOwner(jdir, ownerToken);

  const ownerRecordFile = path.join(jdir, "_instances", `${ownerToken}.json`);
  const ownerRecordBefore = fs.readFileSync(ownerRecordFile, "utf8");
  const tokenFile = path.join(jdir, "_instance-token");
  const tokenFileBefore = fs.readFileSync(tokenFile, "utf8");
  const before = snapshot(jdir);

  setEnv(t, {
    VS_JOURNAL_DIR: jdir,
    VS_LOG_FILE: logPath,
    VS_LEASE_TTL_MS: "60000",
    VS_LEASE_HEARTBEAT_MS: "30000",
    VS_TICK_MS: "10000",
    VS_INSTANCE_TOKEN: undefined,
    VS_E2E_EXPOSE_CORE: undefined,
    VS_E2E_MARKER: undefined,
  });
  cleanupSingleton(t, workspace);

  const hooks = await VerifierEnginePlugin({ client: {}, serverUrl: "http://127.0.0.1:1/", directory: workspace });
  assert.equal(typeof hooks.tool?.vs_view?.execute, "function");
  assert.equal(typeof hooks["tool.execute.before"], "function");

  // Observer initialization: no new token, no global/journal file, no lease write.
  assert.deepEqual(snapshot(jdir), before, "observer load must not create or change any file");
  const logAfterLoad = fs.readFileSync(logPath, "utf8");
  assert.match(logAfterLoad, /plugin observer directory=/);
  assert.doesNotMatch(logAfterLoad, /plugin init directory=/);

  // Observer hooks must stay read-only and must not promote by themselves.
  await hooks["tool.execute.before"]({ sessionID: "ses_observer", tool: "bash" }, { args: { command: "echo hi" } });
  assert.deepEqual(snapshot(jdir), before, "observer hooks must not write any file");

  // First VS tool call promotes: a new distinct token is claimed, the live owner is untouched, the tool works.
  const output = await hooks.tool.vs_view.execute({ mode: "status" }, { sessionID: "ses_promoted" });
  assert.equal(typeof output, "string");
  assert.ok(output.length > 0, "vs_view must return rendered text");
  assert.doesNotMatch(output, /^\[error\]/);

  const afterPromotion = snapshot(jdir);
  assert.equal(fs.readFileSync(tokenFile, "utf8"), tokenFileBefore, "persisted live token file must not change");
  assert.equal(fs.readFileSync(ownerRecordFile, "utf8"), ownerRecordBefore, "live owner lease record must not change");
  assert.equal(ownerLease.heartbeat(ownerToken, { generation: 0 }).ok, true, "live owner must stay valid");

  const created = Object.keys(afterPromotion).filter((f) => !(f in before));
  const newTokens = created.filter((f) => /^_instances\/[^/]+\.json$/.test(f));
  assert.equal(newTokens.length, 1, `expected exactly one promoted token record, created=${created.join(",")}`);
  assert.ok(!newTokens[0].includes(ownerToken), "promoted token must be distinct from the live owner");
  const newToken = path.basename(newTokens[0], ".json");
  const createdJournals = created.filter((f) => f.endsWith(".jsonl"));
  // recover writes this instance token's own _global snapshot only; it must never load or rewrite the owner's run.
  assert.deepEqual(createdJournals.filter((f) => f !== `_global_${newToken}.jsonl`), [], `unexpected journals=${createdJournals.join(",")}`);
  assert.equal(fs.existsSync(path.join(jdir, `_global_${ownerToken}.jsonl`)), false);
  if (createdJournals.length) {
    assert.doesNotMatch(fs.readFileSync(path.join(jdir, `_global_${newToken}.jsonl`), "utf8"), /run_inst_ownerlive_1/);
  }

  const logAfterPromotion = fs.readFileSync(logPath, "utf8");
  assert.match(logAfterPromotion, /plugin init directory=/);
  assert.match(logAfterPromotion, /mode=promoted/);
});

test("no persisted owner: plugin load is lazy with 0 files; first VS tool call initializes scoped state", async (t) => {
  const workspace = tempDir(t, "vs-entry-ws-");
  const jdir = tempDir(t, "vs-entry-jdir-");
  const logPath = path.join(workspace, "plugin.log");
  const before = snapshot(jdir);

  setEnv(t, {
    VS_JOURNAL_DIR: jdir,
    VS_LOG_FILE: logPath,
    VS_LEASE_TTL_MS: "60000",
    VS_LEASE_HEARTBEAT_MS: "30000",
    VS_TICK_MS: "10000",
    VS_INSTANCE_TOKEN: undefined,
    VS_E2E_EXPOSE_CORE: undefined,
    VS_E2E_MARKER: undefined,
    VS_RETENTION_DAYS: "14",
  });
  cleanupSingleton(t, workspace);

  const hooks = await VerifierEnginePlugin({ client: {}, serverUrl: "http://127.0.0.1:1/", directory: workspace });
  assert.deepEqual(snapshot(jdir), before, "lazy load must not claim a lease, persist a token or write a journal");

  const logAfterLoad = fs.readFileSync(logPath, "utf8");
  assert.match(logAfterLoad, /plugin lazy directory=/);
  assert.doesNotMatch(logAfterLoad, /plugin init directory=/);

  const output = await hooks.tool.vs_view.execute({ mode: "status" }, { sessionID: "ses_lazy" });
  assert.equal(typeof output, "string");
  assert.ok(output.length > 0);
  assert.doesNotMatch(output, /^\[error\]/);

  assert.equal(fs.existsSync(path.join(jdir, "_instance-token")), true, "activation persists the workspace token");
  const instances = fs.readdirSync(path.join(jdir, "_instances")).filter((n) => n.endsWith(".json"));
  assert.equal(instances.length, 1, "activation claims exactly one token");
  const logAfterCall = fs.readFileSync(logPath, "utf8");
  assert.match(logAfterCall, /plugin init directory=/);
});

test("stale persisted token is reclaimed and recovery is scoped to that token", async (t) => {
  const workspace = tempDir(t, "vs-entry-ws-");
  const jdir = tempDir(t, "vs-entry-jdir-");
  const logPath = path.join(workspace, "plugin.log");
  const staleToken = "inst_stalereclaim";
  const otherToken = "inst_othertoken";

  // A stale (expired) persisted owner: created with a clock far in the past so observePersisted sees it as not live.
  const oldLease = createLease({ dir: jdir, now: () => 1_000 });
  oldLease.persistToken(staleToken);
  const staleClaim = oldLease.claimToken(staleToken, { ttlMs: 15_000 });
  assert.equal(staleClaim.ok, true);

  const seed = createJournalStore({ dir: jdir, clock: { now: () => 1_000 } });
  seed.append(`run_${staleToken}_1`, { seq: 1, t: 1_000, kind: "signal", run: `run_${staleToken}_1`, signal: "progress", note: "own" }, { sync: true });
  seed.append(`run_${otherToken}_1`, { seq: 1, t: 1_000, kind: "signal", run: `run_${otherToken}_1`, signal: "progress", note: "other" }, { sync: true });

  setEnv(t, {
    VS_JOURNAL_DIR: jdir,
    VS_LOG_FILE: logPath,
    VS_LEASE_TTL_MS: "60000",
    VS_LEASE_HEARTBEAT_MS: "30000",
    VS_TICK_MS: "10000",
    VS_INSTANCE_TOKEN: undefined,
    VS_E2E_EXPOSE_CORE: undefined,
    VS_E2E_MARKER: undefined,
    VS_RETENTION_DAYS: "14",
  });
  cleanupSingleton(t, workspace);

  const hooks = await VerifierEnginePlugin({ client: {}, serverUrl: "http://127.0.0.1:1/", directory: workspace });
  const logAfterLoad = fs.readFileSync(logPath, "utf8");
  assert.match(logAfterLoad, /plugin lazy directory=/);
  assert.doesNotMatch(logAfterLoad, /plugin init directory=/);

  const output = await hooks.tool.vs_view.execute({ mode: "status" }, { sessionID: "ses_reclaim" });
  assert.doesNotMatch(output, /^\[error\]/);

  // Reclaimed the stale persisted namespace and recovered only its journal: one supervisor_resumed global is written for it.
  const tokenFile = path.join(jdir, "_instance-token");
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, "utf8")).token, staleToken);
  assert.equal(fs.existsSync(path.join(jdir, `_global_${staleToken}.jsonl`)), true);
  assert.equal(fs.existsSync(path.join(jdir, `_global_${otherToken}.jsonl`)), false);
  const globalText = fs.readFileSync(path.join(jdir, `_global_${staleToken}.jsonl`), "utf8");
  assert.match(globalText, /supervisor_resumed/);
});
