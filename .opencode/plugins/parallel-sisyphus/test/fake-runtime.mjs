// Test doubles for the Supervisor core (CONTRACT sections 1, 2, 4).
//
// - createFakeClock():   deterministic clock, no real timers.
// - createFakeRuntime(): in-memory SessionRuntime port that records every call.
// - createMemoryJournal(): journal port that keeps a JSON round-tripped copy of every event.
// - createHarness():     core + all doubles wired together, plus small plan/task builders.
//
// Tests only look at the public core API and at `fake.calls` (what the core asked the runtime to do).

import { createSupervisor } from "../core.mjs";

// ---------------------------------------------------------------- clock

export function createFakeClock(start = 1_000_000) {
  let now = start;
  const timeouts = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const handle = { at: now + ms, fn, done: false };
      timeouts.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.done = true;
    },
    /** Move time forward by `ms` and fire every timeout that became due (in due order). */
    jump(ms) {
      now += ms;
      const due = timeouts.filter((h) => !h.done && h.at <= now).sort((a, b) => a.at - b.at);
      for (const handle of due) {
        handle.done = true;
        handle.fn();
      }
    },
  };
}

// ---------------------------------------------------------------- runtime

export function createFakeRuntime({ agents = ["Parallel-Worker", "Parallel-Sisyphus", "verifier"], parentModel = null, clock = null, sessionPrefix = "s" } = {}) {
  const calls = [];
  let nextMsg = 1;
  const infos = new Map(); // sid -> {parentID, metadata} overrides for sessionInfo()
  const sessions = [];
  const failures = new Map(); // method -> Error[] (consumed one per call)
  const holds = new Map(); // method -> { promise, release }
  let sink = null;
  let nextSession = 1;

  function record(method, args) {
    calls.push({ method, args });
  }

  async function enter(method) {
    const hold = holds.get(method);
    if (hold) {
      holds.delete(method);
      await hold.promise;
    }
    const queue = failures.get(method);
    if (queue?.length) throw queue.shift();
  }

  const fake = {
    calls,
    sessions,
    agents,
    parentModelValue: parentModel,
    parentAgentValue: "Parallel-Sisyphus",
    pending: [], // what pendingPermissions() returns
    changed: [], // what changedFiles() returns

    // ----- port
    async createSession(options) {
      record("createSession", [options]);
      const session = { id: `${sessionPrefix}${nextSession++}`, ...options };
      sessions.push(session);
      await enter("createSession");
      return { id: session.id };
    },
    async prompt(sid, text, options = {}) {
      // The core always passes a messageID. Echo it back; make one up when a caller did not (old tests).
      const messageID = options.messageID ?? `msg_fake${String(nextMsg++).padStart(6, "0")}`;
      record("prompt", [sid, text, { ...options, messageID }]);
      await enter("prompt");
      return { messageID };
    },
    async sessionInfo(sid) {
      record("sessionInfo", [sid]);
      const known = sessions.find((s) => s.id === sid);
      const over = infos.get(sid);
      if (!known && !over) return null;
      return { id: sid, parentID: over?.parentID ?? known?.parentID ?? null, metadata: over?.metadata ?? known?.metadata ?? {}, time: { created: 0 } };
    },
    async setMetadata(sid, metadata) {
      record("setMetadata", [sid, metadata]);
      const known = sessions.find((s) => s.id === sid);
      if (known) known.metadata = { ...(known.metadata ?? {}), ...metadata };
    },
    async rejectAllPermissions(sid) {
      record("rejectAllPermissions", [sid]);
      await enter("rejectAllPermissions");
      const mine = fake.pending.filter((p) => p.sessionID === sid);
      fake.pending = fake.pending.filter((p) => p.sessionID !== sid);
      for (const p of mine) calls.push({ method: "replyPermission", args: [p.id, "reject"] });
      return { rejected: mine.length };
    },
    async abort(sid) {
      record("abort", [sid]);
      await enter("abort");
    },
    async listAgents() {
      record("listAgents", []);
      await enter("listAgents");
      return [...fake.agents];
    },
    async sessionAgent(sid) {
      record("sessionAgent", [sid]);
      await enter("sessionAgent");
      return fake.parentAgentValue;
    },

    async parentModel(sid) {
      record("parentModel", [sid]);
      await enter("parentModel");
      return fake.parentModelValue;
    },
    async pendingPermissions() {
      record("pendingPermissions", []);
      await enter("pendingPermissions");
      return [...fake.pending];
    },
    async replyPermission(requestId, reply) {
      record("replyPermission", [requestId, reply]);
      await enter("replyPermission");
    },
    async toast(message, variant = "info") {
      record("toast", [message, variant]);
    },
    async selectSession(sid) {
      record("selectSession", [sid]);
    },
    async changedFiles() {
      record("changedFiles", []);
      await enter("changedFiles");
      return [...fake.changed];
    },

    // ----- test controls
    /** The next call of `method` rejects with `error`. */
    failNext(method, error = new Error(`fake ${method} failure`)) {
      const queue = failures.get(method) ?? [];
      queue.push(error);
      failures.set(method, queue);
    },
    /** The next call of `method` waits until the returned `release()` is called. */
    hold(method) {
      let release;
      const promise = new Promise((resolve) => (release = resolve));
      holds.set(method, { promise, release });
      return { release };
    },
    /** The next abort() of any session waits until release() (the real server needs 0.3 to 1.4 s). */
    holdAbort() {
      return fake.hold("abort");
    },
    /** Make sessionInfo(sid) answer with this parentID/metadata (a fork or a task-tool child). */
    setInfo(sid, info) {
      infos.set(sid, info);
    },
    /** The user message `messageID` of `sid` was stored (chat.message hook). */
    stored(sid, messageID, t) {
      return fake.emit({ type: "message_stored", sid, messageID, role: "user", t: t ?? (clock ? clock.now() : 0) });
    },
    /** An assistant step started in `sid`, answering the user message `parentID`. */
    assistantStep(sid, { id, parentID, agent, costDelta, t } = {}) {
      const messageID = id ?? `msg_asst${String(nextMsg++).padStart(6, "0")}`;
      fake.emit({ type: "message_stored", sid, messageID, role: "assistant", parentID, t: t ?? (clock ? clock.now() : 0) });
      return fake.emit({ type: "assistant", sid, messageID, parentID, agent, costDelta });
    },
    /** Deliver the most recent prompt sent to `sid`: stored, then an assistant step that answers it. */
    async ack(sid) {
      const last = fake.promptsTo(sid).at(-1);
      if (!last) throw new Error(`no prompt to ${sid}`);
      await fake.stored(sid, last.messageID);
      if (!last.noReply) await fake.assistantStep(sid, { parentID: last.messageID });
      return last.messageID;
    },
    attach(handler) {
      sink = handler;
    },
    /** Feed a normalized runtime event into the core (what event-map.mjs does in production). */
    emit(event) {
      return sink ? sink(event) : undefined;
    },

    // ----- observation helpers (read `calls`)
    callsOf: (method) => calls.filter((c) => c.method === method),
    prompts: () => calls.filter((c) => c.method === "prompt").map((c) => ({ sid: c.args[0], text: c.args[1], ...c.args[2] })),
    promptsTo: (sid) => fake.prompts().filter((p) => p.sid === sid),
    aborted: () => calls.filter((c) => c.method === "abort").map((c) => c.args[0]),
    toasts: () => calls.filter((c) => c.method === "toast").map((c) => c.args[0]),
    replies: () => calls.filter((c) => c.method === "replyPermission").map((c) => ({ requestId: c.args[0], reply: c.args[1] })),
  };
  return fake;
}

