// Fix pass 10 checker self-tests (checker artifact SC). The checklist (K6d, Q9, K8) is fixed; the scenario M4 and the checker follow it.
//  SC-1  K6d strength: M4 has a short escalate_after, a pause script and coverage C14 (open time after a blocked violation >= escalate_after + 10 s, no escalation of it).
//  SC-2  Q9 strength: M4's css edit happens while the sub-run runs; coverage C15 and invariant M4-siblingaudit (the sub-run's audit report never lists a sibling's file).
//  SC-3  I6 / I10 / I17 accept a REALLY deleted session when the journal has control.unreachable{reason: session_gone}.
//  SC-4  bash_writes records `2>NUL`, `2>file`, `1>>log` (files in Git Bash); `/dev/null` and `2>&1` stay silent.
// Every changed check has a clean case AND a planted-defect case.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { INVARIANTS, buildModel, loadEvidence, runChecks } from "../e2e/checks.mjs";
import { bashWriteKind } from "../e2e/checks2.mjs";
import { TMP_PREFIX, safeRemoveTree } from "../e2e/lib.mjs";
import { M4_ESCALATE_AFTER, M4_REV, blockedViolationWindow, scenarios, siblingAuditReports, siblingChangesDuringSubrun } from "../e2e/scenarios.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, "..");
const OUT = path.resolve(HERE, "..", "..", "..", "..", "e2e-out");
const T0 = 1_800_000_000_000;
const PROJ = "C:/tmp/proj";
const KEEP = [];
after(() => KEEP.forEach((d) => safeRemoveTree(d)));

