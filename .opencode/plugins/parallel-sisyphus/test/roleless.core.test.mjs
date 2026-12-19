// Roleless Parallel-Sisyphus (2026-11): profile is display metadata only, every Task may spawn children,
// depth is not enforced, view stays descendant-only, control stays owner-only, and a failed sub-run blocks
// its parent's done report. These tests exercise the core surface directly.
import test from "node:test";
import assert from "node:assert/strict";
import { profileRules, ruleVerdict } from "../core.mjs";
import { createHarness, T, P, startRun, sidOf } from "./fake-runtime.mjs";

const noProfile = (id, extra = {}) => {
  const task = T(id, extra);
  delete task.profile;
  return task;
};

const ALLOWED_TOOL = ["read", "grep", "glob", "edit", "write", "delete", "bash", "ps_report", "ps_ask", "ps_plan", "ps_start", "ps_wait", "ps_control", "ps_view"];

test("a plan without any task.profile is accepted, and every task gets the same tool surface", async () => {
  const h = createHarness();
  const planned = await h.core.plan("root", P([noProfile("a"), noProfile("b")]));
  assert.equal(planned.ok, true, `plan rejected: ${JSON.stringify(planned.errors)}`);

  // Old plans that still send profile keep working.
  const legacy = await h.core.plan("root", P([T("c"), T("d", { profile: "verify" })]));
  assert.equal(legacy.ok, true, `legacy plan rejected: ${JSON.stringify(legacy.errors)}`);

  // Uniform rules: all seven ps_* tools plus the file/shell tools; only forbidden commands and secrets are denied.
  const rules = profileRules(noProfile("a"), { forbid_commands: ["git push*"] });
  for (const tool of ALLOWED_TOOL.filter((t) => t !== "bash")) assert.equal(ruleVerdict(rules, tool), "allow", `${tool} must be allowed`);
  assert.equal(ruleVerdict(rules, "bash", "git status"), "allow", "the read-only bash allowlist is available to every task");
  assert.equal(ruleVerdict(rules, "webfetch"), "allow", "every tool is allowed unless a rule denies it");
  assert.equal(ruleVerdict(rules, "websearch"), "allow");
  assert.equal(ruleVerdict(rules, "bash", "git push origin main"), "deny", "forbid_commands still bind");
});

test("a 40-level sub-run chain can be created: depth is display metadata only", async () => {
  const h = createHarness({ limits: { tree_task_max: 1000, global_limit: 1000, max_live_sessions: 1000 } });
  let run = await startRun(h, [noProfile("o"), noProfile("leaf")]);
  assert.equal(h.core.snapshot(run).depth, 0);
  const firstSession = sidOf(h, run, "o");
  // A task without any profile still gets the whole surface, including spawning children and writing.
  assert.equal(h.core.guard(firstSession, "ps_plan", {}).allow, true);
  assert.equal(h.core.guard(firstSession, "edit", { filePath: "src/a.js" }).allow, true);
  assert.equal(h.core.guard(firstSession, "webfetch", {}).allow, true, "a roleless task allows webfetch");
  assert.equal(h.core.guard(firstSession, "websearch", {}).allow, true);
  for (let level = 1; level <= 40; level++) {
    const owner = sidOf(h, run, "o");
    run = await startRun(h, [noProfile("o"), noProfile("leaf")], {}, owner);
    assert.equal(h.core.snapshot(run).depth, level);
  }
  assert.equal(h.core.snapshot(run).depth, 40, "the 41st Run (root is 0) sits at depth 40");
});

test("ps_view: self and descendants are visible; sibling and ancestor runs stay out_of_scope", async () => {
  const h = createHarness();
  const root = await startRun(h, [noProfile("o1"), noProfile("o2")]);
  const o1 = sidOf(h, root, "o1");
  const o2 = sidOf(h, root, "o2");
  const mine = await startRun(h, [noProfile("x"), noProfile("leaf")], {}, o1);
  const sibling = await startRun(h, [noProfile("y"), noProfile("leaf")], {}, o2);
  const descendant = await startRun(h, [noProfile("z"), noProfile("leaf")], {}, sidOf(h, mine, "x"));

  // Self: the run this session owns.
  assert.equal(h.core.view(o1, { mode: "tree", runId: mine }).ok, true);
  assert.deepEqual(h.core.view(o1, { mode: "runs" }).data.runs.map((r) => r.id), [mine]);
  // Descendant: a run two levels below.
  assert.equal(h.core.view(o1, { mode: "tree", runId: descendant }).ok, true);
  // Sibling and ancestor are not the caller's subtree.
  assert.equal(h.core.view(o1, { mode: "tree", runId: sibling }).error, "out_of_scope");
  assert.equal(h.core.view(o1, { mode: "tree", runId: root }).error, "out_of_scope");
  // ps_view is usable by every task, not only an orchestrate profile.
  assert.equal(h.core.guard(o1, "ps_view", {}).allow, true);
});

test("ps_control: the direct parent controls, a grandparent gets not_owner", async () => {
  const h = createHarness();
  const root = await startRun(h, [noProfile("o"), noProfile("leaf")]);
  const parentSid = sidOf(h, root, "o");
  const middle = await startRun(h, [noProfile("m"), noProfile("leaf")], {}, parentSid);
  const middleSid = sidOf(h, middle, "m");
  const deep = await startRun(h, [noProfile("d"), noProfile("leaf")], {}, middleSid);

  // The direct parent owns the deep Run and may instruct it.
  assert.equal((await h.core.control(middleSid, deep, "d", "note", "direct parent")).ok, true);
  // The grandparent may look, never instruct.
  assert.equal((await h.core.control(parentSid, deep, "d", "note", "grandparent")).error, "not_owner");
  assert.equal((await h.core.control("root", deep, "d", "note", "top session")).error, "not_owner");
});

test("a failed child sub-run blocks the parent's done report with subtree_unresolved", async () => {
  const h = createHarness();
  const rootRun = await startRun(h, [noProfile("o"), noProfile("leaf")]);
  const o = sidOf(h, rootRun, "o");
  const sub = await startRun(h, [noProfile("x"), noProfile("y")], {}, o);

  // A live sub-run still refuses done with subruns_active.
  const early = await h.core.report(o, { kind: "done", text: "early" });
  assert.deepEqual([early.ok, early.error], [false, "subruns_active"]);

  // Fail the sub-run: one failed task is enough for the audit to mark the Run failed.
  assert.equal((await h.core.report(sidOf(h, sub, "x"), { kind: "failed", text: "boom" })).ok, true);
  assert.equal((await h.core.report(sidOf(h, sub, "y"), { kind: "done", text: "ok" })).ok, true);
  assert.equal(h.core.snapshot(sub).state, "failed");

  const refused = await h.core.report(o, { kind: "done", text: "all good" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "subtree_unresolved");
  assert.deepEqual(refused.failed, [sub]);
  assert.equal(h.core.snapshot(rootRun).tasks.find((t) => t.id === "o").state, "active", "the parent's Task did not finish");
});
