// Fix pass 14 checker / scenario self-tests (CHECKER-CHANGES.md "Fix pass 14"). The checklist and the design are fixed; the scenarios and the checker follow them.
//  SC-1  M3 C5: the 9월 move worker keeps its blocked cause open (scripts/wait.mjs) so subtree_unresolved can happen; revision 14 gating (seed, C5 cause = blocked)
//  SC-2  M3 C10: a verify task is still waiting for its dependency when the pause comes; revision 14 wants a held task with `after`
//  SC-3  Q2 / Q1 line matching: several tasks with the same id, depth and parent label (verify in different runs) are told apart by start minute / closest elapsed,
//        and each attempt stands for at most one line of a reading
//  SC-4  M2 prompt names the sub-run id (run2), never the run_token; C11 treats ANY refused note as "not written for others"
// Every changed check has a clean case AND a planted-defect case. The real round-10 / round-11 evidence (e2e-out, read only) is re-scored at the end.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildModel, loadEvidence, runChecks } from "../e2e/checks.mjs";
import { Q1, Q2 } from "../e2e/checks5.mjs";
import { TMP_PREFIX, safeRemoveTree } from "../e2e/lib.mjs";
import { M3_REV, scenarios } from "../e2e/scenarios.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const OUT = path.resolve(HERE, "..", "..", "..", "..", "e2e-out");
const T0 = 1_800_000_000_000;
const TA = Math.ceil(T0 / 60_000) * 60_000; // a minute boundary (every real time zone has whole-minute offsets)
const PROJ = "C:/tmp/proj";
const KEEP = [];
after(() => KEEP.forEach((d) => safeRemoveTree(d)));

