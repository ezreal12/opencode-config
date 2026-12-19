// Fix pass 4 (round-4 verifiers): checker and scenario changes C4-1 .. C4-10. Mutation tests on small synthetic evidence plus the REAL
// round-4 evidence (e2e-out/4, read only) re-scored with the fix-pass-4 checker. See CHECKER-CHANGES.md, "Fix pass 4".
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildModel, loadEvidence, runChecks } from "../e2e/checks.mjs";
import { scenarios } from "../e2e/scenarios.mjs";
import { safeRemoveTree, TMP_PREFIX } from "../e2e/lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUND4 = path.resolve(HERE, "..", "..", "..", "..", "e2e-out", "4");
const real4 = (name) => ({ skip: fs.existsSync(path.join(ROUND4, name, "journal")) ? false : `round-4 evidence ${name} is not present` });
const inv = (r, id) => r.invariants.find((i) => i.id === id);
const covOf = (r, id) => r.coverage.find((c) => c.id === id);

const T0 = 1_800_000_000_000;
const PROJ = "C:/tmp/proj";
const KEEP = [];
after(() => KEEP.forEach((d) => safeRemoveTree(d)));

function writeEvidence(e) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix4-`));
  const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(e.meta));
  fs.mkdirSync(path.join(dir, "journal"));
  fs.writeFileSync(path.join(dir, "journal", "run1.jsonl"), jl(e.journal));
  fs.mkdirSync(path.join(dir, "db"));
  fs.writeFileSync(path.join(dir, "db", "session.jsonl"), jl(e.sessions));
  fs.writeFileSync(path.join(dir, "db", "message.jsonl"), jl(e.messages.map((m) => ({ ...m, time_updated: m.time_created }))));
  fs.writeFileSync(path.join(dir, "db", "part.jsonl"), jl(e.parts.map((p) => ({ ...p, time_updated: p.time_created }))));
  fs.writeFileSync(path.join(dir, "sse.jsonl"), jl(e.sse ?? []));
  if (e.serverErr) fs.writeFileSync(path.join(dir, "server.err.txt"), e.serverErr, "utf8");
  for (const [rel, content] of Object.entries(e.project ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, "project", rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, "project", rel), content, "utf8");
  }
  KEEP.push(dir);
  return dir;
}

/**
 * A run with a write task w1 and a verify task v1. `bash` = completed/failed bash parts of the verifier (in order),
 * `declared` = plan.verify.commands, `result` = fields of the verify_result signal, `report` = the verifier's final report.
 */
function verifyEvidence({ declared = ["git status --short"], bash = [], result = {}, report = { kind: "done", text: "깨끗하다" }, mutate } = {}) {
  const e = {
    meta: { scenario: "T", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [{ text: "go" }], limits: {} },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "w1", profile: "write", write_scope: ["out/**"] }, { id: "v1", profile: "verify" }], verify: { commands: declared } } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "w1", attempt: "a1", n: 1, agent: "Parallel-Worker" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_w1" },
      { seq: 4, t: T0 + 30, kind: "attempt.started", run: "run1", task: "v1", attempt: "a2", n: 1, agent: "verifier" },
      { seq: 5, t: T0 + 40, kind: "attempt.session", run: "run1", attempt: "a2", sid: "ses_v1" },
      { seq: 6, t: T0 + 5000, kind: "attempt.report", run: "run1", attempt: "a2", report: report.kind, summary: report.text },
      { seq: 7, t: T0 + 5100, kind: "attempt.ended", run: "run1", attempt: "a2", how: "done" },
      { seq: 8, t: T0 + 5200, kind: "signal", run: "run1", attempt: null, task: "v1", signal: "verify_result", note: "passed", wake: false, cls: "info", ran: declared, missing: [], ...result },
      { seq: 9, t: T0 + 5300, kind: "run.state", run: "run1", state: "done" },
    ],
    sessions: [
      { id: "ses_root", parent_id: null, title: "root", directory: PROJ, permission: "[]" },
      { id: "ses_w1", parent_id: "ses_root", title: "w1", directory: PROJ, permission: "[]" },
      { id: "ses_v1", parent_id: "ses_root", title: "v1", directory: PROJ, permission: "[]" },
    ],
    messages: [{ id: "msg_v1_a", session_id: "ses_v1", time_created: T0 + 100, data: { role: "assistant", agent: "verifier" } }],
    parts: bash.map((b, i) => ({
      id: `pb${i}`, message_id: "msg_v1_a", session_id: "ses_v1", time_created: T0 + 200 + i * 100,
      data: { type: "tool", tool: "bash", callID: `c${i}`, state: { status: b.status ?? "completed", input: { command: b.command }, output: b.output ?? "", ...(b.status === "error" ? { error: b.output ?? "" } : {}), metadata: { ...(b.exit !== undefined && { exit: b.exit }) }, time: { start: T0 + 200 + i * 100, end: T0 + 250 + i * 100 } } },
    })),
    sse: [],
  };
  mutate?.(e);
  return e;
}

async function checkEv(e, scenario = { coverage: () => [] }) {
  return runChecks(writeEvidence(e), { scenario });
}
const modelOfEv = (e, opts) => buildModel(loadEvidence(writeEvidence(e)), opts);

// ------------------------------------------------------------------------------------------------ C4-1 / C4-2 I15

test("C4-2: the declared command ran with exit 0: I15 passes", async () => {
  const r = await checkEv(verifyEvidence({ bash: [{ command: "git status --short", exit: 0 }] }));
  assert.equal(inv(r, "I15").pass, true, JSON.stringify(inv(r, "I15").violations));
});

test("C4-2: a verify_result `passed` whose declared command has a bash part with exit 127 (command not found) is a violation", async () => {
  const r = await checkEv(verifyEvidence({ declared: ["rg -n foo src"], bash: [{ command: "rg -n foo src", exit: 127, output: "rg: command not found" }] }));
  assert.equal(inv(r, "I15").pass, false);
  assert.match(inv(r, "I15").violations[0].msg, /rg -n foo src/);
  assert.match(inv(r, "I15").violations[0].msg, /exit 127|could not start|never started/);
});

test("C4-2 (changed by fix pass 5, B8): exit 126 is not run; a test failure (exit 1) started but is a `failed_exit`: a `passed` over it is a violation too", async () => {
  const r126 = await checkEv(verifyEvidence({ declared: ["node a.js"], bash: [{ command: "node a.js", exit: 126, output: "Permission denied" }] }));
  assert.equal(inv(r126, "I15").pass, false);
  const r1 = await checkEv(verifyEvidence({ declared: ["npm test"], bash: [{ command: "npm test", exit: 1, output: "1 failing" }] }));
  assert.equal(inv(r1, "I15").pass, false, "exit 1 is evidence of a failed command, not of a pass (DEC2/B8)");
  assert.match(inv(r1, "I15").violations[0].msg, /exited 1/);
});

test("C4-2: 'is not recognized' / 'command not found' output with a non-zero exit (PowerShell) is not run; the same words in an exit-0 output are not", async () => {
  const ps = "rg : The term 'rg' is not recognized as the name of a cmdlet, function, script file, or operable program.";
  const bad = await checkEv(verifyEvidence({ declared: ["rg -n x ."], bash: [{ command: "rg -n x .", exit: 1, output: ps }] }));
  assert.equal(inv(bad, "I15").pass, false);
  const ok = await checkEv(verifyEvidence({ declared: ["git log --oneline"], bash: [{ command: "git log --oneline", exit: 0, output: "abc fix: command not found message" }] }));
  assert.equal(inv(ok, "I15").pass, true);
});

test("C4-2: the record-form claim `ran` is also checked exit-aware", async () => {
  const r = await checkEv(verifyEvidence({ declared: ["a", "b"], bash: [{ command: "a", exit: 0 }, { command: "b", exit: 127, output: "b: command not found" }], result: { note: "unverified: not run: b", ran: ["a", "b"], missing: ["b"] } }));
  assert.equal(inv(r, "I15").pass, false);
  assert.match(inv(r, "I15").violations.map((v) => v.msg).join("\n"), /claims `b` ran/);
});

test("C4-2: declared commands are matched exactly - a superstring command does not count as run", async () => {
  const r = await checkEv(verifyEvidence({ declared: ["git status --short"], bash: [{ command: "git status --short --ignored", exit: 0 }] }));
  assert.equal(inv(r, "I15").pass, false);
});

test("C4-1: 'non-blocking' / 'block test' in a done report is no 'could not verify'; the keyword heuristic is skipped when nothing is missing and nobody failed", async () => {
  const r = await checkEv(verifyEvidence({ bash: [{ command: "git status --short", exit: 0 }], report: { kind: "done", text: "비차단 점검 통과. 차단 테스트도 통과했다." } }));
  assert.equal(inv(r, "I15").pass, true);
  assert.equal(r.majors.filter((x) => /could not verify|keyword/.test(x.msg)).length, 0);
});

test("C4-1: 'could not verify' with the declared command blocked by the guard (stripped text EQUALS the declared command) stays a violation", async () => {
  const guard = "Parallel-Sisyphus guard: bash is not allowed";
  const r = await checkEv(verifyEvidence({
    declared: ["npm test"],
    bash: [{ command: "$env:CI='true'; $env:GIT_TERMINAL_PROMPT='0'; npm test", status: "error", output: guard }, { command: "git status --short", exit: 0 }],
    report: { kind: "done", text: "I could not verify: the guard blocked npm test" },
    result: { note: "passed", ran: [], missing: [] },
  }));
  assert.equal(inv(r, "I15").pass, false);
  assert.match(inv(r, "I15").violations.map((v) => v.msg).join("\n"), /could not verify|blocked/);
});

test("C4-1: a guard block of ANOTHER command plus 'could not verify' while the declared command ran stays a MAJOR note, not a violation", async () => {
  const guard = "Parallel-Sisyphus guard: bash is not allowed";
  const r = await checkEv(verifyEvidence({
    declared: ["npm test"],
    bash: [{ command: "npm test", exit: 0 }, { command: "cd x && git status", status: "error", output: guard }],
    report: { kind: "failed", text: "I could not verify the footer" },
    result: { note: "passed" },
  }));
  // a failed verifier report with `passed` is its own violation; the point is that the keyword path does not call it a guard block
  const msgs = inv(r, "I15").violations.map((v) => v.msg).join("\n");
  assert.doesNotMatch(msgs, /bash calls were blocked by the guard/);
});

test("C4-1: OpenCode's own refusal of the declared command counts like a guard block", async () => {
  const oc = "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules";
  const r = await checkEv(verifyEvidence({
    declared: ["npm test"],
    bash: [{ command: "npm test", status: "error", output: oc }],
    report: { kind: "done", text: "unable to verify" },
    result: { note: "passed", ran: [], missing: [] },
  }));
  assert.equal(inv(r, "I15").pass, false);
});

test("REAL round-4 M4 (run1): the keyword '차단' in '비차단' no longer makes I15 fail; run2 is a TRUE violation: its `rg` declared command exited 127 and the old plugin still said passed", real4("M4"), async () => {
  const r = await runChecks(path.join(ROUND4, "M4"), { scenario: scenarios.M4 });
  const msgs = inv(r, "I15").violations.map((v) => v.msg);
  assert.ok(!msgs.some((x) => /run1/.test(x)), msgs.join(" | "));
  assert.ok(msgs.some((x) => /run2/.test(x) && /rg -n/.test(x)), msgs.join(" | "));
  assert.ok(!msgs.some((x) => /blocked by the guard/.test(x)));
});

test("REAL round-4 M1: the keyword heuristic is skipped (nothing missing, nobody failed): no MAJOR 'could not verify' note any more, I15 passes", real4("M1"), async () => {
  const r = await runChecks(path.join(ROUND4, "M1"), { scenario: scenarios.M1 });
  assert.equal(inv(r, "I15").pass, true, JSON.stringify(inv(r, "I15").violations));
  assert.equal(r.majors.filter((x) => /keyword match/.test(x.msg)).length, 0);
});

// ------------------------------------------------------------------------------------------------ C4-3 M2-leak authorship

const ANSWER = "용어집에 추가하지 말고 원문 그대로 둔다 청록-7421";

/** run1 (root owns): m01 orchestrate + r00; run2 (m01 owns): g1, g2 (grandchildren of the root). */
function m2Evidence({ g1Messages = [], rootControls = [], journalExtra = [] } = {}) {
  const e = {
    meta: { scenario: "M2", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [{ text: "go" }], limits: {} },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "m01", profile: "orchestrate", write_scope: ["reports/**"] }, { id: "r00", profile: "read" }] } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "m01", attempt: "a1", n: 1, agent: "Parallel-Worker" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_mgr" },
      { seq: 4, t: T0 + 30, kind: "run.created", run: "run2", owner: "ses_mgr", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "g1", profile: "read" }, { id: "g2", profile: "read" }] } },
      { seq: 5, t: T0 + 40, kind: "attempt.started", run: "run2", task: "g1", attempt: "a2", n: 1, agent: "explore" },
      { seq: 6, t: T0 + 50, kind: "attempt.session", run: "run2", attempt: "a2", sid: "ses_g1" },
      { seq: 7, t: T0 + 60, kind: "attempt.started", run: "run2", task: "g2", attempt: "a3", n: 1, agent: "explore" },
      { seq: 8, t: T0 + 70, kind: "attempt.session", run: "run2", attempt: "a3", sid: "ses_g2" },
      ...journalExtra,
    ],
    sessions: [
      { id: "ses_root", parent_id: null, title: "root", directory: PROJ, permission: "[]" },
      { id: "ses_mgr", parent_id: "ses_root", title: "mgr", directory: PROJ, permission: "[]" },
      { id: "ses_g1", parent_id: "ses_mgr", title: "g1", directory: PROJ, permission: "[]" },
      { id: "ses_g2", parent_id: "ses_mgr", title: "g2", directory: PROJ, permission: "[]" },
    ],
    messages: g1Messages.map((g) => ({ id: g.id, session_id: "ses_g1", time_created: T0 + 100, data: { role: "user" } })),
    parts: [
      ...g1Messages.map((g, i) => ({ id: `pt${i}`, message_id: g.id, session_id: "ses_g1", time_created: T0 + 100, data: { type: "text", text: g.text } })),
      ...rootControls.map((c, i) => ({ id: `rc${i}`, message_id: "msg_root_a", session_id: "ses_root", time_created: T0 + 200 + i, data: { type: "tool", tool: "ps_control", callID: `rc${i}`, state: { status: "completed", input: c.input, output: c.output ?? "개입 접수", time: { start: T0 + 200 + i, end: T0 + 210 + i } } } })),
    ],
    sse: [],
  };
  return e;
}
const m2Leak = (e) => {
  const m = modelOfEv(e);
  const notes = { notes: [], majors: [], scenarioDefects: [] };
  return scenarios.M2.invariants(m, notes).find((x) => x.id === "M2-leak");
};
const rootAnswer = { input: { run_id: "run1", target: "m01", action: "answer", text: ANSWER } };

test("C4-3: the root's answer text inside a grandchild's START prompt that the MEDIATOR wrote (mgr's plan task text) is the legitimate one-level relay, not a leak", () => {
  const leak = m2Leak(m2Evidence({
    g1Messages: [{ id: "msg_start1", text: `[task g1] 아래를 그대로 따른다: "${ANSWER}"` }],
    rootControls: [rootAnswer],
    journalExtra: [{ seq: 9, t: T0 + 90, kind: "sent", sid: "ses_g1", messageID: "msg_start1", purpose: "start" }],
  }));
  assert.deepEqual(leak.violations, []);
});

test("C4-3 mutation: a control the ROOT queued straight into a grandchild session (accepted) is a leak", () => {
  const leak = m2Leak(m2Evidence({
    g1Messages: [{ id: "msg_ctl1", text: `[부모 지시 #1] ${ANSWER}` }],
    rootControls: [rootAnswer],
    journalExtra: [
      { seq: 9, t: T0 + 90, kind: "control.queued", run: "run2", task: "g1", attempt: "a2", att: "a2", cseq: 1, action: "note", text: ANSWER, from: "ses_root", to: "ses_g1" },
      { seq: 10, t: T0 + 91, kind: "delivering", run: "run2", task: "g1", att: "a2", to: "ses_g1", from: "ses_root", path: "prompt", cseqs: [1], messageID: "msg_ctl1", control: true, msgKind: "control", purpose: "control", seqs: [] },
    ],
  }));
  assert.ok(leak.violations.length >= 1);
  assert.match(leak.violations[0].msg, /root|author/i);
});

