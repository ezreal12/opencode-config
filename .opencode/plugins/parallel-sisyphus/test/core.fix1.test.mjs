// Fix pass 1 (real `opencode run` E2E round 1, M1/M2/M4): regression tests at the public core interface.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, P, startRun, sidOf, peek, settle } from "./fake-runtime.mjs";
import { omoRewrite, SHELLS } from "./fixtures/omo-prefix.mjs";

// ---------------------------------------------------------------- F1-7 newline in patterns

test("F1-7: a multi-line command is judged as a whole and allowed now; a forbidden command on any line still refuses it", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["rm -rf*"] } });
  const w = sidOf(h, run, "w");
  const script = 'python -c "\nimport json\nprint(json.dumps({1: 2}))\n"';
  // Bash is open for every Task: an embedded newline is no reason to refuse.
  assert.equal(h.core.guard(w, "bash", { command: script }).allow, true);
  // The whole text is still judged as one unit, so a forbidden command on a later line is found.
  const smuggling = 'python -c "\nprint(1)\n"\nrm -rf build';
  const verdict = h.core.guard(w, "bash", { command: smuggling });
  assert.equal(verdict.allow, false);
  assert.match(verdict.reason, /forbidden command/);
  assert.match(verdict.reason, /rm -rf\*/);
});

test("F1-7: a forbidden pattern matches across lines", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["git push*"] } });
  const w = sidOf(h, run, "w");
  const forbidden = h.core.guard(w, "bash", { command: "echo start\ngit push origin main" });
  assert.equal(forbidden.allow, false);
  assert.match(forbidden.reason, /forbidden command/, "the newline does not hide the forbidden command on the next line");
  const harmless = h.core.guard(w, "bash", { command: "echo start\r\necho done" });
  assert.equal(harmless.allow, true, "a multi-line command with no forbidden text runs");
});

// ---------------------------------------------------------------- F1-5 top level forbid_commands

test("F1-5: top-level forbid_commands deny chained and omO-prefixed pushes for a write child", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["git push*", "rm -rf*"] } });
  const w = sidOf(h, run, "w");
  for (const command of ["git push", "cd x && git push origin", "export A=1; git push", "echo a | git push", "cd x && rm -rf /"]) {
    assert.equal(h.core.guard(w, "bash", { command }).allow, false, command);
  }
  for (const shell of SHELLS) assert.equal(h.core.guard(w, "bash", { command: omoRewrite("git push origin main", shell) }).allow, false, `omO prefix (${shell})`);
  assert.equal(h.core.guard(w, "bash", { command: "git status" }).allow, true);
  // the same patterns are in the child session's permission rules
  const rules = h.fake.sessions.find((s) => s.id === w).permission;
  assert.ok(rules.some((r) => r.permission === "bash" && r.pattern === "*git push*" && r.action === "deny"));
});

// ---------------------------------------------------------------- F1-3 omO environment prefix

test("F1-3: a read child may run git status/diff through the omO non-interactive prefix (every shell style)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("v", { profile: "verify" })], { verify: { commands: ["git diff --name-only"] } });
  const [r, v] = ["r", "v"].map((id) => sidOf(h, run, id));
  for (const shell of SHELLS) {
    const verdict = h.core.guard(r, "bash", { command: omoRewrite("git status --porcelain", shell) });
    assert.equal(verdict.allow, true, `${shell}: ${JSON.stringify(verdict)}`);
    assert.equal(verdict.command, "git status --porcelain", "the guard hands back the clean command for the hook to write");
    assert.equal(h.core.guard(v, "bash", { command: omoRewrite("git diff --name-only", shell) }).allow, true);
    assert.equal(h.core.guard(v, "bash", { command: omoRewrite("git diff -- blog/about.html", shell) }).allow, true, "verify profile allows git diff*");
  }
});

