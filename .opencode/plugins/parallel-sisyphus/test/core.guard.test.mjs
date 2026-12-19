// Supervisor core, theme: constraints a sub-plan inherits and the guard that enforces a profile by itself
// (design 5.24.7, 5.24.9, 5.24.16, 5.24.17).
import test from "node:test";
import path from "node:path";
import assert from "node:assert/strict";
import { createHarness, T, P, startRun, sidOf, peek } from "./fake-runtime.mjs";
import { profileRules, ruleVerdict } from "../core.mjs";

const orch = (id, scope = ["src/**"]) => T(id, { profile: "orchestrate", write_scope: scope });
const codes = (res) => res.errors.map((e) => e.code);

async function under(h, parentOverrides = {}, scope = ["src/**"]) {
  const run1 = await startRun(h, [orch("o", scope), T("b")], parentOverrides);
  return { run1, o: sidOf(h, run1, "o") };
}

// ---------------------------------------------------------------- inheritance

test("read_only and forbid_commands of the parent are written into the sub-plan and into the child sessions' rules", async () => {
  const h = createHarness();
  const { o } = await under(h, { constraints: { read_only: true, forbid_commands: ["git push"] } }, undefined);
  const planned = await h.core.plan(o, P([T("x"), T("y")], { constraints: { forbid_commands: ["rm -rf"] } }));
  assert.equal(planned.ok, true);
  const started = await h.core.start(o, planned.planId);
  const run = h.core.snapshot(started.runId);
  assert.equal(run.plan.constraints.read_only, true);
  assert.deepEqual(new Set(run.plan.constraints.forbid_commands), new Set(["*git push*", "*rm -rf*"]), "union, wrapped so that `cd x && git push` is caught");
  const rules = h.fake.sessions.at(-1).permission;
  assert.ok(rules.some((r) => r.permission === "bash" && r.pattern === "*git push*" && r.action === "deny"));
});

test("a sub-plan that loosens a constraint, raises the budget or writes outside the orchestrator's scope is refused", async () => {
  const h = createHarness();
  const { o } = await under(h, { constraints: { read_only: false }, budget: { max_cost_usd: 2 } }, ["src/app/**"]);
  const tooBig = await h.core.plan(o, P([T("x"), T("y")], { budget: { max_cost_usd: 9 } }));
  assert.ok(codes(tooBig).includes("budget_above_parent"));
  assert.doesNotMatch(JSON.stringify(tooBig.errors), /\b2\b|9/, "no amounts in the refusal");
  const outside = await h.core.plan(o, P([T("w", { profile: "write", write_scope: ["src/other/**"] }), T("y")]));
  assert.ok(codes(outside).includes("write_scope_outside_parent"));
  const inside = await h.core.plan(o, P([T("w", { profile: "write", write_scope: ["src/app/x/**"] }), T("y")]));
  assert.equal(inside.ok, true);
  const sibling = await h.core.plan(o, P([T("w", { profile: "write", write_scope: ["src/application/**"] }), T("y")]));
  assert.ok(codes(sibling).includes("write_scope_outside_parent"), "src/application is not inside src/app");
});

test("roleless plan guardrail: a task without write_scope may have write tasks below; under read_only a write_scope is refused", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("o", { profile: "orchestrate" }), T("b")]);
  const o = sidOf(h, run1, "o");
  const write = await h.core.plan(o, P([T("w", { profile: "write", write_scope: ["src/**"] }), T("y")]));
  assert.equal(write.ok, true, "every node may plan a write task below; the write task's own write_scope still bounds it");
  const h2 = createHarness();
  const run2 = await startRun(h2, [T("o", { profile: "orchestrate" }), T("b")], { constraints: { read_only: true }, budget: { max_depth: 3 } });
  const planned = await h2.core.plan(sidOf(h2, run2, "o"), P([orch("o2"), T("b2")]));
  assert.ok(codes(planned).includes("write_scope_in_read_only"));
});

test("inputs that point outside the caller's subtree are out_of_scope", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [orch("o"), T("b")]);
  const o = sidOf(h, run1, "o");
  const refused = await h.core.plan(o, P([T("x", { inputs: [`${run1}:b`] }), T("y")]));
  assert.ok(codes(refused).includes("out_of_scope"));
});

// ---------------------------------------------------------------- guard: whole profile, allow unless denied

