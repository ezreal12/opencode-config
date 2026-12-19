// Shared owner-session-id verification (sandbox-only).
//
// Two supervisors with different tokens share ONE memory journal, and both use the
// owner session id "root". That is the collision the loop audit flagged: ownership today
// is session-based (`owns`/`canView`), not instance-based, so B could deliver A's signals
// to B's waiter, or hand A's run data to B's caller.
//
// Public API + fake runtime only.
import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor } from "../core.mjs";
import {
  createFakeRuntime,
  createFakeClock,
  createMemoryJournal,
  createFakeFs,
  T,
  P,
} from "./fake-runtime.mjs";

function makeSupervisor({ instanceToken, journal, limits = {}, liveInstances, seed = 7 } = {}) {
  const clock = createFakeClock();
  const runtime = createFakeRuntime({ clock });
  const fs = createFakeFs();
  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime, clock, journal, fs, limits, instanceToken, liveInstances, rand });
  runtime.attach((event) => core.onRuntime(event));
  return { core, runtime, clock, journal, fs, rand };
}

async function planAndStart(sup, tasks, owner = "root") {
  const planned = await sup.core.plan(owner, P(tasks));
  assert.equal(planned.ok, true, JSON.stringify(planned.errors));
  const started = await sup.core.start(owner, planned.planId);
  assert.equal(started.ok, true, JSON.stringify(started));
  return started.runId;
}

const sidOf = (sup, runId, taskId) => sup.core.snapshot(runId).tasks.find((t) => t.id === taskId).sid;

// ---------------------------------------------------------------- 1. waiter delivery

test("shared owner id: B's waiter never receives A's run signal, and A keeps it", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  const sidA = sidOf(A, runA, "a");
  const reported = await A.core.report(sidA, { kind: "blocked", text: "needs a decision" });
  assert.equal(reported.ok, true, JSON.stringify(reported));

  const B = makeSupervisor({ instanceToken: "B", journal, liveInstances: new Set(["A"]) });
  // B's owner session has the same id as A's owner session.
  const waiter = B.core.wait("root", { timeoutMs: 60_000 });
  await B.core.recover(journal.loadAll());
  await B.core.tick(); // maybeRelease("root") used to hand A's event to B's waiter
  B.clock.jump(60_000); // if not released, the wait times out here

  const got = await waiter;
  assert.equal(
    got.events.some((e) => e.run === runA && e.signal === "blocked"),
    false,
    "B's waiter received A's run signal",
  );

  // A's own queue still holds it (B cannot consume A's state).
  const aGot = await A.core.wait("root", { timeoutMs: 0 });
  assert.equal(
    aGot.events.some((e) => e.run === runA && e.signal === "blocked"),
    true,
    "A's signal left A's queue",
  );
});

// ---------------------------------------------------------------- 2. wait / view

test("shared owner id: B cannot view or wait on a foreign run", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  await A.core.report(sidOf(A, runA, "a"), { kind: "blocked", text: "stuck" });

  const B = makeSupervisor({ instanceToken: "B", journal, liveInstances: new Set(["A"]) });
  await B.core.recover(journal.loadAll());

  const view = B.core.view("root", { mode: "status", runId: runA });
  assert.equal(view.ok, false, "B returned A's run through view(runId)");
  assert.equal(view.error, "out_of_scope");

  const listing = B.core.view("root", { mode: "runs" });
  assert.equal(listing.data.runs.some((r) => r.id === runA), false, "B listed A's run as its own");

  const w = await B.core.wait("root", { runId: runA, timeoutMs: 5 });
  assert.equal(w.reason, "error", "B waited on A's run instead of refusing it");
  assert.equal(w.error, "out_of_scope");
});
