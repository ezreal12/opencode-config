// E2E nesting-contract tests for the verifier-engine clone (2026-12-17 decisions 1-B, 2-B, 3-A).
// Real createSupervisor + fake runtime through the full flow:
//   plan -> start -> schedule/wait -> child plan -> child start -> child report -> parent report -> view/snapshot.
// Covers:
//   N1 a decomposable Worker Task opens a child Run and a grandchild Run; journal/snapshot record parentRun
//   N2 a verify Task opens a read_only evidence child Run; the child does not replace the parent verifier's verdict
//   N3 decomposable done without a child or reason is refused (split_required); no_split_reason allows it
//   N4 verify sub-plans must be read_only and may not carry write_scope or a verify-profile Task
//   N5 parent vs_view/snapshot sees child and grandchild Run ids and states
//   N6 direct Tasks (omitted kind or kind="direct") complete normally with no child Run
// Run: node --test .opencode/plugins/verifier-engine/test/e2e.nesting-contract.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor } from "../core.mjs";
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

function makeHarness() {
  const clock = createFakeClock();
  const fake = createFakeRuntime({
    clock,
    agents: ["Verifier-Sisyphus", "Verifier-Worker", "Verifier-Team-Member", "verifier"],
  });
  const journal = createMemoryJournal();
  const fs = createFakeFs();
  let s = 7;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime: fake, clock, journal, fs, rand });
  fake.attach((event) => core.onRuntime(event));
  return { core, fake, clock, journal, fs };
}

const worker = (id, extra = {}) => T(id, { agent: "Verifier-Worker", profile: "read", timeout_s: 300, ...extra });
const verifier = (id, extra = {}) =>
  T(id, { agent: "Verifier-Team-Member", profile: "verify", timeout_s: 300, ...extra });

const stateOf = (h, runId, taskId) => taskOf(h, runId, taskId)?.state;
const snap = (h, runId) => h.core.snapshot(runId);
const reportDone = (h, runId, taskId, extra = {}) =>
  h.core.report(sidOf(h, runId, taskId), { kind: "done", text: `${taskId} done`, ...extra });

/** Wait once with fake time, so a pending vs_wait resolves instead of blocking the test. */
async function waitOnce(h, owner, runId) {
  const pending = h.core.wait(owner, { runId, timeoutMs: 1000 });
  h.clock.jump(1000);
  return pending;
}

const createdEvents = (h) => h.journal.all().filter((e) => e.kind === "run.created");
const runOver = (state) => ["done", "done_unverified", "failed", "cancelled"].includes(state);

