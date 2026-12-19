import test from "node:test";
import assert from "node:assert/strict";
import { createSupervisor } from "../core.mjs";
import { createFakeRuntime, createFakeClock, createMemoryJournal, createFakeFs, T, P } from "./fake-runtime.mjs";

function makeSupervisor({ instanceToken, journal, limits = {} } = {}) {
  const clock = createFakeClock();
  const runtime = createFakeRuntime({ clock });
  const fs = createFakeFs();
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime, clock, journal, fs, limits, instanceToken, rand });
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

const taskOf = (sup, runId, id) => sup.core.snapshot(runId).tasks.find((t) => t.id === id);

test("B ignores runtime events for A's attempt and cannot control A's run", async () => {
  const journal = createMemoryJournal();
  const A = makeSupervisor({ instanceToken: "A", journal });
  const runA = await planAndStart(A, [T("a"), T("b")]);
  const a = taskOf(A, runA, "a");
  assert.equal(a.attemptState, "working");

  const B = makeSupervisor({ instanceToken: "B", journal: createMemoryJournal() });
  await B.core.recover(journal.loadAll());
  assert.equal(taskOf(B, runA, "a").attemptState, "working");

  const before = B.journal.all().length;
  await B.core.onRuntime({ sid: a.sid, type: "tool", running: true, tool: "bash", t: B.clock.now() });
  assert.equal(taskOf(B, runA, "a").attemptState, "working", "B mutated A's attempt from a runtime event");
  assert.equal(B.journal.all().length, before, "B journaled a foreign runtime event");

  const controlled = await B.core.control("root", runA, "a", "stop");
  assert.equal(controlled.ok, false, "B controlled A's run through a shared owner id");
});