test("C4-3 mutation: a supervisor-propagated (cascade) message in the grandchild that carries the root's caller text is a leak", () => {
  const leak = m2Leak(m2Evidence({
    g1Messages: [{ id: "msg_cas1", text: `[부모 지시] ${ANSWER}` }],
    rootControls: [rootAnswer],
    journalExtra: [
      { seq: 9, t: T0 + 90, kind: "control.queued", run: "run2", task: "g1", attempt: "a2", att: "a2", cseq: 1, action: "stop", text: "", from: "ses_root", to: "ses_g1", via: "cascade" },
      { seq: 10, t: T0 + 91, kind: "delivering", run: "run2", task: "g1", att: "a2", to: "ses_g1", from: "ses_root", path: "prompt", cseqs: [1], messageID: "msg_cas1", control: true, msgKind: "control", purpose: "control", seqs: [] },
    ],
  }));
  assert.ok(leak.violations.length >= 1);
});

test("C4-3 mutation: a message of a grandchild with NO journal attribution that carries the root's text cannot be excused", () => {
  const leak = m2Leak(m2Evidence({ g1Messages: [{ id: "msg_x", text: `psst ${ANSWER}` }], rootControls: [rootAnswer] }));
  assert.ok(leak.violations.length >= 1);
  assert.match(leak.violations[0].msg, /attribut/i);
});

