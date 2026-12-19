// Unit tests for the 2026-12-17 verifier nesting decisions (1-B, 2-B, 3-A):
//   - normalizePlan accepts kind direct|decomposable, defaults to direct, rejects other values
//   - a decomposable task cannot report done without a child run or no_split_reason (split_required)
//   - a direct task reports done with neither
//   - child prompts carry the decomposable procedure and the verify-subrun rule
//   - a verify task's child plan must be read_only and may not use write_scope or a verify profile
// Run: node --test .opencode/plugins/verifier-engine/test/core.nesting-contract.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor, normalizePlan } from "../core.mjs";
import {
  createFakeRuntime,
  createFakeClock,
  createMemoryJournal,
  createFakeFs,
  startRun,
  sidOf,
} from "../../parallel-sisyphus/test/fake-runtime.mjs";

const AGENTS = ["Verifier-Sisyphus", "Verifier-Worker", "Verifier-Team-Member", "Verifier-Team-Lead", "verifier"];

function makeHarness() {
  const clock = createFakeClock();
  const fake = createFakeRuntime({ clock, agents: AGENTS });
  const journal = createMemoryJournal();
  const fs = createFakeFs();
  let s = 7;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime: fake, clock, journal, fs, rand });
  fake.attach((event) => core.onRuntime(event));
  return { core, fake, clock, journal, fs };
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

const reportDone = (h, runId, taskId, extra = {}) =>
  h.core.report(sidOf(h, runId, taskId), { kind: "done", summary: "done", ...extra });

test("normalizePlan: kind direct/decomposable accepted, missing defaults to direct, invalid is an error", () => {
  const base = { objective: "kind schema", max_concurrent: 2 };
  const ok = normalizePlan({
    ...base,
    tasks: [task("d", { kind: "direct" }), task("c", { kind: "decomposable" }), task("m")],
  });
  assert.equal(ok.errors, undefined, `unexpected shape errors: ${JSON.stringify(ok.errors)}`);
  assert.equal(ok.plan.tasks.find((t) => t.id === "d").kind, "direct");
  assert.equal(ok.plan.tasks.find((t) => t.id === "c").kind, "decomposable");
  assert.equal(ok.plan.tasks.find((t) => t.id === "m").kind, "direct", "missing kind must default to direct");

  const bad = normalizePlan({ ...base, tasks: [task("x", { kind: "parallel" })] });
  assert.ok(Array.isArray(bad.errors) && bad.errors.length > 0, "an invalid kind must be rejected");
  assert.ok(
    bad.errors.some((e) => e.code === "schema_invalid" && String(e.detail).includes("kind")),
    `expected a schema_invalid error naming kind, got: ${JSON.stringify(bad.errors)}`,
  );
});

test("decomposable done: refused without child run or reason (split_required), accepted with no_split_reason or a finished child run", async () => {
  // Neither a child run nor no_split_reason -> refused with split_required.
  {
    const h = makeHarness();
    const runId = await startRun(h, [task("d", { kind: "decomposable" })]);
    const res = await reportDone(h, runId, "d", { summary: "finished" });
    assert.equal(res.ok, false, `done without split must be refused: ${JSON.stringify(res)}`);
    assert.equal(res.error, "split_required", `got: ${JSON.stringify(res)}`);
  }

  // no_split_reason is accepted.
  {
    const h = makeHarness();
    const runId = await startRun(h, [task("d", { kind: "decomposable" })]);
    const res = await reportDone(h, runId, "d", {
      summary: "one file only",
      no_split_reason: "single-file edit, no independent part",
    });
    assert.equal(res.ok, true, `no_split_reason must allow done: ${JSON.stringify(res)}`);
  }

  // A finished child run is accepted (no no_split_reason).
  {
    const h = makeHarness();
    const runId = await startRun(h, [task("d", { kind: "decomposable" })]);
    const parentSid = sidOf(h, runId, "d");
    const childPlan = await h.core.plan(parentSid, {
      objective: "child evidence",
      max_concurrent: 2,
      tasks: [task("c1"), task("c2")],
    });
    assert.equal(childPlan.ok, true, `child plan rejected: ${JSON.stringify(childPlan.errors ?? childPlan)}`);
    const childStart = await h.core.start(parentSid, childPlan.planId);
    assert.equal(childStart.ok, true, `child start failed: ${JSON.stringify(childStart)}`);
    const childRunId = childStart.runId;
    for (const t of h.core.snapshot(childRunId).tasks) {
      const childDone = await h.core.report(t.sid, { kind: "done", summary: "child task done" });
      assert.equal(childDone.ok, true, `child task ${t.id} done refused: ${JSON.stringify(childDone)}`);
    }
    await h.core.schedule();
    const res = await reportDone(h, runId, "d", { summary: "child run complete" });
    assert.equal(res.ok, true, `done with a finished child run must be accepted: ${JSON.stringify(res)}`);
  }
});

