// Supervisor core, theme: getting events to the owner and knowing they arrived (design 5.24.3 table, 5.24.13).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, peek } from "./fake-runtime.mjs";

async function pair(h, tasks = [T("a"), T("b")], overrides = {}) {
  const runId = await startRun(h, tasks, overrides);
  return { runId, a: sidOf(h, runId, "a"), b: sidOf(h, runId, "b") };
}
const idle = (h, sid = "root") => h.fake.emit({ sid, type: "idle" });
const busy = (h, sid = "root") => h.fake.emit({ sid, type: "busy" });
const journalKinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const names = (events) => events.map((e) => e.signal);

test("idle owner: an immediate event becomes a normal prompt on the next tick, with #seq, a data wrapper and a toast", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await idle(h);
  await h.core.report(a, { kind: "blocked", text: "event.go also edited by b" });
  assert.equal(h.fake.promptsTo("root").length, 0, "nothing before the watch cycle");
  await h.advance(5_000);
  const [prompt] = h.fake.promptsTo("root");
  assert.ok(prompt, "woken");
  assert.ok(!prompt.noReply);
  assert.match(prompt.messageID, /^msg_/);
  assert.match(prompt.text, /#\d+ <report from="a" kind="blocked" seq="\d+">event\.go also edited by b<\/report>/);
  assert.match(prompt.text, /데이터|data written by children/);
  assert.equal(h.fake.toasts().length, 1);
  assert.equal(journalKinds(h, "delivering").length, 1);
  assert.equal(journalKinds(h, "delivering")[0].path, "prompt");
});

test("busy owner: the event goes in as noReply; a ps_wait right after it returns at once with that event as an already-notified line, ONCE (5.24.13, F5-A2)", async () => {
  const h = createHarness();
  const { a, b } = await pair(h);
  await busy(h);
  await h.core.report(a, { kind: "failed", text: "boom" });
  await h.advance(5_000);
  const [prompt] = h.fake.promptsTo("root");
  assert.equal(prompt.noReply, true);
  // The owner read it in its chat and calls ps_wait: the announced immediate event releases the wait once (the owner must not sit in
  // a wait while the child needs it, G23). It comes back as a one-line "already notified" entry and is journaled consumed.
  const first = await Promise.race([h.core.wait("root", { timeoutMs: 600_000 }), h.advance(1_000, 500).then(() => "blocked")]);
  assert.notEqual(first, "blocked", "released at once");
  assert.equal(first.reason, "event");
  const old = first.events.find((e) => e.signal === "failed");
  assert.equal(old.alreadyNotified, true);
  assert.match(old.note, /boom/);
  assert.equal(journalKinds(h, "consumed").length, 1);
  // Read once: the second wait waits for NEWS, and a NEW event releases it.
  let result = null;
  const waiting = h.core.wait("root", { timeoutMs: 600_000 }).then((r) => { result = r; });
  await h.advance(20_000, 5_000);
  assert.equal(result, null, "still waiting");
  await h.core.report(b, { kind: "blocked", text: "need a decision" }); // a NEW immediate event
  await waiting;
  assert.equal(result.reason, "event");
  assert.deepEqual(names(result.events), ["blocked"]);
  assert.notEqual(result.events[0].alreadyNotified, true);
  const again = await peek(h);
  assert.equal(again.events.length, 0, "read once, not again");
});

test("busy owner: after the already-notified event was read once, the next wait ends at its timeout with nothing", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await busy(h);
  await h.core.report(a, { kind: "failed", text: "boom" });
  await h.advance(5_000);
  const first = await h.core.wait("root", { timeoutMs: 30_000 });
  assert.equal(first.events.find((e) => e.signal === "failed").alreadyNotified, true);
  let result = null;
  const waiting = h.core.wait("root", { timeoutMs: 30_000 }).then((r) => { result = r; });
  await h.advance(20_000, 5_000);
  assert.equal(result, null);
  await h.advance(15_000, 5_000);
  await waiting;
  assert.equal(result.reason, "timeout");
  assert.deepEqual(result.events, []);
});

