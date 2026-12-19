// Fix pass 2 checker additions (round-2 verifications of M1, M3, M4). Pure functions on the checker model.
//
//   I18  ps_view content        a status reading must show every node it can see, finished grandchildren included; it may fold finished nodes
//                               only when the text would exceed the cap. A node=<id> lookup of a task the caller can see must not be node_not_found.
//   I19  actionable escalation  every subtree_unresolved is about a cause that could still be acted on
//   O-denials                   false denials (commands that are on the allowed list or are read-only git forms) per session (warning)
//   O-polling                   many short ps_wait / ps_view calls in a short window (warning)
//   runEnds                     why a Run ended `failed` (verifier-detected, plugin scope audit, missing artifact, other)
//   modelStalls                 assistant calls that stayed open for a long time (model latency, reported next to the plugin's latency)
import { expectedNodes, parseStatus } from "./m3.mjs";
import { FAIL_LIKE_BODY, GUARD_TEXT, isEnvArtifact, isGuardBlock, isOpencodeRefusal, isRefusal, stripOmoPrefix } from "./checks2.mjs";

const V = (msg, extra = {}) => ({ msg, ...extra });
const isErrOut = (out) => /^\s*\[[a-z_]+\]/.test(String(out ?? ""));

/** ps_view calls of a session (status/tree/node/report) that completed without an error code, in time order. */
const viewCalls = (m, sid) => m.calls({ sid, tool: "ps_view" }).filter((c) => c.status === "completed").sort((a, b) => a.tStart - b.tStart);

/** I18: what a status reading shows against what the journal says the caller could see at that time. */
export function I18(m) {
  const v = [];
  for (const sid of m.psSids) {
    for (const c of viewCalls(m, sid)) {
      const mode = c.input?.mode ?? "tree";
      if (mode === "status" && !isErrOut(c.output) && /하위 트리 합계|아직 하위 Run/.test(c.output)) {
        const exp = expectedNodes(m, { ...c, sid });
        if (!exp.tasks.length) continue;
        const nodes = parseStatus(c.output);
        // a fold of finished nodes (aggregate line, continuation hint) is allowed only when the text really was close to the 4,000 character cap
        const folded = /끝난 노드 \d+개|…\(더 있음\)|…\(\d+개 더\)/.test(c.output);
        const nearCap = String(c.output).length >= 3600;
        const missing = exp.tasks.filter((t) => !nodes.some((n) => n.id === t.def.id && (n.depth === t.depth || n.depth === t.relDepth)));
        if (missing.length && !(folded && nearCap)) {
          v.push(V(`ps_view status by ${m.labelOfSid(sid)} at ${new Date(c.tStart).toISOString()} hides ${missing.length} node(s) it can see: ${missing.slice(0, 6).map((t) => `${t.run.id}:${t.def.id}${t.finished ? " (finished)" : ""}`).join(", ")}${folded ? " (output folded although it was only " + String(c.output).length + " characters)" : ""}`, { sid, callID: c.callID }));
        }
        for (const n of nodes) {
          const task = exp.tasks.find((t) => t.def.id === n.id && (t.depth === n.depth || t.relDepth === n.depth));
          if (task?.att && task.finished && (n.elapsedMs === null || n.workMs === null)) v.push(V(`ps_view status: finished node ${n.id} is listed without elapsed/work time`, { sid, callID: c.callID }));
        }
      } else if (mode === "node" && /^\s*\[node_not_found\]/.test(String(c.output))) {
        const wanted = String(c.input?.node ?? "");
        const [r, t] = wanted.includes(":") ? wanted.split(/:(.*)/s) : [c.input?.run_id, wanted];
        const roots = [...m.runList].filter((run) => m.canView(sid, run.id, c.tStart));
        const hit = roots.find((run) => (r ? run.id === r : true) && (run.plan?.tasks ?? []).some((x) => x.id === t));
        if (hit) v.push(V(`ps_view node=${wanted} by ${m.labelOfSid(sid)} answered node_not_found although ${hit.id} has the task and the caller can see it`, { sid, callID: c.callID }));
      }
    }
  }
  return v;
}

