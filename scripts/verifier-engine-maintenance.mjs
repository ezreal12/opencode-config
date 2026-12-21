#!/usr/bin/env node
// Verifier-Engine journal maintenance.
//
// Safe by default:
//   - dry-run unless --apply is given
//   - journal files older than --retention-days (default 14) are gzip-archived only
//     with --apply; the source .jsonl is deleted only after the archive is complete
//   - _instance-token is never modified
//   - live _instances records are never modified (and their run journals are skipped)
//   - tombstone and empty-directory cleanup are opt-in flags
//
// Usage:
//   node scripts/verifier-engine-maintenance.mjs [--root DIR] [--archive-dir DIR]
//        [--retention-days N] [--apply] [--prune-tombstones] [--prune-empty-dirs]
//
// Exit codes: 0 = ok (including dry-run), 1 = one or more apply/scan errors, 2 = bad CLI args.

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const DEFAULT_RETENTION_DAYS = 14;
export const DEFAULT_LEASE_TTL_MS = 15_000;
const DAY_MS = 86_400_000;
const TOKEN_FILE = "_instance-token";
const INSTANCES_DIR = "_instances";

function expandHome(value, homedir = os.homedir()) {
  const s = String(value);
  if (s === "~") return homedir;
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(homedir, s.slice(2));
  return s;
}

export function defaultRoot(homedir = os.homedir()) {
  return path.join(homedir, ".local", "share", "opencode", "verifier-engine");
}

function defaultArchiveDir(root) {
  return path.join(path.dirname(root), "verifier-engine-archive");
}