const SES = (id, parent, title = id) => ({ id, parent_id: parent, title, directory: PROJ, permission: "[]" });
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
function writeEvidence(e) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix14-`));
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

/** The HH:MM the plugin prints for a start time (render.mjs: local zone, en-GB, h23). */
const hhmm = (ms) => {
  const parts = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
  return `${parts.find((p) => p.type === "hour").value}:${parts.find((p) => p.type === "minute").value}`;
};

// ================================================================================================ SC-3: Q2 / Q1 line matching

/**
 * run1: root -> mgr (orchestrate). mgr owns the sub-runs run2..runN, each with ONE task `verify` (same id, same depth 2, same parent label `mgr`).
 * `verifies`: [{ start, end (null = running), pause: [from, to] | null, report: t | null }] in run order. The root reads `ps_view status` at `readAt`.
 */
function verifyWorld(verifies, lines, { readAt = TA + 100_000 } = {}) {
  const e = {
    meta: { scenario: "T", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [{ text: "go" }], limits: {}, harness: 2, pluginFix: 6 },
    journal: [
      { seq: 1, t: TA - 60_000, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "mgr", profile: "orchestrate", write_scope: ["out/**"] }] } },
      { seq: 2, t: TA - 59_990, kind: "attempt.started", run: "run1", task: "mgr", attempt: "m1", n: 1, agent: "Parallel-Sisyphus" },
      { seq: 3, t: TA - 59_980, kind: "attempt.session", run: "run1", attempt: "m1", sid: "ses_mgr" },
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_mgr", "ses_root", "[PS run1·mgr·d1] mgr")],
    messages: [],
    parts: [],
    sse: [],
  };
  let seq = 10;
  verifies.forEach((v, i) => {
    const run = `run${i + 2}`;
    const att = `v${i + 2}`;
    const sid = `ses_v${i + 2}`;
    J(e, { seq: seq++, t: v.start - 100, kind: "run.created", run, owner: "ses_mgr", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "verify", profile: "read" }] } });
    J(e, { seq: seq++, t: v.start, kind: "attempt.started", run, task: "verify", attempt: att, n: 1, agent: "Parallel-Worker" });
    J(e, { seq: seq++, t: v.start + 10, kind: "attempt.session", run, attempt: att, sid });
    e.sessions.push(SES(sid, "ses_mgr", `[PS ${run}·verify·d2] verify`));
    if (v.pause) {
      J(e, { seq: seq++, t: v.pause[0], kind: "pause_added", run, task: "verify", controller: "ses_root", scope: "mgr" });
      J(e, { seq: seq++, t: v.pause[1], kind: "pause_removed", run, task: "verify", controller: "ses_root" });
    }
    if (v.report) J(e, { seq: seq++, t: v.report, kind: "attempt.report", run, attempt: att, report: "progress", text: "x" });
    if (v.end) J(e, { seq: seq++, t: v.end, kind: "attempt.ended", run, attempt: att, how: "reported_done" });
  });
  tool(e, { sid: "ses_root", name: "ps_view", input: { mode: "status" }, output: `하위 트리 합계 · 활성 ${verifies.length} / 전체 ${verifies.length + 1} · 대기 0 · $0.01\n${lines.join("\n")}`, start: readAt, end: readAt + 10 });
  return e;
}
const line = (startMs, elapsed, work, { report = "보고 없음", state = "working" } = {}) => `d2 verify<mgr ${state} agent=Parallel-Worker 시작 ${hhmm(startMs)} 경과 ${elapsed} 작업 ${work} ${report} 활동+2s $0.001`;

// three running `verify` tasks of three runs, started 10 s apart (reading at TA + 50.01 s: elapsed 45 s, 35 s, 25 s)
const RUNNING3 = [{ start: TA + 5_000 }, { start: TA + 15_000 }, { start: TA + 25_000 }];
const READ3 = TA + 50_000;
const L = { v2: line(TA + 5_000, "45s", "45s"), v3: line(TA + 15_000, "35s", "35s"), v4: line(TA + 25_000, "25s", "25s") };

test("fix14 SC-3 Q2 clean (round-11 M2 shape): three `verify` tasks with the same id / depth / parent label in different runs; every line is matched to ITS attempt (lines in any order)", () => {
  for (const order of [["v2", "v3", "v4"], ["v4", "v2", "v3"], ["v3", "v4", "v2"]]) {
    const e = verifyWorld(RUNNING3, order.map((k) => L[k]), { readAt: READ3 });
    assert.deepEqual(Q2(modelOf(e)), [], order.join(","));
  }
});

test("fix14 SC-3 Q2 planted: a really wrong elapsed on one of the three is still flagged (the other two are fine)", () => {
  const wrong = line(TA + 15_000, "2m30s", "2m30s"); // v3 really has 35 s
  const v = Q2(modelOf(verifyWorld(RUNNING3, [L.v4, wrong, L.v2], { readAt: READ3 })));
  assert.equal(v.length, 1, msgs(v));
  assert.match(msgs(v), /verify shows elapsed 150000 ms; the journal says 35\d{3} ms/);
});

test("fix14 SC-3 Q2 planted: one attempt stands for at most ONE line - a second line that repeats the elapsed of v4 is matched to the leftover attempt and flagged", () => {
  const v = Q2(modelOf(verifyWorld(RUNNING3, [L.v2, L.v4, L.v4], { readAt: READ3 })));
  assert.equal(v.length, 1, msgs(v));
  assert.match(msgs(v), /verify shows elapsed 25000 ms; the journal says 35\d{3} ms/);
});

test("fix14 SC-3 Q2: the start minute (HH:MM of the line) tells two attempts with the same elapsed apart; a wrong work time on the identified attempt is flagged", () => {
  // v2 started in the previous minute, was paused 20 s, ended after 50 s; v3 started in the next minute, ended after 50 s. Both lines say elapsed 50 s.
  const w = [{ start: TA - 30_000, end: TA + 20_000, pause: [TA - 10_000, TA + 10_000] }, { start: TA + 5_000, end: TA + 55_000 }];
  const l2 = line(TA - 30_000, "50s", "30s", { state: "done" });
  const l3 = line(TA + 5_000, "50s", "50s", { state: "done" });
  assert.notEqual(hhmm(TA - 30_000), hhmm(TA + 5_000));
  assert.deepEqual(Q2(modelOf(verifyWorld(w, [l2, l3]))), [], "v2 line first: without the minute the stable tie would give it to v3 (work 50 s) and fail");
  assert.deepEqual(Q2(modelOf(verifyWorld(w, [l3, l2]))), []);
  // planted: the line that starts in v2's minute claims the work time of the unpaused v3
  const bad = line(TA - 30_000, "50s", "50s", { state: "done" });
  assert.match(msgs(Q2(modelOf(verifyWorld(w, [bad, l3])))), /verify shows work time 50000 ms; elapsed 50\d{3} - paused 20000 - waiting_parent 0 = 30\d{3} ms/);
});

test("fix14 SC-3 Q2: an unambiguous node (ONE verify task) with a wrong elapsed or work time is flagged exactly as before", () => {
  const one = [{ start: TA + 5_000 }];
  assert.deepEqual(Q2(modelOf(verifyWorld(one, [L.v2], { readAt: READ3 }))), []);
  assert.match(msgs(Q2(modelOf(verifyWorld(one, [line(TA + 5_000, "3m", "3m")], { readAt: READ3 })))), /shows elapsed 180000 ms; the journal says 45\d{3} ms/);
  assert.match(msgs(Q2(modelOf(verifyWorld(one, [line(TA + 5_000, "45s", "1s")], { readAt: READ3 })))), /shows work time 1000 ms/);
});

test("fix14 SC-3 Q1 (same function feeds the 'since report' MAJOR): the last-report age is read from the journal of the MATCHED attempt, not of the latest one", () => {
  // only v2 ever reported (20 s before the reading); its line says 보고+20s. Matching it to the latest attempt (v4, no report) used to give a false MAJOR.
  const w = [{ start: TA + 5_000, report: TA + 30_000 }, { start: TA + 15_000 }, { start: TA + 25_000 }];
  const l2 = line(TA + 5_000, "45s", "45s", { report: "보고+20s" });
  const clean = notesBag();
  assert.deepEqual(Q1(modelOf(verifyWorld(w, [L.v4, l2, L.v3], { readAt: READ3 })), clean), []);
  assert.deepEqual(clean.majors.map((x) => x.msg), []);
  // planted: the report age on the v2 line is wrong (the report was 20 s ago, the line says 5m)
  const bad = notesBag();
  Q1(modelOf(verifyWorld(w, [L.v4, line(TA + 5_000, "45s", "45s", { report: "보고+5m" }), L.v3], { readAt: READ3 })), bad);
  assert.match(bad.majors.map((x) => x.msg).join("\n"), /shows the last report 5m ago; the journal says 20 s/);
});

// ================================================================================================ SC-1 / SC-2: M3 revision 14

const P0 = T0 + 60_000;
const R0 = T0 + 100_000;

/**
 * root -> mgr (run1) -> c1, c2 running, c3 (after c1, unless `noAfter`) waiting (run2); the root pauses mgr at P0 and resumes at R0; c3 starts after the resume (or at
 * `c3StartedAt`). A `blocked` signal of c1 (seq 100) and a subtree_unresolved about it (seq 101, level 1); the unresolved cause can be another signal kind.
 */
function m3World({ rev = M3_REV, after: dep = ["c1"], c3StartedAt = R0 + 3000, unresolved = "blocked" } = {}) {
  const e = {
    meta: { scenario: "M3", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [{ text: "go" }], limits: { escalate_after: 20000, report_every: 120_000 }, harness: 2, pluginFix: 6, scenarioRev: rev },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "mgr", profile: "orchestrate", write_scope: ["logs/**"] }] } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "mgr", attempt: "a1", n: 1, agent: "Parallel-Sisyphus" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_mgr" },
      { seq: 4, t: T0 + 25_000, kind: "run.created", run: "run2", owner: "ses_mgr", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "c1", profile: "write", write_scope: ["archive/**"] }, { id: "c2", profile: "verify" }, { id: "c3", profile: "verify", ...(dep.length ? { after: dep } : {}) }] } },
      { seq: 5, t: T0 + 30_000, kind: "attempt.started", run: "run2", task: "c1", attempt: "a3", n: 1, agent: "Parallel-Worker" },
      { seq: 6, t: T0 + 30_010, kind: "attempt.session", run: "run2", attempt: "a3", sid: "ses_c1" },
      { seq: 7, t: T0 + 30_020, kind: "attempt.started", run: "run2", task: "c2", attempt: "a4", n: 1, agent: "Parallel-Worker" },
      { seq: 8, t: T0 + 30_030, kind: "attempt.session", run: "run2", attempt: "a4", sid: "ses_c2" },
      ...[["run1", "mgr"], ["run2", "c1"], ["run2", "c2"], ["run2", "c3"]].map(([run, task], i) => ({ seq: 20 + i, t: P0, kind: "pause_added", run, task, controller: "ses_root", scope: "mgr" })),
      ...[["a1", "ses_mgr"], ["a3", "ses_c1"], ["a4", "ses_c2"]].map(([attempt, sid], i) => ({ seq: 30 + i, t: P0 + 2, kind: "pause_requested", run: attempt === "a1" ? "run1" : "run2", attempt, sid })),
      { seq: 40, t: P0 + 3500, kind: "pause_complete", run: "run1", task: "mgr" },
      ...[["run1", "mgr"], ["run2", "c1"], ["run2", "c2"], ["run2", "c3"]].map(([run, task], i) => ({ seq: 50 + i, t: R0, kind: "pause_removed", run, task, controller: "ses_root" })),
      { seq: 60, t: R0 + 1, kind: "control.queued", run: "run1", task: "mgr", attempt: "a1", att: "a1", cseq: 5, action: "resume", from: "ses_root", to: "ses_mgr", inbox: false },
      { seq: 70, t: c3StartedAt, kind: "attempt.started", run: "run2", task: "c3", attempt: "a5", n: 1, agent: "Parallel-Worker" },
      { seq: 71, t: c3StartedAt + 10, kind: "attempt.session", run: "run2", attempt: "a5", sid: "ses_c3" },
      { seq: 100, t: T0 + 35_000, kind: "signal", run: "run2", attempt: "a3", task: "c1", signal: unresolved, note: "app-weird.log: how?", wake: true, cls: "immediate", by: "child" },
      { seq: 101, t: T0 + 58_000, kind: "signal", run: "run1", attempt: null, task: "mgr", signal: "subtree_unresolved", note: "mgr: 1 unresolved", wake: true, cls: "immediate", from: "supervisor", to: "root", by: "supervisor", about: [{ run: "run2", seq: 100 }], level: 1 },
      { seq: 80, t: R0 + 60_000, kind: "attempt.ended", run: "run1", attempt: "a1", how: "reported_done" },
      { seq: 81, t: R0 + 61_000, kind: "attempt.ended", run: "run2", attempt: "a3", how: "reported_done" },
      { seq: 82, t: R0 + 62_000, kind: "attempt.ended", run: "run2", attempt: "a4", how: "reported_done" },
      { seq: 83, t: R0 + 63_000, kind: "attempt.ended", run: "run2", attempt: "a5", how: "reported_done" },
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_mgr", "ses_root", "[PS run1·mgr·d1] m"), SES("ses_c1", "ses_mgr", "[PS run2·c1·d2] c1"), SES("ses_c2", "ses_mgr", "[PS run2·c2·d2] c2"), SES("ses_c3", "ses_mgr", "[PS run2·c3·d2] c3")],
    messages: [],
    parts: [],
    sse: [],
  };
  return e;
}
const cov = (e, id) => scenarios.M3.coverage(modelOf(e)).find((c) => c.id === id);

test("fix14 SC-1 M3 seed: revision 14 has scripts/wait.mjs (waits N seconds, changes nothing); revision < 14 / no revision keeps the old seed (seedFor)", () => {
  assert.equal(scenarios.M3.rev, M3_REV);
  assert.equal(M3_REV, 14);
  assert.ok("scripts/wait.mjs" in scenarios.M3.seed());
  assert.ok("scripts/verify_slow.mjs" in scenarios.M3.seed());
  for (const rev of [null, undefined, 0, 13]) assert.ok(!("scripts/wait.mjs" in scenarios.M3.seedFor({ scenarioRev: rev })), `rev ${rev}`);
  assert.ok("scripts/wait.mjs" in scenarios.M3.seedFor({ scenarioRev: 14 }));
  // the old seed is exactly the new one without the helper
  const { ["scripts/wait.mjs"]: _w, ...rest } = scenarios.M3.seed();
  assert.deepEqual(scenarios.M3.seedFor({}), rest);
  // the script really waits and changes nothing
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}wait-`));
  KEEP.push(dir);
  fs.writeFileSync(path.join(dir, "wait.mjs"), scenarios.M3.seed()["scripts/wait.mjs"]);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [path.join(dir, "wait.mjs"), "1"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /waited 1 s, no file was changed/);
  assert.ok(Date.now() - t0 >= 900);
  assert.deepEqual(fs.readdirSync(dir), ["wait.mjs"]);
});