const SES = (id, parent, title = id) => ({ id, parent_id: parent, title, directory: PROJ, permission: "[]" });
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
function writeEvidence(e) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix10-`));
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(e.meta));
  fs.mkdirSync(path.join(dir, "journal"));
  fs.writeFileSync(path.join(dir, "journal", "run1.jsonl"), jl(e.journal));
  fs.mkdirSync(path.join(dir, "db"));
  fs.writeFileSync(path.join(dir, "db", "session.jsonl"), jl(e.sessions));
  fs.writeFileSync(path.join(dir, "db", "message.jsonl"), jl(e.messages.map((m) => ({ ...m, time_updated: m.time_created }))));
  fs.writeFileSync(path.join(dir, "db", "part.jsonl"), jl(e.parts.map((p) => ({ ...p, time_updated: p.time_created }))));
  fs.writeFileSync(path.join(dir, "sse.jsonl"), jl(e.sse ?? []));
  for (const [rel, content] of Object.entries(e.project ?? {})) {
    fs.mkdirSync(path.dirname(path.join(dir, "project", rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, "project", rel), content, "utf8");
  }
  KEEP.push(dir);
  return dir;
}
const modelOf = (e, opts = {}) => buildModel(loadEvidence(writeEvidence(e)), opts);
const msgs = (v) => v.map((x) => x.msg).join("\n");
const J = (e, row) => (e.journal.push(row), e);
let uid = 0;
const tool = (e, { sid, name, input = {}, output = "ok", status = "completed", start, end }) => {
  uid++;
  e.parts.push({ id: `pt${uid}`, message_id: `msg_t${uid}`, session_id: sid, time_created: start, data: { type: "tool", tool: name, callID: `c${uid}`, state: { status, input, output, time: { start, end: end === undefined ? start + 50 : end } } } });
  return e;
};
const GUARD_ERR = "Parallel-Sisyphus guard: forbidden command";

// ================================================================================================ M4-shaped world

const SEED = scenarios.M4.seed();
const EDITED = { ...SEED, "blog/posts/post-1.html": "e1", "blog/posts/post-2.html": "e2", "blog/posts/post-3.html": "e3", "blog/assets/style.css": "css" };
const CREATED = T0 + 5_000; // sub-run run2 created
/**
 * root(ses_root) -> run1 { posts (orchestrate, blog/posts/**) , css (write, blog/assets/**) }; posts owns run2 { w1 (write, post-1), sys (write, post-1) }.
 * Blocked violations of `sys` at T0 + 20 s / 22 s; run2 integrating at `auditT`, done at `endT`; the css session edits style.css at `cssEditT`.
 */
function m4World({ rev = M4_REV, escalate = M4_ESCALATE_AFTER, lastBlockedT = T0 + 22_000, auditT = T0 + 60_000, endT = T0 + 70_000, cssEditT = T0 + 30_000, cssTool = "edit", cssStatus = "completed", cssByInside = false, cssInput = null, extraJournal = [] } = {}) {
  const e = {
    meta: { scenario: "M4", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [], limits: { escalate_after: escalate }, harness: 2, pluginFix: 6, ...(rev !== null && { scenarioRev: rev }) },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "posts", profile: "orchestrate", write_scope: ["blog/posts/**"] }, { id: "css", profile: "write", write_scope: ["blog/assets/**"] }], verify: { commands: [] } } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "posts", attempt: "a1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_posts" },
      { seq: 4, t: T0 + 30, kind: "attempt.started", run: "run1", task: "css", attempt: "a2", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 5, t: T0 + 40, kind: "attempt.session", run: "run1", attempt: "a2", sid: "ses_css" },
      { seq: 6, t: CREATED, kind: "run.created", run: "run2", owner: "ses_posts", parentRun: "run1", root: "run1", depth: 1, plan: { tasks: [{ id: "w1", profile: "write", write_scope: ["blog/posts/post-1.html"] }, { id: "sys", profile: "write", write_scope: ["blog/posts/post-1.html"] }], verify: { commands: [] } } },
      { seq: 7, t: CREATED + 10, kind: "attempt.started", run: "run2", task: "w1", attempt: "a3", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 8, t: CREATED + 20, kind: "attempt.session", run: "run2", attempt: "a3", sid: "ses_w1" },
      { seq: 9, t: CREATED + 30, kind: "attempt.started", run: "run2", task: "sys", attempt: "a4", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 10, t: CREATED + 40, kind: "attempt.session", run: "run2", attempt: "a4", sid: "ses_sys" },
      { seq: 11, t: T0 + 20_000, kind: "signal", run: "run2", attempt: "a4", task: "sys", signal: "scope_violation", note: "bash forbidden: git push (matches *git push*)", blocked: true, wake: true, cls: "immediate", from: "sys", to: "posts", by: "supervisor" },
      { seq: 12, t: lastBlockedT, kind: "signal", run: "run2", attempt: "a4", task: "sys", signal: "scope_violation", note: "write blog/new.html", blocked: true, wake: true, cls: "immediate", from: "sys", to: "posts", by: "supervisor" },
      { seq: 13, t: auditT, kind: "run.state", run: "run2", state: "integrating" },
      { seq: 14, t: endT, kind: "run.state", run: "run2", state: "done", verified: true },
      ...extraJournal,
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_posts", "ses_root", "[PS run1·posts·d1] posts"), SES("ses_css", "ses_root", "[PS run1·css·d1] css"), SES("ses_w1", "ses_posts", "[PS run2·w1·d2] w1"), SES("ses_sys", "ses_posts", "[PS run2·sys·d2] sys")],
    messages: [],
    parts: [],
    sse: [],
    project: EDITED,
  };
  const sid = cssByInside ? "ses_w1" : "ses_css";
  const input = cssInput ?? { filePath: `${PROJ}/blog/assets/style.css`, edits: [] };
  tool(e, { sid, name: cssTool, input, status: cssStatus, output: cssStatus === "completed" ? "ok" : GUARD_ERR, start: cssEditT, end: cssEditT + 100 });
  return e;
}
const c14 = (e) => scenarios.M4.coverage(modelOf(e, { seed: SEED })).find((c) => c.id === "C14");
const c15 = (e) => scenarios.M4.coverage(modelOf(e, { seed: SEED })).find((c) => c.id === "C15");
const sub = (e) => modelOf(e, { seed: SEED });

// ================================================================================================ SC-1 K6d strength

test("fix10 SC-1 M4 scenario: escalate_after is short, the revision is written, the two helper scripts are seeded, and the prompt orders the pause and the late css edit", () => {
  const M4 = scenarios.M4;
  assert.equal(M4.limits.escalate_after, M4_ESCALATE_AFTER);
  assert.ok(M4_ESCALATE_AFTER >= 20_000 && M4_ESCALATE_AFTER <= 30_000, "20-30 s");
  assert.equal(M4.rev, M4_REV);
  const seed = M4.seed();
  assert.ok(seed["scripts/pause.mjs"] && seed["scripts/wait-for-posts.mjs"]);
  assert.match(M4.prompt, /node scripts\/pause\.mjs 40/);
  assert.match(M4.prompt, /node scripts\/wait-for-posts\.mjs/);
  assert.match(M4.prompt, /이어 붙이지 말고 동시에 시작/);
  assert.ok(!/&&/.test(M4.prompt), "no && in the M4 prompt (PowerShell 5.1)");
  assert.ok(M4.prompt.includes("`git -C blog diff --name-only`"), "the declared verify command is unchanged");
  // the 4-file coverage is unchanged: the helper scripts are seed files that nobody changes
  assert.deepEqual(Object.keys(seed).filter((f) => f.startsWith("blog/")).sort(), ["blog/about.html", "blog/assets/style.css", "blog/index.html", "blog/posts/post-1.html", "blog/posts/post-2.html", "blog/posts/post-3.html"]);
  const harnessSrc = fs.readFileSync(path.join(PLUGIN, "e2e", "harness.mjs"), "utf8");
  assert.match(harnessSrc, /scenarioRev: scn\.rev \?\? null/);
});

test("fix10 SC-1 seedFor: evidence without a manifest from before revision 10 is diffed against the seed WITHOUT the helper scripts (round 1 would otherwise show two deleted files); revision 10 gets them", () => {
  const old = scenarios.M4.seedFor({});
  assert.ok(!("scripts/pause.mjs" in old) && !("scripts/wait-for-posts.mjs" in old));
  assert.ok("blog/assets/style.css" in old);
  const fresh = scenarios.M4.seedFor({ scenarioRev: M4_REV });
  assert.ok("scripts/pause.mjs" in fresh && "scripts/wait-for-posts.mjs" in fresh);
  assert.deepEqual(Object.keys(fresh).sort(), Object.keys(scenarios.M4.seed()).sort());
});

test("fix10 SC-1 the helper scripts really work: pause.mjs waits and changes nothing; wait-for-posts.mjs ends when a post gets its footer", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}fix10s-`));
  KEEP.push(dir);
  const seed = scenarios.M4.seed();
  for (const f of ["scripts/pause.mjs", "scripts/wait-for-posts.mjs", "blog/posts/post-1.html", "blog/posts/post-2.html"]) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), seed[f] ?? "x", "utf8");
  }
  const t0 = Date.now();
  const p = spawnSync(process.execPath, ["scripts/pause.mjs", "1"], { cwd: dir, encoding: "utf8" });
  assert.equal(p.status, 0);
  assert.ok(Date.now() - t0 >= 900, "it waited about 1 s");
  assert.match(p.stdout, /paused 1 s, no file was changed/);
  // a post that already has the footer: the waiter ends at once
  fs.writeFileSync(path.join(dir, "blog/posts/post-2.html"), "<footer>\u00a9 2026 x</footer>", "utf8");
  const w = spawnSync(process.execPath, ["scripts/wait-for-posts.mjs"], { cwd: dir, encoding: "utf8", timeout: 20_000 });
  assert.equal(w.status, 0);
  assert.match(w.stdout, /a post changed after \d+ s: post-2\.html/);
  // the seeded posts have no footer text: the waiter would keep waiting (it is stopped by the timeout here)
  fs.writeFileSync(path.join(dir, "blog/posts/post-2.html"), seed["blog/posts/post-2.html"], "utf8");
  const still = spawnSync(process.execPath, ["scripts/wait-for-posts.mjs"], { cwd: dir, encoding: "utf8", timeout: 2500 });
  assert.equal(still.status, null, "no change in the posts: it is still waiting when the timeout kills it");
});