// ---------------------------------------------------------------- journal + fs

export function createMemoryJournal() {
  const entries = [];
  const syncs = []; // events that were appended with { sync: true }
  return {
    entries,
    syncs,
    appendFailure: null,
    append(runId, event, options = {}) {
      entries.push({ runId, event: JSON.parse(JSON.stringify(event)), sync: !!options.sync }); // proves events are JSON-safe
      if (options.sync) syncs.push(event.seq);
    },
    size(runId) {
      return entries.filter((e) => e.runId === runId).reduce((n, e) => n + JSON.stringify(e.event).length + 1, 0);
    },
    loadAll() {
      const map = new Map();
      for (const { runId, event } of entries) {
        if (!map.has(runId)) map.set(runId, []);
        map.get(runId).push(event);
      }
      return map;
    },
    cleanup() {
      return { removed: 0 };
    },
    /** All events in the order they were written. */
    all: () => entries.map((e) => e.event),
  };
}

export function createFakeFs() {
  const files = new Set();
  const mtimes = new Map(); // path -> modification time (only for files made with touch(); other files report no mtime)
  return {
    files,
    mtimes,
    exists: (path) => files.has(path),
    mtime: (path) => mtimes.get(path),
    /** The real port's `touched`: newest of mtime/ctime/birthtime. The fake keeps one time per path: touch() sets it. */
    touched: (path) => mtimes.get(path),
    /** A file that exists and was last modified at `t` (fake clock time). */
    touch(path, t) { files.add(path); mtimes.set(path, t); },
  };
}

