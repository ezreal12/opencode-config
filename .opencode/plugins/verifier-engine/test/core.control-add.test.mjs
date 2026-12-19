// Unit tests for vs_control action "add" (2026-12-07 parallel-fanout decisions §6-E, wave 2 task w3):
//   S1 running run + 3 added tasks (with max_concurrent raised) start up to the slot limit
//   S2 a new task whose after names an EXISTING task waits, then starts when it completes
//   S3 two new tasks that depend on each other resolve through resolveDependencies
//   S4 a cyclic after is refused (after_cycle)
//   S5 an add that would exceed a budget cap is refused (budget_exhausted)
//   S6 an add to a finished Run is refused (run_not_addable)
//   S7 duplicate ids are refused (duplicate_task_id, against existing and within the batch)
//   S8 a verify-profile task is refused (add_verify_forbidden)
//   S9 max_concurrent up (S1) and down: lowering keeps running tasks, queued ones do not start
//   S10 a restarted supervisor restores the added tasks through journal replay
// Run: node --test .opencode/plugins/verifier-engine/test/core.control-add.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor } from "../core.mjs"; // the verifier-engine clone (parallel-sisyphus is out of scope)
import {
  createFakeRuntime,
  createFakeClock,
  createMemoryJournal,
  createFakeFs,
  startRun,
  T,
  sidOf,
  taskOf,
} from "../../parallel-sisyphus/test/fake-runtime.mjs";

/** The fake-runtime's createHarness builds a core from parallel-sisyphus/core.mjs; build ours here instead. */
function makeHarness() {
  const clock = createFakeClock();
  const fake = createFakeRuntime({ clock, agents: ["Parallel-Worker", "Parallel-Sisyphus", "verifier"] });
  const journal = createMemoryJournal();
  const fs = createFakeFs();
  let s = 7;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime: fake, clock, journal, fs, rand });
  fake.attach((event) => core.onRuntime(event));
  return { core, fake, clock, journal, fs, make: () => createSupervisor({ runtime: fake, clock, journal, fs, rand }) };
}
const createHarness = makeHarness;

const addTask = (id, extra = {}) => ({
  id,
  agent: "Parallel-Worker",
  profile: "read",
  prompt: `work ${id}`,
  done_when: `${id} done`,
  timeout_s: 300,
  ...extra,
});

const done = (h, runId, taskId) => h.core.report(sidOf(h, runId, taskId), { kind: "done", summary: "ok" });
const snap = (h, runId) => h.core.snapshot(runId);
const stateOf = (h, runId, taskId) => taskOf(h, runId, taskId).state;

/** A running run with tasks a + b both active (max_concurrent 2). */
async function runningRun(h, overrides = {}) {
  const runId = await startRun(h, [T("a"), T("b")], { max_concurrent: 2, ...overrides });
  assert.equal(stateOf(h, runId, "a"), "active", "setup: a must be active");
  assert.equal(stateOf(h, runId, "b"), "active", "setup: b must be active");
  return runId;
}

test("S1: 3 tasks added to a running run start immediately, up to the raised slot limit", async () => {
  const h = createHarness();
  const run = await runningRun(h);
  const res = await h.core.control("root", run, "", "add", "", {
    tasks: [addTask("x"), addTask("y"), addTask("z")],
    max_concurrent: 5,
  });
  assert.equal(res.ok, true, `add must succeed: ${JSON.stringify(res)}`);
  assert.deepEqual(res.added, ["x", "y", "z"]);
  // 2 already active + 3 new = 5 = the raised limit: every added task is running
  assert.equal(stateOf(h, run, "x"), "active");
  assert.equal(stateOf(h, run, "y"), "active");
  assert.equal(stateOf(h, run, "z"), "active");
  // the plan grew too, so a replay and the view see the same tasks
  assert.ok(snap(h, run).tasks.some((t) => t.id === "z"));
});

test("S1b: without raising the limit the added tasks stay queued (slots already full)", async () => {
  const h = createHarness();
  const run = await runningRun(h);
  const res = await h.core.control("root", run, "", "add", "", { tasks: [addTask("x")] });
  assert.equal(res.ok, true);
  assert.equal(stateOf(h, run, "x"), "queued", "no slot free: queued, not started");
});