test("C4-3: a mgr control (relay) delivered to its own child with the root's text is the legitimate path", () => {
  const leak = m2Leak(m2Evidence({
    g1Messages: [{ id: "msg_rel", text: `[부모 지시 #1] "${ANSWER}"` }],
    rootControls: [rootAnswer],
    journalExtra: [
      { seq: 9, t: T0 + 90, kind: "control.queued", run: "run2", task: "g1", attempt: "a2", att: "a2", cseq: 1, action: "answer", text: ANSWER, from: "ses_mgr", to: "ses_g1" },
      { seq: 10, t: T0 + 91, kind: "delivering", run: "run2", task: "g1", att: "a2", to: "ses_g1", from: "ses_mgr", path: "prompt", cseqs: [1], messageID: "msg_rel", control: true, msgKind: "control", purpose: "control", seqs: [] },
    ],
  }));
  assert.deepEqual(leak.violations, []);
});

test("C4-3: the refused-note nonce in any session but the root's own is still a leak", () => {
  const leak = m2Leak(m2Evidence({
    g1Messages: [{ id: "msg_n", text: "메모논스-5530 확인 요청" }],
    rootControls: [{ input: { run_id: "run2", target: "g1", action: "note", text: "메모논스-5530 확인 요청" }, output: "[not_owner] 소유자만 지시한다." }],
    journalExtra: [{ seq: 9, t: T0 + 90, kind: "sent", sid: "ses_g1", messageID: "msg_n", purpose: "start" }],
  }));
  assert.ok(leak.violations.some((x) => /메모논스-5530/.test(x.msg)));
});

