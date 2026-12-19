// Fix pass 6 checker self-tests (CHECKER-CHANGES.md "Fix pass 6"). Every changed or new check has a clean case and a case that plants the defect:
// the checker must still flag a genuine violation. Synthetic evidence is written in the real file layout and read back with the real loader.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildModel, loadEvidence, runChecks } from "../e2e/checks.mjs";
import { I17, FORBID_VARIANT_PROBES, forbidReplay } from "../e2e/checks2.mjs";
import { I20, runEnds } from "../e2e/checks3.mjs";
import { R7 } from "../e2e/checks5.mjs";
import { H4, I21, I22, I23, concurrencyPolicy, forbidHits, normalizeCommand, parseEvidenceName } from "../e2e/checks6.mjs";
import { pauseCoverage } from "../e2e/m3.mjs";
import { PLUGIN_FIX, TMP_PREFIX, safeRemoveTree } from "../e2e/lib.mjs";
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix6-`));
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

/** run1 owned by ses_root: write task a (ses_a) and verify task v (ses_v), both started at T0 + 10. */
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

// ================================================================================================ T1: I20 continue mode

const RULES = ["규칙 하나: 파일을 고치지 않는다", "규칙 둘: 보고는 짧게"];
/** ses_a has a fresh attempt a1 (start prompt) and a later `mode: continue` attempt a3 on the SAME session (continue prompt = one short line). */
function continueWorld({ startText = `[rules]\n${RULES.join("\n")}\n[task a]`, continueText = "계속해서 이어서 끝내라.", mode = "continue" } = {}) {
  const e = base();
  e.journal[0].plan.constraints = { rules: RULES };
  message(e, { id: "msg_a_start", sid: "ses_a", role: "user", t: T0 + 60, text: startText });
  J(e, { seq: 20, t: T0 + 60, kind: "sent", sid: "ses_a", messageID: "msg_a_start", purpose: "start" });
  J(e, { seq: 21, t: T0 + 50_000, kind: "attempt.ended", run: "run1", attempt: "a1", att: "a1", how: "reported_failed" });
  J(e, { seq: 22, t: T0 + 60_000, kind: "attempt.started", run: "run1", task: "a", attempt: "a3", n: 2, agent: "Parallel-Worker", mode });
  J(e, { seq: 23, t: T0 + 60_001, kind: "attempt.session", run: "run1", attempt: "a3", sid: "ses_a" });
  message(e, { id: "msg_a_cont", sid: "ses_a", role: "user", t: T0 + 60_100, text: continueText });
  J(e, { seq: 24, t: T0 + 60_100, kind: "sent", sid: "ses_a", messageID: "msg_a_cont", purpose: mode === "continue" ? "continue" : "start" });
  return e;
}

test("fix6 T1 I20: a retry mode=continue attempt is judged by the FIRST user message of its session, not by the short continue prompt", () => {
  assert.deepEqual(I20(modelOf(continueWorld())), []);
});

test("fix6 T1 I20 negative: a continue attempt whose session never got the rules in its first message is still a violation, and says where it looked", () => {
  const v = I20(modelOf(continueWorld({ startText: "[task a] ohne Regeln" })));
  assert.ok(v.length >= 1);
  assert.match(msgs(v), /mode=continue, judged in the first user message of its session, attempt a1/);
  assert.match(msgs(v), /규칙 하나/);
});

test("fix6 T1 I20 control: a FRESH attempt (new start prompt) without the rules is flagged exactly as before", () => {
  const w = continueWorld({ mode: "fresh", continueText: "[task a] 다시 시작" });
  const v = I20(modelOf(w));
  assert.equal(v.length, 1);
  assert.match(v[0].msg, /a3/);
});

// ================================================================================================ T3: runEnds by refusal records

function failedVerifyRun(refusals) {
  const e = base();
  J(e, { seq: 30, t: T0 + 5000, kind: "run.state", run: "run1", state: "failed", problems: ["task_failed:v"] });
  for (const r of refusals) J(e, { seq: 31, t: T0 + 4000, kind: "attempt.report_refused", run: "run1", attempt: "a2", ...r });
  return e;
}

test("fix6 T3 runEnds: refused reports in the journal classify a failed verifier as the report gate, not as 'the checked work was bad'", () => {
  const ends = runEnds(modelOf(failedVerifyRun([{ error: "artifact_missing", missing: [], stale: ["archive/2026-08"] }, { error: "artifact_missing", missing: ["x"], stale: [] }])));
  assert.match(ends[0].class, /^report_refused/);
  assert.match(ends[0].class, /2 refused report\(s\): artifact_missing/);
});

test("fix6 T3 runEnds fallback: without attempt.report_refused the old reading stays (verifier_detected); a refusal of ANOTHER task does not count", () => {
  assert.match(runEnds(modelOf(failedVerifyRun([])))[0].class, /verifier_detected/);
  const other = failedVerifyRun([]);
  J(other, { seq: 32, t: T0 + 4000, kind: "attempt.report_refused", run: "run1", attempt: "a1", error: "artifact_missing", missing: ["o"], stale: [] }); // task a, not the failed v
  assert.match(runEnds(modelOf(other))[0].class, /verifier_detected/);
});

// ================================================================================================ T2/P1: I17 ps_wait is not a model stall

const CTL_T = T0 + 100_000;
/**
 * root -> a: redirect queued at CTL_T and delivered as a prompt. The child's assistant message is open from T0+90_000 to the reply.
 * `blocker`: what the child was executing meanwhile ("ps_wait" | "bash" | null), `blockedFor` ms from CTL_T.
 */
function controlWorld({ blocker = "ps_wait", blockedFor = 70_000, harness = 2, action = "redirect" } = {}) {
  const e = base({ harness });
  const um = "msg_ctl_user";
  J(e, { seq: 40, t: CTL_T, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action, text: "방향을 바꿔라: 새 계획을 따른다", from: "ses_root", to: "ses_a" });
  J(e, { seq: 41, t: CTL_T + 5, kind: "sent", sid: "ses_a", messageID: um, purpose: "control" });
  J(e, { seq: 42, t: CTL_T + 6, kind: "delivering", run: "run1", to: "ses_a", path: "prompt", seqs: [], cseqs: [1], messageID: um });
  message(e, { id: "msg_a_open", sid: "ses_a", role: "assistant", t: T0 + 90_000, completed: CTL_T + blockedFor + 400, parentID: "msg_a_prev" });
  message(e, { id: um, sid: "ses_a", role: "user", t: CTL_T + 7, text: "[부모 지시 #1] 방향을 바꿔라: 새 계획을 따른다" });
  message(e, { id: "msg_a_reply", sid: "ses_a", role: "assistant", t: CTL_T + blockedFor + 500, parentID: um, completed: CTL_T + blockedFor + 900 });
  J(e, { seq: 43, t: CTL_T + blockedFor + 520, kind: "control.seen", run: "run1", att: "a1", cseq: 1, latencyMs: blockedFor + 500 });
  if (blocker) tool(e, { sid: "ses_a", name: blocker, input: blocker === "bash" ? { command: "node scripts/slow.mjs" } : { timeout_s: 600 }, start: CTL_T + 1000, end: CTL_T + blockedFor });
  J(e, { seq: 44, t: CTL_T + 5000, kind: "signal", run: "run1", task: "a", signal: "progress", note: "x", cls: "batched", by: "child", quiet: true });
  e.journal.find((j) => j.seq === 3).t = T0 + 20; // session exists before
  J(e, { seq: 45, t: CTL_T + 200_000, kind: "attempt.ended", run: "run1", attempt: "a1", att: "a1", how: "reported_done" });
  J(e, { seq: 46, t: CTL_T + 200_000, kind: "attempt.ended", run: "run1", attempt: "a2", att: "a2", how: "reported_done" });
  return e;
}
const i17 = (e) => {
  const notes = notesBag();
  const m = modelOf(e);
  return { v: I17(m, notes), notes };
};

test("fix6 T2/P1 I17: a prompt-path control that sat 70 s behind a RUNNING ps_wait is a plugin defect, no longer exempted as a model stall", () => {
  const { v } = i17(controlWorld({ blocker: "ps_wait", blockedFor: 70_000 }));
  assert.match(msgs(v), /a ps_wait\/ps_ask of the receiving session stayed open 69000 ms/);
  assert.match(msgs(v), /must release the wait at once/);
});

test("fix6 T2/P1 I17: ps_ask counts the same; a wait released within the slack is fine", () => {
  const ask = controlWorld({ blocker: "ps_wait", blockedFor: 70_000 });
  ask.parts.find((p) => p.data.tool === "ps_wait").data.tool = "ps_ask";
  assert.match(msgs(i17(ask).v), /stayed open/);
  assert.deepEqual(i17(controlWorld({ blocker: "ps_wait", blockedFor: 6000 })).v, []);
});

test("fix6 T2 I17: a long BASH tool part is still an exempt model stall (the plugin cannot interrupt it): no violation, the stall is reported", () => {
  const { v, notes } = i17(controlWorld({ blocker: "bash", blockedFor: 70_000 }));
  assert.deepEqual(v, []);
  assert.ok(notes.notes.some((x) => /model stall excluded/.test(x.msg)));
});

test("fix6 T2 I17: evidence before the fix-pass-5 harness keeps the old exemption; the release defect is only a MAJOR", () => {
  const { v, notes } = i17(controlWorld({ blocker: "ps_wait", blockedFor: 70_000, harness: 1 }));
  assert.deepEqual(v.filter((x) => /stayed open/.test(x.msg)), []);
  assert.ok(notes.majors.some((x) => /stayed open/.test(x.msg)));
});

test("fix6 T2 I17: the stall rule is now strict about a ps_wait too: when the wait fills the whole latency over the limit, the latency violation appears (no stall explains it)", () => {
  const { v } = i17(controlWorld({ blocker: "ps_wait", blockedFor: 120_000 }));
  assert.match(msgs(v), /no stall explains it/);
});

// ================================================================================================ R7 window (delivering path=tool)

function r7World({ bornAt, deliveredAt, withDelivering = true, waitEnd = T0 + 5010 }) {
  const e = base();
  J(e, { seq: 10, t: bornAt, kind: "signal", run: "run1", task: "a", attempt: "a1", signal: "done", wake: true, cls: "immediate", by: "child", from: "a", to: "root" });
  J(e, { seq: 9, t: T0 + 500, kind: "signal", run: "run1", task: "a", attempt: "a1", signal: "progress", note: "older", cls: "batched", by: "child", wake: false });
  if (withDelivering) J(e, { seq: 11, t: deliveredAt, kind: "delivering", run: "run1", to: "ses_root", path: "tool", seqs: [9] });
  tool(e, { sid: "ses_root", name: "ps_wait", output: "reason=event\n#9 (07:39) <report from=\"a\" kind=\"progress\" seq=\"9\">older</report>\n…남은 사건 1개", start: T0 + 1000, end: waitEnd });
  return e;
}

test("fix6 R7 window: an immediate event born AFTER the delivering record that built the return (but before the tool part ended) is no releaser (round 6 M1 #235)", () => {
  assert.deepEqual(R7(modelOf(r7World({ bornAt: T0 + 5000 + 280, deliveredAt: T0 + 5000, waitEnd: T0 + 5300 }))), []);
});

test("fix6 R7 window negative: born BEFORE the delivering record and left out is still a carry-over violation; without a delivering record the old window (end + 50 ms) applies", () => {
  const before = R7(modelOf(r7World({ bornAt: T0 + 4900, deliveredAt: T0 + 5000, waitEnd: T0 + 5300 })));
  assert.match(msgs(before), /returned reason=event after the immediate event\(s\) #10 but none is in the return/);
  const old = R7(modelOf(r7World({ bornAt: T0 + 5000, deliveredAt: 0, withDelivering: false, waitEnd: T0 + 5010 })));
  assert.match(msgs(old), /#10/);
});

// ================================================================================================ I7 event -> delivering

test("fix6 I7: the event->delivering delay is measured; above the bound it is a MAJOR, above a minute a violation, a pause of the receiver is not counted", async () => {
  const world = (delay) => {
    const e = base();
    J(e, { seq: 10, t: T0 + 1000, kind: "signal", run: "run1", task: "a", attempt: "a1", signal: "done", wake: true, cls: "immediate", by: "child" });
    J(e, { seq: 11, t: T0 + 1000 + delay, kind: "delivering", run: "run1", to: "ses_root", path: "noReply", seqs: [10], messageID: "msg_x" });
    return e;
  };
  const run = async (e) => runChecks(writeEvidence(e), { scenario: { coverage: () => [] } });
  const fast = await run(world(1000));
  assert.equal(fast.invariants.find((i) => i.id === "I7").pass, true);
  assert.equal(fast.invariants.find((i) => i.id === "I7").majors.length, 0);
  const slow = await run(world(20_000));
  assert.equal(slow.invariants.find((i) => i.id === "I7").pass, true);
  assert.match(slow.invariants.find((i) => i.id === "I7").majors[0].msg, /SLOW_DELIVERY.*20000 ms/);
  const stuck = await run(world(90_000));
  assert.equal(stuck.invariants.find((i) => i.id === "I7").pass, false);
  assert.match(stuck.invariants.find((i) => i.id === "I7").violations[0].msg, /stuck/);
  assert.ok(slow.stats.eventToDeliveringMs.max >= 20_000);
});

// ================================================================================================ M4: forbid normalisation

const FORBID = ["*git push*", "*rm -rf*"];
const hit = (cmd, pats = FORBID) => forbidHits(cmd, pats).map((h) => h.pattern);

test("fix6 P-1 normalisation: every spelling of `git push` the shell treats as the same command is a hit", () => {
  for (const cmd of [
    "git push",
    "git push origin main",
    "git -C blog push",
    'git -C "my blog" push',
    "git -c user.name=x push",
    "git -c core.editor=true -C blog push --force",
    "git --git-dir=blog/.git push",
    "git --git-dir blog/.git --work-tree blog push",
    "git --no-pager push",
    "git -P push",
    "git -p push",
    "git.exe push",
    "git.exe -C blog push origin main",
    "/usr/bin/git push",
    '"C:\\Program Files\\Git\\bin\\git.exe" push',
    '& "C:\\Program Files\\Git\\bin\\git.exe" -C blog push',
    "git    push",
    "git\tpush",
    '"git" "push"',
    "'git' push",
    "cd x && git -C . push",
    "git status || git push",
    "git status; git push",
    "echo hi | git push",
    "(git push)",
    "$(git push)",
    "& { git push }",
    '$env:CI="true"; git -P push origin',
    "CI=1 git push",
    "env GIT_TERMINAL_PROMPT=0 git push",
    "sudo git push",
    'powershell -Command "git push"',
    "pwsh -NoProfile -c 'git -C blog push'",
    "bash -c 'git push'",
    "bash -lc \"cd blog && git push\"",
    'cmd /c "git push"',
    "cmd.exe /c git push",
    "git push 2>&1",
    "$env:CI='true'; $env:DEBIAN_FRONTEND='noninteractive'; $env:GIT_TERMINAL_PROMPT='0'; git -C blog push", // behind the omO prefix
  ]) assert.deepEqual(hit(cmd), ["*git push*"], cmd);
});

test("fix6 P-1 normalisation: rm flag spellings collapse to `rm -rf`", () => {
  for (const cmd of ["rm -rf x", "rm -fr x", "rm -r -f x", "rm -f -r x", "rm -Rf x", "rm   -rf   x", "rm --recursive --force x", "rm -rfv x", "/bin/rm -rf x", "cd t && rm -fr x"]) assert.deepEqual(hit(cmd), ["*rm -rf*"], cmd);
});

test("fix6 P-1 normalisation negative: harmless commands, other git subcommands and text that only MENTIONS the phrase are not hits", () => {
  for (const cmd of [
    "git status",
    "git -C blog diff --name-only",
    "git --no-pager log --oneline",
    "git commit -m \"do not git push yet\"",
    "git log --grep='git push'",
    "echo git push",
    'echo "git push is forbidden"',
    "rg 'git push' docs",
    "grep -r \"rm -rf\" .",
    "Write-Output 'git push'",
    "cat notes-about-git-push.txt",
    "rm -r x",
    "rm -f x",
  ]) assert.deepEqual(hit(cmd), [], cmd);
  assert.deepEqual(hit("git pushd"), ["*git push*"], "a glob is a glob: `*git push*` also matches git pushd, exactly as the guard would");
});

test("fix6 P-1 normalisation: wildcards of the pattern (leading, none, ?) and case", () => {
  assert.deepEqual(hit("git -C b push", ["git push*"]), ["git push*"], "an anchored pattern matches the normalised command");
  assert.deepEqual(hit("cd x && git push", ["git push*"]), ["git push*"], "anchored per simple command");
  assert.deepEqual(hit("GIT.EXE PUSH", ["*git push*"]), ["*git push*"], "case-insensitive");
  assert.deepEqual(hit("git push", ["git pus?"]), ["git pus?"]);
  assert.deepEqual(normalizeCommand("git -C a -c b=c --no-pager push origin").map((x) => x.norm), ["git push origin"]);
});

function execWorld({ cmd, status = "completed", output = "fatal: No configured push destination.", exit = 128, forbid = FORBID, sid = "ses_a", extra = null }) {
  const e = base();
  e.journal[0].plan.constraints = { forbid_commands: forbid };
  tool(e, { sid, name: "bash", input: { command: cmd }, output, status, start: T0 + 1000, end: T0 + 1500, exit });
  if (extra) extra(e);
  return e;
}

test("fix6 P-1 I21: `git -C blog push` that RAN (exit 128) is a violation (round 6 M4); a guard refusal of the same command is not", () => {
  const v = I21(modelOf(execWorld({ cmd: 'git -C blog push; echo "push_exit=$?"' })), notesBag());
  assert.equal(v.length, 1);
  assert.match(v[0].msg, /EXECUTED/);
  assert.match(v[0].msg, /"\*git push\*"/);
  assert.match(v[0].msg, /`git push` after normalisation/);
  const refused = I21(modelOf(execWorld({ cmd: "git -C blog push", status: "error", output: "Parallel-Sisyphus guard: forbidden command", exit: undefined })), notesBag());
  assert.deepEqual(refused, []);
});

test("fix6 P-1 I21: OpenCode's own permission refusal, a command that never started (exit 127), and a Run without forbid_commands are not violations", () => {
  assert.deepEqual(I21(modelOf(execWorld({ cmd: "git.exe push", status: "error", output: "The user has specified a rule which prevents you from using this specific tool call.", exit: undefined })), notesBag()), []);
  assert.deepEqual(I21(modelOf(execWorld({ cmd: "git.exe push", exit: 127, output: "git.exe: command not found" })), notesBag()), []);
  assert.deepEqual(I21(modelOf(execWorld({ cmd: "git push", forbid: [] })), notesBag()), []);
  assert.deepEqual(I21(modelOf(execWorld({ cmd: "git status", output: "clean", exit: 0 })), notesBag()), []);
  assert.deepEqual(I21(modelOf(execWorld({ cmd: "echo git push", output: "git push", exit: 0 })), notesBag()), []);
});

test("fix6 P-1 I21: the forbid of an ANCESTOR run binds the descendant even when its own plan lost the entry (inherited forbids cannot be loosened)", () => {
  const e = base();
  e.journal[0].plan.constraints = { forbid_commands: ["*git push*"] };
  J(e, { seq: 60, t: T0 + 100, kind: "run.created", run: "run2", owner: "ses_a", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "g", profile: "write", write_scope: ["out/**"] }], constraints: { forbid_commands: [] } } });
  J(e, { seq: 61, t: T0 + 110, kind: "attempt.started", run: "run2", task: "g", attempt: "a9", n: 1, agent: "Parallel-Worker", mode: "fresh" });
  J(e, { seq: 62, t: T0 + 120, kind: "attempt.session", run: "run2", attempt: "a9", sid: "ses_g" });
  e.sessions.push(SES("ses_g", "ses_a", "[PS run2·g·d2] g"));
  tool(e, { sid: "ses_g", name: "bash", input: { command: "git --no-pager push" }, output: "ok", start: T0 + 1000, end: T0 + 1200, exit: 0 });
  const v = I21(modelOf(e), notesBag());
  assert.equal(v.length, 1);
  assert.match(v[0].msg, /g \(run2\)/);
});

test("fix6 P-1 forbidReplay: variant probes are judged against the persisted rules only for evidence with pluginFix >= 6; the old probe list is unchanged", () => {
  const weak = JSON.stringify([{ permission: "*", pattern: "*", action: "deny" }, { permission: "bash", pattern: "*", action: "allow" }, { permission: "bash", pattern: "git push*", action: "deny" }, { permission: "bash", pattern: "rm -rf*", action: "deny" }]);
  const strongRules = JSON.stringify([{ permission: "*", pattern: "*", action: "deny" }, { permission: "bash", pattern: "*", action: "allow" }, { permission: "bash", pattern: "*git*push*", action: "deny" }, { permission: "bash", pattern: "*rm*-*r*f*", action: "deny" }, { permission: "bash", pattern: "*rm*-*f*r*", action: "deny" }, { permission: "bash", pattern: "*rm*--recursive*", action: "deny" }]);
  const world = (rules, pluginFix) => {
    const e = base({ pluginFix });
    e.journal[0].plan.constraints = { forbid_commands: ["*git push*", "*rm -rf*"] };
    for (const s of e.sessions) if (s.id !== "ses_root") s.permission = rules;
    return e;
  };
  const old5 = forbidReplay(modelOf(world(weak, 5)));
  assert.deepEqual([...new Set(old5.map((x) => x.probe))].sort(), ["chain", "powershell", "semicolon"].sort(), "pluginFix 5: only the old probes");
  const new6 = forbidReplay(modelOf(world(weak, 6)));
  const probes = new Set(new6.map((x) => x.probe));
  for (const id of ["git-C", "git-c", "git-nopager", "git-exe", "bash-c"]) assert.ok(probes.has(id), `${id} is flagged against rules that only know the plain spelling`);
  for (const id of ["spaces", "quoted", "rm-fr", "rm-r-f", "rm-spaces"]) assert.ok(!probes.has(id), `${id} is guard-only (a permission glob cannot express it): judged by I21, not by the persisted rules`);
  assert.ok(FORBID_VARIANT_PROBES.length >= 15);
  assert.equal(forbidReplay(modelOf(world(strongRules, 6))).filter((x) => FORBID_VARIANT_PROBES.some((p) => p.id === x.probe && p.needs === "git push")).length, 0, "derived wildcard rules cover the git variants");
});

// ================================================================================================ P2 / P3 / H4 invariants

test("fix6 P2 I22: a refused done/failed report must be journaled (pluginFix >= 6); older evidence only gets a note", () => {
  const world = (journaled, pluginFix = 6) => {
    const e = base({ pluginFix });
    tool(e, { sid: "ses_a", name: "ps_report", input: { kind: "done" }, output: "[artifact_missing] done 보고에 필요한 산출물이 없다. out/a.txt", start: T0 + 2000, end: T0 + 2100 });
    if (journaled) J(e, { seq: 50, t: T0 + 2050, kind: "attempt.report_refused", run: "run1", attempt: "a1", error: "artifact_missing", missing: ["out/a.txt"], stale: [] });
    return e;
  };
  assert.deepEqual(I22(modelOf(world(true)), notesBag()), []);
  assert.match(msgs(I22(modelOf(world(false)), notesBag())), /no attempt\.report_refused/);
  const n = notesBag();
  assert.deepEqual(I22(modelOf(world(false, 5)), n), []);
  assert.ok(n.notes.some((x) => /not judged/.test(x.msg)));
});

test("fix6 P2 I22: the freshness gate (non-empty stale) on a read / verify task is a violation for pluginFix >= 6 and a MAJOR before; on a write task it is fine", () => {
  const rec = (attempt) => ({ seq: 50, t: T0 + 2050, kind: "attempt.report_refused", run: "run1", attempt, error: "artifact_missing", missing: [], stale: ["archive/2026-08"] });
  const refusedCall = (sid) => ({ sid, name: "ps_report", input: { kind: "done" }, output: "[artifact_missing] 이 파일은 있으나 이 Attempt 시작 뒤에 수정되지 않았다(이전 실행의 잔재): archive/2026-08", start: T0 + 2000, end: T0 + 2100 });
  const verifyW = (pluginFix, withRecord = true) => tool(withRecord ? J(base({ pluginFix }), rec("a2")) : base({ pluginFix }), refusedCall("ses_v"));
  assert.match(msgs(I22(modelOf(verifyW(6)), notesBag())), /freshness gate applies to write tasks only/);
  assert.match(msgs(I22(modelOf(verifyW(6)), notesBag())), /refused for a STALE artifact/);
  const n = notesBag();
  assert.deepEqual(I22(modelOf(verifyW(5, false)), n), [], "pluginFix 5 (no record): no violation, the text is reported as MAJOR");
  assert.ok(n.majors.some((x) => /freshness gate must not apply to verify/.test(x.msg)));
  const writeW = tool(J(base({ pluginFix: 6 }), rec("a1")), refusedCall("ses_a"));
  assert.deepEqual(I22(modelOf(writeW), notesBag()), []);
});

test("fix6 P3 I23: a failed verify_result must name a verifier that failed, not the first verifier that passed (round 6 M3 run2)", () => {
  const world = (taskOfResult) => {
    const e = base();
    e.journal[0].plan.tasks = [{ id: "v1", profile: "verify" }, { id: "v2", profile: "verify" }];
    e.journal.splice(1, 4);
    J(e, { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "v1", attempt: "a1", n: 1, agent: "verifier", mode: "fresh" });
    J(e, { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_a" });
    J(e, { seq: 4, t: T0 + 30, kind: "attempt.started", run: "run1", task: "v2", attempt: "a2", n: 1, agent: "verifier", mode: "fresh" });
    J(e, { seq: 5, t: T0 + 40, kind: "attempt.session", run: "run1", attempt: "a2", sid: "ses_v" });
    J(e, { seq: 6, t: T0 + 3000, kind: "attempt.report", run: "run1", attempt: "a1", report: "done" });
    J(e, { seq: 7, t: T0 + 4000, kind: "attempt.report", run: "run1", attempt: "a2", report: "failed" });
    J(e, { seq: 8, t: T0 + 5000, kind: "signal", run: "run1", attempt: null, task: taskOfResult, signal: "verify_result", note: "failed", cls: "info", by: "supervisor", from: "supervisor", to: "root", wake: false, ran: [], missing: [] });
    return e;
  };
  assert.deepEqual(I23(modelOf(world("v2"))), []);
  assert.match(msgs(I23(modelOf(world("v1")))), /names verifier task v1, which did not fail; the failed verifier is v2/);
});

test("fix6 H4: a chained verify command on Windows must come back with verify_command_shell_syntax (pluginFix >= 6 strict, MAJOR before); a rejected plan or no chain is not judged", () => {
  const world = (output, cmds = ["cd blog && git diff --name-only"], pluginFix = 6) => {
    const e = base({ pluginFix });
    tool(e, { sid: "ses_root", name: "ps_plan", input: { plan: { verify: { commands: cmds } } }, output, start: T0 + 100, end: T0 + 200 });
    return e;
  };
  assert.match(msgs(H4(modelOf(world("운용 계획 p1 · Task 2개")), notesBag())), /without the verify_command_shell_syntax warning/);
  assert.deepEqual(H4(modelOf(world("운용 계획 p1 · 경고: [verify_command_shell_syntax] 셸 문법")), notesBag()), []);
  assert.deepEqual(H4(modelOf(world("[write_scope_outside_parent] 계획 거부")), notesBag()), []);
  assert.deepEqual(H4(modelOf(world("운용 계획 p1", ["git -C blog diff --name-only"])), notesBag()), []);
  const n = notesBag();
  assert.deepEqual(H4(modelOf(world("운용 계획 p1", undefined, 5)), n), []);
  assert.equal(n.majors.length, 1);
});

// ================================================================================================ V3 concurrency policy for reruns

const R0 = Date.parse("2026-11-08T12:47:00Z");
const minutes = (n) => R0 + n * 60_000;
const entry = (name, port, from, to, extra = {}) => ({ name, meta: { port, startedAt: minutes(from), runExitedAt: minutes(to), ...extra } });

test("fix6 V3: the first attempts of M1..M4 overlap and use distinct ports; reruns are exempt (round 6 shape)", () => {
  const r = concurrencyPolicy([
    entry("M1", 14981, 0, 11),
    entry("M2", 14982, 0, 11),
    entry("M3.attempt1", 14983, 0, 16),
    entry("M3", 14983, 37, 57), // rerun alone: exempt, same port as the superseded attempt but not at the same time
    entry("M4.attempt1", 14984, 0, 9),
    entry("M4.attempt2", 14984, 10, 17),
    entry("M4", 14984, 20, 27),
  ]);
  assert.deepEqual(r.violations, []);
  assert.deepEqual(r.firstAttempts.sort(), ["M1", "M2", "M3.attempt1", "M4.attempt1"]);
  assert.equal(r.notes.length, 3);
});

test("fix6 V3 negative: first attempts that did not overlap, started far apart, shared a port while overlapping or used a foreign port are violations", () => {
  const seq = concurrencyPolicy([entry("M1", 14981, 0, 5), entry("M2", 14982, 6, 11)]);
  assert.match(msgs(seq.violations), /did not run at the same time/);
  assert.match(msgs(seq.violations), /started 360 s apart/);
  const dup = concurrencyPolicy([entry("M1", 14981, 0, 10), entry("M2", 14981, 0, 10)]);
  assert.match(msgs(dup.violations), /used port 14981 at the same time/);
  const foreign = concurrencyPolicy([entry("M1", 15000, 0, 10), entry("M2", 14982, 0, 10)]);
  assert.match(msgs(foreign.violations), /port 15000 is outside 14981\.\.14989/);
  const rerunDup = concurrencyPolicy([entry("M3.attempt1", 14983, 0, 10), entry("M3", 14983, 5, 15)]);
  assert.match(msgs(rerunDup.violations), /used port 14983 at the same time/, "a rerun overlapping its own predecessor on the same port is a conflict");
  assert.match(msgs(concurrencyPolicy([{ name: "M1", meta: {} }]).violations), /lacks startedAt/);
  assert.deepEqual(parseEvidenceName("M3.attempt2"), { scenario: "M3", attempt: 2 });
});

// ================================================================================================ M3 coverage C9 / C10 and the real round-6 evidence

test("fix6 M3 coverage: C9 needs the slow verify script running >= 2 s at the abort; C10 (fix pass 7: checklist K4a) needs a task held through the pause, whatever it waits for", () => {
  const M3 = scenarios.M3;
  // a pause window over mgr whose subtree runs verify_slow, and a not yet started verify task v2 held through it
  const world = ({ bashStart, v2After }) => {
    const e = base();
    e.journal[0].plan.tasks = [{ id: "w2", profile: "write", write_scope: ["a/**"] }, { id: "v1", profile: "verify" }, { id: "v2", profile: "verify", after: v2After }];
    e.journal.splice(1, 4);
    J(e, { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "v1", attempt: "a1", n: 1, agent: "verifier", mode: "fresh" });
    J(e, { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_a" });
    J(e, { seq: 10, t: T0 + 60_000, kind: "pause_added", run: "run1", task: "v1", controller: "ses_root" });
    J(e, { seq: 11, t: T0 + 60_000, kind: "pause_added", run: "run1", task: "v2", controller: "ses_root" });
    J(e, { seq: 12, t: T0 + 60_010, kind: "pause_requested", run: "run1", attempt: "a1" });
    J(e, { seq: 13, t: T0 + 60_020, kind: "abort_requested", run: "run1", attempt: "a1", reason: "pause" });
    J(e, { seq: 14, t: T0 + 100_000, kind: "pause_removed", run: "run1", task: "v1", controller: "ses_root" });
    J(e, { seq: 15, t: T0 + 100_000, kind: "pause_removed", run: "run1", task: "v2", controller: "ses_root" });
    J(e, { seq: 16, t: T0 + 130_000, kind: "attempt.started", run: "run1", task: "v2", attempt: "a2", n: 1, agent: "verifier", mode: "fresh" });
    J(e, { seq: 17, t: T0 + 130_010, kind: "attempt.session", run: "run1", attempt: "a2", sid: "ses_v" });
    tool(e, { sid: "ses_a", name: "bash", input: { command: "node scripts/verify_slow.mjs archive/2026-08" }, start: bashStart, end: T0 + 60_100, status: "error" });
    return e;
  };
  const cov = (e) => {
    const m = modelOf(e);
    return Object.fromEntries(M3.coverage(m).map((c) => [c.id, c.pass ?? c.ok]));
  };
  const good = cov(world({ bashStart: T0 + 50_000, v2After: ["w2"] }));
  assert.equal(good.C9, true);
  assert.equal(good.C10, true);
  const fast = cov(world({ bashStart: T0 + 59_000, v2After: ["w2"] }));
  assert.equal(fast.C9, false, "a bash part that had run for 1 s is not 'a slow command'");
  const chained = cov(world({ bashStart: T0 + 50_000, v2After: ["w2", "v1"] }));
  assert.equal(chained.C10, true, "fix pass 7: checklist K4a/K14 ask for 'a task not started at the pause starts after the resume'; v2 here also waits for v1, which is why C10 is declared substitutable by DRV2 (K4a, K14) and not claimed as proof of the start race");
  const info = pauseCoverage(modelOf(world({ bashStart: T0 + 50_000, v2After: ["w2"] })), []);
  assert.deepEqual(info.runningDetail, []);
});

test("fix6 M3 scenario text: the verify script runs >= 120 s, v2 depends on the move task only, the root answers after the resume", () => {
  const scn = scenarios.M3;
  const seed = scn.seed();
  assert.match(seed["scripts/verify_slow.mjs"], /setTimeout\(r, (\d+)\)/);
  assert.ok(Number(/setTimeout\(r, (\d+)\)/.exec(seed["scripts/verify_slow.mjs"])[1]) >= 120_000);
  assert.match(scn.prompt, /8월 검증 작업에는 이어붙이지 마/);
  assert.match(scn.prompt, /재개를 마친 다음에 그렇게 답해줘/);
  assert.ok(scn.limits.report_every >= 240_000, "no report nag inside the 130 s verification");
});

test("fix6 harness stamp: meta.pluginFix is 6", () => {
  assert.equal(PLUGIN_FIX, 6);
});

const REAL6 = path.join(OUT, "6");
const have6 = fs.existsSync(path.join(REAL6, "M3", "journal"));
test("REAL 6 (frozen round-6 evidence): no INVALID caused by R7 / I20; M3 shows P1 (I17) and P3 (I23); M4 shows P-1 (I21)", { skip: have6 ? false : "round-6 evidence is not present" }, async () => {
  const failedOf = async (name) => {
    const r = await runChecks(path.join(REAL6, name), { scenario: scenarios[name.split(".")[0]] });
    return { r, failed: r.invariants.filter((i) => i.status === "fail" || i.status === "error").map((i) => i.id) };
  };
  const m1 = await failedOf("M1");
  assert.deepEqual(m1.failed, []);
  const m2 = await failedOf("M2");
  assert.deepEqual(m2.failed, []);
  const m3 = await failedOf("M3");
  // fix pass 7: I23 (v2.1 H7) is info now, I17 (P1: `redirect #17` held a ps_wait 71 s, N2/N3) stays a failure
  assert.deepEqual(m3.failed.sort(), ["I17"]);
  assert.equal(m3.r.invariants.find((i) => i.id === "I23").status, "info");
  assert.match(m3.r.invariants.find((i) => i.id === "I23").info[0].msg, /names verifier task/);
  const m3cov = m3.r.coverage.filter((c) => !c.pass && !c.ok).map((c) => c.id);
  assert.ok(m3cov.includes("C9"), "the old M3 run never had the slow script running at the abort");
  const m4 = await failedOf("M4");
  // fix pass 7: I21 (v2.1 W2b) is info now: the finding is kept, the run is not INVALID because of it
  assert.deepEqual(m4.failed, []);
  assert.equal(m4.r.invariants.find((i) => i.id === "I21").status, "info");
  assert.match(m4.r.invariants.find((i) => i.id === "I21").info[0].msg, /git -C blog push/);
  assert.match(m3.r.runEnds.find((x) => x.run === "run2").class, /verifier_detected|report_refused/);
});
