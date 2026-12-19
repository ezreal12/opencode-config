// File-lease / heartbeat proof for two-TUI supervision (sandbox-only).
//
// Every test drives the real supervisor core through test/lease-harness.mjs, which refreshes
// the core's `liveInstances` Set from lease.listLive(ttlMs) before each recover/tick.
//
// Lifecycle covered:
//   1. lease primitives (ttl, atomic rename, corrupt file, remove)
//   2. real wall-clock staleness with a 120ms ttl
//   3. live peer is not touched
//   4. stale peer is taken over exactly once, one queued task starts exactly once
//   5. same persisted token reclaims its run and continues the counter
//   6. a different token never schedules a foreign run
//   7. a legacy run (no run.instance) is replayed but explicitly blocked (no silent migration)
//   8. two live tokens each schedule only their own run

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, openSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLease, safeName } from "../lease.mjs";
import { createMemoryJournal } from "./fake-runtime.mjs";
import {
  createLeasedSupervisor,
  planAndStart,
  stateOf,
  taskOf,
  promptsForRun,
  auditOwnership,
  createdRuns,
  sleep,
  T,
} from "./lease-harness.mjs";

// ---------------------------------------------------------------- helpers

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "ps-lease-"));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return dir;
}

function manualClock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms) => (now += ms) };
}

// ---------------------------------------------------------------- 1. lease primitives

test("lease: heartbeat/isLive/listLive honour the ttl, rename replaces atomically, corrupt files are dead", async (t) => {
  const dir = sandbox(t);
  const clk = manualClock();
  const lease = createLease({ dir, now: clk.now, pid: 4242 });

  // A directory that does not exist yet reads as "nothing live", never throws.
  assert.deepEqual([...lease.listLive(100)], []);
  assert.equal(lease.isLive("A", 100), false);

  const hb = lease.heartbeat("A");
  assert.equal(hb.ok, true);
  assert.equal(hb.generation, 0);
  assert.deepEqual([...lease.listLive(100)], ["A"]);
  assert.equal(lease.isLive("A", 100), true);

  const first = lease.read("A");
  assert.equal(first.token, "A");
  assert.equal(first.pid, 4242);
  assert.equal(first.generation, 0);
  assert.equal(first.heartbeatAt, 1_000);
  assert.equal(first.startedAt, 1_000);

  // Second heartbeat: rename must replace the existing file on this OS (Windows mapped).
  clk.advance(40);
  assert.equal(lease.heartbeat("A").ok, true);
  const second = lease.read("A");
  assert.equal(second.startedAt, first.startedAt, "startedAt is the first sighting, not the last");
  assert.equal(second.heartbeatAt, 1_040);
  assert.deepEqual(
    readdirSync(lease.instancesDir).filter((n) => n.endsWith(".tmp")),
    [],
    "temp files are consumed by the rename",
  );

  // TTL boundary.
  clk.advance(200);
  assert.equal(lease.isLive("A", 100), false, "a heartbeat older than the ttl is dead");
  assert.deepEqual([...lease.listLive(100)], []);
  assert.equal(lease.isLive("A", 300), true, "the same file is live under a longer ttl");

  // A torn file is a dead instance, not an error.
  writeFileSync(lease.fileOf("broken"), "{not json", "utf8");
  assert.equal(lease.isLive("broken", 100), false);
  assert.deepEqual([...lease.listLive(100)], []);

  lease.heartbeat("A");
  assert.equal(lease.isLive("A", 100), true);
  assert.equal(lease.remove("A"), true);
  assert.equal(lease.isLive("A", 100), false);
});

test("lease: a real wall-clock heartbeat goes stale after a 120ms ttl (real timers, real fs)", async (t) => {
  const dir = sandbox(t);
  const lease = createLease({ dir }); // Date.now, process.pid
  const ttl = 120;
  lease.heartbeat("LIVE");
  assert.equal(lease.isLive("LIVE", ttl), true);
  assert.deepEqual([...lease.listLive(ttl)], ["LIVE"]);
  await sleep(200);
  assert.equal(lease.isLive("LIVE", ttl), false, "a 120ms lease must be dead after 200ms of real time");
  assert.deepEqual([...lease.listLive(ttl)], []);
});

