// Supervisor core, theme: pause, resume, stop, cancel, budget, and how parent messages reach a child
// (design 5.24.4, 5.24.5, 5.24.12, 5.24.15).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf } from "./fake-runtime.mjs";

async function tree(h, { subTasks } = {}) {
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, subTasks ?? [T("c1"), T("c2"), T("c3", { after: ["c1"] })], {}, a);
  return { run1, run2, a, b: sidOf(h, run1, "b"), c1: sidOf(h, run2, "c1"), c2: sidOf(h, run2, "c2") };
}
const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const aborted = (h) => h.fake.aborted();

test("pause: the abort is recorded first, the guard denies tools at once, permissions are rejected, then the turn is aborted", async () => {
  const h = createHarness();
  const { run1, run2, a } = await tree(h);
  const c1 = sidOf(h, run2, "c1");
  h.fake.pending = [{ id: "perm1", sessionID: c1, permission: "bash", pattern: "rm -rf x" }];
  assert.deepEqual(h.core.guard(c1, "read", { filePath: "x" }), { allow: true });
  const hold = h.fake.holdAbort();
  const pausing = h.core.control(a, run2, "c1", "pause");
  await new Promise((r) => setImmediate(r));
  // abort() has been called and is still running (0.3 to 1.4 s in the real server)
  assert.deepEqual(aborted(h), [c1]);
  assert.equal(h.core.guard(c1, "bash", { command: "echo race" }).allow, false, "no tool starts in the race window");
  const order = h.journal.all().map((e) => e.kind);
  assert.ok(order.indexOf("abort_requested") >= 0, "abort_requested is already in the journal");
  assert.equal(kinds(h, "abort_requested")[0].reason, "pause");
  assert.ok(h.fake.replies().some((r) => r.requestId === "perm1" && r.reply === "reject"), "waiting permission rejected");
  hold.release();
  const result = await pausing;
  assert.equal(result.ok, true);
  assert.equal(h.core.view(a, { mode: "status", runId: run2 }).data.nodes.find((n) => n.id === "c1").state, "paused");
  assert.ok(run1);
});

test("pause: MessageAbortedError and the idles after it are not errors, nothing times out, and a long pause costs no work time", async () => {
  const h = createHarness({ limits: { default_timeout: 600_000 } });
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  await h.fake.emit({ sid: c1, type: "error", name: "MessageAbortedError" });
  await h.fake.emit({ sid: c1, type: "idle" });
  await h.fake.emit({ sid: c1, type: "idle" });
  await h.advance(3_600_000, 60_000);
  assert.equal(taskOf(h, run2, "c1").attemptState, "working");
  assert.equal(kinds(h, "signal").filter((e) => e.task === "c1" && ["user_interrupt", "timeout", "stalled", "ended_without_report"].includes(e.signal)).length, 0);
  const paused = h.core.view(a, { mode: "status", runId: run2 }).data.nodes.find((n) => n.id === "c1");
  assert.equal(paused.workMs < 120_000, true, `work time ${paused.workMs}`);
  assert.equal(paused.elapsedMs >= 3_600_000, true);
  await h.core.control(a, run2, "c1", "resume");
  await h.advance(300_000, 30_000);
  assert.equal(taskOf(h, run2, "c1").attemptState, "working", "the 600 s timeout counts only work time");
});

test("a MessageAbortedError without an abort mark is a person's ESC: user_interrupt, not errored", async () => {
  const h = createHarness();
  const { run2, c1 } = await tree(h);
  await h.fake.emit({ sid: c1, type: "error", name: "MessageAbortedError" });
  assert.equal(taskOf(h, run2, "c1").attemptState, "working");
  assert.equal(kinds(h, "signal").filter((e) => e.signal === "user_interrupt").length, 1);
});

