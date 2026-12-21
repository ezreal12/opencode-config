// Verifier-Engine v2 - Journal store (CONTRACT section 4).
//
// Append-only JSONL, one file per run id: <dir>/<encodedRunId>.jsonl, UTF-8, one event per line.
// All calls are synchronous, so appends are serialized by construction (one process, one thread).
// Nothing here throws on IO problems; the latest failure is available through lastError().
// append(runId, ev, { sync }) fsyncs when sync:true; loadAll ignores torn or malformed lines; size(runId) in bytes.
// Scoped loaders: loadForInstance(token) reads only `run_<token>_*` and `_global_<token>*` files; loadRun(runId)
// reads one file; lookupSession(sid) resolves a session to its run through a lazily built session index
// (rebuilt with one folder scan when absent, kept current by append).

import nodeFs from "node:fs";
import nodePath from "node:path";

const EXT = ".jsonl";
const GLOBAL_ID = "_global";
// Windows device names: "con.jsonl" would open the console instead of a file.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Run id -> safe file stem. Everything outside [A-Za-z0-9_-] (including "." and path separators) becomes %XX per UTF-8 byte. */
function encodeRunId(runId) {
  const id = runId === undefined || runId === null || String(runId) === "" ? GLOBAL_ID : String(runId);
  let out = "";
  for (const byte of Buffer.from(id, "utf8")) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9_-]/.test(ch) && byte < 0x80 ? ch : "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  if (WINDOWS_RESERVED.test(out)) out = "%" + out.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0") + out.slice(1);
  return out;
}

/** Inverse of encodeRunId. Returns null when the stem is not something we wrote. */
function decodeRunId(stem) {
  if (!/^[A-Za-z0-9_%-]+$/.test(stem)) return null;
  try {
    return decodeURIComponent(stem);
  } catch {
    return null;
  }
}