/** Coverage helper: the root (or any viewer) called status/tree/node/report AFTER a sub-run finished, and a status reading listed all depths. */
export function viewCoverage(m) {
  const subDone = m.runList.filter((r) => r.parentRun).map((r) => ({ run: r, t: r.states.find((s) => ["done", "done_unverified", "failed", "cancelled"].includes(s.state))?.t ?? null })).filter((x) => x.t !== null);
  const afterAll = subDone.length ? Math.min(...subDone.map((x) => x.t)) : null;
  const calls = [...m.psSids].flatMap((sid) => viewCalls(m, sid).map((c) => ({ ...c, who: sid }))).filter((c) => afterAll !== null && c.tStart >= afterAll && !isErrOut(c.output));
  const status = calls.filter((c) => (c.input?.mode ?? "tree") === "status");
  const depths = status.filter((c) => /\bd1\b/.test(c.output) && /\bd2\b/.test(c.output));
  return { subRunsFinished: subDone.length, calls: calls.length, statusCalls: status.length, allDepths: depths.length };
}

/** I19: every subtree_unresolved is actionable. */
export function I19(m) {
  const v = [];
  const needsLive = (kind) => !["failed", "timeout", "ended_without_report", "errored_final", "interrupted", "agent_mismatch", "budget_exceeded"].includes(kind);
  for (const e of m.ev.journal) {
    if (e.kind !== "signal" || e.signal !== "subtree_unresolved") continue;
    const about = Array.isArray(e.about) ? e.about[0] : null;
    const cause = about ? m.seqIndex.get(about.seq ?? about) : null;
    if (!cause) continue;
    if (cause.signal === "scope_violation") {
      const blockedByGuard = cause.blocked === true || m.ev.journal.some((x) => x.kind === "attempt.denied" && x.attempt === cause.attempt && Math.abs(x.t - cause.t) <= 1500);
      if (blockedByGuard) v.push(V(`subtree_unresolved #${e.seq} escalates scope_violation #${cause.seq}, which the guard blocked: nothing is left to solve (report only)`, { seq: e.seq }));
    }
    const att = cause.attempt ? m.attempts.get(cause.attempt) : null;
    if (att && needsLive(cause.signal) && att.endedT !== null && att.endedT < e.t) v.push(V(`subtree_unresolved #${e.seq} escalates ${cause.signal} #${cause.seq}, but the attempt ${att.id} (${att.task}) had already ended at -${e.t - att.endedT} ms`, { seq: e.seq }));
    const st = m.runStateAt(cause.run, e.t);
    if (["done", "done_unverified", "failed", "cancelled"].includes(st)) v.push(V(`subtree_unresolved #${e.seq} escalates a cause of run ${cause.run}, which was already ${st}`, { seq: e.seq }));
  }
  return v;
}

/**
 * I20 (C4-8): plan-wide rules are inherited word for word. Every rule string of a run and of all its ancestor runs
 * (constraints.rules) must appear verbatim in the START prompt of every attempt of that run. Judged for evidence of a plugin
 * that has the inheritance (meta.pluginFix >= 3, F3-4).
 */