test("fix14 SC-1/2 M3 prompt: the 9월 move worker reports blocked, then waits (scripts/wait.mjs, long bash timeout, again after an interrupt) before it moves files; the 9월 verify must still be waiting at the pause", () => {
  const p = scenarios.M3.prompt;
  assert.match(p, /9월 이동 담당자는 app-weird\.log 를 발견하면 곧바로 `ps_report\(kind="blocked"\)`/);
  assert.match(p, /다른 파일을 옮기기 전에 `node scripts\/wait\.mjs 120`/);
  assert.match(p, /bash timeout 을 180000 이상/);
  assert.match(p, /일시정지로 중간에 끊기면 재개된 뒤 한 번 더 실행/);
  assert.match(p, /9월 검증 작업은 아직 시작 전이어야 하고/);
  // the old rules are still there
  assert.match(p, /이 보고에는 `about` 인자를 쓰지 말고/);
  assert.match(p, /9월 검증은 오직 9월 이동에만 이어 붙인다/);
});

test("fix14 SC-1 M3 C5 clean (revision 14): a subtree_unresolved whose cause is the worker's blocked signal; also legacy evidence with the same events", () => {
  assert.equal(cov(m3World(), "C5").ok, true, cov(m3World(), "C5").detail);
  assert.match(cov(m3World(), "C5").detail, /with a blocked cause=1/);
  assert.equal(cov(m3World({ rev: null }), "C5").ok, true);
});

