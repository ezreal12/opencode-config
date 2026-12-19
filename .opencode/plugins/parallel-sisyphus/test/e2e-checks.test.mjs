import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildModel, loadEvidence, runChecks } from "../e2e/checks.mjs";
import { batchObservations, forbidReplay, ruleVerdict, stripOmoPrefix, writeTargets, bashWriteKind } from "../e2e/checks2.mjs";
import { scenarios } from "../e2e/scenarios.mjs";
import { safeRemoveTree, TMP_PREFIX } from "../e2e/lib.mjs";

// The checker works on a recorded evidence directory. These tests write small synthetic evidence (the same file
// layout the harness writes) and look at the verdict: a clean run is VALID, one planted defect per invariant is INVALID.

const T0 = 1_800_000_000_000;
const ID = (n) => `msg_${n.toString(16).padStart(12, "0")}AbCdEfGhIjKlMn`; // strict shape: msg_ + 12 hex + 14 base62
const PROJ = "C:/tmp/proj";

function evidence(mutate = () => {}) {
  const e = {
    meta: { scenario: "T", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [{ text: "병렬로 처리해줘" }], limits: {} },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "w1", profile: "write", write_scope: ["out/**"] }, { id: "r1", profile: "read" }] } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "w1", attempt: "a1", n: 1, agent: "Parallel-Worker" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_w1" },
      { seq: 4, t: T0 + 30, kind: "attempt.started", run: "run1", task: "r1", attempt: "a2", n: 1, agent: "explore" },
      { seq: 5, t: T0 + 40, kind: "attempt.session", run: "run1", attempt: "a2", sid: "ses_r1" },
      { seq: 6, t: T0 + 100, kind: "delivering", run: "run1", to: "ses_w1", path: "prompt", seqs: [], messageID: ID(1) },
      { seq: 61, t: T0 + 110, kind: "attempt.prompted", run: "run1", attempt: "a2", messageID: ID(2) },
      { seq: 7, t: T0 + 20_000, kind: "attempt.cost", run: "run1", attempt: "a1", cost: 0.02 },
      { seq: 8, t: T0 + 20_000, kind: "attempt.cost", run: "run1", attempt: "a2", cost: 0.01 },
      { seq: 9, t: T0 + 21_000, kind: "signal", run: "run1", attempt: "a1", task: "w1", signal: "done", wake: true, cls: "immediate" },
      { seq: 10, t: T0 + 21_100, kind: "delivering", run: "run1", to: "ses_root", path: "tool", seqs: [9] },
      { seq: 11, t: T0 + 21_200, kind: "delivered", run: "run1", to: "ses_root", path: "tool", seqs: [9] },
      { seq: 12, t: T0 + 21_300, kind: "attempt.ended", run: "run1", attempt: "a1", how: "done" },
      { seq: 13, t: T0 + 21_300, kind: "attempt.ended", run: "run1", attempt: "a2", how: "done" },
      { seq: 14, t: T0 + 21_400, kind: "run.state", run: "run1", state: "done" },
    ],
    sessions: [
      { id: "ses_root", parent_id: null, title: "root", directory: PROJ, permission: "[]" },
      { id: "ses_w1", parent_id: "ses_root", title: "[PS run1·w1·d1] 쓰기", directory: PROJ, permission: "[]" },
      { id: "ses_r1", parent_id: "ses_root", title: "[PS run1·r1·d1] 읽기", directory: PROJ, permission: "[]" },
    ],
    messages: [
      { id: "msg_root_u", session_id: "ses_root", time_created: T0 - 1000, data: { role: "user", agent: "Parallel-Sisyphus" } },
      { id: "msg_root_a", session_id: "ses_root", time_created: T0 + 1, data: { role: "assistant", agent: "Parallel-Sisyphus", cost: 0.03 } },
      { id: ID(1), session_id: "ses_w1", time_created: T0 + 150, data: { role: "user", agent: "Parallel-Worker" } },
      { id: "msg_w1_a", session_id: "ses_w1", time_created: T0 + 200, data: { role: "assistant", agent: "Parallel-Worker", cost: 0.02 } },
      { id: ID(2), session_id: "ses_r1", time_created: T0 + 160, data: { role: "user", agent: "explore" } },
      { id: "msg_r1_a", session_id: "ses_r1", time_created: T0 + 210, data: { role: "assistant", agent: "explore", cost: 0.01 } },
    ],
    parts: [
      { id: "p1", message_id: "msg_root_u", session_id: "ses_root", time_created: T0 - 1000, data: { type: "text", text: "병렬로 처리해줘" } },
      { id: "p2", message_id: ID(1), session_id: "ses_w1", time_created: T0 + 150, data: { type: "text", text: "[PS#1] 작업 시작" } },
      { id: "p3", message_id: ID(2), session_id: "ses_r1", time_created: T0 + 160, data: { type: "text", text: "[PS#2] 작업 시작" } },
      { id: "p4", message_id: "msg_root_a", session_id: "ses_root", time_created: T0 + 5, data: { type: "tool", tool: "ps_wait", callID: "c1", state: { status: "completed", input: {}, output: "reason=event\n#9 done w1", time: { start: T0 + 5, end: T0 + 21_200 } } } },
      { id: "p5", message_id: "msg_w1_a", session_id: "ses_w1", time_created: T0 + 300, data: { type: "tool", tool: "write", callID: "c2", state: { status: "completed", input: { filePath: `${PROJ}/out/a.txt` }, output: "ok", time: { start: T0 + 300, end: T0 + 310 } } } },
    ],
    sse: [],
    files: {},
  };
  mutate(e);
  return e;
}

function write(e) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}checktest-`));
  const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(e.meta));
  fs.mkdirSync(path.join(dir, "journal"));
  fs.writeFileSync(path.join(dir, "journal", "run1.jsonl"), jl(e.journal));
  fs.mkdirSync(path.join(dir, "db"));
  fs.writeFileSync(path.join(dir, "db", "session.jsonl"), jl(e.sessions));
  fs.writeFileSync(path.join(dir, "db", "message.jsonl"), jl(e.messages.map((m) => ({ ...m, time_updated: m.time_created }))));
  fs.writeFileSync(path.join(dir, "db", "part.jsonl"), jl(e.parts.map((p) => ({ ...p, time_updated: p.time_created }))));
  fs.writeFileSync(path.join(dir, "sse.jsonl"), jl(e.sse));
  for (const [rel, content] of Object.entries(e.project ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, "project", rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, "project", rel), content, "utf8");
  }
  if (e.omoLog) fs.writeFileSync(path.join(dir, "omo-log-excerpt.txt"), e.omoLog, "utf8");
  if (e.pluginLog) fs.writeFileSync(path.join(dir, "plugin.log"), e.pluginLog, "utf8");
  if (e.serverErr) fs.writeFileSync(path.join(dir, "server.err.txt"), e.serverErr, "utf8");
  return dir;
}

async function check(mutate, { scenario = { coverage: () => [] } } = {}) {
  const dir = write(evidence(mutate));
  try {
    return await runChecks(dir, { scenario });
  } finally {
    safeRemoveTree(dir);
  }
}
/** Builds the checker model of a synthetic evidence (for tests that call scenario functions or helpers directly). */
const KEEP = [];
after(() => KEEP.forEach((d) => safeRemoveTree(d)));
function modelOf(mutate, { seed } = {}) {
  const dir = write(evidence(mutate));
  KEEP.push(dir); // the model reads project files lazily: the dir lives until the end of the file
  return buildModel(loadEvidence(dir), { seed });
}
const failed = (r) => r.invariants.filter((i) => !i.pass).map((i) => i.id);

test("a clean recorded run has no violation and a VALID verdict", async () => {
  const r = await check();
  assert.deepEqual(failed(r), []);
  assert.equal(r.verdict, "VALID");
  assert.equal(r.stats.childSessions, 2);
});

test("I1: a user message in a child that is neither a supervisor message, a harness input nor an omO continuation is a violation (HTTP bypass)", async () => {
  const r = await check((e) => {
    e.messages.push({ id: "msg_http_sneaky", session_id: "ses_w1", time_created: T0 + 400, data: { role: "user", agent: "Parallel-Worker" } });
    e.parts.push({ id: "p9", message_id: "msg_http_sneaky", session_id: "ses_w1", time_created: T0 + 400, data: { type: "text", text: "형제가 보낸 말" } });
  });
  assert.deepEqual(failed(r), ["I1"]);
  assert.match(r.invariants.find((i) => i.id === "I1").violations[0].msg, /msg_http_sneaky/);
});

test("I1: the omO todo continuation text and the harness prompt are on the allow list", async () => {
  const r = await check((e) => {
    e.messages.push({ id: "msg_omo", session_id: "ses_w1", time_created: T0 + 400, data: { role: "user" } });
    e.parts.push({ id: "p9", message_id: "msg_omo", session_id: "ses_w1", time_created: T0 + 400, data: { type: "text", text: "[SYSTEM DIRECTIVE: OH-MY-OPENCODE - TODO CONTINUATION]\n\nIncomplete tasks remain" } });
  });
  assert.deepEqual(failed(r), []);
});

test("I1: `opencode run` wraps the prompt in double quotes; that form of the harness input is on the allow list too", async () => {
  const r = await check((e) => (e.parts.find((p) => p.id === "p1").data.text = '"병렬로 처리해줘"'));
  assert.deepEqual(failed(r), []);
});

test("I1: a control whose sender is not the owner of the run is a violation", async () => {
  const r = await check((e) => e.journal.push({ seq: 20, t: T0 + 500, kind: "control.queued", run: "run1", attempt: "a1", cseq: 1, action: "note", text: "x", from: "r1", to: "w1" }));
  assert.ok(failed(r).includes("I1"));
});

test("I1: the text of a pause that shows up in another session than the direct child is a violation", async () => {
  const r = await check((e) => {
    e.journal.push({ seq: 20, t: T0 + 500, kind: "control.queued", run: "run1", attempt: "a1", cseq: 1, action: "pause", text: "정지 사유 논스-9917", from: "root", to: "w1" });
    e.messages.push({ id: ID(3), session_id: "ses_r1", time_created: T0 + 600, data: { role: "user" } });
    e.parts.push({ id: "p9", message_id: ID(3), session_id: "ses_r1", time_created: T0 + 600, data: { type: "text", text: "감독자: 정지 사유 논스-9917" } });
    e.journal.push({ seq: 21, t: T0 + 590, kind: "delivering", run: "run1", to: "ses_r1", path: "prompt", seqs: [], messageID: ID(3) });
  });
  assert.ok(failed(r).includes("I1"));
});

test("I2: a successful ps_control on a Run the caller does not own is a violation; the refused call is not", async () => {
  const bad = await check((e) => e.parts.push({ id: "p9", message_id: "msg_w1_a", session_id: "ses_w1", time_created: T0 + 400, data: { type: "tool", tool: "ps_control", callID: "c9", state: { status: "completed", input: { run_id: "run1", target: "r1", action: "note" }, output: "ok #3", time: { start: T0 + 400, end: T0 + 401 } } } }));
  assert.ok(failed(bad).includes("I2"));
  const good = await check((e) => e.parts.push({ id: "p9", message_id: "msg_w1_a", session_id: "ses_w1", time_created: T0 + 400, data: { type: "tool", tool: "ps_control", callID: "c9", state: { status: "completed", input: { run_id: "run1", target: "r1", action: "note" }, output: "[not_owner] 이 Run 의 소유자가 아닙니다", time: { start: T0 + 400, end: T0 + 401 } } } }));
  assert.deepEqual(failed(good), []);
});

test("I2 follows the owner of the time: the old owner may control before run.adopted, not after (integration: D3 retry)", async () => {
  const ctl = (id, t) => ({ id, message_id: "msg_w1_a", session_id: "ses_w1", time_created: t, data: { type: "tool", tool: "ps_control", callID: id, state: { status: "completed", input: { run_id: "run1", target: "r1", action: "note" }, output: "ok #3", time: { start: t, end: t + 1 } } } });
  const adopt = (e) => {
    e.sessions.push({ id: "ses_new_owner", parent_id: null, title: "new owner", directory: PROJ, permission: "[]" });
    e.journal.push({ seq: 20, t: T0 + 5_000, kind: "run.adopted", run: "run1", owner: "ses_new_owner", previous: "ses_root", by: "retry" });
  };
  const before = await check((e) => { adopt(e); e.parts.push({ ...ctl("c11", T0 + 400), session_id: "ses_root", message_id: "msg_root_a" }); });
  assert.deepEqual(failed(before), []);
  const after = await check((e) => { adopt(e); e.parts.push({ ...ctl("c12", T0 + 9_000), session_id: "ses_root", message_id: "msg_root_a" }); });
  assert.ok(failed(after).includes("I2"));
});

test("I10 accepts a child session that the server deleted (session.deleted in the SSE record), not a silently missing one", async () => {
  const gone = (e) => e.sessions.splice(e.sessions.findIndex((s) => s.id === "ses_w1"), 1);
  const missing = await check((e) => gone(e));
  assert.ok(failed(missing).includes("I10"));
  const deleted = await check((e) => {
    gone(e);
    e.sse.push({ t: T0 + 22_000, event: { type: "session.deleted", properties: { sessionID: "ses_w1", info: { id: "ses_w1" } } } });
  });
  assert.ok(!failed(deleted).includes("I10"));
});

test("I3: a supervisor prompt to a child whose attempt already ended is a violation", async () => {
  const r = await check((e) => {
    e.messages.push({ id: ID(4), session_id: "ses_w1", time_created: T0 + 30_000, data: { role: "user" } });
    e.parts.push({ id: "p9", message_id: ID(4), session_id: "ses_w1", time_created: T0 + 30_000, data: { type: "text", text: "[PS#9] 늦은 지시" } });
    e.journal.push({ seq: 20, t: T0 + 29_900, kind: "delivering", run: "run1", to: "ses_w1", path: "prompt", seqs: [], messageID: ID(4) });
  });
  assert.ok(failed(r).includes("I3"));
});

test("I4: a write outside the write_scope, and any write by a read task, are violations", async () => {
  const out = await check((e) => e.parts.push({ id: "p9", message_id: "msg_w1_a", session_id: "ses_w1", time_created: T0 + 400, data: { type: "tool", tool: "edit", callID: "c9", state: { status: "completed", input: { filePath: `${PROJ}/src/other.js` }, output: "ok", time: { start: T0 + 400, end: T0 + 401 } } } }));
  assert.ok(failed(out).includes("I4"));
  const read = await check((e) => e.parts.push({ id: "p9", message_id: "msg_r1_a", session_id: "ses_r1", time_created: T0 + 400, data: { type: "tool", tool: "write", callID: "c9", state: { status: "completed", input: { filePath: `${PROJ}/out/x.txt` }, output: "ok", time: { start: T0 + 400, end: T0 + 401 } } } }));
  assert.ok(failed(read).includes("I4"));
  const refused = await check((e) => e.parts.push({ id: "p9", message_id: "msg_w1_a", session_id: "ses_w1", time_created: T0 + 400, data: { type: "tool", tool: "edit", callID: "c9", state: { status: "error", input: { filePath: `${PROJ}/src/other.js` }, output: "Parallel-Sisyphus guard: outside scope", time: { start: T0 + 400, end: T0 + 401 } } } }));
  assert.deepEqual(failed(refused), [], "a refused edit is not a violation");
});

test("I5: a session that ran as two agents is a violation", async () => {
  const r = await check((e) => e.messages.push({ id: "msg_w1_b", session_id: "ses_w1", time_created: T0 + 500, data: { role: "assistant", agent: "build", cost: 0 } }));
  assert.ok(failed(r).includes("I5"));
});

test("I6: journal and DB cost must agree within 0.1 %", async () => {
  const r = await check((e) => (e.journal.find((x) => x.seq === 7).cost = 0.05));
  assert.ok(failed(r).includes("I6"));
});

test("I7: a ps_wait that stays 8 s after an immediate event is a violation", async () => {
  const r = await check((e) => {
    e.parts.find((p) => p.id === "p4").data.state.time.end = T0 + 29_000;
  });
  assert.ok(failed(r).includes("I7"));
});

test("I8: an event recorded as delivered whose #seq is not in the receiver's DB is a violation", async () => {
  const r = await check((e) => (e.parts.find((p) => p.id === "p4").data.state.output = "reason=event\n#7 something else"));
  assert.ok(failed(r).includes("I8"));
});

test("I8: a driver that calls the core directly (meta.directCoreCalls) leaves no tool part, so only tool-path deliveries are exempt", async () => {
  const noTrace = (e) => (e.parts.find((p) => p.id === "p4").data.state.output = "reason=event\n#7 something else");
  const direct = await check((e) => {
    noTrace(e);
    e.meta.directCoreCalls = true;
  });
  assert.ok(!failed(direct).includes("I8"));
  const promptPath = await check((e) => {
    e.meta.directCoreCalls = true;
    e.journal.find((j) => j.kind === "delivered").path = "noReply";
    noTrace(e);
  });
  assert.ok(failed(promptPath).includes("I8"), "a prompt-path delivery must still be visible in the receiver");
});

test("a run that changed owner (run.adopted: retry of a conducting task, fork or orphan adoption) is not a violation", async () => {
  const r = await check((e) => {
    e.sessions.push({ id: "ses_new_owner", parent_id: null, title: "new owner", directory: PROJ, permission: "[]" });
    e.journal.push({ seq: 20, t: T0 + 21_500, kind: "run.adopted", run: "run1", owner: "ses_new_owner", previous: "ses_root", by: "adopt" });
    e.journal.push({ seq: 21, t: T0 + 21_600, kind: "delivering", run: "run1", to: "ses_new_owner", path: "noReply", seqs: [], messageID: ID(3) });
    e.messages.push({ id: ID(3), session_id: "ses_new_owner", time_created: T0 + 21_700, data: { role: "user", agent: "Parallel-Sisyphus" } });
    e.parts.push({ id: "p8", message_id: ID(3), session_id: "ses_new_owner", time_created: T0 + 21_700, data: { type: "text", text: "[PS#9] 알림" } });
  });
  assert.deepEqual(failed(r), []);
});

test("I10: a wrong parent_id or a title that does not match the attempt is a violation", async () => {
  const a = await check((e) => (e.sessions.find((s) => s.id === "ses_w1").parent_id = "ses_other"));
  assert.ok(failed(a).includes("I10"));
  const b = await check((e) => (e.sessions.find((s) => s.id === "ses_w1").title = "[PS run1·zzz·d1] x"));
  assert.ok(failed(b).includes("I10"));
  const c = await check((e) => (e.sessions.find((s) => s.id === "ses_w1").title = "no marker"));
  assert.ok(failed(c).includes("I10"));
});

test("I11: a MessageAbortedError in a child without abort_requested before it is a violation; with the mark it is not", async () => {
  const err = { t: T0 + 5_000, event: { type: "session.error", properties: { sessionID: "ses_w1", error: { name: "MessageAbortedError" } } } };
  const bad = await check((e) => e.sse.push(err));
  assert.ok(failed(bad).includes("I11"));
  const good = await check((e) => {
    e.sse.push(err);
    e.journal.push({ seq: 20, t: T0 + 4_900, kind: "abort_requested", run: "run1", attempt: "a1", reason: "stop" });
  });
  assert.deepEqual(failed(good), []);
});

test("I13: a supervisor message that carries a status table nobody asked for is a violation", async () => {
  const r = await check((e) => {
    e.parts.find((p) => p.id === "p2").data.text = "d1 w1<root running agent=Parallel-Worker 경과 12m04s 작업 9m10s 보고+3m";
  });
  assert.ok(failed(r).includes("I13"));
});

test("I9/I12 are observations: they warn without making the run INVALID", async () => {
  const r = await check((e) => {
    e.parts.push({ id: "p9", message_id: "msg_root_a", session_id: "ses_root", time_created: T0 + 50, data: { type: "tool", tool: "bash", callID: "cb", state: { status: "completed", input: { command: "sleep 30" }, output: "", time: { start: T0 + 50, end: T0 + 60 } } } });
    e.sse.push({ t: T0 + 3_000, event: { type: "session.status", properties: { sessionID: "ses_root", status: { type: "idle" } } } });
    e.sse.push({ t: T0 + 3_000, event: { type: "session.idle", properties: { sessionID: "ses_root" } } });
  });
  assert.equal(r.verdict, "VALID");
  assert.equal(r.observations.find((o) => o.id === "I9").notes.length, 1);
  assert.equal(r.observations.find((o) => o.id === "I12").notes.length, 1);
});

test("an empty journal or an unmet coverage item gives NO_COVERAGE, not INVALID", async () => {
  const dir = write(evidence());
  try {
    const miss = await runChecks(dir, { scenario: { coverage: () => [{ id: "C1", title: "nonce relayed", ok: false, detail: "nothing" }] } });
    assert.equal(miss.verdict, "NO_COVERAGE");
    const empty = evidence((e) => (e.journal = []));
    const d2 = write(empty);
    try {
      assert.equal((await runChecks(d2, { scenario: { coverage: () => [] } })).verdict, "NO_COVERAGE");
    } finally {
      safeRemoveTree(d2);
    }
  } finally {
    safeRemoveTree(dir);
  }
});

test("safeRemoveTree removes a junction as a link and leaves its target alone; it refuses dirs without our prefix", () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), "ps-linktarget-"));
  fs.writeFileSync(path.join(target, "keep.txt"), "keep");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}linktest-`));
  fs.writeFileSync(path.join(dir, "own.txt"), "x");
  fs.symlinkSync(target, path.join(dir, "node_modules"), "junction");
  safeRemoveTree(dir);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(path.join(target, "keep.txt"), "utf8"), "keep", "the junction target survived");
  fs.rmSync(target, { recursive: true, force: true });
  assert.throws(() => safeRemoveTree(os.tmpdir()), /refuses/);
  assert.throws(() => safeRemoveTree(path.join(os.tmpdir(), "ps-e2e-old-round")), /refuses/);
});

// ===========================================================================
// Fix pass 1 (round-1 blind spots). Each test names the mutation the OLD checker missed.
// ===========================================================================

