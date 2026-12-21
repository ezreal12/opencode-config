// Unit tests for the 2026-12-07 parallel-fanout decisions (D1 + D4, docs/2026-12-07-parallel-fanout-decisions.md §6-B/§6-D):
//   - a plan WITHOUT max_concurrent defaults to 10
//   - a plan WITH max_concurrent=1 is accepted with warnings only (serial_run / serial_reason_missing)
//   - a plan with 8 ready tasks and max_concurrent=3 is accepted with the fanout_below_ready warning only
//   - the plan table renders "준비 N / 슬롯 M" and "(슬롯 비어 있음)" when slots idle
// Run: node --test .opencode/plugins/verifier-engine/test/core.fanout.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor } from "../core.mjs";
import { renderPlanTable } from "../render.mjs";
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

const task = (id, extra = {}) => ({
  id,
  agent: "Verifier-Worker",
  profile: "read",
  prompt: `work ${id}`,
  done_when: `${id} done`,
  timeout_s: 300,
  ...extra,
});

const basePlan = (over = {}) => ({
  objective: "fanout decision test",
  max_concurrent: 2,
  tasks: [task("a"), task("b")],
  ...over,
});

test("D1: a plan without max_concurrent defaults to 10", async () => {
  const core = makeCore();
  const { max_concurrent, ...withoutMax } = basePlan();
  const res = await core.plan("root", withoutMax);
  assert.equal(res.ok, true, `expected acceptance with default, got: ${JSON.stringify(res.errors ?? res)}`);
  const started = await core.start("root", res.planId);
  assert.equal(started.ok, true, `start failed: ${JSON.stringify(started)}`);
  assert.equal(core.snapshot(started.runId).plan.max_concurrent, 10);
});

test("D1: an explicit max_concurrent overrides the default 10", async () => {
  const core = makeCore();
  const res = await core.plan("root", basePlan({ max_concurrent: 3 }));
  assert.equal(res.ok, true, `expected acceptance, got: ${JSON.stringify(res.errors ?? res)}`);
  const started = await core.start("root", res.planId);
  assert.equal(started.ok, true, `start failed: ${JSON.stringify(started)}`);
  assert.equal(core.snapshot(started.runId).plan.max_concurrent, 3);
});

test("D1: max_concurrent=0 and -1 are still refused (value too low, not missing)", async () => {
  const core = makeCore();
  for (const bad of [0, -1]) {
    const res = await core.plan("root", basePlan({ max_concurrent: bad }));
    assert.equal(res.ok, false, `max_concurrent=${bad} must be refused`);
    assert.ok(res.errors.some((e) => e.code === "max_concurrent_min_1"), `max_concurrent_min_1 missing for ${bad}`);
  }
});

test("D4: max_concurrent=1 with a SERIAL_REASON is accepted (serial_run warning, no reason warning)", async () => {
  const core = makeCore();
  const res = await core.plan("root", basePlan({
    max_concurrent: 1,
    constraints: { rules: ["SERIAL_REASON: 실행 환경이 1개 세션만 허용한다"] },
  }));
  assert.equal(res.ok, true, `expected acceptance, got: ${JSON.stringify(res.errors ?? res)}`);
  const codes = (res.warnings ?? []).map((w) => w.code);
  assert.ok(codes.includes("serial_run"), "serial_run warning missing");
  assert.ok(!codes.includes("serial_reason_missing"), "serial_reason_missing must NOT fire when the reason exists");
});

test("D4: max_concurrent=1 without a SERIAL_REASON fires both serial warnings and is still accepted", async () => {
  const core = makeCore();
  const res = await core.plan("root", basePlan({ max_concurrent: 1 }));
  assert.equal(res.ok, true, "warnings must never reject a plan (D4)");
  const codes = (res.warnings ?? []).map((w) => w.code);
  assert.ok(codes.includes("serial_run"), "serial_run warning missing");
  assert.ok(codes.includes("serial_reason_missing"), "serial_reason_missing warning missing");
});

test("D4: 8 ready tasks with max_concurrent=3 is accepted with fanout_below_ready warning only", async () => {
  const core = makeCore();
  const tasks = Array.from({ length: 8 }, (_, i) => task(`t${i}`));
  const res = await core.plan("root", basePlan({ max_concurrent: 3, tasks }));
  assert.equal(res.ok, true, "fanout_below_ready must be a warning, never a rejection");
  const codes = (res.warnings ?? []).map((w) => w.code);
  assert.ok(codes.includes("fanout_below_ready"), "fanout_below_ready warning missing");
  assert.ok(!codes.includes("serial_run") && !codes.includes("serial_reason_missing"), "no serial warnings expected at max=3");
});

test("D4: fanout_below_ready does NOT fire when max_concurrent >= min(ready, 5)", async () => {
  const core = makeCore();
  const tasks = Array.from({ length: 8 }, (_, i) => task(`t${i}`));
  const res = await core.plan("root", basePlan({ max_concurrent: 5, tasks }));
  assert.equal(res.ok, true);
  assert.ok(!(res.warnings ?? []).some((w) => w.code === "fanout_below_ready"), "no fanout warning at the recommended slot count");
});

test("render: the plan table shows 준비 N / 슬롯 M; slots all filled (ready > slots) has no idle marker", () => {
  const tasks = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, title: `t${i}`, agent: "Verifier-Worker", profile: "read", done_when: `${i} done` }));
  const plan = basePlan({ max_concurrent: 3, tasks });
  const res = { ok: true, planId: "p1_hash", hash: "abc123", waves: [tasks.map((t) => t.id)], estimate: { tasks: 8, usd: 0.08 } };
  const table = renderPlanTable(res, plan);
  assert.ok(table.includes("준비 8 / 슬롯 3"), `slot display missing:\n${table}`);
  assert.ok(!table.includes("(슬롯 비어 있음)"), "idle marker must not appear when ready tasks fill every slot");
});

test("render: fewer ready tasks than slots shows the idle marker", () => {
  const tasks = [task("a"), task("b")]; // 2 ready, 4 slots -> 2 idle
  const plan = basePlan({ max_concurrent: 4, tasks });
  const res = { ok: true, planId: "p3_hash", hash: "ghi789", waves: [["a", "b"]], estimate: { tasks: 2, usd: 0.02 } };
  const table = renderPlanTable(res, plan);
  assert.ok(table.includes("준비 2 / 슬롯 4"), `slot display missing:\n${table}`);
  assert.ok(table.includes("(슬롯 비어 있음)"), "idle-slot marker missing");
});

test("render: no idle-slot marker when slots are exactly filled", () => {
  const plan = basePlan({ max_concurrent: 2 });
  const res = { ok: true, planId: "p2_hash", hash: "def456", waves: [["a", "b"]], estimate: { tasks: 2, usd: 0.02 } };
  const table = renderPlanTable(res, plan);
  assert.ok(table.includes("준비 2 / 슬롯 2"), `slot display missing:\n${table}`);
  assert.ok(!table.includes("(슬롯 비어 있음)"), "idle marker must not appear when every slot is filled");
});