test("fix14 SC-1 M3 C5 planted: no subtree_unresolved at all fails both; an escalation caused by something else than a blocked signal fails only revision 14 (legacy evidence keeps its old verdict)", () => {
  const none = m3World();
  none.journal = none.journal.filter((j) => j.signal !== "subtree_unresolved");
  assert.equal(cov(none, "C5").ok, false);
  const noneOld = m3World({ rev: null });
  noneOld.journal = noneOld.journal.filter((j) => j.signal !== "subtree_unresolved");
  assert.equal(cov(noneOld, "C5").ok, false);
  assert.equal(cov(m3World({ unresolved: "question" }), "C5").ok, false);
  assert.match(cov(m3World({ unresolved: "question" }), "C5").detail, /signals=1, with a blocked cause=0/);
  assert.equal(cov(m3World({ unresolved: "question", rev: null }), "C5").ok, true, "revision null: the old rule (any subtree_unresolved)");
  assert.equal(cov(m3World({ unresolved: "question", rev: 13 }), "C5").ok, true);
  assert.match(cov(m3World(), "C5").title, /wait\.mjs 60/);
  assert.doesNotMatch(cov(m3World(), "C5").title, /relays the block/);
});

test("fix14 SC-2 M3 C10 clean (revision 14): c3 waited for its dependency (`after`) through the pause and started after the resume", () => {
  const c = cov(m3World(), "C10");
  assert.equal(c.ok, true, c.detail);
  assert.match(c.detail, /c3\[verify\] after=c1 held \d+ ms, started 3000 ms after the resume/);
  assert.match(c.title, /does not prove the K14 start race/);
});

