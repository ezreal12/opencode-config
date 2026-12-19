// Fix pass 9b: W7 per-scope validation at plan time, K10 [still_paused] remaining count, K8 control.unreachable for a GONE session.
// (core.fix9.test.mjs is taken by the W9 fixer, so these tests live here.)
import test from "node:test";
import assert from "node:assert/strict";
import { tool } from "@opencode-ai/plugin";
import { createHarness, T, P, startRun, sidOf } from "./fake-runtime.mjs";
import { createTools } from "../tools.mjs";
import { createFakeCore, createFakeRender, createFakeRuntime, fakeClock } from "./fake-core.mjs";

const WIN = process.platform === "win32";
const ROOT = WIN ? "C:\\proj\\repo" : "/proj/repo";
const kinds = (h, kind) => h.journal.all().filter((e) => e.kind === kind);

// ---------------------------------------------------------------- W7

test("W7: a plan whose ONLY writer has an unusable write_scope is refused at plan time", async () => {
  const h = createHarness({ projectRoot: ROOT });
  const bads = ["~", "~/x/**", "~\\x\\**", "../x/**", "src/../../x/**", "C:/Windows/**", "/etc/**"];
  for (const bad of bads) {
    const res = await h.core.plan("root", P([T("w1", { profile: "write", write_scope: [bad] }), T("rr")]));
    assert.equal(res.ok, false, `scope ${JSON.stringify(bad)} must be refused`);
    const err = res.errors.find((e) => e.code === "schema_invalid" && e.task === "w1");
    assert.ok(err, `${bad}: expected a schema_invalid error naming the task, got ${JSON.stringify(res.errors)}`);
    assert.ok(err.detail.includes(`"${bad}"`), `the message names the offending pattern "${bad}": ${err.detail}`);
    assert.match(err.detail, /write_scope/);
  }
});

test("W7: an orchestrate task's write_scope is checked too", async () => {
  const h = createHarness({ projectRoot: ROOT });
  const o = await h.core.plan("root", P([T("c", { profile: "orchestrate", write_scope: ["../x/**"] }), T("rr")]));
  assert.equal(o.ok, false);
  assert.ok(o.errors.some((e) => e.task === "c" && /\.\.\/x\/\*\*/.test(e.detail)));
});

test("W7: a sub-run plan with an unusable scope is refused (and keeps its write_scope_outside_parent error)", async () => {
  const h = createHarness({ projectRoot: ROOT });
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const res = await h.core.plan(a, P([T("p1", { profile: "write", write_scope: ["~/x/**"] }), T("p2")]));
  assert.equal(res.ok, false);
  const codes = res.errors.map((e) => e.code);
  assert.ok(codes.includes("write_scope_outside_parent"), JSON.stringify(res.errors));
  assert.ok(codes.includes("schema_invalid"), JSON.stringify(res.errors));
});

test("W7: legitimate in-project patterns are still accepted (relative, ./, slash and case variants, absolute inside the root)", async () => {
  const h = createHarness({ projectRoot: ROOT });
  const good = ["src/**", "docs/a.md", "./src/**", "src\\x\\**", "SRC/Foo/**", "**", "src/foo/*.js", ROOT + (WIN ? "\\src\\**" : "/src/**"), ROOT.replace(/\\/g, "/") + "/lib/**"];
  for (const g of good) {
    const res = await h.core.plan("root", P([T("w1", { profile: "write", write_scope: [g] }), T("rr")]));
    assert.equal(res.ok, true, `scope ${JSON.stringify(g)} must be accepted: ${JSON.stringify(res.errors)}`);
  }
});

// ---------------------------------------------------------------- K10

test("K10: ps_control resume -> [still_paused] tells the remaining count of pause entries and nothing else", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("c1"), T("c2")], {}, a);
  await h.core.control("root", run1, "a", "pause");
  const tools = createTools({ core: h.core, runtime: createFakeRuntime(), render: createFakeRender(), tool, clock: fakeClock() });
  const out = await tools.ps_control.execute({ run_id: run2, target: "c1", action: "resume" }, { sessionID: a, abort: new AbortController().signal, directory: "C:/proj" });
  assert.match(out, /^\[still_paused\]/);
  assert.match(out, /남은 일시정지 항목 1개/);
  assert.ok(!out.includes("root"), "the holder is not named");
});