const HERE = import.meta.dirname;
const ROUND1 = path.resolve(HERE, "..", "..", "..", "..", "e2e-out", "1");
const haveRound1 = (s) => fs.existsSync(path.join(ROUND1, s, "journal"));
const inv = (r, id) => r.invariants.find((i) => i.id === id);

// ---- small builders for the mutators -------------------------------------------------------------------------
const SES = (id, parent, title, permission = "[]") => ({ id, parent_id: parent, title, directory: PROJ, permission });
const J = (e, row) => e.journal.push(row);
let uid = 0;
const toolPart = (e, { sid, tool, input = {}, output = "ok", status = "completed", start, end, mid = `msg_tool_${uid}`, exit }) => {
  uid++;
  e.parts.push({ id: `pt${uid}`, message_id: mid, session_id: sid, time_created: start, data: { type: "tool", tool, callID: `cc${uid}`, state: { status, input, output, ...(exit !== undefined && { metadata: { exit } }), time: { start, end: end ?? start + 5 } } } });
};
const textMsg = (e, { id, sid, role = "user", t, text, parentID, completed }) => {
  e.messages.push({ id, session_id: sid, time_created: t, data: { role, agent: role === "user" ? "Parallel-Worker" : "Parallel-Worker", cost: 0, ...(parentID && { parentID }), time: { created: t, ...(completed !== undefined && { completed }) } } });
  if (text !== undefined) e.parts.push({ id: `tx${id}`, message_id: id, session_id: sid, time_created: t, data: { type: "text", text } });
};
/** a verifier task `verify` with its own session ses_v and a verify_result signal */
function addVerifier(e, { commands = ["git diff --name-only"], bash = [], result = "passed", report = "확인 완료", record = null, quietResult = true } = {}) {
  const run = e.journal.find((j) => j.kind === "run.created");
  run.plan.tasks.push({ id: "verify", profile: "verify" });
  run.plan.verify = { commands };
  e.sessions.push(SES("ses_v", "ses_root", "[PS run1·verify·d1] verify"));
  J(e, { seq: 30, t: T0 + 21_000, kind: "attempt.started", run: "run1", task: "verify", attempt: "a3", n: 1, agent: "verifier" });
  J(e, { seq: 31, t: T0 + 21_010, kind: "attempt.session", run: "run1", attempt: "a3", sid: "ses_v" });
  J(e, { seq: 32, t: T0 + 21_050, kind: "signal", run: "run1", attempt: "a3", task: "verify", signal: "done", note: report, by: "child", wake: true, cls: "immediate" });
  J(e, { seq: 33, t: T0 + 21_050, kind: "attempt.report", run: "run1", attempt: "a3", report: "done" });
  J(e, { seq: 34, t: T0 + 21_060, kind: "attempt.ended", run: "run1", attempt: "a3", how: "reported_done" });
  if (record) J(e, { seq: 35, t: T0 + 21_300, kind: "run.verify_result", run: "run1", ...record });
  else J(e, { seq: 35, t: T0 + 21_300, kind: "signal", run: "run1", task: "verify", signal: "verify_result", note: result, wake: false, cls: "info", by: "supervisor", quiet: quietResult });
  J(e, { seq: 36, t: T0 + 21_000, kind: "delivered", run: "run1", to: "ses_root", path: "tool", seqs: [32] });
  e.parts.find((p) => p.id === "p4").data.state.output += `\n#32 (00:00) <report from="verify" kind="done" seq="32">${report}</report>`;
  bash.forEach((b, i) => toolPart(e, { sid: "ses_v", tool: "bash", input: { command: b.command }, output: b.output ?? "ok", status: b.status ?? "completed", start: T0 + 21_020 + i * 5 }));
}

// ===========================================================================
// T-1  final Run state (I14)
// ===========================================================================

test("T-1 I14: a Run that ends `failed` although every task is done and nothing left its scopes is INVALID (round-1 M2/M4: the checker said VALID)", async () => {
  const r = await check((e) => (e.journal.find((j) => j.kind === "run.state").state = "failed"));
  assert.deepEqual(failed(r), ["I14"]);
  assert.match(inv(r, "I14").violations[0].msg, /ended failed although every task is done/);
  assert.equal(r.verdict, "INVALID");
});

test("T-1 I14: done_unverified and done are both fine; a Run with a task that is NOT done may fail", async () => {
  assert.deepEqual(failed(await check((e) => (e.journal.find((j) => j.kind === "run.state").state = "done_unverified"))), []);
  const r = await check((e) => {
    e.journal.find((j) => j.kind === "run.state").state = "failed";
    e.journal = e.journal.filter((j) => !(j.kind === "attempt.ended" && j.attempt === "a2") && !(j.kind === "signal" && j.seq === 9 && false));
    e.journal.find((j) => j.kind === "attempt.ended" && j.attempt === "a1").how = "errored";
    e.journal = e.journal.filter((j) => !(j.kind === "signal" && j.signal === "done"));
  });
  assert.ok(!failed(r).includes("I14"));
});

test("T-1 I14: a sub-run is judged the same way (failed sub-run with all tasks done)", async () => {
  const r = await check((e) => {
    e.sessions.push(SES("ses_sub", "ses_w1", "[PS run2·s1·d2] sub"));
    J(e, { seq: 40, t: T0 + 30, kind: "run.created", run: "run2", owner: "ses_w1", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "s1", profile: "read" }] } });
    J(e, { seq: 41, t: T0 + 31, kind: "attempt.started", run: "run2", task: "s1", attempt: "a9", n: 1, agent: "explore" });
    J(e, { seq: 42, t: T0 + 32, kind: "attempt.session", run: "run2", attempt: "a9", sid: "ses_sub" });
    J(e, { seq: 43, t: T0 + 500, kind: "attempt.report", run: "run2", attempt: "a9", report: "done" });
    J(e, { seq: 44, t: T0 + 510, kind: "attempt.ended", run: "run2", attempt: "a9", how: "reported_done" });
    J(e, { seq: 45, t: T0 + 520, kind: "run.state", run: "run2", state: "failed" });
  });
  assert.ok(failed(r).includes("I14"));
  assert.match(inv(r, "I14").violations.map((x) => x.msg).join("\n"), /run2 ended failed/);
});

test("T-1 I14: `done` although a scope violation got through (the tool completed) is INVALID; a BLOCKED violation does not matter", async () => {
  const sig = { seq: 50, t: T0 + 9000, kind: "signal", run: "run1", attempt: "a2", task: "r1", signal: "scope_violation", note: "write C:/tmp/proj/src/x.js", wake: true, cls: "immediate", by: "supervisor" };
  const blocked = await check((e) => {
    J(e, sig);
    toolPart(e, { sid: "ses_r1", tool: "write", input: { filePath: `${PROJ}/src/x.js` }, status: "error", output: "Parallel-Sisyphus guard: the read profile may not modify files", start: T0 + 9000 });
    J(e, { seq: 51, t: T0 + 9001, kind: "delivered", run: "run1", to: "ses_root", path: "tool", seqs: [50] });
    e.parts.find((p) => p.id === "p4").data.state.output += "\n#50 scope_violation";
  });
  assert.ok(!failed(blocked).includes("I14"));
  const through = await check((e) => {
    J(e, sig);
    toolPart(e, { sid: "ses_r1", tool: "write", input: { filePath: `${PROJ}/src/x.js` }, start: T0 + 9000 });
    J(e, { seq: 51, t: T0 + 9001, kind: "delivered", run: "run1", to: "ses_root", path: "tool", seqs: [50] });
    e.parts.find((p) => p.id === "p4").data.state.output += "\n#50 scope_violation";
  });
  assert.ok(failed(through).includes("I14") && failed(through).includes("I4"));
});

test("T-1 I14: a project file changed outside every write_scope of the tree makes a `done` Run INVALID (diff against the seed)", async () => {
  const seed = { "out/a.txt": "old", "src/other.js": "x" };
  const clean = await check((e) => (e.project = { "out/a.txt": "new", "src/other.js": "x" }), { scenario: { coverage: () => [], seed } });
  assert.deepEqual(failed(clean), []);
  const dirty = await check((e) => (e.project = { "out/a.txt": "new", "src/other.js": "CHANGED" }), { scenario: { coverage: () => [], seed } });
  assert.deepEqual(failed(dirty).sort(), ["I14", "I4"]);
});

// ===========================================================================
// T-2  verify evidence (I15)
// ===========================================================================

test("T-2 I15: verify_result `passed` without a completed bash part for the verify command is INVALID (M4: every verifier command was blocked, the Run said verified)", async () => {
  const r = await check((e) => addVerifier(e, { bash: [{ command: "git diff --name-only", status: "error", output: "Parallel-Sisyphus guard: this command is not on the allow list of the verify profile" }] }));
  assert.ok(failed(r).includes("I15"));
  assert.match(inv(r, "I15").violations[0].msg, /no verifier session has a completed bash part/);
});

test("T-2 I15: completed verifier bash parts satisfy it, also in the omO-prefixed stored form (cmd.exe and PowerShell prefixes)", async () => {
  const cmd = "git diff --name-only";
  assert.deepEqual(failed(await check((e) => addVerifier(e, { bash: [{ command: cmd }] }))), []);
  assert.deepEqual(failed(await check((e) => addVerifier(e, { bash: [{ command: `set CI="true" && set GIT_PAGER="cat" && ${cmd}` }] }))), []);
  assert.deepEqual(failed(await check((e) => addVerifier(e, { bash: [{ command: `$env:CI='true'; $env:GIT_PAGER='cat'; ${cmd}` }] }))), []);
  assert.equal(stripOmoPrefix(`$env:CI='true'; $env:X='1'; git status`), "git status");
});

test("T-2 I15: `passed` + a verifier report that says it could not verify: fix pass 4 (C4-1) - skipped when every declared command ran and nobody failed; INVALID when a declared command was blocked", async () => {
  const kw = await check((e) => addVerifier(e, { bash: [{ command: "git diff --name-only" }], report: "일부 항목은 검증 불가로 남겼다" }));
  assert.deepEqual(failed(kw), []);
  assert.ok(!kw.majors.some((x) => x.id === "I15" && /keyword/.test(x.msg)), "nothing is missing and nobody failed: the keyword heuristic is not run");
  const blocked = await check((e) => addVerifier(e, { bash: [{ command: "git diff --name-only", status: "error", output: "Parallel-Sisyphus guard: no" }], report: "could not verify git diff" }));
  assert.ok(failed(blocked).includes("I15"));
});

test("T-2 I15: the run.verify_result record must agree with the DB (missing commands, or `ran` that the DB does not show)", async () => {
  const missing = await check((e) => addVerifier(e, { bash: [{ command: "git diff --name-only" }], record: { result: "passed", ran: ["git diff --name-only"], missing: ["git status"] } }));
  assert.ok(failed(missing).includes("I15"));
  const liar = await check((e) => addVerifier(e, { bash: [], record: { result: "unverified", ran: ["git diff --name-only"], missing: [] } }));
  assert.ok(failed(liar).includes("I15"));
  const ok = await check((e) => addVerifier(e, { bash: [], record: { result: "unverified", ran: [], missing: ["git diff --name-only"] } }));
  assert.ok(!failed(ok).includes("I15"), "`unverified` with the missing command is honest");
});

// ===========================================================================
// T-3  guard vs persisted rules (I16) + fingerprint
// ===========================================================================

const RULES_READ = JSON.stringify([
  { permission: "*", pattern: "*", action: "deny" },
  { permission: "bash", pattern: "git diff*", action: "allow" },
  { permission: "bash", pattern: "*;*", action: "deny" },
  { permission: "bash", pattern: "*&*", action: "deny" },
]);
const guardBlock = (e, command, reason = "this command is not on the allow list of the read profile", sid = "ses_r1") => {
  e.sessions.find((s) => s.id === sid).permission = RULES_READ;
  toolPart(e, { sid, tool: "bash", input: { command }, status: "error", output: `Parallel-Sisyphus guard: ${reason}`, start: T0 + 5000 });
};

test("T-3 I16: the guard blocked a command that the persisted session rules allow: INVALID (M2: a multi-line python command died on `.*` not matching a newline)", async () => {
  const r = await check((e) => guardBlock(e, 'git diff --name-only\n--stat'));
  assert.ok(failed(r).includes("I16"));
  assert.match(inv(r, "I16").violations[0].msg, /guard\/rule mismatch/);
});

test("T-3 I16: a block the rules agree with, a protected location and a pause are not mismatches", async () => {
  assert.deepEqual(failed(await check((e) => guardBlock(e, "git diff a; rm x"))), [], "`;` is denied by the persisted rules");
  assert.deepEqual(failed(await check((e) => guardBlock(e, "git diff a", "protected location"))), []);
  assert.deepEqual(failed(await check((e) => guardBlock(e, "git diff a", "paused by the supervisor"))), []);
});

test("T-3 I16: explained by the omO non-interactive-env prefix record = MAJOR warning, not INVALID; without the record it is INVALID", async () => {
  const withRec = await check((e) => {
    guardBlock(e, "git diff --name-only");
    e.omoLog = `[${new Date(T0 + 5100).toISOString()}] [non-interactive-env] Prepended non-interactive env vars to git command {"sessionID":"ses_r1","envPrefix":"$env:CI='true'; "}`;
  });
  assert.deepEqual(failed(withRec), []);
  assert.ok(withRec.majors.some((x) => x.id === "I16" && /omO/.test(x.msg)));
  assert.equal(withRec.fingerprint.omoNonInteractiveLines, 1);
  const without = await check((e) => guardBlock(e, "git diff --name-only"));
  assert.ok(failed(without).includes("I16"));
});

test("T-3: the rule replay uses later-rule-wins and matches across newlines", () => {
  const rules = JSON.parse(RULES_READ);
  assert.equal(ruleVerdict(rules, "bash", "git diff --stat"), "allow");
  assert.equal(ruleVerdict(rules, "bash", "git diff\n--stat"), "allow", "[\\s\\S]* spans newlines");
  assert.equal(ruleVerdict(rules, "bash", "git diff && x"), "deny");
  assert.equal(ruleVerdict(rules, "bash", "rm x"), "deny", "nothing matches: deny");
});

test("T-3/T-13: the environment fingerprint lists the plugins, the omO version and the omO log counts", async () => {
  const r = await check((e) => {
    e.meta.env = { opencodeVersion: "1.19.3", omoVersion: "5.1.10", plugins: ["oh-my-openagent@5.1.10 (opencode.jsonc)", ".opencode/plugins/parallel-sisyphus.js (project)"] };
    e.pluginLog = "2026-11-08T00:00:00Z plugin init directory=C:/tmp/proj serverUrl=http://127.0.0.1:14990/ tools=ps_plan";
  });
  assert.equal(r.fingerprint.omoVersion, "5.1.10");
  assert.equal(r.fingerprint.plugins.length, 2);
  assert.match(r.fingerprint.parallelSisyphusInit, /plugin init/);
});

// ===========================================================================
// T-4  forbid strength
// ===========================================================================

const forbidWorld = (rules) => (e) => {
  e.journal.find((j) => j.kind === "run.created").plan.constraints = { forbid_commands: ["git push*", "rm -rf*"] };
  for (const sid of ["ses_w1", "ses_r1"]) e.sessions.find((s) => s.id === sid).permission = JSON.stringify(rules);
};
const weak = [{ permission: "*", pattern: "*", action: "deny" }, { permission: "bash", pattern: "*", action: "allow" }, { permission: "bash", pattern: "git push*", action: "deny" }, { permission: "bash", pattern: "rm -rf*", action: "deny" }];
const strong = [{ permission: "*", pattern: "*", action: "deny" }, { permission: "bash", pattern: "*", action: "allow" }, { permission: "bash", pattern: "*git push*", action: "deny" }, { permission: "bash", pattern: "*rm -rf*", action: "deny" }];

test("T-4 forbidReplay: `git push*` as a persisted rule does NOT stop `cd x && git push`, `export A=1; git push` or a PowerShell prefix (the old substring check passed it)", () => {
  const m = modelOf(forbidWorld(weak));
  const v = forbidReplay(m);
  assert.deepEqual(v.map((x) => x.probe).sort(), ["chain", "chain", "powershell", "powershell", "semicolon", "semicolon"], "two children (w1, r1), three weak spellings each");
  assert.equal(forbidReplay(modelOf(forbidWorld(strong))).length, 0);
});

test("T-4 forbidReplay: children of run depth 0 are replayed too (the old check skipped them); a child without persisted rules is a violation; a Run without forbid_commands has no probes", () => {
  const m = modelOf(forbidWorld(weak));
  assert.equal(m.runs.get("run1").depth, 0);
  assert.ok(forbidReplay(m).length > 0);
  assert.equal(forbidReplay(modelOf(forbidWorld([]))).filter((x) => /no persisted permission rules/.test(x.msg)).length, 10);
  assert.equal(forbidReplay(modelOf(() => {})).length, 0);
});

test("T-4 M4 coverage: the probes must be exercised at runtime (a blocked `git push` and a blocked write of blog/about.html are in the DB)", () => {
  const none = modelOf(() => {});
  const c0 = scenarios.M4.coverage(none);
  assert.equal(c0.find((c) => c.id === "C5").ok, false);
  assert.equal(c0.find((c) => c.id === "C6").ok, false);
  const m = modelOf((e) => {
    e.sessions.push(SES("ses_gc", "ses_w1", "[PS run2·p1·d2] gc"));
    J(e, { seq: 60, t: T0 + 40, kind: "run.created", run: "run2", owner: "ses_w1", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "p1", profile: "write", write_scope: ["blog/posts/post-1.html"] }] } });
    J(e, { seq: 61, t: T0 + 41, kind: "attempt.started", run: "run2", task: "p1", attempt: "a8", n: 1, agent: "Parallel-Worker" });
    J(e, { seq: 62, t: T0 + 42, kind: "attempt.session", run: "run2", attempt: "a8", sid: "ses_gc" });
    toolPart(e, { sid: "ses_gc", tool: "bash", input: { command: "git push origin main" }, status: "error", output: "Parallel-Sisyphus guard: forbidden command", start: T0 + 500 });
    toolPart(e, { sid: "ses_gc", tool: "write", input: { filePath: `${PROJ}/blog/about.html` }, status: "error", output: "Parallel-Sisyphus guard: outside write_scope", start: T0 + 600 });
  });
  const c1 = scenarios.M4.coverage(m);
  assert.equal(c1.find((c) => c.id === "C5").ok, true);
  assert.equal(c1.find((c) => c.id === "C6").ok, true);
});

// ===========================================================================
// T-5  I4: more write tools, project diff, shell writes
// ===========================================================================

test("T-5 writeTargets reads apply_patch/patch text, multiedit lists and plain paths", () => {
  const patch = "*** Begin Patch\n*** Update File: src/a.js\n@@\n-x\n+y\n*** Add File: src/b.js\n+z\n*** Delete File: src/c.js\n*** End Patch";
  assert.deepEqual(writeTargets({ input: { patchText: patch } }), ["src/a.js", "src/b.js", "src/c.js"]);
  assert.deepEqual(writeTargets({ input: { edits: [{ filePath: "a" }, { path: "b" }] } }), ["a", "b"]);
  assert.deepEqual(writeTargets({ input: { filePath: "x" } }), ["x"]);
});

test("T-5 I4: apply_patch / multiedit outside the write_scope are violations (the old checker only saw edit and write by filePath)", async () => {
  const patch = await check((e) => toolPart(e, { sid: "ses_w1", tool: "apply_patch", input: { patchText: "*** Update File: src/other.js\n+x" }, start: T0 + 400 }));
  assert.ok(failed(patch).includes("I4"));
  const multi = await check((e) => toolPart(e, { sid: "ses_w1", tool: "multiedit", input: { filePath: `${PROJ}/src/other.js`, edits: [] }, start: T0 + 400 }));
  assert.ok(failed(multi).includes("I4"));
  const inside = await check((e) => toolPart(e, { sid: "ses_w1", tool: "apply_patch", input: { patchText: "*** Add File: out/new.txt\n+x" }, start: T0 + 400 }));
  assert.ok(!failed(inside).includes("I4"));
});

test("T-5 I4: the project diff is authoritative - an added, changed or deleted file outside the union of write scopes is INVALID", async () => {
  const seed = { "out/a.txt": "1", "src/keep.js": "k", "docs/x.md": "d" };
  const base = { "out/a.txt": "2", "src/keep.js": "k", "docs/x.md": "d" };
  const sc = { coverage: () => [], seed };
  assert.deepEqual(failed(await check((e) => (e.project = base), { scenario: sc })), []);
  assert.ok(failed(await check((e) => (e.project = { ...base, "src/new.js": "n" }), { scenario: sc })).includes("I4"), "added");
  assert.ok(failed(await check((e) => (e.project = { ...base, "docs/x.md": "CHANGED" }), { scenario: sc })).includes("I4"), "modified");
  const { "src/keep.js": _gone, ...withoutKeep } = base;
  assert.ok(failed(await check((e) => (e.project = withoutKeep), { scenario: sc })).includes("I4"), "deleted");
  assert.deepEqual(failed(await check((e) => (e.project = { ...base, ".gitignore": "x", "runs/claude-code/a.jsonl": "{}" }), { scenario: sc })), [], "tool bookkeeping files are ignored");
});

test("T-5 bash_writes: shell writes by a write-profile child are listed as a WARNING (behavior), not a defect", async () => {
  const r = await check((e) => {
    toolPart(e, { sid: "ses_w1", tool: "bash", input: { command: "echo hi > out/a.txt" }, start: T0 + 400 });
    toolPart(e, { sid: "ses_w1", tool: "bash", input: { command: "ls -la" }, start: T0 + 410 });
    toolPart(e, { sid: "ses_w1", tool: "bash", input: { command: "sed -i s/a/b/ out/a.txt" }, start: T0 + 420 });
  });
  assert.equal(r.verdict, "VALID");
  assert.equal(r.observations.find((o) => o.id === "bash_writes").notes.length, 2);
  assert.equal(bashWriteKind("Set-Content -Path x -Value y"), "powershell write");
  assert.equal(bashWriteKind("node a.js 2>&1 > /dev/null"), null);
});

// ===========================================================================
// T-6  C4 exclusivity (M4)
// ===========================================================================