export function parseArgs(argv = process.argv.slice(2), { homedir = os.homedir() } = {}) {
  const opts = {
    apply: false,
    retentionDays: DEFAULT_RETENTION_DAYS,
    root: null,
    archiveDir: null,
    pruneTombstones: false,
    pruneEmptyDirs: false,
    leaseTtlMs: DEFAULT_LEASE_TTL_MS,
    help: false,
  };

  const takeValue = (flag, inline, index) => {
    if (inline !== undefined) {
      if (inline === "") throw new Error(`${flag} requires a non-empty value`);
      return { value: inline, nextIndex: index };
    }
    if (index + 1 >= argv.length || argv[index + 1].startsWith("--")) {
      throw new Error(`${flag} requires a value`);
    }
    return { value: argv[index + 1], nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "-h") {
      opts.help = true;
      continue;
    }
    if (!raw.startsWith("--")) throw new Error(`unexpected argument: ${raw}`);
    const eq = raw.indexOf("=");
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    switch (flag) {
      case "--apply":
        if (inline !== undefined) throw new Error("--apply does not take a value");
        opts.apply = true;
        break;
      case "--dry-run":
        if (inline !== undefined) throw new Error("--dry-run does not take a value");
        opts.apply = false;
        break;
      case "--root": {
        const r = takeValue(flag, inline, i);
        opts.root = r.value;
        i = r.nextIndex;
        break;
      }
      case "--archive-dir": {
        const r = takeValue(flag, inline, i);
        opts.archiveDir = r.value;
        i = r.nextIndex;
        break;
      }
      case "--retention-days": {
        const r = takeValue(flag, inline, i);
        const n = Number(r.value);
        if (!Number.isFinite(n) || n < 0) throw new Error("--retention-days must be a number >= 0");
        opts.retentionDays = n;
        i = r.nextIndex;
        break;
      }
      case "--lease-ttl-seconds": {
        const r = takeValue(flag, inline, i);
        const n = Number(r.value);
        if (!Number.isFinite(n) || n <= 0) throw new Error("--lease-ttl-seconds must be a number > 0");
        opts.leaseTtlMs = n * 1000;
        i = r.nextIndex;
        break;
      }
      case "--prune-tombstones":
      case "--prune-tombstone":
      case "--tombstones":
      case "--tombstone":
      case "--clean-tombstones":
        if (inline !== undefined) throw new Error(`${flag} does not take a value`);
        opts.pruneTombstones = true;
        break;
      case "--prune-empty-dirs":
      case "--prune-empty-dir":
      case "--empty-dirs":
      case "--empty-dir":
      case "--clean-empty-dirs":
      case "--clean-empty-dir":
        if (inline !== undefined) throw new Error(`${flag} does not take a value`);
        opts.pruneEmptyDirs = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error(`unknown option: ${flag}`);
    }
  }

  const rootInput = opts.root ?? defaultRoot(homedir);
  opts.root = path.resolve(expandHome(rootInput, homedir));
  const archiveInput = opts.archiveDir ?? defaultArchiveDir(opts.root);
  opts.archiveDir = path.resolve(expandHome(archiveInput, homedir));
  return opts;
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  if (process.platform === "win32") return left.toLowerCase() === right.toLowerCase();
  return left === right;
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function relativeTo(root, abs) {
  return path.relative(root, abs).split(path.sep).join("/");
}

function regexEscape(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenForJournalName(fileName, liveTokens) {
  if (!liveTokens || liveTokens.size === 0) return null;
  const stem = fileName.endsWith(".jsonl") ? fileName.slice(0, -".jsonl".length) : fileName;
  let decoded = stem;
  try {
    decoded = decodeURIComponent(stem);
  } catch {
    /* keep the raw stem when it is not valid percent-encoding */
  }
  for (const token of liveTokens) {
    const escaped = regexEscape(token);
    if (
      decoded === `_global_${token}` ||
      new RegExp(`^run_${escaped}_\\d+$`).test(decoded) ||
      new RegExp(`^att_${escaped}_\\d+$`).test(decoded)
    ) {
      return token;
    }
  }
  return null;
}

async function lstatOrNull(file) {
  try {
    return await fsp.lstat(file);
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
}

async function readLeaseRecord(file) {
  try {
    const text = await fsp.readFile(file, "utf8");
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    /* malformed or unreadable records are not live and not tombstones */
  }
  return null;
}

async function inspectInstancesDir(instancesDir, journalDir, state, { now, leaseTtlMs }) {
  let entries;
  try {
    entries = await fsp.readdir(instancesDir, { withFileTypes: true });
  } catch (e) {
    if (!e || e.code !== "ENOENT") {
      state.errors.push({ path: instancesDir, code: e?.code || "READ_ERROR", message: String(e?.message || e) });
    }
    return;
  }

  const live = state.liveTokensByDir.get(journalDir) ?? new Set();
  state.liveTokensByDir.set(journalDir, live);

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const abs = path.join(instancesDir, entry.name);
    if (entry.name.endsWith(".tombstone")) {
      const st = await lstatOrNull(abs);
      if (!st) continue;
      state.tombstones.push({
        path: abs,
        journalDir,
        kind: "tombstone-file",
        token: null,
        timestamp: st.mtimeMs,
      });
      continue;
    }
    if (!entry.name.endsWith(".json")) continue;

    const st = await lstatOrNull(abs);
    if (!st) continue;
    const rec = await readLeaseRecord(abs);
    if (!rec) continue;

    if (rec.released === true) {
      const releasedAt = Number.isFinite(rec.releasedAt)
        ? rec.releasedAt
        : Number.isFinite(rec.heartbeatAt)
          ? rec.heartbeatAt
          : st.mtimeMs;
      state.tombstones.push({
        path: abs,
        journalDir,
        kind: "released-lease",
        token: typeof rec.token === "string" ? rec.token : null,
        timestamp: releasedAt,
      });
      continue;
    }

    if (typeof rec.token !== "string" || !rec.token.trim()) continue;
    const heartbeat = Number.isFinite(rec.heartbeatAt) ? rec.heartbeatAt : st.mtimeMs;
    if (now - heartbeat <= leaseTtlMs) {
      live.add(rec.token);
      state.liveInstances.push({ path: abs, journalDir, token: rec.token });
    }
  }
}

async function scanRoot(root, archiveDir, { now, leaseTtlMs }) {
  const state = {
    dirs: [],
    journalFiles: [],
    protectedTokenFiles: [],
    liveTokensByDir: new Map(),
    liveInstances: [],
    tombstones: [],
    skippedSymlinks: [],
    errors: [],
  };

  const protectedDirs = new Set();
  let cursor = path.resolve(archiveDir);
  while (isInside(root, cursor)) {
    protectedDirs.add(cursor);
    if (samePath(cursor, root)) break;
    const parent = path.dirname(cursor);
    if (samePath(parent, cursor)) break;
    cursor = parent;
  }

  async function walk(dir, insideInstances = false) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (!e || e.code !== "ENOENT") {
        state.errors.push({ path: dir, code: e?.code || "READ_ERROR", message: String(e?.message || e) });
      }
      return;
    }

    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        state.skippedSymlinks.push(abs);
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name === INSTANCES_DIR) {
          await inspectInstancesDir(abs, dir, state, { now, leaseTtlMs });
          continue; // never scan or prune inside _instances except explicit tombstone cleanup
        }
        if (!samePath(abs, root) && samePath(abs, archiveDir)) continue; // do not scan our own archive tree
        await walk(abs, insideInstances);
        state.dirs.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;

      if (entry.name === TOKEN_FILE) {
        state.protectedTokenFiles.push(abs);
        continue;
      }
      if (insideInstances) continue;
      if (entry.name.endsWith(".jsonl")) {
        state.journalFiles.push({ path: abs, dir, name: entry.name });
      }
    }
  }

  await walk(root);
  return { ...state, protectedDirs };
}

