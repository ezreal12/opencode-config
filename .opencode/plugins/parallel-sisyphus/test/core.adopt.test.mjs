// Supervisor core, theme: taking a run over and runs without an owner (design 5.24.9, 5.24.18).
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf, peek } from "./fake-runtime.mjs";

/** forkProver double: the sessions in `proofs` hold a completed ps_start tool part with that call id and token. */
function proofs() {
  const holders = new Map(); // sid -> Set("callID|token")
  const prover = async (sid, { callID, token }) => holders.get(sid)?.has(`${callID}|${token}`) === true;
  prover.give = (sid, callID, token) => { if (!holders.has(sid)) holders.set(sid, new Set()); holders.get(sid).add(`${callID}|${token}`); };
  return prover;
}
async function startWithCall(h, owner, tasks, callID) {
  const planned = await h.core.plan(owner, { objective: "x", max_concurrent: 5, tasks });
  return h.core.start(owner, planned.planId, { callID });
}
const adoptedEvents = (h) => h.journal.all().filter((e) => e.kind === "run.adopted");

test("a fork that holds the run token adopts a top-level run; the first fork wins, an unproven session and the owner do not", async () => {
  const prover = proofs();
  const h = createHarness({ forkProver: prover });
  const started = await startWithCall(h, "root", [T("a"), T("b")], "call_1");
  const run = started.runId;
  prover.give("fork1", "call_1", started.token);
  prover.give("fork2", "call_1", started.token);
  prover.give("liar", "call_1", "not-the-token");
  assert.deepEqual(await h.core.control("liar", run, "", "adopt"), { ok: false, error: "not_owner" });
  assert.deepEqual(await h.core.control("stranger", run, "", "adopt"), { ok: false, error: "not_owner" });
  assert.equal((await h.core.control("root", run, "", "adopt")).adopted, false, "the owner is not adopting");
  const first = await h.core.control("fork1", run, "", "adopt");
  assert.deepEqual([first.ok, first.adopted, first.previous], [true, true, "root"]);
  assert.equal(h.core.snapshot(run).owner, "fork1");
  assert.deepEqual(await h.core.control("fork2", run, "", "adopt"), { ok: false, error: "not_owner" });
  assert.equal(adoptedEvents(h).length, 1);
  assert.equal(adoptedEvents(h)[0].by, "token");
});

test("without a recorded tool call id nothing can be proven, so nobody adopts", async () => {
  const prover = proofs();
  const h = createHarness({ forkProver: prover });
  const started = await startWithCall(h, "root", [T("a"), T("b")], undefined);
  prover.give("fork1", undefined, started.token);
  assert.equal((await h.core.control("fork1", started.runId, "", "adopt")).ok, false);
});

test("undelivered events go to the new owner, not the old one", async () => {
  const prover = proofs();
  const h = createHarness({ forkProver: prover });
  const started = await startWithCall(h, "root", [T("a"), T("b")], "call_1");
  prover.give("fork1", "call_1", started.token);
  await h.core.report(sidOf(h, started.runId, "a"), { kind: "blocked", text: "decide" });
  await h.core.control("fork1", started.runId, "", "adopt");
  const mine = await h.core.wait("fork1", { timeoutMs: 1000 });
  assert.deepEqual(mine.events.map((e) => e.signal), ["blocked"]);
  assert.equal((await peek(h, { owner: "root" })).events.length, 0);
  assert.equal((await h.core.control("root", started.runId, "b", "note", "still mine?")).error, "out_of_scope", "root is neither owner nor ancestor now");
});

test("a PS child, a fork of a PS child and a task-tool child of one never adopt a top-level run", async () => {
  const prover = proofs();
  const h = createHarness({ forkProver: prover });
  const started = await startWithCall(h, "root", [T("a"), T("b")], "call_1");
  const run = started.runId;
  const run1 = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"] }), T("p")], {}, "other-top");
  const o = sidOf(h, run1, "o");
  prover.give(o, "call_1", started.token);
  prover.give("psfork", "call_1", started.token);
  prover.give("toolchild", "call_1", started.token);
  h.core.registerFork("psfork", { run: run1, task: "o", attempt: "att1" });
  h.fake.setInfo("toolchild", { parentID: o, metadata: {} });
  for (const caller of [o, "psfork", "toolchild"]) assert.deepEqual(await h.core.control(caller, run, "", "adopt"), { ok: false, error: "not_owner" }, caller);
  assert.equal(h.core.snapshot(run).owner, "root");
});

