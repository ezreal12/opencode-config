// Parallel-Sisyphus - immutable verification snapshots + optimistic (CAS) file writes.
//
// Why this file exists: a verifier must be able to answer "did the thing I approved still hold?"
// AFTER other workers may have written to the same tree. Two primitives cover that:
//
//   1. createSnapshot() freezes a declared set of files (source + test) into a content-addressed
//      directory and records their SHA-256. The id is derived from the manifest, so identical
//      content yields the identical id: re-taking a snapshot is idempotent, and a different
//      content set can never overwrite an older snapshot (it lands in a different directory).
//      The returned object is frozen - a snapshot is immutable by construction.
//
//   2. createWriteLease() gives ONE active writer per normalized absolute path, and every
//      write/remove is a compare-and-swap against a base hash. A stale base hash is refused with
//      the current hash, so the caller can rebase and retry instead of clobbering another writer.
//      Leases expire after a TTL so a crashed caller cannot wedge a path forever.
//
// Path portability: manifest keys are POSIX-style relative paths ("src/a.js"), so a snapshot
// taken on Windows verifies on Linux and vice versa. The lease identity key is the resolved
// absolute path, lower-cased on Windows (NTFS is case-insensitive) so "C:\A\x" and "c:\a\x"
// cannot hold two leases at once.
//
// Concurrency scope: the lease map is in-process. The base-hash CAS is still enforced against the
// real file at write time, so two processes that both guess the same base hash cannot silently
// clobber each other - the loser sees write_conflict. Mutual exclusion across processes is out of
// scope here (the journal/lease.mjs layer owns cross-process ownership).
//
// Node built-ins only. No new dependencies.

import nodeFs from "node:fs";
import nodePath from "node:path";
import crypto from "node:crypto";

// Directory segments that mark a path as a test artifact rather than source.
const TEST_SEGMENTS = new Set(["test", "tests", "__tests__", "spec", "specs"]);

/** Convert a native relative path to the portable POSIX form used as a manifest key. */
function toPosix(rel) {
  return String(rel).replace(/\\/g, "/");
}

/** Convert a POSIX manifest key back to a native path fragment. */
function fromPosix(rel) {
  return String(rel).split("/").join(nodePath.sep);
}

/**
 * Identity key for a path: absolute, resolved, and lower-cased on Windows.
 * Two spellings of the same file ("./a", "sub/../a", "A" vs "a") collapse to one key.
 * The result is also usable for I/O on Windows (case-insensitive FS); on POSIX it is just resolved.
 */
export function normalizePath(p) {
  if (typeof p !== "string" || p.trim() === "") throw new TypeError("normalizePath: path must be a non-empty string");
  let abs = nodePath.resolve(p);
  if (process.platform === "win32") {
    if (abs.startsWith("\\\\?\\")) abs = abs.slice(4); // drop the extended-length prefix before folding case
    abs = abs.toLowerCase();
  }
  return abs;
}

/** Classify a manifest path as "test" or "source" (used to label a detected tamper). */
export function classifyPath(relPath) {
  const p = toPosix(relPath);
  const segs = p.split("/");
  for (const seg of segs.slice(0, -1)) {
    if (TEST_SEGMENTS.has(seg.toLowerCase())) return "test";
  }
  const base = (segs[segs.length - 1] || "").toLowerCase();
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(base)) return "test";
  if (/^test_.*\.py$/.test(base) || /_test\.(py|rb|go)$/.test(base)) return "test";
  return "source";
}

/** SHA-256 hex of a file's bytes. Throws if the file is missing or unreadable. */
export function hashFile(filePath) {
  const buf = nodeFs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** SHA-256 hex of a file, or null when it does not exist / cannot be read. */
function tryHash(filePath) {
  try {
    return hashFile(filePath);
  } catch {
    return null;
  }
}

/** Write bytes to `file` via a temp file + rename in the same directory (atomic on POSIX and Windows). */
let tmpSeq = 0;
function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.${++tmpSeq}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = nodeFs.openSync(tmp, "w");
  try {
    nodeFs.writeFileSync(fd, content, "utf8");
    nodeFs.fsyncSync(fd);
  } finally {
    try {
      nodeFs.closeSync(fd);
    } catch {
      /* close after a write error */
    }
  }
  // Windows can refuse a rename over a file another process is momentarily reading (EPERM/EBUSY).
  let last;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      nodeFs.renameSync(tmp, file);
      return;
    } catch (e) {
      last = e;
      if (!["EPERM", "EBUSY", "EACCES"].includes(e?.code)) break;
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
      } catch {
        /* fall through to the retry */
      }
    }
  }
  try {
    nodeFs.rmSync(tmp, { force: true });
  } catch {
    /* best effort */
  }
  throw last;
}