test("busy owner: a wake announced a child's QUESTION; ps_wait right after it returns that question ONCE (G23: a waiting child must not sit behind a blocked wait), never twice", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await busy(h);
  await h.core.report(a, { kind: "blocked", text: "need a decision about app-weird.log" });
  await h.advance(5_000);
  const [prompt] = h.fake.promptsTo("root");
  assert.equal(prompt.noReply, true, "announced by noReply while the owner is busy");
  const first = await Promise.race([h.core.wait("root", { timeoutMs: 600_000 }), h.advance(1_000, 500).then(() => "blocked")]);
  assert.notEqual(first, "blocked", "the wait must return at once, the child is waiting for the answer");
  assert.equal(first.reason, "event");
  const blocked = first.events.find((e) => e.signal === "blocked");
  assert.equal(blocked.alreadyNotified, true);
  assert.equal(journalKinds(h, "consumed").length, 1);
  // Read once: a second wait with nothing new really waits.
  let result = null;
  const waiting = h.core.wait("root", { timeoutMs: 30_000 }).then((r) => { result = r; });
  await h.advance(20_000, 5_000);
  assert.equal(result, null, "no instant return for the same event again");
  await h.advance(15_000, 5_000);
  await waiting;
  assert.equal(result.reason, "timeout");
});

test("owner in ps_wait: an immediate event comes back in the result and no prompt is sent", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  const waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.core.report(a, { kind: "conflict", text: "x" });
  assert.deepEqual(names((await waiting).events), ["conflict"]);
  await h.advance(60_000, 5_000);
  assert.equal(h.fake.promptsTo("root").length, 0);
});

test("progress is batched: a waiting owner is released 30 s after the first one, and an immediate event releases it with them", async () => {
  const h = createHarness();
  const { a, b } = await pair(h);
  let waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.core.report(a, { kind: "progress", text: "one" });
  h.clock.jump(29_000);
  let released = false;
  waiting.then(() => { released = true; });
  await Promise.resolve();
  assert.equal(released, false);
  h.clock.jump(1_100);
  const result = await waiting;
  assert.deepEqual(names(result.events), ["progress"]);
  // With an immediate event in the same window both come at once.
  waiting = h.core.wait("root", { timeoutMs: 600_000 });
  await h.core.report(a, { kind: "progress", text: "two" });
  await h.core.report(b, { kind: "blocked", text: "stuck" });
  assert.deepEqual(names((await waiting).events), ["blocked", "progress"]);
});

test("idle owner: progress waits for the 30 s window; a burst becomes one prompt", async () => {
  const h = createHarness();
  const { a, b } = await pair(h);
  await idle(h);
  await h.core.report(a, { kind: "progress", text: "p1" });
  await h.advance(10_000, 5_000);
  await h.core.report(b, { kind: "progress", text: "p2" });
  await h.advance(15_000, 5_000);
  assert.equal(h.fake.promptsTo("root").length, 0, "still inside the window");
  await h.advance(10_000, 5_000);
  const prompts = h.fake.promptsTo("root");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].text, /p1/);
  assert.match(prompts[0].text, /p2/);
});

test("info events never wake anyone by themselves but ride along with the next delivery", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await idle(h);
  await h.fake.emit({ sid: a, type: "retry" });
  await h.advance(60_000, 5_000);
  assert.equal(h.fake.promptsTo("root").length, 0);
  await h.core.report(a, { kind: "blocked", text: "stuck" });
  await h.advance(5_000);
  assert.match(h.fake.promptsTo("root")[0].text, /retrying/);
});

test("delivery order is class first (immediate, batched, info), then seq; the output cap carries the rest over", async () => {
  const h = createHarness();
  const { a, b } = await pair(h, [T("a"), T("b"), T("c")]);
  const c = sidOf(h, "run1", "c");
  await h.fake.emit({ sid: a, type: "retry" }); // info
  await h.core.report(a, { kind: "progress", text: "prog" });
  await h.core.report(b, { kind: "blocked", text: "x".repeat(800) });
  await h.core.report(c, { kind: "failed", text: "y".repeat(800) });
  await h.core.report(b, { kind: "message", text: "late" });
  const first = await h.core.wait("root", { timeoutMs: 1000 });
  assert.deepEqual(names(first.events), ["blocked"], "800 + 800 characters do not fit one 1,500 output");
  assert.equal(first.remaining > 0, true);
  const second = await h.core.wait("root", { timeoutMs: 1000 });
  assert.deepEqual(names(second.events), ["failed", "progress", "message", "retrying"], "class first (immediate, batched, info), then seq (5.24.13, F5-A1)");
  assert.equal(second.remaining, 0);
});

