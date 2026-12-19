// Multi-TUI collision proof (sandbox-only).
//
// These tests encode the behaviour the proposed multi-TUI fix claims: two supervisors
// sharing one journal must not reuse run IDs or seq numbers, and a second supervisor
// must not drive a run owned by a still-live first instance.
//
// They are written against the public core API + the existing fake runtime only.
import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor, orderedEvents } from "../core.mjs";
import {
  createFakeRuntime,
  createFakeClock,
  createMemoryJournal,
  createFakeFs,
  T,
  P,
} from "./fake-runtime.mjs";

// One supervisor with its own runtime/clock/fs but a caller-supplied journal.
function makeSupervisor({ instanceToken, journal, limits = {}, liveInstances, seed = 7 } = {}) {
  const clock = createFakeClock();
  const runtime = createFakeRuntime({ clock });
  const fs = createFakeFs();
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime, clock, journal, fs, limits, instanceToken, liveInstances, rand });
  runtime.attach((event) => core.onRuntime(event));
  return { core, runtime, clock, journal, fs, rand };
}

async function planAndStart(sup, tasks, owner = "root") {
  const planned = await sup.core.plan(owner, P(tasks));
  assert.equal(planned.ok, true, JSON.stringify(planned.errors));
  const started = await sup.core.start(owner, planned.planId);
  assert.equal(started.ok, true, JSON.stringify(started));
  return started.runId;
}

const stateOf = (sup, runId) => sup.core.snapshot(runId).tasks.map((t) => t.state);
const taskOf = (sup, runId, id) => sup.core.snapshot(runId).tasks.find((t) => t.id === id);

// ---------------------------------------------------------------- 1. run ID collisions

test("two supervisors on one journal get distinct run IDs and neither run wipes the other", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  const B = makeSupervisor({ instanceToken: "B", journal });

  const runA = await planAndStart(A, [T("a"), T("b")]);
  const runB = await planAndStart(B, [T("c"), T("d")]);

  assert.notEqual(runA, runB, `two supervisors produced the same run id ${runA}`);

  const created = [...journal.loadAll().values()].flat().filter((e) => e.kind === "run.created");
  assert.equal(created.length, 2, "the shared journal must hold two run.created events");
  assert.equal(new Set(created.map((e) => e.run)).size, 2, "the two run.created events must name different runs");
  assert.equal(created.find((e) => e.run === runA)?.instance, "A");
  assert.equal(created.find((e) => e.run === runB)?.instance, "B");

  // A third instance replays the shared journal: both runs must still own their own tasks.
  const C = makeSupervisor({ instanceToken: "C", journal: createMemoryJournal(), liveInstances: new Set(["A", "B"]) });
  await C.core.recover(journal.loadAll());
  assert.deepEqual(C.core.snapshot(runA)?.tasks.map((t) => t.id), ["a", "b"], "the first run's tasks were wiped");
  assert.deepEqual(C.core.snapshot(runB)?.tasks.map((t) => t.id), ["c", "d"]);
});

test("an instance token prefixes run and attempt ids, while legacy ids still replay", async () => {
  const A = makeSupervisor({ instanceToken: "A", journal: createMemoryJournal() });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  assert.match(runA, /^run_A_\d+$/);
  const started = A.journal.all().find((e) => e.kind === "attempt.started");
  assert.match(started.attempt, /^att_A_\d+$/);

  // A journal written by an older, untagged supervisor must still replay by its old ids.
  const legacy = makeSupervisor({ journal: createMemoryJournal() });
  const run1 = await planAndStart(legacy, [T("x"), T("y")]);
  assert.equal(run1, "run1");
  const rec = makeSupervisor({ instanceToken: "R", journal: createMemoryJournal() });
  await rec.core.recover(legacy.journal.loadAll());
  assert.deepEqual(rec.core.snapshot("run1")?.tasks.map((t) => t.id), ["x", "y"]);
  const legacyAtt = legacy.journal.all().find((e) => e.kind === "attempt.started").attempt;
  assert.match(legacyAtt, /^att\d+$/);
});

// ---------------------------------------------------------------- 2. seq collisions

test("orderedEvents keeps the same seq number from two different runs", () => {
  const events = [];
  for (const run of ["runA", "runB"]) for (let seq = 1; seq <= 3; seq++) events.push({ run, seq, kind: "signal", signal: "x", t: seq });
  const ordered = orderedEvents(events);
  assert.equal(ordered.length, 6, "orderedEvents dropped events that share a seq across runs");
  assert.deepEqual(
    ordered.map((e) => `${e.run}:${e.seq}`).sort(),
    ["runA:1", "runA:2", "runA:3", "runB:1", "runB:2", "runB:3"],
  );
});

test("the global journal key is per instance", async () => {
  const source = createMemoryJournal();
  source.append("_global", { seq: 1, t: 1000, kind: "signal", signal: "boot" });
  const A = makeSupervisor({ instanceToken: "A", journal: createMemoryJournal() });
  await A.core.recover(source.loadAll());
  assert.ok(A.journal.loadAll().has("_global_A"), "a tokenized instance must not write the shared _global file");
});

// ---------------------------------------------------------------- 3. recovery / scheduling

test("a second supervisor neither interrupts a live foreign run nor schedules its queued work", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal, limits: { global_limit: 1 } });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.equal(A.runtime.sessions.length, 1);
  assert.deepEqual(stateOf(A, runA), ["active", "queued", "queued"]);

  const B = makeSupervisor({
    instanceToken: "B",
    journal: createMemoryJournal(),
    limits: { global_limit: 1 },
    liveInstances: new Set(["A"]),
  });
  await B.core.recover(journal.loadAll());

  assert.equal(taskOf(B, runA, "a").attemptState, "working", "a live foreign attempt was interrupted");
  await B.core.schedule();
  assert.equal(B.runtime.sessions.length, 0, "the second supervisor launched the first run's queued tasks");
  assert.deepEqual(stateOf(B, runA), ["active", "queued", "queued"]);
});