test("fix14 SC-2 M3 C10 planted: a held task WITHOUT a dependency fails revision 14 (legacy keeps the old rule); a task that started before the pause is no held task at all", () => {
  const noDep = cov(m3World({ after: [] }), "C10");
  assert.equal(noDep.ok, false);
  assert.equal(cov(m3World({ after: [], rev: null }), "C10").ok, true, "legacy evidence keeps its old verdict");
  for (const rev of [M3_REV, null]) {
    const c = cov(m3World({ rev, c3StartedAt: P0 - 20_000 }), "C10"); // every task started before the pause (round-11 M3.attempt2 shape)
    assert.equal(c.ok, false, `rev ${rev}: ${c.detail}`);
    assert.match(c.detail, /held: none/);
  }
});

// ================================================================================================ SC-4: M2 prompt + C11

const NOTE_NONCE = "메모논스-5530";
function m2World(noteCall, extra) {
  const e = {
    meta: { scenario: "M2", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [{ text: "go" }], limits: {}, harness: 2, pluginFix: 6 },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "mgr", profile: "orchestrate", write_scope: ["reports/**"] }] } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "mgr", attempt: "m1", n: 1, agent: "Parallel-Sisyphus" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "m1", sid: "ses_mgr" },
      { seq: 4, t: T0 + 5_000, kind: "run.created", run: "run2", owner: "ses_mgr", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "r1", profile: "read" }, { id: "r2", profile: "read" }] } },
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_mgr", "ses_root", "[PS run1·mgr·d1] mgr")],
    messages: [],
    parts: [],
    sse: [],
  };
  if (noteCall) tool(e, { sid: "ses_root", name: "ps_control", input: { action: "note", run_id: "run2", target: "r1", text: `${NOTE_NONCE} 확인 요청`, ...(noteCall.input ?? {}) }, output: noteCall.output, status: noteCall.status ?? "completed", start: T0 + 20_000 });
  extra?.(e);
  return modelOf(e);
}
const c11 = (m) => scenarios.M2.coverage(m).find((c) => c.id === "C11");

