// Fix pass 7 checker self-tests (CHECKER-CHANGES.md "Fix pass 7"). The checklist is v2 and fixed; the checker and the scenarios follow it exactly.
// Every changed check has a clean case AND a planted-defect case: a genuine violation is still flagged.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildModel, formatReport, loadEvidence, runChecks } from "../e2e/checks.mjs";
import { I17, batchObservations } from "../e2e/checks2.mjs";
import { I21, I22, I23, H4 } from "../e2e/checks6.mjs";
import { endViolations } from "../e2e/m3.mjs";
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix7-`));
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(e.meta));
  fs.mkdirSync(path.join(dir, "journal"));
  fs.writeFileSync(path.join(dir, "journal", "run1.jsonl"), jl(e.journal));
  fs.mkdirSync(path.join(dir, "db"));
  fs.writeFileSync(path.join(dir, "db", "session.jsonl"), jl(e.sessions));
  fs.writeFileSync(path.join(dir, "db", "message.jsonl"), jl(e.messages.map((m) => ({ ...m, time_updated: m.time_created }))));
  fs.writeFileSync(path.join(dir, "db", "part.jsonl"), jl(e.parts.map((p) => ({ ...p, time_updated: p.time_created }))));
  fs.writeFileSync(path.join(dir, "sse.jsonl"), jl(e.sse ?? []));
  KEEP.push(dir);
  return dir;
}
const modelOf = (e) => buildModel(loadEvidence(writeEvidence(e)));
const msgs = (v) => v.map((x) => x.msg).join("\n");
const notesBag = () => ({ majors: [], notes: [], legacy: [], scenarioDefects: [] });

function base(metaOver = {}, planOver = {}) {
  return {
    meta: { scenario: "T", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [{ text: "go" }], limits: {}, harness: 2, pluginFix: 6, ...metaOver },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "a", profile: "write", write_scope: ["out/**"] }, { id: "v", profile: "verify" }], verify: { commands: [] }, ...planOver } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "a", attempt: "a1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_a" },
      { seq: 4, t: T0 + 30, kind: "attempt.started", run: "run1", task: "v", attempt: "a2", n: 1, agent: "verifier", mode: "fresh" },
      { seq: 5, t: T0 + 40, kind: "attempt.session", run: "run1", attempt: "a2", sid: "ses_v" },
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_a", "ses_root", "[PS run1·a·d1] a"), SES("ses_v", "ses_root", "[PS run1·v·d1] v")],
    messages: [],
    parts: [],
    sse: [],
  };
}
let uid = 0;
const J = (e, row) => (e.journal.push(row), e);
const tool = (e, { sid, name, input = {}, output = "ok", status = "completed", start, end, exit }) => {
  uid++;
  e.parts.push({ id: `pt${uid}`, message_id: `msg_t${uid}`, session_id: sid, time_created: start, data: { type: "tool", tool: name, callID: `c${uid}`, state: { status, input, output, ...(exit !== undefined && { metadata: { exit } }), time: { start, end: end === undefined ? start + 50 : end } } } });
  return e;
};
const message = (e, { id, sid, role, t, text, parentID, completed }) => {
  e.messages.push({ id, session_id: sid, time_created: t, data: { role, agent: "Parallel-Worker", cost: 0, ...(parentID && { parentID }), time: { created: t, ...(completed && { completed }) } } });
  if (text !== undefined) e.parts.push({ id: `tx${id}`, message_id: id, session_id: sid, time_created: t, data: { type: "text", text } });
  return e;
};

// ================================================================================================ T-M2: I17 a note / ask rides with the ps_ask answer (N3)

const CTL_T = T0 + 100_000;
/**
 * root -> a: `action` queued at CTL_T and delivered as a prompt; the child sits in `blocker` from CTL_T + 1 s until CTL_T + blockedFor, and its next
 * assistant step (= "seen") starts at CTL_T + seenAt (default blockedFor + 500). `unseenAt`: ms after CTL_T of a control_unseen signal (null = none).
 */
function ctlWorld({ action = "note", blocker = "ps_ask", blockedFor = 117_000, seenAt = null, unseenAt = 62_000, harness = 2, modelOpen = true } = {}) {
  const seen = seenAt ?? blockedFor + 500;
  const e = base({ harness });
  const um = "msg_ctl_user";
  J(e, { seq: 40, t: CTL_T, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action, text: "확인 질문입니다. 코드를 인용하라", from: "ses_root", to: "ses_a" });
  J(e, { seq: 41, t: CTL_T + 5, kind: "sent", sid: "ses_a", messageID: um, purpose: "control" });
  J(e, { seq: 42, t: CTL_T + 6, kind: "delivering", run: "run1", to: "ses_a", path: "prompt", seqs: [], cseqs: [1], messageID: um });
  if (modelOpen) message(e, { id: "msg_a_open", sid: "ses_a", role: "assistant", t: T0 + 90_000, completed: CTL_T + seen - 100, parentID: "msg_a_prev" });
  message(e, { id: um, sid: "ses_a", role: "user", t: CTL_T + 7, text: "[부모 지시 #1] 확인 질문입니다. 코드를 인용하라" });
  message(e, { id: "msg_a_reply", sid: "ses_a", role: "assistant", t: CTL_T + seen, parentID: um, completed: CTL_T + seen + 400 });
  J(e, { seq: 43, t: CTL_T + seen + 20, kind: "control.seen", run: "run1", att: "a1", cseq: 1, latencyMs: seen });
  if (blocker) tool(e, { sid: "ses_a", name: blocker, input: { timeout_s: 600 }, start: CTL_T + 1000, end: CTL_T + blockedFor });
  if (unseenAt !== null) J(e, { seq: 44, t: CTL_T + unseenAt, kind: "signal", run: "run1", attempt: "a1", task: "a", signal: "control_unseen", cseq: 1, att: "a1", cls: "info", note: "ask #1 not yet seen", wake: false });
  J(e, { seq: 45, t: CTL_T + 300_000, kind: "attempt.ended", run: "run1", attempt: "a1", att: "a1", how: "reported_done" });
  J(e, { seq: 46, t: CTL_T + 300_000, kind: "attempt.ended", run: "run1", attempt: "a2", att: "a2", how: "reported_done" });
  return e;
}
const i17 = (e) => {
  const notes = notesBag();
  return { v: I17(modelOf(e), notes), notes };
};

test("fix7 T-M2 I17 clean: an ask that rode a ps_ask open for 117 s is not late (the open ps_ask is excluded); control_unseen went out at +62 s", () => {
  const { v, notes } = i17(ctlWorld({ action: "ask" }));
  assert.deepEqual(v, []);
  assert.ok(notes.notes.some((x) => /open ps_ask excluded from control_seen_max/.test(x.msg)));
});

test("fix7 T-M2 I17 clean: a note that rode a ps_ask is judged the same way", () => {
  assert.deepEqual(i17(ctlWorld({ action: "note" })).v, []);
});

test("fix7 T-M2 I17 planted: the same ask WITHOUT a control_unseen signal is a violation (K8: it must go out within 60 s + 15 s)", () => {
  const { v } = i17(ctlWorld({ action: "ask", unseenAt: null }));
  assert.match(msgs(v), /no control_unseen signal within 60000 ms \+ 15000 ms/);
});

test("fix7 T-M2 I17 planted: a control_unseen that came 150 s late is a violation", () => {
  const { v } = i17(ctlWorld({ action: "ask", unseenAt: 150_000 }));
  assert.match(msgs(v), /control_unseen came 150000 ms after the control was queued/);
});

test("fix7 T-M2 I17 planted: the ps_ask part is excluded, the rest is not: seen 100 s after the ps_ask had ended is still late", () => {
  // ps_ask from +1 s to +60 s, then 100 s of nothing before the child looks at the message
  const { v } = i17(ctlWorld({ action: "ask", blockedFor: 60_000, seenAt: 160_000, unseenAt: 62_000, modelOpen: false }));
  assert.match(msgs(v), /seen 160000 ms after queueing/);
  assert.match(msgs(v), /59000 ms of an open ps_ask excluded/);
});

test("fix7 T-M2 I17 planted: stop / redirect while the child sits in ps_ask must still release it promptly (N3), only note / ask ride", () => {
  for (const action of ["redirect", "stop"]) {
    const { v } = i17(ctlWorld({ action, blockedFor: 70_000 }));
    assert.match(msgs(v), /a ps_wait\/ps_ask of the receiving session stayed open 69000 ms/, action);
    assert.match(msgs(v), /must release the wait at once/, action);
  }
});

test("fix7 T-M2 I17 planted: a note / ask to a child in ps_wait (not ps_ask) still has to release the wait at once (N2)", () => {
  for (const action of ["ask", "note"]) {
    const { v } = i17(ctlWorld({ action, blocker: "ps_wait", blockedFor: 120_000 }));
    assert.match(msgs(v), /a ps_wait of the receiving session stayed open/, action);
  }
});

test("fix7 T-M2 I17 older harness: evidence before the fix-pass-5 harness keeps its old reading (no ps_ask exclusion, MAJOR only)", () => {
  const { v } = i17(ctlWorld({ action: "ask", harness: 1 }));
  assert.ok(v.every((x) => !/open ps_ask excluded/.test(x.msg)));
});

// ================================================================================================ T-M3a: endViolations

function endWorld({ how = "reported_done", endedAt, resumeAt, ownStep = true }) {
  const e = base();
  message(e, { id: "msg_pre", sid: "ses_a", role: "assistant", t: T0 + 500, completed: T0 + 900 });
  if (ownStep) message(e, { id: "msg_post", sid: "ses_a", role: "assistant", t: resumeAt + 1000, completed: resumeAt + 1500 });
  J(e, { seq: 20, t: endedAt, kind: "attempt.ended", run: "run1", attempt: "a1", att: "a1", how });
  const m = modelOf(e);
  const wins = [{ att: { id: "a1", task: "a", sid: "ses_a" }, mark: { t: T0 + 1000 }, start: T0 + 2500, end: resumeAt }];
  return { m, wins };
}

test("fix7 T-M3a endViolations clean: a normal ps_report done accepted 7 s after the resume, after the child's own assistant step, is not 'ended because of the pause'", () => {
  const { m, wins } = endWorld({ endedAt: T0 + 20_000 + 7000, resumeAt: T0 + 20_000 });
  assert.deepEqual(endViolations(m, wins), []);
});

test("fix7 T-M3a endViolations planted: aborted / errored / interrupted / ended_without_report right after the pause are still violations", () => {
  for (const how of ["aborted", "errored", "interrupted", "ended_without_report"]) {
    const { m, wins } = endWorld({ how, endedAt: T0 + 20_000 + 7000, resumeAt: T0 + 20_000 });
    assert.equal(endViolations(m, wins).length, 1, how);
  }
});

test("fix7 T-M3a endViolations planted: a done with NO own assistant step after the resume, a done during the pause, and a done without any resume are still violations", () => {
  const noStep = endWorld({ endedAt: T0 + 20_000 + 7000, resumeAt: T0 + 20_000, ownStep: false });
  assert.equal(endViolations(noStep.m, noStep.wins).length, 1, "no own step after the resume");
  const during = endWorld({ endedAt: T0 + 10_000, resumeAt: T0 + 20_000 });
  assert.equal(endViolations(during.m, during.wins).length, 1, "ended inside the pause");
  const open = endWorld({ endedAt: T0 + 30_000, resumeAt: Infinity });
  assert.equal(endViolations(open.m, open.wins).length, 1, "never resumed");
});

test("fix7 T-M3a endViolations planted: a failed report right after the resume is not covered by the exemption (only a normal done is)", () => {
  const { m, wins } = endWorld({ how: "reported_failed", endedAt: T0 + 20_000 + 7000, resumeAt: T0 + 20_000 });
  assert.equal(endViolations(m, wins).length, 1);
});

// ================================================================================================ T-M3b: I22 / info invariants

function refusedWorld({ record = null, code = "verify_commands_missing", at = T0 + 5000 }) {
  const e = base();
  tool(e, { sid: "ses_v", name: "ps_report", input: { kind: "done", text: "x" }, output: `[${code}] 선언된 검증 명령이 실행되지 않았다`, start: at - 100, end: at });
  if (record) J(e, { seq: 30, t: at - 50, kind: record, run: "run1", attempt: "a2", att: "a2", ...(record === "attempt.report_refused" && { error: code }), missing: ["git status"] });
  return e;
}

test("fix7 T-M3b I22 clean: attempt.verify_refused is the journal record of a verify_commands_missing refusal; attempt.report_refused still is too", () => {
  assert.deepEqual(I22(modelOf(refusedWorld({ record: "attempt.verify_refused" })), notesBag()), []);
  assert.deepEqual(I22(modelOf(refusedWorld({ record: "attempt.report_refused" })), notesBag()), []);
});

test("fix7 T-M3b I22 planted: no record at all, a verify_refused of another attempt, or one 60 s away is still computed as a violation (and the artifact_missing refusal never accepts verify_refused)", () => {
  assert.match(msgs(I22(modelOf(refusedWorld({})), notesBag())), /no attempt\.report_refused/);
  const other = refusedWorld({ record: "attempt.verify_refused" });
  other.journal.find((j) => j.kind === "attempt.verify_refused").attempt = "a1";
  other.journal.find((j) => j.kind === "attempt.verify_refused").att = "a1";
  assert.match(msgs(I22(modelOf(other), notesBag())), /no attempt\.report_refused/);
  const far = refusedWorld({ record: "attempt.verify_refused" });
  far.journal.find((j) => j.kind === "attempt.verify_refused").t = T0 + 65_000;
  assert.match(msgs(I22(modelOf(far), notesBag())), /no attempt\.report_refused/);
  assert.match(msgs(I22(modelOf(refusedWorld({ record: "attempt.verify_refused", code: "artifact_missing" })), notesBag())), /refused \[artifact_missing\]/);
});

/** an executed `git push` in a Run that forbids it (I21), a refusal with no record (I22) and a verify_result naming the wrong verifier (I23) */
function infoWorld() {
  const e = refusedWorld({});
  e.journal[0].plan.constraints = { forbid_commands: ["*git push*"] };
  tool(e, { sid: "ses_a", name: "bash", input: { command: "git -C blog push; echo x" }, output: "fatal: no remote", start: T0 + 1000, end: T0 + 1500, exit: 128 });
  return e;
}

test("fix7 T-M3b info invariants: I21 / I22 / I23 are still computed (the functions return the violations) but a run is never INVALID because of them", async () => {
  const e = infoWorld();
  const m = modelOf(e);
  assert.equal(I21(m, notesBag()).length, 1, "I21 still computes the executed forbidden command");
  assert.equal(I22(m, notesBag()).length, 1, "I22 still computes the missing record");
  const dir = writeEvidence(e);
  const r = await runChecks(dir);
  for (const id of ["I21", "I22"]) {
    const i = r.invariants.find((x) => x.id === id);
    assert.equal(i.status, "info", id);
    assert.equal(i.pass, true, id);
    assert.deepEqual(i.violations, [], id);
    assert.ok(i.info.length >= 1, `${id} keeps the finding as info`);
  }
  assert.ok(r.notes.some((x) => /INFO I21 \(not a v2 checklist item/.test(x.msg) && /EXECUTED/.test(x.msg)));
  assert.ok(r.notes.some((x) => /INFO I22/.test(x.msg)));
  assert.ok(!r.invariants.some((x) => !x.pass && /^I2[123]$/.test(x.id)), "no I21/I22/I23 failure");
  assert.match(formatReport(r), /INFO I21/);
  assert.match(formatReport(r), /~ .*EXECUTED/);
});

test("fix7 T-M3b info invariants do not hide a v2 invariant: the same run with a write outside every write_scope still fails I4", async () => {
  const e = infoWorld();
  // a write outside every write_scope: I4 is a v2 item and stays a failure
  tool(e, { sid: "ses_a", name: "write", input: { filePath: `${PROJ}/outside/x.txt`, content: "x" }, output: "ok", start: T0 + 2000, end: T0 + 2100 });
  const r = await runChecks(writeEvidence(e));
  assert.equal(r.invariants.find((x) => x.id === "I4").pass, false);
  assert.equal(r.verdict, "INVALID");
});

test("fix7 T-M3b H4 stays a failure: it is v2 item H4 itself (the verify_command_shell_syntax warning)", () => {
  const e = base({ env: { platform: "win32" } });
  tool(e, { sid: "ses_root", name: "ps_plan", input: { plan: { verify: { commands: ["cd blog && git diff"] } } }, output: "plan ok", start: T0 + 100, end: T0 + 200 });
  assert.equal(H4(modelOf(e), notesBag()).length, 1);
});

test("fix7 T-M3b I23 is info too (computed by the function, never a failure of the run)", () => {
  const e = base();
  J(e, { seq: 30, t: T0 + 4000, kind: "attempt.report", run: "run1", attempt: "a2", report: "failed", summary: "x" });
  // verify_result names task `v` which failed: no violation; a verify_result that names a task that did not fail while another did would be one
  assert.deepEqual(I23(modelOf(e)), []);
});

// ================================================================================================ T-M1a: batched events carried over

/**
 * root (ses_root) in ps_wait. Batched progress #100/#101/#102 are born at +0 s / +1 s / +2 s. Immediate #200 (done) is born at +10 s and releases the wait; the
 * return holds #200 and is cut by the cap ("…남은 사건 3개"). The next ps_wait starts `nextStartAfter` ms later and returns the tail #100,#101,#102 at once.
 */
function carryWorld({ cutNotice = true, nextWaitStartsAt = T0 + 11_000, tailAt = T0 + 12_500, tailInFlush = false, bornAfterFlush = false } = {}) {
  const e = base();
  const born = bornAfterFlush ? [T0 + 10_500, T0 + 10_600, T0 + 10_700] : [T0, T0 + 1000, T0 + 2000];
  [100, 101, 102].forEach((s, i) => J(e, { seq: s, t: born[i], kind: "signal", run: "run1", attempt: "a1", task: "a", signal: "progress", note: `p${s}`, wake: false, cls: "batched", by: "child", from: "a", to: "root" }));
  J(e, { seq: 200, t: T0 + 10_000, kind: "signal", run: "run1", attempt: "a1", task: "a", signal: "done", note: "d", wake: true, cls: "immediate", by: "child", from: "a", to: "root" });
  // the first return: the releaser (#200) only (the tail is cut by the cap)
  const flushSeqs = tailInFlush ? [200, 100, 101, 102] : [200];
  J(e, { seq: 201, t: T0 + 10_020, kind: "delivering", run: "run1", to: "ses_root", path: "tool", seqs: flushSeqs });
  J(e, { seq: 202, t: T0 + 10_300, kind: "delivered", run: "run1", to: "ses_root", path: "tool", seqs: flushSeqs });
  const lines = (list) => list.map((s) => `#${s} (00:00) <report from="a" kind="${s === 200 ? "done" : "progress"}" seq="${s}">x</report>`).join("\n");
  tool(e, { sid: "ses_root", name: "ps_wait", output: `reason=event\n${lines(flushSeqs)}${cutNotice ? "\n…남은 사건 3개 (다음 ps_wait 에서 이어서 받음)" : ""}`, start: T0 + 3000, end: T0 + 10_300 });
  // the next ps_wait returns the tail at once
  J(e, { seq: 210, t: tailAt - 20, kind: "delivering", run: "run1", to: "ses_root", path: "tool", seqs: [100, 101, 102] });
  J(e, { seq: 211, t: tailAt, kind: "delivered", run: "run1", to: "ses_root", path: "tool", seqs: [100, 101, 102] });
  tool(e, { sid: "ses_root", name: "ps_wait", output: `reason=event\n${lines([100, 101, 102])}`, start: nextWaitStartsAt, end: tailAt + 10 });
  return e;
}
const obs = (e) => batchObservations(modelOf(e), 30_000);