test("N1: decomposable Worker Task opens child and grandchild Runs; journal and snapshot record parentRun", async () => {
  const h = makeHarness();
  const parentRun = await startRun(h, [
    worker("w1", {
      profile: "write",
      write_scope: ["out/**"],
      kind: "decomposable",
      prompt: "split the work across child runs",
      done_when: "children finished",
    }),
  ]);
  const parentSid = sidOf(h, parentRun, "w1");
  assert.ok(parentSid, "parent w1 must have a session");
  assert.equal(stateOf(h, parentRun, "w1"), "active");

  // parent -> child plan/start
  const childPlan = {
    objective: "child work",
    max_concurrent: 2,
    tasks: [
      worker("c1", {
        kind: "decomposable",
        prompt: "split into a grandchild run",
        done_when: "grandchild finished",
      }),
    ],
  };
  const childPlanned = await h.core.plan(parentSid, childPlan);
  assert.equal(childPlanned.ok, true, `child plan must be accepted: ${JSON.stringify(childPlanned)}`);
  const childStarted = await h.core.start(parentSid, childPlanned.planId);
  assert.equal(childStarted.ok, true, `child start must succeed: ${JSON.stringify(childStarted)}`);
  const childRun = childStarted.runId;

  const childSnap = snap(h, childRun);
  assert.equal(childSnap.parentRun, parentRun, "child snapshot records its parent run");
  assert.equal(childSnap.owner, parentSid, "child run is owned by the parent Task session");
  assert.equal(childSnap.depth, 1);
  assert.equal(childSnap.root, parentRun);

  const childSid = sidOf(h, childRun, "c1");
  assert.ok(childSid, "child c1 must have a session");

  // child -> grandchild plan/start
  const grandPlan = {
    objective: "grandchild work",
    max_concurrent: 2,
    tasks: [worker("g1", { prompt: "do the leaf work", done_when: "leaf done" })],
  };
  const grandPlanned = await h.core.plan(childSid, grandPlan);
  assert.equal(grandPlanned.ok, true, `grandchild plan must be accepted: ${JSON.stringify(grandPlanned)}`);
  const grandStarted = await h.core.start(childSid, grandPlanned.planId);
  assert.equal(grandStarted.ok, true, `grandchild start must succeed: ${JSON.stringify(grandStarted)}`);
  const grandRun = grandStarted.runId;

  const grandSnap = snap(h, grandRun);
  assert.equal(grandSnap.parentRun, childRun, "grandchild snapshot records its parent run");
  assert.equal(grandSnap.owner, childSid);
  assert.equal(grandSnap.depth, 2);
  assert.equal(grandSnap.root, parentRun);

  // journal has nested run.created events with parentRun/owner/depth
  const created = createdEvents(h);
  const childEv = created.find((e) => e.run === childRun);
  const grandEv = created.find((e) => e.run === grandRun);
  assert.ok(childEv, "journal has run.created for the child Run");
  assert.equal(childEv.parentRun, parentRun);
  assert.equal(childEv.owner, parentSid);
  assert.equal(childEv.depth, 1);
  assert.ok(grandEv, "journal has run.created for the grandchild Run");
  assert.equal(grandEv.parentRun, childRun);
  assert.equal(grandEv.owner, childSid);
  assert.equal(grandEv.depth, 2);

  // grandchild reports done; then child reports done using its completed child Run; then parent reports done
  const grandDone = await reportDone(h, grandRun, "g1");
  assert.equal(grandDone.ok, true, `grandchild done must be accepted: ${JSON.stringify(grandDone)}`);
  assert.equal(stateOf(h, grandRun, "g1"), "done");
  assert.ok(runOver(snap(h, grandRun).state), `grandchild run must be over, got ${snap(h, grandRun).state}`);

  const childDone = await reportDone(h, childRun, "c1");
  assert.equal(childDone.ok, true, `child done must be accepted with a completed sub-run: ${JSON.stringify(childDone)}`);
  assert.equal(stateOf(h, childRun, "c1"), "done");

  const parentDone = await reportDone(h, parentRun, "w1");
  assert.equal(parentDone.ok, true, `parent done must be accepted with a completed child run: ${JSON.stringify(parentDone)}`);
  assert.equal(stateOf(h, parentRun, "w1"), "done");

  const waited = await waitOnce(h, "root", parentRun);
  assert.ok(["event", "finished"].includes(waited.reason), `vs_wait must resolve for the parent, got ${JSON.stringify(waited)}`);
  assert.ok(Array.isArray(waited.events) && waited.events.length >= 1, "vs_wait returns at least one event");
});

