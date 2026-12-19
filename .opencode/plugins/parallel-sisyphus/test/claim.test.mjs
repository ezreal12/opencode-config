// Exclusive token issuance proof (sandbox-only).
//
// The gap this file closes: the workspace persists a token in <dir>/_instance-token, and two TUIs
// can both load it. Loading used to be enough to run as the same instance, so both scheduled the
// same run. With claimToken only one of them can own the token; the other is refused.
//
// Coverage:
//   1. two REAL child processes race for one fresh token -> exactly one winner (5 rounds)
//   2. a live token is refused to a second process
//   3. a stale token is taken over once, with generation+1, and the old generation is fenced
//   3b. a dead pid is taken over inside the TTL when pidCheck is on
//   4. two different tokens are claimed and run concurrently (no global lock)
//   5. a clean release lets the same token be reclaimed and its run resumed
//   6. a held takeover lock refuses the loser with "claimed"; a crashed lock is reclaimed
//
// Tests 3b, 4 and 6's second half use real timers/pids; the rest are deterministic.
import test from "node:test";
import assert from "node:assert/strict";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createLease, safeName } from "../lease.mjs";
import { createMemoryJournal } from "./fake-runtime.mjs";
import {
  createLeasedSupervisor,
  planAndStart,
  stateOf,
  taskOf,
  promptsForRun,
  T,
  sleep,
} from "./lease-harness.mjs";

const CHILD = fileURLToPath(new URL("./claim-child.mjs", import.meta.url));

// ---------------------------------------------------------------- helpers

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "ps-claim-"));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return dir;
}

function manualClock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms) => (now += ms) };
}

