// Sandbox-only child worker for test/ipc-journal.test.mjs.
//
// One supervisor per process, writing to the REAL file journal (createJournalStore)
// in a directory shared with a sibling process. It never touches an OpenCode server:
// the runtime below is a tiny in-child fake.
//
// Usage: node ipc-journal-child.mjs <journalDir>
//   PS_INSTANCE  instance token ("" / unset = legacy single-instance ids run1/_global)
//   PS_LABEL     label used for task and session ids (defaults to the token or "legacy")
//
// It prints exactly one JSON line on stdout when its work is on disk, then exits.

import fs from "node:fs";
import { createSupervisor } from "../core.mjs";
import { createJournalStore } from "../journal.mjs";

const dir = process.argv[2];
if (!dir) {
  process.stderr.write("usage: node ipc-journal-child.mjs <journalDir>\n");
  process.exit(2);
}

const tokenArg = process.env.PS_INSTANCE ?? "";
const token = tokenArg.trim() ? tokenArg.trim() : null;
const label = (process.env.PS_LABEL ?? "").trim() || token || "legacy";

// ------------------------------------------------------------------ tiny in-child fake runtime
function createClock(start = 1_000_000) {
  let now = start;
  const timers = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const handle = { at: now + ms, fn, done: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.done = true;
    },
  };
}

let sink = null;

function createRuntime() {
  const sessions = [];
  let next = 0;
  return {
    sessions,
    async createSession(options) {
      const session = { id: `s_${label}_${++next}`, ...options };
      sessions.push(session);
      return { id: session.id };
    },
    async prompt(sid, text, options = {}) {
      return { messageID: options.messageID ?? `msg_${sid}` };
    },
    async listAgents() {
      return ["Parallel-Worker", "Parallel-Sisyphus", "verifier"];
    },
    async sessionAgent() {
      return "Parallel-Sisyphus";
    },
    async parentModel() {
      return null;
    },
    async sessionInfo(sid) {
      const known = sessions.find((s) => s.id === sid);
      return known ? { id: sid, parentID: known.parentID ?? null, metadata: known.metadata ?? {}, time: { created: 0 } } : null;
    },
    async changedFiles() {
      return [];
    },
    async abort() {},
    async toast() {},
    async rejectAllPermissions() {
      return { rejected: 0 };
    },
    async pendingPermissions() {
      return [];
    },
    async replyPermission() {},
    attach(handler) {
      sink = handler;
    },
    emit(event) {
      return sink ? sink(event) : undefined;
    },
  };
}

// ---------------------------------------------------------------- one run, real file journal
const clock = createClock();
const runtime = createRuntime();
const journal = createJournalStore({ dir, clock });
const core = createSupervisor({
  runtime,
  clock,
  journal,
  fs: { exists: () => false, touched: () => undefined },
  instanceToken: token,
});
runtime.attach((event) => core.onRuntime(event));

const taskIds = [`${label}-a`, `${label}-b`];
const task = (id) => ({ id, title: id, agent: "Parallel-Worker", profile: "read", prompt: `do ${id}`, done_when: "file exists" });

const planned = await core.plan("root", { objective: `ipc ${label}`, max_concurrent: 5, tasks: taskIds.map(task) });
if (!planned.ok) throw new Error(`plan rejected: ${JSON.stringify(planned.errors)}`);

const started = await core.start("root", planned.planId);
if (!started.ok) throw new Error(`start failed: ${JSON.stringify(started)}`);

// A few server-shaped events per child session (real work would produce these). Every one
// of them goes through the same serial command queue and the same file journal.
const sessions = runtime.sessions.map((s) => s.id);
for (const sid of sessions) {
  await runtime.emit({ type: "assistant", sid, messageID: `msg_asst_${sid}`, parentID: `msg_user_${sid}`, agent: "Parallel-Worker", costDelta: 0.001 });
  await runtime.emit({ type: "tool", sid, tool: "bash", running: true });
  await runtime.emit({ type: "tool", sid, tool: "bash", running: false });
  await runtime.emit({ type: "idle", sid });
}

// Widen the concurrency window: many small appends while the sibling process is doing the same.
for (let round = 0; round < 20; round += 1) {
  for (const sid of sessions) {
    await runtime.emit({ type: "tool", sid, tool: `spin${round}`, running: round % 2 === 0 });
  }
  await new Promise((resolve) => setImmediate(resolve));
}

const files = fs.readdirSync(dir).sort();
process.stdout.write(`${JSON.stringify({ pid: process.pid, token, label, runId: started.runId, tasks: taskIds, sessions, files })}\n`);
