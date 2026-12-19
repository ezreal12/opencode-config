// Fix pass 2 (independent verification of the round-1 M3 run): regression tests at the public core interface.
//   P2-1  every clock stands still while paused (5.24.12 item 5)
//   P2-2  resume (and the cascaded resumes) go through the same two-phase ledger as the other control messages
//   P2-3  the resume text for a session that was not inside a tool
//   P2-4  one final verify_result per run
//   P2-5  a task that never started is "대기", not "paused"
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf } from "./fake-runtime.mjs";
import { renderStatus } from "../render.mjs";

async function tree(h, limits) {
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("c1"), T("c2"), T("c3", { after: ["c1"] })], {}, a);
  return { run1, run2, a, b: sidOf(h, run1, "b"), c1: sidOf(h, run2, "c1"), c2: sidOf(h, run2, "c2") };
}
const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const signals = (h, signal, task) => kinds(h, "signal").filter((e) => e.signal === signal && (task === undefined || e.task === task));
const S = 1000;
const attemptOf = (h, run, task) => kinds(h, "attempt.started").find((e) => e.run === run && e.task === task).attempt;

// ------------------------------------------------------------------------------------------------ P2-1

test("P2-1: the report nag counts only unpaused time (30 s of pause inside a 120 s window must not nag)", async () => {
  const h = createHarness({ limits: { report_every: 120 * S, stall_after: 3600 * S } });
  const run = await startRun(h, [T("w"), T("x")]);
  const w = sidOf(h, run, "w");
  await h.advance(60 * S, 5 * S); // 60 s of work
  await h.core.control("root", run, "w", "pause");
  await h.advance(30 * S, 5 * S); // 30 s paused
  await h.core.control("root", run, "w", "resume");
  await h.advance(40 * S, 5 * S); // wall 130 s, unpaused 100 s
  assert.equal(kinds(h, "attempt.nagged").filter((e) => e.attempt === attemptOf(h, run, "w")).length, 0, "unpaused silence is only 100 s");
  await h.advance(30 * S, 5 * S); // unpaused 130 s
  assert.equal(kinds(h, "attempt.nagged").filter((e) => e.attempt === attemptOf(h, run, "w")).length, 1, "after 120 unpaused seconds the nag comes");
  assert.ok(w);
});

test("P2-1: tool_running_max (stall) counts only unpaused time", async () => {
  const h = createHarness({ limits: { tool_running_max: { read: 100 * S }, report_every: 3600 * S } });
  const run = await startRun(h, [T("w"), T("x")]);
  const w = sidOf(h, run, "w");
  await h.fake.emit({ sid: w, type: "tool", running: true, tool: "bash" });
  await h.advance(30 * S, 5 * S);
  await h.core.control("root", run, "w", "pause");
  await h.advance(60 * S, 5 * S);
  await h.core.control("root", run, "w", "resume");
  await h.advance(40 * S, 5 * S); // wall 130 s since the tool began, unpaused 70 s
  assert.equal(signals(h, "stalled", "w").length, 0, "70 unpaused seconds are under the 100 s limit");
  await h.advance(40 * S, 5 * S); // unpaused 110 s
  assert.equal(signals(h, "stalled", "w").length, 1);
});

test("P2-1: stall_after counts only unpaused time", async () => {
  const h = createHarness({ limits: { stall_after: 100 * S, report_every: 3600 * S } });
  const run = await startRun(h, [T("w"), T("x")]);
  await h.advance(30 * S, 5 * S);
  await h.core.control("root", run, "w", "pause");
  await h.advance(300 * S, 30 * S);
  await h.core.control("root", run, "w", "resume");
  await h.advance(60 * S, 5 * S); // a resume is a sign of life; and only 60 unpaused seconds since it
  assert.equal(signals(h, "stalled", "w").length, 0);
});

test("P2-1: orchestrator_max_silence counts only unpaused time", async () => {
  const h = createHarness({ limits: { orchestrator_max_silence: 100 * S, report_every: 3600 * S, stall_after: 3600 * S } });
  const { run1, a } = await tree(h);
  await h.advance(40 * S, 5 * S);
  await h.core.control("root", run1, "a", "pause");
  await h.advance(60 * S, 5 * S);
  await h.core.control("root", run1, "a", "resume");
  await h.advance(10 * S, 5 * S); // wall 110 s, unpaused 50 s
  assert.equal(signals(h, "stalled", "a").length, 0, "the silence of a paused orchestrator is not silence");
  await h.advance(60 * S, 5 * S); // unpaused 120 s
  assert.equal(signals(h, "stalled", "a").length, 1);
  assert.ok(a);
});

