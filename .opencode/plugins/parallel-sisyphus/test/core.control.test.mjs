// Supervisor core, theme: waking the owner, control messages, questions, retries, cancel, ownership
// (design 5.3, 5.6, 5.8, 5.19).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, P, startRun, sidOf, taskOf, peek, settle } from "./fake-runtime.mjs";

async function twoTasks(h, overrides = {}, tasks = [T("a"), T("b")]) {
  const runId = await startRun(h, tasks, overrides);
  return { runId, a: sidOf(h, runId, "a"), b: sidOf(h, runId, "b") };
}
const signalsOf = (events, name) => events.filter((e) => e.signal === name);

// ---------------------------------------------------------------- ps_wait (5.6)

test("a waiting owner is released WITH the waking event, in the documented shape", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.core.report(a, { kind: "blocked", summary: "need input" });
  const result = await waiting;
  assert.equal(result.reason, "event");
  assert.equal(result.events.length, 1);
  assert.deepEqual(Object.keys(result.events[0]).sort(), ["by", "cls", "count", "from", "note", "run", "seq", "seqs", "signal", "t", "task", "to", "wake"]);
  assert.deepEqual([result.events[0].signal, result.events[0].task, result.events[0].note, result.events[0].run, result.events[0].wake], ["blocked", "a", "need input", runId, true]);
});

test("wait returns at once when a wake event is already pending, and never repeats an event", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  await h.core.report(a, { kind: "failed", summary: "boom" });
  const first = await h.core.wait("root", { timeoutMs: 600_000 });
  assert.equal(first.reason, "event");
  assert.equal(signalsOf(first.events, "failed").length, 1);
  const second = await peek(h);
  assert.equal(second.reason, "timeout");
  assert.equal(signalsOf(second.events, "failed").length, 0, "already delivered");
});

test("information events ride along with the next delivery but do not release a waiter", async () => {
  const h = createHarness();
  const { a, b } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.core.report(a, { kind: "progress", summary: "halfway" });
  await h.core.report(b, { kind: "blocked", summary: "stuck" });
  const result = await waiting;
  assert.deepEqual(result.events.map((e) => e.signal), ["blocked", "progress"], "immediate first, then batched");
});

test("a wait on one run is still released by another owned run's immediate event, with a one-line pointer (5.24.13)", async () => {
  const h = createHarness();
  const first = await startRun(h, [T("a"), T("b")]);
  const second = await startRun(h, [T("c"), T("d")]);
  const waiting = h.core.wait("root", { runId: first, timeoutMs: 5000 });
  await h.core.report(sidOf(h, second, "c"), { kind: "failed", summary: "x" });
  const result = await waiting;
  assert.equal(result.reason, "event");
  assert.deepEqual(result.events.map((e) => e.signal), ["other_run_event"], "the event itself stays unread");
  const other = await h.core.wait("root", { runId: second, timeoutMs: 5000 });
  assert.equal(signalsOf(other.events, "failed").length, 1);
});

test("interrupting a wait (ESC) returns `interrupted` and does NOT cancel the run or its children", async () => {
  const h = createHarness();
  const { runId } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  assert.equal(h.core.interruptWait("root"), true);
  assert.equal((await waiting).reason, "interrupted");
  assert.equal(h.core.snapshot(runId).state, "running");
  assert.deepEqual(h.fake.aborted(), []);
  assert.equal(h.core.interruptWait("root"), false, "nothing left to interrupt");
});

test("a newer wait by the same owner releases the older one as interrupted", async () => {
  const h = createHarness();
  await twoTasks(h);
  const older = h.core.wait("root", { timeoutMs: 600_000 });
  const newer = h.core.wait("root", { timeoutMs: 1000 });
  assert.equal((await older).reason, "interrupted");
  h.clock.jump(1000);
  assert.equal((await newer).reason, "timeout");
});

test("wait never lasts longer than the cap", async () => {
  const h = createHarness();
  await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 99_999_999 });
  h.clock.jump(600_000);
  assert.equal((await waiting).reason, "timeout");
});

