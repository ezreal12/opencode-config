// Raw plugin `event` hook payloads ({ type, properties }) for the event map tests.
//
// Provenance. The values (session/message ids, costs, tokens, error texts, the omO continuation text, the
// permission request) are copied from the recorded Phase 0 runs under
//   docs/evidence/2026-11-06-ps-v2-gates/{full-run,dry-run,round3-todo}/
// The recorder (ps-spike.plugin.js) logged a condensed line per event, so the wrapper shapes below follow the
// property paths that the same spike read from the raw events (p.info.sessionID, p.part.sessionID, p.sessionID,
// p.status.type, p.error) and the SDK types (EventMessageUpdated, EventMessagePartUpdated, EventSessionStatus,
// EventSessionIdle, EventSessionError, EventPermissionAsked).

export const CHILD = "ses_e52b5904cffeMcQsEiqV6YfRuJ";
export const OTHER = "ses_e52b59045ffeDyPaV3kTpitiTY";
export const NOT_PS = "ses_e52c03c7affeEZuYJVpugPfqPH";

// omO todo-continuation text injected into a child 2.1 s after it stopped (round3-todo/results.json, G18)
export const OMO_TODO_CONTINUATION =
  "[SYSTEM DIRECTIVE: OH-MY-OPENCODE - TODO CONTINUATION]\n\nIncomplete tasks remain in your todo list. Continue working on the next pending task.\n\n- Proceed without asking for permission\n- Mark each task complete when finished\n- Do not stop until all tasks are done";

export const statusBusy = (sid = CHILD) => ({ type: "session.status", properties: { sessionID: sid, status: { type: "busy" } } });
export const statusIdle = (sid = CHILD) => ({ type: "session.status", properties: { sessionID: sid, status: { type: "idle" } } });
export const statusRetry = (sid = CHILD) => ({
  type: "session.status",
  properties: {
    sessionID: sid,
    status: { type: "retry", attempt: 1, message: "Upstream request failed: [overloaded] the server is overloaded; retry shortly", next: 1793908709000 },
  },
});
export const sessionIdle = (sid = CHILD) => ({ type: "session.idle", properties: { sessionID: sid } });

export const userMessageUpdated = (sid = CHILD, mid = "msg_1ad4a6fd8001qhm3LE3kkSsB7a") => ({
  type: "message.updated",
  properties: {
    info: {
      id: mid,
      sessionID: sid,
      role: "user",
      time: { created: 1793908699218 },
      agent: "OpenCode-Builder",
      model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
    },
  },
});

export const textPart = (sid, mid, text, partId = "prt_1ad4a6fd9001Zk3Q") => ({
  type: "message.part.updated",
  properties: { part: { id: partId, sessionID: sid, messageID: mid, type: "text", text } },
});

// Recorded: msg_1ad4a71f5001MxP7KG4fWSbhLj, cost 0.017187444, 115369 tokens, first with done=false then done=true
export const TOKENS = { total: 115369, input: 112914, output: 128, reasoning: 279, cache: { write: 0, read: 2048 } };
export const assistantUpdated = ({
  sid = CHILD,
  mid = "msg_1ad4a71f5001MxP7KG4fWSbhLj",
  cost = 0.017187444,
  tokens = TOKENS,
  done = false,
  agent = "OpenCode-Builder",
  error,
  parentID,
} = {}) => ({
  type: "message.updated",
  properties: {
    info: {
      id: mid,
      sessionID: sid,
      role: "assistant",
      time: done ? { created: 1793908713100, completed: 1793908713417 } : { created: 1793908713100 },
      agent,
      mode: agent,
      providerID: "opencode-go",
      modelID: "deepseek-v4.1-flash",
      cost,
      tokens,
      ...(parentID ? { parentID } : {}),
      ...(error ? { error } : {}),
    },
  },
});

export const toolPart = ({ sid = CHILD, mid = "msg_1ad4a71f5001MxP7KG4fWSbhLj", id = "prt_tool_1", tool = "spike_wait", status }) => ({
  type: "message.part.updated",
  properties: {
    part: {
      id: id,
      sessionID: sid,
      messageID: mid,
      type: "tool",
      callID: "call_1",
      tool,
      state: { status, input: {}, ...(status === "completed" ? { output: "ok", title: "", metadata: {}, time: { start: 1, end: 2 } } : {}), ...(status === "error" ? { error: "Aborted", time: { start: 1, end: 2 } } : {}) },
    },
  },
});

export const reasoningPart = (sid = CHILD, mid = "msg_1ad4a71f5001MxP7KG4fWSbhLj") => ({
  type: "message.part.updated",
  properties: { part: { id: "prt_r1", sessionID: sid, messageID: mid, type: "reasoning", text: "thinking" }, delta: "thinking" },
});

// Recorded session.error payloads (error text shortened where the recorder cut it)
export const errorAborted = (sid = OTHER) => ({
  type: "session.error",
  properties: { sessionID: sid, error: { name: "MessageAbortedError", data: { message: "Aborted" } } },
});
export const errorAgentNotFound = (sid = CHILD) => ({
  type: "session.error",
  properties: {
    sessionID: sid,
    error: {
      name: "UnknownError",
      data: { message: 'Agent not found: "no-such-agent-xyz". Available agents: OpenCode-Builder, Sisyphus - ultraworker, Prometheus - Plan Builder, Atlas - Plan Executor, Metis - ' },
    },
  },
});
export const errorUnknownStack = (sid = CHILD) => ({
  type: "session.error",
  properties: { sessionID: sid, error: { name: "UnknownError", data: { message: "UnknownError: UnknownError\n    at <anonymous> (B:/~BUN/root/chunk-bm70zres.js:50:1934)" } } },
});
export const errorApi = (sid = CHILD) => ({
  type: "session.error",
  properties: {
    sessionID: sid,
    error: {
      name: "APIError",
      data: { message: "Upstream request failed: [overloaded] the server is overloaded; retry shortly", statusCode: 429, isRetryable: true },
    },
  },
});

// Recorded request (full-run G11): id per_1ad4cf4a0001Bzq6VnzgwFeatF, bash, "echo ask-check"
export const permissionAsked = (sid = CHILD) => ({
  type: "permission.asked",
  properties: { id: "per_1ad4cf4a0001Bzq6VnzgwFeatF", sessionID: sid, permission: "bash", patterns: ["echo ask-check"], metadata: {}, always: ["echo *"] },
});
export const permissionReplied = (sid = CHILD) => ({
  type: "permission.replied",
  properties: { sessionID: sid, requestID: "per_1ad4cf4a0001Bzq6VnzgwFeatF", reply: "once" },
});

// session lifecycle events: properties.info is the whole session (recorded in G22: id, parentID, title, metadata, permission)
export const PS_MARK = { run: "R2", task: "t1", attempt: 1 };
const sessionInfo = (sid, extra = {}) => ({ id: sid, parentID: null, title: "t", ...extra });
export const sessionCreated = (sid = CHILD, extra = {}) => ({ type: "session.created", properties: { info: sessionInfo(sid, extra) } });
export const sessionUpdated = (sid = CHILD, extra = {}) => ({ type: "session.updated", properties: { info: sessionInfo(sid, { parentID: "ses_parent", ...extra }) } });
export const sessionDeleted = (sid = CHILD, extra = {}) => ({ type: "session.deleted", properties: { info: sessionInfo(sid, extra) } });

// Events the map must ignore
export const sessionDiff = (sid = CHILD) => ({ type: "session.diff", properties: { sessionID: sid, diff: [] } });
