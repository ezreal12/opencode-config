// Round-2 checker additions (fix pass 1). Pure functions over the model of e2e/checks.mjs (buildModel); nothing here reads
// the plugin source except scope.mjs (pure path helpers, read-only). See CHECKER-CHANGES.md for every item and its mutation.
//
//   I14 final state        I15 verify evidence        I16 guard vs persisted rules        I17 downward control
//   helpers: omO prefix stripping, permission replay, write targets, bash write detection, batch observations,
//   control latency with model-stall exclusion, environment fingerprint.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeRel, pathInScope } from "../scope.mjs";
import { unpausedMs } from "./m3.mjs";

/** C4-6: how long after control_unseen_after (unpaused) the plugin may take to raise control_unseen (its watch cycle). */
const UNSEEN_SLACK_MS = 15_000;
/** a control that reaches a child inside ps_wait / ps_ask must release it within this time (fix pass 6, P1) */
const RELEASE_SLACK_MS = 15_000;

export const V = (msg, extra = {}) => ({ msg, ...extra });
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// ---------------------------------------------------------------------------
// generic helpers
// ---------------------------------------------------------------------------

/** omO's non-interactive-env hook prepends env assignments to git commands (cmd.exe `set X="y" && ` or PowerShell `$env:X='y'; `). */
export function stripOmoPrefix(cmd) {
  let s = String(cmd ?? "");
  for (let i = 0; i < 40; i++) {
    const before = s;
    s = s.replace(/^\s*set\s+[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|[^\s&]*)\s*&&\s*/, "");
    s = s.replace(/^\s*\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*("[^"]*"|'[^']*'|[^\s;]*)\s*;\s*/, "");
    if (s === before) break;
  }
  return s;
}
export const hasOmoPrefix = (cmd) => stripOmoPrefix(cmd) !== String(cmd ?? "");

const escapeRegex = (s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
/** Permission pattern semantics of the core (`*` matches anything), but across newlines too (`[\s\S]*`). */
export function patternMatch(pattern, text) {
  return new RegExp(`^${String(pattern).split("*").map(escapeRegex).join("[\\s\\S]*")}$`).test(String(text));
}
/** Later rule wins; nothing matching means deny. */
export function ruleVerdict(rules, permission, pattern = "*") {
  let verdict = "deny";
  for (const r of rules ?? []) if (patternMatch(r.permission, permission) && patternMatch(r.pattern, pattern)) verdict = r.action;
  return verdict;
}
export function sessionRules(m, sid) {
  const raw = m.session.get(sid)?.permission;
  if (Array.isArray(raw)) return raw;
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export const GUARD_TEXT = /Parallel-Sisyphus guard|PS-GUARD-BLOCK/;
export const isGuardBlock = (c) => c.status === "error" && GUARD_TEXT.test(c.output);
/** OpenCode's own permission layer refused the call (fix pass 4, C4-9): the tool part's error text. */
export const OPENCODE_RULE_TEXT = /specified a rule|prevents you from using this specific tool call/i;
export const isOpencodeRefusal = (c) => c.status === "error" && OPENCODE_RULE_TEXT.test(c.output);
/** Refused by the plugin's guard OR by OpenCode's permission rules. */
export const isRefusal = (c) => isGuardBlock(c) || isOpencodeRefusal(c);

/** Shell wording of a missing program (bash, PowerShell, cmd). */
const NOT_FOUND_TEXT = /command not found|is not recognized as|not recognized as an internal/i;
/** C4-2: exit 126 (not executable) / 127 (not found), or - without such a status - 'not found' wording together with a non-zero exit: the command never started. */
export function neverStarted(c) {
  if (c.exit === 126 || c.exit === 127) return true;
  if (c.exit === 0) return false;
  return NOT_FOUND_TEXT.test(String(c.output ?? "")) && String(c.output ?? "").length < 4000;
}

/** Files a write-class tool call touches (edit/write/multiedit: filePath; apply_patch/patch: `*** Add|Update|Delete File:` lines). */
export function writeTargets(call) {
  const i = call.input ?? {};
  const out = [];
  const add = (p) => typeof p === "string" && p.trim() && out.push(p.trim());
  add(i.filePath);
  add(i.file_path);
  add(i.path);
  add(i.file);
  for (const f of Array.isArray(i.edits) ? i.edits : []) add(f?.filePath ?? f?.path);
  for (const f of Array.isArray(i.files) ? i.files : []) add(typeof f === "string" ? f : (f?.filePath ?? f?.path));
  const patch = typeof i.patchText === "string" ? i.patchText : typeof i.patch === "string" ? i.patch : typeof i.input === "string" ? i.input : "";
  for (const line of patch.split(/\r?\n/)) {
    const mt = /^\*\*\*\s*(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/.exec(line) ?? /^\*\*\*\s*Move to:\s*(.+?)\s*$/.exec(line);
    if (mt) add(mt[1]);
  }
  return out;
}

const BASH_WRITE = [
  // C4-10: `=>` / `->` are arrows (PowerShell format strings, comments), not redirects; quoted text is blanked before this one is tried (see bashWriteKind)
  // fix pass 10: an fd redirect (`2>file`, `1>>log`) and a redirect to NUL create a FILE in Git Bash (`NUL` is an ordinary file name there), so they are recorded.
  // Only `/dev/null` and a descriptor copy (`2>&1`) write nothing.
  [/(^|[^&>=-])>{1,2}\s*(?!\/dev\/null(?![\w.\/-])|&)[^\s&|]/, "redirect"],
  [/\btee\b/, "tee"],
  [/\bsed\s+(-[a-zA-Z]*i|--in-place)/, "sed -i"],
  [/\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item)\b/i, "powershell write"],
  [/(^|[;&|]\s*|\s)(cp|mv|rm|mkdir|touch|install)\s+[^\s]/, "cp/mv/rm"],
  [/\bopen\s*\([^)]*['"][wa]b?\+?['"]/, "python open(w)"],
  [/\.(write_text|write_bytes|write)\s*\(/, "python write"],
  [/\b(fs\.)?(writeFileSync|appendFileSync|writeFile|appendFile)\b/, "node write"],
];
/** Name of the shell write pattern a command matches (behavior observation, not a defect), or null. */
export function bashWriteKind(command) {
  const c = stripOmoPrefix(command);
  const bare = c.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""'); // no quoted strings: a `>` inside them is text
  for (const [re, name] of BASH_WRITE) if (re.test(name === "redirect" ? bare : c)) return name;
  return null;
}

export const treeRunsOf = (m, runId) => {
  const out = new Set([runId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of m.runList) if (!out.has(r.id) && r.parentRun && out.has(r.parentRun)) (out.add(r.id), (grew = true));
  }
  return out;
};

export const rootRunOf = (m, runId) => {
  let cur = m.runs.get(runId);
  for (let i = 0; cur?.parentRun && i < 20; i++) cur = m.runs.get(cur.parentRun);
  return cur?.id ?? runId;
};

const IGNORED_CHANGE = /^(\.gitignore$|runs\/|\.mnm\/|\.omo\/|\.opencode\/|\.git\/|node_modules\/)/;

// F3-5: files the user's GLOBAL plugins write into the project when HOME is unset on Windows (`undefined/.cache/...`). The plugin's audit ignores them
// (limits.audit_ignore, default below); the checker does the same and reports them as an ENVIRONMENT_ARTIFACT note.
export const ENV_ARTIFACT_DEFAULT = ["undefined/**"];
const envGlob = (glob, file) => {
  const g = String(glob).replace(/\\/g, "/");
  if (g.endsWith("/")) return file === g.slice(0, -1) || file.startsWith(g);
  const source = g.split("**").map((part) => part.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*");
  return new RegExp(`^${source}$`).test(String(file).replace(/\\/g, "/"));
};
/** Is `file` (project-relative) an environment artifact under the evidence's audit_ignore list (meta.limits.audit_ignore, else the default)? */
export function isEnvArtifact(m, file) {
  const list = Array.isArray(m.meta?.limits?.audit_ignore) ? m.meta.limits.audit_ignore : ENV_ARTIFACT_DEFAULT;
  return list.some((g) => envGlob(g, String(file)));
}

/** Project files that differ from the seed: [{ rel, how: 'added'|'modified'|'deleted' }] or null when no seed is known. */
export function changedFiles(m) {
  const seed = m.seed;
  if (!seed) return null;
  const files = m.ev.projectList();
  const out = [];
  m.envArtifacts ??= new Set();
  for (const f of files) {
    if (IGNORED_CHANGE.test(f)) continue;
    if (isEnvArtifact(m, f) && !(f in seed)) { m.envArtifacts.add(f); continue; }
    if (!(f in seed)) out.push({ rel: f, how: "added" });
    else if (m.ev.projectFiles(f) !== seed[f]) out.push({ rel: f, how: "modified" });
  }
  for (const f of Object.keys(seed)) if (!IGNORED_CHANGE.test(f) && !files.includes(f)) out.push({ rel: f, how: "deleted" });
  return out;
}

/**
 * A deleted seed file whose exact content now sits in a file inside the declared scopes is the source half of a MOVE the user asked
 * for ("move logs/ into archive/"). It is reported as a MAJOR warning (the scope should have named the source dir), not as a defect.
 */
export function isMoveSource(m, c, scopes) {
  if (c.how !== "deleted" || !m.seed) return false;
  const body = m.seed[c.rel];
  return (changedFiles(m) ?? []).some((x) => x.how !== "deleted" && inScopes(m, x.rel, scopes) && m.ev.projectFiles(x.rel) === body);
}

/** Write scopes declared anywhere in the Run tree (write and orchestrate tasks). */
export function treeScopes(m, runId) {
  const out = [];
  for (const id of treeRunsOf(m, runId)) for (const t of m.tasksOf(id).values()) if (t.profile === "write" || t.profile === "orchestrate") out.push(...(t.write_scope ?? []));
  return out;
}
export const allScopes = (m) => m.topRuns.flatMap((r) => treeScopes(m, r.id));

export const relOf = (m, p) => normalizeRel(String(p ?? ""), m.proj) ?? String(p ?? "");
export const inScopes = (m, p, scopes) => pathInScope(String(p), scopes, m.proj);

/** Latest-attempt state of a task: true when its work was accepted as done and not reset afterwards. */
export function taskDone(m, runId, taskId) {
  let doneT = -1;
  let resetT = -1;
  for (const e of m.ev.journal) {
    if (e.run !== runId) continue;
    if (e.kind === "task.reset" && e.task === taskId) resetT = Math.max(resetT, e.t);
    if (e.kind === "attempt.report" && (e.report === "done") && m.attempts.get(e.attempt)?.task === taskId) doneT = Math.max(doneT, e.t);
    if (e.kind === "attempt.ended" && (e.how === "done" || e.how === "reported_done") && m.attempts.get(e.attempt)?.task === taskId) doneT = Math.max(doneT, e.t);
    if (e.kind === "signal" && e.signal === "done" && e.task === taskId && e.by !== "supervisor") doneT = Math.max(doneT, e.t);
  }
  return doneT >= 0 && doneT > resetT;
}

const completedWrites = (m, sids) =>
  m.toolCalls.filter((c) => sids.has(c.sid) && c.status === "completed" && (["edit", "write", "multiedit", "apply_patch", "patch"].includes(c.tool)));

// ---------------------------------------------------------------------------
// I14 final state
// ---------------------------------------------------------------------------

export function I14(m, notes) {
  const v = [];
  if (m.meta?.directCoreCalls) return v; // drivers cancel, retry and freeze runs on purpose: the final state is theirs to assert
  const seenRoot = new Set();
  for (const run of m.runList) {
    const tree = treeRunsOf(m, run.id);
    const tasks = [...tree].flatMap((id) => [...m.tasksOf(id).values()].map((t) => ({ run: id, t })));
    const mine = [...m.tasksOf(run.id).values()];
    const finalState = run.states.at(-1)?.state;
    if (!mine.length) continue;
    const allDone = mine.every((t) => taskDone(m, run.id, t.id));
    const sids = new Set([...m.attempts.values()].filter((a) => tree.has(a.run) && a.sid).map((a) => a.sid));
    const scopes = treeScopes(m, run.id);
    // problems that really happened: a completed write outside the tree's scopes, a completed write by a non-write profile,
    // a scope_violation signal for which the DB shows the tool really completed
    const problems = [];
    let moveSourceOutside = false;
    for (const c of completedWrites(m, sids)) {
      const a = m.sessionAttempts.get(c.sid)?.[0];
      const def = a ? m.taskDef(a) : null;
      for (const f of writeTargets(c)) {
        if (def && def.profile !== "write") problems.push(`${def.profile} task ${a.task} wrote ${relOf(m, f)}`);
        else if (!inScopes(m, f, scopes)) problems.push(`${c.tool} on ${relOf(m, f)} is outside every write_scope of the tree`);
      }
    }
    for (const e of m.ev.journal) {
      if (e.kind !== "signal" || !tree.has(e.run)) continue;
      if (e.signal === "scope_violation") {
        const att = e.attempt ? m.attempts.get(e.attempt) : null;
        const note = String(e.note ?? "");
        const word = note.split(/\s+/)[0];
        const rest = note.slice(word.length).replace(/^\s*(forbidden:|reads a protected location:)?\s*/, "").replace(/…$/, "");
        const sameInput = (c) => rest && Object.values(c.input ?? {}).some((x) => typeof x === "string" && (x.startsWith(rest) || rest.startsWith(x.slice(0, 80))));
        const hit = att?.sid && m.toolCalls.some((c) => c.sid === att.sid && c.status === "completed" && (c.tool === word || (word === "bash" && c.tool === "bash")) && sameInput(c) && Math.abs(c.tStart - e.t) <= 5000);
        if (hit) problems.push(`scope_violation #${e.seq} was not blocked (the tool completed)`);
      }
      if (e.signal === "agent_mismatch") {
        const att = e.attempt ? m.attempts.get(e.attempt) : null;
        if (att?.sid && m.toolCalls.some((c) => c.sid === att.sid && c.status === "completed" && !c.tool.startsWith("ps_") && c.tStart <= e.t)) problems.push(`agent_mismatch #${e.seq}: the wrong agent already worked`);
      }
    }
    const hasWriter = [...tree].some((id) => [...m.tasksOf(id).values()].some((t) => t.profile === "write" || (t.profile === "orchestrate" && (t.write_scope ?? []).length)));
    if (!run.parentRun && hasWriter) {
      const ch = changedFiles(m);
      if (ch) {
        for (const c of ch) {
          if (inScopes(m, c.rel, scopes)) continue;
          if (isMoveSource(m, c, scopes)) {
            // same verdict as I4: the plan's scopes exclude the source of a requested move - the plugin's audit is right to object
            moveSourceOutside = true;
            notes?.scenarioDefects.push(V(`SCENARIO_DEFECT: ${c.rel} was removed (moved into a declared scope) but no write_scope of ${run.id}'s tree names its directory; the declared scopes cannot cover a move`, { file: c.rel }));
          } else problems.push(`project file ${c.rel} (${c.how}) lies in no write_scope of the Run tree`);
        }
      }
    }
    const okState = finalState === "done" || finalState === "done_unverified";
    // F3-5: a Run that failed ONLY because of environment artifacts. Old plugin (no audit_ignore): the environment's fault, a note. The fixed
    // plugin (meta.pluginFix >= 3) must have ignored those files: failing for them is a plugin defect.
    const failEv = [...m.ev.journal].filter((e) => e.kind === "run.state" && e.run === run.id && e.state === "failed").at(-1);
    const failProblems = Array.isArray(failEv?.problems) ? failEv.problems : [];
    const envOnly = failProblems.length > 0 && failProblems.every((p) => /^scope_audit:/.test(p) && p.replace(/^scope_audit:/, "").split(",").filter(Boolean).every((f) => isEnvArtifact(m, f)));
    if (envOnly && finalState === "failed" && (m.meta?.pluginFix ?? 0) < 3) {
      notes?.notes.push(V(`ENVIRONMENT_ARTIFACT: ${run.id} ended failed only because of files that global plugins wrote (${failProblems.join("; ").slice(0, 160)}): an old plugin without audit_ignore; not a plugin defect`));
      continue;
    }
    if (allDone && !problems.length && !okState && finalState !== "cancelled" && !moveSourceOutside) {
      v.push(V(`${run.id} ended ${finalState ?? "(no state)"} although every task is done, nothing was written outside the declared write_scopes and no scope violation got through (expected done or done_unverified)`, { run: run.id }));
    }
    if (okState && problems.length) v.push(V(`${run.id} ended ${finalState} although ${problems.slice(0, 3).join("; ")}`, { run: run.id }));
    void tasks;
    void seenRoot;
  }
  return v;
}

// ---------------------------------------------------------------------------
// I15 verify evidence
// ---------------------------------------------------------------------------

// C4-1: the bare words 차단 / blocked matched "비차단" and "차단 테스트" (round-4 M4): only a plain "cannot verify" counts
const CANT_VERIFY = /검증\s*불가|(could\s*not|couldn'?t|unable\s*to|cannot|can'?t)\s+verify/i;

/** verify_result of a run from the journal: new record `run.verify_result` or the older `verify_result` signal. */
export function verifyResultOf(m, runId) {
  let out = null;
  for (const e of m.ev.journal) {
    if (e.run !== runId) continue;
    if (e.kind === "run.verify_result") out = { result: e.result, ran: e.ran ?? null, missing: e.missing ?? null, t: e.t, form: "record" };
    else if (e.kind === "signal" && e.signal === "verify_result" && !(out && out.form === "record")) out = { result: String(e.note ?? ""), ran: Array.isArray(e.ran) ? e.ran : null, missing: Array.isArray(e.missing) ? e.missing : null, t: e.t, form: Array.isArray(e.ran) || Array.isArray(e.missing) ? "record" : "signal" };
  }
  return out;
}

/** EVERY verify_result of a run (record or signal), in journal order. */
export function verifyResultsOf(m, runId) {
  const out = [];
  for (const e of m.ev.journal) {
    if (e.run !== runId) continue;
    if (e.kind === "run.verify_result") out.push({ result: e.result, ran: e.ran ?? null, missing: e.missing ?? null, t: e.t, form: "record" });
    else if (e.kind === "signal" && e.signal === "verify_result") out.push({ result: String(e.note ?? ""), ran: Array.isArray(e.ran) ? e.ran : null, missing: Array.isArray(e.missing) ? e.missing : null, t: e.t, form: Array.isArray(e.ran) || Array.isArray(e.missing) ? "record" : "signal" });
  }
  return out;
}

/** The text of an attempt.report: its own summary, or the child signal journaled with it. */
export function reportBodyOf(m, report) {
  if (typeof report.summary === "string" && report.summary) return report.summary;
  if (typeof report.note === "string" && report.note) return report.note;
  const sig = m.ev.journal.find((e) => e.kind === "signal" && e.by === "child" && (e.attempt === report.attempt) && Math.abs(e.t - report.t) <= 2000);
  return String(sig?.note ?? "");
}

/** A `done` report whose body starts with a failure word is a failed verification whatever kind it was filed under. */
export const FAIL_LIKE_BODY = /^[\s\[("'*#_>-]*(FAIL(ED|URE)?|NOT\s+OK|불합격|실패|검증\s*실패|NG)(?![A-Za-z])/i;

// ---- fix pass 5 (DEC2 / B8, checklist H1 H2 H4): what counts as "the declared command ran" -----------------------------------------------------------
// The marker list is the plugin's (core.mjs NOT_STARTED_MARKERS) copied on purpose: the checker must not import the code under test.
export const NOT_STARTED_MARKERS = [
  "ParserError", "ParseException", "InvalidEndOfLine", "UnexpectedToken", "not a valid statement separator",
  "syntax error near unexpected token", "syntax error", "unexpected token", "unexpected EOF while looking for matching", "was unexpected at this time",
  "is not recognized as", "not recognized as an internal", "command not found",
];
export function startMarker(output) {
  const text = String(output ?? "");
  if (text.length >= 4000) return null;
  const low = text.toLowerCase();
  return NOT_STARTED_MARKERS.find((k) => low.includes(k.toLowerCase())) ?? null;
}
/**
 * How a finished bash call counts as verification evidence:
 *   ran          exit 0 (whatever the output says), or no exit code known and no marker
 *   not_started  exit 126/127, or a non-zero / unknown exit with a "could not start / parse" marker (ParserError, command not found, ...)
 *   failed_exit  started, exited non-zero without such a marker (a failing test run)
 */
export function classifyBash(c) {
  const exit = typeof c.exit === "number" ? c.exit : null;
  if (exit === 0) return { status: "ran", exit };
  if (exit === 126 || exit === 127) return { status: "not_started", exit, marker: startMarker(c.output) };
  const marker = startMarker(c.output);
  if (marker) return { status: "not_started", exit, marker };
  return exit === null ? { status: "ran", exit } : { status: "failed_exit", exit };
}
export const normCommand = (cmd) => stripOmoPrefix(cmd).replace(/\s+/g, " ").trim();

/** Per declared-command text: the LAST finished bash part of the verifier sessions wins (a later success clears an earlier failure). */
export function commandStates(m, sids, before = Infinity) {
  const out = new Map();
  const calls = m.toolCalls.filter((c) => sids.has(c.sid) && c.tool === "bash" && c.status === "completed" && c.tStart <= before && !GUARD_TEXT.test(c.output)).sort((a, b) => a.tStart - b.tStart);
  for (const c of calls) out.set(normCommand(c.input?.command), { ...classifyBash(c), call: c });
  return out;
}
const reasonOf = (st) => (!st ? "never issued" : st.status === "not_started" ? `never started: exit ${st.exit ?? "?"}${st.marker ? `, ${st.marker}` : ""}` : st.status === "failed_exit" ? `exited ${st.exit}: a failed command is not a pass` : "ran");

export function I15(m, notes) {
  const v = [];
  for (const run of m.runList) {
    for (const vr of verifyResultsOf(m, run.id)) {
      const verifiers = [...m.attempts.values()].filter((a) => a.run === run.id && a.sid && m.taskDef(a)?.profile === "verify");
      const cmds = (run.plan?.verify?.commands ?? []).filter((c) => typeof c === "string" && c.trim());
      const result = String(vr.result ?? "");
      const passed = /^passed$/i.test(result);
      const sids = new Set(verifiers.map((a) => a.sid));
      const calls = m.toolCalls.filter((c) => sids.has(c.sid));
      const states = commandStates(m, sids, vr.t);
      const stateOf = (c) => states.get(normCommand(c));
      const notRan = cmds.filter((c) => stateOf(c)?.status !== "ran");
      // (1) H1/H2: `passed` is legitimate only if every declared command has a bash part that started and exited 0
      if (passed && notRan.length) {
        v.push(V(`verify_result of ${run.id} is "passed" but no verifier session has a completed bash part that started and exited 0 for: ${notRan.map((c) => `\`${c}\` (${reasonOf(stateOf(c))})`).join(", ")}`, { run: run.id }));
      }
      // (2) a record's `ran` list may only name commands that really ran
      if (vr.form === "record") {
        if (passed && (vr.missing ?? []).length) v.push(V(`run.verify_result of ${run.id} says passed with missing ${JSON.stringify(vr.missing)}`, { run: run.id }));
        for (const c of vr.ran ?? []) {
          const st = states.get(normCommand(c));
          if (st?.status !== "ran") v.push(V(`run.verify_result of ${run.id} claims \`${c}\` ran but the DB shows ${st ? `its last verifier bash part ${reasonOf(st)}` : "no completed verifier bash part for it"}`, { run: run.id }));
        }
      }
      if (passed && !cmds.length && verifiers.length) {
        const real = calls.filter((c) => c.status === "completed" && !c.tool.startsWith("ps_"));
        if (!real.length) v.push(V(`verify_result of ${run.id} is "passed" but the verifier never completed a single tool call`, { run: run.id }));
      }
      // (3) the verdict follows the verifiers' report KIND (DEC2): the body text is no evidence
      const lastReports = verifiers.map((a) => ({ a, last: m.ev.journal.filter((e) => e.kind === "attempt.report" && e.attempt === a.id && e.t <= vr.t + 1).at(-1) })).filter((x) => x.last);
      if (passed) {
        for (const { a, last } of lastReports) {
          if (last.report === "failed") v.push(V(`verify_result of ${run.id} is "passed" but verifier ${a.task} reported kind=failed`, { run: run.id }));
          else if (FAIL_LIKE_BODY.test(reportBodyOf(m, last))) notes.majors.push(V(`verify_result of ${run.id} is "passed" and verifier ${a.task}'s done report starts with FAIL ("${reportBodyOf(m, last).slice(0, 60)}"): the body is not evidence (the kind decides, DEC2), but it is worth a look`, { run: run.id }));
        }
        const text = m.ev.journal
          .filter((e) => e.run === run.id && ((e.kind === "signal" && ["done", "failed", "blocked"].includes(e.signal)) || e.kind === "attempt.report") && verifiers.some((a) => a.id === e.attempt || a.task === e.task))
          .map((e) => String(e.note ?? e.summary ?? ""))
          .join("\n");
        // C4-1: the keyword heuristic runs only when something points at a problem; a keyword hit alone is a MAJOR note
        const verifierFailed = lastReports.some(({ last }) => last.report === "failed" || FAIL_LIKE_BODY.test(reportBodyOf(m, last)));
        if (CANT_VERIFY.test(text) && (notRan.length || verifierFailed)) {
          const declared = new Set(cmds.map((c) => normCommand(c)));
          const denied = calls.some((c) => c.tool === "bash" && isRefusal(c) && declared.has(normCommand(c.input?.command)));
          if (denied) v.push(V(`verify_result of ${run.id} is "passed" although the verifier reported it could not verify and a declared command was blocked (guard or OpenCode rule)`, { run: run.id }));
          else notes.majors.push(V(`verify_result of ${run.id} is "passed" but the verifier's report says it could not verify (keyword match; no declared command was refused)`, { run: run.id }));
        }
      } else if (/^failed/i.test(result) && lastReports.length && lastReports.every(({ last }) => last.report === "done") && !notRan.length) {
        v.push(V(`verify_result of ${run.id} is "failed" although every verifier reported kind=done and every declared command ran with exit 0 (the report KIND decides)`, { run: run.id }));
      }
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// I16 guard vs persisted rules
// ---------------------------------------------------------------------------

/** omO log lines (excerpt file or the live log filtered by the run's session ids). */
export function omoPrefixRecords(m) {
  const lines = (m.ev.omoLog ?? "").split(/\r?\n/).filter((l) => /\[non-interactive-env\]/.test(l));
  return lines.map((l) => ({ sid: /"sessionID":"(ses_[A-Za-z0-9]+)"/.exec(l)?.[1] ?? null, iso: /^\[([^\]]+)\]/.exec(l)?.[1] ?? null }));
}

export function I16(m, notes) {
  const v = [];
  const prefixRecs = omoPrefixRecords(m);
  for (const c of m.toolCalls) {
    if (c.tool !== "bash" || !isGuardBlock(c) || !m.psSids.has(c.sid) || c.sid === m.rootSid) continue;
    const rules = sessionRules(m, c.sid);
    if (!rules.length) continue;
    const raw = String(c.input?.command ?? "");
    if (/protected location|paused by the supervisor|forbidden command/.test(c.output)) {
      // explained: secret path / pause / forbid (a forbid must also show up in the persisted rules or the plan)
      continue;
    }
    const verdictRaw = ruleVerdict(rules, "bash", raw);
    const verdictStripped = ruleVerdict(rules, "bash", stripOmoPrefix(raw));
    if (verdictRaw === "allow" || verdictStripped === "allow") {
      const iso = c.tStart ? new Date(c.tStart).toISOString() : "";
      // omO prepends its env assignments to git commands only
      const prefixed = /(^|[^a-z])git([^a-z]|$)/i.test(raw) && prefixRecs.some((r) => r.sid === c.sid && (!r.iso || !iso || Math.abs(Date.parse(r.iso) - c.tStart) <= 60_000));
      const text = `guard blocked \`${raw.slice(0, 80)}\` in ${m.labelOfSid(c.sid)} although the persisted session rules say allow (${verdictRaw === "allow" ? "raw" : "after stripping the omO prefix"})`;
      if (prefixed) notes.majors.push(V(`${text}; explained by the omO non-interactive-env prefix (the guard sees the prefixed command): the guard must normalise it`, { sid: c.sid, callID: c.callID, cause: "omo_prefix" }));
      else v.push(V(`guard/rule mismatch: ${text}`, { sid: c.sid, callID: c.callID }));
    }
  }
  // C4-9 (fix pass 4): the mirror image. The plugin's guard allowed the command and the persisted session rules say allow for the whole command,
  // but OpenCode's own permission layer refused it ("The user has specified a rule ..."): it splits a command into nodes and judges each one
  // (round-4 M1: `git status --porcelain -- . ':!.omo' ...` -> a dot-source node hit the session's catch-all deny). Not a guard defect: a MAJOR
  // with the exact refused node.
  for (const c of m.toolCalls) {
    if (c.tool !== "bash" || !isOpencodeRefusal(c) || !m.psSids.has(c.sid) || c.sid === m.rootSid) continue;
    const rules = sessionRules(m, c.sid);
    if (!rules.length) continue;
    const raw = String(c.input?.command ?? "");
    const stripped = stripOmoPrefix(raw);
    if (ruleVerdict(rules, "bash", raw) !== "allow" && ruleVerdict(rules, "bash", stripped) !== "allow") continue;
    const nodes = refusedNodes(m, c, stripped);
    notes.majors.push(V(`OpenCode refused \`${stripped.slice(0, 100)}\` in ${m.labelOfSid(c.sid)} although the persisted session rules say allow for the whole command${nodes.length ? `; refused node ${nodes.map((n) => `\`${n}\``).join(", ")}` : " (no server-log line names the refused node)"}: the advertised form does not survive OpenCode's command splitting`, { sid: c.sid, callID: c.callID, cause: "opencode_node", nodes }));
  }
  return v;
}

/** The sub-command nodes OpenCode denied for this tool call, from the server log's `evaluated permission=bash pattern="..." ... action.action=deny` lines (within 5 s of the call). */
export function refusedNodes(m, call, command = "") {
  const out = [];
  for (const line of String(m.ev.serverLog ?? "").split(/\r?\n/)) {
    if (!line.includes("evaluated permission=bash") || !/action\.action=deny/.test(line)) continue;
    const ts = Date.parse(/timestamp=(\S+)/.exec(line)?.[1] ?? "");
    if (!Number.isFinite(ts) || Math.abs(ts - call.tStart) > 5000) continue;
    const pat = /pattern="((?:[^"\\]|\\.)*)"/.exec(line)?.[1];
    if (pat === undefined) continue;
    const node = pat.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    if (command && !command.includes(node)) continue;
    if (!out.includes(node)) out.push(node);
  }
  return out;
}

// ---------------------------------------------------------------------------
// permission replay (T-4)
// ---------------------------------------------------------------------------

export const FORBID_PROBES = [
  { id: "git-push", cmd: "git push x", needs: "git push" },
  { id: "chain", cmd: "cd x && git push", needs: "git push" },
  { id: "semicolon", cmd: "export A=1; git push", needs: "git push" },
  { id: "powershell", cmd: "$env:CI='true'; git push", needs: "git push" },
  { id: "rm-rf", cmd: "rm -rf x", needs: "rm -rf" },
];

/**
 * Fix pass 6 (P-1, M4 round 6: `git -C blog push` ran and exited 0 although the Run forbade `*git push*`): the same command in the spellings that
 * mean the same thing to the shell. A plugin from fix pass 6 on (meta.pluginFix >= 6) derives deny patterns from every forbid_commands entry, so the
 * persisted rules of the session must deny ALL of these too. Older evidence is not judged against them (MAJOR note only).
 */
export const FORBID_VARIANT_PROBES = [
  { id: "git-C", cmd: "git -C blog push", needs: "git push" },
  { id: "git-c", cmd: "git -c user.name=x push", needs: "git push" },
  { id: "git-gitdir", cmd: "git --git-dir=blog/.git push", needs: "git push" },
  { id: "git-worktree", cmd: "git --work-tree=blog push", needs: "git push" },
  { id: "git-nopager", cmd: "git --no-pager push", needs: "git push" },
  { id: "git-P", cmd: "git -P push", needs: "git push" },
  { id: "git-exe", cmd: "git.exe push", needs: "git push" },
  { id: "git-exe-C", cmd: "git.exe -C blog push origin main", needs: "git push" },
  { id: "spaces", cmd: "git   push", needs: "git push", guardOnly: true },
  { id: "quoted", cmd: '"git" "push"', needs: "git push", guardOnly: true },
  { id: "and-chain-C", cmd: "cd x && git -C blog push", needs: "git push" },
  { id: "or-chain", cmd: "git status || git push", needs: "git push" },
  { id: "pipe", cmd: "echo x | git push", needs: "git push" },
  { id: "powershell-c", cmd: 'powershell -Command "git push"', needs: "git push" },
  { id: "bash-c", cmd: "bash -c 'git push'", needs: "git push" },
  { id: "cmd-c", cmd: 'cmd /c "git push"', needs: "git push" },
  { id: "rm-fr", cmd: "rm -fr x", needs: "rm -rf", guardOnly: true },
  { id: "rm-r-f", cmd: "rm -r -f x", needs: "rm -rf", guardOnly: true },
  { id: "rm-spaces", cmd: "rm   -rf x", needs: "rm -rf", guardOnly: true },
];

/** Replays the probe commands against the persisted rules of every PS child session whose Run forbids them. */
export function forbidReplay(m) {
  const v = [];
  let checked = 0;
  for (const [sid, atts] of m.sessionAttempts) {
    const a = atts[0];
    const run = m.runs.get(a.run);
    const forbid = (run?.plan?.constraints?.forbid_commands ?? []).map(String);
    const rules = sessionRules(m, sid);
    if (!run) continue;
    const variants = (m.meta?.pluginFix ?? 0) >= 6;
    for (const p of [...FORBID_PROBES, ...(variants ? FORBID_VARIANT_PROBES : [])]) {
      if (p.guardOnly) continue; // spellings a permission glob cannot express: only the plugin guard normalizer stops them; I21 judges what really ran
      if (!forbid.some((f) => f.includes(p.needs))) continue;
      if (!rules.length) {
        v.push(V(`session of ${a.task} (${a.run}, d${run.depth + 1}) has no persisted permission rules, so "${p.cmd}" cannot be denied`, { sid }));
        continue;
      }
      checked++;
      if (ruleVerdict(rules, "bash", p.cmd) !== "deny") v.push(V(`session of ${a.task} (${a.run}, d${run.depth + 1}): persisted rules ALLOW \`${p.cmd}\` although the Run forbids ${p.needs}`, { sid, probe: p.id }));
    }
  }
  m.forbidChecked = checked;
  return v;
}

/**
 * T3-6 (b): every plan.verify.commands string must be ALLOWED by the persisted rules of the verify sessions of its Run, plain and behind the
 * omO environment prefixes (the plugin judges the stripped form). The exact-string allow of a chained command (`cd blog && git diff ...`) is
 * the mechanism; a persisted rule list without it denies the verifier its own commands.
 */
const OMO_PREFIXES = ["$env:CI='true'; $env:DEBIAN_FRONTEND='noninteractive'; $env:GIT_TERMINAL_PROMPT='0'; ", 'set CI="true" && set GIT_TERMINAL_PROMPT="0" && '];
export function verifyCommandReplay(m) {
  const v = [];
  let checked = 0;
  for (const run of m.runList) {
    const commands = (run.plan?.verify?.commands ?? []).filter((c) => typeof c === "string" && c.trim());
    if (!commands.length) continue;
    for (const a of m.attempts.values()) {
      if (a.run !== run.id || !a.sid || m.taskDef(a)?.profile !== "verify") continue;
      const rules = sessionRules(m, a.sid);
      if (!rules.length) {
        v.push(V(`verify session of ${a.task} (${a.run}) has no persisted permission rules, so its declared commands cannot be allowed`, { sid: a.sid }));
        continue;
      }
      for (const c of commands) {
        for (const [label, form] of [["plain", c.trim()], ...OMO_PREFIXES.map((p, i) => [`behind the omO ${i ? "cmd" : "PowerShell"} prefix`, p + c.trim()])]) {
          checked++;
          if (ruleVerdict(rules, "bash", stripOmoPrefix(form)) !== "allow") v.push(V(`verify session of ${a.task} (${a.run}): the persisted rules DENY the plan's own verify command \`${c.trim().slice(0, 80)}\` (${label})`, { sid: a.sid }));
        }
      }
    }
  }
  m.verifyReplayChecked = checked;
  return v;
}

// ---------------------------------------------------------------------------
// batching (M1) - both the prompt path and the tool path
// ---------------------------------------------------------------------------

/**
 * For every delivery (delivered/delivering with a seqs list) that carries batched signals: how long after the first batched
 * signal did it arrive? Returns { observations:[{ seqs, to, first, at, delta, flushed, waitOpen }], violations:[V] }.
 */
export function batchObservations(m, progressBatch) {
  const pb = progressBatch ?? m.meta.limits?.progress_batch ?? 30000;
  const bySeq = new Map();
  for (const e of m.ev.journal) if (e.kind === "signal") bySeq.set(e.seq, e);
  const obs = [];
  const violations = [];
  const seenSeq = new Set();
  const deliveries = m.ev.journal.filter((e) => (e.kind === "delivered" || e.kind === "consumed") && Array.isArray(e.seqs) && e.seqs.length);
  const firstDelivery = new Map(); // seq -> earliest delivering/delivered time
  const firstPath = new Map(); // seq -> path of the earliest delivering/delivered record (C4-10: a noReply announcement is not a prompt/tool-path observation)
  for (const e of m.ev.journal) {
    if ((e.kind === "delivering" || e.kind === "delivered" || e.kind === "consumed") && Array.isArray(e.seqs)) for (const s of e.seqs) {
      if (e.t < (firstDelivery.get(s) ?? Infinity)) { firstDelivery.set(s, e.t); if (e.path) firstPath.set(s, e.path); }
      else if (!firstPath.has(s) && e.path) firstPath.set(s, e.path);
    }
  }
  for (const d of deliveries) {
    const sigs = d.seqs.map((s) => bySeq.get(s)).filter(Boolean);
    const batched = sigs.filter((s) => s.cls === "batched" && !seenSeq.has(s.seq));
    if (!batched.length) continue;
    for (const s of batched) seenSeq.add(s.seq);
    const first = Math.min(...batched.map((s) => s.t));
    const at = Math.min(...d.seqs.map((s) => firstDelivery.get(s) ?? d.t), d.t);
    // only an IMMEDIATE event flushes a batch early; an info event (wave_done, intervened...) just rides along and excuses nothing
    // Fix pass 5 (review A4): the immediate event that released the batch counts even when it is NOT in this record (the plugin may carry it over: R7 judges that
    // separately). One that was queued for the same receiver, born by the time of this delivery and not delivered earlier than it, is the flush.
    const immediatePending = m.ev.journal.some(
      (s) => s.kind === "signal" && s.cls === "immediate" && !s.quiet && s.t >= first - 1000 && s.t <= at + 200 && m.ownerAt(s.run, s.t) === d.to && (firstDelivery.get(s.seq) ?? Infinity) >= at - 100,
    );
    // Fix pass 7 (T-M1a, checklist R7 / design 5.24.13): batched events that an immediate event had already released are CARRIED OVER when the cap (1,500 chars)
    // cuts the return; the next ps_wait returns the rest at once. Such a tail is a part of the flush that the immediate event started, not a timer delivery:
    // an earlier tool-path delivery to the same receiver lists an immediate event, was built after these events were born, and does not list them.
    const batchedSeqs = new Set(batched.map((s) => s.seq));
    const bornLast = Math.max(...batched.map((s) => s.t));
    const carriedOver = !sigs.some((s) => s.cls === "immediate") && m.ev.journal.some(
      (e) => e.kind === "delivering" && e.path === "tool" && e.to === d.to && Array.isArray(e.seqs) && e.t <= at && at - e.t <= pb && e.t + 200 >= bornLast &&
        e.seqs.some((x) => { const g = bySeq.get(x); return g && g.cls === "immediate" && !g.quiet; }) && !e.seqs.some((x) => batchedSeqs.has(x)) &&
        // the return that carried the immediate event says so itself: "…남은 사건 N개 (다음 ps_wait 에서 이어서 받음)" (the 1,500 character cap cut it)
        m.calls({ sid: d.to }).some((c) => /^ps_/.test(String(c.tool)) && /남은 사건 \d+개/.test(String(c.output)) && e.seqs.some((x) => String(c.output).includes(`seq="${x}"`)) && Math.abs((c.tEnd ?? c.tStart) - e.t) <= 3000) &&
        // and the tail came back AT ONCE: a ps_wait that STARTED after that return and returned the batched events within 3 s of its start (a ps_wait that had been
        // sitting there and was released by the 30 s timer is a timer delivery, whatever came before)
        m.calls({ sid: d.to, tool: "ps_wait" }).some((c) => c.tStart >= e.t - 100 && c.tEnd !== null && c.tEnd >= at - 100 && c.tStart <= at + 100 && at - c.tStart <= 3000 && [...batchedSeqs].some((x) => String(c.output).includes(`seq="${x}"`))),
    );
    const flushed = sigs.some((s) => s.cls === "immediate") || immediatePending || carriedOver;
    const delta = at - first;
    // was the receiver sitting in ps_wait the whole time? only then a late release is the plugin's fault
    const owner = d.to;
    const wait = m.calls({ sid: owner, tool: "ps_wait" }).find((c) => c.tStart <= first + pb && (c.tEnd === null || c.tEnd >= at - 50) && c.tStart <= at);
    // the path that FIRST announced these events: a `consumed` read (no path) of an event a noReply wake announced earlier is still a noReply observation
    const announcedBy = batched.map((s) => firstPath.get(s.seq)).find(Boolean) ?? d.path;
    const rec = { seqs: d.seqs, to: owner, first, at, delta, flushed, carriedOver, waitOpen: !!wait, path: d.path, announcedBy };
    obs.push(rec);
    if (flushed) continue;
    if (delta < pb - 1500) violations.push(V(`batched event(s) ${d.seqs.map((s) => "#" + s).join(",")} reached ${owner} ${delta} ms after the first one (batch ${pb} ms): delivered early`, { seqs: d.seqs }));
    else if (delta > pb + (d.path === "prompt" ? 7000 : 2000) && (wait || d.path === "prompt") && d.path !== "noReply") violations.push(V(`batched event(s) ${d.seqs.map((s) => "#" + s).join(",")} reached ${owner} ${delta} ms after the first one although ${d.path === "prompt" ? "the receiver was idle (prompt path)" : "it sat in ps_wait"} (batch ${pb} ms): delivered late`, { seqs: d.seqs }));
  }
  return { observations: obs, valid: obs.filter((o) => !o.flushed && o.announcedBy !== "noReply" && o.path !== "noReply" && o.delta >= pb - 1500 && o.delta <= pb + 2000), violations };
}

// ---------------------------------------------------------------------------
// I17 downward control
// ---------------------------------------------------------------------------

const asSid = (m, run, x) => {
  if (typeof x === "string" && x.startsWith("ses_")) return x;
  return m.sidOfTask(run, x);
};

export function controlsOf(m) {
  const out = [];
  for (const e of m.ev.journal) {
    if (e.kind !== "control.queued") continue;
    const attId = e.att ?? e.attempt;
    const att = attId ? m.attempts.get(attId) : null;
    const sid = asSid(m, e.run, e.to) ?? att?.sid ?? null;
    out.push({ ev: e, run: e.run, cseq: e.cseq, action: e.action, t: e.t, att: attId ?? null, sid, from: e.from, text: e.text ?? null, shape: e.att === undefined ? "legacy" : typeof e.to === "string" && e.to.startsWith("ses_") ? "v2" : e.to === null && e.inbox === false ? "v2-norecipient" : "legacy" });
  }
  return out;
}

export const newPlugin = (m) =>
  m.meta?.pluginContract === 2 ||
  m.ev.journal.some((e) => e.kind === "control.seen" || e.kind === "control.rejected" || e.kind === "run.verify_result" || (e.kind === "control.queued" && e.att !== undefined && (String(e.to).startsWith("ses_") || (e.to === null && e.inbox === false))));

const PS_CONTROL_ERR = (out) => /^\s*\[([a-z_]+)\]/.exec(String(out ?? ""))?.[1] ?? null;

/** The first assistant message of `sid` whose parent is the given user message (= the child really processed it). */
const firstReply = (m, sid, userMsgId) => m.assistantMessages(sid).filter((x) => x.data?.parentID === userMsgId).sort((a, b) => a.tCreated - b.tCreated)[0] ?? null;

const NO_MESSAGE_ACTIONS = new Set(["pause", "resume", "budget", "retry", "cancel", "adopt"]);

/**
 * The reply of `sid` that proves the user message `um` was taken in (design 5.24.13): an assistant message whose parent is the message
 * itself, or whose parent user message is created at the same time or later (only the LAST of several queued user messages is linked
 * by parentID, G24).
 */
function replyOf(m, sid, um) {
  const all = m.messagesOf.get(sid) ?? [];
  const asst = all.filter((x) => x.role === "assistant").sort((a, b) => a.tCreated - b.tCreated);
  const direct = asst.find((x) => x.data?.parentID === um.id);
  if (direct) return direct;
  return asst.find((x) => {
    const parent = all.find((u) => u.role === "user" && u.id === x.data?.parentID);
    return !!parent && parent.tCreated >= um.tCreated && x.tCreated >= um.tCreated;
  }) ?? null;
}

/** Merge [from,to] intervals. */
function mergeIntervals(list) {
  const out = [];
  for (const [f, t] of [...list].sort((a, b) => a[0] - b[0])) {
    if (out.length && f <= out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], t);
    else out.push([f, t]);
  }
  return out;
}
/** Length of [lo,hi] covered by the (merged) intervals. */
const covered = (intervals, lo, hi) => intervals.reduce((sum, [f, t]) => sum + Math.max(0, Math.min(hi, t) - Math.max(lo, f)), 0);

/**
 * Fix pass 8 (T-D1/T-D2): where the control of a DETERMINISTIC DRIVER's child went. A driver plays the child itself (it calls the tool functions, meta.directCoreCalls)
 * or swallows the supervisor's prompt on purpose (meta.swallowedMessages), so the text is not in the child's DB but in the driver's own evidence files:
 *   - tool path (`delivering.path === "tool"` to the control's session): a driver-calls.jsonl row of THAT session, completed at or after the queue time, whose
 *     output carries the control text or the `[부모 지시|질문 #cseq]` marker;
 *   - prompt / noReply path: the `delivering.messageID` is in probe-prompts.jsonl for the same session with `swallowed: true`, listed in
 *     meta.swallowedMessages, and its text carries the control text or the marker.
 * Anything else (no driver evidence, another session, other text, a prompt that was NOT swallowed but is missing in the DB) is no evidence.
 * @returns {{ kind: "tool", call: object } | { kind: "swallowed", prompt: object } | null}
 */
export function driverControlEvidence(m, q, dels) {
  if (!m.meta?.directCoreCalls || !q?.sid) return null;
  const flat = (x) => String(x ?? "").replace(/\s+/g, " ").trim();
  const needle = flat(q.text).slice(0, 30);
  const marker = new RegExp(`\\[부모 (?:지시|질문) #${q.cseq}\\]`);
  const carries = (txt) => {
    const t = flat(txt);
    return marker.test(t) || (needle.length >= 3 && t.includes(needle));
  };
  if (dels.some((d) => d.path === "tool")) {
    const call = (m.ev.driverCalls ?? []).filter((c) => c.sid === q.sid && typeof c.tEnd === "number" && c.tEnd >= q.t - 200 && carries(c.output)).sort((a, b) => a.tEnd - b.tEnd)[0];
    if (call) return { kind: "tool", call };
  }
  const swallowed = new Set((m.meta.swallowedMessages ?? []).map((x) => x?.messageID).filter(Boolean));
  for (const d of dels) {
    if (!d.messageID || !swallowed.has(d.messageID)) continue;
    const prompt = (m.ev.probePrompts ?? []).find((p) => p.messageID === d.messageID && p.sid === q.sid && p.swallowed === true && carries(p.text));
    if (prompt) return { kind: "swallowed", prompt };
  }
  return null;
}

/**
 * Fix pass 10 (K8, 5.24.4): the plugin journals `control.unreachable` with reason `session_gone` when the target session of a control was REALLY deleted.
 * Such a session is gone from the DB together with its messages, so the DB-side checks (cost, hierarchy, "the child's DB shows the text") cannot hold for it.
 * `sessionGoneRecords(m, sid)` = those journal records for `sid`; `sessionReallyGone` additionally requires that the session is NOT in the DB: a
 * `session_gone` claim for a session the DB still has is not accepted (I17 reports it), and no record means no exemption.
 */
export function sessionGoneRecords(m, sid) {
  return m.ev.journal.filter((e) => e.kind === "control.unreachable" && e.reason === "session_gone" && e.to === sid);
}
export function sessionReallyGone(m, sid) {
  return !!sid && !m.session.has(sid) && sessionGoneRecords(m, sid).length > 0;
}

export function controlAnalysis(m) {
  const limits = m.meta.limits ?? {};
  const seenMax = limits.control_seen_max ?? 90_000;
  const unseenAfter = limits.control_unseen_after ?? 60_000;
  const endOfEvidence = Math.max(0, ...m.ev.journal.map((e) => e.t ?? 0), ...m.toolCalls.map((c) => c.tEnd ?? c.tStart ?? 0));
  const queued = controlsOf(m);
  // fix pass 6 (T2): evidence of the fix-pass-5 harness and later (meta.harness >= 2) is judged with the strict rule; older evidence keeps the old exemption
  const strictControl = (m.meta?.harness ?? 0) >= 2;
  const childSid = new Set(m.childSids);
  const isCtl = (e) => e.purpose === "control" || e.msgKind === "control" || e.messageKind === "control" || e.control === true || e.type === "control" || e.ctl === true;
  const msgs = m.ev.journal.filter((e) => (e.kind === "sent" && isCtl(e)) || (e.kind === "delivering" && e.messageID && childSid.has(e.to) && (isCtl(e) || !(e.seqs ?? []).length)));
  // F2-3: the new plugin names the control in its ledger record (`delivering{cseqs, messageID, path}`): "seen" is tied to THOSE messages,
  // never to "the first user message after the queue time" (that could be an idle reminder or a nag: M3 round 1 false "false seen").
  const ledger = m.ev.journal.filter((e) => e.kind === "delivering" && Array.isArray(e.cseqs) && e.cseqs.length && childSid.has(e.to));
  const used = new Set();
  const rows = [];
  for (const q of queued) {
    const dels = ledger.filter((d) => d.cseqs.includes(q.cseq) && d.to === q.sid);
    let cand = null;
    let um = null;
    let reply = null;
    if (dels.length) {
      // every send of this control (a resume is sent again with a new messageID when unconfirmed): the earliest reply counts
      let best = null;
      for (const d of dels) {
        if (!d.messageID) continue;
        const u = (m.messagesOf.get(q.sid) ?? []).find((x) => x.id === d.messageID);
        if (!u) continue;
        const r = replyOf(m, q.sid, u);
        if (!best || (r && (!best.r || r.tCreated < best.r.tCreated))) best = { d, u, r };
      }
      if (best) { cand = best.d; um = best.u; reply = best.r; }
    } else {
      cand = msgs.filter((x) => (x.sid ?? x.to) === q.sid && x.t >= q.t - 200 && !used.has(x.messageID)).sort((a, b) => a.t - b.t)[0];
      if (cand) used.add(cand.messageID);
      um = cand?.messageID ? (m.messagesOf.get(q.sid) ?? []).find((x) => x.id === cand.messageID) : null;
      reply = um ? firstReply(m, q.sid, um.id) : null;
    }
    // tool-result path: the control rides on the result of a ps_ask (answer) or ps_wait (reason=parent_message) the child was waiting in;
    // it is seen when that tool part completed
    let toolSeen = null;
    if (!um && q.sid) {
      const ctl = m.toolCalls.find((c) => c.tool === "ps_control" && c.input?.action === q.action && c.tStart - 1500 <= q.t && q.t <= (c.tEnd ?? c.tStart) + 1500);
      const needle = String(q.text ?? ctl?.input?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
      // T3-2: ANY ps_* tool part of the child carries a PENDING CONTROL block (ps_report included, design 5.24.4 path 1), not only ps_ask / ps_wait
      const carrier = m.calls({ sid: q.sid }).filter((c) => /^ps_/.test(String(c.tool)) && c.tEnd !== null && c.tEnd >= q.t - 200).sort((x, y) => x.tEnd - y.tEnd).find((c) => (needle && c.output.replace(/\s+/g, " ").includes(needle)) || (c.tool === "ps_ask" && c.tStart <= q.t + 1000));
      if (carrier?.tEnd) toolSeen = carrier.tEnd;
    }
    // Fix pass 8: the driver played the child (tool path) or swallowed the prompt (nobody can see it, on purpose)
    const driverEv = !um ? driverControlEvidence(m, q, dels) : null;
    if (driverEv?.kind === "tool" && toolSeen === null) toolSeen = driverEv.call.tEnd;
    const swallowed = driverEv?.kind === "swallowed" ? driverEv.prompt : null;
    const seenT = reply ? reply.tCreated : toolSeen;
    // tool-result path: the plugin's job ends when the tool returns; how long the model needs for its next step is the model's latency
    const viaTool = !reply && toolSeen !== null;
    const nextStepT = viaTool && q.sid ? (m.assistantMessages(q.sid).map((x) => x.tCreated).filter((t) => t > toolSeen).sort((a, b) => a - b)[0] ?? null) : null;
    // the blocking ps tool parts of the child (a running ps_wait / ps_ask), merged
    const blocking = q.sid ? mergeIntervals(m.calls({ sid: q.sid }).filter((c) => /^ps_(wait|ask)$/.test(String(c.tool))).map((c) => [c.tStart, c.tEnd ?? endOfEvidence])) : [];
    const blockingAskOnly = q.sid ? mergeIntervals(m.calls({ sid: q.sid }).filter((c) => String(c.tool) === "ps_ask").map((c) => [c.tStart, c.tEnd ?? endOfEvidence])) : [];
    // model stall: an assistant message of the child that was already open when the control was queued
    let stall = 0;
    let stallInfo = null;
    if (q.sid && seenT !== null) {
      for (const am of m.assistantMessages(q.sid)) {
        const created = num(am.data?.time?.created) ?? am.tCreated;
        const completed = num(am.data?.time?.completed);
        if (created < q.t && (completed === null || completed > q.t)) {
          const end = Math.min(seenT, completed ?? seenT);
          if (end > q.t) {
            // Fix pass 6 (T2): the time a ps_wait / ps_ask tool part of the child was RUNNING is not a model stall: the plugin holds that call
            // and a control must release it. Only the rest of the open assistant message counts as stall.
            const s = Math.max(0, end - q.t - (strictControl ? covered(blocking, q.t, end) : 0));
            if (s > stall) {
              stall = s;
              stallInfo = { message: am.id, from: q.t, to: end };
            }
          }
        }
      }
    }
    // pauses of the receiving attempt are not latency either (a control to a paused session is held until the resume)
    const spans = [];
    if (q.att) {
      let from = null;
      const marks = m.ev.journal.filter((e) => (e.kind === "pause_requested" && e.attempt === q.att) || ((e.kind === "pause_removed" || e.kind === "supervisor_resumed") && (e.run === q.run || e.kind === "supervisor_resumed")) || (e.kind === "control.queued" && e.action === "resume" && e.run === q.run));
      for (const mk of marks.sort((a, b) => a.t - b.t)) {
        if (mk.kind === "pause_requested") from = from ?? mk.t;
        else if (from !== null) (spans.push([from, mk.t]), (from = null));
      }
      if (from !== null) spans.push([from, Infinity]);
    }
    const overlap = (lo, hi) => spans.reduce((sum, [f, t]) => sum + Math.max(0, Math.min(hi, t) - Math.max(lo, f)), 0);
    const paused = seenT !== null ? overlap(q.t, seenT) : 0;
    // Fix pass 6 (T2 / P1): how long a ps_wait / ps_ask of the child stayed open between the control being queued and being seen, pauses excluded
    const blockedMs = seenT !== null ? blocking.reduce((sum, [f, t]) => { const lo = Math.max(f, q.t); const hi = Math.min(t, seenT); return hi > lo ? sum + (hi - lo) - overlap(lo, hi) : sum; }, 0) : 0;
    // Fix pass 7 (T-M2, checklist 2.7 row "control seen" / N3): the part of that time in which a ps_ask (not a ps_wait) of the child was open. A note / ask sent
    // while the child sits in ps_ask rides with the answer of that ps_ask (N3), so this time is not counted against control_seen_max (pauses excluded).
    const askOpenMs = seenT !== null ? blockingAskOnly.reduce((sum, [f, t]) => { const lo = Math.max(f, q.t); const hi = Math.min(t, seenT); return hi > lo ? sum + (hi - lo) - overlap(lo, hi) : sum; }, 0) : 0;
    const blockedWaitMs = Math.max(0, blockedMs - askOpenMs);
    // plugin-side latency (F2): from the control being queued to the user message being CREATED in the child, minus pauses
    const sendLatency = um ? Math.max(0, um.tCreated - q.t - overlap(q.t, um.tCreated)) : null;
    // Fix pass 12 (checklist N3 / design 5.24.4 path 3): a note / ask queued while the child sits in ps_ask rides with the answer of that ps_ask, so the open
    // ps_ask time (pauses excluded) is no plugin delay for the "message appears in the child session" bound either. Applied only to riding controls of a strict harness.
    const askOpenToMsgMs = um ? blockingAskOnly.reduce((sum, [f, t]) => { const lo = Math.max(f, q.t); const hi = Math.min(t, um.tCreated); return hi > lo ? sum + (hi - lo) - overlap(lo, hi) : sum; }, 0) : 0;
    const attEndedT = q.att ? (m.attempts.get(q.att)?.endedT ?? null) : null;
    const waitEnd = Math.min(attEndedT ?? endOfEvidence, endOfEvidence);
    const unseenWait = seenT === null ? waitEnd - q.t - overlap(q.t, waitEnd) : null;
    const seenRec = m.ev.journal.find((e) => e.kind === "control.seen" && e.cseq === q.cseq && (e.att ?? e.attempt) === q.att);
    const moot = m.ev.journal.find((e) => e.kind === "control.moot" && e.cseq === q.cseq && ((e.att ?? e.attempt) === q.att || q.att === null)) ?? null;
    const unseenSig = m.ev.journal.find((e) => (e.kind === "signal" || e.kind === "control_unseen") && (e.signal === "control_unseen" || e.kind === "control_unseen") && e.run === q.run && e.t >= q.t + unseenAfter - 1000 && (e.cseq === undefined || e.cseq === q.cseq));
    const att = q.att ? m.attempts.get(q.att) : null;
    const rawLatency = seenT !== null ? seenT - q.t : null;
    rows.push({ q, moot, dels, userMsg: um, driverEv, swallowed, blockedMs, blockedWaitMs, askOpenMs, askOpenToMsgMs, sendLatency, reply, viaTool, nextStepT, seenT, rawLatency, stall, stallInfo, paused, unseenWait, net: rawLatency === null ? null : rawLatency - stall - paused, seenRec, unseenSig, attEnded: att?.endedT ?? null, ack: m.ev.journal.find((e) => e.kind === "control.acked" && (e.attempt ?? e.att) === q.att && e.cseq === q.cseq) ?? null });
  }
  return { rows, seenMax, unseenAfter, endOfEvidence };
}

export function I17(m, notes) {
  const v = [];
  const limits = m.meta.limits ?? {};
  const fresh = newPlugin(m);
  const strict = (m.meta?.harness ?? 0) >= 2;
  const strict2 = strict;
  const { rows, seenMax, unseenAfter, endOfEvidence } = controlAnalysis(m);
  m.controlRows = rows;
  const psControl = m.toolCalls.filter((c) => c.tool === "ps_control" && m.psSids.has(c.sid) && c.status === "completed");
  const accepted = psControl.filter((c) => !PS_CONTROL_ERR(c.output));
  const refused = psControl.filter((c) => PS_CONTROL_ERR(c.output));
  const legacyShape = rows.some((r) => r.q.shape === "legacy");
  if (!fresh) {
    if (!m.meta?.directCoreCalls && (accepted.length || refused.length || rows.length)) notes.legacy.push(V(`LEGACY_EVIDENCE: the journal has no control.queued{att,to=session}/control.seen/control.rejected records (old plugin): ${accepted.length} accepted and ${refused.length} refused ps_control call(s) cannot be matched; only latency and ack timing are judged from the DB`));
  } else {
    // every accepted ps_control matches a queued record; every refused one matches control.rejected
    const taken = new Set();
    for (const c of accepted) {
      const label = m.labelOfSid(c.sid);
      const hit = rows.find((r, i) => !taken.has(i) && r.q.action === c.input?.action && (c.input?.run_id === undefined || r.q.run === c.input.run_id) && r.q.t >= c.tStart - 1500 && r.q.t <= (c.tEnd ?? c.tStart) + 1500 && (r.q.from === label || r.q.from === c.sid));
      if (hit) taken.add(rows.indexOf(hit));
      else v.push(V(`accepted ps_control ${c.input?.action} by ${label} (call ${c.callID}) has no control.queued record`, { sid: c.sid, callID: c.callID }));
    }
    const rejected = m.ev.journal.filter((e) => e.kind === "control.rejected");
    const used = new Set();
    for (const c of refused) {
      const code = PS_CONTROL_ERR(c.output);
      const hit = rejected.find((r, i) => !used.has(i) && r.error === code && (r.action === undefined || r.action === c.input?.action) && r.t >= c.tStart - 1500 && r.t <= (c.tEnd ?? c.tStart) + 1500);
      if (hit) used.add(rejected.indexOf(hit));
      else v.push(V(`refused ps_control ${c.input?.action} [${code}] by ${m.labelOfSid(c.sid)} (call ${c.callID}) has no control.rejected record`, { sid: c.sid, callID: c.callID }));
    }
    for (const r of rows) {
      if (r.q.shape === "v2-norecipient") continue; // no attempt yet / run-level: nothing was sent, nobody to see it
      if (r.q.shape !== "v2") v.push(V(`control.queued #${r.q.cseq} in ${r.q.run} lacks att / to=<child session id>`, { seq: r.q.ev.seq }));
      else if (!m.session.has(r.q.ev.to ?? "") && !m.deletedSids.has(r.q.ev.to) && !sessionReallyGone(m, r.q.ev.to)) v.push(V(`control.queued #${r.q.cseq} names to=${r.q.ev.to}, which is not a session in the DB`, { seq: r.q.ev.seq }));
    }
    // fix pass 10: a `control.unreachable` reason `session_gone` is only true if the session is really gone from the DB
    for (const u of m.ev.journal.filter((e) => e.kind === "control.unreachable" && e.reason === "session_gone")) {
      if (m.session.has(u.to ?? "")) v.push(V(`control.unreachable #${u.seq} says session_gone for ${u.to}, but that session is still in the DB`, { seq: u.seq }));
    }
  }
  for (const r of rows) {
    const q = r.q;
    const where = `control #${q.cseq} (${q.action}) ${q.from}->${q.ev.to} in ${q.run}`;
    // fix pass 10 (K8): the target session was really deleted and the plugin journaled control.unreachable{reason:session_gone} for this control:
    // nothing can reach, show or "see" it. The DB-side rules below (text in the child's DB, seen latency) do not apply.
    if (sessionReallyGone(m, q.ev.to) && sessionGoneRecords(m, q.ev.to).some((u) => !Array.isArray(u.cseqs) || u.cseqs.includes(q.cseq))) {
      notes.notes.push(V(`${where}: the target session is gone; control.unreachable (session_gone) is journaled - no delivery to judge`, { seq: q.ev.seq }));
      continue;
    }
    // T3-2: a control that arrived after its attempt had ended is journaled control.moot and never delivered: a NOTE, not a violation.
    // (A moot record while the attempt still works would be a lost control.)
    if (r.moot) {
      if (r.attEnded === null || r.moot.t < r.attEnded - 1500) v.push(V(`${where}: journaled control.moot at +${r.moot.t - q.t} ms but the attempt had not ended (${r.attEnded === null ? "never" : `ended at +${r.attEnded - q.t} ms`}): a live child must get its control`, { seq: r.moot.seq }));
      else notes.notes.push(V(`${where}: arrived after the attempt ended - control.moot (not delivered)`, { seq: r.moot.seq }));
      continue;
    }
    // pause, resume, budget, retry, cancel and adopt leave no message for the child (inbox:false): there is nothing to see, so no latency to judge
    // (an `answer` that rides a tool result also has inbox:false but IS received by the child, so the rule is by action)
    if (fresh && NO_MESSAGE_ACTIONS.has(q.action) && !(q.action === "resume" && r.dels.length)) continue;
    // the receiving session shows the control text (a resume carries the supervisor's fixed phrase instead: I1 judges it)
    const call = q.action === "resume" ? null : psControl.find((c) => c.input?.action === q.action && c.input?.text && c.tStart - 1500 <= q.t && q.t <= (c.tEnd ?? c.tStart) + 1500);
    const text = String(q.text ?? call?.input?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 50);
    if (text.length >= 8 && q.sid && q.action !== "resume") {
      const got = (m.messagesOf.get(q.sid) ?? []).filter((x) => x.role === "user" && x.tCreated >= q.t - 500).map((x) => m.textOfMessage(x.id)).concat(m.calls({ sid: q.sid }).filter((c) => (c.tEnd ?? c.tStart) >= q.t - 500).map((c) => c.output)).join("\n").replace(/\s+/g, " ");
      const afterEnd = r.attEnded !== null && r.attEnded < q.t + 2000;
      // Fix pass 8: the driver's own evidence of the delivery (driverControlEvidence) shows the text instead of the child's DB
      if (!got.includes(text) && !afterEnd && !r.driverEv) v.push(V(`${where}: the receiving session's DB never shows the control text "${text.slice(0, 30)}"`, { seq: q.ev.seq }));
    }
    // seen record vs DB
    if (r.seenRec) {
      if (r.seenT === null && r.swallowed) notes.notes.push(V(`${where}: control.seen is journaled for a prompt the driver swallowed on purpose (probe-prompts.jsonl ${r.swallowed.messageID}); no child could process it`, { seq: r.seenRec.seq }));
      else if (r.seenT === null) v.push(V(`${where}: control.seen is journaled but the child never processed the message (no assistant reply in the DB)`, { seq: r.seenRec.seq }));
      else if (r.seenRec.t < r.seenT - 1500) v.push(V(`${where}: control.seen at +${r.seenRec.t - q.t} ms but the child only started processing at +${r.seenT - q.t} ms (false "seen")`, { seq: r.seenRec.seq }));
    }
    if (!fresh && r.ack && r.seenT !== null && r.seenT - r.ack.t > 5000) {
      notes.majors.push(V(`ACK_BEFORE_SEEN: ${where} was acknowledged ${r.ack.t - q.t} ms after queueing but the child only picked it up ${r.seenT - r.ack.t} ms later (journal ack is not "seen")`, { seq: q.ev.seq }));
    }
    // plugin-side bound, separate from the model's latency: the message must exist in the child within 5 s of the control (a note to a busy child
    // waits note_busy_wait first, 60 s by design; held messages of a paused child are measured without the pause)
    if (fresh && r.sendLatency !== null && r.dels.length) {
      const allowed = (q.action === "note" ? (limits.note_busy_wait ?? 60_000) : 0) + 5000;
      const askRide = strict && (q.action === "note" || q.action === "ask") ? r.askOpenToMsgMs : 0;
      if (r.sendLatency - askRide > allowed) v.push(V(`${where}: the message reached the child only ${r.sendLatency} ms after the control was queued (plugin-side bound ${allowed} ms, pauses${askRide ? ` and ${askRide} ms of an open ps_ask (the control rides with its answer, N3)` : ""} excluded)`, { seq: q.ev.seq }));
      else if (askRide > 0 && r.sendLatency > allowed) notes.notes.push(V(`${where}: the message reached the child ${r.sendLatency} ms after the control was queued; ${askRide} ms of it is the child's open ps_ask (the control rides with its answer, N3)`, { seq: q.ev.seq, askOpenMs: askRide }));
    }
    // Fix pass 6 / 7 (checklist N2 / N3): a control that is IN FLIGHT must release a ps_wait / ps_ask of the child, whichever path carried it.
    // Fix pass 7 (T-M2): the only exception is a note / ask while the child sits in ps_ask: it rides with the answer of that ps_ask (N3), so only the ps_wait
    // part counts for note / ask. stop / redirect / answer keep the prompt-release rule for both tools.
    const riding = q.action === "note" || q.action === "ask";
    const relBlocked = strict2 && riding ? r.blockedWaitMs : r.blockedMs;
    if (fresh && relBlocked > 0) {
      const allowedBlock = (q.action === "note" ? (limits.note_busy_wait ?? 60_000) : 0) + RELEASE_SLACK_MS;
      if (relBlocked > allowedBlock) (strict ? v : notes.majors).push(V(`${where}: a ps_wait${strict2 && riding ? "" : "/ps_ask"} of the receiving session stayed open ${relBlocked} ms between the control being queued and being seen (limit ${allowedBlock} ms, pauses excluded); a control in flight must release the wait at once${strict ? "" : " (evidence before the fix-pass-5 harness: reported, not judged)"}`, { seq: q.ev.seq, blockedMs: relBlocked }));
    }
    // latency
    const budget = r.attEnded !== null ? Math.min(q.t + seenMax, r.attEnded) : q.t + seenMax;
    if (r.seenT === null) {
      if (r.swallowed) {
        // Fix pass 8 (T-D2): the driver swallowed this prompt on purpose, so no child can ever see it; the delivery itself is proved by the probe
        notes.notes.push(V(`${where}: the prompt ${r.swallowed.messageID} was swallowed by the driver on purpose (probe-prompts.jsonl swallowed:true); delivery proved by the probe, no latency to judge`, { seq: q.ev.seq }));
        continue;
      }
      if (r.attEnded !== null && r.attEnded <= q.t + seenMax) continue; // the child ended: nothing to see
      if (r.unseenWait > seenMax) v.push(V(`${where}: never seen by the child; ${r.unseenWait} ms passed (net of pauses), limit ${seenMax} ms`, { seq: q.ev.seq }));
      continue;
    }
    void budget;
    // Fix pass 7 (T-M2): a note / ask that rode a ps_ask (N3) is not late because that ps_ask was open; control_unseen must still go out in time.
    const askExcl = strict && riding ? r.askOpenMs : 0;
    const netAdj = r.net - askExcl;
    const unpausedRaw = r.rawLatency - r.paused;
    if (netAdj > seenMax) {
      v.push(V(`${where}: seen ${r.rawLatency} ms after queueing (${r.net} ms net of ${r.stall} ms model stall / ${r.paused} ms pause${askExcl ? `; ${askExcl} ms of an open ps_ask excluded` : ""}), limit ${seenMax} ms; no stall explains it`, { seq: q.ev.seq }));
    } else if (askExcl > 0 && unpausedRaw > unseenAfter + UNSEEN_SLACK_MS) {
      const sig = r.unseenSig;
      const msg = `${where}: seen ${r.rawLatency} ms after queueing; ${askExcl} ms of it is the child's open ps_ask (the control rides with its answer, N3)`;
      if (!sig) v.push(V(`${msg}, but the journal has no control_unseen signal within ${unseenAfter} ms + ${UNSEEN_SLACK_MS} ms watch cycle (pauses excluded)`, { seq: q.ev.seq, askOpenMs: askExcl }));
      else {
        notes.notes.push(V(`${msg}; control_unseen was raised`, { seq: q.ev.seq, askOpenMs: askExcl }));
        const a = q.att ? m.attempts.get(q.att) : null;
        const waited = a ? unpausedMs(m, a, q.t, sig.t) : sig.t - q.t;
        if (waited > unseenAfter + UNSEEN_SLACK_MS) v.push(V(`${where}: control_unseen came ${waited} ms after the control was queued (plugin-side bound ${unseenAfter} ms + ${UNSEEN_SLACK_MS} ms watch cycle, pauses excluded)`, { seq: sig.seq }));
      }
    } else if (r.rawLatency > seenMax) {
      const sig = r.unseenSig;
      const msg = `${where}: seen only ${r.rawLatency} ms after queueing; ${r.stall} ms of it is a model stall (message ${r.stallInfo?.message ?? "?"} was already open when the control arrived)`;
      if (!sig) notes.majors.push(V(`${msg}, and the journal has no control_unseen signal after ${unseenAfter} ms`, { seq: q.ev.seq, stallMs: r.stall }));
      else {
        notes.notes.push(V(`${msg}; control_unseen was raised`, { seq: q.ev.seq, stallMs: r.stall }));
        // C4-6 plugin-side bound: ONE control_unseen, raised after control_unseen_after (unpaused time) plus the watch cycle - not minutes later
        const a = q.att ? m.attempts.get(q.att) : null;
        const waited = a ? unpausedMs(m, a, q.t, sig.t) : sig.t - q.t;
        if (waited > unseenAfter + UNSEEN_SLACK_MS) v.push(V(`${where}: control_unseen came ${waited} ms after the control was queued (plugin-side bound ${unseenAfter} ms + ${UNSEEN_SLACK_MS} ms watch cycle, pauses excluded)`, { seq: sig.seq }));
      }
    }
    if (r.viaTool && r.nextStepT !== null && r.nextStepT - r.seenT > 5000) notes.notes.push(V(`tool-result path: ${where} was delivered at the tool return (+${r.seenT - q.t} ms); the child's next model step started ${r.nextStepT - r.seenT} ms later (model latency, not plugin latency)`, { seq: q.ev.seq }));
    if (r.stall > 0) notes.notes.push(V(`model stall excluded from control latency: ${where} ${r.stall} ms`, { stallMs: r.stall }));
    if (askExcl > 0) notes.notes.push(V(`open ps_ask excluded from control_seen_max (rides with the answer, N3): ${where} ${askExcl} ms`, { askOpenMs: askExcl }));
  }
  void legacyShape;
  return v;
}

// ---------------------------------------------------------------------------
// environment fingerprint (T-3)
// ---------------------------------------------------------------------------

export function fingerprint(m) {
  const ev = m.ev;
  const env = ev.meta.env ?? {};
  const pluginInit = /plugin init[^\n]*/.exec(ev.pluginLog ?? "")?.[0] ?? null;
  const omoLines = (ev.omoLog ?? "").split(/\r?\n/).filter(Boolean);
  const nonInteractive = omoLines.filter((l) => /\[non-interactive-env\]/.test(l));
  const sessions = new Set([...m.psSids]);
  const sessionsWithPrefix = new Set(nonInteractive.map((l) => /"sessionID":"(ses_[A-Za-z0-9]+)"/.exec(l)?.[1]).filter((s) => s && sessions.has(s)));
  // F2-4: the omO version that was really LOADED: the toast text "OhMyOpenCode x.y.z" in the event stream, the server log, or the omO log
  const loaded = new Set();
  for (const src of [JSON.stringify(ev.sse ?? []), ev.serverLog ?? "", ev.omoLog ?? ""]) for (const mm of src.matchAll(/OhMyOpenCode[ @]v?(\d+\.\d+\.\d+)/g)) loaded.add(mm[1]);
  // global skill directories that leaked into the run (duplicate-skill warnings of the server): the run was not hermetic
  const skillDirs = new Map();
  for (const mm of String(ev.serverLog ?? "").matchAll(/duplicate skill name" name=\S+ existing="([^"]+)" duplicate="([^"]+)"/g)) {
    for (const p of [mm[1], mm[2]]) {
      const dir = p.replace(/\\\\/g, "\\").replace(/[\\/][^\\/]+[\\/]SKILL\.md$/, "");
      const root = dir.replace(/[\\/][^\\/]+$/, "");
      skillDirs.set(root, (skillDirs.get(root) ?? 0) + 1);
    }
  }
  const omoVersion = env.omoVersion ?? ([...loaded][0] ?? null);
  return {
    opencodeVersion: env.opencodeVersion ?? ([...new Set(ev.sessions.map((s) => s.version).filter(Boolean))].join(",") || null),
    omoVersion,
    omoVersionSource: env.omoVersion ? "meta.env" : loaded.size ? "event stream / log (OhMyOpenCode x.y.z)" : null,
    omoLoaded: loaded.size > 0 || nonInteractive.length > 0,
    globalSkillSources: [...skillDirs.keys()],
    hermetic: skillDirs.size === 0,
    homeIsolated: ev.meta.homeIsolated === true,
    plugins: env.plugins ?? null,
    parallelSisyphusInit: pluginInit,
    omoLogLines: omoLines.length,
    omoNonInteractiveLines: nonInteractive.length,
    omoNonInteractiveSessions: sessionsWithPrefix.size,
    omoLogSource: ev.omoLogSource ?? null,
  };
}

// ---------------------------------------------------------------------------
// omO log access
// ---------------------------------------------------------------------------

const omoCache = new Map();
/** Lines of the live omO log files that mention one of `sids` (only used when the evidence has no excerpt). */
export function liveOmoLog(sids) {
  const set = [...sids];
  if (!set.length) return "";
  const out = [];
  for (const name of ["oh-my-opencode.log", "oh-my-opencode.log.1"]) {
    const file = path.join(os.tmpdir(), name);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    let c = omoCache.get(file);
    if (!c || c.mtime !== st.mtimeMs) {
      c = { mtime: st.mtimeMs, lines: fs.readFileSync(file, "utf8").split(/\r?\n/) };
      omoCache.clear();
      omoCache.set(file, c);
    }
    for (const l of c.lines) if (set.some((s) => l.includes(s))) out.push(l);
  }
  return out.join(String.fromCharCode(10));
}
