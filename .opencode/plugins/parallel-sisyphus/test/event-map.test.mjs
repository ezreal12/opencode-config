import { test } from "node:test";
import assert from "node:assert/strict";
import { createEventMap } from "../event-map.mjs";
import * as F from "./fixtures/real-events.mjs";
import { loadRecorded } from "./fixtures/recorded.mjs";

// The event map is the seam between raw OpenCode server events and the core: tests feed raw events (shapes from
// the gate recordings) and look at the normalized events (CONTRACT-v2 section 3) that reach onEvent.

function setup({ relevant, clock, activityThrottleMs, onSession } = {}) {
  const events = [];
  const map = createEventMap({
    onEvent: (ev) => events.push(ev),
    ...(relevant ? { isRelevant: (sid) => relevant.includes(sid) } : {}),
    clock,
    activityThrottleMs,
    onSession,
  });
  const feed = (...raws) => raws.forEach((r) => map.handle(r));
  return { events, feed, map };
}

const types = (events) => events.map((e) => e.type);
const ofType = (events, t) => events.filter((e) => e.type === t);

// ---- filtering ----

test("by default events of every session are forwarded (the core decides who is its business)", () => {
  const { events, feed } = setup();
  feed(F.statusBusy(F.NOT_PS), F.sessionIdle(F.NOT_PS));
  assert.deepEqual(events, [
    { sid: F.NOT_PS, type: "busy" },
    { sid: F.NOT_PS, type: "idle" },
  ]);
});

test("isRelevant limits forwarding; the legacy option name isPsSession still works", () => {
  const a = setup({ relevant: [F.CHILD] });
  a.feed(F.statusBusy(F.NOT_PS), F.errorApi(F.NOT_PS), F.permissionAsked(F.NOT_PS), F.assistantUpdated({ sid: F.NOT_PS }), F.userMessageUpdated(F.NOT_PS, "m9"), F.textPart(F.NOT_PS, "m9", "x"));
  assert.deepEqual(a.events, []);
  const events = [];
  const map = createEventMap({ onEvent: (e) => events.push(e), isPsSession: (s) => s === F.CHILD });
  map.handle(F.statusBusy(F.NOT_PS));
  map.handle(F.statusBusy(F.CHILD));
  assert.deepEqual(events, [{ sid: F.CHILD, type: "busy" }]);
});

test("unrelated server events and malformed input produce nothing and never throw", () => {
  const { events, feed, map } = setup();
  feed(F.sessionDiff(), { type: "server.heartbeat", properties: {} }, { type: "tui.toast.show", properties: { title: "x" } });
  assert.doesNotThrow(() => {
    map.handle(undefined);
    map.handle(null);
    map.handle({});
    map.handle({ type: "message.updated" });
    map.handle({ type: "message.part.updated", properties: {} });
    map.handle({ type: "session.error", properties: {} });
    map.handle({ type: "session.updated", properties: {} });
    map.handle({ type: "session.deleted", properties: { info: null } });
  });
  assert.deepEqual(events, []);
});

test("the plugin hook wrapper { event } is accepted", () => {
  const { events, feed } = setup();
  feed({ event: F.sessionIdle() });
  assert.deepEqual(events, [{ sid: F.CHILD, type: "idle" }]);
});

// ---- status / idle / retry ----

test("session.status busy is busy, retry is retry, idle is idle", () => {
  const { events, feed } = setup();
  feed(F.statusBusy(), F.statusRetry());
  assert.deepEqual(events, [
    { sid: F.CHILD, type: "busy" },
    { sid: F.CHILD, type: "retry" },
  ]);
});

test("the session.status idle + session.idle pair yields a single idle", () => {
  const { events, feed } = setup();
  feed(F.statusIdle(), F.sessionIdle());
  assert.deepEqual(events, [{ sid: F.CHILD, type: "idle" }]);
});

test("session.idle alone, and a later idle after new work, are both reported", () => {
  const { events, feed } = setup();
  feed(F.sessionIdle(), F.statusBusy(), F.sessionIdle());
  assert.deepEqual(types(events), ["idle", "busy", "idle"]);
});

