// Fix pass 6 (real E2E round 6, checklist v2): regression tests at the public core interface.
//   P-1  forbid_commands variants (guard, permission rules, post-scan)
//   P1   in-flight control releases ps_wait / ps_ask
//   P2   done refusals: freshness only for write tasks, journal record, touched()
//   P3   verify_result points at the failed verifier
//   P-c  commData leak, carry-over batch
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, P, startRun, sidOf, taskOf, settle } from "./fake-runtime.mjs";
import { profileRules } from "../core.mjs";

const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const signals = (h, signal) => kinds(h, "signal").filter((e) => e.signal === signal);
const S = 1000;

// ------------------------------------------------------------------------------------------------ P-1

const PUSH_VARIANTS = [
  "git push", "git  push origin main", "git\tpush", "git -C blog push", "git -C blog push origin main", "git -c x=y push", "git --git-dir=.git push", "git --git-dir .git --work-tree . push",
  "git --no-pager push", "git -P push", "git.exe push", "GIT.EXE push", '"git" push', "git 'push'", '"C:\\Program Files\\Git\\cmd\\git.exe" -C x push',
  "cd blog; git push", "cd blog && git -C . push", "false || git.exe push", "echo a | git push", "echo a\ngit push", "(git push)", "echo $(git push)",
  'bash -c "git push"', "sh -c 'git -C x push'", "cmd /c git push", 'powershell -NoProfile -Command "git -C x push"', "env X=1 git push", "sudo git push", "git -c alias.p=push p",
];

test("P-1: forbid_commands [git push] stops every variant (git global options, git.exe, spaces, quotes, wrappers, chains, newline) for a write child", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["git push"] } });
  const w = sidOf(h, run, "w");
  for (const command of PUSH_VARIANTS) assert.equal(h.core.guard(w, "bash", { command }).allow, false, command);
  for (const command of ["git status", "git --no-pager diff", "git log --grep push"]) {
    assert.equal(h.core.guard(w, "bash", { command }).allow, true, command);
  }
  // Roleless: bash is open, so harmless forms that carry no forbidden command now run (they are not an allowlist refusal).
  for (const command of ["git -C blog status", "git.exe log --oneline", "echo push", 'git commit -m "update push docs"']) {
    assert.equal(h.core.guard(w, "bash", { command }).allow, true, command);
  }
  assert.equal(signals(h, "scope_violation").length, PUSH_VARIANTS.length, "each refusal is journaled as a blocked scope_violation");
});