export function I20(m) {
  const v = [];
  if ((m.meta?.pluginFix ?? 0) < 3) return v;
  const rulesOf = (run) => (run?.plan?.constraints?.rules ?? []).filter((r) => typeof r === "string" && r.length > 0);
  for (const [sid, atts] of m.sessionAttempts) {
    for (const a of atts) {
      const chain = [];
      for (let run = m.runs.get(a.run), i = 0; run && i < 20; run = run.parentRun ? m.runs.get(run.parentRun) : null, i++) chain.push(run);
      const rules = [...new Set(chain.flatMap(rulesOf))];
      if (!rules.length) continue;
      // Fix pass 6 (T1): a `retry mode=continue` Attempt reuses the SAME session. The rules were put into that session's first user message
      // (the start prompt of the first Attempt of the session); the continue prompt is only a short instruction. Judge the origin start prompt.
      const origin = a.mode === "continue" ? ([...atts].filter((x) => x.mode !== "continue").sort((x, y) => (x.startedT ?? 0) - (y.startedT ?? 0))[0] ?? atts[0]) : a;
      const from = (origin.startedT ?? 0) - 1000;
      const startIds = m.ev.journal.filter((e) => e.kind === "sent" && e.sid === sid && e.purpose === "start" && e.t >= from).map((e) => e.messageID);
      const msg = (startIds.length ? m.userMessages(sid).find((u) => u.id === startIds[0]) : null) ?? m.userMessages(sid).filter((u) => u.tCreated >= from)[0] ?? null;
      if (!msg) continue; // no start prompt in the DB: I1/I3 judge that
      const text = m.textOfMessage(msg.id);
      const absent = rules.filter((r) => !text.includes(r));
      if (absent.length) v.push(V(`start prompt of ${a.task} (${a.run}, ${a.id}${a.mode === "continue" ? `; mode=continue, judged in the first user message of its session, attempt ${origin.id}` : ""}) lacks ${absent.length} inherited rule text(s) verbatim: ${absent.slice(0, 2).map((r) => JSON.stringify(r.slice(0, 50))).join(", ")}`, { sid, attempt: a.id }));
    }
  }
  return v;
}

/**
 * Fix pass 6 (T3): `attempt.report_refused{run, attempt, error, missing, stale}` records of the attempts of the given tasks of a Run.
 * Evidence of a plugin without this record has none: the caller then falls back to the old classification by the Run's problems.
 */
export function refusalsOf(m, runId, taskIds) {
  const ids = new Set(taskIds);
  return m.ev.journal.filter((e) => e.kind === "attempt.report_refused" && e.run === runId && (ids.has(e.task) || ids.has(m.attempts.get(e.attempt)?.task)));
}

/** Why Runs ended `failed`, from the journal's problems: verifier-detected output is not a plugin failure. */
export function runEnds(m) {
  const out = [];
  for (const run of m.runList) {
    const failed = [...m.ev.journal].filter((e) => e.kind === "run.state" && e.run === run.id && e.state === "failed").at(-1);
    if (!failed) continue;
    const problems = Array.isArray(failed.problems) ? failed.problems : [];
    const taskFail = problems.filter((p) => /^task_failed:/.test(p)).flatMap((p) => p.replace(/^task_failed:/, "").split(","));
    const profileOf = (id) => (run.plan?.tasks ?? []).find((t) => t.id === id)?.profile;
    let cls = "other";
    const auditFiles = problems.filter((p) => /^scope_audit:/.test(p)).flatMap((p) => p.replace(/^scope_audit:/, "").split(",").filter(Boolean));
    if (auditFiles.length && problems.every((p) => /^scope_audit:/.test(p)) && auditFiles.every((f) => isEnvArtifact(m, f))) cls = "environment_artifact (files of global plugins under undefined/, not the project work)";
    else if (problems.some((p) => /^scope_audit:/.test(p))) cls = "scope_audit (plugin audit)";
    else if (taskFail.length && taskFail.every((id) => refusalsOf(m, run.id, [id]).length)) {
      // Fix pass 6 (T3): the journal says the attempts of the failed task(s) were REFUSED by the report gate (attempt.report_refused). The Run failed
      // because of the gate (missing/stale artifacts, missing verify commands), not because the verifier found the checked work bad.
      const refused = refusalsOf(m, run.id, taskFail);
      const errors = [...new Set(refused.map((r) => r.error))].join(",");
      cls = `report_refused (task_failed:${taskFail.join(",")} after ${refused.length} refused report(s): ${errors} - the report gate failed the Run, not the checked work)`;
    } else if (taskFail.length && taskFail.every((id) => profileOf(id) === "verify")) cls = "verifier_detected (task_failed:verify - the checked work was bad, not the plugin)";
    else if (taskFail.length) cls = `task_failed (${taskFail.join(",")})`;
    else if (problems.some((p) => /^artifact_missing:/.test(p))) cls = "artifact_missing";
    out.push({ run: run.id, class: cls, problems });
  }
  return out;
}

