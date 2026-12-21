// Plugin hooks (design 5.24.9, 5.24.16, CONTRACT-v2 section 7). The entry file `../verifier-engine.js` builds the
// real parts (core, runtime, journal) and hands them in; keeping the wiring here lets tests use fakes.
//
//   tool.execute.before  core.guard for every tool call. A session the core does not know is identified in order:
//                        its own metadata `ps` mark (a FORK of a PS child, G21/G22), a core journal restore of its own
//                        Task (restoreFromJournal), then the mark of an ancestor reached through the parentID chain
//                        (a `task` child of a marked session, G22 Q3). Identified sessions are registered with
//                        core.registerFork, so the child's profile applies.
//   chat.message         storage moment of a user message -> message_stored / user_message (ack, 5.24.13)
//   shell.env            PS sessions get no server password / user / address in their shell (assumption A4)
//   event                server events -> event map -> core.onRuntime; session.* events keep the lookup cache honest
//   experimental.session.compacting  a parent that owns runs is told, after a compaction, how to reload its runs
//
// Session lookups are cached per session and dropped on session.created / session.updated / session.deleted of
// that session (a generation counter stops a lookup that was in flight during the update from re-filling the cache).
// A failed lookup is negatively cached for LOOKUP_FAIL_TTL_MS and its log line is rate-limited per session.

import { createEventMap } from "./event-map.mjs";

const MAX_CHAIN = 8;
const FORK_GRACE_MS = 300; // session.created can beat the core's own bookkeeping of a child it just created
const SERVER_ENV_NAMES = /^OPENCODE_(SERVER_.*|.*(URL|HOST|PORT).*)$/i;
const MAX_CACHE = 2000;
// A failed session lookup (runtime.sessionInfo rejected) is negatively cached for this long (5-15 s).
export const LOOKUP_FAIL_TTL_MS = 10_000;

/** Names (in the shell environment) that would give a child session a way to talk to the server. */
export function serverEnvNames(env, serverUrl) {
  const names = new Set(["OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME"]);
  let host = "";
  try {
    host = new URL(String(serverUrl)).host;
  } catch {
    host = "";
  }
  for (const [k, v] of Object.entries(env ?? {})) {
    if (SERVER_ENV_NAMES.test(k)) names.add(k);
    else if (host && typeof v === "string" && v.includes(host)) names.add(k);
  }
  return [...names];
}

/** Keeps the tools that look usable; one broken tool definition must not keep the plugin from loading. */
export function usableTools(map, log = () => {}) {
  const out = {};
  for (const [name, def] of Object.entries(map ?? {})) {
    if (def && typeof def.execute === "function") out[name] = def;
    else log(`tool ${name} dropped: no execute function`);
  }
  return out;
}