test("pausing an orchestrator pauses its whole subtree, starts nothing new, and a resume brings it back", async () => {
  const h = createHarness();
  const { run1, run2, a, c1, c2 } = await tree(h);
  const pause = await h.core.control("root", run1, "a", "pause");
  assert.equal(pause.ok, true);
  assert.deepEqual([...aborted(h)].sort(), [a, c1, c2].sort(), "the orchestrator and both grandchildren");
  assert.equal(h.core.snapshot(run2).state, "paused_control");
  assert.equal(h.core.guard(c1, "read", {}).allow, false);
  // c1 cannot finish, so c3 (after c1) must not start; but even if it could, nothing new starts while paused.
  await h.advance(60_000, 5_000);
  assert.equal(h.fake.callsOf("createSession").length, 4, "no new sessions");
  const resume = await h.core.control("root", run1, "a", "resume");
  assert.equal(resume.ok, true);
  assert.equal(h.core.snapshot(run2).state, "running");
  for (const sid of [a, c1, c2]) {
    const prompt = h.fake.promptsTo(sid).at(-1);
    assert.match(prompt.text, /일시정지했다가 재개/, `${sid} got the fixed resume text`);
  }
  assert.equal(h.core.guard(c1, "read", {}).allow, true);
});

test("resume names the interrupted tool and delivers what was held while paused", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await h.fake.emit({ sid: c1, type: "tool", running: true, tool: "bash" });
  await h.core.control(a, run2, "c1", "pause");
  const note = await h.core.control(a, run2, "c1", "note", "use postgres");
  assert.equal(note.delivered, "held");
  const before = h.fake.promptsTo(c1).length;
  await h.core.control(a, run2, "c1", "resume");
  const prompts = h.fake.promptsTo(c1);
  assert.equal(prompts.length, before + 1, "one resume prompt carries everything");
  assert.match(prompts.at(-1).text, /bash/);
  assert.match(prompts.at(-1).text, /\[부모 지시 #\d+\] use postgres/);
});

test("pause errors: already_paused, not_paused, still_paused (counts only), and overlapping pauses", async () => {
  const h = createHarness();
  const { run1, run2, a, c1 } = await tree(h);
  assert.equal((await h.core.control(a, run2, "c2", "resume")).error, "not_paused");
  assert.equal((await h.core.control(a, run2, "c1", "pause")).ok, true);
  assert.equal((await h.core.control(a, run2, "c1", "pause")).error, "already_paused");
  assert.equal((await h.core.control("root", run1, "a", "pause")).ok, true, "the parent's pause adds its own entry");
  const still = await h.core.control(a, run2, "c1", "resume");
  assert.deepEqual([still.ok, still.error, still.remaining], [false, "still_paused", 1], "the upper entry stays");
  assert.equal(h.core.guard(c1, "read", {}).allow, false);
  assert.equal((await h.core.control("root", run1, "a", "resume")).ok, true);
  assert.equal(h.core.guard(c1, "read", {}).allow, true, "both entries are gone now");
});

test("a pause the parent set survives the owner's own resume: the owner can only remove its own entry", async () => {
  const h = createHarness();
  const { run1, run2, a, c1 } = await tree(h);
  await h.core.control("root", run1, "a", "pause");
  const still = await h.core.control(a, run2, "c1", "resume");
  assert.deepEqual([still.ok, still.error, still.remaining], [false, "still_paused", 1], "a never paused c1, so it removes nothing");
  assert.equal(h.core.guard(c1, "read", {}).allow, false);
});

test("a person's message or an omO continuation in a paused session starts a turn: it is aborted again (pause_leak)", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  h.clock.jump(5_000);
  const before = aborted(h).length;
  await h.fake.emit({ sid: c1, type: "user_message", messageID: "msg_human", text: "[TODO CONTINUATION] go on" });
  assert.equal(aborted(h).length, before + 1);
  assert.equal(kinds(h, "pause_leak").length, 1);
  assert.equal(kinds(h, "abort_requested").at(-1).reason, "pause_leak");
  assert.ok(h.fake.toasts().length >= 1);
});

test("paused marks survive a restart; the paused attempt is not interrupted and resume works", async () => {
  const first = createHarness();
  const { run2, a } = await tree(first);
  await first.core.control(a, run2, "c1", "pause");
  const second = createHarness();
  await second.core.recover(first.journal.loadAll());
  assert.equal(second.core.snapshot(run2).tasks.find((t) => t.id === "c1").attemptState, "working");
  assert.equal(second.core.snapshot(run2).tasks.find((t) => t.id === "c2").attemptState, "interrupted");
  assert.equal(second.core.guard(sidOf(second, run2, "c1"), "read", {}).allow, false);
  assert.equal((await second.core.control(a, run2, "c1", "resume")).ok, true);
});