test("S2: a new task whose after names an existing task waits, then starts when it completes", async () => {
  const h = createHarness();
  const run = await runningRun(h, { max_concurrent: 3 });
  const res = await h.core.control("root", run, "", "add", "", { tasks: [addTask("d", { after: ["a"] })] });
  assert.equal(res.ok, true, `${JSON.stringify(res)}`);
  assert.equal(stateOf(h, run, "d"), "waiting", "depends on the still-running a");
  await done(h, run, "a");
  await h.core.schedule();
  assert.equal(stateOf(h, run, "d"), "active", "a is done: d starts through resolveDependencies");
});

test("S3: two new tasks that depend on each other resolve like planner tasks", async () => {
  const h = createHarness();
  const run = await runningRun(h, { max_concurrent: 4 });
  const res = await h.core.control("root", run, "", "add", "", {
    tasks: [addTask("e"), addTask("f", { after: ["e"] })],
  });
  assert.equal(res.ok, true, `${JSON.stringify(res)}`);
  assert.equal(stateOf(h, run, "e"), "active", "e has no after: queued then started");
  assert.equal(stateOf(h, run, "f"), "waiting", "f waits for e");
  await done(h, run, "e");
  await h.core.schedule();
  assert.equal(stateOf(h, run, "f"), "active", "e done: f starts");
});

test("S4: a cyclic after is refused with after_cycle (self cycle and mutual cycle)", async () => {
  const h = createHarness();
  const run = await runningRun(h);
  const self = await h.core.control("root", run, "", "add", "", { tasks: [addTask("g", { after: ["g"] })] });
  assert.equal(self.ok, false);
  assert.equal(self.error, "after_cycle", `got: ${JSON.stringify(self)}`);
  const mutual = await h.core.control("root", run, "", "add", "", {
    tasks: [addTask("p", { after: ["q"] }), addTask("q", { after: ["p"] })],
  });
  assert.equal(mutual.ok, false);
  assert.equal(mutual.error, "after_cycle", `got: ${JSON.stringify(mutual)}`);
  // nothing was added by the refused calls
  assert.ok(!taskOf(h, run, "g"), "refused add must not touch the run");
});