test("F1-3: the prefix cannot be used to smuggle a command: only the exact omO assignments are removed", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("w", { profile: "write", write_scope: ["src/**"] })], { constraints: { forbid_commands: ["git push*"] } });
  const [r, w] = ["r", "w"].map((id) => sidOf(h, run, id));
  const prefix = omoRewrite("", "powershell").trim();
  // a prefix followed by a chained forbidden or unlisted command
  assert.equal(h.core.guard(r, "bash", { command: `${prefix} git status; git push` }).allow, false);
  assert.equal(h.core.guard(r, "bash", { command: `${prefix} git status && git push` }).allow, false);
  assert.equal(h.core.guard(r, "bash", { command: `${prefix} git status && echo done` }).allow, true, "a compound command with no forbidden text runs");
  assert.equal(h.core.guard(w, "bash", { command: `${prefix} git status; git push` }).allow, false, "forbidden on the raw AND the stripped form");
  // an assignment omO never writes (or with another value) is not removed, so the command stays chained and is refused
  assert.equal(h.core.guard(r, "bash", { command: "$env:GIT_SSH_COMMAND='evil'; git push" }).allow, false);
  assert.equal(h.core.guard(r, "bash", { command: "$env:CI='false'; git push" }).allow, false);
  assert.equal(h.core.guard(r, "bash", { command: "export CI=true; git status; git push" }).allow, false);
  // a forbidden command that only shows in the stripped form is still denied (both forms are checked)
  assert.equal(h.core.guard(w, "bash", { command: omoRewrite("git push origin", "unix") }).allow, false);
  // the write profile's command is NOT rewritten (it passes untouched, omO's protections stay)
  const plain = h.core.guard(w, "bash", { command: omoRewrite("git status", "powershell") });
  assert.equal(plain.allow, true);
  assert.equal(plain.command, undefined);
});

test("F1-3: a secret path hidden behind the prefix is still refused", async () => {
  const dataDirs = { journalDir: "C:\\Users\\x\\.local\\share\\opencode\\parallel-sisyphus", dataDir: "C:\\Users\\x\\.local\\share\\opencode" };
  const h = createHarness({ dataDirs, directory: "C:\\work\\proj", projectRoot: "C:\\work\\proj" });
  const run = await startRun(h, [T("r"), T("w")]);
  assert.equal(h.core.guard(sidOf(h, run, "r"), "bash", { command: omoRewrite("git status C:/Users/x/.local/share/opencode/x", "powershell") }).allow, false);
});

// ---------------------------------------------------------------- F1-4 verification needs evidence

const signalsOf = (events, name) => events.filter((e) => e.signal === name);
const done = (h, runId, taskId, text = "ok") => h.core.report(sidOf(h, runId, taskId), { kind: "done", text });
const snap = (h, runId) => h.core.snapshot(runId);

async function twoDone(h, extra = {}) {
  const runId = await startRun(h, [T("a"), T("b")], extra);
  await done(h, runId, "a");
  await done(h, runId, "b");
  return runId;
}

test("F1-4: a verifier that reports done without having run the plan's commands does not make the run verified", async () => {
  const h = createHarness();
  const runId = await twoDone(h, { verify: { commands: ["git status --porcelain", "git diff --name-only"], done_when: "clean" }, constraints: { forbid_commands: ["*echo x*"] } });
  const verifier = sidOf(h, runId, "verify");
  // it ran one of the two commands; the other one was blocked by the guard (an unlisted chained command)
  assert.equal(h.core.guard(verifier, "bash", { command: "git diff --name-only; echo x" }).allow, false);
  h.core.noteToolDone(verifier, { tool: "bash", command: "git status --porcelain" });
  const first = await h.core.report(verifier, { kind: "done", text: "검증 불가 — git 차단" });
  assert.equal(first.error, "verify_commands_missing", "F3-1: the first done without the commands is refused");
  await h.core.report(verifier, { kind: "done", text: "검증 불가 — git 차단" });
  const events = (await peek(h)).events;
  const snapshot = snap(h, runId);
  assert.equal(snapshot.state, "done_unverified");
  assert.equal(snapshot.verified, "unverified");
  const result = signalsOf(events, "verify_result")[0];
  assert.match(result.note, /^unverified: not run: git diff --name-only/);
  assert.match(result.note, /Guard refused other commands: bash forbidden: git diff --name-only; echo x/, "F3-1: the refused commands, no count next to 'not run'");
  assert.doesNotMatch(result.note, /denied command/);
  assert.match(signalsOf(events, "run_done").at(-1).note, /^done_unverified: verify commands not run: git diff --name-only/);
  const journal = h.journal.all().find((e) => e.kind === "signal" && e.signal === "verify_result");
  assert.deepEqual(journal.ran, ["git status --porcelain"]);
  assert.deepEqual(journal.missing, ["git diff --name-only"]);
});