test("a task that was paused before it started stays queued until resumed", async () => {
  const h = createHarness({ limits: { global_limit: 2 } });
  const run = await startRun(h, [T("a"), T("b"), T("c")]);
  assert.equal(taskOf(h, run, "c").state, "queued");
  await h.core.control("root", run, "c", "pause");
  await h.core.report(sidOf(h, run, "a"), { kind: "done", text: "ok" });
  await h.advance(10_000, 5_000);
  assert.equal(taskOf(h, run, "c").state, "queued");
  await h.core.control("root", run, "c", "resume");
  assert.equal(taskOf(h, run, "c").state, "active");
});

test("controls arriving together are handled cancel, stop, pause, resume (then arrival order)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const order = [];
  const tag = (name) => (r) => { order.push(name); return r; };
  await Promise.all([
    h.core.control("root", run, "a", "resume").then(tag("resume")),
    h.core.control("root", run, "a", "pause").then(tag("pause")),
    h.core.control("root", run, "a", "stop").then(tag("stop")),
    h.core.control("root", run, "b", "cancel").then(tag("cancel")),
  ]);
  assert.deepEqual(order, ["cancel", "stop", "pause", "resume"]);
});

// ---------------------------------------------------------------- stop and cancel

test("stop on a paused target ends it at once, without a handshake", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await h.core.control(a, run2, "c1", "pause");
  const result = await h.core.control(a, run2, "c1", "stop");
  assert.equal(result.ok, true);
  assert.equal(taskOf(h, run2, "c1").attemptState, "aborted");
  assert.equal(taskOf(h, run2, "c1").reason, "stop");
  assert.equal(kinds(h, "abort_requested").some((e) => e.reason === "stop" && e.sid === c1), true);
});

test("stopping an orchestrator stops its sub-run first; its own 60 s start when they ended; stop-ended is cancelled below, not frozen", async () => {
  const h = createHarness();
  const { run1, run2, a, c1, c2 } = await tree(h, { subTasks: [T("c1"), T("c2")] });
  await h.core.control("root", run1, "a", "stop");
  for (const sid of [c1, c2]) assert.match(h.fake.promptsTo(sid).at(-1).text, /Stop as soon as it is safe/, "the sub-tasks are told at once");
  // the sub-tasks finish after 20 s
  await h.advance(20_000, 5_000);
  await h.core.report(c1, { kind: "failed", text: "stopped" });
  await h.core.report(c2, { kind: "failed", text: "stopped" });
  await h.advance(30_000, 5_000);
  assert.equal(taskOf(h, run1, "a").attemptState, "working", "its own clock only just started");
  await h.advance(35_000, 5_000);
  assert.equal(taskOf(h, run1, "a").attemptState, "aborted");
  assert.equal(taskOf(h, run1, "a").reason, "stop");
  assert.notEqual(h.core.snapshot(run2).state, "frozen");
  assert.ok(aborted(h).includes(a));
});

test("stop waits at most 60 s for the sub-tasks, so the whole stop ends within about 120 s", async () => {
  const h = createHarness();
  const { run1, a } = await tree(h, { subTasks: [T("c1"), T("c2")] });
  await h.core.control("root", run1, "a", "stop");
  await h.advance(115_000, 5_000);
  assert.equal(taskOf(h, run1, "a").attemptState, "working");
  await h.advance(10_000, 5_000);
  assert.equal(taskOf(h, run1, "a").attemptState, "aborted");
  assert.ok(a);
});

test("cancel of one task ends it and its sub-runs; the other tasks go on; no target cancels the run", async () => {
  const h = createHarness();
  const { run1, run2, a, b } = await tree(h);
  const result = await h.core.control("root", run1, "a", "cancel");
  assert.equal(result.ok, true);
  assert.equal(taskOf(h, run1, "a").state, "cancelled");
  assert.equal(h.core.snapshot(run2).state, "cancelled");
  assert.equal(taskOf(h, run1, "b").attemptState, "working");
  assert.ok(aborted(h).includes(a));
  assert.equal(kinds(h, "abort_requested").some((e) => e.reason === "cancel"), true);
  assert.ok(b);
  assert.equal((await h.core.control("root", run1, undefined, "cancel")).ok, true);
  assert.equal(h.core.snapshot(run1).state, "cancelled");
});