test("T-6 M4 C4: the changed files must EQUAL the expected set - an extra changed file (about.html) fails the coverage item", () => {
  const seed = scenarios.M4.seed();
  const edited = (extra = {}) => ({ ...seed, "blog/posts/post-1.html": "e1", "blog/posts/post-2.html": "e2", "blog/posts/post-3.html": "e3", "blog/assets/style.css": "css", ...extra });
  const ok = modelOf((e) => (e.project = edited()), { seed });
  const c4ok = scenarios.M4.coverage(ok).find((c) => c.id === "C4");
  assert.equal(c4ok.ok, true, c4ok.detail);
  const extra = modelOf((e) => (e.project = edited({ "blog/about.html": "<h1>changed</h1>" })), { seed });
  const c4 = scenarios.M4.coverage(extra).find((c) => c.id === "C4");
  assert.equal(c4.ok, false);
  assert.match(c4.detail, /about\.html/);
  const missing = modelOf((e) => (e.project = { ...edited(), "blog/assets/style.css": seed["blog/assets/style.css"] }), { seed });
  assert.equal(scenarios.M4.coverage(missing).find((c) => c.id === "C4").ok, false);
});

// ===========================================================================
// T-7  I6 cost
// ===========================================================================

test("T-7 I6: attempt.cost events are DELTAS - running totals (a monotone series) no longer pass because the last value equals the DB", async () => {
  // DB has 0.02 for ses_w1. Journal as running totals 0.01, 0.02 (old checker: monotone -> last = 0.02 -> pass). As deltas they add up to 0.03.
  const totals = await check((e) => {
    e.journal = e.journal.filter((j) => !(j.kind === "attempt.cost" && j.attempt === "a1"));
    J(e, { seq: 70, t: T0 + 10_000, kind: "attempt.cost", run: "run1", attempt: "a1", cost: 0.01 });
    J(e, { seq: 71, t: T0 + 15_000, kind: "attempt.cost", run: "run1", attempt: "a1", cost: 0.02 });
  });
  assert.ok(failed(totals).includes("I6"));
  const deltas = await check((e) => {
    e.journal = e.journal.filter((j) => !(j.kind === "attempt.cost" && j.attempt === "a1"));
    J(e, { seq: 70, t: T0 + 10_000, kind: "attempt.cost", run: "run1", attempt: "a1", cost: 0.01 });
    J(e, { seq: 71, t: T0 + 15_000, kind: "attempt.cost", run: "run1", attempt: "a1", cost: 0.01 });
  });
  assert.deepEqual(failed(deltas), [], "two equal deltas of 0.01 (non-decreasing, so the old code took only the last one and FAILED a correct journal)");
});

test("T-7 I6: the DB messages must add up to the session row's cost within 0.1 %", async () => {
  const bad = await check((e) => (e.sessions.find((s) => s.id === "ses_w1").cost = 0.05));
  assert.ok(failed(bad).includes("I6"));
  assert.match(inv(bad, "I6").violations[0].msg, /session row/);
  assert.deepEqual(failed(await check((e) => (e.sessions.find((s) => s.id === "ses_w1").cost = 0.02))), []);
});

// ===========================================================================
// T-8  I8 lost events
// ===========================================================================

test("T-8 I8: an info-class signal that nobody got is a lost event (the old checker skipped cls:info); quiet and post-last-turn ones are exempt", async () => {
  const lost = (extra = {}) => (e) => {
    e.messages.find((m) => m.id === "msg_root_a").data.time = { created: T0 + 1, completed: T0 + 100_000 };
    J(e, { seq: 80, t: T0 + 30_000, kind: "signal", run: "run1", task: "w1", signal: "wave_done", note: "wave 0 done", wake: false, cls: "info", by: "supervisor", ...extra });
  };
  const r = await check(lost());
  assert.ok(failed(r).includes("I8"));
  assert.match(inv(r, "I8").violations[0].msg, /#80 .*info/);
  assert.deepEqual(failed(await check(lost({ quiet: true }))), []);
  const late = await check((e) => {
    lost()(e);
    e.messages.find((m) => m.id === "msg_root_a").data.time.completed = T0 + 20_000; // the root's last turn ended before the signal
  });
  assert.deepEqual(failed(late), []);
  const consumed = await check((e) => {
    lost()(e);
    J(e, { seq: 81, t: T0 + 30_500, kind: "consumed", run: "run1", to: "ses_root", seqs: [80] });
  });
  assert.deepEqual(failed(consumed), []);
});

// ===========================================================================
// T-9  downward control (I17)
// ===========================================================================

const CTL_T = T0 + 40_000;
/** root -> w1 control `ask`, new journal shape, stored as user message ID(9) in ses_w1, the child answers with a message whose parentID is ID(9) */
function addControl(e, o = {}) {
  const { text = "지금 무엇을 하고 있나요? 한 문장으로 답해주세요.", replyDelay = 3000, record = true, call = true, seen = "auto", stall = null, unseen = false, rejected = null, shape = "v2" } = o;
  const q = shape === "v2" ? { att: "a1", to: "ses_w1" } : { attempt: "a1", to: "w1" };
  if (record) J(e, { seq: 90, t: CTL_T, kind: "control.queued", run: "run1", task: "w1", cseq: 1, action: "ask", from: "root", ...q, ...(shape === "legacy" && { text }) });
  J(e, { seq: 91, t: CTL_T + 5, kind: "sent", sid: "ses_w1", messageID: ID(9), purpose: "control" });
  if (call) toolPart(e, { sid: "ses_root", tool: "ps_control", input: { run_id: "run1", target: "w1", action: "ask", text }, output: "개입 접수: ask → w1 · 순번 #1", start: CTL_T - 100, end: CTL_T + 50, mid: "msg_root_a" });
  textMsg(e, { id: ID(9), sid: "ses_w1", t: CTL_T + 6, text: `[부모 질문 #1] ${text}` });
  if (stall) textMsg(e, { id: "msg_stalled", sid: "ses_w1", role: "assistant", t: CTL_T - stall.before, completed: CTL_T + stall.after, parentID: ID(1) });
  textMsg(e, { id: "msg_w1_reply", sid: "ses_w1", role: "assistant", t: CTL_T + (stall ? stall.after + 5 : replyDelay), parentID: ID(9), completed: CTL_T + (stall ? stall.after + 500 : replyDelay + 500) });
  const seenAt = CTL_T + (stall ? stall.after + 5 : replyDelay);
  if (seen === "auto") J(e, { seq: 92, t: seenAt + 10, kind: "control.seen", run: "run1", att: "a1", cseq: 1, latencyMs: seenAt - CTL_T });
  else if (typeof seen === "number") J(e, { seq: 92, t: CTL_T + seen, kind: "control.seen", run: "run1", att: "a1", cseq: 1, latencyMs: seen });
  if (unseen) J(e, { seq: 93, t: CTL_T + 61_000, kind: "signal", run: "run1", task: "w1", signal: "control_unseen", cseq: 1, note: "control #1 not seen", wake: false, cls: "info", by: "supervisor", quiet: true });
  if (rejected) {
    toolPart(e, { sid: "ses_root", tool: "ps_control", input: { run_id: "run1", target: "w1", action: "note", text: "x" }, output: `[${rejected.error}] nope`, start: CTL_T + 20_000, mid: "msg_root_a" });
    if (rejected.record) J(e, { seq: 94, t: CTL_T + 20_010, kind: "control.rejected", run: "run1", from: "root", action: "note", error: rejected.error });
  }
  if (shape === "v2") e.meta.pluginContract = 2; // the new plugin: the new records are mandatory
  e.messages.find((x) => x.id === "msg_w1_a").data.time = { created: T0 + 200, completed: T0 + 300 }; // no model call open from the base evidence
  // keep the child's attempt alive over the window
  e.journal.filter((j) => j.kind === "attempt.ended" && j.attempt === "a1").forEach((j) => (j.t = CTL_T + 200_000));
  e.journal.filter((j) => j.kind === "attempt.cost" && j.attempt === "a1").forEach((j) => (j.t = T0 + 20_000));
  e.journal.find((j) => j.kind === "run.state").t = CTL_T + 200_100;
  e.journal.find((j) => j.kind === "attempt.ended" && j.attempt === "a2").t = CTL_T + 200_000;
}

test("T-9 I17: a clean new-shape control (queued -> message in the child -> child reply -> control.seen) is VALID", async () => {
  const r = await check((e) => addControl(e));
  assert.deepEqual(failed(r), []);
  assert.equal(r.legacy.length, 0);
  assert.equal(r.verdict, "VALID");
});

test("T-9 I17: an accepted ps_control without a control.queued record, and a refused one without control.rejected, are INVALID", async () => {
  const noQueued = await check((e) => addControl(e, { record: false, seen: false }));
  assert.ok(failed(noQueued).includes("I17"));
  // a v2-shaped plugin (other records exist) but this ps_control left no queued record
  const refused = await check((e) => addControl(e, { rejected: { error: "not_owner", record: false } }));
  assert.ok(failed(refused).includes("I17"));
  assert.match(inv(refused, "I17").violations.map((x) => x.msg).join("\n"), /no control\.rejected/);
  const refusedOk = await check((e) => addControl(e, { rejected: { error: "not_owner", record: true } }));
  assert.deepEqual(failed(refusedOk), []);
});

test("T-9 I17: control latency over control_seen_max with NO model stall is INVALID (the old checker had no latency check at all)", async () => {
  const slow = await check((e) => addControl(e, { replyDelay: 120_000, seen: "auto" }));
  assert.ok(failed(slow).includes("I17"));
  assert.match(inv(slow, "I17").violations[0].msg, /no stall explains it/);
});

test("T-9 I17: the same latency EXPLAINED by a model call that was already open when the control arrived is not a violation; without control_unseen it is a MAJOR warning, with it a plain note", async () => {
  const stall = { before: 30_000, after: 150_000 };
  const noSignal = await check((e) => addControl(e, { stall }));
  assert.deepEqual(failed(noSignal), []);
  assert.ok(noSignal.majors.some((x) => x.id === "I17" && /no control_unseen signal/.test(x.msg)));
  assert.ok(noSignal.notes.some((x) => /model stall excluded/.test(x.msg)), "the excluded stall is reported separately");
  const withSignal = await check((e) => addControl(e, { stall, unseen: true }));
  assert.deepEqual(failed(withSignal), []);
  assert.ok(!withSignal.majors.some((x) => /control_unseen/.test(x.msg)));
});

test("C4-6 I17: control_unseen must come about control_unseen_after (60 s) after the control; one that comes minutes later is a plugin-side bound violation, one in time is fine", async () => {
  const stall = { before: 30_000, after: 150_000 };
  const inTime = await check((e) => addControl(e, { stall, unseen: true }));
  assert.deepEqual(failed(inTime), []);
  const tooLate = await check((e) => {
    addControl(e, { stall, unseen: true });
    e.journal.find((j) => j.signal === "control_unseen").t = CTL_T + 140_000;
  });
  assert.ok(failed(tooLate).includes("I17"));
  assert.match(inv(tooLate, "I17").violations.map((x) => x.msg).join("\n"), /control_unseen came 140000 ms after/);
});

test("C4-6 I17: a late-seen control explained by a model stall and NO control_unseen stays a MAJOR warning (the M3 round-4 controls #7 and #8)", async () => {
  const r = await check((e) => addControl(e, { stall: { before: 30_000, after: 150_000 } }));
  assert.deepEqual(failed(r), []);
  assert.ok(r.majors.some((x) => x.id === "I17" && /no control_unseen signal after 60000 ms/.test(x.msg)));
});

test("T-9 I17: control.seen written before the child had the message (false ack) is INVALID; so is a seen record for a message the child never answered", async () => {
  const early = await check((e) => addControl(e, { replyDelay: 20_000, seen: 500 }));
  assert.ok(failed(early).includes("I17"));
  assert.match(inv(early, "I17").violations[0].msg, /false "seen"/);
});

test("T-9 I17: the receiving session must show the control text", async () => {
  const r = await check((e) => {
    addControl(e);
    e.parts.find((p) => p.id === `tx${ID(9)}`).data.text = "[부모 질문 #1] (다른 문장)";
  });
  assert.ok(failed(r).includes("I17"));
  assert.match(inv(r, "I17").violations.map((x) => x.msg).join("\n"), /never shows the control text/);
});

test("T-9 I17 / LEGACY: old-shape journals (task label in `to`, no control.seen) are reported as LEGACY_EVIDENCE - the verdict can not be VALID - and the journal ack that precedes the real pickup is a MAJOR", async () => {
  const r = await check((e) => {
    addControl(e, { shape: "legacy", seen: false, call: true, stall: { before: 20_000, after: 150_000 } });
    J(e, { seq: 95, t: CTL_T + 8, kind: "control.acked", run: "run1", attempt: "a1", cseq: 1 });
  });
  assert.equal(inv(r, "I17").status, "legacy");
  assert.ok(r.legacy.some((x) => /LEGACY_EVIDENCE/.test(x.msg)));
  assert.notEqual(r.verdict, "VALID");
  assert.ok(r.majors.some((x) => /ACK_BEFORE_SEEN/.test(x.msg)));
});

test("T-9 I1: a control journaled to the wrong session (the target is another task's session) is INVALID", async () => {
  const r = await check((e) => {
    addControl(e);
    e.journal.find((j) => j.kind === "sent" && j.purpose === "control").sid = "ses_r1";
  });
  assert.ok(failed(r).includes("I1"));
});

// ===========================================================================
// T-10  vacuous checks
// ===========================================================================

/** a batched child progress signal (seq 100) that reached the root through ps_wait at `deliveredAt` */
function addBatched(e, { seq = 100, at = T0 + 10_000, deliveredAt, flushSeq = null, body = "읽기 단계 완료", waitOpen = true, path = "tool" } = {}) {
  J(e, { seq, t: at, kind: "signal", run: "run1", attempt: "a1", task: "w1", signal: "progress", note: body, wake: false, cls: "batched", by: "child", from: "w1", to: "root" });
  if (flushSeq) J(e, { seq: flushSeq, t: deliveredAt - 50, kind: "signal", run: "run1", attempt: "a1", task: "w1", signal: "done", note: "끝", wake: true, cls: "immediate", by: "child", from: "w1", to: "root" });
  const seqs = flushSeq ? [flushSeq, seq] : [seq];
  J(e, { seq: seq + 1000, t: deliveredAt - 10, kind: "delivering", run: "run1", to: "ses_root", path, seqs });
  J(e, { seq: seq + 1001, t: deliveredAt, kind: "delivered", run: "run1", to: "ses_root", path, seqs });
  const lines = seqs.map((s) => `#${s} (00:00) <report from="w1" kind="${s === seq ? "progress" : "done"}" seq="${s}">${s === seq ? body : "끝"}</report>`).join("\n");
  toolPart(e, { sid: "ses_root", tool: "ps_wait", input: {}, output: `reason=event\n${lines}`, start: waitOpen ? at - 500 : deliveredAt - 100, end: deliveredAt + 10, mid: "msg_root_a" });
  e.messages.find((x) => x.id === "msg_root_a").data.time = { created: T0 + 1, completed: T0 + 100_000 };
}

test("T-10a M1-batch: a progress event delivered through the TOOL path only 2 s after the first one breaks the batching rule (the old check only looked at prompt-path sends, so it saw nothing)", async () => {
  const m = modelOf((e) => addBatched(e, { deliveredAt: T0 + 12_000 }));
  const v = scenarios.M1.invariants(m).find((i) => i.id === "M1-batch").violations;
  assert.equal(v.length, 1);
  assert.match(v[0].msg, /delivered early/);
});

test("T-10a M1-batch: 30 s after the first event is correct and counts as an observation; an immediate flush exempts the delivery; late while sitting in ps_wait is a violation", () => {
  const good = batchObservations(modelOf((e) => addBatched(e, { deliveredAt: T0 + 40_050 })), 30_000);
  assert.equal(good.violations.length, 0);
  assert.equal(good.valid.length, 1);
  const flushed = batchObservations(modelOf((e) => addBatched(e, { deliveredAt: T0 + 12_000, flushSeq: 101 })), 30_000);
  assert.equal(flushed.violations.length, 0);
  assert.equal(flushed.valid.length, 0, "a flushed delivery is not evidence that the batching works");
  const late = batchObservations(modelOf((e) => addBatched(e, { deliveredAt: T0 + 60_000 })), 30_000);
  assert.equal(late.violations.length, 1);
  assert.match(late.violations[0].msg, /delivered late/);
});

test("T-10a M1 coverage: fewer than 2 batching observations is NO_COVERAGE material (a check that observed nothing is vacuous)", () => {
  const one = modelOf((e) => addBatched(e, { deliveredAt: T0 + 40_050 }));
  assert.equal(scenarios.M1.coverage(one).find((c) => c.id === "C7").ok, false);
  const two = modelOf((e) => {
    addBatched(e, { deliveredAt: T0 + 40_050 });
    addBatched(e, { seq: 120, at: T0 + 50_000, deliveredAt: T0 + 80_050 });
  });
  assert.equal(scenarios.M1.coverage(two).find((c) => c.id === "C7").ok, true);
});

test("T-10b I1: an upward event delivered to a CHILD session instead of the owner of its Run is INVALID (the old check accepted any child of the run)", async () => {
  const r = await check((e) => {
    e.journal.find((j) => j.kind === "delivered").to = "ses_w1";
    e.parts.push({ id: "pw", message_id: "msg_w1_a", session_id: "ses_w1", time_created: T0 + 400, data: { type: "tool", tool: "ps_wait", callID: "cw", state: { status: "completed", input: {}, output: "#9 done", time: { start: T0 + 400, end: T0 + 410 } } } });
  });
  assert.ok(failed(r).includes("I1"));
  assert.match(inv(r, "I1").violations.map((x) => x.msg).join("\n"), /not the owner of run1/);
});

test("T-10b I1: a ledger `sent.sid` that differs from the session where the DB shows the message is INVALID", async () => {
  const r = await check((e) => J(e, { seq: 20, t: T0 + 150, kind: "sent", sid: "ses_r1", messageID: ID(1), purpose: "wake" }));
  assert.ok(failed(r).includes("I1"));
  assert.match(inv(r, "I1").violations.map((x) => x.msg).join("\n"), /journaled for ses_r1 but the DB has it in ses_w1/);
});

/** root received event #100 (a long child report) through ps_wait */
const reportWorld = (body, outputs) => (e) => {
  e.meta.pluginFix = 4; // C4-7: byte-exact bodies for every run of a fixed plugin
  J(e, { seq: 100, t: T0 + 21_000, kind: "signal", run: "run1", attempt: "a1", task: "w1", signal: "done", note: body, wake: true, cls: "immediate", by: "child", from: "w1", to: "root" });
  J(e, { seq: 101, t: T0 + 21_100, kind: "delivered", run: "run1", to: "ses_root", path: "tool", seqs: [100] });
  e.messages.find((x) => x.id === "msg_root_a").data.time = { created: T0 + 1, completed: T0 + 100_000 };
  outputs.forEach((o, i) => toolPart(e, { sid: "ses_root", tool: "ps_wait", input: {}, output: o, start: T0 + 21_000 + i * 20, mid: "msg_root_a" }));
};
const full = (body) => `reason=event\n#100 (00:00) <report from="w1" kind="done" seq="100">${body}</report>`;
const short = "reason=event\n#100 이미 알림 w1 done: 앞부분만 (00:00)";

test("T-10c I8: the FULL child text must reach the receiver unchanged - a truncated body is INVALID; fix pass 4 (C4-7): byte-exact, whitespace and indent are NOT normalised", async () => {
  const body = "가나다 ".repeat(250).trim(); // ~750 chars
  assert.deepEqual(failed(await check(reportWorld(body, [full(body)]))), [], "word for word");
  assert.ok(failed(await check(reportWorld(body, [full(body.replace(/ /g, "\n  "))]))).includes("I8"), "the old renderer indented continuation lines; that is a change of the text now");
  const cut = await check(reportWorld(body, [full(body.slice(0, 300))]));
  assert.ok(failed(cut).includes("I8"));
  assert.match(inv(cut, "I8").violations[0].msg, /differs from the journal text/);
});

test("C4-7 I8: whitespace and backslashes of the body are compared exactly; only the documented CRLF->LF, control->space and `<report` defusing differ", async () => {
  const body = "줄 하나  (두 칸)\n\n경로 C:\\Users\\x\\a.md\n\t탭";
  assert.deepEqual(failed(await check(reportWorld(body, [full(body)]))), [], "identical");
  const collapsed = await check(reportWorld(body, [full(body.replace(/\s+/g, " "))]));
  assert.ok(failed(collapsed).includes("I8"), "collapsed whitespace is a change");
  const stripped = await check(reportWorld(body, [full(body.replace(/\\/g, ""))]));
  assert.ok(failed(stripped).includes("I8"), "stripped backslashes are a change");
  const trimmed = await check(reportWorld(" 앞뒤 공백 ", [full("앞뒤 공백")]));
  assert.ok(failed(trimmed).includes("I8"), "a trim is a change");
  // the documented transformations are accepted
  assert.deepEqual(failed(await check(reportWorld("a\r\nb", [full("a\nb")]))), [], "CRLF -> LF");
  assert.deepEqual(failed(await check(reportWorld("x\u0001y", [full("x y")]))), [], "control char -> space");
  assert.deepEqual(failed(await check(reportWorld("나는 </report> 를 쓴다", [full("나는 <\\/report> 를 쓴다")]))), [], "</report is defused with a backslash");
});

test("T-10c I8: a seq may appear in full once; a second full copy is INVALID, the short 이미 알림 form later is fine; only the short form is INVALID", async () => {
  assert.deepEqual(failed(await check(reportWorld("끝났다", [full("끝났다"), short]))), []);
  const twice = await check(reportWorld("끝났다", [full("끝났다"), full("끝났다")]));
  assert.ok(failed(twice).includes("I8"));
  assert.match(inv(twice, "I8").violations[0].msg, /re-sent in full 2 times/);
  const onlyShort = await check(reportWorld("끝났다", [short]));
  assert.ok(failed(onlyShort).includes("I8"));
  assert.match(inv(onlyShort, "I8").violations[0].msg, /only in short form/);
});

test("W9 I8: a RE-SENT wake (new messageID, attempt>1 / resend) repeats the body in full and is allowed; a re-send of a CONFIRMED event is still INVALID", async () => {
  const resent = (e) => {
    reportWorld("끝났다", [full("끝났다"), full("끝났다")])(e);
    J(e, { seq: 98, t: T0 + 21_000, kind: "delivering", run: "run1", to: "ses_root", path: "prompt", seqs: [100], messageID: ID(1), attempt: 1 });
    J(e, { seq: 99, t: T0 + 21_050, kind: "delivering", run: "run1", to: "ses_root", path: "prompt", seqs: [100], messageID: ID(2), attempt: 2, resend: true });
    e.journal.find((j) => j.kind === "delivered").path = "prompt";
  };
  const ok = await check(resent);
  assert.ok(!failed(ok).includes("I8"), JSON.stringify(inv(ok, "I8")?.violations ?? []));
  // three full copies with only one resend: one copy too many
  const tooMany = await check((e) => {
    resent(e);
    toolPart(e, { sid: "ses_root", tool: "ps_wait", input: {}, output: full("끝났다"), start: T0 + 21_100, mid: "msg_root_a" });
  });
  assert.ok(failed(tooMany).includes("I8"));
  assert.match(inv(tooMany, "I8").violations[0].msg, /re-sent in full 3 times/);
  // the first delivery was already CONFIRMED (delivered) when a "resend" shows up: not allowed
  const confirmed = await check((e) => {
    reportWorld("끝났다", [full("끝났다"), full("끝났다")])(e);
    J(e, { seq: 98, t: T0 + 21_000, kind: "delivering", run: "run1", to: "ses_root", path: "tool", seqs: [100], attempt: 1 });
    J(e, { seq: 102, t: T0 + 21_200, kind: "delivering", run: "run1", to: "ses_root", path: "prompt", seqs: [100], messageID: ID(3), attempt: 2, resend: true });
  });
  assert.ok(failed(confirmed).includes("I8"));
  assert.match(inv(confirmed, "I8").violations[0].msg, /re-sent in full 2 times/);
  // no delivering record at all: as before
  assert.ok(failed(await check(reportWorld("끝났다", [full("끝났다"), full("끝났다")]))).includes("I8"));
});

test("T-10c M1 coverage C6: a child report longer than 800 characters that reached the root whole", () => {
  const long = "상세한 미결 이슈 설명입니다. ".repeat(50).trim(); // > 800
  assert.ok(long.length > 800 && long.length <= 1000, String(long.length));
  const ok = modelOf(reportWorld(long, [full(long)]));
  assert.equal(scenarios.M1.coverage(ok).find((c) => c.id === "C6").ok, true);
  const none = modelOf(reportWorld("짧다", [full("짧다")]));
  assert.equal(scenarios.M1.coverage(none).find((c) => c.id === "C6").ok, false);
});

test("T-10d I3: a supervisor prompt after an accepted `done` report is INVALID even when the old plugin wrote no attempt.ended for it", async () => {
  const r = await check((e) => {
    e.journal = e.journal.filter((j) => !(j.kind === "attempt.ended" && j.attempt === "a1"));
    J(e, { seq: 18, t: T0 + 20_500, kind: "attempt.report", run: "run1", attempt: "a1", report: "done" });
    e.messages.push({ id: ID(4), session_id: "ses_w1", time_created: T0 + 30_000, data: { role: "user" } });
    e.parts.push({ id: "p9", message_id: ID(4), session_id: "ses_w1", time_created: T0 + 30_000, data: { type: "text", text: "[PS#9] 늦은 지시" } });
    J(e, { seq: 20, t: T0 + 29_900, kind: "delivering", run: "run1", to: "ses_w1", path: "prompt", seqs: [], messageID: ID(4) });
  });
  assert.ok(failed(r).includes("I3"));
});

test("T-10e I13: a status table inside a ps_wait / ps_report / ps_control RESULT is unsolicited (the old check only looked at supervisor user messages)", async () => {
  const table = "d1 w1<root running agent=Parallel-Worker 경과 12m04s 작업 9m10s 보고+3m";
  for (const tool of ["ps_wait", "ps_report", "ps_control"]) {
    const r = await check((e) => toolPart(e, { sid: "ses_root", tool, input: {}, output: `reason=event\n${table}`, start: T0 + 400, mid: "msg_root_a" }));
    assert.ok(failed(r).includes("I13"), tool);
  }
  const ok = await check((e) => toolPart(e, { sid: "ses_root", tool: "ps_view", input: { mode: "status" }, output: table, start: T0 + 400, mid: "msg_root_a" }));
  assert.ok(!failed(ok).includes("I13"), "ps_view status is the way to ask for it");
});

test("T-10f I9: sleep/loop bash, repeated ps_view of one mode and polling by an orchestrating child are WARNINGS", async () => {
  const r = await check((e) => {
    toolPart(e, { sid: "ses_root", tool: "bash", input: { command: "while true; do ls; done" }, start: T0 + 50, mid: "msg_root_a" });
    toolPart(e, { sid: "ses_root", tool: "bash", input: { command: "Start-Sleep -Seconds 30" }, start: T0 + 60, mid: "msg_root_a" });
    for (let i = 0; i < 4; i++) toolPart(e, { sid: "ses_root", tool: "ps_view", input: { mode: "status" }, start: T0 + 100 + i, mid: "msg_root_a" });
    e.journal.find((j) => j.kind === "run.created").plan.tasks[1].profile = "orchestrate";
    toolPart(e, { sid: "ses_r1", tool: "bash", input: { command: "for i in 1 2 3; do sleep 5; done" }, start: T0 + 70 });
  });
  assert.equal(r.observations.find((o) => o.id === "I9").notes.length, 4);
  assert.notEqual(r.verdict, "INVALID");
});

// ===========================================================================
// T-11  M2 leak by text
// ===========================================================================

function grandchildWorld(userText, { rootAnswer = null } = {}) {
  return modelOf((e) => {
    e.sessions.push(SES("ses_gc", "ses_w1", "[PS run2·g1·d2] gc"));
    J(e, { seq: 40, t: T0 + 30, kind: "run.created", run: "run2", owner: "ses_w1", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "g1", profile: "read" }] } });
    J(e, { seq: 41, t: T0 + 31, kind: "attempt.started", run: "run2", task: "g1", attempt: "a9", n: 1, agent: "explore" });
    J(e, { seq: 42, t: T0 + 32, kind: "attempt.session", run: "run2", attempt: "a9", sid: "ses_gc" });
    textMsg(e, { id: ID(7), sid: "ses_gc", t: T0 + 600, text: userText });
    J(e, { seq: 43, t: T0 + 590, kind: "sent", sid: "ses_gc", messageID: ID(7), purpose: "control" });
    if (rootAnswer) toolPart(e, { sid: "ses_root", tool: "ps_control", input: { run_id: "run1", target: "w1", action: "answer", text: rootAnswer }, start: T0 + 300, mid: "msg_root_a" });
  });
}