// ---------------------------------------------------------------- 2. live peer

test("live peer: B recovering a shared journal leaves A's working attempt and queued tasks alone", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const clk = manualClock();
  const lease = createLease({ dir, now: clk.now });
  const ttlMs = 10_000;

  const A = createLeasedSupervisor({ dir, token: "A", journal, limits: { global_limit: 1 }, ttlMs, lease });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.equal(runA, "run_A_1");
  assert.equal(A.runtime.sessions.length, 1);
  assert.deepEqual(stateOf(A, runA), ["active", "queued", "queued"]);

  const B = createLeasedSupervisor({ dir, token: "B", journal, limits: { global_limit: 5 }, ttlMs, lease });
  assert.deepEqual([...B.refresh()].sort(), ["A", "B"], "both lease files are fresh");

  await B.recover(journal.loadAll());
  assert.equal(taskOf(B, runA, "a").attemptState, "working", "a live peer's working attempt was interrupted");

  await B.tick();
  assert.equal(B.runtime.sessions.length, 0, "B launched A's queued work");
  assert.equal(promptsForRun(B, runA).length, 0);
  assert.deepEqual(stateOf(B, runA), ["active", "queued", "queued"], "A's queued tasks were touched");

  // A keeps its lease; nothing about B removed it.
  assert.equal(lease.isLive("A", ttlMs), true);
  A.shutdown();
  B.shutdown();
});

test("dead foreign run with an empty live set: a different token leaves it working and schedules nothing", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const clk = manualClock();
  const ttlMs = 200;
  const lease = createLease({ dir, now: clk.now });

  const A = createLeasedSupervisor({ dir, token: "A", journal, limits: { global_limit: 1 }, ttlMs, lease });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.equal(runA, "run_A_1");
  A.crash({ removeFile: true }); // no lease and no heartbeat: A is fully dead
  clk.advance(ttlMs + 1);
  assert.deepEqual([...lease.listLive(ttlMs)], [], "the fixture must present an empty live set");

  // This process neither registers a lease nor heartbeats: its live set stays empty.
  const B = createLeasedSupervisor({
    dir, token: "B", journal, limits: { global_limit: 5 }, ttlMs, lease, register: false, heartbeatOnRefresh: false,
  });
  assert.deepEqual([...B.refresh()], [], "the live set is empty");

  await B.recover(journal.loadAll());
  assert.equal(taskOf(B, runA, "a").attemptState, "working", "a different token recovered a dead foreign run");
  assert.equal(
    journal.all().filter((e) => e.kind === "signal" && e.signal === "interrupted").length,
    0,
    "B wrote an interrupted signal for a run it does not own",
  );

  await B.tick();
  assert.equal(B.runtime.sessions.length, 0, "B scheduled a dead foreign run's queued work");
  assert.deepEqual(stateOf(B, runA), ["active", "queued", "queued"], "a dead foreign run's state changed");
});

// ---------------------------------------------------------------- 3. stale takeover