test("a waiting owner receives events through ps_wait and gets no prompt", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.core.report(a, { kind: "conflict", summary: "event.go" });
  await waiting;
  await h.advance(60_000, 5_000);
  assert.equal(h.fake.promptsTo("root").length, 0);
});

// ---------------------------------------------------------------- batching for an owner that is not waiting

test("when the owner cannot be prompted the events stay queued for ps_wait", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  await h.core.report(a, { kind: "blocked", summary: "x" });
  h.fake.failNext("prompt");
  await h.advance(31_000, 1_000);
  const result = await peek(h);
  assert.equal(signalsOf(result.events, "blocked").length, 1);
});

// ---------------------------------------------------------------- control messages (5.8)

test("control messages keep order, ride on the next report result and are acked by receipt", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const first = await h.core.control("root", runId, "a", "note", "first");
  const second = await h.core.control("root", runId, "a", "note", "second");
  assert.ok(second.cseq > first.cseq);
  assert.equal(first.delivered, "queued");
  const result = await h.core.report(a, { kind: "progress", summary: "p" });
  assert.deepEqual(result.pending.map((m) => m.text), ["first", "second"]);
  assert.deepEqual(result.pending.map((m) => m.action), ["note", "note"]);
  assert.deepEqual((await h.core.report(a, { kind: "progress", summary: "again" })).pending, [], "acked messages are not delivered twice");
  assert.equal(taskOf(h, runId, "a").interventions, 2);
});

test("a note to a busy child is queued, then sent as noReply after note_busy_wait; a redirect is an immediate prompt", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const before = h.fake.promptsTo(a).length;
  await h.core.control("root", runId, "a", "note", "FYI");
  assert.equal(h.fake.promptsTo(a).length, before);
  await h.advance(61_000, 5_000);
  const note = h.fake.promptsTo(a).at(-1);
  assert.match(note.text, /^\[부모 지시 #\d+\] FYI$/);
  assert.equal(note.noReply, true);
  // F1-6: "seen" means the child really took the message in: stored, then a new assistant step. Only then it is acked.
  await h.fake.ack(a);
  await h.fake.assistantStep(a, {});
  assert.deepEqual((await h.core.report(a, { kind: "progress", summary: "p" })).pending, []);
  const redirect = await h.core.control("root", runId, "a", "redirect", "do X instead");
  assert.equal(redirect.delivered, "prompt_redirect");
  const sent = h.fake.promptsTo(a).at(-1);
  assert.match(sent.text, /^\[부모 지시 #\d+\] do X instead$/);
  assert.equal("noReply" in sent, false);
});

test("a message to an idle child is sent at once", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  const sent = await h.core.control("root", runId, "a", "note", "wake up");
  assert.equal(sent.delivered, "prompt");
  assert.match(h.fake.promptsTo(a).at(-1).text, /^\[부모 지시 #\d+\] wake up$/);
});

test("stop is a handshake: a failed report inside the grace period ends it, otherwise the session is aborted", async () => {
  const h = createHarness();
  const { runId, a, b } = await twoTasks(h);
  await h.core.control("root", runId, "a", "stop");
  await h.core.control("root", runId, "b", "stop");
  assert.match(h.fake.promptsTo(a).at(-1).text, /ps_report/, "the child is told to wrap up");
  await h.core.report(a, { kind: "failed", summary: "stopped" });
  await h.advance(61_000, 5_000);
  assert.ok(!h.fake.aborted().includes(a));
  assert.ok(h.fake.aborted().includes(b));
  assert.equal(taskOf(h, runId, "b").reason, "stop");
  assert.equal(taskOf(h, runId, "a").attemptState, "reported_failed");
});

test("control errors: ended target, unknown run/task/action, empty text, not the owner", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "done", summary: "x" });
  assert.equal((await h.core.control("root", runId, "a", "note", "x")).error, "attempt_not_active");
  assert.equal((await h.core.control("root", runId, "b", "frobnicate")).error, "unknown_action");
  assert.equal((await h.core.control("root", runId, "b", undefined)).error, "unknown_action");
  assert.equal((await h.core.control("root", "run404", "b", "note", "x")).error, "out_of_scope");
  assert.equal((await h.core.control("root", undefined, "b", "note", "x")).error, "out_of_scope");
  assert.equal((await h.core.control("root", runId, "zzz", "note", "x")).error, "task_not_found");
  assert.equal((await h.core.control("root", runId, "b", "note", "")).error, "text_required");
  assert.equal((await h.core.control("forked", runId, "b", "note", "x")).error, "out_of_scope");
});

// ---------------------------------------------------------------- ownership (5.19)

// (adopt moved to core.adopt.test.mjs: 5.24.9 replaced "same layer adopts")

// ---------------------------------------------------------------- questions (5.3)

test("ask / answer round trip: the owner is woken with the question and the answer arrives as the tool result", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  const asking = h.core.ask(a, { question: "which color?", options: ["green", "red"] });
  const woken = await waiting;
  const question = signalsOf(woken.events, "question")[0];
  assert.match(question.note, /which color\?/);
  assert.equal(taskOf(h, runId, "a").awaiting, "ask");
  await h.advance(800_000, 100_000);
  assert.equal(taskOf(h, runId, "a").stalled, false, "waiting for the parent is not a stall");
  const answered = await h.core.control("root", runId, "a", "answer", "GREEN");
  assert.equal(answered.delivered, "tool_result");
  const result = await asking;
  assert.equal(result.answer, "GREEN");
  assert.deepEqual(result.pending, []);
  assert.equal(taskOf(h, runId, "a").awaiting, null);
  assert.equal((await h.core.control("root", runId, "a", "answer", "again")).error, "no_pending_question");
});