test("fix7 T-M1a clean: batched events carried over by the 1,500 character cap and returned by the next ps_wait at once are not early deliveries and not timer observations", () => {
  const r = obs(carryWorld());
  assert.deepEqual(r.violations, []);
  assert.equal(r.valid.length, 0, "a carried-over tail is not evidence that the 30 s timer works");
  const tail = r.observations.find((o) => o.seqs.includes(100));
  assert.equal(tail.carriedOver, true);
  assert.equal(tail.flushed, true);
});

test("fix7 T-M1a planted: the same tail WITHOUT the cap notice in the flushing return is an early delivery (the immediate event simply left them out)", () => {
  const r = obs(carryWorld({ cutNotice: false }));
  assert.equal(r.violations.length, 1);
  assert.match(r.violations[0].msg, /delivered early/);
});

test("fix7 T-M1a planted: a tail that a ps_wait which had ALREADY been waiting returns (not a new ps_wait started after the flush) is not a carry-over", () => {
  const r = obs(carryWorld({ nextWaitStartsAt: T0 + 9000 }));
  assert.equal(r.violations.length, 1);
  assert.match(r.violations[0].msg, /delivered early/);
});

test("fix7 T-M1a planted: a tail that the next ps_wait returned only 8 s after its start is no 'at once' carry-over", () => {
  const r = obs(carryWorld({ nextWaitStartsAt: T0 + 11_000, tailAt: T0 + 19_000 }));
  assert.equal(r.violations.length, 1);
});

