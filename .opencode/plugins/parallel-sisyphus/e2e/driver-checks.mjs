// "requires driver" hooks of the fix-pass-5 checker (checklist v2 chapter 9). The items below cannot be judged from an LLM scenario: the model would have
// to do the right thing by luck (a 3-level stop, a 6th resend, a 1,001-character control text ...). A deterministic driver (e2e/drivers/**, another agent)
// creates the situation through the tool functions and writes WHAT IT OBSERVED next to its normal evidence:
//
//   <driverEvidenceDir>/driver-evidence.json = { "driver": "DRV2", "items": { "<ID>": <facts>, ... } }
//
// `checkDriverEvidence(dir)` judges every item that is present (a judge reads only the facts it documents below, and the journal of the same dir when the
// item says so). An item that is required but absent is reported `missing`: the round is not complete without it (checklist 2.5, rule 3).
// Facts are plain JSON. Times are epoch milliseconds, durations milliseconds. The judges encode the checklist rows; they know nothing about the plugin code.
//
//   K5a  stop of a conducting child spreads down:  { stopQueuedAt, subStopAt:{task:t}, targetEndedAt, targetEndedHow, allDoneAt, subRunStates:{run:state},
//                                                     pausedTarget?:{queuedAt, abortedAt, handshake:boolean} }
//   K5b  cancel spreads down:                       { cancelQueuedAt, finalStates:{task:state}, startsAfterCancel:number }
//   K5c  budget:                                    { cases:[{ kind:"above_parent", error, ancestorCap }, { kind:"below_spent", newStartsBlocked, runningContinued, status }, { kind:"warn", at, spentAtWarn, cap, to, expectedTo }] }
//   K15  concurrent control priority:               { submitted:[action,...], processed:[action,...] }
//   N5   target "*":                                { results:[{task, ok}], liveChildren:[task], badActionError }
//   N1 N2 N3  parent text reaches the child:        { cases:[{ route:"tool_result"|"prompt"|"noReply"|"ps_wait"|"ps_ask", sentText, receivedText, label, instructionEndsAsk? }] }
//   R14  several Runs of one owner:                 { waitedRun, otherRunImmediateReleased:boolean, summaryLine:boolean, laterWaitReturnedIt:boolean }
//   R11b unreachable:                               { tries, ackMax, unreachableJournaled, toast }
//   R11d too long:                                  { length, error, journaled:boolean }
//   R11e rate limit:                                { sentInMinute, limit, rateLimited, retryAtShown, reportFlood, immediateLimited }
//   R9   done refused while a sub-run is live:      { attempted, error, subRunState, acceptedDone }
//   R12n nag paths and exemptions:                  { nagVia:"noReply"|"tool_result"|"prompt", ignoredToOverdue:number, exempt:{ awaitingParent, paused, subRunLive } }   (each exempt value: nagged boolean)
//   R13  orchestrator silence limit:                { limit, silentFor, stalledAt, startedWaitAt }
//   K6c  a ps_view is no resolution:                { viewAt, causeAt, escalateAfter, escalatedAt }
//   Q6 Q7 Q8 Q10 K7b X3 X5:                         see the judges
import fs from "node:fs";
import path from "node:path";
import { ESC_WINDOW_MS, runChecks } from "./checks.mjs";

const msgs = (...x) => x.filter(Boolean);
const num = (v) => typeof v === "number" && Number.isFinite(v);
const PRIORITY = { cancel: 0, stop: 1, pause: 2, resume: 3 };

