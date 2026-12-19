// Parallel-Sisyphus v2 - the real file-system port helper for artifact freshness (round 6, P2).
//
// `touched(path)` = the newest of mtime, ctime and birthtime, in ms. mtime alone is wrong for a file the worker MOVED or COPIED in this
// Attempt: Move-Item / rename keep the old mtime (only ctime changes) and a copy keeps it on some systems (only birthtime changes).
// Probed on Windows 11 / NTFS with Node (round 6): Move-Item and fs.renameSync raise ctime to the move time, CopyFile sets birthtime to
// the copy time, utimes (a forged mtime) raises ctime as well. A directory's own mtime changes only when an entry is added or removed,
// so for a directory the newest time of its direct entries counts too.
import fs from "node:fs";
import path from "node:path";

const DIR_ENTRIES_MAX = 500;

const newest = (st) => Math.max(...[st.mtimeMs, st.ctimeMs, st.birthtimeMs].filter((n) => Number.isFinite(n) && n > 0), 0);

/** Newest of mtime/ctime/birthtime (ms) of a file or directory (with its direct entries); undefined when it is missing or unreadable. */
export function touched(absPath, fsMod = fs) {
  try {
    const st = fsMod.statSync(absPath);
    let t = newest(st);
    if (st.isDirectory()) {
      for (const name of fsMod.readdirSync(absPath).slice(0, DIR_ENTRIES_MAX)) {
        try { t = Math.max(t, newest(fsMod.statSync(path.join(absPath, name)))); } catch { /* an entry that vanished is no evidence */ }
      }
    }
    return t > 0 ? t : undefined;
  } catch {
    return undefined;
  }
}