test("F1-4: with every command evidenced (omO prefix and spacing ignored) the verification passes; the evidence is journaled", async () => {
  const h = createHarness();
  const runId = await twoDone(h, { verify: { commands: ["git status --porcelain", "git diff --name-only"], done_when: "clean" } });
  const verifier = sidOf(h, runId, "verify");
  h.core.noteToolDone(verifier, { tool: "bash", command: omoRewrite("git status  --porcelain", "powershell") });
  h.core.noteToolDone(verifier, { tool: "bash", command: "git diff --name-only" });
  h.core.noteToolDone(verifier, { tool: "read", command: "ignored: not bash" });
  await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.equal(snap(h, runId).state, "done");
  assert.equal(snap(h, runId).verified, true);
  assert.equal(signalsOf((await peek(h)).events, "verify_result")[0].note, "passed");
  assert.equal(h.journal.all().filter((e) => e.kind === "attempt.tool_done").length, 2);
  const recorded = h.journal.all().find((e) => e.kind === "attempt.tool_done");
  assert.equal(recorded.run, runId);
  assert.equal(recorded.name, "bash");
  assert.equal(recorded.command, "git status  --porcelain", "the omO prefix is not journaled");
});

test("F1-4: replay keeps the evidence, and a completed bash call reported through the runtime tool event counts too", async () => {
  const h = createHarness();
  const runId = await twoDone(h, { verify: { commands: ["npm test"], done_when: "ok" } });
  const verifier = sidOf(h, runId, "verify");
  await h.fake.emit({ sid: verifier, type: "tool", running: true, tool: "bash" });
  await h.fake.emit({ sid: verifier, type: "tool", running: false, tool: "bash", command: "npm test" });
  await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.equal(snap(h, runId).verified, true);
  const second = createHarness();
  await second.core.recover(h.journal.loadAll());
  assert.deepEqual(second.core.snapshot(runId).verified, true);
});

test("F1-4: an in-plan verify task without verify.commands passes by its done report (nothing to demand)", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("v", { profile: "verify" })]);
  await done(h, runId, "a");
  await done(h, runId, "v");
  assert.equal(snap(h, runId).state, "done");
  assert.equal(snap(h, runId).verified, true);
});

test("F1-4: the done/failed report of an attempt says how many commands the guard denied", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { constraints: { forbid_commands: ["git push*"] } });
  const a = sidOf(h, runId, "a");
  h.core.guard(a, "bash", { command: "git push" });
  h.core.guard(a, "bash", { command: "git push origin main" });
  h.core.guard(a, "bash", { command: "echo hi" }); // an allow-list refusal is not a "blocked" command (F3-3)
  await h.core.report(a, { kind: "done", text: "klar" });
  const reported = signalsOf((await peek(h)).events, "done")[0];
  assert.match(reported.note, /^klar/);
  assert.match(reported.note, /2 command\(s\) denied by the guard/);
});

test("F1-2: a failed run keeps its cause (problems) in the run state, the snapshot and the run_done signal", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  h.fake.changed = ["elsewhere/x.md", "src/ok.js"];
  await done(h, runId, "w");
  await done(h, runId, "b");
  const snapshot = snap(h, runId);
  assert.equal(snapshot.state, "failed");
  assert.deepEqual(snapshot.problems, ["scope_audit:elsewhere/x.md"]);
  const finished = signalsOf((await peek(h)).events, "run_done")[0];
  assert.match(finished.note, /^failed: scope_audit:elsewhere\/x\.md/);
  assert.deepEqual(h.journal.all().find((e) => e.kind === "signal" && e.signal === "run_done").problems, ["scope_audit:elsewhere/x.md"]);
});

// ---------------------------------------------------------------- F1-1 nested write audit

const orch = (id, scope) => T(id, { profile: "orchestrate", write_scope: scope });
const wr = (id, scope, extra = {}) => T(id, { profile: "write", write_scope: scope, ...extra });

async function subRun(h, ownerSid, tasks, overrides = {}) {
  const planned = await h.core.plan(ownerSid, P(tasks, overrides));
  if (!planned.ok) throw new Error(`sub plan rejected: ${JSON.stringify(planned.errors)}`);
  const started = await h.core.start(ownerSid, planned.planId);
  if (!started.ok) throw new Error(`sub start failed: ${JSON.stringify(started)}`);
  return started.runId;
}