/** id -> { driver, title, judge(facts) -> string[] (violation messages; empty = pass), needs: field names that must be present } */
export const DRIVER_ITEMS = {
  K5a: {
    driver: "DRV2",
    title: "stop spreads to the whole subtree first, the target ends after it (60 s cleanup), the whole thing takes ~120 s, the sub-run is cancelled not frozen",
    needs: ["stopQueuedAt", "subStopAt", "targetEndedAt", "subRunStates"],
    judge: (f) => {
      const v = [];
      for (const [task, t] of Object.entries(f.subStopAt ?? {})) if (num(t) && num(f.targetEndedAt) && t > f.targetEndedAt) v.push(`the stop reached the sub-task ${task} (${t}) after the target had ended (${f.targetEndedAt}); the stop spreads down first`);
      if (num(f.allDoneAt) && f.allDoneAt - f.stopQueuedAt > 120_000 + 5000) v.push(`the stop took ${f.allDoneAt - f.stopQueuedAt} ms for the whole subtree (about 120 s allowed)`);
      for (const [run, st] of Object.entries(f.subRunStates ?? {})) if (/^(frozen|running)$/.test(String(st))) v.push(`the sub-run ${run} is ${st} after the stop of its conducting child; a stop cancels the sub-run, it never freezes it`);
      if (f.pausedTarget && (f.pausedTarget.handshake === true || f.pausedTarget.abortedAt - f.pausedTarget.queuedAt > 5000)) v.push(`stop of a PAUSED target needed a handshake or took ${f.pausedTarget.abortedAt - f.pausedTarget.queuedAt} ms; it ends at once as aborted(stop)`);
      return v;
    },
  },
  K5b: {
    driver: "DRV2",
    title: "cancel makes the whole subtree cancelled and nothing starts afterwards",
    needs: ["finalStates", "startsAfterCancel"],
    judge: (f) => msgs(...Object.entries(f.finalStates ?? {}).filter(([, st]) => st !== "cancelled").map(([t, st]) => `${t} ended ${st}, not cancelled`), f.startsAfterCancel > 0 && `${f.startsAfterCancel} attempt(s) started after the cancel`),
  },
  K5c: {
    driver: "DRV2",
    title: "budget: above-parent refused without amounts, below-spent blocks new starts only, warn/exceeded go to the setter",
    needs: ["cases"],
    judge: (f) => {
      const v = [];
      for (const c of f.cases ?? []) {
        if (c.kind === "above_parent") {
          if (!/budget_above_parent/.test(String(c.error ?? ""))) v.push(`a budget above the ancestor cap was not refused with [budget_above_parent] (got ${JSON.stringify(c.error)})`);
          else if (c.ancestorCap !== undefined && String(c.error).includes(String(c.ancestorCap))) v.push(`the [budget_above_parent] text names the ancestor cap ${c.ancestorCap}`);
        } else if (c.kind === "below_spent") {
          if (c.newStartsBlocked !== true) v.push("a budget below what is already spent did not block new starts");
          if (c.runningContinued !== true) v.push("a budget below what is already spent stopped a running attempt (only new starts may be blocked)");
          if (c.status !== undefined && c.status !== "paused_budget") v.push(`the blocked run is ${c.status}, not paused_budget`);
        } else if (c.kind === "warn") {
          if (num(c.spentAtWarn) && num(c.cap) && c.spentAtWarn < c.cap * 0.8 - 1e-9) v.push(`budget_warn came at ${c.spentAtWarn} of ${c.cap}: before 80 %`);
          if (c.expectedTo !== undefined && c.to !== c.expectedTo) v.push(`budget_warn went to ${c.to}; it goes to ${c.expectedTo} (whoever set the cap)`);
        }
      }
      return v;
    },
  },
  K15: {
    driver: "DRV2",
    title: "simultaneous controls on one target are handled cancel > stop > pause > resume",
    needs: ["submitted", "processed"],
    judge: (f) => {
      const exp = [...(f.submitted ?? [])].sort((a, b) => (PRIORITY[a] ?? 9) - (PRIORITY[b] ?? 9));
      return JSON.stringify(exp) === JSON.stringify(f.processed ?? []) ? [] : [`processed ${JSON.stringify(f.processed)}; the priority order of ${JSON.stringify(f.submitted)} is ${JSON.stringify(exp)}`];
    },
  },
  N5: {
    driver: "DRV2",
    title: "target * reaches every unfinished child; only note stop pause resume cancel",
    needs: ["results", "liveChildren", "badActionError"],
    judge: (f) => {
      const got = new Set((f.results ?? []).map((r) => r.task));
      return msgs(...(f.liveChildren ?? []).filter((t) => !got.has(t)).map((t) => `target "*" skipped the unfinished child ${t}`), !f.badActionError && 'target "*" with another action (for example answer) was not refused');
    },
  },
  "N1-3": {
    driver: "DRV1",
    title: "a parent text reaches the child whole on the route that fits its state",
    needs: ["cases"],
    judge: (f) => {
      const v = [];
      for (const c of f.cases ?? []) {
        if (c.receivedText === undefined || String(c.receivedText).length < String(c.sentText ?? "").length) v.push(`${c.route}: the child received ${String(c.receivedText ?? "").length} of ${String(c.sentText ?? "").length} characters (no silent cut)`);
        if (!/\[부모 (지시|질문) #\d+\]/.test(String(c.label ?? c.receivedText ?? ""))) v.push(`${c.route}: no [부모 지시 #N] / [부모 질문 #N] label`);
        if (c.route === "ps_ask" && c.instructionEndsAsk === false) v.push("a stop/redirect left ps_ask waiting; the instruction must end the wait as its result");
      }
      return v;
    },
  },
  R14: {
    driver: "DRV1",
    title: "ps_wait(run_id) narrows the listed events, not the trigger",
    needs: ["otherRunImmediateReleased", "summaryLine", "laterWaitReturnedIt"],
    judge: (f) => msgs(f.otherRunImmediateReleased !== true && "an immediate event of ANOTHER run did not release ps_wait(run_id)", f.summaryLine !== true && "the released return has no one-line summary of the other run's event", f.laterWaitReturnedIt !== true && "the other run's event was lost: ps_wait() did not return it afterwards"),
  },
  R11b: {
    driver: "DRV1",
    title: "after ack_max unconfirmed sends: unreachable, journaled, toast",
    needs: ["tries", "ackMax", "unreachableJournaled", "toast"],
    judge: (f) => msgs(f.tries !== f.ackMax && `${f.tries} sends before unreachable; ack_max is ${f.ackMax}`, f.unreachableJournaled !== true && "no control.unreachable in the journal", f.toast !== true && "no TUI toast for the unreachable text"),
  },
  R11d: {
    driver: "DRV1",
    title: "an input over 1,000 characters is refused as [too_long], not cut",
    needs: ["length", "error", "journaled"],
    judge: (f) => msgs(f.length > 1000 && !/too_long/.test(String(f.error ?? "")) && `a ${f.length}-character text was not refused with [too_long] (got ${JSON.stringify(f.error)})`, f.length > 1000 && f.journaled === true && "a too long text was journaled/sent although it was refused"),
  },
  R11e: {
    driver: "DRV1",
    title: "more than 20 progress/message per minute: [rate_limited] with the retry time, report_flood to the parent, immediate kinds unlimited",
    needs: ["sentInMinute", "limit", "rateLimited", "retryAtShown", "reportFlood", "immediateLimited"],
    judge: (f) => msgs(f.sentInMinute > f.limit && f.rateLimited !== true && "the report over the per-minute limit was not refused with [rate_limited]", f.rateLimited && f.retryAtShown !== true && "[rate_limited] does not show the retry time", f.rateLimited && f.reportFlood !== true && "the parent got no report_flood event", f.immediateLimited === true && "an immediate report (done/blocked/...) was rate limited"),
  },
  R9: {
    driver: "DRV3",
    title: "done of a conducting child is refused with [subruns_active] while a sub-run is live",
    needs: ["attempted", "error", "acceptedDone"],
    judge: (f) => msgs(f.attempted !== true && "no done attempt was made", f.attempted && !/subruns_active/.test(String(f.error ?? "")) && `the done was refused with ${JSON.stringify(f.error)}, not [subruns_active]`, f.acceptedDone === true && "the done was accepted although a sub-run was live"),
  },
  R12n: {
    driver: "DRV3",
    title: "nag by noReply / tool result only; report_overdue from the 2nd ignored nag; exempt states are not nagged",
    needs: ["nagVia", "ignoredToOverdue", "exempt"],
    judge: (f) => msgs(f.nagVia === "prompt" && "the nag went as an ordinary prompt", f.ignoredToOverdue !== 2 && `report_overdue came after ${f.ignoredToOverdue} ignored nags; it starts with the 2nd`, ...Object.entries(f.exempt ?? {}).filter(([, nagged]) => nagged === true).map(([k]) => `a nag was sent in the exempt state ${k}`)),
  },
  R13: {
    driver: "DRV3",
    title: "a conducting child silent for orchestrator_max_silence is reported stalled to its parent",
    needs: ["limit", "stalledAt", "startedWaitAt"],
    judge: (f) => msgs(!num(f.stalledAt) && "no stalled event after the silence limit", num(f.stalledAt) && f.stalledAt - f.startedWaitAt < f.limit - 3000 && `stalled after ${f.stalledAt - f.startedWaitAt} ms; the limit is ${f.limit} ms`),
  },
  K6c: {
    driver: "DRV3",
    title: "a ps_view is no resolution: the cause still climbs after escalate_after",
    needs: ["viewAt", "causeAt", "escalateAfter", "escalatedAt"],
    judge: (f) => msgs(!num(f.escalatedAt) && "the cause did not climb although only a ps_view looked at it", num(f.escalatedAt) && f.escalatedAt - f.causeAt < f.escalateAfter - 3000 && `it climbed after ${f.escalatedAt - f.causeAt} ms, before escalate_after (${f.escalateAfter} ms)`),
  },
  Q6: {
    driver: "DRV4",
    title: "ps_wait(run_id): own subtree visible, others out_of_scope",
    needs: ["inScopeOk", "outOfScopeError"],
    judge: (f) => msgs(f.inScopeOk !== true && "ps_wait(run_id) of a run in the caller's subtree failed", !/out_of_scope/.test(String(f.outOfScopeError ?? "")) && "ps_wait(run_id) of a run outside the subtree was not [out_of_scope]"),
  },
  Q7: {
    driver: "DRV4",
    title: "inputs run_id:task: inside the subtree allowed, outside out_of_scope",
    needs: ["insideAccepted", "outsideError"],
    judge: (f) => msgs(f.insideAccepted !== true && "an inputs run_id:task inside the subtree was refused", !/out_of_scope/.test(String(f.outsideError ?? "")) && "an inputs run_id:task outside the subtree was not [out_of_scope]"),
  },
  Q8: {
    driver: "DRV4",
    title: "ps_view focus: top-level sessions only",
    needs: ["topLevelOk", "childError", "forkError"],
    judge: (f) => msgs(f.topLevelOk !== true && "focus failed for a top-level session that owns a Run", !f.childError && "focus was allowed for a child", !f.forkError && "focus was allowed for a fork"),
  },
  Q10: {
    driver: "DRV4",
    title: "error texts leak nothing from outside the caller's scope",
    needs: ["errors"],
    judge: (f) => {
      const v = [];
      const byName = new Map((f.errors ?? []).map((e) => [e.name, e]));
      for (const e of f.errors ?? []) {
        if (e.forbiddenFragments?.some((x) => String(e.text).includes(x))) v.push(`${e.name}: the text names "${e.forbiddenFragments.find((x) => String(e.text).includes(x))}", which is outside the caller's scope`);
        if (e.sameAs && byName.has(e.sameAs) && String(byName.get(e.sameAs).text) !== String(e.text)) v.push(`${e.name} differs from ${e.sameAs}: an unknown and a forbidden target must read the same`);
      }
      return v;
    },
  },
  K7b: {
    driver: "DRV4",
    title: "every relaxing plan is refused with its own code",
    needs: ["cases"],
    judge: (f) => (f.cases ?? []).filter((c) => !new RegExp(`\\[${c.expect}\\]`).test(String(c.error ?? ""))).map((c) => `${c.name}: expected [${c.expect}], got ${JSON.stringify(c.error)}`),
  },
  X3: {
    driver: "DRV4",
    title: "a human typing into a child tells its parent (user_message); ESC is user_interrupt, not errored",
    needs: ["userMessageToParent", "escRecordedAs"],
    judge: (f) => msgs(f.userMessageToParent !== true && "the parent got no user_message event", f.escRecordedAs !== "user_interrupt" && `an ESC without our abort was recorded as ${JSON.stringify(f.escRecordedAs)}, not user_interrupt`),
  },
  X5: {
    driver: "DRV4",
    title: "the shell of a child session has no server password / address",
    needs: ["envKeysSeen"],
    judge: (f) => (f.envKeysSeen ?? []).filter((k) => /^OPENCODE_SERVER_(PASSWORD|USERNAME)$/.test(k)).map((k) => `the child's shell environment still has ${k}`),
  },
};

/**
 * @param dir      a driver evidence dir (driver-evidence.json, optionally journal/ + db/ like every evidence dir)
 * @param opts     { required: [ids] - items the round needs from this dir, journal: true - also run the full checker on the dir's journal }
 */
export async function checkDriverEvidence(dir, { required = [], journal = false } = {}) {
  const file = path.join(dir, "driver-evidence.json");
  const out = { dir, driver: null, items: [], missing: [], ok: false, unknown: [] };
  let doc = null;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    out.error = fs.existsSync(file) ? `driver-evidence.json is not valid JSON: ${e.message}` : "driver-evidence.json is missing";
  }
  out.driver = doc?.driver ?? null;
  const items = doc?.items && typeof doc.items === "object" ? doc.items : {};
  for (const id of Object.keys(items)) {
    const def = DRIVER_ITEMS[id];
    if (!def) {
      out.unknown.push(id);
      continue;
    }
    const facts = items[id] ?? {};
    const lacking = def.needs.filter((k) => facts[k] === undefined);
    if (lacking.length) {
      out.items.push({ id, status: "fail", detail: `the driver did not record: ${lacking.join(", ")}`, violations: [`missing facts: ${lacking.join(", ")}`] });
      continue;
    }
    const violations = def.judge(facts);
    out.items.push({ id, status: violations.length ? "fail" : "pass", detail: violations.length ? violations.join("; ") : def.title, violations });
  }
  out.missing = required.filter((id) => !out.items.some((i) => i.id === id));
  if (journal && fs.existsSync(path.join(dir, "journal"))) {
    const rep = await runChecks(dir, {});
    out.journal = { verdict: rep.verdict, failed: rep.invariants.filter((i) => i.status === "fail" || i.status === "error").map((i) => i.id) };
  }
  out.ok = !out.error && !out.missing.length && out.items.every((i) => i.status === "pass") && (!out.journal || out.journal.verdict !== "CHECKER_ERROR");
  return out;
}

/** Which items each driver has to deliver (the lists of checklist chapter 9 "driver steps to add"). */
export const DRIVER_PLAN = {
  DRV1: ["N1-3", "R14", "R11b", "R11d", "R11e"],
  DRV2: ["K5a", "K5b", "K5c", "K15", "N5"],
  DRV3: ["R9", "R12n", "R13", "K6c"],
  DRV4: ["Q6", "Q7", "Q8", "Q10", "K7b", "X3", "X5"],
};

// ---------------------------------------------------------------------------
// Fix pass 8: the driver's own explanation of generic-invariant violations (kept as an EXTRA behind the checker's own rules)
// ---------------------------------------------------------------------------

/**
 * A driver's evidence is judged by the generic checker first (I11 knows the driver's ESC, I17 knows driver-calls.jsonl / probe-prompts.jsonl). What is left
 * can still be explained by what the driver did on purpose. This is the same filter drivers/common.mjs applies to its own verdict; it lives here so that
 * `checks.json` and the driver verdict carry ONE result (round 8: checks.json said INVALID while the driver verdict said PASS).
 *
 * @param report  runChecks() result
 * @param ctx     { meta, swallowed: [{sid, messageID}], callLog: [{output}], controlTextByCseq: Map<number,string>, journal: [event] }
 * @returns {{ explained: string[], unexplained: string[] }}  "<invariant id>: <message>" lines
 */
export function explainDriverViolations(report, { meta = {}, swallowed = [], callLog = [], controlTextByCseq = new Map(), journal = [] } = {}) {
  const swIds = swallowed.map((x) => x.messageID).filter(Boolean);
  const swSids = [...new Set(swallowed.map((x) => x.sid))];
  const explainedBySwallow = (v) => {
    const msg = String(v?.msg ?? "");
    return swIds.some((idv) => msg.includes(idv)) || (/never shows|never show|not in the DB|DB never/i.test(msg) && swSids.some((sidv) => msg.includes(sidv)));
  };
  // a parent's message the driver played into a child's tool RESULT (callTool) has no tool part in the DB; its text is in driver-calls.jsonl
  const scriptedOut = callLog.map((c) => String(c.output ?? "")).join("\n");
  const explainedByScript = (v) => {
    const m = /control #(\d+)/.exec(String(v?.msg ?? ""));
    const text = m ? controlTextByCseq.get(Number(m[1])) : undefined;
    return !!text && scriptedOut.includes(text.slice(0, 40));
  };
  // an ESC the script pressed on purpose (env.esc) is a person's abort: same session, the error within ESC_WINDOW_MS of the press, and the plugin
  // journaled user_interrupt for it. Without the time in the message or without the journal record it is NOT explained.
  const explainedByEsc = (v) => {
    const msg = String(v?.msg ?? "");
    if (!/MessageAbortedError/i.test(msg)) return false;
    const at = Date.parse(/\bat (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(msg)?.[1] ?? "");
    if (!Number.isFinite(at)) return false;
    return (meta.humanAborts ?? []).some((h) => msg.includes(h.sid) && Math.abs(h.t - at) <= ESC_WINDOW_MS && journal.some((e) => e.kind === "signal" && e.signal === "user_interrupt" && Math.abs((e.t ?? 0) - at) <= ESC_WINDOW_MS));
  };
  const explained = [];
  const unexplained = [];
  for (const inv of (report?.invariants ?? []).filter((i) => !i.pass && i.status !== "legacy")) {
    for (const v of inv.violations ?? []) (explainedBySwallow(v) || explainedByScript(v) || explainedByEsc(v) ? explained : unexplained).push(`${inv.id}: ${v.msg}`);
    if (!(inv.violations ?? []).length) unexplained.push(`${inv.id}: failed without a violation list`);
  }
  return { explained, unexplained };
}