test("messages queued for the child are delivered together with the answer", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const asking = h.core.ask(a, { question: "q?" });
  await h.core.control("root", runId, "a", "note", "also this");
  await h.core.control("root", runId, "a", "answer", "A");
  const result = await asking;
  assert.deepEqual(result.pending.map((m) => m.text), ["also this"]);
});

test("an unanswered question times out: the child gets {answer: null, timedOut} and the owner a note", async () => {
  const h = createHarness({ limits: { question_timeout: 60_000 } });
  const { runId, a } = await twoTasks(h);
  const asking = h.core.ask(a, { question: "anyone?" });
  await h.advance(61_000, 5_000);
  const result = await asking;
  assert.deepEqual([result.answer, result.timedOut], [null, true]);
  assert.equal(taskOf(h, runId, "a").awaiting, null);
  const events = (await peek(h)).events;
  assert.equal(signalsOf(events, "question_timeout").length, 1);
  assert.equal(signalsOf(events, "question_timeout")[0].wake, false);
});

test("a per-call timeout wins over the default and is capped at 900s", async () => {
  const h = createHarness();
  const { a, b } = await twoTasks(h);
  const quick = h.core.ask(a, { question: "q", timeoutMs: 10_000 });
  const huge = h.core.ask(b, { question: "q", timeoutMs: 99_999_999 });
  h.clock.jump(10_000);
  assert.equal((await quick).timedOut, true);
  h.clock.jump(890_000);
  assert.equal((await huge).timedOut, true);
});

test("a pending question ends when the attempt is stopped: the stop text is the result of the ask (F5-A6), and the attempt is aborted after the grace period", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const asking = h.core.ask(a, { question: "q" });
  await h.core.control("root", runId, "a", "stop");
  const result = await asking;
  assert.equal(result.answer, null);
  assert.equal(result.instruction.action, "stop");
  await h.advance(61_000, 5_000);
  assert.ok(h.fake.aborted().includes(a));
});

