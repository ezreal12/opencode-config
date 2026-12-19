// Experience system - hook core.
//
// Activation is strict. A human turn starts only when ALL of these hold:
//   1. the message belongs to a top-level session (no session.parentID, checked
//      through client.session.get),
//   2. the message agent is exactly "exp-system-agent",
//   3. the message role is "user", and
//   4. at least one text part is not synthetic.
//
// Child sessions, synthetic retry prompts, non-user messages, and every other
// agent are left untouched: no retrieval, no system-prompt injection, no retry
// prompt, and no completion gate. The exp_learn tool also checks the turn state
// at execution, so a child or non-A caller is refused even if it reaches the
// tool definition.
//
// A human turn is tracked by humanTurnID. A new human message resets the turn.
// Each turn requires exactly one exp_learn write. A second call in the same turn
// is a no-op that returns {status:"already-recorded"} and sends no POST /learn.
//
// The only additions to the Verifier-Sisyphus flow are:
//   1. the exp_learn tool (write path), and
//   2. the labeled experience block plus the one-line turn instruction in the
//      system prompt (read path).
// Every vs_* behavior, gate, table, VTL format, and report rule is unchanged.

import {
  AGENT_NAME,
  LEARN_TOOL,
  retrieveActive,
  postLearn,
} from "./service.mjs";
import { RECOVER_TOOL, recoverService } from "./recovery.mjs";
import {
  DATA_BOUNDARY,
  PARALLELISM_CONTRACT_MARKER,
  PARALLELISM_GUARD,
  renderExperienceBlock,
} from "./render.mjs";
import { hashSystem, resolveAudit, sha256 } from "./audit.mjs";

export const BLOCK_MESSAGE = [
  "experience-system: completion is blocked until exp_learn succeeds.",
  'Call exp_learn once with a durable lesson, then retry vs_report(kind="done") or vs_view(mode="report").',
  'If exp_learn fails with ECONNREFUSED or a timeout, call exp_recover once, then retry exp_learn.',
].join(" ");

export const RESTRICTED_MESSAGE =
  "experience-system: exp_learn is restricted to the exp-system-agent profile.";

export const HUMAN_TURN_MESSAGE =
  "experience-system: exp_learn is allowed only inside a top-level human turn.";

export const RETRY_PROMPT = [
  "experience-system: before completing, call exp_learn once with a durable lesson",
  "(trigger and evidence at minimum), then retry the completion report.",
].join(" ");

// Stable prefix for the dynamic per-turn instruction. The transform hook uses
// it to avoid pushing the same block twice when a system array is reused.
export const TURN_INSTRUCTION_MARKER = "experience-system: human turn";

export function buildTurnInstruction(turnID) {
  return (
    `${TURN_INSTRUCTION_MARKER} ${turnID}: call exp_learn exactly once for this ` +
    "human turn with a durable lesson (trigger and evidence at minimum). " +
    "A second call in the same turn is ignored."
  );
}

// Clear label for the low-confidence fallback used when the bounded retry is
// exhausted and the turn still has no exp_learn record.
export const FALLBACK_MARKER = "experience-system: low-confidence fallback";

export function buildFallbackInstruction(turnID) {
  return (
    `${FALLBACK_MARKER} ${turnID}: no exp_learn was recorded after the retry ` +
    "limit. Treat this turn as UNVERIFIED (low confidence) and record the " +
    "lesson with exp_learn before the next completion report."
  );
}

// Completion calls that must wait for a successful exp_learn. These are the
// only two entries the task names; other vs_* calls are untouched.
export function isCompletionTool(toolName, args) {
  const value = args && typeof args === "object" ? args : {};
  if (toolName === "vs_report") return value.kind === "done";
  if (toolName === "vs_view") return value.mode === "report";
  return false;
}

// A human text part is a text part that is neither synthetic nor ignored.
export function hasHumanText(parts) {
  if (!Array.isArray(parts)) return false;
  return parts.some(
    (part) =>
      part &&
      part.type === "text" &&
      typeof part.text === "string" &&
      !part.synthetic &&
      !part.ignored,
  );
}

export function extractQuery(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter(
      (part) =>
        part &&
        part.type === "text" &&
        typeof part.text === "string" &&
        !part.ignored &&
        !part.synthetic,
    )
    .map((part) => part.text)
    .join("\n")
    .trim();
}

