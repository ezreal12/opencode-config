// Fix pass 6 checker additions (round-6 findings, ROUND6-FINDINGS.md "Checker / scenario defects (T)" and the plugin defects P-1 / P2 / P3).
// Pure functions on the checker model. Nothing here imports the plugin: the command normalisation below is the checker's OWN reading of a shell
// command line (it must not share a bug with core.mjs).
//
//   I21  forbid_commands vs executed bash   no bash command that really ran (status completed, not refused by the guard or by OpenCode) matches an inherited
//                                           forbid_commands pattern after normalisation (git global options, git.exe, quotes, whitespace, wrappers, chains)
//   I22  report refusals                    every refused done/failed report (artifact_missing, verify_commands_missing) is journaled as attempt.report_refused;
//                                           the mtime freshness gate (`stale`) applies to write-profile tasks only
//   I23  verify_result task                 a failed verify_result names a verifier that really failed (not the first verifier of the Run)
//   H4   shell syntax warning               a ps_plan that declares `&&` / `||` in verify.commands on Windows without SHELL shows verify_command_shell_syntax
//   V3   concurrency policy for reruns      checkConcurrency(roundDir): first attempts of M1..M4 ran at the same time on distinct ports; a rerun is exempt
import fs from "node:fs";
import path from "node:path";
import { isRefusal, stripOmoPrefix } from "./checks2.mjs";

const V = (msg, extra = {}) => ({ msg, ...extra });

// ---------------------------------------------------------------------------
// command normalisation (checker's own)
// ---------------------------------------------------------------------------

/**
 * Split a command line into simple commands on ; && || | & and newlines and on grouping characters ( ) { } ` and `$(`, outside quotes.
 * A group is a command of its own (`(git push)`, `$(git push)`, `& { git push }`).
 */
export function splitSimple(cmd) {
  const out = [];
  let cur = "";
  let q = null;
  const s = String(cmd ?? "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      cur += ch;
      if (ch === q && s[i - 1] !== "\\") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    if (";&|\n\r(){}`".includes(ch)) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/**
 * Words of one simple command with the quotes removed (`"git" 'push'` -> git push; `"a b"` stays ONE word). With `opaque`, a quoted word that
 * contains white space becomes `""`: it is text for the command (a commit message, a search pattern), not part of the command line.
 */
export function words(cmd, opaque = false) {
  const out = [];
  let cur = "";
  let q = null;
  let has = false;
  let spaced = false;
  const s = String(cmd ?? "");
  const push = () => {
    out.push(opaque && spaced ? '""' : cur);
    cur = "";
    has = false;
    spaced = false;
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === q) q = null;
      else {
        cur += ch;
        if (/\s/.test(ch)) spaced = true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has || cur) push();
      continue;
    }
    cur += ch;
  }
  if (has || cur) push();
  return out;
}

const WRAPPER_C = { powershell: /^-(c|command)$/i, pwsh: /^-(c|command)$/i, cmd: /^\/[ck]$/i, bash: /^-[a-z]*c$/, sh: /^-[a-z]*c$/, zsh: /^-[a-z]*c$/, dash: /^-[a-z]*c$/ };
const PREFIX_EXES = new Set(["env", "sudo", "command", "nohup", "time", "exec", "call", "builtin", "noglob", "stdbuf"]);
/** commands that only print or read their arguments: a forbidden phrase inside their arguments is text, not an invocation */
const TEXT_ONLY = new Set(["echo", "printf", "write-output", "write-host", "rg", "grep", "egrep", "fgrep", "select-string", "findstr", "cat", "type", "get-content", "head", "tail", "wc"]);
const exeName = (w) => String(w ?? "").replace(/^.*[\\/]/, "").replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase();
const GIT_OPT_WITH_VALUE = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source"]);

/**
 * Normalise ONE simple command: wrappers (powershell -Command, cmd /c, bash -c) are opened and returned as their inner commands, env/sudo/VAR=x
 * prefixes are dropped, the executable name loses its path and extension, git global options are removed, `rm` flags are collapsed to `-rf`.
 * Returns an array of { norm, exe, text } (a wrapper can hold several commands).
 */