test("stale takeover: exactly one taker, A's attempt is interrupted, exactly one queued task starts", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const clk = manualClock();
  const ttlMs = 200;
  const lease = createLease({ dir, now: clk.now, pid: 111 });

  const A = createLeasedSupervisor({ dir, token: "A", journal, limits: { global_limit: 1 }, ttlMs, lease });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.equal(A.runtime.sessions.length, 1);
  assert.equal(lease.read("A").generation, 0);

  A.crash(); // no more heartbeats; the file stays behind
  clk.advance(ttlMs + 1);
  assert.equal(lease.isLive("A", ttlMs), false, "the lease is stale after the ttl");

  // The O_EXCL claim marker is the exactly-once guard: while it exists nobody can claim.
  mkdirSync(lease.claimsDir, { recursive: true });
  const marker = join(lease.claimsDir, `${safeName("A")}.claim`);
  closeSync(openSync(marker, "wx"));
  assert.deepEqual(lease.tryTakeover("A", "B", ttlMs), { ok: false, reason: "claim_taken" });
  rmSync(marker);

  const won = lease.tryTakeover("A", "B", ttlMs);
  assert.equal(won.ok, true);
  assert.equal(won.generation, 1);
  assert.equal(won.previousGeneration, 0);
  assert.equal(lease.isLive("A", ttlMs), true, "the taker owns A's heartbeat now");

  // Second taker: too late. The token is taken over exactly once.
  assert.deepEqual(lease.tryTakeover("A", "C", ttlMs), { ok: false, reason: "live" });

  // Zombie from the old generation cannot heartbeat itself back into ownership.
  assert.deepEqual(
    lease.heartbeat("A", { generation: 0 }),
    { ok: false, reason: "fenced", generation: 1 },
    "an old generation must be fenced",
  );

  const B = createLeasedSupervisor({
    dir, token: "A", journal, limits: { global_limit: 1 }, ttlMs, lease, generation: won.generation,
  });
  assert.equal(B.token, "A", "the taker must run under the dead token");
  await B.recover(journal.loadAll());
  assert.equal(taskOf(B, runA, "a").attemptState, "interrupted", "a stale peer's working attempt was not recovered");

  await B.tick();
  await B.tick(); // a second tick must not start the same work again
  assert.equal(B.runtime.sessions.length, 1, "more than one queued task started, or none did");
  assert.equal(promptsForRun(B, runA).length, 1, "the queued task was started twice");
  assert.deepEqual(stateOf(B, runA), ["failed", "active", "queued"]);
  B.shutdown();
});

// ---------------------------------------------------------------- 4. persisted token

test("same persisted token: a restarted supervisor reclaims its run and continues the counter", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const clk = manualClock();
  const lease = createLease({ dir, now: clk.now });

  const A = createLeasedSupervisor({ dir, token: "A", journal, limits: { global_limit: 1 }, lease });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.equal(runA, "run_A_1");
  assert.equal(lease.persistToken("A"), "A");
  A.shutdown(); // clean restart: lease removed, token file kept
  clk.advance(60_000);

  const resumedToken = lease.loadToken();
  assert.equal(resumedToken, "A", "the restart must reuse the persisted token");

  const A2 = createLeasedSupervisor({ dir, token: resumedToken, journal, limits: { global_limit: 1 }, lease });
  assert.equal(lease.read("A").generation, 0, "a clean restart needs no takeover");

  await A2.recover(journal.loadAll());
  assert.equal(A2.core.snapshot(runA)?.tasks.length, 3, "A2 did not reclaim its own run");
  assert.equal(taskOf(A2, runA, "a").attemptState, "interrupted", "the dead attempt is recovered");
  await A2.tick();
  assert.equal(A2.runtime.sessions.length, 1, "A2 did not resume its own queued work");

  const runA2 = await planAndStart(A2, [T("x"), T("y")]);
  assert.equal(runA2, "run_A_2", "the run counter did not continue under the same token");
  A2.shutdown();
});

// ---------------------------------------------------------------- 5. different token

test("different token: B never schedules A's run, even after A's heartbeat is stale", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const clk = manualClock();
  const ttlMs = 200;
  const lease = createLease({ dir, now: clk.now });

  const A = createLeasedSupervisor({ dir, token: "A", journal, limits: { global_limit: 1 }, ttlMs, lease });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.equal(runA, "run_A_1");
  A.crash();
  clk.advance(ttlMs + 1);

  const B = createLeasedSupervisor({ dir, token: "B", journal, limits: { global_limit: 5 }, ttlMs, lease });
  await B.recover(journal.loadAll());
  await B.tick();

  assert.equal(B.runtime.sessions.length, 0, "B scheduled a foreign run's queued work");
  assert.equal(taskOf(B, runA, "a").attemptState, "working", "B interrupted a dead foreign attempt");
  assert.deepEqual(stateOf(B, runA), ["active", "queued", "queued"], "B changed a foreign run's tasks");
  const created = createdRuns(journal.loadAll()).find((e) => e.run === runA);
  assert.equal(created.instance, "A", "the run ceased to belong to A");
  assert.deepEqual([...lease.listLive(ttlMs)], ["B"], "only B holds a lease");
  B.shutdown();
});