test("P2-1: the ask timeout counts only unpaused time", async () => {
  const h = createHarness({ limits: { ask_timeout: 100 * S, report_every: 3600 * S, stall_after: 3600 * S } });
  const { run2, a } = await tree(h);
  await h.core.control(a, run2, "c1", "ask", "which database?");
  await h.advance(20 * S, 5 * S);
  await h.core.control(a, run2, "c1", "pause");
  await h.advance(200 * S, 20 * S);
  await h.core.control(a, run2, "c1", "resume");
  await h.advance(60 * S, 5 * S); // unpaused 80 s of 100 s
  assert.equal(signals(h, "ask_unanswered", "c1").length, 0);
  await h.advance(40 * S, 5 * S);
  assert.equal(signals(h, "ask_unanswered", "c1").length, 1);
});

test("P2-1: control_unseen counts only unpaused time", async () => {
  const h = createHarness({ limits: { control_unseen_after: 60 * S, report_every: 3600 * S, stall_after: 3600 * S } });
  const { run2, a } = await tree(h);
  await h.core.control(a, run2, "c1", "redirect", "use sqlite");
  await h.advance(30 * S, 5 * S); // the child never answers
  await h.core.control(a, run2, "c1", "pause");
  await h.advance(100 * S, 10 * S);
  await h.core.control(a, run2, "c1", "resume");
  await h.advance(10 * S, 5 * S); // unpaused 40 s of 60 s
  assert.equal(signals(h, "control_unseen", "c1").length, 0);
  await h.advance(40 * S, 5 * S);
  assert.equal(signals(h, "control_unseen", "c1").length, 1);
});

test("P2-1: a wake to a paused owner is not retransmitted, and the ack window starts again at the resume", async () => {
  const h = createHarness({ limits: { report_every: 3600 * S, stall_after: 3600 * S } });
  const { run1, run2, a, c1 } = await tree(h);
  await h.fake.emit({ sid: a, type: "idle" });
  const wakes = () => h.fake.promptsTo(a).filter((p) => /events from your runs/.test(p.text)).length;
  // c1 reports done: the owner a (idle) is woken with a prompt that nobody acknowledges
  await h.core.report(c1, { kind: "done", summary: "ok" });
  await h.advance(2 * S, S);
  assert.equal(wakes(), 1);
  await h.core.control("root", run1, "a", "pause");
  await h.advance(100 * S, 10 * S);
  assert.equal(wakes(), 1, "nothing is sent to a paused owner");
  await h.core.control("root", run1, "a", "resume");
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(20 * S, 5 * S);
  assert.equal(wakes(), 1, "the 30 s ack window did not run while paused");
  await h.advance(20 * S, 5 * S);
  assert.equal(wakes(), 2, "unconfirmed after 30 unpaused seconds: sent again");
  assert.ok(run2);
});

// ------------------------------------------------------------------------------------------------ P2-2

const order = (h, pred) => h.journal.all().findIndex(pred);

test("P2-2: resume journals control.queued first, then the ledger delivering (purpose resume, messageID), then sends", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  await h.core.control(a, run2, "c1", "resume");
  const queued = kinds(h, "control.queued").filter((e) => e.action === "resume" && e.to === c1);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].from, a);
  assert.equal(queued[0].att, attemptOf(h, run2, "c1"));
  const msg = h.fake.promptsTo(c1).at(-1);
  const iQ = order(h, (e) => e.kind === "control.queued" && e.action === "resume" && e.to === c1);
  const iD = order(h, (e) => e.kind === "delivering" && e.to === c1 && e.messageID === msg.messageID);
  const iS = order(h, (e) => e.kind === "sent" && e.sid === c1 && e.messageID === msg.messageID);
  assert.ok(iQ >= 0 && iD > iQ && iS > iD, `order queued ${iQ} < delivering ${iD} < sent ${iS}`);
  const delivering = h.journal.all()[iD];
  assert.equal(delivering.purpose, "resume");
  assert.deepEqual(delivering.cseqs, [queued[0].cseq]);
  assert.equal(h.journal.all()[iS].purpose, "resume");
});