// ---------------------------------------------------------------- budget

test("budget above the nearest cap is refused without numbers; below what is spent only blocks new starts", async () => {
  const h = createHarness();
  const { run1, run2, a, c1 } = await tree(h);
  assert.equal((await h.core.control("root", run1, "a", "budget", "", { amount: 1 })).ok, true);
  const above = await h.core.control(a, run2, "c1", "budget", "", { amount: 5 });
  assert.deepEqual([above.ok, above.error], [false, "budget_above_parent"]);
  assert.doesNotMatch(JSON.stringify(above), /\d/ , "no amounts in the refusal");
  await h.fake.emit({ sid: c1, type: "assistant", agent: "Parallel-Worker", costDelta: 0.9 });
  const lower = await h.core.control("root", run1, "a", "budget", "", { amount: 0.5 });
  assert.equal(lower.ok, true, "lowering below the spend is accepted");
  assert.equal(h.core.snapshot(run2).state, "paused_budget");
  assert.equal(taskOf(h, run2, "c1").attemptState, "working", "running attempts continue");
  assert.equal(aborted(h).length, 0);
  // raising it again lets the sub-run go on
  assert.equal((await h.core.control("root", run1, "a", "budget", "", { amount: 5 })).ok, true);
  assert.equal(h.core.snapshot(run2).state, "running");
});

test("budget_exceeded of a task cap goes to the cap's owner, and the paused sub-run's owner gets an info event", async () => {
  const h = createHarness();
  const { run1, run2, a, c1 } = await tree(h);
  await h.core.control("root", run1, "a", "budget", "", { amount: 1 });
  await h.fake.emit({ sid: c1, type: "assistant", agent: "Parallel-Worker", costDelta: 1.2 });
  const signals = kinds(h, "signal");
  assert.equal(signals.some((e) => e.signal === "budget_exceeded" && e.run === run1 && e.task === "a"), true);
  assert.equal(signals.some((e) => e.signal === "budget_parent" && e.run === run2 && e.cls === "info"), true);
  assert.ok(a);
});

// ---------------------------------------------------------------- how a parent message reaches a child

test("a child waiting in ps_wait is released at once with the parent's message", async () => {
  const h = createHarness();
  const { run1, a } = await tree(h);
  const waiting = h.core.wait(a, { timeoutMs: 600_000 });
  const sent = await h.core.control("root", run1, "a", "note", "new priority");
  assert.equal(sent.delivered, "ps_wait");
  const result = await waiting;
  assert.equal(result.reason, "parent_message");
  assert.match(result.events[0].note, /\[부모 지시 #\d+\] new priority/);
});

test("a child waiting in ps_ask: answer is the answer; redirect and stop end the wait with the instruction; note rides along", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  let asking = h.core.ask(a, { question: "which?" });
  assert.equal((await h.core.control("root", run, "a", "note", "fyi")).delivered, "queued");
  await h.core.control("root", run, "a", "answer", "left");
  const answered = await asking;
  assert.equal(answered.answer, "left");
  assert.equal(answered.pending.length, 1, "the note came with the answer");
  asking = h.core.ask(a, { question: "which again?" });
  await h.core.control("root", run, "a", "redirect", "do Y");
  const redirected = await asking;
  assert.equal(redirected.answer, null);
  assert.match(redirected.instruction.text, /\[부모 지시 #\d+\] do Y/);
});

test("an ask to a busy child goes in as noReply at once with the question label", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const sent = await h.core.control("root", run, "a", "ask", "how far are you?");
  assert.equal(sent.delivered, "noReply");
  const prompt = h.fake.promptsTo(a).at(-1);
  assert.equal(prompt.noReply, true);
  assert.match(prompt.text, /^\[부모 질문 #\d+\] how far are you\?$/);
});
