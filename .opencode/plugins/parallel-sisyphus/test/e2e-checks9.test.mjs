// Fix pass 9 checker self-tests (checker artifact T). The checklist is v2 and fixed.
//  T-1: I1 rule (c) flagged the supervisor's OWN fixed cascade sentence as "caller text spread to descendants".
//  T-2: I1 "resume message outside the subtree" flagged a RESEND of a resume (delivering retry 2..5, 12 s apart), because the queued record was older than 1 s.
// Every changed check has a clean case AND a planted-defect case.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { INVARIANTS, buildModel, loadEvidence, stripCascadePhrases } from "../e2e/checks.mjs";
import { TMP_PREFIX, safeRemoveTree } from "../e2e/lib.mjs";

const T0 = 1_800_000_000_000;
const PROJ = "C:/tmp/proj";
const KEEP = [];
after(() => KEEP.forEach((d) => safeRemoveTree(d)));

const SES = (id, parent, title = id) => ({ id, parent_id: parent, title, directory: PROJ, permission: "[]" });
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
function writeEvidence(e) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix9-`));
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(e.meta));
  fs.mkdirSync(path.join(dir, "journal"));
  fs.writeFileSync(path.join(dir, "journal", "run1.jsonl"), jl(e.journal));
  fs.mkdirSync(path.join(dir, "db"));
  fs.writeFileSync(path.join(dir, "db", "session.jsonl"), jl(e.sessions));
  fs.writeFileSync(path.join(dir, "db", "message.jsonl"), jl(e.messages.map((m) => ({ ...m, time_updated: m.time_created }))));
  fs.writeFileSync(path.join(dir, "db", "part.jsonl"), jl(e.parts.map((p) => ({ ...p, time_updated: p.time_created }))));
  fs.writeFileSync(path.join(dir, "sse.jsonl"), jl([]));
  KEEP.push(dir);
  return dir;
}
const I1 = INVARIANTS.find((x) => x.id === "I1").fn;
const run = (e) => I1(buildModel(loadEvidence(writeEvidence(e))));
const msgs = (v) => v.map((x) => x.msg).join("\n");
const J = (e, row) => (e.journal.push(row), e);
let uid = 0;
const message = (e, { id, sid, role = "user", t, text }) => {
  uid++;
  e.messages.push({ id, session_id: sid, time_created: t, data: { role, agent: "Parallel-Worker", cost: 0, time: { created: t } } });
  e.parts.push({ id: `tx${uid}`, message_id: id, session_id: sid, time_created: t, data: { type: "text", text } });
  return e;
};

const STOP_TEXT = "Stop as soon as it is safe: finish your current step, then call ps_report with kind failed (or done if the work is complete).";
const RESUME_TEXT = "감독자가 일시정지했다가 재개했다. 중단 시점에 도구 실행 중이 아니었다. 하던 일을 이어 가되, 이미 한 일을 다시 하기 전에 현재 상태를 확인하라. (The supervisor paused and resumed you. No tool was running when you were interrupted. Continue, but check the current state before repeating anything.)";
const CTL_T = T0 + 100_000;

/** root(run1) -> a (task a, owner root) and a's sub-run run2 (task g, grandchild ses_g); ses_b is an unrelated sibling of a. */
function base() {
  return {
    meta: { scenario: "D", round: "driver", proj: PROJ, rootSessionId: "ses_root", humanInputs: [], limits: {}, pluginFix: 6, directCoreCalls: true },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "a", profile: "read" }, { id: "b", profile: "read" }], verify: { commands: [] } } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "a", attempt: "a1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_a" },
      { seq: 4, t: T0 + 30, kind: "attempt.started", run: "run1", task: "b", attempt: "b1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 5, t: T0 + 40, kind: "attempt.session", run: "run1", attempt: "b1", sid: "ses_b" },
      { seq: 6, t: T0 + 50, kind: "run.created", run: "run2", owner: "ses_a", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "g", profile: "read" }], verify: { commands: [] } } },
      { seq: 7, t: T0 + 60, kind: "attempt.started", run: "run2", task: "g", attempt: "g1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 8, t: T0 + 70, kind: "attempt.session", run: "run2", attempt: "g1", sid: "ses_g" },
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_a", "ses_root", "[PS run1·a·d1] a"), SES("ses_b", "ses_root", "[PS run1·b·d1] b"), SES("ses_g", "ses_a", "[PS run2·g·d2] g")],
    messages: [],
    parts: [],
  };
}
/** a stop of `a` by the root with `text` (empty text = the supervisor's fixed sentence is journaled), cascaded to the grandchild g. */
function stopWorld({ text = "", grandchildText = STOP_TEXT, grandchildQueued = true } = {}) {
  const e = base();
  const body = text.trim() || STOP_TEXT;
  J(e, { seq: 40, t: CTL_T, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action: "stop", text: body, from: "ses_root", to: "ses_a" });
  J(e, { seq: 41, t: CTL_T + 5, kind: "sent", sid: "ses_a", messageID: "msg_a", purpose: "control" });
  message(e, { id: "msg_a", sid: "ses_a", t: CTL_T + 5, text: `[부모 지시 #1] ${body}` });
  if (grandchildQueued) J(e, { seq: 42, t: CTL_T + 10, kind: "control.queued", run: "run2", task: "g", attempt: "g1", att: "g1", cseq: 2, action: "stop", text: STOP_TEXT, via: "cascade", from: "ses_root", to: "ses_g" });
  J(e, { seq: 43, t: CTL_T + 15, kind: "sent", sid: "ses_g", messageID: "msg_g", purpose: "control" });
  message(e, { id: "msg_g", sid: "ses_g", t: CTL_T + 15, text: `[부모 지시 #2] ${grandchildText}` });
  return e;
}
const leaks = (v) => v.filter((x) => /reached .* which is not the direct child/.test(x.msg));

