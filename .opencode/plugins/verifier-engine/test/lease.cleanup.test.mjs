// VS lease: live persisted token observer, fresh-token promotion, tombstone cleanup.
// Run: node --test .opencode/plugins/verifier-engine/test/lease.cleanup.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createLease,
  safeName,
  observePersisted,
  claimFreshToken,
  cleanupTombstones,
} from "../lease.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vs-lease-"));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  return dir;
}

function snapshot(dir) {
  const entries = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(dir, full).replace(/\\/g, "/");
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        entries.push({ rel, type: "dir" });
        walk(full);
      } else {
        entries.push({ rel, type: "file", content: fs.readFileSync(full, "utf8"), size: st.size });
      }
    }
  };
  walk(dir);
  return entries;
}

function writeFileAged(file, content, mtimeMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  const when = new Date(mtimeMs);
  fs.utimesSync(file, when, when);
}

test("claimToken / heartbeat / releaseToken keep the generation fence", (t) => {
  const dir = tempDir(t);
  let clock = 1_000_000;
  const lease = createLease({ dir, now: () => clock, pid: 1001 });

  const first = lease.claimToken("tok-fence", { ttlMs: 1_000 });
  assert.equal(first.ok, true);
  assert.equal(first.generation, 0);
  assert.equal(first.tookOver, false);
  assert.equal(lease.isLive("tok-fence", 1_000), true);

  clock += 500;
  const beat = lease.heartbeat("tok-fence", { generation: 0 });
  assert.equal(beat.ok, true);
  assert.equal(beat.generation, 0);

  const released = lease.releaseToken("tok-fence", { generation: 0 });
  assert.equal(released.ok, true);
  assert.equal(released.released, true);
  assert.equal(released.generation, 0);
  const tomb = lease.read("tok-fence");
  assert.equal(tomb.released, true);
  assert.equal(lease.heartbeat("tok-fence", { generation: 0 }).reason, "released");

  // Releasing left a tombstone, so the next claim is generation+1 and the old owner is fenced.
  const retaken = lease.claimToken("tok-fence", { ttlMs: 1_000 });
  assert.equal(retaken.ok, true);
  assert.equal(retaken.generation, 1);
  assert.equal(retaken.tookOver, true);
  assert.equal(retaken.previousGeneration, 0);
  assert.equal(lease.heartbeat("tok-fence", { generation: 0 }).reason, "fenced");
  assert.equal(lease.heartbeat("tok-fence", { generation: 1 }).ok, true);
});

test("observer returns for a live persisted token without writing anything", (t) => {
  const dir = tempDir(t);
  let clock = 5_000_000;
  const lease = createLease({ dir, now: () => clock, pid: 2002 });

  lease.persistToken("persisted-live");
  assert.equal(lease.claimToken("persisted-live", { ttlMs: 10_000 }).ok, true);

  const before = snapshot(dir);
  const observed = lease.observePersisted({ ttlMs: 10_000 });
  assert.equal(observed.ok, true);
  assert.equal(observed.observer, true);
  assert.equal(observed.role, "observer");
  assert.equal(observed.token, "persisted-live");
  assert.equal(observed.generation, 0);
  assert.deepEqual(snapshot(dir), before, "observer must not change any lease file");

  // Module-level alias behaves identically and remains read-only.
  const viaModule = observePersisted(dir, { now: () => clock, ttlMs: 10_000 });
  assert.equal(viaModule.ok, true);
  assert.equal(viaModule.observer, true);
  assert.equal(viaModule.token, "persisted-live");
  assert.deepEqual(snapshot(dir), before, "module observer must not change any lease file");

  // Expired heartbeat: not an observer, still no writes.
  clock += 20_000;
  const beforeStale = snapshot(dir);
  const stale = lease.observePersisted({ ttlMs: 10_000 });
  assert.equal(stale.ok, false);
  assert.equal(stale.observer, false);
  assert.equal(stale.reason, "stale");
  assert.deepEqual(snapshot(dir), beforeStale);

  // No persisted token: not an observer and no directory/token is created.
  const emptyDir = tempDir(t);
  const emptyLease = createLease({ dir: emptyDir, now: () => clock, pid: 2003 });
  const none = emptyLease.observePersisted({ ttlMs: 10_000 });
  assert.equal(none.ok, false);
  assert.equal(none.observer, false);
  assert.equal(none.reason, "no_persisted_token");
  assert.equal(fs.existsSync(emptyDir + path.sep + "_instances"), false);
  assert.equal(fs.existsSync(emptyDir + path.sep + "_instance-token"), false);

  // Released persisted token is a tombstone, not a live observer target.
  const releasedDir = tempDir(t);
  const releasedLease = createLease({ dir: releasedDir, now: () => clock, pid: 2004 });
  releasedLease.persistToken("persisted-released");
  releasedLease.claimToken("persisted-released", { ttlMs: 10_000 });
  releasedLease.releaseToken("persisted-released", { generation: 0 });
  const releasedObs = releasedLease.observePersisted({ ttlMs: 10_000 });
  assert.equal(releasedObs.ok, false);
  assert.equal(releasedObs.reason, "released");
});