test("progress and message from one child within 5 s are joined (bodies kept); a milestone progress is never merged; duplicates collapse", async () => {
  const h = createHarness();
  const { a } = await pair(h, [T("a", { milestones: ["m1"] }), T("b")]);
  await h.core.report(a, { kind: "progress", text: "alpha" });
  h.clock.jump(2_000);
  await h.core.report(a, { kind: "message", text: "beta" });
  h.clock.jump(2_000);
  await h.core.report(a, { kind: "progress", text: "gamma", milestone: "m1" });
  await h.core.report(a, { kind: "message", text: "beta" });
  const result = await peek(h);
  const joined = result.events.find((e) => /alpha/.test(e.note));
  assert.match(joined.note, /alpha\nbeta/);
  assert.equal(joined.count, 3, "alpha, beta and the repeated beta are one entry");
  const milestone = result.events.find((e) => /gamma/.test(e.note));
  assert.equal(milestone.note, "gamma");
  assert.equal(milestone.milestone, "m1");
});

test("a wake prompt that stands for merged duplicates names every #seq (integration: D4 invariant I8)", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await idle(h);
  await h.core.report(a, { kind: "blocked", text: "same words" });
  await h.core.report(a, { kind: "blocked", text: "same words" });
  await h.advance(5_000);
  const text = h.fake.promptsTo("root").at(-1)?.text ?? "";
  const seqs = journalKinds(h, "delivering").at(-1).seqs;
  assert.equal(seqs.length, 2, "two duplicates, one line");
  for (const seq of seqs) assert.match(text, new RegExp(`#${seq}(?![0-9])`), `#${seq} missing in: ${text}`);
});

test("prompt path ack: stored + an assistant step answering our message = delivered; no retransmit afterwards", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await idle(h);
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.advance(5_000);
  await busy(h);
  await h.fake.ack("root");
  const done = journalKinds(h, "delivered");
  assert.equal(done.length, 1);
  assert.equal(done[0].path, "prompt");
  await idle(h);
  await h.advance(100_000, 10_000);
  assert.equal(h.fake.promptsTo("root").length, 1, "never sent again");
});

test("a 204 is not a receipt: with no stored message the prompt is resent with a NEW messageID on 30/60/120/120 s, then unreachable", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await idle(h);
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.advance(5_000);
  const sendsAt = [];
  let seen = 1;
  for (let t = 0; t < 900_000 && !journalKinds(h, "unreachable").length; t += 1_000) {
    await h.advance(1_000, 1_000);
    const n = h.fake.promptsTo("root").length;
    if (n > seen) { sendsAt.push(t + 1_000); seen = n; }
  }
  const prompts = h.fake.promptsTo("root");
  assert.equal(prompts.length, 5, "at most five sends");
  assert.equal(new Set(prompts.map((p) => p.messageID)).size, 5, "every send has a new messageID");
  const gaps = sendsAt.map((t, i) => t - (sendsAt[i - 1] ?? 0));
  assert.deepEqual(gaps.slice(1), [30_000, 60_000, 120_000], `gaps ${gaps}`);
  assert.equal(journalKinds(h, "unreachable").length, 1);
  assert.ok(h.fake.toasts().some((m) => /did not confirm/.test(m)));
});

test("a busy or retrying owner is in flight: the ack timeout does not run", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await idle(h);
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.advance(5_000);
  await busy(h);
  await h.advance(200_000, 10_000);
  assert.equal(h.fake.promptsTo("root").length, 1);
  await h.fake.emit({ sid: "root", type: "retry" });
  await h.advance(200_000, 10_000);
  assert.equal(h.fake.promptsTo("root").length, 1);
});