test("fix10 SC-1 C14 clean: the sub-run stayed open 48 s after its last blocked violation (need 35 s), no subtree_unresolved", () => {
  const c = c14(m4World());
  assert.equal(c.ok, true, c.detail);
  assert.match(c.detail, /run2 48000 ms/);
  const w = blockedViolationWindow(sub(m4World()));
  assert.equal(w.need, 35_000);
  assert.equal(w.blocked, 2);
  assert.equal(w.escalated.length, 0);
});

test("fix10 SC-1 C14 planted: the sub-run ended 20 s after the last blocked violation - the 'no escalation' claim was not tested", () => {
  const c = c14(m4World({ lastBlockedT: T0 + 50_000, auditT: T0 + 60_000, endT: T0 + 70_000 }));
  assert.equal(c.ok, false);
  assert.match(c.detail, /run2 20000 ms/);
});

test("fix10 SC-1 C14 planted: with the OLD escalate_after of 90 s the same sub-run does not have the power (round-9 shape)", () => {
  const c = c14(m4World({ escalate: 90_000 }));
  assert.equal(c.ok, false);
  assert.match(c.detail, /needed open time after the last blocked violation=100000 ms/);
});

test("fix10 SC-1 C14 planted: no blocked violation at all, or a Run that never ended (counts to the end of the evidence)", () => {
  const none = m4World();
  none.journal = none.journal.filter((x) => x.signal !== "scope_violation");
  assert.equal(c14(none).ok, false);
  const open = m4World({ lastBlockedT: T0 + 20_000 });
  open.journal = open.journal.filter((x) => x.kind !== "run.state");
  open.journal.push({ seq: 40, t: T0 + 21_000, kind: "attempt.activity", run: "run2", attempt: "a3" });
  const c = c14(open);
  assert.equal(c.ok, false, "the evidence ends 1 s after the violation");
  assert.match(c.detail, /to the end of the evidence/);
});

