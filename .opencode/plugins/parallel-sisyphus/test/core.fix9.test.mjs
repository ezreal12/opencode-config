// Fix pass 9 (worker W9): DEF-1 stop control + own report, DEF-2 task budget vs the parent task's cap, at the public core interface.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf } from "./fake-runtime.mjs";
import { replayEvents, snapshotAll } from "../core.mjs";

async function tree(h, { subTasks, budget } = {}) {
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")], budget ? { budget } : {});
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, subTasks ?? [T("c1"), T("c2")], budget ? { budget } : {}, a);
  return { run1, run2, a, c1: sidOf(h, run2, "c1"), c2: sidOf(h, run2, "c2") };
}
const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);

// ---------------------------------------------------------------- DEF-1

test("DEF-1: a stopped conducting child that ends by its own failed report cancels its sub-run (never frozen)", async () => {
  const h = createHarness();
  const { run1, run2, a, c1, c2 } = await tree(h);
  await h.core.control("root", run1, "a", "stop");
  // the sub-task c1 answers the stop, c2 never does; the child reports failed BEFORE the 60 s are over
  await h.advance(10_000, 5_000);
  await h.core.report(c1, { kind: "failed", text: "stopped" });
  const rep = await h.core.report(a, { kind: "failed", text: "stopped, cleaned up" });
  assert.equal(rep.ok, true);
  await h.advance(10_000, 5_000);
  assert.notEqual(h.core.snapshot(run2).state, "frozen", "stop-ended is cancelled below, not frozen");
  assert.equal(h.core.snapshot(run2).state, "cancelled");
  assert.equal(kinds(h, "pause_added").filter((e) => e.scope === "frozen").length, 0, "nothing was frozen");
  assert.equal(kinds(h, "signal").filter((e) => e.signal === "subtree_unresolved" && /frozen/.test(e.note ?? "")).length, 0);
  assert.ok(h.fake.aborted().includes(c2), "the sub-task that never answered was ended by the cancel");
});

test("DEF-1: the stop is remembered across a replay (flag on the attempt, journaled by control.queued)", async () => {
  const h = createHarness();
  const { run1, a } = await tree(h);
  await h.core.control("root", run1, "a", "stop");
  const live = [...snapshotAll(replayEvents(h.journal.all()))];
  assert.deepEqual([...h.core.replay(h.journal.all())], live, "replay equals the live state");
  const state = replayEvents(h.journal.all());
  const att = [...state.attempts.values()].find((x) => x.sid === a);
  assert.equal(att.stopRequested, true, "journaled: control.queued{stop} sets it on replay");
  const other = [...state.attempts.values()].find((x) => x.run === run1 && x.task === "b");
  assert.equal(other.stopRequested, false);
});

test("DEF-1: a note or redirect is not a stop: a child ended by its own failed report is still frozen", async () => {
  const h = createHarness();
  const { run1, run2, a } = await tree(h);
  await h.core.control("root", run1, "a", "note", "careful");
  await h.core.report(a, { kind: "failed", text: "gave up" });
  await h.advance(10_000, 5_000);
  assert.equal(h.core.snapshot(run2).state, "frozen");
});

// ---------------------------------------------------------------- DEF-2

test("DEF-2: a child cannot give its own child a task cap above the cap the owner set on the child's task", async () => {
  const h = createHarness();
  // as in the w8 d2 journal: both Runs have a plan cap of 5.0, the owner puts 0.0175 on A's task
  const { run1, run2, a } = await tree(h, { budget: { max_cost_usd: 5 } });
  assert.equal((await h.core.control("root", run1, "a", "budget", "", { amount: 0.0175 })).ok, true);
  const above = await h.core.control(a, run2, "c1", "budget", "", { amount: 0.07 });
  assert.deepEqual([above.ok, above.error], [false, "budget_above_parent"]);
  assert.doesNotMatch(JSON.stringify(above), /\d/, "no number in the refusal");
  assert.equal(taskOf(h, run2, "c1").budgetCap ?? null, null, "nothing was set");
  assert.equal((await h.core.control(a, run2, "c1", "budget", "", { amount: 0.0175 })).ok, true, "equal is accepted");
  assert.equal((await h.core.control(a, run2, "c2", "budget", "", { amount: 0.01 })).ok, true, "lower is accepted");
});

test("DEF-1: a retry after a stop is a new attempt and does not carry the stop", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("b"), T("c")]);
  const b = sidOf(h, run1, "b");
  await h.core.control("root", run1, "b", "stop");
  await h.core.report(b, { kind: "failed", text: "stopped" });
  const retried = await h.core.control("root", run1, "b", "retry");
  assert.equal(retried.ok, true);
  const state = replayEvents(h.journal.all());
  const atts = [...state.attempts.values()].filter((x) => x.run === run1 && x.task === "b");
  assert.equal(atts.length, 2);
  assert.deepEqual(atts.map((x) => x.stopRequested), [true, false]);
});

// ---------------------------------------------------------------- R7 / I8 records (journal side)

const idle = (h, sid = "root") => h.fake.emit({ sid, type: "idle" });

test("merged duplicates: delivering and delivered keep the flat seqs and name each merged group in `merged`", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const b = sidOf(h, run, "b");
  await idle(h);
  await h.core.report(a, { kind: "blocked", text: "same words" });
  await h.core.report(b, { kind: "blocked", text: "other words" });
  await h.core.report(a, { kind: "blocked", text: "same words" });
  await h.advance(5_000);
  const delivering = h.journal.all().filter((e) => e.kind === "delivering" && e.path === "prompt");
  assert.equal(delivering.length, 1);
  const [d] = delivering;
  assert.equal(d.seqs.length, 3, "flat list of every seq");
  assert.equal(d.merged.length, 1, "one merged group");
  assert.equal(d.merged[0].length, 2);
  assert.ok(d.merged[0].every((s) => d.seqs.includes(s)));
  assert.equal(d.merged[0][0], d.seqs[0], "the group is listed at its first member");
  await h.fake.emit({ sid: "root", type: "busy" });
  await h.fake.ack("root");
  const delivered = h.journal.all().filter((e) => e.kind === "delivered");
  assert.deepEqual(delivered[0].merged, d.merged);
  assert.deepEqual(delivered[0].seqs, d.seqs);
});

test("no merged duplicates: no `merged` field", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await idle(h);
  await h.core.report(sidOf(h, run, "a"), { kind: "blocked", text: "one" });
  await h.core.report(sidOf(h, run, "b"), { kind: "blocked", text: "two" });
  await h.advance(5_000);
  const d = h.journal.all().find((e) => e.kind === "delivering" && e.path === "prompt");
  assert.equal("merged" in d, false);
});

test("a re-sent wake is marked: attempt 1 has no resend flag, the later ones say attempt N and resend:true", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await idle(h);
  await h.core.report(sidOf(h, run, "a"), { kind: "blocked", text: "x" });
  await h.advance(5_000);
  for (let t = 0; t < 120_000 && h.journal.all().filter((e) => e.kind === "delivering").length < 3; t += 1_000) await h.advance(1_000, 1_000);
  const all = h.journal.all().filter((e) => e.kind === "delivering");
  assert.ok(all.length >= 3);
  assert.equal(all[0].attempt, 1);
  assert.ok(!all[0].resend);
  assert.deepEqual(all.slice(1, 3).map((e) => [e.attempt, e.resend]), [[2, true], [3, true]]);
  assert.equal(new Set(all.map((e) => e.messageID)).size, all.length, "a new messageID each time");
  assert.deepEqual(all[1].seqs, all[0].seqs);
});