// T3-6 (e): the read-only forms that round 3 refused: remote -v, branch --show-current, rev-parse, and rg with a `<`/`>` inside a quoted regex
const READONLY_GIT = /^(?:git(\s+--no-pager)?\s+(status|log|diff|show|ls-files|rev-parse|branch\s+--list|branch\s+--show-current|remote\s+-v|config\s+--get)\b|rg\s)/;
/** the command with every quoted string removed: `<`/`>` inside quotes is a regex or a pathspec, not a redirect */
const unquoted = (cmd) => cmd.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
/** Guard denials of commands that the profile allows or that are read-only git forms, per session (warning). */
export function falseDenials(m) {
  const notes = [];
  const bySid = new Map();
  const viaOpencode = new Map();
  for (const c of m.toolCalls) {
    if (c.tool !== "bash" || !isRefusal(c)) continue; // C4-9: refused by the plugin's guard OR by OpenCode's own permission rules
    const cmd = stripOmoPrefix(String(c.input?.command ?? "")).trim();
    if (!READONLY_GIT.test(cmd)) continue;
    if (/[;&|<>`$()]/.test(unquoted(cmd.replace(/^git\s+--no-pager/, "git")))) continue; // chained or redirected: legitimately refused (inside quotes it is only a regex or a pathspec)
    (bySid.get(c.sid) ?? bySid.set(c.sid, []).get(c.sid)).push(cmd);
    if (isOpencodeRefusal(c)) (viaOpencode.get(c.sid) ?? viaOpencode.set(c.sid, new Set()).get(c.sid)).add(cmd);
  }
  for (const [sid, list] of bySid) notes.push(V(`FALSE_DENIAL: ${list.length} read-only git command(s) were refused for ${m.labelOfSid(sid)}${viaOpencode.has(sid) ? ` (${viaOpencode.get(sid).size} of them by OpenCode's own permission rules)` : ""}: ${[...new Set(list)].slice(0, 3).join(" | ")}`, { sid, count: list.length }));
  return notes;
}

/** Many short ps_wait / ps_view calls in a short window is polling (warning with a threshold). */
export function pollingBursts(m, { windowMs = 120_000, max = 8 } = {}) {
  const notes = [];
  for (const sid of m.psSids) {
    const calls = m.calls({ sid }).filter((c) => (c.tool === "ps_wait" && Number(c.input?.timeout_s ?? c.input?.timeout ?? 0) < 30) || c.tool === "ps_view").sort((a, b) => a.tStart - b.tStart);
    for (let i = 0, j = 0; i < calls.length; i++) {
      while (calls[i].tStart - calls[j].tStart > windowMs) j++;
      if (i - j + 1 > max) {
        notes.push(V(`POLLING: ${m.labelOfSid(sid)} made ${i - j + 1} short ps_wait/ps_view calls within ${Math.round(windowMs / 1000)} s`, { sid }));
        break;
      }
    }
  }
  return notes;
}

/** Assistant calls that stayed open a long time: model latency, kept apart from the plugin's. */
export function modelStalls(m, minMs = 60_000) {
  const out = [];
  for (const [sid, list] of m.messagesOf) {
    for (const x of list) {
      if (x.role !== "assistant") continue;
      const created = Number(x.data?.time?.created ?? x.tCreated);
      const completed = Number(x.data?.time?.completed);
      if (Number.isFinite(completed) && completed - created >= minMs) out.push({ sid, label: m.labelOfSid(sid), message: x.id, ms: completed - created });
    }
  }
  return out.sort((a, b) => b.ms - a.ms);
}

export { FAIL_LIKE_BODY, GUARD_TEXT };
