import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "./verifier-engine-maintenance.mjs";

const SCRIPT = fileURLToPath(new URL("./verifier-engine-maintenance.mjs", import.meta.url));
const DAY_MS = 86_400_000;

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value) + "\n", "utf8");
}

function writeOld(file, content, ageDays = 20, now = Date.now()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
  const old = new Date(now - ageDays * DAY_MS);
  fs.utimesSync(file, old, old);
}

function makeFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "verifier-engine-maintenance-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const root = path.join(base, "root");
  const archiveDir = path.join(base, "archive");
  const workspace = path.join(root, "ws-a");
  const instances = path.join(workspace, "_instances");
  const now = Date.now();

  const liveJournal = path.join(workspace, "run_inst_live_1.jsonl");
  const oldGlobal = path.join(workspace, "_global_inst_stale.jsonl");
  const oldRun = path.join(workspace, "run_inst_stale_2.jsonl");
  const recentJournal = path.join(workspace, "recent.jsonl");
  const tokenFile = path.join(workspace, "_instance-token");
  const liveLease = path.join(instances, "live.json");
  const oldTombstone = path.join(instances, "released-old.json");
  const recentTombstone = path.join(instances, "released-recent.json");

  fs.mkdirSync(path.join(instances, "_claims"), { recursive: true });
  writeOld(liveJournal, '{"event":"live-run"}\n', 20, now);
  writeOld(oldGlobal, '{"event":"old-global"}\n'.repeat(50), 20, now);
  writeOld(oldRun, '{"event":"old-run"}\n'.repeat(25), 20, now);
  fs.writeFileSync(recentJournal, '{"event":"recent"}\n', "utf8");

  fs.writeFileSync(tokenFile, JSON.stringify({ token: "inst_live", savedAt: now }) + "\n", "utf8");
  writeJson(liveLease, {
    token: "inst_live",
    pid: process.pid,
    startedAt: now,
    heartbeatAt: now,
    generation: 0,
    released: false,
  });
  writeJson(oldTombstone, {
    token: "inst_old",
    pid: 999999,
    heartbeatAt: now - 20 * DAY_MS,
    generation: 3,
    released: true,
    releasedAt: now - 20 * DAY_MS,
  });
  writeJson(recentTombstone, {
    token: "inst_recent",
    pid: 999999,
    heartbeatAt: now,
    generation: 1,
    released: true,
    releasedAt: now,
  });

  const onlyOldDir = path.join(root, "only-old");
  const onlyOldFile = path.join(onlyOldDir, "run_old_1.jsonl");
  writeOld(onlyOldFile, '{"event":"only-old"}\n', 20, now);

  const emptyA = path.join(root, "empty-a");
  const emptyB = path.join(emptyA, "empty-b");
  fs.mkdirSync(emptyB, { recursive: true });

  return {
    base,
    root,
    archiveDir,
    workspace,
    instances,
    now,
    files: {
      liveJournal,
      oldGlobal,
      oldRun,
      recentJournal,
      tokenFile,
      liveLease,
      oldTombstone,
      recentTombstone,
      onlyOldDir,
      onlyOldFile,
    },
    dirs: { onlyOldDir, emptyA, emptyB },
  };
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

function parseReport(proc) {
  assert.equal(proc.stderr, "", `expected empty stderr, got: ${proc.stderr}`);
  return JSON.parse(proc.stdout);
}

test("parseArgs defaults to dry-run, 14 days, and the default root", () => {
  const homedir = path.join(os.tmpdir(), "fake-home");
  const opts = parseArgs([], { homedir });
  assert.equal(opts.apply, false);
  assert.equal(opts.retentionDays, 14);
  assert.equal(opts.root, path.resolve(homedir, ".local", "share", "opencode", "verifier-engine"));
  assert.equal(opts.archiveDir, path.resolve(path.dirname(opts.root), "verifier-engine-archive"));
  assert.equal(opts.pruneTombstones, false);
  assert.equal(opts.pruneEmptyDirs, false);
});