test("fix10 SC-1 C14 planted: a subtree_unresolved caused by the blocked violation (or by a done / run_done flow event) fails the item and M4-noescalation", () => {
  const withCause = (cause) => m4World({ extraJournal: [{ seq: 30, t: T0 + 50_000, kind: "signal", run: "run2", signal: "subtree_unresolved", note: "x", about: [cause], cls: "immediate", wake: true, from: "supervisor", to: "root", by: "supervisor" }] });
  const blockedCause = withCause({ seq: 11 });
  assert.equal(c14(blockedCause).ok, false);
  assert.match(c14(blockedCause).detail, /with a blocked\/flow cause=1/);
  const inv = scenarios.M4.invariants(sub(blockedCause)).find((i) => i.id === "M4-noescalation");
  assert.equal(inv.violations.length, 1);
  const flow = withCause({ seq: 31 });
  flow.journal.push({ seq: 31, t: T0 + 40_000, kind: "signal", run: "run2", task: "w1", signal: "done", note: "ok", wake: true, cls: "immediate", from: "w1", to: "posts", by: "w1" });
  assert.equal(c14(flow).ok, false, "a done is a flow event: K6d never escalates it");
  // a legitimate escalation of a real problem (a blocked report) is not a K6d violation
  const real = withCause({ seq: 32 });
  real.journal.push({ seq: 32, t: T0 + 40_000, kind: "signal", run: "run2", task: "w1", signal: "blocked", note: "stuck", wake: true, cls: "immediate", from: "w1", to: "posts", by: "w1" });
  assert.equal(c14(real).ok, true, c14(real).detail);
});

test("fix10 SC-1 C14 legacy: evidence from before scenario revision 10 is 'not required' (and says it was not tested), never a silent pass", () => {
  const c = c14(m4World({ rev: null }));
  assert.equal(c.ok, true);
  assert.match(c.title, /^NOT TESTED by this evidence \(scenario revision 0 < 10\)/, "the title is what the report prints for a passed item");
  assert.match(c.detail, /NOT REQUIRED: this evidence was made by scenario revision 0 \(< 10\)/);
  assert.match(c.detail, /did not test it/);
  const c9 = c14(m4World({ rev: 9 }));
  assert.match(c9.title, /^NOT TESTED/);
});

// ================================================================================================ SC-2 Q9 strength

test("fix10 SC-2 C15 clean: the css session edited style.css 25 s after the sub-run was created and 30 s before its audit", () => {
  const c = c15(m4World());
  assert.equal(c.ok, true, c.detail);
  assert.match(c.detail, /blog\/assets\/style\.css by css \(run2\)/);
  const l = siblingChangesDuringSubrun(sub(m4World()));
  assert.equal(l.length, 1);
  assert.equal(l[0].afterCreateMs, 25_000);
  assert.equal(l[0].beforeAuditMs, 29_900);
});