test("ask rejects non-PS sessions, empty questions, a second open question and ended attempts", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  assert.equal((await h.core.ask("nobody", { question: "q" })).error, "not_a_ps_session");
  assert.equal((await h.core.ask(a, {})).error, "question_required");
  assert.equal((await h.core.ask(a, undefined)).error, "question_required");
  const open = h.core.ask(a, { question: "first" });
  assert.equal((await h.core.ask(a, { question: "second" })).error, "ask_pending");
  h.clock.jump(900_000);
  await open;
  await h.core.report(a, { kind: "done", summary: "x" });
  assert.equal((await h.core.ask(a, { question: "late" })).error, "attempt_ended");
});

test("answering a blocked report sends the answer as a message and clears the wait", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "blocked", summary: "which db?" });
  assert.equal(taskOf(h, runId, "a").awaiting, "blocked");
  const answered = await h.core.control("root", runId, "a", "answer", "use postgres");
  assert.equal(answered.ok, true);
  assert.equal(h.fake.promptsTo(a).at(-1).text, "use postgres");
  assert.equal(taskOf(h, runId, "a").awaiting, null);
});

// ---------------------------------------------------------------- permissions (5.11)

test("answering a permission request replies with the stored request id", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "permission_asked", requestId: "per_42", permission: "bash", pattern: "echo x" });
  const answered = await h.core.control("root", runId, "a", "answer", "once");
  assert.equal(answered.delivered, "permission_reply");
  assert.deepEqual(h.fake.replies(), [{ requestId: "per_42", reply: "once" }]);
  assert.equal(taskOf(h, runId, "a").awaiting, null);
});

test("permission answers must be once, always or reject; a failing reply is reported", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "permission_asked", requestId: "per_1", permission: "bash", pattern: "x" });
  assert.equal((await h.core.control("root", runId, "a", "answer", "yes please")).error, "invalid_permission_reply");
  assert.deepEqual(h.fake.replies(), []);
  h.fake.failNext("replyPermission");
  assert.equal((await h.core.control("root", runId, "a", "answer", "reject")).error, "reply_failed");
  assert.equal(taskOf(h, runId, "a").awaiting, "permission", "still waiting after a failed reply");
  assert.equal((await h.core.control("root", runId, "a", "answer", " ALWAYS ")).delivered, "permission_reply");
  assert.deepEqual(h.fake.replies().at(-1), { requestId: "per_1", reply: "always" });
});

test("a request whose event was missed is found through pendingPermissions", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  h.fake.pending = [{ id: "per_x", sessionID: "someone-else", permission: "bash", patterns: ["a"] }, { id: "per_late", sessionID: a, permission: "bash", patterns: ["b"] }];
  const answered = await h.core.control("root", runId, "a", "answer", "once");
  assert.equal(answered.delivered, "permission_reply");
  assert.deepEqual(h.fake.replies(), [{ requestId: "per_late", reply: "once" }]);
});

// ---------------------------------------------------------------- retry (5.8, v1 T5)

test("retry starts a fresh session by default; the old attempt's late report cannot touch the new one", async () => {
  const h = createHarness();
  const { runId, a: old } = await twoTasks(h);
  await h.core.report(old, { kind: "failed", summary: "x" });
  const retried = await h.core.control("root", runId, "a", "retry");
  assert.equal(retried.ok, true);
  assert.equal(retried.mode, "fresh");
  assert.equal(taskOf(h, runId, "a").attempts, 2);
  assert.notEqual(sidOf(h, runId, "a"), old);
  assert.equal(h.fake.sessions.length, 3);
  assert.match(h.fake.promptsTo(sidOf(h, runId, "a"))[0].text, /\[retry\] attempt 2/);
  assert.equal((await h.core.report(old, { kind: "done", summary: "late" })).error, "stale_attempt");
  assert.equal(taskOf(h, runId, "a").state, "active");
});

test("retry continue resumes the same session with a continue message and optional extra text", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "failed", summary: "x" });
  const sessions = h.fake.sessions.length;
  const retried = await h.core.control("root", runId, "a", "retry", "skip the slow part", { mode: "continue" });
  assert.deepEqual([retried.ok, retried.mode], [true, "continue"]);
  assert.equal(h.fake.sessions.length, sessions, "no new session");
  assert.equal(sidOf(h, runId, "a"), a);
  const text = h.fake.promptsTo(a).at(-1).text;
  assert.match(text, /Continue the task/);
  assert.match(text, /skip the slow part/);
  assert.equal(taskOf(h, runId, "a").attempts, 2);
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
  assert.equal((await h.core.report(a, { kind: "done", summary: "finished" })).ok, true);
});