test("the guard allows every tool unless a rule denies it: webfetch, websearch and the orchestration tools pass for every task", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("w", { profile: "write", write_scope: ["src/**"] }), orch("o", ["docs/**"])]);
  const [r, w, o] = ["r", "w", "o"].map((id) => sidOf(h, run, id));
  for (const sid of [r, w, o]) {
    for (const tool of ["webfetch", "websearch", "task", "call_omo_agent", "question", "skill"]) assert.equal(h.core.guard(sid, tool, {}).allow, true, `${tool} allowed unless a rule denies it`);
    for (const tool of ["read", "grep", "glob", "ps_report", "ps_ask", "ps_plan", "ps_start", "ps_wait", "ps_control", "ps_view"]) assert.equal(h.core.guard(sid, tool, { filePath: "README.md" }).allow, true, `${tool} allowed`);
  }
  assert.equal(h.core.guard(r, "ps_wait", {}).allow, true, "every task has the orchestration tools");
  assert.equal(h.core.guard(o, "ps_wait", {}).allow, true);
  assert.equal(h.core.guard(r, "edit", { filePath: "src/a.js" }).allow, true, "a roleless task may edit; only a declared write_scope bounds it");
  assert.equal(h.core.guard(w, "edit", { filePath: "src/a.js" }).allow, true);
  assert.equal(h.core.guard(w, "edit", { filePath: "docs/a.js" }).allow, false, "a declared write_scope still bounds every write");
});

test("allow unless denied: profileRules starts with allow(\"*\"), webfetch and websearch resolve to allow, and only the plan constraints deny", async () => {
  const rules = profileRules({ id: "r", write_scope: [] }, {});
  assert.deepEqual(rules[0], { permission: "*", pattern: "*", action: "allow" }, "the first rule allows every tool");
  assert.equal(ruleVerdict(rules, "webfetch"), "allow");
  assert.equal(ruleVerdict(rules, "websearch"), "allow");
  assert.equal(ruleVerdict(rules, "bash", "git push"), "allow", "bash is open by default");
  const limited = profileRules({ id: "r" }, { forbid_commands: ["git push"] });
  assert.equal(ruleVerdict(limited, "webfetch"), "allow", "forbid_commands names bash commands, not the web tools");
  assert.equal(ruleVerdict(limited, "websearch"), "allow");
  assert.equal(ruleVerdict(limited, "bash", "git push"), "deny", "the literal forbid rule is last");
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("x")], { constraints: { forbid_commands: ["git push"] } });
  assert.equal(h.core.guard(sidOf(h, run, "r"), "bash", { command: "git push origin main" }).allow, false, "the guard still denies a forbid_commands variant");
  assert.equal(h.core.guard(sidOf(h, run, "r"), "webfetch", {}).allow, true, "and still allows webfetch");
});

test("bash for read-type profiles: bash is open, metacharacters included; only forbid_commands and protected locations deny", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("v", { profile: "verify" })], { verify: { commands: ["cd app && npm test"] } });
  const [r, v] = ["r", "v"].map((id) => sidOf(h, run, id));
  assert.equal(h.core.guard(r, "bash", { command: "git status" }).allow, true);
  assert.equal(h.core.guard(r, "bash", { command: "git status; rm -rf x" }).allow, true);
  assert.equal(h.core.guard(r, "bash", { command: "git diff > out.txt" }).allow, true);
  assert.equal(h.core.guard(r, "bash", { command: "git log --output=x" }).allow, true);
  assert.equal(h.core.guard(r, "bash", { command: "echo hi" }).allow, true, "bash is open for a read-type task too");
  assert.equal(h.core.guard(v, "bash", { command: "cd app && npm test" }).allow, true, "the plan's own command, exactly");
  assert.equal(h.core.guard(v, "bash", { command: "cd other && npm test" }).allow, true, "bash is open; no shell-metacharacter deny remains");
  assert.equal(h.core.guard(v, "bash", { command: "npm test" }).allow, true);
});