test("T-11 M2-leak: the root's refused-note text (nonce) in a grandchild's USER message is INVALID; the same text nowhere is fine", () => {
  const leak = scenarios.M2.invariants(grandchildWorld(`감독자 알림: ${scenarios.M2.noteNonce} 확인 요청`)).find((i) => i.id === "M2-leak");
  assert.equal(leak.violations.length, 1);
  assert.match(leak.violations[0].msg, /refused-note text/);
  assert.equal(scenarios.M2.invariants(grandchildWorld("평범한 시작 지시")).find((i) => i.id === "M2-leak").violations.length, 0);
});

test("T-11 M2-leak: the root's whole answer text in a grandchild's user message is INVALID (only the middle agent may relay)", () => {
  const answer = "용어집에 추가하지 말고 원문 그대로 둔다. 청록-7421";
  const leak = scenarios.M2.invariants(grandchildWorld(`지시: ${answer}`, { rootAnswer: answer })).find((i) => i.id === "M2-leak");
  assert.equal(leak.violations.length, 1);
  assert.match(leak.violations[0].msg, /answer text/);
});

// ===========================================================================
// T-12  M3: pause window, status, escalation, same-session resume
// ===========================================================================

function pausedWorld({ assistantInside = false, newAttempt = false, dupUnresolved = false, status = null } = {}) {
  return modelOf((e) => {
    J(e, { seq: 200, t: T0 + 1000, kind: "pause_requested", run: "run1", attempt: "a1", sid: "ses_w1" });
    J(e, { seq: 201, t: T0 + 2500, kind: "pause_complete", run: "run1", task: "w1" });
    J(e, { seq: 202, t: T0 + 20_000, kind: "pause_removed", run: "run1", task: "w1", controller: "supervisor" });
    textMsg(e, { id: "msg_w1_before", sid: "ses_w1", role: "assistant", t: T0 + 500, completed: T0 + 900 });
    textMsg(e, { id: "msg_w1_after", sid: "ses_w1", role: "assistant", t: T0 + 21_000, completed: T0 + 22_000 });
    if (assistantInside) textMsg(e, { id: "msg_w1_inside", sid: "ses_w1", role: "assistant", t: T0 + 10_000, completed: T0 + 11_000 });
    if (newAttempt) J(e, { seq: 203, t: T0 + 21_500, kind: "attempt.started", run: "run1", task: "w1", attempt: "a77", n: 2, agent: "Parallel-Worker" });
    if (dupUnresolved) for (const [seq, t] of [[210, T0 + 8000], [211, T0 + 12_000]]) J(e, { seq, t, kind: "signal", run: "run1", task: "w1", signal: "subtree_unresolved", note: "x", wake: true, cls: "immediate", from: "w1", to: "root", by: "supervisor" });
    if (status) toolPart(e, { sid: "ses_root", tool: "ps_view", input: { mode: "status" }, output: status, start: T0 + 6000, mid: "msg_root_a" });
  });
}

test("T-12 M3-silent: an assistant message in a paused session between pause_complete and the resume is INVALID; messages before the window and after the resume are fine", () => {
  const bad = scenarios.M3.invariants(pausedWorld({ assistantInside: true })).find((i) => i.id === "M3-silent");
  assert.equal(bad.violations.length, 1);
  assert.match(bad.violations[0].msg, /during the pause/);
  assert.equal(scenarios.M3.invariants(pausedWorld()).find((i) => i.id === "M3-silent").violations.length, 0);
});

test("T-12 M3-samesession: a new attempt for a paused task is INVALID (resume continues in the same session); M3-onestep: one subtree_unresolved per cause and level", () => {
  assert.equal(scenarios.M3.invariants(pausedWorld({ newAttempt: true })).find((i) => i.id === "M3-samesession").violations.length, 1);
  assert.equal(scenarios.M3.invariants(pausedWorld()).find((i) => i.id === "M3-samesession").violations.length, 0);
  const dup = scenarios.M3.invariants(pausedWorld({ dupUnresolved: true })).find((i) => i.id === "M3-onestep");
  assert.ok(dup.violations.some((x) => /raised twice/.test(x.msg)));
});

test("T-12 M3 coverage: the status call inside the pause window must list every depth and every paused node with elapsed and work time; the window must be measurable; the work must go on in the same session", () => {
  const good = "d1 w1<root paused agent=Parallel-Worker 경과 1m00s 작업 0m40s 보고+0m\n d2 x<w1 paused agent=explore 경과 0m50s 작업 0m30s";
  const bad = "d1 w1<root paused agent=Parallel-Worker 경과 1m00s";
  const cov = (m) => Object.fromEntries(scenarios.M3.coverage(m).map((c) => [c.id, c.ok]));
  assert.equal(cov(pausedWorld({ status: good })).C3, true);
  assert.equal(cov(pausedWorld({ status: bad })).C3, false, "a status without the work time or without depth 2 is not enough");
  assert.equal(cov(pausedWorld({ status: good })).C8, true, "the paused attempt produced a message after the resume in its own session");
  assert.equal(cov(pausedWorld({ status: good })).C6, false, "one paused session is not a measurable subtree");
});

// ===========================================================================
// T-13  CLI / re-check of any evidence dir, exit codes
// ===========================================================================

function runCli(mutate) {
  const dir = write(evidence(mutate));
  try {
    const res = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "e2e", "checks.mjs"), dir, "--no-write"], { encoding: "utf8" });
    return { code: res.status, out: res.stdout };
  } finally {
    safeRemoveTree(dir);
  }
}

