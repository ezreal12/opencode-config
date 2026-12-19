// Fix pass 5, worker W2 (delivery / wait / stop routing / ask cancel). Review findings A1 A2 A3 A6 A7 A8 C3 C4
// (docs/2026-11-08-review-findings.md). Every test goes through the public core interface.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf } from "./fake-runtime.mjs";

const S = 1000;
const journalKind = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const signalsNamed = (h, name) => journalKind(h, "signal").filter((e) => e.signal === name);
const busy = (h, sid = "root") => h.fake.emit({ sid, type: "busy" });
const seqsOf = (events) => events.flatMap((e) => e.seqs ?? [e.seq]);

// ------------------------------------------------------------------------------------------------ A1

test("A1: the done that released a waiting owner is in the FIRST return, ahead of two older 700-character progress reports (M1 round 5 #254)", async () => {
  const h = createHarness({ limits: { merge_window: 1 } });
  const run = await startRun(h, [T("w1"), T("w2")]);
  const w1 = sidOf(h, run, "w1");
  const waiting = h.core.wait("root", { timeoutMs: 600 * S });
  await h.core.report(w1, { kind: "progress", text: "p1 " + "a".repeat(697) });
  h.clock.jump(10);
  await h.core.report(w1, { kind: "progress", text: "p2 " + "b".repeat(697) });
  h.clock.jump(10);
  await h.core.report(w1, { kind: "done", text: "finished" });
  const first = await waiting;
  assert.equal(first.reason, "event");
  assert.equal(first.events[0].signal, "done", "class order: the immediate event leads");
  assert.ok(first.events.some((e) => e.signal === "done"));
  assert.equal(first.remaining, 1, "one 700-character progress does not fit the 1,500 cap and is carried over");
  const second = h.core.wait("root", { timeoutMs: 1000 });
  h.clock.jump(1000);
  const rest = await second;
  assert.ok(rest.events.some((e) => /^p2 /.test(e.note)), "the carried-over event arrives in the next return");
});

test("A1: the cap fills by (class, seq) and the carry-over follows the same order", async () => {
  const h = createHarness({ limits: { merge_window: 1 } });
  const run = await startRun(h, [T("a"), T("b"), T("c")]);
  const [a, b, c] = ["a", "b", "c"].map((t) => sidOf(h, run, t));
  await h.core.report(a, { kind: "progress", text: "pa " + "x".repeat(600) });
  h.clock.jump(10);
  await h.core.report(b, { kind: "progress", text: "pb " + "y".repeat(600) });
  h.clock.jump(10);
  await h.core.report(a, { kind: "failed", text: "fa " + "z".repeat(600) });
  h.clock.jump(10);
  await h.core.report(c, { kind: "failed", text: "fc " + "w".repeat(600) });
  const order = [];
  for (let i = 0; i < 6; i++) {
    const p = h.core.wait("root", { timeoutMs: 1000 });
    h.clock.jump(1000);
    const res = await p;
    order.push(...res.events.map((e) => e.signal + ":" + e.task));
    if (!res.remaining) break;
  }
  assert.deepEqual(order, ["failed:a", "failed:c", "progress:a", "progress:b"]);
});

// ------------------------------------------------------------------------------------------------ A2

test("A2: a wake prompt announced an immediate event; the next ps_wait returns at once with an 'already notified' entry that has its #seq, journaled consumed, and only ONCE", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await busy(h);
  await h.core.report(sidOf(h, run, "a"), { kind: "failed", text: "boom" });
  await h.advance(5 * S, S);
  assert.equal(h.fake.promptsTo("root")[0].noReply, true, "announced by noReply");
  const first = await Promise.race([h.core.wait("root", { timeoutMs: 600 * S }), h.advance(S, 500).then(() => "blocked")]);
  assert.notEqual(first, "blocked", "released at once");
  assert.equal(first.reason, "event");
  const old = first.events.find((e) => e.signal === "failed");
  assert.equal(old.alreadyNotified, true);
  assert.ok(old.seq > 0 && old.seqs.includes(old.seq), "carries its #seq");
  assert.equal(journalKind(h, "consumed").length, 1);
  let result = null;
  const again = h.core.wait("root", { timeoutMs: 40 * S }).then((r) => { result = r; });
  await h.advance(20 * S, 5 * S);
  assert.equal(result, null, "the same event does not release a second wait");
  await h.advance(25 * S, 5 * S);
  await again;
  assert.equal(result.reason, "timeout");
});