test("the journal folder, the OpenCode data folder and the database are not readable; this repo's script is", async () => {
  const dataDirs = { journalDir: "C:\\Users\\x\\.local\\share\\opencode\\parallel-sisyphus", dataDir: "C:\\Users\\x\\.local\\share\\opencode" };
  const h = createHarness({ dataDirs, directory: "C:\\work\\proj", projectRoot: "C:\\work\\proj" });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  assert.equal(h.core.guard(a, "read", { filePath: "C:\\Users\\x\\.local\\share\\opencode\\parallel-sisyphus\\run1.jsonl" }).allow, false);
  assert.equal(h.core.guard(a, "grep", { path: "C:\\Users\\x\\.local\\share\\opencode", pattern: "x" }).allow, false);
  assert.equal(h.core.guard(a, "read", { filePath: "C:\\Users\\x\\.local\\share\\opencode\\opencode.db" }).allow, false);
  assert.equal(h.core.guard(a, "bash", { command: "cat C:/Users/x/.local/share/opencode/opencode.db" }).allow, false);
  assert.equal(h.core.guard(a, "bash", { command: "cat scripts/parallel-sisyphus.ps1" }).allow, true);
  assert.equal(h.core.guard(a, "read", { filePath: "scripts/parallel-sisyphus.ps1" }).allow, true);
  const events = (await peek(h)).events;
  assert.ok(events.filter((e) => e.signal === "scope_violation").length >= 3, "each refusal is reported");
});