test("a sub-run is adopted only by the next attempt of the same Task", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"] }), T("sib", { profile: "orchestrate", write_scope: ["docs/**"] })]);
  const o1 = sidOf(h, run1, "o");
  const run2 = await startRun(h, [T("x"), T("y")], {}, o1);
  await h.core.report(o1, { kind: "failed", text: "gave up" });
  // the sub-run is frozen; the retry creates attempt 2 and adopts by itself
  await h.core.control("root", run1, "o", "retry", "");
  const o2 = sidOf(h, run1, "o");
  assert.equal(h.core.snapshot(run2).owner, o2);
  // a sibling orchestrator and the old session cannot take it back
  const sib = sidOf(h, run1, "sib");
  assert.deepEqual(await h.core.control(sib, run2, "", "adopt"), { ok: false, error: "not_owner" });
  assert.deepEqual(await h.core.control(o1, run2, "", "adopt"), { ok: false, error: "not_owner" });
  assert.deepEqual(await h.core.control("root", run2, "", "adopt"), { ok: false, error: "not_owner" }, "an ancestor does not adopt a grandchild run");
  assert.equal(taskOf(h, run1, "o").sid, o2);
});

// ---------------------------------------------------------------- runs without an owner (5.24.18)

test("a deleted owner session orphans its top-level run; another top-level session finds and adopts it", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await h.fake.emit({ sid: "root", type: "session_deleted" });
  await h.advance(5_000);
  assert.equal(h.core.snapshot(run).state, "orphaned");
  const listing = h.core.view("newsession", { mode: "runs" });
  assert.deepEqual(listing.data.orphans.map((o) => o.id), [run]);
  assert.deepEqual(listing.data.runs, [], "its own runs: none");
  assert.equal(h.core.view("root", { mode: "status", runId: run }).ok, true, "the old owner (if it were back) still sees its run");
  assert.equal(h.core.view("newsession", { mode: "status", runId: run }).error, "out_of_scope", "listing is the only exception to the view rule");
  const adopted = await h.core.control("newsession", run, "", "adopt", "", { orphan: true });
  assert.deepEqual([adopted.ok, adopted.adopted], [true, true]);
  assert.equal(h.core.snapshot(run).state, "running");
  assert.equal(h.journal.all().some((e) => e.kind === "adopted_orphan"), true);
  assert.ok(h.fake.toasts().some((t) => /adopted/.test(t)));
});

test("nothing is prompted to a deleted owner session: no wake, no resend (integration: D3, the server deletes children with it)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  await h.fake.emit({ sid: "root", type: "idle" });
  await h.fake.emit({ sid: "root", type: "session_deleted" });
  const before = h.fake.promptsTo("root").length;
  await h.core.report(sidOf(h, run, "a"), { kind: "blocked", text: "stuck after the owner was deleted" });
  await h.advance(200_000, 5_000);
  assert.equal(h.fake.promptsTo("root").length, before, "the deleted owner got a prompt");
});

test("orphan:true works only on an orphaned top-level run and never for PS sessions", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const o = sidOf(h, run1, "o");
  assert.deepEqual(await h.core.control("someone", run1, "", "adopt", "", { orphan: true }), { ok: false, error: "not_orphaned" }, "the owner is alive");
  await h.fake.emit({ sid: "root", type: "session_deleted" });
  await h.advance(5_000);
  assert.equal(h.core.snapshot(run1).state, "orphaned");
  assert.deepEqual(await h.core.control(o, run1, "", "adopt", "", { orphan: true }), { ok: false, error: "not_owner" });
  h.core.registerFork("psfork", { run: run1, task: "o", attempt: "att1" });
  assert.deepEqual(await h.core.control("psfork", run1, "", "adopt", "", { orphan: true }), { ok: false, error: "not_owner" });
});

test("an idle owner with old unconfirmed immediate events and no sign of life for orphan_after is orphaned; a living or retrying owner is not", async () => {
  const quiet = async (touch) => {
    const h = createHarness({ limits: { orphan_after: 60_000, stall_after: 10_000_000, report_every: 10_000_000 } });
    const run = await startRun(h, [T("a"), T("b")]);
    await h.fake.emit({ sid: "root", type: "idle" });
    await h.core.report(sidOf(h, run, "a"), { kind: "blocked", text: "stuck" });
    for (let t = 0; t < 90_000; t += 5_000) {
      await h.advance(5_000, 5_000);
      await touch?.(h, t);
    }
    return h.core.snapshot(run).state;
  };
  // (the wake prompt itself is never confirmed in this fake: nobody answers it)
  assert.equal(await quiet(), "orphaned");
  assert.equal(await quiet((h) => h.fake.emit({ sid: "root", type: "tool", running: false })), "running", "activity of the owner");
  assert.equal(await quiet((h, t) => (t === 40_000 ? h.fake.emit({ sid: "root", type: "retry" }) : undefined)), "running", "a provider retry in the window");
});
