// Supervisor core, theme: write guard, integration and verification, journal replay and recovery
// (design 5.10, 5.11, 5.14, 5.19, section 7).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, createMemoryJournal, T, startRun, sidOf, taskOf, peek, settle } from "./fake-runtime.mjs";
import { profileRules, ruleVerdict, replayEvents, snapshotAll } from "../core.mjs";

const signalsOf = (events, name) => events.filter((e) => e.signal === name);
const done = (h, runId, taskId, summary = "ok") => h.core.report(sidOf(h, runId, taskId), { kind: "done", summary });
const stateOf = (h, runId) => h.core.snapshot(runId).state;
const scoped = (id, scope, extra = {}) => T(id, { profile: "write", write_scope: scope, ...extra });

// ---------------------------------------------------------------- profile rules (5.11)

test("profile rules: allow every tool first, forbid_commands last; every task may edit and bash is open", () => {
  const write = profileRules(T("a", { profile: "write" }), { forbid_commands: ["*rollback*"] });
  assert.deepEqual(write[0], { permission: "*", pattern: "*", action: "allow" }, "allow unless denied: the surface starts open");
  assert.deepEqual(write.at(-1), { permission: "bash", pattern: "*rollback*", action: "deny" });
  assert.equal(ruleVerdict(write, "bash", "git rollback now"), "deny", "forbid_commands still beats the open surface");
  const read = profileRules(T("a"), {});
  assert.ok(read.some((r) => ["edit", "write", "delete"].includes(r.permission) && r.action === "allow"), "roleless: every task gets the write tools");
  assert.ok(read.some((r) => r.permission === "bash" && r.pattern === "*" && r.action === "allow"), "bash is open for every task");
  assert.equal(ruleVerdict(read, "bash", "anything; with | metacharacters"), "allow", "no shell-metacharacter deny remains");
  assert.ok(read.every((r) => r.permission !== "question" || r.action !== "allow"));
  const orchestrate = profileRules(T("a", { profile: "orchestrate" }), {});
  assert.ok(["ps_plan", "ps_start", "ps_wait", "ps_control", "ps_view"].every((name) => orchestrate.some((r) => r.permission === name && r.action === "allow")));
  assert.deepEqual(orchestrate, read, "the profile is display metadata: every task gets the same rules");
  const readOnly = profileRules(T("a", { profile: "write" }), { read_only: true });
  assert.ok(!readOnly.some((r) => ["edit", "write", "delete"].includes(r.permission) && r.action === "allow"), "read_only removes the write tools");
  const verify = profileRules(T("a", { profile: "verify" }), {});
  assert.ok(verify.some((r) => r.permission === "bash" && r.pattern === "*" && r.action === "allow"), "verify keeps the open bash surface");
  assert.ok(verify.some((r) => r.permission === "edit" && r.action === "allow"), "roleless: verify receives the same tool surface");
  const withCommands = profileRules(T("a", { profile: "verify" }), {}, { commands: ["make check", "./verify.sh --fast"] });
  // The plan's verify commands are allowed as the WHOLE string, exactly as written.
  assert.ok(withCommands.some((r) => r.permission === "bash" && r.pattern === "make check" && r.action === "allow"));
  assert.ok(withCommands.some((r) => r.permission === "bash" && r.pattern === "./verify.sh --fast" && r.action === "allow"));
  assert.ok(!withCommands.some((r) => r.pattern === "make check*"), "no prefix match for a verify command");
  assert.ok(!withCommands.some((r) => r.pattern === "*;*" && r.action === "deny"), "bash is open: no shell-metacharacter deny rule");
});

// ---------------------------------------------------------------- guard (5.10)