test("F1-1: edits made by a FINISHED sub-run inside the orchestrate task's scope do not fail the top-level run", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [orch("mgr", ["blog/posts/**"]), wr("css", ["blog/assets/style.css"])]);
  const mgr = sidOf(h, run1, "mgr");
  const run2 = await subRun(h, mgr, [wr("p1", ["blog/posts/post-1.html"]), wr("p2", ["blog/posts/post-2.html"])]);
  h.fake.changed = ["blog/posts/post-1.html", "blog/posts/post-2.html", "blog/assets/style.css"];
  await done(h, run2, "p1");
  await done(h, run2, "p2");
  assert.equal(snap(h, run2).state, "done_unverified", "the sub-run itself is fine");
  await done(h, run1, "css");
  await h.core.report(mgr, { kind: "done", text: "klar" });
  assert.equal(snap(h, run1).state, "done_unverified");
  assert.equal(snap(h, run1).problems, null);
});

test("F1-1: a file inside the orchestrate task's scope that no write task declared is allowed at the top level, but the sub-run is blamed", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [orch("mgr", ["src/**"]), T("b")]);
  const mgr = sidOf(h, run1, "mgr");
  const run2 = await subRun(h, mgr, [wr("w1", ["src/a.js"]), T("r")]);
  h.fake.changed = ["src/a.js", "src/stray.js"];
  await done(h, run2, "w1");
  await done(h, run2, "r");
  assert.equal(snap(h, run2).state, "failed", "the sub-run judges the orchestrate task's region");
  assert.deepEqual(snap(h, run2).problems, ["scope_audit:src/stray.js"]);
});

test("F1-1: the sub-run does not judge files outside its orchestrate task's scope (that is the top-level run's job)", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [orch("mgr", ["src/**"]), wr("css", ["assets/**"])]);
  const mgr = sidOf(h, run1, "mgr");
  const run2 = await subRun(h, mgr, [wr("w1", ["src/a.js"]), T("r")]);
  h.fake.changed = ["src/a.js", "docs/rogue.md"];
  await done(h, run2, "w1");
  await done(h, run2, "r");
  assert.equal(snap(h, run2).state, "done_unverified", "docs/rogue.md is outside src/**: not the sub-run's concern");
  await done(h, run1, "css");
  await h.core.report(mgr, { kind: "done", text: "klar" });
  assert.equal(snap(h, run1).state, "failed");
  assert.deepEqual(snap(h, run1).problems, ["scope_audit:docs/rogue.md"], "the top-level audit finds it");
});

test("F1-1: a live sibling run's scopes are allowed too, and a file nobody may write still fails the run", async () => {
  const h = createHarness();
  const first = await startRun(h, [wr("a", ["src/a/**"]), T("b")]);
  await startRun(h, [wr("c", ["docs/**"]), T("d")]); // still working in the same tree
  h.fake.changed = ["src/a/x.go", "docs/new.md", "secret/oops.txt"];
  await done(h, first, "a");
  await done(h, first, "b");
  assert.equal(snap(h, first).state, "failed");
  assert.deepEqual(snap(h, first).problems, ["scope_audit:secret/oops.txt"]);
});

test("F1-1: a sub-run's later sibling wave: files written by an earlier finished sub-run of the same orchestrate task are allowed", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [orch("mgr", ["src/**"]), T("b")]);
  const mgr = sidOf(h, run1, "mgr");
  const runA = await subRun(h, mgr, [wr("w1", ["src/one.js"]), T("r1")]);
  const runB = await subRun(h, mgr, [wr("w2", ["src/two.js"]), T("r2")]);
  h.fake.changed = ["src/one.js", "src/two.js"];
  await done(h, runA, "w1");
  await done(h, runA, "r1");
  await done(h, runB, "w2");
  await done(h, runB, "r2");
  assert.equal(snap(h, runA).state, "done_unverified");
  assert.equal(snap(h, runB).state, "done_unverified", "B does not blame A's finished edits");
});

test("F1-1: a guard-BLOCKED scope violation is reported but never fails the run (it left nothing behind)", async () => {
  const h = createHarness();
  const runId = await startRun(h, [wr("a", ["src/a/**"]), T("b")]);
  assert.equal(h.core.guard(sidOf(h, runId, "a"), "write", { filePath: "nope/x.go" }).allow, false);
  h.fake.changed = ["src/a/x.go"];
  await done(h, runId, "a");
  await done(h, runId, "b");
  assert.equal(snap(h, runId).state, "done_unverified");
  assert.match(signalsOf((await peek(h)).events, "run_done").at(-1).note, /1 blocked scope violation/);
});

// ---------------------------------------------------------------- F1-8 the nag clock waits for sub-runs

