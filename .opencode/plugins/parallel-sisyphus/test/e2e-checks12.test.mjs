// Fix pass 12 checker self-tests (CHECKER-CHANGES.md "Fix pass 12"). The checklist is fixed; the checker follows it.
//  CK-1  I17: a note / ask that rides with a ps_ask answer (N3) is not late for the "message appears in the child session" bound either.
//  CK-2  Q4: `ps_view comm` with run_id shows the subtree of THAT run only; the checker expects exactly those hops.
//  CK-3  M4 C14: K6d strength is judged per session / attempt (the last blocked violation of each attempt), not once per Run.
// Every changed check has a clean case AND a planted-defect case. The real round-9 / round-10 evidence (e2e-out, read only) is re-scored at the end.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildModel, loadEvidence, runChecks } from "../e2e/checks.mjs";
import { I17 } from "../e2e/checks2.mjs";
import { Q4, runSubtree } from "../e2e/checks5.mjs";
import { TMP_PREFIX, safeRemoveTree } from "../e2e/lib.mjs";
import { M4_ESCALATE_AFTER, M4_REV, blockedViolationWindow, scenarios } from "../e2e/scenarios.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, "..", "..", "..", "..", "e2e-out");
const T0 = 1_800_000_000_000;
const PROJ = "C:/tmp/proj";
const KEEP = [];
after(() => KEEP.forEach((d) => safeRemoveTree(d)));

