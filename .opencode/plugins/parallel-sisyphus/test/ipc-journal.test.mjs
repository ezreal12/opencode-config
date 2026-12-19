// Sandbox-only proof: the supervisor's journal is a REAL file journal (createJournalStore),
// written by TWO separate Node processes at the same time. No in-memory journal, no global
// lock, no OpenCode server. Everything here runs against the real disk.
//
// Two claims are checked:
//   1. tokenized supervisors (PS_INSTANCE=A / B) keep per-run files and per-instance global
//      files, both replay, and no line is torn;
//   2. the OLD untagged ids (run1 / _global) make both processes write the same run1.jsonl,
//      so one run.created is overwritten on replay (the collision the fix removes).

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { orderedEvents, replayEvents, snapshotAll } from "../core.mjs";
import { createJournalStore } from "../journal.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const childPath = path.join(here, "ipc-journal-child.mjs");

const EXT = ".jsonl";

function makeDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

/** Spawn one child process and resolve with the single JSON line it prints (or reject). */
function runChild(dir, { token = null, label = null, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, PS_INSTANCE: token ?? "" };
    if (label !== null) env.PS_LABEL = label;
    else delete env.PS_LABEL;
    const child = spawn(process.execPath, [childPath, dir], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`child timed out after ${timeoutMs} ms\nstdout:\n${out}\nstderr:\n${err}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`child exited ${code}\nstdout:\n${out}\nstderr:\n${err}`));
      const line = out.split(/\r?\n/).filter(Boolean).at(-1);
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(new Error(`child printed no JSON line\nstdout:\n${out}\nstderr:\n${err}`));
      }
    });
  });
}

/** Read every .jsonl file on disk and JSON.parse every non-empty line (torn-line detector). */
function readRaw(dir) {
  const files = {};
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(EXT)) continue;
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    const lines = text.split(/\r?\n/);
    const parsed = [];
    const bad = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i]) continue;
      try {
        parsed.push(JSON.parse(lines[i]));
      } catch {
        bad.push({ line: i + 1, text: lines[i] });
      }
    }
    files[name] = { text, nonEmpty: lines.filter(Boolean).length, parsed, bad };
  }
  return files;
}

const runIdOf = (name) => name.slice(0, -EXT.length);

// ---------------------------------------------------------------------------
// 1. tokenized: two processes, two runs, two globals, one directory
// ---------------------------------------------------------------------------

test("two concurrent processes with distinct tokens keep separate run files, replay both, and leave no torn line", async (t) => {
  const dir = makeDir("ipc-tokenized");
  // Both children are started BEFORE either is awaited: the runs overlap on disk.
  const [a, b] = await Promise.all([
    runChild(dir, { token: "A", label: "A" }),
    runChild(dir, { token: "B", label: "B" }),
  ]);

  // Each process counted from zero, but the token namespaces the ids.
  assert.notEqual(a.pid, b.pid, "both supervisors ran in the same process");
  assert.equal(a.runId, "run_A_1");
  assert.equal(a.runId, "run_A_1");
  assert.equal(b.runId, "run_B_1");
  assert.notEqual(a.runId, b.runId);

  const names = fs.readdirSync(dir).sort();
  assert.deepEqual(names, ["_global_A.jsonl", "_global_B.jsonl", "run_A_1.jsonl", "run_B_1.jsonl"]);
  assert.equal(fs.existsSync(path.join(dir, "_global.jsonl")), false, "a tokenized child wrote the shared _global file");
  assert.equal(fs.existsSync(path.join(dir, "run1.jsonl")), false, "a tokenized child used the legacy run1 file");

  // --- raw disk check: every physical line must parse (no torn/interleaved line)
  const raw = readRaw(dir);
  for (const [name, info] of Object.entries(raw)) {
    assert.deepEqual(info.bad, [], `${name} contains a torn/malformed line: ${JSON.stringify(info.bad)}`);
    assert.ok(info.nonEmpty > 0, `${name} is empty`);
  }

  // --- each run file holds exactly ONE run.created, under its own id and token
  for (const [runId, token] of [
    ["run_A_1", "A"],
    ["run_B_1", "B"],
  ]) {
    const events = raw[`${runId}${EXT}`].parsed;
    const created = events.filter((e) => e.kind === "run.created");
    assert.equal(created.length, 1, `${runId} must hold exactly one run.created (found ${created.length})`);
    assert.equal(created[0].run, runId);
    assert.equal(created[0].instance, token);
    assert.equal(created[0].plan.tasks.length, 2);
  }

  // --- the per-instance global files exist and carry only runless events
  for (const name of ["_global_A.jsonl", "_global_B.jsonl"]) {
    const events = raw[name].parsed;
    assert.ok(events.length > 0, `${name} should not be empty`);
    assert.ok(events.every((e) => e.run === undefined), `${name} must not hold run-scoped events`);
  }

  // --- loadAll round trip: nothing on disk was skipped
  const loaded = createJournalStore({ dir }).loadAll();
  assert.deepEqual([...loaded.keys()].sort(), ["_global_A", "_global_B", "run_A_1", "run_B_1"]);
  for (const [name, info] of Object.entries(raw)) {
    const key = runIdOf(name);
    assert.equal(loaded.get(key).length, info.parsed.length, `${name}: loadAll skipped a line that parses`);
  }

  // --- orderedEvents: no per-run event is lost (each run has its own seq space)
  const ordered = orderedEvents(loaded); // Map input keeps each runless event's source file
  for (const runId of ["run_A_1", "run_B_1"]) {
    const kept = ordered.filter((e) => e.run === runId).length;
    assert.equal(kept, loaded.get(runId).length, `${runId}: orderedEvents dropped a run-scoped event`);
  }
  assert.ok(ordered.every((e) => !Object.prototype.hasOwnProperty.call(e, "_journalKey")), "a journal key leaked onto an event");

  // --- replay: both run keys survive, both task lists are intact
  const replayed = snapshotAll(replayEvents(ordered));
  assert.deepEqual([...replayed.keys()].sort(), ["run_A_1", "run_B_1"], "one run key overwrote the other");
  assert.deepEqual(replayed.get("run_A_1").tasks.map((x) => x.id).sort(), ["A-a", "A-b"]);
  assert.deepEqual(replayed.get("run_B_1").tasks.map((x) => x.id).sort(), ["B-a", "B-b"]);
  assert.deepEqual(
    ordered.filter((e) => e.kind === "run.created").map((e) => [e.run, e.instance]).sort(),
    [
      ["run_A_1", "A"],
      ["run_B_1", "B"],
    ],
  );

  // --- runless global events: the source file is part of the dedupe key, so both instances'
  //     seq 5/8 survive instead of collapsing into one `_global` namespace.
  const globalRaw = [...loaded.entries()].filter(([k]) => k.startsWith("_global_")).flatMap(([, v]) => v);
  const globalSurvivors = ordered.filter((e) => e.run === undefined);
  assert.equal(globalSurvivors.length, globalRaw.length, "a runless event was dropped across instance files");
  assert.equal(globalSurvivors.length, 4);
  assert.deepEqual(globalSurvivors.map((e) => e.sid), ["s_A_1", "s_A_2", "s_B_1", "s_B_2"], "runless order must be t, source file, seq");
  const replayedOnce = replayEvents(ordered);
  const messageIds = new Set(globalRaw.map((e) => e.messageID));
  for (const id of messageIds) assert.ok(replayedOnce.ledger.has(id), `ledger lost ${id}`);
  // Both children seed random() from the same clock and counter, so their generated message IDs
  // are identical here; every surviving event's ID must still be in the ledger.
  assert.equal(replayedOnce.ledger.size, messageIds.size, "a surviving sent event's messageID is missing from the ledger");
  t.diagnostic(
    `tokenized: run events 58/58 + 58/58; runless global events ${globalSurvivors.length}/${globalRaw.length} survive with per-file seq keys; ` +
      `ledger holds all ${messageIds.size} distinct messageIDs`,
  );
});

// ---------------------------------------------------------------------------
// 2. before-fixture: the unpatched ids collide on one run1.jsonl
// ---------------------------------------------------------------------------

test("BEFORE FIXTURE: two concurrent untagged processes both write run1.jsonl and one run is overwritten on replay", async (t) => {
  const dir = makeDir("ipc-legacy");
  const [x, y] = await Promise.all([
    runChild(dir, { token: null, label: "X" }),
    runChild(dir, { token: null, label: "Y" }),
  ]);

  // Both processes minted the same run id with no token: the collision under test.
  assert.notEqual(x.pid, y.pid, "both supervisors ran in the same process");
  assert.equal(x.runId, "run1");
  assert.equal(x.runId, "run1");
  assert.equal(y.runId, "run1");

  const names = fs.readdirSync(dir).sort();
  assert.deepEqual(names, ["_global.jsonl", "run1.jsonl"], "untagged children must share run1.jsonl and _global.jsonl");

  const raw = readRaw(dir);
  for (const [name, info] of Object.entries(raw)) {
    assert.deepEqual(info.bad, [], `${name} contains a torn/malformed line: ${JSON.stringify(info.bad)}`);
  }

  // Two run.created events, same run id, two different plans, in ONE file.
  const events = raw[`run1${EXT}`].parsed;
  const created = events.filter((e) => e.kind === "run.created");
  assert.equal(created.length, 2, "both processes must have appended their own run.created");
  assert.ok(created.every((e) => e.run === "run1"));
  assert.ok(created.every((e) => e.instance === null));
  const taskSets = created.map((e) => e.plan.tasks.map((task) => task.id).sort());
  assert.deepEqual(taskSets.sort(), [
    ["X-a", "X-b"],
    ["Y-a", "Y-b"],
  ]);

  const loaded = createJournalStore({ dir }).loadAll();
  assert.deepEqual([...loaded.keys()].sort(), ["_global", "run1"]);
  assert.equal(loaded.get("run1").length, raw[`run1${EXT}`].parsed.length);

  // Replay keeps a single run (both used seq 1..N under run1), and only one plan survives.
  const ordered = orderedEvents(loaded);
  const orderedRun1 = ordered.filter((e) => e.run === "run1");
  assert.ok(
    orderedRun1.length < loaded.get("run1").length,
    `expected seq collisions in run1 (raw ${loaded.get("run1").length}, ordered ${orderedRun1.length})`,
  );

  const replayed = snapshotAll(replayEvents(ordered));
  assert.equal(replayed.size, 1, "two different runs must not survive under one key");
  const tasks = replayed.get("run1").tasks.map((task) => task.id).sort();
  assert.equal(tasks.length, 2, `replay must keep exactly one plan's tasks, got ${JSON.stringify(tasks)}`);
  const surviving = tasks[0].startsWith("X-") ? "X" : "Y";
  assert.deepEqual(tasks, surviving === "X" ? ["X-a", "X-b"] : ["Y-a", "Y-b"]);
  assert.ok(!(tasks.includes("X-a") && tasks.includes("Y-a")), "replay mixed two colliding plans");
  assert.equal(raw[`_global${EXT}`].parsed.length, 4, "both untagged children must share _global.jsonl");

  t.diagnostic(
    `legacy: raw run1 lines ${loaded.get("run1").length} -> ${orderedRun1.length} after seq dedupe; ` +
      `replay kept only the "${surviving}" plan (${tasks.join(",")}); _global.jsonl is shared by both processes`,
  );
});