test("the keyword text `continue` also selects the mode", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "failed", summary: "x" });
  const retried = await h.core.control("root", runId, "a", "retry", "continue");
  assert.equal(retried.mode, "continue");
  assert.doesNotMatch(h.fake.promptsTo(a).at(-1).text, /\ncontinue$/);
});

test("retry errors: still running, nothing to retry, bad mode", async () => {
  const h = createHarness({ limits: { global_limit: 2 } });
  const { runId, a } = await twoTasks(h, {}, [T("a"), T("b"), T("c")]);
  assert.equal((await h.core.control("root", runId, "a", "retry")).error, "still_running");
  assert.equal((await h.core.control("root", runId, "c", "retry")).error, "no_attempt");
  await h.core.report(a, { kind: "failed", summary: "x" });
  assert.equal((await h.core.control("root", runId, "a", "retry", "", { mode: "sideways" })).error, "invalid_mode");
});

test("retrying a failed task brings back the dependents that were cancelled because of it", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h, {}, [T("a"), T("b"), T("c", { after: ["a"] }), T("d", { after: ["c"] })]);
  await h.core.report(a, { kind: "failed", summary: "x" });
  assert.equal(taskOf(h, runId, "d").state, "cancelled");
  await h.core.control("root", runId, "a", "retry");
  assert.deepEqual(["c", "d"].map((id) => taskOf(h, runId, id).state), ["waiting", "waiting"]);
  await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "fixed" });
  assert.equal(taskOf(h, runId, "c").state, "active");
});

test("a retry respects the server-wide limit: it queues instead of exceeding it", async () => {
  const h = createHarness({ limits: { global_limit: 2 } });
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "failed", summary: "x" });
  await startRun(h, [T("x"), T("y")], {}, "other"); // takes the freed slot
  const retried = await h.core.control("root", runId, "a", "retry");
  assert.equal(retried.ok, true);
  assert.equal(retried.queued, true);
  assert.equal(taskOf(h, runId, "a").state, "queued");
});

// ---------------------------------------------------------------- cancel

test("cancel aborts what is running, cancels what has not started and frees the slots", async () => {
  const h = createHarness({ limits: { global_limit: 2 } });
  const { runId, a, b } = await twoTasks(h, {}, [T("a"), T("b"), T("c"), T("d", { after: ["a"] })]);
  const other = await startRun(h, [T("x"), T("y")], {}, "other");
  assert.equal(h.fake.sessions.length, 2, "x and y wait for slots");
  assert.equal((await h.core.control("root", runId, undefined, "cancel")).ok, true);
  assert.deepEqual(h.fake.aborted().sort(), [a, b].sort());
  const snap = h.core.snapshot(runId);
  assert.equal(snap.state, "cancelled");
  assert.deepEqual(snap.tasks.map((t) => t.state), ["cancelled", "cancelled", "cancelled", "cancelled"]);
  assert.equal(taskOf(h, other, "x").state, "active", "the freed slots went to the other run");
  assert.equal((await h.core.control("root", runId, undefined, "cancel")).error, "run_finished");
});

test("cancelling a run also cancels the sub-runs its orchestrators opened", async () => {
  const h = createHarness();
  const root = await startRun(h, [T("o", { profile: "orchestrate", agent: "Parallel-Sisyphus" }), T("b")]);
  const sub = await startRun(h, [T("x"), T("y")], {}, sidOf(h, root, "o"));
  await h.core.control("root", root, undefined, "cancel");
  assert.equal(h.core.snapshot(sub).state, "cancelled");
  assert.equal(taskOf(h, sub, "x").attemptState, "aborted");
});

// ---------------------------------------------------------------- sub-runs, depth, shared limits (5.9)