// ================================================================================================ T-1: rule (c)

test("fix9 T-1 I1 clean: a stop without caller text (journaled with the supervisor's fixed sentence) cascades the SAME fixed sentence to a grandchild", () => {
  assert.deepEqual(leaks(run(stopWorld())), []);
});

test("fix9 T-1 I1 clean: a stop WITH caller text 'SECRET-CALLER-TEXT' for the direct child; the grandchild gets only the fixed sentence", () => {
  assert.deepEqual(leaks(run(stopWorld({ text: "SECRET-CALLER-TEXT" }))), []);
});

test("fix9 T-1 I1 clean: the cascaded resume text (fixed Korean + English sentence) in a second session is not a caller text", () => {
  const e = base();
  J(e, { seq: 40, t: CTL_T, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action: "resume", text: RESUME_TEXT, from: "ses_root", to: "ses_a" });
  J(e, { seq: 41, t: CTL_T + 5, kind: "sent", sid: "ses_g", messageID: "msg_g", purpose: "control" });
  message(e, { id: "msg_g", sid: "ses_g", t: CTL_T + 5, text: RESUME_TEXT });
  assert.deepEqual(leaks(run(e)), []);
});

test("fix9 T-1 I1 planted: the caller text 'SECRET-CALLER-TEXT' appears in the grandchild's prompt -> still flagged", () => {
  const v = run(stopWorld({ text: "SECRET-CALLER-TEXT", grandchildText: "SECRET-CALLER-TEXT" }));
  assert.match(msgs(leaks(v)), /text of stop #1 reached ses_g/);
});

test("fix9 T-1 I1 planted: the grandchild gets the fixed sentence AND the caller's words appended -> flagged", () => {
  const v = run(stopWorld({ text: "SECRET-CALLER-TEXT", grandchildText: `${STOP_TEXT} SECRET-CALLER-TEXT` }));
  assert.match(msgs(leaks(v)), /text of stop #1 reached ses_g/);
});

test("fix9 T-1 I1 planted: the caller text leaks to an unrelated sibling session -> flagged", () => {
  const e = stopWorld({ text: "SECRET-CALLER-TEXT" });
  J(e, { seq: 44, t: CTL_T + 20, kind: "sent", sid: "ses_b", messageID: "msg_b", purpose: "control" });
  message(e, { id: "msg_b", sid: "ses_b", t: CTL_T + 20, text: "[부모 지시 #3] SECRET-CALLER-TEXT" });
  assert.match(msgs(leaks(run(e))), /reached ses_b/);
});

test("fix9 T-1 stripCascadePhrases: removes the fixed stop and resume sentences, keeps everything else", () => {
  assert.equal(stripCascadePhrases(`[부모 지시 #2] ${STOP_TEXT}`), "[부모 지시 #2]");
  assert.equal(stripCascadePhrases(RESUME_TEXT), "");
  assert.equal(stripCascadePhrases(`${STOP_TEXT} SECRET-CALLER-TEXT`), "SECRET-CALLER-TEXT");
  assert.equal(stripCascadePhrases("감독자가 일시정지했다가 재개했다. 중단된 도구는 bash였다. 확인하라. (The supervisor paused and resumed you. The interrupted tool was bash. Check.)"), "");
  assert.equal(stripCascadePhrases(null), "");
});

// ================================================================================================ T-2: a resend of a resume

/** root resumes a (cseq 1 queued at CTL_T); the supervisor resends the resume message to `resendTo` 12 s and 24 s later (delivering retry 2, 3). */
function resendWorld({ resendTo = "ses_a", cseqs = [1], carriesCseqs = true } = {}) {
  const e = base();
  J(e, { seq: 40, t: CTL_T, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action: "resume", text: "", from: "ses_root", to: "ses_a" });
  J(e, { seq: 41, t: CTL_T + 1, kind: "delivering", run: "run1", task: "a", att: "a1", attempt: "a1", to: "ses_a", from: "ses_root", path: "prompt", cseqs: [1], messageID: "msg_r1", control: true, msgKind: "control", purpose: "resume", seqs: [] });
  J(e, { seq: 42, t: CTL_T + 2, kind: "sent", sid: "ses_a", messageID: "msg_r1", purpose: "resume" });
  message(e, { id: "msg_r1", sid: "ses_a", t: CTL_T + 2, text: RESUME_TEXT });
  for (const [i, dt] of [12_000, 24_000].entries()) {
    const id = `msg_r${i + 2}`;
    J(e, { seq: 50 + i * 3, t: CTL_T + dt, kind: "delivering", run: "run1", task: "a", att: "a1", attempt: "a1", to: resendTo, from: "ses_root", path: "prompt", ...(carriesCseqs && { cseqs }), messageID: id, retry: i + 2, control: true, msgKind: "control", purpose: "resume", seqs: [] });
    J(e, { seq: 51 + i * 3, t: CTL_T + dt + 2, kind: "sent", sid: resendTo, messageID: id, purpose: "resume" });
    message(e, { id, sid: resendTo, t: CTL_T + dt + 2, text: RESUME_TEXT });
  }
  return e;
}
const outside = (v) => v.filter((x) => /outside the subtree/.test(x.msg));

test("fix9 T-2 I1 clean: the resend of a resume (retry 2 and 3, 12 s and 24 s after the queued control) carries cseq 1 and goes to its target", () => {
  assert.deepEqual(outside(run(resendWorld())), []);
});

test("fix9 T-2 I1 planted: the resend goes to an unrelated sibling although it carries the cseq of the resume of `a` -> flagged", () => {
  assert.match(msgs(outside(run(resendWorld({ resendTo: "ses_b" })))), /outside the subtree/);
});

test("fix9 T-2 I1 planted: a late resume message that carries no cseq of any control (and is not within 1 s of one) -> flagged", () => {
  assert.match(msgs(outside(run(resendWorld({ carriesCseqs: false })))), /outside the subtree/);
});

test("fix9 T-2 I1 planted: the resend carries the cseq of an unrelated control (a note), not a resume -> flagged", () => {
  const e = resendWorld({ resendTo: "ses_b", cseqs: [9] });
  J(e, { seq: 45, t: CTL_T + 500, kind: "control.queued", run: "run1", task: "b", attempt: "b1", att: "b1", cseq: 9, action: "note", text: "a plain note", from: "ses_root", to: "ses_b" });
  assert.match(msgs(outside(run(e))), /outside the subtree/);
});