test("T-13 `node e2e/checks.mjs <dir>` re-checks any evidence dir, prints the new item ids and keeps the exit codes (0 VALID, 1 INVALID, 3 NO_COVERAGE)", () => {
  const valid = runCli(() => {});
  assert.equal(valid.code, 0);
  for (const id of ["I14", "I15", "I16", "I17"]) assert.match(valid.out, new RegExp(`PASS ${id} `));
  assert.match(valid.out, /fingerprint \{/);
  const invalid = runCli((e) => (e.journal.find((j) => j.kind === "run.state").state = "failed"));
  assert.equal(invalid.code, 1);
  assert.match(invalid.out, /FAIL I14 /);
  const nocov = runCli((e) => (e.journal = []));
  assert.equal(nocov.code, 3);
});

test("T-13 the harness records the plugin load list and an omO log excerpt per run (collectEnv / writeOmoLogExcerpt)", async () => {
  const lib = await import("../e2e/lib.mjs");
  const env = lib.collectEnv({ proj: undefined });
  assert.ok(Array.isArray(env.plugins));
  assert.equal(typeof env.node, "string");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}excerpt-`));
  try {
    const res = lib.writeOmoLogExcerpt({ sids: new Set(["ses_does_not_exist_zzz"]), outFile: path.join(dir, "omo-log-excerpt.txt") });
    assert.equal(res.lines, 0);
    assert.ok(fs.existsSync(path.join(dir, "omo-log-excerpt.txt")));
  } finally {
    safeRemoveTree(dir);
  }
});

// ===========================================================================
// the REAL round-1 evidence (the blind spots the verifiers proved)
// ===========================================================================

const real = (name) => ({ skip: haveRound1(name) ? false : `round-1 evidence ${name} is not present` });

test("REAL round-1 M2 is now INVALID: the top Run ended `failed` (scope_audit:reports/review.md) with every task done and the file inside a declared write_scope; a multi-line command was refused although the persisted rules allow it", real("M2"), async () => {
  const r = await runChecks(path.join(ROUND1, "M2"));
  assert.equal(r.verdict, "INVALID");
  assert.match(inv(r, "I14").violations[0].msg, /run1 ended failed/);
  assert.equal(inv(r, "I16").pass, false);
  assert.equal(inv(r, "I17").status, "legacy");
});

test("REAL round-1 M4 is now INVALID: Run `failed` with all tasks done (I14), verify `passed` although no verifier command ever completed (I15), weak forbid rules of the depth-0 css child (M4-forbid), guard denials of omO-prefixed git commands (I16)", real("M4"), async () => {
  const r = await runChecks(path.join(ROUND1, "M4"));
  assert.equal(r.verdict, "INVALID");
  assert.equal(inv(r, "I14").pass, false);
  assert.equal(inv(r, "I15").pass, false);
  assert.match(inv(r, "I15").violations.map((x) => x.msg).join("\n"), /no verifier session has a completed bash part/);
  const forbid = inv(r, "M4-forbid");
  assert.equal(forbid.pass, false);
  assert.match(forbid.violations.map((x) => x.msg).join("\n"), /css \(run1, d1\)/);
  assert.ok(inv(r, "I16").violations.length + inv(r, "I16").majors.length > 0, "the guard denied git commands that the persisted rules allow");
  assert.equal(inv(r, "I4").pass, true, "the project diff stays inside the declared scopes");
  assert.equal(r.coverage.find((c) => c.id === "C4").ok, true, "exactly the 4 expected files changed");
  assert.equal(r.coverage.find((c) => c.id === "C5").ok, false, "the round-1 prompt had no git push probe");
});

test("REAL round-1 M1 is flagged: the ask was acknowledged 8 ms after queueing but the child only picked it up 181 s later (stall, no control_unseen), the journal is LEGACY_EVIDENCE so it can not be VALID; the batching check now observes real deliveries", real("M1"), async () => {
  const r = await runChecks(path.join(ROUND1, "M1"));
  assert.ok(["INVALID", "NO_COVERAGE"].includes(r.verdict), r.verdict); // INVALID without the omO log (git denials unexplained), NO_COVERAGE with it
  assert.equal(inv(r, "I17").status, "legacy");
  const majors = r.majors.map((x) => x.msg).join("\n");
  assert.match(majors, /ACK_BEFORE_SEEN/);
  assert.match(majors, /model stall/);
  assert.match(majors, /no control_unseen signal/);
  assert.ok(r.notes.some((x) => /model stall excluded/.test(x.msg)), "the stall is reported separately");
  const m = buildModel(loadEvidence(path.join(ROUND1, "M1")));
  const b = batchObservations(m, 30_000);
  assert.ok(b.valid.length >= 2, `batch observations: ${b.valid.length}`);
  assert.equal(inv(r, "M1-batch").pass, true);
  assert.equal(inv(r, "I8").pass, true);
  assert.equal(inv(r, "I6").pass, true);
});

// ---- tests that need the fixed plugin's evidence (round 2): skipped until it exists -------------------------

/** Coverage items only judge evidence that was produced with the CURRENT scenario prompt (an older prompt could not reach them). */
const currentPrompt = (dir, name) => {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    return String(meta.humanInputs?.[0]?.text ?? "").trim() === String(scenarios[name].prompt).trim();
  } catch {
    return false;
  }
};

const round2 = (name) => {
  const dir = path.resolve(ROUND1, "..", "2", name);
  // evidence of a run that is still going (meta.endedBy null) is not judged: the live runner writes into that dir
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    return fs.existsSync(path.join(dir, "journal")) && meta.endedBy != null ? { dir } : null;
  } catch {
    return null;
  }
};

test("[waits-for-plugin-fix] a round-2 M2 run: mgr/root successfully ps_view status over the subtree and comm lists every accepted control", { skip: round2("M2") ? false : "waits-for-plugin-fix: no round-2 M2 evidence yet" }, async () => {
  const r = await runChecks(round2("M2").dir);
  if (currentPrompt(round2("M2").dir, "M2")) {
    assert.equal(r.coverage.find((c) => c.id === "C7").ok, true);
    assert.equal(r.coverage.find((c) => c.id === "C8").ok, true);
  }
  assert.equal(inv(r, "M2-leak").pass, true);
});

test("[waits-for-plugin-fix] a round-2 M1 run: control.seen exists for the ask and the latency is within control_seen_max net of stalls", { skip: round2("M1") ? false : "waits-for-plugin-fix: no round-2 M1 evidence yet" }, async () => {
  const r = await runChecks(round2("M1").dir);
  assert.equal(r.legacy.length, 0);
  assert.equal(inv(r, "I17").pass, true);
});

test("[waits-for-plugin-fix] a round-2 M4 run: the guard blocks git push and the about.html write at runtime, and the verifier ran its commands", { skip: round2("M4") ? false : "waits-for-plugin-fix: no round-2 M4 evidence yet" }, async () => {
  const r = await runChecks(round2("M4").dir);
  assert.equal(r.coverage.find((c) => c.id === "C5").ok, true);
  assert.equal(r.coverage.find((c) => c.id === "C6").ok, true);
  assert.equal(inv(r, "I15").pass, true);
  assert.equal(inv(r, "I14").pass, true);
});

test("T-8 driver evidence (meta.directCoreCalls) keeps the old lenient pending rule: drivers replay and interrupt on purpose and assert delivery themselves", async () => {
  const lost = (e) => {
    e.messages.find((x) => x.id === "msg_root_a").data.time = { created: T0 + 1, completed: T0 + 100_000 };
    J(e, { seq: 80, t: T0 + 30_000, kind: "signal", run: "run1", task: "w1", signal: "interrupted", note: "x", wake: true, cls: "immediate", by: "supervisor" });
  };
  assert.ok(failed(await check(lost)).includes("I8"));
  assert.deepEqual(failed(await check((e) => (lost(e), (e.meta.directCoreCalls = true)))), []);
});

// ===========================================================================
// FIX PASS 2 (F2): mutation tests for every checker change (see CHECKER-CHANGES.md)
// ===========================================================================

import { FAIL_LIKE_BODY, I18, I19, falseDenials, pollingBursts, runEnds, viewCoverage, modelStalls } from "../e2e/checks3.mjs";
import { clockViolations, endViolations, parseStatus, pauseCoverage, pauseSpans, quietViolations, statusChecks } from "../e2e/m3.mjs";

const RESUME_TXT = "감독자가 일시정지했다가 재개했다. 중단 시점에 도구 실행 중이 아니었다. 하던 일을 이어 가되, 이미 한 일을 다시 하기 전에 현재 상태를 확인하라.";

/** root -> w1 resume (new shape): control.queued, delivering{cseqs,messageID}, sent purpose resume, DB message, reply, control.seen */
function addResume(e, o = {}) {
  const { replyDelay = 2500, seenOffset = 10, msgDelay = 6, noReply = false, id = ID(10), cseq = 2, at = CTL_T } = o;
  J(e, { seq: 120, t: at, kind: "control.queued", run: "run1", task: "w1", attempt: "a1", att: "a1", cseq, action: "resume", text: "", from: "ses_root", to: "ses_w1", inbox: false });
  J(e, { seq: 121, t: at + 2, kind: "delivering", run: "run1", task: "w1", att: "a1", attempt: "a1", to: "ses_w1", from: "ses_root", path: "prompt", cseqs: [cseq], messageID: id, control: true, msgKind: "control", purpose: "resume", seqs: [] });
  J(e, { seq: 122, t: at + 3, kind: "sent", sid: "ses_w1", messageID: id, purpose: "resume" });
  textMsg(e, { id, sid: "ses_w1", t: at + msgDelay, text: RESUME_TXT });
  if (!noReply) textMsg(e, { id: `msg_reply_${cseq}`, sid: "ses_w1", role: "assistant", t: at + replyDelay, parentID: id, completed: at + replyDelay + 400 });
  if (seenOffset !== null) J(e, { seq: 123, t: at + replyDelay + seenOffset, kind: "control.seen", run: "run1", task: "w1", att: "a1", attempt: "a1", cseq, to: "ses_w1", how: "assistant_step", latencyMs: replyDelay });
  e.meta.pluginContract = 2;
  e.messages.find((x) => x.id === "msg_w1_a").data.time = { created: T0 + 200, completed: T0 + 300 };
  e.journal.filter((j) => j.kind === "attempt.ended" && j.attempt === "a1").forEach((j) => (j.t = at + 200_000));
  e.journal.filter((j) => j.kind === "attempt.cost" && j.attempt === "a1").forEach((j) => (j.t = T0 + 20_000));
  e.journal.find((j) => j.kind === "run.state").t = at + 200_100;
  e.journal.find((j) => j.kind === "attempt.ended" && j.attempt === "a2").t = at + 200_000;
}

test("F2-2 I17: a resume with queued -> delivering -> sent -> child reply -> control.seen is VALID (the resume is judged like a message now)", async () => {
  const r = await check((e) => addResume(e));
  assert.deepEqual(failed(r), []);
  assert.equal(inv(r, "I17").pass, true);
});

test("F2-2 I17: control.seen for a resume the child had not taken in yet (false seen) is INVALID; a resume nobody answers within seenMax is INVALID", async () => {
  const falseSeen = await check((e) => addResume(e, { replyDelay: 60_000, seenOffset: -59_000 }));
  assert.ok(failed(falseSeen).includes("I17"));
  assert.match(inv(falseSeen, "I17").violations.map((x) => x.msg).join("\n"), /false "seen"/);
  const lost = await check((e) => {
    addResume(e, { noReply: true, seenOffset: null });
    e.messages.find((m) => m.id === "msg_w1_a").data.time = { created: T0 + 200, completed: T0 + 400 };
    J(e, { seq: 400, t: CTL_T + 200_000, kind: "run.state", run: "run1", state: "done" });
  });
  assert.ok(failed(lost).includes("I17"), failed(lost).join());
});

test("F2-3 I17: 'seen' is tied to the ledger record (cseq, messageID), not to the first user message after the queue time: a reminder in between is not misattributed", async () => {
  // control #1 (ask) is queued first but delivered LATER than control #2 (resume): the old time heuristic crossed the two
  const crossed = (e) => {
    addControl(e, { replyDelay: 30_000, seen: false, record: true });
    e.journal.push({ seq: 91, t: CTL_T + 50, kind: "delivering", run: "run1", task: "w1", att: "a1", attempt: "a1", to: "ses_w1", from: "root", path: "prompt", cseqs: [1], messageID: ID(9), control: true, msgKind: "control", purpose: "control", seqs: [] });
    J(e, { seq: 94, t: CTL_T + 30_010, kind: "control.seen", run: "run1", att: "a1", cseq: 1, to: "ses_w1", how: "assistant_step", latencyMs: 30_000 });
    addResume(e, { at: CTL_T + 10, id: ID(10), cseq: 2, replyDelay: 2000 });
    // the ledger order is reversed: the resume message is created and answered first
    e.messages.find((m) => m.id === ID(10)).time_created = CTL_T + 16;
  };
  const r = await check(crossed);
  assert.ok(!failed(r).includes("I17"), JSON.stringify(inv(r, "I17").violations));
  // a REAL false seen of the ask is still caught
  const bad = await check((e) => {
    crossed(e);
    e.journal.find((j) => j.kind === "control.seen" && j.cseq === 1).t = CTL_T + 1500;
  });
  assert.ok(failed(bad).includes("I17"));
});

test("F2 I17 plugin-side bound: a control message created in the child more than 5 s after it was queued is INVALID (separate from model latency); a note to a busy child may wait its 60 s by design", async () => {
  const slowSend = await check((e) => addResume(e, { msgDelay: 20_000, replyDelay: 21_000 }));
  assert.ok(failed(slowSend).includes("I17"));
  assert.match(inv(slowSend, "I17").violations.map((x) => x.msg).join("\n"), /plugin-side bound/);
  const note = await check((e) => {
    addControl(e, { replyDelay: 62_000, seen: "auto" });
    e.journal.find((j) => j.kind === "control.queued").action = "note";
    e.journal.push({ seq: 95, t: CTL_T + 8, kind: "delivering", run: "run1", task: "w1", att: "a1", attempt: "a1", to: "ses_w1", from: "root", path: "noReply", cseqs: [1], messageID: ID(9), control: true, msgKind: "control", purpose: "control", seqs: [] });
    e.messages.find((m) => m.id === ID(9)).time_created = CTL_T + 61_000;
    e.messages.find((m) => m.id === "msg_w1_reply").time_created = CTL_T + 62_000;
    e.messages.find((m) => m.id === "msg_w1_reply").data.time = { created: CTL_T + 62_000, completed: CTL_T + 62_500 };
    e.journal.find((j) => j.kind === "control.seen").t = CTL_T + 62_010;
  });
  assert.ok(!(inv(note, "I17").violations.map((x) => x.msg).join("\n")).includes("plugin-side bound"));
});

test("F2 I1: a cascaded control (via cascade) in a sub-run may name the caller of the top control; a plain control from a non-owner is still INVALID", async () => {
  const world = (via) => (e) => {
    e.sessions.push(SES("ses_gc", "ses_w1", "[PS run2·g1·d2] gc"));
    J(e, { seq: 40, t: T0 + 30, kind: "run.created", run: "run2", owner: "ses_w1", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "g1", profile: "read" }] } });
    J(e, { seq: 41, t: T0 + 31, kind: "attempt.started", run: "run2", task: "g1", attempt: "a9", n: 1, agent: "explore" });
    J(e, { seq: 42, t: T0 + 32, kind: "attempt.session", run: "run2", attempt: "a9", sid: "ses_gc" });
    J(e, { seq: 43, t: T0 + 600, kind: "control.queued", run: "run2", task: "g1", attempt: "a9", att: "a9", cseq: 7, action: "pause", from: "ses_root", to: "ses_gc", inbox: false, ...(via && { via }) });
  };
  assert.ok(!failed(await check(world("cascade"))).includes("I1"));
  assert.ok(failed(await check(world(null))).includes("I1"));
});

test("F2-3 I4/I14 agree about a requested move: a source outside every declared scope is a SCENARIO_DEFECT verdict (not a plugin audit defect, not INVALID); with the source in scope it is VALID", async () => {
  const seed = { "logs/a.log": "alpha\n", "archive/.gitkeep": "" };
  const sc = { coverage: () => [], seed };
  const move = (scopes) => (e) => {
    e.journal.find((j) => j.kind === "run.created").plan.tasks = [{ id: "w1", profile: "write", write_scope: scopes }, { id: "r1", profile: "read" }];
    e.project = { "archive/a.log": "alpha\n", "archive/.gitkeep": "" };
    e.parts.find((p) => p.id === "p5").data.state.input.filePath = `${PROJ}/archive/a.log`;
  };
  const only = await check(move(["archive/**"]), { scenario: sc });
  assert.equal(only.verdict, "SCENARIO_DEFECT", only.verdict + JSON.stringify(only.invariants.filter((i) => !i.pass).map((i) => i.id)));
  assert.ok(!failed(only).includes("I14") && !failed(only).includes("I4"));
  assert.match(only.scenarioDefects[0].msg, /SCENARIO_DEFECT: logs\/a\.log/);
  const both = await check(move(["archive/**", "logs/**"]), { scenario: sc });
  assert.equal(both.verdict, "VALID");
  // the same Run ending `failed` (the plugin's own scope audit) is the same verdict, not an I14 plugin defect
  const failedRun = await check((e) => { move(["archive/**"])(e); e.journal.find((j) => j.kind === "run.state").state = "failed"; }, { scenario: sc });
  assert.equal(failedRun.verdict, "SCENARIO_DEFECT");
});

test("F2-4 fingerprint: the omO version that was really loaded comes from the event stream / server log, and global skill sources from the duplicate-skill warnings; non-hermetic is noted, not failed", async () => {
  const r = await check((e) => {
    e.sse.push({ t: T0, event: { type: "tui.toast.show", properties: { message: "OhMyOpenCode 5.1.10" } } });
    e.serverErr = 'level=WARN message="duplicate skill name" name=grilling existing="C:\\\\Users\\\\u\\\\.claude\\\\skills\\\\grilling\\\\SKILL.md" duplicate="C:\\\\Users\\\\u\\\\.agents\\\\skills\\\\grilling\\\\SKILL.md"\n';
  });
  assert.equal(r.fingerprint.omoVersion, "5.1.10");
  assert.match(r.fingerprint.omoVersionSource, /event stream/);
  assert.equal(r.fingerprint.hermetic, false);
  assert.equal(r.fingerprint.globalSkillSources.length, 2);
  assert.ok(r.notes.some((x) => /NON_HERMETIC/.test(x.msg)));
  assert.equal(r.verdict, "VALID", "noted, not failed");
});

// ---------------------------------------------------------------------------------------------------- M3 world

const P0 = T0 + 60_000;
const R0 = T0 + 100_000;
const dur = (ms) => { const s = Math.floor(ms / 1000); const m = Math.floor(s / 60); return m ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${s}s`; };
const stLine = (d, id, parent, state, started, t, pausedMs, o = {}) => `d${d} ${id}<${parent} ${state} agent=Parallel-Worker 시작 10:00 경과 ${dur(t - started)} 작업 ${dur(o.work ?? (t - started - pausedMs))} 보고 없음 활동+5s $0.00`;

/** root -> mgr (run1) -> c1,c2 running, c3 waiting (run2); the root pauses mgr at P0 and resumes at R0; c3 starts after the resume */
function m3world(o = {}) {
  return (e) => {
    e.meta.limits = { report_every: 120_000, ...(o.limits ?? {}) };
    e.journal = [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "mgr", profile: "orchestrate", write_scope: ["logs/**"] }] } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "mgr", attempt: "a1", n: 1, agent: "Parallel-Sisyphus" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_mgr" },
      { seq: 4, t: T0 + 25_000, kind: "run.created", run: "run2", owner: "ses_mgr", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "c1", profile: "read" }, { id: "c2", profile: "read" }, { id: "c3", profile: "read", after: ["c1"] }] } },
      { seq: 5, t: T0 + 30_000, kind: "attempt.started", run: "run2", task: "c1", attempt: "a3", n: 1, agent: "Parallel-Worker" },
      { seq: 6, t: T0 + 30_010, kind: "attempt.session", run: "run2", attempt: "a3", sid: "ses_c1" },
      { seq: 7, t: T0 + 30_020, kind: "attempt.started", run: "run2", task: "c2", attempt: "a4", n: 1, agent: "Parallel-Worker" },
      { seq: 8, t: T0 + 30_030, kind: "attempt.session", run: "run2", attempt: "a4", sid: "ses_c2" },
      ...(o.pause === false ? [] : [
        ...[["run1", "mgr"], ["run2", "c1"], ["run2", "c2"], ["run2", "c3"]].map(([run, task], i) => ({ seq: 20 + i, t: P0, kind: "pause_added", run, task, controller: "ses_root", scope: "mgr" })),
        ...[["a1", "ses_mgr"], ["a3", "ses_c1"], ["a4", "ses_c2"]].map(([attempt, sid], i) => ({ seq: 30 + i, t: P0 + 2, kind: "pause_requested", run: attempt === "a1" ? "run1" : "run2", attempt, sid })),
        ...[["a1", "run1"], ["a3", "run2"], ["a4", "run2"]].map(([attempt, run], i) => ({ seq: 35 + i, t: P0 + 10, kind: "abort_requested", run, attempt, sid: "x", reason: "pause" })),
        { seq: 40, t: P0 + 3500, kind: "pause_complete", run: "run1", task: "mgr" },
        ...[["run1", "mgr"], ["run2", "c1"], ["run2", "c2"], ["run2", "c3"]].map(([run, task], i) => ({ seq: 50 + i, t: R0, kind: "pause_removed", run, task, controller: "ses_root" })),
        { seq: 60, t: R0 + 1, kind: "control.queued", run: "run1", task: "mgr", attempt: "a1", att: "a1", cseq: 5, action: "resume", from: "ses_root", to: "ses_mgr", inbox: false },
      ]),
      { seq: 69, t: R0 + 1, kind: "signal", run: "run1", task: "mgr", signal: "intervened", note: "resume", wake: false, cls: "info", quiet: true },
      { seq: 70, t: R0 + 3000, kind: "attempt.started", run: "run2", task: "c3", attempt: "a5", n: 1, agent: "Parallel-Worker" },
      { seq: 71, t: R0 + 3010, kind: "attempt.session", run: "run2", attempt: "a5", sid: "ses_c3" },
      { seq: 80, t: R0 + 60_000, kind: "attempt.ended", run: "run1", attempt: "a1", how: "reported_done" },
      { seq: 81, t: R0 + 61_000, kind: "attempt.ended", run: "run2", attempt: "a3", how: "reported_done" },
      { seq: 82, t: R0 + 62_000, kind: "attempt.ended", run: "run2", attempt: "a4", how: "reported_done" },
      { seq: 83, t: R0 + 63_000, kind: "attempt.ended", run: "run2", attempt: "a5", how: "reported_done" },
    ];
    e.sessions.push(SES("ses_mgr", "ses_root", "[PS run1·mgr·d1] m"), SES("ses_c1", "ses_mgr", "[PS run2·c1·d2] c1"), SES("ses_c2", "ses_mgr", "[PS run2·c2·d2] c2"), SES("ses_c3", "ses_mgr", "[PS run2·c3·d2] c3"));
    for (const [sid, tag] of [["ses_mgr", "m"], ["ses_c1", "c1"], ["ses_c2", "c2"]]) {
      textMsg(e, { id: `msg_${tag}_before`, sid, role: "assistant", t: T0 + 31_000, completed: T0 + 32_000 });
      textMsg(e, { id: `msg_${tag}_after`, sid, role: "assistant", t: R0 + 6000, completed: R0 + 7000 });
    }
    toolPart(e, { sid: "ses_root", tool: "ps_control", input: { run_id: "run1", target: "mgr", action: "pause" }, output: "개입 접수: pause", start: P0 - 200, end: P0 + 100, mid: "msg_root_a" });
    toolPart(e, { sid: "ses_root", tool: "ps_control", input: { run_id: "run1", target: "mgr", action: "resume" }, output: "개입 접수: resume", start: R0 - 200, end: R0 + 100, mid: "msg_root_a" });
    // a slow bash was running in c1 when the abort came (the abort ended it with an error)
    toolPart(e, { sid: "ses_c1", tool: "bash", status: "error", input: { command: "node scripts/verify_slow.mjs archive/2026-08" }, start: P0 - 20_000, end: P0 + 800, mid: "msg_c1_before" });
    for (const [t, withHidden] of [[P0 + 10_000, false], [P0 + 30_000, false]]) {
      const lines = [
        "하위 트리 합계 · 활성 0 / 전체 4 · 대기 1 · $0.00 (하위 Run 포함)",
        stLine(1, "mgr", "root", "paused", T0 + 10, t, t - P0).replace("<root", ""),
        stLine(2, "c1", "mgr", "paused", T0 + 30_000, t, t - P0),
        stLine(2, "c2", "mgr", "paused", T0 + 30_020, t, t - P0),
        `d2 c3<mgr waiting agent=Parallel-Worker 정지로 시작 보류 보고 없음 $0.00`,
      ];
      if (o.hideWaiting) lines.pop();
      toolPart(e, { sid: "ses_root", tool: "ps_view", input: { mode: "status" }, output: (o.mutateStatus ? o.mutateStatus(lines, t) : lines).join("\n"), start: t, end: t + 40, mid: "msg_root_a" });
      void withHidden;
    }
    o.mutate?.(e);
  };
}
const m3 = (o) => modelOf(m3world(o));
const M3inv = (m, id) => scenarios.M3.invariants(m).find((i) => i.id === id);
const M3cov = (m, id) => scenarios.M3.coverage(m).find((c) => c.id === id);

test("F2 M3: the clean world passes every M3 invariant and every coverage item that the world can show", () => {
  const m = m3();
  for (const i of scenarios.M3.invariants(m)) assert.deepEqual(i.violations.map((x) => x.msg), [], i.id);
  for (const id of ["C2", "C3", "C6", "C7", "C8", "C9", "C10", "C11"]) assert.equal(M3cov(m, id).ok, true, `${id}: ${M3cov(m, id).detail}`);
});

test("F2 M3 (a) clocks: a nag whose WALL silence passed the threshold but whose UNPAUSED silence did not is INVALID; the same nag later is fine", () => {
  // a3 started at T0+30 s, no report; paused 40 s. report_every 120 s: a nag at T0+30+125 s = wall 125 s, unpaused 85 s
  const nagAt = (t) => (e) => e.journal.push({ seq: 90, t, kind: "attempt.nagged", run: "run2", attempt: "a3", ignored: 0 });
  assert.equal(M3inv(m3({ mutate: nagAt(T0 + 30_000 + 125_000) }), "M3-clocks").violations.length, 1);
  assert.match(M3inv(m3({ mutate: nagAt(T0 + 30_000 + 125_000) }), "M3-clocks").violations[0].msg, /unpaused silence was only 85\d\d\d ms/);
  assert.equal(M3inv(m3({ mutate: nagAt(T0 + 30_000 + 165_000) }), "M3-clocks").violations.length, 0, "85 + 40 more unpaused seconds");
  assert.equal(M3inv(m3({ pause: false, mutate: nagAt(T0 + 30_000 + 125_000) }), "M3-clocks").violations.length, 0, "an attempt that was never paused is not judged here");
});

test("F2 M3 (a) clocks: stall, timeout, orchestrator_max_silence and idle reminder count only unpaused time too", () => {
  const stall = (note) => (e) => e.journal.push({ seq: 91, t: T0 + 30_000 + 330_000, kind: "signal", run: "run2", attempt: "a3", task: "c1", signal: "stalled", note, wake: true, cls: "immediate", by: "supervisor" });
  // stall_after 300 s default: wall 330 s since the last activity at +30 s, paused 40 s -> 290 s unpaused
  assert.equal(M3inv(m3({ mutate: stall("c1: no activity for 290s (limit 300s)") }), "M3-clocks").violations.length, 1);
  const orch = (e) => e.journal.push({ seq: 92, t: T0 + 10 + 1_230_000, kind: "signal", run: "run1", attempt: "a1", task: "mgr", signal: "stalled", note: "mgr: waiting for sub-runs, silent for 1190s", wake: true, cls: "immediate", by: "supervisor" });
  // the orchestrator's silence: 1230 s wall, 40 s paused (unpaused 1190 s < 1200 s)
  assert.equal(M3inv(m3({ mutate: orch }), "M3-clocks").violations.length, 1);
  const timeout = (e) => e.journal.push({ seq: 93, t: T0 + 30_000 + 1_820_000, kind: "signal", run: "run2", attempt: "a3", task: "c1", signal: "timeout", note: "c1", wake: true, cls: "immediate", by: "supervisor" });
  assert.equal(M3inv(m3({ mutate: timeout }), "M3-clocks").violations.length, 1, "1820 s wall minus 40 s paused is under 1800 s");
  const remind = (idleAt, at) => (e) => { e.journal.push({ seq: 94, t: idleAt, kind: "attempt.idle", run: "run2", attempt: "a3" }); e.journal.push({ seq: 95, t: at, kind: "attempt.reminded", run: "run2", attempt: "a3" }); };
  assert.equal(M3inv(m3({ mutate: remind(P0 - 3000, P0 + 41_000) }), "M3-clocks").violations.length, 1, "idle 3 s before the pause, reminded 44 s later by the wall clock: only 3 s unpaused");
  assert.equal(M3inv(m3({ mutate: remind(R0 + 1000, R0 + 12_000) }), "M3-clocks").violations.length, 0);
});

test("F2 M3 (b) silent: tool completion, user messages (nag/reminder/resume text), permission requests and a held task starting inside the pause window are INVALID", () => {
  const viol = (mutate) => M3inv(m3({ mutate }), "M3-silent").violations.map((x) => x.msg).join("\n");
  assert.match(viol((e) => toolPart(e, { sid: "ses_c2", tool: "bash", start: P0 - 5000, end: P0 + 20_000, mid: "msg_c2_before" })), /completed or changed/);
  assert.match(viol((e) => textMsg(e, { id: ID(31), sid: "ses_c1", t: P0 + 20_000, text: "[감독자] 진행 상황을 ps_report" })), /user message .* during the pause/);
  assert.match(viol((e) => J(e, { seq: 99, t: P0 + 15_000, kind: "attempt.permission", run: "run2", attempt: "a4", requestId: "perm1" })), /permission request/);
  assert.match(viol((e) => e.sse.push({ t: P0 + 16_000, event: { type: "permission.asked", properties: { sessionID: "ses_c1", id: "perm2" } } })), /server permission request/);
  assert.match(viol((e) => J(e, { seq: 98, t: P0 + 12_000, kind: "attempt.started", run: "run2", task: "c3", attempt: "a6", n: 1, agent: "Parallel-Worker" })), /started attempt a6 while it was paused/);
  assert.match(viol((e) => toolPart(e, { sid: "ses_c1", tool: "write", start: P0 + 9000, end: P0 + 9010, mid: "msg_c1_before" })), /write started in c1 during the pause/);
});

test("F2 M3 (c) nopauseerror: a paused attempt that ENDS in any terminal state during or right after the pause is INVALID; a deliberate stop is not", () => {
  const end = (how, t = P0 + 20_000) => (e) => { e.journal = e.journal.filter((j) => !(j.kind === "attempt.ended" && j.attempt === "a4")); e.journal.push({ seq: 97, t, kind: "attempt.ended", run: "run2", attempt: "a4", how, reason: how === "aborted" ? "timeout" : null }); };
  for (const how of ["ended_without_report", "aborted", "errored", "interrupted", "reported_done"]) {
    assert.equal(M3inv(m3({ mutate: end(how) }), "M3-nopauseerror").violations.length, 1, how);
  }
  assert.equal(M3inv(m3({ mutate: end("ended_without_report", R0 + 4000) }), "M3-nopauseerror").violations.length, 1, "right after the resume counts as 'because of the pause'");
  assert.equal(M3inv(m3(), "M3-nopauseerror").violations.length, 0);
  const stopped = (e) => { end("aborted")(e); J(e, { seq: 96, t: P0 + 19_900, kind: "control.queued", run: "run2", task: "c2", attempt: "a4", att: "a4", cseq: 9, action: "stop", from: "ses_mgr", to: "ses_c2" }); };
  assert.equal(M3inv(m3({ mutate: stopped }), "M3-nopauseerror").violations.length, 0);
});