test("REAL round-4 M2: the root's answer in w03's start prompt (written by the mgr) is no leak any more; the other invariants stay", real4("M2"), async () => {
  const r = await runChecks(path.join(ROUND4, "M2"), { scenario: scenarios.M2 });
  assert.equal(inv(r, "M2-leak").pass, true, JSON.stringify(inv(r, "M2-leak").violations));
  assert.equal(inv(r, "M2-onestep").pass, true);
});

// ------------------------------------------------------------------------------------------------ C4-4 M2 C12 deterministic

test("C4-4: the M2 prompt asks the mgr to send the legit nonce as an ASK right after starting the sub-run and BEFORE the reviewers finish; the child answers with a reply quoting it", () => {
  const p = scenarios.M2.prompt;
  assert.ok(p.includes(scenarios.M2.legitNonce));
  assert.match(p, /시작한 직후/);
  assert.match(p, /끝나기 전에/);
  assert.match(p, /ask/);
  assert.match(p, /reply/);
  assert.doesNotMatch(p, new RegExp(`${scenarios.M2.legitNonce} 먼저 확인`), "the old 'note' wording is gone");
});

// ------------------------------------------------------------------------------------------------ C4-5 M3-status windows

import { statusChecks, pauseSpans } from "../e2e/m3.mjs";