test("K10: the count follows the number of entries left (fake core, results[] shape too)", async () => {
  for (const n of [1, 2, 3]) {
    const core = createFakeCore({ async control() { return { ok: false, error: "still_paused", remaining: n }; } });
    const tools = createTools({ core, runtime: createFakeRuntime(), render: createFakeRender(), tool, clock: fakeClock() });
    const out = await tools.ps_control.execute({ run_id: "run1", target: "c1", action: "resume" }, { sessionID: "ses_parent", abort: new AbortController().signal, directory: "C:/proj" });
    assert.match(out, new RegExp(`^\\[still_paused\\].*남은 일시정지 항목 ${n}개`));
  }
  const core = createFakeCore({ async control() { return { ok: true, results: [{ task: "c1", ok: false, error: "still_paused", remaining: 2 }] }; } });
  const tools = createTools({ core, runtime: createFakeRuntime(), render: createFakeRender(), tool, clock: fakeClock() });
  const out = await tools.ps_control.execute({ run_id: "run1", target: "c1", action: "resume" }, { sessionID: "ses_parent", abort: new AbortController().signal, directory: "C:/proj" });
  assert.match(out, /남은 일시정지 항목 2개/);
});

test("K10: other error lines are unchanged (no count where there is no remaining)", async () => {
  const core = createFakeCore({ async control() { return { ok: false, error: "not_paused" }; } });
  const tools = createTools({ core, runtime: createFakeRuntime(), render: createFakeRender(), tool, clock: fakeClock() });
  const out = await tools.ps_control.execute({ run_id: "run1", target: "c1", action: "resume" }, { sessionID: "ses_parent", abort: new AbortController().signal, directory: "C:/proj" });
  assert.equal(out, "[not_paused] 일시정지 상태가 아니다.");
});

// ---------------------------------------------------------------- K8

async function pausedChild() {
  const h = createHarness();
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  return { h, run, a };
}

test("K8: a resume text whose target session is gone is journaled control.unreachable (session_gone) and the owner gets the info event", async () => {
  const { h, run, a } = await pausedChild();
  await h.core.control("root", run, "a", "pause");
  const r = await h.core.control("root", run, "a", "resume");
  assert.equal(r.ok, true);
  const sent = h.fake.promptsTo(a).length;
  await h.fake.emit({ sid: a, type: "session_deleted" }); // the session is deleted before it confirms the resume text
  await h.advance(5_000, 1_000);
  const un = kinds(h, "control.unreachable");
  assert.equal(un.length, 1, JSON.stringify(un));
  assert.equal(un[0].to, a);
  assert.equal(un[0].purpose, "resume");
  assert.equal(un[0].reason, "session_gone");
  assert.ok(un[0].cseqs.length >= 1);
  const told = kinds(h, "signal").filter((e) => e.signal === "control_unseen" && e.cseq === un[0].cseqs[0]);
  assert.equal(told.length, 1, "one info event for the owner");
  assert.equal(told[0].cls, "info");
  assert.equal(told[0].wake, false);
  assert.match(told[0].note, /session/i);
  assert.equal(h.fake.promptsTo(a).length, sent, "nothing is sent to the gone session");
  await h.advance(60_000, 5_000);
  assert.equal(kinds(h, "control.unreachable").length, 1, "recorded once");
});

test("K8: a control whose prompt cannot leave because the session is already gone is control.unreachable at once", async () => {
  const { h, run, a } = await pausedChild();
  await h.fake.emit({ sid: a, type: "session_deleted" });
  h.fake.failNext("prompt");
  const r = await h.core.control("root", run, "a", "redirect", "do the other thing");
  assert.equal(r.ok, true);
  assert.equal(r.warning, "prompt_failed");
  const un = kinds(h, "control.unreachable");
  assert.equal(un.length, 1, JSON.stringify(un));
  assert.equal(un[0].to, a);
  assert.equal(un[0].reason, "session_gone");
  assert.equal(un[0].cseqs[0], r.cseq);
  await h.advance(120_000, 5_000);
  assert.equal(kinds(h, "control.unreachable").length, 1);
  assert.equal(kinds(h, "signal").filter((e) => e.signal === "control_unseen" && e.cseq === r.cseq).length, 1, "the owner is told once");
});

test("K8: a prompt that fails for a LIVE session is not control.unreachable (behavior unchanged)", async () => {
  const { h, run, a } = await pausedChild();
  h.fake.failNext("prompt");
  const r = await h.core.control("root", run, "a", "redirect", "do the other thing");
  assert.equal(r.ok, true);
  assert.equal(r.warning, "prompt_failed");
  await h.advance(5_000, 1_000);
  assert.equal(kinds(h, "control.unreachable").length, 0);
  void a;
});
