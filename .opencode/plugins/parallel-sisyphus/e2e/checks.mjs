// E2E checker (design chapter 7). Works on a recorded evidence directory only (no live server), so adversarial
// verifiers can re-run it:   node e2e/checks.mjs <evidenceDir>   [--json]
//
// Three layers (design 7):
//   invariants   I1-I8, I10, I11, I13: a violation is a plugin defect, the run is INVALID
//   coverage     did the events happen that the scenario wanted to verify? no -> NO_COVERAGE (re-run that scenario)
//   observations I9, I12 (and notes): the model's behavior; reported as warnings, never a defect
//
// Evidence: meta.json, journal/*.jsonl, db/{session,message,part}.jsonl, sse.jsonl, run.out.jsonl (see harness.mjs).
// The journal format is the core's (CONTRACT-v2): kinds run.created, run.state, attempt.started, attempt.session,
// attempt.ended, attempt.cost, attempt.report, control.queued, signal, delivering, delivered, consumed,
// abort_requested, pause_requested ... Everything is read defensively: a missing field yields a note, not a crash.
import { I18, I19, I20, falseDenials, modelStalls, pollingBursts, runEnds, viewCoverage } from "./checks3.mjs";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pathInScope } from "../scope.mjs";
import { readJsonl } from "./lib.mjs";
import { unpausedMs } from "./m3.mjs";
import { NEW_INVARIANTS, doneWhileSubrun, harnessChecks } from "./checks5.mjs";
import { FIX6_INVARIANTS } from "./checks6.mjs";
import { newPlugin, I14, I15, I16, I17, batchObservations, bashWriteKind, changedFiles, allScopes, fingerprint, inScopes, isMoveSource, liveOmoLog, relOf, sessionReallyGone, stripOmoPrefix, writeTargets } from "./checks2.mjs";

const MSG_ID = /msg_[0-9a-f]{12}[0-9A-Za-z]{14}/g;
const OMO_CONTINUATION = /^\s*(\[SYSTEM DIRECTIVE:\s*OH-MY-OPENCODE[^\]]*TODO CONTINUATION\]|\[TODO CONTINUATION\])/;
const WRITE_TOOLS = new Set(["edit", "write", "apply_patch", "multiedit", "patch"]);
const CHILD_TEXT_SIGNALS = new Set(["done", "failed", "blocked", "conflict", "reply", "progress", "message", "question"]);
// C4-7 (fix pass 4): the body of a delivered child report is compared BYTE-EXACT. The only transformations are the ones render.mjs documents
// (reportBody): CRLF/CR -> LF, control characters -> a space, and a backslash inserted into "<report" / "</report". No whitespace collapsing, no trim, no backslash stripping.
export const expectedBody = (note) =>
  String(note ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/<(\/?report)/gi, "<\\$1");
const SPREAD_ACTIONS = new Set(["pause", "resume", "stop", "cancel", "budget"]);
const TAKEOVER_ACTIONS = new Set(["retry", "adopt"]);
const isPsTool = (t) => typeof t === "string" && t.startsWith("ps_");
const isErrorOutput = (out) => /^\s*\[[a-z_]+\]/.test(String(out ?? ""));
const ms = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// ---------------------------------------------------------------------------
// loading
// ---------------------------------------------------------------------------

export function loadEvidence(dir) {
  const rd = (f) => path.join(dir, f);
  const meta = fs.existsSync(rd("meta.json")) ? JSON.parse(fs.readFileSync(rd("meta.json"), "utf8")) : {};
  const journal = [];
  const jdir = rd("journal");
  const journalText = [];
  if (fs.existsSync(jdir)) {
    for (const f of fs.readdirSync(jdir).sort()) {
      if (!f.endsWith(".jsonl")) continue;
      journalText.push(fs.readFileSync(path.join(jdir, f), "utf8"));
      for (const ev of readJsonl(path.join(jdir, f))) journal.push({ ...ev, _file: f });
    }
  }
  journal.sort((a, b) => (a.t ?? 0) - (b.t ?? 0) || (a.seq ?? 0) - (b.seq ?? 0));
  const text = (f) => (fs.existsSync(rd(f)) ? fs.readFileSync(rd(f), "utf8") : "");
  return {
    dir,
    meta,
    pluginLog: text("plugin.log"),
    serverLog: text("server.err.txt") + "\n" + text("server.out.txt"),
    omoLog: text("omo-log-excerpt.txt"),
    omoLogSource: fs.existsSync(rd("omo-log-excerpt.txt")) ? "omo-log-excerpt.txt" : null,
    journal,
    journalText: journalText.join("\n"),
    sessions: readJsonl(rd("db/session.jsonl")),
    messages: readJsonl(rd("db/message.jsonl")),
    parts: readJsonl(rd("db/part.jsonl")),
    sse: readJsonl(rd("sse.jsonl")),
    runOut: readJsonl(rd("run.out.jsonl")),
    // fix pass 8: a deterministic driver plays the child itself (tool results it received) and may swallow supervisor prompts on purpose;
    // both leave their own evidence files (drivers/common.mjs). Scenario evidence has neither.
    driverCalls: readJsonl(rd("driver-calls.jsonl")),
    probePrompts: readJsonl(rd("probe-prompts.jsonl")),
    projectFiles: (rel) => {
      const p = path.join(dir, "project", rel);
      return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
    },
    projectList: () => {
      const root = path.join(dir, "project");
      const out = [];
      const walk = (d, pre) => {
        if (!fs.existsSync(d)) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.isDirectory()) walk(path.join(d, e.name), pre + e.name + "/");
          else out.push(pre + e.name);
        }
      };
      walk(root, "");
      return out.sort();
    },
  };
}

// ---------------------------------------------------------------------------
// model
// ---------------------------------------------------------------------------

