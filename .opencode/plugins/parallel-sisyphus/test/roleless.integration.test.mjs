// Roleless Parallel-Sisyphus - end-to-end integration suite.
//
// Contract under test: docs/2026-11-13-parallel-sisyphus-roleless-tree-design.md (approved).
//   - task.profile is gone; every task has the same tool surface and may open sub-runs (design 1.1-1.3)
//   - depth is display metadata only; a 40-level chain must build (design 3.1, 7.1)
//   - view is self + descendants only; ancestors and siblings are out_of_scope (design 4.3)
//   - control is direct-parent only; a grandparent gets not_owner (design 4.4)
//   - a failed child sub-run blocks the parent's done with subtree_unresolved (design 1.11, 4.5)
//
// Every Task here is built WITHOUT `profile`: passing one would not prove the roleless contract.
// Seam: the public core API only, through test/fake-runtime.mjs (no real timers, no real sessions).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, P, startRun, sidOf, taskOf } from "./fake-runtime.mjs";

/** A roleless Task: the minimal Task builder T() with `profile` removed (design 4.1). */
const RT = (id, over = {}) => {
  const { profile: _noProfile, ...task } = T(id, over);
  return task;
};

/** Compact, printable plan errors for a failing assertion message. */
const errorsOf = (result) => JSON.stringify(result?.errors ?? result);

// ---------------------------------------------------------------------------
// 1. No profile requirement
// ---------------------------------------------------------------------------

test("a plan whose tasks carry no profile is accepted and can start", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([RT("a"), RT("b")]));
  assert.equal(planned.ok, true, `a roleless plan must be accepted: ${errorsOf(planned)}`);

  const started = await h.core.start("root", planned.planId);
  assert.equal(started.ok, true, `a roleless plan must start: ${JSON.stringify(started)}`);

  const snapshot = h.core.snapshot(started.runId);
  assert.deepEqual(snapshot.tasks.map((task) => task.id).sort(), ["a", "b"]);
  assert.ok(
    snapshot.tasks.every((task) => typeof task.sid === "string" && task.sid.length > 0),
    "both tasks got a session",
  );
  assert.equal(h.fake.callsOf("createSession").length, 2);
  assert.equal(h.fake.prompts().length, 2, "both tasks were prompted");
});

// ---------------------------------------------------------------------------
// 2. A 40-level chain
// ---------------------------------------------------------------------------

test("a 40-level chain is created: 40 runs, 80 tasks, and the root sees all of it", async () => {
  // The limit is configurable (design 1.10). The chain itself is what is under test, not the default cap.
  const h = createHarness({ limits: { global_limit: 200, max_live_sessions: 200, tree_task_max: 200 } });
  const LEVELS = 40;
  let owner = "root";
  let rootRun;
  let lastRun;

  for (let level = 1; level <= LEVELS; level++) {
    // The root plan asks for the task budget of the whole tree; sub-plans inherit it.
    const overrides = level === 1 ? { budget: { max_tasks_total: 200 } } : {};
    const planned = await h.core.plan(owner, P([RT(`o${level}`), RT(`leaf${level}`)], overrides));
    assert.equal(planned.ok, true, `level ${level} plan refused: ${errorsOf(planned)}`);

    const started = await h.core.start(owner, planned.planId);
    assert.equal(started.ok, true, `level ${level} start refused: ${JSON.stringify(started)}`);

    lastRun = started.runId;
    if (level === 1) rootRun = started.runId;
    owner = sidOf(h, lastRun, `o${level}`);
    assert.ok(owner, `level ${level}: the task that opens the next run has a session`);
  }

  const tree = h.core.snapshotTree(rootRun);
  assert.equal(tree.runs.length, 40, "40 runs");
  assert.equal(tree.total, 80, "80 tasks (two per run)");
  assert.equal(h.fake.callsOf("createSession").length, 80, "one child session per task");
  assert.equal(h.core.snapshot(lastRun).depth, 39, "depth is display metadata only (root run = 0)");

  // The deepest node keeps the full tool surface.
  const deepest = sidOf(h, lastRun, `leaf${LEVELS}`);
  assert.equal(h.core.guard(deepest, "ps_plan", {}).allow, true, "the deepest task may plan");
  assert.equal(h.core.guard(deepest, "ps_view", { mode: "tree" }).allow, true, "the deepest task may view");

  // The root sees the whole chain.
  const viewed = h.core.view("root", { mode: "tree", runId: rootRun });
  assert.equal(viewed.ok, true);
  assert.equal(viewed.data.runs.length, 40);
  assert.equal(viewed.data.total, 80);
});

// ---------------------------------------------------------------------------
// 3. Every task gets the orchestration tools
// ---------------------------------------------------------------------------

test("every task can call ps_plan and ps_view, and a leaf really opens a sub-run", async () => {
  const h = createHarness();
  const runId = await startRun(h, [RT("a"), RT("b")]);

  for (const id of ["a", "b"]) {
    const sid = sidOf(h, runId, id);
    assert.equal(h.core.guard(sid, "ps_plan", { plan: P([RT("x"), RT("y")]) }).allow, true, `${id} may call ps_plan`);
    assert.equal(h.core.guard(sid, "ps_start", { plan_id: "p1_abcdef" }).allow, true, `${id} may call ps_start`);
    assert.equal(h.core.guard(sid, "ps_view", { mode: "tree" }).allow, true, `${id} may call ps_view`);
  }

  // Guard allow alone is not proof: the core must accept the sub-plan and start it.
  const planned = await h.core.plan(sidOf(h, runId, "a"), P([RT("x"), RT("y")]));
  assert.equal(planned.ok, true, `a leaf task may open a sub-run: ${errorsOf(planned)}`);
  const started = await h.core.start(sidOf(h, runId, "a"), planned.planId);
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(h.core.snapshot(started.runId).parentRun, runId);
});