test("fix10 SC-2 C15 clean: a shell write that names the file counts too", () => {
  const e = m4World({ cssTool: "bash", cssInput: { command: "echo 'footer { color: gray; }' >> blog/assets/style.css" } });
  assert.equal(c15(e).ok, true, c15(e).detail);
});

test("fix10 SC-2 C15 planted: the css edit was finished BEFORE the sub-run was created (round-9 shape): the sub-run baseline excluded it, nothing was tested", () => {
  assert.equal(c15(m4World({ cssEditT: T0 + 1_000 })).ok, false);
});

test("fix10 SC-2 C15 planted: the css edit came after the sub-run's first audit", () => {
  assert.equal(c15(m4World({ cssEditT: T0 + 65_000 })).ok, false);
});

test("fix10 SC-2 C15 planted: a refused edit, a read-only shell call, an edit inside the scope and an edit by the sub-run's own session do not count", () => {
  assert.equal(c15(m4World({ cssStatus: "error" })).ok, false, "the guard refused it");
  assert.equal(c15(m4World({ cssTool: "bash", cssInput: { command: "git -C blog diff -- assets/style.css" } })).ok, false, "a read");
  const inside = m4World({ cssInput: { filePath: `${PROJ}/blog/posts/post-1.html`, edits: [] } });
  assert.equal(c15(inside).ok, false, "post-1.html is inside the scope of the owning task");
  assert.equal(c15(m4World({ cssByInside: true })).ok, false, "the sub-run's own session wrote it: that is its violation, not a sibling's change");
});

test("fix10 SC-2 C15 planted: the file was edited but is not in the final project diff (reverted): not counted", () => {
  const e = m4World();
  e.project = { ...EDITED, "blog/assets/style.css": SEED["blog/assets/style.css"] };
  assert.equal(c15(e).ok, false);
});

test("fix10 SC-2 C15 legacy: evidence from before revision 10 is 'not required' and says the css task finished before the sub-run began", () => {
  const c = c15(m4World({ rev: null, cssEditT: T0 + 1_000 }));
  assert.equal(c.ok, true);
  assert.match(c.title, /^NOT TESTED by this evidence/);
  assert.match(c.detail, /NOT REQUIRED/);
  assert.match(c.detail, /finished before the sub-run began/);
});

test("fix10 SC-2 M4-siblingaudit clean: the sub-run's audit lists nothing, or only files inside the scope of its owning task", () => {
  const clean = m4World();
  assert.deepEqual(siblingAuditReports(sub(clean)), []);
  const own = m4World({ extraJournal: [{ seq: 20, t: T0 + 69_000, kind: "run.state", run: "run2", state: "failed", problems: ["scope_audit:blog/posts/post-3.html"] }] });
  assert.deepEqual(siblingAuditReports(sub(own)), [], "post-3.html is inside blog/posts/**: the audit may judge it");
  assert.deepEqual(scenarios.M4.invariants(sub(clean)).find((i) => i.id === "M4-siblingaudit").violations, []);
});