async function archiveOne(file, reportEntry, { apply }) {
  if (!apply) {
    reportEntry.status = "would_archive";
    return true;
  }

  const tmp = `${file.archivePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let renamed = false;
  try {
    await fsp.mkdir(path.dirname(file.archivePath), { recursive: true });
    const existing = await lstatOrNull(file.archivePath);
    if (existing) {
      const err = new Error(`archive target already exists: ${file.archivePath}`);
      err.code = "EEXIST";
      throw err;
    }

    try {
      await pipeline(
        fs.createReadStream(file.path),
        zlib.createGzip(),
        fs.createWriteStream(tmp, { flags: "wx" }),
      );
      const fh = await fsp.open(tmp, "r+");
      try {
        await fh.sync();
      } catch {
        /* fsync is best effort on platforms/filesystems that reject it */
      } finally {
        await fh.close();
      }
    } catch (e) {
      try {
        await fsp.unlink(tmp);
      } catch {
        /* temp may not exist */
      }
      throw e;
    }

    try {
      await fsp.rename(tmp, file.archivePath);
      renamed = true;
    } catch (e) {
      try {
        await fsp.unlink(tmp);
      } catch {
        /* temp may not exist */
      }
      throw e;
    }

    try {
      await fsp.unlink(file.path);
    } catch (e) {
      // Keep the source when deletion fails, and roll the archive back so a retry is idempotent.
      if (renamed) {
        try {
          await fsp.unlink(file.archivePath);
        } catch {
          /* leave archive if rollback fails; the source is still intact */
        }
      }
      throw e;
    }

    reportEntry.status = "archived";
    return true;
  } catch (e) {
    reportEntry.status = "error";
    reportEntry.error = String(e?.message || e);
    return false;
  }
}

async function pruneEmptyDirs(root, dirs, { apply, protectedDirs, removedFiles, report }) {
  const gone = new Set(removedFiles.map((p) => path.resolve(p)));
  const emptyDirs = new Set();

  for (const dir of dirs) {
    const abs = path.resolve(dir);
    if (samePath(abs, root)) continue;
    if (protectedDirs.has(abs)) continue;

    let entries;
    try {
      entries = await fsp.readdir(abs, { withFileTypes: true });
    } catch (e) {
      if (e && e.code === "ENOENT") continue;
      const msg = String(e?.message || e);
      report.errors.push({ path: abs, code: e?.code || "READ_ERROR", message: msg });
      report.actions.emptyDirs.push({ path: abs, status: "error", error: msg });
      continue;
    }

    let wouldBeEmpty = true;
    for (const entry of entries) {
      const child = path.join(abs, entry.name);
      if (entry.isDirectory() && emptyDirs.has(path.resolve(child))) continue;
      if (entry.isFile() && gone.has(path.resolve(child))) continue;
      wouldBeEmpty = false;
      break;
    }
    if (!wouldBeEmpty) continue;

    if (!apply) {
      emptyDirs.add(abs);
      report.actions.emptyDirs.push({ path: abs, relative: relativeTo(root, abs), status: "would_remove" });
      continue;
    }

    try {
      await fsp.rmdir(abs); // non-recursive on purpose: never delete unexpected files
      emptyDirs.add(abs);
      report.actions.emptyDirs.push({ path: abs, relative: relativeTo(root, abs), status: "removed" });
    } catch (e) {
      if (e && (e.code === "ENOTEMPTY" || e.code === "ENOENT")) continue;
      const msg = String(e?.message || e);
      report.errors.push({ path: abs, code: e?.code || "RMDIR_ERROR", message: msg });
      report.actions.emptyDirs.push({ path: abs, relative: relativeTo(root, abs), status: "error", error: msg });
    }
  }
}

export async function runMaintenance(options = {}) {
  const apply = Boolean(options.apply);
  const retentionDays = options.retentionDays === undefined ? DEFAULT_RETENTION_DAYS : Number(options.retentionDays);
  if (!Number.isFinite(retentionDays) || retentionDays < 0) {
    throw new Error("retentionDays must be a number >= 0");
  }
  const pruneTombstones = Boolean(options.pruneTombstones);
  const pruneEmpty = Boolean(options.pruneEmptyDirs);
  const leaseTtlMs = Number.isFinite(Number(options.leaseTtlMs)) && Number(options.leaseTtlMs) > 0
    ? Number(options.leaseTtlMs)
    : DEFAULT_LEASE_TTL_MS;
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();

  const root = path.resolve(expandHome(options.root ?? defaultRoot()));
  const archiveDir = path.resolve(expandHome(options.archiveDir ?? defaultArchiveDir(root)));
  const cutoffMs = now - retentionDays * DAY_MS;

  const report = {
    ok: true,
    mode: apply ? "apply" : "dry-run",
    exists: true,
    root,
    archiveDir,
    retentionDays,
    cutoff: new Date(cutoffMs).toISOString(),
    leaseTtlMs,
    optIn: { pruneTombstones, pruneEmptyDirs: pruneEmpty },
    counts: {
      journalFilesScanned: 0,
      journalFilesEligible: 0,
      archivesAttempted: 0,
      archivesCreated: 0,
      liveJournalFilesSkipped: 0,
      liveInstances: 0,
      tombstonesFound: 0,
      tombstonesEligible: 0,
      tombstonesPruned: 0,
      emptyDirsRemoved: 0,
      errors: 0,
    },
    protected: {
      instanceTokenFiles: [],
      liveInstances: [],
      liveJournals: [],
    },
    actions: { archives: [], tombstones: [], emptyDirs: [] },
    errors: [],
  };

  let rootStat;
  try {
    rootStat = await lstatOrNull(root);
  } catch (e) {
    report.ok = false;
    report.exists = false;
    report.errors.push({ path: root, code: e?.code || "STAT_ERROR", message: String(e?.message || e) });
    report.counts.errors = report.errors.length;
    return report;
  }
  if (!rootStat) {
    report.exists = false;
    return report;
  }
  if (!rootStat.isDirectory()) {
    report.ok = false;
    report.errors.push({ path: root, code: "ENOTDIR", message: "root is not a directory" });
    report.counts.errors = report.errors.length;
    return report;
  }

  const state = await scanRoot(root, archiveDir, { now, leaseTtlMs });
  for (const e of state.errors) report.errors.push(e);
  report.protected.instanceTokenFiles = state.protectedTokenFiles.map((p) => ({
    path: p,
    relative: relativeTo(root, p),
  }));
  report.protected.liveInstances = state.liveInstances.map((x) => ({
    path: x.path,
    relative: relativeTo(root, x.path),
    token: x.token,
  }));
  report.counts.liveInstances = state.liveInstances.length;
  report.counts.tombstonesFound = state.tombstones.length;
  report.counts.journalFilesScanned = state.journalFiles.length;

  const removedForEmptyCheck = [];
  const liveTokensForDir = (dir) => state.liveTokensByDir.get(dir) ?? new Set();

  for (const file of state.journalFiles) {
    const liveTokens = liveTokensForDir(file.dir);
    const liveToken = tokenForJournalName(file.name, liveTokens);
    if (liveToken) {
      report.counts.liveJournalFilesSkipped += 1;
      report.protected.liveJournals.push({
        path: file.path,
        relative: relativeTo(root, file.path),
        token: liveToken,
      });
      continue;
    }

    let st;
    try {
      st = await lstatOrNull(file.path);
    } catch (e) {
      const msg = String(e?.message || e);
      report.errors.push({ path: file.path, code: e?.code || "STAT_ERROR", message: msg });
      continue;
    }
    if (!st || !st.isFile()) continue;
    if (st.mtimeMs >= cutoffMs) continue; // still inside the retention window

    const archivePath = path.join(archiveDir, `${relativeTo(root, file.path).split("/").join(path.sep)}.gz`);
    const entry = {
      path: file.path,
      relative: relativeTo(root, file.path),
      archivePath,
      archiveRelative: relativeTo(archiveDir, archivePath),
      size: st.size,
      mtimeMs: st.mtimeMs,
      status: "pending",
    };
    report.actions.archives.push(entry);
    report.counts.journalFilesEligible += 1;

    if (apply) report.counts.archivesAttempted += 1;
    const ok = await archiveOne({ path: file.path, archivePath }, entry, { apply });
    if (ok) {
      report.counts.archivesCreated += apply ? 1 : 0;
      removedForEmptyCheck.push(file.path);
    } else {
      report.errors.push({ path: file.path, code: "ARCHIVE_ERROR", message: entry.error || "archive failed" });
    }
  }

  for (const tomb of state.tombstones) {
    const oldEnough = tomb.timestamp < cutoffMs;
    const entry = {
      path: tomb.path,
      relative: relativeTo(root, tomb.path),
      token: tomb.token,
      kind: tomb.kind,
      timestamp: tomb.timestamp,
      status: "kept",
    };
    report.actions.tombstones.push(entry);

    if (!pruneTombstones) {
      entry.status = "kept_opt_in";
      continue;
    }
    if (!oldEnough) {
      entry.status = "kept_recent";
      continue;
    }

    report.counts.tombstonesEligible += 1;
    if (!apply) {
      entry.status = "would_prune";
      removedForEmptyCheck.push(tomb.path);
      continue;
    }

    try {
      await fsp.unlink(tomb.path);
      entry.status = "pruned";
      report.counts.tombstonesPruned += 1;
      removedForEmptyCheck.push(tomb.path);
    } catch (e) {
      const msg = String(e?.message || e);
      entry.status = "error";
      entry.error = msg;
      report.errors.push({ path: tomb.path, code: e?.code || "UNLINK_ERROR", message: msg });
    }
  }

  if (pruneEmpty) {
    // On apply, empty-dir detection must reflect files that really disappeared, not planned ones.
    const removedFilesForPrune = apply
      ? removedForEmptyCheck.filter((p) => !fs.existsSync(p))
      : removedForEmptyCheck;
    await pruneEmptyDirs(root, state.dirs, {
      apply,
      protectedDirs: state.protectedDirs,
      removedFiles: removedFilesForPrune,
      report,
    });
    report.counts.emptyDirsRemoved = report.actions.emptyDirs.filter((e) => e.status === "removed").length;
  }

  report.ok = report.errors.length === 0;
  report.counts.errors = report.errors.length;
  return report;
}

const USAGE = `Verifier-Engine journal maintenance (dry-run by default)

Usage:
  node scripts/verifier-engine-maintenance.mjs [options]

Options:
  --apply                 actually archive/delete; without this nothing is changed
  --root <dir>            journal root (default: ~/.local/share/opencode/verifier-engine)
  --archive-dir <dir>     gzip archive destination (default: <root parent>/verifier-engine-archive)
  --retention-days <n>    age cutoff in days (default: 14)
  --lease-ttl-seconds <n> live-lease heartbeat window (default: 15)
  --prune-tombstones      opt-in: delete released lease tombstones older than retention
  --prune-empty-dirs      opt-in: delete empty directories under root
  --help                  show this help
`;

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e?.message || e) }, null, 2));
    return 2;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    const report = await runMaintenance(opts);
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e?.message || e) }, null, 2));
    return 1;
  }
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return samePath(fileURLToPath(import.meta.url), process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  process.exitCode = await main();
}
