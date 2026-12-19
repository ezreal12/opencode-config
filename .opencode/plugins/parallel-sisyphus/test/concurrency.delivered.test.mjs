// Delivery receipts are per run, not per raw seq (sandbox-only).
//
// The collision: `state.delivered` used to be a global Set<seq>. A receipt journaled by one run
// ("delivered" for run_A, seq 1) then marked ANY run's seq 1 as delivered after recovery, so a
// second run's own signal was silently treated as already read. Two supervisors on one journal
// hit it first; two runs of one owner hit it too.
//
// This test recovers one journal holding A's receipt for (run_A_1, seq 1) and B's own signal at
// (run_B_1, seq 1), and proves the observable through ps_wait and ps_view comm.
//
// Public API + fake runtime only. No real server.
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

function makeSupervisor({ instanceToken, seed = 7 } = {}) {
  const clock = createFakeClock();
  const runtime = createFakeRuntime({ clock });
  const fs = createFakeFs();
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime, clock, journal: createMemoryJournal(), fs, instanceToken, rand });
  runtime.attach((event) => core.onRuntime(event));
  return { core, runtime, clock, fs, rand };
}

/** One minimal journal event stream: A delivered its seq 1, B still has its own seq 1 queued. */
function collisionJournal() {
  const plan = (id) => P([T(id)]);
  const created = (run, instance, planId, taskId) => ({
    seq: 0, t: 900, kind: "run.created", run, instance, owner: "root", depth: 0, root: run,
    parentRun: null, planId, token: null, plan: plan(taskId),
  });
  const blocked = (run, taskId) => ({
    seq: 1, t: 1100, kind: "signal", run, attempt: null, task: taskId, signal: "blocked",
    note: `${taskId} is blocked`, wake: true, cls: "immediate", from: taskId, to: "root",
  });
  return new Map([
    ["run_A_1", [
      created("run_A_1", "A", "pA_aaaaaa", "a"),
      blocked("run_A_1", "a"),
      { seq: 2, t: 1200, kind: "delivered", run: "run_A_1", to: "root", path: "tool", seqs: [1], how: "next_call" },
    ]],
    ["run_B_1", [
      created("run_B_1", "B", "pB_bbbbbb", "b"),
      blocked("run_B_1", "b"),
    ]],
  ]);
}

test("a delivered receipt for one run's seq 1 does not mark another run's seq 1 as delivered", async () => {
  const B = makeSupervisor({ instanceToken: "B" });
  await B.core.recover(collisionJournal());

  // 1. ps_wait must still hand B its own signal. Before the fix this returned nothing because
  //    state.delivered (global Set<seq>) already contained 1 from A's receipt.
  const pending = B.core.wait("root", { runId: "run_B_1", timeoutMs: 1000 });
  B.clock.jump(1000);
  const waited = await pending;
  assert.equal(
    waited.events.some((e) => e.run === "run_B_1" && e.signal === "blocked"),
    true,
    "B's own signal was treated as delivered because A's receipt used the same seq",
  );

  // 2. ps_view comm must report the two receipts separately.
  const commB = B.core.view("root", { mode: "comm", runId: "run_B_1" });
  const entryB = commB.data.entries.find((e) => e.run === "run_B_1" && e.seq === 1);
  assert.ok(entryB, "B's own comm entry is missing");
  assert.equal(entryB.delivered, false, "B's own signal is reported as delivered");

  // A's receipt is still honoured (an "A" supervisor recovers the same journal).
  const A = makeSupervisor({ instanceToken: "A" });
  await A.core.recover(collisionJournal());
  const commA = A.core.view("root", { mode: "comm", runId: "run_A_1" });
  const entryA = commA.data.entries.find((e) => e.run === "run_A_1" && e.seq === 1);
  assert.ok(entryA, "A's own comm entry is missing");
  assert.equal(entryA.delivered, true, "A's receipt must survive the run keying");
});

test("a receipt whose delivery spanned two runs names each seq's run (seqRuns)", async () => {
  const journal = new Map([
    ["run_A_1", [
      { seq: 0, t: 900, kind: "run.created", run: "run_A_1", instance: "A", owner: "root", depth: 0, root: "run_A_1", parentRun: null, planId: "pA_aaaaaa", token: null, plan: P([T("a")]) },
      { seq: 1, t: 1100, kind: "signal", run: "run_A_1", attempt: null, task: "a", signal: "blocked", note: "a", wake: true, cls: "immediate", from: "a", to: "root" },
    ]],
    ["run_A_2", [
      { seq: 0, t: 900, kind: "run.created", run: "run_A_2", instance: "A", owner: "root", depth: 0, root: "run_A_2", parentRun: null, planId: "pA_bbbbbb", token: null, plan: P([T("b")]) },
      { seq: 1, t: 1100, kind: "signal", run: "run_A_2", attempt: null, task: "b", signal: "blocked", note: "b", wake: true, cls: "immediate", from: "b", to: "root" },
      { seq: 2, t: 1200, kind: "delivered", run: "run_A_1", to: "root", path: "tool", seqs: [1], seqRuns: [[1, "run_A_1"], [7, "run_A_2"]], how: "next_call" },
    ]],
  ]);
  // seqRuns names seq 1 -> run_A_1 and seq 7 -> run_A_2; only the named seqs are receipts.
  journal.get("run_A_2")[2].seqs = [1, 7];
  const A = makeSupervisor({ instanceToken: "A" });
  await A.core.recover(journal);

  const comm1 = A.core.view("root", { mode: "comm", runId: "run_A_1" });
  assert.equal(comm1.data.entries.find((e) => e.run === "run_A_1" && e.seq === 1).delivered, true);
  const comm2 = A.core.view("root", { mode: "comm", runId: "run_A_2" });
  const entry2 = comm2.data.entries.find((e) => e.run === "run_A_2" && e.seq === 1);
  assert.ok(entry2, "run_A_2 signal missing");
  assert.equal(entry2.delivered, false, "a seqRuns receipt leaked run_A_2's seq 1 into delivered");
});

