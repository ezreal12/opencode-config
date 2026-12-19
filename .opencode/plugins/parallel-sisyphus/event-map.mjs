// Event map: turns raw OpenCode server events (the plugin `event` hook payload) into the normalized runtime
// events of CONTRACT-v2 section 3 and hands them to `onEvent` (the core's onRuntime).
//
// Raw shapes read here (confirmed by the gate recordings G19-G24 and the SDK types):
//   message.updated        properties.info = { id, sessionID, role, parentID?, agent|mode, cost, tokens, time:{created,completed?}, error?, model|providerID/modelID }
//   message.part.updated   properties.part = { id, sessionID, messageID, type, text?, tool?, callID?, state?: { status } }
//   session.status         properties = { sessionID, status: { type: 'busy' | 'idle' | 'retry' } }
//   session.idle           properties = { sessionID }
//   session.error          properties = { sessionID?, error?: { name, data: { message } } }
//   session.created|updated|deleted   properties.info = the session ({ id, parentID, title, metadata, permission })
//   permission.asked       properties = { id, sessionID, permission, patterns }
//   permission.replied     properties = { sessionID, requestID | permissionID }
//
// Emitted (section 3): message_stored, user_message {messageID,text} (NO source: the core decides who sent it from the
// journal's messageID set), assistant {messageID,parentID,...}, error (names pass through), session_updated,
// session_deleted, busy, idle, retry, tool, permission_asked, permission_replied, activity.
//
// Forwarding is not limited to Parallel-Sisyphus children on purpose: owner (parent) sessions need message_stored,
// user_message, busy and idle too (ack of wake prompts, human input while waiting). `isRelevant` can narrow it.

const MAX_TRACKED = 5000;
const DETAIL_MAX = 200;

function trimMap(map) {
  while (map.size > MAX_TRACKED) map.delete(map.keys().next().value);
}