// ---------------------------------------------------------------- harness

export function createHarness({ limits = {}, directory, agents, parentModel, projectRoot, dataDirs, forkProver, sessionPrefix } = {}) {
  const clock = createFakeClock();
  const fake = createFakeRuntime({ agents, parentModel, clock, sessionPrefix });
  const journal = createMemoryJournal();
  const fs = createFakeFs();
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime: fake, clock, journal, fs, limits, directory, rand, projectRoot, dataDirs, forkProver });
  fake.attach((event) => core.onRuntime(event));

  /** Advance time in `step` slices; every slice fires due timeouts and runs one supervisor tick. */
  async function advance(ms, step = 1000) {
    const end = clock.now() + ms;
    while (clock.now() < end) {
      clock.jump(Math.min(step, end - clock.now()));
      await core.tick();
    }
  }

  return { core, fake, clock, journal, fs, advance, rand, make: (extra = {}) => createSupervisor({ runtime: fake, clock, journal, fs, limits, directory, rand, projectRoot, dataDirs, forkProver, ...extra }) };
}

// ---------------------------------------------------------------- builders

/** Let queued promise continuations run (no timers involved). */
export async function settle(ticks = 30) {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

/** A minimal valid Task. */
export const T = (id, overrides = {}) => ({
  id,
  title: id,
  agent: "Parallel-Worker",
  profile: "read",
  prompt: `do ${id}`,
  done_when: "file exists",
  ...overrides,
});

/** A minimal valid Plan around `tasks`. */
export const P = (tasks, overrides = {}) => ({ objective: "x", max_concurrent: 5, tasks, ...overrides });

/** plan + start in one go; returns the run id (throws with the plan errors when rejected). */
export async function startRun(h, tasks, overrides = {}, owner = "root") {
  const planned = await h.core.plan(owner, P(tasks, overrides));
  if (!planned.ok) throw new Error(`plan rejected: ${JSON.stringify(planned.errors)}`);
  const started = await h.core.start(owner, planned.planId);
  if (!started.ok) throw new Error(`start failed: ${JSON.stringify(started)}`);
  return started.runId;
}

/** Collect everything pending for `owner` without blocking: waits 1s of fake time at most. */
export function peek(h, { owner = "root", runId } = {}) {
  const pending = h.core.wait(owner, { runId, timeoutMs: 1000 });
  h.clock.jump(1000);
  return pending;
}

/** Latest attempt's session id of a task, read through the public snapshot. */
export function sidOf(h, runId, taskId) {
  return h.core.snapshot(runId).tasks.find((t) => t.id === taskId).sid;
}

export function taskOf(h, runId, taskId) {
  return h.core.snapshot(runId).tasks.find((t) => t.id === taskId);
}