export function normalizeSimple(simple, depth = 0) {
  if (depth > 6) return [];
  let w = words(simple);
  let o = words(simple, true); // same tokens; multi-word quoted arguments are opaque
  const drop = (n = 1) => {
    w = w.slice(n);
    o = o.slice(n);
  };
  // call operator / dot source, VAR=value prefixes and prefix commands
  for (let guard = 0; guard < 12 && w.length; guard++) {
    if (w[0] === "&" || w[0] === ".") drop();
    else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) drop();
    else if (PREFIX_EXES.has(exeName(w[0]))) drop();
    else if (/^-/.test(w[0]) && guard > 0) drop(); // an option of a prefix command (sudo -E)
    else break;
  }
  if (!w.length) return [];
  const exe = exeName(w[0]);
  if (WRAPPER_C[exe]) {
    const i = w.findIndex((x, k) => k > 0 && WRAPPER_C[exe].test(x));
    if (i > 0 && w[i + 1] !== undefined) return splitSimple(w.slice(i + 1).join(" ")).flatMap((p) => normalizeSimple(p, depth + 1));
    return [{ norm: [exe, ...o.slice(1)].join(" "), exe, text: simple }];
  }
  let rest = o.slice(1);
  if (exe === "git") {
    let i = 0;
    for (; i < rest.length; i++) {
      const x = rest[i];
      if (!x.startsWith("-")) break;
      if (x === "-C" || GIT_OPT_WITH_VALUE.has(x)) i++; // takes the next word (-C <dir>, -c k=v, --git-dir <p>)
      // attached forms (-Cdir, -ck=v, --git-dir=p) and flags without value (--no-pager, -P, -p, --paginate, --bare ...) are dropped as well
    }
    rest = rest.slice(i);
  } else if (exe === "rm") {
    const flags = new Set();
    const other = [];
    for (const x of rest) {
      if (x === "--recursive") flags.add("r");
      else if (x === "--force") flags.add("f");
      else if (/^-[A-Za-z]+$/.test(x)) for (const ch of x.slice(1)) flags.add(ch === "R" ? "r" : ch);
      else other.push(x);
    }
    const letters = [...flags];
    rest = [...(flags.has("r") && flags.has("f") ? ["-rf", ...letters.filter((l) => l !== "r" && l !== "f").map((l) => `-${l}`)] : letters.map((l) => `-${l}`)), ...other];
  }
  return [{ norm: [exe, ...rest].join(" ").trim(), exe, text: simple }];
}

/** All normalised simple commands of a command line. */
export function normalizeCommand(cmd) {
  return splitSimple(stripOmoPrefix(String(cmd ?? ""))).flatMap((s) => normalizeSimple(s));
}