/** Spawn one real child that claims and prints its result as JSON. */
function runChild({ dir, token, ttlMs, barrierId = "solo", peers = 1, generation, timeoutMs = 20_000 }) {
  const args = [CHILD, "claim", dir, token, String(ttlMs), barrierId, String(peers)];
  if (generation !== undefined) args.push(String(generation));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`claim child timed out; stdout=${out} stderr=${err}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const line = out.trim().split(/\r?\n/).filter(Boolean).at(-1);
      if (code !== 0 || !line) return reject(new Error(`claim child exit ${code}; stdout=${out} stderr=${err}`));
      try { resolve(JSON.parse(line)); } catch (e) { reject(new Error(`bad child output ${line}: ${e.message}`)); }
    });
  });
}

const recordOf = (dir, token) =>
  JSON.parse(readFileSync(join(dir, "_instances", `${safeName(token)}.json`), "utf8"));

const leftoverTemps = (dir) => {
  try { return readdirSync(join(dir, "_instances")).filter((n) => n.endsWith(".tmp")); } catch { return []; }
};

// ---------------------------------------------------------------- 1. two-process race

test("claim: two real processes race for one fresh token - exactly one wins", async (t) => {
  const dir = sandbox(t);
  const rounds = 5;
  for (let round = 0; round < rounds; round++) {
    const token = `race-${round}`;
    const opts = { dir, token, ttlMs: 30_000, barrierId: `r${round}`, peers: 2 };
    const [a, b] = await Promise.all([runChild(opts), runChild(opts)]);
    const results = [a, b];

    const winners = results.filter((r) => r.ok === true);
    assert.equal(winners.length, 1, `round ${round}: more than one winner ${JSON.stringify(results)}`);
    const loser = results.find((r) => r.ok !== true);
    assert.equal(["live", "claimed"].includes(loser.reason), true, `round ${round}: ${JSON.stringify(loser)}`);

    const rec = recordOf(dir, token);
    assert.equal(rec.generation, 0, "a fresh token is issued at generation 0");
    assert.equal(rec.pid, winners[0].pid, "the record belongs to the winning child, not the loser");
    assert.equal(rec.token, token);

    assert.equal(readdirSync(join(dir, "_instances", "_claims")).includes(`${safeName(token)}.claim`), false,
      "the takeover lock was left behind");
    assert.deepEqual(leftoverTemps(dir), []);
  }
  assert.equal(rounds, 5);
});

test("claim: two TUIs that load the same persisted token cannot both become that instance", async (t) => {
  const dir = sandbox(t);
  const lease = createLease({ dir });
  // The workspace token is persisted once and read by every TUI that starts here.
  assert.equal(lease.persistToken("PERSISTED"), "PERSISTED");
  const tokenA = lease.loadToken();
  const tokenB = lease.loadToken();
  assert.equal(tokenA, "PERSISTED");
  assert.equal(tokenB, tokenA, "both TUIs load the same persisted token");

  // TUI A claims it. TUI B is a real second process that loaded the same file.
  const claimA = lease.claimToken(tokenA, { ttlMs: 60_000 });
  assert.equal(claimA.ok, true);
  assert.equal(claimA.generation, 0);
  const claimB = await runChild({ dir, token: tokenB, ttlMs: 60_000 });
  assert.equal(claimB.ok, false, "the second TUI became the same instance");
  assert.equal(claimB.reason, "live");

  // Loading the token granted nothing: the persisted file is unchanged and one record is live.
  assert.equal(lease.loadToken(), "PERSISTED");
  assert.deepEqual([...lease.listLive(60_000)], ["PERSISTED"]);
  assert.equal(recordOf(dir, "PERSISTED").pid, process.pid, "the record still belongs to the winner");

  // Only the winner builds a supervisor; it schedules the run exactly once.
  const journal = createMemoryJournal();
  const A = createLeasedSupervisor({ dir, token: tokenA, journal, limits: { global_limit: 5 }, lease, generation: claimA.generation });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  await A.tick();
  assert.equal(promptsForRun(A, runA).length, 2, "the winner did not schedule its run");
  assert.equal(A.runtime.sessions.length, 2);
  A.shutdown();
});

// ---------------------------------------------------------------- 2. live refusal

test("claim: a live token is refused to a second process", async (t) => {
  const dir = sandbox(t);
  const lease = createLease({ dir });
  const first = lease.claimToken("LIVE", { ttlMs: 60_000 });
  assert.equal(first.ok, true);
  assert.equal(first.generation, 0);
  assert.equal(first.tookOver, false);
  assert.equal(lease.isLive("LIVE", 60_000), true);

  // A real second process loads the same persisted token and tries to claim it.
  const second = await runChild({ dir, token: "LIVE", ttlMs: 60_000 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "live");
  assert.equal(second.generation, 0, "the loser is told which generation it lost to");

  // Same-process second claimant behaves identically.
  const third = lease.claimToken("LIVE", { ttlMs: 60_000 });
  assert.equal(third.ok, false);
  assert.equal(third.reason, "live");

  // The owner keeps working; an unknown generation is fenced.
  assert.equal(lease.heartbeat("LIVE", { generation: 0 }).ok, true);
  assert.deepEqual(lease.heartbeat("LIVE", { generation: 99 }), { ok: false, reason: "fenced", generation: 0 });
});

// ---------------------------------------------------------------- 3. stale takeover + fence

test("claim: an expired token is taken over once with generation+1, and the old heartbeat is fenced", async (t) => {
  const dir = sandbox(t);
  const clk = manualClock();
  const lease = createLease({ dir, now: clk.now, pid: 1111 });

  const first = lease.claimToken("STALE", { ttlMs: 200 });
  assert.equal(first.ok, true);
  assert.equal(first.generation, 0);
  assert.equal(lease.isLive("STALE", 200), true);

  clk.advance(201);
  assert.equal(lease.isLive("STALE", 200), false, "the heartbeat is older than the ttl");

  const won = lease.claimToken("STALE", { ttlMs: 200, pid: 2222 });
  assert.equal(won.ok, true, JSON.stringify(won));
  assert.equal(won.generation, 1, "a takeover is a new generation, never a reset");
  assert.equal(won.tookOver, true);
  assert.equal(won.previousGeneration, 0);
  assert.equal(won.previousPid, 1111);
  assert.equal(lease.isLive("STALE", 200), true, "the taker owns the heartbeat now");

  // A second taker is too late.
  const late = lease.claimToken("STALE", { ttlMs: 200, pid: 3333 });
  assert.equal(late.ok, false);
  assert.equal(late.reason, "live");

  // The zombie owner (generation 0) cannot heartbeat itself back to life.
  const zombie = lease.heartbeat("STALE", { generation: 0 });
  assert.equal(zombie.ok, false);
  assert.equal(zombie.reason, "fenced");
  assert.equal(zombie.generation, 1);

  // A claimant that is itself behind is fenced at claim time too.
  const behind = lease.claimToken("STALE", { ttlMs: 200, pid: 4444, generation: 0 });
  assert.equal(behind.ok, false);
  assert.equal(behind.reason, "fenced");
});

test("claim: a dead pid is taken over inside the ttl when pidCheck is on", async (t) => {
  const dir = sandbox(t);
  // A real child claims with a long ttl, then exits without releasing (a crash).
  const child = await runChild({ dir, token: "GONE", ttlMs: 60_000 });
  assert.equal(child.ok, true);
  assert.equal(child.generation, 0);

  const lease = createLease({ dir });
  // TTL alone still says live: the process died a moment ago.
  const ttlOnly = lease.claimToken("GONE", { ttlMs: 60_000 });
  assert.equal(ttlOnly.ok, false);
  assert.equal(ttlOnly.reason, "live");

  // "process gone" is a real staleness signal, so an explicit pid check claims it.
  const won = lease.claimToken("GONE", { ttlMs: 60_000, pidCheck: true });
  assert.equal(won.ok, true, JSON.stringify(won));
  assert.equal(won.generation, 1);
  assert.equal(won.previousPid, child.pid);

  // The dead process's generation is fenced after the takeover.
  const zombie = lease.heartbeat("GONE", { generation: 0 });
  assert.equal(zombie.ok, false);
  assert.equal(zombie.reason, "fenced");
});

// ---------------------------------------------------------------- 4. two tokens, no global lock

test("claim: two different tokens are claimed and run concurrently", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const lease = createLease({ dir });

  // Two real processes claim A and B at the same time: a per-token lock must not serialize them.
  const [a, b] = await Promise.all([
    runChild({ dir, token: "A", ttlMs: 30_000, barrierId: "ab", peers: 2 }),
    runChild({ dir, token: "B", ttlMs: 30_000, barrierId: "ab", peers: 2 }),
  ]);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(a.generation, 0);
  assert.equal(b.generation, 0);
  assert.deepEqual([...lease.listLive(30_000)].sort(), ["A", "B"], "both tokens are live at once");

  // Both supervisors run: each schedules only its own run.
  const A = createLeasedSupervisor({ dir, token: "A", journal, limits: { global_limit: 1 }, ttlMs: 30_000, lease, generation: 0 });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  const B = createLeasedSupervisor({ dir, token: "B", journal, limits: { global_limit: 5 }, ttlMs: 30_000, lease, generation: 0 });
  await B.recover(journal.loadAll());
  const runB = await planAndStart(B, [T("x"), T("y")]);

  assert.notEqual(runA, runB);
  await A.tick();
  await B.tick();
  assert.equal(promptsForRun(A, runA).length, 1, "A did not drive its own run");
  assert.equal(promptsForRun(A, runB).length, 0, "A drove B's run");
  assert.equal(promptsForRun(B, runB).length, 2, "B did not drive its own run");
  assert.equal(promptsForRun(B, runA).length, 0, "B drove A's run");
  assert.deepEqual(stateOf(B, runA), ["active", "queued"], "B changed A's run");
  A.shutdown();
  B.shutdown();
});

// ---------------------------------------------------------------- 5. clean release + restart

test("claim: a clean release lets the same token be reclaimed (generation+1) and resume its run", async (t) => {
  const dir = sandbox(t);
  const journal = createMemoryJournal();
  const lease = createLease({ dir });

  const claim1 = lease.claimToken("T", { ttlMs: 10_000 });
  assert.equal(claim1.ok, true);
  assert.equal(claim1.generation, 0);

  const A = createLeasedSupervisor({ dir, token: "T", journal, limits: { global_limit: 1 }, lease, generation: claim1.generation });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.equal(runA, "run_T_1");
  assert.equal(A.runtime.sessions.length, 1);
  assert.equal(lease.read("T").generation, 0);

  // The TUI persists the token: that is what a restart loads. It is not a default shared token.
  assert.equal(lease.persistToken("T"), "T");

  // Clean exit.
  const released = lease.releaseToken("T", { generation: 0 });
  assert.equal(released.ok, true);
  assert.equal(released.released, true);
  assert.equal(lease.isLive("T", 10_000), false);
  assert.deepEqual([...lease.listLive(10_000)], []);
  assert.equal(lease.heartbeat("T", { generation: 0 }).ok, false, "a released generation cannot heartbeat");

  // Restart: load the persisted token, claim again. The generation continues.
  const token = lease.loadToken();
  assert.equal(token, "T");
  const claim2 = lease.claimToken(token, { ttlMs: 10_000 });
  assert.equal(claim2.ok, true, JSON.stringify(claim2));
  assert.equal(claim2.generation, 1, "a restart after a clean release is a new generation, not a fresh 0");
  assert.equal(claim2.previousGeneration, 0);
  assert.equal(lease.isLive("T", 10_000), true);

  // The old process is fenced.
  assert.equal(lease.heartbeat("T", { generation: 0 }).reason, "fenced");

  // The restarted supervisor reclaims its own run and continues the counter.
  const A2 = createLeasedSupervisor({ dir, token, journal, limits: { global_limit: 1 }, lease, generation: claim2.generation });
  await A2.recover(journal.loadAll());
  assert.equal(A2.core.snapshot(runA)?.tasks.length, 3, "A2 did not reclaim its own run");
  assert.equal(taskOf(A2, runA, "a").attemptState, "interrupted");
  await A2.tick();
  assert.equal(A2.runtime.sessions.length, 1, "A2 did not resume its own queued work");
  const runA2 = await planAndStart(A2, [T("x"), T("y")]);
  assert.equal(runA2, "run_T_2", "the run counter did not continue under the same token");
  A2.shutdown();
});

// ---------------------------------------------------------------- 6. lock behaviour

test("claim: a held per-token lock refuses with 'claimed' and gates only that token", async (t) => {
  const dir = sandbox(t);
  const clk = manualClock();
  const lease = createLease({ dir, now: clk.now });
  lease.claimToken("L", { ttlMs: 100 });
  clk.advance(101);

  mkdirSync(lease.claimsDir, { recursive: true });
  const lock = join(lease.claimsDir, `${safeName("L")}.claim`);
  closeSync(openSync(lock, "wx"));

  const blocked = lease.claimToken("L", { ttlMs: 100, lockStaleMs: 86_400_000 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "claimed");

  // Another token is not gated by L's lock (no global lock).
  const other = lease.claimToken("M", { ttlMs: 100 });
  assert.equal(other.ok, true);
  assert.equal(other.generation, 0);

  rmSync(lock);
  const won = lease.claimToken("L", { ttlMs: 100 });
  assert.equal(won.ok, true);
  assert.equal(won.generation, 1);
});

test("claim: a takeover lock left by a crashed claimer is reclaimed after lockStaleMs", async (t) => {
  const dir = sandbox(t);
  const lease = createLease({ dir }); // real clock, real fs
  lease.claimToken("X", { ttlMs: 50 });
  await sleep(80); // heartbeat is now stale

  mkdirSync(lease.claimsDir, { recursive: true });
  const lock = join(lease.claimsDir, `${safeName("X")}.claim`);
  writeFileSync(lock, JSON.stringify({ at: Date.now() - 60_000 }), "utf8");

  const won = lease.claimToken("X", { ttlMs: 50, lockStaleMs: 1_000 });
  assert.equal(won.ok, true, JSON.stringify(won));
  assert.equal(won.generation, 1);
  assert.equal(lease.isLive("X", 1_000), true);
});