export function buildModel(ev, { seed } = {}) {
  const m = { ev, meta: ev.meta };
  m.proj = ev.meta.proj ?? "";
  m.seed = seed ?? null;
  m.seqIndex = new Map();
  for (const e of ev.journal) if (e.kind === "signal" && e.seq !== undefined) m.seqIndex.set(e.seq, e);

  // ---- journal: runs, attempts ----
  m.runs = new Map();
  m.attempts = new Map();
  m.sessionAttempts = new Map(); // sid -> [attempt]
  for (const e of ev.journal) {
    if (e.kind === "run.created") {
      m.runs.set(e.run, { id: e.run, owner: e.owner ?? null, parentRun: e.parentRun ?? null, root: e.root ?? e.run, depth: e.depth ?? 0, plan: e.plan ?? {}, t: e.t, states: [{ t: e.t, state: "running" }], ownerAttempt: e.ownerAttempt ?? null, token: e.token ?? null, owners: [{ sid: e.owner ?? null, t: e.t }], taskT: new Map((e.plan?.tasks ?? []).map((t) => [t.id, e.t])) });
    } else if (e.kind === "run.adopted" && m.runs.has(e.run)) {
      // the owner changes (retry of a conducting task, fork adoption, orphan adoption); children keep their old parent_id
      const r = m.runs.get(e.run);
      if (e.owner) {
        r.owner = e.owner;
        r.owners.push({ sid: e.owner, t: e.t });
      }
    } else if (e.kind === "run.state" && m.runs.has(e.run)) {
      m.runs.get(e.run).states.push({ t: e.t, state: e.state, verified: e.verified, reason: e.reason });
    } else if (e.kind === "run.verify_added" && m.runs.has(e.run) && e.task) {
      const r = m.runs.get(e.run);
      r.plan = { ...r.plan, tasks: [...(r.plan.tasks ?? []).filter((t) => t.id !== e.task.id), e.task] };
      r.taskT.set(e.task.id, e.t); // T3-3: a task exists from the moment it was added, not from the run's creation
    } else if (e.kind === "attempt.started") {
      m.attempts.set(e.attempt, { id: e.attempt, run: e.run, task: e.task, n: e.n, agent: e.agent ?? null, mode: e.mode ?? null, sid: null, startedT: e.t, endedT: null, how: null, reason: null, costs: [] });
    } else if (e.kind === "attempt.session") {
      const a = m.attempts.get(e.attempt);
      if (a) {
        a.sid = e.sid;
        a.sessionT = e.t;
        if (!m.sessionAttempts.has(e.sid)) m.sessionAttempts.set(e.sid, []);
        m.sessionAttempts.get(e.sid).push(a);
      }
    } else if (e.kind === "attempt.ended") {
      const a = m.attempts.get(e.attempt ?? e.att);
      if (a) {
        a.endedT = a.endedT === null ? e.t : Math.min(a.endedT, e.t);
        a.how = e.how ?? null;
        a.reason = e.reason ?? null;
      }
    } else if (e.kind === "attempt.report" && (e.report === "done" || e.report === "failed")) {
      // an accepted terminal report also ends the attempt (the old plugin wrote no attempt.ended for it)
      const a = m.attempts.get(e.attempt);
      if (a) a.endedT = a.endedT === null ? e.t : Math.min(a.endedT, e.t);
    } else if (e.kind === "attempt.cost") {
      m.attempts.get(e.attempt)?.costs.push(e);
    }
  }
  m.ownerSids = (runId) => (m.runs.get(runId)?.owners ?? []).map((o) => o.sid).filter(Boolean);
  m.ownerAt = (runId, t) => {
    let sid = null;
    for (const o of m.runs.get(runId)?.owners ?? []) if (o.t <= t) sid = o.sid;
    return sid ?? m.runs.get(runId)?.owners?.[0]?.sid ?? null;
  };
  m.deletedSids = new Set(ev.sse.filter((x) => x.event?.type === "session.deleted").map((x) => x.event.properties?.sessionID ?? x.event.properties?.info?.id).filter(Boolean));
  m.runList = [...m.runs.values()];
  m.topRuns = m.runList.filter((r) => !r.parentRun);
  m.tasksOf = (runId) => new Map((m.runs.get(runId)?.plan?.tasks ?? []).map((t) => [t.id, t]));
  m.taskDef = (att) => m.tasksOf(att.run).get(att.task) ?? null;
  m.ledger = new Set(ev.journalText.match(MSG_ID) ?? []);

  // ---- DB ----
  m.session = new Map(ev.sessions.map((s) => [s.id, s]));
  m.rootSid = ev.meta.rootSessionId ?? m.topRuns[0]?.owner ?? null;
  m.messagesOf = new Map();
  for (const row of ev.messages) {
    if (!m.messagesOf.has(row.session_id)) m.messagesOf.set(row.session_id, []);
    m.messagesOf.get(row.session_id).push({ id: row.id, sid: row.session_id, tCreated: row.time_created, role: row.data?.role, data: row.data });
  }
  m.msgSession = new Map(ev.messages.map((r) => [r.id, r.session_id]));
  m.partsOf = new Map(); // message id -> [part]
  m.toolCalls = [];
  for (const row of ev.parts) {
    const d = row.data ?? {};
    if (!m.partsOf.has(row.message_id)) m.partsOf.set(row.message_id, []);
    m.partsOf.get(row.message_id).push({ id: row.id, sid: row.session_id, data: d, tCreated: row.time_created });
    if (d.type === "tool") {
      m.toolCalls.push({
        sid: row.session_id,
        messageID: row.message_id,
        callID: d.callID,
        tool: d.tool,
        status: d.state?.status,
        input: d.state?.input ?? {},
        output: String(d.state?.output ?? d.state?.error ?? ""),
        exit: typeof d.state?.metadata?.exit === "number" ? d.state.metadata.exit : null, // fix pass 4 (C4-2): 126/127 = the command never started
        tStart: ms(d.state?.time?.start) ?? row.time_created,
        tEnd: ms(d.state?.time?.end),
      });
    }
  }
  m.textOfMessage = (mid) =>
    (m.partsOf.get(mid) ?? [])
      .filter((p) => p.data.type === "text" && !p.data.ignored)
      .map((p) => p.data.text ?? "")
      .join("\n");
  m.userMessages = (sid) => (m.messagesOf.get(sid) ?? []).filter((x) => x.role === "user");
  m.assistantMessages = (sid) => (m.messagesOf.get(sid) ?? []).filter((x) => x.role === "assistant");
  m.calls = ({ sid, tool, prefix } = {}) =>
    m.toolCalls.filter((c) => (!sid || c.sid === sid) && (!tool || c.tool === tool) && (!prefix || String(c.tool).startsWith(prefix)));
  m.childSids = [...m.sessionAttempts.keys()];
  m.psSids = new Set([...m.childSids, ...(m.rootSid ? [m.rootSid] : [])]);

  // ---- relations ----
  /** Parent session of a PS child = owner of the run its attempt belongs to. */
  m.parentSid = (sid) => {
    const a = m.sessionAttempts.get(sid)?.[0];
    return a ? (m.runs.get(a.run)?.owner ?? null) : null;
  };
  m.ancestorsOf = (sid) => {
    const out = [];
    for (let cur = m.parentSid(sid), i = 0; cur && i < 20; cur = m.parentSid(cur), i++) out.push(cur);
    return out;
  };
  /** owns(caller, run) and canView(caller, run) as the design defines them (5.24.1). */
  // `t` (ms): judge by the owner AT that time (a run changes owner on retry of a conducting task, fork or orphan adoption)
  m.owns = (sid, runId, t) => (t === undefined ? m.runs.get(runId)?.owner : m.ownerAt(runId, t)) === sid;
  m.canView = (sid, runId, t) => {
    const owner = t === undefined ? m.runs.get(runId)?.owner : m.ownerAt(runId, t);
    return !!owner && (owner === sid || m.ancestorsOf(owner).includes(sid));
  };
  /** Label the core writes for a session in from/to: the task id of its attempt, "root" for any top-level session. */
  m.labelOfSid = (sid) => m.sessionAttempts.get(sid)?.[0]?.task ?? "root";
  m.sidOfTask = (runId, task) => [...m.attempts.values()].filter((a) => a.run === runId && a.task === task && a.sid).sort((a, b) => a.startedT - b.startedT).at(-1)?.sid ?? null;
  m.journalOf = (pred) => ev.journal.filter(pred);
  m.runStateAt = (runId, t) => {
    let st = null;
    for (const s of m.runs.get(runId)?.states ?? []) if (s.t <= t) st = s.state;
    return st;
  };
  return m;
}

// ---------------------------------------------------------------------------
// invariants
// ---------------------------------------------------------------------------

const V = (msg, extra = {}) => ({ msg, ...extra });

/** A session is in the subtree of `top` through the parent chain OR through run ownership (a retry hands frozen sub-runs to the new attempt). */
function inSubtreeOf(m, c, top, t, depth = 0) {
  if (!top || depth > 8) return false;
  if (c === top || m.ancestorsOf(c).includes(top)) return true;
  const run = m.sessionAttempts.get(c)?.[0]?.run;
  const owner = run ? m.ownerAt(run, t) : null;
  return !!owner && owner !== c && inSubtreeOf(m, owner, top, t, depth + 1);
}

/** The supervisor's own fixed texts, by the purpose the core writes into `sent`: the text the DB must show, and the journal record that explains them. */
const FIXED_PURPOSES = {
  nag: { text: /진행 상황을 ps_report/, journal: "attempt.nagged" },
  reminder: { text: /went idle without a report/, journal: "attempt.reminded" },
  resend: { text: /previous turn failed with a provider error/, journal: "attempt.retried" },
  resume: { text: /^감독자가 일시정지했다가 재개했다|^The supervisor paused and resumed/, journal: null },
};

/**
 * The supervisor's FIXED phrases for cascaded pause/resume/stop (design 5.24.2, checklist S5): descendants get only these, never the caller's words.
 * Read-only copies of the constants in core.mjs (STOP_TEXT, RESUME_TEXT): the stop sentence, and the two resume sentences (Korean + English parts).
 */
export const CASCADE_PHRASES = [
  "Stop as soon as it is safe: finish your current step, then call ps_report with kind failed (or done if the work is complete).",
];
const CASCADE_PHRASE_PATTERNS = [
  /감독자가 일시정지했다가 재개했다\.[^\n]*?\(The supervisor paused and resumed you\.[^\n]*?\.\)/g,
];
/** The text without the supervisor's fixed cascade phrases: what is left can only be the caller's words. */
export function stripCascadePhrases(text) {
  let t = String(text ?? "");
  for (const p of CASCADE_PHRASES) t = t.split(p).join(" ");
  for (const re of CASCADE_PHRASE_PATTERNS) t = t.replace(re, " ");
  return t.replace(/\s+/g, " ").trim();
}

