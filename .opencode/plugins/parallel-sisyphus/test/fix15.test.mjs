// Fix pass 15 (e2e-out/12 M3, checklist K6c + design 5.24.4 / 5.24.6): a blocked / conflict cause stays OPEN after a later `progress`
// report ("progress is not a resolution"). The owner's `answer` (and redirect / stop / retry / cancel) must still reach and resolve it.
// Rule: an `answer` resolves ALL open blocked / conflict / question causes of that attempt (RESOLVES.answer, keyed by task), and the
// supervisor accepts it while the attempt has an unresolved blocked / conflict report, even though `awaiting` was cleared by progress.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, settle } from "./fake-runtime.mjs";

const S = 1000;
const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const unresolved = (h) => h.journal.all().filter((e) => e.kind === "signal" && e.signal === "subtree_unresolved" && !/정체/.test(e.note));

async function setup() {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  return { h, run, a: sidOf(h, run, "a"), b: sidOf(h, run, "b") };
}
async function twoLevels(h) {
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("c1"), T("c2")], {}, a);
  return { run1, run2, a, c1: sidOf(h, run2, "c1"), c2: sidOf(h, run2, "c2") };
}
const lastEsc = (h) => kinds(h, "escalation_snapshot").at(-1)?.snapshot;
const causesOf = (h) => {
  const snap = lastEsc(h);
  return JSON.stringify(snap ?? {});
};

for (const kind of ["blocked", "conflict"]) {
  test(`K6c: ${kind}, then progress, then the owner's answer in ps_wait -> accepted, released with parent_message and the full framed text`, async () => {
    const { h, run, a } = await setup();
    await h.core.report(a, { kind, text: "need a decision" });
    await h.core.report(a, { kind: "progress", text: "8월 검증 시작" }); // clears `awaiting` but the cause is still open
    let result = null;
    const waiting = h.core.wait(a, { timeoutMs: 600 * S }).then((r) => { result = r; });
    await settle(5);
    assert.equal(result, null, "the child sits in ps_wait");
    const full = "한".repeat(1000);
    const sent = await h.core.control("root", run, "a", "answer", full);
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.delivered, "ps_wait");
    await waiting;
    assert.equal(result.reason, "parent_message");
    assert.equal(result.events[0].action, "answer");
    assert.equal(result.events[0].note, `[부모 지시 #${sent.cseq}] ${full}`);
    assert.equal(h.fake.promptsTo(a).filter((p) => p.text.includes(full)).length, 0, "no extra prompt");
  });

  test(`K6c: ${kind}, then progress, then answer to a busy child -> plain prompt`, async () => {
    const { h, run, a } = await setup();
    await h.core.report(a, { kind, text: "x" });
    await h.core.report(a, { kind: "progress", text: "p" });
    const sent = await h.core.control("root", run, "a", "answer", "use plan B");
    assert.equal(sent.ok, true);
    assert.equal(sent.delivered, "prompt");
    assert.equal(h.fake.promptsTo(a).at(-1).text, "use plan B");
  });
}

test("K6c: blocked, then progress, then answer to an idle child -> plain prompt", async () => {
  const { h, run, a } = await setup();
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.core.report(a, { kind: "progress", text: "p" });
  await h.fake.emit({ sid: a, type: "idle" });
  const sent = await h.core.control("root", run, "a", "answer", "use plan B");
  assert.equal(sent.delivered, "prompt");
  assert.equal(h.fake.promptsTo(a).at(-1).text, "use plan B");
});

test("K6c: the cause is resolved how=answer by the late answer and does not climb afterwards (no subtree_unresolved)", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "stuck" });
  await h.core.report(c1, { kind: "progress", text: "going on meanwhile" });
  await h.advance(60 * S, 5 * S);
  const sent = await h.core.control(a, run2, "c1", "answer", "do X");
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.match(causesOf(h), /"how":"answer"/, "resolved by the answer");
  await h.advance(600 * S, 30 * S);
  assert.equal(unresolved(h).length, 0, "nothing climbs once the owner answered");
});

test("K6c control: without the answer the same cause DOES climb although progress came (progress is not a resolution)", async () => {
  const h = createHarness();
  const { c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "stuck" });
  await h.core.report(c1, { kind: "progress", text: "going on meanwhile" });
  await h.advance(130 * S, 5 * S);
  assert.equal(unresolved(h).length, 1);
});

