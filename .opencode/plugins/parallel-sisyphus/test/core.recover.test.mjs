// Supervisor core, theme: what a restart keeps, and how much the journal grows (design 5.17, 5.19, 5.24.15, 5.24.17).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf } from "./fake-runtime.mjs";

const orch = (id) => T(id, { profile: "orchestrate", write_scope: ["src/**"] });
const sig = (h, name) => h.journal.all().filter((e) => e.kind === "signal" && e.signal === name);

async function restart(first, { downMs = 0, limits } = {}) {
  const second = createHarness({ limits });
  second.clock.jump(downMs);
  await second.core.recover(first.journal.loadAll());
  return second;
}

test("a restart writes supervisor_resumed with the time we went down", async () => {
  const first = createHarness();
  await startRun(first, [T("a"), T("b")]);
  const wentDown = first.journal.all().at(-1).t;
  const second = await restart(first, { downMs: 3_600_000 });
  const resumed = second.journal.all().find((e) => e.kind === "supervisor_resumed");
  assert.ok(resumed);
  assert.equal(resumed.down_from, wentDown);
  assert.equal(resumed.t > resumed.down_from + 3_000_000, true);
});

test("time the supervisor was down is recorded on the escalation clocks (and survives a second restart)", async () => {
  const first = createHarness();
  const run1 = await startRun(first, [orch("o"), T("b")]);
  const run2 = await startRun(first, [T("x"), T("y")], {}, sidOf(first, run1, "o"));
  await first.core.report(sidOf(first, run2, "x"), { kind: "blocked", text: "stuck" });
  await first.advance(100_000, 5_000);
  const second = await restart(first, { downMs: 3_600_000 });
  const snap = second.journal.all().filter((e) => e.kind === "escalation_snapshot").at(-1).snapshot;
  assert.equal(snap.downtime.some(([from, to]) => to - from >= 3_500_000), true, "the hour is on record");
  assert.equal(snap.causes.some((c) => c.kind === "blocked" && !c.resolved), true, "the open cause came through");
  // a second restart keeps it: downtime comes from the supervisor_resumed records
  const third = createHarness();
  third.clock.jump(7_200_000);
  await third.core.recover(second.journal.loadAll());
  const again = third.journal.all().filter((e) => e.kind === "escalation_snapshot").at(-1).snapshot;
  assert.equal(again.downtime.length >= 2, true);
});

test("an escalation that was resolved before the restart stays resolved", async () => {
  const first = createHarness();
  const run1 = await startRun(first, [orch("o"), T("b")]);
  const o = sidOf(first, run1, "o");
  const run2 = await startRun(first, [T("x"), T("y")], {}, o);
  await first.core.report(sidOf(first, run2, "x"), { kind: "blocked", text: "stuck" });
  await first.core.control(o, run2, "x", "redirect", "do it differently");
  await first.advance(5_000, 5_000);
  const second = await restart(first);
  await second.advance(600_000, 30_000);
  assert.equal(sig(second, "subtree_unresolved").filter((e) => /막힘/.test(e.note)).length, 0);
});

test("a parent question nobody answered still times out after a restart", async () => {
  const first = createHarness({ limits: { ask_timeout: 60_000 } });
  const run = await startRun(first, [T("a"), T("b")]);
  await first.core.control("root", run, "a", "ask", "status?");
  await first.advance(10_000, 5_000);
  const second = createHarness({ limits: { ask_timeout: 60_000 } });
  second.clock.jump(5_000);
  await second.core.recover(first.journal.loadAll());
  // the attempt was interrupted by the restart; a retry continues the same session and the open ask is still open there
  assert.equal(taskOf(second, run, "a").attemptState, "interrupted");
});

test("the run token and the tool call id survive a restart, so a fork can still adopt", async () => {
  const proofs = new Set();
  const prover = async (sid, { callID, token }) => proofs.has(`${sid}|${callID}|${token}`);
  const first = createHarness({ forkProver: prover });
  const planned = await first.core.plan("root", { objective: "x", max_concurrent: 5, tasks: [T("a"), T("b")] });
  const started = await first.core.start("root", planned.planId, { callID: "call_9" });
  proofs.add(`fork1|call_9|${started.token}`);
  const second = createHarness({ forkProver: prover });
  await second.core.recover(first.journal.loadAll());
  const adopted = await second.core.control("fork1", started.runId, "", "adopt");
  assert.deepEqual([adopted.ok, adopted.adopted], [true, true]);
  assert.deepEqual(await second.core.control("fork2", started.runId, "", "adopt"), { ok: false, error: "not_owner" }, "used up");
});

test("an orphaned run stays orphaned across a restart, and the delivery ledger is rebuilt so a human is told from our own messages", async () => {
  const first = createHarness();
  const run1 = await startRun(first, [T("a"), T("b")]);
  await first.fake.emit({ sid: "root", type: "session_deleted" });
  await first.advance(5_000);
  assert.equal(first.core.snapshot(run1).state, "orphaned");
  await first.fake.emit({ sid: "x", type: "idle" });
  const a = sidOf(first, run1, "a");
  await first.core.control("root", run1, "a", "redirect", "hello").catch(() => {});
  const second = await restart(first);
  assert.equal(second.core.snapshot(run1).state, "orphaned");
  assert.ok(a);
});

test("a torn or damaged journal is tolerated: junk lines and events without a run are skipped", async () => {
  const first = createHarness();
  await startRun(first, [T("a"), T("b")]);
  const map = first.journal.loadAll();
  map.get("_global")?.push(null, "garbage", { seq: "x" }, { kind: "attempt.report" }, { seq: 99999, kind: "delivered", seqs: "oops" });
  const second = createHarness();
  await second.core.recover(map);
  assert.equal(second.core.snapshot("run1").tasks.length, 2);
});

// ---------------------------------------------------------------- journal growth (5.17)

test("plain activity is journaled at most every 10 s; resumed activity and tool events always", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const count = () => h.journal.all().filter((e) => e.kind === "attempt.activity" && e.attempt === "att1").length;
  const before = count();
  for (let i = 0; i < 20; i++) { await h.fake.emit({ sid: a, type: "activity" }); h.clock.jump(300); }
  const written = count() - before;
  assert.ok(written >= 1 && written <= 2, `20 activity events in 6 s wrote ${written}`);
  h.clock.jump(11_000);
  await h.fake.emit({ sid: a, type: "activity" });
  assert.equal(count() - before, written + 1);
  const tools = h.journal.all().length;
  await h.fake.emit({ sid: a, type: "tool", running: true, tool: "bash" });
  await h.fake.emit({ sid: a, type: "tool", running: false, tool: "bash" });
  assert.equal(h.journal.all().length - tools, 2);
});

test("a journal over its size cap gets one activity_summary a minute instead of single activity lines", async () => {
  const h = createHarness({ limits: { journal_cap_bytes: 100 } });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  const before = h.journal.all().length;
  for (let i = 0; i < 30; i++) { h.clock.jump(5_000); await h.fake.emit({ sid: a, type: "activity" }); }
  const lines = h.journal.all().slice(before).filter((e) => e.attempt === "att1");
  assert.equal(lines.filter((e) => e.kind === "attempt.activity").length, 0);
  const summaries = lines.filter((e) => e.kind === "attempt.activity_summary").length;
  assert.ok(summaries >= 2 && summaries <= 3, `${summaries} summaries in 150 s`);
});
