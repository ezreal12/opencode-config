import { test } from "node:test";
import assert from "node:assert/strict";
import { createHooks, serverEnvNames } from "../plugin-hooks.mjs";
import * as F from "./fixtures/real-events.mjs";

// Fakes at the two seams the hooks use: the core (CONTRACT-v2 section 4) and the runtime (section 2).

const MARK = { run: "R2", task: "t1", attempt: 1 };

function setup({ sessions = {}, knownChildren = {}, owners = [], guard, env = {}, serverUrl = "http://127.0.0.1:14990/", restoreFromJournal } = {}) {
  const lookups = [];
  const registered = [];
  const runtimeEvents = [];
  const logs = [];
  const timers = [];
  const known = new Map(Object.entries(knownChildren)); // sid -> ctx
  const core = {
    psContext: (sid) => known.get(sid) ?? null,
    isPsSession: (sid) => known.has(sid) || owners.includes(sid),
    registerFork: (sid, meta) => {
      registered.push({ sid, meta });
      known.set(sid, { kind: "fork", run: meta.run, task: meta.task, attempt: meta.attempt });
    },
    guard: guard ?? ((sid, tool) => (known.has(sid) && tool === "bash" ? { allow: false, reason: "bash is not allowed in this profile" } : { allow: true })),
    onRuntime: (ev) => (runtimeEvents.push(ev), Promise.resolve()),
    restoreFromJournal, // optional: the core gained journal recovery; undefined here means "not available"
  };
  const runtime = {
    sessionInfo: async (sid) => {
      lookups.push(sid);
      const s = sessions[sid];
      if (s instanceof Error) throw s;
      return s === undefined ? null : { id: sid, parentID: s.parentID ?? null, metadata: s.metadata ?? null, time: { created: 1, updated: 1 } };
    },
  };
  const clock = {
    now: () => 1000,
    setTimeout: (fn, ms) => (timers.push({ fn, ms, live: true }), timers.length),
    clearTimeout: (h) => { if (timers[h - 1]) timers[h - 1].live = false; },
  };
  const made = createHooks({ core, runtime, tools: { ps_wait: {} }, clock, log: (m) => logs.push(m), env, serverUrl });
  return { ...made, core, lookups, registered, runtimeEvents, logs, timers, known, sessions };
}

const before = (hooks, sessionID, tool, args = {}) => hooks["tool.execute.before"]({ tool, sessionID, callID: "c" }, { args });

// ---- tool.execute.before: guard and fork detection ----

test("a session the core already knows goes straight to the guard, with no server lookup; a refusal throws the reason", async () => {
  const t = setup({ knownChildren: { ses_child: { kind: "child", run: "R1", task: "w1", attempt: 1 } } });
  await assert.rejects(before(t.hooks, "ses_child", "bash", { command: "rm -rf x" }), /Parallel-Sisyphus guard: bash is not allowed/);
  await before(t.hooks, "ses_child", "read");
  assert.deepEqual(t.lookups, []);
});

test("an unknown session whose own metadata carries the ps mark is registered as a fork before the guard decides (G22)", async () => {
  const t = setup({ sessions: { ses_fork: { metadata: { ps: MARK } } } });
  await assert.rejects(before(t.hooks, "ses_fork", "bash", { command: "FORBIDDEN" }), /guard/);
  assert.deepEqual(t.registered, [{ sid: "ses_fork", meta: { ...MARK, via: "self" } }]);
});

test("a `task` child has no mark itself: the parentID chain is walked up to a marked ancestor (G22 Q3)", async () => {
  const t = setup({
    sessions: {
      ses_task: { parentID: "ses_mid" },
      ses_mid: { parentID: "ses_marked" },
      ses_marked: { metadata: { ps: MARK } },
    },
  });
  await assert.rejects(before(t.hooks, "ses_task", "bash"), /guard/);
  assert.deepEqual(t.registered, [{ sid: "ses_task", meta: { ...MARK, via: "ancestor", ancestor: "ses_marked" } }]);
  assert.deepEqual(t.lookups, ["ses_task", "ses_mid", "ses_marked"]);
});

test("a self mark with a profile and write_scope is registered as via:self with those fields (G21/G22)", async () => {
  const profileMark = { run: "R2", task: "t1", attempt: 1, profile: "writer", write_scope: ["src/**"] };
  const t = setup({ sessions: { ses_fork: { metadata: { ps: profileMark } } } });
  assert.equal(await t.ensure("ses_fork"), true);
  assert.deepEqual(t.registered, [{ sid: "ses_fork", meta: { ...profileMark, via: "self" } }]);
  assert.deepEqual(t.lookups, ["ses_fork"], "the session's own mark is enough: no ancestor walk");
});