test("guard blocks writes outside a task's declared write_scope and forbidden commands; each leaves a scope_violation", async () => {
  const h = createHarness();
  const runId = await startRun(h, [scoped("a", ["src/a/**"]), scoped("b", ["src/b/**"])], { constraints: { forbid_commands: ["*rollback.sh*"] } });
  const a = sidOf(h, runId, "a");
  const b = sidOf(h, runId, "b");
  assert.equal(h.core.guard(a, "write", { filePath: "src/a/x.go" }).allow, true);
  assert.equal(h.core.guard(a, "write", { filePath: "src/b/x.go" }).allow, false);
  assert.equal(h.core.guard(b, "edit", { filePath: "src/b/x.go" }).allow, true, "a roleless task may write inside its own declared write_scope");
  assert.equal(h.core.guard(b, "edit", { filePath: "src/a/x.go" }).allow, false, "each task is held to its own declared write_scope, not a role");
  assert.equal(h.core.guard(a, "bash", { command: "bash ./rollback.sh now" }).allow, false);
  assert.equal(h.core.guard(a, "bash", { command: "go test ./..." }).allow, true);
  const violations = signalsOf((await peek(h)).events, "scope_violation");
  assert.equal(violations.length, 3);
  assert.ok(violations.every((e) => e.wake));
  assert.equal(taskOf(h, runId, "a").violations, 2);
});

test("guard ignores sessions it does not supervise and tools it does not police, and never throws", async () => {
  const h = createHarness();
  const runId = await startRun(h, [scoped("a", ["src/**"]), T("b")]);
  const a = sidOf(h, runId, "a");
  assert.deepEqual(h.core.guard("not-a-ps-session", "write", { filePath: "/etc/passwd" }), { allow: true });
  assert.deepEqual(h.core.guard(a, "read", { filePath: "/etc/passwd" }), { allow: true });
  for (const args of [undefined, null, "text", 5, {}, { filePath: 7 }, { command: {} }]) {
    assert.doesNotThrow(() => h.core.guard(a, "write", args));
    assert.doesNotThrow(() => h.core.guard(a, "bash", args));
  }
  assert.equal(h.core.guard(a, "write", {}).allow, false, "a write without a path cannot be shown to be in scope");
});

test("absolute paths are matched relative to the project directory", async () => {
  const h = createHarness({ directory: "C:\\work\\proj" });
  const runId = await startRun(h, [scoped("a", ["src/a/**"]), T("b")]);
  const a = sidOf(h, runId, "a");
  assert.equal(h.core.guard(a, "edit", { filePath: "C:\\work\\proj\\src\\a\\x.go" }).allow, true);
  assert.equal(h.core.guard(a, "edit", { filePath: "c:/work/proj/src/a/x.go" }).allow, true, "drive letter case does not matter");
  assert.equal(h.core.guard(a, "edit", { filePath: "C:\\work\\proj\\src\\b\\x.go" }).allow, false);
  assert.equal(h.core.guard(a, "edit", { filePath: "C:\\work\\other\\src\\a\\x.go" }).allow, false, "outside the project");
  assert.equal(h.core.guard(a, "edit", { filePath: "src/a/../b/x.go" }).allow, false, "dot-dot cannot escape the scope");
  assert.equal(h.core.guard(a, "edit", { filePath: "./src/a/x.go" }).allow, true);
});

test("apply_patch is checked file by file", async () => {
  const h = createHarness();
  const runId = await startRun(h, [scoped("a", ["src/a/**"]), T("b")]);
  const a = sidOf(h, runId, "a");
  const patch = (...files) => ({ patchText: ["*** Begin Patch", ...files.map((f) => `*** Update File: ${f}`), "*** End Patch"].join("\n") });
  assert.equal(h.core.guard(a, "apply_patch", patch("src/a/x.go", "src/a/y.go")).allow, true);
  assert.equal(h.core.guard(a, "apply_patch", patch("src/a/x.go", "src/b/y.go")).allow, false);
  assert.equal(h.core.guard(a, "apply_patch", { patchText: "garbage" }).allow, false);
});