// ---------------------------------------------------------------- 6. legacy run

test("legacy run without run.instance: replayed but explicitly blocked (no silent migration)", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const clk = manualClock();
  const lease = createLease({ dir, now: clk.now });

  // A pre-token journal: instanceToken null writes run1 / att1 and instance: null.
  const legacy = createLeasedSupervisor({ dir, token: null, journal, limits: { global_limit: 1 }, lease });
  const run1 = await planAndStart(legacy, [T("a"), T("b"), T("c")]);
  assert.equal(run1, "run1");

  // Drop the field entirely: the shape an older supervisor wrote.
  const map = journal.loadAll();
  const created = map.get("run1").find((e) => e.kind === "run.created");
  delete created.instance;
  assert.equal("instance" in created, false, "the fixture must look like an old journal");

  const R = createLeasedSupervisor({ dir, token: "R", journal, limits: { global_limit: 5 }, lease });
  const audit = auditOwnership(R, journal.loadAll());
  assert.deepEqual(audit.legacy, ["run1"], "the legacy run must be classified explicitly, never silently adopted");
  assert.deepEqual(audit.own, []);
  assert.deepEqual(audit.foreignLive, []);
  assert.deepEqual(audit.foreignDead, []);

  await R.recover(journal.loadAll());
  await R.tick();

  // Rule under test: BLOCK (replay only; strict ownership means R neither recovers nor schedules
  // nor migrates it - a legacy run needs an explicit migration step, which does not exist yet).
  assert.deepEqual(R.core.snapshot("run1")?.tasks.map((t) => t.id), ["a", "b", "c"], "the legacy run must still replay");
  assert.equal(R.runtime.sessions.length, 0, "a tokenized supervisor silently scheduled a legacy run");
  assert.equal(taskOf(R, "run1", "a").attemptState, "working", "R mutated a legacy run it does not own");
  assert.deepEqual(stateOf(R, "run1"), ["active", "queued", "queued"]);
  assert.equal(
    "instance" in createdRuns(journal.loadAll()).find((e) => e.run === "run1"),
    false,
    "the legacy run was migrated in place without an explicit decision",
  );
  R.shutdown();
});

// ---------------------------------------------------------------- 7. two live tokens

test("two live tokens: each supervisor schedules only its own run", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const clk = manualClock();
  const lease = createLease({ dir, now: clk.now });
  const ttlMs = 10_000;

  const A = createLeasedSupervisor({ dir, token: "A", journal, limits: { global_limit: 1 }, ttlMs, lease });
  const runA = await planAndStart(A, [T("a"), T("b")]);

  const B = createLeasedSupervisor({ dir, token: "B", journal, limits: { global_limit: 5 }, ttlMs, lease });
  await B.recover(journal.loadAll());
  const runB = await planAndStart(B, [T("x"), T("y")]);

  assert.notEqual(runA, runB);
  assert.deepEqual([...B.refresh()].sort(), ["A", "B"], "both tokens must be live at once (no global lock)");

  await A.tick();
  await B.tick();

  assert.equal(promptsForRun(A, runA).length, 1, "A did not keep its own run");
  assert.equal(promptsForRun(A, runB).length, 0, "A drove B's run");
  assert.equal(promptsForRun(B, runB).length, 2, "B did not schedule its own run");
  assert.equal(promptsForRun(B, runA).length, 0, "B drove A's run");
  assert.deepEqual(stateOf(B, runA), ["active", "queued"], "B changed A's run");
  assert.deepEqual(stateOf(B, runB), ["active", "active"]);
  A.shutdown();
  B.shutdown();
});