test("N2: verify Task opens a read_only evidence child Run; the child does not replace the parent's final verdict", async () => {
  const h = makeHarness();
  const parentRun = await startRun(h, [
    verifier("v1", { prompt: "judge COND 1 using an evidence sub-run", done_when: "COND 1 judged" }),
  ]);
  const verifySid = sidOf(h, parentRun, "v1");
  assert.ok(verifySid, "verify task v1 must have a session");
  assert.equal(taskOf(h, parentRun, "v1").profile, "verify");

  // The verify task opens a read_only evidence sub-run.
  const evidencePlan = {
    objective: "collect evidence for COND 1",
    max_concurrent: 2,
    constraints: { read_only: true },
    tasks: [worker("e1", { prompt: "read files and collect evidence", done_when: "evidence collected" })],
  };
  const planned = await h.core.plan(verifySid, evidencePlan);
  assert.equal(planned.ok, true, `read_only evidence plan must be accepted: ${JSON.stringify(planned)}`);
  const started = await h.core.start(verifySid, planned.planId);
  assert.equal(started.ok, true, `evidence child start must succeed: ${JSON.stringify(started)}`);
  const evidenceRun = started.runId;

  const evSnap = snap(h, evidenceRun);
  assert.equal(evSnap.parentRun, parentRun);
  assert.equal(evSnap.owner, verifySid);
  assert.equal(evSnap.depth, 1);
  assert.equal(evSnap.plan.constraints.read_only, true, "evidence sub-run carries read_only");
  const evidenceSid = sidOf(h, evidenceRun, "e1");
  assert.equal(taskOf(h, evidenceRun, "e1").profile, "read", "read_only folds the child task profile to read");

  // read_only is enforced by the guard too
  const writeVerdict = h.core.guard(evidenceSid, "write", { filePath: "evidence-out.txt" });
  assert.equal(writeVerdict.allow, false, "write must be refused in a read_only evidence run");
  assert.match(String(writeVerdict.reason), /read_only/);
  const editVerdict = h.core.guard(evidenceSid, "edit", { filePath: "evidence-out.txt" });
  assert.equal(editVerdict.allow, false, "edit must be refused in a read_only evidence run");
  const readVerdict = h.core.guard(evidenceSid, "read", { filePath: "README.md" });
  assert.equal(readVerdict.allow, true, "read stays allowed in a read_only evidence run");

  // Evidence child finishes, but the parent verify task has not judged anything yet.
  const evDone = await reportDone(h, evidenceRun, "e1");
  assert.equal(evDone.ok, true, `evidence child done must be accepted: ${JSON.stringify(evDone)}`);
  assert.equal(stateOf(h, evidenceRun, "e1"), "done");
  assert.ok(runOver(snap(h, evidenceRun).state));
  assert.equal(stateOf(h, parentRun, "v1"), "active", "child completion must not finalize the parent verify Task");
  const beforeParent = snap(h, parentRun);
  assert.equal(beforeParent.state, "running", "parent Run stays running until the verifier reports");
  assert.equal(beforeParent.verified, null, "no verdict exists before the parent verifier reports");

  // The parent verifier reports the final verdict.
  const finalReport = await h.core.report(verifySid, { kind: "done", text: "COND 1 PASS" });
  assert.equal(finalReport.ok, true, `parent verify done must be accepted: ${JSON.stringify(finalReport)}`);
  assert.equal(stateOf(h, parentRun, "v1"), "done");
  const afterParent = snap(h, parentRun);
  assert.equal(afterParent.state, "done", "the parent verifier's report completes the Run");
  assert.equal(afterParent.verified, true, "the final verdict comes from the parent verifier");

  // Parent view still exposes the evidence child run.
  const tree = h.core.view("root", { runId: parentRun, mode: "tree" });
  assert.equal(tree.ok, true);
  const evidenceView = tree.data.runs.find((r) => r.id === evidenceRun);
  assert.ok(evidenceView, "parent view tree includes the evidence child Run");
  assert.equal(evidenceView.parentRun, parentRun);
});