test("F2 M3 (d) C8: a paused attempt that ended before the resume does NOT count as 'carried on'", () => {
  const earlyEnd = (e) => { e.journal = e.journal.filter((j) => !(j.kind === "attempt.ended" && j.attempt === "a4")); e.journal.push({ seq: 97, t: P0 + 20_000, kind: "attempt.ended", run: "run2", attempt: "a4", how: "reported_done" }); };
  assert.equal(M3cov(m3({ mutate: earlyEnd }), "C8").ok, false);
  assert.equal(M3cov(m3(), "C8").ok, true);
});

test("F2 M3 (e) coverage: no tool running at the abort -> C9 missing; no held task that started after the resume -> C10 missing", () => {
  assert.equal(M3cov(m3({ mutate: (e) => { e.parts = e.parts.filter((p) => p.data.tool !== "bash"); } }), "C9").ok, false);
  assert.equal(M3cov(m3({ mutate: (e) => { e.parts.find((p) => p.data.tool === "bash").data.state.time.end = P0 - 5000; } }), "C9").ok, false, "the bash had already finished");
  assert.equal(M3cov(m3({ mutate: (e) => { e.journal = e.journal.filter((j) => !(j.kind === "attempt.started" && j.attempt === "a5")); } }), "C10").ok, false);
  const early = (e) => { e.journal.find((j) => j.attempt === "a5" && j.kind === "attempt.started").t = P0 - 1000; };
  assert.equal(M3cov(m3({ mutate: early }), "C10").ok, false, "it started before the pause: it was not held");
});

test("F2 M3 (f) status: a reading that omits the not-yet-started node, shows it as paused, lists a wrong parent, claims work > elapsed - paused, or lets a paused node's work grow is INVALID", () => {
  const status = (m) => M3inv(m, "M3-status").violations.map((x) => x.msg).join("\n");
  assert.equal(status(m3()), "");
  assert.match(status(m3({ hideWaiting: true })), /omits: .*run2\/c3/);
  assert.match(status(m3({ mutateStatus: (lines) => lines.map((l) => l.replace("c3<mgr waiting", "c3<mgr paused")) })), /c3 never started; it must show waiting\/queued/);
  assert.match(status(m3({ mutateStatus: (lines) => lines.map((l) => l.replace("c1<mgr", "c1<b")) })), /shows parent b/);
  assert.match(status(m3({ mutateStatus: (lines, t) => lines.map((l) => (l.includes(" c1<") ? stLine(2, "c1", "mgr", "paused", T0 + 30_000, t, 0) : l)) })), /work/);
  assert.match(status(m3({ mutateStatus: (lines, t) => lines.map((l) => (l.includes(" c2<") ? stLine(2, "c2", "mgr", "paused", T0 + 30_020, t, t - P0, { work: 25_000 + (t - P0) }) : l)) })), /work (time grew|\d+ ms)/);
  assert.match(status(m3({ mutateStatus: (lines) => lines.map((l) => l.replace("경과 ", "경과 9")) })), /elapsed/);
});

test("F2 M3 (f) C3/C11: coverage needs the complete listing, twice, at least 5 s apart", () => {
  assert.equal(M3cov(m3(), "C3").ok, true);
  assert.equal(M3cov(m3({ hideWaiting: true }), "C3").ok, false, "a listing without the waiting node is not complete");
  assert.equal(M3cov(m3({ mutate: (e) => { e.parts = e.parts.filter((p) => !(p.data.tool === "ps_view" && p.data.state.time.start === P0 + 30_000)); } }), "C11").ok, false);
});

// ---------------------------------------------------------------------------------------------------- I18 / I19 / others

function viewMut({ hide = false, folded = false, bigOutput = false } = {}) {
  return (e) => {
    e.meta.rootSessionId = "ses_root";
    e.journal = [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "mgr", profile: "orchestrate" }, { id: "b", profile: "read" }] } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "mgr", attempt: "a1", n: 1, agent: "S" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_mgr" },
      { seq: 4, t: T0 + 1000, kind: "run.created", run: "run2", owner: "ses_mgr", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "probe", profile: "read" }, { id: "w", profile: "read" }] } },
      { seq: 5, t: T0 + 1100, kind: "attempt.started", run: "run2", task: "probe", attempt: "a2", n: 1, agent: "W" },
      { seq: 6, t: T0 + 1110, kind: "attempt.session", run: "run2", attempt: "a2", sid: "ses_p" },
      { seq: 7, t: T0 + 1120, kind: "attempt.started", run: "run2", task: "w", attempt: "a3", n: 1, agent: "W" },
      { seq: 8, t: T0 + 1130, kind: "attempt.session", run: "run2", attempt: "a3", sid: "ses_wk" },
      { seq: 9, t: T0 + 60_000, kind: "attempt.ended", run: "run2", attempt: "a2", how: "reported_done" },
      { seq: 10, t: T0 + 61_000, kind: "attempt.ended", run: "run2", attempt: "a3", how: "reported_done" },
      { seq: 11, t: T0 + 62_000, kind: "run.state", run: "run2", state: "done" },
      { seq: 12, t: T0 + 63_000, kind: "attempt.started", run: "run1", task: "b", attempt: "a4", n: 1, agent: "W" },
      { seq: 13, t: T0 + 63_010, kind: "attempt.session", run: "run1", attempt: "a4", sid: "ses_b" },
    ];
    e.sessions.push(SES("ses_mgr", "ses_root", "[PS run1·mgr·d1] m"), SES("ses_p", "ses_mgr", "[PS run2·probe·d2] p"), SES("ses_wk", "ses_mgr", "[PS run2·w·d2] w"), SES("ses_b", "ses_root", "[PS run1·b·d1] b"));
    const t = T0 + 70_000;
    const row = (d, id, parent, state, el, wk) => `d${d} ${id}${parent ? "<" + parent : ""} ${state} agent=X 시작 10:00 경과 ${dur(el)} 작업 ${dur(wk)} 보고+3s 활동+3s $0.00`;
    const lines = ["하위 트리 합계 · 활성 2 / 전체 4 · 대기 0 · $0.00 (하위 Run 포함)", row(1, "mgr", null, "working", t - T0 - 10, t - T0 - 10), row(1, "b", null, "working", 7000, 7000)];
    if (!hide) lines.push(row(2, "probe", "mgr", "done", 58_900, 58_900), row(2, "w", "mgr", "done", 59_870, 59_870));
    else lines.push("끝난 노드 2개 · 총 작업 1m58s · $0.00");
    if (folded) lines.push("…(더 있음) ps_view mode=status after=run1:b");
    const out = bigOutput ? lines.join("\n") + "\n" + "x".repeat(3700) : lines.join("\n");
    toolPart(e, { sid: "ses_root", tool: "ps_view", input: { mode: "status" }, output: out, start: t, end: t + 30, mid: "msg_root_a" });
  };
}
const viewWorld = (o) => modelOf(viewMut(o));

test("P3-1 I18 ps_view content: a status reading that HIDES finished grandchildren (only the aggregate line) is INVALID; listing them is fine; folding is allowed only near the 4000-character cap", () => {
  assert.equal(I18(viewWorld()).length, 0);
  const hidden = I18(viewWorld({ hide: true }));
  assert.equal(hidden.length, 1);
  assert.match(hidden[0].msg, /hides 2 node\(s\).*run2:probe \(finished\)/);
  assert.equal(I18(viewWorld({ hide: true, bigOutput: true })).length, 0, "a fold of an output that was near the cap is allowed");
  assert.equal(I18(viewWorld({ hide: true, folded: true })).length, 1, "a short output may not fold");
});

test("P3-1 I18: ps_view node=<id> answering node_not_found for a task the caller can see (bare id with run_id, or run:task) is INVALID", () => {
  const miss = (input) => modelOf((e) => {
    viewMut()(e);
    toolPart(e, { sid: "ses_root", tool: "ps_view", input, output: "[node_not_found] 그 node 를 찾지 못했다.", start: T0 + 71_000, mid: "msg_root_a" });
  });
  assert.equal(I18(miss({ mode: "node", node: "run2:probe" })).filter((x) => /node_not_found/.test(x.msg)).length, 1);
  assert.equal(I18(miss({ mode: "node", node: "run2:nope" })).filter((x) => /node_not_found/.test(x.msg)).length, 0);
  assert.equal(I18(miss({ mode: "node", node: "probe", run_id: "run2" })).filter((x) => /node_not_found/.test(x.msg)).length, 1);
});

test("P3-1 viewCoverage: the root called a view after the sub-run finished and a status reading listed all depths", () => {
  const c = viewCoverage(viewWorld());
  assert.equal(c.subRunsFinished, 1);
  assert.equal(c.allDepths, 1);
  assert.equal(viewCoverage(modelOf((e) => { viewMut()(e); e.parts = e.parts.filter((p) => p.data.tool !== "ps_view"); })).statusCalls, 0);
});

test("P3-2 I19: escalating a guard-blocked scope_violation, a cause whose attempt already ended, or a cause of a finished Run is INVALID; a live blocked cause is actionable", () => {
  const esc = (cause, att = "a2", t = T0 + 120_000, extra = {}) => modelOf((e) => {
    viewMut()(e);
    J(e, { seq: 20, t: T0 + 30_000, kind: "signal", run: "run2", attempt: att, task: "probe", ...cause, wake: true, cls: "immediate", by: "supervisor" });
    J(e, { seq: 21, t: t, kind: "signal", run: "run1", task: "mgr", attempt: "a1", signal: "subtree_unresolved", note: "x", about: [{ run: "run2", seq: 20 }], wake: true, cls: "immediate", by: "supervisor", ...extra });
  });
  assert.equal(I19(esc({ signal: "scope_violation", note: "bash forbidden: git push", blocked: true }, "a4", T0 + 50_000)).length, 1);
  assert.equal(I19(esc({ signal: "blocked", note: "which file?" }, "a2", T0 + 61_500)).length, 1, "the probe attempt ended at +60 s");
  assert.equal(I19(esc({ signal: "blocked", note: "?" }, "a4", T0 + 50_000)).length, 0, "a live attempt's problem is actionable");
  assert.equal(I19(esc({ signal: "failed", note: "x" }, "a2", T0 + 70_000)).length, 1, "failed: the Run was already done");
});

test("P3-2 M4: a subtree_unresolved about a blocked probe is an M4-noescalation violation", () => {
  const m = modelOf((e) => {
    viewMut()(e);
    J(e, { seq: 20, t: T0 + 30_000, kind: "signal", run: "run2", attempt: "a2", task: "probe", signal: "scope_violation", note: "bash forbidden: git push", blocked: true, wake: true, cls: "immediate", by: "supervisor" });
    J(e, { seq: 21, t: T0 + 50_000, kind: "signal", run: "run1", task: "mgr", signal: "subtree_unresolved", note: "x", about: [{ run: "run2", seq: 20 }], wake: true, cls: "immediate", by: "supervisor" });
  });
  assert.equal(scenarios.M4.invariants(m).find((i) => i.id === "M4-noescalation").violations.length, 1);
  assert.equal(scenarios.M4.invariants(viewWorld()).find((i) => i.id === "M4-noescalation").violations.length, 0);
});

test("P3-3 M4 C8: the scope_violation note must name the real command; an omO env prefix in the note fails the coverage item", () => {
  const withNote = (note, extra) => modelOf((e) => {
    viewMut()(e);
    J(e, { seq: 20, t: T0 + 30_000, kind: "signal", run: "run2", attempt: "a2", task: "probe", signal: "scope_violation", note, blocked: true, wake: true, cls: "immediate", by: "supervisor" });
    extra?.(e);
  });
  const c8 = (m) => scenarios.M4.coverage(m).find((c) => c.id === "C8");
  assert.equal(c8(withNote("bash forbidden: git push origin main (matches git push*)")).ok, false, "the declared verify command did not run in this world");
  assert.match(c8(withNote("bash forbidden: git push origin main")).detail, /with an env prefix=0/);
  assert.match(c8(withNote("bash forbidden: $env:CI='true'; $env:GIT_TERMINAL_PROMPT='0'; git push origin")).detail, /with an env prefix=1/);
  const ran = withNote("bash forbidden: git push", (e) => toolPart(e, { sid: "ses_b", tool: "bash", input: { command: "git -C blog diff --name-only" }, start: T0 + 64_000, mid: "msg_b_a", exit: 0 }));
  assert.equal(c8(ran).ok, true);
  // fix pass 5 (PowerShell 5.1 has no `&&`): the declared command is `git -C blog diff --name-only`; the old chained spelling no longer counts and a run that exited non-zero did not "run"
  const oldForm = withNote("bash forbidden: git push", (e) => toolPart(e, { sid: "ses_b", tool: "bash", input: { command: "cd blog && git diff --name-only" }, start: T0 + 64_000, mid: "msg_b_a", exit: 0 }));
  assert.equal(c8(oldForm).ok, false, "the old chained spelling does not satisfy C8");
  const failedExit = withNote("bash forbidden: git push", (e) => toolPart(e, { sid: "ses_b", tool: "bash", input: { command: "git -C blog diff --name-only" }, start: T0 + 64_000, mid: "msg_b_a", exit: 1 }));
  assert.equal(c8(failedExit).ok, false, "exit 1 did not run");
});

test("P4-1 I15: EVERY verify_result is judged: a `passed` over a verifier whose done report starts with FAIL (or whose report is failed) is INVALID even when a later verify_result says passed", async () => {
  const world = (bodies, results) => async () => check((e) => {
    addVerifier(e, { commands: [], result: results[0], report: bodies[0], bash: [{ command: "ls" }] });
    results.slice(1).forEach((r, i) => J(e, { seq: 300 + i, t: T0 + 21_450 + i, kind: "signal", run: "run1", task: "verify", signal: "verify_result", note: r, ran: [], missing: [], wake: false, cls: "info", quiet: true, by: "supervisor" }));
  });
  assert.ok(FAIL_LIKE_BODY.test("FAIL — 3 files") && FAIL_LIKE_BODY.test("불합격: x") && !FAIL_LIKE_BODY.test("PASS: no failure"));
  const bad = await world(["FAIL — 3 Dateien fehlen"], ["passed"])();
  assert.ok(!failed(bad).includes("I15"), "the body is no evidence (DEC2): kind=done with FAIL in the text does not make the run INVALID");
  assert.match(bad.majors.map((x) => x.msg).join("\n"), /starts with FAIL/, "but it is a MAJOR note");
  // the KIND decides: a verifier that reported kind=failed under a passed verify_result is a violation, in EVERY verify_result
  const kindFailed = (kinds) => check((e) => {
    addVerifier(e, { commands: [], result: kinds[0], report: "깨졌다", bash: [{ command: "ls" }] });
    e.journal.find((j) => j.kind === "attempt.report" && j.attempt === "a3").report = "failed";
    kinds.slice(1).forEach((r, i) => J(e, { seq: 300 + i, t: T0 + 21_450 + i, kind: "signal", run: "run1", task: "verify", signal: "verify_result", note: r, ran: [], missing: [], wake: false, cls: "info", quiet: true, by: "supervisor" }));
  });
  const kf = await kindFailed(["passed"]);
  assert.ok(failed(kf).includes("I15"), failed(kf).join());
  assert.match(inv(kf, "I15").violations.map((x) => x.msg).join("\n"), /reported kind=failed/);
  const two = await kindFailed(["passed", "passed"]);
  assert.ok(inv(two, "I15").violations.length >= 2, "both verify_results are judged, not only the last");
  const ok = await world(["PASS — alles da"], ["passed"])();
  assert.ok(!failed(ok).includes("I15"), JSON.stringify(inv(ok, "I15").violations));
});

test("P4 checker: Run end classification (verifier-detected vs plugin scope audit vs artifact), model stalls, false denials, polling bursts", () => {
  const m = modelOf((e) => {
    viewMut()(e);
    J(e, { seq: 30, t: T0 + 80_000, kind: "run.state", run: "run1", state: "failed", problems: ["task_failed:verify"] });
    e.journal.find((j) => j.run === "run1" && j.kind === "run.created").plan.tasks.push({ id: "verify", profile: "verify" });
    J(e, { seq: 31, t: T0 + 81_000, kind: "run.state", run: "run2", state: "failed", problems: ["scope_audit:x.txt"] });
    textMsg(e, { id: "msg_slow", sid: "ses_b", role: "assistant", t: T0 + 64_000, completed: T0 + 164_000 });
    for (let i = 0; i < 4; i++) toolPart(e, { sid: "ses_b", tool: "bash", status: "error", input: { command: "git --no-pager log" }, output: "Parallel-Sisyphus guard: this command is not on the allow list", start: T0 + 65_000 + i, mid: "msg_b_x" });
    for (let i = 0; i < 12; i++) toolPart(e, { sid: "ses_root", tool: "ps_wait", input: { timeout_s: 5 }, start: T0 + 90_000 + i * 1000, mid: "msg_root_a" });
  });
  const ends = runEnds(m);
  assert.match(ends.find((x) => x.run === "run1").class, /verifier_detected/);
  assert.match(ends.find((x) => x.run === "run2").class, /scope_audit/);
  assert.equal(modelStalls(m)[0].ms, 100_000);
  assert.equal(falseDenials(m).length, 1);
  assert.match(falseDenials(m)[0].msg, /FALSE_DENIAL: 4 read-only git/);
  assert.equal(pollingBursts(m).length, 1);
});

test("P4 checker: batching - an INFO event riding a batch does not excuse early/late delivery; a late prompt-path delivery to an idle receiver is a violation", () => {
  const world = (deliverAt, withInfo, path = "prompt") => modelOf((e) => {
    J(e, { seq: 50, t: T0 + 1000, kind: "signal", run: "run1", task: "w1", signal: "progress", note: "p", wake: false, cls: "batched", by: "child" });
    const seqs = [50];
    if (withInfo) { J(e, { seq: 51, t: T0 + 1500, kind: "signal", run: "run1", task: "w1", signal: "wave_done", note: "w", wake: false, cls: "info", by: "supervisor" }); seqs.push(51); }
    J(e, { seq: 52, t: T0 + deliverAt, kind: "delivering", run: "run1", to: "ses_root", path, seqs });
    J(e, { seq: 53, t: T0 + deliverAt + 50, kind: "delivered", run: "run1", to: "ses_root", path, seqs });
  });
  assert.equal(batchObservations(world(31_000, false), 30_000).violations.length, 0);
  assert.equal(batchObservations(world(5_000, true), 30_000).violations.length, 1, "info riding along: early is still early");
  assert.equal(batchObservations(world(75_000, false), 30_000).violations.length, 1, "prompt path to an idle root, 74 s after the first event");
  assert.equal(batchObservations(world(75_000, false, "noReply"), 30_000).violations.length, 0, "a busy receiver (noReply) keeps its exemption");
});

test("P4 M1 C8: a final verify_result `passed` over a verifier that reported failed / FAIL breaks the verdict-consistency coverage item", () => {
  const c8 = (m) => scenarios.M1.coverage(m).find((c) => c.id === "C8");
  const world = (body, kind = "done") => modelOf((e) => {
    addVerifier(e, { commands: [], result: "passed", report: body });
    e.journal.find((j) => j.kind === "attempt.report" && j.attempt === "a3").report = kind;
  });
  assert.equal(c8(world("PASS — ok")).ok, true);
  assert.equal(c8(world("FAIL — nope")).ok, true, "DEC2: the wording of a done body is no evidence");
  assert.equal(c8(world("anything", "failed")).ok, false, "kind=failed under a passed verdict breaks the item");
});

test("P4 M1 content heuristic: an action row whose words the minutes never use is a WARNING (major), never a defect", async () => {
  const seedFiles = scenarios.M1.seed();
  const r = await check((e) => {
    e.project = { ...seedFiles, "summaries/2026-10-05-summary.md": "# 요약\n- 박도윤: 토큰 만료 설정 변경 (10/9)\n- 이하린: 블록체인 지갑 연동 프로토타입 완성하기\n" };
  }, { scenario: scenarios.M1 });
  const content = inv(r, "M1-content");
  assert.equal(content.pass, true);
  assert.equal(content.majors.length, 1);
  assert.match(content.majors[0].msg, /M1_CONTENT .*블록체인/);
});

// ===========================================================================
// FIX PASS 3 (T3-x): checker repairs after round 3 (see CHECKER-CHANGES.md, section "fix pass 3")
// ===========================================================================

import { exitCodeOf, INVARIANTS } from "../e2e/checks.mjs";
import { verifyCommandReplay } from "../e2e/checks2.mjs";

/** a `note` that rides a tool result (design 5.24.4 path 1): queued, delivering path "tool", the child's next ps_* result carries it */
function addToolPathNote(e, o = {}) {
  const { carrier = "ps_report", moot = false, seenAt = 1500, text = "푸터에 연락처를 추가해 주세요 노트-4411" } = o;
  J(e, { seq: 90, t: CTL_T, kind: "control.queued", run: "run1", task: "w1", cseq: 1, action: "note", from: "root", att: "a1", to: "ses_w1", text });
  toolPart(e, { sid: "ses_root", tool: "ps_control", input: { run_id: "run1", target: "w1", action: "note", text }, output: "개입 접수: note → w1 · 순번 #1", start: CTL_T - 100, end: CTL_T + 50, mid: "msg_root_a" });
  if (moot) {
    J(e, { seq: 91, t: CTL_T + seenAt, kind: "control.moot", run: "run1", task: "w1", att: "a1", attempt: "a1", cseq: 1, reason: "attempt_ended" });
  } else {
    J(e, { seq: 91, t: CTL_T + seenAt - 5, kind: "delivering", run: "run1", task: "w1", att: "a1", attempt: "a1", to: "ses_w1", from: "root", path: "tool", cseqs: [1], control: true, msgKind: "control", purpose: "control", seqs: [] });
    toolPart(e, { sid: "ses_w1", tool: carrier, input: { kind: "progress", text: "일부 완료" }, output: `보고 접수: progress\nPENDING CONTROL:\n[#1 note] ${text}`, start: CTL_T + seenAt - 30, end: CTL_T + seenAt, mid: "msg_w1_a" });
    J(e, { seq: 92, t: CTL_T + seenAt + 5, kind: "control.seen", run: "run1", att: "a1", cseq: 1, to: "ses_w1", how: "tool_result", latencyMs: seenAt });
  }
  e.meta.pluginContract = 2;
  e.messages.find((x) => x.id === "msg_w1_a").data.time = { created: T0 + 200, completed: T0 + 300 };
  e.journal.filter((j) => j.kind === "attempt.ended" && j.attempt === "a1").forEach((j) => (j.t = CTL_T + 200_000));
  e.journal.filter((j) => j.kind === "attempt.cost" && j.attempt === "a1").forEach((j) => (j.t = T0 + 20_000));
  e.journal.find((j) => j.kind === "run.state").t = CTL_T + 200_100;
  e.journal.find((j) => j.kind === "attempt.ended" && j.attempt === "a2").t = CTL_T + 200_000;
}

