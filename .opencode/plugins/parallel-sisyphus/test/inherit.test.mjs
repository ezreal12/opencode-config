import { test } from "node:test";
import assert from "node:assert/strict";
import { inheritPlan } from "../inherit.mjs";

const ROOT = "/home/me/proj";
const LIMITS = { depth_default: 2, depth_max: 3, tree_task_max: 30 };

const task = (id, extra = {}) => ({ id, title: id, agent: "Parallel-Worker", profile: "read", prompt: "p", done_when: "d", ...extra });
const plan = (tasks, extra = {}) => ({ objective: "o", max_concurrent: 2, tasks, ...extra });
const opts = (extra = {}) => ({ limits: LIMITS, projectRoot: ROOT, platform: "linux", ...extra });
const codes = (r) => (r.ok ? [] : r.errors.map((e) => e.code));

// A parent Run whose owner is the root session (depth 0) and that has one orchestrate task "A".
const parentPlan = (extra = {}, aTask = {}) =>
  plan([task("A", { profile: "orchestrate", write_scope: ["src/foo/**"], ...aTask }), task("B")], extra);

const call = (parent, child, extra = {}) =>
  inheritPlan(parent, child, opts({ parentTaskId: "A", depthOf: () => 1, ...extra }));

// ---- top level ------------------------------------------------------------------------------------------------

test("a top-level plan passes through (forbid_commands only get wrapped) and is a deep copy", () => {
  const input = plan([task("a"), task("b")], { constraints: { forbid_commands: ["git push*"] }, budget: { max_cost_usd: 5 } });
  const r = inheritPlan(null, input, opts());
  assert.equal(r.ok, true);
  assert.deepEqual(r.plan, { ...input, constraints: { forbid_commands: ["*git push*"] } });
  assert.notEqual(r.plan, input);
  assert.notEqual(r.plan.tasks, input.tasks);
  r.plan.tasks[0].id = "changed";
  assert.equal(input.tasks[0].id, "a");
});

test("a top-level plan with an orchestrate write_scope while read_only is rejected", () => {
  const input = plan([task("a", { profile: "orchestrate", write_scope: ["src/**"] }), task("b")], { constraints: { read_only: true } });
  const r = inheritPlan(null, input, opts());
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.map((e) => [e.code, e.task]), [["write_scope_in_read_only", "a"]]);
});

// ---- read_only / forbid_commands ----------------------------------------------------------------------------------

test("read_only is inherited into the materialized child plan", () => {
  const parent = parentPlan({ constraints: { read_only: true } }, { write_scope: undefined });
  const r = call(parent, plan([task("c1"), task("c2")]));
  assert.equal(r.ok, true);
  assert.equal(r.plan.constraints.read_only, true);
});

test("a child that explicitly sets read_only false under a read_only parent is rejected as constraint_relaxed", () => {
  const parent = parentPlan({ constraints: { read_only: true } }, { write_scope: undefined });
  const r = call(parent, plan([task("c1"), task("c2")], { constraints: { read_only: false } }));
  assert.equal(r.ok, false);
  assert.deepEqual(codes(r), ["constraint_relaxed"]);
});

test("a child without a constraints block under a free parent stays free", () => {
  const r = call(parentPlan(), plan([task("c1"), task("c2")]));
  assert.equal(r.ok, true);
  assert.notEqual(r.plan.constraints?.read_only, true);
});