test("a self mark with a profile wins over the journal and the ancestor walk", async () => {
  const profileMark = { run: "R2", task: "t1", attempt: 1, profile: "writer", write_scope: ["src/**"] };
  const restored = [];
  const t = setup({
    sessions: { ses_fork: { parentID: "ses_parent", metadata: { ps: profileMark } }, ses_parent: { metadata: { ps: MARK } } },
    restoreFromJournal: async (sid) => (restored.push(sid), true),
  });
  assert.equal(await t.ensure("ses_fork"), true);
  assert.deepEqual(restored, [], "the journal is only consulted when the session has no mark of its own");
  assert.deepEqual(t.lookups, ["ses_fork"], "the marked parent is never looked up");
  assert.deepEqual(t.registered, [{ sid: "ses_fork", meta: { ...profileMark, via: "self" } }]);
});

test("a journal restore identifies the child and prevents the ancestor lookup", async () => {
  const restored = [];
  const t = setup({
    sessions: { ses_child: { parentID: "ses_parent" }, ses_parent: { metadata: { ps: MARK } } },
    restoreFromJournal: async (sid) => (restored.push(sid), true),
  });
  assert.equal(await t.ensure("ses_child"), true);
  assert.deepEqual(restored, ["ses_child"], "the journal is asked about the child itself");
  assert.deepEqual(t.lookups, ["ses_child"], "the marked parent was never looked up");
  assert.deepEqual(t.registered, [], "no ancestor registration happened after the journal restore");
});

test("a journal restore that fails falls back to the ancestor walk", async () => {
  const restored = [];
  const t = setup({
    sessions: { ses_child: { parentID: "ses_parent" }, ses_parent: { metadata: { ps: MARK } } },
    restoreFromJournal: async (sid) => (restored.push(sid), false),
  });
  assert.equal(await t.ensure("ses_child"), true);
  assert.deepEqual(restored, ["ses_child"]);
  assert.deepEqual(t.lookups, ["ses_child", "ses_parent"]);
  assert.deepEqual(t.registered, [{ sid: "ses_child", meta: { ...MARK, via: "ancestor", ancestor: "ses_parent" } }]);
});

test("a `task` child of a journal-known PS child is found through the core, without asking the server about that ancestor", async () => {
  const t = setup({
    sessions: { ses_task: { parentID: "ses_c1" } },
    knownChildren: { ses_c1: { kind: "child", run: "R1", task: "w1", attempt: 2 } },
  });
  await assert.rejects(before(t.hooks, "ses_task", "bash"), /guard/);
  assert.deepEqual(t.registered, [{ sid: "ses_task", meta: { run: "R1", task: "w1", attempt: 2, via: "ancestor", ancestor: "ses_c1" } }]);
  assert.deepEqual(t.lookups, ["ses_task"]);
});

test("an unmarked session is never registered and is not restricted; the answer is cached", async () => {
  const t = setup({ sessions: { ses_plain: {}, ses_top: {} } });
  await before(t.hooks, "ses_plain", "bash");
  await before(t.hooks, "ses_plain", "bash");
  assert.deepEqual(t.registered, []);
  assert.deepEqual(t.lookups, ["ses_plain"], "second call uses the cache");
});

test("session.updated drops the cached answer: a mark added later is noticed", async () => {
  const t = setup({ sessions: { ses_x: {} } });
  await before(t.hooks, "ses_x", "bash");
  t.sessions.ses_x = { metadata: { ps: MARK } };
  await t.hooks.event({ event: F.sessionUpdated("ses_x", { metadata: { ps: MARK } }) });
  await assert.rejects(before(t.hooks, "ses_x", "bash"), /guard/);
  assert.equal(t.registered.length, 1);
});

test("session.deleted also drops the cached answer", async () => {
  const t = setup({ sessions: { ses_y: {} } });
  await before(t.hooks, "ses_y", "read");
  await t.hooks.event({ event: F.sessionDeleted("ses_y") });
  await before(t.hooks, "ses_y", "read");
  assert.deepEqual(t.lookups, ["ses_y", "ses_y"]);
});