test("P2-2: the child's next assistant step acknowledges the resume: delivered + control.seen (assistant_step, latency)", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  await h.core.control(a, run2, "c1", "resume");
  assert.equal(kinds(h, "control.seen").filter((e) => e.to === c1).length, 0, "sent is not seen");
  h.clock.jump(2 * S);
  const id = await h.fake.ack(c1);
  const seen = kinds(h, "control.seen").filter((e) => e.to === c1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].how, "assistant_step");
  assert.equal(seen[0].latencyMs, 2 * S);
  const done = kinds(h, "delivered").find((e) => e.to === c1 && e.messageID === id);
  assert.ok(done, "delivered with the messageID");
  assert.equal(done.how, "assistant_step");
});

test("P2-2: the cascaded resumes get their own control records naming `to` (via cascade) and their own ledger entries", async () => {
  const h = createHarness();
  const { run1, a, c1, c2 } = await tree(h);
  await h.core.control("root", run1, "a", "pause");
  await h.core.control("root", run1, "a", "resume");
  const rows = kinds(h, "control.queued").filter((e) => e.action === "resume");
  assert.deepEqual(rows.map((e) => e.to).sort(), [a, c1, c2].sort());
  assert.equal(rows.find((e) => e.to === a).via, undefined, "the target itself is no cascade");
  assert.equal(rows.find((e) => e.to === c1).via, "cascade");
  assert.equal(rows.find((e) => e.to === c2).via, "cascade");
  for (const row of rows) {
    assert.equal(row.from, "root");
    const d = kinds(h, "delivering").find((e) => e.to === row.to && (e.cseqs ?? []).includes(row.cseq));
    assert.ok(d, `ledger delivering for ${row.to}`);
    assert.ok(order(h, (e) => e === row) < order(h, (e) => e === d), "queued before delivering");
  }
  // no resume without a control record: every resume prompt has a delivering of the same messageID
  for (const sent of kinds(h, "sent").filter((e) => e.purpose === "resume")) assert.ok(kinds(h, "delivering").some((e) => e.messageID === sent.messageID), sent.messageID);
});

test("P2-2: held messages ride the resume prompt: their cseqs are in the same delivering and each gets control.seen", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  const note = await h.core.control(a, run2, "c1", "note", "use postgres");
  await h.core.control(a, run2, "c1", "resume");
  const d = kinds(h, "delivering").find((e) => e.to === c1 && e.purpose === "resume");
  assert.ok(d.cseqs.includes(note.cseq) && d.cseqs.length === 2, JSON.stringify(d.cseqs));
  await h.fake.ack(c1);
  assert.equal(kinds(h, "control.seen").filter((e) => e.to === c1).length, 2);
});

test("P2-2: a resume prompt nobody acknowledges is sent again with a NEW messageID after the ack window, with backoff, at most ack_max times", async () => {
  const h = createHarness({ limits: { report_every: 3600 * S, stall_after: 3600 * S, ack_max: 3 } });
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  await h.core.control(a, run2, "c1", "resume");
  await h.fake.emit({ sid: c1, type: "idle" }); // the prompt was lost: the child is idle
  const resumes = () => h.fake.promptsTo(c1).filter((p) => /일시정지했다가 재개/.test(p.text));
  assert.equal(resumes().length, 1);
  await h.advance(25 * S, 5 * S);
  assert.equal(resumes().length, 1, "inside the 30 s window");
  await h.advance(10 * S, 5 * S);
  assert.equal(resumes().length, 2, "after the window");
  assert.notEqual(resumes()[0].messageID, resumes()[1].messageID);
  await h.advance(45 * S, 5 * S);
  assert.equal(resumes().length, 2, "the second window is 60 s");
  await h.advance(30 * S, 5 * S);
  assert.equal(resumes().length, 3);
  await h.advance(600 * S, 30 * S);
  assert.equal(resumes().length, 3, "ack_max 3 sends");
  // the child answers the last one: delivered once
  await h.fake.stored(c1, resumes()[2].messageID);
  await h.fake.assistantStep(c1, { parentID: resumes()[2].messageID });
  assert.equal(kinds(h, "control.seen").filter((e) => e.to === c1).length, 0, "an exhausted delivery is gone: nothing more to see");
});