// Normalize a model reference into a stable "provider/model" label for audit.
function modelLabel(value) {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value !== "object") return null;
  const provider = value.providerID || value.provider || value.providerId;
  const model = value.modelID || value.model || value.modelId || value.id;
  if (provider && model) return `${provider}/${model}`;
  return model || provider || null;
}

// Snapshot the retrieval policy metadata that service.mjs attaches to the
// rows array (`rows.meta`). The service defines policy/ranker/reranker/
// degraded/topK/maxRows/maxChars/model/threshold; the audit record persists
// them for both retrieval and injection. On the legacy (no-policy) path the
// service reports policy = null, so nothing is persisted and the record keeps
// its original shape (no policy field).
function policyAuditMeta(meta) {
  if (!meta || typeof meta !== "object") return null;
  if (meta.policy === null || meta.policy === undefined) return null;
  return {
    policy: meta.policy,
    ranker: meta.ranker ?? null,
    reranker: meta.reranker ?? null,
    degraded: meta.degraded === true,
    topK: meta.topK ?? null,
    maxRows: meta.maxRows ?? null,
    maxChars: meta.maxChars ?? null,
    model: meta.model ?? null,
    threshold: meta.threshold ?? null,
  };
}

function toolArgs(tool) {
  const z = tool.schema;
  return {
    trigger: z.string().describe("Situation that should trigger this lesson."),
    mistake: z.string().optional().describe("What went wrong or could go wrong."),
    action_id: z
      .string()
      .optional()
      .describe("Fixed action identifier. Omit it when unknown."),
    action_text: z.string().optional().describe("What to do instead."),
    evidence: z
      .string()
      .optional()
      .describe("Concrete evidence (command, error, file:line)."),
    domain: z.array(z.string()).optional().describe("Work domains, e.g. ['ops']."),
    tags: z.array(z.string()).optional().describe("Free-form tags."),
    confidence: z.number().min(0).max(1).optional().describe("Author confidence, 0..1."),
  };
}