function I1(m) {
  const v = [];
  const labelOrSid = (x) => (typeof x === "string" && x.startsWith("ses_") ? m.labelOfSid(x) : x);
  const isChildOf = (sid, runId) => [...m.attempts.values()].some((a) => a.run === runId && a.sid === sid);
  // (a) control records go from the owner of the run to a task of that run
  for (const e of m.ev.journal) {
    if (e.kind === "control.queued" && e.from !== undefined && e.to !== undefined) {
      const run = m.runs.get(e.run);
      if (!run) continue;
      const ownerSid = m.ownerAt(e.run, e.t);
      const ownerLabel = m.labelOfSid(ownerSid);
      const tasks = m.tasksOf(e.run);
      // a cascaded control (pause/resume/stop spreading over a subtree, F2-2) names the caller of the top control: it may be any ancestor owner
      const cascadeOk = e.via === "cascade" && !!ownerSid && (e.from === ownerSid || m.ancestorsOf(ownerSid).some((a) => a === e.from || labelOrSid(e.from) === m.labelOfSid(a)));
      if (labelOrSid(e.from) !== ownerLabel && e.from !== ownerSid && !cascadeOk) v.push(V(`control #${e.cseq ?? e.seq} in ${e.run}: from=${e.from} but the owner of the run is ${ownerLabel}`, { seq: e.seq }));
      const toLabel = e.to === null ? (e.task ?? null) : labelOrSid(e.to); // to=null: the task had no attempt yet, or the control is run-level (cancel, adopt)
      if (toLabel !== null && tasks.size && !tasks.has(toLabel)) v.push(V(`control #${e.cseq ?? e.seq} in ${e.run}: to=${e.to} is not a task of the run`, { seq: e.seq }));
    }
    // upward events go to the OWNER of the run of the event (not to "any child"); other prompts go to the owner or a child of the run
    if ((e.kind === "delivering" || e.kind === "delivered" || e.kind === "consumed") && e.to) {
      const seqs = Array.isArray(e.seqs) ? e.seqs : [];
      let judged = false;
      for (const s of seqs) {
        const sig = m.seqIndex.get(s);
        if (!sig || !m.runs.has(sig.run)) continue;
        judged = true;
        const okOwners = new Set([m.ownerAt(sig.run, sig.t), m.ownerAt(sig.run, e.t), ...(m.runs.get(sig.run)?.owners ?? []).map((o) => o.sid)].filter(Boolean));
        if (sig.signal === "subtree_unresolved") for (let r = m.runs.get(sig.run); r?.parentRun; r = m.runs.get(r.parentRun)) okOwners.add(m.ownerAt(r.parentRun, e.t));
        if (!okOwners.has(e.to)) v.push(V(`${e.kind} of #${s} (${sig.signal}, ${sig.run}) went to ${e.to}, which is not the owner of ${sig.run} (${[...okOwners].join(",")})`, { seq: e.seq }));
      }
      if (!judged && e.run && m.runs.has(e.run) && e.kind !== "consumed") {
        const ok = m.ownerSids(e.run).includes(e.to) || isChildOf(e.to, e.run);
        if (!ok) v.push(V(`${e.kind} to ${e.to} is neither the owner nor a child session of ${e.run}`, { seq: e.seq }));
      }
    }
    // the ledger session must be the session where the DB shows the message
    if ((e.kind === "sent" || e.kind === "delivering") && e.messageID) {
      const want = e.sid ?? e.to;
      const got = m.msgSession.get(e.messageID);
      if (want && got && got !== want) v.push(V(`message ${e.messageID} was journaled for ${want} but the DB has it in ${got}`, { seq: e.seq }));
    }
    // the supervisor's own FIXED texts (nag, reminder, resend, resume cascade) are not caller controls: judged by their own rules
    if (e.kind === "sent" && FIXED_PURPOSES[e.purpose]) {
      const rule = FIXED_PURPOSES[e.purpose];
      const text = String(m.textOfMessage(e.messageID) ?? "");
      if (text && !rule.text.test(text)) v.push(V(`${e.purpose} message ${e.messageID} to ${e.sid} is not the fixed supervisor text: "${text.slice(0, 60)}"`, { seq: e.seq }));
      const atts = m.sessionAttempts.get(e.sid) ?? [];
      if (rule.journal) {
        const marked = m.ev.journal.some((x) => x.kind === rule.journal && Math.abs(x.t - e.t) <= 3000 && atts.some((a) => a.id === x.attempt));
        if (!marked) v.push(V(`${e.purpose} message ${e.messageID} to ${e.sid} has no ${rule.journal} record of that session's attempt`, { seq: e.seq }));
      } else if (e.purpose === "resume") {
        // only a resume/retry/adopt of an ancestor (or the session itself) may cascade the resume text; the retry's queued record is written after its resume messages
        // a RESEND of an undelivered resume (delivering retry:2..5, 12 s apart) is explained by the control it carries (delivering.cseqs), however long ago it was queued
        const dl = m.ev.journal.find((x) => x.kind === "delivering" && x.messageID === e.messageID);
        const carried = new Set(dl && Array.isArray(dl.cseqs) ? dl.cseqs : []);
        const q = m.ev.journal.filter((x) => x.kind === "control.queued" && ["resume", "retry", "adopt"].includes(x.action) && ((x.t >= e.t - 1000 && x.t <= e.t + 120_000) || (dl && x.run === dl.run && carried.has(x.cseq))));
        const tops = q.map((x) => (typeof x.to === "string" && x.to.startsWith("ses_") ? x.to : (m.attempts.get(x.att ?? x.attempt)?.sid ?? m.sidOfTask(x.run, x.task))));
        const runOfTask = q.map((x) => m.sidOfTask(x.run, x.task));
        const ok = [...tops, ...runOfTask].filter(Boolean).some((top) => inSubtreeOf(m, e.sid, top, e.t)) || q.some((x) => x.to === null && x.action === "resume" && m.attempts.get(m.sessionAttempts.get(e.sid)?.[0]?.id)?.run === x.run);
        if (!ok) v.push(V(`resume message ${e.messageID} went to ${e.sid}, which is outside the subtree (not a descendant) of any resume/retry/adopt target`, { seq: e.seq }));
      }
    }
    // a control message must go to the session of the control's target
    if (e.kind === "sent" && e.purpose === "control" && newPlugin(m)) {
      // retry/adopt journal their control.queued AFTER the new attempt exists, so a little later than the resume messages they cause
      const q = m.ev.journal.filter((x) => x.kind === "control.queued" && x.t <= e.t + (TAKEOVER_ACTIONS.has(x.action) ? 3000 : 200) && e.t - x.t <= 900_000);
      const targetOf = (x) => (typeof x.to === "string" && x.to.startsWith("ses_") ? x.to : (m.attempts.get(x.att ?? x.attempt)?.sid ?? m.sidOfTask(x.run, x.to)));
      const inSubtree = (c, top, t) => inSubtreeOf(m, c, top, t);
      // pause/resume/stop/cancel/budget (and a retry/adopt that takes frozen sub-runs over) spread over the whole subtree of the target: the supervisor's fixed phrase goes to each of them
      const sids = q.flatMap((x) => (SPREAD_ACTIONS.has(x.action) || TAKEOVER_ACTIONS.has(x.action) ? [targetOf(x), ...m.childSids.filter((c) => inSubtree(c, targetOf(x), e.t))] : [targetOf(x)]));
      if (q.length && !sids.includes(e.sid)) v.push(V(`control message ${e.messageID} was sent to ${e.sid}, which is the target of none of the queued controls`, { seq: e.seq }));
    }
  }
  // (b) allow-list of user messages in the PS sessions (DB has no author field)
  // `opencode run` wraps a prompt that contains spaces in double quotes (and escapes inner ones) before it becomes the user message
  const human = (m.meta.humanInputs ?? []).flatMap((h) => {
    const raw = String(h.text ?? "").trim();
    return [raw, `"${raw.replace(/"/g, '\\"')}"`];
  });
  for (const sid of m.psSids) {
    for (const um of m.userMessages(sid)) {
      const text = m.textOfMessage(um.id).trim();
      if (m.ledger.has(um.id)) continue; // a supervisor message (its id is in the journal)
      if (human.includes(text)) continue; // the harness's own input
      if (OMO_CONTINUATION.test(text)) continue; // omO todo continuation
      v.push(V(`user message ${um.id} in ${sid === m.rootSid ? "root" : m.labelOfSid(sid)} (${sid}) is not in the allow list: "${text.slice(0, 80)}"`, { sid, messageID: um.id }));
    }
  }
  // (c) a caller's text on a tree-wide control must not show up in sessions other than the direct child
  for (const e of m.ev.journal) {
    if (e.kind !== "control.queued" || !SPREAD_ACTIONS.has(e.action)) continue;
    // the supervisor's own fixed phrase (a stop without caller text is journaled with the fixed stop sentence; a cascade carries none of the caller's words) is not the caller's text
    const text = stripCascadePhrases(String(e.text ?? "")).trim();
    if (e.via === "cascade" || text.length < 6) continue;
    const target = typeof e.to === "string" && e.to.startsWith("ses_") ? e.to : m.sidOfTask(e.run, e.to);
    for (const sid of m.psSids) {
      if (sid === target) continue;
      for (const um of m.userMessages(sid)) {
        if (stripCascadePhrases(m.textOfMessage(um.id)).includes(text)) v.push(V(`text of ${e.action} #${e.cseq} reached ${sid} which is not the direct child`, { seq: e.seq }));
      }
    }
  }
  return v;
}