test("P2-2: a busy child is not given a second resume prompt", async () => {
  const h = createHarness({ limits: { report_every: 3600 * S, stall_after: 3600 * S } });
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  await h.core.control(a, run2, "c1", "resume");
  await h.fake.emit({ sid: c1, type: "busy" });
  await h.advance(200 * S, 10 * S);
  assert.equal(h.fake.promptsTo(c1).filter((p) => /일시정지했다가 재개/.test(p.text)).length, 1);
});

// ------------------------------------------------------------------------------------------------ P2-3

test("P2-3: a session that was not inside a tool is told so, never 'unknown'", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  await h.core.control(a, run2, "c1", "resume");
  const text = h.fake.promptsTo(c1).at(-1).text;
  assert.doesNotMatch(text, /알 수 없음|unknown/);
  assert.match(text, /도구 실행 중이 아니었다/);
  assert.match(text, /No tool was running/);
  assert.match(text, /확인|check/i, "still tells the child to check the state before repeating anything");
});

test("P2-3: the tool that was running at the pause is named; a tool that had finished is not", async () => {
  const h = createHarness();
  const { run2, a, c1, c2 } = await tree(h);
  await h.fake.emit({ sid: c1, type: "tool", running: true, tool: "bash" });
  await h.fake.emit({ sid: c2, type: "tool", running: true, tool: "edit" });
  await h.fake.emit({ sid: c2, type: "tool", running: false, tool: "edit" });
  await h.core.control(a, run2, "c1", "pause");
  await h.core.control(a, run2, "c2", "pause");
  await h.core.control(a, run2, "c1", "resume");
  await h.core.control(a, run2, "c2", "resume");
  assert.match(h.fake.promptsTo(c1).at(-1).text, /중단된 도구는 bash였다/);
  assert.match(h.fake.promptsTo(c1).at(-1).text, /was bash/);
  assert.match(h.fake.promptsTo(c2).at(-1).text, /도구 실행 중이 아니었다/);
});

// ------------------------------------------------------------------------------------------------ P2-4

test("P2-4: a plan with its own verify task ends with exactly one verify_result, after all verification evidence", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w"), T("w2"), T("v", { profile: "verify", agent: "verifier", after: ["w", "w2"] })], { verify: { commands: ["npm test"] } });
  const rep = (sid) => h.core.report(sid, { kind: "done", summary: "ok" });
  await rep(sidOf(h, run, "w"));
  await rep(sidOf(h, run, "w2"));
  await h.advance(2 * S, S);
  const v = sidOf(h, run, "v");
  h.core.noteToolDone(v, { tool: "bash", command: "npm test" });
  await rep(v);
  await h.advance(2 * S, S);
  // the plan's verify task is the only verification authority: no second verify task is injected
  assert.equal(taskOf(h, run, "verify"), undefined, "no plan.verify task was added");
  await h.advance(5 * S, S);
  const results = signals(h, "verify_result");
  assert.equal(results.length, 1, JSON.stringify(results.map((r) => r.note)));
  assert.equal(results[0].note, "passed");
  assert.equal(h.core.snapshot(run).state, "done");
  assert.equal(h.core.snapshot(run).state, "done");
  const finalSeq = h.journal.all().findIndex((e) => e.kind === "run.state" && e.state === "done");
  assert.ok(h.journal.all().findIndex((e) => e.kind === "signal" && e.signal === "verify_result") < finalSeq);
  assert.ok(signals(h, "verify_progress").every((e) => e.quiet === true || e.cls === "info"), "intermediate progress is never an event of its own class");
});

// ------------------------------------------------------------------------------------------------ P2-5

test("P2-5: a task that has not started is shown as queued/waiting (대기), not paused, and counts in the 대기 header", async () => {
  const h = createHarness();
  const { run1, run2, a } = await tree(h);
  await h.core.control("root", run1, "a", "pause");
  const status = h.core.view("root", { mode: "status", runId: run1 });
  const nodes = status.data.nodes;
  const c3 = nodes.find((n) => n.id === "c3");
  assert.ok(c3, "not-started nodes are listed");
  assert.equal(c3.state, "waiting");
  assert.equal(c3.paused, true, "the hold is still visible as a flag");
  assert.equal(nodes.find((n) => n.id === "c1").state, "paused");
  assert.equal(status.data.header.queued, 1);
  const text = renderStatus(status.data);
  assert.match(text, /c3<?.* waiting/);
  assert.match(text, /대기 1/);
  assert.match(text, /정지로 시작 보류/);
  assert.ok(a && run2);
});

