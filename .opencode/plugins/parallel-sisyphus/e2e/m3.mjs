// M3 (pause/resume) checks, fix pass 2 (C2-1). Pure functions on the checker model of e2e/checks.mjs.
//
//   clockViolations   no nag / stall / timeout / idle reminder / orchestrator silence for an attempt unless its UNPAUSED silence
//                     (wall time minus the pause intervals from pause_added / pause_removed) reaches the configured threshold
//   quietViolations   a paused session does nothing between pause_complete (or abort + 1.5 s) and the resume: no assistant message,
//                     tool start, tool completion/update, user message (nags and reminders included), permission request, and no queued
//                     task of the paused subtree starts
//   endViolations     a paused attempt does not END (error / abort / interrupt / no report ...) during or because of the pause; a normal `ps_report done`
//                     after the resume and after own assistant steps is the work's normal end (fix pass 7)
//   pauseCoverage     a tool part was running when the abort came; a queued task was held during the pause and started after the resume
//   statusChecks      the `ps_view status` readings taken during the pause list every paused and every not-yet-started node, and their
//                     numbers fit the journal
//
// The thresholds are the design defaults (5.24) unless the scenario's `meta.limits` overrides them. Nothing here imports the plugin.

const DEF = {
  report_every: 300_000,
  stall_after: 300_000,
  idle_grace: 10_000,
  report_grace: 120_000,
  default_timeout: 1_800_000,
  orchestrator_max_silence: 1_200_000,
  tool_running_max: { read: 600_000, write: 1_200_000, verify: 1_200_000, orchestrate: 900_000 },
};
const limit = (m, name) => (m.meta?.limits?.[name] ?? DEF[name]);
const toolLimit = (m, profile) => ({ ...DEF.tool_running_max, ...(m.meta?.limits?.tool_running_max ?? {}) })[profile] ?? DEF.stall_after;

const V = (msg) => ({ msg });
const TERMINAL_RUN = new Set(["done", "done_unverified", "failed", "cancelled"]);
const TERMINAL_HOW = /^(reported_done|reported_failed|done|failed|aborted|errored|interrupted|ended_without_report)$/;

/** Map "run:task" -> [{ from, to }]: the intervals in which the task had at least one pause entry. */
export function pauseSpans(m) {
  const spans = new Map();
  const holders = new Map();
  for (const e of m.ev.journal) {
    if (e.kind !== "pause_added" && e.kind !== "pause_removed") continue;
    const key = `${e.run}:${e.task}`;
    if (!holders.has(key)) holders.set(key, new Set());
    const set = holders.get(key);
    if (!spans.has(key)) spans.set(key, []);
    const list = spans.get(key);
    if (e.kind === "pause_added") {
      if (!set.size) list.push({ from: e.t, to: null });
      set.add(e.controller);
    } else {
      set.delete(e.controller);
      if (!set.size && list.length && list.at(-1).to === null) list.at(-1).to = e.t;
    }
  }
  return spans;
}

const spansOf = (m, a) => (m.pauseSpansCache ??= pauseSpans(m)).get(`${a.run}:${a.task}`) ?? [];
const overlap = (spans, from, to) => spans.reduce((sum, s) => sum + Math.max(0, Math.min(to, s.to ?? to) - Math.max(from, s.from)), 0);
/** wall time between `from` and `to` minus the time the attempt's task was paused in between */
export const unpausedMs = (m, a, from, to) => Math.max(0, to - from - overlap(spansOf(m, a), from, to));
const spanAt = (m, run, task, t) => ((m.pauseSpansCache ??= pauseSpans(m)).get(`${run}:${task}`) ?? []).find((s) => s.from <= t && (s.to === null || t < s.to)) ?? null;
const pausedAt = (m, run, task, t) => spanAt(m, run, task, t) !== null;

function subtreeRunIds(m, sid, t) {
  const roots = m.runList.filter((r) => (r.owners ?? []).some((o) => o.sid === sid));
  const ids = new Set(roots.map((r) => r.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const r of m.runList) if (r.parentRun && ids.has(r.parentRun) && !ids.has(r.id)) { ids.add(r.id); grew = true; }
  }
  return t === undefined ? ids : new Set([...ids].filter((id) => !TERMINAL_RUN.has(m.runStateAt(id, t))));
}