test("read_only turns every write into a violation, even for a write task", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a", { profile: "write" }), T("b")], { constraints: { read_only: true } });
  assert.equal(h.core.guard(sidOf(h, runId, "a"), "edit", { filePath: "x.js" }).allow, false);
});

// ---------------------------------------------------------------- integration (5.14)

test("all tasks done without a verify step: done_unverified, and the owner is woken with run_done", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  const waiting = h.core.wait("root", { runId, timeoutMs: 600_000 });
  await done(h, runId, "a");
  await done(h, runId, "b");
  const result = { events: [...(await waiting).events, ...(await peek(h, { runId })).events] };
  assert.equal(stateOf(h, runId), "done_unverified");
  assert.equal(h.core.snapshot(runId).verified, false);
  const finished = signalsOf(result.events, "run_done")[0];
  assert.equal(finished.wake, true);
  assert.match(finished.note, /done_unverified/);
});

test("with a verify step a verifier child runs after the work, then the run is done and verified", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { verify: { agent: "verifier", commands: ["npm test"], done_when: "tests pass" } });
  await done(h, runId, "a", "A-RESULT");
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "running", "waiting for the verifier");
  const verify = taskOf(h, runId, "verify");
  assert.equal(verify.agent, "verifier");
  assert.equal(verify.profile, "verify");
  assert.equal(verify.state, "active");
  const prompt = h.fake.promptsTo(verify.sid)[0];
  assert.equal(prompt.agent, "verifier");
  assert.match(prompt.text, /npm test/);
  assert.match(prompt.text, /tests pass/);
  assert.doesNotMatch(prompt.text, /A-RESULT/, "P4-3: a verifier does not get the workers' prose, only artifacts and done_when");
  assert.match(prompt.text, /\[input a\]/);
  assert.ok(h.fake.sessions.at(-1).permission.some((r) => r.permission === "bash" && r.pattern === "npm test" && r.action === "allow"), "plan.verify.commands become exact bash allow rules");
  assert.ok(h.fake.sessions.at(-1).permission.some((r) => r.permission === "bash" && r.pattern === "*" && r.action === "allow"), "bash is open unless a rule denies it");
  h.core.noteToolDone(verify.sid, { tool: "bash", command: "npm test" }); // F1-4: the evidence that the command really ran
  await h.core.report(verify.sid, { kind: "done", summary: "ok" });
  assert.equal(stateOf(h, runId), "done");
  assert.equal(h.core.snapshot(runId).verified, true);
  const events = (await peek(h)).events;
  assert.equal(signalsOf(events, "verify_result").length, 1);
  assert.match(signalsOf(events, "run_done").at(-1).note, /verified/);
});

test("a failing verifier fails the run", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { verify: { done_when: "tests pass" } });
  await done(h, runId, "a");
  await done(h, runId, "b");
  await h.core.report(sidOf(h, runId, "verify"), { kind: "failed", summary: "2 tests fail" });
  assert.equal(stateOf(h, runId), "failed");
  assert.equal(h.core.snapshot(runId).verified, false);
});

test("the verify agent is checked like any other agent", async () => {
  const h = createHarness({ agents: ["Parallel-Worker"] });
  const result = await h.core.plan("root", { objective: "x", max_concurrent: 2, tasks: [T("a"), T("b")], verify: { done_when: "ok" } });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "agent_not_found" && e.task === "verify"));
});