test("A2: an aged batched event that a wake prompt announced releases the next ps_wait once; a lone info event never releases", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await busy(h);
  await h.core.report(sidOf(h, run, "a"), { kind: "progress", text: "halfway" });
  await h.advance(40 * S, 5 * S); // the batch window passes: noReply wake with the progress
  assert.equal(h.fake.promptsTo("root").length, 1);
  const first = await Promise.race([h.core.wait("root", { timeoutMs: 600 * S }), h.advance(S, 500).then(() => "blocked")]);
  assert.notEqual(first, "blocked");
  assert.equal(first.events[0].alreadyNotified, true);
  // info alone: the retrying event of b rides nothing and releases nothing
  await h.fake.emit({ sid: sidOf(h, run, "b"), type: "retry" });
  let released = false;
  const waiting = h.core.wait("root", { timeoutMs: 100 * S }).then((r) => { released = r.reason; });
  await h.advance(60 * S, 5 * S);
  assert.equal(released, false);
  await h.advance(50 * S, 5 * S);
  await waiting;
  assert.equal(released, "timeout");
});

test("A2: events of a filtered run_id are still released by an immediate event of the owner's OTHER run (earlier regression kept)", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("a"), T("b")]);
  const run2 = await startRun(h, [T("c"), T("d")]);
  const waiting = h.core.wait("root", { runId: run1, timeoutMs: 600 * S });
  await h.core.report(sidOf(h, run2, "c"), { kind: "blocked", text: "stuck in run2" });
  const res = await waiting;
  assert.equal(res.reason, "event");
  assert.ok(res.events.length >= 1);
  assert.match(res.events[0].note, new RegExp(run2));
});

// ------------------------------------------------------------------------------------------------ A3

test("A3: a batched event queued BEFORE the wait is delivered about 30 s after it was queued, by a timer armed when the wait starts (no tick runs)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await h.core.report(sidOf(h, run, "a"), { kind: "progress", text: "queued early" });
  h.clock.jump(10 * S);
  let result = null;
  const waiting = h.core.wait("root", { timeoutMs: 600 * S }).then((r) => { result = r; });
  h.clock.jump(19 * S);
  await Promise.resolve();
  assert.equal(result, null, "29 s after the event: not yet");
  h.clock.jump(1100);
  await waiting;
  assert.equal(result.reason, "event");
  assert.equal(result.events[0].signal, "progress");
});

test("A3: a timer that fires 1 ms early still releases (judged by the due time, not by >= at fire time)", async () => {
  const h = createHarness();
  const original = h.clock.setTimeout.bind(h.clock);
  h.clock.setTimeout = (fn, ms) => original(fn, Math.max(0, ms - 1));
  const run = await startRun(h, [T("a"), T("b")]);
  await h.core.report(sidOf(h, run, "a"), { kind: "progress", text: "queued early" });
  h.clock.jump(5 * S);
  let result = null;
  const waiting = h.core.wait("root", { timeoutMs: 600 * S }).then((r) => { result = r; });
  h.clock.jump(24 * S);
  await Promise.resolve();
  assert.equal(result, null, "29 s after the event: not yet");
  h.clock.jump(999); // the early timer (set for event + 30 s - 1 ms) fires here, one millisecond before the event is 30 s old
  await waiting;
  assert.equal(result.reason, "event", "released by the timer");
});

// ------------------------------------------------------------------------------------------------ A6

