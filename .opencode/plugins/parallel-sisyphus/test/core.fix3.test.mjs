// Fix pass 3 (round-3 E2E, independent adversarial verifiers): regression tests at the public core interface.
//   F3-1  verify_result text: no denial count next to "not run"; ran_instead / denied_cmds; first `done` without the commands is refused
//   F3-2  a control that arrives after the attempt ended is `control.moot`, never delivered
//   F3-3  bash is open, the guard names the real refusal cause, only forbidden commands and scope violations are "blocked" counts
//   F3-4  ancestor constraints.rules are prepended verbatim to every descendant prompt
//   F3-5  limits.audit_ignore (default [] since DEC1) for files that global plugins write
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, peek } from "./fake-runtime.mjs";
import { profileRules, ruleVerdict } from "../core.mjs";
import { inheritPlan } from "../inherit.mjs";
import { renderComm } from "../render.mjs";

const signalsOf = (events, name) => events.filter((e) => e.signal === name);
const journalKind = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const done = (h, runId, taskId, text = "ok") => h.core.report(sidOf(h, runId, taskId), { kind: "done", text });

const CHAINED = "cd blog && git diff --name-only";

async function verifierSetup(commands = [CHAINED], extra = {}) {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { verify: { commands, done_when: "clean" }, ...extra });
  await done(h, runId, "a");
  await done(h, runId, "b");
  return { h, runId, verifier: sidOf(h, runId, "verify") };
}

// ------------------------------------------------------------------------------------------------ F3-1

test("F3-1: 'not run' never carries a denial count; it names what the verifier ran instead and what the guard refused", async () => {
  const { h, runId, verifier } = await verifierSetup(undefined, { constraints: { forbid_commands: ["rm -rf*"] } });
  assert.equal(h.core.guard(verifier, "bash", { command: CHAINED }).allow, true, "the declared chained command is allowed verbatim");
  for (const command of ["git status --porcelain | rm -rf x", "rm -rf x", "ls | rm -rf y"]) assert.equal(h.core.guard(verifier, "bash", { command }).allow, false, command);
  h.core.noteToolDone(verifier, { tool: "bash", command: "git status --porcelain" });
  const first = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.equal(first.ok, false);
  const second = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.equal(second.ok, true, "the second done is accepted as before");
  const result = signalsOf((await peek(h)).events, "verify_result")[0];
  assert.match(result.note, /^unverified: not run: cd blog && git diff --name-only\. The verifier ran instead: git status --porcelain\. Guard refused other commands: /);
  assert.doesNotMatch(result.note, /\d+ denied/, "no count");
  assert.match(result.note, /rm -rf/);
  const journaled = h.journal.all().find((e) => e.kind === "signal" && e.signal === "verify_result");
  assert.deepEqual(journaled.ran_instead, ["git status --porcelain"]);
  assert.equal(journaled.denied_cmds.length, 3);
  assert.deepEqual(journaled.missing, [CHAINED]);
  assert.equal(h.core.snapshot(runId).verified, "unverified");
});

test("F3-1: a verifier that ran nothing else says so", async () => {
  const { h, verifier } = await verifierSetup();
  await h.core.report(verifier, { kind: "done", text: "ok" });
  await h.core.report(verifier, { kind: "done", text: "ok" });
  const result = signalsOf((await peek(h)).events, "verify_result")[0];
  assert.match(result.note, /^unverified: not run: cd blog && git diff --name-only\. The verifier ran instead: \(nothing\)\./);
  assert.doesNotMatch(result.note, /Guard refused/);
});

test("F3-1: the FIRST done without the declared commands is refused with [verify_commands_missing] and the exact strings", async () => {
  const { h, verifier } = await verifierSetup(["npm test", CHAINED]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test" });
  const refused = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "verify_commands_missing");
  assert.deepEqual(refused.missing, [CHAINED], "only the commands still missing are listed");
  assert.equal(h.core.snapshot("run1").tasks.find((t) => t.id === "verify").state, "active", "the attempt is still working");
  assert.equal(journalKind(h, "attempt.verify_refused").length, 1);
  h.core.noteToolDone(verifier, { tool: "bash", command: CHAINED });
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
  assert.equal(h.core.snapshot("run1").verified, true);
});