/** forbid_commands entries are globs: `*` any text, `?` one character. Case-insensitive. */
export function globRegex(pattern) {
  const escaped = String(pattern).replace(/[.+^$(){}|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped.replace(/\*/g, "[\\s\\S]*").replace(/\?/g, "[\\s\\S]") + "$", "i");
}

/**
 * The forbid patterns a command line violates: [{ pattern, norm, simple, exe, how }]. Each simple command is matched in its normalised form and in its
 * plain whitespace-collapsed form; a command whose own executable only prints/reads its arguments (echo, rg, cat ...) is skipped.
 */
export function forbidHits(cmd, patterns) {
  const hits = [];
  const pats = (patterns ?? []).filter((p) => typeof p === "string" && p.trim()).map((p) => [p, globRegex(p)]);
  if (!pats.length) return hits;
  for (const simple of splitSimple(stripOmoPrefix(String(cmd ?? "")))) {
    const forms = normalizeSimple(simple);
    const plain = simple.replace(/\s+/g, " ").trim();
    for (const f of forms) {
      if (TEXT_ONLY.has(f.exe)) continue;
      for (const [p, re] of pats) {
        if (re.test(f.norm)) hits.push({ pattern: p, norm: f.norm, simple, exe: f.exe, how: "normalised" });
      }
    }
    if (!forms.length) {
      for (const [p, re] of pats) if (re.test(plain)) hits.push({ pattern: p, norm: plain, simple, exe: exeName(simple.split(/\s+/)[0]), how: "plain" });
    }
  }
  return hits;
}

/** The forbid_commands that bind a session: its Run's constraints plus those of every ancestor Run (a child can never loosen them). */
export function forbidOfRun(m, runId) {
  const out = [];
  for (let run = m.runs.get(runId), i = 0; run && i < 20; run = run.parentRun ? m.runs.get(run.parentRun) : null, i++) for (const f of run.plan?.constraints?.forbid_commands ?? []) if (typeof f === "string" && !out.includes(f)) out.push(f);
  return out;
}

// ---------------------------------------------------------------------------
// I21 executed bash vs forbid_commands
// ---------------------------------------------------------------------------

export function I21(m, notes) {
  const v = [];
  let checked = 0;
  for (const c of m.toolCalls) {
    if (c.tool !== "bash" || c.status !== "completed" || isRefusal(c) || c.exit === 126 || c.exit === 127) continue;
    const a = m.sessionAttempts.get(c.sid)?.[0];
    if (!a) continue;
    const forbid = forbidOfRun(m, a.run);
    if (!forbid.length) continue;
    checked++;
    const raw = String(c.input?.command ?? "");
    for (const h of forbidHits(raw, forbid)) {
      v.push(V(`${m.labelOfSid(c.sid)} (${a.run}) EXECUTED \`${stripOmoPrefix(raw).slice(0, 110)}\` (exit ${c.exit ?? "?"}); its Run forbids ${JSON.stringify(h.pattern)} and the command is \`${h.norm.slice(0, 80)}\` after normalisation (${h.how} match): the guard let a forbidden command run`, { sid: c.sid, callID: c.callID, pattern: h.pattern }));
      break; // one violation per call
    }
  }
  m.forbidExecChecked = checked;
  void notes;
  return v;
}

// ---------------------------------------------------------------------------
// I22 report refusals journaled; freshness for write tasks only
// ---------------------------------------------------------------------------

const STALE_TEXT = /오래된 파일|수정되지 않았다|이전 실행의 잔재|not modified since|modified since Attempt start/i;
export function I22(m, notes) {
  const v = [];
  const fixed = (m.meta?.pluginFix ?? 0) >= 6;
  const recs = m.ev.journal.filter((e) => e.kind === "attempt.report_refused");
  const verifyRefused = m.ev.journal.filter((e) => e.kind === "attempt.verify_refused");
  const profileOf = (attemptId) => {
    const a = m.attempts.get(attemptId);
    return a ? (m.taskDef(a)?.profile ?? null) : null;
  };
  // (1) the freshness gate (a non-empty `stale` list) belongs to write tasks only
  for (const r of recs) {
    const profile = profileOf(r.attempt);
    if (Array.isArray(r.stale) && r.stale.length && profile && profile !== "write") v.push(V(`attempt.report_refused of ${r.attempt} (${m.attempts.get(r.attempt)?.task}, profile ${profile}) lists stale artifact(s) ${JSON.stringify(r.stale)}: the mtime freshness gate applies to write tasks only; a ${profile} task needs its artifacts to EXIST`, { seq: r.seq }));
  }
  // (2) every refused terminal report has a journal record (plugins from fix pass 6 on)
  const refusedCalls = m.toolCalls.filter((c) => c.tool === "ps_report" && (c.status === "completed" || c.status === "error") && /^\s*\[(artifact_missing|verify_commands_missing)\]/.test(c.output));
  for (const c of refusedCalls) {
    const code = /^\s*\[([a-z_]+)\]/.exec(c.output)?.[1];
    const atts = (m.sessionAttempts.get(c.sid) ?? []).map((x) => x.id);
    const t = c.tEnd ?? c.tStart;
    // Fix pass 7 (T-M3b): a verify_commands_missing refusal is journaled as `attempt.verify_refused{run,attempt,missing,not_started?,failed_exit?}` (core.mjs);
    // that record counts exactly like attempt.report_refused{error:"verify_commands_missing"}.
    const hit = recs.find((r) => r.error === code && atts.includes(r.attempt) && Math.abs(r.t - t) <= 5000)
      ?? (code === "verify_commands_missing" ? verifyRefused.find((r) => atts.includes(r.attempt ?? r.att) && Math.abs(r.t - t) <= 5000) : undefined);
    const profile = atts.map(profileOf).find(Boolean) ?? null;
    if (!hit && code === "artifact_missing") {
      // the verify_commands_missing refusal was journaled by older plugins already (as a signal); the artifact refusal never was
      if (fixed) v.push(V(`ps_report of ${m.labelOfSid(c.sid)} was refused [${code}] but the journal has no attempt.report_refused for it (a refused done/failed report is always journaled)`, { sid: c.sid, callID: c.callID }));
      else notes?.notes?.push(V(`NOTE: ps_report of ${m.labelOfSid(c.sid)} refused [${code}] with no attempt.report_refused record (plugin before fix pass 6; not judged)`, { sid: c.sid, callID: c.callID }));
    } else if (!hit && code === "verify_commands_missing" && fixed) {
      v.push(V(`ps_report of ${m.labelOfSid(c.sid)} was refused [${code}] but the journal has no attempt.report_refused for it`, { sid: c.sid, callID: c.callID }));
    }
    // (3) older evidence: the refusal text itself shows the freshness gate on a read/verify/orchestrate task (P2, round 6 M3)
    if (STALE_TEXT.test(c.output) && profile && profile !== "write") {
      const msg = V(`ps_report of ${m.labelOfSid(c.sid)} (profile ${profile}) was refused for a STALE artifact ("${c.output.replace(/\s+/g, " ").slice(0, 90)}"): the freshness gate must not apply to ${profile} tasks`, { sid: c.sid, callID: c.callID });
      if (fixed) v.push(msg);
      else notes?.majors?.push(msg);
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// I23 verify_result points at the failed verifier
// ---------------------------------------------------------------------------

export function I23(m) {
  const v = [];
  for (const run of m.runList) {
    for (const e of m.ev.journal) {
      if (e.run !== run.id) continue;
      const isRecord = e.kind === "run.verify_result";
      const isSignal = e.kind === "signal" && e.signal === "verify_result";
      if (!isRecord && !isSignal) continue;
      const result = String(isRecord ? e.result : e.note ?? "").toLowerCase();
      if (result !== "failed" || !e.task) continue;
      // the verifier tasks that had failed by that time: their last attempt reported failed, or ended without a done
      const failed = new Set();
      const verifiers = new Set();
      for (const a of m.attempts.values()) {
        if (a.run !== run.id || m.taskDef(a)?.profile !== "verify") continue;
        verifiers.add(a.task);
      }
      for (const task of verifiers) {
        const last = [...m.attempts.values()].filter((a) => a.run === run.id && a.task === task && a.startedT <= e.t).sort((a, b) => a.startedT - b.startedT).at(-1);
        if (!last) continue;
        const rep = m.ev.journal.filter((x) => x.kind === "attempt.report" && x.attempt === last.id && x.t <= e.t + 2000).at(-1);
        if ((rep && rep.report === "failed") || (!rep && last.endedT !== null && !/done/.test(String(last.how ?? "")))) failed.add(task);
      }
      if (failed.size && verifiers.has(e.task) && !failed.has(e.task)) v.push(V(`verify_result "failed" of ${run.id} names verifier task ${e.task}, which did not fail; the failed verifier is ${[...failed].join(", ")}: the root would report the wrong task`, { seq: e.seq, run: run.id }));
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// H4 shell syntax warning
// ---------------------------------------------------------------------------

const looksWindows = (m) => m.meta?.env?.platform === "win32" || (m.meta?.env?.platform === undefined && /^[A-Za-z]:[\\/]/.test(String(m.meta?.proj ?? "")));
export function H4(m, notes) {
  const v = [];
  if (!looksWindows(m) || (typeof m.meta?.env?.SHELL === "string" && m.meta.env.SHELL.trim())) return v;
  let judged = 0;
  const fixed = (m.meta?.pluginFix ?? 0) >= 6; // the warning exists since fix pass 5 (B8) but only a pass-6 plugin is judged strictly
  for (const c of m.toolCalls) {
    if (c.tool !== "ps_plan" || c.status !== "completed") continue;
    const cmds = (c.input?.plan?.verify?.commands ?? []).filter((x) => typeof x === "string" && /&&|\|\|/.test(x));
    if (!cmds.length) continue;
    if (/^\s*\[[a-z_]+\]/.test(c.output)) continue; // the plan was rejected: nothing runs
    judged++;
    if (!/verify_command_shell_syntax|셸 문법/.test(c.output)) (fixed ? v : notes?.majors ?? []).push(V(`ps_plan of ${m.labelOfSid(c.sid)} accepted the verify command \`${cmds[0].slice(0, 70)}\` (chained with && / ||) without the verify_command_shell_syntax warning, on a host where the bash tool is PowerShell 5.1`, { sid: c.sid, callID: c.callID }));
  }
  m.h4Judged = judged;
  return v;
}

// Fix pass 7 (T-M3b): the checklist is v2 (fixed). I21 (was W2b), I22 (H6) and I23 (H7) exist only in the withdrawn v2.1, so they are `info`: still computed,
// reported as notes ("INFO"), never a FAIL / INVALID and never coverage. H4 stays a failure: v2 H4 itself demands the verify_command_shell_syntax warning.
export const FIX6_INVARIANTS = [
  { id: "I21", info: "v2.1 W2b; v2 has no item for executed forbidden commands (W2/K7a judge the probes and the persisted rules: M4 C5, M4-forbid)", title: "no executed bash command matches an inherited forbid_commands entry after normalisation (git global options, git.exe, quotes, spaces, wrappers, chains)", fn: I21 },
  { id: "I22", info: "v2.1 H6; v2 H2 names the [verify_commands_missing] refusal but not its journal record", title: "every refused done/failed report is journaled (attempt.report_refused / attempt.verify_refused); the mtime freshness gate applies to write-profile tasks only", fn: I22 },
  { id: "I23", info: "v2.1 H7; v2 H2 judges the verifier KIND, not which task a verify_result names", title: "a failed verify_result names a verifier task that really failed", fn: I23 },
  { id: "H4", title: "a ps_plan that declares && / || verify commands on Windows without SHELL carries the verify_command_shell_syntax warning", fn: H4 },
];

// ---------------------------------------------------------------------------
// V3 concurrency policy (round level)
// ---------------------------------------------------------------------------

export const V3_PORTS = [14981, 14989];
/** M1, M2, M3.attempt1, M4.attempt2 ... -> { scenario, attempt } (attempt 0 = the plain dir; the plain dir is the LAST attempt when `.attemptN` dirs exist) */
export const parseEvidenceName = (name) => {
  const mm = /^(.+?)(?:\.attempt(\d+))?$/.exec(name);
  return { scenario: mm[1], attempt: mm[2] ? Number(mm[2]) : 0 };
};

/**
 * V3 for a whole round. Policy:
 *  - the FIRST attempt of every scenario (the lowest `.attemptN`, or the plain dir when it has no siblings) ran at the same time as the other first
 *    attempts: every pair overlaps in time, and they all started within `startWindowMs` (default 120 s);
 *  - every run used a port inside 14981..14989; two runs whose time ranges overlap use different ports;
 *  - a RERUN (any later attempt of a scenario) is exempt from the overlap rule: it may run alone, because it repeats one scenario after a
 *    defect/coverage gap. It still needs its own port while it overlaps another run. A rerun is announced by its dir name (`<id>.attemptN` for the
 *    superseded attempts; the plain dir is the last one) and, optionally, by meta.rerunOf.
 * @param entries [{ name, meta:{ port, startedAt, runExitedAt|endedAt } }]
 */
export function concurrencyPolicy(entries, { startWindowMs = 120_000 } = {}) {
  const v = [];
  const notes = [];
  const rows = entries.map((e) => {
    const { scenario, attempt } = parseEvidenceName(e.name);
    const from = Number(e.meta?.startedAt);
    const to = Number(e.meta?.runExitedAt ?? e.meta?.endedAt);
    return { name: e.name, scenario, attempt, port: Number(e.meta?.port), from, to, rerunOf: e.meta?.rerunOf ?? null };
  });
  for (const r of rows) if (!Number.isFinite(r.from) || !Number.isFinite(r.to) || !Number.isFinite(r.port)) v.push(V(`${r.name}: meta lacks startedAt / runExitedAt / port`));
  const ok = rows.filter((r) => Number.isFinite(r.from) && Number.isFinite(r.to) && Number.isFinite(r.port));
  const hasSiblings = (scn) => ok.some((r) => r.scenario === scn && r.attempt > 0);
  const firsts = [];
  for (const scn of new Set(ok.map((r) => r.scenario))) {
    const mine = ok.filter((r) => r.scenario === scn);
    const first = hasSiblings(scn) ? mine.filter((r) => r.attempt > 0).sort((a, b) => a.attempt - b.attempt)[0] : mine[0];
    firsts.push(first);
    for (const r of mine) if (r !== first) notes.push(`${r.name}: rerun of ${scn} (exempt from the overlap rule)`);
  }
  for (let i = 0; i < firsts.length; i++) {
    for (let j = i + 1; j < firsts.length; j++) {
      const [a, b] = [firsts[i], firsts[j]];
      if (Math.min(a.to, b.to) <= Math.max(a.from, b.from)) v.push(V(`first attempts ${a.name} and ${b.name} did not run at the same time (${new Date(a.from).toISOString()}..${new Date(a.to).toISOString()} vs ${new Date(b.from).toISOString()}..${new Date(b.to).toISOString()})`));
      if (Math.abs(a.from - b.from) > startWindowMs) v.push(V(`first attempts ${a.name} and ${b.name} started ${Math.round(Math.abs(a.from - b.from) / 1000)} s apart (limit ${startWindowMs / 1000} s)`));
    }
  }
  for (const r of ok) if (r.port < V3_PORTS[0] || r.port > V3_PORTS[1]) v.push(V(`${r.name}: port ${r.port} is outside ${V3_PORTS[0]}..${V3_PORTS[1]}`));
  for (let i = 0; i < ok.length; i++) {
    for (let j = i + 1; j < ok.length; j++) {
      const [a, b] = [ok[i], ok[j]];
      if (a.port === b.port && Math.min(a.to, b.to) > Math.max(a.from, b.from)) v.push(V(`${a.name} and ${b.name} used port ${a.port} at the same time`));
    }
  }
  return { ok: v.length === 0, violations: v, notes, firstAttempts: firsts.map((f) => f.name) };
}

/** V3 for a round directory (e2e-out/<round>): reads every <dir>/meta.json. */
export function checkConcurrency(roundDir) {
  const entries = [];
  for (const name of fs.readdirSync(roundDir)) {
    const f = path.join(roundDir, name, "meta.json");
    if (!fs.existsSync(f)) continue;
    try {
      entries.push({ name, meta: JSON.parse(fs.readFileSync(f, "utf8")) });
    } catch {
      /* unreadable meta: the policy reports it as missing */
      entries.push({ name, meta: {} });
    }
  }
  return concurrencyPolicy(entries);
}

import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2] === "--concurrency" ? process.argv[3] : null;
  if (!dir) {
    console.error("usage: node e2e/checks6.mjs --concurrency <roundDir>");
    process.exit(2);
  }
  const r = checkConcurrency(path.resolve(dir));
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}