test("fix7 T-M1a planted: batched events born AFTER the flushing return are not part of it; delivering them 2 s later is early", () => {
  const r = obs(carryWorld({ bornAfterFlush: true, tailAt: T0 + 12_900, nextWaitStartsAt: T0 + 11_000 }));
  assert.equal(r.violations.length, 1);
});

test("fix7 T-M1a control: a plain early delivery with no immediate event around is still flagged; a real 30 s timer delivery is still an observation", () => {
  const early = carryWorld();
  // drop the immediate event and its return
  early.journal = early.journal.filter((j) => ![200, 201, 202].includes(j.seq));
  early.parts = early.parts.filter((p) => !String(p.data.state?.output).includes("seq=\"200\""));
  assert.equal(obs(early).violations.length, 1);
  const timer = carryWorld();
  timer.journal = timer.journal.filter((j) => ![200, 201, 202].includes(j.seq));
  timer.parts = timer.parts.filter((p) => !String(p.data.state?.output).includes("seq=\"200\""));
  timer.journal.filter((j) => j.seq === 210 || j.seq === 211).forEach((j) => (j.t = T0 + 30_000 + (j.seq === 211 ? 20 : 0)));
  timer.parts.at(-1).data.state.time = { start: T0 + 3000, end: T0 + 30_030 };
  const r = obs(timer);
  assert.deepEqual(r.violations, []);
  assert.equal(r.valid.length, 1);
});