test("write_scope uses path pieces and normalization: src/foobar is not src/foo, .. and backslashes are handled", async () => {
  const h = createHarness({ directory: "/work/proj", projectRoot: "/work/proj" });
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/foo/**"] }), T("b")]);
  const w = sidOf(h, run, "w");
  assert.equal(h.core.guard(w, "write", { filePath: "src/foo/a.js" }).allow, true);
  assert.equal(h.core.guard(w, "write", { filePath: "src\\foo\\a.js" }).allow, true);
  assert.equal(h.core.guard(w, "write", { filePath: "src/foobar/a.js" }).allow, false);
  assert.equal(h.core.guard(w, "write", { filePath: "src/foo/../bar/a.js" }).allow, false);
  assert.equal(h.core.guard(w, "write", { filePath: "/etc/passwd" }).allow, false);
});

test("a violation is journaled at once, without waiting for the command queue", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  const w = sidOf(h, run, "w");
  const held = h.fake.hold("changedFiles");
  const busyQueue = h.core.plan("root", P([T("p"), T("q")])).catch(() => {});
  void busyQueue;
  const verdict = h.core.guard(w, "write", { filePath: "docs/x.md" });
  assert.equal(verdict.allow, false);
  assert.equal(h.journal.all().some((e) => e.kind === "signal" && e.signal === "scope_violation"), true, "journaled synchronously");
  held.release();
});

// ---------------------------------------------------------------- forks and task-tool children

test("a fork or task-tool child registered with the core gets the original child's profile, and a journal child cannot be overridden", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("w", { profile: "write", write_scope: ["src/**"] })]);
  const w = sidOf(h, run, "w");
  h.core.registerFork("forkW", { run, task: "w", attempt: "att2" });
  h.core.registerFork("forkW", { run, task: "w", attempt: "att2" }); // idempotent
  assert.deepEqual(h.core.psContext("forkW"), { kind: "fork", run, task: "w", attempt: "att2" });
  assert.equal(h.core.guard("forkW", "write", { filePath: "src/a.js" }).allow, true);
  assert.equal(h.core.guard("forkW", "write", { filePath: "docs/a.js" }).allow, false);
  assert.equal(h.core.guard("forkW", "webfetch", {}).allow, true, "a fork of a live task allows webfetch: the policy allows every tool unless a rule denies it");
  h.core.registerFork(w, { run, task: "r", attempt: "att1" });
  assert.equal(h.core.psContext(w).kind, "child", "the journal wins over any mark");
  assert.equal(h.core.guard(w, "write", { filePath: "src/a.js" }).allow, true);
  assert.equal(h.core.guard("unmarked", "webfetch", {}).allow, true, "unmarked sessions are not limited");
});

test("a task-tool child is found through its parentID chain", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r", { write_scope: ["src/**"] }), T("b")]);
  const r = sidOf(h, run, "r");
  h.fake.setInfo("toolkid", { parentID: r, metadata: {} });
  h.fake.setInfo("grandkid", { parentID: "toolkid", metadata: {} });
  const ctx = await h.core.resolveContext("grandkid");
  assert.equal(ctx.kind, "fork");
  assert.equal(h.core.guard("grandkid", "edit", { filePath: "src/a.js" }).allow, true, "the inherited policy allows the project write");
  assert.equal(h.core.guard("grandkid", "edit", { filePath: "docs/a.js" }).allow, false, "the inherited write_scope still bounds the write");
  h.fake.setInfo("forkmeta", { parentID: null, metadata: { ps: { run, task: "r", attempt: "att1" } } });
  assert.equal((await h.core.resolveContext("forkmeta")).task, "r");
  assert.equal(await h.core.resolveContext("stranger"), null);
});

test("sessions are created with the ps metadata the guard and forks rely on", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("b")]);
  const created = h.fake.sessions[0];
  assert.deepEqual(created.metadata, {
    ps: {
      v: 2, run, task: "r", attempt: "att1",
      profile: "read", write_scope: [], read_only: false, forbid_commands: [], allow_commands: [], verify_commands: [],
    },
  });
  assert.deepEqual(h.core.psContext(created.id).policy, created.metadata.ps, "a known child carries the same policy");
});

test("R-6: hiddenDirs (E2E harness: the plugin copy inside the seed project) are unreadable through read, grep and bash; look-alike siblings are not hidden", async () => {
  const P = (rel) => path.resolve("/work/proj", rel).split(path.sep).join("/");
  const dataDirs = { journalDir: "/data/ps", dataDir: "/data/oc", hiddenDirs: [P(".opencode/plugins/parallel-sisyphus"), P(".opencode/plugins/parallel-sisyphus.js"), P(".opencode/node_modules")] };
  const h = createHarness({ dataDirs, directory: P("."), projectRoot: P(".") });
  const run = await startRun(h, [T("a"), T("w", { profile: "write", write_scope: ["src/**"] })]);
  const a = sidOf(h, run, "a");
  assert.equal(h.core.guard(a, "read", { filePath: P(".opencode/plugins/parallel-sisyphus/core.mjs") }).allow, false);
  assert.equal(h.core.guard(a, "read", { filePath: ".opencode/plugins/parallel-sisyphus/core.mjs" }).allow, false, "relative to the project directory");
  assert.equal(h.core.guard(a, "read", { filePath: P(".opencode/plugins/parallel-sisyphus.js") }).allow, false);
  assert.equal(h.core.guard(a, "grep", { path: P(".opencode"), pattern: "x" }).allow, true, "the parent folder itself is not hidden");
  assert.equal(h.core.guard(a, "grep", { path: P(".opencode/node_modules"), pattern: "x" }).allow, false);
  assert.equal(h.core.guard(a, "bash", { command: "cat " + P(".opencode/plugins/parallel-sisyphus/core.mjs") }).allow, false);
  assert.equal(h.core.guard(a, "read", { filePath: P(".opencode/plugins/parallel-sisyphus-notes.txt") }).allow, true);
  assert.equal(h.core.guard(a, "read", { filePath: "scripts/parallel-sisyphus.ps1" }).allow, true);
  const rules = h.fake.sessions.find((s) => s.id === a).permission;
  assert.ok(rules.some((r) => r.permission === "bash" && r.action === "deny" && r.pattern.includes(".opencode/node_modules")), "the server-side session rules refuse bash on it too");
});

// ---------------------------------------------------------------- cross-core authorization (5.24.9)

test("a fork carrying a v2 policy can write even when this core holds no run state", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  const sid = sidOf(h, run, "w");
  const core2 = h.make();
  core2.registerFork(sid, {
    run, task: "w", attempt: "att", profile: "write", write_scope: ["src/**"],
    read_only: false, forbid_commands: ["git push"], via: "self", authorization: "session",
  });
  const ctx = core2.psContext(sid);
  assert.equal(ctx.policy.profile, "write");
  assert.deepEqual(ctx.policy.write_scope, ["src/**"]);
  assert.equal(ctx.via, "self", "via is preserved");
  assert.equal(ctx.authorization, "session", "authorization is preserved");
  assert.equal(core2.guard(sid, "write", { filePath: "src/a.js" }).allow, true, "inside the policy's write_scope");
  assert.equal(core2.guard(sid, "write", { filePath: "docs/a.js" }).allow, false, "outside the policy's write_scope");
  assert.equal(core2.guard(sid, "bash", { command: "git push" }).allow, false, "the policy's forbid_commands apply");
  assert.equal(core2.guard(sid, "webfetch", {}).allow, true, "a v2 policy allows webfetch: only its constraints deny");
  assert.equal(core2.guard(sid, "websearch", {}).allow, true, "a v2 policy allows websearch too");
});

test("a mark without a policy is capability_unknown, not a read profile; an ancestor mark never authorizes a write", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), T("w", { profile: "write", write_scope: ["src/**"] })]);
  const core2 = h.make();
  core2.registerFork("anc", { run, task: "r", attempt: "att1" });
  const verdict = core2.guard("anc", "write", { filePath: "src/a.js" });
  assert.equal(verdict.allow, false);
  assert.match(verdict.reason, /capability_unknown/);
  assert.doesNotMatch(verdict.reason, /the read profile/);
  assert.equal(core2.psContext("anc").policy, undefined, "no policy was invented for an old mark");
});

test("restoreFromJournal rebuilds a child's policy from the journal alone", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  const sid = sidOf(h, run, "w");
  const core2 = h.make();
  assert.equal(core2.psContext(sid), null, "this core does not know the child yet");
  assert.equal(await core2.restoreFromJournal(sid), true);
  const ctx = core2.psContext(sid);
  assert.equal(ctx.via, "journal");
  assert.equal(ctx.authorization, "journal");
  assert.equal(ctx.policy.profile, "write");
  assert.equal(core2.guard(sid, "write", { filePath: "src/a.js" }).allow, true);
  assert.equal(core2.guard(sid, "write", { filePath: "docs/a.js" }).allow, false);
  assert.equal(await core2.restoreFromJournal("nobody"), false);
});

test("plan guardrail (roleless): a task may plan write and orchestrate tasks below; only plan constraints still bind it", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r", { write_scope: ["src/app/**"] }), T("w", { profile: "write", write_scope: ["tools/**"] })]);
  const r = sidOf(h, run, "r");
  const direct = await h.core.plan(r, P([T("x", { profile: "write", write_scope: ["src/app/x/**"] }), T("y")]));
  assert.equal(direct.ok, true, "a roleless task may plan a write task below");
  const viaSubRun = await h.core.plan(r, P([orch("o2", ["src/app/y/**"]), T("y")]));
  assert.equal(viaSubRun.ok, true, "a roleless task may plan an orchestrate task with a write_scope below");
  const outside = await h.core.plan(r, P([T("z", { profile: "write", write_scope: ["src/other/**"] }), T("y")]));
  assert.ok(codes(outside).includes("write_scope_outside_parent"), "a declared parent write_scope still bounds child writes");
  const h2 = createHarness();
  const run2 = await startRun(h2, [T("ro"), T("b")], { constraints: { read_only: true } });
  const ro = sidOf(h2, run2, "ro");
  const underReadOnly = await h2.core.plan(ro, P([orch("o3"), T("y")]));
  assert.ok(codes(underReadOnly).includes("write_scope_in_read_only"), "read_only still refuses a child write_scope");
});

test("restoreFromJournal finds the task of an old attempt.session that carries no task", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("b")]);
  const sid = sidOf(h, run, "w");
  const raw = h.journal.all();
  const oldSession = raw.find((e) => e.kind === "attempt.session" && e.sid === sid);
  assert.ok(oldSession, "the attempt.session event exists");
  assert.equal(oldSession.task, undefined, "an old attempt.session has {run, attempt, sid} and no task");
  assert.ok(raw.some((e) => e.kind === "session.mark" && e.sid === sid), "the new mark is present in the real journal");
  // Hermetic view of the same journal as an old one: session.mark never existed.
  const oldJournal = {
    ...h.journal,
    loadAll: () => {
      const out = new Map();
      for (const [runId, list] of h.journal.loadAll()) out.set(runId, list.filter((ev) => ev.kind !== "session.mark"));
      return out;
    },
  };
  const core2 = h.make({ journal: oldJournal });
  assert.equal(core2.psContext(sid), null, "this core does not know the child yet");
  assert.equal(await core2.restoreFromJournal(sid), true);
  const ctx = core2.psContext(sid);
  assert.equal(ctx.task, "w", "attempt.started supplied the task id");
  assert.equal(ctx.via, "journal");
  assert.equal(ctx.policy.profile, "write");
  assert.equal(core2.guard(sid, "write", { filePath: "src/a.js" }).allow, true);
  assert.equal(core2.guard(sid, "write", { filePath: "docs/a.js" }).allow, false);
});