export function createExperienceSystem(options = {}) {
  const {
    tool,
    client,
    directory,
    fetchImpl,
    baseUrl,
    env,
    log = () => {},
    audit: auditOption,
    auditPath,
    auditRaw = false,
    idleRetryLimit = 1,
    threshold = null,
    now = () => Date.now(),
  } = options;

  // Observability is best effort. A sink that cannot be created leaves a
  // null audit and the agent runs normally.
  let audit = null;
  try {
    audit = resolveAudit({ audit: auditOption, auditPath, directory, env, log });
  } catch (error) {
    log(`experience-system: audit init failed: ${String((error && error.message) || error)}`);
  }

  const retryLimit =
    Number.isFinite(idleRetryLimit) && idleRetryLimit >= 0
      ? Math.floor(idleRetryLimit)
      : 1;

  const sessions = new Map();

  function stateFor(sessionID) {
    let state = sessions.get(sessionID);
    if (!state) {
      state = {
        agent: null,
        topLevel: null,
        humanTurnID: null,
        learnedForTurn: false,
        retrySentForTurn: false,
        retryCount: 0,
        missing: false,
        fallbackInjected: false,
        learnInFlight: null,
        lesson: null,
        pending: null,
        query: null,
        queryHash: null,
        retrieved: [],
        retrievalScores: [],
        model: null,
        retrievalMeta: null,
        lastError: null,
      };
      sessions.set(sessionID, state);
    }
    return state;
  }

  // Drop every active-turn field. Used when a message is not a human turn:
  // another agent took over, the session is a child, or the message is
  // synthetic. A stale block must never leak into a different turn.
  function deactivate(sessionID, agent) {
    const existing = sessions.get(sessionID);
    if (!existing) return;
    if (typeof agent === "string" && agent.length > 0) existing.agent = agent;
    existing.topLevel = false;
    existing.humanTurnID = null;
    existing.learnedForTurn = false;
    existing.retrySentForTurn = false;
    existing.retryCount = 0;
    existing.missing = false;
    existing.fallbackInjected = false;
    existing.lesson = null;
    existing.pending = null;
    existing.query = null;
    existing.queryHash = null;
    existing.retrieved = [];
    existing.retrievalScores = [];
    existing.retrievalMeta = null;
  }

  // A session is top-level only when the runtime says it has no parent. A
  // missing client or a failed lookup fails closed: no activation.
  async function isTopLevel(sessionID) {
    if (!client || !client.session || typeof client.session.get !== "function") {
      return false;
    }
    try {
      const response = await client.session.get({
        path: { id: sessionID },
        query: directory ? { directory } : {},
      });
      const session =
        response && typeof response === "object" && "data" in response
          ? response.data
          : response;
      if (!session || typeof session !== "object") return false;
      return !session.parentID;
    } catch (error) {
      log(`experience-system: session.get failed: ${String((error && error.message) || error)}`);
      return false;
    }
  }

  async function learn(sessionID, payload, contextAgent) {
    if (contextAgent !== AGENT_NAME) throw new Error(RESTRICTED_MESSAGE);
    const state = sessions.get(sessionID);
    if (!state || state.agent !== AGENT_NAME) throw new Error(HUMAN_TURN_MESSAGE);
    if (state.topLevel !== true || !state.humanTurnID) {
      throw new Error(HUMAN_TURN_MESSAGE);
    }
    if (state.learnedForTurn) {
      state.missing = false;
      return { status: "already-recorded" };
    }
    // Collapse concurrent calls in the same turn to one POST /learn. A failed
    // first call still lets a later call retry, because only success marks the
    // turn as learned.
    if (state.learnInFlight) {
      try {
        await state.learnInFlight;
      } catch {
        /* the first attempt failed; fall through and retry */
      }
      if (state.learnedForTurn) return { status: "already-recorded" };
    }
    const turnID = state.humanTurnID;
    const pending = postLearn(payload, { baseUrl, fetchImpl, env });
    state.learnInFlight = pending;
    try {
      const result = await pending;
      // A new human message may have started while the POST was in flight.
      // Mark only the turn the write belongs to.
      if (state.humanTurnID === turnID) {
        state.learnedForTurn = true;
        state.missing = false;
        state.lesson = result;
      }
      return result;
    } finally {
      if (state.learnInFlight === pending) state.learnInFlight = null;
    }
  }

  const expLearn = tool
    ? tool({
        description:
          "Record one durable lesson from this task. Data is stored in the global " +
          "experience DB (outside the repo, shared by every project). Provide trigger " +
          "and evidence at minimum. This is the only write path; never write the DB directly.",
        args: toolArgs(tool),
        async execute(args, context) {
          const result = await learn(context && context.sessionID, args, context && context.agent);
          return {
            title: "exp_learn",
            output: JSON.stringify(result),
            metadata: {
              id: result && result.id !== undefined ? result.id : null,
              status: result && result.status !== undefined ? result.status : null,
            },
          };
        },
      })
    : null;

  // exp_recover: the agent heals its own service. Idempotent (a healthy
  // service is never touched) and scoped to the exp-system-agent profile.
  const expRecover = tool
    ? tool({
        description:
          "Heal the local experience service when exp_learn or the experience DB " +
          "is unreachable (ECONNREFUSED, timeout, 5xx). Probes /health first and " +
          "never touches a healthy service. Starts service.py with the same host, " +
          "port and DB the plugin targets, then waits for /health. Call it once " +
          "after a connection failure, retry the failed call on ok:true, and " +
          "report blocked on ok:false. Returns JSON {ok, action, base, pid?, health?, error?, hint?}.",
        args: {},
        async execute(_args, context) {
          if (context && context.agent !== AGENT_NAME) throw new Error(RESTRICTED_MESSAGE);
          const result = await recoverService({ baseUrl, env, directory, fetchImpl, log });
          return {
            title: RECOVER_TOOL,
            output: JSON.stringify(result),
            metadata: {
              ok: result && result.ok === true,
              action: result && result.action !== undefined ? result.action : null,
            },
          };
        },
      })
    : null;

  async function onChatMessage(input, output) {
    const startedMs = now();
    let sessionID = null;
    let turnID = null;
    let agent = null;
    let state = null;
    let block = "";
    let instruction = "";
    let errorText = null;
    try {
      sessionID = input && input.sessionID;
      if (!sessionID) return;
      const message = (output && output.message) || {};
      agent = message.agent;

      // Another agent reusing the session must not see a stale experience
      // block, and must not be tracked as a human turn.
      if (agent !== AGENT_NAME) {
        deactivate(sessionID, agent);
        return;
      }

      // Only a real user message starts a turn. Assistant/tool messages,
      // engine-generated prompts, and synthetic retry prompts are ignored
      // without touching the active turn.
      if (message.role !== "user" || message.synthetic === true) return;
      const parts = output && output.parts;
      if (!hasHumanText(parts)) return;

      // Child sessions are not human turns. The parentID lookup is the single
      // source of truth for top-level status.
      const topLevel = await isTopLevel(sessionID);
      if (!topLevel) {
        deactivate(sessionID, agent);
        return;
      }

      turnID = message.id || (input && input.messageID) || "unknown-turn";
      state = stateFor(sessionID);
      const isNewTurn = state.humanTurnID !== turnID;
      state.agent = AGENT_NAME;
      state.topLevel = true;
      state.humanTurnID = turnID;
      if (isNewTurn) {
        // No stale state across turns: every per-turn field resets here.
        state.learnedForTurn = false;
        state.retrySentForTurn = false;
        state.retryCount = 0;
        state.missing = true;
        state.fallbackInjected = false;
        state.lesson = null;
      }
      state.model = modelLabel(message.model);
      state.query = extractQuery(parts) || "task";
      state.queryHash = sha256(state.query);
      state.pending = null;
      state.retrieved = [];
      state.retrievalScores = [];
      state.retrievalMeta = null;

      try {
        const rows = await retrieveActive({ baseUrl, query: state.query, fetchImpl, env });
        state.retrieved = rows.map((row) => row.id);
        state.retrievalScores = rows.map((row) =>
          row && row.score !== undefined ? row.score : null,
        );
        state.retrievalMeta = policyAuditMeta(rows.meta);
        block = renderExperienceBlock(rows);
        state.lastError = null;
      } catch (error) {
        // A service outage must not break the agent's work. The read is
        // attempted every turn; a failure is recorded and the turn continues.
        state.retrieved = [];
        state.retrievalScores = [];
        state.retrievalMeta = null;
        state.lastError = String((error && error.message) || error);
        errorText = state.lastError;
        log(`experience-system: retrieve failed: ${state.lastError}`);
      }

      // The dynamic instruction is independent of retrieval. It names this
      // turn and states the exactly-once rule.
      instruction = buildTurnInstruction(turnID);
      state.pending = block ? `${block}\n\n${instruction}` : instruction;
    } catch (error) {
      errorText = String((error && error.message) || error);
      log(`experience-system: chat.message failed: ${errorText}`);
    } finally {
      // One audit record per retrieval attempt. Hashes, IDs, scores, and
      // counts are stored; the raw query and prompt text are not stored by
      // default.
      if (state) {
        const pending = state.pending;
        const record = {
          event: "chat.retrieve",
          sessionID,
          messageID: turnID,
          turnID,
          agent,
          retrievalCount: Array.isArray(state.retrieved) ? state.retrieved.length : 0,
          ids: Array.isArray(state.retrieved) ? state.retrieved.slice() : [],
          scores: Array.isArray(state.retrievalScores) ? state.retrievalScores.slice() : [],
          model:
            state.retrievalMeta && state.retrievalMeta.model != null
              ? state.retrievalMeta.model
              : state.model || null,
          threshold:
            state.retrievalMeta && state.retrievalMeta.threshold != null
              ? state.retrievalMeta.threshold
              : threshold,
          ...(state.retrievalMeta
            ? {
                policy: state.retrievalMeta.policy,
                ranker: state.retrievalMeta.ranker,
                reranker: state.retrievalMeta.reranker,
                degraded: state.retrievalMeta.degraded,
                topK: state.retrievalMeta.topK,
                maxRows: state.retrievalMeta.maxRows,
                maxChars: state.retrievalMeta.maxChars,
              }
            : {}),
          dbInjected: Boolean(block),
          instructionInjected: Boolean(instruction),
          blockSHA256: pending ? sha256(pending) : null,
          systemBeforeSHA256: null,
          systemAfterSHA256: null,
          changed: false,
          ts: new Date(startedMs).toISOString(),
          startedAt: new Date(startedMs).toISOString(),
          finishedAt: new Date(now()).toISOString(),
          durationMs: now() - startedMs,
          queryHash: state.queryHash || null,
          rawIncluded: auditRaw === true,
          error: errorText,
        };
        if (auditRaw === true) {
          record.query = state.query;
          record.block = pending;
        }
        recordAudit(record);
      }
    }
  }

  async function onSystemTransform(input, output) {
    const startedMs = now();
    try {
      const sessionID = input && input.sessionID;
      const state = sessions.get(sessionID);
      if (!state || state.agent !== AGENT_NAME) return;
      if (state.topLevel !== true || !state.humanTurnID || !state.pending) return;
      if (!Array.isArray(output && output.system)) return;

      const before = output.system.slice();
      const beforeSHA = hashSystem(before);

      // The system array can be rebuilt for each model request. Push the block
      // unless this exact array already carries it. Every selected active row
      // is already inside the block; nothing is capped or truncated here.
      // The system array can be rebuilt for each model request. Push the block
      // plus the fixed parallelism guard unless this exact array already
      // carries them. Every selected active row is already inside the block;
      // nothing is capped or truncated here. The guard always lands AFTER the
      // experience block, and it must be the LAST entry of the system array.
      const alreadyInjected = output.system.some(
        (line) =>
          typeof line === "string" &&
          (line.includes(DATA_BOUNDARY) ||
            line.includes(TURN_INSTRUCTION_MARKER) ||
            line.includes(PARALLELISM_CONTRACT_MARKER)),
      );
      let changed = false;
      if (!alreadyInjected) {
        output.system.push(state.pending);
        output.system.push(PARALLELISM_GUARD);
        changed = true;
      }
      const afterSHA = hashSystem(output.system);
      const block = state.pending;
      const record = {
        event: "system.transform",
        sessionID,
        messageID: state.humanTurnID,
        turnID: state.humanTurnID,
        agent: AGENT_NAME,
        retrievalCount: Array.isArray(state.retrieved) ? state.retrieved.length : 0,
        ids: Array.isArray(state.retrieved) ? state.retrieved.slice() : [],
        scores: Array.isArray(state.retrievalScores) ? state.retrievalScores.slice() : [],
        model:
          (state.retrievalMeta && state.retrievalMeta.model != null
            ? state.retrievalMeta.model
            : modelLabel(input && input.model)) || state.model || null,
        threshold:
          state.retrievalMeta && state.retrievalMeta.threshold != null
            ? state.retrievalMeta.threshold
            : threshold,
        ...(state.retrievalMeta
          ? {
              policy: state.retrievalMeta.policy,
              ranker: state.retrievalMeta.ranker,
              reranker: state.retrievalMeta.reranker,
              degraded: state.retrievalMeta.degraded,
              topK: state.retrievalMeta.topK,
              maxRows: state.retrievalMeta.maxRows,
              maxChars: state.retrievalMeta.maxChars,
            }
          : {}),
        dbInjected: typeof block === "string" && block.includes(DATA_BOUNDARY),
        instructionInjected:
          typeof block === "string" && block.includes(TURN_INSTRUCTION_MARKER),
        guardInjected: output.system.some(
          (line) => typeof line === "string" && line.includes(PARALLELISM_CONTRACT_MARKER),
        ),
        guardIsLastEntry:
          output.system.length > 0 &&
          typeof output.system[output.system.length - 1] === "string" &&
          output.system[output.system.length - 1].includes(PARALLELISM_CONTRACT_MARKER),
        blockSHA256: block ? sha256(block) : null,
        systemBeforeSHA256: beforeSHA,
        systemAfterSHA256: afterSHA,
        changed,
        ts: new Date(startedMs).toISOString(),
        startedAt: new Date(startedMs).toISOString(),
        finishedAt: new Date(now()).toISOString(),
        durationMs: now() - startedMs,
        rawIncluded: auditRaw === true,
      };
      if (auditRaw === true) record.block = block;
      recordAudit(record);
    } catch (error) {
      log(`experience-system: system.transform failed: ${String((error && error.message) || error)}`);
    }
  }

  async function onBeforeTool(input, output) {
    try {
      const sessionID = input && input.sessionID;
      const toolName = input && input.tool;
      const args = (output && output.args) || {};

      if (toolName === LEARN_TOOL) {
        const state = sessions.get(sessionID);
        if (state && state.agent !== AGENT_NAME) throw new Error(RESTRICTED_MESSAGE);
        return;
      }

      const state = sessions.get(sessionID);
      if (!state || state.agent !== AGENT_NAME) return;
      if (
        state.topLevel === true &&
        state.humanTurnID &&
        !state.learnedForTurn &&
        isCompletionTool(toolName, args)
      ) {
        throw new Error(BLOCK_MESSAGE);
      }
    } catch (error) {
      // Re-throw the deliberate gate errors; swallow nothing that is not ours.
      if (
        error &&
        (error.message === BLOCK_MESSAGE || error.message === RESTRICTED_MESSAGE)
      ) {
        throw error;
      }
      log(`experience-system: tool.execute.before failed: ${String((error && error.message) || error)}`);
    }
  }

  async function onEvent(payload) {
    try {
      const event = payload && payload.event ? payload.event : payload;
      if (!event || event.type !== "session.idle") return;
      const sessionID = event.properties && event.properties.sessionID;
      const state = sessions.get(sessionID);
      if (!state || state.agent !== AGENT_NAME) return;
      if (state.topLevel !== true || !state.humanTurnID) return;
      if (state.learnedForTurn) {
        state.missing = false;
        return;
      }

      // The turn is still missing its exp_learn. Bounded retry first.
      state.missing = true;
      if (state.retryCount < retryLimit) {
        if (!client || !client.session || typeof client.session.promptAsync !== "function") {
          log("experience-system: no client.session.promptAsync; retry not sent");
          return;
        }
        state.retryCount += 1;
        state.retrySentForTurn = true;
        await client.session.promptAsync({
          path: { id: sessionID },
          body: {
            agent: AGENT_NAME,
            parts: [{ type: "text", text: RETRY_PROMPT, synthetic: true }],
          },
          query: directory ? { directory } : {},
        });
        return;
      }

      // Retry limit reached and the turn still has no exp_learn. Inject a
      // clearly labeled low-confidence fallback entry once. The completion
      // gate stays in place; the fallback only marks the turn as unverified.
      if (!state.fallbackInjected) {
        state.fallbackInjected = true;
        const fallback = buildFallbackInstruction(state.humanTurnID);
        state.pending = state.pending ? `${state.pending}\n\n${fallback}` : fallback;
      }
    } catch (error) {
      log(`experience-system: event failed: ${String((error && error.message) || error)}`);
    }
  }

  // Scope the plugin tool at config load: exp_learn is enabled only for the
  // exp-system-agent profile and disabled for every other agent that already
  // has a tools map (an explicit false wins over a wildcard such as "*": true).
  // Agents without a tools map are still refused at execution time. This
  // changes no agent file and no vs_* tool.
  async function onConfig(config) {
    try {
      const agents = config && config.agent;
      if (!agents || typeof agents !== "object") return;
      for (const [name, definition] of Object.entries(agents)) {
        if (!definition || typeof definition !== "object") continue;
        // Only touch an existing tools map. A partial config override must
        // never be replaced by a one-key object, so other agents keep every
        // tool they already had.
        if (!definition.tools || typeof definition.tools !== "object") continue;
        definition.tools[LEARN_TOOL] = name === AGENT_NAME;
        definition.tools[RECOVER_TOOL] = name === AGENT_NAME;
      }
    } catch (error) {
      log(`experience-system: config failed: ${String((error && error.message) || error)}`);
    }
  }

  // Human turn ledger. Every per-turn field is reset on a new human message
  // and on deactivate, so no value leaks into a later turn.
  function ledger(sessionID) {
    const state = sessions.get(sessionID);
    if (!state) return null;
    return {
      agent: state.agent,
      topLevel: state.topLevel,
      humanTurnID: state.humanTurnID,
      learnedForTurn: state.learnedForTurn,
      retryCount: state.retryCount,
      missing: state.missing,
      fallbackInjected: state.fallbackInjected,
      lesson: state.lesson,
    };
  }

  // Audit is best effort. A broken sink is logged and swallowed.
  function recordAudit(record) {
    if (!audit) return;
    try {
      audit.record(record);
    } catch (error) {
      log(`experience-system: audit failed: ${String((error && error.message) || error)}`);
    }
  }

  const hooks = {
    ...(expLearn ? { tool: { [LEARN_TOOL]: expLearn, ...(expRecover ? { [RECOVER_TOOL]: expRecover } : {}) } } : {}),
    "chat.message": onChatMessage,
    "experimental.chat.system.transform": onSystemTransform,
    "tool.execute.before": onBeforeTool,
    config: onConfig,
    event: onEvent,
    dispose: async () => {
      sessions.clear();
    },
  };

  return { hooks, sessions, ledger, audit };
}