/** The latest event (<= t) anywhere below the runs owned by `a`'s session: signals, reports and ends of their tasks. */
function lastEventBelow(m, a, t) {
  if (!a.sid) return 0;
  const runs = subtreeRunIds(m, a.sid, t);
  let last = 0;
  for (const e of m.ev.journal) {
    if (e.t > t || !runs.has(e.run)) continue;
    if (e.kind === "signal" || e.kind === "attempt.report" || e.kind === "attempt.ended") last = Math.max(last, e.t);
  }
  return last;
}

const mine = (m, a, kinds, t) => m.ev.journal.filter((e) => (e.attempt ?? e.att) === a.id && kinds.includes(e.kind) && e.t <= t);

/** Clock invariant (a). Only attempts that were paused before the event are judged. */
export function clockViolations(m) {
  const v = [];
  const pausedBefore = (a, t) => spansOf(m, a).some((s) => s.from < t);
  const judge = (e, a, label, ref, thr, tol = 1500) => {
    if (!a || !pausedBefore(a, e.t)) return;
    const quiet = unpausedMs(m, a, ref, e.t);
    if (quiet < thr - tol) v.push(V(`${label} for ${a.task} (${a.id}) at +${e.t - a.startedT} ms: unpaused silence was only ${quiet} ms (${e.t - ref} ms wall, ${e.t - ref - quiet} ms paused), the threshold is ${thr} ms`));
  };
  for (const e of m.ev.journal) {
    const a = m.attempts.get(e.attempt ?? e.att);
    if (!a) continue;
    const def = m.taskDef(a);
    if (e.kind === "attempt.nagged") {
      const reports = mine(m, a, ["attempt.report"], e.t).map((x) => x.t);
      const earlierNags = mine(m, a, ["attempt.nagged"], e.t - 1).map((x) => x.t);
      const ref = Math.max(reports.length ? Math.max(...reports) : a.startedT, lastEventBelow(m, a, e.t), earlierNags.length ? Math.max(...earlierNags) : 0);
      judge(e, a, "report nag", ref, limit(m, "report_every"));
    } else if (e.kind === "signal" && e.signal === "stalled") {
      const note = String(e.note ?? "");
      if (/waiting for sub-runs/.test(note)) {
        const reports = mine(m, a, ["attempt.report"], e.t).map((x) => x.t);
        judge(e, a, "orchestrator_max_silence stall", Math.max(a.startedT, reports.length ? Math.max(...reports) : 0, lastEventBelow(m, a, e.t)), limit(m, "orchestrator_max_silence"));
      } else if (/tool running/.test(note)) {
        const tools = mine(m, a, ["attempt.tool"], e.t).filter((x) => x.running);
        const profile = m.runs.get(a.run)?.plan?.constraints?.read_only ? "read" : def?.profile ?? "read";
        judge(e, a, "tool_running_max stall", tools.length ? Math.max(...tools.map((x) => x.t)) : a.startedT, toolLimit(m, profile), 3000);
      } else {
        const acts = mine(m, a, ["attempt.activity", "attempt.activity_summary", "attempt.tool", "attempt.session", "attempt.report", "attempt.awaiting", "attempt.permission_replied"], e.t).map((x) => x.t);
        judge(e, a, "stall_after stall", acts.length ? Math.max(...acts) : a.startedT, limit(m, "stall_after"), 3000);
      }
    } else if (e.kind === "signal" && e.signal === "timeout") {
      judge(e, a, "timeout", a.startedT, def?.timeout_s ? def.timeout_s * 1000 : limit(m, "default_timeout"), 3000);
    } else if (e.kind === "attempt.reminded") {
      const idleSince = idleSinceOf(m, a, e.t);
      if (idleSince !== null) judge(e, a, "idle reminder", idleSince, limit(m, "idle_grace"));
    } else if (e.kind === "signal" && e.signal === "ended_without_report") {
      const idleSince = idleSinceOf(m, a, e.t);
      const reminded = mine(m, a, ["attempt.reminded"], e.t).map((x) => x.t);
      const refs = [idleSince, reminded.length ? Math.max(...reminded) : null].filter((x) => x !== null);
      // either clock may end the attempt: the one that ran longest in unpaused time is the reason
      if (refs.length && pausedBefore(a, e.t)) {
        const best = Math.max(...refs.map((r) => unpausedMs(m, a, r, e.t)));
        if (best < limit(m, "report_grace") - 3000) v.push(V(`ended_without_report for ${a.task} (${a.id}): unpaused idle/silence was only ${best} ms, report_grace is ${limit(m, "report_grace")} ms`));
      }
    }
  }
  return v;
}

