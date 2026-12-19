// Supervisor core, theme: plan validation (design 5.4, 5.12, 5.13).
// Seam: createSupervisor().plan() with the Fake runtime.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, P } from "./fake-runtime.mjs";
import { scopesOverlap } from "../core.mjs";

const codes = (result) => result.errors.map((e) => e.code);

async function assertRejected(h, tasks, overrides, code, extra = {}) {
  const result = await h.core.plan("root", P(tasks, overrides));
  assert.equal(result.ok, false, `plan should be rejected with ${code}`);
  assert.ok(codes(result).includes(code), `expected ${code} in ${JSON.stringify(result.errors)}`);
  if (extra.task) assert.ok(result.errors.some((e) => e.code === code && e.task === extra.task), `${code} should name task ${extra.task}`);
  return result;
}

// ---------------------------------------------------------------- a valid plan

test("a valid plan returns an id, a 12-char hash, waves and an estimate", async () => {
  const h = createHarness();
  const result = await h.core.plan("root", P([T("a"), T("b"), T("c", { after: ["a", "b"] })]));
  assert.equal(result.ok, true);
  assert.match(result.planId, /^p\d+_[0-9a-f]{6}$/);
  assert.match(result.hash, /^[0-9a-f]{12}$/);
  assert.ok(result.planId.endsWith(result.hash.slice(0, 6)), "plan id embeds the hash prefix");
  assert.deepEqual(result.waves, [["a", "b"], ["c"]]);
  assert.equal(result.estimate.tasks, 3);
  assert.ok(result.estimate.usd > 0);
});

test("the hash ignores key order, differs for different plans, and plan ids are never reused", async () => {
  const h = createHarness();
  const one = await h.core.plan("root", P([T("a"), T("b")]));
  const reordered = await h.core.plan("root", { tasks: [T("a"), T("b")].map((t) => Object.fromEntries(Object.entries(t).reverse())), max_concurrent: 5, objective: "x" });
  const other = await h.core.plan("root", P([T("a"), T("b", { prompt: "something else" })]));
  assert.equal(one.hash, reordered.hash);
  assert.notEqual(one.hash, other.hash);
  assert.equal(new Set([one.planId, reordered.planId, other.planId]).size, 3);
});

test("waves follow the longest dependency chain", async () => {
  const h = createHarness();
  const result = await h.core.plan("root", P([T("a"), T("b"), T("c", { after: ["a"] }), T("d", { after: ["c", "b"] })]));
  assert.deepEqual(result.waves, [["a", "b"], ["c"], ["d"]]);
});

// ---------------------------------------------------------------- rejection rules (5.4)

test("each invalid plan is rejected with a specific structured error", async () => {
  const h = createHarness();
  await assertRejected(h, [T("a")], {}, "tasks_min_2");
  await assertRejected(h, [T("a"), T("b")], { max_concurrent: 1 }, "max_concurrent_min_2");
  await assertRejected(h, [T("a"), T("b", { after: ["a"] })], {}, "independent_tasks_min_2");
  await assertRejected(h, [T("a"), T("b", { done_when: "  " })], {}, "done_when_required", { task: "b" });
  await assertRejected(h, [T("a"), T("b", { profile: "write" })], {}, "write_scope_required", { task: "b" });
  await assertRejected(h, [T("a"), T("b", { agent: "nope" })], {}, "agent_not_found", { task: "b" });
  await assertRejected(h, [T("a"), T("b", { after: ["zzz"] })], {}, "after_unknown", { task: "b" });
  await assertRejected(h, [T("a"), T("b", { inputs: ["zzz"] })], {}, "inputs_unknown", { task: "b" });
  await assertRejected(h, [T("a", { after: ["b"] }), T("b", { after: ["a"] }), T("c"), T("d")], {}, "after_cycle");
  await assertRejected(h, [T("a"), T("a")], {}, "duplicate_task_id", { task: "a" });
  await assertRejected(h, [T("a"), T("verify")], { verify: { done_when: "ok" } }, "reserved_task_id", { task: "verify" });
  await assertRejected(h, ["a", "b", "c"].map((id) => T(id)), { budget: { max_tasks_total: 2 } }, "task_limit_exceeded");
});

test("rejection errors carry a human readable detail and never throw", async () => {
  const h = createHarness();
  const result = await h.core.plan("root", P([T("a"), T("b", { agent: "nope" })]));
  assert.equal(result.ok, false);
  for (const error of result.errors) {
    assert.equal(typeof error.code, "string");
    assert.equal(typeof error.detail, "string");
    assert.ok(error.detail.length > 0);
  }
});

test("overlapping write scopes are rejected only for tasks that can run at the same time", async () => {
  const h = createHarness();
  await assertRejected(
    h,
    [T("a", { profile: "write", write_scope: ["src/**"] }), T("b", { profile: "write", write_scope: ["src/x/**"] })],
    {},
    "write_scope_overlap",
  );
  const ordered = await h.core.plan("root", P([T("a", { profile: "write", write_scope: ["src/**"] }), T("b", { profile: "write", write_scope: ["src/x/**"], after: ["a"] }), T("c")]));
  assert.equal(ordered.ok, true, "ordered by `after`, so no conflict");
  const disjoint = await h.core.plan("root", P([T("a", { profile: "write", write_scope: ["src/a/**"] }), T("b", { profile: "write", write_scope: ["src/b/**"] })]));
  assert.equal(disjoint.ok, true);
  assert.equal(scopesOverlap(["src/a/**"], ["src/b/**"]), false);
});