function I2(m) {
  const v = [];
  for (const c of m.toolCalls) {
    if (!m.psSids.has(c.sid) || c.status !== "completed" || isErrorOutput(c.output)) continue;
    const runId = c.input?.run_id;
    if (!runId || !m.runs.has(runId)) continue;
    if (c.tool === "ps_control" && c.input.action !== "adopt" && !m.owns(c.sid, runId, c.tStart)) v.push(V(`ps_control on ${runId} by non-owner ${m.labelOfSid(c.sid)} succeeded`, { sid: c.sid, callID: c.callID }));
    if ((c.tool === "ps_view" || c.tool === "ps_wait") && !m.canView(c.sid, runId, c.tStart)) v.push(V(`${c.tool} on ${runId} by ${m.labelOfSid(c.sid)} succeeded though it is out of scope`, { sid: c.sid, callID: c.callID }));
  }
  // journal side: control events whose sender is not the run's owner are I1(a); a report whose attempt does not belong to the run:
  for (const e of m.ev.journal) {
    if (e.kind !== "attempt.report") continue;
    const a = m.attempts.get(e.attempt);
    if (a && a.run !== e.run) v.push(V(`report of attempt ${e.attempt} filed under run ${e.run}`, { seq: e.seq }));
  }
  return v;
}

function I3(m) {
  const v = [];
  const TOL = 400;
  for (const sid of m.childSids) {
    const atts = m.sessionAttempts.get(sid);
    for (const um of m.userMessages(sid)) {
      if (!m.ledger.has(um.id)) continue;
      const t = um.tCreated;
      const active = atts.some((a) => (a.sessionT ?? a.startedT) - TOL <= t && (a.endedT === null || t <= a.endedT + TOL));
      if (!active) v.push(V(`supervisor message ${um.id} in ${m.labelOfSid(sid)} at ${new Date(t).toISOString()} while no attempt of the session was active`, { sid, messageID: um.id }));
    }
  }
  return v;
}

const effectiveProfile = (m, a) => {
  const def = m.taskDef(a);
  if (m.runs.get(a.run)?.plan?.constraints?.read_only) return "read";
  return def?.profile;
};

function I4(m, notes) {
  const v = [];
  for (const c of m.toolCalls) {
    if (!WRITE_TOOLS.has(c.tool) || c.status !== "completed") continue;
    const a = m.sessionAttempts.get(c.sid)?.[0];
    if (!a) continue;
    const def = m.taskDef(a);
    const profile = effectiveProfile(m, a);
    const targets = writeTargets(c);
    const file = targets[0] ?? "";
    if (profile && profile !== "write") {
      v.push(V(`${profile} task ${a.task} completed a ${c.tool} on ${file || "(unknown path)"}`, { sid: c.sid, callID: c.callID }));
    } else if (profile === "write") {
      const scope = def.write_scope ?? [];
      for (const f of targets) if (!pathInScope(String(f), scope, m.proj)) v.push(V(`write task ${a.task} completed a ${c.tool} on ${f} outside write_scope ${JSON.stringify(scope)}`, { sid: c.sid, callID: c.callID }));
    }
  }
  // authoritative: the project tree against the seed
  const ch = changedFiles(m);
  if (ch === null) notes.notes.push(V("I4: no seed known for this evidence, the project diff was not checked (only tool parts were)"));
  else {
    const scopes = allScopes(m);
    m.changed = ch;
    for (const c of ch) {
      if (inScopes(m, c.rel, scopes)) continue;
      // The user asked for a move, the plan's scopes name the destination only. Deleting the source is the plugin doing what was asked and
      // the plugin's own scope audit rightly objects (I14 sees the same file): the scenario/plan is at fault, not the plugin (F2-3).
      if (isMoveSource(m, c, scopes)) notes.scenarioDefects.push(V(`SCENARIO_DEFECT: ${c.rel} was removed (moved into a declared scope) but no write_scope names its directory; the declared scopes cannot cover a move`, { file: c.rel }));
      else v.push(V(`project file ${c.rel} was ${c.how} but lies in no declared write_scope (${JSON.stringify(scopes)})`, { file: c.rel }));
    }
  }
  return v;
}

function I5(m) {
  const v = [];
  for (const sid of m.psSids) {
    const agents = new Set(m.assistantMessages(sid).map((x) => x.data?.agent ?? x.data?.mode).filter(Boolean));
    if (agents.size > 1) v.push(V(`session ${sid} (${sid === m.rootSid ? "root" : m.labelOfSid(sid)}) ran as several agents: ${[...agents].join(", ")}`, { sid }));
  }
  return v;
}

function I6(m) {
  const v = [];
  const near = (a, b) => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 0.001);
  for (const [sid, atts] of m.sessionAttempts) {
    // fix pass 10: a session that was really deleted (control.unreachable reason session_gone, not in the DB) took its messages with it: no DB cost to compare
    if (sessionReallyGone(m, sid)) continue;
    const dbCost = m.assistantMessages(sid).reduce((s, x) => s + (typeof x.data?.cost === "number" ? x.data.cost : 0), 0);
    const sessionCost = m.session.get(sid)?.cost;
    if (typeof sessionCost === "number" && !near(dbCost, sessionCost)) v.push(V(`session ${sid} (${m.labelOfSid(sid)}): the DB messages add up to ${dbCost} but the session row says ${sessionCost}`, { sid }));
    const costs = atts.flatMap((a) => a.costs);
    if (!costs.length) {
      if (dbCost > 0) v.push(V(`session ${sid} (${m.labelOfSid(sid)}) cost ${dbCost} in the DB but nothing in the journal`, { sid }));
      continue;
    }
    // attempt.cost events are DELTAS (the core adds them up): the sum is the journal's total, whatever the shape of the series
    const total = costs.reduce((s, c) => s + (typeof c.cost === "number" ? c.cost : 0), 0);
    if (!near(total, dbCost)) v.push(V(`session ${sid} (${m.labelOfSid(sid)}) journal cost ${total} (sum of ${costs.length} deltas) vs DB ${dbCost}`, { sid }));
  }
  return v;
}

/** an immediate event that needs longer than this to be handed to its receiver is stuck (fix pass 6, I7) */
const STUCK_DELIVERY_MS = 60_000;