test("F1-8: an orchestrator whose sub-run just ended is not nagged at once (the clock restarts at the sub-run's last event)", async () => {
  const h = createHarness({ limits: { report_every: 60_000, stall_after: 10_000_000, orchestrator_max_silence: 10_000_000 } });
  const run1 = await startRun(h, [orch("o", ["src/**"]), T("b")]);
  const o = sidOf(h, run1, "o");
  const nags = () => h.journal.all().filter((e) => e.kind === "attempt.nagged" && e.attempt === "att1").length;
  const run2 = await subRun(h, o, [T("x"), T("y")]);
  await h.advance(300_000, 10_000); // the child waits 5 minutes for its sub-run: no nag meanwhile
  assert.equal(nags(), 0);
  await done(h, run2, "x");
  await done(h, run2, "y"); // sub-run over now
  assert.equal(snap(h, run2).state, "done_unverified");
  await h.advance(20_000, 5_000);
  assert.equal(nags(), 0, "no nag right after the sub-run ended");
  await h.advance(60_000, 5_000);
  assert.equal(nags(), 1, "a full report_every of silence after the sub-run's end: now the nag comes");
});

test("F1-8: an attempt whose done/failed report is in the journal is never nagged", async () => {
  const h = createHarness({ limits: { report_every: 60_000, stall_after: 10_000_000 } });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.advance(50_000, 5_000);
  await done(h, run, "a");
  await h.advance(300_000, 5_000);
  assert.equal(h.journal.all().filter((e) => e.kind === "attempt.nagged" && e.attempt === "att1").length, 0);
});

// ---------------------------------------------------------------- F1-11 / F1-12 the end of an attempt

test("F1-11: an attempt that ends by an accepted done/failed report gets an attempt.ended journal event at that moment", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await done(h, run, "a");
  await h.core.report(sidOf(h, run, "b"), { kind: "failed", text: "kaputt" });
  const events = h.journal.all();
  const ended = events.filter((e) => e.kind === "attempt.ended");
  assert.deepEqual(ended.map((e) => [e.attempt, e.how, e.run]), [["att1", "reported_done", run], ["att2", "reported_failed", run]]);
  assert.deepEqual(ended.map((e) => e.att), ["att1", "att2"], "att is the same value as attempt");
  const report = events.find((e) => e.kind === "attempt.report" && e.attempt === "att1");
  assert.ok(ended[0].seq > report.seq && ended[0].t === report.t, "written right after the accepted report");
  // replay stays equal to the live state
  assert.deepEqual([...h.core.replay(h.journal.all())], [...new Map(h.core.snapshotsOwnedBy("root").map((r) => [r.id, r]))]);
});

test("F1-12: a report or a question after the attempt ended says that the earlier done/failed stands", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await done(h, run, "a");
  const late = await h.core.report(a, { kind: "progress", text: "late" });
  assert.equal(late.error, "attempt_ended");
  assert.equal(late.state, "reported_done");
  const question = await h.core.ask(a, { question: "late?" });
  assert.equal(question.error, "attempt_ended");
  assert.equal(question.state, "reported_done");
});

// ---------------------------------------------------------------- F1-10 milestones

test("F1-10: a task without milestones refuses a milestone and the answer names what is valid (none)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b", { milestones: ["read", "write"] })]);
  const refused = await h.core.report(sidOf(h, run, "a"), { kind: "progress", text: "x", milestone: "읽기" });
  assert.deepEqual([refused.ok, refused.error, refused.valid], [false, "invalid_milestone", []]);
  const wrong = await h.core.report(sidOf(h, run, "b"), { kind: "progress", text: "x", milestone: "nope" });
  assert.deepEqual(wrong.valid, ["read", "write"]);
  assert.equal((await h.core.report(sidOf(h, run, "b"), { kind: "progress", text: "x", milestone: "read" })).ok, true);
});

test("F1-10: only the task's own prompt mentions milestones, and only when it declares them", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b", { milestones: ["read"] })], { constraints: { rules: ["각 milestone 을 마칠 때마다 ps_report 로 알린다."] } });
  const first = h.fake.promptsTo(sidOf(h, run, "a"))[0].text;
  assert.match(first, /milestone 을 선언하지 않았다/, "the rule is plan-wide, so the task without milestones is told to leave milestone out");
  assert.doesNotMatch(h.fake.promptsTo(sidOf(h, run, "b"))[0].text, /milestone 을 선언하지 않았다/);
  const plain = await startRun(h, [T("c"), T("d")]);
  assert.doesNotMatch(h.fake.promptsTo(sidOf(h, plain, "c"))[0].text, /milestone/i, "no milestone talk without any milestone rule");
});

