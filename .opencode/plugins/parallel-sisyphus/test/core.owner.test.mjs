// Supervisor core, theme: who may control and who may look (design 5.24.1, 5.24.2, 5.24.8, 5.19).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, P, startRun, sidOf } from "./fake-runtime.mjs";

/** root owns run1 (orchestrator `a` + leaf `b`); `a` owns run2 (leaves c1, c2); `c1` is a grandchild. */
async function threeLevels(h) {
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("c1"), T("c2")], {}, a);
  return { run1, run2, a, b: sidOf(h, run1, "b"), c1: sidOf(h, run2, "c1"), c2: sidOf(h, run2, "c2") };
}

test("only the owner may control a run; an ancestor gets not_owner", async () => {
  const h = createHarness();
  const { run1, run2, a } = await threeLevels(h);
  const byRoot = await h.core.control("root", run2, "c1", "note", "hello");
  assert.deepEqual([byRoot.ok, byRoot.error], [false, "not_owner"]);
  assert.equal((await h.core.control(a, run2, "c1", "note", "hello")).ok, true);
  assert.equal((await h.core.control("root", run1, "b", "note", "hi")).ok, true);
});

test("a caller who cannot even view the run gets the same out_of_scope as for a run that does not exist", async () => {
  const h = createHarness();
  const { run1, run2, a, b, c1 } = await threeLevels(h);
  const unknown = await h.core.control("root", "run99", "c1", "note", "x");
  const sibling = await h.core.control(b, run2, "c1", "note", "x"); // b is a sibling of a
  const child = await h.core.control(c1, run1, "a", "note", "x"); // a child controlling its parent's run
  const stranger = await h.core.control("other", run1, "a", "note", "x");
  for (const result of [unknown, sibling, child, stranger]) assert.deepEqual([result.ok, result.error], [false, "out_of_scope"]);
  assert.deepEqual(Object.keys(unknown).sort(), Object.keys(sibling).sort(), "same shape, nothing leaks");
  assert.ok(a);
});

test("view: owner and ancestors may look; parent, sibling, stranger get out_of_scope", async () => {
  const h = createHarness();
  const { run1, run2, a, b, c1 } = await threeLevels(h);
  for (const mode of ["tree", "status", "comm", "report"]) {
    assert.equal(h.core.view("root", { mode, runId: run2 }).ok, true, `root sees run2 in ${mode}`);
    assert.equal(h.core.view(a, { mode, runId: run2 }).ok, true);
    for (const outsider of [c1, b, "other"]) {
      const denied = h.core.view(outsider, { mode, runId: run2 });
      assert.deepEqual([denied.ok, denied.error], [false, "out_of_scope"], `${outsider} ${mode}`);
    }
  }
  // A child looking at its parent's run: refused, the same words as for a run that never existed.
  assert.equal(h.core.view(a, { mode: "tree", runId: run1 }).error, "out_of_scope");
  assert.equal(h.core.view("root", { mode: "tree", runId: "run99" }).error, "out_of_scope");
});

test("view node and tree: a node of a hidden run is out_of_scope too (a missing node of a visible run is node_not_found)", async () => {
  const h = createHarness();
  const { run2, b } = await threeLevels(h);
  assert.equal(h.core.view("root", { mode: "node", runId: run2, node: "c1" }).ok, true);
  assert.equal(h.core.view(b, { mode: "node", runId: run2, node: "c1" }).error, "out_of_scope");
  assert.equal(h.core.view("root", { mode: "node", runId: run2, node: "zzz" }).error, "node_not_found", "F1-9: a run the caller may view, but no such node");
});

test("view runs without a run id lists the runs the caller owns", async () => {
  const h = createHarness();
  const { run1, run2, a } = await threeLevels(h);
  const rootRuns = h.core.view("root", { mode: "runs" });
  assert.deepEqual(rootRuns.data.runs.map((r) => r.id), [run1]);
  assert.deepEqual(h.core.view(a, { mode: "runs" }).data.runs.map((r) => r.id), [run2]);
});