test("an answer to a child with NO open cause is still refused no_pending_question (also after a progress-only history)", async () => {
  const { h, run, a } = await setup();
  await h.core.report(a, { kind: "progress", text: "p" });
  const sent = await h.core.control("root", run, "a", "answer", "unasked");
  assert.equal(sent.ok, false);
  assert.equal(sent.error, "no_pending_question");
});

test("the cause is used up by ONE answer: a second answer is refused no_pending_question", async () => {
  const { h, run, a } = await setup();
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.core.report(a, { kind: "progress", text: "p" });
  assert.equal((await h.core.control("root", run, "a", "answer", "first")).ok, true);
  const again = await h.core.control("root", run, "a", "answer", "second");
  assert.equal(again.ok, false);
  assert.equal(again.error, "no_pending_question");
});

test("two open causes (blocked then conflict, progress between): one answer resolves both; a second answer is refused", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "b" });
  await h.core.report(c1, { kind: "progress", text: "p1" });
  await h.core.report(c1, { kind: "conflict", text: "c" });
  await h.core.report(c1, { kind: "progress", text: "p2" });
  const sent = await h.core.control(a, run2, "c1", "answer", "decided");
  assert.equal(sent.ok, true);
  assert.equal((causesOf(h).match(/"how":"answer"/g) ?? []).length, 2, "both causes resolved by this answer");
  await h.advance(600 * S, 30 * S);
  assert.equal(unresolved(h).length, 0);
  assert.equal((await h.core.control(a, run2, "c1", "answer", "again")).error, "no_pending_question");
});

test("a cause closed by redirect / stop is also closed for answer (no open cause left)", async () => {
  for (const action of ["redirect", "stop"]) {
    const { h, run, a } = await setup();
    await h.core.report(a, { kind: "blocked", text: "x" });
    await h.core.report(a, { kind: "progress", text: "p" });
    assert.equal((await h.core.control("root", run, "a", action, "go")).ok, true, action);
    assert.equal((await h.core.control("root", run, "a", "answer", "late")).error, "no_pending_question", action);
  }
});

for (const [action, hows] of [["redirect", ["redirect"]], ["stop", ["stop"]], ["cancel", ["cancel", "ended"]]]) {
  test(`${action} after blocked + progress resolves the open blocked cause (how=${hows.join("|")}); the blocked cause never climbs`, async () => {
    const h = createHarness();
    const { run2, a, c1 } = await twoLevels(h);
    await h.core.report(c1, { kind: "blocked", text: "stuck" });
    const blockedSeq = h.journal.all().filter((e) => e.kind === "signal" && e.signal === "blocked").at(-1).seq;
    await h.core.report(c1, { kind: "progress", text: "p" });
    await h.advance(60 * S, 5 * S);
    const res = await h.core.control(a, run2, "c1", action, "go");
    assert.equal(res.ok, true, JSON.stringify(res));
    const cause = lastEsc(h).causes.find((c) => c.key.seq === blockedSeq);
    assert.ok(cause?.resolved && hows.includes(cause.how), JSON.stringify(cause));
    await h.advance(600 * S, 30 * S);
    assert.equal(h.journal.all().filter((e) => e.kind === "signal" && e.signal === "subtree_unresolved" && (e.about ?? []).some((x) => x.seq === blockedSeq)).length, 0);
  });
}

test("retry of a still-running blocked child is refused still_running (existing rule), the cause stays open and answerable", async () => {
  const { h, run, a } = await setup();
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.core.report(a, { kind: "progress", text: "p" });
  assert.equal((await h.core.control("root", run, "a", "retry", "again")).error, "still_running");
  assert.equal((await h.core.control("root", run, "a", "answer", "use B")).ok, true);
});

test("a paused child with an open (progress-cleared) cause: the answer is held; with no cause it is refused", async () => {
  const { h, run, a, b } = await setup();
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.core.report(a, { kind: "progress", text: "p" });
  await h.core.control("root", run, "a", "pause");
  await h.core.control("root", run, "b", "pause");
  const held = await h.core.control("root", run, "a", "answer", "held answer");
  assert.equal(held.ok, true, JSON.stringify(held));
  assert.equal(held.delivered, "held");
  const none = await h.core.control("root", run, "b", "answer", "nothing");
  assert.equal(none.error, "no_pending_question");
  void b;
});

test("a done report ends the cause: no answer is accepted afterwards (attempt is no longer active)", async () => {
  const { h, run, a } = await setup();
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.core.report(a, { kind: "done", text: "finished anyway" });
  const sent = await h.core.control("root", run, "a", "answer", "late");
  assert.equal(sent.ok, false);
});
