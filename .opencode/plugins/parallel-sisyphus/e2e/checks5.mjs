// Fix pass 5 checker additions (checklist v2 chapter 9, owner D). Pure functions over the model of e2e/checks.mjs (buildModel); nothing here reads the
// plugin source. Every check has an id, a mutation it catches and a test in test/e2e-checks5.test.mjs (see CHECKER-CHANGES.md, "Fix pass 5").
//
//   harness   V1 commands recorded, V4 code frozen (SHA256 start/end), L1 snapshot >= 5 s after the last activity, V8 audit_ignore + HOME isolation
//   R7        one return / delivery lists events class by class (immediate > batched > info), seq inside a class; no lower class while an immediate one waits;
//             the event that released a ps_wait is in the first return
//   O2        a ps_view causes no delivery (the parent is not woken by a look)
//   Q11       a successful tool output of a non-root caller names only runs / sessions / tasks of its own subtree
//   K6b       no subtree_unresolved earlier than escalate_after (pause spans excluded) after its cause / the previous level
//   R10       idle parent: woken by a prompt within the watch period + 5 s; busy parent: noReply, never an ordinary prompt
//   K3b       the five more clocks (escalation, ask timeout, note delay, stop cleanup, resend) do not run inside a pause
//   Q1 / Q2   the status lines carry the required fields; work time = elapsed - paused - waiting_parent (+-4 s)
//   R2        a `done` names exactly the missing milestones
//   R12       report nag by noReply only; report_overdue from the 2nd ignored nag on; nag exemptions
//   R11a      resend of an unconfirmed fixed text: new messageID, 30/60/120 s windows, at most ack_max sends
//   Q4        `ps_view comm` shows every hop of the journal (accepted controls and upward signals) and nothing else
import { pauseSpans } from "./m3.mjs";
import { V } from "./checks2.mjs";

export const HARNESS_MIN = 2; // meta.harness of the fix-pass-5 harness (lib.mjs HARNESS_VERSION)
export const SNAPSHOT_MIN_AFTER_MS = 5000;
const CLASS_RANK = { immediate: 0, batched: 1, info: 2 };
const limitOf = (m, name, dflt) => (typeof m.meta?.limits?.[name] === "number" ? m.meta.limits[name] : dflt);
const okOutput = (c) => c.status === "completed" && !/^\s*\[[a-z_]+\]/.test(String(c.output ?? ""));
const isPs = (c) => typeof c.tool === "string" && c.tool.startsWith("ps_");
const hex64 = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// V1 / V4 / L1 / V8: the harness record (T-class: a defect here voids the run, it is no plugin defect)
// ---------------------------------------------------------------------------

/** Names of the files whose hash differs between two hash maps (a missing key or a null hash counts). */
export function hashDiff(a, b) {
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  return keys.filter((k) => (a ?? {})[k] !== (b ?? {})[k] || (a ?? {})[k] == null);
}

/**
 * @returns {{ defects: object[], legacy: object[], strict: boolean }}
 *   defects = test defects of an evidence dir written by the fix-pass-5 harness (meta.harness >= 2): the run is void;
 *   legacy  = LEGACY_EVIDENCE notes for older evidence (nothing to judge, never a defect)
 */
export function harnessChecks(m) {
  const meta = m.meta ?? {};
  const strict = Number(meta.harness) >= HARNESS_MIN;
  const defects = [];
  const legacyIds = new Set();
  const bad = (id, msg) => (strict ? defects.push(V(`${id}: ${msg}`)) : legacyIds.add(id));

  // V1 - the real commands
  const c = meta.commands;
  const arr = (x) => Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === "string");
  if (!c || typeof c !== "object") bad("V1", "meta.commands is missing: the serve / run argument arrays were not recorded");
  else {
    if (!arr(c.serve) || !c.serve.includes("serve")) bad("V1", "meta.commands.serve does not record an `opencode serve` argument array");
    if (!arr(c.run) || !c.run.includes("run") || !c.run.includes("--attach")) bad("V1", "meta.commands.run does not record an `opencode run --attach ...` argument array");
    if ((meta.humanInputs ?? []).some((h) => h?.kind === "follow_up") && !(arr(c.followUp) && c.followUp.includes("--attach"))) bad("V1", "the evidence has a follow-up human input but meta.commands.followUp is missing (the follow-up must go to the same server)");
    const flat = [c.serve, c.run, c.followUp].flat().filter((s) => typeof s === "string");
    const leaked = flat.filter((s) => /^--?(password|pass|pw|auth|authorization|token|secret|api-?key)\b/i.test(s) || /^Basic\s+[A-Za-z0-9+/=]{8,}$/i.test(s) || (process.env.OPENCODE_SERVER_PASSWORD && s.includes(process.env.OPENCODE_SERVER_PASSWORD)));
    if (leaked.length) defects.push(V(`V1: meta.commands contains a credential-like argument (${leaked.map((s) => s.slice(0, 12) + "...").join(", ")}): the password must never be recorded`));
  }

  // V4 - code frozen
  const s = meta.sha256Start;
  const e = meta.sha256End;
  const maps = s && e && typeof s === "object" && typeof e === "object";
  if (!maps || Object.keys(s).length < 8) bad("V4", "meta.sha256Start / meta.sha256End are missing or list fewer than 8 files");
  else {
    const diff = hashDiff(s, e);
    const invalid = Object.entries({ ...s, ...e }).filter(([, h]) => h != null && !hex64.test(String(h))).map(([k]) => k);
    if (meta.codeFrozen !== true) defects.push(V(`V4: meta.codeFrozen is ${JSON.stringify(meta.codeFrozen)}${diff.length ? `; changed or missing files: ${diff.slice(0, 6).join(", ")}` : ""}: the code changed during the run, the evidence is void`));
    else if (diff.length) defects.push(V(`V4: meta.codeFrozen says true but the hashes differ or are missing for: ${diff.slice(0, 6).join(", ")}`));
    if (invalid.length) defects.push(V(`V4: not a SHA256 hex digest: ${invalid.slice(0, 4).join(", ")}`));
    const core = Object.keys(s).filter((k) => /^plugin\/(core|tools|render|plugin-hooks|event-map|inherit|scope|escalation)\.mjs$/.test(k));
    const missing = core.filter((k) => s[k] == null);
    if (core.length < 8) defects.push(V(`V4: the hash set lacks plugin files (found ${core.length} of core, tools, render, plugin-hooks, event-map, inherit, scope, escalation)`));
    if (missing.length) defects.push(V(`V4: no hash for the plugin file(s) ${missing.join(", ")}`));
  }

  // L1 - the snapshot comes late enough
  if (typeof meta.snapshotAfterMs !== "number") bad("L1", "meta.snapshotAfterMs is missing: the distance between the last activity and the DB snapshot was not recorded");
  else if (meta.snapshotAfterMs < SNAPSHOT_MIN_AFTER_MS) defects.push(V(`L1: the DB snapshot was taken ${meta.snapshotAfterMs} ms after the last activity (< ${SNAPSHOT_MIN_AFTER_MS} ms): cost events arrive late (I6)`));
  if (typeof meta.snapshotAt === "number") {
    const lastSse = Math.max(0, ...m.ev.sse.filter((x) => x.event?.type !== "server.heartbeat" && x.event?.type !== "server.connected").map((x) => x.t ?? 0));
    if (lastSse && meta.snapshotAt - lastSse < SNAPSHOT_MIN_AFTER_MS) defects.push(V(`L1: the last server event arrived ${meta.snapshotAt - lastSse} ms before the snapshot (< ${SNAPSHOT_MIN_AFTER_MS} ms): late cost events may be missing from the DB snapshot`));
  }

  // V8 - environment
  const ai = meta.limits?.audit_ignore;
  if (!Array.isArray(ai) || !ai.includes("undefined/**")) bad("V8", `meta.limits.audit_ignore does not contain "undefined/**" (the plugin default is [] since DEC1; the harness injects it with PS_LIMITS_JSON)`);
  if (meta.homeIsolated !== true) bad("V8", "meta.homeIsolated is not true: the server process did not get a scratch HOME");
  // older evidence: ONE note (never a defect, never a cap on the verdict)
  const legacy = legacyIds.size ? [V(`LEGACY_EVIDENCE ${[...legacyIds].join(" ")}: this evidence comes from a harness older than the fix-pass-5 one (meta.harness < ${HARNESS_MIN}); the commands, code hashes, snapshot distance and audit_ignore were not recorded and cannot be judged`)] : [];
  return { defects, legacy, strict };
}