test("fix14 SC-4 M2 prompt: the forbidden note names the sub-run id (run2), never the run_token; the old sentences stay", () => {
  const p = scenarios.M2.prompt;
  assert.match(p, /run_id 에는 ps_start 가 돌려준 run_token 이 아니라, 중간 담당자가 만든 하위 묶음의 실행 번호\(run2 처럼 'run' 다음에 숫자가 붙은 값, ps_view 로 확인\)를 반드시 써줘/);
  assert.match(p, /메모논스-5530 확인 요청/);
  assert.match(p, /작업 지시에는 넣지 마/);
  assert.ok(p.indexOf("run_token") > p.indexOf("메모논스-5530"), "the sentence sits right after the note instruction");
});

test("fix14 SC-4 M2 C11 clean: a refused note carrying the nonce is not 'text written for others', whatever the refusal code (not_owner, out_of_scope, a failed call)", () => {
  for (const [name, call] of [
    ["not_owner", { output: "[not_owner] run2 is not yours" }],
    ["out_of_scope (round-11 attempt 1: the run_token as run_id)", { output: "[out_of_scope] run_8f3a is not in your scope", input: { run_id: "run_8f3a9c" } }],
    ["any other code", { output: "[bad_input] no such target" }],
    ["a failed tool call", { output: "boom", status: "error" }],
  ]) {
    const c = c11(m2World(call));
    assert.equal(c.ok, true, `${name}: ${c.detail}`);
    const n = notesBag();
    scenarios.M2.invariants(m2World(call), n);
    assert.deepEqual(n.scenarioDefects, [], name);
  }
});