export function createHooks({ core, runtime, tools = {}, clock, log = () => {}, env = process.env, serverUrl, directory } = {}) {
  const cache = new Map(); // sid -> { info }
  const gen = new Map(); // sid -> generation (bumped on every update/delete)
  const inflight = new Map(); // sid -> Promise<boolean>   one lookup per session at a time
  const timers = new Set();
  const negative = new Map(); // sid -> { error, until }   failed lookups cached for LOOKUP_FAIL_TTL_MS
  const lastFailureLog = new Map(); // sid -> ms of the last "session lookup failed" line
  const now = () => (typeof clock?.now === "function" ? clock.now() : Date.now());

  const bump = (sid) => gen.set(sid, (gen.get(sid) ?? 0) + 1);
  const invalidate = (sid) => {
    cache.delete(sid);
    negative.delete(sid);
    lastFailureLog.delete(sid);
    bump(sid);
  };

  async function getInfo(sid) {
    if (cache.has(sid)) return cache.get(sid).info;
    const neg = negative.get(sid);
    if (neg) {
      if (now() < neg.until) throw neg.error; // still in the negative TTL window: no new lookup
      negative.delete(sid);
    }
    const g = gen.get(sid) ?? 0;
    let info;
    try {
      info = await runtime.sessionInfo(sid);
    } catch (e) {
      if ((gen.get(sid) ?? 0) === g) {
        negative.set(sid, { error: e, until: now() + LOOKUP_FAIL_TTL_MS });
        while (negative.size > MAX_CACHE) negative.delete(negative.keys().next().value);
      }
      throw e;
    }
    if ((gen.get(sid) ?? 0) === g) {
      cache.set(sid, { info });
      while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
    }
    return info;
  }

  /** The session's own ps mark (depth 0 only). A child that carries its own mark is identified by it. */
  async function findSelfMark(sid) {
    const info = await getInfo(sid);
    if (!info) return null;
    const ps = info.metadata?.ve;
    if (ps && typeof ps === "object") return { ps };
    return null;
  }

  /** The nearest marked / journal-known ancestor, reached through the parentID chain from `info.parentID` (a `task` child). */
  async function findAncestorMark(sid) {
    const self = await getInfo(sid);
    if (!self) return null;
    let cur = self.parentID;
    const seen = new Set([sid]);
    for (let depth = 0; cur && depth < MAX_CHAIN && !seen.has(cur); depth++) {
      seen.add(cur);
      const ctx = core.psContext?.(cur);
      if (ctx) return { ps: { run: ctx.run, task: ctx.task, attempt: ctx.attempt }, via: "ancestor", ancestor: cur };
      const info = await getInfo(cur);
      if (!info) return null;
      const ps = info.metadata?.ve;
      if (ps && typeof ps === "object") return { ps, via: "ancestor", ancestor: cur };
      cur = info.parentID;
    }
    return null;
  }

  const known = (sid) => !!(core.psContext?.(sid) || core.isPsSession?.(sid));
  /** A child or a fork (has a profile). A session that only OWNS a run (isPsSession true, no psContext) is not restricted. */
  const isRestricted = (sid) => (typeof core.psContext === "function" ? !!core.psContext(sid) : !!core.isPsSession?.(sid));

  /** Makes sure the core knows `sid` if it belongs to a PS tree. Resolves true when it is known afterwards. */
  function ensure(sid) {
    if (!sid) return Promise.resolve(false);
    if (known(sid)) return Promise.resolve(true);
    if (inflight.has(sid)) return inflight.get(sid);
    const p = (async () => {
      try {
        const self = await findSelfMark(sid);
        if (self) {
          if (!known(sid)) core.registerFork(sid, { ...self.ps, via: "self" });
          if (self.ps.profile) return true;
        }
        const restored = typeof core.restoreFromJournal === "function" ? await core.restoreFromJournal(sid) : false;
        if (restored) return true;
        if (self) return true; // known through its own mark but without a profile: the guard fails closed
        const mark = await findAncestorMark(sid);
        if (!mark) return false;
        if (!known(sid)) core.registerFork(sid, { ...mark.ps, via: "ancestor", ...(mark.ancestor ? { ancestor: mark.ancestor } : {}) });
        return true;
      } catch (e) {
        // Fail open: unmarked sessions are not restricted (5.24.9). One log line per sid per TTL window.
        const t = now();
        const last = lastFailureLog.get(sid);
        if (last === undefined || t - last >= LOOKUP_FAIL_TTL_MS) {
          lastFailureLog.set(sid, t);
          while (lastFailureLog.size > MAX_CACHE) lastFailureLog.delete(lastFailureLog.keys().next().value);
          log(`session lookup failed for ${sid}: ${e?.message ?? e}`);
        }
        return false;
      } finally {
        inflight.delete(sid);
      }
    })();
    inflight.set(sid, p);
    return p;
  }

  const eventMap = createEventMap({
    // The core knows children, forks and every session that owns a Run (owners need busy/idle/message_stored for the ack
    // logic). Events of other sessions are dropped here, so ordinary TUI sessions cost the core nothing.
    isRelevant: (sid) => (typeof core.isPsSession === "function" ? !!core.isPsSession(sid) : true),
    onEvent: (ev) => {
      const r = core.onRuntime(ev);
      if (r && typeof r.then === "function") r.then(undefined, (e) => log(`onRuntime failed: ${e?.stack || e}`));
    },
    clock,
    onSession: ({ type, sid, info }) => {
      if (type === "created" || type === "updated" || type === "deleted") invalidate(sid);
      if (type !== "created") return;
      const ps = info?.metadata?.ve;
      if (!ps || typeof ps !== "object") return;
      // A session that carries a ps mark and that the core does not know after a short grace period is a fork.
      const h = clock.setTimeout(() => {
        timers.delete(h);
        try {
          if (!known(sid)) core.registerFork(sid, { ...ps, via: "created" });
        } catch (e) {
          log(`registerFork on session.created failed: ${e?.message ?? e}`);
        }
      }, FORK_GRACE_MS);
      timers.add(h);
    },
  });

  const hooks = {
    tool: tools,

    event: async ({ event }) => {
      try {
        eventMap.handle(event);
      } catch (e) {
        log(`event failed: ${e?.stack || e}`);
      }
    },

    "tool.execute.before": async (input, output) => {
      const sid = input?.sessionID;
      await ensure(sid);
      let verdict;
      try {
        verdict = core.guard(sid, input.tool, output?.args || {});
      } catch (e) {
        log(`guard threw for ${sid}/${input?.tool}: ${e?.stack || e}`);
        if (isRestricted(sid)) throw new Error("Verifier-Engine guard: internal error, call refused");
        return; // not a PS session: a guard bug must not stop ordinary work
      }
      if (verdict && verdict.allow === false) throw new Error(`Verifier-Engine guard: ${verdict.reason}`);
      // F1-3: omO's non-interactive-env hook (loaded before this plugin) prepends `$env:CI='true'; ...;` to bash commands that
      // contain git. The guard judged the command without that prefix; write the clean command back, so the server-side
      // session rules (which match the command string) judge the same text the guard did. omO reassigns output.args the same way.
      if (verdict && verdict.allow === true && typeof verdict.command === "string" && output?.args && typeof output.args === "object") {
        output.args = { ...output.args, command: verdict.command };
      }
    },

    // F1-4: a finished bash call is evidence that a verifier really ran that command.
    "tool.execute.after": async (input, output) => {
      try {
        const sid = input?.sessionID;
        if (!sid || String(input?.tool).toLowerCase() !== "bash") return;
        const command = input?.args?.command ?? output?.args?.command;
        if (typeof command !== "string" || typeof core.noteToolDone !== "function") return;
        if (!isRestricted(sid)) return;
        const exit = output?.metadata?.exit;
        const text = typeof output?.output === "string" ? output.output : typeof output?.metadata?.output === "string" ? output.metadata.output : undefined;
        // F4-1: the exit status tells the core whether the command ever started (127 = not found); output is the fallback for shells without a usable status
        core.noteToolDone(sid, { tool: "bash", command, callID: input?.callID, ...(typeof exit === "number" && { exit }), ...(text !== undefined && { output: text.length <= 2000 ? text : `${text.slice(0, 1500)}\n...\n${text.slice(-500)}` }) }); // the tail stays: an abort adds its <shell_metadata> block at the END (round 7)
      } catch (e) {
        log(`tool.execute.after failed: ${e?.stack || e}`);
      }
    },

    "chat.message": async (input, output) => {
      try {
        const parts = Array.isArray(output?.parts) ? output.parts : [];
        const text = parts
          .filter((p) => p?.type === "text" && typeof p.text === "string" && !p.ignored)
          .map((p) => p.text)
          .join("\n");
        eventMap.chatMessage({
          sessionID: input?.sessionID,
          messageID: output?.message?.id ?? input?.messageID,
          text,
          t: output?.message?.time?.created,
        });
      } catch (e) {
        log(`chat.message failed: ${e?.stack || e}`);
      }
    },

    "shell.env": async (input, output) => {
      try {
        const sid = input?.sessionID;
        if (!sid || !output || !output.env) return;
        await ensure(sid);
        if (!isRestricted(sid)) return;
        for (const name of serverEnvNames({ ...env, ...output.env }, serverUrl)) {
          delete output.env[name];
          if (env[name] !== undefined) output.env[name] = ""; // the base environment is inherited: blank it
        }
      } catch (e) {
        log(`shell.env failed: ${e?.stack || e}`);
      }
    },

    // After compaction the parent loses its place: one line helps a run-owning parent reload (children get nothing).
    "experimental.session.compacting": async (input, output) => {
      try {
        const sid = input?.sessionID;
        if (core.psContext?.(sid)) return;
        if (!core.hasRuns?.(sid)) return;
        const context = Array.isArray(output?.context) ? output.context : null;
        if (!context) return;
        context.push(
          `[VERIFIER ENGINE] After compaction: call vs_view({ mode: "status" }) to reload state, then vs_wait. Do not report completion unless the report output contains 보고 가능: 예.`,
        );
      } catch (e) {
        log(`session.compacting failed: ${e?.stack || e}`);
      }
    },
  };

  function stop() {
    for (const h of timers) clock.clearTimeout(h);
    timers.clear();
  }

  return { hooks, eventMap, ensure, stop, invalidate };
}