function trimSet(set) {
  while (set.size > MAX_TRACKED) set.delete(set.values().next().value);
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function errorName(error) {
  const message = String(error?.data?.message ?? "");
  if (/agent not found/i.test(message)) return "Agent not found";
  if (error?.name === "APIError") return "APIError";
  return error?.name || "UnknownError";
}

/** The text OpenCode puts into a tool part when a permission rule refuses the call (round-4 M1: server-side catch-all deny). */
const OPENCODE_RULE_REFUSAL = /specified a rule|prevents you from using this specific tool call/i;

export function createEventMap({ onEvent, isRelevant, isPsSession, onSession, clock, activityThrottleMs = 1000 } = {}) {
  const relevant = typeof isRelevant === "function" ? isRelevant : typeof isPsSession === "function" ? isPsSession : () => true;
  const messages = new Map(); // mid -> { sid, role, cost, tokens, textDone }
  const stored = new Set(); // mid whose message_stored was already announced
  const pendingText = new Map(); // mid -> { sid, text }   (text part seen before its message.updated)
  const toolRunning = new Map(); // part id -> true
  const deniedParts = new Set(); // part ids whose OpenCode permission refusal was already reported (F4-2)
  const idleSent = new Set(); // sids whose idle was already reported and nothing happened since
  const lastActivity = new Map(); // sid -> ms of the last emitted throttled activity

  function emit(ev) {
    try {
      const r = onEvent?.(ev);
      if (r && typeof r.then === "function") r.then(undefined, () => {});
    } catch {
      // the core must not be able to break event delivery
    }
  }

  function activity(sid, { throttle = false } = {}) {
    if (throttle && clock && activityThrottleMs > 0) {
      const t = clock.now();
      const last = lastActivity.get(sid);
      if (last !== undefined && t - last < activityThrottleMs) return;
      lastActivity.set(sid, t);
      trimMap(lastActivity);
    }
    emit({ sid, type: "activity" });
  }

  function announceStored(sid, mid, role, t, parentID) {
    if (stored.has(mid)) return;
    stored.add(mid);
    trimSet(stored);
    const ev = { sid, type: "message_stored", messageID: mid, role, t };
    if (parentID) ev.parentID = parentID;
    emit(ev);
  }

  function userText(sid, mid, text) {
    const m = messages.get(mid);
    if (!m || m.textDone || typeof text !== "string" || text === "") return;
    m.textDone = true;
    emit({ sid, type: "user_message", messageID: mid, text });
  }

  function emitIdle(sid) {
    if (idleSent.has(sid)) return;
    idleSent.add(sid);
    emit({ sid, type: "idle" });
  }

  function forget(sid) {
    idleSent.delete(sid);
    lastActivity.delete(sid);
    for (const [mid, m] of messages) {
      if (m.sid === sid) {
        messages.delete(mid);
        stored.delete(mid);
      }
    }
    for (const [mid, p] of pendingText) if (p.sid === sid) pendingText.delete(mid);
  }

  function onMessageUpdated(info) {
    const sid = info?.sessionID;
    const mid = info?.id;
    if (!sid || !mid || !relevant(sid)) return;
    idleSent.delete(sid);
    const known = messages.get(mid) ?? { sid, role: info.role, cost: 0, tokens: null, textDone: false };
    known.role = info.role;
    messages.set(mid, known);
    trimMap(messages);
    const created = num(info.time?.created) || (clock ? clock.now() : 0);

    if (info.role === "user") {
      // no activity here: whether a user message is a sign of life depends on who sent it (the core knows)
      announceStored(sid, mid, "user", created);
      const early = pendingText.get(mid);
      if (early) {
        pendingText.delete(mid);
        userText(sid, mid, early.text);
      }
      return;
    }
    if (info.role !== "assistant") return;

    announceStored(sid, mid, "assistant", created, info.parentID ?? undefined);
    const cost = num(info.cost);
    const costDelta = Math.max(0, cost - known.cost);
    known.cost = Math.max(known.cost, cost);
    const ev = { sid, type: "assistant", messageID: mid, parentID: info.parentID ?? null, agent: info.agent ?? info.mode ?? null, costDelta };
    if (info.tokens && typeof info.tokens === "object") {
      const prev = known.tokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
      const now = {
        input: num(info.tokens.input),
        output: num(info.tokens.output),
        reasoning: num(info.tokens.reasoning),
        cacheRead: num(info.tokens.cache?.read),
        cacheWrite: num(info.tokens.cache?.write),
        total: num(info.tokens.total),
      };
      ev.tokensDelta = {};
      for (const k of Object.keys(now)) {
        ev.tokensDelta[k] = Math.max(0, now[k] - prev[k]);
        prev[k] = Math.max(prev[k], now[k]);
      }
      known.tokens = prev;
    }
    const providerID = info.providerID ?? info.model?.providerID;
    const modelID = info.modelID ?? info.model?.modelID;
    if (providerID && modelID) ev.model = { providerID, modelID };
    emit(ev);
  }

  function onPartUpdated(part) {
    const sid = part?.sessionID;
    if (!sid || !relevant(sid)) return;
    idleSent.delete(sid);

    if (part.type === "tool") {
      const key = part.id ?? part.callID;
      const status = part.state?.status;
      if (status === "running") {
        if (!toolRunning.has(key)) {
          toolRunning.set(key, true);
          trimMap(toolRunning);
          emit({ sid, type: "tool", running: true, tool: part.tool });
        } else activity(sid, { throttle: true });
      } else if (status === "completed" || status === "error") {
        if (toolRunning.delete(key)) emit({ sid, type: "tool", running: false, tool: part.tool });
        else activity(sid, { throttle: true });
        // F4-2: OpenCode's own permission layer refused the call ("The user has specified a rule which prevents you ..."). The plugin's
        // guard did not decide this; the core journals it as attempt.denied {denial:"opencode_rule"} (once per part).
        const error = status === "error" && typeof part.state?.error === "string" ? part.state.error : "";
        if (error && OPENCODE_RULE_REFUSAL.test(error) && !deniedParts.has(key)) {
          deniedParts.add(key);
          trimSet(deniedParts);
          const command = part.state?.input?.command;
          emit({ sid, type: "tool_denied", tool: part.tool, ...(typeof command === "string" && { command }), error: error.slice(0, 400) });
        }
      } else activity(sid, { throttle: true });
      return;
    }

    if (part.type === "text" && typeof part.text === "string") {
      const role = messages.get(part.messageID)?.role;
      if (role === "user") {
        userText(sid, part.messageID, part.text);
        return;
      }
      if (role === undefined && part.messageID) {
        // role unknown yet: keep the text in case message.updated(user) arrives afterwards
        pendingText.set(part.messageID, { sid, text: part.text });
        trimMap(pendingText);
      }
    }
    activity(sid, { throttle: true });
  }

  function onSessionEvent(kind, info) {
    const sid = info?.id;
    if (!sid) return;
    try {
      onSession?.({ type: kind, sid, info });
    } catch {
      // the entry's callback must not break event delivery
    }
    if (kind === "created" || !relevant(sid)) return;
    emit({ sid, type: kind === "deleted" ? "session_deleted" : "session_updated" });
    if (kind === "deleted") forget(sid);
  }

  function handle(raw) {
    try {
      const evt = raw?.event ?? raw;
      const type = evt?.type;
      const p = evt?.properties;
      if (!type || !p) return;

      switch (type) {
        case "message.updated":
          onMessageUpdated(p.info);
          break;
        case "message.part.updated":
          onPartUpdated(p.part);
          break;
        case "session.created":
          onSessionEvent("created", p.info);
          break;
        case "session.updated":
          onSessionEvent("updated", p.info);
          break;
        case "session.deleted":
          onSessionEvent("deleted", p.info);
          break;
        case "session.status": {
          const sid = p.sessionID;
          if (!sid || !relevant(sid)) return;
          const s = p.status?.type;
          if (s === "idle") emitIdle(sid);
          else if (s === "retry") {
            idleSent.delete(sid);
            emit({ sid, type: "retry" });
          } else if (s === "busy") {
            idleSent.delete(sid);
            emit({ sid, type: "busy" });
          }
          break;
        }
        case "session.idle":
          if (p.sessionID && relevant(p.sessionID)) emitIdle(p.sessionID);
          break;
        case "session.error": {
          const sid = p.sessionID;
          if (!sid || !relevant(sid)) return;
          idleSent.delete(sid);
          const detail = String(p.error?.data?.message ?? "").slice(0, DETAIL_MAX);
          emit({ sid, type: "error", name: errorName(p.error), detail });
          break;
        }
        case "permission.asked": {
          const sid = p.sessionID;
          if (!sid || !relevant(sid)) return;
          const raw2 = p.patterns ?? p.pattern ?? [];
          const patterns = Array.isArray(raw2) ? raw2 : [raw2];
          emit({
            sid,
            type: "permission_asked",
            requestId: p.id,
            permission: p.permission ?? p.type,
            pattern: patterns.join(", "),
            patterns,
          });
          break;
        }
        case "permission.replied": {
          const sid = p.sessionID;
          if (!sid || !relevant(sid)) return;
          emit({ sid, type: "permission_replied", requestId: p.requestID ?? p.permissionID ?? p.id });
          break;
        }
        default:
          break;
      }
    } catch {
      // a malformed event must never break delivery of the next one
    }
  }

  /**
   * The chat.message hook runs at the moment the user message is stored. Reporting it here makes the ack
   * (message_stored) and the text (user_message) available before the server's own events arrive.
   */
  function chatMessage({ sessionID, messageID, text, t } = {}) {
    try {
      if (!sessionID || !messageID || !relevant(sessionID)) return;
      idleSent.delete(sessionID);
      const known = messages.get(messageID) ?? { sid: sessionID, role: "user", cost: 0, tokens: null, textDone: false };
      known.role = "user";
      messages.set(messageID, known);
      trimMap(messages);
      announceStored(sessionID, messageID, "user", num(t) || (clock ? clock.now() : 0));
      if (typeof text === "string" && text !== "") userText(sessionID, messageID, text);
    } catch {
      // never break the hook
    }
  }

  return { handle, chatMessage };
}
