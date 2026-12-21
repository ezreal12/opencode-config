// Verifier-Engine - file-based instance lease (sandbox-only).
//
// A production lease for "which supervisor process is alive for this journal directory".
// It is deliberately small: one JSON file per instance token under <journalDir>/_instances,
// refreshed by a heartbeat, read with a TTL. No external dependency, no OS-specific API:
// atomicity comes from write-temp-then-rename inside the same directory.
//
// Layout
//   <dir>/_instances/<encoded(tok)>.json   { token, pid, startedAt, heartbeatAt, generation }
//   <dir>/_instances/_claims/<encoded(tok)>.claim   short-lived O_EXCL takeover marker
//   <dir>/_instance-token                  { token } - the token this workspace should reuse
//
// Why `generation`: after a stale lease is taken over the old process must not be able to
// heartbeat itself back to life. heartbeat() accepts the generation the caller registered
// with; a heartbeat whose generation is older than the file's is refused ("fenced").
//
// Why the claim marker: two supervisors can both see the same stale token at once. The
// marker is created with O_EXCL (writes fail if it exists), so exactly one wins; the winner
// writes a fresh lease before it removes the marker, so the loser re-reads a live lease and
// gives up whether it lost the marker race or the re-read race.
//
// Claim protocol (the exclusive issuance this file was missing)
// -----------------------------------------------------------------
// The lease file above is also the ownership record. Two TUIs can both LOAD the same persisted
// token, so loading must never be enough to run: each TUI must claim the token first.
//
//   claimToken(token, {pid, ttlMs})  -> exactly one {ok:true} across processes
//     * first issuance  : openSync(file, "wx") (O_CREAT|O_EXCL) - the OS picks one winner.
//     * stale takeover  : per-token O_EXCL lock, re-read under the lock, then temp+rename over
//                         the old record with generation+1. The old record is never unlinked,
//                         so the generation history survives and a zombie stays fenced.
//     * loser reasons   : "live" (fresh heartbeat), "claimed" (lost a race), "fenced"
//                         (the caller's own generation is behind the record).
//   releaseToken(token, {generation}) -> tombstone {released:true}; the generation is kept, so
//     the next claim is generation+1 and an older zombie still loses. A clean exit, not an unlink.
//   heartbeat(token, {generation}) -> refuses a released record and any generation mismatch
//     ("fenced"), so a zombie cannot heartbeat itself back to life.
//
// Residual races (documented, not hidden): a record deleted by the legacy remove()/crash loses
// its generation; a stale takeover lock is reclaimed after lockStaleMs, which is only safe while
// the takeover critical section is far shorter than that window; the pid check is advisory.

import nodeFs from "node:fs";
import nodePath from "node:path";
import nodeCrypto from "node:crypto";

const INSTANCES = "_instances";
const CLAIMS = "_claims";
const TOKEN_FILE = "_instance-token";
// Windows device names would open a console instead of a file (same rule as journal.mjs).
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Token -> safe single path segment. Everything outside [A-Za-z0-9_-] becomes %XX per UTF-8 byte. */
export function safeName(token) {
  const id = token === undefined || token === null || String(token) === "" ? "_" : String(token);
  let out = "";
  for (const byte of Buffer.from(id, "utf8")) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9_-]/.test(ch) && byte < 0x80 ? ch : "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  if (WINDOWS_RESERVED.test(out)) out = "%" + out.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0") + out.slice(1);
  return out;
}

const isRecord = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v) &&
  typeof v.token === "string" && Number.isFinite(v.heartbeatAt);

/** Best-effort liveness for the pid recorded in an ownership record (ESRCH => gone). */
function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === "EPERM"; // EPERM means the process exists but is not ours
  }
}

/**
 * @param {object} options
 * @param {string} options.dir      journal directory; leases live in <dir>/_instances
 * @param {() => number} [options.now]  wall clock in ms (injectable for deterministic tests)
 * @param {number} [options.pid]    process id recorded in the lease
 * @param {object} [options.fs]     node:fs compatible module (tests may pass the real one only)
 */