test("after recovery a supervisor still schedules its own run while leaving the foreign run alone", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal, limits: { global_limit: 1 } });
  const runA = await planAndStart(A, [T("a"), T("b")]);

  const B = makeSupervisor({
    instanceToken: "B",
    journal: createMemoryJournal(),
    limits: { global_limit: 5 },
    liveInstances: new Set(["A"]),
  });
  await B.core.recover(journal.loadAll());
  const runB = await planAndStart(B, [T("x"), T("y")]);

  assert.notEqual(runA, runB);
  assert.equal(B.runtime.sessions.length, 2, "the supervisor's own run did not schedule");
  assert.deepEqual(stateOf(B, runB), ["active", "active"]);
  assert.deepEqual(stateOf(B, runA), ["active", "queued"], "the foreign run's queue was touched");
});

test("a different token does not recover a dead foreign run (strict ownership, not liveness)", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal, limits: { global_limit: 1 } });
  const runA = await planAndStart(A, [T("a"), T("b")]);

  const B = makeSupervisor({
    instanceToken: "B",
    journal: createMemoryJournal(),
    limits: { global_limit: 5 },
    liveInstances: new Set(), // A is not known to be alive - and it must not matter
  });
  await B.core.recover(journal.loadAll());
  // Strict rule: a different token never mutates a foreign run, live or dead.
  assert.equal(taskOf(B, runA, "a").attemptState, "working", "a dead foreign run was recovered by a different token");
  await B.core.schedule();
  // The instance tag keeps the scheduler out of the foreign namespace.
  assert.equal(B.runtime.sessions.length, 0);
  assert.deepEqual(stateOf(B, runA), ["active", "queued"], "a dead foreign run's task state was changed");
});

// ---------------------------------------------------------------- 4. stable token / legacy

test("a stable token lets a restarted supervisor reclaim and schedule its own queued run", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal, limits: { global_limit: 1 } });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.match(runA, /^run_A_1$/, "a stable token names the run under the instance");
  assert.equal(A.runtime.sessions.length, 1);
  assert.deepEqual(stateOf(A, runA), ["active", "queued", "queued"]);

  const A2 = makeSupervisor({
    instanceToken: "A", // same stable token, new process
    journal: createMemoryJournal(),
    limits: { global_limit: 1 },
  });
  await A2.core.recover(journal.loadAll());

  assert.equal(A2.core.snapshot(runA)?.tasks.length, 3, "A2 must recognise the replayed run as its own");
  assert.equal(taskOf(A2, runA, "a").attemptState, "interrupted", "a dead instance's working attempt is recovered");
  await A2.core.schedule();
  assert.equal(A2.runtime.sessions.length, 1, "A2 did not resume its own queued work");
  assert.deepEqual(stateOf(A2, runA), ["failed", "active", "queued"]);
  const runA2 = await planAndStart(A2, [T("x"), T("y")]);
  assert.equal(runA2, "run_A_2", "the restarted supervisor must continue its own run counter");
});

test("a different token never schedules another instance's queued run, even when it thinks it is dead", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal, limits: { global_limit: 1 } });
  const runA = await planAndStart(A, [T("a"), T("b"), T("c")]);
  assert.deepEqual(stateOf(A, runA), ["active", "queued", "queued"]);

  const B = makeSupervisor({
    instanceToken: "B",
    journal: createMemoryJournal(),
    limits: { global_limit: 5 },
    liveInstances: new Set(), // no lease: B treats A as dead
  });
  await B.core.recover(journal.loadAll());
  await B.core.schedule();

  assert.equal(B.runtime.sessions.length, 0, "B scheduled A's queued work");
  assert.equal(taskOf(B, runA, "a").attemptState, "working", "B interrupted a dead foreign attempt");
  assert.deepEqual(stateOf(B, runA), ["active", "queued", "queued"]);
  const created = [...journal.loadAll().values()].flat().find((e) => e.kind === "run.created" && e.run === runA);
  assert.equal(created.instance, "A");
});

test("a legacy run with no run.instance is replayed but not scheduled by a tokenized supervisor (strict block rule)", async () => {
  const legacy = makeSupervisor({ journal: createMemoryJournal(), limits: { global_limit: 1 } });
  const run1 = await planAndStart(legacy, [T("a"), T("b"), T("c")]);
  assert.equal(run1, "run1");

  // Simulate an old journal line: remove the instance field the current code would write.
  const map = legacy.journal.loadAll();
  const created = map.get("run1").find((e) => e.kind === "run.created");
  delete created.instance;
  assert.equal("instance" in created, false, "the fixture must look like an old journal");

  const R = makeSupervisor({
    instanceToken: "R",
    journal: createMemoryJournal(),
    limits: { global_limit: 5 },
    liveInstances: new Set(),
  });
  await R.core.recover(map);
  assert.deepEqual(R.core.snapshot("run1")?.tasks.map((t) => t.id), ["a", "b", "c"], "the legacy run must still replay");
  await R.core.schedule();
  assert.equal(R.runtime.sessions.length, 0, "a tokenized supervisor silently scheduled a legacy run");
  // A legacy run has instance null, which is not R's token, so strict ownership leaves it alone too.
  assert.equal(taskOf(R, "run1", "a").attemptState, "working", "R mutated a legacy run it does not own");
  assert.deepEqual(stateOf(R, "run1"), ["active", "queued", "queued"]);
});