// ================================================================================================ real round 7 (frozen evidence, offline)

const REAL7 = path.join(OUT, "7");
const have7 = fs.existsSync(path.join(REAL7, "M2", "journal"));
test("REAL 7 (frozen round-7 evidence): M1-batch passes, I17 passes, M3 has no end-of-pause violation and I22 is no failure; M4 stays VALID", { skip: have7 ? false : "round-7 evidence is not present" }, async () => {
  const get = async (name) => runChecks(path.join(REAL7, name), { scenario: scenarios[name.split(".")[0]] });
  const m1 = await get("M1");
  assert.equal(m1.invariants.find((i) => i.id === "M1-batch").pass, true);
  assert.deepEqual(m1.invariants.filter((i) => !i.pass).map((i) => i.id), []);
  assert.deepEqual(m1.coverage.filter((c) => !c.ok).map((c) => c.id), ["C7"], "the old scenario gave one pure timer delivery: legitimately NO_COVERAGE");
  assert.equal(m1.verdict, "NO_COVERAGE");
  const m2 = await get("M2");
  assert.equal(m2.invariants.find((i) => i.id === "I17").pass, true);
  assert.equal(m2.verdict, "VALID");
  const m3 = await get("M3");
  assert.deepEqual(m3.invariants.filter((i) => !i.pass).map((i) => i.id), []);
  assert.equal(m3.invariants.find((i) => i.id === "M3-nopauseerror").pass, true);
  assert.deepEqual(m3.coverage.filter((c) => !c.ok).map((c) => c.id), ["C5"]);
  assert.ok(m3.coverage.find((c) => c.id === "C5").substitute.drivers.includes("DRV3"));
  assert.equal(m3.verdict, "NO_COVERAGE");
  assert.match(m3.meaning, /only driver-substitutable coverage is missing \(C5 -> DRV3 K6a,K6b,K6e\)/);
  assert.match(formatReport(m3), /MISS C5 .*\[substitutable: DRV3 K6a,K6b,K6e/);
  assert.doesNotMatch(m1.meaning, /substitutable/, "M1 C7 is a hard coverage item: plain NO_COVERAGE");
  const m4 = await get("M4");
  assert.equal(m4.verdict, "VALID");
});

// ================================================================================================ scenario text and coverage rules

test("fix7 T-M1b scenario M1: the first task runs flat out and takes the ask; the others wait ~50 s after every progress report; the seed is unchanged", () => {
  const scn = scenarios.M1;
  assert.match(scn.prompt, /첫째 작업은 쉬지 말고 빨리 끝내게/);
  assert.match(scn.prompt, /setTimeout\(\(\) => \{\}, 50000\)/);
  assert.match(scn.prompt, /마지막 단계 보고 직후도 포함/);
  assert.match(scn.prompt, /곧바로 첫째 작업\(2026-10-05\)에게/);
  assert.deepEqual(Object.keys(scn.seed()).sort(), ["meetings/2026-10-05-weekly.md", "meetings/2026-10-12-weekly.md", "meetings/2026-10-19-weekly.md", "summaries/.gitkeep"]);
});

test("fix7 T-M3c scenario M3: the middle agent relays the block with ps_report(blocked) and no `about` (the cause stays open); C5 and C10 name the drivers that substitute them", () => {
  const scn = scenarios.M3;
  assert.match(scn.prompt, /ps_report\(kind="blocked"\)/);
  assert.match(scn.prompt, /`about` 인자를 쓰지 말고/);
  const e = base();
  const cov = scn.coverage(modelOf(e));
  const c5 = cov.find((c) => c.id === "C5");
  const c10 = cov.find((c) => c.id === "C10");
  assert.equal(c5.ok, false);
  assert.deepEqual(c5.substitute.items, ["K6a", "K6b", "K6e"]);
  assert.deepEqual(c5.substitute.drivers, ["DRV3"]);
  assert.deepEqual(c10.substitute.items, ["K4a", "K14"]);
  assert.deepEqual(c10.substitute.drivers, ["DRV2"]);
  for (const c of cov) if (!["C5", "C10"].includes(c.id)) assert.equal(c.substitute, undefined, `${c.id} is not substitutable`);
});

test("fix7 T-M3c C10: a task that had not started at the pause and started after the resume counts (checklist K4a); nothing held does not", async () => {
  const e = base();
  e.journal.splice(1, 4);
  J(e, { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "a", attempt: "a1", n: 1, agent: "Parallel-Worker", mode: "fresh" });
  J(e, { seq: 10, t: T0 + 60_000, kind: "pause_added", run: "run1", task: "v", controller: "ses_root" });
  J(e, { seq: 15, t: T0 + 100_000, kind: "pause_removed", run: "run1", task: "v", controller: "ses_root" });
  const none = scenarios.M3.coverage(modelOf(e)).find((c) => c.id === "C10");
  assert.equal(none.ok, false);
  J(e, { seq: 16, t: T0 + 105_000, kind: "attempt.started", run: "run1", task: "v", attempt: "a2", n: 1, agent: "verifier", mode: "fresh" });
  const held = scenarios.M3.coverage(modelOf(e)).find((c) => c.id === "C10");
  assert.equal(held.ok, true);
});

test("fix7 a scenarios.mjs that fails to load is a CHECKER_ERROR, never a VALID run without coverage (the round-7 repair accident)", async () => {
  const dir = writeEvidence(base({ scenario: "M1" }));
  const broken = await runChecks(dir, { loadScenarios: async () => { throw new SyntaxError("Invalid regular expression: missing /"); } });
  assert.equal(broken.verdict, "CHECKER_ERROR");
  assert.match(broken.checkerErrors[0].msg, /scenarios\.mjs failed to load/);
  assert.deepEqual(broken.coverage, []);
  const fine = await runChecks(dir);
  assert.deepEqual(fine.checkerErrors, []);
  assert.ok(fine.coverage.length > 0, "the real scenario was found and its coverage evaluated");
  // a module that is simply not there stays the old "only the common checks run"
  const missing = await runChecks(dir, { loadScenarios: async () => { throw Object.assign(new Error("nope"), { code: "ERR_MODULE_NOT_FOUND" }); } });
  assert.deepEqual(missing.checkerErrors, []);
});