test("forbid_commands is the union of every ancestor, written as *pattern* so chained commands match too", () => {
  const parent = parentPlan({ constraints: { forbid_commands: ["git push*", "*rollback.sh*"] } });
  const r = call(parent, plan([task("c1"), task("c2")], { constraints: { forbid_commands: ["npm publish*", "git push*"] } }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.plan.constraints.forbid_commands, ["*git push*", "*rollback.sh*", "*npm publish*"]);
});

test("a child that lists no forbid_commands still gets the inherited ones, and omitting some is not an error", () => {
  const parent = parentPlan({ constraints: { forbid_commands: ["git push*"] } });
  for (const constraints of [undefined, {}, { forbid_commands: [] }, { forbid_commands: ["other*"] }]) {
    const r = call(parent, plan([task("c1"), task("c2")], constraints ? { constraints } : {}));
    assert.equal(r.ok, true);
    assert.ok(r.plan.constraints.forbid_commands.includes("*git push*"));
  }
});

test("F1-5: a top-level plan wraps its forbid_commands as *pattern* too (a chained `cd x && git push` must match)", () => {
  const r = inheritPlan(null, plan([task("a"), task("b")], { constraints: { forbid_commands: ["git push*", "*rm -rf*", "  npm publish  ", ""] } }), opts());
  assert.deepEqual(r.plan.constraints.forbid_commands, ["*git push*", "*rm -rf*", "*npm publish*"]);
  const none = inheritPlan(null, plan([task("a"), task("b")], { constraints: { forbid_commands: [] } }), opts());
  assert.deepEqual(none.plan.constraints, { forbid_commands: [] }, "an empty list stays as the caller wrote it");
});

// ---- budget -------------------------------------------------------------------------------------------------------------

test("a child budget above the nearest ancestor cap is rejected, and the message hides the amount", () => {
  const parent = parentPlan({ budget: { max_cost_usd: 5 } });
  const r = call(parent, plan([task("c1"), task("c2")], { budget: { max_cost_usd: 6 } }));
  assert.equal(r.ok, false);
  assert.deepEqual(codes(r), ["budget_above_parent"]);
  assert.doesNotMatch(JSON.stringify(r.errors), /\b5\b|\b6\b|\$/);
});

test("a child budget equal to or below the cap is accepted, and an absent one gets the cap", () => {
  const parent = parentPlan({ budget: { max_cost_usd: 5 } });
  assert.equal(call(parent, plan([task("c1"), task("c2")], { budget: { max_cost_usd: 5 } })).plan.budget.max_cost_usd, 5);
  assert.equal(call(parent, plan([task("c1"), task("c2")], { budget: { max_cost_usd: 1.5 } })).plan.budget.max_cost_usd, 1.5);
  assert.equal(call(parent, plan([task("c1"), task("c2")])).plan.budget.max_cost_usd, 5);
});

test("a parent without a cap leaves the child unlimited", () => {
  const r = call(parentPlan(), plan([task("c1"), task("c2")], { budget: { max_cost_usd: 1000 } }));
  assert.equal(r.ok, true);
  assert.equal(r.plan.budget.max_cost_usd, 1000);
});

test("budgetCap passed by the caller (an ancestor cap set with ps_control) tightens the limit", () => {
  const parent = parentPlan({ budget: { max_cost_usd: 5 } });
  const r = call(parent, plan([task("c1"), task("c2")], { budget: { max_cost_usd: 3 } }), { budgetCap: 2 });
  assert.deepEqual(codes(r), ["budget_above_parent"]);
  assert.equal(call(parent, plan([task("c1"), task("c2")]), { budgetCap: 2 }).plan.budget.max_cost_usd, 2);
});

test("a non-number budget is refused instead of slipping past the cap", () => {
  const parent = parentPlan({ budget: { max_cost_usd: 5 } });
  for (const bad of ["9", Number.NaN, -1, null]) {
    const r = call(parent, plan([task("c1"), task("c2")], { budget: { max_cost_usd: bad } }));
    assert.equal(r.ok, false, String(bad));
  }
});

// ---- depth ----------------------------------------------------------------------------------------------------------------

test("an orchestrate task may open children at any depth (there is no default cap)", () => {
  // root owner depth 0 -> task session depth 1 -> its children depth 2: depth is display metadata, never a gate
  const r = inheritPlan(null, plan([task("a", { profile: "orchestrate", write_scope: ["src/**"] }), task("b")]), opts({ depthOf: () => 0 }));
  assert.equal(r.ok, true);
});

test("an orchestrate task beyond the old depth cap is accepted (depth is display metadata only)", () => {
  // The parent task session sits at depth 1, so its orchestrate child would open depth 3 - past the removed cap of 2.
  const r = call(parentPlan(), plan([task("c1", { profile: "orchestrate", write_scope: ["src/foo/**"] }), task("c2")]));
  assert.equal(r.ok, true, "no depth_exceeded: depth never rejects a plan");
  assert.equal(r.plan.tasks[0].profile, "orchestrate", "the orchestrate task is kept as-is");
});

test("budget.max_depth is recorded for display: it is neither clamped nor enforced", () => {
  const ok = inheritPlan(null, plan([task("a", { profile: "orchestrate" }), task("b")], { budget: { max_depth: 3 } }), opts({ depthOf: () => 1 }));
  assert.equal(ok.ok, true);
  assert.equal(ok.plan.budget.max_depth, 3, "the declared value is materialized as metadata");
  const above = inheritPlan(null, plan([task("a"), task("b")], { budget: { max_depth: 9 } }), opts());
  assert.equal(above.ok, true, "no absolute cap of 3 exists anymore");
  assert.equal(above.plan.budget.max_depth, 9, "the value is kept, not clamped");
});

test("max_depth is not inherited: a child's value is metadata and the parent's is not imposed", () => {
  const parent = parentPlan({ budget: { max_depth: 2 } });
  const raised = call(parent, plan([task("c1"), task("c2")], { budget: { max_depth: 3 } }));
  assert.equal(raised.ok, true, "a larger child value is no longer constraint_relaxed");
  assert.equal(raised.plan.budget.max_depth, 3);
  assert.equal(call(parent, plan([task("c1"), task("c2")], { budget: { max_depth: 1 } }), { depthOf: () => 0 }).plan.budget.max_depth, 1);
  assert.equal(call(parent, plan([task("c1"), task("c2")])).plan.budget?.max_depth, undefined, "the parent's max_depth is not written into the child");
});

test("tasks of an owner already past the old depth cap are accepted", () => {
  const r = call(parentPlan(), plan([task("c1"), task("c2")]), { depthOf: () => 7 });
  assert.equal(r.ok, true, "no plan-level depth error: depth is display metadata");
});

test("depthOf may also be a plain number, and no depth value gates the plan", () => {
  const r = inheritPlan(null, plan([task("a", { profile: "orchestrate" }), task("b")]), opts({ depthOf: 2 }));
  assert.equal(r.ok, true);
});

// ---- tree task total -------------------------------------------------------------------------------------------------------

test("the tree task total is enforced and the message carries no numbers", () => {
  const tasks = [task("c1"), task("c2"), task("c3")];
  const r = call(parentPlan(), plan(tasks), { treeTaskCount: 28 });
  assert.deepEqual(codes(r), ["task_limit_exceeded"]);
  assert.match(r.errors[0].detail, /하위 트리 한도 초과/);
  assert.doesNotMatch(r.errors[0].detail, /\d/);
  assert.equal(call(parentPlan(), plan(tasks), { treeTaskCount: 27 }).ok, true);
  assert.equal(call(parentPlan(), plan(tasks), { limits: { ...LIMITS, tree_task_max: 4 }, treeTaskCount: 2 }).ok, false);
});

// ---- orchestrate write_scope -------------------------------------------------------------------------------------------------

test("a parent task without a write_scope imposes no file boundary: write tasks are accepted", () => {
  for (const ws of [undefined, []]) {
    const r = call(parentPlan({}, { write_scope: ws }), plan([task("w", { profile: "write", write_scope: ["src/foo/x/**"] }), task("r")]));
    assert.equal(r.ok, true, `parent write_scope ${JSON.stringify(ws)} imposes no boundary`);
  }
});

test("B12: a declared parent write_scope still refuses an outside write with write_scope_outside_parent", () => {
  const missing = call(parentPlan({}, { write_scope: undefined }), plan([task("w", { profile: "write", write_scope: ["src/foo/x/**"] }), task("r")]));
  assert.equal(missing.ok, true, "a parent with no declared scope imposes no boundary");
  const outside = call(parentPlan(), plan([task("w", { profile: "write", write_scope: ["docs/**"] }), task("r")]));
  assert.equal(outside.ok, false);
  assert.equal(outside.errors[0].code, "write_scope_outside_parent");
  assert.match(outside.errors[0].detail, /docs\/\*\*/);
  assert.doesNotMatch(outside.errors[0].detail, /src\/foo/);
});

test("read and verify tasks are fine without a parent write_scope", () => {
  const r = call(parentPlan({}, { write_scope: undefined }), plan([task("r"), task("v", { profile: "verify" })]));
  assert.equal(r.ok, true);
});

test("a write task inside the parent write_scope is accepted, outside is write_scope_outside_parent", () => {
  const ok = call(parentPlan(), plan([task("w1", { profile: "write", write_scope: ["src/foo/a/**", "src/foo/b.js"] }), task("r")]));
  assert.equal(ok.ok, true);
  const bad = call(parentPlan(), plan([
    task("w1", { profile: "write", write_scope: ["src/foobar/**"] }),
    task("w2", { profile: "write", write_scope: ["src/foo/a/**", "docs/**"] }),
    task("w3", { profile: "write", write_scope: ["src/foo/../bar/**"] }),
    task("r"),
  ]));
  assert.deepEqual(bad.errors.map((e) => [e.code, e.task]), [
    ["write_scope_outside_parent", "w1"], ["write_scope_outside_parent", "w2"], ["write_scope_outside_parent", "w3"],
  ]);
});

test("error text never repeats the parent scope", () => {
  const bad = call(parentPlan(), plan([task("w1", { profile: "write", write_scope: ["docs/**"] }), task("r")]));
  assert.doesNotMatch(JSON.stringify(bad.errors), /src\/foo/);
});

test("a child orchestrate task's write_scope must also lie inside a declared parent write_scope", () => {
  const parent = parentPlan();
  const bad = call(parent, plan([task("o", { profile: "orchestrate", write_scope: ["docs/**"] }), task("r")]), { depthOf: () => 0 });
  assert.deepEqual(codes(bad), ["write_scope_outside_parent"]);
  const ok = call(parent, plan([task("o", { profile: "orchestrate", write_scope: ["src/foo/z/**"] }), task("r")]), { depthOf: () => 0 });
  assert.equal(ok.ok, true);
  // A parent that declared no write_scope imposes no boundary (roleless design).
  const none = call(parentPlan({}, { write_scope: undefined }), plan([task("o", { profile: "orchestrate", write_scope: ["src/foo/z/**"] }), task("r")]), { depthOf: () => 0 });
  assert.equal(none.ok, true);
});

test("a read_only child plan with an orchestrate write_scope is write_scope_in_read_only", () => {
  const parent = parentPlan({ constraints: { read_only: true } }, { write_scope: undefined });
  const r = call(parent, plan([task("o", { profile: "orchestrate", write_scope: ["src/foo/z/**"] }), task("r")]), { depthOf: () => 0 });
  assert.ok(codes(r).includes("write_scope_in_read_only"));
});

test("the parent task can be passed directly instead of by id", () => {
  const parent = parentPlan();
  const r = inheritPlan(parent, plan([task("w", { profile: "write", write_scope: ["src/foo/x"] }), task("r")]),
    opts({ parentTask: parent.tasks[0], depthOf: () => 1 }));
  assert.equal(r.ok, true);
});

test("when the parent task cannot be found, no boundary is known and the write task is accepted", () => {
  // The missing parent task declares no write_scope, so under the roleless design there is no file boundary to apply.
  const r = inheritPlan(parentPlan(), plan([task("w", { profile: "write", write_scope: ["src/foo/x"] }), task("r")]), opts({ depthOf: () => 1 }));
  assert.equal(r.ok, true);
});

// ---- whole-result behavior ----------------------------------------------------------------------------------------------------

test("errors are collected together, not just the first", () => {
  const parent = parentPlan({ budget: { max_cost_usd: 1 }, constraints: { read_only: true } }); // A keeps its declared write_scope
  const r = call(parent, plan([task("w", { profile: "write", write_scope: ["a/**"] }), task("r")], { budget: { max_cost_usd: 9 }, constraints: { read_only: false } }));
  assert.deepEqual([...new Set(codes(r))].sort(), ["budget_above_parent", "constraint_relaxed", "write_scope_outside_parent"]);
});

test("no input is mutated and the materialized plan keeps Korean text", () => {
  const parent = parentPlan({ constraints: { forbid_commands: ["git push*"] }, budget: { max_cost_usd: 5 } });
  const child = plan([task("c1", { title: "회의록 요약 정리" }), task("c2")], { objective: "하위 작업" });
  const before = JSON.stringify([parent, child]);
  const r = call(parent, child);
  assert.equal(JSON.stringify([parent, child]), before);
  assert.equal(r.plan.tasks[0].title, "회의록 요약 정리");
  assert.equal(r.plan.objective, "하위 작업");
});

test("malformed input is reported as invalid_input, not thrown", () => {
  for (const bad of [null, undefined, 5, "x", { tasks: "no" }, { tasks: [], constraints: 3 }]) {
    const r = inheritPlan(null, bad, opts());
    assert.equal(r.ok, false);
    assert.equal(r.errors[0].code, "invalid_input");
  }
});

// ---- hardening ---------------------------------------------------------------------------------------------------------

test("wrapping inherited patterns is idempotent and keeps already wrapped ones", () => {
  const parent = parentPlan({ constraints: { forbid_commands: ["*git push*", "  rm -rf*  ", "", "*curl"] } });
  const r = call(parent, plan([task("c1"), task("c2")]));
  assert.deepEqual(r.plan.constraints.forbid_commands, ["*git push*", "*rm -rf*", "*curl*"]);
});

test("a child asking for fewer tasks than its parent allows keeps the lower number, a higher one is relaxed", () => {
  const parent = parentPlan({ budget: { max_tasks_total: 10 } });
  assert.equal(call(parent, plan([task("c1"), task("c2")], { budget: { max_tasks_total: 4 } })).plan.budget.max_tasks_total, 4);
  assert.deepEqual(codes(call(parent, plan([task("c1"), task("c2")], { budget: { max_tasks_total: 11 } }))), ["constraint_relaxed"]);
  assert.equal(call(parent, plan([task("c1"), task("c2")])).plan.budget.max_tasks_total, 10);
});

test("the tree total honours an ancestor's max_tasks_total as well as the global limit", () => {
  const parent = parentPlan({ budget: { max_tasks_total: 5 } });
  assert.deepEqual(codes(call(parent, plan([task("c1"), task("c2")]), { treeTaskCount: 4 })), ["task_limit_exceeded"]);
  assert.equal(call(parent, plan([task("c1"), task("c2")]), { treeTaskCount: 3 }).ok, true);
});

test("a parent run's max_depth is display metadata: it does not stop a child plan", () => {
  const parent = parentPlan({ budget: { max_depth: 1 } });
  const r = call(parent, plan([task("c1"), task("c2")]));
  assert.equal(r.ok, true);
});

test("a task without an id is still handled (the error carries no task id)", () => {
  const parent = parentPlan();
  const r = call(parent, plan([{ profile: "write", write_scope: ["docs/**"] }, task("r")]));
  assert.deepEqual(r.errors.map((e) => [e.code, e.task]), [["write_scope_outside_parent", undefined]]);
});

test("a write task with no write_scope of its own is left for the core to reject", () => {
  const r = call(parentPlan(), plan([task("w", { profile: "write" }), task("r")]));
  assert.equal(r.ok, true);
});

test("absolute paths inside the project root are compared by their relative form", () => {
  const r = call(parentPlan(), plan([task("w", { profile: "write", write_scope: [`${ROOT}/src/foo/a/**`] }), task("r")]));
  assert.equal(r.ok, true);
});

test("a long offending pattern is clipped inside the message", () => {
  const long = `docs/${"x".repeat(300)}/**`;
  const r = call(parentPlan(), plan([task("w", { profile: "write", write_scope: [long] }), task("r")]));
  assert.ok(Array.from(r.errors[0].detail).length < 140);
});