test("read_only forces the read profile and drops the write_scope requirement", async () => {
  const h = createHarness();
  const result = await h.core.plan("root", P([T("a", { profile: "write" }), T("b")], { constraints: { read_only: true } }));
  assert.equal(result.ok, true);
});

// ---------------------------------------------------------------- malformed input never throws

test("malformed plans come back as structured errors, not exceptions", async () => {
  const h = createHarness();
  const garbage = [
    undefined,
    null,
    "a string",
    42,
    [],
    {},
    { objective: "x" },
    { objective: "x", max_concurrent: 2, tasks: "nope" },
    { objective: "x", max_concurrent: 2, tasks: [null, 5, "x", []] },
    { objective: "x", max_concurrent: "two", tasks: [T("a"), T("b")] },
    { objective: "x", max_concurrent: 2, tasks: [{}, {}] },
    { objective: "x", max_concurrent: 2, tasks: [T("a", { id: 7 }), T("b")] },
    { objective: "x", max_concurrent: 2, tasks: [T("a", { profile: "root" }), T("b")] },
    { objective: "x", max_concurrent: 2, tasks: [T("a", { after: "b" }), T("b")] },
    { objective: "x", max_concurrent: 2, tasks: [T("a", { write_scope: "src" , profile: "write"}), T("b")] },
    { objective: 5, max_concurrent: 2, tasks: [T("a"), T("b")] },
    { objective: "x", max_concurrent: 2, tasks: [T("a", { prompt: "" }), T("b")] },
    { objective: "x", max_concurrent: 2, constraints: "none", tasks: [T("a"), T("b")] },
    { objective: "x", max_concurrent: 2, budget: { max_cost_usd: "lots" }, tasks: [T("a"), T("b")] },
  ];
  for (const input of garbage) {
    const result = await h.core.plan("root", input);
    assert.equal(result.ok, false, `should reject ${JSON.stringify(input)}`);
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
    assert.ok(result.errors.every((e) => typeof e.code === "string" && typeof e.detail === "string"));
  }
  const valid = await h.core.plan("root", P([T("a"), T("b")]));
  assert.equal(valid.ok, true, "a bad call does not poison later calls");
});

test("planning for a missing owner is a structured error too", async () => {
  const h = createHarness();
  const result = await h.core.plan("", P([T("a"), T("b")]));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes("owner_required"));
});

// ---------------------------------------------------------------- agents (5.12)

test("when the agent list cannot be read the plan is accepted and marked unverified_agent", async () => {
  const h = createHarness();
  h.fake.failNext("listAgents");
  const result = await h.core.plan("root", P([T("a"), T("b", { agent: "not-in-any-list" })]));
  assert.equal(result.ok, true);
  assert.equal(result.unverified_agent, true);
  const normal = await h.core.plan("root", P([T("a"), T("b")]));
  assert.equal(normal.unverified_agent, false);
});

// ---------------------------------------------------------------- models (5.13)

test("task models: anthropic is forbidden in any casing, malformed ids are rejected, provider/model passes", async () => {
  const h = createHarness();
  await assertRejected(h, [T("a"), T("b", { model: "anthropic/claude-x" })], {}, "model_forbidden", { task: "b" });
  await assertRejected(h, [T("a"), T("b", { model: "Anthropic/Claude-X" })], {}, "model_forbidden", { task: "b" });
  await assertRejected(h, [T("a"), T("b", { model: "just-a-name" })], {}, "model_invalid", { task: "b" });
  const ok = await h.core.plan("root", P([T("a"), T("b", { model: "minimax/MiniMax-M3" })]));
  assert.equal(ok.ok, true);
});

test("the parent session model becomes the plan's resolved_model; failures degrade to null", async () => {
  const h = createHarness({ parentModel: { providerID: "minimax", modelID: "M3" } });
  const result = await h.core.plan("root", P([T("a"), T("b")]));
  assert.deepEqual(result.resolved_model, { providerID: "minimax", modelID: "M3" });
  assert.deepEqual(h.fake.callsOf("parentModel")[0].args, ["root"]);
  h.fake.failNext("parentModel");
  const degraded = await h.core.plan("root", P([T("a"), T("b")]));
  assert.equal(degraded.ok, true);
  assert.equal(degraded.resolved_model, null);
});

test("an anthropic parent model is not silently inherited by tasks without their own model", async () => {
  const h = createHarness({ parentModel: { providerID: "anthropic", modelID: "claude-x" } });
  const inherited = await h.core.plan("root", P([T("a"), T("b")]));
  assert.equal(inherited.ok, false);
  assert.ok(codes(inherited).includes("model_forbidden"));
  const explicit = await h.core.plan("root", P([T("a", { model: "minimax/M3" }), T("b", { model: "minimax/M3" })]));
  assert.equal(explicit.ok, true);
});

// ---------------------------------------------------------------- text

test("Hangul in objective, titles and prompts is accepted and hashes stably", async () => {
  const h = createHarness();
  const input = P([T("a", { title: "원본 액션 정리", prompt: "PHP 원본 액션을 정리한다", done_when: "파일이 있다" }), T("b")], { objective: "2차 고객 요청" });
  const first = await h.core.plan("root", input);
  const second = await h.core.plan("root", JSON.parse(JSON.stringify(input)));
  assert.equal(first.ok, true);
  assert.equal(first.hash, second.hash);
});
