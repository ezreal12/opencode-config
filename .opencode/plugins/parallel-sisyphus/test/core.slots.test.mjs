// Supervisor core, theme: slots for leaves, orchestrator monitoring, report nag, and what happens when an
// orchestrator ends without finishing (design 5.24.3 nag, 5.24.5, 5.24.11, 5.24.14, 5.24.17).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf, peek } from "./fake-runtime.mjs";

// B4: orchestrate tasks with a write_scope count as writers in the overlap check, so parallel conductors get disjoint scopes
const orch = (id) => T(id, { profile: "orchestrate", write_scope: [`${id}/**`] });
const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const sig = (h, name) => h.journal.all().filter((e) => e.kind === "signal" && e.signal === name);

test("only leaf attempts take slots: waiting orchestrators do not starve their children", async () => {
  const h = createHarness({ limits: { global_limit: 3 } });
  const run1 = await startRun(h, [orch("o1"), orch("o2"), orch("o3")]);
  assert.equal(h.fake.callsOf("createSession").length, 3);
  const subs = [];
  for (const id of ["o1", "o2", "o3"]) subs.push(await startRun(h, [T(`${id}x`), T(`${id}y`)], {}, sidOf(h, run1, id)));
  const started = subs.flatMap((run) => [...h.core.snapshot(run).tasks]).filter((t) => t.state === "active").length;
  assert.equal(started, 3, "three leaves run although three orchestrators are alive");
  assert.equal(h.fake.callsOf("createSession").length, 6);
});

test("max_live_sessions refuses a new sub-run with session_limit instead of queueing it", async () => {
  const h = createHarness({ limits: { max_live_sessions: 4 } });
  const run1 = await startRun(h, [orch("o"), T("b")]);
  const o = sidOf(h, run1, "o");
  const planned = await h.core.plan(o, { objective: "x", max_concurrent: 5, tasks: [T("x"), T("y"), T("z")] });
  const refused = await h.core.start(o, planned.planId);
  assert.deepEqual([refused.ok, refused.error], [false, "session_limit"]);
  assert.equal(h.fake.callsOf("createSession").length, 2, "nothing was started or queued");
  await h.core.report(sidOf(h, run1, "b"), { kind: "done", text: "ok" });
  const again = await h.core.start(o, planned.planId);
  assert.equal(again.ok, true, "the same plan starts when there is room");
});

test("an orchestrator with live sub-runs gets no idle reminder, no end-without-report and no timeout", async () => {
  const h = createHarness({ limits: { default_timeout: 100_000 } });
  const run1 = await startRun(h, [orch("o"), T("b")]);
  const o = sidOf(h, run1, "o");
  await startRun(h, [T("x", { timeout_s: 100_000 }), T("y", { timeout_s: 100_000 })], {}, o);
  await h.fake.emit({ sid: o, type: "idle" });
  await h.advance(600_000, 20_000);
  assert.equal(taskOf(h, run1, "o").attemptState, "working");
  assert.equal(h.fake.promptsTo(o).filter((p) => /You went idle/.test(p.text)).length, 0, "no idle reminder");
});

test("but not for ever: silence longer than orchestrator_max_silence is stalled; a child's news resets it", async () => {
  const h = createHarness({ limits: { orchestrator_max_silence: 100_000, report_every: 10_000_000, stall_after: 10_000_000 } });
  const run1 = await startRun(h, [orch("o"), T("b")]);
  const o = sidOf(h, run1, "o");
  const run2 = await startRun(h, [T("x"), T("y")], {}, o);
  await h.advance(90_000, 10_000);
  await h.core.report(sidOf(h, run2, "x"), { kind: "progress", text: "still going" });
  await h.advance(90_000, 10_000);
  assert.equal(sig(h, "stalled").filter((e) => e.task === "o").length, 0, "news below resets the silence");
  await h.advance(30_000, 10_000);
  const stalled = sig(h, "stalled").filter((e) => e.task === "o");
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].cls, "immediate");
});

test("report nag: a working child that has not reported for report_every is asked by noReply, never a normal prompt", async () => {
  const h = createHarness({ limits: { report_every: 60_000, stall_after: 10_000_000 } });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.advance(61_000, 5_000);
  const nag = h.fake.promptsTo(a).at(-1);
  assert.equal(nag.noReply, true);
  assert.match(nag.text, /ps_report/);
  assert.equal(h.fake.promptsTo(a).length, 2);
  await h.core.report(a, { kind: "progress", text: "here" });
  await h.advance(30_000, 5_000);
  assert.equal(h.fake.promptsTo(a).length, 2, "a report restarts the interval");
});

test("ignored nags are counted in the status view; from the second ignored one the parent gets report_overdue", async () => {
  const h = createHarness({ limits: { report_every: 60_000, stall_after: 10_000_000 } });
  const run = await startRun(h, [T("a"), T("b")]);
  await h.advance(61_000, 5_000);
  await h.advance(60_000, 5_000);
  const node = () => h.core.view("root", { mode: "status", runId: run }).data.nodes.find((n) => n.id === "a");
  assert.equal(node().ignored, 1);
  const overdue = () => sig(h, "report_overdue").filter((e) => e.task === "a");
  assert.equal(overdue().length, 0);
  await h.advance(60_000, 5_000);
  assert.equal(node().ignored, 2);
  assert.equal(overdue().length, 1);
  assert.equal(overdue()[0].cls, "info");
});

