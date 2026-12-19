// Supervisor core, theme: starting runs, scheduling, attempts, reports, dependencies (5.3, 5.5, 5.9, 5.15).
// Seam: createSupervisor() with the Fake runtime; assertions read snapshots and `fake.calls` only.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, P, startRun, sidOf, taskOf, settle } from "./fake-runtime.mjs";

const state = (h, runId, taskId) => taskOf(h, runId, taskId).state;
const runState = (h, runId) => h.core.snapshot(runId).state;

// ---------------------------------------------------------------- start

test("start creates the run, opens one child session per ready task and sends each prompt", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  assert.equal(h.fake.sessions.length, 2);
  assert.deepEqual(h.fake.sessions.map((s) => s.parentID), ["root", "root"]);
  assert.equal(h.fake.prompts().length, 2);
  assert.equal(state(h, runId, "a"), "active");
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
  assert.equal(h.fake.prompts()[0].agent, "Parallel-Worker");
});

test("session titles are [PS run·task·depth] for the TUI list", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a", { title: "Fix handler" }), T("b")]);
  assert.equal(h.fake.sessions[0].title, `[PS ${runId}·a·d1] Fix handler`);
});

test("start is idempotent: the same plan id never creates a second batch", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([T("a"), T("b")]));
  const first = await h.core.start("root", planned.planId);
  const second = await h.core.start("root", planned.planId);
  assert.equal(first.runId, second.runId);
  assert.equal(second.existing, true);
  assert.equal(h.fake.sessions.length, 2);
});

test("start refuses unknown plans, other owners' plans and garbage", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([T("a"), T("b")]));
  assert.deepEqual(await h.core.start("root", "p999_abcdef"), { ok: false, error: "plan_not_found" });
  assert.deepEqual(await h.core.start("root", undefined), { ok: false, error: "plan_not_found" });
  assert.deepEqual(await h.core.start("somebody-else", planned.planId), { ok: false, error: "not_owner" });
  assert.equal(h.fake.sessions.length, 0);
});

// ---------------------------------------------------------------- limits and queueing (5.9)

test("tasks above the server-wide limit queue instead of being rejected, and start when a slot frees", async () => {
  const h = createHarness({ limits: { global_limit: 3 } });
  const runId = await startRun(h, ["a", "b", "c", "d", "e"].map((id) => T(id)));
  assert.equal(h.fake.sessions.length, 3);
  assert.equal(state(h, runId, "d"), "queued");
  assert.equal((await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "ok" })).ok, true);
  assert.equal(h.fake.sessions.length, 4);
  assert.equal(state(h, runId, "d"), "active");
});

test("the server-wide limit counts across runs", async () => {
  const h = createHarness({ limits: { global_limit: 3 } });
  await startRun(h, [T("a"), T("b")]);
  const second = await startRun(h, [T("c"), T("d")], {}, "root2");
  assert.equal(h.fake.sessions.length, 3);
  assert.equal(state(h, second, "d"), "queued");
});

test("a run's max_concurrent is respected", async () => {
  const h = createHarness();
  await startRun(h, ["a", "b", "c", "d"].map((id) => T(id)), { max_concurrent: 2 });
  assert.equal(h.fake.sessions.length, 2);
});

test("concurrent schedule() calls never start the same task twice", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P(["a", "b", "c"].map((id) => T(id))));
  const gate = h.fake.hold("createSession");
  const starting = h.core.start("root", planned.planId);
  const extra = [h.core.schedule(), h.core.schedule(), h.core.schedule()];
  gate.release();
  const { runId } = await starting;
  await Promise.all(extra);
  assert.equal(h.fake.sessions.length, 3);
  for (const id of ["a", "b", "c"]) assert.equal(taskOf(h, runId, id).attempts, 1, `${id} started once`);
});

// ---------------------------------------------------------------- the `starting` stage (CONTRACT 5.2)