test("claimFreshToken promotes without stealing the live persisted owner", (t) => {
  const dir = tempDir(t);
  const clock = 7_000_000;
  const lease = createLease({ dir, now: () => clock, pid: 3003 });

  // No persisted token: fresh claim persists the token.
  const first = lease.claimFreshToken({ ttlMs: 10_000 });
  assert.equal(first.ok, true);
  assert.match(first.token, /^inst_[0-9a-f]{20}$/);
  assert.equal(first.generation, 0);
  assert.equal(first.persisted, true);
  assert.equal(lease.loadToken(), first.token);
  assert.equal(lease.isLive(first.token, 10_000), true);
  assert.equal(lease.heartbeat(first.token, { generation: 0 }).ok, true);

  // Persisted owner is live: promotion gets a distinct token and leaves the token file untouched.
  const tokenFile = path.join(dir, "_instance-token");
  const tokenFileBefore = fs.readFileSync(tokenFile, "utf8");
  const second = lease.claimFreshToken({ ttlMs: 10_000 });
  assert.equal(second.ok, true);
  assert.notEqual(second.token, first.token);
  assert.equal(second.generation, 0);
  assert.equal(second.persisted, false);
  assert.equal(fs.readFileSync(tokenFile, "utf8"), tokenFileBefore);
  assert.equal(lease.loadToken(), first.token);
  assert.equal(lease.heartbeat(first.token, { generation: 0 }).ok, true);
  assert.equal(lease.isLive(second.token, 10_000), true);

  // Module-level dir-first and object-first wrappers.
  const third = claimFreshToken(dir, { now: () => clock, pid: 3004, ttlMs: 10_000 });
  assert.equal(third.ok, true);
  assert.notEqual(third.token, second.token);
  assert.equal(third.persisted, false);
  const fourth = claimFreshToken({ dir, now: () => clock, pid: 3005, ttlMs: 10_000, persist: true });
  assert.equal(fourth.ok, true);
  assert.equal(fourth.persisted, true);
  assert.equal(lease.loadToken(), fourth.token);
});