export function createJournalStore({ dir, clock, fs = nodeFs } = {}) {
  if (!dir) throw new TypeError("createJournalStore: dir is required");
  const now = () => (clock && typeof clock.now === "function" ? clock.now() : 0);
  /** @type {{op:string, runId?:string, message:string, code?:string, t:number}|null} */
  let last = null;
  const checkedTails = new Set(); // files whose last byte we already verified in this process

  const record = (op, runId, e) => {
    last = {
      op,
      ...(runId === undefined ? {} : { runId }),
      message: e && e.message ? String(e.message) : String(e),
      ...(e && e.code ? { code: String(e.code) } : {}),
      t: now(),
    };
  };

  const fileOf = (runId) => nodePath.join(dir, encodeRunId(runId) + EXT);

  // ---- session index (sid -> journal key) --------------------------------
  // Lazy: the first lookupSession() scans the journal folder once; append() keeps the index current.
  // A session id may appear as the attempt's own child session (`sid`) or as a run owner / delivery
  // target; the attempt's own session mapping takes precedence.
  const sessionOwn = new Map(); // ev.sid -> run key
  const sessionRef = new Map(); // ev.owner / ev.previous / delivery `to` -> run key
  let sessionIndexBuilt = false;
  const isSessionId = (v) => typeof v === "string" && v.length > 0;
  const isConcreteRunKey = (k) => isSessionId(k) && k !== GLOBAL_ID && !k.startsWith(`${GLOBAL_ID}_`);
  const DELIVERY_KINDS = new Set(["control.queued", "delivering", "delivered", "control.seen", "control.unreachable", "consumed"]);

  function indexEvent(runId, ev) {
    if (ev === null || typeof ev !== "object") return;
    const key = isConcreteRunKey(runId) ? runId : isConcreteRunKey(ev.run) ? ev.run : null;
    if (key === null) return;
    if (isSessionId(ev.sid)) sessionOwn.set(ev.sid, key);
    if (isSessionId(ev.owner)) sessionRef.set(ev.owner, key);
    if (isSessionId(ev.previous)) sessionRef.set(ev.previous, key);
    if (DELIVERY_KINDS.has(ev.kind) && isSessionId(ev.to)) sessionRef.set(ev.to, key);
  }

  /** After a crash a file may end in a partial line without "\n"; the next event must start on its own line. */
  function needsLeadingNewline(file) {
    if (checkedTails.has(file)) return false;
    let need = false;
    let fd;
    try {
      const size = fs.statSync(file).size;
      if (size > 0) {
        fd = fs.openSync(file, "r");
        const buf = Buffer.alloc(1);
        fs.readSync(fd, buf, 0, 1, size - 1);
        need = buf[0] !== 0x0a;
      }
    } catch (e) {
      if (!e || e.code !== "ENOENT") throw e;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
    return need;
  }

  /** Write, flush to the device, close. Throws on failure (caller records it). */
  function appendDurable(file, data) {
    const fd = fs.openSync(file, "a");
    try {
      fs.writeSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore close failure after a write error */
      }
    }
  }

  /**
   * Append one event. `sync:true` (reports, control, delivering/delivered/consumed) flushes and fsyncs before
   * returning. Returns true when the event was written, false when the write failed (see lastError()).
   */
  function append(runId, ev, { sync = false } = {}) {
    try {
      const json = JSON.stringify(ev);
      if (typeof json !== "string") throw new TypeError("event is not JSON serializable");
      const file = fileOf(runId);
      fs.mkdirSync(dir, { recursive: true });
      const data = (needsLeadingNewline(file) ? "\n" : "") + json + "\n";
      if (sync) appendDurable(file, data);
      else fs.appendFileSync(file, data, "utf8");
      checkedTails.add(file);
      indexEvent(runId, ev);
      return true;
    } catch (e) {
      record("append", runId === undefined || runId === null ? GLOBAL_ID : String(runId), e);
      return false;
    }
  }

  /** Byte size of a run's journal file; 0 when it does not exist or cannot be read. */
  function size(runId) {
    try {
      return fs.statSync(fileOf(runId)).size;
    } catch (e) {
      if (!e || e.code !== "ENOENT") record("size", runId === undefined || runId === null ? GLOBAL_ID : String(runId), e);
      return 0;
    }
  }

  /** Parse one journal file. Returns null when the file cannot be read (EISDIR, or a missing file when ignoreMissing). */
  function readEvents(file, op, { ignoreMissing = false } = {}) {
    const runId = decodeRunId(nodePath.basename(file, EXT)) ?? undefined;
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (e) {
      const expected = e && e.code === "EISDIR" || (ignoreMissing && e && e.code === "ENOENT");
      if (!expected) record(op, runId, e);
      return null;
    }
    const events = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        if (ev !== null && typeof ev === "object" && !Array.isArray(ev)) events.push(ev);
      } catch {
        /* corrupt or truncated line: skip */
      }
    }
    return events;
  }

  function loadAll() {
    const out = new Map();
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (!e || e.code !== "ENOENT") record("loadAll", undefined, e);
      return out;
    }
    for (const name of names.filter((n) => n.endsWith(EXT)).sort()) {
      const runId = decodeRunId(name.slice(0, -EXT.length));
      if (runId === null) continue;
      const events = readEvents(nodePath.join(dir, name), "loadAll");
      if (events && events.length) out.set(runId, events);
    }
    return out;
  }

  /**
   * Load only this supervision instance's journals: keys `run_<token>_*` and `_global_<token>*`.
   * Returns Map<runId, events[]> like loadAll, matched on the encoded file stem.
   */
  function loadForInstance(instanceToken) {
    const out = new Map();
    if (typeof instanceToken !== "string" || instanceToken === "") return out;
    const runPrefix = encodeRunId(`run_${instanceToken}_`);
    const globalKey = encodeRunId(`${GLOBAL_ID}_${instanceToken}`);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (!e || e.code !== "ENOENT") record("loadForInstance", undefined, e);
      return out;
    }
    for (const name of names.filter((n) => n.endsWith(EXT)).sort()) {
      const stem = name.slice(0, -EXT.length);
      const isRun = stem.startsWith(runPrefix);
      // `_global_<token>*`: the exact key or a suffixed key (`_global_<token>_...`), never a longer token name.
      const isGlobal = stem === globalKey || stem.startsWith(globalKey + "_");
      if (!isRun && !isGlobal) continue;
      const runId = decodeRunId(stem);
      if (runId === null) continue;
      const events = readEvents(nodePath.join(dir, name), "loadForInstance");
      if (events && events.length) out.set(runId, events);
    }
    return out;
  }

  /** Load one journal key (a run id). Returns [] when the file is missing or empty; torn lines are skipped. */
  function loadRun(runId) {
    if (runId === undefined || runId === null || String(runId) === "") return [];
    return readEvents(fileOf(runId), "loadRun", { ignoreMissing: true }) ?? [];
  }

  /** Rebuild the session index from every journal file in the folder. Returns the number of indexed sessions. */
  function rebuildSessionIndex() {
    sessionOwn.clear();
    sessionRef.clear();
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (!e || e.code !== "ENOENT") record("rebuildSessionIndex", undefined, e);
      sessionIndexBuilt = true;
      return 0;
    }
    for (const name of names.filter((n) => n.endsWith(EXT)).sort()) {
      const runId = decodeRunId(name.slice(0, -EXT.length));
      if (runId === null) continue;
      const events = readEvents(nodePath.join(dir, name), "rebuildSessionIndex");
      if (!events) continue;
      for (const ev of events) indexEvent(runId, ev);
    }
    sessionIndexBuilt = true;
    return new Set([...sessionOwn.keys(), ...sessionRef.keys()]).size;
  }

  /**
   * The journal key (run id) a session belongs to. The index is built with one folder scan the first
   * time it is needed (never rescanned once built); unknown sessions return null.
   */
  function lookupSession(sid) {
    if (!isSessionId(sid)) return null;
    if (!sessionIndexBuilt) rebuildSessionIndex();
    return sessionOwn.get(sid) ?? sessionRef.get(sid) ?? null;
  }

  function cleanup(retentionMs) {
    let removed = 0;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (!e || e.code !== "ENOENT") record("cleanup", undefined, e);
      return { removed };
    }
    const cutoff = now() - retentionMs;
    for (const name of names) {
      if (!name.endsWith(EXT)) continue;
      const file = nodePath.join(dir, name);
      const runId = decodeRunId(name.slice(0, -EXT.length));
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || !(st.mtimeMs < cutoff)) continue;
        fs.unlinkSync(file);
        checkedTails.delete(file);
        if (runId !== null) {
          for (const [sid, key] of sessionOwn) if (key === runId) sessionOwn.delete(sid);
          for (const [sid, key] of sessionRef) if (key === runId) sessionRef.delete(sid);
        }
        removed += 1;
      } catch (e) {
        record("cleanup", runId ?? undefined, e);
      }
    }
    return { removed };
  }

  return { append, loadAll, loadForInstance, loadRun, lookupSession, rebuildSessionIndex, size, cleanup, lastError: () => last };
}
