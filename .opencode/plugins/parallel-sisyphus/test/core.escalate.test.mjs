// Supervisor core, theme: unresolved problems climb one level at a time (design 5.24.6, 5.24.17).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, peek } from "./fake-runtime.mjs";

async function twoLevels(h) {
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("c1"), T("c2")], {}, a);
  return { run1, run2, a, c1: sidOf(h, run2, "c1"), c2: sidOf(h, run2, "c2") };
}
// Only the escalations of problems that were reported by hand: stalled children (nobody works in a fake) are not of interest here.
const unresolved = (h) => h.journal.all().filter((e) => e.kind === "signal" && e.signal === "subtree_unresolved" && !/정체/.test(e.note));
const lastSeq = (h, signal) => h.journal.all().filter((e) => e.kind === "signal" && e.signal === signal).at(-1).seq;

test("a problem nobody handles for 120 s reaches the next parent as subtree_unresolved about the owning task, once", async () => {
  const h = createHarness();
  const { run1, run2, c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "need a decision" });
  await h.advance(100_000, 5_000);
  assert.equal(unresolved(h).length, 0);
  await h.advance(25_000, 5_000);
  const [ev] = unresolved(h);
  assert.ok(ev, "raised");
  assert.deepEqual([ev.run, ev.task, ev.cls, ev.by], [run1, "a", "immediate", "supervisor"]);
  assert.match(ev.note, /미해결 1건/);
  assert.deepEqual(ev.about, [{ run: run2, seq: lastSeq(h, "blocked") }]);
  await h.advance(600_000, 30_000);
  assert.equal(unresolved(h).length, 1, "one cause, one event per level");
  const woken = await h.core.wait("root", { timeoutMs: 1000 });
  assert.ok(woken.events.some((e) => e.signal === "subtree_unresolved" && e.task === "a"));
});

test("only the kinds that can climb are tracked: progress, done and info never escalate", async () => {
  const h = createHarness();
  const { c1, c2 } = await twoLevels(h);
  await h.core.report(c1, { kind: "progress", text: "p" });
  await h.core.report(c2, { kind: "done", text: "d" });
  await h.fake.emit({ sid: c1, type: "retry" });
  await h.advance(300_000, 10_000);
  assert.equal(unresolved(h).length, 0);
});

test("an answer, redirect, stop, retry or cancel resolves; ps_view does not", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "stuck" });
  h.core.view(a, { mode: "status", runId: run2 });
  h.core.view(a, { mode: "node", runId: run2, node: "c1" });
  await h.advance(130_000, 5_000);
  assert.equal(unresolved(h).length, 1, "looking is not handling");

  const h2 = createHarness();
  const t2 = await twoLevels(h2);
  await h2.core.report(t2.c1, { kind: "blocked", text: "stuck" });
  await h2.advance(60_000, 5_000);
  await h2.core.control(t2.a, t2.run2, "c1", "redirect", "do it this way");
  await h2.advance(300_000, 10_000);
  assert.equal(unresolved(h2).length, 0);
});

test("a question is resolved by the answer; an unanswered question escalates", async () => {
  const h = createHarness();
  const { run2, a, c1, c2 } = await twoLevels(h);
  const asking = h.core.ask(c1, { question: "which?" });
  const other = h.core.ask(c2, { question: "and this?" });
  await h.advance(60_000, 5_000);
  await h.core.control(a, run2, "c1", "answer", "left");
  await asking;
  await h.advance(100_000, 5_000);
  const raised = unresolved(h);
  assert.equal(raised.length, 1);
  assert.match(raised[0].note, /질문/);
  void other;
});

test("A asking its own parent about the cause (about) stops the clock; A's report with about resolves it", async () => {
  const h = createHarness();
  const { run1, run2, a, c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "stuck" });
  const ref = { run: run2, seq: lastSeq(h, "blocked") };
  const asking = h.core.ask(a, { question: "c1 is stuck, what now?", about: [ref] });
  await h.advance(400_000, 20_000);
  assert.equal(unresolved(h).length, 0, "the parent already has this question");
  await h.core.control("root", run1, "a", "answer", "tell it X");
  await asking;
  await h.advance(100_000, 5_000);
  assert.equal(unresolved(h).length, 0, "120 s of running time are not complete yet");
  await h.advance(30_000, 5_000);
  assert.equal(unresolved(h).length, 1, "after the question ended the clock runs again");

  const h2 = createHarness();
  const t2 = await twoLevels(h2);
  await h2.core.report(t2.c1, { kind: "failed", text: "x" });
  const ref2 = { run: t2.run2, seq: lastSeq(h2, "failed") };
  await h2.advance(60_000, 5_000);
  await h2.core.report(t2.a, { kind: "message", text: "no cause named", about: [ref2] });
  await h2.advance(100_000, 5_000);
  assert.equal(unresolved(h2).length, 1, "a message is not a resolution");
});