// ---------------------------------------------------------------------------
// 4. View scope: self + descendants only
// ---------------------------------------------------------------------------

test("view is self plus descendants only: root sees all, a mid node sees its subtree, siblings and ancestors are out_of_scope", async () => {
  const h = createHarness();
  const rootRun = await startRun(h, [RT("o1"), RT("s1")]);
  const o1 = sidOf(h, rootRun, "o1");
  const s1 = sidOf(h, rootRun, "s1");

  const midRun = await startRun(h, [RT("o2"), RT("m1")], {}, o1);
  const o2 = sidOf(h, midRun, "o2");
  const grandRun = await startRun(h, [RT("g1"), RT("g2")], {}, o2);
  const siblingRun = await startRun(h, [RT("z1"), RT("z2")], {}, s1);

  // The root sees every run and task below it.
  const rootView = h.core.view("root", { mode: "tree", runId: rootRun });
  assert.equal(rootView.ok, true);
  assert.equal(rootView.data.runs.length, 4);
  assert.equal(rootView.data.total, 8);

  // A mid-tree node sees its own run plus its descendants, nothing above.
  const midView = h.core.view(o1, { mode: "tree", runId: midRun });
  assert.equal(midView.ok, true);
  assert.deepEqual(midView.data.runs.map((run) => run.id).sort(), [midRun, grandRun].sort());
  const midOwn = h.core.view(o1, { mode: "tree" }); // no run_id: the runs it owns
  assert.equal(midOwn.ok, true);
  assert.equal(midOwn.data.runs.length, 2);

  // Ancestors and siblings are never visible.
  assert.deepEqual(h.core.view(o1, { mode: "tree", runId: rootRun }), { ok: false, error: "out_of_scope" }, "ancestor run");
  assert.deepEqual(h.core.view(o1, { mode: "tree", runId: siblingRun }), { ok: false, error: "out_of_scope" }, "sibling run");
  // A task that owns no run cannot see even the run it belongs to (that run belongs to its parent).
  assert.deepEqual(
    h.core.view(sidOf(h, grandRun, "g1"), { mode: "tree", runId: grandRun }),
    { ok: false, error: "out_of_scope" },
    "own run, no ownership",
  );

  // The deepest node is still inside the mid node's subtree.
  const node = h.core.view(o1, { mode: "node", node: "g1" });
  assert.equal(node.ok, true, "a descendant node is viewable");
  assert.equal(node.data.run.id, grandRun);
});

// ---------------------------------------------------------------------------
// 5. Control scope: direct parent only
// ---------------------------------------------------------------------------

test("control is direct-parent only: a grandparent gets not_owner, the parent succeeds", async () => {
  const h = createHarness();
  const rootRun = await startRun(h, [RT("o1"), RT("b")]);
  const o1 = sidOf(h, rootRun, "o1");
  const midRun = await startRun(h, [RT("o2"), RT("m1")], {}, o1);
  const o2 = sidOf(h, midRun, "o2");
  const grandRun = await startRun(h, [RT("g1"), RT("g2")], {}, o2);

  // The root can LOOK at the grandchild run ...
  assert.equal(h.core.view("root", { mode: "tree", runId: grandRun }).ok, true);
  // ... but may not instruct it directly.
  assert.deepEqual(
    await h.core.control("root", grandRun, "g1", "note", "from the root"),
    { ok: false, error: "not_owner" },
    "a grandparent is not the owner",
  );
  // Neither may the middle node, which is one level too high.
  assert.deepEqual(
    await h.core.control(o1, grandRun, "g1", "note", "from the middle"),
    { ok: false, error: "not_owner" },
  );
  // The direct parent succeeds.
  const delivered = await h.core.control(o2, grandRun, "g1", "note", "from the parent");
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  assert.equal(typeof delivered.cseq, "number");
  // A stranger cannot even see the run, so the answer is out_of_scope, not not_owner.
  assert.deepEqual(
    await h.core.control("stranger", grandRun, "g1", "note", "no"),
    { ok: false, error: "out_of_scope" },
  );
});

// ---------------------------------------------------------------------------
// 6. A failed child sub-run blocks the parent's done
// ---------------------------------------------------------------------------

test("a failed child sub-run blocks the parent's done with subtree_unresolved", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [RT("o"), RT("b")]);
  const o = sidOf(h, run1, "o");
  const run2 = await startRun(h, [RT("x"), RT("y")], {}, o);

  assert.equal((await h.core.report(sidOf(h, run2, "x"), { kind: "failed", summary: "boom" })).ok, true);
  assert.equal((await h.core.report(sidOf(h, run2, "y"), { kind: "done", summary: "ok" })).ok, true);
  assert.equal(h.core.snapshot(run2).state, "failed", "the child run is over and failed");

  const refused = await h.core.report(o, { kind: "done", summary: "all good" });
  assert.equal(refused.ok, false, "the parent may not claim done");
  assert.equal(refused.error, "subtree_unresolved");
  assert.deepEqual(refused.failed, [run2], "the refusal names the failed sub-run");
  assert.equal(taskOf(h, run1, "o").state, "active", "the refused report did not end the parent task");

  // The block is on `done` only: the parent may still finish as failed.
  const failed = await h.core.report(o, { kind: "failed", summary: "the child failed" });
  assert.equal(failed.ok, true, "a failed parent report is not blocked by the failed child");

  // A fresh parent attempt (a retry) is not needed to prove the rule; the refusal above is the contract.
  assert.equal(h.journal.all().filter((e) => e.kind === "attempt.report_refused" && e.error === "subtree_unresolved").length, 1);
});