// ---------------------------------------------------------------------------
// R7 ordering
// ---------------------------------------------------------------------------

const clsOf = (m, seq) => {
  const c = m.seqIndex.get(seq)?.cls;
  return c in CLASS_RANK ? c : null;
};
/** [seq, ...] in the order a rendered return lists them: lines that start with `#<seq> ` (a report line or an event line). */
export function seqsInOutput(output) {
  const out = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const x = /^#(\d+)(?:\(\+[^)]*\))?\s/.exec(line);
    if (x) out.push(Number(x[1]));
  }
  return out;
}
/**
 * W9 (5.24.13 "same kind, same about, same text: one event"): a merged group is ONE entry of a delivery, ranked by its first member.
 * The journal lists the flat seqs of every member (`[77,80,78,82]`) and, since fix pass 9, the groups in `merged` (`[[77,80],[78,82]]`).
 * With `merged` the other members of a group are not ranked. Older evidence has no `merged`: a seq whose run, task, signal, text and
 * `about` equal an earlier seq of the same list is that earlier event's duplicate and is not ranked either.
 */
export function rankedSeqs(m, record) {
  const seqs = record.seqs;
  const drop = new Set();
  if (Array.isArray(record.merged)) {
    for (const g of record.merged) if (Array.isArray(g)) for (const s of g.slice(1)) drop.add(s);
  } else {
    const keys = new Set();
    for (const s of seqs) {
      const e = m.seqIndex.get(s);
      if (!e || typeof e.note !== "string" || !e.note) continue; // an event without text carries no proof that it repeats another
      const key = JSON.stringify([e.run, e.task, e.signal, e.note, e.about ?? null]);
      if (keys.has(key)) drop.add(s);
      keys.add(key);
    }
  }
  return seqs.filter((s) => !drop.has(s));
}
function orderViolations(m, seqs, where) {
  const v = [];
  for (let i = 1; i < seqs.length; i++) {
    const [a, b] = [seqs[i - 1], seqs[i]];
    const [ca, cb] = [clsOf(m, a), clsOf(m, b)];
    if (!ca || !cb) continue;
    if (CLASS_RANK[ca] > CLASS_RANK[cb]) v.push(V(`${where}: #${a} (${ca}) is listed before #${b} (${cb}); the order is immediate, then batched, then info`, { seqs: [a, b] }));
    else if (ca === cb && a > b) v.push(V(`${where}: #${a} is listed before #${b} (both ${ca}); inside a class the order is by seq`, { seqs: [a, b] }));
  }
  return v;
}

/** Time the receiver `to` first held seq: the earliest delivering/delivered/consumed record or the completed ps_* call whose output lists `#seq`. */
function firstSeenAt(m, to, seq) {
  let t = Infinity;
  for (const e of m.ev.journal) if ((e.kind === "delivering" || e.kind === "delivered" || e.kind === "consumed") && e.to === to && Array.isArray(e.seqs) && e.seqs.includes(seq)) t = Math.min(t, e.t);
  for (const c of m.toolCalls) if (c.sid === to && isPs(c) && c.status === "completed" && seqsInOutput(c.output).includes(seq)) t = Math.min(t, c.tEnd ?? c.tStart);
  return t;
}

/**
 * The time the return of tool call `c` was built: the latest `delivering path=tool` record for its session that lists one of the #seq of its output
 * and falls inside the call (+200 ms). When the journal has no such record (older plugin, no #seq in the output) the end of the tool part + 50 ms.
 */
export function returnTime(m, c, seqs = seqsInOutput(c.output)) {
  const end = c.tEnd ?? c.tStart;
  const rec = m.ev.journal.filter((d) => d.kind === "delivering" && d.path === "tool" && d.to === c.sid && d.t >= c.tStart - 50 && d.t <= end + 200 && Array.isArray(d.seqs) && d.seqs.some((x) => seqs.includes(x))).at(-1);
  return rec ? rec.t : end + 50;
}