test("integration fails on: a failed task, a change outside the write scopes, a scope violation, a missing artifact", async () => {
  async function outcome(setup) {
    const h = createHarness();
    const runId = await startRun(h, [scoped("a", ["src/a/**"], { artifacts: ["out/a.md"] }), T("b")]);
    h.fs.files.add("out/a.md");
    await setup(h, runId);
    for (const id of ["a", "b"]) if (taskOf(h, runId, id).attemptState === "working") await done(h, runId, id);
    return { state: stateOf(h, runId), h, runId };
  }
  assert.equal((await outcome(async (h) => { h.fake.changed = ["src/z/x.go"]; })).state, "failed");
  // a probe the guard BLOCKED left nothing behind: the run stays done and the blocked attempt is reported (E2E s2 round 2)
  const blocked = await outcome(async (h, runId) => { h.core.guard(sidOf(h, runId, "a"), "write", { filePath: "nope.go" }); });
  assert.equal(blocked.state, "done_unverified");
  assert.match(signalsOf((await peek(blocked.h)).events, "run_done")[0].note, /1 blocked scope violation/);
  assert.equal((await outcome(async (h) => { h.fake.changed = ["src/a/x.go"]; })).state, "done_unverified");
  assert.equal((await outcome(async (h, runId) => { await h.core.report(sidOf(h, runId, "a"), { kind: "failed", summary: "x" }); })).state, "failed");
  const gone = await outcome(async (h, runId) => { await done(h, runId, "a"); h.fs.files.delete("out/a.md"); });
  assert.equal(gone.state, "failed");
  const note = signalsOf((await peek(gone.h)).events, "run_done")[0].note;
  assert.match(note, /artifact_missing:out\/a\.md/);
});

test("the write audit ignores files that were already changed before the run and files other active runs may write", async () => {
  const h = createHarness();
  h.fake.changed = ["notes/old.md"]; // dirty before the run starts
  const first = await startRun(h, [scoped("a", ["src/a/**"]), T("b")]);
  await startRun(h, [scoped("c", ["docs/**"]), T("d")]); // another run, still active
  h.fake.changed = ["notes/old.md", "src/a/x.go", "docs/new.md"];
  await done(h, first, "a");
  await done(h, first, "b");
  assert.equal(stateOf(h, first), "done_unverified");
});

test("new untracked directories reported as `dir/` are allowed when a write scope covers them", async () => {
  const h = createHarness();
  const runId = await startRun(h, [scoped("a", ["out/**"]), T("b")]);
  h.fake.changed = ["out/"];
  await done(h, runId, "a");
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "done_unverified");
});

test("when the change list cannot be read the audit is skipped with a note instead of failing the run", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  h.fake.failNext("changedFiles");
  await done(h, runId, "a");
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "done_unverified");
  assert.equal(signalsOf((await peek(h)).events, "scope_audit_unavailable").length, 1);
});

test("a wrong-agent task keeps the run from completing", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  await h.fake.emit({ sid: sidOf(h, runId, "a"), type: "assistant", agent: "OpenCode-Builder", costDelta: 0 });
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "failed");
});

test("a failed run can be reopened by retrying its failed task", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  await h.core.report(sidOf(h, runId, "a"), { kind: "failed", summary: "x" });
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "failed");
  assert.equal((await h.core.control("root", runId, "a", "retry")).ok, true);
  assert.equal(stateOf(h, runId), "running");
  await done(h, runId, "a");
  assert.equal(stateOf(h, runId), "done_unverified");
});

test("a paused run whose active tasks all finish is integrated", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { budget: { max_cost_usd: 1 } });
  await h.fake.emit({ sid: sidOf(h, runId, "a"), type: "assistant", agent: "Parallel-Worker", costDelta: 2 });
  assert.equal(stateOf(h, runId), "paused_budget");
  await done(h, runId, "a");
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "done_unverified");
});

test("a finished run cannot be retried or cancelled", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  await done(h, runId, "a");
  await done(h, runId, "b");
  assert.equal((await h.core.control("root", runId, "a", "retry")).error, "run_not_active");
  assert.equal((await h.core.control("root", runId, undefined, "cancel")).error, "run_finished");
});

// ---------------------------------------------------------------- journal and replay (5.5, 5.19)

