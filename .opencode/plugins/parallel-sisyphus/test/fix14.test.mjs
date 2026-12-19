// Fix pass 14 (e2e-out/11 M3, control #7; checklist N2 + N3, design 5.24.4 paths 2-3): a DELAYED send must look at what the child does NOW.
//   - the note timer (note_busy_wait, 60 s) used to send a noReply prompt blindly; a child that entered ps_wait / ps_ask meanwhile was not released
//   - audit of the other delayed / asynchronous send paths (see IMPL-STATUS-FIX14.md)
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, settle } from "./fake-runtime.mjs";

const S = 1000;
const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const noRepliesTo = (h, sid) => h.fake.promptsTo(sid).filter((p) => p.noReply === true);
const parentTexts = (h, sid) => h.fake.promptsTo(sid).filter((p) => /^\[부모 (지시|질문) #\d+\]/.test(p.text));
const resumeTexts = (h, sid) => h.fake.promptsTo(sid).filter((p) => /^감독자가 일시정지했다가 재개했다/.test(p.text));

async function setup() {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  return { h, run, a: sidOf(h, run, "a"), b: sidOf(h, run, "b") };
}

// ------------------------------------------------------------------------------------------------ note timer

test("N2: a note queued for a busy child; the child enters ps_wait during the 60 s -> the timer releases the wait with parent_message and the FULL text, no noReply prompt", async () => {
  const { h, run, a } = await setup();
  const full = "한".repeat(1000);
  const sent = await h.core.control("root", run, "a", "note", full);
  assert.equal(sent.delivered, "queued", "busy child: the note waits");
  let result = null;
  const waiting = h.core.wait(a, { timeoutMs: 600 * S }).then((r) => { result = r; });
  await h.advance(30 * S, 5 * S);
  assert.equal(result, null, "the child sits in ps_wait; the timer is not due yet");
  await h.advance(35 * S, 5 * S);
  await waiting;
  assert.equal(result.reason, "parent_message");
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].action, "note");
  assert.equal(result.events[0].cseq, sent.cseq);
  assert.ok(result.events[0].note.endsWith(full), "the instruction is there in full");
  assert.equal(parentTexts(h, a).length, 0, "no stray prompt with the instruction");
  assert.equal(noRepliesTo(h, a).length, 0, "no noReply prompt");
  const delivering = kinds(h, "delivering").filter((e) => (e.cseqs ?? []).includes(sent.cseq));
  assert.deepEqual(delivering.map((e) => e.path), ["tool"], "journaled like the immediate path: delivering path=tool");
  // the child's next ps_* call is the receipt: control.seen, and the note is not delivered a second time
  const report = await h.core.report(a, { kind: "progress", text: "read it" });
  assert.deepEqual(report.pending, []);
  const seen = kinds(h, "control.seen").filter((e) => e.cseq === sent.cseq);
  assert.equal(seen.length, 1);
  await h.advance(120 * S, 10 * S);
  assert.equal(noRepliesTo(h, a).length, 0, "still nothing sent as a prompt afterwards");
});

test("N3: the child enters ps_ask during the 60 s -> the timer sends no prompt, the ask goes on, and the answer carries the note", async () => {
  const { h, run, a } = await setup();
  const sent = await h.core.control("root", run, "a", "note", "use the staging DB");
  let result = null;
  const asking = h.core.ask(a, { question: "which DB?" }).then((r) => { result = r; });
  await h.advance(130 * S, 10 * S); // two timer periods: the message must stay queued, not be lost and not be sent
  assert.equal(result, null, "the ask is not touched");
  assert.equal(parentTexts(h, a).length, 0, "no prompt into a tool call");
  const answered = await h.core.control("root", run, "a", "answer", "prod");
  assert.equal(answered.delivered, "tool_result");
  await asking;
  assert.equal(result.answer, "prod");
  assert.deepEqual(result.pending.map((m) => [m.action, m.text, m.cseq]), [["note", "use the staging DB", sent.cseq]], "the answer carries the note");
  await h.core.report(a, { kind: "progress", text: "ok" });
  assert.equal(kinds(h, "control.seen").filter((e) => e.cseq === sent.cseq).length, 1);
  await h.advance(130 * S, 10 * S);
  assert.equal(noRepliesTo(h, a).length, 0, "the note went out once, in the tool result, never as a prompt");
});

test("N3: a question that ends by its own timeout still hands the queued note over (pending of the timeout result)", async () => {
  const { h, run, a } = await setup();
  const sent = await h.core.control("root", run, "a", "note", "FYI two");
  const asking = h.core.ask(a, { question: "q?", timeoutMs: 90 * S });
  await h.advance(100 * S, 5 * S);
  const res = await asking;
  assert.equal(res.timedOut, true);
  assert.deepEqual(res.pending.map((m) => m.cseq), [sent.cseq]);
  assert.equal(noRepliesTo(h, a).length, 0);
});