test("an orchestrate task opens a sub-run one level deeper; only its owner controls it, ancestors may look, strangers may not", async () => {
  const h = createHarness();
  const root = await startRun(h, [T("o", { profile: "orchestrate", agent: "Parallel-Sisyphus" }), T("b")]);
  const orchestrator = sidOf(h, root, "o");
  const sub = await startRun(h, [T("x"), T("y")], {}, orchestrator);
  const snap = h.core.snapshot(sub);
  assert.deepEqual([snap.depth, snap.root, snap.parentRun, snap.owner], [1, root, root, orchestrator]);
  assert.match(h.fake.sessions.at(-1).title, new RegExp(`^\\[PS ${sub}·y·d2\\]`));
  const tree = h.core.snapshotTree(root);
  assert.deepEqual([tree.runs.length, tree.total, tree.active], [2, 4, 4]);
  assert.equal((await h.core.control(orchestrator, sub, "x", "note", "hi")).ok, true);
  assert.equal((await h.core.control("root", sub, "x", "note", "from the grandparent")).error, "not_owner", "an ancestor may look, not instruct (5.24.4)");
  assert.equal((await h.core.control("stranger", sub, "x", "note", "no")).error, "out_of_scope");
});

test("depth: display metadata only - a chain past the old cap of 3 is accepted and depth keeps increasing", async () => {
  const orchestrate = (id) => T(id, { profile: "orchestrate", agent: "Parallel-Sisyphus" });

  // No cap: root session depth 0 -> sub-run 1 -> 2 -> 3 -> 4. The chain goes past the removed absolute cap of 3.
  const h = createHarness();
  const root = await startRun(h, [orchestrate("o1"), T("b")]);
  assert.equal(h.core.snapshot(root).depth, 0);
  const depths = [h.core.snapshot(root).depth];
  let owner = sidOf(h, root, "o1");
  for (const id of ["o2", "o3", "o4"]) {
    const sub = await startRun(h, [orchestrate(id), T(`c_${id}`)], {}, owner);
    depths.push(h.core.snapshot(sub).depth);
    owner = sidOf(h, sub, id);
  }
  assert.deepEqual(depths, [0, 1, 2, 3], "each sub-run is one level deeper");

  const deepest = await h.core.plan(owner, P([orchestrate("o5"), T("z")]));
  assert.equal(deepest.ok, true, "a plan at depth 4 is accepted: depth never refuses a plan");
  const started = await h.core.start(owner, deepest.planId);
  assert.equal(h.core.snapshot(started.runId).depth, 4, "the sub-run depth is recorded for display");

  // budget.max_depth is display metadata too: it is recorded, not clamped to the old absolute cap of 3.
  const raised = createHarness();
  const root2 = await startRun(raised, [orchestrate("o1"), T("b")], { budget: { max_depth: 9 } });
  assert.equal(raised.core.snapshot(root2).plan.budget.max_depth, 9, "the declared depth is kept as metadata");
  const sub2 = await startRun(raised, [orchestrate("o2"), T("c")], {}, sidOf(raised, root2, "o1"));
  assert.equal(raised.core.snapshot(sub2).depth, 1);
  const plan3 = await raised.core.plan(sidOf(raised, sub2, "o2"), P([orchestrate("o3"), T("e")]));
  assert.equal(plan3.ok, true, "max_depth never refuses a plan");
});

test("a sub-run shares the root's task limit", async () => {
  const h = createHarness();
  const root = await startRun(h, [T("o", { profile: "orchestrate", agent: "Parallel-Sisyphus" }), T("b")], { budget: { max_tasks_total: 5 } });
  const owner = sidOf(h, root, "o");
  const tooMany = await h.core.plan(owner, P(["w", "x", "y", "z"].map((id) => T(id))));
  assert.equal(tooMany.ok, false);
  assert.ok(tooMany.errors.some((e) => e.code === "task_limit_exceeded"));
  assert.equal((await h.core.plan(owner, P(["x", "y", "z"].map((id) => T(id))))).ok, true);
});