// ---------------------------------------------------------------- F1-9 ps_view node

test("F1-9: node without run_id searches every run the caller owns (latest first) and sub-runs; a missing node is node_not_found", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("a"), T("b")]);
  const run2 = await startRun(h, [T("c"), orch("o", ["src/**"])]);
  const o = sidOf(h, run2, "o");
  const run3 = await subRun(h, o, [T("deep1"), T("deep2")]);
  const viewNode = (opts) => h.core.view("root", { mode: "node", ...opts });
  assert.equal(viewNode({ node: "a" }).data.run.id, run1, "found in the first run although a later one exists");
  assert.equal(viewNode({ node: "c" }).data.run.id, run2);
  assert.equal(viewNode({ node: "deep1" }).data.run.id, run3, "sub-runs below the caller are searched too");
  assert.equal(viewNode({ node: "a", runId: run1 }).data.task.id, "a");
  assert.deepEqual(viewNode({ node: "zz" }), { ok: false, error: "node_not_found" });
  assert.deepEqual(viewNode({ node: "a", runId: run2 }), { ok: false, error: "node_not_found" }, "run_id narrows the search to that run");
  // an unknown or forbidden RUN stays the uniform out_of_scope
  assert.deepEqual(viewNode({ node: "a", runId: "run99" }), { ok: false, error: "out_of_scope" });
  assert.deepEqual(h.core.view("stranger", { mode: "node", node: "a", runId: run1 }), { ok: false, error: "out_of_scope" });
});

test("F1-9: with equal task ids in two runs the latest run wins when no run_id is given", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("w1"), T("w2")]);
  const run2 = await startRun(h, [T("w1"), T("w2")]);
  assert.equal(h.core.view("root", { mode: "node", node: "w1" }).data.run.id, run2);
  assert.equal(h.core.view("root", { mode: "node", node: "w1", runId: run1 }).data.run.id, run1);
});

// ---------------------------------------------------------------- F1-6 downward control: records, real receipt, unseen

const journalOf = (h, kind, pred = () => true) => h.journal.all().filter((e) => e.kind === kind && pred(e));

test("F1-6: every accepted control is journaled as control.queued with the caller and the child SESSION ids", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b"), T("c"), T("d")], { budget: { max_cost_usd: 5 } });
  await h.core.control("root", run, "a", "note", "FYI");
  await h.core.control("root", run, "a", "ask", "status?");
  await h.core.control("root", run, "a", "redirect", "other way");
  await h.core.control("root", run, "b", "pause");
  await h.core.control("root", run, "b", "resume");
  await h.core.control("root", run, "c", "budget", "", { amount: 2 });
  await h.core.control("root", run, "d", "stop");
  await h.core.control("root", run, "c", "cancel");
  const queued = journalOf(h, "control.queued");
  assert.deepEqual(queued.map((q) => q.action), ["note", "ask", "redirect", "pause", "resume", "budget", "stop", "cancel"]);
  const attOf = (id) => `att${["a", "b", "c", "d"].indexOf(id) + 1}`;
  for (const q of queued) {
    assert.equal(q.from, "root");
    assert.equal(q.run, run);
    assert.equal(q.att, q.attempt, "att is the same value as attempt");
    assert.equal(q.att, attOf(q.task));
    assert.equal(q.to, sidOf(h, run, q.task), "to is the child SESSION id, not the task id");
    assert.ok(Number.isInteger(q.cseq) && q.t > 0);
  }
  assert.equal(new Set(queued.map((q) => q.cseq)).size, queued.length, "one cseq per control");
});

test("F1-6: an answer through a tool result is journaled (queued + delivering) and acked at the next call, not at the HTTP return", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const asking = h.core.ask(a, { question: "A or B?" });
  const res = await h.core.control("root", run, "a", "answer", "A");
  assert.equal(res.ok, true);
  assert.equal((await asking).answer, "A");
  const queued = journalOf(h, "control.queued", (q) => q.action === "answer")[0];
  assert.deepEqual([queued.from, queued.to, queued.att], ["root", a, "att1"]);
  const delivering = journalOf(h, "delivering", (d) => d.control)[0];
  assert.deepEqual([delivering.to, delivering.path, delivering.cseqs, delivering.seqs, delivering.msgKind], [a, "tool", [queued.cseq], [], "control"]);
  assert.equal(journalOf(h, "control.seen").length, 0, "the child has not used the result yet");
  await h.core.report(a, { kind: "progress", text: "continuing" }); // the next ps_* call proves the answer arrived
  const seen = journalOf(h, "control.seen")[0];
  assert.deepEqual([seen.cseq, seen.att, seen.attempt, seen.how], [queued.cseq, "att1", "att1", "next_call"]);
  assert.ok(Number.isFinite(seen.latencyMs) && seen.latencyMs >= 0);
  assert.equal(journalOf(h, "delivered", (d) => d.control)[0].path, "tool");
  assert.equal(journalOf(h, "control.acked").length, 0, "control.acked is gone");
});