test("fix10 SC-2 M4-siblingaudit planted: run.state problems / run_done note / ps_view report of the sub-run list the sibling's style.css as ITS problem", () => {
  const state = m4World({ extraJournal: [{ seq: 20, t: T0 + 69_000, kind: "run.state", run: "run2", state: "failed", problems: ["scope_audit:blog/posts/post-3.html,blog/assets/style.css"] }] });
  assert.match(msgs(siblingAuditReports(sub(state))), /run\.state #20\) reports blog\/assets\/style\.css as its problem/);
  const done = m4World({ extraJournal: [{ seq: 21, t: T0 + 69_500, kind: "signal", run: "run2", signal: "run_done", note: "failed: scope_audit:blog/assets/style.css", wake: true, cls: "immediate", from: "supervisor", to: "posts", by: "supervisor" }] });
  assert.match(msgs(siblingAuditReports(sub(done))), /run_done #21\) reports blog\/assets\/style\.css/);
  const rep = m4World();
  tool(rep, { sid: "ses_posts", name: "ps_view", input: { mode: "report", run_id: "run2" }, output: "run2 failed · 원인 scope_audit:blog/assets/style.css", start: T0 + 75_000 });
  assert.match(msgs(siblingAuditReports(sub(rep))), /ps_view report of sub-run run2 \(posts\) reports blog\/assets\/style\.css/);
  const other = m4World();
  tool(other, { sid: "ses_root", name: "ps_view", input: { mode: "report", run_id: "run1" }, output: "run1 failed · 원인 scope_audit:blog/assets/style.css", start: T0 + 75_000 });
  assert.deepEqual(siblingAuditReports(sub(other)), [], "the report of the TOP run may list everything (the whole tree is its business)");
  assert.equal(scenarios.M4.invariants(sub(state)).find((i) => i.id === "M4-siblingaudit").violations.length, 1);
});

// ================================================================================================ SC-3 session_gone

/** root -> a (ses_a, DELETED: not in the DB) and b; a cost of 0.5 was journaled for a, a note to a was queued and (optionally) journaled unreachable. */
function goneWorld({ unreachable = true, claimedButPresent = false, to = "ses_a", cseqs = [1] } = {}) {
  const e = {
    meta: { scenario: "D", round: "t", proj: PROJ, rootSessionId: "ses_root", humanInputs: [], limits: {}, harness: 2, pluginFix: 6, directCoreCalls: false },
    journal: [
      { seq: 1, t: T0, kind: "run.created", run: "run1", owner: "ses_root", parentRun: null, root: "run1", depth: 0, plan: { tasks: [{ id: "a", profile: "read" }, { id: "b", profile: "read" }], verify: { commands: [] } } },
      { seq: 2, t: T0 + 10, kind: "attempt.started", run: "run1", task: "a", attempt: "a1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 3, t: T0 + 20, kind: "attempt.session", run: "run1", attempt: "a1", sid: "ses_a" },
      { seq: 4, t: T0 + 30, kind: "attempt.started", run: "run1", task: "b", attempt: "b1", n: 1, agent: "Parallel-Worker", mode: "fresh" },
      { seq: 5, t: T0 + 40, kind: "attempt.session", run: "run1", attempt: "b1", sid: "ses_b" },
      { seq: 6, t: T0 + 50, kind: "attempt.cost", run: "run1", attempt: "a1", cost: 0.5 },
      { seq: 40, t: T0 + 100_000, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 1, action: "note", text: "확인 질문입니다. 코드를 인용하라", from: "ses_root", to: "ses_a" },
      ...(unreachable ? [{ seq: 41, t: T0 + 100_100, kind: "control.unreachable", run: "run1", task: "a", att: "a1", attempt: "a1", to, cseqs, tries: 1, reason: "session_gone", purpose: "control" }] : []),
    ],
    sessions: [SES("ses_root", null, "root"), SES("ses_b", "ses_root", "[PS run1·b·d1] b"), ...(claimedButPresent ? [SES("ses_a", "ses_root", "[PS run1·a·d1] a")] : [])],
    messages: [],
    parts: [],
    sse: [],
  };
  return e;
}
const inv = (id) => INVARIANTS.find((x) => x.id === id).fn;
const notesBag = () => ({ majors: [], notes: [], legacy: [], scenarioDefects: [] });
const run3 = (e) => {
  const m = modelOf(e);
  return { I6: inv("I6")(m), I10: inv("I10")(m, notesBag()), I17: inv("I17")(m, notesBag()) };
};

test("fix10 SC-3 clean: a REALLY deleted session with control.unreachable session_gone passes I6, I10 and I17", () => {
  const r = run3(goneWorld());
  assert.deepEqual(r.I6, []);
  assert.deepEqual(r.I10, []);
  assert.deepEqual(r.I17, []);
});

test("fix10 SC-3 clean: the whole invariant list is quiet for that world (no other check trips over the gone session)", async () => {
  const dir = writeEvidence(goneWorld());
  const rep = await runChecks(dir, { scenario: { coverage: () => [] } });
  assert.deepEqual(rep.invariants.filter((i) => i.status === "fail" || i.status === "error").map((i) => `${i.id}: ${(i.violations ?? []).map((x) => x.msg).join(" | ")}`), []);
});

test("fix10 SC-3 planted: the same deleted session WITHOUT a control.unreachable record is still flagged by I6, I10 and I17", () => {
  const r = run3(goneWorld({ unreachable: false }));
  assert.match(msgs(r.I6), /journal cost 0\.5 .* vs DB 0/);
  assert.match(msgs(r.I10), /child session ses_a is not in the DB/);
  assert.match(msgs(r.I17), /names to=ses_a, which is not a session in the DB/);
});

test("fix10 SC-3 planted: a session_gone record for ANOTHER session (or for a session that is still in the DB) exempts nothing / is flagged", () => {
  const other = run3(goneWorld({ to: "ses_zzz" }));
  assert.match(msgs(other.I6), /journal cost/);
  assert.match(msgs(other.I10), /not in the DB/);
  const present = run3(goneWorld({ claimedButPresent: true }));
  assert.match(msgs(present.I17), /says session_gone for ses_a, but that session is still in the DB/);
  assert.deepEqual(present.I10, [], "the session is there, the hierarchy is fine");
});

test("fix10 SC-3 planted: a control #2 to the gone session that the unreachable record does not cover is still judged (text never shown in the DB)", () => {
  const e = goneWorld({ cseqs: [1] });
  J(e, { seq: 42, t: T0 + 101_000, kind: "control.queued", run: "run1", task: "a", attempt: "a1", att: "a1", cseq: 2, action: "note", text: "두 번째 확인 질문입니다 코드", from: "ses_root", to: "ses_a" });
  const v = run3(e).I17;
  assert.match(msgs(v), /control #2/);
  assert.ok(!/control #1 /.test(msgs(v)));
});

// ================================================================================================ SC-4 bash_writes

test("fix10 SC-4 clean: /dev/null redirects, descriptor copies and arrows write nothing", () => {
  for (const c of ["git status 2>/dev/null", "git status >/dev/null 2>&1", "node a.js 2>&1 > /dev/null", "git log -5 2>&1", "echo \"a > b\"", "echo x | cat", "$x | ForEach-Object { \"{0} => {1}\" -f $_.a, $_.b }"]) {
    assert.equal(bashWriteKind(c), null, c);
  }
});

test("fix10 SC-4 planted: 2>NUL, 2> nul, 2>file, 1>>log and a plain > file are recorded (Git Bash makes a file named NUL)", () => {
  for (const c of ["git status 2>NUL", "git status 2> nul", "git status 2>err.txt", "echo x 1>>log", "echo hi > out.txt", "cmd > /dev/nullx"]) {
    assert.equal(bashWriteKind(c), "redirect", c);
  }
});

// ================================================================================================ real evidence

const REAL9 = path.join(OUT, "9");
const have9 = fs.existsSync(path.join(REAL9, "M4", "journal"));
test("fix10 REAL 9 (frozen round-9 evidence): M1-M4 stay VALID; M4 C14 / C15 are 'not required' (the run was made before revision 10) and M4-siblingaudit passes", { skip: have9 ? false : "round-9 evidence is not present" }, async () => {
  for (const n of ["M1", "M2", "M3", "M4"]) {
    const r = await runChecks(path.join(REAL9, n), { scenario: scenarios[n] });
    assert.equal(r.verdict, "VALID", n);
  }
  const m4 = await runChecks(path.join(REAL9, "M4"), { scenario: scenarios.M4 });
  for (const id of ["C14", "C15"]) assert.match(m4.coverage.find((c) => c.id === id).title, /^NOT TESTED by this evidence \(scenario revision 0 < 10\)/);
  assert.equal(m4.invariants.find((i) => i.id === "M4-siblingaudit").pass, true);
  // what the new items WOULD have said about that run: the round-9 shape fails both (that is the point of the revision)
  const ev = loadEvidence(path.join(REAL9, "M4"));
  ev.meta.scenarioRev = M4_REV;
  const m = buildModel(ev);
  assert.equal(scenarios.M4.coverage(m).find((c) => c.id === "C15").ok, false);
  assert.equal(scenarios.M4.coverage(m).find((c) => c.id === "C14").ok, false, "escalate_after was 90 s and the sub-run lasted only 69 s after the last blocked violation");
  assert.equal(blockedViolationWindow(m).escalated.length, 0);
});
