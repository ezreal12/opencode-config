// Receipts-mode acceptance: a run is accepted only when its own writes, verification and
// artifact checks agree. Legacy audit semantics are covered by core.integrate.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf, peek } from "./fake-runtime.mjs";

const done = (h, runId, taskId) => h.core.report(sidOf(h, runId, taskId), { kind: "done", summary: "ok" });
const receipts = { verification: "receipts" };

test("receipts mode: another process's change is foreign, not this run's failure", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a", { profile: "write", write_scope: ["src/a/**"] }), T("b")], { constraints: receipts });
  const a = sidOf(h, runId, "a");
  assert.equal(h.core.guard(a, "write", { filePath: "src/a/x.go" }).allow, true);
  h.fake.changed = ["src/a/x.go", "elsewhere/x.md"];
  await done(h, runId, "a");
  await done(h, runId, "b");
  const snap = h.core.snapshot(runId);
  assert.equal(snap.state, "done_unverified");
  assert.deepEqual(snap.problems, null);
  assert.deepEqual(snap.foreignChanges, ["elsewhere/x.md"]);
});

test("receipts mode: verified + accepted only after the command really ran", async () => {
  const h = createHarness();
  const runId = await startRun(h, [
    T("a", { profile: "write", write_scope: ["out/**"], artifacts: ["out/a.md"] }),
    T("b"),
  ], { verify: { commands: ["npm test"], done_when: "tests pass" }, constraints: receipts });
  const a = sidOf(h, runId, "a");
  h.fs.touch("out/a.md", h.clock.now());
  assert.equal(h.core.guard(a, "write", { filePath: "out/a.md" }).allow, true);
  h.fake.changed = ["out/a.md", "foreign.txt"];
  await done(h, runId, "a");
  await done(h, runId, "b");
  const verify = taskOf(h, runId, "verify");
  h.core.noteToolDone(verify.sid, { tool: "bash", command: "npm test" });
  await h.core.report(verify.sid, { kind: "done", summary: "passed" });
  const snap = h.core.snapshot(runId);
  assert.equal(snap.state, "done");
  assert.equal(snap.verified, true);
  assert.equal(snap.verification, "passed");
  assert.equal(snap.acceptance, "accepted");
  assert.deepEqual(snap.foreignChanges, ["foreign.txt"]);
});

test("receipts mode: failed audit keeps verification evidence but is never verified", async () => {
  const h = createHarness();
  const runId = await startRun(h, [
    T("a", { profile: "write", write_scope: ["out/**"], artifacts: ["out/a.md"] }),
    T("b"),
  ], { verify: { commands: ["npm test"], done_when: "tests pass" }, constraints: receipts });
  const a = sidOf(h, runId, "a");
  h.fs.touch("out/a.md", h.clock.now());
  h.core.guard(a, "write", { filePath: "out/a.md" });
  await done(h, runId, "a");
  await done(h, runId, "b");
  const verify = taskOf(h, runId, "verify");
  h.core.noteToolDone(verify.sid, { tool: "bash", command: "npm test" });
  h.fs.files.delete("out/a.md");
  await h.core.report(verify.sid, { kind: "done", summary: "passed" });
  const snap = h.core.snapshot(runId);
  assert.equal(snap.state, "failed");
  assert.equal(snap.verified, false);
  assert.equal(snap.verification, "passed");
  assert.equal(snap.acceptance, "rejected");
  assert.match(snap.problems.join(","), /artifact_missing:out\/a\.md/);
});

test("a plan's own verify-profile task is the only verification authority", async () => {
  const h = createHarness();
  const runId = await startRun(h, [
    T("a"),
    T("b"),
    T("v1", { profile: "verify", agent: "verifier" }),
  ], { verify: { commands: ["npm test"], done_when: "tests pass" }, constraints: receipts });
  await done(h, runId, "a");
  await done(h, runId, "b");
  const v1 = taskOf(h, runId, "v1");
  h.core.noteToolDone(v1.sid, { tool: "bash", command: "npm test" });
  await h.core.report(v1.sid, { kind: "done", summary: "passed" });
  assert.equal(taskOf(h, runId, "verify"), undefined, "no second verify task was injected");
  assert.equal(h.journal.all().filter((e) => e.kind === "run.verify_added").length, 0);
  assert.equal(h.core.snapshot(runId).verification, "passed");
  assert.equal(h.core.snapshot(runId).acceptance, "accepted");
});

test("guard fails closed when a run/task mapping is incomplete", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { constraints: receipts });
  h.core.registerFork("orphan-fork", { run: runId, task: null, attempt: null });
  const verdict = h.core.guard("orphan-fork", "write", { filePath: "x.txt" });
  assert.equal(verdict.allow, false);
  assert.match(verdict.reason, /capability_unknown/);
});

test("the injected verifier receives the artifact paths directly", async () => {
  const h = createHarness();
  const runId = await startRun(h, [
    T("a", { profile: "write", write_scope: ["out/**"], artifacts: ["out/a.md"] }),
    T("b"),
  ], { verify: { commands: ["npm test"], done_when: "tests pass" }, constraints: receipts });
  const a = sidOf(h, runId, "a");
  h.fs.touch("out/a.md", h.clock.now());
  h.core.guard(a, "write", { filePath: "out/a.md" });
  await done(h, runId, "a");
  await done(h, runId, "b");
  const verify = taskOf(h, runId, "verify");
  const prompt = h.fake.promptsTo(verify.sid)[0].text;
  assert.match(prompt, /out\/a\.md/);
});