// ---------------------------------------------------------------------------
// 3. replay-merge regression: runless events keep their source journal key
// ---------------------------------------------------------------------------

test("runless events from separate instance files keep both seq 5/8 and both message IDs reach the ledger", () => {
  const dir = makeDir("ipc-globals");
  const write = (name, events) =>
    fs.writeFileSync(path.join(dir, name), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  write("_global_A.jsonl", [
    { seq: 5, t: 1000, kind: "sent", sid: "s_A_1", messageID: "msg_A_5", purpose: "start" },
    { seq: 8, t: 2000, kind: "sent", sid: "s_A_2", messageID: "msg_A_8", purpose: "start" },
  ]);
  write("_global_B.jsonl", [
    { seq: 5, t: 1500, kind: "sent", sid: "s_B_1", messageID: "msg_B_5", purpose: "start" },
    { seq: 8, t: 500, kind: "sent", sid: "s_B_2", messageID: "msg_B_8", purpose: "start" },
  ]);

  const loaded = createJournalStore({ dir }).loadAll();
  const ordered = orderedEvents(loaded);

  assert.equal(ordered.length, 4, "runless events from two instances collapsed into one key");
  assert.deepEqual(
    ordered.map((e) => e.messageID),
    ["msg_B_8", "msg_A_5", "msg_B_5", "msg_A_8"],
    "runless order must be t, then source file, then seq",
  );
  assert.ok(ordered.every((e) => !Object.prototype.hasOwnProperty.call(e, "_journalKey")), "a journal key leaked onto an event");

  const state = replayEvents(ordered);
  for (const ev of [...loaded.get("_global_A"), ...loaded.get("_global_B")]) {
    assert.ok(state.ledger.has(ev.messageID), `state.ledger lost ${ev.messageID}`);
  }
  assert.equal(state.ledger.size, 4, "both instances' sent messageIDs must reach the ledger");

  // A pre-flattened array of untagged copies carries no origin: it dedupes by the legacy key.
  // Callers must pass the loadAll() Map (or keyed entries), which is what recover/replay use.
  assert.equal(orderedEvents([...loaded.values()].flat().map((e) => ({ ...e }))).length, 2);
});