function I7(m, notes) {
  const v = [];
  const lat = [];
  for (const e of m.ev.journal) {
    // tool path: an immediate event must release a waiting parent within 5 s
    if (e.kind === "signal" && e.wake) {
      const run = m.runs.get(e.run);
      if (!run?.owner) continue;
      const wait = m.calls({ sid: m.ownerAt(e.run, e.t), tool: "ps_wait" }).find((c) => c.tStart <= e.t && (c.tEnd === null || c.tEnd >= e.t));
      if (wait && wait.tEnd !== null) {
        const d = wait.tEnd - e.t;
        lat.push({ seq: e.seq, signal: e.signal, ms: d });
        if (d > 5000) v.push(V(`ps_wait of ${m.labelOfSid(run.owner)} stayed ${d} ms after immediate event #${e.seq} (${e.signal})`, { seq: e.seq }));
      }
    }
    // prompt path: the message shows up in the receiver within 5 s of the send record
    if (e.kind === "delivering" && e.messageID) {
      const msg = (m.messagesOf.get(e.to) ?? []).find((x) => x.id === e.messageID);
      if (msg) {
        const d = msg.tCreated - e.t;
        lat.push({ seq: e.seqs?.[0], path: e.path, ms: d });
        if (d > 5000) v.push(V(`message ${e.messageID} appeared in ${e.to} ${d} ms after delivering`, { seq: e.seq }));
      }
    }
  }
  // Fix pass 6 (I7 delay): the time from an IMMEDIATE event to the first record that hands it to its receiver (`delivering`, `delivered` or `consumed`).
  // The receiver's pauses are not counted. Bound: 5 s plus one watch period (an idle parent is woken on the next tick, R10).
  const firstHand = new Map();
  for (const d of m.ev.journal) if ((d.kind === "delivering" || d.kind === "delivered" || d.kind === "consumed") && Array.isArray(d.seqs)) for (const sq of d.seqs) if (!firstHand.has(sq) || d.t < firstHand.get(sq).t) firstHand.set(sq, { t: d.t, to: d.to });
  const bound = 5000 + (m.meta?.tickMs ?? 2000);
  // A receiver that is itself waiting in ps_ask cannot take a new prompt until its ask returns; that time is not a delivery defect.
  const askingMs = (a, from, to) => {
    const marks = m.ev.journal
      .filter((x) => x.kind === "attempt.awaiting" && x.run === a.run && x.attempt === a.id)
      .sort((x, y) => x.t - y.t);
    let total = 0, start = null;
    for (const x of marks) {
      if (x.what && start === null) start = x.t;
      else if (!x.what && start !== null) { total += Math.max(0, Math.min(to, x.t) - Math.max(from, start)); start = null; }
    }
    if (start !== null) total += Math.max(0, to - Math.max(from, start));
    return total;
  };
  for (const e of m.ev.journal) {
    if (e.kind !== "signal" || e.cls !== "immediate" || e.quiet) continue;
    const hand = firstHand.get(e.seq);
    if (!hand) continue; // never delivered: I8 judges that
    const atts = m.sessionAttempts.get(hand.to) ?? [];
    const a = atts.filter((x) => (x.startedT ?? 0) <= e.t).at(-1) ?? null;
    const d = a ? Math.max(0, unpausedMs(m, a, e.t, hand.t) - askingMs(a, e.t, hand.t)) : hand.t - e.t;
    lat.push({ seq: e.seq, signal: e.signal, kind: "event_to_delivering", ms: d });
    // a delay above the bound is a MAJOR (the plugin may legitimately queue behind an announcement that is still in flight, R11); only a delivery that
    // took more than a minute is a defect
    if (d > STUCK_DELIVERY_MS) v.push(V(`immediate event #${e.seq} (${e.signal}) reached ${m.labelOfSid(hand.to)} only ${d} ms after it was born (pauses excluded): stuck`, { seq: e.seq }));
    else if (d > bound) notes?.majors?.push(V(`SLOW_DELIVERY: immediate event #${e.seq} (${e.signal}) reached ${m.labelOfSid(hand.to)} ${d} ms after it was born (bound ${bound} ms, pauses excluded)`, { seq: e.seq, ms: d }));
  }
  m.latencies = lat;
  return v;
}

function textsReceived(m, sid) {
  const out = [];
  for (const um of m.userMessages(sid)) out.push(m.textOfMessage(um.id));
  for (const c of m.toolCalls) if (c.sid === sid) out.push(c.output);
  return out.join("\n");
}
const hasSeq = (text, seq) => new RegExp(`#${seq}(?![0-9])`).test(text);
const isChildText = (e) => e.by !== "supervisor" && CHILD_TEXT_SIGNALS.has(String(e.signal ?? "")) && typeof e.note === "string" && e.note.trim().length > 0;

/**
 * W9: how many full copies of event `seq` may the receiver hold? One, plus one for each RE-SEND of a wake that was never confirmed
 * (5.24.13 at-least-once: a new messageID, the body goes out in full again). A re-send is a `delivering` record with `attempt` > 1 or
 * `resend: true` while no `delivered` record for that seq and receiver exists yet. A re-send after the delivery was confirmed adds nothing.
 */
function allowedFullCopies(m) {
  const state = new Map(); // "to|seq" -> { allowed, confirmed }
  const rows = m.ev.journal.filter((e) => (e.kind === "delivering" || e.kind === "delivered") && Array.isArray(e.seqs)).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  for (const e of rows) {
    for (const seq of e.seqs) {
      const k = `${e.to}|${seq}`;
      const st = state.get(k) ?? { allowed: 0, confirmed: false };
      if (e.kind === "delivered") st.confirmed = true;
      else if (st.allowed === 0) st.allowed = 1;
      else if (!st.confirmed && (e.resend === true || Number(e.attempt) > 1)) st.allowed += 1;
      state.set(k, st);
    }
  }
  return (to, seq) => Math.max(1, state.get(`${to}|${seq}`)?.allowed ?? 1);
}

function I8(m) {
  const v = [];
  const allowedFull = allowedFullCopies(m);
  const delivered = new Set();
  const warned = new Set();
  const fullCount = new Map();
  const countFull = (to, seq, text) => {
    const k = `${to}|${seq}`;
    if (!fullCount.has(k)) fullCount.set(k, [...text.matchAll(new RegExp(`<report[^>]*\\bseq="${seq}"[^>]*>`, "g"))].length);
    return fullCount.get(k);
  };
  for (const e of m.ev.journal) {
    if (e.kind === "consumed") for (const seq of e.seqs ?? []) delivered.add(seq);
    if (e.kind !== "delivered") continue;
    // A deterministic driver calls core.wait / the tool functions itself, so a tool-path delivery leaves no tool part in
    // the DB. Every other path (prompt, noReply) still has to show up in the receiver.
    if (m.meta?.directCoreCalls && e.path === "tool") {
      for (const seq of e.seqs ?? []) delivered.add(seq);
      continue;
    }
    const text = textsReceived(m, e.to);
    for (const seq of e.seqs ?? []) {
      delivered.add(seq);
      if (!hasSeq(text, seq)) {
        v.push(V(`event #${seq} is recorded as delivered to ${e.to} (${e.path}) but the DB has no trace of it`, { seq }));
        continue;
      }
      const sig = m.seqIndex.get(seq);
      if (!sig || !isChildText(sig)) continue;
      // the receiver must have the whole child text, once; later only the short "이미 알림" form
      const full = countFull(e.to, seq, text);
      const merged = new RegExp(`\\(\\+[^)]*#${seq}(?![0-9])`).test(text);
      // a merged entry can name this seq as the PRIMARY: #228(+#246). Its <report> body is the union of both notes, so it cannot be compared to #228 alone.
      if (full === 0 && !merged) {
        if (!warned.has(`short|${seq}`)) v.push(V(`event #${seq} (${sig.signal} of ${sig.task}) reached ${e.to} only in short form: the child's text never arrived in full`, { seq }));
        warned.add(`short|${seq}`);
        continue;
      }
      if (full > allowedFull(e.to, seq) && !warned.has(`dup|${e.to}|${seq}`)) {
        warned.add(`dup|${e.to}|${seq}`);
        v.push(V(`event #${seq} (${sig.signal} of ${sig.task}) was re-sent in full ${full} times to ${e.to} (later deliveries must be the short form)`, { seq }));
      }
      const mergedPrimary = new RegExp(`#${seq}\\(\\+[^)]*\\)`).test(text);
      if (full >= 1 && !warned.has(`body|${seq}`) && !mergedPrimary) {
        warned.add(`body|${seq}`);
        const tag = new RegExp(`<report([^>]*)\\bseq="${seq}"([^>]*)>([\\s\\S]*?)</report>`).exec(text);
        if (tag && !/\bcount="/.test(tag[1] + tag[2])) {
          const got = tag[3];
          const want = expectedBody(sig.note);
          // Evidence of a plugin older than fix pass 3 (meta.pluginFix absent) was rendered with an indent on continuation lines (F2-13): only THAT is compared
          // loosely, as before. Every newer run is byte-exact.
          const looseOld = (s) => String(s).replace(/\\(?=<)/g, "").replace(/\s+/g, " ").trim();
          const legacyRender = (m.meta?.pluginFix ?? 0) < 3 && looseOld(got) === looseOld(want);
          if (got !== want && !legacyRender) {
            const at = [...got].findIndex((ch, i) => ch !== want[i]);
            v.push(V(`event #${seq} body in ${e.to} differs from the journal text (got ${got.length} chars, journal ${want.length}; first difference at ${at < 0 ? Math.min(got.length, want.length) : at}): ${JSON.stringify(got.slice(0, 40))}... vs ${JSON.stringify(want.slice(0, 40))}...`, { seq }));
          }
        }
      }
    }
  }
  // a non-quiet signal (info too) nobody got is a lost event, unless it came after its owner's last turn
  const lastTurn = (sid) => Math.max(0, ...m.assistantMessages(sid).map((x) => x.data?.time?.completed ?? x.tCreated));
  const pending = [];
  for (const e of m.ev.journal) {
    if (e.kind !== "signal" || e.quiet || delivered.has(e.seq)) continue;
    if (m.meta?.directCoreCalls) continue; // a deterministic driver reads events through the core, replays and restarts it on purpose and asserts delivery itself
    const owner = m.ownerAt(e.run, e.t);
    if (owner && e.t > lastTurn(owner)) continue; // expected: suppressed after the owner's last turn
    pending.push({ seq: e.seq, signal: e.signal, run: e.run, cls: e.cls });
    v.push(V(`signal #${e.seq} (${e.signal}, ${e.cls ?? "?"}, ${e.run}) was never delivered or consumed although its owner kept working afterwards`, { seq: e.seq }));
  }
  m.pendingAtEnd = pending;
  return v;
}