export function createLease({ dir, now = () => Date.now(), pid = process.pid, fs = nodeFs } = {}) {
  if (!dir) throw new TypeError("createLease: dir is required");
  const instancesDir = nodePath.join(dir, INSTANCES);
  const claimsDir = nodePath.join(instancesDir, CLAIMS);
  const tokenFile = nodePath.join(dir, TOKEN_FILE);
  let tmpCounter = 0;

  const ensure = () => fs.mkdirSync(instancesDir, { recursive: true });
  const fileOf = (token) => nodePath.join(instancesDir, `${safeName(token)}.json`);
  const claimOf = (token) => nodePath.join(claimsDir, `${safeName(token)}.claim`);

  /** Write JSON via temp file + rename in the same directory. Rename replaces an existing file on Windows and POSIX. */
  function writeAtomic(file, value) {
    const tmp = `${file}.${pid}.${++tmpCounter}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeFileSync(fd, JSON.stringify(value) + "\n", "utf8");
      fs.fsyncSync(fd);
    } finally {
      try { fs.closeSync(fd); } catch { /* close after a write error */ }
    }
    // Windows can refuse a rename over a file another process is momentarily reading/scanning
    // (EPERM/EBUSY). Retry briefly before treating the lease as lost; a false loss stops all work.
    let last;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmp, file);
        last = null;
        break;
      } catch (e) {
        last = e;
        if (!["EPERM", "EBUSY", "EACCES"].includes(e?.code)) break;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1)); } catch { /* fall through */ }
      }
    }
    if (last) {
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
      throw last;
    }
  }

  /** The lease record, or null when missing/corrupt. Never throws. */
  function read(token) {
    try {
      const rec = JSON.parse(fs.readFileSync(fileOf(token), "utf8"));
      return isRecord(rec) ? rec : null;
    } catch {
      return null;
    }
  }

  /**
   * Add/refresh this token's heartbeat. Returns the generation the caller must keep using.
   * A released token, or a heartbeat whose generation no longer matches the record, is refused
   * ("fenced") so a zombie from an older takeover cannot revive itself.
   */
  function heartbeat(token, { generation } = {}) {
    if (typeof token !== "string" || !token.trim()) return { ok: false, reason: "bad_token" };
    ensure();
    const cur = read(token);
    if (cur?.released) return { ok: false, reason: "released", generation: cur.generation };
    // A caller that knows its generation may not resurrect a record that is gone (legacy remove /
    // external deletion). Callers without a generation keep the historic create-on-first-heartbeat
    // behaviour that the lease API had before claims existed.
    if (!cur && generation !== undefined) return { ok: false, reason: "missing" };
    if (cur && generation !== undefined && cur.generation !== generation) {
      return { ok: false, reason: "fenced", generation: cur.generation };
    }
    const gen = generation ?? cur?.generation ?? 0;
    const t = now();
    writeAtomic(fileOf(token), {
      ...(cur ?? {}),
      token,
      pid,
      startedAt: Number.isFinite(cur?.startedAt) ? cur.startedAt : t,
      heartbeatAt: t,
      generation: gen,
    });
    return { ok: true, generation: gen };
  }

  /** A token is live when it is not released and its heartbeat is not older than ttlMs. */
  function isLive(token, ttlMs) {
    const rec = read(token);
    return !!rec && !rec.released && now() - rec.heartbeatAt <= ttlMs;
  }

  /** Every token whose heartbeat is fresh. Temp files (*.tmp) are ignored by the `.json` filter. */
  function listLive(ttlMs) {
    const out = new Set();
    let names;
    try {
      names = fs.readdirSync(instancesDir);
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
      return out;
    }
    const t = now();
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(nodePath.join(instancesDir, name), "utf8"));
      } catch {
        continue; // a torn file is a dead instance, not an error
      }
      if (isRecord(rec) && !rec.released && t - rec.heartbeatAt <= ttlMs) out.add(rec.token);
    }
    return out;
  }

  /**
   * Take over a stale token. Exactly one concurrent caller can win.
   * Returns { ok:true, generation, previousPid } or { ok:false, reason }.
   */
  function tryTakeover(staleToken, claimerToken, ttlMs) {
    ensure();
    if (isLive(staleToken, ttlMs)) return { ok: false, reason: "live" };
    fs.mkdirSync(claimsDir, { recursive: true });
    let fd;
    try {
      fd = fs.openSync(claimOf(staleToken), "wx"); // O_CREAT|O_EXCL: fails when the marker exists
    } catch (e) {
      if (e && e.code === "EEXIST") return { ok: false, reason: "claim_taken" };
      throw e;
    }
    try {
      try { fs.writeFileSync(fd, JSON.stringify({ token: staleToken, claimer: claimerToken, at: now() }) + "\n", "utf8"); } catch { /* marker content is advisory */ }
      try { fs.closeSync(fd); fd = undefined; } catch { /* ignore */ }
      // Re-read under the marker: the old owner may have heartbeated between our check and the claim.
      const cur = read(staleToken);
      if (cur && now() - cur.heartbeatAt <= ttlMs) return { ok: false, reason: "live_after_claim" };
      const generation = (cur?.generation ?? 0) + 1;
      const t = now();
      writeAtomic(fileOf(staleToken), {
        token: staleToken,
        pid,
        startedAt: t,
        heartbeatAt: t,
        generation,
        claimedBy: claimerToken,
      });
      return { ok: true, generation, previousPid: cur?.pid ?? null, previousGeneration: cur?.generation ?? null };
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      // The winner wrote a fresh lease before removing the marker; a loser that claims next
      // re-reads that fresh lease and aborts with "live_after_claim".
      try { fs.unlinkSync(claimOf(staleToken)); } catch { /* ignore */ }
    }
  }

  // ---------------------------------------------------------------- exclusive claim

  let nonceCounter = 0;
  function newNonce() {
    nonceCounter += 1;
    return `${pid}.${now().toString(36)}.${nonceCounter}.${Math.random().toString(36).slice(2, 10)}`;
  }

  /** Live for claim purposes: not released, heartbeat inside the ttl, and (opt-in) pid still there. */
  function isRecordLive(rec, ttlMs, pidCheck) {
    if (!rec || rec.released) return false;
    if (now() - rec.heartbeatAt > ttlMs) return false;
    if (pidCheck && Number.isFinite(rec.pid) && !isPidAlive(rec.pid)) return false;
    return true;
  }

  /** Reclaim a takeover lock left behind by a crashed claimer. Only once it is older than staleMs. */
  function reclaimStaleLock(token, staleMs) {
    const lock = claimOf(token);
    let at = NaN;
    try {
      const rec = JSON.parse(fs.readFileSync(lock, "utf8"));
      if (Number.isFinite(rec?.at)) at = rec.at;
    } catch { /* empty or torn lock: fall back to its mtime */ }
    if (!Number.isFinite(at)) {
      try { at = fs.statSync(lock).mtimeMs; } catch { return false; }
    }
    if (now() - at <= staleMs) return false;
    try { fs.unlinkSync(lock); return true; } catch { return false; }
  }

  /**
   * Publish a complete record with an atomic create. The temp file is fully written and fsynced
   * first, then hard-linked onto `file`: the link fails with EEXIST when anyone else already
   * won, and the record is never observable half-written. Filesystems without hard links fall
   * back to openSync(file, "wx") (the classic O_EXCL create).
   */
  function publishExclusive(file, value) {
    const tmp = `${file}.${pid}.${++tmpCounter}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    const body = JSON.stringify(value) + "\n";
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeFileSync(fd, body, "utf8");
      try { fs.fsyncSync(fd); } catch { /* fsync is best effort */ }
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try {
      try {
        fs.linkSync(tmp, file);
        return true;
      } catch (e) {
        if (e && e.code === "EEXIST") return false;
        // No hard links on this filesystem: fall back to the exclusive create.
        try {
          const wfd = fs.openSync(file, "wx");
          try { fs.writeFileSync(wfd, body, "utf8"); } finally { try { fs.closeSync(wfd); } catch { /* ignore */ } }
          return true;
        } catch (e2) {
          if (e2 && e2.code === "EEXIST") return false;
          throw e2;
        }
      }
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* already consumed */ }
    }
  }

  /**
   * Claim exclusive ownership of `token`. Exactly one concurrent caller wins.
   * Returns { ok:true, generation, tookOver } or { ok:false, reason }.
   *   reason "live"    - another owner is live (fresh heartbeat, or pid alive with pidCheck)
   *   reason "claimed" - lost the O_EXCL create race or the per-token takeover lock race
   *   reason "fenced"  - the record's generation is newer than the caller's `generation`
   */
  function claimToken(token, { pid: claimPid = pid, ttlMs = 10_000, generation, pidCheck = false, lockStaleMs } = {}) {
    if (typeof token !== "string" || !token.trim()) return { ok: false, reason: "bad_token" };
    ensure();
    fs.mkdirSync(claimsDir, { recursive: true });
    const file = fileOf(token);
    const t = now();

    // 1. First issuance: atomic exclusive publish. Exactly one process can create the record,
    //    and every process reads a complete record (never an empty file).
    const firstRecord = { token, pid: claimPid, startedAt: t, claimedAt: t, heartbeatAt: t, generation: 0, nonce: newNonce() };
    if (publishExclusive(file, firstRecord)) {
      return { ok: true, generation: 0, tookOver: false, previousPid: null, previousGeneration: null };
    }

    // 2. A record exists: refuse a live owner, and refuse a caller that is behind.
    const seen = read(token);
    if (seen && generation !== undefined && Number.isFinite(seen.generation) && seen.generation > generation) {
      return { ok: false, reason: "fenced", generation: seen.generation, pid: seen.pid };
    }
    if (seen && isRecordLive(seen, ttlMs, pidCheck)) {
      return { ok: false, reason: "live", generation: seen.generation, pid: seen.pid };
    }

    // 3. Stale, released or torn: serialize takeovers with a per-token O_EXCL lock.
    const staleMs = Number.isFinite(lockStaleMs) ? lockStaleMs : Math.max(ttlMs * 2, 1_000);
    let lockFd;
    try {
      lockFd = fs.openSync(claimOf(token), "wx");
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
      if (!reclaimStaleLock(token, staleMs)) return { ok: false, reason: "claimed" };
      try {
        lockFd = fs.openSync(claimOf(token), "wx");
      } catch (e2) {
        if (e2 && e2.code === "EEXIST") return { ok: false, reason: "claimed" };
        throw e2;
      }
    }

    try {
      try { fs.writeFileSync(lockFd, JSON.stringify({ token, claimer: claimPid, at: now() }) + "\n", "utf8"); } catch { /* advisory */ }
      // Re-read under the lock: the owner may have heartbeated between our check and the lock.
      const cur = read(token);
      if (cur && generation !== undefined && Number.isFinite(cur.generation) && cur.generation > generation) {
        return { ok: false, reason: "fenced", generation: cur.generation, pid: cur.pid };
      }
      if (cur && isRecordLive(cur, ttlMs, pidCheck)) {
        return { ok: false, reason: "live", generation: cur.generation, pid: cur.pid };
      }
      const previousGeneration = Number.isFinite(cur?.generation) ? cur.generation : null;
      const next = (previousGeneration ?? 0) + 1;
      const nonce = newNonce();
      const claimedAt = now();
      const rec = {
        token,
        pid: claimPid,
        startedAt: claimedAt,
        claimedAt,
        heartbeatAt: claimedAt,
        generation: next,
        nonce,
        previousPid: cur?.pid ?? null,
      };
      // Never unlink before writing: the rename replaces the stale record atomically and keeps
      // the generation history intact for the fence check.
      writeAtomic(file, rec);
      // Post-write check: only the writer whose nonce survived owns the token.
      const back = read(token);
      if (!back || back.nonce !== nonce) return { ok: false, reason: "claimed", generation: back?.generation };
      return { ok: true, generation: next, tookOver: true, previousPid: cur?.pid ?? null, previousGeneration };
    } finally {
      if (lockFd !== undefined) { try { fs.closeSync(lockFd); } catch { /* ignore */ } }
      try { fs.unlinkSync(claimOf(token)); } catch { /* ignore */ }
    }
  }

  /**
   * Clean release: tombstone the record (never unlink it) so the generation stays monotonic.
   * Only the generation that still owns the record may release it.
   */
  function releaseToken(token, { generation, pid: relPid } = {}) {
    if (typeof token !== "string" || !token.trim()) return { ok: false, reason: "bad_token" };
    const cur = read(token);
    if (!cur) return { ok: true, released: false, absent: true };
    if (generation !== undefined && cur.generation !== generation) {
      return { ok: false, reason: "fenced", generation: cur.generation };
    }
    if (generation === undefined && relPid !== undefined && cur.pid !== relPid) {
      return { ok: false, reason: "fenced", generation: cur.generation };
    }
    if (!cur.released) writeAtomic(fileOf(token), { ...cur, released: true, releasedAt: now() });
    return { ok: true, released: true, generation: cur.generation };
  }

  /** Remove a lease. A clean shutdown calls it; a simulated crash may skip it and let the TTL expire. */
  function remove(token) {
    try { fs.unlinkSync(fileOf(token)); return true; } catch { return false; }
  }

  /** Persist the workspace's supervisor token so a restarted process resumes its run namespace. */
  function persistToken(token) {
    ensure();
    writeAtomic(tokenFile, { token, savedAt: now() });
    return token;
  }

  /** Read the persisted token, or null. */
  function loadToken() {
    try {
      const rec = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
      return typeof rec?.token === "string" && rec.token ? rec.token : null;
    } catch {
      return null;
    }
  }

  function clearToken() {
    try { fs.unlinkSync(tokenFile); return true; } catch { return false; }
  }

  // ---------------------------------------------------------------- observer / promotion

  /**
   * Read-only observation of the workspace's persisted token.
   * A live persisted owner is left completely untouched: no token file, lease record,
   * claim marker or temp file is written. Returns an observer descriptor when the
   * persisted token currently has a live lease; otherwise { ok:false, observer:false }.
   */
  function observePersisted({ ttlMs = 10_000, pidCheck = false } = {}) {
    const token = loadToken();
    if (!token) return { ok: false, observer: false, role: "observer", reason: "no_persisted_token" };
    const rec = read(token);
    if (!rec) return { ok: false, observer: false, role: "observer", token, reason: "missing_record" };
    if (rec.released) return { ok: false, observer: false, role: "observer", token, generation: rec.generation, reason: "released" };
    if (!isRecordLive(rec, ttlMs, pidCheck)) {
      return { ok: false, observer: false, role: "observer", token, generation: rec.generation, reason: "stale" };
    }
    return { ok: true, observer: true, role: "observer", token, generation: Number.isFinite(rec.generation) ? rec.generation : 0, pid: rec.pid };
  }

  /** Generate a fresh instance token (same shape as the plugin's historic inst_<20 hex>). */
  function freshToken(prefix = "inst_") {
    return `${prefix}${nodeCrypto.randomBytes(10).toString("hex")}`;
  }

  /**
   * Claim a brand-new token. Used to promote an observer (or a process that cannot
   * reuse the live persisted token) without stealing the live owner's generation.
   * By default the new token is persisted only when the workspace has no persisted
   * token, matching the pre-existing restart behaviour.
   */
  function claimFreshToken({
    pid: claimPid = pid,
    ttlMs = 10_000,
    pidCheck = false,
    lockStaleMs,
    prefix = "inst_",
    persist = "auto",
    token: fixedToken,
  } = {}) {
    const before = loadToken();
    const shouldPersist = persist === true || (persist !== false && !before);
    let last = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const token = typeof fixedToken === "string" && fixedToken.trim() ? fixedToken : freshToken(prefix);
      const claimed = claimToken(token, { pid: claimPid, ttlMs, pidCheck, lockStaleMs });
      if (claimed.ok) {
        let persisted = false;
        let persistError;
        if (shouldPersist) {
          try { persistToken(token); persisted = true; }
          catch (e) { persistError = String(e?.message || e); }
        }
        return { ...claimed, token, persisted, ...(persistError ? { persistError } : {}) };
      }
      last = claimed;
      if (fixedToken) break;
    }
    return { ...(last ?? { ok: false, reason: "claim_failed" }), ok: false };
  }

  // ---------------------------------------------------------------- tombstone cleanup

  function unlinkQuiet(file) {
    try { fs.unlinkSync(file); return true; } catch { return false; }
  }

  function safeReaddir(dirPath) {
    try { return fs.readdirSync(dirPath); } catch (e) { if (!e || e.code !== "ENOENT") throw e; return []; }
  }

  function jsonAt(file) {
    try {
      const rec = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Number.isFinite(rec?.releasedAt)) return rec.releasedAt;
      if (Number.isFinite(rec?.at)) return rec.at;
    } catch { /* fall through to mtime */ }
    try { return fs.statSync(file).mtimeMs; } catch { return NaN; }
  }

  function mtimeOf(file) {
    try { return fs.statSync(file).mtimeMs; } catch { return NaN; }
  }

  /**
   * Maintenance: keep only the newest released tombstone per token, preserve every
   * live/unreleased record, and remove stale takeover claim markers and abandoned
   * temp files. Missing directories are not an error.
   */
  function cleanupTombstones({ staleMs = 60_000, claimStaleMs = staleMs, tmpStaleMs = staleMs } = {}) {
    const t = now();
    const stale = Number.isFinite(staleMs) && staleMs >= 0 ? staleMs : 60_000;
    const claimAge = Number.isFinite(claimStaleMs) && claimStaleMs >= 0 ? claimStaleMs : stale;
    const tmpAge = Number.isFinite(tmpStaleMs) && tmpStaleMs >= 0 ? tmpStaleMs : stale;
    const report = { ok: true, keptTombstones: [], removedTombstones: [], removedClaims: [], removedTmp: [], errors: [] };

    // Released records grouped by their record token: delete all but the newest one.
    const released = new Map();
    for (const name of safeReaddir(instancesDir)) {
      if (!name.endsWith(".json")) continue;
      const file = nodePath.join(instancesDir, name);
      let rec;
      try { rec = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
      if (!isRecord(rec) || !rec.released) continue; // live/non-tombstone records are preserved
      const list = released.get(rec.token) ?? [];
      list.push({
        file,
        token: rec.token,
        releasedAt: Number.isFinite(rec.releasedAt) ? rec.releasedAt : -Infinity,
        generation: Number.isFinite(rec.generation) ? rec.generation : -Infinity,
        heartbeatAt: Number.isFinite(rec.heartbeatAt) ? rec.heartbeatAt : -Infinity,
        mtime: mtimeOf(file),
      });
      released.set(rec.token, list);
    }
    for (const [, list] of released) {
      list.sort((a, b) =>
        (b.releasedAt - a.releasedAt) ||
        (b.generation - a.generation) ||
        (b.heartbeatAt - a.heartbeatAt) ||
        ((b.mtime || 0) - (a.mtime || 0)) ||
        a.file.localeCompare(b.file)
      );
      const [keep, ...drop] = list;
      report.keptTombstones.push(keep.file);
      for (const item of drop) {
        if (unlinkQuiet(item.file)) report.removedTombstones.push(item.file);
        else report.errors.push(`unlink:${item.file}`);
      }
    }

    // Stale takeover claim markers (age from the marker's at, else mtime).
    for (const name of safeReaddir(claimsDir)) {
      if (!name.endsWith(".claim")) continue;
      const file = nodePath.join(claimsDir, name);
      const at = jsonAt(file);
      if (!Number.isFinite(at) || t - at <= claimAge) continue;
      if (unlinkQuiet(file)) report.removedClaims.push(file);
      else report.errors.push(`unlink:${file}`);
    }

    // Abandoned temp files from atomic writes in <dir>/_instances, claims, and the token file.
    const sweepTmp = (dirPath, match) => {
      for (const name of safeReaddir(dirPath)) {
        if (!match(name)) continue;
        const file = nodePath.join(dirPath, name);
        const mtime = mtimeOf(file);
        if (!Number.isFinite(mtime) || t - mtime <= tmpAge) continue;
        if (unlinkQuiet(file)) report.removedTmp.push(file);
        else report.errors.push(`unlink:${file}`);
      }
    };
    sweepTmp(instancesDir, (name) => name.endsWith(".tmp"));
    sweepTmp(claimsDir, (name) => name.endsWith(".tmp"));
    sweepTmp(dir, (name) => name.startsWith(`${TOKEN_FILE}.`) && name.endsWith(".tmp"));

    return report;
  }

  return {
    dir,
    instancesDir,
    claimsDir,
    tokenFile,
    fileOf,
    heartbeat,
    isLive,
    listLive,
    claimToken,
    releaseToken,
    tryTakeover,
    remove,
    read,
    persistToken,
    loadToken,
    clearToken,
    observePersisted,
    observeToken: observePersisted,
    observe: observePersisted,
    claimFreshToken,
    cleanupTombstones,
  };
}

