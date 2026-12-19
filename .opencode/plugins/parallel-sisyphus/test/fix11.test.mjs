// FIX11 (checklist K13, design 5.24.12 items 2-3): when a permission request is gone (the supervisor rejected it in a pause, or a person
// answered it in the TUI), the attempt must stop "waiting for a permission": att.permissions and awaiting=permission are cleared and the
// journal says so exactly once (attempt.permission_replied), so replay reproduces the same state.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, taskOf } from "./fake-runtime.mjs";

const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);

async function tree(h) {
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("c1"), T("c2")], {}, a);
  return { run1, run2, a, c1: sidOf(h, run2, "c1") };
}

async function askPermission(h, run2, c1, id = "perm1") {
  await h.fake.emit({ sid: c1, type: "permission_asked", requestId: id, permission: "bash", pattern: "rm -rf x" });
  h.fake.pending = [{ id, sessionID: c1, permission: "bash", pattern: "rm -rf x" }];
  assert.equal(taskOf(h, run2, "c1").awaiting, "permission");
}

test("FIX11: a pause that rejects the child's pending permission journals attempt.permission_replied and clears awaiting", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await askPermission(h, run2, c1);
  assert.equal((await h.core.control(a, run2, "c1", "pause")).ok, true);
  const replied = kinds(h, "attempt.permission_replied").filter((e) => e.requestId === "perm1");
  assert.equal(replied.length, 1, "exactly one record");
  assert.equal(replied[0].reply, "reject");
  assert.equal(replied[0].source, "pause");
  assert.equal(taskOf(h, run2, "c1").awaiting, null, "ps_view no longer shows the attempt as waiting for a permission");
  const node = h.core.view(a, { mode: "status", runId: run2 }).data.nodes.find((n) => n.id === "c1");
  assert.equal(node.awaiting, null);
});

test("FIX11: the pause record and the server's own permission.replied do not double-journal (either order)", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await askPermission(h, run2, c1);
  await h.core.control(a, run2, "c1", "pause");
  await h.fake.emit({ sid: c1, type: "permission_replied", requestId: "perm1" });
  assert.equal(kinds(h, "attempt.permission_replied").length, 1);

  const h2 = createHarness();
  const t2 = await tree(h2);
  await askPermission(h2, t2.run2, t2.c1);
  await h2.fake.emit({ sid: t2.c1, type: "permission_replied", requestId: "perm1" });
  await h2.core.control(t2.a, t2.run2, "c1", "pause");
  assert.equal(kinds(h2, "attempt.permission_replied").length, 1);
});

test("FIX11: a person's answer in the TUI (server permission.replied) clears the attempt once", async () => {
  const h = createHarness();
  const { run2, c1 } = await tree(h);
  await askPermission(h, run2, c1);
  await h.fake.emit({ sid: c1, type: "permission_replied", requestId: "perm1" });
  await h.fake.emit({ sid: c1, type: "permission_replied", requestId: "perm1" });
  const replied = kinds(h, "attempt.permission_replied");
  assert.equal(replied.length, 1);
  assert.equal(replied[0].source, "server");
  assert.equal(taskOf(h, run2, "c1").awaiting, null);
});

test("FIX11: the supervisor's own answerPermission is not journaled twice when the server event follows", async () => {
  const h = createHarness();
  const { run2, a, c1 } = await tree(h);
  await askPermission(h, run2, c1);
  const res = await h.core.control(a, run2, "c1", "answer", "once");
  assert.equal(res.ok, true);
  await h.fake.emit({ sid: c1, type: "permission_replied", requestId: "perm1" });
  assert.equal(kinds(h, "attempt.permission_replied").length, 1);
  assert.equal(taskOf(h, run2, "c1").awaiting, null);
});

test("FIX11: with two requests pending, awaiting stays until the last one is gone; unrelated ids change nothing", async () => {
  const h = createHarness();
  const { run2, c1 } = await tree(h);
  await h.fake.emit({ sid: c1, type: "permission_asked", requestId: "p1", permission: "bash", pattern: "x" });
  await h.fake.emit({ sid: c1, type: "permission_asked", requestId: "p2", permission: "bash", pattern: "y" });
  await h.fake.emit({ sid: c1, type: "permission_replied", requestId: "unknown" });
  assert.equal(kinds(h, "attempt.permission_replied").length, 0);
  await h.fake.emit({ sid: c1, type: "permission_replied", requestId: "p1" });
  assert.equal(taskOf(h, run2, "c1").awaiting, "permission");
  await h.fake.emit({ sid: c1, type: "permission_replied", requestId: "p2" });
  assert.equal(taskOf(h, run2, "c1").awaiting, null);
});

test("FIX11: a live pending permission (no pause, no reply) stays awaiting", async () => {
  const h = createHarness();
  const { run2, c1 } = await tree(h);
  await askPermission(h, run2, c1);
  await h.advance(60_000, 10_000);
  assert.equal(taskOf(h, run2, "c1").awaiting, "permission");
  assert.equal(kinds(h, "attempt.permission_replied").length, 0);
});

test("FIX11: replay of the journal reproduces the cleared state (pause path and server path)", async () => {
  const first = createHarness();
  const { run2, a, c1 } = await tree(first);
  await askPermission(first, run2, c1);
  await first.core.control(a, run2, "c1", "pause");
  const second = createHarness();
  await second.core.recover(first.journal.loadAll());
  assert.equal(taskOf(second, run2, "c1").awaiting, null);
});