/** First idle event after the last sign that clears an idle judgment (tool, resumed activity, report, retry). */
function idleSinceOf(m, a, t) {
  const clears = mine(m, a, ["attempt.tool", "attempt.activity", "attempt.judgment_cancelled", "attempt.retried", "attempt.report"], t).filter((x) => x.kind !== "attempt.activity" || x.resumed).map((x) => x.t);
  const cleared = clears.length ? Math.max(...clears) : -Infinity;
  const idles = mine(m, a, ["attempt.idle"], t).filter((x) => x.t >= cleared).map((x) => x.t);
  return idles.length ? Math.min(...idles) : null;
}

/** (b) Nothing happens in a paused session between its quiet start and the resume. */
export function quietViolations(m, wins) {
  const v = [];
  for (const w of wins) {
    const sid = w.att.sid;
    if (!sid) continue;
    const name = m.labelOfSid(sid);
    const inside = (t) => t > w.start && t < w.end;
    for (const am of m.assistantMessages(sid)) if (inside(am.tCreated)) v.push(V(`new assistant message ${am.id} in ${name} during the pause`));
    for (const c of m.calls({ sid })) {
      if (inside(c.tStart)) v.push(V(`tool ${c.tool} started in ${name} during the pause`));
      else if (c.tEnd !== null && inside(c.tEnd) && c.tStart <= w.start) v.push(V(`tool ${c.tool} (call ${c.callID ?? "?"}) in ${name} completed or changed at +${c.tEnd - w.start} ms into the pause: the paused session still worked`));
    }
    for (const um of m.userMessages(sid)) if (inside(um.tCreated)) v.push(V(`user message ${um.id} reached ${name} during the pause (${m.ledger.has(um.id) ? "a supervisor message: nag, reminder or wake" : "not from the supervisor"}): nothing may be sent to a paused session`));
    for (const e of m.ev.journal) if (e.kind === "attempt.permission" && e.attempt === w.att.id && inside(e.t)) v.push(V(`permission request ${e.requestId ?? "?"} in ${name} during the pause`));
    for (const x of m.ev.sse ?? []) {
      const type = x.event?.type ?? "";
      if (/^permission\.(asked|updated)$/.test(type) && x.event?.properties?.sessionID === sid && inside(x.t)) v.push(V(`server permission request in ${name} during the pause (${type})`));
    }
  }
  // a task of a paused subtree must not get an attempt while it is paused (the queue is held)
  for (const e of m.ev.journal) {
    if (e.kind === "attempt.started" && pausedAt(m, e.run, e.task, e.t)) v.push(V(`task ${e.task} of ${e.run} started attempt ${e.attempt} while it was paused: the queue must be held`));
  }
  return v;
}