test("an ask WITHOUT about does not stop the clock", async () => {
  const h = createHarness();
  const { a, c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "stuck" });
  void h.core.ask(a, { question: "something else" });
  await h.advance(130_000, 5_000);
  assert.equal(unresolved(h).length, 1);
});

test("a failed child is resolved by retry or cancel, or by A reporting it upward with about", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "failed", text: "boom" });
  await h.advance(60_000, 5_000);
  await h.core.control(a, run2, "c1", "retry");
  await h.advance(300_000, 10_000);
  assert.equal(unresolved(h).length, 0);
});

test("pausing the owner stops the clock for the whole pause", async () => {
  const h = createHarness();
  const { run1, c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "stuck" });
  await h.advance(60_000, 5_000);
  await h.core.control("root", run1, "a", "pause");
  await h.advance(3_600_000, 60_000);
  assert.equal(unresolved(h).length, 0);
  await h.core.control("root", run1, "a", "resume");
  await h.advance(50_000, 5_000);
  assert.equal(unresolved(h).length, 0, "only 110 s of running time so far");
  await h.advance(20_000, 5_000);
  assert.equal(unresolved(h).length, 1);
});

test("three levels: the problem climbs exactly one level per escalate_after and stops at the top (with a toast)", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")], { budget: { max_depth: 3 } });
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("m", { profile: "orchestrate", write_scope: ["src/x/**"] }), T("n")], {}, a);
  const m = sidOf(h, run2, "m");
  const run3 = await startRun(h, [T("x"), T("y")], {}, m);
  await h.core.report(sidOf(h, run3, "x"), { kind: "blocked", text: "deep problem" });
  await h.advance(125_000, 5_000);
  let events = unresolved(h);
  assert.deepEqual(events.map((e) => [e.run, e.task]), [[run2, "m"]], "first to a, about the task m");
  await h.advance(120_000, 5_000);
  events = unresolved(h);
  assert.deepEqual(events.map((e) => [e.run, e.task]), [[run2, "m"], [run1, "a"]], "then to root, about the task a");
  assert.ok(h.fake.toasts().some((t) => /reached the top/.test(t)), "the human sees the last stop");
  await h.advance(900_000, 60_000);
  assert.equal(unresolved(h).length, 2, "nothing above the top");
});

// ---- reconciler (M3 round 1, run2 seq 534/549): a child that goes on resolves its own earlier cause

test("R-4: a child reports blocked, then done 6 s later: its own blocked cause is resolved, nothing climbs 20 s after the done", async () => {
  const h = createHarness({ limits: { escalate_after: 25_000 } });
  const { c1 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "need a decision" });
  await h.advance(6_000, 1_000);
  await h.core.report(c1, { kind: "done", text: "found my own way" });
  await h.advance(120_000, 5_000);
  assert.equal(unresolved(h).length, 0, JSON.stringify(unresolved(h)));
});

test("R-4: a later failed report, a reply, or the end of the attempt also resolve the earlier blocked/conflict/question causes (a failed report keeps its own `failed` cause)", async () => {
  for (const next of ["failed", "reply"]) {
    const h = createHarness({ limits: { escalate_after: 25_000 } });
    const { c1, a, run2 } = await twoLevels(h);
    await h.core.report(c1, { kind: "blocked", text: "stuck" });
    if (next === "reply") await h.core.control(a, run2, "c1", "ask", "was ist los?");
    await h.advance(3_000, 1_000);
    await h.core.report(c1, next === "reply" ? { kind: "reply", reply_to: 1, text: "ok" } : { kind: "failed", text: "gave up" });
    await h.advance(60_000, 5_000);
    const about = unresolved(h).map((e) => e.about?.[0]?.seq);
    const blockedSeq = h.journal.all().find((e) => e.kind === "signal" && e.signal === "blocked").seq;
    assert.ok(!about.includes(blockedSeq), `${next}: the blocked cause must not climb (${JSON.stringify(unresolved(h))})`);
    if (next === "failed") assert.ok(unresolved(h).length >= 1, "the failure itself still needs a parent decision and climbs");
  }
});
test("R-4: a different child's later done does not resolve another child's blocked cause", async () => {
  const h = createHarness({ limits: { escalate_after: 25_000 } });
  const { c1, c2 } = await twoLevels(h);
  await h.core.report(c1, { kind: "blocked", text: "stuck" });
  await h.core.report(c2, { kind: "done", text: "fine" });
  await h.advance(60_000, 5_000);
  assert.equal(unresolved(h).length, 1);
});