test("no nag for a child waiting for its parent, a paused child, or an orchestrator with live sub-runs", async () => {
  const h = createHarness({ limits: { report_every: 60_000, stall_after: 10_000_000, orchestrator_max_silence: 10_000_000 } });
  const run1 = await startRun(h, [orch("o"), T("b"), T("c")]);
  const o = sidOf(h, run1, "o");
  await startRun(h, [T("x"), T("y")], {}, o);
  const b = sidOf(h, run1, "b");
  const c = sidOf(h, run1, "c");
  void h.core.ask(b, { question: "q" });
  await h.core.control("root", run1, "c", "pause");
  await h.advance(300_000, 10_000);
  assert.equal(h.fake.promptsTo(o).filter((p) => p.noReply).length, 0);
  assert.equal(h.fake.promptsTo(b).filter((p) => p.noReply).length, 0);
  assert.equal(h.fake.promptsTo(c).filter((p) => p.noReply).length, 0);
});

// ---------------------------------------------------------------- an orchestrator that ends without finishing

async function failedOrchestrator() {
  const h = createHarness();
  const run1 = await startRun(h, [orch("o"), T("b")]);
  const o = sidOf(h, run1, "o");
  const run2 = await startRun(h, [T("x"), T("y")], {}, o);
  await h.core.report(sidOf(h, run2, "x"), { kind: "progress", text: "half done" });
  await h.core.report(o, { kind: "failed", text: "I cannot go on" });
  return { h, run1, run2, o };
}

test("an orchestrator that fails freezes its sub-run, tells its parent once, and gets no more prompts", async () => {
  const { h, run1, run2, o } = await failedOrchestrator();
  assert.equal(h.core.snapshot(run2).state, "frozen");
  assert.equal(h.core.guard(sidOf(h, run2, "x"), "read", {}).allow, false, "frozen like paused");
  assert.ok(h.fake.aborted().includes(sidOf(h, run2, "x")));
  const woken = await h.core.wait("root", { timeoutMs: 1000 });
  const names = woken.events.map((e) => e.signal);
  assert.ok(names.includes("subtree_unresolved"));
  assert.ok(names.includes("failed"));
  await h.fake.emit({ sid: o, type: "idle" });
  await h.core.report(sidOf(h, run2, "y"), { kind: "blocked", text: "stuck" }).catch(() => {});
  await h.advance(120_000, 10_000);
  assert.equal(h.fake.promptsTo(o).length, 1, "the ended session never gets another prompt");
  assert.ok(run1);
});

test("retry of a frozen orchestrator: the new attempt adopts the sub-run and its prompt names it; the grandchildren resume", async () => {
  const { h, run1, run2 } = await failedOrchestrator();
  const x = sidOf(h, run2, "x");
  const retry = await h.core.control("root", run1, "o", "retry");
  assert.equal(retry.ok, true);
  const newO = sidOf(h, run1, "o");
  assert.equal(h.core.snapshot(run2).owner, newO, "owner moved to the new attempt");
  assert.equal(h.core.snapshot(run2).state, "running");
  const first = h.fake.promptsTo(newO)[0].text;
  assert.match(first, new RegExp(`\\[sub-run ${run2}\\]`));
  assert.match(first, /ps_view runs/);
  assert.match(first, /half done/);
  assert.match(h.fake.promptsTo(x).at(-1).text, /일시정지했다가 재개/);
  assert.equal(h.core.guard(x, "read", {}).allow, true);
});

test("cancel of a frozen orchestrator cancels the sub-run too", async () => {
  const { h, run1, run2 } = await failedOrchestrator();
  assert.equal((await h.core.control("root", run1, "o", "cancel")).ok, true);
  assert.equal(h.core.snapshot(run2).state, "cancelled");
});

test("an orchestrator that idles out after its sub-run finished leaves nothing to freeze", async () => {
  const h = createHarness({ limits: { default_timeout: 10_000_000, orchestrator_max_silence: 10_000_000 } });
  const run1 = await startRun(h, [orch("o"), T("b")]);
  const o = sidOf(h, run1, "o");
  const run2 = await startRun(h, [T("x"), T("y")], {}, o);
  // the sub-run finishes, then the orchestrator idles past its timeout without reporting
  await h.core.report(sidOf(h, run2, "x"), { kind: "done", text: "ok" });
  await h.core.report(sidOf(h, run2, "y"), { kind: "done", text: "ok" });
  await h.fake.emit({ sid: o, type: "idle" });
  await h.advance(400_000, 10_000);
  assert.equal(taskOf(h, run1, "o").attemptState, "ended_without_report");
  assert.notEqual(h.core.snapshot(run2).state, "frozen", "a finished sub-run has nothing to freeze");
  void peek;
});
