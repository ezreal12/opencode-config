// verify-store: immutable verification snapshots + optimistic (CAS) write leases.
// Each test builds its own temp tree, so the suite is order-independent and leaves nothing behind.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  hashFile,
  createSnapshot,
  verifySnapshot,
  createWriteLease,
  normalizePath,
  classifyPath,
} from "../verify-store.mjs";

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

// ---------------------------------------------------------------------------------------------
// snapshots
// ---------------------------------------------------------------------------------------------

test("clean snapshot: declared files are copied, hashed, and verify ok", () => {
  const root = tmp("ps-vs-clean-");
  try {
    const sourceRoot = path.join(root, "src-tree");
    const snapshotRoot = path.join(root, "snaps");
    put(path.join(sourceRoot, "src", "a.js"), "export const a = 1;\n");
    put(path.join(sourceRoot, "test", "b.test.mjs"), "test('b', () => {});\n");
    put(path.join(sourceRoot, "src", "undeclared.js"), "should never be copied\n");

    const snap = createSnapshot({
      sourceRoot,
      snapshotRoot,
      paths: ["src/a.js", "test/b.test.mjs"],
      now: () => 1_700_000_000_000,
    });

    // manifest: exactly the declared paths, with their real hashes
    assert.deepEqual(Object.keys(snap.files).sort(), ["src/a.js", "test/b.test.mjs"]);
    assert.equal(snap.files["src/a.js"], sha("export const a = 1;\n"));
    assert.equal(snap.files["test/b.test.mjs"], sha("test('b', () => {});\n"));
    assert.equal(snap.createdAt, new Date(1_700_000_000_000).toISOString());

    // the snapshot holds only the declared files, at <snapshotRoot>/<id>/...
    const snapDir = path.join(snapshotRoot, snap.id);
    assert.equal(fs.readFileSync(path.join(snapDir, "src", "a.js"), "utf8"), "export const a = 1;\n");
    assert.equal(fs.readFileSync(path.join(snapDir, "test", "b.test.mjs"), "utf8"), "test('b', () => {});\n");
    assert.equal(fs.existsSync(path.join(snapDir, "src", "undeclared.js")), false, "undeclared file must not be copied");

    const result = verifySnapshot(snap, { snapshotRoot });
    assert.equal(result.ok, true);
    assert.equal(result.tampered, null);
    assert.equal(result.tamperedKind, null);
    assert.deepEqual(result.changed, []);
    assert.equal(result.hashes["src/a.js"], snap.files["src/a.js"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot id is content-addressed: same content => same id, and the object is frozen", () => {
  const root = tmp("ps-vs-id-");
  try {
    const sourceRoot = path.join(root, "src");
    const snapshotRoot = path.join(root, "snaps");
    put(path.join(sourceRoot, "a.txt"), "one");
    put(path.join(sourceRoot, "b.txt"), "two");

    const s1 = createSnapshot({ sourceRoot, snapshotRoot, paths: ["a.txt", "b.txt"] });
    const s2 = createSnapshot({ sourceRoot, snapshotRoot, paths: ["b.txt", "a.txt"] }); // order must not matter
    assert.equal(s1.id, s2.id);
    assert.equal(s1.id.startsWith("snap_"), true);
    assert.equal(Object.isFrozen(s1), true);
    assert.equal(Object.isFrozen(s1.files), true);

    // a different content set lands in a different directory and leaves the first snapshot intact
    put(path.join(sourceRoot, "b.txt"), "two-changed");
    const s3 = createSnapshot({ sourceRoot, snapshotRoot, paths: ["a.txt", "b.txt"] });
    assert.notEqual(s3.id, s1.id);
    assert.equal(fs.readFileSync(path.join(snapshotRoot, s1.id, "b.txt"), "utf8"), "two");
    assert.equal(fs.readFileSync(path.join(snapshotRoot, s3.id, "b.txt"), "utf8"), "two-changed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tampered test file detected: tampered names the test path and kind is 'test'", () => {
  const root = tmp("ps-vs-test-");
  try {
    const sourceRoot = path.join(root, "src");
    const snapshotRoot = path.join(root, "snaps");
    put(path.join(sourceRoot, "src", "a.js"), "src v1");
    put(path.join(sourceRoot, "test", "b.test.mjs"), "test v1");

    const snap = createSnapshot({ sourceRoot, snapshotRoot, paths: ["src/a.js", "test/b.test.mjs"] });

    put(path.join(sourceRoot, "test", "b.test.mjs"), "test v2 - weakened assertion");

    const result = verifySnapshot(snap, { snapshotRoot });
    assert.equal(result.ok, false);
    assert.equal(result.tampered, "test/b.test.mjs");
    assert.equal(result.tamperedKind, "test");
    assert.deepEqual(result.changed, [{ path: "test/b.test.mjs", kind: "test" }]);
    assert.equal(result.hashes["test/b.test.mjs"], sha("test v2 - weakened assertion"));
    assert.notEqual(result.hashes["test/b.test.mjs"], snap.files["test/b.test.mjs"]);
    // the untouched source file still matches
    assert.equal(result.hashes["src/a.js"], snap.files["src/a.js"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("tampered source detected: tampered names the source path and kind is 'source'", () => {
  const root = tmp("ps-vs-source-");
  try {
    const sourceRoot = path.join(root, "src");
    const snapshotRoot = path.join(root, "snaps");
    put(path.join(sourceRoot, "src", "a.js"), "src v1");
    put(path.join(sourceRoot, "test", "b.test.mjs"), "test v1");

    const snap = createSnapshot({ sourceRoot, snapshotRoot, paths: ["src/a.js", "test/b.test.mjs"] });
    put(path.join(sourceRoot, "src", "a.js"), "src v2");

    const result = verifySnapshot(snap, { snapshotRoot });
    assert.equal(result.ok, false);
    assert.equal(result.tampered, "src/a.js");
    assert.equal(result.tamperedKind, "source");
    assert.equal(result.hashes["src/a.js"], sha("src v2"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a tampered snapshot copy is reported with kind 'snapshot' (the frozen copy itself changed)", () => {
  const root = tmp("ps-vs-copy-");
  try {
    const sourceRoot = path.join(root, "src");
    const snapshotRoot = path.join(root, "snaps");
    put(path.join(sourceRoot, "src", "a.js"), "src v1");
    const snap = createSnapshot({ sourceRoot, snapshotRoot, paths: ["src/a.js"] });

    put(path.join(snapshotRoot, snap.id, "src", "a.js"), "tampered copy");

    const result = verifySnapshot(snap, { snapshotRoot });
    assert.equal(result.ok, false);
    assert.equal(result.tampered, "src/a.js");
    assert.equal(result.tamperedKind, "snapshot");
    assert.notEqual(result.snapshotHashes["src/a.js"], snap.files["src/a.js"]);
    assert.equal(result.hashes["src/a.js"], snap.files["src/a.js"], "live source is unchanged");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a deleted source file is detected (hash becomes null)", () => {
  const root = tmp("ps-vs-missing-");
  try {
    const sourceRoot = path.join(root, "src");
    const snapshotRoot = path.join(root, "snaps");
    put(path.join(sourceRoot, "src", "a.js"), "src v1");
    const snap = createSnapshot({ sourceRoot, snapshotRoot, paths: ["src/a.js"] });
    fs.rmSync(path.join(sourceRoot, "src", "a.js"));

    const result = verifySnapshot(snap, { snapshotRoot });
    assert.equal(result.ok, false);
    assert.equal(result.tampered, "src/a.js");
    assert.equal(result.hashes["src/a.js"], null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// write leases
// ---------------------------------------------------------------------------------------------

test("stale write conflict: a wrong base hash is refused with the current hash, file untouched", () => {
  const root = tmp("ps-vs-stale-");
  try {
    const file = path.join(root, "f.txt");
    put(file, "one");
    const h1 = hashFile(file);

    const lease = createWriteLease({ ttlMs: 60_000 });
    const got = lease.acquire(file, h1);
    assert.equal(got.ok, true);
    assert.equal(typeof got.leaseId, "string");

    // exactly one active writer per path
    const second = lease.acquire(file, h1);
    assert.equal(second.ok, false);
    assert.equal(second.error, "write_conflict");
    assert.equal(second.currentHash, h1);

    // stale base hash => conflict, carrying the real current hash
    const w = lease.write(file, sha("not the current content"), "two");
    assert.equal(w.ok, false);
    assert.equal(w.error, "write_conflict");
    assert.equal(w.currentHash, h1);
    assert.equal(fs.readFileSync(file, "utf8"), "one", "a refused write must not touch the file");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rebased write success: retrying with the returned current hash writes and yields the new hash", () => {
  const root = tmp("ps-vs-rebase-");
  try {
    const file = path.join(root, "f.txt");
    put(file, "one");
    const h1 = hashFile(file);

    const lease = createWriteLease({ ttlMs: 60_000 });
    lease.acquire(file, h1);

    const conflict = lease.write(file, sha("stale"), "two");
    assert.equal(conflict.error, "write_conflict");

    const rebased = lease.write(file, conflict.currentHash, "two");
    assert.equal(rebased.ok, true);
    assert.equal(rebased.hash, sha("two"));
    assert.equal(rebased.hash, hashFile(file));
    assert.equal(fs.readFileSync(file, "utf8"), "two");

    // reapplying with the now-current hash succeeds again (idempotent rebase)
    const again = lease.write(file, rebased.hash, "two");
    assert.equal(again.ok, true);
    assert.equal(again.hash, sha("two"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stale delete conflict: removal uses the same base-hash rule; the rebased delete succeeds", () => {
  const root = tmp("ps-vs-delete-");
  try {
    const file = path.join(root, "f.txt");
    put(file, "keep");
    const h = hashFile(file);

    const lease = createWriteLease({ ttlMs: 60_000 });
    lease.acquire(file, h);

    const stale = lease.remove(file, sha("wrong"));
    assert.equal(stale.ok, false);
    assert.equal(stale.error, "write_conflict");
    assert.equal(stale.currentHash, h);
    assert.equal(fs.existsSync(file), true, "a refused delete must not remove the file");

    const ok = lease.remove(file, stale.currentHash);
    assert.equal(ok.ok, true);
    assert.equal(ok.deleted, true);
    assert.equal(fs.existsSync(file), false);

    // deleting an already-absent file with a null base hash is a no-op success
    const again = lease.remove(file, null);
    assert.equal(again.ok, true);
    assert.equal(again.deleted, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lease TTL expiry releases the path for the next writer", () => {
  const root = tmp("ps-vs-ttl-");
  try {
    const file = path.join(root, "f.txt");
    put(file, "x");
    const h = hashFile(file);

    let clock = 1_000;
    const lease = createWriteLease({ ttlMs: 500, now: () => clock });

    assert.equal(lease.acquire(file, h).ok, true);

    clock = 1_499; // still inside the TTL window
    assert.equal(lease.acquire(file, h).ok, false, "live lease must still exclude a second writer");

    clock = 1_501; // past the TTL: the lease is gone
    const expiredWrite = lease.write(file, h, "y");
    assert.equal(expiredWrite.error, "no_lease", "an expired lease can no longer write");

    const reacquired = lease.acquire(file, h);
    assert.equal(reacquired.ok, true, "the expired lease released the path");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("release() frees the path immediately; an unknown lease id is reported", () => {
  const root = tmp("ps-vs-release-");
  try {
    const file = path.join(root, "f.txt");
    put(file, "x");
    const h = hashFile(file);
    const lease = createWriteLease({ ttlMs: 60_000 });

    const got = lease.acquire(file, h);
    assert.equal(lease.release(got.leaseId).ok, true);
    assert.equal(lease.acquire(file, h).ok, true, "released path can be re-acquired");
    assert.equal(lease.release("lease_nope").ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("one active writer per NORMALIZED path: different spellings of the same file collide", () => {
  const root = tmp("ps-vs-norm-");
  try {
    const file = path.join(root, "n.txt");
    put(file, "z");
    const h = hashFile(file);

    // "dir/./n.txt" and "dir/x/../n.txt" resolve to the same absolute path as "dir/n.txt"
    const dotted = root + path.sep + "." + path.sep + "n.txt";
    const roundabout = root + path.sep + "x" + path.sep + ".." + path.sep + "n.txt";
    assert.equal(normalizePath(dotted), normalizePath(file));
    assert.equal(normalizePath(roundabout), normalizePath(file));

    const lease = createWriteLease({ ttlMs: 60_000 });
    assert.equal(lease.acquire(file, h).ok, true);
    const clash = lease.acquire(dotted, h);
    assert.equal(clash.ok, false, "a second spelling must not get a second lease");
    assert.equal(clash.error, "write_conflict");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Windows paths are case-insensitive for lease identity", { skip: process.platform !== "win32" ? "Windows only" : false }, () => {
  const root = tmp("ps-vs-case-");
  try {
    const file = path.join(root, "Case.txt");
    put(file, "z");
    const h = hashFile(file);

    const upper = file.toUpperCase();
    assert.equal(normalizePath(upper), normalizePath(file));

    const lease = createWriteLease({ ttlMs: 60_000 });
    assert.equal(lease.acquire(file, h).ok, true);
    assert.equal(lease.acquire(upper, h).ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("classifyPath labels test artifacts vs source", () => {
  assert.equal(classifyPath("src/a.js"), "source");
  assert.equal(classifyPath("test/b.test.mjs"), "test");
  assert.equal(classifyPath("tests/x.js"), "test");
  assert.equal(classifyPath("pkg/__tests__/x.ts"), "test");
  assert.equal(classifyPath("src/a.spec.ts"), "test");
  assert.equal(classifyPath("py/test_mod.py"), "test");
  assert.equal(classifyPath("go/mod_test.go"), "test");
});