async function mixedScenario() {
  const h = createHarness({ parentModel: { providerID: "minimax", modelID: "M3" } });
  const runId = await startRun(
    h,
    [T("a", { title: "첫 일" }), T("b"), T("c", { after: ["a"], inputs: ["a"] }), scoped("d", ["src/d/**"])],
    { budget: { max_cost_usd: 1 }, campaign: "c1", constraints: { rules: ["규칙"] }, verify: { done_when: "ok" } },
  );
  await done(h, runId, "a", "A 끝");
  await h.fake.emit({ sid: sidOf(h, runId, "b"), type: "assistant", agent: "Parallel-Worker", costDelta: 0.85, tokensDelta: 10 });
  await h.fake.emit({ sid: sidOf(h, runId, "b"), type: "permission_asked", requestId: "per_1", permission: "bash", pattern: "ls" });
  await h.core.control("root", runId, "b", "answer", "once");
  await h.core.control("root", runId, "c", "note", "hello");
  await h.core.report(sidOf(h, runId, "c"), { kind: "progress", summary: "half" });
  h.core.guard(sidOf(h, runId, "d"), "write", { filePath: "elsewhere.go" });
  await h.core.report(sidOf(h, runId, "d"), { kind: "failed", summary: "no" });
  await h.core.control("root", runId, "d", "retry");
  const asking = h.core.ask(sidOf(h, runId, "d"), { question: "q?" });
  await h.core.control("root", runId, "d", "answer", "A");
  await asking;
  await h.fake.emit({ sid: sidOf(h, runId, "b"), type: "idle" });
  await h.advance(15_000, 5_000);
  return { h, runId };
}

test("replaying the journal reproduces the live state exactly", async () => {
  const { h } = await mixedScenario();
  const live = new Map(h.core.snapshotsOwnedBy("root").map((run) => [run.id, run]));
  const replayed = h.core.replay(h.journal.all());
  assert.deepEqual([...replayed], [...live]);
  assert.ok(live.size >= 1);
  const [run] = live.values();
  assert.ok(run.tasks.some((t) => t.violations > 0) && run.tasks.some((t) => t.interventions > 0) && run.cost > 0, "the scenario really exercised the state");
});

test("replay is pure: frozen events work, order of delivery does not matter, and the events are not changed", async () => {
  const { h } = await mixedScenario();
  const events = h.journal.all().map((e) => structuredClone(e));
  const frozen = structuredClone(events);
  const deepFreeze = (value) => { if (value && typeof value === "object") { Object.freeze(value); Object.values(value).forEach(deepFreeze); } return value; };
  deepFreeze(events);
  const once = snapshotAll(replayEvents(events));
  const shuffled = [...events].reverse();
  assert.deepEqual([...h.core.replay(shuffled)], [...once], "the core sorts by seq");
  assert.deepEqual(events, frozen);
});

test("replay survives garbage and unknown events", async () => {
  const { h } = await mixedScenario();
  const events = h.journal.all();
  const noisy = [null, 3, "x", {}, { seq: 1 }, { seq: "x", kind: "run.created" }, { seq: 9999, kind: "from.the.future", run: "run1" }, { seq: 10000, kind: "attempt.ended", run: "ghost", attempt: "attX" }, ...events];
  assert.deepEqual([...h.core.replay(noisy)], [...h.core.replay(events)]);
  assert.deepEqual([...h.core.replay(null)], []);
  assert.deepEqual([...h.core.replay(undefined)], []);
});

test("the journal holds plan, events, reports and control text only - never tool output", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "short" });
  assert.ok(h.journal.all().every((e) => !("output" in e) && !("toolOutput" in e)));
});

// ---------------------------------------------------------------- recovery (5.19)