test("default dry-run plans work but changes nothing even with opt-in flags", (t) => {
  const f = makeFixture(t);
  const proc = runCli([
    "--root", f.root,
    "--archive-dir", f.archiveDir,
    "--prune-tombstones",
    "--prune-empty-dirs",
  ]);
  assert.equal(proc.status, 0);
  const report = parseReport(proc);

  assert.equal(report.ok, true);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.counts.journalFilesEligible, 3);
  assert.equal(report.counts.liveJournalFilesSkipped, 1);
  assert.equal(report.counts.tombstonesEligible, 1);

  for (const file of [
    f.files.liveJournal,
    f.files.oldGlobal,
    f.files.oldRun,
    f.files.recentJournal,
    f.files.tokenFile,
    f.files.liveLease,
    f.files.oldTombstone,
    f.files.recentTombstone,
    f.files.onlyOldFile,
  ]) {
    assert.equal(fs.existsSync(file), true, `dry-run touched ${file}`);
  }
  assert.equal(fs.existsSync(f.archiveDir), false, "dry-run must not create the archive directory");
  assert.equal(fs.existsSync(f.dirs.emptyA), true);
  assert.equal(fs.existsSync(f.dirs.emptyB), true);
  assert.equal(fs.existsSync(f.dirs.onlyOldDir), true);

  const archiveStatuses = new Map(report.actions.archives.map((a) => [a.relative, a.status]));
  assert.equal(archiveStatuses.get("ws-a/_global_inst_stale.jsonl"), "would_archive");
  assert.equal(archiveStatuses.get("ws-a/run_inst_stale_2.jsonl"), "would_archive");
  assert.equal(archiveStatuses.get("only-old/run_old_1.jsonl"), "would_archive");
  assert.equal(archiveStatuses.has("ws-a/run_inst_live_1.jsonl"), false, "live-token journal must be skipped");

  const tomb = new Map(report.actions.tombstones.map((x) => [path.basename(x.path), x.status]));
  assert.equal(tomb.get("released-old.json"), "would_prune");
  assert.equal(tomb.get("released-recent.json"), "kept_recent");

  const empty = new Set(report.actions.emptyDirs.map((x) => x.relative));
  assert.equal(empty.has("empty-a/empty-b"), true);
  assert.equal(empty.has("empty-a"), true);
  assert.equal(empty.has("only-old"), true);
});

test("--apply gzips old journals, deletes sources only after archiving, and preserves protected files", (t) => {
  const f = makeFixture(t);
  const tokenBefore = fs.readFileSync(f.files.tokenFile);
  const liveLeaseBefore = fs.readFileSync(f.files.liveLease);

  const proc = runCli([
    "--root", f.root,
    "--archive-dir", f.archiveDir,
    "--retention-days", "14",
    "--apply",
  ]);
  assert.equal(proc.status, 0);
  const report = parseReport(proc);

  assert.equal(report.ok, true);
  assert.equal(report.mode, "apply");
  assert.equal(report.counts.archivesCreated, 3);
  assert.equal(report.errors.length, 0);


  // Sources were deleted after successful archive.
  assert.equal(fs.existsSync(f.files.oldGlobal), false);
  assert.equal(fs.existsSync(f.files.oldRun), false);
  assert.equal(fs.existsSync(f.files.onlyOldFile), false);

  // Archive paths mirror the root layout and decompress to the original bytes.
  const oldGlobalArchive = path.join(f.archiveDir, "ws-a", "_global_inst_stale.jsonl.gz");
  const oldRunArchive = path.join(f.archiveDir, "ws-a", "run_inst_stale_2.jsonl.gz");
  const onlyOldArchive = path.join(f.archiveDir, "only-old", "run_old_1.jsonl.gz");
  assert.equal(
    zlib.gunzipSync(fs.readFileSync(oldGlobalArchive)).toString("utf8"),
    '{"event":"old-global"}\n'.repeat(50),
  );
  assert.equal(
    zlib.gunzipSync(fs.readFileSync(oldRunArchive)).toString("utf8"),
    '{"event":"old-run"}\n'.repeat(25),
  );
  assert.equal(
    zlib.gunzipSync(fs.readFileSync(onlyOldArchive)).toString("utf8"),
    '{"event":"only-old"}\n',
  );

  // Live-token journal, recent journal, and protected lease/token files stay byte-for-byte intact.
  assert.equal(fs.existsSync(f.files.liveJournal), true);
  assert.equal(fs.existsSync(f.files.recentJournal), true);
  assert.deepEqual(fs.readFileSync(f.files.tokenFile), tokenBefore);
  assert.deepEqual(fs.readFileSync(f.files.liveLease), liveLeaseBefore);
  assert.equal(fs.existsSync(f.files.oldTombstone), true, "tombstone cleanup is opt-in");
  assert.equal(fs.existsSync(f.files.recentTombstone), true);

  // Empty-directory cleanup is also opt-in.
  assert.equal(fs.existsSync(f.dirs.emptyA), true);
  assert.equal(fs.existsSync(f.dirs.onlyOldDir), true);
});