test("F3-1: a verifier that ran every declared command is not refused; a verify task without commands is not refused", async () => {
  const { h, verifier } = await verifierSetup(["npm test"]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test" });
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
  const h2 = createHarness();
  const run2 = await startRun(h2, [T("a"), T("c"), T("v", { profile: "verify", agent: "verifier", after: ["a"] })]);
  await done(h2, run2, "a");
  assert.equal((await done(h2, run2, "v")).ok, true);
});

test("F3-1: the refusal survives replay (the second done is accepted after a restart)", async () => {
  const { h, verifier } = await verifierSetup();
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, false);
  const second = createHarness();
  await second.core.recover(h.journal.loadAll());
  assert.equal(second.core.psContext(verifier) !== null, true);
  const again = await second.core.report(verifier, { kind: "done", text: "ok" });
  assert.notEqual(again.error, "verify_commands_missing", "already refused once");
});

// ------------------------------------------------------------------------------------------------ F3-2

test("F3-2: a note that arrives while the child finishes is never delivered after its done; it is journaled as control.moot", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const queued = await h.core.control("root", run, "a", "note", "please also check the footer");
  assert.equal(queued.ok, true);
  const cseq = journalKind(h, "control.queued").find((e) => e.action === "note").cseq;
  const reported = await h.core.report(a, { kind: "done", text: "finished" });
  assert.equal(reported.ok, true);
  assert.deepEqual(reported.pending, [], "no PENDING CONTROL block on a terminal report");
  const moot = journalKind(h, "control.moot");
  assert.equal(moot.length, 1);
  assert.equal(moot[0].cseq, cseq);
  assert.equal(moot[0].reason, "attempt_ended");
  assert.equal(typeof moot[0].t, "number");
  assert.ok(moot[0].att);
  const view = h.core.view("root", { mode: "comm", runId: run });
  const entry = view.data.entries.find((e) => e.cseq === cseq);
  assert.equal(entry.moot, true);
  assert.match(renderComm(view.data), /moot \(child already done\)/);
});

test("F3-2: a control that already LEFT for the child (sent as a message) is not moot when the child finishes before it answers; the ordinary ack still records control.seen (D5 step a)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.fake.emit({ sid: a, type: "idle" });
  const sent = await h.core.control("root", run, "a", "note", "wake up");
  assert.equal(sent.delivered, "prompt", "left at once");
  const reported = await h.core.report(a, { kind: "done", text: "finished" });
  assert.equal(reported.ok, true);
  assert.deepEqual(reported.pending, []);
  assert.equal(journalKind(h, "control.moot").length, 0, "the message is in the child's session; it is not moot");
});

test("F3-2: a failed report is terminal too, and a non-terminal report still carries the pending control", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.core.control("root", run, "a", "note", "first");
  const progress = await h.core.report(a, { kind: "progress", text: "halfway" });
  assert.equal(progress.pending.length, 1, "a progress report still carries it");
  await h.core.control("root", run, "a", "note", "second");
  const failed = await h.core.report(a, { kind: "failed", text: "could not" });
  assert.deepEqual(failed.pending, []);
  assert.equal(journalKind(h, "control.moot").length, 1);
});

// ------------------------------------------------------------------------------------------------ F3-3

async function readChild(extra = {}) {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("x")], extra);
  return { h, run, r: sidOf(h, run, "r") };
}
const allowed = (h, sid, command) => h.core.guard(sid, "bash", { command }).allow;

test("F3-3: the read-only allow list covers git remote -v, branch --show-current/--list, rev-parse, config --get, head, tail, wc and pathspec forms", async () => {
  const { h, r } = await readChild();
  for (const command of [
    "git remote -v", "git branch --show-current", "git branch --list", "git rev-parse --abbrev-ref HEAD", "git config --get remote.origin.url",
    "head -n 5 index.html", "tail -n 20 notes.txt", "wc -l index.html",
    "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'", "git diff --name-only -- . ':!runs'",
  ]) assert.equal(allowed(h, r, command), true, command);
});

test("F3-3: bash is open: --output, --pre, git -c and shell metacharacters all run now", async () => {
  const { h, r } = await readChild();
  for (const command of ["git diff --output=x.txt", "rg --pre cat foo", "git -c core.pager=sh log", "git config --global user.name x", "head -n 3 a.txt > b.txt", "wc -l a | cat", "git branch -D main"]) {
    assert.equal(allowed(h, r, command), true, command);
  }
  const rules = profileRules({ id: "r", profile: "read" }, {}, null, {});
  assert.equal(ruleVerdict(rules, "bash", "git rev-parse HEAD"), "allow");
  assert.equal(ruleVerdict(rules, "bash", "git -c a=b log"), "allow");
  assert.equal(ruleVerdict(rules, "bash", "anything; with | metacharacters"), "allow");
});

