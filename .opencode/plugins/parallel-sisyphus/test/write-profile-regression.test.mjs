// Regression: a write Task's child is created by core A, but a second supervisor (core B) on the
// same journal used to know nothing about the run/attempt, so its guard fell back to an ancestor
// read Task and denied with "the read profile may not modify files".
//
// These tests are deliberately red until the cross-core write-profile fix lands in core.mjs.
// They must never be weakened: each assertion states the contract the fix has to satisfy.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, P, startRun, sidOf } from "./fake-runtime.mjs";

const writeTask = (id = "w") => T(id, { profile: "write", write_scope: ["src/**"] });

// A second supervisor on the SAME journal/runtime. `h.make()` returns the bare core (fake-runtime.mjs:277),
// so wrap it to keep the `h2.core` / `h2.fake` surface this regression is written against.
const secondSupervisor = (h) => ({ core: h.make(), fake: h.fake });
// ---------------------------------------------------------------- 1. policy only

test("policy-only write: a fork registered with a write policy is allowed even when this core never saw the run", async () => {
  const h = createHarness();
  const run = await startRun(h, [writeTask("w"), T("b")]);
  const sid = sidOf(h, run, "w");

  const h2 = secondSupervisor(h);
  h2.core.registerFork(sid, {
    run,
    task: "w",
    attempt: "att",
    profile: "write",
    write_scope: ["src/**"],
    read_only: false,
    via: "self",
    authorization: "session",
  });

  assert.equal(h2.core.guard(sid, "write", { filePath: "src/a.js" }).allow, true, "inside write_scope");
  assert.equal(h2.core.guard(sid, "write", { filePath: "docs/a.js" }).allow, false, "outside write_scope");
});

// ---------------------------------------------------------------- 2. capability unknown

test("capability_unknown: a fork registered without a profile fails closed, and never as a read profile", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), writeTask("w")]);

  const h2 = secondSupervisor(h);
  h2.core.registerFork("anc", { run, task: "r", attempt: "att1" });

  const verdict = h2.core.guard("anc", "write", { filePath: "src/a.js" });
  assert.equal(verdict.allow, false);
  assert.match(verdict.reason, /capability_unknown/, "an unknown capability must say so");
  assert.doesNotMatch(verdict.reason, /the read profile/, "must not claim a read profile it was never given");
});

// ---------------------------------------------------------------- 3. journal restore

test("journal restore: restoreFromJournal rebuilds the run so a write child is allowed", async () => {
  const h = createHarness();
  const run = await startRun(h, [writeTask("w"), T("b")]);
  const sid = sidOf(h, run, "w");

  const h2 = secondSupervisor(h);
  // The child's own metadata is invisible to h2: recovery must come from the journal.
  h2.fake.setInfo(sid, { parentID: "root", metadata: null });

  assert.equal(await h2.core.restoreFromJournal(sid), true);
  assert.equal(h2.core.guard(sid, "write", { filePath: "src/a.js" }).allow, true);
});

// ---------------------------------------------------------------- 4. metadata payload

test("metadata payload: the created child session carries the v2 ps policy", async () => {
  const h = createHarness();
  const run = await startRun(
    h,
    [writeTask("w"), T("b")],
    { constraints: { forbid_commands: ["git push"] }, verify: { commands: ["npm test"] } },
  );
  const sid = sidOf(h, run, "w");

  const session = h.fake.sessions.find((s) => s.id === sid);
  assert.ok(session, "the write child session was created");

  const ps = session.metadata?.ps;
  assert.ok(ps, "metadata.ps exists");

  assert.equal(ps.v, 2, "payload version");
  assert.equal(ps.profile, "write");
  assert.ok(Array.isArray(ps.write_scope) && ps.write_scope.includes("src/**"), "write_scope carries src/**");
  assert.equal(ps.read_only, false);
  assert.ok(Array.isArray(ps.forbid_commands), "forbid_commands is always an array");
  assert.ok(Array.isArray(ps.verify_commands), "verify_commands is always an array");
});

// ---------------------------------------------------------------- 5. plan guardrail

test("plan guardrail: a read-profile parent may plan write tasks (profile no longer gates permissions)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("r"), writeTask("w")]);
  const r = sidOf(h, run, "r");

  const planned = await h.core.plan(r, P([T("x", { profile: "write", write_scope: ["src/**"] }), T("y")]));
  assert.equal(planned.ok, true, `a roleless child plan is accepted: ${JSON.stringify(planned)}`);
  assert.equal(planned.errors, undefined, "no plan error: owner_profile_read is gone");

  const started = await h.core.start(r, planned.planId);
  assert.equal(started.ok, true, `the sub-plan starts: ${JSON.stringify(started)}`);
  const x = sidOf(h, started.runId, "x");
  assert.equal(h.core.guard(x, "write", { filePath: "src/a.js" }).allow, true, "the write task may write inside its declared scope");
  assert.equal(h.core.guard(x, "write", { filePath: "docs/a.js" }).allow, false, "the declared write_scope boundary still applies");
});