// ------------------------------------------------------------------------------------------------ P3-2 / P3-3

import { omoRewrite } from "./fixtures/omo-prefix.mjs";

async function subTreeWithWriter(h, constraints = {}) {
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints }, a);
  return { run1, run2, a, w: sidOf(h, run2, "w"), r: sidOf(h, run2, "r") };
}

test("P3-3: the denial records the STRIPPED command (not the omO env prefix) and the matched forbidden pattern", async () => {
  const h = createHarness();
  const { w } = await subTreeWithWriter(h, { forbid_commands: ["git push*"] });
  const verdict = h.core.guard(w, "bash", { command: omoRewrite("git push origin main", "powershell") });
  assert.equal(verdict.allow, false);
  const denied = kinds(h, "attempt.denied").at(-1);
  assert.match(denied.subject, /^bash forbidden: git push origin main/);
  assert.doesNotMatch(denied.subject, /CI|GIT_/);
  assert.match(denied.subject, /git push\*/, "the matched pattern is named");
  const violation = signals(h, "scope_violation").at(-1);
  assert.match(violation.note, /^bash forbidden: git push origin main/);
  assert.match(violation.note, /git push\*/);
});

test("P3-2: a guard-blocked scope_violation is never escalated (it is in the report, not a problem to solve)", async () => {
  const h = createHarness({ limits: { escalate_after: 20 * S, report_every: 3600 * S, stall_after: 3600 * S } });
  const { w } = await subTreeWithWriter(h, { forbid_commands: ["git push*"] });
  h.core.guard(w, "bash", { command: "git push origin main" });
  assert.equal(signals(h, "scope_violation").length, 1);
  await h.advance(300 * S, 10 * S);
  assert.equal(signals(h, "subtree_unresolved").length, 0, "nothing to resolve: the attempt was blocked and left nothing behind");
  assert.equal(h.fake.toasts().filter((t) => /unresolved/.test(t)).length, 0);
  assert.equal(signals(h, "scope_violation")[0].blocked, true);
});

test("P3-2: a cause whose Run is over (cancelled) is not escalated", async () => {
  const h = createHarness({ limits: { escalate_after: 20 * S, report_every: 3600 * S, stall_after: 3600 * S } });
  const { run2, a, r } = await subTreeWithWriter(h);
  await h.core.report(r, { kind: "blocked", summary: "which file?" });
  await h.core.control(a, run2, undefined, "cancel");
  await h.advance(300 * S, 10 * S);
  assert.equal(signals(h, "subtree_unresolved").length, 0);
});

test("P3-2: an escalation names the task, the kind label and the `about` seq of the cause (B11: never the child's own words)", async () => {
  const h = createHarness({ limits: { escalate_after: 20 * S, report_every: 3600 * S, stall_after: 3600 * S } });
  const { r } = await subTreeWithWriter(h);
  await h.core.report(r, { kind: "blocked", summary: "app-weird.log passt nicht" });
  const cause = signals(h, "blocked").at(-1);
  await h.advance(60 * S, 5 * S);
  const up = signals(h, "subtree_unresolved");
  assert.equal(up.length, 1);
  assert.match(up[0].note, new RegExp(`#${cause.seq}`));
  assert.doesNotMatch(up[0].note, /app-weird\.log/, "B11: text a child wrote does not ride up the chain");
  assert.deepEqual(up[0].about.map((x) => x.seq ?? x), [cause.seq]);
});

// ------------------------------------------------------------------------------------------------ P3-1

async function finishedTree(h) {
  const t = await tree(h);
  for (const sid of [t.c1, t.c2]) await h.core.report(sid, { kind: "done", summary: "ok" });
  await h.advance(3 * S, S);
  await h.core.report(sidOf(h, t.run2, "c3"), { kind: "done", summary: "ok" });
  await h.advance(3 * S, S);
  return t;
}

test("P3-1: ps_view status lists FINISHED grandchildren too (all depths, elapsed and work time each), folding only over the cap", async () => {
  const h = createHarness();
  const { run1 } = await finishedTree(h);
  const text = renderStatus(h.core.view("root", { mode: "status", runId: run1 }).data);
  for (const id of ["c1", "c2", "c3"]) assert.match(text, new RegExp(`d2 ${id}<a done .*경과 .*작업 `), `${id} has its own line:\n${text}`);
  assert.doesNotMatch(text, /끝난 노드 \d+개/, "nothing is folded while it fits");
});