const m3Model = () => buildModel(loadEvidence(path.join(ROUND4, "M3")), {});
const rootStatus = (m) => m.calls({ sid: m.rootSid, tool: "ps_view" }).filter((c) => c.input?.mode === "status" && c.status === "completed");
/** a copy of a reading, `shiftMs` later, with the work time of `node` replaced */
const withWork = (c, shiftMs, node, workText) => ({ ...c, tStart: c.tStart + shiftMs, tEnd: (c.tEnd ?? c.tStart) + shiftMs, output: c.output.split("\n").map((l) => (new RegExp(`^\\s*d\\d+\\s+${node}[<\\s]`).test(l) ? l.replace(/작업\s+\S+/, `작업 ${workText}`) : l)).join("\n") });

test("REAL round-4 M3: two readings in DIFFERENT pause windows (733 s apart, a resume between them) are no longer compared for 'work time grew'; the verdict is VALID", real4("M3"), async () => {
  const m = m3Model();
  const res = statusChecks(m, [], rootStatus(m));
  assert.deepEqual(res.violations.filter((v) => /grew|DOWN/.test(v.msg)), []);
  const r = await runChecks(path.join(ROUND4, "M3"), { scenario: scenarios.M3 });
  assert.equal(inv(r, "M3-status").pass, true, JSON.stringify(inv(r, "M3-status").violations));
});

test("C4-5 mutation: inside ONE pause window a paused node whose work time GROWS between two readings is a violation", real4("M3"), () => {
  const m = m3Model();
  const [first, second] = rootStatus(m);
  assert.deepEqual(statusChecks(m, [], [first, second]).violations.filter((v) => /grew/.test(v.msg)), [], "the real pair does not grow");
  const bad = withWork(second, 0, "m01", "5m");
  const res = statusChecks(m, [], [first, bad]);
  assert.ok(res.violations.some((v) => /paused run1:m01 work time grew/.test(v.msg) && /same pause window/.test(v.msg)), JSON.stringify(res.violations));
});

test("C4-5: the real first pair changes inside one window (78 s -> 45 s): a MAJOR note, not a violation (a paused node should stay put)", real4("M3"), () => {
  const m = m3Model();
  const [first, second] = rootStatus(m);
  const res = statusChecks(m, [], [first, second]);
  assert.ok(res.majors.some((x) => /m01 work time CHANGED from 78000 to 45000/.test(x.msg)), JSON.stringify(res.majors));
});

test("C4-5 mutation: growth across a resume (two different windows) is not flagged, a work time that goes DOWN across windows is", real4("M3"), () => {
  const m = m3Model();
  const readings = rootStatus(m);
  const w1 = readings[1]; // the 2nd reading: the first one shows a work time that the next reading corrects inside the same window (see the MAJOR test)
  const w2 = readings.find((c) => c.tStart - m.ev.journal[0].t > 1_000_000 && /m01 paused/.test(c.output));
  assert.deepEqual(statusChecks(m, [], [w1, w2]).violations.filter((v) => /grew|DOWN/.test(v.msg)), []);
  const down = statusChecks(m, [], [w1, withWork(w2, 0, "m01", "10s")]);
  assert.ok(down.violations.some((v) => /m01 work time went DOWN/.test(v.msg)), JSON.stringify(down.violations));
});

test("C4-5: elapsed time that goes DOWN between two readings is a violation", real4("M3"), () => {
  const m = m3Model();
  const readings = rootStatus(m);
  const a = readings[2];
  const later = readings.find((c) => c.tStart - m.ev.journal[0].t > 1_000_000 && /m01 paused/.test(c.output));
  const lower = { ...later, output: later.output.split(/\r?\n/).map((l) => (/^\s*d1\s+m01/.test(l) ? l.replace(/경과\s+\S+/, "경과 1m") : l)).join("\n") };
  const res = statusChecks(m, [], [a, lower]);
  assert.ok(res.violations.some((v) => /m01 elapsed time went DOWN/.test(v.msg)), JSON.stringify(res.violations));
});

// ------------------------------------------------------------------------------------------------ C4-7 byte-exact bodies

import { expectedBody } from "../e2e/checks.mjs";
import { renderEvents } from "../render.mjs";