test("F3-3: a denial names its cause: the forbidden command pattern, or the protected location (never a profile)", async () => {
  const { h, r } = await readChild({ constraints: { forbid_commands: ["git push*"] } });
  const forbidden = h.core.guard(r, "bash", { command: "git push origin main" });
  assert.equal(forbidden.allow, false);
  assert.match(forbidden.reason, /forbidden command pattern/);
  assert.match(forbidden.reason, /git push\*/);
  assert.doesNotMatch(forbidden.reason, /profile|allow list/);
  const open = h.core.guard(r, "bash", { command: 'rg -n "<footer>" index.html' });
  assert.equal(open.allow, true, "a shell metacharacter no longer denies");

  const dataDirs = { journalDir: "C:\\Users\\x\\.local\\share\\opencode\\parallel-sisyphus", dataDir: "C:\\Users\\x\\.local\\share\\opencode" };
  const h2 = createHarness({ dataDirs, directory: "C:\\work\\proj", projectRoot: "C:\\work\\proj" });
  const run2 = await startRun(h2, [T("r"), T("x")]);
  const secret = h2.core.guard(sidOf(h2, run2, "r"), "bash", { command: "cat C:/Users/x/.local/share/opencode/parallel-sisyphus/run1.jsonl" });
  assert.equal(secret.allow, false);
  assert.match(secret.reason, /protected location/);
  assert.match(secret.reason, /parallel-sisyphus/);
});

test("F3-3: the verify prompt gives a pipe-free way to ignore bookkeeping files", async () => {
  const { h, verifier } = await verifierSetup(["git status --porcelain"]);
  const prompt = h.fake.promptsTo(verifier)[0].text;
  // F4-2: the older `-- . ':!...'` form was refused by OpenCode itself in PowerShell mode; the advertised form is one plain git command
  assert.ok(prompt.includes("git status --porcelain ':!.omo' ':!.opencode' ':!runs'"), prompt);
  assert.equal(h.core.guard(verifier, "bash", { command: "git status --porcelain ':!.omo' ':!.opencode' ':!runs'" }).allow, true);
});

test("F3-3: every non-bash tool is allowed now, so only forbidden commands and scope violations are counted as denied", async () => {
  const h = createHarness();
  // Roleless: every Task may write now, so one task declares a write_scope to give the report a real scope violation to count.
  const run = await startRun(h, [T("a"), T("b", { write_scope: ["src/**"] })], { constraints: { forbid_commands: ["git push*"] } });
  const a = sidOf(h, run, "a");
  assert.equal(h.core.guard(a, "webfetch", {}).allow, true, "a non-bash tool is allowed unless a rule denies it");
  assert.equal(h.core.guard(a, "websearch", {}).allow, true);
  assert.equal(allowed(h, a, "git push origin main"), false);
  const denied = journalKind(h, "attempt.denied");
  assert.deepEqual(denied.map((e) => e.denial), ["violation"], "no allowlist refusal exists: the only denial is the forbidden command");
  await done(h, run, "a", "klar");
  let reported = signalsOf((await peek(h)).events, "done")[0];
  assert.match(reported.note, /1 command\(s\) denied by the guard/, "the forbidden command is the only blocked command");
  assert.equal(h.journal.all().find((e) => e.kind === "signal" && e.signal === "done").denied_allowlist, undefined, "no allowlist refusal is journaled");

  const b = sidOf(h, run, "b");
  assert.equal(allowed(h, b, "git push origin main"), false);
  // Held to its declared write_scope: x.txt is outside src/**, so this is the scope violation the note must count.
  assert.equal(h.core.guard(b, "write", { filePath: "x.txt" }).allow, false);
  await done(h, run, "b", "klar");
  reported = signalsOf((await peek(h)).events, "done").find((e) => e.task === "b");
  assert.match(reported.note, /2 command\(s\) denied by the guard/, "forbidden command + scope violation");
});

// ------------------------------------------------------------------------------------------------ F3-4