test("P3-1: over the 4000-character cap the OLDEST finished nodes fold into one line, with a continuation hint", async () => {
  const h = createHarness();
  const { run1 } = await finishedTree(h);
  const data = h.core.view("root", { mode: "status", runId: run1 }).data;
  const text = renderStatus(data, { maxChars: 430 });
  assert.match(text, /끝난 노드 \d+개/);
  assert.match(text, /ps_view mode=status after=/);
  assert.ok(text.length <= 430);
});

test("P3-1: node= and control target= accept qualified run:task ids (owner-only)", async () => {
  const h = createHarness();
  const { run1, run2, a } = await finishedTree(h);
  const viewed = h.core.view("root", { mode: "node", node: `${run2}:c1` });
  assert.equal(viewed.ok, true);
  assert.equal(viewed.data.task.id, "c1");
  assert.equal(h.core.view("root", { mode: "node", runId: run1, node: `${run2}:c1` }).ok, true, "run_id of an upper run does not matter for a qualified id");
  assert.equal(h.core.view("root", { mode: "node", node: `${run2}:nope` }).error, "node_not_found");
  assert.equal((await h.core.control(a, run1, `${run2}:c3`, "note", "x")).error, "attempt_not_active", "the qualified target is found (the attempt is over)");
  assert.equal((await h.core.control("root", run1, `${run2}:c3`, "note", "x")).error, "not_owner", "the root does not own run2");
});

test("P3-1: the node_not_found hint names run_id and the qualified id", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../tools.mjs", import.meta.url), "utf8");
  assert.match(src, /node_not_found: "[^"]*run:task[^"]*run_id/);
});

// ------------------------------------------------------------------------------------------------ P4-1 / P4-2 / P4-3

const verifyRun = async (h, { withPlanVerify = false, commands = [] } = {}) => {
  const tasks = [T("w"), T("w2"), T("v", { profile: "verify", agent: "verifier", after: ["w", "w2"] })];
  const run = await startRun(h, tasks, withPlanVerify ? { verify: { commands } } : {});
  await h.core.report(sidOf(h, run, "w"), { kind: "done", summary: "ok" });
  await h.core.report(sidOf(h, run, "w2"), { kind: "done", summary: "ok" });
  await h.advance(2 * S, S);
  return run;
};

test("P4-1 / B9 (DEC2): the verifier's `kind` decides - a done whose body starts with FAIL is NOT parsed (5.5: a value the LLM wrote is no basis for a state change); kind=failed fails the verification", async () => {
  const h = createHarness();
  const run = await verifyRun(h);
  await h.core.report(sidOf(h, run, "v"), { kind: "done", summary: "FAIL — 3 Dateien fehlen" });
  await h.advance(3 * S, S);
  const results = signals(h, "verify_result");
  assert.equal(results.length, 1);
  assert.equal(results[0].note, "passed");
  assert.equal(h.core.snapshot(run).state, "done");
  assert.ok(!kinds(h, "run.state").some((e) => (e.problems ?? []).some((p) => /verifier_reported_fail/.test(p))), "the invented problem code is gone");

  const h2 = createHarness();
  const run2 = await verifyRun(h2);
  await h2.core.report(sidOf(h2, run2, "v"), { kind: "failed", summary: "불합격: 파일 누락" });
  await h2.advance(3 * S, S);
  assert.equal(h2.core.snapshot(run2).verified, false);
});

test("P4-1: a plan's verify-profile task is the only verification authority; no second verify task is injected", async () => {
  const h = createHarness();
  const run = await verifyRun(h, { withPlanVerify: true, commands: ["npm test"] });
  h.core.noteToolDone(sidOf(h, run, "v"), { tool: "bash", command: "npm test" });
  await h.core.report(sidOf(h, run, "v"), { kind: "done", summary: "PASS" });
  const results = signals(h, "verify_result");
  assert.equal(results.length, 1, "the plan's own verifier produced the result");
  assert.equal(results[0].note, "passed");
  assert.equal(taskOf(h, run, "verify"), undefined, "no second verify task was injected");
  assert.equal(h.journal.all().filter((e) => e.kind === "run.verify_added").length, 0);
});