test("A6: stop for a child inside ps_wait releases it with parent_message that carries the stop text; the 60 s handshake clock runs", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const waiting = h.core.wait(a, { timeoutMs: 600 * S });
  const sent = await h.core.control("root", run, "a", "stop", "wrap up now");
  assert.equal(sent.ok, true);
  assert.equal(sent.delivered, "ps_wait");
  const result = await waiting;
  assert.equal(result.reason, "parent_message");
  assert.match(result.events[0].note, /\[부모 지시 #\d+\] wrap up now/);
  assert.equal(result.events[0].action, "stop");
  assert.equal(h.fake.promptsTo(a).filter((p) => /wrap up now/.test(p.text)).length, 0, "no extra prompt");
  await h.advance(61 * S, 5 * S);
  assert.ok(h.fake.aborted().includes(a), "no report in 60 s: aborted");
  assert.equal(taskOf(h, run, "a").reason, "stop");
});

test("A6: stop for a child inside ps_ask settles the ask with {answer:null, instruction:{action:'stop',text,cseq}}; the handshake clock runs", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const asking = h.core.ask(a, { question: "which?" });
  const sent = await h.core.control("root", run, "a", "stop");
  assert.equal(sent.delivered, "ps_ask");
  const res = await asking;
  assert.equal(res.answer, null);
  assert.equal(res.instruction.action, "stop");
  assert.match(res.instruction.text, /\[부모 지시 #\d+\]/);
  assert.equal(res.instruction.cseq, sent.cseq);
  assert.equal(taskOf(h, run, "a").awaiting, null);
  await h.core.report(sidOf(h, run, "b"), { kind: "done", text: "b" });
  await h.advance(61 * S, 5 * S);
  assert.ok(h.fake.aborted().includes(a));
});

test("A6: stop for a child that is neither waiting nor asking still goes the old way (prompt + handshake); a paused target is aborted at once", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const sent = await h.core.control("root", run, "a", "stop");
  assert.equal(sent.delivered, "prompt");
  const b = sidOf(h, run, "b");
  await h.core.control("root", run, "b", "pause");
  const stopped = await h.core.control("root", run, "b", "stop");
  assert.equal(stopped.delivered, "abort");
  assert.ok(h.fake.aborted().includes(b));
  assert.ok(a);
});

// ------------------------------------------------------------------------------------------------ A7

test("A7: run99:a (no such run) and a run of someone else are BOTH out_of_scope; an existing visible run with a missing task is task_not_found", async () => {
  const h = createHarness();
  const mine = await startRun(h, [T("a"), T("b")]);
  const foreign = await startRun(h, [T("x"), T("y")], {}, "other-root");
  assert.equal((await h.core.control("root", mine, "run99:a", "note", "x")).error, "out_of_scope");
  assert.equal((await h.core.control("root", mine, `${foreign}:x`, "note", "x")).error, "out_of_scope");
  assert.equal((await h.core.control("root", mine, `${mine}:nope`, "note", "x")).error, "task_not_found");
});

// ------------------------------------------------------------------------------------------------ A8

test("A8: an immediate event that releases a waiting owner raises a toast that names the kind in Korean", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const waiting = h.core.wait("root", { timeoutMs: 600 * S });
  await h.core.report(sidOf(h, run, "a"), { kind: "blocked", text: "need a decision" });
  await waiting;
  await Promise.resolve();
  const toasts = h.fake.toasts();
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /막힘/);
  assert.match(toasts[0], /PS/);
});

test("A8: the wake-prompt path uses the same toast text", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await h.fake.emit({ sid: "root", type: "idle" });
  await h.core.report(sidOf(h, run, "a"), { kind: "failed", text: "x" });
  await h.advance(5 * S, S);
  assert.match(h.fake.toasts()[0], /실패/);
});

// ------------------------------------------------------------------------------------------------ C3

test("C3: ps_control text over 1,000 characters is too_long; exactly 1,000 reaches the child in full", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const refused = await h.core.control("root", run, "a", "note", "x".repeat(1001));
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "too_long");
  const full = "한".repeat(1000);
  const waiting = h.core.wait(a, { timeoutMs: 600 * S });
  const ok = await h.core.control("root", run, "a", "note", full);
  assert.equal(ok.ok, true);
  const res = await waiting;
  assert.ok(res.events[0].note.endsWith(full), "parent_message carries the full text");
});

test("C3: the pending list that rides a report result holds the full control text", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const text = "y".repeat(990);
  await h.core.control("root", run, "a", "note", text);
  const res = await h.core.report(a, { kind: "progress", text: "going" });
  assert.equal(res.pending.length, 1);
  assert.equal(res.pending[0].text, text);
  assert.equal(res.pending[0].action, "note");
});

// ------------------------------------------------------------------------------------------------ C4

async function askSetup() {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  return { h, run, a: sidOf(h, run, "a") };
}

test("C4: cancelAsk (human ESC) holds the question: awaiting is cleared, the 600 s timer is gone, the question stays journaled", async () => {
  const { h, run, a } = await askSetup();
  const asking = h.core.ask(a, { question: "which color?" });
  assert.equal(taskOf(h, run, "a").awaiting, "ask");
  const res = h.core.cancelAsk(a);
  assert.deepEqual([res.ok, res.held], [true, true]);
  await asking; // the orphaned promise settles, nobody reads it
  assert.equal(taskOf(h, run, "a").awaiting, null);
  await h.advance(700 * S, 50 * S);
  assert.equal(signalsNamed(h, "question_timeout").length, 0, "the timer does not run on a held question");
  assert.equal(signalsNamed(h, "question").length, 1, "the question stays");
  assert.deepEqual(h.core.cancelAsk(a), { ok: true, held: false }, "nothing pending the second time");
});

test("C4: an answer to a held question is stored and rides the child's next ps_report result", async () => {
  const { h, run, a } = await askSetup();
  const asking = h.core.ask(a, { question: "which color?" });
  h.core.cancelAsk(a);
  await asking;
  const answered = await h.core.control("root", run, "a", "answer", "GREEN");
  assert.equal(answered.ok, true);
  assert.equal(answered.delivered, "held");
  const report = await h.core.report(a, { kind: "progress", text: "back" });
  assert.deepEqual(report.pending.map((m) => [m.action, m.text]), [["answer", "GREEN"]]);
});