test("F3-4: inheritPlan prepends the parent's rules verbatim; a rewritten rule is added, never replaces", () => {
  const t = (id, extra = {}) => ({ id, title: id, agent: "Parallel-Worker", profile: "read", prompt: "p", done_when: "d", ...extra });
  const parent = { objective: "p", max_concurrent: 2, constraints: { rules: ["R1: never touch index.html", "R2: files end with a newline"] }, tasks: [t("A", { profile: "orchestrate", write_scope: ["src/**"] }), t("B")] };
  const child = { objective: "c", max_concurrent: 2, constraints: { rules: ["R2: files end WITHOUT a newline", "R3: new"] }, tasks: [t("x")] };
  const opts = { limits: { depth_default: 2, depth_max: 3, tree_task_max: 30 }, projectRoot: "/p", platform: "linux", parentTaskId: "A", depthOf: () => 1 };
  const out = inheritPlan(parent, child, opts);
  assert.equal(out.ok, true);
  assert.deepEqual(out.plan.constraints.rules, ["R1: never touch index.html", "R2: files end with a newline", "R2: files end WITHOUT a newline", "R3: new"]);
  const same = inheritPlan(parent, { ...child, constraints: { rules: ["R1: never touch index.html"] } }, opts);
  assert.deepEqual(same.plan.constraints.rules, ["R1: never touch index.html", "R2: files end with a newline"], "a repeated rule is not doubled");
  const none = inheritPlan(parent, { ...child, constraints: undefined }, opts);
  assert.deepEqual(none.plan.constraints.rules, ["R1: never touch index.html", "R2: files end with a newline"]);
});

test("F3-4: a grandchild's prompt starts with the ancestors' rules word for word, whatever the middle plan wrote", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")], { constraints: { rules: ["R1: index.html is frozen", "R2: use tabs"] }, budget: { max_depth: 3 } });
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("m", { profile: "orchestrate", write_scope: ["src/x/**"] }), T("n")], { constraints: { rules: ["R2: use spaces"] } }, a);
  const m = sidOf(h, run2, "m");
  const run3 = await startRun(h, [T("g1"), T("g2")], { constraints: { rules: ["R4: extra"] } }, m);
  const g = h.fake.promptsTo(sidOf(h, run3, "g1"))[0].text;
  const lines = g.split("\n");
  assert.deepEqual(lines.slice(0, 4), ["R1: index.html is frozen", "R2: use tabs", "R2: use spaces", "R4: extra"]);
});

// ------------------------------------------------------------------------------------------------ F3-5

test("F3-5: files that global plugins write under undefined/ do not fail the run when audit_ignore lists them (DEC1: the default is empty; the E2E harness sets it with PS_LIMITS_JSON)", async () => {
  const h = createHarness({ limits: { audit_ignore: ["undefined/**"] } });
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  h.fake.changed = ["undefined/.cache/veritaserum/.keep", "undefined/.local/share/opencode/state/veritaserum-stop.log", "undefined/.selfcheckgpt-state/last-report.json", "src/ok.js"];
  await done(h, run, "w");
  await done(h, run, "b");
  assert.equal(h.core.snapshot(run).state, "done_unverified");
});

test("F3-5: a real out-of-scope file still fails, and limits.audit_ignore can be overridden (empty list ignores nothing)", async () => {
  const h = createHarness({ limits: { audit_ignore: ["undefined/**"] } });
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  h.fake.changed = ["undefined/.cache/x", "elsewhere/leak.txt"];
  await done(h, run, "w");
  await done(h, run, "b");
  assert.equal(h.core.snapshot(run).state, "failed");
  assert.deepEqual(h.core.snapshot(run).problems, ["scope_audit:elsewhere/leak.txt"]);

  const h2 = createHarness({ limits: { audit_ignore: [] } });
  const run2 = await startRun(h2, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  h2.fake.changed = ["undefined/.cache/x"];
  await done(h2, run2, "w");
  await done(h2, run2, "b");
  assert.equal(h2.core.snapshot(run2).state, "failed");

  const h3 = createHarness({ limits: { audit_ignore: ["tmp-*/**", "scratch/"] } });
  const run3 = await startRun(h3, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  h3.fake.changed = ["tmp-1/a/b.txt", "scratch/z"];
  await done(h3, run3, "w");
  await done(h3, run3, "b");
  assert.equal(h3.core.snapshot(run3).state, "done_unverified", "globs and old-style prefixes both work");
});