test("an attempt is journaled as starting before its session exists, then gets its session id", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([T("a"), T("b")]));
  const gate = h.fake.hold("createSession");
  const starting = h.core.start("root", planned.planId);
  await settle();
  const runId = h.journal.all().find((e) => e.kind === "run.created").run;
  const during = taskOf(h, runId, "a");
  assert.equal(during.attemptState, "starting");
  assert.equal(during.sid, null);
  assert.equal(during.state, "active");
  gate.release();
  await starting;
  const kinds = h.journal.all().map((e) => e.kind);
  assert.ok(kinds.indexOf("attempt.started") < kinds.indexOf("attempt.session"));
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
  assert.equal(taskOf(h, runId, "a").sid, "s1");
  assert.equal(h.journal.all().find((e) => e.kind === "attempt.started").sid, undefined);
});

test("when the session cannot be created the attempt ends as spawn_failed and the other tasks go on", async () => {
  const h = createHarness();
  h.fake.failNext("createSession", new Error("server said no"));
  const runId = await startRun(h, [T("a"), T("b")]);
  const a = taskOf(h, runId, "a");
  assert.equal(a.state, "failed");
  assert.equal(a.attemptState, "errored");
  assert.equal(a.reason, "spawn_failed");
  assert.equal(taskOf(h, runId, "b").attemptState, "working");
  const ended = h.journal.all().find((e) => e.kind === "attempt.ended");
  assert.equal(ended.reason, "spawn_failed");
  assert.match(ended.detail, /server said no/);
});

test("when the first prompt cannot be sent the new session is aborted and the attempt fails", async () => {
  const h = createHarness();
  h.fake.failNext("prompt");
  const runId = await startRun(h, [T("a"), T("b")]);
  assert.equal(taskOf(h, runId, "a").reason, "spawn_failed");
  assert.deepEqual(h.fake.aborted(), ["s1"]);
});

test("runtime events for unknown sessions or of unknown shape are ignored without error", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  const before = h.journal.all().length;
  for (const junk of [{ sid: "ghost", type: "activity" }, { sid: "ghost", type: "error", name: "APIError" }, { type: "activity" }, { sid: sidOf(h, runId, "a"), type: "from-the-future" }, null, undefined, "text", 7]) {
    await h.core.onRuntime(junk);
  }
  assert.equal(h.journal.all().length, before);
  assert.equal(taskOf(h, runId, "a").attemptState, "working");
});

test("an event that arrives while the session is still being created does no harm", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([T("a"), T("b")]));
  const gate = h.fake.hold("createSession");
  const starting = h.core.start("root", planned.planId);
  await settle();
  const early = h.core.onRuntime({ sid: "s1", type: "error", name: "APIError" });
  gate.release();
  await Promise.all([starting, early]);
  const runId = h.journal.all().find((e) => e.kind === "run.created").run;
  assert.equal(taskOf(h, runId, "b").attemptState, "working");
});

// ---------------------------------------------------------------- the journal

test("every emitted event reaches journal.append, keyed by run, with contiguous sequence numbers", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "x" });
  const events = h.journal.all();
  assert.ok(events.length >= 6);
  assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1));
  for (const { runId: key, event } of h.journal.entries) assert.equal(key, event.run ?? "_global");
  assert.ok(events.every((e) => typeof e.t === "number" && typeof e.kind === "string"));
});

test("a journal that throws never stops supervision", async () => {
  const h = createHarness();
  h.journal.append = () => { throw new Error("disk full"); };
  const runId = await startRun(h, [T("a"), T("b")]);
  assert.equal(state(h, runId, "a"), "active");
});

// ---------------------------------------------------------------- prompt content (5.11, 5.15)

