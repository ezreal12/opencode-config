// Fix pass 4 (round-4 E2E, independent adversarial verifiers): regression tests at the public core interface.
//   F4-1  a declared verify command that never started (exit 126/127, "not recognized") is NOT run; exact matching only
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, peek } from "./fake-runtime.mjs";

const signalsOf = (events, name) => events.filter((e) => e.signal === name);
const journalKind = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const done = (h, runId, taskId, text = "ok") => h.core.report(sidOf(h, runId, taskId), { kind: "done", text });

const RG = 'rg -n "2026 우리 블로그" blog/posts/post-1.html blog/posts/post-2.html blog/posts/post-3.html';
const GIT = "git status --porcelain -- blog";

async function verifierSetup(commands, constraints = undefined) {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { verify: { commands, done_when: "clean" }, ...(constraints ? { constraints } : {}) });
  await done(h, runId, "a");
  await done(h, runId, "b");
  return { h, runId, verifier: sidOf(h, runId, "verify") };
}

// ------------------------------------------------------------------------------------------------ F4-1

test("F4-1: the real M4 round-4 case - rg exited 127 (command not found): it did not run, the verdict is unverified", async () => {
  const { h, runId, verifier } = await verifierSetup([RG, GIT]);
  h.core.noteToolDone(verifier, { tool: "bash", command: RG, exit: 127, output: "/usr/bin/bash: line 1: rg: command not found\n" });
  h.core.noteToolDone(verifier, { tool: "bash", command: GIT, exit: 0, output: "" });
  const refused = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "verify_commands_missing");
  assert.deepEqual(refused.missing, [RG]);
  assert.deepEqual(refused.not_started, [RG]);
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
  const result = signalsOf((await peek(h)).events, "verify_result")[0];
  assert.match(result.note, /^unverified: not run: /);
  assert.match(result.note, /could not start on this host/i);
  const journaled = h.journal.all().find((e) => e.kind === "signal" && e.signal === "verify_result");
  assert.deepEqual(journaled.missing, [RG]);
  assert.deepEqual(journaled.not_started, [RG]);
  assert.deepEqual(journaled.ran, [GIT]);
  assert.equal(h.core.snapshot(runId).verified, "unverified");
  const toolDone = journalKind(h, "attempt.tool_done").find((e) => e.command === RG);
  assert.equal(toolDone.exit, 127);
});

test("F4-1 / B8: exit 126 is not run either; exit 0 is a run; a non-zero test failure (exit 1) started but is failed_exit, not a run", async () => {
  const { h, verifier } = await verifierSetup(["npm test", "node a.js", "node b.js"]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test", exit: 1, output: "1 failing" });
  h.core.noteToolDone(verifier, { tool: "bash", command: "node a.js", exit: 126, output: "Permission denied" });
  h.core.noteToolDone(verifier, { tool: "bash", command: "node b.js", exit: 0 });
  const refused = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.deepEqual(refused.missing, ["npm test", "node a.js"]);
  assert.deepEqual(refused.not_started, ["node a.js"]);
  assert.deepEqual(refused.failed_exit, ["npm test"]);
});

test("F4-1: a PowerShell 'is not recognized' sample (exit 1, no exit 127) is not run; the same words in the output of a command that exited 0 are not", async () => {
  const ps = "rg : The term 'rg' is not recognized as the name of a cmdlet, function, script file, or operable program.\nCheck the spelling of the name";
  const { h, verifier } = await verifierSetup(["rg -n foo src", "git log --oneline"]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "rg -n foo src", exit: 1, output: ps });
  h.core.noteToolDone(verifier, { tool: "bash", command: "git log --oneline", exit: 0, output: "abc fix: command not found message\n" });
  const refused = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.deepEqual(refused.missing, ["rg -n foo src"]);
  assert.deepEqual(refused.not_started, ["rg -n foo src"]);
  const cmd = await verifierSetup(["foo --x"]);
  cmd.h.core.noteToolDone(cmd.verifier, { tool: "bash", command: "foo --x", output: "'foo' is not recognized as an internal or external command," });
  assert.deepEqual((await cmd.h.core.report(cmd.verifier, { kind: "done", text: "ok" })).not_started, ["foo --x"]);
});