test("direct task reports done without a child run or no_split_reason", async () => {
  const h = makeHarness();
  const runId = await startRun(h, [task("w", { kind: "direct" })]);
  const res = await reportDone(h, runId, "w");
  assert.equal(res.ok, true, `direct done must be accepted: ${JSON.stringify(res)}`);
});

test("prompts carry the decomposable procedure and the verify-subrun rule", async () => {
  const h = makeHarness();
  const runId = await startRun(h, [
    task("dec", { kind: "decomposable" }),
    task("v", { profile: "verify", agent: "Verifier-Team-Member" }),
  ]);

  const decPrompt = h.fake.promptsTo(sidOf(h, runId, "dec")).map((p) => p.text).join("\n");
  assert.ok(
    decPrompt.includes('vs_plan → vs_start → vs_wait → vs_view(mode="report")'),
    `decomposable procedure missing:\n${decPrompt}`,
  );
  assert.ok(decPrompt.includes("[decomposable]"), "decomposable directive missing");
  assert.ok(decPrompt.includes("no_split_reason"), "no_split_reason instruction missing");

  const verifyPrompt = h.fake.promptsTo(sidOf(h, runId, "v")).map((p) => p.text).join("\n");
  assert.ok(verifyPrompt.includes("[verify_subruns]"), `verify-subrun rule missing:\n${verifyPrompt}`);
  assert.ok(verifyPrompt.includes("constraints.read_only: true"), "verify child read_only rule missing");
  assert.ok(verifyPrompt.includes("write_scope"), "verify child write_scope prohibition missing");
  assert.ok(verifyPrompt.includes('profile "verify"'), "verify profile prohibition missing");
});

async function startVerifyParent() {
  const h = makeHarness();
  const runId = await startRun(h, [task("v", { profile: "verify", agent: "Verifier-Team-Member" })]);
  return { h, runId, sid: sidOf(h, runId, "v") };
}

const evidenceChildPlan = (over = {}) => ({
  objective: "verify evidence",
  max_concurrent: 2,
  constraints: { read_only: true },
  tasks: [task("e1"), task("e2")],
  ...over,
});

test("verify task child plan: constraints.read_only true is required", async () => {
  const { h, sid } = await startVerifyParent();
  const plan = evidenceChildPlan();
  delete plan.constraints;
  const res = await h.core.plan(sid, plan);
  assert.equal(res.ok, false, `plan without read_only must be refused: ${JSON.stringify(res)}`);
  assert.ok(
    res.errors.some((e) => e.code === "verify_subrun_read_only_required"),
    `missing verify_subrun_read_only_required: ${JSON.stringify(res.errors)}`,
  );
});

test("verify task child plan: write_scope is forbidden", async () => {
  const { h, sid } = await startVerifyParent();
  const res = await h.core.plan(sid, evidenceChildPlan({
    tasks: [task("w", { profile: "write", write_scope: ["out.md"] })],
  }));
  assert.equal(res.ok, false, `plan with write_scope must be refused: ${JSON.stringify(res)}`);
  assert.ok(
    res.errors.some((e) => e.code === "verify_subrun_write_scope_forbidden"),
    `missing verify_subrun_write_scope_forbidden: ${JSON.stringify(res.errors)}`,
  );
});

test("verify task child plan: a profile verify task is forbidden", async () => {
  const { h, sid } = await startVerifyParent();
  const res = await h.core.plan(sid, evidenceChildPlan({
    tasks: [task("e1"), task("v2", { profile: "verify", agent: "Verifier-Team-Member" })],
  }));
  assert.equal(res.ok, false, `plan with a verify-profile task must be refused: ${JSON.stringify(res)}`);
  assert.ok(
    res.errors.some((e) => e.code === "verify_subrun_verify_profile_forbidden"),
    `missing verify_subrun_verify_profile_forbidden: ${JSON.stringify(res.errors)}`,
  );
});

test("verify task child plan: read_only evidence tasks are accepted", async () => {
  const { h, sid } = await startVerifyParent();
  const res = await h.core.plan(sid, evidenceChildPlan());
  assert.equal(res.ok, true, `read_only evidence plan must be accepted: ${JSON.stringify(res.errors ?? res)}`);
});