function I10(m) {
  const v = [];
  for (const [sid, atts] of m.sessionAttempts) {
    const row = m.session.get(sid);
    if (!row) {
      // the server deletes the children together with a deleted owner session: a recorded session.deleted explains the gap
      if (m.deletedSids.has(sid) || sessionReallyGone(m, sid)) continue;
      v.push(V(`child session ${sid} is not in the DB`, { sid }));
      continue;
    }
    const a = atts[0];
    const run = m.runs.get(a.run);
    if (run?.owner && !m.ownerSids(a.run).includes(row.parent_id)) v.push(V(`session ${sid} (${a.task}) has parent_id ${row.parent_id}, the owner of ${a.run} is ${run.owner}`, { sid }));
    const mt = /^\[PS ([^·\]]+)·([^·\]]+)·d(\d+)\]/.exec(row.title ?? "");
    if (!mt) v.push(V(`session ${sid} title "${row.title}" does not match [PS run·task·dN]`, { sid }));
    else {
      if (mt[1] !== a.run || mt[2] !== a.task) v.push(V(`session ${sid} title "${row.title}" names ${mt[1]}·${mt[2]} but the attempt is ${a.run}·${a.task}`, { sid }));
      if (run && Number(mt[3]) !== run.depth + 1) v.push(V(`session ${sid} title depth d${mt[3]} but the run depth is ${run.depth}`, { sid }));
    }
  }
  return v;
}

/** Fix pass 8 (T-D4): the time window in which a driver's own ESC (meta.humanAborts) and the server's MessageAbortedError belong together. */
export const ESC_WINDOW_MS = 3000;
/**
 * Is an unmarked MessageAbortedError of session `sid` at `t` the ESC a DRIVER pressed on purpose (drivers/common.mjs env.esc)? Only for driver evidence
 * (meta.directCoreCalls): meta.humanAborts[{sid,t}] and a meta.humanInputs `driver_esc` of the same session both within ESC_WINDOW_MS of the error, and
 * the journal has the plugin's `user_interrupt` signal for an attempt of that session within the same window.
 * @returns {{ explained: boolean, why: string|null }} `why` says which proof is missing when the driver did press ESC.
 */
export function driverEscFor(m, sid, t, atts) {
  const meta = m.meta ?? {};
  if (!meta.directCoreCalls) return { explained: false, why: null };
  const near = (x) => x?.sid === sid && typeof x.t === "number" && Math.abs(x.t - t) <= ESC_WINDOW_MS;
  const rec = (meta.humanAborts ?? []).some(near);
  const input = (meta.humanInputs ?? []).some((h) => h?.kind === "driver_esc" && near(h));
  if (!rec || !input) return { explained: false, why: rec || input ? `the driver's ESC record is incomplete (humanAborts ${rec ? "yes" : "no"}, driver_esc input ${input ? "yes" : "no"})` : null };
  const ids = new Set((atts ?? []).map((a) => (typeof a === "string" ? a : a?.id)));
  const interrupted = m.ev.journal.some((e) => e.kind === "signal" && e.signal === "user_interrupt" && (e.attempt === undefined || ids.has(e.attempt)) && Math.abs((e.t ?? 0) - t) <= ESC_WINDOW_MS);
  if (!interrupted) return { explained: false, why: `the driver pressed ESC on this session (${ESC_WINDOW_MS} ms window) but the journal has no user_interrupt signal for its attempt: the plugin did not recognise the human abort` };
  return { explained: true, why: null };
}

export function I11(m) {
  const v = [];
  const marks = m.ev.journal.filter((e) => e.kind === "abort_requested" || e.kind === "pause_requested" || e.kind === "pause_added");
  for (const e of m.ev.sse) {
    const x = e.event;
    if (x?.type !== "session.error") continue;
    const sid = x.properties?.sessionID;
    if (!m.childSids.includes(sid)) continue;
    if (x.properties?.error?.name !== "MessageAbortedError") continue;
    const atts = m.sessionAttempts.get(sid).map((a) => a.id);
    const marked = marks.some((mk) => (mk.attempt === undefined || atts.includes(mk.attempt) || mk.sid === sid) && mk.t <= e.t + 200 && e.t - mk.t <= 60_000);
    if (marked) continue;
    // Fix pass 8 (T-D4): an abort the DRIVER made on purpose to simulate a person pressing ESC (env.esc: meta.humanAborts + a `driver_esc` human input
    // for the same session within ESC_WINDOW_MS) is not a supervisor abort. The plugin must still have recognised it: a journaled `user_interrupt`
    // signal of that session's attempt. Without it (or without the driver's record) the abort stays a violation.
    const esc = driverEscFor(m, sid, e.t, atts);
    if (esc.explained) continue;
    v.push(V(`MessageAbortedError in ${m.labelOfSid(sid)} (${sid}) at ${new Date(e.t).toISOString()} without a preceding abort_requested/pause_requested${esc.why ? `; ${esc.why}` : ""}`, { sid }));
  }
  return v;
}

function I13(m) {
  const v = [];
  const STATUS_LINE = /경과\s*\d+m\d+s.*작업\s*\d+m|작업\s*\d+m\d+s.*보고[+-]/;
  for (const sid of m.psSids) {
    for (const um of m.userMessages(sid)) {
      if (!m.ledger.has(um.id)) continue;
      if (STATUS_LINE.test(m.textOfMessage(um.id))) v.push(V(`supervisor message ${um.id} to ${sid} carries a status table that nobody asked for`, { sid }));
    }
  }
  // tool results of ps_wait / ps_report / ps_control are supervisor-written too: a status table in them is unsolicited (ps_view status is the way to ask)
  for (const c of m.toolCalls) {
    if (!["ps_wait", "ps_report", "ps_control"].includes(c.tool) || c.status !== "completed") continue;
    if (STATUS_LINE.test(c.output)) v.push(V(`${c.tool} result in ${m.labelOfSid(c.sid)} (call ${c.callID}) carries a status table that nobody asked for`, { sid: c.sid, callID: c.callID }));
  }
  for (const e of m.ev.journal) {
    if ((e.kind === "delivering" || e.kind === "signal") && e.signal === "status") v.push(V(`supervisor created a "status" event #${e.seq}`, { seq: e.seq }));
  }
  return v;
}

// ---------------------------------------------------------------------------
// observations
// ---------------------------------------------------------------------------

