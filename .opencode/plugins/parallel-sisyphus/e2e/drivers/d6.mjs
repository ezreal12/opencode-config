// D6 supervision clocks of the child protocol (checklist v2, DRV3 part 2): R12 report nag, R13 orchestrator exceptions and silence cap.
// Separate from D3 because these clocks need their own limits (report_every 4 s, idle_grace 5 s, orchestrator_max_silence 9 s).
//
//   node e2e/drivers/d6.mjs --out <dir> [--port 14987]
//
// No model call at all: the probe swallows EVERY prompt of the supervisor (the children never get their first prompt, so they stay `working`
// without any turn), and the script sets the busy / idle state of each child with the same runtime events the plugin's event hook would send.
// The clocks, journal records and prompt calls are the supervisor's own; only the model's answers are missing. A real model made a child
// ask its parent in its first turn (a blocked ps_ask) and held the whole driver in a first run.
//
// R12 (5.24.3): a working child that has not reported for `report_every` is asked to report. The request goes out as a noReply message
//   only (never a normal prompt); the number of ignored requests shows in `ps_view status`; from the 3rd request (2 ignored) the parent gets the
//   info event report_overdue. Exempt: a child that waits for its parent's answer, a paused child, an orchestrator with a live sub-run.
// R13 (5.24.11, 5.24.14): an orchestrator with a live sub-run gets no idle reminder, no end-without-report, no nag, its timeout clock stops
//   while the sub-run is live, and after `orchestrator_max_silence` without a report of its own or a new event below it the parent gets `stalled`.
import { OWNER_AGENT, QUIET_LIMITS, STAY_PROMPT, callTool, cancelRunBestEffort, endOfSid, head, runDriver, startTree, synth } from "./common.mjs";

// R12 phase: report_every 4 s, everything else quiet. R13 phase (setLimits): idle_grace 5 s, report_grace 8 s, default_timeout 20 s, nags off.
const LIMITS = { ...QUIET_LIMITS, report_every: 4000, orchestrator_max_silence: 9000 };
const SUB_TIMEOUT = 600; // seconds: the sub-tasks of R13 must outlive the 20 s default_timeout

