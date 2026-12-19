// Fix pass 8 checker self-tests (CHECKER-CHANGES.md "Fix pass 8"). The checklist is v2 and fixed.
// Round 8: D1 (I17), D2 (I17) and D4 (I11) were INVALID for three checker artifacts. Every changed check has a clean case AND a planted-defect case.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildModel, I11, loadEvidence, runChecks } from "../e2e/checks.mjs";
import { I17, driverControlEvidence } from "../e2e/checks2.mjs";
import { harnessChecks } from "../e2e/checks5.mjs";
import { explainDriverViolations } from "../e2e/driver-checks.mjs";
import { TMP_PREFIX, safeRemoveTree } from "../e2e/lib.mjs";
import { scenarios } from "../e2e/scenarios.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, "..", "..", "..", "..", "e2e-out");
const T0 = 1_800_000_000_000;
const PROJ = "C:/tmp/proj";
const KEEP = [];
after(() => KEEP.forEach((d) => safeRemoveTree(d)));

// ------------------------------------------------------------------------------------------------ builders

const SES = (id, parent, title = id) => ({ id, parent_id: parent, title, directory: PROJ, permission: "[]" });
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
function writeEvidence(e) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix8-`));
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(e.meta));
  fs.mkdirSync(path.join(dir, "journal"));
  fs.writeFileSync(path.join(dir, "journal", "run1.jsonl"), jl(e.journal));
  fs.mkdirSync(path.join(dir, "db"));
  fs.writeFileSync(path.join(dir, "db", "session.jsonl"), jl(e.sessions));
  fs.writeFileSync(path.join(dir, "db", "message.jsonl"), jl(e.messages.map((m) => ({ ...m, time_updated: m.time_created }))));
  fs.writeFileSync(path.join(dir, "db", "part.jsonl"), jl(e.parts.map((p) => ({ ...p, time_updated: p.time_created }))));
  fs.writeFileSync(path.join(dir, "sse.jsonl"), jl(e.sse ?? []));
  if (e.driverCalls) fs.writeFileSync(path.join(dir, "driver-calls.jsonl"), jl(e.driverCalls));
  if (e.probePrompts) fs.writeFileSync(path.join(dir, "probe-prompts.jsonl"), jl(e.probePrompts));
  KEEP.push(dir);
  return dir;
}
const modelOf = (e) => buildModel(loadEvidence(writeEvidence(e)));
const msgs = (v) => v.map((x) => x.msg).join("\n");
const notesBag = () => ({ majors: [], notes: [], legacy: [], scenarioDefects: [] });

/** root + one write child `a` (attempt a1) + a verify child; a driver (directCoreCalls) with the legacy harness (no meta.harness), like the round-8 drivers. */
function base(metaOver = {}) {
  return {
    meta: { scenario: "D", round: "driver", proj: PROJ, rootSessionId: "ses_root", humanInputs: [], limits: {}, pluginFix: 6, directCoreCalls: true, ...metaOver },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "a", profile: "read" }], verify: { commands: [] } } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "a", attempt: "a1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_a" },
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_a", "ses_root", "[PS run1·a·d1] a"), SES("ses_b", "ses_root", "[PS run1·b·d1] b")],
    messages: [],
    parts: [],
    sse: [],
  };
}
const J = (e, row) => (e.journal.push(row), e);
const CTL_T = T0 + 100_000;

// ================================================================================================ T-D1: I17, the driver plays the child (tool path)

const TOOL_TEXT = "메모-툴경로 확인용";
/** root -> a: a note that rides a tool result the DRIVER received for `a` (driver-calls.jsonl), delivered path=tool. */
function toolWorld({ directCoreCalls = true, calls = null, text = TOOL_TEXT, seen = true } = {}) {
  const e = base({ directCoreCalls });
  J(e, { seq: 40, t: CTL_T, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action: "note", text, from: "ses_root", to: "ses_a" });
  J(e, { seq: 41, t: CTL_T + 80, kind: "delivering", run: "run1", task: "a", att: "a1", attempt: "a1", to: "ses_a", from: "ses_root", path: "tool", cseqs: [1], control: true, msgKind: "control", purpose: "control", seqs: [] });
  J(e, { seq: 42, t: CTL_T + 150, kind: "delivered", run: "run1", att: "a1", attempt: "a1", to: "ses_a", path: "tool", cseqs: [1], how: "next_call", control: true, seqs: [] });
  if (seen) J(e, { seq: 43, t: CTL_T + 151, kind: "control.seen", run: "run1", task: "a", att: "a1", attempt: "a1", cseq: 1, to: "ses_a", how: "next_call", latencyMs: 151 });
  J(e, { seq: 44, t: CTL_T + 5000, kind: "attempt.ended", run: "run1", attempt: "a1", att: "a1", how: "reported_done" });
  e.driverCalls = calls ?? [{ tStart: CTL_T + 60, tEnd: CTL_T + 140, sid: "ses_a", tool: "ps_report", args: { kind: "progress", text: "x" }, callID: "drv-1", output: `보고 접수: progress.\nPENDING CONTROL:\n[부모 지시 #1] ${text}` }];
  return e;
}
const i17 = (e) => {
  const notes = notesBag();
  return { v: I17(modelOf(e), notes), notes };
};