test("P-1: the same variants are refused for a read child with a forbid list (it never gets as far as the allow list)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("w", { profile: "write", write_scope: ["src/**"] })], { constraints: { forbid_commands: ["git push"] } });
  const r = sidOf(h, run, "r");
  const verdict = h.core.guard(r, "bash", { command: "git -C blog push" });
  assert.equal(verdict.allow, false);
  assert.match(verdict.reason, /forbidden/);
});

test("P-1: a pattern with a wildcard and a non-git command are normalized as well (rm -rf, npm publish)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["rm -rf*", "npm publish*"] } });
  const w = sidOf(h, run, "w");
  for (const command of ["/bin/rm   -rf build", "cd x && rm  -rf y", '"rm" -rf z', "npm.cmd publish", 'bash -c "npm  publish --tag x"', "sudo npm publish"]) {
    assert.equal(h.core.guard(w, "bash", { command }).allow, false, command);
  }
  // Roleless: bash is open, so a form that does not match the forbid pattern runs.
  const harmlessRm = h.core.guard(w, "bash", { command: "rm file.txt" });
  assert.equal(harmlessRm.allow, true);
});

test("P-1: a child plan inherits the forbid list and cannot loosen it: the variants stay denied in a sub-run", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")], { constraints: { forbid_commands: ["git push"] } });
  const o = sidOf(h, run1, "o");
  const planned = await h.core.plan(o, P([T("w", { profile: "write", write_scope: ["src/**"] }), T("x")], { constraints: { forbid_commands: [] } }));
  assert.equal(planned.ok, true);
  const started = await h.core.start(o, planned.planId);
  const w = sidOf(h, started.runId, "w");
  assert.equal(h.core.guard(w, "bash", { command: "git -C blog push" }).allow, false);
  assert.equal(h.core.guard(w, "bash", { command: "git.exe push" }).allow, false);
});

test("P-1: the session permission rules carry derived deny patterns after the allows (git.exe, git global options)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["git push"] } });
  const rules = h.fake.sessions.find((s) => s.id === sidOf(h, run, "w")).permission;
  const denied = rules.filter((r) => r.permission === "bash" && r.action === "deny").map((r) => r.pattern);
  for (const pattern of ["*git push*", "*git.exe push*", "*git -* push*", "*git.exe -* push*"]) assert.ok(denied.includes(pattern), pattern);
  const lastAllow = rules.map((r, i) => (r.action === "allow" ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  assert.ok(rules.findIndex((r) => r.pattern === "*git.exe push*") > lastAllow, "forbid rules come after every allow");
  assert.deepEqual(profileRules(T("a", { profile: "write" }), { forbid_commands: ["*rollback*"] }).at(-1), { permission: "bash", pattern: "*rollback*", action: "deny" });
});

test("P-1: post-scan - an executed forbidden command that the guard did not see is journaled as a (not blocked) scope_violation", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["git push"] } });
  const w = sidOf(h, run, "w");
  h.core.noteToolDone(w, { tool: "bash", command: "git status" });
  assert.equal(signals(h, "scope_violation").length, 0);
  h.core.noteToolDone(w, { tool: "bash", command: "git -C blog push origin main", exit: 0 });
  const [violation] = signals(h, "scope_violation");
  assert.ok(violation, "the violation is recorded");
  assert.equal(violation.blocked, false, "it ran: this is an open problem, not information");
  assert.match(violation.note, /executed/);
  assert.match(violation.note, /git -C blog push/);
  assert.equal(taskOf(h, run, "w").state, "active");
});

// ------------------------------------------------------------------------------------------------ P1

const resolvesNow = async (promise) => Promise.race([promise, settle(5).then(() => "blocked")]);

async function twoTasks(h) {
  const run = await startRun(h, [T("a"), T("b")]);
  return { run, a: sidOf(h, run, "a"), b: sidOf(h, run, "b") };
}

test("P1: a redirect that went out as a prompt (no waiter then) releases the child's NEXT ps_wait at once", async () => {
  const h = createHarness();
  const { run, a } = await twoTasks(h);
  const sent = await h.core.control("root", run, "a", "redirect", "do X instead");
  assert.equal(sent.delivered, "prompt_redirect", "no waiter: the message went out as a prompt");
  const res = await resolvesNow(h.core.wait(a, { timeoutMs: 600 * S }));
  assert.notEqual(res, "blocked", "the wait did not block");
  assert.equal(res.reason, "parent_message");
  assert.deepEqual(res.events, []);
  assert.match(res.note, new RegExp(`부모 지시 #${sent.cseq} 이 세션에 있다`));
});

test("P1: a busy-child ask that went out as noReply releases ps_wait and ps_ask too", async () => {
  const h = createHarness();
  const { run, a, b } = await twoTasks(h);
  await h.fake.emit({ sid: a, type: "busy" });
  await h.fake.emit({ sid: b, type: "busy" });
  const sentA = await h.core.control("root", run, "a", "ask", "what is the status?");
  const sentB = await h.core.control("root", run, "b", "ask", "and yours?");
  assert.equal(sentA.delivered, "noReply");
  assert.equal(sentB.delivered, "noReply");
  const waited = await resolvesNow(h.core.wait(a, { timeoutMs: 600 * S }));
  assert.equal(waited.reason, "parent_message");
  const asked = await resolvesNow(h.core.ask(b, { question: "may I?" }));
  assert.notEqual(asked, "blocked");
  assert.equal(asked.answer, null);
  assert.equal(asked.parentMessage, true);
  assert.equal(signals(h, "question").length, 0, "the question was not asked (nothing for the parent to answer)");
});

test("P1: a control the child already took in (control.seen) does not release", async () => {
  const h = createHarness();
  const { run, a } = await twoTasks(h);
  await h.core.control("root", run, "a", "redirect", "do X instead");
  await h.fake.ack(a);
  await h.fake.assistantStep(a, {});
  const state = await resolvesNow(h.core.wait(a, { timeoutMs: 30 * S }));
  assert.equal(state, "blocked", "an ordinary wait");
  h.clock.jump(31 * S);
});

test("P1: a paused child is not released by an in-flight control (it gets reason=paused)", async () => {
  const h = createHarness();
  const { run, a } = await twoTasks(h);
  await h.core.control("root", run, "a", "redirect", "do X instead");
  await h.core.control("root", run, "a", "pause");
  const res = await resolvesNow(h.core.wait(a, { timeoutMs: 600 * S }));
  assert.equal(res.reason, "paused");
});

test("P1: the release is limited (3 per message) so a child cannot spin on a message that stays unread", async () => {
  const h = createHarness();
  const { run, a } = await twoTasks(h);
  await h.core.control("root", run, "a", "redirect", "do X instead");
  const reasons = [];
  for (let i = 0; i < 3; i++) reasons.push((await resolvesNow(h.core.wait(a, { timeoutMs: 600 * S }))).reason ?? "blocked");
  assert.deepEqual(reasons, ["parent_message", "parent_message", "parent_message"]);
  assert.equal(await resolvesNow(h.core.wait(a, { timeoutMs: 30 * S })), "blocked", "the 4th call waits normally");
  h.clock.jump(31 * S);
});

// ------------------------------------------------------------------------------------------------ P-c carry-over

test("P-c: a batched event the cap left behind is returned by the NEXT ps_wait at once, not after a new batch timer", async () => {
  const h = createHarness({ limits: { merge_window: 1 } });
  const run = await startRun(h, [T("a"), T("b"), T("c")]);
  const [a, b, c] = ["a", "b", "c"].map((t) => sidOf(h, run, t));
  await h.core.report(a, { kind: "progress", text: "pa " + "x".repeat(700) });
  h.clock.jump(5);
  await h.core.report(b, { kind: "progress", text: "pb " + "y".repeat(700) });
  h.clock.jump(29 * S);
  await h.core.report(c, { kind: "progress", text: "pc " + "z".repeat(700) }); // young: 1 s from now it is still a few seconds short of the batch time
  const first = h.core.wait("root", { timeoutMs: 600 * S });
  h.clock.jump(1.5 * S);
  const got = await resolvesNow(first);
  assert.notEqual(got, "blocked");
  assert.equal(got.events.length, 2, "the cap holds two 700-character reports");
  assert.equal(got.remaining, 1);
  const next = await resolvesNow(h.core.wait("root", { timeoutMs: 600 * S }));
  assert.notEqual(next, "blocked", "the carried-over event does not wait for a new batch timer");
  assert.ok(next.events.some((e) => /^pc /.test(e.note)));
});

// ------------------------------------------------------------------------------------------------ P2

import { replayEvents } from "../core.mjs";

const doneWith = (h, run, id, extra = {}) => h.core.report(sidOf(h, run, id), { kind: "done", text: "ok", ...extra });

test("P2: freshness is checked for write tasks only: a read or verify task with an OLD artifact is accepted (existence only)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r", { artifacts: ["docs/old.md"] }), T("v", { profile: "verify", artifacts: ["archive/2026-08"] }), T("w", { profile: "write", write_scope: ["out/**"] })]);
  h.fs.touch("docs/old.md", h.clock.now() - 3600 * S);
  h.fs.touch("archive/2026-08", h.clock.now() - 3600 * S);
  await h.advance(5 * S, S);
  assert.equal((await doneWith(h, run, "r")).ok, true, "read task, stale artifact");
  assert.equal((await doneWith(h, run, "v")).ok, true, "verify task, stale directory artifact");
});

test("P2: a missing artifact is refused for every profile", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r", { artifacts: ["none/a"] }), T("v", { profile: "verify", artifacts: ["none/b"] }), T("w", { profile: "write", write_scope: ["out/**"], artifacts: ["out/none"] })]);
  for (const id of ["r", "v", "w"]) {
    const refused = await doneWith(h, run, id);
    assert.equal(refused.error, "artifact_missing", id);
    assert.equal(refused.missing.length, 1, id);
    assert.equal(refused.stale, undefined, `${id}: absent is not stale`);
  }
});

test("P2: a write task whose artifact was NOT touched in this attempt is refused, the refusal is journaled with the stale list, and replay keeps it", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["out/**"], artifacts: ["out/a.txt", "out/b.txt"] }), T("b")]);
  const started = h.clock.now();
  h.fs.touch("out/a.txt", started - 60 * S);
  h.fs.touch("out/b.txt", started + 1);
  await h.advance(5 * S, S);
  const refused = await doneWith(h, run, "w");
  assert.equal(refused.error, "artifact_missing");
  assert.deepEqual(refused.stale, ["out/a.txt"]);
  const records = kinds(h, "attempt.report_refused");
  assert.equal(records.length, 1);
  assert.equal(records[0].error, "artifact_missing");
  assert.deepEqual(records[0].stale, ["out/a.txt"]);
  assert.deepEqual(records[0].missing, ["out/a.txt"]);
  assert.equal(records[0].run, run);
  assert.ok(records[0].attempt);
  const replayed = replayEvents(h.journal.all());
  assert.equal(replayed.attempts.get(records[0].attempt).reportRefusals.length, 1, "replay includes the refusal");
});

test("P2: a write task that MOVED an old file in (old mtime, new ctime: touched() is newer than the attempt start) is accepted", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["archive/**"], artifacts: ["archive/2026-08/post.html"] }), T("b")]);
  await h.advance(5 * S, S);
  h.fs.touch("archive/2026-08/post.html", h.clock.now()); // the port reports max(mtime=2020, ctime=now)
  assert.equal((await doneWith(h, run, "w")).ok, true);
});

test("P2: a directory artifact of a write task counts as touched when an entry was added (the port includes the direct entries); untouched it is refused", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["archive/**"], artifacts: ["archive/2026-08"] }), T("b")]);
  const started = h.clock.now();
  h.fs.touch("archive/2026-08", started - 3600 * S);
  await h.advance(5 * S, S);
  assert.deepEqual((await doneWith(h, run, "w")).stale, ["archive/2026-08"]);
  h.fs.touch("archive/2026-08", h.clock.now());
  assert.equal((await doneWith(h, run, "w")).ok, true);
});

test("P2: an orchestrate task uses existence only", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"], artifacts: ["src/x"] }), T("b")]);
  h.fs.touch("src/x", h.clock.now() - 3600 * S);
  await h.advance(5 * S, S);
  assert.equal((await doneWith(h, run, "o")).ok, true);
});

test("P2: ps_plan warns artifacts_on_read_profile for a read or verify task that declares artifacts", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([T("r", { artifacts: ["a.md"] }), T("v", { profile: "verify", artifacts: ["b"] }), T("w", { profile: "write", write_scope: ["out/**"], artifacts: ["out/c"] })]));
  assert.equal(planned.ok, true);
  const warned = planned.warnings.filter((w) => w.code === "artifacts_on_read_profile").map((w) => w.task).sort();
  assert.deepEqual(warned, ["r", "v"]);
  const quiet = await h.core.plan("root", P([T("w", { profile: "write", write_scope: ["out/**"], artifacts: ["out/c"] }), T("r")]));
  assert.ok(!(quiet.warnings ?? []).some((w) => w.code === "artifacts_on_read_profile"));
});

test("P2: the fs port may offer only the old `mtime` (compat) - the core still reads it", async () => {
  const h = createHarness();
  delete h.fs.touched;
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["out/**"], artifacts: ["out/a.txt"] }), T("b")]);
  h.fs.touch("out/a.txt", h.clock.now() - 60 * S);
  assert.equal((await doneWith(h, run, "w")).error, "artifact_missing");
});

test("P2: the integration re-check is existence only: an artifact whose time looks old by then does not fail the run, a deleted one does", async () => {
  async function finish(after) {
    const h = createHarness();
    const run = await startRun(h, [T("w", { profile: "write", write_scope: ["out/**"], artifacts: ["out/a.md"] }), T("b")]);
    h.fs.touch("out/a.md", h.clock.now() + 1);
    await doneWith(h, run, "w");
    after(h);
    await doneWith(h, run, "b");
    await h.advance(10 * S, S);
    return h.core.snapshot(run).state;
  }
  assert.equal(await finish((h) => h.fs.touch("out/a.md", h.clock.now() - 3600 * S)), "done_unverified");
  assert.equal(await finish((h) => h.fs.files.delete("out/a.md")), "failed");
});

// ------------------------------------------------------------------------------------------------ P3

test("P3: verify_result names the FAILED verifier (v2), not the first one (v1) that passed", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b"), T("v1", { profile: "verify", after: ["a", "b"] }), T("v2", { profile: "verify", after: ["a", "b"] })]);
  await doneWith(h, run, "a");
  await doneWith(h, run, "b");
  await h.advance(5 * S, S);
  await doneWith(h, run, "v1");
  await h.core.report(sidOf(h, run, "v2"), { kind: "failed", text: "does not hold" });
  await h.advance(10 * S, S);
  const result = signals(h, "verify_result").at(-1);
  assert.ok(result, "a verify_result was journaled");
  assert.equal(result.task, "v2");
  assert.match(result.note, /failed/);
});

test("P3: all verifiers done: the first verifier stays the task of the result", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b"), T("v1", { profile: "verify", after: ["a", "b"] }), T("v2", { profile: "verify", after: ["a", "b"] })]);
  await doneWith(h, run, "a");
  await doneWith(h, run, "b");
  await h.advance(5 * S, S);
  await doneWith(h, run, "v1");
  await doneWith(h, run, "v2");
  await h.advance(10 * S, S);
  assert.equal(signals(h, "verify_result").at(-1).task, "v1");
});

// ------------------------------------------------------------------------------------------------ P-c commData

test("P-c: the conducting child's comm view does not show its ancestor's refused control (root -> sub-run) - root still sees it", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const o = sidOf(h, run1, "o");
  const run2 = await startRun(h, [T("c1"), T("c2")], {}, o);
  const rejected = await h.core.control("root", run2, "c1", "note", "from the grandparent");
  assert.equal(rejected.ok, false, "root does not own run2");
  const ownControl = await h.core.control(o, run2, "c1", "note", "from the conductor");
  assert.equal(ownControl.ok, true);
  const mine = h.core.view(o, { mode: "comm", runId: run2 });
  assert.equal(mine.ok, true);
  assert.ok(!mine.data.entries.some((e) => /거부/.test(e.signal)), `the conductor does not see root's refusal: ${JSON.stringify(mine.data.entries)}`);
  assert.ok(mine.data.entries.some((e) => e.signal === "note" && e.by === "parent"), "its own control to its child is there");
  const top = h.core.view("root", { mode: "comm" });
  assert.ok(top.data.entries.some((e) => /거부/.test(e.signal)), "root sees everything below it, including its own refusal");
});
