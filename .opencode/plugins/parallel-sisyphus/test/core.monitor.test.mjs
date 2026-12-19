// Supervisor core, theme: supervision from server facts - stalls, timeouts, idle judgment, errors,
// agent checks, permissions, cost and budget (design 5.7, 5.9, 5.12, 5.13).
// Time is the fake clock; runtime events are fed through fake.emit().
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf, peek, settle } from "./fake-runtime.mjs";

async function twoTasks(h, overrides = {}, tasks = [T("a"), T("b")]) {
  const runId = await startRun(h, tasks, overrides);
  return { runId, a: sidOf(h, runId, "a"), b: sidOf(h, runId, "b") };
}

const signalsOf = (events, name) => events.filter((e) => e.signal === name);

// ---------------------------------------------------------------- stall (5.7)

test("silence for stall_after becomes `stalled` and wakes the owner; activity makes it `recovered` and wakes nobody", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 900_000 });
  await h.advance(299_000);
  assert.equal(taskOf(h, runId, "a").stalled, false);
  await h.advance(2_000);
  const first = await waiting;
  assert.equal(first.reason, "event");
  assert.deepEqual(signalsOf(first.events, "stalled").map((e) => e.task), ["a"]);

  await h.fake.emit({ sid: a, type: "activity" });
  assert.equal(taskOf(h, runId, "a").stalled, false);
  const second = await peek(h); // b's stalled is still waiting for delivery
  assert.deepEqual(signalsOf(second.events, "stalled").map((e) => e.task), ["b"]);
  const recovered = signalsOf(second.events, "recovered");
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].wake, false, "recovered must never be a wake event");
});

test("a task that recovered can stall again", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.advance(301_000, 10_000);
  assert.equal(taskOf(h, runId, "a").stalled, true);
  await h.fake.emit({ sid: a, type: "tool", running: false });
  assert.equal(taskOf(h, runId, "a").stalled, false);
  await h.advance(301_000, 10_000);
  assert.equal(taskOf(h, runId, "a").stalled, true);
});

test("a long-running tool is not a stall until tool_running_max of the profile", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "tool", running: true });
  await h.advance(400_000, 10_000);
  assert.equal(taskOf(h, runId, "a").stalled, false);
  await h.advance(210_000, 10_000);
  assert.equal(taskOf(h, runId, "a").stalled, true);
});

test("a stalled signal is sent once, not every tick", async () => {
  const h = createHarness();
  await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.advance(400_000, 10_000);
  const first = await waiting;
  assert.equal(signalsOf(first.events, "stalled").length, 1, "the waiter got one");
  const batched = h.fake.promptsTo("root").map((p) => p.text).join("\n");
  assert.equal((batched.match(/ stalled/g) ?? []).length, 1, "the other one reached the owner once, in the batched prompt");
});

test("provider retries count as activity and never wake the owner", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 5000 });
  for (let i = 0; i < 3; i++) await h.fake.emit({ sid: a, type: "retry" });
  await h.advance(5000);
  const result = await waiting;
  assert.equal(result.reason, "timeout");
  assert.equal(signalsOf(result.events, "retrying").length, 1, "three identical info events are one entry");
  assert.equal(signalsOf(result.events, "retrying")[0].count, 3);
  assert.ok(result.events.every((e) => e.wake === false));
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
});

// ---------------------------------------------------------------- timeout (5.7)

test("timeout_s aborts the session and wakes the owner", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h, {}, [T("a", { timeout_s: 60 }), T("b")]);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.advance(61_000);
  const result = await waiting;
  assert.ok(signalsOf(result.events, "timeout").length === 1);
  assert.deepEqual(h.fake.aborted(), [a]);
  assert.equal(taskOf(h, runId, "a").attemptState, "aborted");
  assert.equal(taskOf(h, runId, "a").reason, "timeout");
  assert.equal(taskOf(h, runId, "a").state, "failed");
});

test("an abort that fails still ends the attempt", async () => {
  const h = createHarness();
  const { runId } = await twoTasks(h, {}, [T("a", { timeout_s: 60 }), T("b")]);
  h.fake.failNext("abort");
  await h.advance(61_000);
  assert.equal(taskOf(h, runId, "a").attemptState, "aborted");
});

// ---------------------------------------------------------------- idle judgment (5.7, G18)

