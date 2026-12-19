// Supervisor core, theme: what a child tells its parent (design 5.24.3, 5.24.13 length rule, 5.24.17 about).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf, peek } from "./fake-runtime.mjs";

async function pair(h, tasks = [T("a"), T("b")], overrides = {}) {
  const runId = await startRun(h, tasks, overrides);
  return { runId, a: sidOf(h, runId, "a"), b: sidOf(h, runId, "b") };
}
const signal = (events, name) => events.find((e) => e.signal === name);

test("all seven report kinds are accepted and an unknown kind is refused", async () => {
  const h = createHarness();
  const { runId, a, b } = await pair(h);
  for (const kind of ["progress", "message", "blocked", "conflict"]) {
    const result = await h.core.report(a, { kind, text: `says ${kind}` });
    assert.equal(result.ok, true, kind);
  }
  assert.equal((await h.core.report(a, { kind: "failed", text: "boom" })).ok, true);
  assert.equal((await h.core.report(b, { kind: "done", text: "fine" })).ok, true);
  assert.equal((await h.core.report(a, { kind: "reply", text: "x", reply_to: 99 })).error, "attempt_ended");
  assert.equal((await h.core.report(b, { kind: "gossip", text: "x" })).error, "invalid_kind");
  assert.equal(taskOf(h, runId, "b").state, "done");
});

test("a report body of 1000 characters is kept whole; 1001 is refused with too_long and leaves no trace", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  const ok = await h.core.report(a, { kind: "blocked", text: "가".repeat(1000) });
  assert.equal(ok.ok, true);
  const woken = await waiting;
  assert.equal(Array.from(signal(woken.events, "blocked").note).length, 1000, "no 120 character cut inside the event");
  const before = h.journal.all().length;
  const refused = await h.core.report(a, { kind: "message", text: "가".repeat(1001) });
  assert.deepEqual([refused.ok, refused.error], [false, "too_long"]);
  assert.equal(h.journal.all().length, before, "nothing journaled for a refused report");
});

test("every report is on disk (fsync) before the child is told it worked", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  let seenWhenReturned;
  const original = h.journal.append.bind(h.journal);
  h.journal.append = (runId, ev, opts) => original(runId, ev, opts);
  const result = await h.core.report(a, { kind: "blocked", text: "need input" });
  seenWhenReturned = h.journal.syncs.length;
  assert.equal(result.ok, true);
  const synced = new Set(h.journal.syncs);
  const kinds = h.journal.all().filter((e) => synced.has(e.seq)).map((e) => e.kind);
  assert.ok(kinds.includes("attempt.report") && kinds.includes("signal"), `synced: ${kinds}`);
  assert.ok(seenWhenReturned >= 2);
});

test("reply needs reply_to naming a pending parent ask; a matching reply wakes the parent at once", async () => {
  const h = createHarness();
  const { runId, a } = await pair(h);
  assert.equal((await h.core.report(a, { kind: "reply", text: "answer" })).error, "no_pending_ask");
  assert.equal((await h.core.report(a, { kind: "reply", text: "answer", reply_to: 77 })).error, "no_pending_ask");
  const asked = await h.core.control("root", runId, "a", "ask", "which database?");
  assert.equal(asked.ok, true);
  assert.ok(Number.isInteger(asked.cseq));
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  assert.equal((await h.core.report(a, { kind: "reply", text: "postgres", reply_to: asked.cseq })).ok, true);
  const woken = await waiting;
  const reply = signal(woken.events, "reply");
  assert.equal(reply.note, "postgres");
  assert.equal(reply.cls, "immediate");
  assert.equal((await h.core.report(a, { kind: "reply", text: "again", reply_to: asked.cseq })).error, "no_pending_ask", "answered once");
});

test("a parent ask nobody answers for ask_timeout becomes ask_unanswered (immediate)", async () => {
  const h = createHarness({ limits: { ask_timeout: 60_000 } });
  const { runId } = await pair(h);
  const asked = await h.core.control("root", runId, "a", "ask", "status?");
  await h.advance(59_000);
  assert.equal(signal((await peek(h)).events, "ask_unanswered"), undefined);
  await h.advance(2_000);
  const found = signal((await peek(h)).events, "ask_unanswered");
  assert.ok(found, "ask_unanswered arrived");
  assert.match(found.note, /status\?/);
  assert.ok(asked.cseq);
});