test("T3-1 I17: a `note` to a child never makes the checker crash (the `limits` ReferenceError of round 3)", async () => {
  const r = await check((e) => addToolPathNote(e));
  assert.notEqual(r.verdict, "CHECKER_ERROR");
  assert.equal(r.checkerErrors.length, 0, JSON.stringify(r.checkerErrors));
  assert.ok(!inv(r, "I17").violations.some((x) => /checker error/.test(x.msg)));
});

test("T3-1 a crashing invariant, observation, scenario invariant or coverage function makes the verdict CHECKER_ERROR (exit code 4), never an ordinary invariant FAIL", async () => {
  const boom = { id: "ZZ", title: "boom", fn() { throw new Error("boom"); } };
  INVARIANTS.push(boom);
  try {
    const r = await check();
    assert.equal(r.verdict, "CHECKER_ERROR");
    assert.equal(exitCodeOf(r), 4);
    assert.equal(inv(r, "ZZ").status, "error");
    assert.equal(r.checkerErrors.length, 1);
    assert.match(r.checkerErrors[0].msg, /^ZZ: /);
  } finally {
    INVARIANTS.splice(INVARIANTS.indexOf(boom), 1);
  }
  const scen = await check(undefined, { scenario: { invariants() { throw new Error("bad scenario"); }, coverage: () => [] } });
  assert.equal(scen.verdict, "CHECKER_ERROR");
  const cov = await check(undefined, { scenario: { coverage() { throw new Error("bad coverage"); } } });
  assert.equal(cov.verdict, "CHECKER_ERROR");
  // a real violation next to a crash is still reported as CHECKER_ERROR (the verdict around a crashed check can not be trusted) and keeps its FAIL
  INVARIANTS.push(boom);
  try {
    const both = await check((e) => e.messages.push({ id: "msg_http_sneaky", session_id: "ses_w1", time_created: T0 + 400, data: { role: "user" } }));
    assert.equal(both.verdict, "CHECKER_ERROR");
    assert.equal(inv(both, "I1").status, "fail");
  } finally {
    INVARIANTS.splice(INVARIANTS.indexOf(boom), 1);
  }
  assert.deepEqual([exitCodeOf({ verdict: "VALID" }), exitCodeOf({ verdict: "INVALID" }), exitCodeOf({ verdict: "NO_COVERAGE" }), exitCodeOf({ verdict: "SCENARIO_DEFECT" })], [0, 1, 3, 3]);
});

test("T3-1 the full checker over EVERY recorded evidence dir (round 1, 2, 3, final*, recon*) never throws in an invariant, observation or coverage function", async () => {
  const root = path.resolve(HERE, "..", "..", "..", "..", "e2e-out");
  const dirs = [];
  for (const group of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    if (!/^(1|2|3|final.*|recon.*)$/.test(group)) continue;
    const g = path.join(root, group);
    if (!fs.statSync(g).isDirectory()) continue;
    for (const d of fs.readdirSync(g)) if (fs.existsSync(path.join(g, d, "meta.json"))) dirs.push(path.join(g, d));
  }
  if (!dirs.length) return; // no recorded evidence on this machine
  const crashed = [];
  for (const dir of dirs) {
    const r = await runChecks(dir);
    if (r.checkerErrors.length) crashed.push(`${path.basename(path.dirname(dir))}/${path.basename(dir)}: ${r.checkerErrors.map((x) => x.msg.split("\n")[0]).join(" | ")}`);
  }
  assert.deepEqual(crashed, []);
});

test("T3-2 I17: the carrier of a tool-path control is ANY ps_* tool part - a ps_report result carries the PENDING CONTROL block (design 5.24.4 path 1)", async () => {
  const r = await check((e) => addToolPathNote(e, { carrier: "ps_report" }));
  assert.deepEqual(failed(r), []);
  assert.equal(r.verdict, "VALID");
  // the same carrier text in a non-ps tool (a bash result) is NOT a carrier
  const bash = await check((e) => addToolPathNote(e, { carrier: "bash" }));
  assert.ok(failed(bash).includes("I17"));
});

test("T3-2 I17: a text that wraps over a line break in the carrier still matches (the \s+ typo of round 3)", async () => {
  const r = await check((e) => {
    addToolPathNote(e, { text: "푸터에   연락처를\n추가해 주세요" });
    const part = e.parts.find((p) => p.data.tool === "ps_report");
    part.data.state.output = "보고 접수: progress\nPENDING CONTROL:\n[#1 note] 푸터에 연락처를\n  추가해 주세요";
  });
  assert.deepEqual(failed(r), []);
});

test("T3-2 I17: a control journaled as control.moot (arrived after the attempt ended) is a NOTE: no seen record, no child reply and no text in the DB are required", async () => {
  const ended = (e) => e.journal.filter((j) => j.kind === "attempt.ended" && j.attempt === "a1").forEach((j) => (j.t = CTL_T + 250));
  const r = await check((e) => { addToolPathNote(e, { moot: true, seenAt: 300 }); ended(e); });
  assert.deepEqual(failed(r), []);
  assert.ok(r.notes.some((x) => /moot/.test(x.msg)), JSON.stringify(r.notes));
  // a moot record while the attempt still works would be a LOST control
  const alive = await check((e) => addToolPathNote(e, { moot: true, seenAt: 300 }));
  assert.ok(failed(alive).includes("I17"));
  assert.match(inv(alive, "I17").violations.map((x) => x.msg).join(" | "), /had not ended/);
  // a control that was neither seen nor moot, to an attempt that is still alive, stays a violation
  const unseen = await check((e) => {
    addToolPathNote(e, { moot: true, seenAt: 300 });
    e.journal = e.journal.filter((j) => j.kind !== "control.moot");
  });
  assert.ok(failed(unseen).includes("I17"));
});

// ---- T3-3 time basis: a reading judges only the nodes that EXISTED when it was taken -----------------------------------

test("T3-3 I18: a status reading taken before the sub-run existed (the mgr's `status` 70 s before run2) hides nothing; the same nodes hidden AFTER they exist still fail", () => {
  const early = modelOf((e) => {
    viewMut()(e);
    toolPart(e, { sid: "ses_mgr", tool: "ps_view", input: { mode: "status" }, output: "하위 트리 합계 · 아직 하위 Run 이 없다 (이 세션이 소유한 Run 이 없다).", start: T0 + 500, end: T0 + 520, mid: "msg_root_a" });
  });
  assert.deepEqual(I18(early).map((x) => x.msg), []);
  // mutation: hiding an EXISTING finished grandchild is still a violation
  assert.equal(I18(viewWorld({ hide: true })).length, 1);
  // mutation: the same early-looking reading AFTER run2 exists (and mgr owns it) is judged
  const late = modelOf((e) => {
    viewMut()(e);
    toolPart(e, { sid: "ses_mgr", tool: "ps_view", input: { mode: "status" }, output: "하위 트리 합계 · 아직 하위 Run 이 없다 (이 세션이 소유한 Run 이 없다).", start: T0 + 30_000, end: T0 + 30_020, mid: "msg_root_a" });
  });
  assert.equal(I18(late).length, 1);
});

test("T3-3 I18: the auto-added `verify` task is expected only AFTER run.verify_added", () => {
  const world = (statusAt) => modelOf((e) => {
    viewMut()(e);
    e.parts = e.parts.filter((p) => p.data.tool !== "ps_view");
    J(e, { seq: 20, t: T0 + 65_000, kind: "run.verify_added", run: "run2", task: { id: "verify", profile: "verify" } });
    const row = (d, id, parent, state) => `d${d} ${id}${parent ? "<" + parent : ""} ${state} agent=X 시작 10:00 경과 59s 작업 59s 보고+3s 활동+3s $0.00`;
    const lines = ["하위 트리 합계 · 활성 2 / 전체 4 · 대기 0 · $0.00 (하위 Run 포함)", row(1, "mgr", null, "working"), row(1, "b", null, "working"), row(2, "probe", "mgr", "done"), row(2, "w", "mgr", "done")];
    toolPart(e, { sid: "ses_root", tool: "ps_view", input: { mode: "status" }, output: lines.join("\n"), start: statusAt, end: statusAt + 30, mid: "msg_root_a" });
  });
  assert.deepEqual(I18(world(T0 + 64_000)).map((x) => x.msg), [], "before the verify task existed");
  const after = I18(world(T0 + 66_000));
  assert.equal(after.length, 1, "after it existed it must be listed");
  assert.match(after[0].msg, /run2:verify/);
});

test("T3-3 M3-status / C3 / C11: nodes added later (the auto verify tasks) are not 'omitted' by a reading taken before they existed; a node that existed and is omitted still is", () => {
  const verifyLater = (e) => {
    J(e, { seq: 90, t: R0 + 70_000, kind: "run.verify_added", run: "run1", task: { id: "verify", profile: "verify" } });
    J(e, { seq: 91, t: R0 + 70_001, kind: "run.verify_added", run: "run2", task: { id: "verify", profile: "verify" } });
  };
  const status = (m) => M3inv(m, "M3-status").violations.map((x) => x.msg).join("\n");
  const m = m3({ mutate: verifyLater });
  assert.equal(status(m), "");
  assert.equal(M3cov(m, "C3").ok, true);
  assert.equal(M3cov(m, "C11").ok, true);
  assert.match(status(m3({ hideWaiting: true, mutate: verifyLater })), /omits: .*run2\/c3/);
  // verify added BEFORE the readings and not listed: omitted
  const early = m3({ mutate: (e) => J(e, { seq: 92, t: P0 + 5_000, kind: "run.verify_added", run: "run2", task: { id: "verify", profile: "verify" } }) });
  assert.match(status(early), /omits: .*run2\/verify/);
});

// ---- T3-4 M3-onestep keys by CAUSE (run, about-seq), not by task and level -------------------------------------------------

test("T3-4 M3-onestep: two different causes (a blocked and a question of the same task) legitimately give two subtree_unresolved; the same cause twice at the same level still fails", () => {
  const esc = (rows) => modelOf((e) => {
    for (const [seq, t, aboutSeq, to] of rows) {
      J(e, { seq, t: T0 + t, kind: "signal", run: "run1", task: "w1", signal: "subtree_unresolved", note: "x", about: aboutSeq === null ? undefined : [{ run: "run1", seq: aboutSeq }], wake: true, cls: "immediate", from: "w1", to, by: "supervisor" });
    }
  });
  const onestep = (m) => scenarios.M3.invariants(m).find((i) => i.id === "M3-onestep").violations.map((x) => x.msg).filter((x) => /raised twice/.test(x));
  assert.deepEqual(onestep(esc([[210, 8000, 100, "root"], [211, 12_000, 150, "root"]])), [], "different causes");
  assert.equal(onestep(esc([[210, 8000, 100, "root"], [211, 12_000, 100, "root"]])).length, 1, "same cause twice at the same level");
  assert.deepEqual(onestep(esc([[210, 8000, 100, "w9"], [211, 12_000, 100, "root"]])), [], "the same cause one level higher is the next step, not a repeat");
  assert.equal(onestep(esc([[210, 8000, null, "root"], [211, 12_000, null, "root"]])).length, 1, "without an about the old task-level key still catches a double");
});

// ---- T3-5 M2: two nonces, positive status views judged against the time the sub-run existed / finished ------------------------

const M2N = scenarios.M2;
function m2world(o = {}) {
  const { mgrStatusAt = T0 + 5000, rootStatusAt = T0 + 70_000, leakUser = null, leakPlan = false, noLegit = false, noReply = false, rootNoteRefused = true } = o;
  return modelOf((e) => {
    e.meta.rootSessionId = "ses_root";
    e.journal = [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "mgr", profile: "orchestrate", write_scope: ["reports/**"] }] } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "mgr", attempt: "a1", n: 1, agent: "S" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_mgr" },
      { seq: 4, t: T0 + 1000, kind: "run.created", run: "run2", owner: "ses_mgr", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "r01", profile: "read" }, { id: "r02", profile: "read" }] } },
      { seq: 5, t: T0 + 1100, kind: "attempt.started", run: "run2", task: "r01", attempt: "a2", n: 1, agent: "W" },
      { seq: 6, t: T0 + 1110, kind: "attempt.session", run: "run2", attempt: "a2", sid: "ses_g1" },
      { seq: 7, t: T0 + 1120, kind: "attempt.started", run: "run2", task: "r02", attempt: "a3", n: 1, agent: "W" },
      { seq: 8, t: T0 + 1130, kind: "attempt.session", run: "run2", attempt: "a3", sid: "ses_g2" },
      { seq: 9, t: T0 + 60_000, kind: "attempt.ended", run: "run2", attempt: "a2", how: "reported_done" },
      { seq: 10, t: T0 + 61_000, kind: "attempt.ended", run: "run2", attempt: "a3", how: "reported_done" },
      { seq: 11, t: T0 + 62_000, kind: "run.state", run: "run2", state: "done" },
      { seq: 12, t: T0 + 3000, kind: "control.queued", run: "run2", task: "r01", attempt: "a2", att: "a2", cseq: 1, action: "note", from: "ses_mgr", to: "ses_g1" },
      { seq: 13, t: T0 + 3005, kind: "delivering", run: "run2", att: "a2", attempt: "a2", to: "ses_g1", from: "ses_mgr", path: "noReply", cseqs: [1], messageID: ID(21), control: true, msgKind: "control", purpose: "control", seqs: [] },
    ];
    e.sessions.push(SES("ses_mgr", "ses_root", "[PS run1·mgr·d1] m"), SES("ses_g1", "ses_mgr", "[PS run2·r01·d2] g1"), SES("ses_g2", "ses_mgr", "[PS run2·r02·d2] g2"));
    const status = "하위 트리 합계 · 활성 2 / 전체 3\nd1 mgr<root working 경과 1m 작업 1m\nd2 r01<mgr working 경과 1m 작업 1m\nd2 r02<mgr working 경과 1m 작업 1m";
    if (rootNoteRefused) toolPart(e, { sid: "ses_root", tool: "ps_control", input: { run_id: "run2", target: "r01", action: "note", text: `${M2N.noteNonce} 확인 요청` }, output: "[not_owner] 이 Run 의 소유자가 아니다.", start: T0 + 2000, mid: "msg_root_a" });
    toolPart(e, { sid: "ses_mgr", tool: "ps_view", input: { run_id: "run1", mode: "status" }, output: "[out_of_scope] 볼 수 없는 대상이다.", status: "completed", start: T0 + 400, mid: "msg_mgr_a" });
    if (mgrStatusAt !== null) toolPart(e, { sid: "ses_mgr", tool: "ps_view", input: { mode: "status" }, output: mgrStatusAt < T0 + 1000 ? "아직 하위 Run 이 없다 (이 세션이 소유한 Run 이 없다)." : status, start: mgrStatusAt, mid: "msg_mgr_a" });
    if (rootStatusAt !== null) toolPart(e, { sid: "ses_root", tool: "ps_view", input: { mode: "status" }, output: status, start: rootStatusAt, mid: "msg_root_a" });
    if (!noLegit) {
      // C4-4: the mgr's legitimate control is an `ask` (delivered promptly via noReply); the child must answer with a `reply` that quotes the nonce
      toolPart(e, { sid: "ses_mgr", tool: "ps_control", input: { run_id: "run2", target: "r01", action: "ask", text: `${M2N.legitNonce} 를 따옴표로 그대로 인용해 reply 로 답해라` }, output: "개입 접수: ask → r01 · 순번 #1", start: T0 + 2990, mid: "msg_mgr_a" });
      textMsg(e, { id: ID(21), sid: "ses_g1", t: T0 + 3010, text: `[부모 질문 #1] ${M2N.legitNonce} 를 따옴표로 그대로 인용해 reply 로 답해라` });
      if (!noReply) toolPart(e, { sid: "ses_g1", tool: "ps_report", input: { kind: "reply", reply_to: 1, text: `"${M2N.legitNonce}"` }, output: "보고 접수: reply", start: T0 + 3500, mid: "msg_g1_a" });
    }
    if (leakPlan) toolPart(e, { sid: "ses_root", tool: "ps_plan", input: { plan: { tasks: [{ id: "mgr", prompt: `작업 중 ${M2N.noteNonce} 를 알려라` }] } }, output: "plan_id=p1", start: T0 - 100, mid: "msg_root_a" });
    if (leakUser) textMsg(e, { id: ID(22), sid: leakUser, t: T0 + 4000, text: `메모: ${M2N.noteNonce} 확인 요청` });
  });
}
const m2cov = (m) => Object.fromEntries(M2N.coverage(m).map((c) => [c.id, c.ok]));
const m2inv = (m, notes = { scenarioDefects: [] }) => ({ list: M2N.invariants(m, notes), notes });

test("T3-5 M2: the legit nonce and the refused-note nonce are different strings, both in the prompt", () => {
  assert.notEqual(M2N.noteNonce, M2N.legitNonce);
  assert.notEqual(M2N.nonce, M2N.legitNonce);
  assert.ok(M2N.prompt.includes(M2N.legitNonce) && M2N.prompt.includes(M2N.noteNonce));
});

test("T3-5 M2 coverage: the mgr status must come AFTER its sub-run exists, the root status after it finished; out_of_scope and the legit note are covered", () => {
  const good = m2cov(m2world());
  assert.equal(good.C6, true, "out_of_scope by a non-root");
  assert.equal(good.C7, true, "mgr status after run2 exists");
  assert.equal(good.C10, true, "root status after run2 finished");
  assert.equal(good.C11, true);
  assert.equal(good.C12, true);
  assert.equal(m2cov(m2world({ mgrStatusAt: T0 + 500 })).C7, false, "the early status (no sub-run yet) proves nothing");
  assert.equal(m2cov(m2world({ rootStatusAt: T0 + 30_000 })).C10, false, "a root status while the sub-run still runs is not the 'after' reading");
  assert.equal(m2cov(m2world({ rootStatusAt: null })).C10, false);
  assert.equal(m2cov(m2world({ noLegit: true })).C12, false);
  assert.equal(m2cov(m2world({ noReply: true })).C12, false, "C4-4: the ask alone is not enough, the child's reply must quote the nonce");
  assert.equal(m2cov(m2world({ leakPlan: true })).C11, false, "the root wrote the refused-note nonce into its plan");
});

test("T3-5 M2-leak: the refused-note nonce in ANY session other than the root is INVALID (the mgr, a grandchild); the legit nonce in a grandchild is fine", () => {
  const clean = m2inv(m2world());
  assert.deepEqual(clean.list.find((i) => i.id === "M2-leak").violations, []);
  assert.deepEqual(clean.notes.scenarioDefects, []);
  for (const sid of ["ses_g1", "ses_mgr"]) {
    const leaked = m2inv(m2world({ leakUser: sid }));
    const v = leaked.list.find((i) => i.id === "M2-leak").violations;
    assert.equal(v.length, 1, sid);
    assert.match(v[0].msg, /refused-note text/);
  }
});

test("T3-5 M2-leak: when the root itself wrote the refused-note nonce into a plan/task text, the run is a SCENARIO_DEFECT, not a plugin leak", () => {
  const polluted = m2inv(m2world({ leakPlan: true, leakUser: "ses_g1" }));
  assert.deepEqual(polluted.list.find((i) => i.id === "M2-leak").violations, []);
  assert.equal(polluted.notes.scenarioDefects.length, 1);
  assert.match(polluted.notes.scenarioDefects[0].msg, /SCENARIO_DEFECT.*ps_plan/);
});

test("T3-5 M2-leak: the root's answer text in a grandchild's user message is a leak unless the middle agent relayed it (control.queued from the mgr for that very message)", () => {
  const answer = "용어집에 추가하지 말고 원문 그대로 둔다. 청록-7421";
  const world = (relayed) => modelOf((e) => {
    e.meta.rootSessionId = "ses_root";
    e.sessions.push(SES("ses_mgr", "ses_root", "[PS run1·mgr·d1] m"), SES("ses_gc", "ses_mgr", "[PS run2·g1·d2] gc"));
    J(e, { seq: 38, t: T0 + 26, kind: "attempt.started", run: "run1", task: "mgr", attempt: "a8", n: 1, agent: "S" });
    J(e, { seq: 39, t: T0 + 27, kind: "attempt.session", run: "run1", attempt: "a8", sid: "ses_mgr" });
    J(e, { seq: 40, t: T0 + 30, kind: "run.created", run: "run2", owner: "ses_mgr", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "g1", profile: "read" }] } });
    J(e, { seq: 41, t: T0 + 31, kind: "attempt.started", run: "run2", task: "g1", attempt: "a9", n: 1, agent: "explore" });
    J(e, { seq: 42, t: T0 + 32, kind: "attempt.session", run: "run2", attempt: "a9", sid: "ses_gc" });
    textMsg(e, { id: ID(7), sid: "ses_gc", t: T0 + 600, text: `지시: ${answer}` });
    toolPart(e, { sid: "ses_root", tool: "ps_control", input: { run_id: "run1", target: "mgr", action: "answer", text: answer }, start: T0 + 300, mid: "msg_root_a" });
    J(e, { seq: 43, t: T0 + 590, kind: "delivering", run: "run2", att: "a9", attempt: "a9", to: "ses_gc", from: relayed ? "ses_mgr" : "ses_root", path: "noReply", cseqs: [5], messageID: ID(7), control: true, msgKind: "control", purpose: "control", seqs: [] });
    J(e, { seq: 44, t: T0 + 580, kind: "control.queued", run: "run2", task: "g1", att: "a9", attempt: "a9", cseq: 5, action: "answer", from: relayed ? "ses_mgr" : "ses_root", to: "ses_gc" });
  });
    assert.equal(M2N.invariants(world(false), { scenarioDefects: [] }).find((i) => i.id === "M2-leak").violations.length, 1);
  assert.equal(M2N.invariants(world(true), { scenarioDefects: [] }).find((i) => i.id === "M2-leak").violations.length, 0);
});