test("idle without a report: a reminder after idle_grace, ended_without_report after report_grace", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(9_000);
  assert.equal(h.fake.promptsTo(a).length, 1, "no reminder yet");
  await h.advance(2_000);
  assert.match(h.fake.promptsTo(a).at(-1).text, /ps_report/);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(121_000, 5_000);
  assert.equal(taskOf(h, runId, "a").attemptState, "ended_without_report");
  const result = await peek(h);
  assert.equal(signalsOf(result.events, "ended_without_report").length, 1);
  assert.equal(taskOf(h, runId, "a").state, "failed");
});

test("a reminder is sent only once per attempt", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(30_000, 1000);
  const reminders = h.fake.promptsTo(a).length - 1;
  assert.equal(reminders, 1);
});

test("a child that never reacts to the reminder ends without report after report_grace", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(11_000);
  await h.advance(125_000, 5_000);
  assert.equal(taskOf(h, runId, "a").attemptState, "ended_without_report");
});

test("an omO continuation 2s after idle cancels the idle judgment (evidence G18)", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(2_000);
  await h.fake.emit({ sid: a, type: "user_message", source: "other" });
  await h.advance(60_000, 5_000);
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
  assert.equal(h.fake.promptsTo(a).length, 1, "no reminder was sent");
  const waiting = await peek(h);
  assert.equal(waiting.reason, "timeout");
});

test("after a cancelled judgment a later idle starts the judgment from scratch", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.fake.emit({ sid: a, type: "user_message", source: "other" });
  await h.advance(60_000, 5_000);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(11_000);
  assert.match(h.fake.promptsTo(a).at(-1).text, /ps_report/);
});

test("a continuation after a reminder wipes the reminder: the next idle gets a fresh reminder instead of an end", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(11_000);
  assert.equal(h.fake.promptsTo(a).length, 2, "first reminder");
  await h.fake.emit({ sid: a, type: "user_message", source: "other" });
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(60_000, 5_000);
  assert.equal(h.fake.promptsTo(a).length, 3, "second reminder, because the first judgment was cancelled");
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
});

test("a message typed by the user into the child cancels the judgment and is reported as information", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.fake.emit({ sid: a, type: "user_message", source: "user" });
  await h.advance(20_000, 5_000);
  assert.equal(h.fake.promptsTo(a).length, 1);
  const result = await peek(h);
  const typed = signalsOf(result.events, "user_message");
  assert.equal(typed.length, 1);
  assert.equal(typed[0].wake, false);
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
});

test("the supervisor's own message does not undo a reminder that was already sent", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(11_000);
  const ours = h.fake.promptsTo(a).at(-1).messageID; // the reminder the supervisor sent
  await h.fake.emit({ sid: a, type: "user_message", messageID: ours, text: "reminder" });
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(125_000, 5_000);
  assert.equal(taskOf(h, runId, "a").attemptState, "ended_without_report");
});

test("a child waiting for its parent after `blocked` is never reminded or ended", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "blocked", summary: "need a decision" });
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(400_000, 20_000);
  assert.equal(h.fake.promptsTo(a).length, 1);
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
  assert.equal(taskOf(h, runId, "a").awaiting, "blocked");
  assert.equal(taskOf(h, runId, "a").stalled, false);
});

test("events for an attempt that already ended are ignored", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "done", summary: "x" });
  const before = h.journal.all().length;
  for (const type of ["activity", "idle", "retry"]) await h.fake.emit({ sid: a, type });
  await h.fake.emit({ sid: a, type: "error", name: "APIError" });
  assert.equal(h.journal.all().length, before);
  assert.equal(taskOf(h, runId, "a").state, "done");
});

// ---------------------------------------------------------------- agent checks (5.12)

test("a wrong agent on the first assistant message aborts, fails the task and wakes the owner", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.fake.emit({ sid: a, type: "assistant", agent: "OpenCode-Builder", costDelta: 0 });
  const result = await waiting;
  assert.equal(signalsOf(result.events, "agent_mismatch").length, 1);
  assert.match(signalsOf(result.events, "agent_mismatch")[0].note, /Parallel-Worker.*OpenCode-Builder/);
  assert.deepEqual(h.fake.aborted(), [a]);
  assert.equal(taskOf(h, runId, "a").state, "failed");
  assert.equal(taskOf(h, runId, "a").reason, "agent_mismatch");
});