test("the child prompt carries shared rules, wave, dependencies, completion criteria and the task prompt, in that order", async () => {
  const h = createHarness();
  const runId = await startRun(
    h,
    [T("a"), T("b"), T("c", { after: ["a"], inputs: ["a"], profile: "write", write_scope: ["src/c/**"], artifacts: ["out/c.md"], prompt: "THE-C-PROMPT" })],
    { constraints: { rules: ["RULE-ONE", "RULE-TWO"] } },
  );
  h.fs.files.add("out/a.md");
  await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "RESULT-A", artifacts: ["out/a.md"] });
  const text = h.fake.promptsTo(sidOf(h, runId, "c"))[0].text;
  const at = (needle) => {
    const i = text.indexOf(needle);
    assert.ok(i >= 0, `missing ${needle} in:\n${text}`);
    return i;
  };
  assert.ok(at("RULE-ONE") < at("RULE-TWO"));
  assert.ok(at("RULE-TWO") < at("wave 2"));
  assert.ok(at("wave 2") < at("[input a] RESULT-A"));
  assert.ok(at("[input a] RESULT-A") < at("THE-C-PROMPT"));
  assert.match(text, /\[after\] a/);
  assert.match(text, /\[input a artifacts\] out\/a\.md/);
  assert.match(text, /\[done_when\] file exists/);
  assert.match(text, /\[write_scope\] src\/c\/\*\*/);
  assert.match(text, /\[artifacts\] out\/c\.md/);
});

test("inputs can name a task of another run as run:task", async () => {
  const h = createHarness();
  const first = await startRun(h, [T("a"), T("b")]);
  await h.core.report(sidOf(h, first, "a"), { kind: "done", summary: "OTHER-RUN-RESULT" });
  const second = await startRun(h, [T("x", { inputs: [`${first}:a`] }), T("y")]);
  assert.match(h.fake.promptsTo(sidOf(h, second, "x"))[0].text, new RegExp(`\\[input ${first}:a\\] OTHER-RUN-RESULT`));
});