test("a lookup that was in flight during an update does not put its stale answer into the cache", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const t = setup({ sessions: { ses_z: {} } });
  const slow = t.core;
  const realLookup = t.sessions;
  // replace the runtime lookup with one that waits
  const made = createHooks({
    core: slow,
    runtime: { sessionInfo: async (sid) => { t.lookups.push(sid); await gate; return { id: sid, parentID: null, metadata: null, time: {} }; } },
    tools: {},
    clock: { now: () => 1, setTimeout: () => 0, clearTimeout: () => {} },
    log: () => {},
  });
  void realLookup;
  const pending = made.hooks["tool.execute.before"]({ tool: "read", sessionID: "ses_z" }, { args: {} });
  await made.hooks.event({ event: F.sessionUpdated("ses_z") }); // update arrives while the lookup runs
  release();
  await pending;
  await made.hooks["tool.execute.before"]({ tool: "read", sessionID: "ses_z" }, { args: {} });
  assert.equal(t.lookups.length, 2, "the first answer was not cached because the session changed meanwhile");
});

test("a failed server lookup lets the call through (unmarked sessions are not restricted) and is logged", async () => {
  const t = setup({ sessions: { ses_bad: new Error("ECONNREFUSED") } });
  await before(t.hooks, "ses_bad", "bash");
  assert.deepEqual(t.registered, []);
  assert.match(t.logs.join("\n"), /ses_bad.*ECONNREFUSED/s);
});

test("two simultaneous first calls of one session share one lookup and register once", async () => {
  const t = setup({ sessions: { ses_dup: { metadata: { ps: MARK } } } });
  await Promise.allSettled([before(t.hooks, "ses_dup", "bash"), before(t.hooks, "ses_dup", "bash")]);
  assert.equal(t.registered.length, 1);
  assert.equal(t.lookups.length, 1);
});

test("a guard that throws blocks a known PS session (fail closed) but not an ordinary one", async () => {
  const t = setup({ knownChildren: { ses_c: { kind: "child", run: "R", task: "t", attempt: 1 } }, guard: () => { throw new Error("bug"); }, sessions: { ses_o: {} } });
  await assert.rejects(before(t.hooks, "ses_c", "read"), /internal error/);
  await before(t.hooks, "ses_o", "read");
  assert.match(t.logs.join("\n"), /guard threw/);
});

test("the tool map handed in is exposed as hooks.tool", () => {
  const t = setup();
  assert.deepEqual(Object.keys(t.hooks.tool), ["ps_wait"]);
});

// ---- session.created: forks are marked at creation ----

test("session.created with a ps mark that the core does not know becomes a fork after a short grace period", async () => {
  const t = setup();
  await t.hooks.event({ event: F.sessionCreated("ses_f1", { metadata: { ps: MARK } }) });
  assert.deepEqual(t.registered, [], "not yet: the core may still be recording a child it just made");
  assert.equal(t.timers.length, 1);
  t.timers[0].fn();
  assert.deepEqual(t.registered, [{ sid: "ses_f1", meta: { ...MARK, via: "created" } }]);
});

test("session.created of a child the core recorded in the meantime is not turned into a fork", async () => {
  const t = setup();
  await t.hooks.event({ event: F.sessionCreated("ses_c9", { metadata: { ps: MARK } }) });
  t.known.set("ses_c9", { kind: "child", run: "R2", task: "t1", attempt: 1 }); // the core got its journal entry
  t.timers[0].fn();
  assert.deepEqual(t.registered, []);
});

test("session.created without a mark does nothing", async () => {
  const t = setup();
  await t.hooks.event({ event: F.sessionCreated("ses_plain") });
  assert.equal(t.timers.length, 0);
});

test("stop() cancels pending fork timers", async () => {
  const t = setup();
  await t.hooks.event({ event: F.sessionCreated("ses_f2", { metadata: { ps: MARK } }) });
  t.stop();
  assert.equal(t.timers[0].live, false);
});

// ---- events and chat.message reach the core ----

test("server events of sessions the core knows go through the event map into core.onRuntime; others are dropped", async () => {
  const t = setup({ owners: ["ses_a"] });
  await t.hooks.event({ event: F.statusBusy("ses_unrelated") });
  await t.hooks.event({ event: F.statusBusy("ses_a") });
  await t.hooks.event({ event: F.errorAborted("ses_a") });
  assert.deepEqual(t.runtimeEvents.map((e) => e.type), ["busy", "error"]);
  assert.equal(t.runtimeEvents[1].name, "MessageAbortedError");
});