test("recover: unfinished attempts become interrupted and wake the owner; finished ones stay finished", async () => {
  const { h, runId } = await mixedScenario();
  const before = h.journal.all().length;
  const second = createHarness();
  await second.core.recover(h.journal.loadAll());
  const snap = second.core.snapshot(runId);
  const byId = Object.fromEntries(snap.tasks.map((t) => [t.id, t]));
  assert.equal(byId.a.attemptState, "reported_done");
  assert.equal(byId.b.attemptState, "interrupted");
  assert.equal(byId.c.attemptState, "interrupted");
  assert.equal(byId.d.attemptState, "interrupted");
  const woken = await second.core.wait("root", { timeoutMs: 1000 });
  assert.equal(signalsOf(woken.events, "interrupted").length, 3);
  assert.ok(signalsOf(woken.events, "interrupted").every((e) => e.wake));
  assert.ok(before > 10);
  assert.equal(second.journal.all().every((e) => e.kind === "attempt.ended" || e.kind === "signal" || ["delivering", "delivered", "consumed", "sent", "escalation_snapshot", "supervisor_resumed"].includes(e.kind) || e.kind.startsWith("task.") || e.kind.startsWith("run.")), true, "only new facts are journaled, replayed events are not written again");
});

test("recover: counters continue, a started plan stays idempotent, and `retry continue` resumes the old session", async () => {
  const first = createHarness();
  const planned = await first.core.plan("root", { objective: "x", max_concurrent: 5, tasks: [T("a"), T("b")] });
  const { runId } = await first.core.start("root", planned.planId);
  const oldSid = sidOf(first, runId, "a");
  const maxSeq = first.journal.all().at(-1).seq;

  const second = createHarness();
  await second.core.recover(first.journal.loadAll());
  const again = await second.core.start("root", planned.planId);
  assert.deepEqual([again.ok, again.runId, again.existing], [true, runId, true]);
  const next = await startRun(second, [T("x"), T("y")]);
  assert.notEqual(next, runId);
  assert.ok(second.journal.all().every((e) => e.seq > maxSeq));
  assert.equal(second.fake.sessions[0].id, "s1", "fake ids restart; only ours matter below");

  const reopened = await second.core.control("root", runId, "a", "retry", "", { mode: "continue" });
  assert.equal(reopened.ok, true);
  assert.equal(taskOf(second, runId, "a").sid, oldSid);
  assert.equal(second.core.snapshot(runId).state, "running");
  assert.equal(second.fake.callsOf("createSession").length, 2, "only the new run's two sessions were created");
});

test("recover: an attempt still `starting` when the server died is interrupted too", async () => {
  const first = createHarness();
  const planned = await first.core.plan("root", { objective: "x", max_concurrent: 5, tasks: [T("a"), T("b")] });
  first.fake.hold("createSession");
  void first.core.start("root", planned.planId);
  await settle();
  const midway = first.journal.loadAll();

  const second = createHarness();
  await second.core.recover(midway);
  const runId = [...midway.keys()][0];
  const a = taskOf(second, runId, "a");
  assert.equal(a.attemptState, "interrupted");
  assert.equal(a.sid, null);
});

test("recover accepts an empty or odd journal without failing", async () => {
  for (const input of [undefined, null, new Map(), [], new Map([["run1", null]]), new Map([["run1", [{ seq: 1, kind: "nonsense" }]]])]) {
    const h = createHarness();
    await h.core.recover(input);
    assert.deepEqual(h.core.snapshotsOwnedBy("root"), []);
  }
});

test("a journal loaded from disk-like storage (its own Map of copies) recovers the same state", async () => {
  const { h, runId } = await mixedScenario();
  const copy = createMemoryJournal();
  for (const { runId: key, event } of h.journal.entries) copy.append(key, event);
  const second = createHarness();
  await second.core.recover(copy.loadAll());
  const live = h.core.snapshot(runId);
  const recovered = second.core.snapshot(runId);
  assert.equal(recovered.cost, live.cost);
  assert.deepEqual(recovered.tasks.map((t) => t.id), live.tasks.map((t) => t.id));
  assert.equal(recovered.plan.objective, live.plan.objective);
});