test("the right agent passes the check once; an event without an agent name is not a mismatch", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "assistant", costDelta: 0 });
  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0 });
  await h.fake.emit({ sid: a, type: "assistant", agent: "something-else-later", costDelta: 0 });
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
  assert.deepEqual(h.fake.aborted(), []);
});

test("the agent is still checked when the agent list could not be read", async () => {
  const h = createHarness();
  h.fake.failNext("listAgents");
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "assistant", agent: "Sisyphus", costDelta: 0 });
  assert.equal(taskOf(h, runId, "a").reason, "agent_mismatch");
});

test("'Agent not found' from the server is treated like an agent mismatch", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "error", name: "Agent not found" });
  assert.equal(taskOf(h, runId, "a").reason, "agent_mismatch");
  const result = await peek(h);
  assert.equal(signalsOf(result.events, "agent_mismatch").length, 1);
});

// ---------------------------------------------------------------- provider errors (5.7)

test("APIError: the supervisor resends after a delay, at most errored_retry_max times, then wakes", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const before = h.fake.promptsTo(a).length;
  for (let i = 0; i < 2; i++) {
    await h.fake.emit({ sid: a, type: "error", name: "APIError" });
    assert.equal(h.fake.promptsTo(a).length, before + i, "nothing is resent before the delay");
    await h.advance(31_000, 5_000);
    await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0 });
  }
  assert.equal(h.fake.promptsTo(a).length, before + 2);
  assert.match(h.fake.promptsTo(a).at(-1).text, /provider error/i);
  await h.fake.emit({ sid: a, type: "error", name: "APIError" });
  assert.equal(taskOf(h, runId, "a").attemptState, "errored");
  assert.equal(taskOf(h, runId, "a").reason, "APIError");
  const result = await peek(h);
  assert.equal(signalsOf(result.events, "errored_final").length, 1);
});

test("two APIErrors before the delay ends cause one resend", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  const before = h.fake.promptsTo(a).length;
  await h.fake.emit({ sid: a, type: "error", name: "APIError" });
  await h.fake.emit({ sid: a, type: "error", name: "APIError" });
  await h.advance(31_000, 5_000);
  assert.equal(h.fake.promptsTo(a).length, before + 1);
});

test("any other session error ends the attempt as errored at once and wakes the owner", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "error", name: "ContextOverflowError" });
  assert.equal(taskOf(h, runId, "a").attemptState, "errored");
  assert.equal(taskOf(h, runId, "a").reason, "ContextOverflowError");
  assert.equal(taskOf(h, runId, "a").state, "failed");
});

// ---------------------------------------------------------------- permissions (5.11)

test("a permission request wakes the owner and the child is not judged stalled while it waits", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const waiting = h.core.wait("root", { timeoutMs: 2_000_000 });
  await h.fake.emit({ sid: a, type: "permission_asked", requestId: "per_1", permission: "bash", pattern: "echo x" });
  const result = await waiting;
  const pending = signalsOf(result.events, "permission_pending");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].note, "echo x");
  assert.equal(taskOf(h, runId, "a").awaiting, "permission");
  await h.advance(1_000_000, 100_000);
  assert.equal(taskOf(h, runId, "a").stalled, false);
});

// ---------------------------------------------------------------- cost and budget (5.9, 5.13)

test("assistant cost deltas add up per task and per run", async () => {
  const h = createHarness();
  const { runId, a, b } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0.25 });
  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0.5 });
  await h.fake.emit({ sid: b, type: "assistant", agent: "Parallel-Worker", costDelta: 0.125, tokensDelta: 100 });
  assert.equal(taskOf(h, runId, "a").cost, 0.75);
  assert.equal(taskOf(h, runId, "b").cost, 0.125);
  assert.equal(h.core.snapshot(runId).cost, 0.875);
});