test("the abort sequence from the recording: error, idle pair, late tool end, late assistant, second idle pair", () => {
  const { events, feed } = setup();
  feed(
    F.toolPart({ sid: F.OTHER, id: "prt_w", tool: "spike_wait", status: "running" }),
    F.errorAborted(F.OTHER),
    F.statusIdle(F.OTHER),
    F.sessionIdle(F.OTHER),
    F.toolPart({ sid: F.OTHER, id: "prt_w", tool: "spike_wait", status: "completed" }),
    F.assistantUpdated({ sid: F.OTHER, mid: "msg_abort", cost: 0, done: true, error: { name: "MessageAbortedError" } }),
    F.statusIdle(F.OTHER),
    F.sessionIdle(F.OTHER),
  );
  assert.deepEqual(
    events.filter((e) => e.type !== "message_stored").map((e) => [e.type, e.running ?? e.name]),
    [
      ["tool", true],
      ["error", "MessageAbortedError"],
      ["idle", undefined],
      ["tool", false],
      ["assistant", undefined],
      ["idle", undefined],
    ],
  );
});

test("G19 recording (run1, one session): the real event order maps to busy, tool, error(MessageAbortedError), idle and a second idle after the late updates", () => {
  const { events, feed } = setup();
  feed(...loadRecorded("g19-abort-run1.session.jsonl"));
  const core = events.filter((e) => ["busy", "error", "idle", "tool"].includes(e.type));
  assert.deepEqual(
    core.map((e) => [e.type, e.name ?? e.running]),
    [
      ["busy", undefined],
      ["busy", undefined],
      ["tool", true],
      ["error", "MessageAbortedError"],
      ["idle", undefined],
      ["tool", false],
      ["idle", undefined],
    ],
  );
  const ids = ofType(events, "message_stored").map((e) => [e.role, e.messageID]);
  assert.deepEqual(ids, [
    ["user", "msg_1b5c3f0640019yH6chhKfwrDGj"],
    ["assistant", "msg_1b5c3f4b3001tG5Fb8L9mBRFrP"],
  ]);
});

// ---- assistant messages ----

