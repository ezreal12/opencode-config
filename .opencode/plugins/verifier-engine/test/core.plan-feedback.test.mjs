// Unit tests for the 2026-12-05 vs_plan rejection-loop fix:
//   - a shape error no longer hides the deep validation layer: ONE rejection names BOTH
//     (before: normalizePlan's early return surfaced the verify.agent error in round 1 and
//      write_scope_required only in round 2+, forcing a full-JSON regeneration per retry)
//   - the rejection echo (plan-echo.mjs) summarizes the submitted payload so a retry
//     patches the named field instead of regenerating from memory
// Run: node --test .opencode/plugins/verifier-engine/test/core.plan-feedback.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor } from "../core.mjs";
import { planEcho } from "../plan-echo.mjs";
import {
  createFakeRuntime,
  createFakeClock,
  createMemoryJournal,
  createFakeFs,
} from "../../parallel-sisyphus/test/fake-runtime.mjs";

function makeCore() {
  const clock = createFakeClock();
  const runtime = createFakeRuntime({
    clock,
    agents: ["Verifier-Worker", "Verifier-Team-Member", "Verifier-Team-Lead", "verifier"],
  });
  let s = 7;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime, clock, journal: createMemoryJournal(), fs: createFakeFs(), rand });
  runtime.attach((event) => core.onRuntime(event));
  return core;
}

// The exact shape the live rejection loop produced (2026-12-05 session): a shape error
// (verify.agent: "") AND a deep error (write task without write_scope) in the same payload.
const brokenPlan = {
  objective: "demo task",
  max_concurrent: 2,
  verify: { agent: "", done_when: "all conditions judged" },
  tasks: [
    { id: "w0", title: "work", agent: "Verifier-Worker", profile: "write", prompt: "do work", done_when: "file exists", timeout_s: 300 },
    { id: "v1", title: "COND 1 verification", agent: "Verifier-Team-Member", profile: "verify", prompt: "judge C1", done_when: "C1 judged", artifacts: [".opencode/state/verifier-team-demo/verify-01.md"], inputs: ["w0"], timeout_s: 300 },
  ],
};

test("one rejection names the shape error AND the deep error (no one-layer-per-round)", async () => {
  const core = makeCore();
  const res = await core.plan("root", brokenPlan);
  assert.equal(res.ok, false);
  assert.ok(
    res.errors.some((e) => String(e.detail).includes("verify.agent")),
    "the shape error (verify.agent) is missing from the rejection",
  );
  assert.ok(
    res.errors.some((e) => e.code === "write_scope_required"),
    "the deep error (write_scope_required) was hidden by the shape error",
  );
});

test("a plan whose only defect is deep (shape clean) is still rejected with that defect", async () => {
  // Regression guard for the OLD behavior: shape errors returned before deep validation ran,
  // so a shape-clean plan had to reach validatePlan unchanged.
  const core = makeCore();
  const res = await core.plan("root", {
    ...brokenPlan,
    verify: { agent: "Verifier-Team-Member", done_when: "all conditions judged" },
  });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.code === "write_scope_required"), "write task without write_scope must still be reported");
});

test("a fully fixed plan is accepted", async () => {
  const core = makeCore();
  const res = await core.plan("root", {
    ...brokenPlan,
    verify: { agent: "Verifier-Team-Member", done_when: "all conditions judged" },
    tasks: brokenPlan.tasks.map((t) =>
      t.id === "w0" ? { ...t, write_scope: [".opencode/state/verifier-team-demo/**"] } : t,
    ),
  });
  assert.equal(res.ok, true, `expected acceptance, got: ${JSON.stringify(res.errors ?? res)}`);
});

test("planEcho summarizes the submitted payload per task, flagging the missing write_scope", () => {
  const echo = planEcho(brokenPlan);
  assert.ok(echo, "echo must render for a broken plan");
  assert.ok(echo.includes("w0"), "task id missing");
  assert.ok(echo.includes("write_scope=(없음)"), "missing write_scope not flagged");
  assert.ok(echo.includes("verify: {agent, done_when}"), "verify keys not summarized");
  assert.ok(echo.includes("v1"), "second task missing from the echo");
});

test("planEcho returns null for unusable input", () => {
  assert.equal(planEcho(null), null);
  assert.equal(planEcho("x"), null);
  assert.equal(planEcho({}), null);
});