test("a note whose ps_ask was cancelled (ESC) before the answer is not lost: the next timer period sends it as noReply", async () => {
  const { h, run, a } = await setup();
  const sent = await h.core.control("root", run, "a", "note", "after the cancel");
  const asking = h.core.ask(a, { question: "q?" });
  await h.advance(70 * S, 5 * S); // timer fired while asking: re-armed
  assert.equal(noRepliesTo(h, a).length, 0);
  h.core.cancelAsk(a);
  await asking;
  await h.advance(70 * S, 5 * S);
  const sentAsPrompt = noRepliesTo(h, a);
  assert.equal(sentAsPrompt.length, 1, "the child is no longer in a tool: the old noReply path");
  assert.match(sentAsPrompt[0].text, new RegExp(`^\\[부모 지시 #${sent.cseq}\\] after the cancel$`));
});

test("a still-busy child (neither waiting nor asking): the timer sends the noReply prompt exactly as before", async () => {
  const { h, run, a } = await setup();
  const sent = await h.core.control("root", run, "a", "note", "FYI");
  assert.equal(parentTexts(h, a).length, 0, "nothing before the timer");
  await h.advance(61 * S, 5 * S);
  const prompts = parentTexts(h, a);
  assert.equal(prompts.length, 1);
  assert.equal(prompts.at(-1).noReply, true);
  assert.match(prompts.at(-1).text, new RegExp(`^\\[부모 지시 #${sent.cseq}\\] FYI$`));
  assert.deepEqual(kinds(h, "delivering").filter((e) => (e.cseqs ?? []).includes(sent.cseq)).map((e) => e.path), ["noReply"]);
});

test("an idle child gets the note at once as a normal prompt (no timer involved)", async () => {
  const { h, run, a } = await setup();
  await h.fake.emit({ sid: a, type: "idle" });
  const sent = await h.core.control("root", run, "a", "note", "wake up");
  assert.equal(sent.delivered, "prompt");
  assert.equal(parentTexts(h, a).length, 1);
  await h.advance(130 * S, 10 * S);
  assert.equal(parentTexts(h, a).length, 1, "the note is not sent a second time later");
});

test("a note that already rode a tool result (ack not yet in) is not sent again as a prompt when its timer fires", async () => {
  const { h, run, a } = await setup();
  const sent = await h.core.control("root", run, "a", "note", "once only");
  const report = await h.core.report(a, { kind: "progress", text: "p" }); // the note rides this result (path tool, unacked)
  assert.deepEqual(report.pending.map((m) => m.cseq), [sent.cseq]);
  await h.advance(61 * S, 5 * S);
  assert.equal(parentTexts(h, a).length, 0, "no second copy as a noReply prompt");
});

test("a paused child: the note timer stands still; the note rides the resume prompt (held-message flush) and no waiter exists then", async () => {
  const { h, run, a } = await setup();
  await h.core.control("root", run, "a", "note", "held note");
  await h.core.control("root", run, "a", "pause");
  assert.equal((await h.core.wait(a, { timeoutMs: 600 * S })).reason, "paused", "a paused child cannot sit in ps_wait");
  await h.advance(120 * S, 10 * S);
  assert.equal(noRepliesTo(h, a).length, 0, "nothing is sent to a paused child");
  await h.core.control("root", run, "a", "resume");
  const resumePrompt = h.fake.promptsTo(a).at(-1);
  assert.match(resumePrompt.text, /held note/);
  assert.ok(!resumePrompt.noReply);
});

// ------------------------------------------------------------------------------------------------ resend loop (ctlRetransmit)

test("audit: the resume resend loop does not prompt a child that sits inside ps_wait / ps_ask (defence; status gating makes it unreachable in practice)", async () => {
  const { h, run, a, b } = await setup();
  await h.core.control("root", run, "a", "pause");
  await h.core.control("root", run, "b", "pause");
  await h.core.control("root", run, "a", "resume");
  await h.core.control("root", run, "b", "resume");
  // the resume prompts are out but were never stored; both children start a tool call and a stale `idle` is reported
  let waitResult = null;
  let askResult = null;
  const waiting = h.core.wait(a, { timeoutMs: 600 * S }).then((r) => { waitResult = r; });
  const asking = h.core.ask(b, { question: "q?", timeoutMs: 600 * S }).then((r) => { askResult = r; });
  await h.fake.emit({ sid: a, type: "idle" });
  await h.fake.emit({ sid: b, type: "idle" });
  assert.deepEqual([resumeTexts(h, a).length, resumeTexts(h, b).length], [1, 1]);
  await h.advance(200 * S, 10 * S);
  assert.deepEqual([resumeTexts(h, a).length, resumeTexts(h, b).length], [1, 1], "no resend prompt into an open tool call");
  assert.equal(waitResult, null);
  assert.equal(askResult, null);
  h.core.interruptWait(a);
  h.core.cancelAsk(b);
  await Promise.all([waiting, asking]);
  await settle(5);
});

// ------------------------------------------------------------------------------------------------ answer to a blocked / conflict child (M3 shape)