test("fix8 T-D1 I17 clean: the control rode a tool result the driver received for that session (driver-calls.jsonl): delivery and 'seen' are proved", () => {
  const { v } = i17(toolWorld());
  assert.deepEqual(v, []);
});

test("fix8 T-D1 I17 clean: a short answer text (6 chars) is matched by the [부모 지시 #cseq] marker of the driver's tool output", () => {
  const e = toolWorld({ text: "정답은 42" });
  assert.deepEqual(i17(e).v, []);
});

test("fix8 T-D1 I17 planted: the journal says delivered by tool but the driver has no such tool result -> flagged (never shows the text, never processed)", () => {
  const { v } = i17(toolWorld({ calls: [] }));
  assert.match(msgs(v), /receiving session's DB never shows the control text/);
  assert.match(msgs(v), /control\.seen is journaled but the child never processed the message/);
});

test("fix8 T-D1 I17 planted: the driver's tool result belongs to ANOTHER session -> not the evidence", () => {
  const { v } = i17(toolWorld({ calls: [{ tStart: CTL_T + 60, tEnd: CTL_T + 140, sid: "ses_b", tool: "ps_report", args: {}, callID: "drv-1", output: `PENDING CONTROL:\n[부모 지시 #1] ${TOOL_TEXT}` }] }));
  assert.match(msgs(v), /never shows the control text/);
});

test("fix8 T-D1 I17 planted: the driver's tool result carries other text and another control number -> not the evidence", () => {
  const { v } = i17(toolWorld({ calls: [{ tStart: CTL_T + 60, tEnd: CTL_T + 140, sid: "ses_a", tool: "ps_report", args: {}, callID: "drv-1", output: "PENDING CONTROL:\n[부모 지시 #7] 전혀 다른 메모" }] }));
  assert.match(msgs(v), /never shows the control text/);
});

test("fix8 T-D1 I17 planted: the driver's tool result is OLDER than the control (it cannot have carried it) -> not the evidence", () => {
  const { v } = i17(toolWorld({ calls: [{ tStart: CTL_T - 5000, tEnd: CTL_T - 4900, sid: "ses_a", tool: "ps_report", args: {}, callID: "drv-1", output: `[부모 지시 #1] ${TOOL_TEXT}` }] }));
  assert.match(msgs(v), /never shows the control text/);
});

test("fix8 T-D1 I17 planted: scenario evidence (no meta.directCoreCalls) with a driver-calls.jsonl is NOT lenient: M1-M4 rules are unchanged", () => {
  const { v } = i17(toolWorld({ directCoreCalls: false }));
  assert.match(msgs(v), /never shows the control text/);
});

test("fix8 T-D1 driverControlEvidence: tool kind needs a path=tool delivering record; a prompt-path delivery does not borrow a tool result", () => {
  const e = toolWorld();
  const m = modelOf(e);
  const q = { sid: "ses_a", cseq: 1, text: TOOL_TEXT, t: CTL_T };
  assert.equal(driverControlEvidence(m, q, [{ path: "tool" }])?.kind, "tool");
  assert.equal(driverControlEvidence(m, q, [{ path: "prompt", messageID: "msg_x" }]), null);
  assert.equal(driverControlEvidence(m, q, []), null);
});

// ================================================================================================ T-D2: I17, the driver swallowed the supervisor's prompt on purpose

const STOP_TEXT = "Stop as soon as it is safe: finish your current step, then call ps_report with kind failed (or done if the work is complete).";
/** root -> a: a stop sent as a prompt (messageID mX) that the driver's probe swallowed. */
function swallowWorld({ probe = true, swallowedFlag = true, inMeta = true, probeText = `[부모 지시 #1] ${STOP_TEXT}`, probeSid = "ses_a", late = true } = {}) {
  const e = base({ swallowedMessages: inMeta ? [{ sid: "ses_a", messageID: "msg_x", noReply: false, t: CTL_T + 10 }] : [] });
  J(e, { seq: 40, t: CTL_T, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action: "stop", text: STOP_TEXT, from: "ses_root", to: "ses_a" });
  J(e, { seq: 41, t: CTL_T + 8, kind: "delivering", run: "run1", task: "a", att: "a1", attempt: "a1", to: "ses_a", from: "ses_root", path: "prompt", cseqs: [1], messageID: "msg_x", control: true, msgKind: "control", purpose: "control", seqs: [] });
  if (late) J(e, { seq: 45, t: CTL_T + 200_000, kind: "attempt.activity", run: "run1", attempt: "a1" }); // the attempt lives on: a missing delivery is not hidden by "the child ended"
  e.probePrompts = probe ? [{ t: CTL_T + 10, sid: probeSid, messageID: "msg_x", noReply: false, swallowed: swallowedFlag, text: probeText }] : [];
  return e;
}

test("fix8 T-D2 I17 clean: a stop whose prompt the driver swallowed on purpose (probe-prompts.jsonl swallowed:true, listed in meta.swallowedMessages) is delivered, no latency to judge", () => {
  const { v, notes } = i17(swallowWorld());
  assert.deepEqual(v, []);
  assert.ok(notes.notes.some((x) => /swallowed by the driver on purpose/.test(x.msg)));
});

test("fix8 T-D2 I17 planted: the same delivery with NO probe record is flagged (never shows the text, never seen)", () => {
  const { v } = i17(swallowWorld({ probe: false }));
  assert.match(msgs(v), /never shows the control text/);
  assert.match(msgs(v), /never seen by the child/);
});

test("fix8 T-D2 I17 planted: the probe saw the prompt but it was NOT swallowed and is missing in the child's DB -> flagged", () => {
  const { v } = i17(swallowWorld({ swallowedFlag: false }));
  assert.match(msgs(v), /never shows the control text/);
});

test("fix8 T-D2 I17 planted: swallowed in the probe but absent from meta.swallowedMessages -> flagged", () => {
  const { v } = i17(swallowWorld({ inMeta: false }));
  assert.match(msgs(v), /never shows the control text/);
});

test("fix8 T-D2 I17 planted: the probe row is for another session or carries another control -> flagged", () => {
  assert.match(msgs(i17(swallowWorld({ probeSid: "ses_b" })).v), /never shows the control text/);
  assert.match(msgs(i17(swallowWorld({ probeText: "[부모 지시 #9] 다른 지시" })).v), /never shows the control text/);
});

test("fix8 T-D2 I17 planted: a SCENARIO run (no directCoreCalls) with the same probe file is not lenient", () => {
  const e = swallowWorld();
  e.meta.directCoreCalls = false;
  assert.match(msgs(i17(e).v), /never shows the control text/);
});

test("fix8 T-D2 I17 planted: a swallowed control.seen claim is a note, but a swallowed record does not hide an unrelated lost control", () => {
  // a second control #2 (note) with a prompt that was delivered by the journal, has no probe row and no DB message: flagged
  const e = swallowWorld();
  J(e, { seq: 50, t: CTL_T + 1000, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 2, action: "note", text: "이 메모는 어디에도 없다", from: "ses_root", to: "ses_a" });
  J(e, { seq: 51, t: CTL_T + 1008, kind: "delivering", run: "run1", task: "a", att: "a1", attempt: "a1", to: "ses_a", from: "ses_root", path: "prompt", cseqs: [2], messageID: "msg_y", control: true, msgKind: "control", purpose: "control", seqs: [] });
  const { v } = i17(e);
  assert.match(msgs(v), /control #2 \(note\)[^\n]*never shows the control text/);
  assert.doesNotMatch(msgs(v), /control #1 \(stop\)/);
});

// ================================================================================================ T-D4: I11, the driver's own ESC

const ESC_T = CTL_T + 30_000;
/** a MessageAbortedError of child `a` at ESC_T that no supervisor abort marked. */
function escWorld({ directCoreCalls = true, aborts = [{ sid: "ses_a", t: ESC_T - 23 }], inputs = [{ kind: "driver_esc", sid: "ses_a", t: ESC_T - 23 }], interrupt = { sid: "ses_a", attempt: "a1", dt: -17 } } = {}) {
  const e = base({ directCoreCalls, humanAborts: aborts, humanInputs: inputs });
  e.sse = [{ t: ESC_T, event: { type: "session.error", properties: { sessionID: "ses_a", error: { name: "MessageAbortedError" } } } }];
  if (interrupt) J(e, { seq: 60, t: ESC_T + interrupt.dt, kind: "signal", run: "run1", attempt: interrupt.attempt, task: "a", signal: "user_interrupt", note: "a person interrupted this child", wake: false, cls: "info", from: "a", to: "root", by: "supervisor" });
  return e;
}
const i11 = (e) => I11(modelOf(e));

test("fix8 T-D4 I11 clean: an abort the DRIVER made on purpose (humanAborts + driver_esc for the same session within 3 s) with a journaled user_interrupt is not a supervisor abort", () => {
  assert.deepEqual(i11(escWorld()), []);
});

test("fix8 T-D4 I11 planted: no user_interrupt in the journal -> still a violation, and it says the plugin did not recognise the human abort", () => {
  const v = i11(escWorld({ interrupt: null }));
  assert.equal(v.length, 1);
  assert.match(v[0].msg, /MessageAbortedError in a/);
  assert.match(v[0].msg, /no user_interrupt signal for its attempt/);
});

test("fix8 T-D4 I11 planted: user_interrupt of ANOTHER attempt does not count", () => {
  assert.equal(i11(escWorld({ interrupt: { sid: "ses_a", attempt: "a9", dt: -17 } })).length, 1);
});

test("fix8 T-D4 I11 planted: user_interrupt 10 s away from the abort does not count", () => {
  assert.equal(i11(escWorld({ interrupt: { sid: "ses_a", attempt: "a1", dt: -10_000 } })).length, 1);
});

test("fix8 T-D4 I11 planted: the driver's ESC was 10 s before the abort (outside the 3 s window) -> violation", () => {
  assert.equal(i11(escWorld({ aborts: [{ sid: "ses_a", t: ESC_T - 10_000 }], inputs: [{ kind: "driver_esc", sid: "ses_a", t: ESC_T - 10_000 }] })).length, 1);
});

test("fix8 T-D4 I11 planted: the driver pressed ESC on ANOTHER session -> this abort stays a violation", () => {
  assert.equal(i11(escWorld({ aborts: [{ sid: "ses_b", t: ESC_T - 23 }], inputs: [{ kind: "driver_esc", sid: "ses_b", t: ESC_T - 23 }] })).length, 1);
});

test("fix8 T-D4 I11 planted: humanAborts without the matching driver_esc human input (incomplete record) -> violation", () => {
  const v = i11(escWorld({ inputs: [] }));
  assert.equal(v.length, 1);
  assert.match(v[0].msg, /driver's ESC record is incomplete/);
});

test("fix8 T-D4 I11 planted: scenario evidence (no meta.directCoreCalls) with the same records is NOT lenient", () => {
  assert.equal(i11(escWorld({ directCoreCalls: false })).length, 1);
});

test("fix8 T-D4 I11 clean: a supervisor-marked abort is still fine (unchanged)", () => {
  const e = escWorld({ aborts: [], inputs: [], interrupt: null, directCoreCalls: false });
  J(e, { seq: 61, t: ESC_T - 100, kind: "abort_requested", run: "run1", attempt: "a1", sid: "ses_a", reason: "cancel" });
  assert.deepEqual(i11(e), []);
});

// ================================================================================================ the driver's explanation filter (common.mjs -> driver-checks.mjs)

const REPORT_I11 = (msg) => ({ invariants: [{ id: "I11", pass: false, status: "fail", violations: [{ msg }] }] });
const ABORT_MSG = "MessageAbortedError in g2 (ses_a) at 2026-11-08T16:49:21.266Z without a preceding abort_requested/pause_requested";
const ESC_META = { humanAborts: [{ sid: "ses_a", t: Date.parse("2026-11-08T16:49:21.243Z") }] };
const INTERRUPT = [{ kind: "signal", signal: "user_interrupt", t: Date.parse("2026-11-08T16:49:21.249Z") }];

test("fix8 explainDriverViolations clean: the driver's ESC inside the window with a user_interrupt record is explained", () => {
  const r = explainDriverViolations(REPORT_I11(ABORT_MSG), { meta: ESC_META, journal: INTERRUPT });
  assert.equal(r.unexplained.length, 0);
  assert.equal(r.explained.length, 1);
});

test("fix8 explainDriverViolations planted: no user_interrupt record / ESC 10 s away / other session / no time in the message -> unexplained", () => {
  assert.equal(explainDriverViolations(REPORT_I11(ABORT_MSG), { meta: ESC_META, journal: [] }).unexplained.length, 1);
  assert.equal(explainDriverViolations(REPORT_I11(ABORT_MSG), { meta: { humanAborts: [{ sid: "ses_a", t: Date.parse("2026-11-08T16:49:11.243Z") }] }, journal: INTERRUPT }).unexplained.length, 1);
  assert.equal(explainDriverViolations(REPORT_I11(ABORT_MSG), { meta: { humanAborts: [{ sid: "ses_zz", t: Date.parse("2026-11-08T16:49:21.243Z") }] }, journal: INTERRUPT }).unexplained.length, 1);
  assert.equal(explainDriverViolations(REPORT_I11("MessageAbortedError in g2 (ses_a) without a time"), { meta: ESC_META, journal: INTERRUPT }).unexplained.length, 1);
});

test("fix8 explainDriverViolations: swallowed messages and scripted tool results still explain what they explained before; anything else is unexplained", () => {
  const rep = { invariants: [{ id: "I17", pass: false, status: "fail", violations: [{ msg: "control #3 (note) x->y in run1: the receiving session's DB never shows the control text \"메모-툴경로 확인용\"" }, { msg: "event #5 reached ses_q only by msg_sw" }, { msg: "something else entirely" }] }] };
  const r = explainDriverViolations(rep, { swallowed: [{ sid: "ses_q", messageID: "msg_sw" }], callLog: [{ output: "PENDING CONTROL: 메모-툴경로 확인용" }], controlTextByCseq: new Map([[3, "메모-툴경로 확인용"]]) });
  assert.equal(r.explained.length, 2);
  assert.deepEqual(r.unexplained, ["I17: something else entirely"]);
});

test("fix8 explainDriverViolations: a failing invariant without a violation list is unexplained; legacy status is ignored", () => {
  const rep = { invariants: [{ id: "I5", pass: false, status: "fail", violations: [] }, { id: "I6", pass: false, status: "legacy", violations: [{ msg: "x" }] }] };
  assert.deepEqual(explainDriverViolations(rep, {}).unexplained, ["I5: failed without a violation list"]);
});

// ================================================================================================ drivers stay LEGACY (no meta.harness)

test("fix8 harness decision: recording meta.harness = 2 on a driver would produce false V1 / V8 defects (no `opencode run --attach`, HOME not isolated), so drivers stay LEGACY", () => {
  const hash = (i) => "a".repeat(63) + i.toString(16);
  const files = ["core", "tools", "render", "plugin-hooks", "event-map", "inherit", "scope", "escalation"].map((n, i) => [`plugin/${n}.mjs`, hash(i)]);
  const sha = Object.fromEntries(files);
  const strictDriver = { harness: 2, directCoreCalls: true, commands: { serve: ["opencode", "serve"] }, sha256Start: sha, sha256End: sha, codeFrozen: true, snapshotAfterMs: 9000, limits: { audit_ignore: ["undefined/**"] }, homeIsolated: false, humanInputs: [] };
  const m = { meta: strictDriver, ev: { sse: [] } };
  const r = harnessChecks(m);
  assert.equal(r.strict, true);
  assert.ok(r.defects.some((d) => /^V1:/.test(d.msg)), "V1: a driver spawns no `opencode run --attach`");
  assert.ok(r.defects.some((d) => /^V8:.*homeIsolated/.test(d.msg)), "V8: the driver's server keeps the user's HOME (omO needs its config)");
  // without meta.harness the same meta is LEGACY: notes only, never defects
  const legacy = harnessChecks({ meta: { ...strictDriver, harness: undefined }, ev: { sse: [] } });
  assert.equal(legacy.strict, false);
  assert.deepEqual(legacy.defects.filter((d) => !/^V4|^L1/.test(d.msg)), []);
});

// ================================================================================================ the frozen round-8 evidence

const REAL8 = path.join(OUT, "8");
const have8 = fs.existsSync(path.join(REAL8, "drivers", "d1", "journal")) && fs.existsSync(path.join(REAL8, "drivers", "d1", "driver-calls.jsonl"));
test("REAL 8 (frozen round-8 evidence): D1, D2 and D4 are no longer INVALID because of the checker artifacts; D3, D5, D6 and M1-M4 stay VALID", { skip: have8 ? false : "round-8 evidence is not present" }, async () => {
  for (const d of ["d1", "d2", "d3", "d4", "d5", "d6"]) {
    const r = await runChecks(path.join(REAL8, "drivers", d), { scenario: { coverage: () => [] } });
    assert.deepEqual(r.invariants.filter((i) => !i.pass).map((i) => i.id), [], d);
    assert.equal(r.verdict, "VALID", d);
  }
  for (const n of ["M1", "M2", "M3", "M4"]) {
    const r = await runChecks(path.join(REAL8, n), { scenario: scenarios[n] });
    assert.equal(r.verdict, "VALID", n);
  }
});