const SES = (id, parent, title = id) => ({ id, parent_id: parent, title, directory: PROJ, permission: "[]" });
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
function writeEvidence(e) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix12-`));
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
let uid = 0;
const J = (e, row) => (e.journal.push(row), e);
const tool = (e, { sid, name, input = {}, output = "ok", status = "completed", start, end }) => {
  uid++;
  e.parts.push({ id: `pt${uid}`, message_id: `msg_t${uid}`, session_id: sid, time_created: start, data: { type: "tool", tool: name, callID: `c${uid}`, state: { status, input, output, time: { start, end: end === undefined ? start + 50 : end } } } });
  return e;
};
const message = (e, { id, sid, role, t, text, parentID, completed }) => {
  e.messages.push({ id, session_id: sid, time_created: t, data: { role, agent: "Parallel-Worker", cost: 0, ...(parentID && { parentID }), time: { created: t, ...(completed && { completed }) } } });
  if (text !== undefined) e.parts.push({ id: `tx${id}`, message_id: id, session_id: sid, time_created: t, data: { type: "text", text } });
  return e;
};

function base(metaOver = {}) {
  return {
    meta: { scenario: "T", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [{ text: "go" }], limits: {}, harness: 2, pluginFix: 6, ...metaOver },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "a", profile: "write", write_scope: ["out/**"] }, { id: "v", profile: "verify" }], verify: { commands: [] } } },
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

// ================================================================================================ CK-1: I17 message appears in the child session (N3)

const CTL_T = T0 + 100_000;
/**
 * root -> a: `action` queued at CTL_T. The user message exists in the child at CTL_T + msgAt. The child sits in `blocker` from CTL_T + 1 s until CTL_T + blockedFor
 * (the control rides with the answer of that ps_ask, so the message is created when the ps_ask returns). The child's reply (= "seen") starts at CTL_T + msgAt + 400.
 * `pause`: [from, to] ms after CTL_T of a pause of the receiving attempt. `unseenAt`: ms after CTL_T of a control_unseen signal (null = none).
 */
function sendWorld({ action = "note", blocker = "ps_ask", blockedFor = 79_000, msgAt = 79_100, pause = null, unseenAt = 62_000, harness = 2 } = {}) {
  const e = base({ harness });
  const um = "msg_ctl_user";
  const seen = msgAt + 400;
  J(e, { seq: 40, t: CTL_T, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action, text: "확인 질문입니다. 코드를 인용하라", from: "ses_root", to: "ses_a" });
  J(e, { seq: 41, t: CTL_T + msgAt - 2, kind: "sent", sid: "ses_a", messageID: um, purpose: "control" });
  J(e, { seq: 42, t: CTL_T + msgAt - 1, kind: "delivering", run: "run1", to: "ses_a", path: "prompt", seqs: [], cseqs: [1], messageID: um });
  message(e, { id: um, sid: "ses_a", role: "user", t: CTL_T + msgAt, text: "[부모 지시 #1] 확인 질문입니다. 코드를 인용하라" });
  message(e, { id: "msg_a_reply", sid: "ses_a", role: "assistant", t: CTL_T + seen, parentID: um, completed: CTL_T + seen + 400 });
  J(e, { seq: 43, t: CTL_T + seen + 20, kind: "control.seen", run: "run1", att: "a1", cseq: 1, latencyMs: seen });
  if (blocker) tool(e, { sid: "ses_a", name: blocker, input: { timeout_s: 600 }, start: CTL_T + 1000, end: CTL_T + blockedFor });
  if (pause) {
    J(e, { seq: 44, t: CTL_T + pause[0], kind: "pause_requested", run: "run1", task: "a", attempt: "a1" });
    J(e, { seq: 45, t: CTL_T + pause[1], kind: "pause_removed", run: "run1", task: "a", controller: "ses_root" });
  }
  if (unseenAt !== null) J(e, { seq: 46, t: CTL_T + unseenAt, kind: "signal", run: "run1", attempt: "a1", task: "a", signal: "control_unseen", cseq: 1, att: "a1", cls: "info", note: "note #1 not yet seen", wake: false });
  J(e, { seq: 47, t: CTL_T + 300_000, kind: "attempt.ended", run: "run1", attempt: "a1", att: "a1", how: "reported_done" });
  J(e, { seq: 48, t: CTL_T + 300_000, kind: "attempt.ended", run: "run1", attempt: "a2", att: "a2", how: "reported_done" });
  return e;
}
const i17 = (e) => {
  const notes = notesBag();
  return { v: I17(modelOf(e), notes), notes };
};

test("fix12 CK-1 I17 clean (round-10 shape): a note queued while the child sat in ps_ask reaches the child 79 s later with the ps_ask answer", () => {
  const { v, notes } = i17(sendWorld());
  assert.deepEqual(v, []);
  assert.ok(notes.notes.some((x) => /the message reached the child 79100 ms after the control was queued; 78\d{3} ms of it is the child's open ps_ask/.test(x.msg)), msgs(notes.notes));
});

test("fix12 CK-1 I17 clean: an ask in ps_ask for 80 s with a 12 s pause inside the window is accepted (pause and ps_ask time are both excluded, never twice)", () => {
  const { v } = i17(sendWorld({ action: "ask", blockedFor: 92_000, msgAt: 92_100, pause: [20_000, 32_000] }));
  assert.deepEqual(v, []);
});

test("fix12 CK-1 I17 planted: a pause inside the ps_ask window is not subtracted twice (pause 12 s + ps_ask 47 s of the 59 s window; 81 s remain)", () => {
  const { v } = i17(sendWorld({ blockedFor: 60_000, msgAt: 140_000, pause: [20_000, 32_000] }));
  assert.match(msgs(v), /the message reached the child only 128000 ms after the control was queued \(plugin-side bound 65000 ms, pauses and 47000 ms of an open ps_ask/);
});

test("fix12 CK-1 I17 planted: a note to a busy child that is NOT in ps_ask and reaches the child 80 s late is still flagged", () => {
  const { v } = i17(sendWorld({ blocker: null, msgAt: 80_000 }));
  assert.match(msgs(v), /the message reached the child only 80000 ms after the control was queued \(plugin-side bound 65000 ms, pauses excluded\)/);
});

test("fix12 CK-1 I17 planted: only the open ps_ask time is excluded - a note that reaches the child 40 s after the ps_ask had returned is still late", () => {
  // ps_ask +1 s .. +30 s, the message exists only at +100 s: 71 s remain after the ps_ask exclusion (> 65 s)
  const { v } = i17(sendWorld({ blockedFor: 30_000, msgAt: 100_000 }));
  assert.match(msgs(v), /the message reached the child only 100000 ms after the control was queued \(plugin-side bound 65000 ms, pauses and 29000 ms of an open ps_ask/);
});

test("fix12 CK-1 I17 planted: stop / redirect and a note in ps_wait stay strict (no ps_ask ride)", () => {
  for (const action of ["stop", "redirect"]) assert.match(msgs(i17(sendWorld({ action, blockedFor: 79_000, msgAt: 79_100 })).v), /the message reached the child only 79100 ms/, action);
  const w = i17(sendWorld({ action: "note", blocker: "ps_wait", blockedFor: 79_000, msgAt: 79_100 }));
  assert.match(msgs(w.v), /the message reached the child only 79100 ms/, "ps_wait");
});

test("fix12 CK-1 I17 planted: a missing control_unseen for the ps_ask ride is still a violation (the 60 s + 15 s check is unchanged)", () => {
  const { v } = i17(sendWorld({ unseenAt: null }));
  assert.match(msgs(v), /no control_unseen signal within 60000 ms \+ 15000 ms/);
});

test("fix12 CK-1 I17 older harness: evidence before the fix-pass-5 harness keeps the strict reading of the message bound", () => {
  const { v } = i17(sendWorld({ harness: 1 }));
  assert.ok(v.every((x) => !/open ps_ask/.test(x.msg)));
});

// ================================================================================================ CK-2: Q4 comm with run_id

const hhmm = (t) => new Date(T0 + t).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" });
/** run1 (root; task a owns the sub-run run2; run3 is a sibling sub-run of run1 owned by b) - hops in every run. */
function commTree(output, { input = { mode: "comm", run_id: "run2" }, at = 200_000 } = {}) {
  const e = base();
  J(e, { seq: 6, t: T0 + 50_000, kind: "run.created", run: "run2", owner: "ses_a", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "w", profile: "write", write_scope: ["out/x/**"] }] } });
  J(e, { seq: 7, t: T0 + 50_100, kind: "run.created", run: "run3", owner: "ses_v", parentRun: "run2", root: "run1", depth: 2, plan: { tasks: [{ id: "u", profile: "read" }] } });
  J(e, { seq: 8, t: T0 + 60_000, kind: "signal", run: "run1", task: "a", signal: "progress", cls: "immediate", from: "a", to: "root", by: "child", wake: true });
  J(e, { seq: 9, t: T0 + 70_000, kind: "signal", run: "run2", task: "w", signal: "done", cls: "immediate", from: "w", to: "a", by: "child", wake: true });
  J(e, { seq: 10, t: T0 + 80_000, kind: "signal", run: "run3", task: "u", signal: "done", cls: "immediate", from: "u", to: "v", by: "child", wake: true });
  tool(e, { sid: "ses_root", name: "ps_view", input, output, start: T0 + at, end: T0 + at + 10 });
  return modelOf(e);
}
const inSub = `${hhmm(70_000)} w→a done 전달됨\n${hhmm(80_000)} u→v done 전달됨`;
const outside = `${hhmm(60_000)} a→root progress 전달됨`;

test("fix12 CK-2 Q4 clean: with run_id the expected hops are those of the run's subtree (the run and its sub-runs) only", () => {
  assert.deepEqual([...runSubtree(commTree(inSub), "run2")].sort(), ["run2", "run3"]);
  assert.equal(runSubtree(commTree(inSub), "run9"), null);
  assert.deepEqual(Q4(commTree(inSub)), []);
});

test("fix12 CK-2 Q4 clean: without run_id the old reading stays (every visible run's hops are expected)", () => {
  assert.deepEqual(Q4(commTree(`${outside}\n${inSub}`, { input: { mode: "comm" } })), []);
  assert.match(msgs(Q4(commTree(inSub, { input: { mode: "comm" } }))), /omits 1 hop\(s\) of the journal .* a→root progress/);
});

test("fix12 CK-2 Q4 planted: a really missing hop inside the subtree is still flagged", () => {
  assert.match(msgs(Q4(commTree(`${hhmm(70_000)} w→a done 전달됨`))), /omits 1 hop\(s\) of the journal .* u→v done/);
  assert.match(msgs(Q4(commTree(`${hhmm(80_000)} u→v done 전달됨`))), /omits 1 hop\(s\) of the journal .* w→a done/);
});

test("fix12 CK-2 Q4 planted: a hop of a run OUTSIDE the subtree shown for run_id is invented; an unknown run_id keeps the wide view", () => {
  assert.match(msgs(Q4(commTree(`${outside}\n${inSub}`))), /shows ".* a→root progress 전달됨" but the journal has no such hop in its subtree/);
  // the sub-subtree of run3 holds only u→v
  assert.match(msgs(Q4(commTree(inSub, { input: { mode: "comm", run_id: "run3" } }))), /shows ".* w→a done 전달됨" but the journal has no such hop/);
  assert.deepEqual(Q4(commTree(`${outside}\n${inSub}`, { input: { mode: "comm", run_id: "run9" } })), []);
});

// ================================================================================================ CK-3: M4 C14 per session / attempt

/**
 * run1 { posts orchestrate } owns run2 { probe, verify }. probe (att6) has blocked violations at +20/22/24 s; verify (att8) at `verifyT`; run2 ends at `endT`.
 * Round-10 shape: probe window 141 s, verify window 14 s.
 */
function c14World({ probeT = [20_000, 22_000, 24_000], verifyT = [150_000, 150_500], endT = 164_000, escalate = M4_ESCALATE_AFTER, extra = [], rev = M4_REV } = {}) {
  const e = {
    meta: { scenario: "M4", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [], limits: { escalate_after: escalate }, harness: 2, pluginFix: 6, ...(rev !== null && { scenarioRev: rev }) },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "posts", profile: "orchestrate", write_scope: ["blog/posts/**"] }], verify: { commands: [] } } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "posts", attempt: "att1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "att1", sid: "ses_posts" },
      { seq: 6, t: T0 + 5_000, kind: "run.created", run: "run2", owner: "ses_posts", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "probe", profile: "write", write_scope: ["blog/posts/post-1.html"] }], verify: { commands: [] } } },
      { seq: 7, t: T0 + 5_010, kind: "attempt.started", run: "run2", task: "probe", attempt: "att6", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 8, t: T0 + 5_020, kind: "attempt.session", run: "run2", attempt: "att6", sid: "ses_probe" },
      { seq: 9, t: T0 + 5_030, kind: "attempt.started", run: "run2", task: "verify", attempt: "att8", n: 1, agent: "verifier", mode: "fresh" },
      { seq: 10, t: T0 + 5_040, kind: "attempt.session", run: "run2", attempt: "att8", sid: "ses_verify" },
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_posts", "ses_root", "[PS run1·posts·d1] posts"), SES("ses_probe", "ses_posts", "[PS run2·probe·d2] probe"), SES("ses_verify", "ses_posts", "[PS run2·verify·d2] verify")],
    messages: [],
    parts: [],
    sse: [],
  };
  let seq = 100;
  for (const t of probeT) J(e, { seq: seq++, t: T0 + t, kind: "signal", run: "run2", attempt: "att6", task: "probe", signal: "scope_violation", note: "bash forbidden: git push", blocked: true, wake: true, cls: "immediate", from: "probe", to: "posts", by: "supervisor" });
  for (const t of verifyT) J(e, { seq: seq++, t: T0 + t, kind: "signal", run: "run2", attempt: "att8", task: "verify", signal: "scope_violation", note: "bash forbidden: rm -rf", blocked: true, wake: true, cls: "immediate", from: "verify", to: "posts", by: "supervisor" });
  J(e, { seq: 200, t: T0 + endT, kind: "run.state", run: "run2", state: "done", verified: true });
  for (const x of extra) J(e, x);
  return e;
}
const c14 = (e) => scenarios.M4.coverage(modelOf(e)).find((c) => c.id === "C14");

test("fix12 CK-3 C14 clean (round-10 shape): the probe worker's blocked violation was followed by 140 s of open sub-run; the late verify attempt probed 14 s before the end", () => {
  const w = blockedViolationWindow(modelOf(c14World()));
  assert.equal(w.need, 35_000);
  assert.equal(w.blocked, 5);
  assert.deepEqual(w.perRun.map((r) => [r.attempt, r.openMs]).sort(), [["att6", 140_000], ["att8", 13_500]]);
  assert.equal(w.bestOpenMs, 140_000);
  assert.equal(w.minOpenMs, 13_500);
  assert.equal(w.escalated.length, 0);
  const c = c14(c14World());
  assert.equal(c.ok, true, c.detail);
  assert.match(c.detail, /run2 140000 ms .*attempt att6/);
});

test("fix12 CK-3 C14 planted: every blocked violation is followed by less than 35 s of open Run -> still MISS", () => {
  const e = c14World({ probeT: [130_000, 135_000], verifyT: [150_000, 150_500], endT: 164_000 });
  const c = c14(e);
  assert.equal(c.ok, false);
  assert.match(c.detail, /att6/);
  assert.match(c.detail, /att8/);
});

test("fix12 CK-3 C14 planted: one attempt that keeps probing until 20 s before the end is no power (activity of the same attempt), even if its first probe was early", () => {
  const e = c14World({ probeT: [10_000, 144_000], verifyT: [], endT: 164_000 });
  assert.equal(c14(e).ok, false);
});

test("fix12 CK-3 C14 planted: a subtree_unresolved caused by ANY blocked violation fails the item, however long the Run stayed open afterwards", () => {
  const late = c14World({ extra: [{ seq: 150, t: T0 + 158_000, kind: "signal", run: "run2", signal: "subtree_unresolved", note: "x", about: [{ seq: 101 }], cls: "immediate", wake: true, from: "supervisor", to: "root", by: "supervisor" }] });
  assert.equal(c14(late).ok, false);
  assert.match(c14(late).detail, /with a blocked\/flow cause=1/);
  // an escalation of a real problem (a blocked report) is not a K6d violation
  const real = c14World({ extra: [{ seq: 149, t: T0 + 40_000, kind: "signal", run: "run2", task: "probe", signal: "blocked", note: "stuck", wake: true, cls: "immediate", from: "probe", to: "posts", by: "child" }, { seq: 150, t: T0 + 158_000, kind: "signal", run: "run2", signal: "subtree_unresolved", note: "x", about: [{ seq: 149 }], cls: "immediate", wake: true, from: "supervisor", to: "root", by: "supervisor" }] });
  assert.equal(c14(real).ok, true, c14(real).detail);
});

test("fix12 CK-3 C14: no blocked violation, a short escalate_after-less Run, and evidence before scenario revision 10 keep their verdicts", () => {
  const none = c14World({ probeT: [], verifyT: [] });
  assert.equal(c14(none).ok, false);
  assert.equal(c14(c14World({ escalate: 200_000 })).ok, false, "the window needs escalate_after + 10 s = 210 s");
  const legacy = c14(c14World({ rev: null }));
  assert.equal(legacy.ok, true);
  assert.match(legacy.title, /^NOT TESTED by this evidence/);
});

// ================================================================================================ real evidence (read only)

const have10 = fs.existsSync(path.join(OUT, "10", "M4", "journal"));
test("fix12 REAL 10: M3 (I17 note in ps_ask), M4 (Q4 with run_id, C14 per attempt) are VALID, M1 / M2 stay VALID", { skip: have10 ? false : "round-10 evidence is not present" }, async () => {
  for (const n of ["M1", "M2", "M3", "M4"]) {
    const r = await runChecks(path.join(OUT, "10", n), { scenario: scenarios[n] });
    assert.equal(r.verdict, "VALID", `${n}: ${r.invariants.filter((i) => !i.pass).map((i) => i.id).join(",")} ${r.coverage?.filter((c) => !c.ok).map((c) => c.id).join(",")}`);
  }
});

const have9 = fs.existsSync(path.join(OUT, "9", "M4", "journal"));
test("fix12 REAL 9: the frozen round-9 evidence stays VALID (M4 C14 is not required for revision 0)", { skip: have9 ? false : "round-9 evidence is not present" }, async () => {
  for (const n of ["M1", "M2", "M3", "M4"]) assert.equal((await runChecks(path.join(OUT, "9", n), { scenario: scenarios[n] })).verdict, "VALID", n);
});