test("N3: decomposable done without a child or reason is refused (split_required); no_split_reason allows it", async () => {
  const h = makeHarness();
  const runId = await startRun(h, [
    worker("d1", {
      kind: "decomposable",
      prompt: "work that might not split",
      done_when: "work done",
    }),
  ]);
  const sid = sidOf(h, runId, "d1");
  assert.ok(sid);

  // no child Run and no reason -> split_required
  const refused = await h.core.report(sid, { kind: "done", text: "done without splitting" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "split_required", `got: ${JSON.stringify(refused)}`);
  assert.equal(stateOf(h, runId, "d1"), "active", "a refused done report leaves the Task active");

  // a blank reason is not a reason
  const blank = await h.core.report(sid, { kind: "done", text: "done", no_split_reason: "   " });
  assert.equal(blank.ok, false);
  assert.equal(blank.error, "split_required", `blank reason must still be refused: ${JSON.stringify(blank)}`);
  assert.equal(stateOf(h, runId, "d1"), "active");

  // a non-empty no_split_reason allows done
  const accepted = await h.core.report(sid, {
    kind: "done",
    text: "done without splitting",
    no_split_reason: "single atomic file cannot be split into independent units",
  });
  assert.equal(accepted.ok, true, `no_split_reason must allow done: ${JSON.stringify(accepted)}`);
  assert.equal(stateOf(h, runId, "d1"), "done");
});

test("N4: verify sub-plans must be read_only and may not carry write_scope or a verify-profile Task", async () => {
  const h = makeHarness();
  const parentRun = await startRun(h, [
    verifier("v1", { prompt: "judge with sub-run", done_when: "judged" }),
  ]);
  const verifySid = sidOf(h, parentRun, "v1");

  // One plan with all three defects: one pass must name every code.
  const badPlan = {
    objective: "invalid evidence plan",
    max_concurrent: 2,
    tasks: [
      {
        id: "e1",
        agent: "Verifier-Worker",
        profile: "verify",
        write_scope: ["out/**"],
        prompt: "collect evidence",
        done_when: "evidence collected",
        timeout_s: 300,
      },
    ],
  };
  const bad = await h.core.plan(verifySid, badPlan);
  assert.equal(bad.ok, false, "the invalid verify sub-plan must be rejected");
  const codes = new Set((bad.errors ?? []).map((e) => e.code));
  assert.ok(codes.has("verify_subrun_read_only_required"), `missing read_only error: ${JSON.stringify(bad.errors)}`);
  assert.ok(codes.has("verify_subrun_write_scope_forbidden"), `missing write_scope error: ${JSON.stringify(bad.errors)}`);
  assert.ok(codes.has("verify_subrun_verify_profile_forbidden"), `missing verify-profile error: ${JSON.stringify(bad.errors)}`);

  // missing read_only alone is refused
  const noReadOnly = await h.core.plan(verifySid, {
    objective: "no read_only",
    max_concurrent: 2,
    tasks: [worker("e1", { prompt: "read", done_when: "read done" })],
  });
  assert.equal(noReadOnly.ok, false);
  assert.ok(noReadOnly.errors.some((e) => e.code === "verify_subrun_read_only_required"));

  // read_only + write_scope is refused
  const withScope = await h.core.plan(verifySid, {
    objective: "read_only with write_scope",
    max_concurrent: 2,
    constraints: { read_only: true },
    tasks: [worker("e1", { write_scope: ["out/**"], prompt: "read", done_when: "read done" })],
  });
  assert.equal(withScope.ok, false);
  assert.ok(withScope.errors.some((e) => e.code === "verify_subrun_write_scope_forbidden"));

  // read_only + verify profile is refused
  const withVerify = await h.core.plan(verifySid, {
    objective: "read_only with verify task",
    max_concurrent: 2,
    constraints: { read_only: true },
    tasks: [verifier("e1", { prompt: "verify", done_when: "verified" })],
  });
  assert.equal(withVerify.ok, false);
  assert.ok(withVerify.errors.some((e) => e.code === "verify_subrun_verify_profile_forbidden"));

  // the clean read_only plan is accepted and starts
  const good = await h.core.plan(verifySid, {
    objective: "clean evidence plan",
    max_concurrent: 2,
    constraints: { read_only: true },
    tasks: [worker("e1", { prompt: "read", done_when: "read done" })],
  });
  assert.equal(good.ok, true, `clean evidence plan must be accepted: ${JSON.stringify(good)}`);
  const started = await h.core.start(verifySid, good.planId);
  assert.equal(started.ok, true);
  assert.equal(snap(h, started.runId).plan.constraints.read_only, true);
});

test("N5: parent vs_view and snapshots show child and grandchild Run ids and states", async () => {
  const h = makeHarness();
  const parentRun = await startRun(h, [
    worker("w1", { kind: "decomposable", prompt: "parent work", done_when: "children done" }),
  ]);
  const parentSid = sidOf(h, parentRun, "w1");

  const childPlan = {
    objective: "child view work",
    max_concurrent: 2,
    tasks: [worker("c1", { kind: "decomposable", prompt: "child work", done_when: "grandchild done" })],
  };
  const childPlanRes = await h.core.plan(parentSid, childPlan);
  assert.equal(childPlanRes.ok, true, JSON.stringify(childPlanRes));
  const childRun = (await h.core.start(parentSid, childPlanRes.planId)).runId;
  const childSid = sidOf(h, childRun, "c1");

  const grandPlan = {
    objective: "grandchild view work",
    max_concurrent: 2,
    tasks: [worker("g1", { prompt: "leaf work", done_when: "leaf done" })],
  };
  const grandPlanRes = await h.core.plan(childSid, grandPlan);
  assert.equal(grandPlanRes.ok, true, JSON.stringify(grandPlanRes));
  const grandRun = (await h.core.start(childSid, grandPlanRes.planId)).runId;
  assert.equal(stateOf(h, grandRun, "g1"), "active");

  // parent view tree: child and grandchild runs with ids, states, parentRun link
  const tree = h.core.view("root", { runId: parentRun, mode: "tree" });
  assert.equal(tree.ok, true, JSON.stringify(tree));
  const treeById = new Map(tree.data.runs.map((r) => [r.id, r]));
  assert.ok(treeById.has(parentRun), "tree has the parent Run");
  assert.ok(treeById.has(childRun), "tree has the child Run");
  assert.ok(treeById.has(grandRun), "tree has the grandchild Run");
  assert.equal(treeById.get(childRun).parentRun, parentRun);
  assert.equal(treeById.get(grandRun).parentRun, childRun);
  assert.equal(treeById.get(grandRun).depth, 2);
  assert.ok(["active", "running"].includes(treeById.get(grandRun).state), `grandchild state: ${treeById.get(grandRun).state}`);

  // snapshotTree exposes the same runs
  const treeSnap = h.core.snapshotTree(parentRun);
  assert.ok(treeSnap, "snapshotTree returns the tree");
  const snapIds = treeSnap.runs.map((r) => r.id);
  assert.ok(snapIds.includes(childRun) && snapIds.includes(grandRun), `snapshotTree missing nested runs: ${snapIds.join(",")}`);

  // parent view status: nodes carry the nested run ids as keys
  const status = h.core.view("root", { runId: parentRun, mode: "status" });
  assert.equal(status.ok, true, JSON.stringify(status));
  const nodeKeys = status.data.nodes.map((n) => n.key);
  assert.ok(nodeKeys.includes(`${childRun}:c1`), `status missing child node: ${nodeKeys.join(",")}`);
  assert.ok(nodeKeys.includes(`${grandRun}:g1`), `status missing grandchild node: ${nodeKeys.join(",")}`);

  // parent view report: runs list includes child and grandchild
  const report = h.core.view("root", { runId: parentRun, mode: "report" });
  assert.equal(report.ok, true, JSON.stringify(report));
  const reportIds = report.data.runs.map((r) => r.id);
  assert.ok(reportIds.includes(childRun) && reportIds.includes(grandRun), `report view missing nested runs: ${reportIds.join(",")}`);

  // parent can also view the child Run directly
  const direct = h.core.view("root", { runId: childRun, mode: "tree" });
  assert.equal(direct.ok, true, JSON.stringify(direct));
  const directIds = direct.data.runs.map((r) => r.id);
  assert.ok(directIds.includes(childRun) && directIds.includes(grandRun));
});

test("N6: direct Tasks (omitted kind or kind=direct) complete normally with no child Run", async () => {
  const h = makeHarness();
  const runId = await startRun(h, [
    worker("d0", { prompt: "direct default", done_when: "done" }),
    worker("d1", { kind: "direct", prompt: "direct explicit", done_when: "done" }),
  ]);

  const created = createdEvents(h).find((e) => e.run === runId);
  assert.ok(created, "parent run.created recorded");
  const kinds = Object.fromEntries(created.plan.tasks.map((t) => [t.id, t.kind]));
  assert.equal(kinds.d0, "direct", "omitted kind normalizes to direct");
  assert.equal(kinds.d1, "direct");

  const d0Sid = sidOf(h, runId, "d0");
  const d1Sid = sidOf(h, runId, "d1");
  assert.ok(d0Sid && d1Sid);

  const r0 = await reportDone(h, runId, "d0");
  assert.equal(r0.ok, true, `direct d0 done must be accepted: ${JSON.stringify(r0)}`);
  const r1 = await reportDone(h, runId, "d1");
  assert.equal(r1.ok, true, `direct d1 done must be accepted: ${JSON.stringify(r1)}`);

  assert.equal(stateOf(h, runId, "d0"), "done");
  assert.equal(stateOf(h, runId, "d1"), "done");
  assert.equal(h.core.snapshotsOwnedBy(d0Sid).length, 0, "direct d0 opened no child Run");
  assert.equal(h.core.snapshotsOwnedBy(d1Sid).length, 0, "direct d1 opened no child Run");
  assert.ok(runOver(snap(h, runId).state), `run must finish, got ${snap(h, runId).state}`);

  const waited = await waitOnce(h, "root", runId);
  assert.ok(["event", "finished"].includes(waited.reason), `vs_wait must resolve, got ${JSON.stringify(waited)}`);
});