test("P4-1: ps_plan warns (does not reject) when verify tasks and plan.verify exist together", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", { objective: "x", max_concurrent: 3, verify: { commands: ["npm test"] }, tasks: [T("w"), T("w2"), T("v", { profile: "verify", agent: "verifier", after: ["w", "w2"] })] });
  assert.equal(planned.ok, true);
  assert.ok(planned.warnings.some((w) => w.code === "verify_task_and_plan_verify"));
  const plain = await h.core.plan("root", { objective: "x", max_concurrent: 3, tasks: [T("w"), T("w2")] });
  assert.equal(plain.warnings, undefined);
});

test("P4-1: the integration verify task is flagged and exempt from max_tasks_total", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w"), T("w2")], { verify: { commands: [] }, budget: { max_tasks_total: 2 } });
  await h.core.report(sidOf(h, run, "w"), { kind: "done", summary: "ok" });
  await h.core.report(sidOf(h, run, "w2"), { kind: "done", summary: "ok" });
  await h.advance(3 * S, S);
  const verify = h.core.snapshot(run).tasks.find((t) => t.id === "verify");
  assert.ok(verify, "the integration task exists");
  assert.equal(verify.integration, true);
});

test("P4-2: every child prompt carries the short protocol footer; a verify task is told that a failing check MUST be kind=failed", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w"), T("v", { profile: "verify", agent: "verifier" })]);
  const w = h.fake.promptsTo(sidOf(h, run, "w"))[0].text;
  const v = h.fake.promptsTo(sidOf(h, run, "v"))[0].text;
  for (const text of [w, v]) {
    assert.match(text, /\[protocol\]/);
    assert.match(text, /ps_report/);
    assert.match(text, /reply_to/);
    assert.match(text, /데이터/);
  }
  assert.doesNotMatch(w, /\[verify\]/);
  assert.match(v, /\[verify\].*kind=failed/);
  assert.ok(w.split("\n").filter((l) => l.startsWith("[protocol]")).join("").length < 600, "short");
});

test("P4-3: a verifier's inputs exclude other verifiers' reports and worker prose: it gets artifacts and done_when only", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w"), T("w2")], { verify: { commands: [] } });
  h.fs.files.add("out/a.txt");
  await h.core.report(sidOf(h, run, "w"), { kind: "done", summary: "WORKER PROSE one", artifacts: ["out/a.txt"] });
  await h.core.report(sidOf(h, run, "w2"), { kind: "done", summary: "WORKER PROSE two" });
  await h.advance(8 * S, S);
  const prompt = h.fake.promptsTo(sidOf(h, run, "verify"))[0].text;
  assert.doesNotMatch(prompt, /WORKER PROSE/);
  assert.match(prompt, /out\/a\.txt/, "artifact paths are given");
  assert.match(prompt, /\[done_when\]/);
});

// ------------------------------------------------------------------------------------------------ P3-4 / P5-2 / P5-3

import { renderReport } from "../render.mjs";

test("P3-4: the top-level report rolls up sub-run violations, interventions and cost, and labels run cost vs tree total", async () => {
  const h = createHarness();
  const { run1, run2, a, w } = await subTreeWithWriter(h, { forbid_commands: ["git push*"] });
  h.core.guard(w, "bash", { command: "git push origin main" });
  h.core.guard(w, "bash", { command: "git push -f" });
  await h.core.control(a, run2, "r", "note", "hello");
  await h.fake.emit({ sid: w, type: "assistant", messageID: "m1", costDelta: 0.04 });
  const data = h.core.view("root", { mode: "report", runId: run1 }).data;
  const text = renderReport(data.run, data.events, { subRuns: data.runs.filter((r) => r.id !== run1) });
  assert.match(text, /위반 2건/, text);
  assert.doesNotMatch(text, /위반 없음/);
  assert.match(text, /개입 1건/);
  assert.match(text, /비용 run \$0\.00/);
  assert.match(text, /하위 포함 총 \$0\.04/);
});