test("milestones: progress records them, an unknown one is refused, done lists the missing ones without refusing", async () => {
  const h = createHarness();
  const { runId, a } = await pair(h, [T("a", { milestones: ["draft", "review", "final"] }), T("b")]);
  assert.equal((await h.core.report(a, { kind: "progress", text: "x", milestone: "nonsense" })).error, "invalid_milestone");
  assert.equal((await h.core.report(a, { kind: "progress", text: "first draft", milestone: "draft" })).ok, true);
  const view = h.core.view("root", { mode: "status", runId });
  assert.deepEqual(view.data.nodes.find((n) => n.id === "a").milestones, { done: 1, total: 3 });
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  assert.equal((await h.core.report(a, { kind: "done", text: "finished" })).ok, true);
  const done = signal((await waiting).events, "done");
  assert.match(done.note, /review/);
  assert.match(done.note, /final/);
  assert.doesNotMatch(done.note, /누락.*draft|missing.*draft/);
  assert.equal(taskOf(h, runId, "a").state, "done");
});

test("done is refused with subruns_active while the child still owns a live sub-run", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const o = sidOf(h, run1, "o");
  const run2 = await startRun(h, [T("x"), T("y")], {}, o);
  const refused = await h.core.report(o, { kind: "done", text: "all good" });
  assert.deepEqual([refused.ok, refused.error], [false, "subruns_active"]);
  assert.equal(taskOf(h, run1, "o").state, "active");
  await h.core.report(sidOf(h, run2, "x"), { kind: "done", text: "x" });
  await h.core.report(sidOf(h, run2, "y"), { kind: "done", text: "y" });
  const waiting = h.core.wait("root", { timeoutMs: 1000 });
  assert.equal((await h.core.report(o, { kind: "done", text: "all good" })).ok, true);
  const done = signal((await waiting).events, "done");
  assert.match(done.note, new RegExp(run2), "the supervisor adds the sub-run result to an orchestrator's done");
});

test("progress and message are rate limited at 20 a minute; the parent hears about the flood once", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  for (let i = 0; i < 20; i++) assert.equal((await h.core.report(a, { kind: "progress", text: `step ${i}` })).ok, true, `report ${i}`);
  const limited = await h.core.report(a, { kind: "message", text: "one too many" });
  assert.deepEqual([limited.ok, limited.error], [false, "rate_limited"]);
  assert.ok(limited.retryAt > h.clock.now());
  const again = await h.core.report(a, { kind: "message", text: "still too many" });
  assert.equal(again.error, "rate_limited");
  const floods = h.journal.all().filter((e) => e.kind === "signal" && e.signal === "report_flood");
  assert.equal(floods.length, 1, "one info event per flood");
  assert.equal(floods[0].cls, "info");
  // Immediate kinds are never limited.
  assert.equal((await h.core.report(a, { kind: "blocked", text: "real problem" })).ok, true);
  h.clock.jump(61_000);
  assert.equal((await h.core.report(a, { kind: "progress", text: "fresh minute" })).ok, true);
});

test("about references are kept on the journaled signal", async () => {
  const h = createHarness();
  const { runId, a } = await pair(h);
  await h.core.report(a, { kind: "blocked", text: "stuck again", about: [{ run: runId, seq: 4 }] });
  const ev = h.journal.all().find((e) => e.kind === "signal" && e.signal === "blocked");
  assert.deepEqual(ev.about, [{ run: runId, seq: 4 }]);
  assert.deepEqual([ev.from, ev.to, ev.by], ["a", "root", "child"]);
});

test("a done report wakes a waiting parent (done is an immediate event)", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.core.report(a, { kind: "done", text: "finished" });
  const woken = await waiting;
  assert.equal(woken.reason, "event");
  assert.equal(signal(woken.events, "done").note, "finished");
});

test("ask with text/about: the question reaches the parent with the full text and the about reference", async () => {
  const h = createHarness();
  const { runId, a } = await pair(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  const asking = h.core.ask(a, { text: "which color?", about: [{ run: runId, seq: 2 }] });
  const woken = await waiting;
  assert.match(signal(woken.events, "question").note, /which color\?/);
  await h.core.control("root", runId, "a", "answer", "GREEN");
  assert.equal((await asking).answer, "GREEN");
  const ev = h.journal.all().find((e) => e.kind === "signal" && e.signal === "question");
  assert.deepEqual(ev.about, [{ run: runId, seq: 2 }]);
});

test("a report the journal refused (append returned false) is not confirmed to the child", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  const original = h.journal.append.bind(h.journal);
  h.journal.append = (runId, ev, opts) => { original(runId, ev, opts); return ev.kind === "attempt.report" ? false : true; };
  const result = await h.core.report(a, { kind: "blocked", text: "x" });
  assert.deepEqual([result.ok, result.error], [false, "journal_failed"]);
});