test("F4-1: a started command without an exit code (older hooks) still counts as run", async () => {
  const { h, verifier } = await verifierSetup(["npm test"]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test" });
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
  assert.equal(h.core.snapshot("run1").verified, true);
});

test("F4-1: a command that failed to start once and was run again successfully counts as run", async () => {
  const { h, verifier } = await verifierSetup(["npm test"]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test", exit: 127 });
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test", exit: 0 });
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
});

test("F4-1: declared commands are matched EXACTLY - a superstring does not count", async () => {
  const { h, verifier } = await verifierSetup(["git status --short"]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "git status --short --ignored", exit: 0 });
  const refused = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.deepEqual(refused.missing, ["git status --short"]);
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
  const result = h.journal.all().find((e) => e.kind === "signal" && e.signal === "verify_result");
  assert.deepEqual(result.ran, []);
  assert.deepEqual(result.ran_instead, ["git status --short --ignored"]);
});

test("F4-1: exact matching ignores surrounding whitespace", async () => {
  const { h, verifier } = await verifierSetup(["git status --short"]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "  git status --short  ", exit: 0 });
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
});

test("F4-1: attempt.tool_done journals the exit code and the not_started flag (replay input)", async () => {
  const { h, verifier } = await verifierSetup([RG]);
  h.core.noteToolDone(verifier, { tool: "bash", command: RG, exit: 127 });
  h.core.noteToolDone(verifier, { tool: "bash", command: "git status", exit: 0 });
  const [a, b] = journalKind(h, "attempt.tool_done");
  assert.equal(a.not_started, true);
  assert.equal(a.exit, 127);
  assert.equal(b.not_started, undefined);
  const refused = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.deepEqual(journalKind(h, "attempt.verify_refused")[0].not_started, [RG]);
  assert.deepEqual(refused.not_started, [RG]);
});

// ------------------------------------------------------------------------------------------------ F4-3

const S = 1000;
const QUIET = { control_unseen_after: 60 * S, stall_after: 36_000 * S, report_every: 36_000 * S, ask_timeout: 36_000 * S, idle_grace: 36_000 * S, orchestrator_max_silence: 36_000 * S };
const unseenOf = (h) => h.journal.all().filter((e) => e.kind === "signal" && e.signal === "control_unseen");