test("a sub-run's cost counts against the root's budget and pauses the whole tree", async () => {
  const h = createHarness();
  const root = await startRun(h, [T("o", { profile: "orchestrate", agent: "Parallel-Sisyphus" }), T("b")], { budget: { max_cost_usd: 1 } });
  const sub = await startRun(h, [T("x"), T("y")], {}, sidOf(h, root, "o"));
  await h.fake.emit({ sid: sidOf(h, sub, "x"), type: "assistant", agent: "Parallel-Worker", costDelta: 0.9 });
  await h.fake.emit({ sid: sidOf(h, root, "b"), type: "assistant", agent: "Parallel-Worker", costDelta: 0.2 });
  assert.equal(h.core.snapshot(root).state, "paused_budget");
  assert.equal(h.core.snapshot(sub).state, "paused_budget");
  assert.ok(signalsOf((await peek(h)).events, "budget_exceeded").length >= 1);
  assert.ok(Math.abs(h.core.snapshotTree(root).cost - 1.1) < 1e-9);
});

// ---------------------------------------------------------------- command queue

test("a slow session creation delays later commands but never blocks wait()", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([T("x"), T("y")]));
  const gate = h.fake.hold("createSession");
  const starting = h.core.start("root", planned.planId);
  await settle();
  let planned2 = false;
  const next = h.core.plan("root", P([T("q"), T("r")])).then((result) => {
    planned2 = true;
    return result;
  });
  await settle();
  assert.equal(planned2, false, "queued behind the slow start");
  const waiting = h.core.wait("root", { timeoutMs: 1000 });
  h.clock.jump(1000);
  assert.equal((await waiting).reason, "timeout", "wait is not stuck behind the command queue");
  gate.release();
  await starting;
  assert.equal((await next).ok, true);
  assert.equal(planned2, true);
});

// ---------------------------------------------------------------- follow-up prompts keep the agent (E2E s2 round 2)