test("chat.message reports message_stored with the server message id and user_message with the text (G24: output.message.id is always set)", async () => {
  const t = setup({ owners: ["ses_p"] });
  await t.hooks["chat.message"](
    { sessionID: "ses_p", agent: "Parallel-Sisyphus", messageID: "msg_caller1" },
    { message: { id: "msg_caller1", role: "user", time: { created: 777 } }, parts: [{ type: "text", text: "[PS#12] 확인 부탁" }] },
  );
  assert.deepEqual(t.runtimeEvents, [
    { sid: "ses_p", type: "message_stored", messageID: "msg_caller1", role: "user", t: 777 },
    { sid: "ses_p", type: "user_message", messageID: "msg_caller1", text: "[PS#12] 확인 부탁" },
  ]);
});

test("chat.message from a human (no caller id in input) still uses the stored message id; several text parts are joined and ignored ones skipped", async () => {
  const t = setup({ owners: ["ses_h"] });
  await t.hooks["chat.message"](
    { sessionID: "ses_h" },
    { message: { id: "msg_server1", time: {} }, parts: [{ type: "text", text: "첫째" }, { type: "text", text: "숨김", ignored: true }, { type: "file" }, { type: "text", text: "둘째" }] },
  );
  assert.equal(t.runtimeEvents[1].text, "첫째\n둘째");
  assert.equal(t.runtimeEvents[0].messageID, "msg_server1");
});

test("chat.message of a session the core does not know is not forwarded", async () => {
  const t = setup();
  await t.hooks["chat.message"]({ sessionID: "ses_plain" }, { message: { id: "msg_x1" }, parts: [{ type: "text", text: "hi" }] });
  assert.deepEqual(t.runtimeEvents, []);
});

test("chat.message tolerates malformed input", async () => {
  const t = setup();
  await t.hooks["chat.message"](undefined, undefined);
  await t.hooks["chat.message"]({}, {});
  assert.deepEqual(t.runtimeEvents, []);
});

// ---- shell.env (assumption A4) ----

test("shell.env removes the server password, user and address from the shell of a PS child", async () => {
  const t = setup({
    knownChildren: { ses_c: { kind: "child", run: "R", task: "t", attempt: 1 } },
    env: { OPENCODE_SERVER_PASSWORD: "secret", OPENCODE_SERVER_USERNAME: "opencode", PATH: "/bin", MY_URL: "http://127.0.0.1:14990/x" },
  });
  const output = { env: { OPENCODE_SERVER_PASSWORD: "secret", KEEP: "1" } };
  await t.hooks["shell.env"]({ cwd: "/p", sessionID: "ses_c", callID: "c1" }, output);
  assert.equal(output.env.KEEP, "1");
  assert.equal(output.env.OPENCODE_SERVER_PASSWORD, "", "present in the inherited base env: blanked, not just deleted");
  assert.equal(output.env.OPENCODE_SERVER_USERNAME, "");
  assert.equal(output.env.MY_URL, "", "a variable that holds the server address is blanked too");
  assert.equal(output.env.PATH, undefined, "other base variables are untouched");
});

test("shell.env also strips the variables for a fork found through the server lookup", async () => {
  const t = setup({ sessions: { ses_fork: { metadata: { ps: MARK } } }, env: { OPENCODE_SERVER_PASSWORD: "secret" } });
  const output = { env: {} };
  await t.hooks["shell.env"]({ cwd: "/p", sessionID: "ses_fork" }, output);
  assert.equal(output.env.OPENCODE_SERVER_PASSWORD, "");
});

test("shell.env leaves the shells of ordinary sessions and calls without a session alone", async () => {
  const t = setup({ sessions: { ses_plain: {} }, env: { OPENCODE_SERVER_PASSWORD: "secret" } });
  const a = { env: { X: "1" } };
  await t.hooks["shell.env"]({ cwd: "/p", sessionID: "ses_plain" }, a);
  assert.deepEqual(a.env, { X: "1" });
  const b = { env: { X: "1" } };
  await t.hooks["shell.env"]({ cwd: "/p" }, b);
  assert.deepEqual(b.env, { X: "1" });
});

test("shell.env leaves alone a session that only OWNS a run (isPsSession true, no profile)", async () => {
  const t = setup({ owners: ["ses_owner"], env: { OPENCODE_SERVER_PASSWORD: "secret" } });
  const out = { env: {} };
  await t.hooks["shell.env"]({ cwd: "/p", sessionID: "ses_owner" }, out);
  assert.deepEqual(out.env, {});
  assert.deepEqual(t.lookups, [], "an owner is known to the core: no server lookup either");
});