test("F1-6: a note/ask to a busy child is NOT acked when the HTTP call returns, only when the next assistant step answers it", async () => {
  const h = createHarness({ limits: { control_unseen_after: 1_000_000_000 } });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const res = await h.core.control("root", run, "a", "ask", "where are you?");
  assert.equal(res.ok, true);
  const prompt = h.fake.promptsTo(a).at(-1);
  assert.equal(prompt.noReply, true);
  const delivering = journalOf(h, "delivering", (d) => d.control)[0];
  assert.deepEqual([delivering.to, delivering.path, delivering.messageID, delivering.msgKind], [a, "noReply", prompt.messageID, "control"]);
  assert.equal(journalOf(h, "control.seen").length, 0, "queued, sent, but not seen");
  await h.advance(100_000, 10_000); // a long model call: still not seen
  assert.equal(journalOf(h, "control.seen").length, 0);
  await h.fake.stored(a, prompt.messageID);
  assert.equal(journalOf(h, "control.seen").length, 0, "stored is not seen");
  await h.fake.assistantStep(a, {}); // the next step: the child takes the message in
  const seen = journalOf(h, "control.seen");
  assert.equal(seen.length, 1);
  assert.ok(seen[0].latencyMs >= 100_000, `latency ${seen[0].latencyMs} measures the real wait`);
  assert.equal(journalOf(h, "delivered", (d) => d.control && d.path === "noReply").length, 1);
});

test("F1-6: an unseen message rides the next tool result (PENDING CONTROL) and a consumed record says it was announced before", async () => {
  const h = createHarness({ limits: { control_unseen_after: 1_000_000_000 } });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.core.control("root", run, "a", "ask", "status?");
  const result = await h.core.report(a, { kind: "progress", text: "p" });
  assert.deepEqual(result.pending.map((m) => [m.action, m.text]), [["ask", "status?"]]);
  assert.equal(journalOf(h, "consumed", (c) => c.control).length, 1);
  assert.equal(journalOf(h, "delivering", (d) => d.control && d.path === "tool").length, 1);
  const again = await h.core.report(a, { kind: "progress", text: "q" });
  assert.deepEqual(again.pending, [], "the tool result was used (next call): it is seen and does not come again");
  assert.equal(journalOf(h, "control.seen").length, 1);
});