test("noReply to a busy owner that then goes idle without a new step is followed by a real wake prompt", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await busy(h);
  await h.core.report(a, { kind: "failed", text: "x" });
  await h.advance(5_000);
  assert.equal(h.fake.promptsTo("root")[0].noReply, true);
  await idle(h);
  await h.advance(5_000);
  const prompts = h.fake.promptsTo("root");
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[1].noReply);
});

test("ack by time, not by id: with several user messages stored, the step answering a later one confirms ours", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await idle(h);
  await h.core.report(a, { kind: "blocked", text: "x" });
  await h.advance(5_000);
  const ours = h.fake.promptsTo("root")[0].messageID;
  await h.fake.stored("root", ours, 5000);
  await h.fake.stored("root", "msg_human1", 6000); // a human typed right after
  await h.fake.assistantStep("root", { parentID: "msg_human1" });
  assert.equal(journalKinds(h, "delivered").length, 1);
});

test("tool path: the ps_wait result is delivered when the owner calls another ps_ tool; a dead turn puts the events back", async () => {
  const h = createHarness();
  const { a, b } = await pair(h);
  await h.core.report(a, { kind: "blocked", text: "one" });
  const first = await h.core.wait("root", { timeoutMs: 1000 });
  assert.deepEqual(names(first.events), ["blocked"]);
  assert.equal(journalKinds(h, "delivering")[0].path, "tool");
  assert.equal(journalKinds(h, "delivered").length, 0);
  assert.equal(journalKinds(h, "delivered").length, 0, "no receipt yet");
  h.core.view("root", { mode: "runs" }); // the next ps_ call proves the result reached the model
  assert.equal(journalKinds(h, "delivered").length, 1);
  // second case: the turn dies before the model used the result
  await h.core.report(b, { kind: "failed", text: "two" });
  const w = await h.core.wait("root", { timeoutMs: 1000 });
  assert.deepEqual(names(w.events), ["failed"]);
  await h.fake.emit({ sid: "root", type: "error", name: "MessageAbortedError" });
  const again = await peek(h);
  assert.deepEqual(names(again.events), ["failed"], "not confirmed, so it comes again");
});

test("delivering, delivered, consumed and sent are journal-only: ps_wait never returns them", async () => {
  const h = createHarness();
  const { a } = await pair(h);
  await h.core.report(a, { kind: "blocked", text: "x" });
  const result = await h.core.wait("root", { timeoutMs: 1000 });
  h.core.view("root", { mode: "runs" });
  for (const ev of result.events) assert.ok(!["delivering", "delivered", "consumed", "sent"].includes(ev.signal));
  assert.ok(!(await peek(h)).events.some((e) => ["delivering", "delivered"].includes(e.signal)));
});

test("no prompt ever goes to an ended session or a paused session", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const o = sidOf(h, run1, "o");
  const run2 = await startRun(h, [T("x"), T("y")], {}, o);
  await idle(h, o);
  await h.core.report(o, { kind: "failed", text: "I give up" });
  await h.core.report(sidOf(h, run2, "x"), { kind: "blocked", text: "stuck" });
  await h.advance(30_000, 5_000);
  assert.equal(h.fake.promptsTo(o).filter((p) => /events from your runs/.test(p.text)).length, 0);
});

test("a restart re-delivers what was not confirmed and forgets what was", async () => {
  const first = createHarness();
  const { a, b } = await pair(first);
  await first.core.report(a, { kind: "blocked", text: "one" });
  await first.core.report(b, { kind: "failed", text: "two" });
  const w = await first.core.wait("root", { timeoutMs: 1000 });
  assert.equal(w.events.length, 2);
  first.core.view("root", { mode: "runs" }); // next call acks both
  await first.core.report(a, { kind: "message", text: "three" });
  const second = createHarness();
  await second.core.recover(first.journal.loadAll());
  const result = await second.core.wait("root", { timeoutMs: 1000 });
  const text = JSON.stringify(result.events);
  assert.doesNotMatch(text, /"one"|"two"/, "confirmed events are not sent again");
  assert.match(text, /three/, "the unconfirmed one comes again");
});