test("S5: an add that would push a budget cap over its limit is refused", async () => {
  const h = createHarness();
  const run = await runningRun(h, { budget: { max_cost_usd: 0.001 } });
  const res = await h.core.control("root", run, "", "add", "", {
    tasks: [addTask("w", { profile: "write", write_scope: ["out.md"] })], // estimate 0.02 > cap 0.001
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, "budget_exhausted", `got: ${JSON.stringify(res)}`);
  assert.ok(!taskOf(h, run, "w"), "refused add must not touch the run");
});

test("S6: an add to a finished Run is refused (run_not_addable)", async () => {
  const h = createHarness();
  const run = await runningRun(h);
  await done(h, run, "a");
  await done(h, run, "b");
  await h.core.schedule();
  assert.ok(!["running", "active"].includes(snap(h, run).state), `run must be over: ${snap(h, run).state}`);
  const res = await h.core.control("root", run, "", "add", "", { tasks: [addTask("x")] });
  assert.equal(res.ok, false);
  assert.equal(res.error, "run_not_addable", `got: ${JSON.stringify(res)}`);
  assert.ok(!taskOf(h, run, "x"));
});

test("S7: duplicate ids are refused, against existing tasks and within the batch", async () => {
  const h = createHarness();
  const run = await runningRun(h);
  const vsExisting = await h.core.control("root", run, "", "add", "", { tasks: [addTask("a")] });
  assert.equal(vsExisting.ok, false);
  assert.equal(vsExisting.error, "duplicate_task_id", `got: ${JSON.stringify(vsExisting)}`);
  const withinBatch = await h.core.control("root", run, "", "add", "", { tasks: [addTask("u"), addTask("u")] });
  assert.equal(withinBatch.ok, false);
  assert.equal(withinBatch.error, "duplicate_task_id", `got: ${JSON.stringify(withinBatch)}`);
});

test("S8: a verify-profile task is refused (one verifier per condition)", async () => {
  const h = createHarness();
  const run = await runningRun(h);
  const res = await h.core.control("root", run, "", "add", "", { tasks: [addTask("v", { profile: "verify" })] });
  assert.equal(res.ok, false);
  assert.equal(res.error, "add_verify_forbidden", `got: ${JSON.stringify(res)}`);
  assert.ok(!taskOf(h, run, "v"));
});

test("S9: lowering max_concurrent keeps the running tasks and holds new starts", async () => {
  const h = createHarness();
  const run = await runningRun(h);
  // raise to 5 and fill: x, y, z active (S1)
  await h.core.control("root", run, "", "add", "", { tasks: [addTask("x"), addTask("y"), addTask("z")], max_concurrent: 5 });
  assert.equal(stateOf(h, run, "x"), "active");
  // lower to 2: the three running tasks survive, a queued one does not start
  const down = await h.core.control("root", run, "", "add", "", { tasks: [addTask("w")], max_concurrent: 2 });
  assert.equal(down.ok, true, `${JSON.stringify(down)}`);
  assert.equal(down.max_concurrent, 2);
  assert.equal(stateOf(h, run, "x"), "active", "lowering never kills a running task");
  assert.equal(stateOf(h, run, "y"), "active");
  assert.equal(stateOf(h, run, "z"), "active");
  assert.equal(stateOf(h, run, "w"), "queued", "3 active >= 2 slots: no new start");
  // a finishing one frees nothing while 2 others still run
  await done(h, run, "a");
  await h.core.schedule();
  assert.equal(stateOf(h, run, "w"), "queued", "x,y,z still active: w stays queued");
  // raise again: w starts
  await h.core.control("root", run, "", "add", "", { tasks: [addTask("w2")], max_concurrent: 6 });
  await h.core.schedule();
  assert.equal(stateOf(h, run, "w"), "active", "slots freed below 6: w starts");
});

test("S9b: max_concurrent outside 1..15 is refused", async () => {
  const h = createHarness();
  const run = await runningRun(h);
  for (const bad of [0, 16, 1.5]) {
    const res = await h.core.control("root", run, "", "add", "", { tasks: [addTask("x")], max_concurrent: bad });
    assert.equal(res.ok, false, `max_concurrent=${bad} must be refused`);
    assert.equal(res.error, "max_concurrent_range", `got: ${JSON.stringify(res)}`);
  }
  assert.ok(!taskOf(h, run, "x"), "refused add must not touch the run");
});

test("S10: a restarted supervisor restores the added tasks from the journal", async () => {
  const h = createHarness();
  const run = await runningRun(h, { max_concurrent: 2 });
  // slots stay full (2 active), so the added tasks keep their pre-restart states:
  // x queued (no slot), y waiting (after x). The max_concurrent value is sent again (2) so the
  // run.max_concurrent event is on the journal too and its replay is asserted below.
  const res = await h.core.control("root", run, "", "add", "", {
    tasks: [addTask("x"), addTask("y", { after: ["x"] })],
    max_concurrent: 2,
  });
  assert.equal(res.ok, true, `${JSON.stringify(res)}`);
  assert.equal(stateOf(h, run, "x"), "queued", "setup: x stays queued with full slots");
  const journalContents = h.journal.loadAll();

  const core2 = h.make(); // a fresh supervisor over the same journal
  await core2.recover(journalContents);
  const snap2 = core2.snapshot(run);
  assert.ok(snap2, "the run is recovered");
  const x = snap2.tasks.find((t) => t.id === "x");
  const y = snap2.tasks.find((t) => t.id === "y");
  assert.ok(x, "added task x restored");
  assert.ok(y, "added task y restored");
  assert.equal(x.state, "queued", "x replays to the same state it had");
  assert.equal(y.state, "waiting", "y's after dependency replays");
  assert.equal(snap2.plan.max_concurrent, 2, "the max_concurrent event replays");
  assert.deepEqual(y.after, ["x"], "the added def (with its after) replays into the task");
});