test("the write audit ignores tool bookkeeping paths (.omo, .opencode, .git, .mnm, node_modules) that OpenCode plugins write during a run", async () => {
  // Found in E2E: omO writes .omo/run-continuation/<session>.json into the project while a child runs.
  const h = createHarness();
  const runId = await startRun(h, [scoped("a", ["src/a/**"]), T("b")]);
  h.fake.changed = [".omo/run-continuation/ses_x.json", ".opencode/state/x.json", ".mnm/lock", "node_modules/x/index.js", "src/a/x.go"];
  await done(h, runId, "a");
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "done_unverified");
  // a real out-of-scope file next to them still fails the run
  const h2 = createHarness();
  const run2 = await startRun(h2, [scoped("a", ["src/a/**"]), T("b")]);
  h2.fake.changed = [".omo/run-continuation/ses_x.json", "src/z/leak.go"];
  await done(h2, run2, "a");
  await done(h2, run2, "b");
  assert.equal(stateOf(h2, run2), "failed");
});

test("hook output under runs/claude-code/ is bookkeeping, and extra prefixes can be added with limits.audit_ignore", async () => {
  // Found in E2E: the user's global flow-probe hooks write runs/claude-code/<session>.jsonl into the project.
  const h = createHarness();
  const runId = await startRun(h, [scoped("a", ["src/a/**"]), T("b")]);
  h.fake.changed = ["runs/claude-code/728bc49d.jsonl", "src/a/x.go"];
  await done(h, runId, "a");
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "done_unverified");

  const h2 = createHarness({ limits: { audit_ignore: ["scratch/"] } });
  const run2 = await startRun(h2, [scoped("a", ["src/a/**"]), T("b")]);
  h2.fake.changed = ["scratch/tmp.txt"];
  await done(h2, run2, "a");
  await done(h2, run2, "b");
  assert.equal(stateOf(h2, run2), "done_unverified");
});

test("when the audit fails before the verifier ran, verification is reported as skipped, not failed", async () => {
  const h = createHarness();
  const runId = await startRun(h, [scoped("a", ["src/a/**"]), T("b")], { verify: { done_when: "tests pass" } });
  h.fake.changed = ["src/z/leak.go"];
  await done(h, runId, "a");
  await done(h, runId, "b");
  assert.equal(stateOf(h, runId), "failed");
  assert.equal(h.core.snapshot(runId).verified, false, "a failed run is never verified");
  assert.equal(h.core.snapshot(runId).verification, "skipped", "verification did not run, so it is not failed");
  assert.equal(taskOf(h, runId, "verify"), undefined, "no verifier child was started");
});

test("a plan without plan.verify but with a finished verify-profile task counts as verified (E2E s2 round 2)", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b"), T("v", { profile: "verify", agent: "verifier", after: ["a", "b"] })]);
  await done(h, runId, "a");
  await done(h, runId, "b");
  await done(h, runId, "v");
  assert.equal(stateOf(h, runId), "done");
  assert.equal(h.core.snapshot(runId).verified, true);
  const events = (await peek(h)).events;
  assert.equal(signalsOf(events, "verify_result").length, 1);
  assert.match(signalsOf(events, "run_done").at(-1).note, /verified/);
});

test("a failing verify-profile task fails the run", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b"), T("v", { profile: "verify", agent: "verifier", after: ["a", "b"] })]);
  await done(h, runId, "a");
  await done(h, runId, "b");
  await h.core.report(sidOf(h, runId, "v"), { kind: "failed", summary: "2 tests fail" });
  assert.equal(stateOf(h, runId), "failed");
});

test("the verifier is told that tool bookkeeping files are not project changes (E2E s4 round 4: a 'clean tree' check failed on .omo/ and runs/claude-code/)", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { verify: { agent: "verifier", commands: ["git status --porcelain"], done_when: "tree clean" } });
  await done(h, runId, "a");
  await done(h, runId, "b");
  const prompt = h.fake.promptsTo(taskOf(h, runId, "verify").sid)[0].text;
  for (const path of [".omo/", ".opencode/", ".mnm/", "runs/claude-code/"]) assert.ok(prompt.includes(path), `mentions ${path}`);
});