test("F1-6: control_unseen is ONE parent-visible info event after control_unseen_after, and it never aborts anything", async () => {
  const h = createHarness({ limits: { control_unseen_after: 60_000, stall_after: 10_000_000, report_every: 10_000_000 } });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.fake.emit({ sid: a, type: "busy" });
  await h.fake.emit({ sid: a, type: "message_stored", role: "assistant", messageID: "msg_open1", t: h.clock.now() });
  await h.core.control("root", run, "a", "ask", "status?");
  await h.advance(50_000, 5_000);
  assert.equal(signalsOf(h.journal.all(), "control_unseen").length, 0);
  await h.advance(20_000, 5_000);
  const unseen = signalsOf(h.journal.all(), "control_unseen");
  assert.equal(unseen.length, 1);
  assert.equal(unseen[0].cls, "info");
  assert.match(unseen[0].note, /^ask #\d+ not yet seen by a, child is inside a model call for \d+s$/);
  assert.equal(unseen[0].run, run);
  assert.equal(typeof unseen[0].cseq, "number");
  await h.advance(200_000, 10_000);
  assert.equal(signalsOf(h.journal.all(), "control_unseen").length, 1, "once");
  assert.deepEqual(h.fake.aborted(), [], "nothing was aborted");
  assert.equal(h.core.snapshot(run).tasks.find((t) => t.id === "a").attemptState, "working");
  const events = (await peek(h)).events; // the parent sees it as an information event with its next ps_wait
  assert.equal(events.filter((e) => e.signal === "control_unseen").length, 1);
});

test("F1-6: a seen message is never reported as unseen", async () => {
  const h = createHarness({ limits: { control_unseen_after: 60_000, stall_after: 10_000_000, report_every: 10_000_000 } });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.core.control("root", run, "a", "ask", "status?");
  await h.advance(10_000, 5_000);
  await h.fake.stored(a, h.fake.promptsTo(a).at(-1).messageID);
  await h.fake.assistantStep(a, {});
  await h.advance(200_000, 10_000);
  assert.equal(signalsOf(h.journal.all(), "control_unseen").length, 0);
  assert.equal(journalOf(h, "control.seen").length, 1);
});

test("F1-6: refused controls leave control.rejected {run?, task?, from, action, error, t}", async () => {
  const h = createHarness();
  const run = await startRun(h, [orch("o", ["src/**"]), T("b")]);
  const o = sidOf(h, run, "o");
  const sub = await subRun(h, o, [T("x"), T("y")]);
  assert.equal((await h.core.control("stranger", run, "b", "note", "hi")).error, "out_of_scope");
  assert.equal((await h.core.control("root", sub, "x", "note", "hi")).error, "not_owner");
  assert.equal((await h.core.control("root", run, "nope", "note", "hi")).error, "task_not_found");
  assert.equal((await h.core.control("root", "run99", "b", "pause")).error, "out_of_scope");
  const rejected = journalOf(h, "control.rejected");
  assert.deepEqual(rejected.map((r) => [r.from, r.action, r.error, r.run ?? null, r.task ?? null]), [
    ["stranger", "note", "out_of_scope", run, "b"],
    ["root", "note", "not_owner", sub, "x"],
    ["root", "note", "task_not_found", run, "nope"],
    ["root", "pause", "out_of_scope", null, "b"],
  ]);
  assert.ok(rejected.every((r) => r.t > 0));
  assert.equal(rejected[3].runGiven, "run99", "an unknown run is named only in a field that is never a journal key");
  assert.equal(journalOf(h, "control.queued", (q) => q.from === "stranger").length, 0);
  const partial = await h.core.control("root", run, "*", "resume"); // nothing is paused: every target refuses
  assert.equal(partial.ok, true);
  assert.ok(journalOf(h, "control.rejected").filter((r) => r.action === "resume").length >= 1);
});

test("F1-6: ps_view comm shows root->A answer lines and refused controls", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const asking = h.core.ask(a, { question: "A or B?" });
  await h.core.control("root", run, "a", "answer", "A");
  await asking;
  await h.core.control("root", run, "a", "pause");
  await h.core.control("stranger", run, "a", "note", "x");
  await h.core.control("root", run, "zzz", "note", "x");
  const lines = h.core.view("root", { mode: "comm", runId: run }).data.entries;
  const mine = lines.filter((e) => e.by === "parent").map((e) => `${e.from}->${e.to} ${e.signal}`);
  assert.ok(mine.includes("root->a answer"), mine.join(" | "));
  assert.ok(mine.includes("root->a pause"));
  assert.ok(mine.some((l) => /note 거부\(task_not_found\)/.test(l)), mine.join(" | "));
  assert.equal(lines.find((e) => e.signal === "answer").delivered, false, "the answer was not used by the child yet");
});

test("F1-6: control_unseen_after is a normal limit (default 60000, overridable like PS_LIMITS_JSON does)", async () => {
  const { DEFAULTS } = await import("../core.mjs");
  assert.equal(DEFAULTS.control_unseen_after, 60_000);
  const h = createHarness({ limits: { control_unseen_after: 1234 } });
  assert.equal(h.core.limits.control_unseen_after, 1234);
});

test("F1-2: the wake prompt line of a failed run carries the cause within 120 characters", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  await h.fake.emit({ sid: "root", type: "idle" });
  h.fake.changed = ["blog/posts/post-1.html", "blog/posts/post-2.html", "blog/posts/post-3.html"];
  await done(h, run, "w");
  await done(h, run, "b");
  await h.advance(5_000, 1_000);
  const wake = h.fake.promptsTo("root").map((p) => p.text).find((t) => t.includes("run_done"));
  assert.ok(wake, "the owner got a wake prompt");
  const line = wake.split("\n").find((l) => l.includes("run_done"));
  assert.ok([...line].length <= 120, `${[...line].length}: ${line}`);
  assert.match(line, /failed: scope_audit:blog\/posts\/post-1\.html/);
});