test("assistant message carries id, parent user message, agent, model and the first cost as delta", () => {
  const { events, feed } = setup();
  feed(F.assistantUpdated({ parentID: "msg_user_1" }));
  const ev = ofType(events, "assistant")[0];
  assert.equal(ev.sid, F.CHILD);
  assert.equal(ev.messageID, "msg_1ad4a71f5001MxP7KG4fWSbhLj");
  assert.equal(ev.parentID, "msg_user_1");
  assert.equal(ev.agent, "OpenCode-Builder");
  assert.equal(ev.costDelta, 0.017187444);
  assert.deepEqual(ev.tokensDelta, { input: 112914, output: 128, reasoning: 279, cacheRead: 2048, cacheWrite: 0, total: 115369 });
  assert.deepEqual(ev.model, { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" });
});

test("an assistant message without a recorded parent reports parentID null", () => {
  const { events, feed } = setup();
  feed(F.assistantUpdated());
  assert.equal(ofType(events, "assistant")[0].parentID, null);
});

test("the first assistant update also yields message_stored(role assistant, parentID, t = time.created), later updates do not", () => {
  const { events, feed } = setup();
  feed(F.assistantUpdated({ parentID: "msg_u", cost: 0, tokens: null }), F.assistantUpdated({ parentID: "msg_u", cost: 0.01 }), F.assistantUpdated({ parentID: "msg_u", done: true }));
  assert.deepEqual(ofType(events, "message_stored"), [
    { sid: F.CHILD, type: "message_stored", messageID: "msg_1ad4a71f5001MxP7KG4fWSbhLj", role: "assistant", parentID: "msg_u", t: 1793908713100 },
  ]);
  assert.equal(ofType(events, "assistant").length, 3);
});

test("repeated updates of the same message only report what grew", () => {
  const { events, feed } = setup();
  feed(
    F.assistantUpdated({ cost: 0, tokens: null }),
    F.assistantUpdated({ cost: 0.01 }),
    F.assistantUpdated({ cost: 0.017187444, done: true }),
    F.assistantUpdated({ cost: 0.017187444, done: true }),
  );
  const a = ofType(events, "assistant");
  const deltas = a.map((e) => e.costDelta);
  assert.equal(deltas[0], 0);
  assert.ok(Math.abs(deltas[1] - 0.01) < 1e-12);
  assert.ok(Math.abs(deltas[2] - 0.007187444) < 1e-12);
  assert.equal(deltas[3], 0);
  assert.equal(a[0].tokensDelta, undefined, "no tokens recorded yet");
  assert.equal(a[3].tokensDelta.input, 0);
});

test("a cost that goes down never yields a negative delta, and messages are tracked independently", () => {
  const { events, feed } = setup();
  feed(F.assistantUpdated({ mid: "msg_a", cost: 0.5 }), F.assistantUpdated({ mid: "msg_a", cost: 0.4 }), F.assistantUpdated({ mid: "msg_b", cost: 0.25 }));
  assert.deepEqual(ofType(events, "assistant").map((e) => e.costDelta), [0.5, 0, 0.25]);
});

test("a null cost counts as zero and the agent falls back to mode", () => {
  const { events, feed } = setup();
  const raw = F.assistantUpdated({ cost: null });
  delete raw.properties.info.agent;
  raw.properties.info.mode = "general";
  feed(raw);
  const ev = ofType(events, "assistant")[0];
  assert.equal(ev.costDelta, 0);
  assert.equal(ev.agent, "general");
});

// ---- tool parts ----

test("tool part: pending is activity, running starts, repeated running is activity, completed ends", () => {
  const { events, feed } = setup();
  feed(
    F.toolPart({ status: "pending" }),
    F.toolPart({ status: "running" }),
    F.toolPart({ status: "running" }),
    F.toolPart({ status: "completed" }),
  );
  assert.deepEqual(events.map((e) => (e.type === "tool" ? `tool:${e.running}` : e.type)), ["activity", "tool:true", "activity", "tool:false"]);
  assert.ok(events.filter((e) => e.type === "tool").every((e) => e.tool === "spike_wait"));
});

test("tool part that errors ends the tool, and an end without a seen start is only activity", () => {
  const { events, feed } = setup();
  feed(F.toolPart({ id: "p1", status: "running" }), F.toolPart({ id: "p1", status: "error" }), F.toolPart({ id: "p2", status: "completed" }));
  assert.deepEqual(events.map((e) => (e.type === "tool" ? `tool:${e.running}` : e.type)), ["tool:true", "tool:false", "activity"]);
});

test("two tools of one session are tracked by part id", () => {
  const { events, feed } = setup();
  feed(F.toolPart({ id: "p1", status: "running" }), F.toolPart({ id: "p2", status: "running" }), F.toolPart({ id: "p1", status: "completed" }));
  assert.deepEqual(events.map((e) => e.running), [true, true, false]);
});

test("reasoning/text deltas of the assistant are activity", () => {
  const { events, feed } = setup();
  feed(F.reasoningPart(), F.textPart(F.CHILD, "msg_1ad4a71f5001MxP7KG4fWSbhLj", "hi"));
  assert.deepEqual(types(events), ["activity", "activity"]);
});

test("activity from part updates is throttled per session when a clock is given", () => {
  let now = 10_000;
  const clock = { now: () => now };
  const { events, feed } = setup({ clock, activityThrottleMs: 1000 });
  feed(F.reasoningPart(), F.reasoningPart());
  now += 1500;
  feed(F.reasoningPart());
  feed(F.toolPart({ status: "running" }));
  assert.deepEqual(types(events), ["activity", "activity", "tool"]);
});

// ---- user messages: storage and text (CONTRACT-v2 section 3: no `source`) ----

test("a user message yields message_stored (id, role, t = time.created) and, once its text is known, user_message {messageID, text} without a source", () => {
  const { events, feed } = setup();
  feed(F.userMessageUpdated(F.CHILD, "msg_u1"), F.textPart(F.CHILD, "msg_u1", "작업 1: 보고서를 작성하세요"));
  assert.deepEqual(events, [
    { sid: F.CHILD, type: "message_stored", messageID: "msg_u1", role: "user", t: 1793908699218 },
    { sid: F.CHILD, type: "user_message", messageID: "msg_u1", text: "작업 1: 보고서를 작성하세요" },
  ]);
  assert.equal("source" in events[1], false);
});

test("the omO todo continuation text reaches the core unchanged; telling it apart is the core's job", () => {
  const { events, feed } = setup();
  feed(F.userMessageUpdated(F.CHILD, "m2"), F.textPart(F.CHILD, "m2", F.OMO_TODO_CONTINUATION));
  assert.equal(ofType(events, "user_message")[0].text, F.OMO_TODO_CONTINUATION);
});

test("a user message is reported once even if message.updated and its text part repeat", () => {
  const { events, feed } = setup();
  feed(
    F.userMessageUpdated(F.CHILD, "mu"),
    F.textPart(F.CHILD, "mu", "hello"),
    F.userMessageUpdated(F.CHILD, "mu"),
    F.textPart(F.CHILD, "mu", "hello"),
  );
  assert.deepEqual(types(events), ["message_stored", "user_message"]);
});

test("a text part that arrives before its message.updated is reported when the message shows up", () => {
  const { events, feed } = setup();
  feed(F.textPart(F.CHILD, "m_late", "text first"));
  assert.deepEqual(events.filter((e) => e.type === "user_message"), [], "role unknown yet: only a possible activity");
  feed(F.userMessageUpdated(F.CHILD, "m_late"));
  assert.deepEqual(ofType(events, "user_message"), [{ sid: F.CHILD, type: "user_message", messageID: "m_late", text: "text first" }]);
});

test("a user message clears the idle state: the next idle is reported again", () => {
  const { events, feed } = setup();
  feed(F.sessionIdle(), F.userMessageUpdated(F.CHILD, "m5"), F.textPart(F.CHILD, "m5", "go on"), F.sessionIdle());
  assert.deepEqual(types(events), ["idle", "message_stored", "user_message", "idle"]);
});

test("a user message alone is not activity (whether it is a sign of life depends on who sent it)", () => {
  const { events, feed } = setup();
  feed(F.userMessageUpdated(F.CHILD, "m6"), F.textPart(F.CHILD, "m6", "hi"));
  assert.equal(ofType(events, "activity").length, 0);
});

test("chatMessage (the chat.message hook) reports the storage moment at once and later server events add nothing", () => {
  const { events, map, feed } = setup();
  map.chatMessage({ sessionID: F.CHILD, messageID: "msg_hook1", text: "[PS#12] 질문입니다", t: 1234 });
  assert.deepEqual(events, [
    { sid: F.CHILD, type: "message_stored", messageID: "msg_hook1", role: "user", t: 1234 },
    { sid: F.CHILD, type: "user_message", messageID: "msg_hook1", text: "[PS#12] 질문입니다" },
  ]);
  feed(F.userMessageUpdated(F.CHILD, "msg_hook1"), F.textPart(F.CHILD, "msg_hook1", "[PS#12] 질문입니다"));
  assert.equal(events.length, 2);
});

test("chatMessage without text still reports message_stored, and the text from the server event completes it", () => {
  const { events, map, feed } = setup();
  map.chatMessage({ sessionID: F.CHILD, messageID: "msg_hook2", t: 5 });
  assert.deepEqual(types(events), ["message_stored"]);
  feed(F.userMessageUpdated(F.CHILD, "msg_hook2"), F.textPart(F.CHILD, "msg_hook2", "later text"));
  assert.deepEqual(ofType(events, "user_message"), [{ sid: F.CHILD, type: "user_message", messageID: "msg_hook2", text: "later text" }]);
});

test("chatMessage ignores calls without a session or message id and respects isRelevant", () => {
  const { events, map } = setup({ relevant: [F.CHILD] });
  map.chatMessage({ sessionID: F.CHILD, text: "x" });
  map.chatMessage({ messageID: "m", text: "x" });
  map.chatMessage({ sessionID: F.NOT_PS, messageID: "m", text: "x" });
  map.chatMessage(undefined);
  assert.deepEqual(events, []);
});

test("G24 recording: a caller-chosen user message id is stored first, then the assistant reply names it as parentID", () => {
  const { events, feed } = setup();
  feed(...loadRecorded("g24-sse-excerpt.jsonl"));
  const stored = ofType(events, "message_stored");
  assert.equal(stored.length, 2);
  assert.deepEqual(stored.map((e) => [e.role, e.messageID, e.parentID]), [
    ["user", "msg_1b679837d001tjbqLakOzAPwDQ", undefined],
    ["assistant", "msg_1b6798618001I79rOphj8E8qg5", "msg_1b679837d001tjbqLakOzAPwDQ"],
  ]);
  assert.deepEqual(ofType(events, "user_message").map((e) => [e.messageID, e.text]), [["msg_1b679837d001tjbqLakOzAPwDQ", "[PS#12] reply with one short line OK-A"]]);
  const a = ofType(events, "assistant");
  assert.ok(a.length >= 1 && a.every((e) => e.parentID === "msg_1b679837d001tjbqLakOzAPwDQ"));
  assert.deepEqual(ofType(events, "idle").length > 0, true);
});

// ---- session lifecycle ----

test("session.updated and session.deleted become session_updated / session_deleted", () => {
  const { events, feed } = setup();
  feed(F.sessionUpdated(F.CHILD), F.sessionDeleted(F.OTHER), F.sessionCreated(F.NOT_PS));
  assert.deepEqual(events, [
    { sid: F.CHILD, type: "session_updated" },
    { sid: F.OTHER, type: "session_deleted" },
  ]);
});

test("onSession gets created/updated/deleted with the full session info (metadata and parentID) for the entry's fork detection", () => {
  const seen = [];
  const { feed } = setup({ onSession: (s) => seen.push(s) });
  const mark = { run: "R2", task: "t1", attempt: 1 };
  feed(F.sessionCreated("ses_fork", { metadata: { ps: mark } }), F.sessionUpdated("ses_fork", { metadata: { ps: mark } }), F.sessionDeleted("ses_fork"));
  assert.deepEqual(seen.map((s) => [s.type, s.sid, s.info.metadata?.ps?.run ?? null]), [
    ["created", "ses_fork", "R2"],
    ["updated", "ses_fork", "R2"],
    ["deleted", "ses_fork", null],
  ]);
});

test("recorded G22 session events (created with metadata.ps) reach onSession with the mark intact", () => {
  const seen = [];
  const { feed } = setup({ onSession: (s) => seen.push(s) });
  feed(...loadRecorded("g22-session-events.jsonl"));
  const marked = seen.filter((s) => s.type === "created" && s.info.metadata?.ps);
  assert.ok(marked.length >= 1);
  assert.equal(marked[0].info.metadata.ps.run, "R2");
  assert.equal(marked[0].info.parentID, "ses_e49ea4707ffezxYRMOWD6omw4f");
});

test("a throwing onSession never breaks the map", () => {
  const { events, feed } = setup({ onSession: () => { throw new Error("entry bug"); } });
  assert.doesNotThrow(() => feed(F.sessionUpdated(), F.statusBusy()));
  assert.deepEqual(types(events), ["session_updated", "busy"]);
});

test("a deleted session drops the map's memory of it: its next message id is announced again", () => {
  const { events, feed } = setup();
  feed(F.userMessageUpdated(F.CHILD, "msg_same"), F.sessionDeleted(F.CHILD), F.userMessageUpdated(F.CHILD, "msg_same"));
  assert.equal(ofType(events, "message_stored").length, 2);
});

// ---- errors ----

test("session.error names pass through (MessageAbortedError included); the agent-not-found text keeps its own name", () => {
  const { events, feed } = setup();
  feed(F.errorApi(), F.errorAgentNotFound(), F.errorUnknownStack(), F.errorAborted(F.OTHER));
  assert.deepEqual(events.map((e) => e.name), ["APIError", "Agent not found", "UnknownError", "MessageAbortedError"]);
  assert.ok(events.every((e) => e.type === "error"));
  assert.match(events[0].detail, /overloaded/);
  assert.ok(events[1].detail.length <= 200);
});

test("session.error without an error object still reports a name", () => {
  const { events, feed } = setup();
  feed({ type: "session.error", properties: { sessionID: F.CHILD } });
  assert.equal(events[0].name, "UnknownError");
});

// ---- permissions ----

test("permission.asked becomes permission_asked with the recorded request", () => {
  const { events, feed } = setup();
  feed(F.permissionAsked());
  assert.deepEqual(events, [
    { sid: F.CHILD, type: "permission_asked", requestId: "per_1ad4cf4a0001Bzq6VnzgwFeatF", permission: "bash", pattern: "echo ask-check", patterns: ["echo ask-check"] },
  ]);
});

test("permission.asked in the older shape (type/pattern) is understood, and replied becomes permission_replied", () => {
  const { events, feed } = setup();
  feed({ type: "permission.asked", properties: { id: "per_x", sessionID: F.CHILD, type: "edit", pattern: "a.txt" } }, F.permissionReplied());
  assert.deepEqual(events[0], { sid: F.CHILD, type: "permission_asked", requestId: "per_x", permission: "edit", pattern: "a.txt", patterns: ["a.txt"] });
  assert.deepEqual(events[1], { sid: F.CHILD, type: "permission_replied", requestId: "per_1ad4cf4a0001Bzq6VnzgwFeatF" });
});

// ---- onEvent integration ----

test("an onEvent that returns a rejected promise or throws does not break the map", async () => {
  const seen = [];
  const map = createEventMap({
    onEvent: (e) => {
      seen.push(e.type);
      if (e.type === "idle") return Promise.reject(new Error("core down"));
      if (e.type === "busy") throw new Error("sync boom");
    },
  });
  map.handle(F.sessionIdle());
  map.handle(F.statusBusy());
  map.handle(F.sessionIdle());
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen, ["idle", "busy", "idle"]);
});

// ---- F4-2: OpenCode's own permission layer refused a tool call (not the plugin's guard) ----

const REFUSAL_TEXT = "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [{\"permission\":\"*\",\"action\":\"allow\",\"pattern\":\"*\"}]";
const refusedPart = (error, id = "prt_1b7cf543f001P1ke7w6yh05m3z") => ({
  type: "message.part.updated",
  properties: { part: { id, sessionID: F.CHILD, messageID: "msg_1b7cf4c2e001NzIHnir0pNXaDJ", type: "tool", callID: "call_ba361bed4d794cc5bdefabbd", tool: "bash", state: { status: "error", input: { command: "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'" }, error, time: { start: 1, end: 2 } } } },
});

test("F4-2: a tool part that ends in OpenCode's 'specified a rule' error also yields one tool_denied event with the command (real M1 round-4 shape)", () => {
  const { events, feed } = setup();
  feed(F.toolPart({ id: "prt_1b7cf543f001P1ke7w6yh05m3z", tool: "bash", status: "running" }), refusedPart(REFUSAL_TEXT), refusedPart(REFUSAL_TEXT));
  const denied = ofType(events, "tool_denied");
  assert.equal(denied.length, 1, "once per part, even when the part is updated again");
  assert.equal(denied[0].sid, F.CHILD);
  assert.equal(denied[0].tool, "bash");
  assert.equal(denied[0].command, "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'");
  assert.match(denied[0].error, /specified a rule/);
  assert.ok(denied[0].error.length <= 400);
  assert.equal(ofType(events, "tool").filter((e) => e.running === false).length, 1, "the tool still ends normally");
});

test("F4-2: other tool errors (an abort, the plugin's own guard text) are not tool_denied", () => {
  const { events, feed } = setup();
  feed(refusedPart("Aborted", "p1"), refusedPart("Parallel-Sisyphus guard: bash is not allowed", "p2"));
  assert.equal(ofType(events, "tool_denied").length, 0);
});