/**
 * Freeze the declared files into snapshotRoot and record their hashes.
 *
 * Only `paths` are copied - nothing else from sourceRoot leaks into the snapshot.
 * The snapshot lands in <snapshotRoot>/<id>/<relPath>, where `id` is content-addressed,
 * so snapshots never collide and re-taking the same snapshot is idempotent.
 *
 * @param {object} opts
 * @param {string} opts.sourceRoot    root the declared paths are relative to
 * @param {string} opts.snapshotRoot  root the snapshot directory is created under
 * @param {string[]} opts.paths       declared files, relative to sourceRoot (POSIX or native separators)
 * @param {() => number} [opts.now]   wall clock in ms (injectable for deterministic tests)
 * @returns {{ id: string, sourceRoot: string, snapshotRoot: string, files: Record<string,string>, createdAt: string }}
 */
export function createSnapshot({ sourceRoot, snapshotRoot, paths, now = () => Date.now() } = {}) {
  if (!sourceRoot || typeof sourceRoot !== "string") throw new TypeError("createSnapshot: sourceRoot is required");
  if (!snapshotRoot || typeof snapshotRoot !== "string") throw new TypeError("createSnapshot: snapshotRoot is required");
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError("createSnapshot: paths must be a non-empty array");

  const srcRoot = nodePath.resolve(sourceRoot);
  const snapRoot = nodePath.resolve(snapshotRoot);

  // Normalize, de-duplicate (case-insensitively on Windows) and validate containment.
  const rels = [];
  const seen = new Set();
  for (const raw of paths) {
    if (typeof raw !== "string" || raw.trim() === "") {
      throw new TypeError("createSnapshot: each path must be a non-empty string");
    }
    const abs = nodePath.resolve(srcRoot, fromPosix(toPosix(raw)));
    const rel = toPosix(nodePath.relative(srcRoot, abs));
    if (rel === "" || rel === "." || rel.startsWith("../") || nodePath.isAbsolute(rel)) {
      throw new Error(`createSnapshot: path escapes sourceRoot: ${raw}`);
    }
    const key = process.platform === "win32" ? rel.toLowerCase() : rel;
    if (seen.has(key)) continue;
    seen.add(key);
    rels.push(rel);
  }
  rels.sort();

  // Hash the declared sources first: a missing declared file is a caller error, not a silent skip.
  const files = {};
  for (const rel of rels) {
    const abs = nodePath.join(srcRoot, fromPosix(rel));
    if (!nodeFs.existsSync(abs)) throw new Error(`createSnapshot: missing source file: ${rel}`);
    files[rel] = hashFile(abs);
  }

  // Content-addressed id: same manifest => same id => same directory.
  const manifest = rels.map((rel) => `${rel}\u0000${files[rel]}`).join("\n");
  const id = "snap_" + crypto.createHash("sha256").update(manifest).digest("hex").slice(0, 40);

  // Copy exactly the declared paths into <snapshotRoot>/<id>/...
  for (const rel of rels) {
    const dest = nodePath.join(snapRoot, id, fromPosix(rel));
    nodeFs.mkdirSync(nodePath.dirname(dest), { recursive: true });
    nodeFs.copyFileSync(nodePath.join(srcRoot, fromPosix(rel)), dest);
  }

  return Object.freeze({
    id,
    sourceRoot: srcRoot,
    snapshotRoot: snapRoot,
    files: Object.freeze({ ...files }),
    createdAt: new Date(now()).toISOString(),
  });
}

/**
 * Recompute hashes for both the snapshot copies and the live sources.
 *
 * `tampered` is the manifest path (POSIX form) of the first file that no longer matches, so a
 * caller can say exactly WHICH test or source file changed. `tamperedKind` labels it:
 *   "snapshot" - the frozen copy itself was altered (the snapshot is no longer trustworthy)
 *   "test"     - the live test file changed since the snapshot
 *   "source"   - the live source file changed since the snapshot
 *
 * @param {object} snapshot                 the object returned by createSnapshot
 * @param {object} opts
 * @param {string} [opts.snapshotRoot]      root passed to createSnapshot (defaults to snapshot.snapshotRoot)
 * @returns {{ ok: boolean, tampered: string|null, tamperedKind: string|null,
 *             hashes: Record<string,string|null>, snapshotHashes: Record<string,string|null>,
 *             changed: {path: string, kind: string}[] }}
 */