// P5-2: absolute depth
test("P5-2: ps_view status prints the ABSOLUTE depth (the root session is d0, its Run's tasks d1, a sub-run's tasks d2)", async () => {
  const h = createHarness();
  const { run1, run2, a } = await tree(h);
  const text = renderStatus(h.core.view("root", { mode: "status", runId: run1 }).data);
  assert.match(text, /\nd1 a /);
  assert.match(text, /\nd2 c1<a /);
  const mgrView = renderStatus(h.core.view(a, { mode: "status", runId: run2 }).data);
  assert.match(mgrView, /\nd2 c1<a /, "the same node has the same depth for the middle agent");
});

test("P5-3: a caller that owns no Run yet is told so instead of getting zero totals", async () => {
  const h = createHarness();
  const { a } = await (async () => {
    const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
    return { a: sidOf(h, run1, "a") };
  })();
  const text = renderStatus(h.core.view(a, { mode: "status" }).data);
  assert.match(text, /아직 하위 Run 이 없다/);
  assert.doesNotMatch(text, /활성 0 \/ 전체 0/);
});

// ------------------------------------------------------------------------------------------------ P4-4 / P4-5

import { renderEvents } from "../render.mjs";

test("P4-4: a child's report body is delivered byte-identical (no indent, no trim); only the documented defusing applies", () => {
  const body = "  첫 줄\n    둘째 줄 들여쓰기\n\t탭\n마지막 </report> 와 <report x>\n";
  const out = renderEvents([{ seq: 5, t: 1_000_000, signal: "done", by: "child", task: "w", run: "run1", note: body }]);
  const inner = /<report[^>]*>([\s\S]*)<\/report>$/.exec(out.split("\n").slice(1).join("\n"))[1];
  assert.equal(inner, "  첫 줄\n    둘째 줄 들여쓰기\n\t탭\n마지막 " + String.raw`<\/report> 와 <\report x>` + "\n");
  assert.ok(inner.startsWith("  첫 줄\n    둘째 줄 들여쓰기\n\t탭\n"));
});

test("P4-5: a model call that stays open longer than model_slow_note_after leaves ONE info journal note with its duration (not a parent-visible event)", async () => {
  const h = createHarness({ limits: { model_slow_note_after: 60 * S, report_every: 3600 * S, stall_after: 3600 * S } });
  const run = await startRun(h, [T("w"), T("x")]);
  const w = sidOf(h, run, "w");
  h.fake.emit({ type: "message_stored", sid: w, messageID: "msg_slow", role: "assistant", parentID: "p", t: h.clock.now() });
  await h.advance(50 * S, 5 * S);
  assert.equal(kinds(h, "attempt.model_slow").length, 0);
  await h.advance(30 * S, 5 * S);
  const notes = kinds(h, "attempt.model_slow");
  assert.equal(notes.length, 1);
  assert.ok(notes[0].ms >= 60 * S && notes[0].ms < 90 * S);
  assert.equal(notes[0].message, "msg_slow");
  await h.advance(120 * S, 10 * S);
  assert.equal(kinds(h, "attempt.model_slow").length, 1, "once per call");
  assert.equal(signals(h, "model_slow").length, 0, "journal only: the parent is not told");
});

// ------------------------------------------------------------------------------------------------ P3-5 f/g

test("P3-5 f/g: a forbidden bash command names the matched pattern (never a profile); `git --no-pager <read-only>` is normalized and allowed", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("x")], { constraints: { forbid_commands: ["rm -rf*"] } });
  const r = sidOf(h, run, "r");
  const chained = h.core.guard(r, "bash", { command: "git status; git log" });
  assert.equal(chained.allow, true, "a compound command runs now");
  const refused = h.core.guard(r, "bash", { command: "git status; rm -rf x" });
  assert.equal(refused.allow, false);
  assert.match(refused.reason, /forbidden command pattern/);
  assert.match(refused.reason, /rm -rf\*/);
  assert.doesNotMatch(refused.reason, /profile|allow list/);
  const paged = h.core.guard(r, "bash", { command: "git --no-pager log --oneline -3" });
  assert.deepEqual([paged.allow, paged.command], [true, "git log --oneline -3"]);
  assert.equal(h.core.guard(r, "bash", { command: "git --no-pager log; rm -rf x" }).allow, false, "the normalization does not hide the forbidden command");
  const withPrefix = h.core.guard(r, "bash", { command: omoRewrite("git --no-pager diff --name-only", "powershell") });
  assert.deepEqual([withPrefix.allow, withPrefix.command], [true, "git diff --name-only"]);
});