// ---------------------------------------------------------------- module-level claim API
// The factory methods above are the canonical form (heartbeat(token, {generation})). These
// wrappers exist so a caller that only has a directory can claim/release without building a
// lease object, e.g. claimToken(dir, token, {pid, ttlMs}).

export function claimToken(dir, token, opts = {}) {
  return createLease({ dir, now: opts.now, pid: opts.pid, fs: opts.fs }).claimToken(token, opts);
}

export function releaseToken(dir, token, opts = {}) {
  return createLease({ dir, now: opts.now, pid: opts.pid, fs: opts.fs }).releaseToken(token, opts);
}

export function claimIsLive(dir, token, ttlMs, opts = {}) {
  return createLease({ dir, now: opts.now, pid: opts.pid, fs: opts.fs }).isLive(token, ttlMs);
}

export function claimHeartbeat(dir, token, generation, opts = {}) {
  return createLease({ dir, now: opts.now, pid: opts.pid, fs: opts.fs }).heartbeat(token, { generation });
}

export function observePersisted(dir, opts = {}) {
  if (dir && typeof dir === "object" && !Array.isArray(dir)) { opts = dir; dir = opts.dir; }
  return createLease({ dir, now: opts.now, pid: opts.pid, fs: opts.fs }).observePersisted(opts);
}

export const observeToken = observePersisted;
export const observe = observePersisted;

export function claimFreshToken(dir, opts = {}) {
  if (dir && typeof dir === "object" && !Array.isArray(dir)) { opts = dir; dir = opts.dir; }
  return createLease({ dir, now: opts.now, pid: opts.pid, fs: opts.fs }).claimFreshToken(opts);
}

export function cleanupTombstones(dir, opts = {}) {
  if (dir && typeof dir === "object" && !Array.isArray(dir)) { opts = dir; dir = opts.dir; }
  return createLease({ dir, now: opts.now, pid: opts.pid, fs: opts.fs }).cleanupTombstones(opts);
}