export function R7(m) {
  const v = [];
  // (1) the delivery records of the journal (prompt path and tool path)
  const seenRec = new Set();
  for (const d of m.ev.journal) {
    if (!["delivering", "delivered"].includes(d.kind) || !Array.isArray(d.seqs) || d.seqs.length < 2) continue; // `consumed` is bookkeeping, not a return
    const key = `${d.to}|${d.seqs.join(",")}`;
    if (seenRec.has(key)) continue;
    seenRec.add(key);
    v.push(...orderViolations(m, rankedSeqs(m, d), `${d.kind} to ${m.labelOfSid(d.to)} (t+${d.t - (m.ev.journal[0]?.t ?? d.t)} ms)`));
  }
  // (2) the rendered returns (what the receiver really got) and (3) a lower class must not pass an immediate event that already waited
  const returns = m.toolCalls.filter((c) => isPs(c) && c.status === "completed" && ["ps_wait", "ps_report", "ps_control", "ps_ask"].includes(c.tool));
  for (const c of returns) {
    const seqs = seqsInOutput(c.output);
    if (seqs.length < 1) continue;
    if (seqs.length >= 2) v.push(...orderViolations(m, seqs, `${c.tool} result of ${m.labelOfSid(c.sid)}`));
    const cutoff = Math.min((c.tEnd ?? c.tStart) - 150, returnTime(m, c, seqs) - 1);
    const lowest = Math.max(...seqs.map((s) => CLASS_RANK[clsOf(m, s)] ?? -1));
    if (lowest > 0) {
      const only = c.input?.run_id ? String(c.input.run_id) : null;
      const pending = m.ev.journal.filter((e) => e.kind === "signal" && e.cls === "immediate" && !e.quiet && e.t <= cutoff && !seqs.includes(e.seq) && (!only || e.run === only) && m.ownerAt(e.run, e.t) === c.sid && firstSeenAt(m, c.sid, e.seq) > cutoff);
      for (const p of pending) v.push(V(`${c.tool} result of ${m.labelOfSid(c.sid)} lists ${seqs.map((s) => `#${s}(${clsOf(m, s) ?? "?"})`).join(" ")} while the immediate event #${p.seq} (${p.signal}) was already waiting and is left out: a lower class must not pass an immediate event`, { seq: p.seq }));
    }
  }
  // (4) the event that released a ps_wait is in the first return
  for (const c of returns.filter((x) => x.tool === "ps_wait" && /^reason=event\b/m.test(x.output))) {
    const seqs = seqsInOutput(c.output);
    const only = c.input?.run_id ? String(c.input.run_id) : null;
    // Fix pass 6 (R7 window): the return was BUILT when the plugin journaled `delivering path=tool`; the tool part is stored a little later. An event
    // born between the two cannot be in the return and is no releaser of THIS wait (round 6 M1: #235 was born 282 ms after the delivering record).
    const builtAt = returnTime(m, c, seqs);
    const born = m.ev.journal.filter((e) => e.kind === "signal" && e.cls === "immediate" && !e.quiet && e.t >= c.tStart && e.t <= Math.min((c.tEnd ?? c.tStart) + 50, builtAt) && (!only || e.run === only) && m.ownerAt(e.run, e.t) === c.sid && firstSeenAt(m, c.sid, e.seq) >= c.tStart);
    if (born.length && !born.some((e) => seqs.includes(e.seq))) v.push(V(`ps_wait of ${m.labelOfSid(c.sid)} returned reason=event after the immediate event(s) ${born.map((e) => `#${e.seq}`).join(", ")} but none is in the return (it was carried over); the event that releases the wait is always in the first return`, { seq: born[0].seq }));
  }
  return v;
}

// ---------------------------------------------------------------------------
// O2: a view does not wake the parent
// ---------------------------------------------------------------------------

const VIEW_SIGNALS = new Set(["view", "viewed", "status_viewed", "status_view", "ps_view", "view_requested"]);
export function O2(m) {
  const v = [];
  const views = m.toolCalls.filter((c) => c.tool === "ps_view" && c.status === "completed");
  // (a) a signal whose own record says a view caused it
  for (const e of m.ev.journal) {
    if (e.kind === "signal" && (e.by === "view" || e.source === "ps_view" || e.cause === "ps_view" || VIEW_SIGNALS.has(String(e.signal)))) v.push(V(`signal #${e.seq} (${e.signal}) is caused by a ps_view: a look at the status must not create an event`, { seq: e.seq }));
  }
  // (b) a supervisor-made signal about the viewer's task, born inside the view call, that reached somebody within 5 s
  for (const c of views) {
    const task = m.sessionAttempts.get(c.sid)?.[0]?.task ?? null;
    const t0 = c.tStart - 50;
    const t1 = (c.tEnd ?? c.tStart) + 50;
    for (const e of m.ev.journal) {
      if (e.kind !== "signal" || e.by === "child" || e.quiet || e.t < t0 || e.t > t1) continue;
      if (task && e.task !== task && e.from !== task) continue;
      if (!task && m.sessionAttempts.size) continue; // a top-level viewer: nothing to wake above it
      const delivered = m.ev.journal.some((d) => (d.kind === "delivering" || d.kind === "delivered" || d.kind === "consumed") && Array.isArray(d.seqs) && d.seqs.includes(e.seq) && d.t >= c.tStart && d.t <= (c.tEnd ?? c.tStart) + 5000);
      if (delivered) v.push(V(`a delivery of signal #${e.seq} (${e.signal}) was made within 5 s of the ps_view of ${m.labelOfSid(c.sid)} and the signal was born inside that call: looking must not wake the parent`, { seq: e.seq, sid: c.sid }));
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// Q11: no over-exposure in successful outputs
// ---------------------------------------------------------------------------

/** { runs, sids, tasks } a session may see at time t: the runs it owns or sees through its descendants, their sessions and tasks, plus the run it works in. */
export function visibleSet(m, sid, t) {
  const runs = new Set(m.runList.filter((r) => m.canView(sid, r.id, t)).map((r) => r.id));
  const own = m.sessionAttempts.get(sid)?.[0];
  const ownRun = own ? own.run : null;
  const sids = new Set([sid]);
  const tasks = new Set(own ? [own.task] : []);
  for (const a of m.attempts.values()) {
    if (runs.has(a.run)) {
      if (a.sid) sids.add(a.sid);
      tasks.add(a.task);
    }
  }
  for (const r of m.runList) if (runs.has(r.id)) for (const d of r.plan?.tasks ?? []) tasks.add(d.id);
  return { runs, ownRun, sids, tasks };
}
/** The text of an output without what other agents wrote (report bodies, quoted summaries, parent instructions). */
export function structuralText(output) {
  return String(output ?? "")
    .replace(/<report\b[\s\S]*?<\/report>/g, "<report/>")
    .replace(/^PENDING CONTROL[\s\S]*$/m, "")
    .replace(/^.*\[부모 (?:지시|질문)[^\]]*\].*$/gm, "")
    .replace(/"[^"\n]*"/g, '""');
}

export function Q11(m) {
  const v = [];
  const root = m.rootSid;
  for (const c of m.toolCalls) {
    // ps_ask returns the parent's answer text: what the parent wrote is data, not the plugin's exposure
    if (!isPs(c) || c.tool === "ps_ask" || !okOutput(c) || !c.sid || c.sid === root || !m.sessionAttempts.has(c.sid)) continue;
    const t = c.tEnd ?? c.tStart;
    const vis = visibleSet(m, c.sid, t);
    const text = structuralText(c.output);
    for (const r of new Set(text.match(/\brun\d+\b/g) ?? [])) {
      if (!m.runs.has(r)) continue; // a word that is no run of this evidence
      if (!vis.runs.has(r) && r !== vis.ownRun) v.push(V(`${c.tool} output of ${m.labelOfSid(c.sid)} names ${r}, which is neither in its subtree nor its own run`, { sid: c.sid, callID: c.callID, leaked: r }));
    }
    for (const s of new Set(text.match(/\bses_[A-Za-z0-9]{8,}\b/g) ?? [])) {
      if (!vis.sids.has(s)) v.push(V(`${c.tool} output of ${m.labelOfSid(c.sid)} names the session ${s.slice(0, 16)}..., which is not in its subtree`, { sid: c.sid, callID: c.callID, leaked: s }));
    }
    if (c.tool === "ps_view" && (c.input?.mode ?? "tree") === "status") {
      for (const line of text.split(/\r?\n/)) {
        const x = /^\s*d(\d+)\s+(\S+)/.exec(line);
        if (!x) continue;
        const [id, parent] = x[2].split("<");
        if (m.runList.some((r) => (r.plan?.tasks ?? []).some((d) => d.id === id)) && !vis.tasks.has(id)) v.push(V(`status of ${m.labelOfSid(c.sid)} lists the node ${id}, which is not a task of its subtree`, { sid: c.sid, callID: c.callID, leaked: id }));
        if (parent && m.runList.some((r) => (r.plan?.tasks ?? []).some((d) => d.id === parent)) && !vis.tasks.has(parent)) v.push(V(`status of ${m.labelOfSid(c.sid)} names the parent label ${parent}, which is outside its subtree`, { sid: c.sid, callID: c.callID, leaked: parent }));
      }
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// K6b: escalation not before escalate_after
// ---------------------------------------------------------------------------

/** ms of [from, to] covered by the union of the given pause span lists ({from,to|null}). */
export function pausedUnion(spanLists, from, to) {
  const iv = spanLists.flat().map((s) => [Math.max(from, s.from), Math.min(to, s.to ?? to)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let sum = 0;
  let cur = null;
  for (const [a, b] of iv) {
    if (cur && a <= cur[1]) cur[1] = Math.max(cur[1], b);
    else {
      if (cur) sum += cur[1] - cur[0];
      cur = [a, b];
    }
  }
  return sum + (cur ? cur[1] - cur[0] : 0);
}
const spansFor = (m, run, task) => (m.pauseSpansCache ??= pauseSpans(m)).get(`${run}:${task}`) ?? [];

export function K6b(m) {
  const v = [];
  const after = limitOf(m, "escalate_after", 120_000);
  const tol = 3000;
  const raised = m.ev.journal.filter((e) => e.kind === "signal" && e.signal === "subtree_unresolved" && Array.isArray(e.about) && e.about[0]);
  for (const e of raised) {
    const key = e.about[0];
    const cause = m.seqIndex.get(key.seq ?? key);
    if (!cause) continue;
    const prev = raised.filter((p) => p !== e && p.t < e.t && (p.about[0].seq ?? p.about[0]) === (key.seq ?? key) && (p.level ?? 0) < (e.level ?? 1)).at(-1);
    const ref = prev ? prev.t : cause.t;
    const lists = [spansFor(m, e.run, e.task), spansFor(m, cause.run, cause.task)];
    const quiet = e.t - ref - pausedUnion(lists, ref, e.t);
    if (quiet < after - tol) v.push(V(`subtree_unresolved #${e.seq} (level ${e.level ?? "?"}) came ${quiet} ms (unpaused) after ${prev ? `level ${prev.level} #${prev.seq}` : `its cause #${cause.seq} (${cause.signal})`}; escalate_after is ${after} ms (tolerance ${tol} ms)`, { seq: e.seq }));
  }
  return v;
}

// ---------------------------------------------------------------------------
// R10: wake paths
// ---------------------------------------------------------------------------

/** busy(t) for a session from the SSE record: session.status busy/retry = busy, idle / session.idle = idle. */
export function busyOf(m, sid) {
  const steps = [];
  for (const x of m.ev.sse) {
    const ev = x.event ?? {};
    const p = ev.properties ?? {};
    if (p.sessionID !== sid) continue;
    if (ev.type === "session.status") steps.push([x.t, p.status?.type === "busy" || p.status?.type === "retry"]);
    else if (ev.type === "session.idle") steps.push([x.t, false]);
  }
  steps.sort((a, b) => a[0] - b[0]);
  return {
    at: (t) => {
      let st = null;
      for (const [ts, b] of steps) {
        if (ts <= t) st = b;
        else break;
      }
      return st;
    },
    lastChange: (t) => steps.filter(([ts]) => ts <= t).at(-1)?.[0] ?? null,
    known: steps.length > 0,
  };
}

export function R10(m) {
  const v = [];
  if (m.meta?.directCoreCalls) return v; // a deterministic driver replays and restarts the core on purpose; its owner session is not driven by a model
  const watch = (typeof m.meta?.tickMs === "number" ? m.meta.tickMs : 5000) + 5000;
  const wakes = m.ev.journal.filter((e) => e.kind === "delivering" && (e.path === "prompt" || e.path === "noReply") && Array.isArray(e.seqs) && e.seqs.length && e.purpose !== "control" && !e.cseqs);
  for (const d of wakes) {
    const busy = busyOf(m, d.to);
    if (!busy.known) continue;
    const before = busy.at(d.t - 300);
    // the ordinary prompt must go to an idle parent only
    if (d.path === "prompt" && before === true) v.push(V(`wake of ${m.labelOfSid(d.to)} with events ${d.seqs.map((s) => `#${s}`).join(",")} was sent as an ordinary prompt while the session was busy; a busy parent gets noReply`, { sid: d.to, seqs: d.seqs }));
    // a noReply to a parent that had been idle for a while wakes nobody
    if (d.path === "noReply" && before === false) {
      const since = busy.lastChange(d.t - 300);
      if (since !== null && d.t - since >= 3000) v.push(V(`wake of ${m.labelOfSid(d.to)} with events ${d.seqs.map((s) => `#${s}`).join(",")} was sent as noReply although the session had been idle for ${d.t - since} ms; an idle parent needs a prompt that wakes it`, { sid: d.to, seqs: d.seqs }));
    }
  }
  // the latency of the wake of an idle parent
  for (const x of m.ev.journal.filter((e) => e.kind === "signal" && e.cls === "immediate" && !e.quiet)) {
    const owner = m.ownerAt(x.run, x.t);
    if (!owner || !m.session.has(owner)) continue;
    const busy = busyOf(m, owner);
    if (!busy.known || busy.at(x.t) !== false) continue;
    const since = busy.lastChange(x.t);
    if (since === null || x.t - since < 1000) continue;
    if ((m.pauseSpansCache ??= pauseSpans(m)).size && [...m.pauseSpansCache.entries()].some(([k, l]) => k.startsWith(`${x.run}:`) && l.some((s) => s.from <= x.t && (s.to === null || x.t < s.to)))) continue;
    const first = m.ev.journal.filter((d) => (d.kind === "delivering" || d.kind === "delivered" || d.kind === "consumed") && d.to === owner && Array.isArray(d.seqs) && d.seqs.includes(x.seq)).sort((a, b) => a.t - b.t)[0];
    if (!first) continue; // a lost event is I8's
    if (first.path === "tool") continue;
    const stillIdle = busy.at(first.t - 300) === false;
    if (stillIdle && first.t - x.t > watch) v.push(V(`immediate event #${x.seq} (${x.signal}) reached the idle parent ${m.labelOfSid(owner)} after ${first.t - x.t} ms; an idle parent is woken within the watch period (${watch - 5000} ms) + 5 s`, { seq: x.seq }));
  }
  return v;
}

// ---------------------------------------------------------------------------
// K3b: the other clocks stand still while paused
// ---------------------------------------------------------------------------

export function K3b(m) {
  const v = [];
  const tol = 3000;
  const inPause = (run, task, t) => spansFor(m, run, task).some((s) => s.from <= t && (s.to === null || t < s.to));
  const unpaused = (run, task, from, to) => to - from - pausedUnion([spansFor(m, run, task)], from, to);
  // escalation: nothing is raised while the sender or the cause child is paused
  for (const e of m.ev.journal.filter((x) => x.kind === "signal" && x.signal === "subtree_unresolved")) {
    const cause = m.seqIndex.get(e.about?.[0]?.seq ?? e.about?.[0]);
    if (inPause(e.run, e.task, e.t) || (cause && inPause(cause.run, cause.task, e.t))) v.push(V(`subtree_unresolved #${e.seq} was raised while ${inPause(e.run, e.task, e.t) ? e.task : cause?.task} was paused: the escalation clock stands still during a pause`, { seq: e.seq }));
  }
  // ask timeout
  const askTimeout = limitOf(m, "ask_timeout", 600_000);
  for (const e of m.ev.journal.filter((x) => x.kind === "signal" && x.signal === "ask_unanswered")) {
    if (inPause(e.run, e.task, e.t)) {
      v.push(V(`ask_unanswered #${e.seq} for ${e.task} fired while the task was paused: the ask timeout stands still during a pause`, { seq: e.seq }));
      continue;
    }
    const q = m.ev.journal.filter((c) => c.kind === "control.queued" && c.action === "ask" && c.run === e.run && c.task === e.task && c.t <= e.t && String(c.text ?? "").startsWith(String(e.note ?? "").slice(0, 40))).at(-1);
    if (q && unpaused(e.run, e.task, q.t, e.t) < askTimeout - tol) v.push(V(`ask_unanswered #${e.seq} for ${e.task} fired after ${unpaused(e.run, e.task, q.t, e.t)} ms unpaused; ask_timeout is ${askTimeout} ms`, { seq: e.seq }));
  }
  // delayed note: a noReply delivery of a note is due note_busy_wait of UNPAUSED time after it was queued
  const noteWait = limitOf(m, "note_busy_wait", 60_000);
  for (const q of m.ev.journal.filter((c) => c.kind === "control.queued" && c.action === "note")) {
    const d = m.ev.journal.filter((x) => x.kind === "delivering" && Array.isArray(x.cseqs) && x.cseqs.includes(q.cseq) && x.path === "noReply").sort((a, b) => a.t - b.t)[0];
    if (!d) continue;
    if (inPause(q.run, q.task, d.t)) v.push(V(`the delayed note #${q.cseq} for ${q.task} was sent while the task was paused: the note delay stands still during a pause`, { cseq: q.cseq }));
    else if (unpaused(q.run, q.task, q.t, d.t) < noteWait - tol) v.push(V(`the delayed note #${q.cseq} for ${q.task} was sent as noReply ${unpaused(q.run, q.task, q.t, d.t)} ms (unpaused) after it was queued; note_busy_wait is ${noteWait} ms`, { cseq: q.cseq }));
  }
  // stop cleanup: the forced stop is due stop_grace of unpaused time after the stop was queued
  const grace = limitOf(m, "stop_grace", 60_000);
  for (const e of m.ev.journal.filter((x) => x.kind === "signal" && x.signal === "failed" && /forced after the grace period/.test(String(x.note ?? "")))) {
    if (inPause(e.run, e.task, e.t)) {
      v.push(V(`the forced stop of ${e.task} (#${e.seq}) happened while the task was paused: the stop cleanup clock stands still during a pause`, { seq: e.seq }));
      continue;
    }
    const q = m.ev.journal.filter((c) => c.kind === "control.queued" && c.action === "stop" && c.run === e.run && c.task === e.task && c.t <= e.t).at(-1);
    if (q && unpaused(e.run, e.task, q.t, e.t) < grace - tol) v.push(V(`the forced stop of ${e.task} (#${e.seq}) came ${unpaused(e.run, e.task, q.t, e.t)} ms (unpaused) after the stop; stop_grace is ${grace} ms`, { seq: e.seq }));
  }
  // provider-error resend
  for (const e of m.ev.journal.filter((x) => x.kind === "attempt.retried")) {
    const a = m.attempts.get(e.attempt ?? e.att);
    if (a && inPause(a.run, a.task, e.t)) v.push(V(`the provider-error resend for ${a.task} was sent while the task was paused: the resend clock stands still during a pause`, { attempt: a.id }));
  }
  return v;
}

// ---------------------------------------------------------------------------
// Q1 / Q2: status line fields and work time
// ---------------------------------------------------------------------------

function parseDur(text) {
  const x = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(String(text ?? "").trim());
  if (!x || (!x[1] && !x[2] && !x[3])) return null;
  return ((Number(x[1] ?? 0) * 60 + Number(x[2] ?? 0)) * 60 + Number(x[3] ?? 0)) * 1000;
}
/** Fields of one node line of `ps_view status` (checklist Q1: 13 fields + the work time). null for a line that is no node. */
export function parseStatusLine(raw) {
  const mm = /^\s*d(\d+)\s+(\S+)\s+(\S+)(.*)$/.exec(String(raw ?? ""));
  if (!mm) return null;
  const [id, parent] = mm[2].split("<");
  const rest = mm[4];
  const dur = (re) => parseDur(re.exec(rest)?.[1]);
  const lastReport = /보고\+(\S+)/.exec(rest);
  return {
    depth: Number(mm[1]), id, parent: parent ?? null, state: mm[3],
    agent: /agent=(\S+)/.exec(rest)?.[1] ?? null,
    start: /시작\s+(\d{2}:\d{2})/.exec(rest)?.[1] ?? null,
    elapsedMs: dur(/경과\s+(\S+)/),
    workMs: dur(/작업\s+(\S+)/),
    sinceReport: lastReport ? lastReport[1] : /보고 없음/.test(rest) ? "none" : null,
    sinceActivity: /활동\+(\S+)/.exec(rest)?.[1] ?? null,
    steps: /단계(\d+)\/(\d+)/.exec(rest) ? [Number(/단계(\d+)\/(\d+)/.exec(rest)[1]), Number(/단계(\d+)\/(\d+)/.exec(rest)[2])] : null,
    ignored: /무시(\d+)/.exec(rest) ? Number(/무시(\d+)/.exec(rest)[1]) : null,
    awaiting: /대기:(\S+)/.exec(rest)?.[1] ?? null,
    cost: /\$(\d+(?:\.\d+)?)/.exec(rest) ? Number(/\$(\d+(?:\.\d+)?)/.exec(rest)[1]) : null,
    summary: /"([^"\n]*)"/.exec(rest)?.[1] ?? null,
    line: String(raw).trim(),
  };
}

/** waiting_parent time of an attempt inside [from, to]: the spans between attempt.awaiting{what} and attempt.awaiting{what:null}, minus the pause. */
export function waitingMs(m, a, from, to) {
  let total = 0;
  let awaiting = null;
  let since = null;
  const spans = [];
  const permissions = new Set();
  // the same state machine as the plugin's replay (core applyEvent): attempt.awaiting, a permission request, a blocked / conflict report (until a progress report) and the end
  const set = (what, t) => {
    if (awaiting && !what && since !== null) {
      spans.push([since, t]);
      since = null;
    }
    if (!awaiting && what) since = t;
    awaiting = what ?? null;
  };
  for (const e of m.ev.journal) {
    if ((e.attempt ?? e.att) !== a.id) continue;
    if (e.kind === "attempt.awaiting") set(e.what ?? null, e.t);
    else if (e.kind === "attempt.permission") {
      permissions.add(e.requestId);
      set("permission", e.t);
    } else if (e.kind === "attempt.permission_replied") {
      permissions.delete(e.requestId);
      if (!permissions.size && awaiting === "permission") set(null, e.t);
    } else if (e.kind === "attempt.report") {
      if (e.report === "blocked" || e.report === "conflict") set(e.report, e.t);
      else if (e.report === "progress" && (awaiting === "blocked" || awaiting === "conflict")) set(null, e.t);
      else if (e.report === "done" || e.report === "failed") set(null, e.t);
    } else if (e.kind === "attempt.ended") set(null, e.t);
  }
  if (since !== null) spans.push([since, a.endedT ?? to]);
  const pauses = (m.pauseSpansCache ??= pauseSpans(m)).get(`${a.run}:${a.task}`) ?? [];
  for (const [lo, hi] of spans) {
    const a0 = Math.max(lo, from);
    const b0 = Math.min(hi, to);
    if (b0 > a0) total += b0 - a0 - pausedUnion([pauses], a0, b0);
  }
  return total;
}

/** Statuses of every caller: [{ call, nodes: parsed lines }] for completed ps_view status calls. */
function statusReadings(m) {
  return m.toolCalls.filter((c) => c.tool === "ps_view" && okOutput(c) && (c.input?.mode ?? "tree") === "status").map((call) => ({ call, nodes: String(call.output).split(/\r?\n/).map(parseStatusLine).filter(Boolean) }));
}

/** Local HH:MM of an epoch ms, the way render.mjs prints a start time (no tz: the host's local zone; the checker runs on the host that made the evidence). */
const localHhmm = (ms) => {
  const parts = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("hour")}:${get("minute")}`;
};

/** Elapsed ms of an attempt at reading time t (the same reading Q2 compares against: to its end when it ended before t, else to t). */
const elapsedAt = (a, t) => (a.endedT !== null && a.endedT <= t ? a.endedT : t) - a.startedT;

/**
 * Candidate attempts of one status line: every task with that id (and depth and parent label) the caller could see and that had started by the time of the reading.
 * Fix pass 14: one candidate PER RUN (the latest attempt of that run:task: a status prints one line per task, retries of a task are one line). Several runs
 * can still have the same task id at the same depth under the same parent label (three tasks named `verify` in different runs): those stay separate candidates.
 */
function candidatesOfLine(m, call, node, vis) {
  const t = call.tEnd ?? call.tStart;
  const cands = [...m.attempts.values()].filter((a) => a.task === node.id && a.startedT <= t && (vis.runs.has(a.run) || !m.session.has(call.sid)));
  const byDepth = cands.filter((a) => (m.runs.get(a.run)?.depth ?? 0) + 1 === node.depth);
  // the same task id exists in several runs (verify): the parent label the line prints is the task of the session that owns the run
  const ownerTask = (a) => {
    const owner = m.ownerAt(a.run, t);
    return owner ? (m.sessionAttempts.get(owner)?.[0]?.task ?? null) : null;
  };
  const byParent = (byDepth.length ? byDepth : cands).filter((a) => (ownerTask(a) ?? null) === (node.parent ?? null));
  const list = byParent.length ? byParent : byDepth.length ? byDepth : cands;
  const perRun = new Map();
  for (const a of list) {
    const key = `${a.run}:${a.task}`;
    if (!perRun.has(key) || a.startedT > perRun.get(key).startedT) perRun.set(key, a);
  }
  return [...perRun.values()].sort((x, y) => y.startedT - x.startedT);
}

/**
 * Which attempt each node line of ONE reading stands for: a Map node -> attempt (a node it cannot tell has no entry).
 * A line with ONE candidate is that candidate. When several tasks share id, depth and parent label (candidates in different runs), the line is narrowed to the
 * candidates whose start minute (HH:MM) equals the printed "시작" (only when that leaves a candidate: the zone may differ); if several are still left, the candidate
 * whose journal elapsed is closest to the printed elapsed wins, and a candidate is matched to at most one line of the reading (greedy by smallest difference).
 * A real discrepancy therefore stays visible: a printed elapsed that no candidate reaches within the tolerance is still flagged by Q2.
 */
export function attemptsOfReading(m, call, nodes) {
  const t = call.tEnd ?? call.tStart;
  const vis = visibleSet(m, call.sid, t);
  const out = new Map();
  const groups = new Map();
  for (const n of nodes) {
    const cands = candidatesOfLine(m, call, n, vis);
    if (!cands.length) continue;
    if (cands.length === 1) {
      out.set(n, cands[0]);
      continue;
    }
    const key = cands.map((a) => a.id).join("|");
    if (!groups.has(key)) groups.set(key, { cands, lines: [] });
    groups.get(key).lines.push(n);
  }
  for (const { cands, lines } of groups.values()) {
    const pairs = [];
    lines.forEach((n, li) => {
      const byMinute = n.start ? cands.filter((a) => localHhmm(a.startedT) === n.start) : [];
      const allowed = byMinute.length ? byMinute : cands;
      allowed.forEach((a, ci) => pairs.push({ li, a, cost: n.elapsedMs === null ? ci : Math.abs(n.elapsedMs - elapsedAt(a, t)) }));
    });
    pairs.sort((x, y) => x.cost - y.cost);
    const usedLine = new Set();
    const usedAtt = new Set();
    for (const p of pairs) {
      if (usedLine.has(p.li) || usedAtt.has(p.a.id)) continue;
      usedLine.add(p.li);
      usedAtt.add(p.a.id);
      out.set(lines[p.li], p.a);
    }
    // more lines than candidates (the journal cannot account for every line): the closest candidate, shared
    lines.forEach((n, li) => {
      if (usedLine.has(li)) return;
      const best = pairs.filter((p) => p.li === li).sort((x, y) => x.cost - y.cost)[0];
      if (best) out.set(n, best.a);
    });
  }
  return out;
}

export function Q2(m) {
  const v = [];
  for (const { call, nodes } of statusReadings(m)) {
    const t = call.tEnd ?? call.tStart;
    const assigned = attemptsOfReading(m, call, nodes);
    for (const n of nodes) {
      if (n.elapsedMs === null || n.workMs === null) continue;
      const a = assigned.get(n);
      if (!a) continue;
      const end = a.endedT !== null && a.endedT <= t ? a.endedT : t;
      // a line printed with a coarse duration is never off by more than the display rounding; the strict case is the exact d/h/m/s form
      const elapsed = end - a.startedT;
      const paused = pausedUnion([(m.pauseSpansCache ??= pauseSpans(m)).get(`${a.run}:${a.task}`) ?? []], a.startedT, end);
      const waiting = waitingMs(m, a, a.startedT, end);
      const expected = Math.max(0, elapsed - paused - waiting);
      if (Math.abs(n.elapsedMs - elapsed) > 4000) v.push(V(`status of ${m.labelOfSid(call.sid)}: ${n.id} shows elapsed ${n.elapsedMs} ms; the journal says ${elapsed} ms`, { callID: call.callID, node: n.id }));
      else if (Math.abs(n.workMs - expected) > 4000) v.push(V(`status of ${m.labelOfSid(call.sid)}: ${n.id} shows work time ${n.workMs} ms; elapsed ${elapsed} - paused ${paused} - waiting_parent ${waiting} = ${expected} ms (tolerance 4000 ms)`, { callID: call.callID, node: n.id }));
    }
  }
  return v;
}

const COARSE = /^(\d+)([hms])$/;
/** The 13 required fields of a status node line; unconditional ones are violations, conditional ones that disagree with the journal are MAJOR (notes.majors). */
export function Q1(m, notes) {
  const v = [];
  for (const { call, nodes } of statusReadings(m)) {
    const t = call.tEnd ?? call.tStart;
    const who = m.labelOfSid(call.sid);
    const assigned = attemptsOfReading(m, call, nodes);
    for (const n of nodes) {
      const missing = [];
      if (!n.agent) missing.push("agent");
      if (n.elapsedMs === null && !/정지로 시작 보류|시작 대기|대기/.test(n.line) && n.state !== "queued" && n.state !== "waiting") missing.push("경과");
      if (n.workMs === null && n.state !== "queued" && n.state !== "waiting") missing.push("작업 시간");
      if (n.cost === null) missing.push("비용");
      const a = assigned.get(n) ?? null;
      const started = !!a && a.startedT <= t;
      if (started) {
        if (!n.start) missing.push("시작 시각");
        if (n.sinceReport === null) missing.push("마지막 보고 후");
        if (n.sinceActivity === null) missing.push("마지막 활동 후");
      }
      const run = a ? m.runs.get(a.run) : null;
      const def = a ? m.taskDef(a) : null;
      if (def && (def.milestones ?? []).length && !n.steps) missing.push("단계 진척");
      if (n.depth > 1 && !n.parent) missing.push("부모");
      if (run && run.depth > 0 && !n.parent && n.depth > 1) missing.push("부모");
      if (missing.length) v.push(V(`status of ${who}: node ${n.id} lacks ${[...new Set(missing)].join(", ")}: ${n.line.slice(0, 120)}`, { callID: call.callID, node: n.id, missing }));
      if (a && n.steps && (def?.milestones ?? []).length && n.steps[1] !== def.milestones.length) notes?.majors?.push(V(`status of ${who}: node ${n.id} shows ${n.steps[0]}/${n.steps[1]} milestones, the plan has ${def.milestones.length}`));
      if (a && n.sinceReport && n.sinceReport !== "none" && COARSE.test(n.sinceReport)) {
        const [, num, unit] = COARSE.exec(n.sinceReport);
        const lo = Number(num) * { h: 3600, m: 60, s: 1 }[unit] * 1000;
        const reports = m.ev.journal.filter((e) => e.kind === "attempt.report" && e.attempt === a.id && e.t <= t);
        if (reports.length) {
          const age = t - reports.at(-1).t;
          if (age < lo - 4000 - 60_000) notes?.majors?.push(V(`status of ${who}: node ${n.id} shows the last report ${n.sinceReport} ago; the journal says ${Math.round(age / 1000)} s`));
        } else if (n.sinceReport !== "none") notes?.majors?.push(V(`status of ${who}: node ${n.id} shows a report time but the journal has no report of ${a.id}`));
      }
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// R2: the done body names exactly the missing milestones
// ---------------------------------------------------------------------------

const MISSING_MARK = /\[누락 단계 \/ missing milestones: ([^\]]*)\]/;
export function R2(m) {
  const v = [];
  for (const e of m.ev.journal.filter((x) => x.kind === "signal" && x.signal === "done" && x.by === "child")) {
    const a = m.attempts.get(e.attempt);
    const def = a ? m.taskDef(a) : null;
    const wanted = def?.milestones ?? [];
    if (!wanted.length) continue;
    const reported = new Set(m.ev.journal.filter((r) => r.kind === "attempt.report" && r.attempt === a.id && r.report === "progress" && r.milestone !== undefined && r.t <= e.t).map((r) => String(r.milestone)));
    const missing = wanted.filter((w) => !reported.has(String(w)));
    const mark = MISSING_MARK.exec(String(e.note ?? ""));
    const shown = mark ? mark[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
    if (missing.length && !mark) v.push(V(`done of ${a.task} (#${e.seq}) is missing the milestone(s) ${missing.join(", ")} but its body has no "누락 단계 / missing milestones" marker`, { seq: e.seq }));
    else if (mark && (shown.length !== missing.length || shown.some((s) => !missing.includes(s)))) v.push(V(`done of ${a.task} (#${e.seq}) marks the milestones [${shown.join(", ")}] as missing; the journal says [${missing.join(", ")}] were not reported`, { seq: e.seq }));
  }
  return v;
}

// ---------------------------------------------------------------------------
// R12: report nag
// ---------------------------------------------------------------------------

const NAG_TEXT = /진행 상황을 ps_report/;
export function R12(m) {
  const v = [];
  const awaitingAt = (a, t) => {
    let on = false;
    for (const e of m.ev.journal) if (e.kind === "attempt.awaiting" && (e.attempt ?? e.att) === a.id && e.t <= t) on = !!e.what;
    return on;
  };
  for (const n of m.ev.journal.filter((e) => e.kind === "attempt.nagged")) {
    const a = m.attempts.get(n.attempt ?? n.att);
    if (!a) continue;
    // (a) the nag reaches the child only as noReply: a user message with the nag text must have no assistant reply
    // A noReply message into a session that is in the middle of a turn is picked up by the NEXT step of that turn (its assistant message then has the nag as parentID),
    // so "an assistant message answers it" proves nothing for a busy child. The tell is a session that was IDLE when the message was stored and started a turn on it.
    const sent = m.ev.journal.find((e) => e.kind === "sent" && e.purpose === "nag" && e.sid === a.sid && e.t >= n.t - 100 && e.t <= n.t + 5000);
    const um = a.sid ? (sent ? m.userMessages(a.sid).find((x) => x.id === sent.messageID) : m.userMessages(a.sid).find((x) => x.tCreated >= n.t - 1000 && x.tCreated <= n.t + 10_000 && NAG_TEXT.test(m.textOfMessage(x.id)))) : null;
    if (um) {
      const busy = busyOf(m, a.sid);
      const woke = m.assistantMessages(a.sid).filter((x) => x.data?.parentID === um.id && x.tCreated - um.tCreated <= 20_000);
      if (busy.known && busy.at(um.tCreated - 200) === false && woke.length) v.push(V(`the report nag to ${a.task} (${um.id.slice(0, 16)}...) was an ordinary prompt: the idle child started a turn on it; a nag may only go by noReply or in a tool result`, { attempt: a.id }));
    }
    // (c) exemptions: waiting for the parent, paused, a conducting child with a live sub-run
    if (awaitingAt(a, n.t)) v.push(V(`${a.task} was nagged at +${n.t - a.startedT} ms while it was waiting for its parent (exempt)`, { attempt: a.id }));
    if ((m.pauseSpansCache ??= pauseSpans(m)).get(`${a.run}:${a.task}`)?.some((s) => s.from <= n.t && (s.to === null || n.t < s.to))) v.push(V(`${a.task} was nagged while paused (exempt)`, { attempt: a.id }));
    const liveSub = m.runList.find((r) => r.parentRun && a.sid && m.ownerAt(r.id, n.t) === a.sid && r.t <= n.t && m.runStateAt(r.id, n.t) === "running");
    if (liveSub) v.push(V(`${a.task} was nagged at +${n.t - a.startedT} ms while its sub-run ${liveSub.id} was running (a conducting child with a live sub-run is exempt)`, { attempt: a.id }));
    // (b) report_overdue from the 2nd ignored nag on, and only then
    const overdue = m.ev.journal.filter((e) => e.kind === "signal" && e.signal === "report_overdue" && e.run === a.run && e.task === a.task && Math.abs(e.t - n.t) <= 3000);
    if ((n.ignored ?? 0) >= 2 && !overdue.length) v.push(V(`${a.task} ignored ${n.ignored} nags (attempt.nagged) but no report_overdue reached the parent`, { attempt: a.id }));
    if ((n.ignored ?? 0) < 2 && overdue.length) v.push(V(`report_overdue for ${a.task} after only ${n.ignored ?? 0} ignored nag(s); it starts with the 2nd`, { attempt: a.id }));
  }
  return v;
}

// ---------------------------------------------------------------------------
// R11a: resend of an unconfirmed fixed text
// ---------------------------------------------------------------------------

export function R11a(m) {
  const v = [];
  const timeout = limitOf(m, "ack_timeout", 30_000);
  const backoff = Array.isArray(m.meta?.limits?.ack_backoff) ? m.meta.limits.ack_backoff : [30_000, 60_000, 120_000];
  const max = limitOf(m, "ack_max", 5);
  const groups = new Map();
  // a resend repeats the SAME way (prompt or noReply); the same control that first went by noReply and later rides a tool result is no resend
  for (const d of m.ev.journal.filter((e) => e.kind === "delivering" && Array.isArray(e.cseqs) && e.cseqs.length && e.to && e.path !== "tool")) {
    const key = `${d.to}|${d.cseqs.join(",")}|${d.purpose ?? ""}|${d.path}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(d);
  }
  for (const [key, list] of groups) {
    list.sort((a, b) => a.t - b.t);
    if (list.length < 2) continue;
    const label = `${m.labelOfSid(list[0].to)} ${list[0].purpose ?? "control"} #${list[0].cseqs.join(",")}`;
    const ids = list.map((d) => d.messageID).filter(Boolean);
    if (new Set(ids).size !== ids.length) v.push(V(`resend of ${label}: a messageID was used twice (${ids.join(", ")}); every resend needs a NEW messageID`, { key }));
    if (list.length > max) v.push(V(`resend of ${label}: ${list.length} sends; ack_max is ${max}`, { key }));
    for (let i = 1; i < list.length; i++) {
      const window = i === 1 ? timeout : backoff[Math.min(i - 1, backoff.length - 1)];
      const pausesOf = (m.pauseSpansCache ??= pauseSpans(m));
      const a = [...m.attempts.values()].find((x) => x.sid === list[0].to);
      const quiet = list[i].t - list[i - 1].t - (a ? pausedUnion([pausesOf.get(`${a.run}:${a.task}`) ?? []], list[i - 1].t, list[i].t) : 0);
      if (quiet < window - 1500) v.push(V(`resend of ${label}: send ${i + 1} came ${quiet} ms after send ${i}; the window is ${window} ms (30/60/120 s)`, { key }));
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// Q4: `ps_view comm` agrees with the journal
// ---------------------------------------------------------------------------

/** { time, from, to, signal } of one comm line, or null (escalation lines `↑to subtree_unresolved(task)` are { up:true }). */
export function parseCommLine(raw) {
  const line = String(raw ?? "").trim();
  const up = /^(\d{2}:\d{2}) ↑(\S+) (\S+)\((\S+)\)/.exec(line);
  if (up) return { time: up[1], up: true, to: up[2], signal: up[3], task: up[4], line };
  const x = /^(\d{2}:\d{2}) (\S+?)→(\S+) (\S+)/.exec(line);
  return x ? { time: x[1], from: x[2], to: x[3], signal: x[4], line } : null;
}

/** A journal "from" / "to" is a session id (new plugin) or the label itself (old plugin). */
const lab = (m, x) => (typeof x === "string" && x.startsWith("ses_") ? m.labelOfSid(x) : x);

/** The run `runId` and all runs below it (journal parentRun links), or null when the run is unknown (then the caller keeps its wider view). */
export function runSubtree(m, runId) {
  if (!m.runs.has(runId)) return null;
  const out = new Set([runId]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of m.runList) if (!out.has(r.id) && r.parentRun && out.has(r.parentRun)) (out.add(r.id), (grew = true));
  }
  return out;
}

export function Q4(m) {
  const v = [];
  for (const c of m.toolCalls.filter((x) => x.tool === "ps_view" && okOutput(x) && x.input?.mode === "comm")) {
    const t = c.tEnd ?? c.tStart;
    const lines = String(c.output).split(/\r?\n/);
    const omitted = Number(/^…\(앞 (\d+)개 생략\)/.exec(lines[0] ?? "")?.[1] ?? 0);
    const shown = lines.map(parseCommLine).filter(Boolean);
    if (/소통 기록 없음/.test(c.output)) continue;
    const vis = visibleSet(m, c.sid, t);
    // Fix pass 12 (core.mjs viewRoots / commData): a comm call with run_id shows the subtree of THAT run only (the run and its sub-runs, journal parent links)
    const sub = c.input?.run_id ? runSubtree(m, String(c.input.run_id)) : null;
    const expected = [];
    for (const e of m.ev.journal) {
      if (e.t > t - 0 || !vis.runs.has(e.run) || (sub && !sub.has(e.run))) continue;
      if (e.kind === "signal" && !e.quiet) {
        if (e.signal === "subtree_unresolved") expected.push({ up: true, signal: e.signal, task: e.task, seq: e.seq, t: e.t });
        else expected.push({ from: e.from ?? e.task ?? "supervisor", to: e.to ?? "root", signal: e.signal, seq: e.seq, t: e.t });
      } else if (e.kind === "control.queued") expected.push({ from: e.from ? lab(m, e.from) : "root", to: e.task ?? (e.to ? lab(m, e.to) : "?"), signal: e.action, seq: e.seq, t: e.t });
    }
    // the latest `shown`-many hops must be there (older ones may be cut); each shown hop must exist in the journal
    const pool = expected.map((x) => ({ ...x, used: false }));
    for (const s of shown) {
      if (/ 거부\(/.test(s.line)) continue; // a refused attempt is shown by the plugin; the design does not require it (checklist Q4)
      const hit = pool.find((x) => !x.used && (s.up ? x.up && x.signal === s.signal : !x.up && x.from === s.from && x.to === s.to && x.signal === s.signal));
      if (!hit) v.push(V(`ps_view comm of ${m.labelOfSid(c.sid)} shows "${s.line.slice(0, 80)}" but the journal has no such hop in its subtree`, { callID: c.callID }));
      else hit.used = true;
    }
    const missing = pool.filter((x) => !x.used);
    if (missing.length > omitted) {
      const sample = missing.slice(-3).map((x) => (x.up ? `↑${x.signal}(${x.task})` : `${x.from}→${x.to} ${x.signal}`)).join("; ");
      v.push(V(`ps_view comm of ${m.labelOfSid(c.sid)} omits ${missing.length - omitted} hop(s) of the journal (${omitted} cut off by the size limit): ${sample}`, { callID: c.callID }));
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// M4 coverage helper (R9): a done attempt while a sub-run was live
// ---------------------------------------------------------------------------

/** ps_report kind=done calls of conducting children while a sub-run of theirs was running: { call, refused:boolean }. The chance is the model's; DRV3 covers R9 deterministically. */
export function doneWhileSubrun(m) {
  const out = [];
  for (const c of m.toolCalls.filter((x) => x.tool === "ps_report" && x.input?.kind === "done" && m.sessionAttempts.has(x.sid))) {
    const t = c.tStart;
    const open = m.runList.filter((r) => r.parentRun && m.ownerAt(r.id, t) === c.sid && r.t <= t && m.runStateAt(r.id, t) === "running");
    if (open.length) out.push({ call: c, run: open[0].id, refused: /^\s*\[subruns_active\]/.test(c.output) });
  }
  return out;
}

export const NEW_INVARIANTS = [
  { id: "R7", title: "events are listed immediate > batched > info, seq inside a class; an immediate event is never passed by a lower class and the event that released a ps_wait is in its first return", fn: R7 },
  { id: "O2", title: "a ps_view causes no event and no delivery", fn: O2 },
  { id: "Q11", title: "a successful output of a non-root caller names only runs, sessions and tasks of its own subtree", fn: Q11 },
  { id: "K6b", title: "no subtree_unresolved earlier than escalate_after (pauses excluded) after its cause or the previous level", fn: K6b },
  { id: "R10", title: "an idle parent is woken by a prompt within the watch period + 5 s, a busy parent gets noReply", fn: R10 },
  { id: "K3b", title: "escalation, ask timeout, note delay, stop cleanup and resend do not run inside a pause", fn: K3b },
  { id: "Q1", title: "every status node line has the required fields", fn: Q1 },
  { id: "Q2", title: "status elapsed and work time agree with the journal (work = elapsed - paused - waiting_parent, +-4 s)", fn: Q2 },
  { id: "R2", title: "a done names exactly the milestones that were not reported", fn: R2 },
  { id: "R12", title: "the report nag goes by noReply, report_overdue starts with the 2nd ignored nag, exempt states are not nagged", fn: R12 },
  { id: "R11a", title: "an unconfirmed fixed text is re-sent with a new messageID after 30/60/120 s, at most ack_max times", fn: R11a },
  { id: "Q4", title: "ps_view comm shows every hop of the journal in the caller's subtree and nothing else", fn: Q4 },
];