test("cleanupTombstones keeps newest released tombstone per token, preserves live records, clears stale claims/tmp", (t) => {
  const dir = tempDir(t);
  const nowMs = Date.now();
  const lease = createLease({ dir, now: () => nowMs, pid: 4004 });

  // A live record and a non-released (stale but active-format) record must both survive.
  assert.equal(lease.claimToken("live-token", { ttlMs: 60_000 }).ok, true);
  const liveFile = lease.fileOf("live-token");
  const liveBefore = fs.readFileSync(liveFile, "utf8");
  fs.mkdirSync(lease.instancesDir, { recursive: true });
  const activeStaleFile = path.join(lease.instancesDir, `${safeName("stale-active")}.json`);
  fs.writeFileSync(activeStaleFile, JSON.stringify({
    token: "stale-active", pid: 9, startedAt: 1, heartbeatAt: 2, generation: 4,
  }) + "\n");

  // Normal released tombstone.
  assert.equal(lease.claimToken("released-token", { ttlMs: 60_000 }).ok, true);
  assert.equal(lease.releaseToken("released-token", { generation: 0 }).released, true);
  const releasedFile = lease.fileOf("released-token");

  // Duplicate released tombstones for one token: newest releasedAt (middle file) must win.
  const dupToken = "dup-token";
  const dupOld = path.join(lease.instancesDir, `${safeName(dupToken)}.old.json`);
  const dupNewest = path.join(lease.instancesDir, `${safeName(dupToken)}.mid.json`);
  const dupMiddle = path.join(lease.instancesDir, `${safeName(dupToken)}.json`);
  const tombBase = { token: dupToken, pid: 10, startedAt: 1, heartbeatAt: 2, released: true };
  fs.writeFileSync(dupOld, JSON.stringify({ ...tombBase, generation: 0, releasedAt: 1_000 }) + "\n");
  fs.writeFileSync(dupMiddle, JSON.stringify({ ...tombBase, generation: 5, releasedAt: 2_000 }) + "\n");
  fs.writeFileSync(dupNewest, JSON.stringify({ ...tombBase, generation: 2, releasedAt: 3_000 }) + "\n");

  // Stale and fresh claim markers, temp files under _instances/_claims, and token temp files.
  fs.mkdirSync(lease.claimsDir, { recursive: true });
  const oldClaim = path.join(lease.claimsDir, "old-token.claim");
  const freshClaim = path.join(lease.claimsDir, "fresh-token.claim");
  fs.writeFileSync(oldClaim, JSON.stringify({ token: "old-token", claimer: 1, at: nowMs - 5_000 }) + "\n");
  fs.writeFileSync(freshClaim, JSON.stringify({ token: "fresh-token", claimer: 2, at: nowMs - 100 }) + "\n");

  const oldInstTmp = path.join(lease.instancesDir, "x.json.1.1.abc.tmp");
  const freshInstTmp = path.join(lease.instancesDir, "y.json.1.2.def.tmp");
  writeFileAged(oldInstTmp, "old", nowMs - 5_000);
  writeFileAged(freshInstTmp, "fresh", nowMs - 100);
  const oldClaimTmp = path.join(lease.claimsDir, "c.claim.1.1.tmp");
  writeFileAged(oldClaimTmp, "old", nowMs - 5_000);
  const oldTokenTmp = path.join(dir, "_instance-token.1.1.abc.tmp");
  writeFileAged(oldTokenTmp, "old", nowMs - 5_000);

  const report = lease.cleanupTombstones({ staleMs: 1_000 });
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);

  // Live and active records preserved untouched; released tombstone kept.
  assert.equal(fs.readFileSync(liveFile, "utf8"), liveBefore);
  assert.equal(fs.existsSync(activeStaleFile), true);
  assert.equal(fs.existsSync(releasedFile), true);

  // Only the newest released tombstone for the duplicate token remains.
  assert.equal(fs.existsSync(dupNewest), true);
  assert.equal(fs.existsSync(dupOld), false);
  assert.equal(fs.existsSync(dupMiddle), false);
  assert.equal(report.removedTombstones.length, 2);
  assert.ok(report.keptTombstones.includes(dupNewest));
  assert.ok(report.keptTombstones.includes(releasedFile));

  // Old claim/tmp removed, fresh claim/tmp preserved.
  assert.equal(fs.existsSync(oldClaim), false);
  assert.equal(fs.existsSync(freshClaim), true);
  assert.equal(fs.existsSync(oldInstTmp), false);
  assert.equal(fs.existsSync(freshInstTmp), true);
  assert.equal(fs.existsSync(oldClaimTmp), false);
  assert.equal(fs.existsSync(oldTokenTmp), false);
  assert.ok(report.removedClaims.includes(oldClaim));
  assert.ok(report.removedTmp.includes(oldInstTmp));
  assert.ok(report.removedTmp.includes(oldClaimTmp));
  assert.ok(report.removedTmp.includes(oldTokenTmp));

  // Live owner can still heartbeat after cleanup.
  assert.equal(lease.heartbeat("live-token", { generation: 0 }).ok, true);

  // Module-level cleanup on a missing/empty directory is a no-op, not an error.
  const emptyDir = tempDir(t);
  const emptyReport = cleanupTombstones(emptyDir, { now: () => nowMs, staleMs: 1_000 });
  assert.equal(emptyReport.ok, true);
  assert.deepEqual(emptyReport.removedTombstones, []);
  assert.deepEqual(emptyReport.removedClaims, []);
  assert.deepEqual(emptyReport.removedTmp, []);
  const objectReport = cleanupTombstones({ dir: emptyDir, now: () => nowMs, staleMs: 1_000 });
  assert.equal(objectReport.ok, true);
});