test("budget: warn at 80% (information), pause at 100% (wakes), queued tasks do not start, active ones continue", async () => {
  const h = createHarness({ limits: { global_limit: 2 } });
  const { runId, a, b } = await twoTasks(h, { budget: { max_cost_usd: 1 } }, [T("a"), T("b"), T("c")]);
  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0.8 });
  let seen = await peek(h);
  assert.equal(seen.reason, "timeout");
  const warn = signalsOf(seen.events, "budget_warn");
  assert.equal(warn.length, 1);
  assert.equal(warn[0].wake, false);

  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0.05 }); // still one warning only
  await h.fake.emit({ sid: b, type: "assistant", agent: "Parallel-Worker", costDelta: 0.3 });
  assert.equal(h.core.snapshot(runId).state, "paused_budget");
  seen = await peek(h);
  assert.equal(signalsOf(seen.events, "budget_exceeded").length, 1);
  assert.equal(signalsOf(seen.events, "budget_warn").length, 0);

  await h.core.report(a, { kind: "done", summary: "x" });
  assert.equal(taskOf(h, runId, "c").state, "queued");
  assert.equal(taskOf(h, runId, "b").attemptState, "working");
  assert.equal(h.fake.sessions.length, 2);
});

test("a run without a budget never pauses", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 1000 });
  assert.equal(h.core.snapshot(runId).state, "running");
});

// ---------------------------------------------------------------- the stall clock after waiting

test("a report counts as a sign of life for the stall clock", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.advance(250_000, 10_000);
  await h.core.report(a, { kind: "progress", summary: "still here" });
  await h.advance(100_000, 10_000);
  assert.equal(taskOf(h, runId, "a").stalled, false);
});

test("after the parent answered, the stall clock starts again instead of firing at once", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  const asking = h.core.ask(a, { question: "q?" });
  await h.advance(800_000, 100_000);
  await h.core.control("root", runId, "a", "answer", "A");
  await asking;
  await h.advance(10_000, 1_000);
  assert.equal(taskOf(h, runId, "a").stalled, false);
  await h.advance(300_000, 10_000);
  assert.equal(taskOf(h, runId, "a").stalled, true, "and it still works as a stall detector afterwards");
});

// ---------------------------------------------------------------- ticks

test("ticks that pile up behind a slow command share one run instead of queueing up", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", { objective: "x", max_concurrent: 5, tasks: [T("a"), T("b")] });
  const gate = h.fake.hold("createSession");
  const starting = h.core.start("root", planned.planId);
  await settle();
  const ticks = Array.from({ length: 20 }, () => h.core.tick());
  assert.equal(new Set(ticks).size, 1);
  gate.release();
  await Promise.all([starting, ...ticks]);
  const next = h.core.tick();
  assert.notEqual(next, ticks[0], "a tick after the previous one started is a new one");
  await next;
});

test("the stalled note says why: a tool ran too long, or nothing happened for N seconds", async () => {
  const h = createHarness({ limits: { tool_running_max: { read: 15_000, write: 15_000, verify: 1_200_000, orchestrate: 900_000 } } });
  const { runId, a, b } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "tool", running: true });
  await h.advance(16_000);
  let notes = signalsOf((await peek(h)).events, "stalled").map((e) => e.note);
  assert.ok(notes.some((n) => /tool/i.test(n) && /15/.test(n)), `tool-running reason expected, got ${JSON.stringify(notes)}`);
  await h.advance(300_000);
  notes = signalsOf((await peek(h)).events, "stalled").map((e) => e.note);
  assert.ok(notes.some((n) => /300/.test(n) && !/tool/i.test(n)), `silence reason expected, got ${JSON.stringify(notes)}`);
  assert.ok(runId && b);
});

test("a trailing activity event right after idle (late message/part update) does not cancel the idle judgment", async () => {
  // Found in E2E s2: a verifier finished without ps_report; seq idle, then +0.2s `activity`; the reminder never came.
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(200, 200);
  await h.fake.emit({ sid: a, type: "activity" }); // trailing update of the finished message
  await h.advance(10_000, 1000);
  assert.match(h.fake.promptsTo(a).at(-1).text, /ps_report/, "reminder after idle_grace");
  await h.advance(130_000, 5_000);
  assert.equal(taskOf(h, runId, "a").attemptState, "ended_without_report");
});

test("the child going busy again (a new turn) cancels the idle judgment", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(5_000, 1000);
  await h.fake.emit({ sid: a, type: "busy" });
  await h.advance(60_000, 5_000);
  assert.equal(h.fake.promptsTo(a).length, 1, "no reminder: only the original task prompt");
});