test("F4-3: a note to a child that is blocked in ps_ask (it rides the answer, nothing is sent) is reported as control_unseen after 60 s - M3 round 4 control #7", async () => {
  const h = createHarness({ limits: QUIET });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const asking = h.core.ask(a, { question: "may I?", timeoutMs: 36_000 * S });
  await h.advance(1 * S, 1 * S);
  const res = await h.core.control("root", run, "a", "note", "wait for the answer");
  assert.equal(res.delivered, "queued", "nothing is sent: the note rides the answer");
  await h.advance(50 * S, 5 * S);
  assert.equal(unseenOf(h).length, 0);
  await h.advance(20 * S, 5 * S);
  assert.equal(unseenOf(h).length, 1);
  assert.equal(unseenOf(h)[0].cls, "info");
  assert.equal(unseenOf(h)[0].task, "a");
  assert.match(unseenOf(h)[0].note, /^note #\d+ not yet seen by a, child is /);
  await h.advance(300 * S, 10 * S);
  assert.equal(unseenOf(h).length, 1, "once");
  assert.deepEqual(h.fake.aborted(), [], "nothing is aborted");
  void asking;
});

test("F4-3: an answer by prompt to a child that does not take it in (inside a model call) is reported as control_unseen - M3 round 4 control #8", async () => {
  const h = createHarness({ limits: QUIET });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.core.report(a, { kind: "blocked", text: "which way?" });
  const res = await h.core.control("root", run, "a", "answer", "B");
  assert.equal(res.delivered, "prompt");
  await h.fake.emit({ sid: a, type: "busy" });
  await h.fake.emit({ sid: a, type: "message_stored", role: "assistant", messageID: "msg_open_x", t: h.clock.now() });
  await h.advance(50 * S, 5 * S);
  assert.equal(unseenOf(h).length, 0);
  await h.advance(20 * S, 5 * S);
  assert.equal(unseenOf(h).length, 1);
  assert.match(unseenOf(h)[0].note, /^answer #\d+ not yet seen by a, child is inside a model call for \d+s$/);
  await h.advance(300 * S, 10 * S);
  assert.equal(unseenOf(h).length, 1, "once");
});

test("F4-3: a note that rides the answer and is used in time is never reported", async () => {
  const h = createHarness({ limits: QUIET });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const asking = h.core.ask(a, { question: "may I?", timeoutMs: 36_000 * S });
  await h.advance(1 * S, 1 * S);
  await h.core.control("root", run, "a", "note", "wait");
  await h.advance(10 * S, 5 * S);
  await h.core.control("root", run, "a", "answer", "yes");
  await asking;
  await h.core.report(a, { kind: "progress", text: "going on" });
  await h.advance(200 * S, 10 * S);
  assert.equal(unseenOf(h).length, 0);
});

// ------------------------------------------------------------------------------------------------ F4-4

test("F4-4 -> F5-A1: the same-task pull-forward is gone - with an output cap the immediate event comes first and the older progress of the same task is carried over in seq order (M1 round 5 #254)", async () => {
  const h = createHarness({ limits: { output_cap: 100, progress_batch: 5 * S, merge_window: 1 } });
  const run = await startRun(h, [T("w01"), T("w02"), T("w03")]);
  const [w01, w02, w03] = ["w01", "w02", "w03"].map((t) => sidOf(h, run, t));
  await h.core.report(w02, { kind: "progress", text: "p-w02" });
  await h.advance(20 * S, 5 * S);
  await h.core.report(w01, { kind: "failed", text: "f-w01" });
  await h.core.report(w03, { kind: "failed", text: "f-w03" });
  await h.core.report(w02, { kind: "done", text: "d-w02" });
  const order = [];
  for (let i = 0; i < 8; i++) {
    const res = await h.core.wait("root", { timeoutMs: 1000 });
    for (const e of res.events) order.push(`${e.task}:${e.signal}`);
    if (!res.remaining) break;
  }
  assert.deepEqual(order, ["w01:failed", "w03:failed", "w02:done", "null:run_done", "w02:progress"], "class first, then seq; nothing is pulled forward");
});

// ------------------------------------------------------------------------------------------------ F4-5

test("F4-5: wave numbers in every agent-visible text are 1-based like the ps_plan table (first wave = 1)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("c"), T("b", { after: ["a", "c"] })]);
  const first = h.fake.promptsTo(sidOf(h, run, "a"))[0].text;
  assert.match(first, /\[task a\] wave 1 /);
  assert.doesNotMatch(first, /wave 0/);
  await done(h, run, "a");
  await done(h, run, "c");
  const second = h.fake.promptsTo(sidOf(h, run, "b"))[0].text;
  assert.match(second, /\[task b\] wave 2 /);
  const note = h.journal.all().find((e) => e.kind === "signal" && e.signal === "wave_done").note;
  assert.match(note, /^wave 1 done/);
});

test("F4-4: when the run is already over, a ps_wait still reads the already-announced events once (consumed) and ends at once", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await h.fake.emit({ sid: "root", type: "busy" });
  await done(h, run, "a");
  await done(h, run, "b");
  await h.advance(5 * S, S);
  assert.ok(h.fake.promptsTo("root").some((p) => p.noReply), "announced by noReply");
  const res = await h.core.wait("root", { runId: run, timeoutMs: 600 * S });
  assert.ok(res.events.some((e) => e.signal === "run_done"));
  assert.ok(res.events.every((e) => e.alreadyNotified || e.signal === "run_done"));
  assert.ok(journalKind(h, "consumed").length >= 1, "the announced events are consumed");
  const again = await h.core.wait("root", { runId: run, timeoutMs: 600 * S });
  assert.equal(again.reason, "finished");
});

// ------------------------------------------------------------------------------------------------ F4-6