await runDriver({ id: "D6", defaultPort: 14987, limits: LIMITS }, async (env) => {
  await env.probes();
  await env.swallow("*");
  const leaf = (id, extra = {}) => ({ id, title: id, agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK", ...extra });
  const naggedOf = (sid) => env.evs("attempt.nagged").then(async (list) => {
    const att = (await env.events()).find((e) => e.kind === "attempt.session" && e.sid === sid)?.attempt;
    return list.filter((e) => e.attempt === att);
  });

  await env.step("R12: a busy child that does not report is nagged every report_every by noReply only; the ignore count shows in ps_view status; report_overdue from the 3rd request; the exempt cases get none", ["R12"], async () => {
    const O = await env.topSession("D6 R12 owner");
    await synth(env, O, "idle");
    // A: orchestrator with a live sub-run (exempt), B: plain busy child (nagged), C: waits for the parent's answer (exempt), D: paused (exempt)
    const T = await startTree(env, O, { extraTop: [leaf("C"), leaf("D")], subTasks: ["g1", "g2"] });
    const { A, B, C, D } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    // B's session receives the real noReply requests (stored, no model call) so that the DB can show the path; every other session stays swallowed
    await env.unswallow("*");
    await env.swallow(O, A, C, D, G1, G2);
    // C asks its parent and waits (awaiting)
    void callTool(env, "ps_ask", { text: "R12: 부모의 답을 기다린다" }, C, { timeoutMs: 180_000 }).catch(() => {});
    await env.waitUntil(async () => (await env.signals("question", (e) => e.run === T.runId && e.task === "C")).length > 0, { timeoutMs: 20_000, what: "C's question" });
    // D is paused
    const pr = await env.core("control", O, T.runId, "D", "pause", "R12 면제 시험");
    env.check("(setup) D is paused", pr.ok === true, JSON.stringify(pr));
    await env.sleep(2500);
    // everybody else is busy (inside a model call / a tool), so only an exemption keeps a nag away
    for (const s of [A, B, C, G1, G2]) await synth(env, s, "busy");
    const t0 = Date.now();
    await env.waitUntil(async () => (await naggedOf(B)).length >= 3, { timeoutMs: 40_000, everyMs: 300, what: "3 nags of B" });
    const nB = await naggedOf(B);
    env.check("B (busy, silent) was nagged at least 3 times", nB.length >= 3, `${nB.length}`);
    const gaps = nB.slice(1).map((e, i) => e.t - nB[i].t);
    env.check("the requests come every report_every (4 s, -0.3 s / +2.5 s)", gaps.every((g) => g >= 3700 && g <= 6500), JSON.stringify(gaps));
    env.check("the ignore count grows 0, 1, 2 (journal attempt.nagged.ignored)", JSON.stringify(nB.slice(0, 3).map((e) => e.ignored)) === "[0,1,2]", JSON.stringify(nB.map((e) => e.ignored)));
    const overdue = await env.signals("report_overdue", (e) => e.task === "B" && e.run === T.runId);
    env.check("report_overdue (info class) went to the parent from the 3rd request (2 requests ignored), not before", overdue.length >= 1 && overdue[0].cls === "info" && overdue[0].t >= nB[2].t - 50 && overdue[0].t <= nB[2].t + 1500 && !overdue.some((e) => e.t < nB[2].t - 50), JSON.stringify(overdue.map((e) => [e.cls, e.t - nB[2].t])));
    // path: noReply only
    const bPrompts = (await env.prompts(B)).filter((x) => /진행 상황을 ps_report/.test(x.text));
    env.check("every request is a prompt call with noReply=true (no normal prompt carries it)", bPrompts.length >= 3 && bPrompts.every((x) => x.noReply === true), JSON.stringify(bPrompts.map((x) => x.noReply)));
    const msgs = await env.messages(B);
    const stored = msgs.filter((m) => m.role === "user" && /진행 상황을 ps_report/.test(m.text));
    env.check("the requests are stored in the child's session and no assistant message answers any of them (nothing was started)", stored.length >= 3 && !msgs.some((m) => m.role === "assistant" && stored.some((s) => s.id === m.parent)), `${stored.length} stored`);
    const sent = (await env.evs("sent", (e) => e.sid === B && e.purpose === "nag"));
    env.check("journal: the requests are the supervisor's FIXED text (sent purpose=nag)", sent.length >= 3, `${sent.length}`);
    const status = await callTool(env, "ps_view", { run_id: T.runId, mode: "status" }, O);
    env.check("ps_view status shows B's ignored requests (무시N)", /무시[1-9]/.test(status), head(status, 400));
    // exemptions
    for (const [name, sid] of [["A (orchestrator with a live sub-run)", A], ["C (waits for the parent's answer)", C], ["D (paused)", D]]) {
      env.check(`exempt: ${name} was never nagged`, (await naggedOf(sid)).length === 0, `${(await naggedOf(sid)).length} nags`);
    }
    env.fact("R12n", { nagVia: bPrompts.every((x) => x.noReply === true) ? "noReply" : "prompt", ignoredToOverdue: nB[2].ignored, exempt: { awaitingParent: (await naggedOf(C)).length > 0, paused: (await naggedOf(D)).length > 0, subRunLive: (await naggedOf(A)).length > 0 } });
    env.check("exempt: nobody got a normal-prompt nag", (await env.prompts()).filter((x) => /진행 상황을 ps_report/.test(x.text) && x.noReply === false).length === 0, "a nag went as a normal prompt");
    // a report restarts the clock and resets the count
    await env.core("report", B, { kind: "progress", text: "R12: 보고함" });
    await env.sleep(2500);
    const status2 = await callTool(env, "ps_view", { run_id: T.runId, mode: "status" }, O);
    const node = ((await env.core("view", O, { mode: "status", runId: T.runId }))?.data?.nodes ?? []).find((n) => n.key === `${T.runId}:B`);
    env.check("after B reports, its ignore count is back to 0", node?.ignored === 0, JSON.stringify(node));
    void t0;
    void status2;
    // clean up C's ask
    await env.core("control", O, T.runId, "C", "answer", "R12 끝");
    await cancelRunBestEffort(env, O, T.runId);
  });

  await env.step("R13: an orchestrator with a live sub-run gets no idle reminder / no end-without-report / no timeout; a plain idle leaf next to it gets all of them; orchestrator_max_silence sends ONE stalled to the parent, restarted by an event below", ["R13"], async () => {
    // report_every off for this phase: a nag is not the subject and its report_overdue would count as an "event below" (the nag test is R12)
    await env.setLimits({ report_every: 3_600_000, idle_grace: 5000, report_grace: 8000, default_timeout: 20_000 }, "R13 phase: nags off (not the subject, and report_overdue would count as an event below), idle reminders and the timeout clock on");
    await env.swallow("*"); // R12 opened B for real noReply messages; from here nothing is delivered again
    const O = await env.topSession("D6 R13 owner");
    await synth(env, O, "idle");
    const T = await startTree(env, O, { subTasks: ["g1", "g2"], subTaskExtra: { timeout_s: SUB_TIMEOUT } });
    const { A, B } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    const start = (await env.evs("attempt.started", (e) => e.run === T.runId && e.task === "A"))[0].t;
    // A and B are idle (their turn is over); the sub-tasks stay busy so that neither they nor the sub-run end by themselves
    await synth(env, A, "idle");
    await synth(env, B, "idle");
    // the sub-tasks stay "busy" so that neither they nor the sub-run end by themselves (they are not the subject)
    for (const s of [G1, G2]) await synth(env, s, "busy");
    // t0+6 s: a new event below A restarts A's silence clock
    await env.sleep(6000);
    await env.core("report", G1, { kind: "progress", text: "R13: 하위 사건이 침묵을 끊는다" });
    const eventBelowAt = Date.now();
    // B (a plain leaf, idle, no sub-run) is judged: reminder at idle_grace, ended_without_report after report_grace
    const bEnd = await env.waitUntil(async () => (await env.evs("attempt.ended", (e) => e.how === "ended_without_report" && e.run === T.runId))[0], { timeoutMs: 40_000, everyMs: 300, what: "B ended_without_report" });
    const bRemind = (await env.evs("attempt.reminded", (e) => e.run === T.runId)).map((e) => e.attempt);
    env.check("control: the plain idle leaf B was reminded and ended without report", bRemind.length >= 1 && bEnd.how === "ended_without_report", JSON.stringify([bRemind, bEnd.how]));
    const noAfterA = async () => {
      const evs = await env.events();
      const attA = evs.find((e) => e.kind === "attempt.session" && e.sid === A)?.attempt;
      return { reminded: evs.filter((e) => e.kind === "attempt.reminded" && e.attempt === attA), endedNoReport: evs.filter((e) => e.kind === "attempt.ended" && e.attempt === attA), nagged: evs.filter((e) => e.kind === "attempt.nagged" && e.attempt === attA), timeout: evs.filter((e) => e.kind === "signal" && e.signal === "timeout" && e.task === "A" && e.run === T.runId) };
    };
    // the tree is quiet, A is idle (real) with a live sub-run; wait past default_timeout (20 s) AND past idle_grace + report_grace
    await env.sleep(Math.max(0, start + 22_000 - Date.now()));
    const a1 = await noAfterA();
    env.check("A: no idle reminder (idle for > idle_grace + report_grace with a live sub-run)", a1.reminded.length === 0, JSON.stringify(a1.reminded));
    env.check("A: not ended without report", a1.endedNoReport.length === 0, JSON.stringify(a1.endedNoReport));
    env.check("A: no nag", a1.nagged.length === 0, `${a1.nagged.length}`);
    env.check("A: no timeout although more than default_timeout (20 s) has passed since it started (the clock stands while the sub-run is live)", a1.timeout.length === 0 && Date.now() - start > 20_000, `${Date.now() - start} ms, ${a1.timeout.length} timeout signals`);
    // silence cap: one stalled, 9 s after the event below (not 9 s after the start)
    const stalledList = async () => env.signals("stalled", (e) => e.task === "A" && e.run === T.runId);
    const stalled = await env.tryWait(async () => (await stalledList())[0], { timeoutMs: 30_000, everyMs: 300, what: "stalled" });
    env.check("orchestrator_max_silence: the parent got a stalled event for A", !!stalled, "no stalled");
    env.check("... 9 s after the LAST event below (the progress at +6 s restarted the clock), not 9 s after the start", !stalled || (stalled.t - eventBelowAt >= 8500 && stalled.t - eventBelowAt <= 9000 + 2500), `${stalled ? stalled.t - eventBelowAt : "?"} ms after the event below, ${stalled ? stalled.t - start : "?"} ms after start`);
    env.check("... and its text says A waits for sub-runs and was silent", !stalled || /waiting for sub-runs, silent for \d+s/.test(String(stalled.note)), JSON.stringify(stalled));
    await env.sleep(4000);
    env.check("... exactly once", (await stalledList()).length === 1, `${(await stalledList()).length}`);
    env.fact("R13", { limit: 9000, silentFor: stalled ? stalled.t - eventBelowAt : null, stalledAt: stalled?.t ?? null, startedWaitAt: eventBelowAt });
    // end the sub-run: the time spent waiting for it is not work time, so no timeout follows although the wall clock is far past 20 s
    await env.core("control", A, T.sub.runId, "", "cancel", "R13: sub-run over");
    await env.tryWait(async () => (await env.snap(T.sub.runId)).state === "cancelled", { timeoutMs: 15_000 });
    await env.sleep(6000);
    const a2 = await noAfterA();
    env.check("after the sub-run is over: still no timeout (work time = elapsed - sub-run waiting time is small)", a2.timeout.length === 0 && (await endOfSid(env, A))?.reason !== "timeout", `${a2.timeout.length} timeout signals, ended=${JSON.stringify(await endOfSid(env, A))}`);
    env.check("the exception ends with the sub-run: the idle A is now reminded like any other child", a2.reminded.length >= 1, JSON.stringify(a2.reminded));
    await cancelRunBestEffort(env, O, T.runId);
  });
});