test("view status shows every depth below the caller with times and a rolled-up header", async () => {
  const h = createHarness();
  const { run1, run2, c1 } = await threeLevels(h);
  h.clock.jump(65_000);
  await h.core.report(c1, { kind: "progress", text: "step" });
  h.clock.jump(5_000);
  const { ok, data } = h.core.view("root", { mode: "status", runId: run1 });
  assert.equal(ok, true);
  assert.deepEqual(data.nodes.map((n) => n.id).sort(), ["a", "b", "c1", "c2"]);
  const node = (id) => data.nodes.find((n) => n.id === id);
  assert.deepEqual([node("a").depth, node("a").parent, node("a").run], [1, null, run1]);
  assert.deepEqual([node("c1").depth, node("c1").parent, node("c1").run], [2, "a", run2]);
  assert.equal(node("c1").state, "working");
  assert.equal(node("c1").agent, "Parallel-Worker");
  assert.equal(node("c1").elapsedMs, 70_000);
  assert.equal(node("c1").workMs, 70_000);
  assert.equal(node("c1").sinceReportMs, 5_000);
  assert.equal(node("c2").sinceReportMs, null, "never reported");
  assert.deepEqual(node("c1").milestones, { done: 0, total: 0 });
  assert.equal(data.header.total, 4);
  assert.equal(data.header.active, 4);
  assert.deepEqual(data.rest, { count: 0, workMs: 0, cost: 0 });
});

test("view status scoped to a sub-run shows nothing about the parent run or siblings", async () => {
  const h = createHarness();
  const { run2, a } = await threeLevels(h);
  const { data } = h.core.view(a, { mode: "status", runId: run2 });
  assert.deepEqual(data.nodes.map((n) => n.id).sort(), ["c1", "c2"]);
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, /"b"/);
  assert.equal(data.nodes[0].depth, 2, "depth is absolute (P5-2): the root session is d0, a sub-run's tasks are d2");
});

test("view status lists finished nodes too (P3-1); the renderer folds them only over the cap", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await threeLevels(h);
  await h.core.report(c1, { kind: "done", text: "ok" });
  const { data } = h.core.view(a, { mode: "status", runId: run2 });
  assert.deepEqual(data.nodes.map((n) => n.id), ["c2", "c1"], "live nodes first, finished ones after (newest first)");
  assert.equal(data.nodes.find((n) => n.id === "c1").state, "done");
  assert.equal(data.rest.count, 0);
  assert.equal(data.header.total, 2);
});

test("start twice with the same plan id: the owner gets the same run, another session gets not_owner", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([T("a"), T("b")]));
  const first = await h.core.start("root", planned.planId);
  const again = await h.core.start("root", planned.planId);
  assert.deepEqual([again.ok, again.runId, again.existing], [true, first.runId, true]);
  assert.equal(h.fake.callsOf("createSession").length, 2, "no session created twice");
  const stranger = await h.core.start("other", planned.planId);
  assert.deepEqual([stranger.ok, stranger.error], [false, "not_owner"]);
});

test("start returns a run token and the same token again for the owner", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([T("a"), T("b")]));
  const first = await h.core.start("root", planned.planId);
  assert.match(first.token, /^[A-Za-z0-9]{12,}$/);
  const again = await h.core.start("root", planned.planId);
  assert.equal(again.token, first.token);
  const second = await startRun(h, [T("c"), T("d")]);
  assert.notEqual(h.core.view("root", { mode: "runs" }).data.runs.find((r) => r.id === second).id, first.runId);
});

test("target * returns one result per unfinished child with partial success", async () => {
  const h = createHarness();
  const { run2, a, c1, c2 } = await threeLevels(h);
  await h.core.report(c1, { kind: "done", text: "ok" });
  const all = await h.core.control(a, run2, "*", "note", "hello all");
  assert.equal(all.ok, true);
  assert.deepEqual(all.results.map((r) => r.task), ["c2"], "the finished child is not a target");
  assert.equal(all.results[0].ok, true);
  assert.ok(c2);
  const one = await h.core.control(a, run2, "c1", "note", "late");
  assert.equal(one.ok, false, "a finished child cannot be addressed by name");
});

test("target * is refused for actions that need one task", async () => {
  const h = createHarness();
  const { run2, a } = await threeLevels(h);
  const result = await h.core.control(a, run2, "*", "retry", "");
  assert.equal(result.ok, false);
  assert.equal(result.error, "target_not_allowed");
});