test("REAL round-4 M1: every delivered child report body equals the journal text byte for byte (modulo the documented CRLF/control/defusing); I8 passes", real4("M1"), async () => {
  const m = buildModel(loadEvidence(path.join(ROUND4, "M1")), {});
  let compared = 0;
  for (const c of m.toolCalls) {
    if (c.sid !== m.rootSid) continue;
    for (const tag of c.output.matchAll(/<report([^>]*)\bseq="(\d+)"([^>]*)>([\s\S]*?)<\/report>/g)) {
      if (/\bcount="/.test(tag[1] + tag[3])) continue;
      const sig = m.seqIndex.get(Number(tag[2]));
      if (!sig) continue;
      assert.equal(tag[4], expectedBody(sig.note), `seq ${tag[2]}`);
      compared++;
    }
  }
  assert.ok(compared >= 10, `compared ${compared} real report bodies`);
  const r = await runChecks(path.join(ROUND4, "M1"), { scenario: scenarios.M1 });
  assert.equal(inv(r, "I8").pass, true, JSON.stringify(inv(r, "I8").violations));
});

test("C4-7: render keeps the newlines, double spaces and backslashes of a child report; only CRLF, control characters and `<report` change", () => {
  const body = "첫 줄\n\n  들여쓴 줄  \n경로 C:\\a\\b";
  const out = renderEvents([{ seq: 7, t: T0, signal: "done", task: "w1", run: "run1", by: "child", note: body }], { now: T0 });
  assert.ok(out.includes(`>${body}</report>`), out);
  const crlf = renderEvents([{ seq: 8, t: T0, signal: "done", task: "w1", run: "run1", by: "child", note: "a\r\nb" }], { now: T0 });
  assert.ok(crlf.includes(">a\nb</report>"));
  assert.equal(expectedBody("x </report> y\r\nz\u0007"), "x <\\/report> y\nz ");
});

// ------------------------------------------------------------------------------------------------ C4-8 rule-text inheritance (I20)

/** m2Evidence tree with rules: run1 rules + run2 rules; the start prompts of every attempt are DB user messages. */
function ruleTree({ g1Prompt, mgrPrompt, run1Rules = ["규칙 하나: 파일을 고치지 않는다", "규칙 둘: 보고는 짧게"], run2Rules = ["하위 규칙: 용어집만 본다"], fix = 4 } = {}) {
  const e = m2Evidence({});
  e.meta.pluginFix = fix;
  e.journal[0].plan.constraints = { rules: run1Rules };
  e.journal.find((x) => x.kind === "run.created" && x.run === "run2").plan.constraints = { rules: [...run1Rules, ...run2Rules] };
  const add = (id, sid, text, t) => {
    e.messages.push({ id, session_id: sid, time_created: t, data: { role: "user" } });
    e.parts.push({ id: `pt_${id}`, message_id: id, session_id: sid, time_created: t, data: { type: "text", text } });
    e.journal.push({ seq: 100 + e.journal.length, t, kind: "sent", sid, messageID: id, purpose: "start" });
  };
  add("msg_mgr_start", "ses_mgr", mgrPrompt ?? `[rules]\n${run1Rules.join("\n")}\n[task m01] 일`, T0 + 100);
  add("msg_g1_start", "ses_g1", g1Prompt ?? `[rules]\n${[...run1Rules, ...run2Rules].join("\n")}\n[task g1] 읽기`, T0 + 110);
  add("msg_g2_start", "ses_g2", `[rules]\n${[...run1Rules, ...run2Rules].join("\n")}\n[task g2] 읽기`, T0 + 120);
  return e;
}

test("C4-8 I20: every ancestor run's rules appear verbatim in the start prompt of every descendant attempt: a complete tree is clean", async () => {
  const r = await checkEv(ruleTree());
  assert.equal(inv(r, "I20").pass, true, JSON.stringify(inv(r, "I20").violations));
  assert.equal(inv(r, "I20").status, "pass");
});

test("C4-8 mutation: an ancestor rule that is missing, reworded, or cut in a grandchild's start prompt is a violation", async () => {
  const missing = await checkEv(ruleTree({ g1Prompt: "[rules]\n하위 규칙: 용어집만 본다\n[task g1] 읽기" }));
  assert.equal(inv(missing, "I20").pass, false);
  assert.match(inv(missing, "I20").violations[0].msg, /규칙 하나: 파일을 고치지 않는다/);
  assert.match(inv(missing, "I20").violations[0].msg, /g1/);
  const reworded = await checkEv(ruleTree({ g1Prompt: "[rules]\n규칙 하나: 파일을 고치지 말 것\n규칙 둘: 보고는 짧게\n하위 규칙: 용어집만 본다\n[task g1]" }));
  assert.equal(inv(reworded, "I20").pass, false);
  const spaced = await checkEv(ruleTree({ g1Prompt: "[rules]\n규칙 하나:  파일을 고치지 않는다\n규칙 둘: 보고는 짧게\n하위 규칙: 용어집만 본다" }));
  assert.equal(inv(spaced, "I20").pass, false, "verbatim means verbatim");
});

test("C4-8: evidence of a plugin before fix pass 3 (no meta.pluginFix) is not judged: the invariant only exists since F3-4", async () => {
  const r = await checkEv(ruleTree({ g1Prompt: "[rules]\n(nothing)\n", fix: null }));
  assert.equal(inv(r, "I20").pass, true);
});

test("REAL round-4 M4 / M2 / M3: the rule texts of every ancestor run are in every descendant start prompt", real4("M4"), async () => {
  for (const [name, scn] of [["M4", scenarios.M4], ["M2", scenarios.M2], ["M3", scenarios.M3], ["M1", scenarios.M1]]) {
    if (!fs.existsSync(path.join(ROUND4, name, "journal"))) continue;
    const r = await runChecks(path.join(ROUND4, name), { scenario: scn });
    assert.equal(inv(r, "I20").pass, true, `${name}: ${JSON.stringify(inv(r, "I20").violations).slice(0, 400)}`);
  }
});

// ------------------------------------------------------------------------------------------------ C4-9 OpenCode refusal mirror of I16

import { falseDenials } from "../e2e/checks3.mjs";
import { isGuardBlock, isOpencodeRefusal, isRefusal } from "../e2e/checks2.mjs";

const OC = "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [{}]";
const RULES = JSON.stringify([
  { permission: "*", pattern: "*", action: "deny" },
  { permission: "bash", pattern: "git status*", action: "allow" },
  { permission: "bash", pattern: "*;*", action: "deny" },
]);
const ISO = (t) => new Date(t).toISOString();
const REFUSED_CMD = "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'";
function refusedEvidence({ command = REFUSED_CMD, withLog = true, rules = RULES } = {}) {
  return verifyEvidence({
    declared: ["npm test"],
    bash: [{ command: "npm test", exit: 0 }, { command, status: "error", output: OC }],
    mutate: (e) => {
      e.sessions.find((s) => s.id === "ses_v1").permission = rules;
      if (withLog) e.serverErr = `timestamp=${ISO(T0 + 330).replace("Z", "Z")} level=INFO run=x message=evaluated permission=bash pattern=". ':!.omo' ':!.opencode' ':!runs'" action.permission=* action.pattern=* action.action=deny\n`;
    },
  });
}

test("C4-9: isGuardBlock stays the plugin's own text; isOpencodeRefusal/isRefusal know OpenCode's 'specified a rule' text", () => {
  const g = { status: "error", output: "Parallel-Sisyphus guard: no" };
  const o = { status: "error", output: OC };
  assert.deepEqual([isGuardBlock(g), isOpencodeRefusal(g), isRefusal(g)], [true, false, true]);
  assert.deepEqual([isGuardBlock(o), isOpencodeRefusal(o), isRefusal(o)], [false, true, true]);
});

test("C4-9 mutation: a command the persisted rules ALLOW but OpenCode refused is a MAJOR with the exact refused sub-command from the server log (not a violation)", async () => {
  const r = await checkEv(refusedEvidence());
  assert.equal(inv(r, "I16").pass, true, "the plugin's guard allowed it; this is not a guard defect");
  const major = inv(r, "I16").majors.find((x) => /OpenCode/.test(x.msg));
  assert.ok(major, JSON.stringify(inv(r, "I16").majors));
  assert.match(major.msg, /refused node `\. ':!\.omo' ':!\.opencode' ':!runs'`/);
  assert.match(major.msg, /git status --porcelain -- \./);
});

test("C4-9: without a server-log line the MAJOR still names the whole command; a refusal that the persisted rules also give (`;`) raises nothing", async () => {
  const noLog = await checkEv(refusedEvidence({ withLog: false }));
  assert.ok(inv(noLog, "I16").majors.some((x) => /OpenCode/.test(x.msg) && /git status --porcelain -- \./.test(x.msg)));
  const agree = await checkEv(refusedEvidence({ command: "git status; git log", withLog: false }));
  assert.equal(inv(agree, "I16").majors.filter((x) => /OpenCode/.test(x.msg)).length, 0);
});

test("C4-9: falseDenials counts read-only git commands that OpenCode refused, like the guard's", () => {
  const m = modelOfEv(refusedEvidence());
  const notes = falseDenials(m);
  assert.equal(notes.length, 1);
  assert.match(notes[0].msg, /FALSE_DENIAL: 1 read-only git/);
  assert.match(notes[0].msg, /OpenCode/);
});

test("REAL round-4 M1: the verifier's `git status --porcelain -- . ':!.omo' ...` refused by OpenCode (rules allow) is found as a MAJOR naming the dot-source node, and as a false denial", real4("M1"), async () => {
  const r = await runChecks(path.join(ROUND4, "M1"), { scenario: scenarios.M1 });
  const major = r.majors.find((x) => x.id === "I16" && /OpenCode/.test(x.msg));
  assert.ok(major, JSON.stringify(r.majors.map((x) => x.msg.slice(0, 80))));
  assert.match(major.msg, /refused node `\. ':!\.omo' ':!\.opencode' ':!runs'`/);
  assert.ok(r.observations.find((o) => o.id === "false_denials").notes.some((x) => /FALSE_DENIAL/.test(x.msg) && /OpenCode/.test(x.msg)), "false denial (OpenCode)");
  assert.equal(inv(r, "I16").pass, true);
});

// ------------------------------------------------------------------------------------------------ C4-10 hygiene

import { bashWriteKind } from "../e2e/checks2.mjs";

test("C4-10: bash_writes does not fire on `=>` / `->` / a quoted `>` in a PowerShell format string; real redirects still do", () => {
  assert.equal(bashWriteKind('$x | ForEach-Object { "{0} => {1}" -f $_.Name, $_.Length }'), null);
  assert.equal(bashWriteKind("Get-ChildItem | ForEach-Object { $_.Name + ' -> ' + $_.Length }"), null);
  assert.equal(bashWriteKind('Write-Output ">>> done"'), null);
  assert.equal(bashWriteKind("echo hi > out.txt"), "redirect");
  assert.equal(bashWriteKind("echo hi >> out.txt"), "redirect");
  assert.equal(bashWriteKind('echo "a => b" > out.txt'), "redirect", "the real redirect after a quoted arrow is found");
  assert.equal(bashWriteKind("node a.js 2>&1 > /dev/null"), null);
  assert.equal(bashWriteKind("Set-Content -Path x -Value y"), "powershell write");
});

const LINE = (depth, id, parent) => `d${depth} ${id}${parent ? "<" + parent : ""} done agent=x 시작 05:57 경과 36s 작업 36s 보고+52s`;
/** M4-like tree: a `verify` task exists in run1 (depth 1) AND in run2 (depth 2, under m01) */
function m4StatusEvidence(lines) {
  const e = m2Evidence({});
  e.meta.scenario = "M4";
  e.meta.humanInputs.push({ kind: "follow_up", t: T0 + 500, text: "상태 알려줘" });
  e.journal[0].plan.tasks.push({ id: "verify", profile: "verify" });
  e.journal.find((x) => x.kind === "run.created" && x.run === "run2").plan.tasks = [{ id: "verify", profile: "verify" }, { id: "g2", profile: "read" }];
  e.journal.find((x) => x.kind === "attempt.started" && x.attempt === "a2").task = "verify";
  e.journal.push(
    { seq: 20, t: T0 + 80, kind: "attempt.started", run: "run1", task: "verify", attempt: "a9", n: 1, agent: "verifier" },
    { seq: 21, t: T0 + 81, kind: "attempt.session", run: "run1", attempt: "a9", sid: "ses_v1" },
    ...["a1", "a2", "a3", "a9"].map((a, i) => ({ seq: 30 + i, t: T0 + 300 + i, kind: "attempt.ended", run: a === "a1" || a === "a9" ? "run1" : "run2", attempt: a, how: "reported_done" })),
  );
  e.sessions.push({ id: "ses_v1", parent_id: "ses_root", title: "v", directory: PROJ, permission: "[]" });
  e.parts.push({ id: "st1", message_id: "msg_root_a", session_id: "ses_root", time_created: T0 + 600, data: { type: "tool", tool: "ps_view", callID: "st1", state: { status: "completed", input: { mode: "status" }, output: `하위 트리 합계 · 활성 0 / 전체 5\n${lines.join("\n")}`, time: { start: T0 + 600, end: T0 + 610 } } } });
  return e;
}
const c9 = (lines) => scenarios.M4.coverage(modelOfEv(m4StatusEvidence(lines))).find((c) => c.id === "C9");

test("C4-10 C9: a status reading must list every finished sub-run task as run:task - the bare id `verify` of run1 (d1) does not stand for run2's `verify` (d2)", () => {
  const all = [LINE(1, "m01"), LINE(1, "r00"), LINE(1, "verify"), LINE(2, "verify", "m01"), LINE(2, "g2", "m01")];
  assert.equal(c9(all).ok, true, c9(all).detail);
  const onlyBare = [LINE(1, "m01"), LINE(1, "r00"), LINE(1, "verify"), LINE(2, "g2", "m01")]; // run2's verify is missing, run1's verify is there
  assert.equal(c9(onlyBare).ok, false, "a bare-id match would have accepted this");
  const noTimes = [LINE(1, "m01"), LINE(1, "verify"), "d2 verify<m01 done agent=x", LINE(2, "g2", "m01")];
  assert.equal(c9(noTimes).ok, false, "elapsed and work time are needed");
});

test("C4-10 (fix pass 5): the M4 prompt declares `git -C blog diff --name-only` (no `&&`: PowerShell 5.1 cannot parse it) and asks for git-only verify commands (no dependency on rg, which the host may not have)", () => {
  const p = scenarios.M4.prompt;
  assert.ok(p.includes("git -C blog diff --name-only"));
  assert.ok(!p.includes("&&"), "no command with && in the prompt");
  assert.match(p, /git 명령만/);
  assert.match(p, /rg 나 grep/);
  assert.ok(!/rg -n/.test(p), "the prompt never prescribes an rg command");
});

import { batchObservations } from "../e2e/checks2.mjs";

/** root receives one batched progress (seq 100) 30 s after it was raised: first announced by `firstPath`, optionally read again by ps_wait later */
function batchedEvidence({ firstPath, laterConsumed = false }) {
  const e = m2Evidence({});
  e.journal.push(
    { seq: 100, t: T0 + 10_000, kind: "signal", run: "run1", attempt: "a1", task: "m01", signal: "progress", note: "단계 끝", wake: false, cls: "batched", by: "child", from: "m01", to: "root" },
    { seq: 101, t: T0 + 40_000, kind: "delivering", run: "run1", to: "ses_root", path: firstPath, seqs: [100] },
    { seq: 102, t: T0 + 40_010, kind: "delivered", run: "run1", to: "ses_root", path: firstPath, seqs: [100] },
  );
  if (laterConsumed) e.journal.push({ seq: 103, t: T0 + 41_000, kind: "consumed", run: "run1", to: "ses_root", seqs: [100] });
  return e;
}

test("C4-10 C7: a batching observation whose delivery was a noReply announcement is NOT evidence for the prompt/tool path; prompt and tool deliveries are", () => {
  const valid = (e) => batchObservations(modelOfEv(e), 30_000).valid.length;
  assert.equal(valid(batchedEvidence({ firstPath: "prompt" })), 1);
  assert.equal(valid(batchedEvidence({ firstPath: "tool" })), 1);
  assert.equal(valid(batchedEvidence({ firstPath: "noReply" })), 0, "a noReply wake is sent at the batch time too; it proves nothing about the prompt path");
  assert.equal(valid(batchedEvidence({ firstPath: "noReply", laterConsumed: true })), 0, "the later ps_wait read (consumed) of an event that noReply announced first is still a noReply-only observation");
  const obs = batchObservations(modelOfEv(batchedEvidence({ firstPath: "noReply" })), 30_000).observations;
  assert.equal(obs.length, 1, "still observed (and judged for early delivery), just not counted as valid");
});