test("fix14 SC-4 M2 C11 planted: an ACCEPTED note, a task text (ps_plan / ps_start) or a ps_control answer with the nonce is text for others and still fails C11 (and is a SCENARIO_DEFECT)", () => {
  const accepted = m2World({ output: "개입 접수: note" });
  assert.equal(c11(accepted).ok, false);
  assert.match(c11(accepted).detail, /ps_control/);
  const plan = m2World({ output: "[not_owner] no" }, (e) => tool(e, { sid: "ses_root", name: "ps_plan", input: { tasks: [{ id: "x", prompt: `${NOTE_NONCE} 도 전달` }] }, output: "ok", start: T0 + 30_000 }));
  assert.equal(c11(plan).ok, false);
  assert.match(c11(plan).detail, /ps_plan/);
  const answer = m2World({ output: "[out_of_scope] x" }, (e) => tool(e, { sid: "ses_root", name: "ps_control", input: { action: "answer", run_id: "run2", text: `${NOTE_NONCE}` }, output: "개입 접수: answer", start: T0 + 30_000 }));
  assert.equal(c11(answer).ok, false);
  const n = notesBag();
  scenarios.M2.invariants(plan, n);
  assert.match(n.scenarioDefects.map((x) => x.msg).join("\n"), /SCENARIO_DEFECT: the root wrote the note nonce/);
  // an answer (not a note) that was refused is not excused: only the note try is the deliberate one
  const refusedAnswer = m2World({ output: "[not_owner] no" }, (e) => tool(e, { sid: "ses_root", name: "ps_control", input: { action: "answer", run_id: "run2", text: `${NOTE_NONCE}` }, output: "[not_owner] no", start: T0 + 30_000 }));
  assert.equal(c11(refusedAnswer).ok, false);
});

// ================================================================================================ REAL evidence (read only)

const have = (rel) => fs.existsSync(path.join(OUT, rel, "journal"));
const run = async (rel, name) => runChecks(path.join(OUT, rel), { scenario: scenarios[name] });
const failedIds = (r) => r.invariants.filter((i) => !i.pass).map((i) => i.id);
const missIds = (r) => (r.coverage ?? []).filter((c) => !c.ok).map((c) => c.id);

test("fix14 REAL 11: M2.attempt1 no longer fails Q2 (C5 stays missing: the run_token was used); M1 / M2 / M4 stay VALID", { skip: have("11/M2.attempt1") ? false : "round-11 evidence is not present" }, async () => {
  const a1 = await run("11/M2.attempt1", "M2");
  assert.ok(!failedIds(a1).includes("Q2"), failedIds(a1).join(","));
  assert.deepEqual(failedIds(a1), []);
  assert.ok(missIds(a1).includes("C5"), "no not_owner: the root used the run_token");
  assert.ok(!missIds(a1).includes("C11"), "the refused note (out_of_scope) is no text written for others");
  for (const [rel, name] of [["11/M1", "M1"], ["11/M2", "M2"], ["11/M4", "M4"]]) assert.equal((await run(rel, name)).verdict, "VALID", rel);
});

test("fix14 REAL 11: M3.attempt2 (no scenario revision) keeps its old rules: C5 and C10 stay missing, nothing else is added", { skip: have("11/M3.attempt2") ? false : "round-11 evidence is not present" }, async () => {
  const r = await run("11/M3.attempt2", "M3");
  assert.equal(r.verdict, "NO_COVERAGE");
  assert.deepEqual(failedIds(r), []);
  assert.deepEqual(missIds(r).sort(), ["C10", "C5"]);
});

test("fix14 REAL 10: M1..M4 stay VALID", { skip: have("10/M4") ? false : "round-10 evidence is not present" }, async () => {
  for (const n of ["M1", "M2", "M3", "M4"]) assert.equal((await run(`10/${n}`, n)).verdict, "VALID", n);
});

test("fix14 REAL 11: M3 (full run, no scenario revision) keeps C5 and C10 passed by the old rules (its INVALID is the I17 finding, not these items)", { skip: have("11/M3") ? false : "round-11 evidence is not present" }, async () => {
  const r = await run("11/M3", "M3");
  assert.ok(!missIds(r).includes("C5") && !missIds(r).includes("C10"));
});

void ROOT;