test("every follow-up prompt to a child (reminder, resend, redirect, stop, delayed note, answer to blocked) carries the task's agent and model", async () => {
  const h = createHarness({ parentModel: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" } });
  const { runId, a, b } = await twoTasks(h);
  const agentOf = (sid) => h.fake.promptsTo(sid).map((p) => p.agent);
  // idle -> reminder
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(11_000, 1000);
  // APIError -> resend
  await h.fake.emit({ sid: b, type: "error", name: "APIError" });
  await h.advance(31_000, 1000);
  // redirect, stop, delayed note
  await h.core.control("root", runId, "b", "redirect", "go left");
  await h.core.control("root", runId, "b", "note", "fyi");
  await h.advance(61_000, 5_000);
  await h.core.control("root", runId, "b", "stop", "wrap up");
  for (const sid of [a, b]) {
    const prompts = h.fake.promptsTo(sid);
    assert.ok(prompts.length >= 2, `${sid} got follow-ups`);
    assert.ok(prompts.every((p) => p.agent === "Parallel-Worker"), `agents: ${JSON.stringify(agentOf(sid))}`);
    assert.ok(prompts.every((p) => p.model && p.model.modelID === "deepseek-v4.1-flash"), "model kept");
  }
  assert.ok(h.fake.promptsTo(b).length >= 4, "resend + redirect + note + stop");
});

test("the wake prompt that starts a parent turn runs as the parent's own agent, not the server default", async () => {
  const h = createHarness({ parentModel: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" } });
  h.fake.parentAgentValue = "Parallel-Sisyphus";
  const { a } = await twoTasks(h);
  await h.core.report(a, { kind: "failed", summary: "boom" });
  await h.advance(35_000, 5_000);
  const wake = h.fake.promptsTo("root");
  assert.equal(wake.length, 1);
  assert.equal(wake[0].agent, "Parallel-Sisyphus");
  assert.equal(wake[0].model.modelID, "deepseek-v4.1-flash");
});

// ---------------------------------------------------------------- interventions are recorded (E2E s3 round 3)

test("every successful control action leaves a quiet `intervened` record for the report, and does not echo back to the owner", async () => {
  // Found in E2E s3 round 3: the report said "개입 없음" after one answer and four notes.
  const h = createHarness();
  const { runId, a, b } = await twoTasks(h);
  const asking = h.core.ask(a, { question: "prefix?", timeoutMs: 600_000 });
  await h.advance(1000, 1000);
  await h.core.control("root", runId, "a", "answer", "alpha");
  assert.equal((await asking).answer, "alpha");
  await h.core.control("root", runId, "b", "note", "keep going");
  await h.core.control("root", runId, "b", "redirect", "go left");
  assert.equal((await h.core.control("root", runId, "b", "note", "")).ok, false, "a rejected action is not an intervention");
  const recorded = h.core.events(runId).filter((e) => e.signal === "intervened");
  assert.deepEqual(recorded.map((e) => e.note.split(":")[0]), ["answer", "note", "redirect"]);
  assert.deepEqual(recorded.map((e) => e.task), ["a", "b", "b"]);
  assert.ok(recorded.every((e) => e.wake === false));
  const seenByOwner = (await peek(h)).events.filter((e) => e.signal === "intervened");
  assert.equal(seenByOwner.length, 0, "the owner made these calls itself, no echo");
  assert.ok(b);
});

test("cancel and retry are interventions too", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "failed", summary: "x" });
  await h.core.control("root", runId, "a", "retry", "");
  await h.core.control("root", runId, "", "cancel", "");
  const kinds = h.core.events(runId).filter((e) => e.signal === "intervened").map((e) => e.note.split(":")[0]);
  assert.deepEqual(kinds, ["retry", "cancel"]);
});

// ---------------------------------------------------------------- ps_wait on a finished run (E2E s2 round 4)

test("ps_wait on a run that is already over returns at once with the final state, even after run_done was delivered", async () => {
  // Found in E2E s2 round 4: the wake prompt had drained run_done; the parent's in-flight ps_wait then slept for its whole timeout.
  const h = createHarness();
  const { runId, a, b } = await twoTasks(h);
  await h.core.report(a, { kind: "done", summary: "ok" });
  await h.core.report(b, { kind: "done", summary: "ok" });
  assert.equal(h.core.snapshot(runId).state, "done_unverified");
  const first = await peek(h); // delivers run_done and empties the queue
  assert.ok(first.events.some((e) => e.signal === "run_done"));

  let result = null;
  h.core.wait("root", { runId, timeoutMs: 300_000 }).then((r) => { result = r; });
  await settle();
  assert.ok(result, "returned without waiting for the timeout");
  assert.equal(result.reason, "finished");
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].signal, "run_done");
  assert.match(result.events[0].note, /done_unverified/);
  assert.equal(result.events[0].run, runId);
});

test("ps_wait without a run id returns at once when every run of the owner is over, but waits normally while one is still running", async () => {
  const h = createHarness();
  const { runId, a, b } = await twoTasks(h);
  let result = null;
  h.core.wait("root", { timeoutMs: 300_000 }).then((r) => { result = r; });
  await settle();
  assert.equal(result, null, "a running run keeps the wait pending");
  await h.core.report(a, { kind: "done", summary: "ok" });
  await h.core.report(b, { kind: "done", summary: "ok" });
  await settle();
  assert.equal(result.reason, "event", "an immediate event (a done report) releases it");
  await peek(h); // the rest of the events (second done, run_done) are read
  let again = null;
  h.core.wait("root", { timeoutMs: 300_000 }).then((r) => { again = r; });
  await settle();
  assert.equal(again?.reason, "finished");
  assert.ok(runId);
});

test("ps_wait for an owner without any run still waits for its timeout", async () => {
  const h = createHarness();
  let result = null;
  h.core.wait("nobody", { timeoutMs: 5_000 }).then((r) => { result = r; });
  await settle();
  assert.equal(result, null);
  await h.advance(6_000, 1000);
  assert.equal(result.reason, "timeout");
});