for (const kind of ["blocked", "conflict"]) {
  test(`N2: ${kind} child sitting in ps_wait + the owner's answer -> the wait is released with parent_message and the full framed text; no extra prompt; control.seen after the next ps_* call`, async () => {
    const { h, run, a } = await setup();
    await h.core.report(a, { kind, text: "need a decision" });
    let result = null;
    const waiting = h.core.wait(a, { timeoutMs: 600 * S }).then((r) => { result = r; });
    await settle(5);
    assert.equal(result, null, "the child sits in ps_wait");
    const full = "한".repeat(1000);
    const sent = await h.core.control("root", run, "a", "answer", full);
    assert.equal(sent.ok, true);
    assert.equal(sent.delivered, "ps_wait");
    await waiting;
    assert.equal(result.reason, "parent_message");
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].action, "answer");
    assert.equal(result.events[0].cseq, sent.cseq);
    assert.equal(result.events[0].note, `[부모 지시 #${sent.cseq}] ${full}`, "the full framed text");
    assert.equal(h.fake.promptsTo(a).filter((p) => p.text.includes(full)).length, 0, "no extra prompt");
    assert.deepEqual(kinds(h, "delivering").filter((e) => (e.cseqs ?? []).includes(sent.cseq)).map((e) => e.path), ["tool"]);
    assert.equal(kinds(h, "control.seen").filter((e) => e.cseq === sent.cseq).length, 0, "not yet: the child has not called a tool");
    const next = await h.core.report(a, { kind: "progress", text: "going on" });
    assert.deepEqual(next.pending, [], "not delivered a second time");
    assert.equal(kinds(h, "control.seen").filter((e) => e.cseq === sent.cseq).length, 1);
    await h.advance(120 * S, 10 * S);
    assert.equal(h.fake.promptsTo(a).filter((p) => p.text.includes(full)).length, 0);
  });
}

test("a blocked child that is busy (no tool wait): the answer goes out as the old plain prompt", async () => {
  const { h, run, a } = await setup();
  await h.core.report(a, { kind: "blocked", text: "need a decision" });
  const sent = await h.core.control("root", run, "a", "answer", "use plan B");
  assert.equal(sent.delivered, "prompt");
  const prompt = h.fake.promptsTo(a).at(-1);
  assert.equal(prompt.text, "use plan B");
  assert.ok(!prompt.noReply);
});

test("a blocked child that is idle: the answer goes out as the old plain prompt", async () => {
  const { h, run, a } = await setup();
  await h.core.report(a, { kind: "blocked", text: "need a decision" });
  await h.fake.emit({ sid: a, type: "idle" });
  const sent = await h.core.control("root", run, "a", "answer", "use plan B");
  assert.equal(sent.delivered, "prompt");
  assert.equal(h.fake.promptsTo(a).at(-1).text, "use plan B");
});

test("a child inside ps_ask: the answer rides the ask result as before", async () => {
  const { h, run, a } = await setup();
  await h.core.report(a, { kind: "blocked", text: "x" });
  const asking = h.core.ask(a, { question: "which?" });
  const sent = await h.core.control("root", run, "a", "answer", "this one");
  assert.equal(sent.delivered, "tool_result");
  assert.equal((await asking).answer, "this one");
});

// ------------------------------------------------------------------------------------------------ audit: every message action meets a child in ps_wait

for (const [action, delivered] of [["note", "ps_wait"], ["redirect", "ps_wait"], ["ask", "ps_wait"], ["stop", "ps_wait"]]) {
  test(`audit: ${action} to a child inside ps_wait releases it at once (${delivered}), no prompt`, async () => {
    const { h, run, a } = await setup();
    let result = null;
    const waiting = h.core.wait(a, { timeoutMs: 600 * S }).then((r) => { result = r; });
    const sent = await h.core.control("root", run, "a", action, `text for ${action}`);
    assert.equal(sent.delivered, delivered);
    await waiting;
    assert.equal(result.reason, "parent_message");
    assert.equal(result.events[0].note, `[부모 ${action === "ask" ? "질문" : "지시"} #${sent.cseq}] text for ${action}`);
    assert.equal(parentTexts(h, a).length, 0);
  });
}

for (const action of ["redirect", "stop"]) {
  test(`audit: ${action} to a child inside ps_ask ends the ask with the instruction`, async () => {
    const { h, run, a } = await setup();
    const asking = h.core.ask(a, { question: "which?" });
    const sent = await h.core.control("root", run, "a", action, `go ${action}`);
    assert.equal(sent.delivered, "ps_ask");
    const res = await asking;
    assert.equal(res.answer, null);
    assert.equal(res.instruction.action, action);
  });
}

test("audit: an answer to a child with no pending question is refused (nothing to deliver), also inside ps_wait", async () => {
  const { h, run, a } = await setup();
  const waiting = h.core.wait(a, { timeoutMs: 600 * S });
  const sent = await h.core.control("root", run, "a", "answer", "unasked");
  assert.equal(sent.ok, false);
  assert.equal(sent.error, "no_pending_question");
  h.core.interruptWait(a);
  await waiting;
});