test("F4-6: an undeclared verify command runs now (bash is open); a forbid_commands refusal names the pattern, never a profile", async () => {
  const { h, verifier } = await verifierSetup(["npm test"], { forbid_commands: ["node *"] });
  const res = h.core.guard(verifier, "bash", { command: "node scripts/verify_slow.mjs archive/2026-08" });
  assert.equal(res.allow, false);
  assert.match(res.reason, /forbidden command pattern/);
  assert.match(res.reason, /node \*/);
  assert.doesNotMatch(res.reason, /profile|allow list/);
  const open = await verifierSetup(["npm test"]);
  assert.equal(open.h.core.guard(open.verifier, "bash", { command: "node scripts/verify_slow.mjs archive/2026-08" }).allow, true, "without a forbid rule the command runs");
});

test("F4-6: a read-profile task may run any bash command; the old read/grep refusal is gone", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const res = h.core.guard(sidOf(h, run, "a"), "bash", { command: "node scripts/x.mjs" });
  assert.equal(res.allow, true);
  assert.equal(res.reason, undefined);
});

test("F4-6: grep runs in every form, redirects and pipes included", async () => {
  const { h, verifier } = await verifierSetup(["npm test"]);
  assert.equal(h.core.guard(verifier, "bash", { command: 'grep -rn "2026 우리 블로그" blog/posts' }).allow, true);
  assert.equal(h.core.guard(verifier, "bash", { command: "grep -n foo a.txt > out.txt" }).allow, true);
  assert.equal(h.core.guard(verifier, "bash", { command: "grep -n foo a.txt | head" }).allow, true);
  const run = await startRun(h, [T("x"), T("y")]);
  assert.equal(h.core.guard(sidOf(h, run, "x"), "bash", { command: "grep -c foo README.md" }).allow, true);
});

test("F4-6: bash is open, so ps_plan no longer warns about an undeclared verify command", async () => {
  const h = createHarness();
  const task = T("vv", { profile: "verify", agent: "verifier", prompt: "Check the archive.\n- node scripts/verify_slow.mjs archive/2026-08\n- git status --short\nThen report." });
  const planned = await h.core.plan("root", { objective: "x", max_concurrent: 2, tasks: [T("a"), T("b"), task], verify: { commands: ["npm test"], done_when: "ok" } });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal((planned.warnings ?? []).filter((w) => w.code === "verify_command_undeclared").length, 0);
});

test("F4-6: no warning when the command line IS declared; read tasks are not judged", async () => {
  const h = createHarness();
  const cmd = "node scripts/verify_slow.mjs archive/2026-08";
  const planned = await h.core.plan("root", { objective: "x", max_concurrent: 2, tasks: [T("a", { prompt: `run ${"\n"}- ${cmd}` }), T("vv", { profile: "verify", agent: "verifier", prompt: `Run:\n- ${cmd}` })], verify: { commands: [cmd], done_when: "ok" } });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal((planned.warnings ?? []).filter((w) => w.code === "verify_command_undeclared").length, 0);
});

// ------------------------------------------------------------------------------------------------ F4-2

const OC_REFUSAL = "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [{}]";

test("F4-2: a tool refusal by OpenCode's permission layer is journaled as attempt.denied {denial:'opencode_rule'}, seen in verify_result.denied_cmds, and is no violation", async () => {
  const { h, runId, verifier } = await verifierSetup(["npm test"]);
  const cmd = "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'";
  await h.fake.emit({ sid: verifier, type: "tool_denied", tool: "bash", command: cmd, error: OC_REFUSAL });
  const rec = journalKind(h, "attempt.denied");
  assert.equal(rec.length, 1);
  assert.equal(rec[0].denial, "opencode_rule");
  assert.equal(rec[0].tool, "bash");
  assert.equal(rec[0].subject, cmd);
  assert.match(rec[0].reason, /specified a rule/);
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test", exit: 0 });
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
  const result = h.journal.all().find((e) => e.kind === "signal" && e.signal === "verify_result");
  assert.deepEqual(result.denied_cmds, [cmd]);
  assert.equal(result.note, "passed", "a refusal by OpenCode does not make the verification fail");
  const done = h.journal.all().find((e) => e.kind === "attempt.report" && e.report === "done");
  assert.doesNotMatch(String(done.summary), /denied by the guard/, "not counted into the guard's blocked count");
  assert.equal(h.core.snapshot(runId).problems ?? null, null);
});