test("a task model is passed as {providerID, modelID}; otherwise the parent model; otherwise none", async () => {
  const h = createHarness({ parentModel: { providerID: "minimax", modelID: "M3" } });
  await startRun(h, [T("a", { model: "opencode-go/deepseek-v4.1-flash" }), T("b")]);
  const [a, b] = h.fake.prompts();
  assert.deepEqual(a.model, { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" });
  assert.deepEqual(b.model, { providerID: "minimax", modelID: "M3" });
  const bare = createHarness();
  await startRun(bare, [T("a"), T("b")]);
  assert.equal("model" in bare.fake.prompts()[0], false);
});

test("the resolved model is recorded on the attempt and visible in the snapshot", async () => {
  const h = createHarness({ parentModel: { providerID: "minimax", modelID: "M3" } });
  const runId = await startRun(h, [T("a", { model: "x/y" }), T("b")]);
  assert.deepEqual(taskOf(h, runId, "a").model, { providerID: "x", modelID: "y" });
  assert.deepEqual(taskOf(h, runId, "b").model, { providerID: "minimax", modelID: "M3" });
  assert.deepEqual(h.core.snapshot(runId).plan.resolved_model, { providerID: "minimax", modelID: "M3" });
});

test("permission rules are the same for every task and read_only removes the write tools", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a", { profile: "write", write_scope: ["src/**"] }), T("b")], { constraints: { forbid_commands: ["*rollback*"] } });
  const writeRules = h.fake.sessions[0].permission;
  assert.deepEqual(writeRules[0], { permission: "*", pattern: "*", action: "allow" }, "allow unless denied: the surface starts open");
  assert.ok(writeRules.some((r) => r.permission === "edit" && r.action === "allow"));
  assert.deepEqual(writeRules.at(-1), { permission: "bash", pattern: "*rollback*", action: "deny" });
  assert.deepEqual(h.fake.sessions[1].permission, writeRules, "roleless: a read task and a write task get the same tool surface");

  const ro = createHarness();
  await startRun(ro, [T("a", { profile: "write" }), T("b")], { constraints: { read_only: true } });
  assert.ok(!ro.fake.sessions[0].permission.some((r) => (r.permission === "edit" || r.permission === "write") && r.action === "allow"));
  assert.ok(!ro.fake.sessions[1].permission.some((r) => (r.permission === "edit" || r.permission === "write") && r.action === "allow"));
  assert.equal(taskOf(ro, "run1", "a").profile, "read");
  assert.ok(runId);
});

test("listAgents failing marks the attempts unverified and tells the owner without waking it", async () => {
  const h = createHarness();
  h.fake.failNext("listAgents");
  const runId = await startRun(h, [T("a"), T("b")]);
  assert.equal(taskOf(h, runId, "a").unverified_agent, true);
  const waiting = h.core.wait("root", { timeoutMs: 1000 });
  h.clock.jump(1000);
  const result = await waiting;
  assert.equal(result.reason, "timeout");
  assert.ok(result.events.some((e) => e.signal === "unverified_agent" && e.wake === false));
});

// ---------------------------------------------------------------- Hangul round trip

test("Hangul plan text reaches the child prompt unchanged and the child's Hangul report comes back unchanged", async () => {
  const h = createHarness();
  const korean = {
    title: "원본 액션 정리", prompt: "PHP 원본 액션을 정리해서 `docs/액션.md` 에 쓴다", done_when: "docs/액션.md 파일이 있다",
  };
  const runId = await startRun(h, [T("a", korean), T("b")], { objective: "2차 고객 요청 처리", constraints: { rules: ["롤백은 하지 않는다"] } });
  const text = h.fake.promptsTo(sidOf(h, runId, "a"))[0].text;
  assert.ok(text.includes(korean.prompt));
  assert.ok(text.includes("롤백은 하지 않는다"));
  assert.ok(text.includes(korean.done_when));
  assert.equal(h.fake.sessions[0].title, `[PS ${runId}·a·d1] 원본 액션 정리`);

  const summary = "액션 12개를 정리했고 `docs/액션.md` 에 표로 남겼다 ✅";
  await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary });
  assert.equal(taskOf(h, runId, "a").summary, summary);
  const journaled = h.journal.all().find((e) => e.kind === "attempt.report");
  assert.equal(journaled.summary, summary);
  assert.equal(h.core.snapshot(runId).plan.objective, "2차 고객 요청 처리");
});

// ---------------------------------------------------------------- reports (5.3, v1 T5/T6)

test("done is refused while a declared artifact is missing, and accepted once it exists", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a", { artifacts: ["out/a.md"] }), T("b")]);
  const refused = await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "x" });
  assert.deepEqual([refused.ok, refused.error, refused.missing], [false, "artifact_missing", ["out/a.md"]]);
  assert.equal(state(h, runId, "a"), "active");
  h.fs.files.add("out/a.md");
  assert.equal((await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "x" })).ok, true);
  assert.equal(state(h, runId, "a"), "done");
});

test("artifacts named in the report itself are checked too", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  const refused = await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "x", artifacts: ["extra.md"] });
  assert.equal(refused.error, "artifact_missing");
});

test("reports from non-PS sessions, with unknown kinds, or after the end are rejected without throwing", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  const sid = sidOf(h, runId, "a");
  assert.equal((await h.core.report("nobody", { kind: "done" })).error, "not_a_ps_session");
  assert.equal((await h.core.report(sid, { kind: "finished" })).error, "invalid_kind");
  assert.equal((await h.core.report(sid, undefined)).error, "invalid_kind");
  assert.equal((await h.core.report(sid, null)).error, "invalid_kind");
  await h.core.report(sid, { kind: "done", summary: "x" });
  assert.equal((await h.core.report(sid, { kind: "done", summary: "again" })).error, "attempt_ended");
});

test("a too long report is refused (never cut) and non-text summaries are coerced", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  assert.equal((await h.core.report(sidOf(h, runId, "a"), { kind: "progress", summary: "가".repeat(10_000) })).error, "too_long");
  await h.core.report(sidOf(h, runId, "a"), { kind: "progress", summary: "가".repeat(1000) });
  assert.equal(Array.from(taskOf(h, runId, "a").summary).length, 1000);
  await h.core.report(sidOf(h, runId, "b"), { kind: "progress", summary: 12345 });
  assert.equal(taskOf(h, runId, "b").summary, "12345");
});

test("structured report data is kept when small and dropped when huge", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")]);
  await h.core.report(sidOf(h, runId, "a"), { kind: "progress", summary: "p", data: { rows: 3 } });
  await h.core.report(sidOf(h, runId, "a"), { kind: "progress", summary: "p", data: { blob: "x".repeat(50_000) } });
  const reports = h.journal.all().filter((e) => e.kind === "attempt.report");
  assert.deepEqual(reports[0].data, { rows: 3 });
  assert.equal(reports[1].data, undefined);
});

// ---------------------------------------------------------------- dependencies (5.15)

test("after: a dependent starts only once its dependency reported done", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b"), T("c", { after: ["a"] })]);
  assert.equal(state(h, runId, "c"), "waiting");
  assert.equal(h.fake.sessions.length, 2);
  await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "x" });
  assert.equal(state(h, runId, "c"), "active");
  assert.equal(h.fake.sessions.length, 3);
});

test("a failed dependency cancels its dependents all the way down the chain", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b"), T("c", { after: ["a"] }), T("d", { after: ["c"] }), T("e", { after: ["d", "b"] })]);
  await h.core.report(sidOf(h, runId, "a"), { kind: "failed", summary: "boom" });
  for (const id of ["c", "d", "e"]) assert.equal(state(h, runId, id), "cancelled", id);
  assert.equal(taskOf(h, runId, "c").cancel_reason, "dependency_failed");
  assert.equal(state(h, runId, "b"), "active");
  assert.equal(h.fake.sessions.length, 2);
});

test("wave_done is announced once per finished wave and never wakes the owner", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b"), T("c", { after: ["a", "b"] })]);
  await h.core.report(sidOf(h, runId, "a"), { kind: "done", summary: "x" });
  await h.core.report(sidOf(h, runId, "b"), { kind: "done", summary: "x" });
  const waiting = h.core.wait("root", { timeoutMs: 1000 });
  h.clock.jump(1000);
  const { events } = await waiting;
  const done = events.filter((e) => e.signal === "wave_done");
  assert.equal(done.length, 1);
  assert.equal(done[0].wake, false);
  assert.match(done[0].note, /wave 1 done/, "1-based like the ps_plan table (F4-5)");
});

// ---------------------------------------------------------------- snapshots (CONTRACT 5.7)

test("snapshots expose runs, tasks and campaign data and are copies", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a", { title: "첫 일" }), T("b")], { campaign: "11-04 이슈", budget: { max_cost_usd: 3 } });
  const snap = h.core.snapshot(runId);
  assert.equal(snap.id, runId);
  assert.equal(snap.root, runId);
  assert.equal(snap.parentRun, null);
  assert.equal(snap.owner, "root");
  assert.equal(snap.depth, 0);
  assert.equal(snap.state, "running");
  assert.equal(snap.plan.campaign, "11-04 이슈");
  assert.deepEqual(snap.plan.budget, { max_cost_usd: 3 });
  assert.equal(snap.plan.max_concurrent, 5);
  assert.deepEqual(snap.tasks.map((t) => t.id), ["a", "b"]);
  const a = snap.tasks[0];
  assert.deepEqual([a.title, a.agent, a.profile, a.state, a.depth, a.attempts, a.attemptState, a.stalled], ["첫 일", "Parallel-Worker", "read", "active", 1, 1, "working", false]);
  assert.equal(typeof a.lastActivity, "number");
  snap.tasks[0].state = "tampered";
  snap.plan.budget.max_cost_usd = 999;
  assert.equal(taskOf(h, runId, "a").state, "active");
  assert.equal(h.core.snapshot(runId).plan.budget.max_cost_usd, 3);
  assert.equal(h.core.snapshot("nope"), null);
});

test("snapshotsOwnedBy lists an owner's runs; snapshotTree sums a root and everything below it", async () => {
  const h = createHarness();
  const first = await startRun(h, [T("a"), T("b")], { campaign: "c1" });
  const second = await startRun(h, [T("c"), T("d"), T("e", { after: ["c"] })], { campaign: "c1" });
  await startRun(h, [T("x"), T("y")], {}, "other");
  assert.deepEqual(h.core.snapshotsOwnedBy("root").map((r) => r.id), [first, second]);
  assert.deepEqual(h.core.snapshotsOwnedBy("nobody"), []);
  const tree = h.core.snapshotTree(second);
  assert.deepEqual([tree.runs.length, tree.active, tree.total, tree.queued, tree.cost], [1, 2, 3, 0, 0]);
  assert.equal(h.core.snapshotTree("nope"), null);
});