test("C4: asking the same question again after the cancel does not raise ask_pending and takes the stored answer at once", async () => {
  const { h, run, a } = await askSetup();
  const first = h.core.ask(a, { question: "which color?" });
  h.core.cancelAsk(a);
  await first;
  await h.core.control("root", run, "a", "answer", "GREEN");
  const again = await h.core.ask(a, { question: "which color?" });
  assert.equal(again.ok, undefined);
  assert.equal(again.error, undefined);
  assert.equal(again.answer, "GREEN");
  assert.deepEqual(again.pending, []);
  assert.equal(signalsNamed(h, "question").length, 1, "no second question for the parent");
});

test("C4: the same question asked again with no answer yet is the SAME pending question (no new signal, awaiting is back, a later answer arrives)", async () => {
  const { h, run, a } = await askSetup();
  const first = h.core.ask(a, { question: "which color?" });
  h.core.cancelAsk(a);
  await first;
  const second = h.core.ask(a, { question: "which color?" });
  assert.equal(taskOf(h, run, "a").awaiting, "ask");
  assert.equal(signalsNamed(h, "question").length, 1);
  assert.equal((await h.core.control("root", run, "a", "answer", "RED")).delivered, "tool_result");
  assert.equal((await second).answer, "RED");
});

test("C4: a different question after the cancel is a new question; the old held answer rides along as pending", async () => {
  const { h, run, a } = await askSetup();
  const first = h.core.ask(a, { question: "which color?" });
  h.core.cancelAsk(a);
  await first;
  await h.core.control("root", run, "a", "answer", "GREEN");
  const second = h.core.ask(a, { question: "something else?" });
  assert.equal(signalsNamed(h, "question").length, 2);
  await h.core.control("root", run, "a", "answer", "42");
  const res = await second;
  assert.equal(res.answer, "42");
  assert.ok(res.pending.some((m) => m.text === "GREEN"));
});

test("C4: an attempt that ends drops the held question", async () => {
  const { h, run, a } = await askSetup();
  const first = h.core.ask(a, { question: "q?" });
  h.core.cancelAsk(a);
  await first;
  await h.core.report(a, { kind: "done", text: "finished anyway" });
  assert.equal((await h.core.control("root", run, "a", "answer", "late")).ok, false);
  assert.deepEqual(h.core.cancelAsk(a), { ok: true, held: false });
});

test("C4: cancelAsk of a session that is not a PS child answers not_a_ps_session", async () => {
  const { h } = await askSetup();
  assert.equal(h.core.cancelAsk("nobody").ok, false);
  assert.equal(h.core.cancelAsk("nobody").error, "not_a_ps_session");
  assert.ok(seqsOf([]).length === 0);
});

// ------------------------------------------------------------------------------------------------ A1 with the real round-5 data

import fs from "node:fs";
const M1_JOURNAL = new URL("../../../../e2e-out/5/M1/journal/run1.jsonl", import.meta.url);

test("A1 (real M1 round-5 journal up to #254): the owner's first ps_wait return starts with the done #254 even when the renderer can show only two events", { skip: !fs.existsSync(M1_JOURNAL) && "evidence folder not present" }, async () => {
  const events = fs.readFileSync(M1_JOURNAL, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.seq <= 254);
  const h = createHarness();
  await h.core.recover(new Map([["run1", events]]));
  const waiting = h.core.wait(events[0].owner, { timeoutMs: 1000, fit: () => 2 });
  h.clock.jump(1000);
  const result = await waiting;
  assert.equal(result.events[0].seq, 254, "the done that ended the wait leads (before: #195 and #235 progress took the two places)");
  assert.equal(result.events[0].signal, "done");
});


// ------------------------------------------------------------------------------------------------ A2b (2026-11-13)

test("A2b: the same foreign immediate announces itself ONCE; a filtered wait is not released by it again (no wake loop)", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("a"), T("b")]);
  const run2 = await startRun(h, [T("c"), T("d")]);
  await h.core.report(sidOf(h, run2, "c"), { kind: "blocked", text: "stuck in run2" });
  const first = await h.core.wait("root", { runId: run1, timeoutMs: 600 * S });
  assert.equal(first.reason, "event");
  assert.equal(first.events[0].signal, "other_run_event", "the first filtered wait is released with the one-line notice");
  const second = h.core.wait("root", { runId: run1, timeoutMs: 1000 });
  h.clock.jump(1000);
  const res = await second;
  assert.equal(res.reason, "timeout", "the same foreign event does not release the filtered wait twice");
  const third = await h.core.wait("root", { timeoutMs: 1000 });
  assert.equal(third.reason, "event", "an unfiltered wait still returns the foreign event");
  assert.ok(third.events.some((e) => e.signal === "blocked"), "the foreign body is delivered by the unfiltered wait");
});