test("F4-2: the advertised bookkeeping form is ONE plain git command (no `--` followed by a dot)", async () => {
  const { h, verifier } = await verifierSetup(["npm test"]);
  const prompt = h.fake.promptsTo(verifier)[0].text;
  assert.doesNotMatch(prompt, /-- \. ':!/, "OpenCode's PowerShell splitting turns `. ':!...'` into a dot-source node that its catch-all rule refuses");
  assert.match(prompt, /':!\.omo'/);
});

import { PROBE } from "./fixtures/opencode-permission-probe.mjs";
import { BOOKKEEPING_STATUS_FORM } from "../core.mjs";

test("F4-2 (live probe fixture): the form the plugin advertises was ALLOWED by the real stack in both shell modes and both profiles; the older `-- . ':!...'` form was refused by OpenCode in PowerShell mode", async () => {
  const OLD = "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'";
  for (const shell of ["bash", "powershell"]) for (const profile of ["verify", "read"]) {
    const row = PROBE.find((r) => r.shell === shell && r.profile === profile && r.command === BOOKKEEPING_STATUS_FORM);
    assert.ok(row, `probed: ${shell}/${profile}`);
    assert.equal(row.verdict, "ALLOWED", `${shell}/${profile}`);
    const old = PROBE.find((r) => r.shell === shell && r.profile === profile && r.command === OLD);
    assert.equal(old.verdict, shell === "powershell" ? "REFUSED_BY_OPENCODE_RULE" : "ALLOWED", `old form ${shell}/${profile}`);
  }
  const refused = PROBE.find((r) => r.shell === "powershell" && r.command === OLD);
  assert.match(refused.evaluated[0], /^bash pattern="\. ':!\.omo'/, "OpenCode judged a node that starts with a dot");
  assert.ok(!BOOKKEEPING_STATUS_FORM.includes("-- ."));
});

test("F4-2: the advertised form is accepted by the plugin's own guard for read and verify children, and the verify prompt carries it", async () => {
  const { h, verifier } = await verifierSetup(["npm test"]);
  assert.equal(h.core.guard(verifier, "bash", { command: BOOKKEEPING_STATUS_FORM }).allow, true);
  const run = await startRun(h, [T("x"), T("y")]);
  assert.equal(h.core.guard(sidOf(h, run, "x"), "bash", { command: BOOKKEEPING_STATUS_FORM }).allow, true);
  assert.equal(h.core.guard(verifier, "bash", { command: "echo hi" }).allow, true, "bash is open now");
  assert.ok(h.fake.promptsTo(verifier)[0].text.includes(BOOKKEEPING_STATUS_FORM));
});

// ------------------------------------------------------------------------------------------------ C4-5 (found by the checker fix): work time while paused AND waiting for the parent

test("F4-5b: work time of a node that is paused while it waits for its parent stands still (the pause and the waiting_parent time were subtracted twice: M3 round 4, m01 78 s -> 45 s)", async () => {
  const h = createHarness({ limits: QUIET });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const work = () => h.core.view("root", { mode: "status", runId: run }).data.nodes.find((n) => n.id === "a").workMs;
  await h.advance(10 * S, S);
  await h.core.report(a, { kind: "blocked", text: "which way?" }); // waiting for the parent from now on
  assert.equal(work(), 10 * S);
  await h.advance(20 * S, S);
  assert.equal(work(), 10 * S, "waiting_parent time is not work time");
  await h.core.control("root", run, "a", "pause");
  const atPause = work();
  assert.equal(atPause, 10 * S);
  await h.advance(100 * S, 10 * S);
  assert.equal(work(), atPause, "stands still while paused");
  await h.core.control("root", run, "a", "resume");
  await h.advance(30 * S, 5 * S);
  assert.equal(work(), atPause, "still waiting for the parent after the resume");
  await h.core.control("root", run, "a", "answer", "B");
  await h.advance(10 * S, S);
  assert.ok(Math.abs(work() - 20 * S) <= 1000, `10 s before + 10 s after the answer, got ${work()}`);
});