/** (c) No paused attempt ends (in any terminal state) during the pause or right after it, unless a parent stopped or cancelled it on purpose. */
export function endViolations(m, wins, grace = 10_000) {
  const v = [];
  for (const w of wins) {
    const a = m.attempts.get(w.att.id);
    if (!a || a.endedT === null) continue;
    if (!(a.endedT > w.mark.t && a.endedT <= (Number.isFinite(w.end) ? w.end + grace : Infinity))) continue;
    const deliberate = m.ev.journal.some((e) => e.kind === "control.queued" && ["stop", "cancel"].includes(e.action) && e.t >= w.mark.t - 200 && e.t <= a.endedT + 200 && (e.att === a.id || e.attempt === a.id || (e.run === a.run && e.task === a.task) || e.via === "cascade"));
    if (deliberate) continue;
    const how = String(a.how ?? "ended");
    if (!TERMINAL_HOW.test(how) && !a.how) continue;
    // Fix pass 7 (T-M3a, checklist K2: "오류·종료로 끝나지 않음"): the child's own accepted `ps_report done`, given AFTER the pause was removed and after the
    // child took its own assistant steps in the resumed session, is the normal end of the work, not an end caused by the pause.
    // (errored / aborted / interrupted / ended_without_report, a done during the pause and a failed report are still flagged.)
    if (/^(reported_done|done)$/.test(how) && Number.isFinite(w.end) && a.endedT >= w.end && (a.sid ?? w.att.sid) && m.assistantMessages(a.sid ?? w.att.sid).some((x) => x.tCreated >= w.end && x.tCreated < a.endedT)) continue;
    v.push(V(`attempt ${a.id} (${a.task}) ended as ${how}${a.reason ? "/" + a.reason : ""} ${a.endedT <= w.end ? "during" : "right after"} the pause`));
  }
  return v;
}

/** A bash command that was running for less than this when the abort came is not a "slow command" (fix pass 6, C9). */
export const SLOW_BASH_MIN_MS = 2000;

/**
 * Coverage (e): the pause hit a running tool, and a held task started only after the resume.
 * Fix pass 6 (C9/C10): `runningDetail` lists the bash parts that had been running at least SLOW_BASH_MIN_MS when the abort came (with their command),
 * `heldDetail` the tasks that waited through a pause span and started after it (with profile and `after`). The scenario decides which of them count.
 */