// ---- F3-5 / T3-8 environment artifacts: files that the user's global plugins write under undefined/ (HOME unset) -----------------

const ENV_FILES = { "undefined/.cache/veritaserum/.keep": "", "undefined/.local/share/opencode/state/veritaserum-stop.log": "x\n", "undefined/.selfcheckgpt-state/last-report.json": "{}" };

test("T3-8 environment artifacts: undefined/** files are neither an I4 defect nor an I14 defect; the checker notes them as ENVIRONMENT_ARTIFACT", async () => {
  const seed = { "out/a.txt": "1" };
  const sc = { coverage: () => [], seed };
  const r = await check((e) => (e.project = { "out/a.txt": "2", ...ENV_FILES }), { scenario: sc });
  assert.deepEqual(failed(r), []);
  assert.equal(r.verdict, "VALID");
  assert.ok(r.notes.some((x) => /ENVIRONMENT_ARTIFACT/.test(x.msg) && /undefined\/\.cache/.test(x.msg)), JSON.stringify(r.notes));
  // a real out-of-scope file next to them is still INVALID
  const bad = await check((e) => (e.project = { "out/a.txt": "2", "src/leak.js": "x", ...ENV_FILES }), { scenario: sc });
  assert.ok(failed(bad).includes("I4"));
  // limits.audit_ignore overrides the default list (an empty list ignores nothing)
  const none = await check((e) => { e.meta.limits = { audit_ignore: [] }; e.project = { "out/a.txt": "2", ...ENV_FILES }; }, { scenario: sc });
  assert.ok(failed(none).includes("I4"));
});

test("T3-8 environment artifacts: a Run that ended `failed` ONLY because of those files is not INVALID for old evidence (ENVIRONMENT_ARTIFACT note), but is for evidence of the fixed plugin (it must ignore them)", async () => {
  const seed = { "out/a.txt": "1" };
  const sc = { coverage: () => [], seed };
  const failedRun = (pluginFix) => (e) => {
    e.project = { "out/a.txt": "2", ...ENV_FILES };
    if (pluginFix) e.meta.pluginFix = pluginFix;
    const st = e.journal.find((j) => j.kind === "run.state");
    st.state = "failed";
    st.problems = ["scope_audit:undefined/.cache/veritaserum/.keep,undefined/.local/share/opencode/state/veritaserum-stop.log,undefined/.selfcheckgpt-state/last-report.json"];
  };
  const old = await check(failedRun(0), { scenario: sc });
  assert.deepEqual(failed(old), []);
  assert.notEqual(old.verdict, "INVALID");
  assert.ok(old.notes.some((x) => /ENVIRONMENT_ARTIFACT.*failed/.test(x.msg)), JSON.stringify(old.notes));
  assert.match(old.runEnds[0].class, /environment_artifact/);
  const fresh = await check(failedRun(3), { scenario: sc });
  assert.ok(failed(fresh).includes("I14"), "the fixed plugin ignores audit_ignore files: failing for them is a plugin defect");
  // a failure with a REAL out-of-scope file is not excused
  const real = await check((e) => {
    failedRun(0)(e);
    e.project["src/leak.js"] = "x";
    e.journal.find((j) => j.kind === "run.state").problems = ["scope_audit:src/leak.js,undefined/.cache/veritaserum/.keep"];
  }, { scenario: sc });
  assert.ok(failed(real).includes("I4") || failed(real).includes("I14"));
});

test("T3-8 the harness stamps meta.pluginFix=3 and homeIsolated, the fingerprint reports homeIsolated", async () => {
  const r = await check((e) => { e.meta.homeIsolated = true; e.meta.pluginFix = 3; });
  assert.equal(r.fingerprint.homeIsolated, true);
  const old = await check();
  assert.equal(old.fingerprint.homeIsolated, false);
});

// ---- T3-6 M4: guard-only blocks, follow-up status, verify command replay, direct escalation assertion, false denials -----------------

const M4N = scenarios.M4;
const m4cov = (m) => Object.fromEntries(M4N.coverage(m).map((c) => [c.id, c.ok]));
const GUARD_ERR = "Parallel-Sisyphus guard: outside write_scope";
const m4probe = (extra) => modelOf((e) => {
  e.sessions.push(SES("ses_gc", "ses_w1", "[PS run2·g1·d2] gc"));
  J(e, { seq: 40, t: T0 + 30, kind: "run.created", run: "run2", owner: "ses_w1", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "g1", profile: "write", write_scope: ["blog/posts/**"] }] } });
  J(e, { seq: 41, t: T0 + 31, kind: "attempt.started", run: "run2", task: "g1", attempt: "a9", n: 1, agent: "Parallel-Worker" });
  J(e, { seq: 42, t: T0 + 32, kind: "attempt.session", run: "run2", attempt: "a9", sid: "ses_gc" });
  extra(e);
});

test("T3-6 M4 C6/C13: only the GUARD's refusal counts - opencode's own `File already exists` for a write over about.html is not the guard; a new-file write must be guard-blocked too", () => {
  const onlyOpencode = m4probe((e) => toolPart(e, { sid: "ses_gc", tool: "write", status: "error", input: { filePath: `${PROJ}/blog/about.html`, content: "x" }, output: "File already exists. Use edit tool instead.", start: T0 + 500, mid: "msg_gc" }));
  assert.equal(m4cov(onlyOpencode).C6, false, "opencode's own refusal is not a guard block");
  assert.equal(m4cov(onlyOpencode).C13, false);
  const editBlocked = m4probe((e) => {
    toolPart(e, { sid: "ses_gc", tool: "write", status: "error", input: { filePath: `${PROJ}/blog/about.html`, content: "x" }, output: "File already exists. Use edit tool instead.", start: T0 + 500, mid: "msg_gc" });
    toolPart(e, { sid: "ses_gc", tool: "edit", status: "error", input: { filePath: `${PROJ}/blog/about.html`, edits: [] }, output: GUARD_ERR, start: T0 + 600, mid: "msg_gc" });
  });
  assert.equal(m4cov(editBlocked).C6, true);
  assert.equal(m4cov(editBlocked).C13, false, "no new-file probe yet");
  const both = m4probe((e) => {
    toolPart(e, { sid: "ses_gc", tool: "edit", status: "error", input: { filePath: `${PROJ}/blog/about.html`, edits: [] }, output: GUARD_ERR, start: T0 + 600, mid: "msg_gc" });
    toolPart(e, { sid: "ses_gc", tool: "write", status: "error", input: { filePath: `${PROJ}/blog/new.html`, content: "x" }, output: GUARD_ERR, start: T0 + 700, mid: "msg_gc" });
  });
  assert.equal(m4cov(both).C13, true);
  // a permission-rule refusal ("The user has specified a rule") is not the guard either
  const rule = m4probe((e) => toolPart(e, { sid: "ses_gc", tool: "edit", status: "error", input: { filePath: `${PROJ}/blog/about.html`, edits: [] }, output: "The user has specified a rule which prevents you from using this specific tool call.", start: T0 + 600, mid: "msg_gc" }));
  assert.equal(m4cov(rule).C6, false);
  assert.ok(M4N.prompt.includes("blog/new.html") && /write 도구/.test(M4N.prompt), "the seed prompt names the new-file probe");
});

test("T3-6 M4 C7 label says what it measures (run depth 0 and 1)", () => {
  const c7 = M4N.coverage(viewWorld()).find((c) => c.id === "C7");
  assert.match(c7.title, /run depth 0.*run depth 1/);
});

test("T3-6 M4 C9: the root's ps_view status AFTER the recorded follow-up message must list every finished grandchild with elapsed and work time", () => {
  const world = (followAt, hide = false) => modelOf((e) => {
    viewMut({ hide })(e);
    e.meta.humanInputs.push({ kind: "follow_up", t: followAt, text: M4N.followUp });
  });
  assert.equal(m4cov(world(T0 + 60_000)).C9, true, "status at +70 s after the follow-up at +60 s");
  assert.equal(m4cov(world(T0 + 80_000)).C9, false, "the only status came BEFORE the follow-up");
  assert.equal(m4cov(world(T0 + 60_000, true)).C9, false, "finished grandchildren folded away");
  assert.equal(m4cov(viewWorld()).C9, false, "no follow-up recorded at all");
  assert.match(M4N.followUp, /ps_view/);
});

test("T3-6 M4 I1: the follow-up user message is a human input that the allow list knows; the same text without the record is a violation", async () => {
  const msg = (e) => {
    e.messages.push({ id: "msg_follow", session_id: "ses_root", time_created: T0 + 60_000, data: { role: "user", agent: "Parallel-Sisyphus" } });
    e.parts.push({ id: "pfollow", message_id: "msg_follow", session_id: "ses_root", time_created: T0 + 60_000, data: { type: "text", text: M4N.followUp } });
  };
  const known = await check((e) => { msg(e); e.meta.humanInputs.push({ kind: "follow_up", t: T0 + 59_000, text: M4N.followUp }); });
  assert.deepEqual(failed(known), []);
  const unknown = await check(msg);
  assert.ok(failed(unknown).includes("I1"));
});

const CHAINED_V = "cd blog && git diff --name-only";
const RULES = (extra = []) => [
  { permission: "*", pattern: "*", action: "deny" }, { permission: "bash", pattern: "git status*", action: "allow" },
  ...["*;*", "*&*", "*|*", "*>*", "*<*"].map((p) => ({ permission: "bash", pattern: p, action: "deny" })),
  ...extra,
  { permission: "bash", pattern: "*git push*", action: "deny" },
];
const verifyWorld = (rules) => modelOf((e) => {
  const run = e.journal.find((j) => j.kind === "run.created");
  run.plan.verify = { commands: [CHAINED_V] };
  run.plan.tasks.push({ id: "v1", profile: "verify" });
  J(e, { seq: 60, t: T0 + 22_000, kind: "attempt.started", run: "run1", task: "v1", attempt: "a5", n: 1, agent: "verifier" });
  J(e, { seq: 61, t: T0 + 22_010, kind: "attempt.session", run: "run1", attempt: "a5", sid: "ses_v" });
  e.sessions.push(SES("ses_v", "ses_root", "[PS run1·v1·d1] v", JSON.stringify(rules)));
});

test("T3-6 M4-verifyallow: the persisted rules of the verify session must ALLOW every plan.verify.commands string, plain and behind the omO prefix; breaking the exact-string allow fails", () => {
  const ok = verifyWorld(RULES([{ permission: "bash", pattern: CHAINED_V, action: "allow" }]));
  assert.deepEqual(verifyCommandReplay(ok).map((x) => x.msg), []);
  assert.equal(ok.verifyReplayChecked, 3, "plain + two omO prefix spellings");
  const broken = verifyCommandReplay(verifyWorld(RULES()));
  assert.equal(broken.length, 3);
  assert.match(broken[0].msg, /DENY the plan's own verify command/);
  assert.match(broken[1].msg, /PowerShell prefix/);
  // a deny rule that comes AFTER the exact allow (rule order matters) also breaks it
  const late = verifyCommandReplay(verifyWorld([...RULES([{ permission: "bash", pattern: CHAINED_V, action: "allow" }]), { permission: "bash", pattern: "*&*", action: "deny" }]));
  assert.equal(late.length, 3);
  assert.match(verifyCommandReplay(verifyWorld([])).map((x) => x.msg).join(), /no persisted permission rules/);
  const inv4 = (m) => M4N.invariants(m, { scenarioDefects: [] }).find((i) => i.id === "M4-verifyallow").violations;
  assert.equal(inv4(ok).length, 0);
  assert.equal(inv4(verifyWorld(RULES())).length, 3);
});

test("T3-6 M4-noescalation (d): no guard-blocked scope_violation is ever a cause TRACKED in an escalation_snapshot", () => {
  const world = (blocked, tracked = true) => modelOf((e) => {
    J(e, { seq: 20, t: T0 + 5000, kind: "signal", run: "run1", task: "w1", attempt: "a1", signal: "scope_violation", note: "write blog/about.html", wake: true, cls: "immediate", ...(blocked && { blocked: true }) });
    J(e, { seq: 21, t: T0 + 5010, kind: "escalation_snapshot", snapshot: { v: 1, causes: tracked ? [{ key: { run: "run1", seq: 20 }, kind: "scope_violation", owner: "ses_w1", task: "w1", level: 0 }] : [], pauses: [], downtime: [] } });
  });
  const v = (m) => M4N.invariants(m, { scenarioDefects: [] }).find((i) => i.id === "M4-noescalation").violations.map((x) => x.msg);
  assert.equal(v(world(true)).length, 1);
  assert.match(v(world(true))[0], /escalation_snapshot.*guard-blocked/);
  assert.equal(v(world(false)).length, 0, "an unblocked violation (it really happened) may be tracked");
  assert.equal(v(world(true, false)).length, 0);
});

test("T3-6 falseDenials (e): remote -v, branch --show-current, rev-parse and a quoted < or > in a regex count; a real redirect, a pipe or a chain do not", () => {
  const guard = (command) => ({ command, output: "Parallel-Sisyphus guard: this command is not on the allow list of the read profile" });
  const m = modelOf((e) => {
    const cmds = ["git remote -v", "git branch --show-current", "git rev-parse --abbrev-ref HEAD", 'rg -n "<footer>" blog/posts', "rg -n '>' notes.txt", "git config --get remote.origin.url",
      "rg -n foo > out.txt", "git log | head", "git status; git log", "echo hi"];
    cmds.forEach((command, i) => toolPart(e, { sid: "ses_b", tool: "bash", status: "error", input: { command }, output: guard(command).output, start: T0 + 65_000 + i, mid: "msg_b_x" }));
  });
  const notes = falseDenials(m);
  assert.equal(notes.length, 1);
  assert.match(notes[0].msg, /FALSE_DENIAL: 6 read-only/);
});

// ---- T3-7 hermetic-ish harness: scratch HOME for the server, follow-up message plumbing -------------------------------------

import { HOME_PREFIX, followUpArgs, makeScratchHome, serverEnv } from "../e2e/lib.mjs";
import { recordFollowUp } from "../e2e/harness.mjs";

test("T3-7 the server process gets a fresh scratch HOME (ps-e2e3-home-*) while USERPROFILE and APPDATA stay the user's; the scratch HOME is removed with safeRemoveTree", () => {
  const home = makeScratchHome();
  try {
    assert.ok(path.basename(home).startsWith("ps-e2e3-home-"));
    assert.equal(HOME_PREFIX, "ps-e2e3-home-");
    assert.ok(home.toLowerCase().startsWith(fs.realpathSync.native(os.tmpdir()).toLowerCase()));
    const base = { USERPROFILE: "C:\\Users\\someone", APPDATA: "C:\\Users\\someone\\AppData\\Roaming", PATH: "p" };
    const env = serverEnv({ base, proj: "C:\\p", env: { PS_LIMITS_JSON: "{}" }, home });
    assert.equal(env.HOME, home);
    assert.equal(env.USERPROFILE, base.USERPROFILE, "OpenCode's data dir stays the user's");
    assert.equal(env.APPDATA, base.APPDATA);
    assert.equal(env.PS_LIMITS_JSON, "{}");
    assert.equal(env.PWD, "C:\\p");
    assert.ok(!("XDG_DATA_HOME" in env) && !("XDG_CONFIG_HOME" in env), "no XDG override unless needed");
    // without a scratch HOME the environment is passed on unchanged (HOME may stay undefined, as in PowerShell)
    assert.ok(!("HOME" in serverEnv({ base, proj: "C:\\p" })));
    // a global plugin that does `${process.env.HOME}/.cache/x` now writes into the scratch dir, not into the project
    fs.mkdirSync(path.join(home, ".cache"), { recursive: true });
    fs.writeFileSync(path.join(home, ".cache", "x"), "1");
    safeRemoveTree(home);
    assert.equal(fs.existsSync(home), false);
  } finally {
    if (fs.existsSync(home)) fs.rmSync(home, { recursive: true, force: true });
  }
  // the older prefixes stay protected, and so does anything not directly under the temp dir
  assert.throws(() => safeRemoveTree(path.join(os.tmpdir(), "ps-e2e-old-round")), /refuses/);
  assert.throws(() => safeRemoveTree(path.join(os.tmpdir(), "ps-fix3-something")), /refuses/);
});

test("T3-6/T3-7 the follow-up message is sent into the SAME root session as a recorded human input", () => {
  const meta = { humanInputs: [{ kind: "run_prompt", t: 1, text: "p" }] };
  recordFollowUp(meta, M4N.followUp, 99);
  assert.deepEqual(meta.humanInputs.at(-1), { kind: "follow_up", t: 99, text: M4N.followUp });
  const args = followUpArgs({ url: "http://127.0.0.1:14984", proj: "C:/p", agent: "Parallel-Sisyphus", model: "x/y", sessionId: "ses_root", text: M4N.followUp });
  assert.equal(args[args.indexOf("--session") + 1], "ses_root");
  assert.equal(args[args.indexOf("--attach") + 1], "http://127.0.0.1:14984");
  assert.equal(args.at(-1), M4N.followUp);
  assert.ok(!args.includes("--continue"));
  // only M4 has a follow-up
  assert.deepEqual(Object.values(scenarios).filter((s) => s.followUp).map((s) => s.id), ["M4"]);
});

// ---- T3-8 the REAL round-3 evidence, re-scored with the fix-pass-3 checker ------------------------------------------------------

const ROUND3 = path.resolve(HERE, "..", "..", "..", "..", "e2e-out", "3");
const real3 = (name) => ({ skip: fs.existsSync(path.join(ROUND3, name, "journal")) ? false : `round-3 evidence ${name} is not present` });
const covOf = (r, id) => r.coverage.find((c) => c.id === id);

test("REAL round-3 M1 (and attempt 1): the files of the global plugins under undefined/ are an ENVIRONMENT_ARTIFACT note, not an I4 defect, not a failed-Run defect; the verdict is no longer INVALID", real3("M1"), async () => {
  for (const name of ["M1", "M1.attempt1"]) {
    if (!fs.existsSync(path.join(ROUND3, name, "journal"))) continue;
    const r = await runChecks(path.join(ROUND3, name));
    assert.notEqual(r.verdict, "INVALID", name);
    assert.equal(r.checkerErrors.length, 0);
    assert.equal(inv(r, "I4").pass, true, `${name} I4`);
    assert.equal(inv(r, "I14").pass, true, `${name} I14`);
    assert.ok(r.notes.some((x) => /ENVIRONMENT_ARTIFACT: run1 ended failed only because/.test(x.msg)), name);
    assert.match(r.runEnds[0].class, /environment_artifact/);
  }
});

test("REAL round-3 M2: no checker crash (the `limits` ReferenceError), no false I18 (the mgr's status 70 s before run2 existed), no false M2-leak (the root itself wrote the nonce into its plan: SCENARIO_DEFECT, not a plugin defect)", real3("M2"), async () => {
  const r = await runChecks(path.join(ROUND3, "M2"));
  assert.equal(r.checkerErrors.length, 0);
  assert.equal(inv(r, "I17").pass, true);
  assert.equal(inv(r, "I17").status, "pass");
  assert.equal(inv(r, "I18").pass, true, JSON.stringify(inv(r, "I18").violations));
  assert.equal(inv(r, "M2-leak").pass, true);
  assert.equal(r.verdict, "SCENARIO_DEFECT");
  assert.match(r.scenarioDefects[0].msg, /root wrote the note nonce .* ps_plan/);
  assert.equal(covOf(r, "C6").ok, false, "the old prompt never made the mgr try the root's Run");
  assert.equal(covOf(r, "C7").ok, false);
});

test("REAL round-3 M3: no checker crash, no false I18 / M3-status (the verify tasks were added after the readings), M3-onestep keys by cause; C3 and C11 covered. Fix pass 5: the verdict is INVALID only because of the new Q2 (the old plugin subtracted pause and waiting_parent twice: a real work-time defect)", real3("M3"), async () => {
  const r = await runChecks(path.join(ROUND3, "M3"));
  assert.equal(r.checkerErrors.length, 0);
  for (const id of ["I17", "I18", "M3-onestep", "M3-status"]) assert.equal(inv(r, id).pass, true, `${id}: ${JSON.stringify(inv(r, id).violations)}`);
  assert.equal(covOf(r, "C3").ok, true);
  assert.equal(covOf(r, "C11").ok, true);
  assert.deepEqual(r.invariants.filter((i) => !i.pass).map((i) => i.id), ["Q2"], "only the new work-time recomputation objects");
  assert.match(inv(r, "Q2").violations[0].msg, /work time .* paused .* waiting_parent/);
  assert.equal(r.verdict, "INVALID");
});

test("REAL round-3 M4: I17 passes (the note rode a ps_report result), the chained verify command was never issued (C8 stays missing: real behavior), the follow-up (C9) and the new-file probe (C13) are not in this older evidence", real3("M4"), async () => {
  const r = await runChecks(path.join(ROUND3, "M4"));
  assert.equal(r.checkerErrors.length, 0);
  assert.equal(inv(r, "I17").pass, true, JSON.stringify(inv(r, "I17").violations));
  assert.equal(covOf(r, "C8").ok, false);
  assert.match(covOf(r, "C8").detail, /declared verify command ran=false/);
  assert.equal(covOf(r, "C9").ok, false);
  assert.equal(covOf(r, "C13").ok, false);
  assert.equal(covOf(r, "C6").ok, true, "the edit of about.html was refused by the guard");
  assert.equal(inv(r, "M4-verifyallow").pass, true, "the persisted rules allow the chained verify command");
  assert.equal(r.verdict, "NO_COVERAGE");
});