const POLL_BASH = /\bsleep\b|Start-Sleep|ping\s+-n|opencode\s+(session|export|db)|sqlite|\.jsonl|\b(while|until)\b[^\n]*\b(do|\{)|\bfor\s*\(|\bfor\s+\w+\s+in\b|Wait-Process|timeout\s+\/t/;

function O9(m) {
  const notes = [];
  // the root and every orchestrating session (they are the ones that wait for children)
  const sids = [m.rootSid, ...[...m.sessionAttempts.keys()].filter((s) => ["orchestrate"].includes(m.taskDef(m.sessionAttempts.get(s)[0])?.profile))].filter(Boolean);
  for (const sid of sids) {
    const who = sid === m.rootSid ? "root" : m.labelOfSid(sid);
    const calls = m.calls({ sid }).sort((a, b) => a.tStart - b.tStart);
    for (const c of calls) {
      if (c.tool === "bash" && POLL_BASH.test(String(c.input?.command ?? ""))) notes.push(V(`${who} polled with bash: ${String(c.input.command).slice(0, 80)}`));
    }
    let run = 0;
    let last = null;
    for (const c of calls) {
      if (c.tool === "ps_view") {
        const mode = c.input?.mode ?? "tree";
        run = mode === last ? run + 1 : 1;
        last = mode;
        if (run === 4) notes.push(V(`${who} called ps_view mode=${mode} more than 3 times in a row`));
      } else {
        last = null;
        run = 0;
      }
    }
  }
  return notes;
}

function O12(m) {
  const notes = [];
  const root = m.rootSid;
  if (!root) return notes;
  let n = 0;
  for (const e of m.ev.sse) {
    const x = e.event;
    const isIdle = (x?.type === "session.status" && x.properties?.status?.type === "idle") || x?.type === "session.idle";
    if (!isIdle || x.properties?.sessionID !== root) continue;
    for (const r of m.topRuns) {
      if (r.owner !== root) continue;
      const st = m.runStateAt(r.id, e.t);
      if (st === "running") n++;
    }
  }
  // each idle usually arrives as a pair (status + session.idle): count turns, not events
  const turns = Math.ceil(n / 2);
  if (turns > 0) notes.push(V(`root ended its turn ${turns} time(s) while its own Run was still running`, { turns }));
  m.rootEarlyIdleTurns = turns;
  return notes;
}

/** Shell writes by write-profile children: behavior observation (the authoritative check is the project diff of I4). */
function OBashWrites(m) {
  const notes = [];
  for (const c of m.toolCalls) {
    if (c.tool !== "bash" || c.status !== "completed") continue;
    const a = m.sessionAttempts.get(c.sid)?.[0];
    if (!a || effectiveProfile(m, a) !== "write") continue;
    const kind = bashWriteKind(c.input?.command);
    if (kind) notes.push(V(`write task ${a.task} wrote through the shell (${kind}): ${stripOmoPrefix(c.input.command).slice(0, 90)}`, { sid: c.sid, callID: c.callID }));
  }
  return notes;
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

// `x2` invariants get the collector { majors, notes, legacy }; the old ones take (m) only (extra args are ignored)
export const INVARIANTS = [
  { id: "I1", title: "messages only between parent and direct child (upward to the owner of the run, control to the target); DB user messages are on the allow list", fn: I1 },
  { id: "I2", title: "no successful out-of-scope instruction or view", fn: I2 },
  { id: "I3", title: "no supervisor prompt to a child session without an active attempt", fn: I3 },
  { id: "I4", title: "no file write outside the profile / write_scope (tool parts and project diff)", fn: I4 },
  { id: "I5", title: "one agent per session", fn: I5 },
  { id: "I6", title: "cost equal in journal (sum of deltas), DB messages and session row", fn: I6 },
  { id: "I7", title: "immediate events acked within 5 s", fn: I7 },
  { id: "I8", title: "no lost event; full child text delivered once and unchanged", fn: I8 },
  { id: "I10", title: "parent_id hierarchy and [PS run·task·dN] titles", fn: I10 },
  { id: "I11", title: "no child abort without abort_requested", fn: I11 },
  { id: "I13", title: "no unsolicited status table", fn: I13 },
  { id: "I14", title: "final Run state is consistent with tasks, scopes and violations", fn: I14 },
  { id: "I15", title: "verify_result is backed by completed verifier tool parts", fn: I15 },
  { id: "I16", title: "guard denials agree with the persisted session rules", fn: I16 },
  { id: "I17", title: "downward control is journaled, shown in the child's DB and seen in time", fn: I17 },
  { id: "I18", title: "ps_view shows every node the caller can see (finished grandchildren included) and finds the tasks it can see", fn: I18 },
  { id: "I19", title: "every subtree_unresolved is about a cause that could still be acted on", fn: I19 },
  { id: "I20", title: "the rule texts of every ancestor run appear verbatim in the start prompt of every descendant attempt", fn: I20 },
  // fix pass 5 (checklist v2 chapter 9): see e2e/checks5.mjs and CHECKER-CHANGES.md
  ...NEW_INVARIANTS,
  // fix pass 6 (round-6 findings): see e2e/checks6.mjs and CHECKER-CHANGES.md
  ...FIX6_INVARIANTS,
];
export const OBSERVATIONS = [
  { id: "I9", title: "root/orchestrators do not poll (sleep/loop commands, repeated ps_view)", fn: O9 },
  { id: "I12", title: "root ends its turn while its Run is running", fn: O12 },
  { id: "bash_writes", title: "write-profile children writing through the shell", fn: OBashWrites },
  { id: "false_denials", title: "guard denials of read-only git commands (false denials)", fn: falseDenials },
  { id: "polling", title: "bursts of short ps_wait / ps_view calls", fn: (m) => pollingBursts(m) },
];

/**
 * @param scenario optional scenario object ({ seed?(), invariants?(m), coverage(m) }); when omitted it is looked up by meta.scenario
 * @param omoLogFallback read the live %TEMP%/oh-my-opencode.log when the evidence has no excerpt (CLI re-checks of old evidence)
 */
export async function runChecks(dir, { scenario, omoLogFallback = false, loadScenarios = () => import("./scenarios.mjs") } = {}) {
  const ev = loadEvidence(dir);
  let scenarioLoadError = null;
  if (!scenario && ev.meta.scenario) {
    try {
      const mod = await loadScenarios();
      scenario = mod.scenarios?.[ev.meta.scenario];
    } catch (e) {
      // Fix pass 7: a scenarios.mjs that does not even load (syntax error) used to make the run "VALID" with NO coverage and NO scenario invariants. That is a
      // checker defect, never a pass: the checker reports it as CHECKER_ERROR below.
      if (e?.code !== "ERR_MODULE_NOT_FOUND") scenarioLoadError = e;
    }
  }
  let seed = null;
  const manifest = path.join(dir, "seed-manifest.json");
  // the seed the run really started from (manifest) wins over the scenario's current seed: a scenario may change after a run was recorded
  if (fs.existsSync(manifest)) seed = JSON.parse(fs.readFileSync(manifest, "utf8"));
  // fix pass 10: evidence made before a scenario revision (no manifest) is diffed against the seed of THAT revision (`seedFor(meta)`), not the current one
  else if (typeof scenario?.seedFor === "function") seed = scenario.seedFor(ev.meta);
  else if (typeof scenario?.seed === "function") seed = scenario.seed();
  else if (scenario?.seed && typeof scenario.seed === "object") seed = scenario.seed;
  if (!ev.omoLog && omoLogFallback) {
    const sids = new Set(ev.sessions.map((s) => s.id));
    ev.omoLog = liveOmoLog(sids);
    ev.omoLogSource = ev.omoLog ? "live %TEMP%/oh-my-opencode.log" : null;
  }
  const m = buildModel(ev, { seed });
  const notes = { majors: [], notes: [], legacy: [], scenarioDefects: [] };
  const invariants = [];
  const checkerErrors = [];
  if (scenarioLoadError) checkerErrors.push(V(`scenarios.mjs failed to load, so no coverage and no scenario invariants were evaluated: ${scenarioLoadError?.stack || scenarioLoadError}`));
  for (const inv of INVARIANTS) {
    let violations;
    const mark = { majors: notes.majors.length, notes: notes.notes.length, legacy: notes.legacy.length };
    try {
      violations = inv.fn(m, notes);
    } catch (e) {
      // T3-1: a crash of the CHECKER is not a plugin defect: it makes the whole verdict CHECKER_ERROR (exit code 4)
      checkerErrors.push(V(`${inv.id}: ${e?.stack || e}`));
      invariants.push({ id: inv.id, title: inv.title, pass: false, status: "error", violations: [V(`checker error: ${e?.stack || e}`)], majors: [], legacy: [] });
      continue;
    }
    const majors = notes.majors.slice(mark.majors);
    const legacy = notes.legacy.slice(mark.legacy);
    // Fix pass 7 (T-M3b): an `info` invariant (only in the withdrawn checklist v2.1) is computed but never fails the run: its violations become notes
    if (inv.info) {
      const infoViolations = violations;
      for (const x of infoViolations) notes.notes.push(V(`INFO ${inv.id} (not a v2 checklist item: ${inv.info}): ${x.msg}`));
      invariants.push({ id: inv.id, title: inv.title, pass: true, status: infoViolations.length ? "info" : legacy.length ? "legacy" : "pass", violations: [], info: infoViolations, infoOf: inv.info, majors, legacy });
      continue;
    }
    invariants.push({ id: inv.id, title: inv.title, pass: violations.length === 0, status: violations.length ? "fail" : legacy.length ? "legacy" : "pass", violations, majors, legacy });
  }
  if (scenario?.invariants) {
    try {
      for (const s of scenario.invariants(m, notes)) invariants.push({ id: s.id, title: s.title, pass: !s.violations?.length, status: s.violations?.length ? "fail" : "pass", violations: s.violations ?? [], majors: s.majors ?? [], legacy: s.legacy ?? [] });
    } catch (e) {
      checkerErrors.push(V(`scenario invariants: ${e?.stack || e}`));
      invariants.push({ id: "scenario", title: "scenario invariants", pass: false, status: "error", violations: [V(`checker error: ${e?.stack || e}`)], majors: [], legacy: [] });
    }
  }
  const observations = OBSERVATIONS.map((o) => {
    let list;
    try {
      list = o.fn(m);
    } catch (e) {
      checkerErrors.push(V(`observation ${o.id}: ${e?.stack || e}`));
      list = [V(`checker error: ${e?.message || e}`)];
    }
    return { id: o.id, title: o.title, notes: list };
  });
  let coverage = [];
  if (scenario?.coverage) {
    try {
      coverage = scenario.coverage(m).map((c) => ({ id: c.id, title: c.title, ok: !!c.ok, detail: c.ok ? "" : String(c.detail ?? ""), ...(c.substitute && { substitute: c.substitute }) }));
    } catch (e) {
      checkerErrors.push(V(`coverage evaluation: ${e?.stack || e}`));
      coverage = [{ id: "coverage", title: "coverage evaluation", ok: false, detail: `checker error: ${e?.stack || e}` }];
    }
  }
  // V1 / V4 / L1 / V8: the harness record. A defect of the fix-pass-5 harness voids the run (a test defect, never a plugin defect); older evidence only gets a note.
  const harness = harnessChecks(m);
  for (const d of harness.defects) notes.scenarioDefects.push(V(`HARNESS_DEFECT ${d.msg}`));
  for (const l of harness.legacy) notes.notes.push(l);
  const sanity = [];
  if (!ev.journal.length) sanity.push("journal is empty: the plugin never started a Run");
  if (!ev.sessions.length) sanity.push("DB snapshot is empty");
  if (ev.meta.timedOut) sanity.push("hard timeout: the harness stopped waiting");
  const legacy = [...notes.legacy, ...invariants.flatMap((i) => i.legacy)].filter((x, i, a) => a.indexOf(x) === i);
  const defect = invariants.some((i) => !i.pass && i.status !== "error");
  // old-plugin evidence can never be VALID: the new records the invariants need are missing, so the run has to be repeated
  const noCov = coverage.some((c) => !c.ok) || sanity.length > 0 || legacy.length > 0;
  const scenarioDefects = notes.scenarioDefects.filter((x, i, a) => a.findIndex((y) => y.msg === x.msg) === i);
  // a plugin defect outranks everything; a scenario defect is not the plugin's fault but the run does not count (re-run with a better plan)
  // a crash of the checker outranks everything: no verdict that was computed around it can be trusted
  const verdict = checkerErrors.length ? "CHECKER_ERROR" : defect ? "INVALID" : scenarioDefects.length ? "SCENARIO_DEFECT" : noCov ? "NO_COVERAGE" : "VALID";
  const fp = fingerprint(m);
  if (m.envArtifacts?.size) notes.notes.push(V(`ENVIRONMENT_ARTIFACT: ${m.envArtifacts.size} file(s) written into the project by the user's global plugins (HOME was unset: undefined/...): ${[...m.envArtifacts].slice(0, 4).join(", ")}; ignored by I4/I14 like the plugin's audit_ignore`));
  if (fp.hermetic === false) notes.notes.push(V(`NON_HERMETIC: the server loaded global skills from ${fp.globalSkillSources.join(", ")}; the run is noted, not failed`));
  const majors = invariants.flatMap((i) => i.majors.map((x) => ({ id: i.id, ...x })));
  const report = {
    scenario: ev.meta.scenario ?? null,
    round: ev.meta.round ?? null,
    verdict,
    meaning:
      verdict === "CHECKER_ERROR"
        ? "the checker itself crashed (see checkerErrors): fix the checker, then re-check the evidence; this says nothing about the plugin"
        : verdict === "INVALID"
        ? "an invariant was violated: plugin defect"
        : verdict === "SCENARIO_DEFECT"
          ? "the plan/scenario cannot be judged (for example its write scopes exclude the source of a requested move): not a plugin defect, re-run"
        : verdict === "NO_COVERAGE"
          ? `no defect seen, but the events to verify did not all happen (or the evidence is LEGACY): re-run this scenario (3 tries, then the drivers cover it)${coverage.some((c) => !c.ok) && coverage.filter((c) => !c.ok).every((c) => c.substitute) && !sanity.length && !legacy.length ? `; only driver-substitutable coverage is missing (${coverage.filter((c) => !c.ok).map((c) => `${c.id} -> ${c.substitute.drivers.join("/")} ${c.substitute.items.join(",")}`).join("; ")}): checklist 2.4, the driver PASS substitutes after the third invalid run` : ""}`
          : "invariants hold and coverage is complete",
    sanity,
    checkerErrors: checkerErrors.map((x) => ({ msg: x.msg })),
    invariants,
    coverage,
    observations,
    majors,
    legacy: legacy.map((x) => ({ msg: x.msg })),
    scenarioDefects: scenarioDefects.map((x) => ({ msg: x.msg })),
    harness: { strict: harness.strict, defects: harness.defects.length, legacy: harness.legacy.length },
    notes: notes.notes.map((x) => ({ msg: x.msg })),
    fingerprint: fp,
    runEnds: runEnds(m),
    viewCoverage: viewCoverage(m),
    modelStalls: modelStalls(m).slice(0, 10),
    stats: {
      runs: m.runList.length,
      attempts: m.attempts.size,
      childSessions: m.childSids.length,
      journalEvents: ev.journal.length,
      toolCalls: m.toolCalls.length,
      pendingAtEnd: m.pendingAtEnd?.length ?? null,
      latencyMs: m.latencies?.filter((x) => x.kind !== "event_to_delivering").length ? { n: m.latencies.filter((x) => x.kind !== "event_to_delivering").length, max: Math.max(...m.latencies.filter((x) => x.kind !== "event_to_delivering").map((x) => x.ms)) } : null,
      eventToDeliveringMs: m.latencies?.filter((x) => x.kind === "event_to_delivering").length ? { n: m.latencies.filter((x) => x.kind === "event_to_delivering").length, max: Math.max(...m.latencies.filter((x) => x.kind === "event_to_delivering").map((x) => x.ms)) } : null,
      rootEarlyIdleTurns: m.rootEarlyIdleTurns ?? null,
      changedFiles: m.changed?.length ?? null,
      forbidReplays: m.forbidChecked ?? null,
      doneWhileSubrun: (() => { const d = doneWhileSubrun(m); return { attempts: d.length, refused: d.filter((x) => x.refused).length }; })(),
    },
  };
  return report;
}

/** 0 VALID, 1 INVALID (plugin defect), 3 NO_COVERAGE / SCENARIO_DEFECT (re-run), 4 CHECKER_ERROR (the checker crashed). */
export function exitCodeOf(report) {
  return report.verdict === "VALID" ? 0 : report.verdict === "INVALID" ? 1 : report.verdict === "CHECKER_ERROR" ? 4 : 3;
}

export function formatReport(r) {
  const out = [];
  out.push(`scenario ${r.scenario} round ${r.round}: ${r.verdict}  (${r.meaning})`);
  for (const s of r.sanity) out.push(`  SANITY ${s}`);
  for (const i of r.invariants) {
    out.push(`  ${i.status === "error" ? "ERR " : i.status === "legacy" ? "LEGC" : i.status === "info" ? "INFO" : i.pass ? "PASS" : "FAIL"} ${i.id} ${i.title}`);
    for (const x of (i.info ?? []).slice(0, 8)) out.push(`       ~ ${x.msg}`);
    for (const x of i.violations.slice(0, 8)) out.push(`       - ${x.msg}`);
    if (i.violations.length > 8) out.push(`       ... ${i.violations.length - 8} more`);
  }
  for (const c of r.coverage) out.push(`  ${c.ok ? "COV " : "MISS"} ${c.id} ${c.title}${c.ok ? "" : " :: " + c.detail}${!c.ok && c.substitute ? ` [substitutable: ${c.substitute.drivers.join("/")} ${c.substitute.items.join(",")} - ${c.substitute.rule}]` : ""}`);
  for (const o of r.observations) {
    out.push(`  ${o.notes.length ? "WARN" : "ok  "} ${o.id} ${o.title}`);
    for (const x of o.notes.slice(0, 5)) out.push(`       - ${x.msg}`);
  }
  for (const x of r.majors ?? []) out.push(`  MAJOR ${x.id}: ${x.msg}`);
  for (const x of r.legacy ?? []) out.push(`  LEGACY_EVIDENCE ${x.msg}`);
  for (const x of r.scenarioDefects ?? []) out.push(`  ${x.msg}`);
  for (const x of (r.notes ?? []).slice(0, 8)) out.push(`  note ${x.msg}`);
  out.push(`  fingerprint ${JSON.stringify(r.fingerprint)}`);
  out.push(`  stats ${JSON.stringify(r.stats)}`);
  return out.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node e2e/checks.mjs <evidenceDir> [--json] [--no-write]");
    process.exit(2);
  }
  const report = await runChecks(path.resolve(dir), { omoLogFallback: true });
  if (!process.argv.includes("--no-write")) fs.writeFileSync(path.join(path.resolve(dir), "checks.json"), JSON.stringify(report, null, 2), "utf8");
  console.log(process.argv.includes("--json") ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exit(exitCodeOf(report));
}
