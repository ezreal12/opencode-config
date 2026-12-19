// Parallel-Sisyphus v2 - Journal store (CONTRACT section 4).
//
// Append-only JSONL, one file per run id: <dir>/<encodedRunId>.jsonl, UTF-8, one event per line.
// All calls are synchronous, so appends are serialized by construction (one process, one thread).
// Nothing here throws on IO problems; the latest failure is available through lastError().
// append(runId, ev, { sync }) fsyncs when sync:true; loadAll ignores torn or malformed lines; size(runId) in bytes.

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
      let text;
      try {
        text = fs.readFileSync(nodePath.join(dir, name), "utf8");
      } catch (e) {
        if (!e || e.code !== "EISDIR") record("loadAll", runId, e);
        continue;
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
      if (events.length) out.set(runId, events);
    }
    return out;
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
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || !(st.mtimeMs < cutoff)) continue;
        fs.unlinkSync(file);
        checkedTails.delete(file);
        removed += 1;
      } catch (e) {
        record("cleanup", decodeRunId(name.slice(0, -EXT.length)) ?? undefined, e);
      }
    }
    return { removed };
  }

  return { append, loadAll, size, cleanup, lastError: () => last };
}
