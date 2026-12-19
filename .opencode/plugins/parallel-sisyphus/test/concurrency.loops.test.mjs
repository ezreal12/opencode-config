// Cross-instance action tests for the ungated supervisor loops (sandbox-only).
//
// Two supervisors with different instance tokens share ONE memory journal.
// `liveInstances: new Set(["A"])` tells B that A is still alive. Each test proves
// that a global loop B runs on its tick (or at recover) does NOT act on A's Run.
//
// Written against the public core API + the existing fake runtime only.
import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor } from "../core.mjs";
import {
  createFakeRuntime,
  createFakeClock,
  createMemoryJournal,
  createFakeFs,
  T,
  P,
} from "./fake-runtime.mjs";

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

/** Advance a supervisor's own fake clock and run one tick per slice (like the harness advance). */
async function advance(sup, ms, step = 5_000) {
  const end = sup.clock.now() + ms;
  while (sup.clock.now() < end) {
    sup.clock.jump(Math.min(step, end - sup.clock.now()));
    await sup.core.tick();
  }
}

const sidOf = (sup, runId, taskId) => sup.core.snapshot(runId).tasks.find((t) => t.id === taskId).sid;
const signals = (journal, signal, runId) =>
  journal.all().filter((e) => e.kind === "signal" && e.signal === signal && (runId === undefined || e.run === runId));

// ---------------------------------------------------------------- 1. escalate

test("escalate: B does not journal subtree_unresolved for A's run", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  // A top-level run with an orchestrate task, then a sub-run owned by that task's session,
  // so the blocked signal has a parent to climb to.
  const runA1 = await planAndStart(A, [T("orch", { profile: "orchestrate", write_scope: ["src/**"] }), T("idle1")]);
  const sidOrch = sidOf(A, runA1, "orch");
  const runA2 = await planAndStart(A, [T("c1"), T("c2")], sidOrch);
  const sidC1 = sidOf(A, runA2, "c1");
  const reported = await A.core.report(sidC1, { kind: "blocked", text: "need a decision" });
  assert.equal(reported.ok, true, JSON.stringify(reported));

  // A is alive; B replays the journal and ticks past escalate_after.
  const B = makeSupervisor({ instanceToken: "B", journal, liveInstances: new Set(["A"]) });
  await B.core.recover(journal.loadAll());
  await advance(B, 200_000);

  assert.equal(signals(journal, "subtree_unresolved", runA1).length, 0, "B escalated A's unresolved problem into A's run journal");
  assert.equal(signals(journal, "subtree_unresolved").length, 0, "B journaled a subtree_unresolved signal for A");
});

// ---------------------------------------------------------------- 2. ctlSweep

test("ctlSweep: B does not journal control_unseen for A's queued control", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  const sidA = sidOf(A, runA, "a");
  const queued = await A.core.control("root", runA, "a", "note", "look here");
  assert.equal(queued.ok, true, JSON.stringify(queued));

  const B = makeSupervisor({ instanceToken: "B", journal, liveInstances: new Set(["A"]) });
  await B.core.recover(journal.loadAll());
  await advance(B, 120_000);

  assert.equal(signals(journal, "control_unseen", runA).length, 0, "B swept A's control and journaled control_unseen for A's run");
});

// ---------------------------------------------------------------- 3. serveOwners

test("serveOwners: B does not prompt A's owner session", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  const sidA = sidOf(A, runA, "a");
  await A.core.report(sidA, { kind: "blocked", text: "stuck" });

  const B = makeSupervisor({ instanceToken: "B", journal, liveInstances: new Set(["A"]) });
  await B.core.recover(journal.loadAll());
  await B.core.tick();

  assert.equal(B.runtime.promptsTo("root").length, 0, "B prompted A's owner session");
});

// ---------------------------------------------------------------- 4. sweepOrphans

test("sweepOrphans: B does not change a live A's run state when A's owner looks lost", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  assert.equal(A.core.snapshot(runA).state, "running");

  const B = makeSupervisor({ instanceToken: "B", journal, limits: { orphan_after: 60_000 }, liveInstances: new Set(["A"]) });
  await B.core.recover(journal.loadAll());
  // To B the owner session is gone, so sweepOrphans would consider the run orphaned.
  await B.runtime.emit({ sid: "root", type: "session_deleted" });
  await advance(B, 90_000);

  assert.equal(B.core.snapshot(runA).state, "running", "B changed a live A run's state");
  assert.equal(
    journal.all().filter((e) => e.kind === "run.state" && e.run === runA && e.state === "orphaned").length,
    0,
    "B journaled an orphaned transition for A's run",
  );
});

// ---------------------------------------------------------------- 5. fireTimers

test("fireTimers: B does not abort, prompt, or signal A's attempt while A is live", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  const sidA = sidOf(A, runA, "a");
  // A arms a stop timer (control.queued stop also sets att.stopRequested in the journal).
  const stopped = await A.core.control("root", runA, "a", "stop");
  assert.equal(stopped.ok, true, JSON.stringify(stopped));

  const B = makeSupervisor({ instanceToken: "B", journal, liveInstances: new Set(["A"]) });
  await B.core.recover(journal.loadAll());
  const beforePrompts = B.runtime.promptsTo(sidA).length;
  const beforeAborts = B.runtime.aborted().length;
  const beforeFailed = signals(journal, "failed", runA).length;
  await advance(B, 120_000);

  assert.equal(B.runtime.aborted().length, beforeAborts, "B aborted A's session");
  assert.equal(B.runtime.promptsTo(sidA).length, beforePrompts, "B prompted A's attempt");
  assert.equal(signals(journal, "failed", runA).length, beforeFailed, "B signalled A's attempt");
});