test("a repeated idle does not restart the idle clock", async () => {
  const h = createHarness();
  const { a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(8_000, 1000);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(3_000, 1000);
  assert.match(h.fake.promptsTo(a).at(-1).text, /ps_report/, "reminder 10s after the FIRST idle");
});

test("cost of the last assistant message still counts after the child reported done (it arrives after ps_report)", async () => {
  // Found in E2E s1 round 2: the journal had one attempt.cost per attempt but children had two assistant messages.
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0.007 });
  await h.core.report(a, { kind: "done", summary: "ok" });
  assert.equal(taskOf(h, runId, "a").attemptState, "reported_done");
  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0.001, tokensDelta: { total: 500 } });
  assert.ok(Math.abs(h.core.snapshot(runId).cost - 0.008) < 1e-9, `run cost ${h.core.snapshot(runId).cost}`);
  assert.ok(Math.abs(taskOf(h, runId, "a").cost - 0.008) < 1e-9);
});

test("late cost does not wake anyone and does not revive an ended attempt", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.core.report(a, { kind: "done", summary: "ok" });
  await h.fake.emit({ sid: a, type: "assistant", agent: "Parallel-Worker", costDelta: 0.002 });
  assert.equal(taskOf(h, runId, "a").attemptState, "reported_done");
  assert.equal(taskOf(h, runId, "a").state, "done");
});

test("the supervisor's own message (noReply note, reminder) is not a sign of life: a stalled child stays stalled", async () => {
  // Found in E2E s3 round 2: each delivered note produced a false `recovered`, then a new `stalled` 30s later.
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.advance(301_000, 10_000);
  assert.equal(taskOf(h, runId, "a").stalled, true);
  await h.core.control("root", runId, "a", "redirect", "go on");
  const ours = h.fake.promptsTo(a).at(-1).messageID;
  await h.fake.emit({ sid: a, type: "user_message", messageID: ours, text: "go on" });
  assert.equal(taskOf(h, runId, "a").stalled, true, "still stalled");
  const events = (await peek(h)).events;
  assert.equal(signalsOf(events, "recovered").length, 0);
  await h.fake.emit({ sid: a, type: "tool", running: true }); // real sign of life
  assert.equal(taskOf(h, runId, "a").stalled, false);
});

test("while a tool is still running, a plain activity event does not clear its stall, so the stall is raised once (E2E s3 round 4)", async () => {
  const h = createHarness({ limits: { tool_running_max: { read: 15_000, write: 15_000, verify: 1_200_000, orchestrate: 900_000 } } });
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "tool", running: true });
  await h.advance(16_000, 1000);
  assert.equal(taskOf(h, runId, "a").stalled, true);
  await h.fake.emit({ sid: a, type: "activity" }); // metadata update of the running tool part
  assert.equal(taskOf(h, runId, "a").stalled, true, "still stalled: the tool has not finished");
  await h.advance(10_000, 1000); // next ticks must not raise it again
  let events = (await peek(h)).events;
  assert.equal(signalsOf(events, "stalled").filter((e) => e.task === "a").length, 1, "stalled exactly once");
  assert.equal(signalsOf(events, "recovered").filter((e) => e.task === "a").length, 0, "not recovered yet");
  await h.fake.emit({ sid: a, type: "tool", running: false }); // the tool ended: real recovery
  assert.equal(taskOf(h, runId, "a").stalled, false);
  events = (await peek(h)).events;
  assert.equal(signalsOf(events, "recovered").filter((e) => e.task === "a").length, 1);
});

test("no idle reminder (and no ended_without_report clock) while a provider-error resend is pending (E2E s1 round 5)", async () => {
  const h = createHarness();
  const { runId, a } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "error", name: "APIError" }); // resend is scheduled for +30s
  await h.fake.emit({ sid: a, type: "idle" }); // the session goes idle after the failed turn
  await h.advance(20_000, 1000); // idle_grace (10s) passes while the resend is still pending
  const before = h.fake.promptsTo(a).length;
  assert.equal(before, 1, "only the original task prompt so far: no reminder to a failing provider");
  await h.advance(15_000, 1000); // the resend fires at +30s
  const texts = h.fake.promptsTo(a).map((p) => p.text);
  assert.equal(texts.length, 2);
  assert.match(texts[1], /provider error/, "the second prompt is the resend, not a reminder");
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
});