test("serverEnvNames: password and user always; OPENCODE_* url/host/port names; any variable holding the server host:port", () => {
  const names = serverEnvNames({ OPENCODE_SERVER_PASSWORD: "x", OPENCODE_API_URL: "u", OPENCODE_PORT: "1", OPENCODE_CONFIG: "c", OTHER: "see 127.0.0.1:14990 here", UNRELATED: "z" }, "http://127.0.0.1:14990/");
  assert.deepEqual(new Set(names), new Set(["OPENCODE_SERVER_PASSWORD", "OPENCODE_SERVER_USERNAME", "OPENCODE_API_URL", "OPENCODE_PORT", "OTHER"]));
});

// ---- usableTools ----

import { usableTools } from "../plugin-hooks.mjs";

test("usableTools drops definitions without an execute function and reports them, keeps the rest", () => {
  const logs = [];
  const good = { description: "d", args: {}, execute: async () => "ok" };
  const out = usableTools({ ps_a: good, ps_b: { description: "broken" }, ps_c: null }, (m) => logs.push(m));
  assert.deepEqual(Object.keys(out), ["ps_a"]);
  assert.equal(logs.length, 2);
  assert.deepEqual(usableTools(undefined), {});
});

// ---- F1-3: the omO environment prefix ----

test("F1-3: a clean command from the guard is written back to output.args.command (omO prefix removed), other args stay", async () => {
  const t = setup({
    knownChildren: { ses_child: { kind: "child", run: "R1", task: "v1", attempt: 1 } },
    guard: (sid, tool, args) => ({ allow: true, command: "git status --porcelain", seen: args.command }),
  });
  const output = { args: { command: "$env:CI='true'; git status --porcelain", description: "status", timeout: 5 } };
  await t.hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_child", callID: "c" }, output);
  assert.deepEqual(output.args, { command: "git status --porcelain", description: "status", timeout: 5 });
});

test("F1-3: a verdict without a clean command leaves the arguments alone; a refusal still throws", async () => {
  const t = setup({ knownChildren: { ses_child: { kind: "child", run: "R1", task: "w1", attempt: 1 } }, guard: () => ({ allow: true }) });
  const output = { args: { command: "$env:CI='true'; git status" } };
  await t.hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_child", callID: "c" }, output);
  assert.equal(output.args.command, "$env:CI='true'; git status");
  const t2 = setup({ knownChildren: { ses_child: { kind: "child", run: "R1", task: "w1", attempt: 1 } }, guard: () => ({ allow: false, reason: "no" }) });
  const out2 = { args: { command: "x" } };
  await assert.rejects(t2.hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_child", callID: "c" }, out2), /guard: no/);
  assert.equal(out2.args.command, "x");
});

// ---- F4-1: tool.execute.after hands the exit status and the output to the core ----

test("F4-1: tool.execute.after passes metadata.exit and the output text of a restricted session's bash call to noteToolDone", async () => {
  const t = setup({ knownChildren: { ses_child: { kind: "child", run: "R1", task: "v", attempt: 1 } } });
  const seen = [];
  t.core.noteToolDone = (sid, info) => seen.push({ sid, info });
  await t.hooks["tool.execute.after"]({ tool: "bash", sessionID: "ses_child", callID: "c", args: { command: "rg -n x" } }, { title: "rg", output: "rg: command not found\n", metadata: { exit: 127, output: "rg: command not found\n" } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].info.exit, 127);
  assert.match(seen[0].info.output, /command not found/);
  assert.equal(seen[0].info.command, "rg -n x");
  await t.hooks["tool.execute.after"]({ tool: "bash", sessionID: "ses_child", callID: "c", args: { command: "ls" } }, { output: "a" });
  assert.equal(seen[1].info.exit, undefined, "no exit field when the tool reported none");
});

// ---- F7-2: an abort adds its <shell_metadata> block at the END of a long output; the hook must keep that tail ----

test("F7-2: tool.execute.after keeps the tail of a long output, so the aborted marker still reaches noteToolDone", async () => {
  const t = setup({ knownChildren: { ses_child: { kind: "child", run: "R1", task: "v", attempt: 1 } } });
  const seen = [];
  t.core.noteToolDone = (sid, info) => seen.push(info);
  const text = `${"line\n".repeat(1000)}\n<shell_metadata>\nUser aborted the command\n</shell_metadata>`;
  await t.hooks["tool.execute.after"]({ tool: "bash", sessionID: "ses_child", callID: "c", args: { command: "node slow.mjs" } }, { output: text, metadata: { exit: null, output: text } });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].exit, undefined);
  assert.ok(seen[0].output.length <= 2100);
  assert.match(seen[0].output, /User aborted the command\n<\/shell_metadata>$/);
});