export function pauseCoverage(m, wins) {
  const out = { running: [], held: [], runningDetail: [], heldDetail: [] };
  for (const w of wins) {
    const abort = m.ev.journal.find((e) => e.kind === "abort_requested" && e.attempt === w.att.id && e.reason === "pause" && e.t >= w.mark.t - 50) ?? w.mark;
    for (const c of m.calls({ sid: w.att.sid })) {
      if (c.tool === "bash" && c.tStart <= abort.t - SLOW_BASH_MIN_MS && (c.tEnd === null || c.tEnd >= abort.t - 100)) {
        out.running.push(`${w.att.task}: bash since +${abort.t - c.tStart} ms`);
        out.runningDetail.push({ task: w.att.task, cmd: String(c.input?.command ?? ""), sinceMs: abort.t - c.tStart, endedAfterAbortMs: c.tEnd === null ? null : c.tEnd - abort.t });
      }
    }
  }
  const spans = m.pauseSpansCache ??= pauseSpans(m);
  for (const [key, list] of spans) {
    const [run, task] = key.split(":");
    for (const s of list) {
      if (s.to === null) continue;
      const attempts = [...m.attempts.values()].filter((a) => a.run === run && a.task === task);
      const startedBefore = attempts.some((a) => a.startedT < s.from);
      const startedAfter = attempts.filter((a) => a.startedT >= s.to).sort((a, b) => a.startedT - b.startedT)[0];
      if (!startedBefore && startedAfter) {
        const def = m.tasksOf(run).get(task);
        out.held.push(`${key}: held ${s.to - s.from} ms, started ${startedAfter.startedT - s.to} ms after the resume`);
        out.heldDetail.push({ key, task, profile: def?.profile ?? null, after: def?.after ?? [], afterProfiles: (def?.after ?? []).map((d) => m.tasksOf(run).get(d)?.profile ?? null), heldMs: s.to - s.from, startedAfterMs: startedAfter.startedT - s.to });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// ps_view status readings (f)
// ---------------------------------------------------------------------------

function parseDuration(text) {
  const x = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(String(text ?? "").trim());
  if (!x || (!x[1] && !x[2] && !x[3])) return null;
  return ((Number(x[1] ?? 0) * 60 + Number(x[2] ?? 0)) * 60 + Number(x[3] ?? 0)) * 1000;
}

/** Nodes of one rendered status: [{ depth, id, parent, state, hhmm, elapsedMs, workMs, line }] */
export function parseStatus(output) {
  const nodes = [];
  for (const raw of String(output ?? "").split(/\r?\n/)) {
    const mm = /^\s*d(\d+)\s+(\S+)\s+(\S+)(.*)$/.exec(raw);
    if (!mm) continue;
    const [id, parent] = mm[2].split("<");
    const rest = mm[4];
    nodes.push({
      depth: Number(mm[1]), id, parent: parent ?? null, state: mm[3],
      hhmm: /시작\s+(\d{2}:\d{2})/.exec(rest)?.[1] ?? null,
      elapsedMs: parseDuration(/경과\s+(\S+)/.exec(rest)?.[1]),
      workMs: parseDuration(/작업\s+(\S+)/.exec(rest)?.[1]),
      line: raw.trim(),
    });
  }
  return nodes;
}

const TASK_OVER = new Set(["reported_done", "reported_failed", "done", "failed", "aborted", "errored", "interrupted", "ended_without_report"]);

/** What a status reading at `t` must show, from the journal: the unfinished tasks of the runs the caller owns and everything below them. */
export function expectedNodes(m, c) {
  const t = c.tEnd ?? c.tStart;
  // T3-3 time basis: only runs and tasks that EXISTED when the reading was taken (m.owns falls back to the first owner for a time before the
  // run was created, so a status call made before the sub-run existed would "hide" it)
  const roots = (c.input?.run_id ? [m.runs.get(c.input.run_id)].filter(Boolean) : m.runList.filter((r) => m.owns(c.sid, r.id, t))).filter((r) => r.t <= t);
  if (!roots.length) return { base: 0, tasks: [] };
  const ids = new Set(roots.map((r) => r.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const r of m.runList) if (r.parentRun && ids.has(r.parentRun) && !ids.has(r.id) && r.t <= t) { ids.add(r.id); grew = true; }
  }
  const base = Math.min(...roots.map((r) => r.depth));
  const tasks = [];
  for (const id of ids) {
    const run = m.runs.get(id);
    for (const def of run.plan?.tasks ?? []) {
      if ((run.taskT?.get(def.id) ?? run.t) > t) continue; // not created yet (for example the auto-added verify task)
      const atts = [...m.attempts.values()].filter((a) => a.run === id && a.task === def.id && a.startedT <= t).sort((x, y) => x.startedT - y.startedT);
      const att = atts.at(-1) ?? null;
      const cancelled = m.ev.journal.some((e) => e.kind === "task.cancelled" && e.run === id && e.task === def.id && e.t <= t);
      const reportedOver = att && att.endedT !== null && att.endedT <= t;
      const finished = cancelled || (!!att && att.endedT !== null && att.endedT <= t); // the plugin folds finished nodes into one summary line
      tasks.push({ run, def, att, finished, depth: run.depth + 1, relDepth: run.depth - base + 1, parent: ownerLabel(m, run, t), paused: pausedAt(m, id, def.id, t) });
    }
  }
  return { base, tasks };
}

const ownerLabel = (m, run, t) => {
  const sid = m.ownerAt(run.id, t);
  const a = sid ? m.sessionAttempts.get(sid)?.[0] : null;
  return a ? a.task : null;
};

/**
 * Judges the status readings of the root inside the pause window. Returns { violations, complete (reading ids), readings }:
 * `complete` are the calls that list every paused and every not-yet-started node of the paused subtree with elapsed and work time.
 */
export function statusChecks(m, wins, calls) {
  const violations = [];
  const majors = [];
  const complete = [];
  const readings = [];
  for (const c of calls) {
    const t = c.tEnd ?? c.tStart;
    const nodes = parseStatus(c.output);
    const exp = expectedNodes(m, c);
    const truncated = /…\(더 있음\)/.test(c.output);
    let missing = [];
    const depthOk = (n, task) => n.depth === task.depth || n.depth === task.relDepth; // absolute depth (root session d0); older evidence printed it relative to the caller
    const seenOf = (task) => nodes.find((n) => n.id === task.def.id && depthOk(n, task) && (n.parent ?? null) === (task.parent ?? null)) ?? nodes.find((n) => n.id === task.def.id && depthOk(n, task));
    for (const task of exp.tasks) {
      const needs = task.paused || (!task.att && !task.finished); // every paused and every not-yet-started node has its own line
      const node = seenOf(task);
      if (needs && !node && !truncated) missing.push(`${task.run.id}/${task.def.id}${task.paused ? " (paused)" : " (not started)"}`);
      if (!node) continue;
      // ids, depths, parents agree with the journal
      if ((node.parent ?? null) !== (task.parent ?? null)) violations.push(V(`status at +${t - m.ev.journal[0].t} ms: ${task.def.id} shows parent ${node.parent ?? "(none)"} but the journal's owner of ${task.run.id} is ${task.parent ?? "(root)"}`));
      if (task.paused && task.att && node.state !== "paused") violations.push(V(`status: ${task.def.id} is paused in the journal but shown as ${node.state}`));
      if (task.paused && !task.att && !/^(waiting|queued)$/.test(node.state)) violations.push(V(`status: ${task.def.id} never started; it must show waiting/queued (대기), not ${node.state}`));
      if (task.att) {
        const end = task.att.endedT !== null && task.att.endedT <= t ? task.att.endedT : t;
        const elapsed = end - task.att.startedT;
        const pausedMs = overlap(spansOf(m, task.att), task.att.startedT, end);
        if (node.elapsedMs !== null && Math.abs(node.elapsedMs - elapsed) > 4000) violations.push(V(`status: ${task.def.id} shows elapsed ${node.elapsedMs} ms but the journal says ${elapsed} ms`));
        if (node.workMs !== null && node.workMs > elapsed - pausedMs + 2500) violations.push(V(`status: ${task.def.id} shows work ${node.workMs} ms; it can be at most elapsed ${elapsed} - paused ${pausedMs} = ${elapsed - pausedMs} ms`));
        readings.push({ key: `${task.run.id}:${task.def.id}`, att: task.att.id, t, workMs: node.workMs, elapsedMs: node.elapsedMs, paused: task.paused, span: spanAt(m, task.run.id, task.def.id, t) });
      }
    }
    if (!missing.length && nodes.length && wins.every((w) => nodes.some((n) => n.id === w.att.task && n.elapsedMs !== null && n.workMs !== null))) complete.push(c);
    if (missing.length) violations.push(V(`status reading at ${new Date(t).toISOString()} omits: ${missing.slice(0, 6).join(", ")}`));
  }
  // C4-5 (fix pass 4): readings inside the SAME pause window (one span between a pause_added and its matching pause_removed) must show the same work
  // time (a paused node does not work). Readings of different windows (a resume in between) are only held to a monotonic non-decrease of work and
  // elapsed time: round 4 compared two readings 733 s apart across a resume and called the real work done after the resume a growth.
  const byKey = new Map();
  for (const r of readings) (byKey.get(`${r.key}#${r.att}`) ?? byKey.set(`${r.key}#${r.att}`, []).get(`${r.key}#${r.att}`)).push(r);
  for (const [key, list] of byKey) {
    list.sort((a, b) => a.t - b.t);
    const label = key.split("#")[0];
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1];
      const b = list[i];
      if (a.span && b.span && a.span === b.span && a.workMs !== null && b.workMs !== null) {
        if (b.workMs > a.workMs + 1500) violations.push(V(`status: paused ${label} work time grew from ${a.workMs} to ${b.workMs} ms between two readings ${b.t - a.t} ms apart inside the same pause window`));
        else if (b.workMs < a.workMs - 1500) majors.push(V(`status: paused ${label} work time CHANGED from ${a.workMs} to ${b.workMs} ms between two readings ${b.t - a.t} ms apart inside the same pause window (a paused node does not work; it should stay put)`));
        continue;
      }
      if (a.workMs !== null && b.workMs !== null && b.workMs < a.workMs - 1500) violations.push(V(`status: ${label} work time went DOWN from ${a.workMs} to ${b.workMs} ms between two readings ${b.t - a.t} ms apart`));
      if (a.elapsedMs !== null && b.elapsedMs !== null && b.elapsedMs < a.elapsedMs - 1500) violations.push(V(`status: ${label} elapsed time went DOWN from ${a.elapsedMs} to ${b.elapsedMs} ms between two readings ${b.t - a.t} ms apart`));
    }
  }
  return { violations, complete, readings, majors };
}