export function verifySnapshot(snapshot, { snapshotRoot } = {}) {
  if (!snapshot || typeof snapshot !== "object" || !snapshot.files || typeof snapshot.files !== "object") {
    throw new TypeError("verifySnapshot: a snapshot object with a files map is required");
  }
  const snapRoot = snapshotRoot ?? snapshot.snapshotRoot;
  if (!snapRoot) throw new TypeError("verifySnapshot: snapshotRoot is required");
  if (!snapshot.sourceRoot) {
    throw new TypeError("verifySnapshot: snapshot.sourceRoot is missing; cannot detect source changes");
  }
  const snapDir = nodePath.resolve(snapRoot);
  const srcRoot = nodePath.resolve(snapshot.sourceRoot);

  const rels = Object.keys(snapshot.files).sort();
  const hashes = {};
  const snapshotHashes = {};
  const changed = [];
  let tampered = null;
  let tamperedKind = null;

  for (const rel of rels) {
    const expected = snapshot.files[rel];
    const copyHash = tryHash(nodePath.join(snapDir, snapshot.id ?? "", fromPosix(rel)));
    const srcHash = tryHash(nodePath.join(srcRoot, fromPosix(rel)));
    hashes[rel] = srcHash;
    snapshotHashes[rel] = copyHash;

    let kind = null;
    if (copyHash !== expected) kind = "snapshot";
    else if (srcHash !== expected) kind = classifyPath(rel);

    if (kind) {
      changed.push({ path: rel, kind });
      if (tampered === null) {
        tampered = rel;
        tamperedKind = kind;
      }
    }
  }

  return { ok: tampered === null, tampered, tamperedKind, hashes, snapshotHashes, changed };
}

/**
 * One active writer per normalized absolute path, with compare-and-swap writes and a TTL.
 *
 * acquire(path, baseHash)  grants a lease when the path is free and (if baseHash is given) the
 *                          current content still hashes to baseHash.
 * write(path, baseHash, content)  CAS: only writes when the file still hashes to baseHash.
 * remove(path, baseHash)   same CAS rule for deletion.
 *
 * A stale baseHash returns { ok:false, error:"write_conflict", currentHash } - retry with
 * `currentHash` (the rebase) and the operation succeeds. A lease expires ttlMs after its last
 * activity, releasing the path for the next writer.
 *
 * @param {object} opts
 * @param {number} [opts.ttlMs]     lease lifetime in ms after the last activity (default 30000)
 * @param {() => number} [opts.now] wall clock in ms (injectable for deterministic tests)
 */
export function createWriteLease({ ttlMs = 30000, now = () => Date.now() } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError("createWriteLease: ttlMs must be a positive number");

  /** @type {Map<string, {leaseId: string, realPath: string, expiresAt: number}>} */
  const active = new Map();
  let counter = 0;
  const mkId = () => `lease_${(++counter).toString(36)}_${crypto.randomBytes(6).toString("hex")}`;

  const sweep = () => {
    const t = now();
    for (const [key, entry] of active) {
      if (entry.expiresAt <= t) active.delete(key);
    }
  };

  const live = (key) => {
    sweep();
    return active.get(key) || null;
  };

  function acquire(p, baseHash) {
    const key = normalizePath(p);
    const realPath = nodePath.resolve(p);
    const currentHash = tryHash(realPath);
    if (live(key)) return { ok: false, error: "write_conflict", currentHash };
    if (baseHash !== undefined && baseHash !== null && baseHash !== currentHash) {
      return { ok: false, error: "write_conflict", currentHash };
    }
    const leaseId = mkId();
    active.set(key, { leaseId, realPath, expiresAt: now() + ttlMs });
    return { ok: true, leaseId };
  }

  function release(leaseId) {
    sweep();
    for (const [key, entry] of active) {
      if (entry.leaseId === leaseId) {
        active.delete(key);
        return { ok: true, released: true };
      }
    }
    return { ok: false, error: "unknown_lease" };
  }

  /** Resolve a path to its live lease entry (or null), without granting anything. */
  function holder(p) {
    const realPath = nodePath.resolve(p);
    return { realPath, entry: live(normalizePath(p)) };
  }

  function write(p, baseHash, content) {
    const { realPath, entry } = holder(p);
    const currentHash = tryHash(realPath);
    if (!entry) return { ok: false, error: "no_lease", currentHash };
    if (baseHash !== currentHash) return { ok: false, error: "write_conflict", currentHash };
    nodeFs.mkdirSync(nodePath.dirname(realPath), { recursive: true });
    writeAtomic(realPath, content);
    entry.expiresAt = now() + ttlMs; // activity refreshes the lease
    return { ok: true, hash: hashFile(realPath) };
  }

  function remove(p, baseHash) {
    const { realPath, entry } = holder(p);
    const currentHash = tryHash(realPath);
    if (!entry) return { ok: false, error: "no_lease", currentHash };
    if (baseHash !== currentHash) return { ok: false, error: "write_conflict", currentHash };
    let deleted = false;
    if (currentHash !== null) {
      nodeFs.rmSync(realPath, { force: true });
      deleted = true;
    }
    entry.expiresAt = now() + ttlMs;
    return { ok: true, deleted };
  }

  return { acquire, release, write, remove };
}