test("tombstone and empty-directory cleanup happen only when explicitly enabled", (t) => {
  const f = makeFixture(t);
  const liveLeaseBefore = fs.readFileSync(f.files.liveLease);

  const proc = runCli([
    "--root", f.root,
    "--archive-dir", f.archiveDir,
    "--apply",
    "--prune-tombstones",
    "--prune-empty-dirs",
  ]);
  assert.equal(proc.status, 0);
  const report = parseReport(proc);
  assert.equal(report.ok, true);
  assert.equal(report.counts.tombstonesPruned, 1);
  assert.ok(report.counts.emptyDirsRemoved >= 3, `expected empty dirs removed, got ${report.counts.emptyDirsRemoved}`);

  assert.equal(fs.existsSync(f.files.oldTombstone), false);
  assert.equal(fs.existsSync(f.files.recentTombstone), true, "recent tombstone is inside retention");
  assert.equal(fs.existsSync(f.files.liveLease), true);
  assert.deepEqual(fs.readFileSync(f.files.liveLease), liveLeaseBefore);

  assert.equal(fs.existsSync(f.dirs.emptyB), false);
  assert.equal(fs.existsSync(f.dirs.emptyA), false);
  assert.equal(fs.existsSync(f.dirs.onlyOldDir), false);
  assert.equal(fs.existsSync(f.root), true, "root itself must never be removed");
});

test("archive failure leaves the source untouched and returns nonzero", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "verifier-engine-maintenance-fail-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const root = path.join(base, "root");
  const source = path.join(root, "ws", "old.jsonl");
  writeOld(source, '{"event":"must-survive"}\n');

  const blocker = path.join(base, "archive-is-a-file");
  fs.writeFileSync(blocker, "not a directory", "utf8");

  const proc = runCli(["--root", root, "--archive-dir", blocker, "--apply"]);
  assert.notEqual(proc.status, 0);
  const report = parseReport(proc);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.code === "ARCHIVE_ERROR"));
  assert.equal(fs.existsSync(source), true, "source must remain when archive creation fails");
  assert.equal(fs.readFileSync(source, "utf8"), '{"event":"must-survive"}\n');
});

test("existing archive target is never overwritten and keeps the source", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "verifier-engine-maintenance-conflict-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const root = path.join(base, "root");
  const archiveDir = path.join(base, "archive");
  const source = path.join(root, "ws", "old.jsonl");
  const target = path.join(archiveDir, "ws", "old.jsonl.gz");
  writeOld(source, '{"event":"new"}\n');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "pre-existing archive", "utf8");

  const proc = runCli(["--root", root, "--archive-dir", archiveDir, "--apply"]);
  assert.notEqual(proc.status, 0);
  const report = parseReport(proc);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.code === "ARCHIVE_ERROR"));
  assert.equal(fs.existsSync(source), true);
  assert.equal(fs.readFileSync(target, "utf8"), "pre-existing archive");
});

test("invalid retention value is a CLI error", () => {
  const proc = runCli(["--retention-days", "-1"]);
  assert.equal(proc.status, 2);
  const report = parseReport(proc);
  assert.equal(report.ok, false);
});
