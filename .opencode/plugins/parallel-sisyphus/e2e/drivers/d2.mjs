// D2 pause (design 7, 5.24.12 + 5.24.15): 3-level tree pause/resume, tool refusal while paused, a pending permission
// request that is rejected (never approved), a starting Attempt, a human/omO message during the pause (pause_leak),
// stacked pauses, stop of a paused target, pause surviving a restart.
// W8 (checklist v2, DRV2): K5a stop through the sub-tree (forced + handshake + ps_wait/ps_ask release), K5b cancel, K5c budget,
// K15 same-tick priority, N5 target "*", K3b clocks the checker cannot see.
//
//   node e2e/drivers/d2.mjs --out <dir> [--port 14986]
import { OWNER_AGENT, QUIET_LIMITS, STAY_PROMPT, api, assistantCount, callTool, head, runDriver, startReadRun, startTree, synth } from "./common.mjs";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import path from "node:path";

// escalate_after is read once when the supervisor starts (it cannot be changed at run time): 4 s here for the K3b clock test
// stop_grace / ask_timeout / note_busy_wait are short for the W8 part (K5a window = 2 x 6 s, K3b clocks of 4-6 s); escalate_after is read once at start
const LIMITS = { ...QUIET_LIMITS, global_limit: 15, escalate_after: 4000, stop_grace: 6000, ask_timeout: 6000, note_busy_wait: 4000 };

await runDriver({ id: "D2", defaultPort: 14986, limits: LIMITS, seed: { "probe/k13.txt": "K13_SENTINEL_9F3A\n" } }, async (env) => {
  // FIX8: the prompt/toast probe is installed FIRST, so the TUI toast of the pause_leak step (K11) is captured too
  await env.probes();
  const O = await env.topSession("D2 owner");
  await env.realTurn(O, "OK만 답하라.", { agent: OWNER_AGENT });

  // ---- a 3-level tree: O -> {A (orchestrate), B} ; A -> {g1, g2} ----
  const plan = {
    objective: "D2 pause tree",
    max_concurrent: 2,
    tasks: [
      { id: "A", title: "지휘", agent: "OpenCode-Builder", profile: "orchestrate", write_scope: ["src/**"], prompt: STAY_PROMPT, done_when: "OK" },
      { id: "B", title: "곁가지", agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK" },
    ],
  };
  const planned = await env.core("plan", O, plan);
  env.check("top plan accepted", planned.ok, JSON.stringify(planned));
  const started = await env.core("start", O, planned.planId);
  const runId = started.runId;
  const sid = {};
  await env.waitUntil(async () => {
    for (const e of await env.events()) if (e.kind === "attempt.session" && e.run === runId) {
      const a = (await env.events()).find((x) => x.kind === "attempt.started" && x.attempt === e.attempt);
      if (a) sid[a.task] = e.sid;
    }
    return sid.A && sid.B;
  }, { what: "A and B sessions" });
  const sub = await startReadRun(env, sid.A, { tasks: ["g1", "g2"], prompt: STAY_PROMPT }); // A plays the middle agent
  const subRun = sub.runId;
  const G1 = sub.sids.g1;
  const G2 = sub.sids.g2;
  await env.sleep(3000); // let the minimal turns finish
  const treeSids = [sid.A, G1, G2];

  await env.step("pause: marks the subtree, refuses tools, leaves siblings alone", ["K2"], async () => {
    const res = await env.core("control", O, runId, "A", "pause", "점검 중");
    env.check("pause accepted", res.ok, JSON.stringify(res));
    const evs = await env.events();
    env.check("pause_requested is journaled before the aborts took effect", evs.filter((e) => e.kind === "pause_requested").length >= 3, `marks=${evs.filter((e) => e.kind === "pause_requested").length}`);
    for (const s of treeSids) {
      const g = await env.core("guard", s, "read", { filePath: env.proj + "/README.md" });
      env.check(`guard refuses every tool in paused session ${s.slice(-6)}`, g.allow === false, JSON.stringify(g));
    }
    env.check("sibling B is not paused", (await env.core("guard", sid.B, "read", { filePath: env.proj + "/README.md" })).allow === true);
    const before = await Promise.all(treeSids.map((s) => assistantCount(env, s)));
    await env.sleep(4000);
    const after = await Promise.all(treeSids.map((s) => assistantCount(env, s)));
    env.check("no new assistant message in the paused subtree after the settle time", JSON.stringify(before) === JSON.stringify(after), `${before} -> ${after}`);
  });

  await env.step("a second pause by the same caller is already_paused; resume by a non-holder is not_paused/still_paused", ["K10"], async () => {
    const again = await env.core("control", O, runId, "A", "pause", "");
    env.check("the same caller pausing twice gets already_paused", again.ok === false || (again.results ?? []).some((r) => /already_paused/.test(String(r.error))), JSON.stringify(again));
    const res = await env.core("control", O, runId, "B", "resume", "");
    env.check("resume of a target that is not paused gets not_paused", res.ok === false || (res.results ?? []).some((r) => /not_paused/.test(String(r.error))), JSON.stringify(res));
  });

  await env.step("a message during the pause starts a turn that is aborted again and journaled as pause_leak", ["K11"], async () => {
    await env.human(G1, "이어서 해줘 (사람 입력)");
    await env.waitUntil(async () => (await env.events()).some((e) => e.kind === "pause_leak"), { timeoutMs: 40_000, what: "pause_leak" });
    env.check("pause_leak is in the journal", true);
    await env.waitUntil(() => !env.sse.state.busy.has(G1), { timeoutMs: 30_000, what: "G1 idle again" });
    env.check("the leaked turn ended (aborted)", true);
    // FIX8 (K11): the person is told (TUI toast), the parent gets an info event, the second abort is journaled with its reason
    const leak = (await env.events()).filter((e) => e.kind === "pause_leak").at(-1);
    const toast = (await env.toasts()).find((x) => x.t >= leak.t - 3000 && /일시정지/.test(x.message));
    env.check("K11: a TUI toast told the person that the parent paused this session (probe installed before the step)", !!toast && toast.variant === "warning", JSON.stringify((await env.toasts()).slice(-3)));
    const leakSig = (await env.signals("pause_leak", (e) => e.attempt === leak.attempt))[0];
    env.check("K11: the parent got the pause_leak reference event (class info, does not wake)", !!leakSig && leakSig.cls === "info" && leakSig.wake === false, JSON.stringify(leakSig));
    const reabort = (await env.events()).find((e) => e.kind === "abort_requested" && e.attempt === leak.attempt && e.reason === "pause_leak");
    env.check("K11: the leaked turn was aborted again (abort_requested reason=pause_leak, after the leak record)", !!reabort && reabort.seq > leak.seq, JSON.stringify(reabort));
  });

  await env.step("pause survives a supervisor restart", ["K12"], async () => {
    // T-1 cleanup (fix pass 10): the second supervisor writes to a SINK journal (like the K12 step below) and sends/aborts nothing. Before, it wrote
    // supervisor_resumed / interrupted records and duplicate seq numbers into the real journal, which is the evidence of this run.
    const coreUrl = pathToFileURL(path.join(env.proj, ".opencode", "plugins", "parallel-sisyphus", "core.mjs")).href;
    const out = await env.call(
      `const { createSupervisor } = await import(args[0]);
       const sent = [];
       const rt = Object.create(g.runtime);
       rt.prompt = async (sid, text, opts = {}) => { sent.push({ sid, noReply: !!opts.noReply }); return { messageID: opts.messageID ?? null }; };
       rt.abort = async () => {};
       rt.createSession = async () => { throw new Error("blocked: the replay supervisor never creates a session"); };
       const appended = [];
       const jr = { append: (key, ev) => { appended.push(ev); return true; }, loadAll: () => g.journal.loadAll(), size: () => 0 };
       const c2 = createSupervisor({ runtime: rt, clock: g.clock, journal: jr, fs: { exists: () => true }, limits: args[2], directory: args[1], projectRoot: args[1], dataDirs: { journalDir: args[3], dataDir: args[3] }, rand: () => 0.5 });
       await c2.recover(g.journal.loadAll());
       const verdicts = args[4].map((s) => c2.guard(s, "read", { filePath: args[1] + "/README.md" }));
       return { verdicts, sent, sinkWrites: appended.length, sinkKinds: [...new Set(appended.map((e) => e.kind))] };`,
      [coreUrl, env.proj, LIMITS, env.outDir + "/journal", treeSids],
      { timeoutMs: 30_000 },
    );
    const verdicts = out.verdicts;
    env.check("after recover every session of the subtree is still paused", verdicts.every((v) => v.allow === false), JSON.stringify(verdicts));
    env.check("(honesty) the replay supervisor sent nothing to a real session and wrote only to its sink", (out.sent ?? []).length === 0 && out.sinkWrites > 0, `sent ${(out.sent ?? []).length}, sink writes ${out.sinkWrites} ${JSON.stringify(out.sinkKinds)}`);
    const evsNow = await env.events();
    const seqList = evsNow.map((e) => e.seq).filter((x) => x != null);
    env.check("the REAL journal has no supervisor_resumed record and no duplicate seq number from the replay (T-1 cleanup)", !evsNow.some((e) => e.kind === "supervisor_resumed") && new Set(seqList).size === seqList.length, `${evsNow.filter((e) => e.kind === "supervisor_resumed").length} supervisor_resumed, ${seqList.length - new Set(seqList).size} duplicate seq`);
  });

  await env.step("stacked pauses: the upper holder's resume does not release the lower holder's pause", ["K10", "K4a"], async () => {
    const low = await env.core("control", sid.A, subRun, "g1", "pause", "");
    env.check("A can pause its own child g1 on top of O's pause", low.ok, JSON.stringify(low));
    const res = await env.core("control", O, runId, "A", "resume", "");
    env.check("O resumes A", res.ok, JSON.stringify(res));
    await env.sleep(1500);
    env.check("A runs again", (await env.core("guard", sid.A, "read", { filePath: env.proj + "/README.md" })).allow === true);
    env.check("g1 is still paused by A's own entry", (await env.core("guard", G1, "read", { filePath: env.proj + "/README.md" })).allow === false);
    env.check("g2 is released", (await env.core("guard", G2, "read", { filePath: env.proj + "/README.md" })).allow === true);
    const texts = await Promise.all([sid.A, G2].map((s) => api(env, "GET", `/session/${encodeURIComponent(s)}/message`).then((r) => JSON.stringify(r.json))));
    env.check("the resumed sessions got the fixed resume text on the same session (history kept)", texts.every((t) => /재개/.test(t)), "no resume phrase");
    const still = await env.core("control", sid.A, subRun, "g1", "resume", "");
    env.check("A's resume of g1 releases the last entry", still.ok, JSON.stringify(still));
  });

  await env.step("stop of a paused target needs no handshake and ends the attempt as aborted(stop)", ["K5a"], async () => {
    await env.core("control", O, runId, "A", "pause", "");
    await env.sleep(1500);
    const t = Date.now();
    const res = await env.core("control", O, runId, "A", "stop", "");
    env.check("stop accepted", res.ok, JSON.stringify(res));
    await env.waitUntil(async () => (await env.events()).some((e) => e.kind === "attempt.ended" && e.how && /stop|abort/.test(String(e.how) + String(e.reason))), { timeoutMs: 20_000, what: "attempt ended by stop" });
    env.check("it ended well before the 60 s stop grace", Date.now() - t < 20_000, `${Date.now() - t} ms`);
    {
      const evs = await env.events();
      const attA = evs.find((e) => e.kind === "attempt.session" && e.sid === sid.A)?.attempt;
      const ended = evs.filter((e) => e.kind === "attempt.ended" && e.attempt === attA).at(-1);
      env.fact("K5a", { pausedTarget: { queuedAt: evs.find((e) => e.kind === "control.queued" && e.action === "stop" && e.cseq === res.cseq)?.t ?? t, abortedAt: ended?.t ?? Date.now(), handshake: evs.some((e) => e.kind === "delivering" && e.control === true && (e.cseqs ?? []).includes(res.cseq)), how: `${ended?.how}/${ended?.reason}` } });
    }
  });

  await env.step("a pending permission request is rejected by rejectAllPermissions and the command never runs", ["K13"], async () => {
    const P = await env.topSession("D2 permission", { permission: [{ permission: "bash", pattern: "*", action: "ask" }] });
    await env.human(P, "bash 도구로 `echo PERMISSION_PROBE_RAN` 를 실행해라.");
    const pending = await env.waitUntil(async () => (await env.runtime("pendingPermissions")).find((r) => r.sessionID === P), { timeoutMs: 300_000, what: "permission request" });
    env.check("the request is pending", !!pending);
    const res = await env.runtime("rejectAllPermissions", P);
    env.check("rejectAllPermissions rejected exactly it", res.rejected === 1, JSON.stringify(res));
    env.check("nothing is pending afterwards", !(await env.runtime("pendingPermissions")).some((r) => r.sessionID === P));
    await env.waitUntil(() => !env.sse.state.busy.has(P), { timeoutMs: 60_000, what: "P idle" });
    const dump = JSON.stringify((await api(env, "GET", `/session/${encodeURIComponent(P)}/message`)).json);
    env.check("the command did not run (no completed bash part with the probe output)", !/"status":"completed"[^}]*PERMISSION_PROBE_RAN/.test(dump) && !/PERMISSION_PROBE_RAN\\n/.test(dump));
  });

  await env.step("an Attempt that is only queued when the pause arrives never gets its first prompt", ["K14"], async () => {
    const O2 = await env.topSession("D2 queued");
    const mk = (id) => ({ id, title: id, agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK" });
    const planned2 = await env.core("plan", O2, { objective: "D2 queue", max_concurrent: 2, tasks: [mk("q1"), mk("q2"), mk("q3"), mk("q4")] });
    env.check("plan with 4 tasks and 2 slots accepted", planned2.ok, JSON.stringify(planned2));
    const st = await env.core("start", O2, planned2.planId);
    const pr = await env.core("control", O2, st.runId, "*", "pause", "");
    env.check("pause of '*' accepted (targets include queued tasks)", pr.ok, JSON.stringify(pr));
    const count = async () => (await env.events()).filter((e) => e.kind === "attempt.session" && e.run === st.runId).length;
    const n1 = await count();
    await env.sleep(5000);
    env.check("no further session was created while paused", (await count()) === n1, `${n1} -> ${await count()}`);
    const rs = await env.core("control", O2, st.runId, "*", "resume", "");
    env.check("resume accepted", rs.ok, JSON.stringify(rs));
    // q1 and q2 hold both slots and the quiet limits keep them "working": the script finishes q1 as its child would
    const first = (await env.events()).find((e) => e.kind === "attempt.session" && e.run === st.runId);
    await env.core("report", first.sid, { kind: "done", text: "q1 끝" });
    await env.waitUntil(async () => (await count()) >= 3, { timeoutMs: 120_000, what: "queued tasks start after resume" });
    env.check("queued tasks start after the resume", true);
  });

  // =====================================================================================================================
  // W8 additions (checklist v2 DRV2). Every step makes its own owner + tree and cancels it at the end (leaf slots are global).
  // =====================================================================================================================
  const attemptOfSid = async (sid) => (await env.events()).find((e) => e.kind === "attempt.session" && e.sid === sid)?.attempt;
  const endOfSid = async (sid) => {
    const att = await attemptOfSid(sid);
    return (await env.events()).filter((e) => e.kind === "attempt.ended" && e.attempt === att).at(-1) ?? null;
  };
  const cancelRunBestEffort = async (owner, runId) => {
    try { await env.core("control", owner, runId, "", "cancel", "driver cleanup"); } catch { /* best effort */ }
  };
  const bigStop = { stop_grace: 6000 };
  const sumCost = async (pred) => (await env.events()).filter((e) => e.kind === "attempt.cost" && pred(e)).reduce((s, e) => s + (e.cost ?? 0), 0);

  // free the leaf slots the earlier steps still hold
  await env.step("(setup) cancel the runs of the earlier steps", async () => {
    for (const e of await env.evs("run.created")) await cancelRunBestEffort(e.owner, e.run);
    await env.sleep(2500);
  });

  // ---- K5a: stop reaches the sub-tree first; forced path (nobody answers) -----------------------------------------------
  await env.step("K5a forced: stop of an orchestrate child goes to every sub-task first and at the same time; the child follows after the sub-tasks; total about 2 x the cleanup window; no freeze", ["K5a"], async () => {
    const grace = bigStop.stop_grace;
    const O1 = await env.topSession("D2 K5a forced owner");
    const T = await startTree(env, O1);
    const { A } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    await env.swallow(A, G1, G2); // nobody answers the stop prompt: the clocks decide
    const t0 = Date.now();
    const res = await env.core("control", O1, T.runId, "A", "stop", "");
    env.check("stop of the orchestrate child accepted", res.ok === true, JSON.stringify(res));
    const aEnd = await env.waitUntil(() => endOfSid(A), { timeoutMs: 60_000, everyMs: 300, what: "A ended" });
    const gEnds = [await endOfSid(G1), await endOfSid(G2)];
    const evs = await env.events();
    const deliv = (sid) => evs.filter((e) => e.kind === "delivering" && e.control === true && e.to === sid).sort((a, b) => a.seq - b.seq)[0];
    const [d1, d2, dA] = [deliv(G1), deliv(G2), deliv(A)];
    env.check("both sub-tasks and the child got a stop message (journal: delivering)", !!d1 && !!d2 && !!dA, JSON.stringify([d1?.seq, d2?.seq, dA?.seq]));
    env.check("the sub-tasks' stop left BEFORE the child's own (5.24.5: the sub-run first)", d1 && d2 && dA && Math.max(d1.seq, d2.seq) < dA.seq, JSON.stringify([d1?.seq, d2?.seq, dA?.seq]));
    env.check("... and to all sub-tasks at the same time (within 3 s of each other)", d1 && d2 && Math.abs(d1.t - d2.t) < 3000, `${d1 && d2 ? Math.abs(d1.t - d2.t) : "?"} ms`);
    const cascade = evs.filter((e) => e.kind === "control.queued" && e.action === "stop" && e.via === "cascade" && [G1, G2].includes(e.to));
    env.check("the sub-task stops are marked via:cascade in the journal", cascade.length === 2, `${cascade.length}`);
    env.check("the sub-tasks ended by the forced abort (aborted/stop) when the window was over", gEnds.every((e) => e && e.how === "aborted" && e.reason === "stop"), JSON.stringify(gEnds.map((e) => e && [e.how, e.reason])));
    env.check("the child ended aborted(stop)", aEnd.how === "aborted" && aEnd.reason === "stop", JSON.stringify([aEnd.how, aEnd.reason]));
    const lastG = Math.max(...gEnds.map((e) => e?.t ?? 0));
    env.check("the child's own window starts only after the sub-tasks are over (>= 0.7 x window after their end)", aEnd.t - lastG >= grace * 0.7, `${aEnd.t - lastG} ms after the sub-tasks`);
    env.check("the whole handshake is about two windows (<= 2 x window + 6 s: the 120 s of 5.24.15 at full scale)", aEnd.t - t0 <= 2 * grace + 6000, `${aEnd.t - t0} ms`);
    const after = await env.events();
    env.check("NO freeze: no pause_added scope=frozen, no frozen run state, no frozen subtree_unresolved", !after.some((e) => (e.kind === "pause_added" && e.scope === "frozen") || (e.kind === "run.state" && e.state === "frozen") || (e.kind === "signal" && e.signal === "subtree_unresolved" && e.frozen)), "a frozen record exists");
    env.fact("K5a", {
      stopQueuedAt: after.find((e) => e.kind === "control.queued" && e.action === "stop" && e.to === A)?.t ?? t0,
      subStopAt: { g1: d1?.t, g2: d2?.t },
      targetEndedAt: aEnd.t,
      targetEndedHow: `${aEnd.how}/${aEnd.reason}`,
      allDoneAt: Math.max(aEnd.t, ...gEnds.map((e) => e?.t ?? 0)),
      subRunStates: { [T.sub.runId]: (await env.snap(T.sub.runId)).state },
    });
    await cancelRunBestEffort(O1, T.runId);
    await env.unswallow(A, G1, G2);
  });

  // ---- K5a handshake: ps_wait / ps_ask release (N2, N3), the child reports, the sub-run is cancelled (not frozen) ----------
  await env.step("K5a handshake: a child inside ps_wait gets the stop as the ps_wait result, a sub-task inside ps_ask gets it as the ps_ask result; the child's failed report cancels the sub-run", ["K5a", "N2", "N3"], async () => {
    const O2b = await env.topSession("D2 K5a handshake owner");
    const T = await startTree(env, O2b);
    const { A } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    await env.swallow(G2); // G2 gets the stop as a prompt that nobody answers
    // G1 asks the child A (a question event), A reads it with ps_wait and then waits again
    const askP = callTool(env, "ps_ask", { text: "계속해도 되나요?" }, G1, { timeoutMs: 120_000 });
    await env.waitUntil(async () => (await env.signals("question", (e) => e.run === T.sub.runId)).length > 0, { timeoutMs: 20_000, what: "question event" });
    const first = await callTool(env, "ps_wait", { run_id: T.sub.runId, timeout_s: 5 }, A);
    env.check("A reads the question with ps_wait (the setup of this step)", /question|계속해도/.test(first), head(first));
    const waitP = callTool(env, "ps_wait", { run_id: T.sub.runId, timeout_s: 100 }, A, { timeoutMs: 120_000 });
    await env.sleep(1200);
    const t0 = Date.now();
    const res = await env.core("control", O2b, T.runId, "A", "stop", "");
    env.check("stop accepted and delivered through the ps_wait of the child (delivered:ps_wait)", res.ok === true && res.delivered === "ps_wait", JSON.stringify(res));
    const waitOut = await waitP;
    const askOut = await askP;
    env.check("N2: A's ps_wait returned at once with reason=parent_message", /reason=parent_message/.test(waitOut) && Date.now() - t0 < 5000, head(waitOut, 300));
    env.check("N2: the instruction is in the result in full with its label [부모 지시 #N] (the stop sentence is not cut)", /\[부모 지시 #\d+\]/.test(waitOut) && /Stop as soon as it is safe: finish your current step, then call ps_report with kind failed \(or done if the work is complete\)\./.test(waitOut), head(waitOut, 400));
    env.check("N3: G1's ps_ask ended with the instruction as the result, not with 'no answer (timeout)'", /\[부모 지시 #\d+\]/.test(askOut) && !/답 없음\(시간 초과\)/.test(askOut) && /stop 지시다/.test(askOut), head(askOut, 400));
    const evs = await env.events();
    const toolDeliveries = evs.filter((e) => e.kind === "delivering" && e.control === true && e.path === "tool" && [A, G1].includes(e.to));
    env.check("journal: both stops travelled on the tool-result path", [A, G1].every((sid) => toolDeliveries.some((e) => e.to === sid)), JSON.stringify(toolDeliveries.map((e) => [e.to.slice(-6), e.path])));
    // the child answers the stop by reporting: the sub-run is cancelled, not frozen
    const rep = await env.core("report", A, { kind: "failed", text: "stop 받음, 하위를 접는다" });
    env.check("A's failed report is accepted", rep.ok !== false, JSON.stringify(rep));
    const cancelled = await env.tryWait(async () => (await env.events()).some((e) => e.kind === "run.state" && e.run === T.sub.runId && e.state === "cancelled"), { timeoutMs: 15_000, what: "sub-run cancelled" });
    const after = await env.events();
    const subStates = after.filter((e) => e.kind === "run.state" && e.run === T.sub.runId).map((e) => e.state);
    env.check("K5a: the sub-run of the stopped child is cancelled (a stop-ended orchestrator does not freeze its sub-run)", !!cancelled, `sub-run states: ${subStates.join(" -> ")}`);
    env.check("... and nothing was frozen", !after.some((e) => (e.kind === "pause_added" && e.scope === "frozen") || (e.kind === "run.state" && e.state === "frozen")), "frozen record: pause_added scope=frozen / run.state frozen after the failed report of the stopped child");
    const gEnd = await env.tryWait(() => endOfSid(G2), { timeoutMs: 8_000, what: "G2 ended" });
    env.check("the sub-task that never answered was ended by the cancel (aborted)", gEnd?.how === "aborted", JSON.stringify(gEnd));
    env.fact("K5a", { subRunStates: { ...(env.facts.K5a?.subRunStates ?? {}), [T.sub.runId]: (await env.snap(T.sub.runId)).state } });
    await cancelRunBestEffort(O2b, T.runId);
    await env.unswallow(G2);
  });

  // ---- K5b: cancel of a task and of the whole Run cascades -------------------------------------------------------------------
  await env.step("K5b: cancel of one task takes its whole sub-tree; cancel of the Run takes everything; nothing starts afterwards", ["K5b"], async () => {
    const O3 = await env.topSession("D2 K5b owner");
    const extra = { id: "C", title: "C", agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK", after: ["B"] };
    const T = await startTree(env, O3, { extraTop: [extra], subTasks: ["g1", "g2", "g3", "g4"], subMax: 2 });
    const { A, B } = T.sid;
    const started = async () => (await env.evs("attempt.started", (e) => e.run === T.runId || e.run === T.sub.runId)).length;
    const res = await env.core("control", O3, T.runId, "A", "cancel", "");
    env.check("cancel of the orchestrate task accepted", res.ok === true, JSON.stringify(res));
    await env.waitUntil(async () => (await env.events()).some((e) => e.kind === "run.state" && e.run === T.sub.runId && e.state === "cancelled"), { timeoutMs: 30_000, what: "sub-run cancelled" });
    const evs = await env.events();
    const subTasksCancelledOrEnded = ["g1", "g2", "g3", "g4"].every((t) => {
      const sid = T.sub.sids[t];
      if (sid) return evs.some((e) => e.kind === "attempt.ended" && e.attempt === evs.find((x) => x.kind === "attempt.session" && x.sid === sid)?.attempt);
      return evs.some((e) => e.kind === "task.cancelled" && e.run === T.sub.runId && e.task === t);
    });
    env.check("every sub-task is over: the running ones aborted, the queued ones cancelled", subTasksCancelledOrEnded, "a sub-task is still alive");
    const aEnd = await endOfSid(A);
    env.check("A ended aborted(cancel)", aEnd?.how === "aborted" && aEnd?.reason === "cancel", JSON.stringify(aEnd));
    env.check("B (a sibling) is untouched and still working", !(await endOfSid(B)), "B ended");
    const n1 = await started();
    const runRes = await env.core("control", O3, T.runId, "", "cancel", "");
    env.check("cancel of the whole Run (no target) accepted", runRes.ok === true, JSON.stringify(runRes));
    await env.waitUntil(async () => (await env.events()).some((e) => e.kind === "run.state" && e.run === T.runId && e.state === "cancelled"), { timeoutMs: 30_000, what: "run cancelled" });
    const bEnd = await endOfSid(B);
    env.check("B ended aborted(cancel) and C (waiting for B) was cancelled", bEnd?.how === "aborted" && (await env.evs("task.cancelled", (e) => e.run === T.runId && e.task === "C")).length > 0, JSON.stringify(bEnd));
    await env.sleep(3500);
    env.check("no attempt started after the cancel (0 new starts)", (await started()) === n1, `${n1} -> ${await started()}`);
    {
      const finalStates = {};
      for (const r of [T.runId, T.sub.runId]) for (const task of (await env.snap(r)).tasks ?? []) finalStates[`${r === T.runId ? "" : "sub:"}${task.id}`] = task.state;
      env.fact("K5b", { cancelQueuedAt: (await env.evs("control.queued", (e) => e.action === "cancel" && e.run === T.runId && e.task === "A"))[0]?.t, finalStates, startsAfterCancel: (await started()) - n1 });
    }
  });

  // ---- K5c: budget ---------------------------------------------------------------------------------------------------------------
  await env.step("K5c: budget_above_parent (no money in the text); a cap below the spend stops NEW starts only; warn/exceeded go to the one who set the cap", ["K5c"], async () => {
    const O4 = await env.topSession("D2 K5c owner");
    const T = await startTree(env, O4, { topExtra: { budget: { max_cost_usd: 5 } }, subTasks: ["g1", "g2", "g3", "g4"], subMax: 2 });
    const { A } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    await env.waitUntil(async () => [A, G1, G2].every((s) => !env.sse.state.busy.has(s)), { timeoutMs: 240_000, what: "first turns over" });
    await env.waitUntil(async () => (await sumCost((e) => e.run === T.sub.runId)) > 0 && (await sumCost((e) => e.run === T.runId)) > 0, { timeoutMs: 120_000, what: "costs in the journal" });
    // The wake prompts the supervisor sends A and O (done / budget events) would make them run real turns and spend more while the test
    // compares caps with the spend: nothing may answer from here on. Their first turns have settled.
    await env.sleep(3500);
    await env.swallow(A, O4, T.sid.B, G1, G2);
    await env.sleep(2500);
    const spentSub = () => sumCost((e) => e.run === T.sub.runId);
    const spentTaskA = async () => {
      const evs = await env.events();
      const attA = new Set(evs.filter((e) => e.kind === "attempt.started" && e.run === T.runId && e.task === "A").map((e) => e.attempt));
      return evs.filter((e) => e.kind === "attempt.cost" && (attA.has(e.attempt) || e.run === T.sub.runId)).reduce((s, e) => s + (e.cost ?? 0), 0);
    };
    const S = await spentTaskA();
    const Ssub = await spentSub();
    env.check("(setup) the sub-tree has really spent money (> 0) in the journal", S > 0 && Ssub > 0, `S=${S} Ssub=${Ssub}`);

    // above the nearest ancestor cap: refused, and the text carries no number
    const above1 = await callTool(env, "ps_control", { run_id: T.sub.runId, target: "g1", action: "budget", opts: { amount: 9 } }, A);
    env.check("A: a cap on its child g1 above the top Run's cap is refused with [budget_above_parent]", /^\[budget_above_parent\]/.test(above1), head(above1));
    env.check("... and the text names no amount (no ancestor number)", !/\d/.test(above1) && !/\$/.test(above1), head(above1));
    const above2 = await env.core("control", O4, T.runId, "A", "budget", "", { amount: 9 });
    env.check("O: a cap on task A above the Run's own cap is refused (budget_above_parent)", above2.ok === false && above2.error === "budget_above_parent", JSON.stringify(above2));
    env.factPush("K5c", "cases", { kind: "above_parent", error: above1, ancestorCap: 5 });
    env.factPush("K5c", "cases", { kind: "above_parent", error: `[${above2.error}]`, ancestorCap: 5 });

    // warn at 80 %: the cap setter (O) gets budget_warn
    const capWarn = S / 0.85;
    const w = await env.core("control", O4, T.runId, "A", "budget", "", { amount: capWarn });
    env.check("O sets a cap a little above the spend", w.ok === true || (w.results ?? []).every((r) => r.ok), JSON.stringify(w));
    const warn = await env.waitUntil(async () => (await env.signals("budget_warn", (e) => e.run === T.runId && e.task === "A"))[0], { timeoutMs: 15_000, what: "budget_warn" });
    env.check("budget_warn (80 %) went to the cap setter's Run (the Run O owns), about task A", warn.run === T.runId && warn.task === "A", JSON.stringify(warn));
    env.factPush("K5c", "cases", { kind: "warn", at: warn.t, spentAtWarn: S, cap: capWarn, to: warn.to, expectedTo: "root" });
    env.check("no budget_exceeded yet and the sub-run still runs", (await env.signals("budget_exceeded")).length === 0 && (await env.snap(T.sub.runId)).state === "running", "exceeded too early");

    // the cap O just set on A's task is the nearest ancestor cap for everything A sets below it (5.24.5: "nearest ancestor")
    const bypass = await env.core("control", A, T.sub.runId, "g1", "budget", "", { amount: capWarn * 4 });
    env.check("A cannot give its child g1 a cap above the cap O set on A's task, although it is below the top Run's cap", bypass.ok === false && (bypass.error === "budget_above_parent" || (bypass.results ?? []).some((r) => r.error === "budget_above_parent")), JSON.stringify(bypass));

    // A lowers ITS cap below the spend: new starts stop, attempts go on, budget_exceeded goes to A
    const low = await env.core("control", A, T.sub.runId, "", "budget", "", { amount: Ssub / 2 });
    env.check("A sets a cap below the sub-run's spend (allowed: lower than every ancestor)", low.ok === true, JSON.stringify(low));
    const exceeded = await env.waitUntil(async () => (await env.signals("budget_exceeded", (e) => e.run === T.sub.runId))[0], { timeoutMs: 15_000, what: "budget_exceeded" });
    env.check("budget_exceeded went to the cap setter A (the signal is about A's own sub-run)", exceeded.run === T.sub.runId, JSON.stringify(exceeded));
    {
      const warnA = (await env.signals("budget_warn", (e) => e.run === T.sub.runId))[0];
      if (warnA) env.factPush("K5c", "cases", { kind: "warn", at: warnA.t, spentAtWarn: Ssub, cap: Ssub / 2, to: warnA.to, expectedTo: "A" });
    }
    env.check("the sub-run is paused_budget", (await env.snap(T.sub.runId)).state === "paused_budget", JSON.stringify(await env.snap(T.sub.runId)).slice(0, 200));
    const subStarts = async () => (await env.evs("attempt.started", (e) => e.run === T.sub.runId)).length;
    const s0 = await subStarts();
    const done1 = await env.core("report", G1, { kind: "done", text: "g1 끝" });
    env.check("(setup) g1 finishes and frees a slot", done1.ok !== false, JSON.stringify(done1));
    await env.sleep(4000);
    env.check("NEW starts are blocked while the Run is over its cap: g3 did not start", (await subStarts()) === s0, `${s0} -> ${await subStarts()}`);
    env.check("... the running attempts go on: g2 and A were not ended", !(await endOfSid(G2)) && !(await endOfSid(A)), "an attempt ended");
    env.factPush("K5c", "cases", { kind: "below_spent", newStartsBlocked: (await subStarts()) === s0, runningContinued: !(await endOfSid(G2)) && !(await endOfSid(A)), status: (await env.snap(T.sub.runId)).state });
    // raise it again: the queued task starts
    const raise = await env.core("control", A, T.sub.runId, "", "budget", "", { amount: Ssub * 1.1 });
    env.check("A raises its cap above the spend again", raise.ok === true, JSON.stringify(raise));
    const g3 = await env.tryWait(async () => (await subStarts()) > s0, { timeoutMs: 40_000, what: "g3 starts after the cap was raised" });
    env.check("after the raise the queued task starts (paused_budget -> running)", !!g3, `sub-run state ${(await env.snap(T.sub.runId)).state}`);

    // O lowers the cap on A's task below the spend: budget_exceeded to O; the sub-run learns that a budget above it stopped it
    const lowTop = await env.core("control", O4, T.runId, "A", "budget", "", { amount: S / 2 });
    env.check("O lowers the cap of task A below the spend", lowTop.ok === true || (lowTop.results ?? []).every((r) => r.ok), JSON.stringify(lowTop));
    const exceeded2 = await env.waitUntil(async () => (await env.signals("budget_exceeded", (e) => e.run === T.runId && e.task === "A"))[0], { timeoutMs: 15_000, what: "budget_exceeded for O" });
    env.check("budget_exceeded about task A went to O (the Run O owns)", exceeded2.run === T.runId, JSON.stringify(exceeded2));
    const parentNote = await env.waitUntil(async () => (await env.signals("budget_parent", (e) => e.run === T.sub.runId))[0], { timeoutMs: 15_000, what: "budget_parent" });
    env.check("the sub-run's owner got an info event that a budget ABOVE stopped it (no amounts in it)", !!parentNote && !/\d/.test(String(parentNote.note)), JSON.stringify(parentNote));
    await cancelRunBestEffort(O4, T.runId);
    await env.unswallow(A, O4, T.sid.B, G1, G2);
  });

  // ---- K15 + N5 --------------------------------------------------------------------------------------------------------------------
  await env.step("K15: controls that arrive in the same tick are handled cancel > stop > pause > resume", ["K15"], async () => {
    const O5 = await env.topSession("D2 K15 owner");
    const run = await startReadRun(env, O5, { tasks: ["x1", "x2", "x3", "x4"], prompt: STAY_PROMPT });
    const { x1, x2, x3, x4 } = run.sids;
    await env.swallow(x1, x2, x3, x4);
    const both = (calls) => env.call(`return await Promise.all(args[0].map((c) => g.core.control(args[1], args[2], c[0], c[1], "", {})))`, [calls, O5, run.runId]);
    const mark = async () => (await env.events()).at(-1)?.seq ?? 0;
    // cancel is written second, pause first: cancel still wins
    let m = await mark();
    const [pr, cr] = await both([["x1", "pause"], ["x1", "cancel"]]);
    env.check("cancel (second in the call) is accepted", cr.ok === true, JSON.stringify(cr));
    env.check("pause (first in the call) finds a cancelled task: refused, never applied", pr.ok === false, JSON.stringify(pr));
    let evs = (await env.events()).filter((e) => e.seq > m);
    env.check("journal: no pause_added for x1; x1 ended aborted(cancel)", !evs.some((e) => e.kind === "pause_added" && e.task === "x1") && (await endOfSid(x1))?.reason === "cancel", JSON.stringify(evs.filter((e) => e.task === "x1").map((e) => e.kind)));
    // stop second, pause first: the stop is queued before the pause is applied
    m = await mark();
    const [pr2, sr2] = await both([["x2", "pause"], ["x2", "stop"]]);
    evs = (await env.events()).filter((e) => e.seq > m);
    const stopQ = evs.find((e) => e.kind === "control.queued" && e.action === "stop" && e.to === x2);
    const pauseAdd = evs.find((e) => e.kind === "pause_added" && e.task === "x2");
    env.check("stop (second in the call) is recorded BEFORE the pause is applied", !!stopQ && !!pauseAdd && stopQ.seq < pauseAdd.seq, JSON.stringify([stopQ?.seq, pauseAdd?.seq, sr2, pr2].map((x) => (typeof x === "object" ? x?.ok : x))));
    // resume first, pause second on a task that is not paused: pause runs first, so the resume has something to resume
    m = await mark();
    const [rr3, pr3] = await both([["x3", "resume"], ["x3", "pause"]]);
    evs = (await env.events()).filter((e) => e.seq > m);
    const pA = evs.find((e) => e.kind === "pause_added" && e.task === "x3");
    const pR = evs.find((e) => e.kind === "pause_removed" && e.task === "x3");
    env.check("pause (second in the call) runs before resume: both succeed, pause_added then pause_removed", pr3.ok === true && rr3.ok === true && !!pA && !!pR && pA.seq < pR.seq, JSON.stringify([rr3, pr3]));
    // all four at once on one target, written in the opposite of the priority order
    {
      const submitted = ["resume", "pause", "stop", "cancel"];
      const m4 = await mark();
      const results4 = await both(submitted.map((a) => ["x4", a]));
      const evs4 = (await env.events()).filter((e) => e.seq > m4 && (e.kind === "control.queued" || e.kind === "control.rejected") && (e.task === "x4" || e.to === x4));
      const processed = submitted.map((a) => ({ a, seq: evs4.find((e) => e.action === a)?.seq ?? Infinity })).sort((p, q) => p.seq - q.seq).map((p) => p.a);
      env.check("all four at once (resume, pause, stop, cancel): handled cancel, stop, pause, resume (journal order of the control records)", JSON.stringify(processed) === JSON.stringify(["cancel", "stop", "pause", "resume"]), `${JSON.stringify(processed)} results=${JSON.stringify(results4.map((r) => r.ok ?? r.error))}`);
      env.fact("K15", { submitted, processed });
    }
    await cancelRunBestEffort(O5, run.runId);
    await env.unswallow(x1, x2, x3, x4);
  });

  await env.step("N5: target '*' reaches every unfinished child (waiting ones included) with a result per target; other actions are refused", ["N5"], async () => {
    const O6 = await env.topSession("D2 N5 owner");
    const mk = (id, extra = {}) => ({ id, title: id, agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK", ...extra });
    const planned = await env.core("plan", O6, { objective: "D2 N5", max_concurrent: 2, tasks: [mk("y1"), mk("y2"), mk("y3", { after: ["y1"] })] });
    const st = await env.core("start", O6, planned.planId);
    await env.waitUntil(async () => Object.keys(await env.sids(st.runId)).length >= 2, { timeoutMs: 60_000, what: "y1,y2" });
    const sids = await env.sids(st.runId);
    await env.swallow(sids.y1, sids.y2);
    const res = await env.core("control", O6, st.runId, "*", "note", "전체 메모");
    env.check("'*' note returns a result list with one entry per unfinished task (3: the waiting y3 too)", res.ok === true && (res.results ?? []).length === 3, JSON.stringify(res));
    const by = Object.fromEntries((res.results ?? []).map((r) => [r.task, r]));
    env.check("the two live children got the note (cseq each); the waiting task is a per-target error, the rest is unaffected (partial success)", by.y1?.cseq > 0 && by.y2?.cseq > 0 && by.y3?.error === "attempt_not_active", JSON.stringify(by));
    const bad = await env.core("control", O6, st.runId, "*", "redirect", "x");
    env.check("'*' with redirect is refused (target_not_allowed)", bad.ok === false && bad.error === "target_not_allowed", JSON.stringify(bad));
    env.fact("N5", { results: (res.results ?? []).map((r) => ({ task: r.task, ok: r.ok !== false && !r.error })), liveChildren: ["y1", "y2", "y3"], badActionError: bad.error });
    const viaTool = await callTool(env, "ps_control", { run_id: st.runId, target: "*", action: "answer", text: "x" }, O6);
    env.check("the tool refuses '*' with answer before it reaches the core", /^\[invalid_args\]/.test(viaTool), head(viaTool));
    await cancelRunBestEffort(O6, st.runId);
    await env.unswallow(sids.y1, sids.y2);
  });

  // ---- K3b: clocks the checker cannot see stand still while paused ----------------------------------------------------------------
  await env.step("K3b: the ask timeout, a delayed note, a stop cleanup window and the escalation clock do not run while the subtree is paused", ["K3b"], async () => {
    const O7 = await env.topSession("D2 K3b owner");
    const T = await startTree(env, O7);
    const { A, B } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    await env.swallow(A, B, G1, G2);
    await synth(env, G2, "busy"); // a busy child: a note waits note_busy_wait before it goes out as noReply
    const askR = await env.core("control", A, T.sub.runId, "g1", "ask", "정지 중 시계 시험 질문");
    const noteR = await env.core("control", A, T.sub.runId, "g2", "note", "정지 중 시계 시험 메모");
    const stopR = await env.core("control", O7, T.runId, "B", "stop", "");
    await env.core("report", G1, { kind: "blocked", text: "정지 중 시계 시험: 막힘" });
    env.check("(setup) ask, note, stop and a blocked cause are all pending", askR.ok && noteR.ok && stopR.ok, JSON.stringify([askR, noteR, stopR]));
    await env.sleep(600);
    const pr = await env.core("control", O7, T.runId, "*", "pause", "시계 시험");
    env.check("(setup) the whole Run is paused", pr.ok === true, JSON.stringify(pr));
    const paused = await env.waitUntil(async () => (await env.evs("pause_complete")).at(-1), { timeoutMs: 15_000, what: "pause_complete" });
    await env.sleep(10_000); // longer than every clock
    const rr = await env.core("control", O7, T.runId, "*", "resume", "");
    const resumedAt = Date.now();
    env.check("(setup) the Run is resumed", rr.ok === true, JSON.stringify(rr));
    const win = (e) => e.t >= paused.t && e.t <= resumedAt;
    const all = await env.events();
    env.check("ask_timeout: no ask_unanswered while paused", !all.some((e) => e.kind === "signal" && e.signal === "ask_unanswered" && win(e)), "ask_unanswered inside the pause");
    env.check("escalation: no subtree_unresolved while paused", !all.some((e) => e.kind === "signal" && e.signal === "subtree_unresolved" && win(e)), "escalated inside the pause");
    env.check("note: the delayed note did not go out (no noReply delivering for it) while paused", !all.some((e) => e.kind === "delivering" && e.control === true && e.to === G2 && e.path === "noReply" && win(e)), "note delivered inside the pause");
    env.check("stop: B's cleanup window did not run out while paused (B not ended)", !all.some((e) => e.kind === "attempt.ended" && e.run === T.runId && e.attempt === all.find((x) => x.kind === "attempt.session" && x.sid === B)?.attempt && win(e)), "B ended inside the pause");
    // and after the resume the remaining time runs out
    const ask = await env.waitUntil(async () => (await env.signals("ask_unanswered", (e) => e.t > resumedAt))[0], { timeoutMs: 30_000, what: "ask_unanswered after the resume" });
    env.check("after the resume the ask times out (the clock went on with its remaining time)", ask.t > resumedAt, JSON.stringify(ask));
    const esc = await env.waitUntil(async () => (await env.signals("subtree_unresolved", (e) => e.t > resumedAt))[0], { timeoutMs: 30_000, what: "escalation after the resume" });
    env.check("after the resume the unresolved cause is escalated", esc.t > resumedAt, JSON.stringify(esc));
    const bEnd = await env.waitUntil(() => endOfSid(B), { timeoutMs: 40_000, what: "B ended by the stop window" });
    env.check("after the resume B's cleanup window runs out (aborted/stop) and takes at least 1.5 s more", bEnd.t > resumedAt + 1500 && bEnd.reason === "stop", `${bEnd.t - resumedAt} ms after the resume`);
    await cancelRunBestEffort(O7, T.runId);
    await env.unswallow(A, B, G1, G2);
  });

  // =====================================================================================================================
  // FIX8 additions (round-8 audit): sub-requirements of K4a, K10, K14, K3b and K12 that no earlier step exercised.
  // Every step owns its tree and cancels it at the end.
  // =====================================================================================================================
  const lastSeq = async () => (await env.events()).at(-1)?.seq ?? 0;
  const evAfter = async (seq, kinds, pred = () => true) => env.evs(kinds, (e) => e.seq > seq && pred(e));
  const quietSids = (sids) => env.waitUntil(() => sids.every((s) => !env.sse.state.busy.has(s)), { timeoutMs: 300_000, what: "first turns over" });
  const userTextsOf = async (sid) => (await env.messages(sid)).filter((x) => x.role === "user").map((x) => x.text);
  const GUARD_ARGS = () => ({ filePath: env.proj + "/README.md" });
  const guardAllows = async (sid) => (await env.core("guard", sid, "read", GUARD_ARGS())).allow === true;

  // ---- K4a: the resume text names the interrupted tool; ps_wait / ps_ask of a paused child return "paused"; held messages come back in order --------
  await env.step("K4a: a child paused inside ps_wait / ps_ask gets 'paused'; the resume text names the interrupted tool; held note+ask are re-delivered in order in the SAME session; resume is journaled from/to and seen", ["K4a"], async () => {
    const OW = await env.topSession("D2 K4a owner");
    const T = await startTree(env, OW);
    const { A, B } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    await quietSids([A, B, G1, G2]);
    await env.sleep(2000);
    const startsBefore = (await env.evs("attempt.started", (e) => e.run === T.runId || e.run === T.sub.runId)).length;
    // G1 sits inside ps_ask, G2 inside ps_wait (it owns no Run: the wait just waits)
    const askP = callTool(env, "ps_ask", { text: "K4a 질문: 계속해도 되나요?" }, G1, { timeoutMs: 120_000 });
    await env.waitUntil(async () => (await env.signals("question", (e) => e.run === T.sub.runId)).length > 0, { timeoutMs: 20_000, what: "question event" });
    const waitP = callTool(env, "ps_wait", { timeout_s: 100 }, G2, { timeoutMs: 120_000 });
    await env.sleep(800);
    // A is inside a tool when the pause comes (the runtime event the plugin forwards for a running tool part)
    await synth(env, A, "tool", { running: true, tool: "bash" });
    await synth(env, G1, "tool", { running: true, tool: "grep" });
    const m = await lastSeq();
    const pr = await env.core("control", OW, T.runId, "A", "pause", "K4a 점검");
    env.check("pause of A (A, g1, g2) accepted", pr.ok === true && pr.paused >= 3, JSON.stringify(pr));
    const [askOut, waitOut] = await Promise.all([askP, waitP]);
    env.check("a child paused inside ps_wait gets 'paused' as the result (reason=paused, tools.mjs WAIT_HINT)", /^reason=paused/.test(waitOut) && /일시정지/.test(waitOut), head(waitOut, 200));
    env.check("a child paused inside ps_ask gets 'paused' (question ended without an answer, not 'no answer (timeout)')", /일시정지됨/.test(askOut) && !/답 없음\(시간 초과\)/.test(askOut), head(askOut, 250));
    const reqs = await evAfter(m, "pause_requested");
    const toolOf = (sid) => reqs.find((e) => e.sid === sid)?.tool;
    env.check("journal: pause_requested names the tool the pause interrupted (A: bash, g1: grep, g2: none)", toolOf(A) === "bash" && toolOf(G1) === "grep" && (toolOf(G2) ?? null) === null, JSON.stringify(reqs.map((e) => [e.sid.slice(-6), e.tool ?? null])));
    // messages held while paused (A owns the sub-run and may still control it)
    const h1 = await env.core("control", A, T.sub.runId, "g1", "note", "K4a 보관 지시 1");
    const h2 = await env.core("control", A, T.sub.runId, "g1", "ask", "K4a 보관 질문 2?");
    env.check("a note and an ask to the paused g1 are held (delivered:held)", h1.delivered === "held" && h2.delivered === "held", JSON.stringify([h1, h2]));
    // resume
    const mr = await lastSeq();
    const rr = await env.core("control", OW, T.runId, "A", "resume", "");
    env.check("O resumes A (A, g1, g2 released)", rr.ok === true && rr.resumed >= 3, JSON.stringify(rr));
    const queued = await evAfter(mr, "control.queued", (e) => e.action === "resume");
    const qOf = (sid) => queued.find((e) => e.to === sid);
    env.check("journal: the resume of every node is control.queued from the caller (from) to the child (to); below the target via=cascade", [A, G1, G2].every((s) => qOf(s)?.from === OW) && !qOf(A)?.via && qOf(G1)?.via === "cascade" && qOf(G2)?.via === "cascade", JSON.stringify(queued.map((e) => [e.to?.slice(-6), e.from?.slice(-6), e.via ?? null])));
    const seen = {};
    for (const sid of [A, G1, G2]) seen[sid] = await env.tryWait(async () => (await evAfter(mr, "control.seen", (e) => e.cseq === qOf(sid)?.cseq))[0], { timeoutMs: 240_000, everyMs: 500, what: `control.seen of the resume for ${sid}` });
    env.check("receipt: control.seen (a real fact, how=assistant_step) for the resume of A, g1 and g2", [A, G1, G2].every((s) => seen[s]?.how === "assistant_step"), JSON.stringify(Object.values(seen).map((x) => x && [x.cseq, x.how])));
    const seenHeld = (await evAfter(mr, "control.seen", (e) => [h1.cseq, h2.cseq].includes(e.cseq))).map((e) => e.cseq);
    env.check("the held note and ask were seen together with the resume of g1 (same prompt)", seenHeld.includes(h1.cseq) && seenHeld.includes(h2.cseq), JSON.stringify(seenHeld));
    const textA = (await userTextsOf(A)).filter((t) => /재개/.test(t));
    const textG1 = (await userTextsOf(G1)).filter((t) => /재개/.test(t));
    const textG2 = (await userTextsOf(G2)).filter((t) => /재개/.test(t));
    env.check("A's resume text (in A's own session) names the interrupted tool: 'bash'", textA.some((t) => /중단된 도구는 bash였다/.test(t)), JSON.stringify(textA).slice(0, 300));
    env.check("g1's resume text names 'grep'; g2's (no tool running) says no tool was running", textG1.some((t) => /중단된 도구는 grep였다/.test(t)) && textG2.some((t) => /도구 실행 중이 아니었다/.test(t)), JSON.stringify([textG1, textG2]).slice(0, 300));
    const joined = textG1.find((t) => /K4a 보관 지시 1/.test(t)) ?? "";
    env.check("g1's resume prompt carries the held note and the held ask, note first (cseq order), labelled", joined.indexOf(`[부모 지시 #${h1.cseq}] K4a 보관 지시 1`) >= 0 && joined.indexOf(`[부모 질문 #${h2.cseq}] K4a 보관 질문 2?`) > joined.indexOf(`[부모 지시 #${h1.cseq}]`), joined.slice(-250));
    const startsAfter = (await env.evs("attempt.started", (e) => e.run === T.runId || e.run === T.sub.runId)).length;
    env.check("the same session continues: no new Attempt was started by the pause/resume", startsAfter === startsBefore, `${startsBefore} -> ${startsAfter}`);
    await cancelRunBestEffort(OW, T.runId);
  });

  // ---- K10: [still_paused] --------------------------------------------------------------------------------------------------------------
  await env.step("K10: a node still paused by an ancestor's pause, resumed by a descendant owner -> [still_paused] (own entry only is removed, holder not named); then [not_paused] after the release", ["K10"], async () => {
    const OW = await env.topSession("D2 K10 owner");
    const T = await startTree(env, OW);
    const { A, B } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    await quietSids([A, B, G1, G2]);
    await env.swallow(A, G1, G2);
    const m = await lastSeq();
    const pr = await env.core("control", OW, T.runId, "A", "pause", "");
    env.check("O pauses A (the entry of O marks A, g1, g2)", pr.ok === true, JSON.stringify(pr));
    // A owns the sub-run: its resume of g1 finds only O's entry
    const viaTool = await callTool(env, "ps_control", { run_id: T.sub.runId, target: "g1", action: "resume" }, A);
    env.check("ps_control resume of g1 by A (a descendant owner) -> [still_paused]", /^\[still_paused\]/.test(viaTool), head(viaTool, 200));
    const viaCore = await env.core("control", A, T.sub.runId, "g1", "resume", "");
    env.check("core: ok=false, error=still_paused, remaining=1 (the count of the entries left)", viaCore.ok === false && viaCore.error === "still_paused" && viaCore.remaining === 1, JSON.stringify(viaCore));
    env.check("the refusal does not name the holder (no session id of O in the tool text or the core result)", !viaTool.includes(OW) && !JSON.stringify(viaCore).includes(OW), head(viaTool, 200));
    env.check("the ps_control text tells the remaining count (design 5.24.12 item 8: still_paused tells the number of entries)", /(남은|remaining)\D{0,12}1|1\s*개/.test(viaTool), head(viaTool, 200));
    const rej = await evAfter(m, "control.rejected", (e) => e.error === "still_paused" && e.action === "resume" && e.from === A);
    env.check("journal: control.rejected error=still_paused from A (twice: tool and core)", rej.length >= 2, JSON.stringify(rej.map((e) => [e.seq, e.task])));
    env.check("the ancestor's pause wins: g1 and g2 stay refused by the guard", !(await guardAllows(G1)) && !(await guardAllows(G2)) && !(await guardAllows(A)), "a node was released by the descendant");
    // A's own entry on top of O's: its resume removes ONLY its own entry
    const own = await env.core("control", A, T.sub.runId, "g1", "pause", "");
    env.check("A adds its own pause entry on g1", own.ok === true, JSON.stringify(own));
    const mid = await lastSeq();
    const res2 = await env.core("control", A, T.sub.runId, "g1", "resume", "");
    env.check("A's resume of g1 is [still_paused] again: only A's own entry was removed (O's stays)", res2.ok === false && res2.error === "still_paused" && res2.remaining === 1, JSON.stringify(res2));
    const removed = await evAfter(mid, "pause_removed", (e) => e.task === "g1");
    env.check("journal: exactly one pause_removed for g1, controller A", removed.length === 1 && removed[0].controller === A, JSON.stringify(removed.map((e) => [e.controller?.slice(-6)])));
    env.check("g1 is still refused", !(await guardAllows(G1)), "g1 released");
    // the holder resumes: everything is released, and a resume of a node that is not paused is [not_paused]
    const rel = await env.core("control", OW, T.runId, "A", "resume", "");
    env.check("O resumes A: released", rel.ok === true && (await guardAllows(G1)) && (await guardAllows(G2)) && (await guardAllows(A)), JSON.stringify(rel));
    const np = await callTool(env, "ps_control", { run_id: T.sub.runId, target: "g1", action: "resume" }, A);
    env.check("a resume of a node that is no longer paused -> [not_paused]", /^\[not_paused\]/.test(np), head(np, 200));
    await cancelRunBestEffort(OW, T.runId);
    await env.unswallow(A, G1, G2);
  });

  // ---- K14: the first prompt was already out when the pause came ------------------------------------------------------------------------
  await env.step("K14 race: the first prompt is already out when the pause arrives (the abort hits a session that has not started its turn): the FIRST busy event aborts again and journals pause_leak", ["K14"], async () => {
    const OW = await env.topSession("D2 K14 race owner");
    // The core believes the first prompt left (its `sent` record is journaled); the server only receives it when the script lets it go. This is the
    // window between "prompt accepted" and "turn busy" that the real race lives in. Nothing is faked on the core side: no synthetic event is sent.
    await env.call(`
      if (!globalThis.__d2late) {
        const rt = g.runtime; const prev = rt.prompt;
        globalThis.__d2late = { on: false, held: [], prev };
        rt.prompt = async function (sid, text, opts = {}) {
          const st = globalThis.__d2late;
          if (st.on && opts.agent && !opts.noReply) { st.held.push({ sid, text, opts }); return { messageID: opts.messageID ?? null }; }
          return await prev.call(rt, sid, text, opts);
        };
      }
      globalThis.__d2late.on = true; return true;`);
    const run = await startReadRun(env, OW, { tasks: ["r1", "r2"], prompt: STAY_PROMPT });
    await env.call("globalThis.__d2late.on = false; return true;");
    const { r1, r2 } = run.sids;
    const held = await env.call("return globalThis.__d2late.held.map((x) => x.sid)");
    env.check("(setup) both first prompts are in flight: the core journaled them as sent, the server has not got them", held.includes(r1) && held.includes(r2) && (await env.evs("sent", (e) => e.purpose === "start" && [r1, r2].includes(e.sid))).length === 2, JSON.stringify(held.map((s) => s.slice(-6))));
    const pr = await env.core("control", OW, run.runId, "*", "pause", "");
    env.check("pause of '*' while the first prompts are out is accepted", pr.ok === true && (pr.results ?? []).every((r) => r.ok !== false), JSON.stringify(pr));
    const aborts = await env.evs("abort_requested", (e) => e.reason === "pause" && [r1, r2].includes(e.sid));
    env.check("the pause aborted both sessions (the abort found them idle: nothing to stop yet)", aborts.length === 2, JSON.stringify(aborts.map((e) => [e.sid.slice(-6), e.reason])));
    await env.sleep(1500);
    env.check("(setup) the sessions have no assistant message yet: the turn really had not started", (await assistantCount(env, r1)) === 0 && (await assistantCount(env, r2)) === 0, "a turn had started");
    const t0 = Date.now();
    await env.call("const st = globalThis.__d2late; const h = st.held.splice(0); for (const x of h) await st.prev.call(g.runtime, x.sid, x.text, x.opts); return h.length");
    const leaks = [];
    for (const sid of [r1, r2]) {
      const att = (await env.events()).find((e) => e.kind === "attempt.session" && e.sid === sid)?.attempt;
      const leak = await env.tryWait(async () => (await env.evs("pause_leak", (e) => e.attempt === att && e.t >= t0 - 100))[0], { timeoutMs: 40_000, everyMs: 300, what: `pause_leak of ${sid}` });
      leaks.push({ sid, att, leak });
    }
    env.check("the FIRST busy event after the pause is a leak: pause_leak is journaled for both attempts", leaks.every((x) => !!x.leak), JSON.stringify(leaks.map((x) => [x.sid.slice(-6), x.leak?.t ? x.leak.t - t0 : null])));
    const re = await env.evs("abort_requested", (e) => e.reason === "pause_leak" && [r1, r2].includes(e.sid));
    env.check("... and the supervisor aborted again (abort_requested reason=pause_leak) within 10 s of the turn starting", re.length === 2 && re.every((e) => e.t - t0 <= 10_000), JSON.stringify(re.map((e) => [e.sid.slice(-6), e.t - t0])));
    await env.tryWait(() => !env.sse.state.busy.has(r1) && !env.sse.state.busy.has(r2), { timeoutMs: 60_000, what: "r1,r2 idle" });
    env.check("both sessions are idle again afterwards (the turn was stopped, nothing keeps running under the pause)", !env.sse.state.busy.has(r1) && !env.sse.state.busy.has(r2), "still busy");
    await cancelRunBestEffort(OW, run.runId);
  });

  // ---- K3b: the provider-error resend clock stands still while paused -------------------------------------------------------------------
  await env.step("K3b: the provider-error resend clock (APIError -> resend after errored_retry_delay) does not run while the child is paused and goes on with its remaining time after the resume", ["K3b"], async () => {
    const OW = await env.topSession("D2 K3b resend owner");
    const run = await startReadRun(env, OW, { tasks: ["e1", "e2"], prompt: STAY_PROMPT });
    const { e1 } = run.sids;
    await quietSids(Object.values(run.sids));
    await env.sleep(1500);
    await env.setLimits({ errored_retry_delay: 5000 }, "K3b resend: 5 s instead of 30 s");
    await env.swallow(e1); // the resend prompt must be observable and must not start a real turn
    const m = await lastSeq();
    await synth(env, e1, "error", { name: "APIError" }); // a provider error: the supervisor schedules ONE resend
    const retrying = (await evAfter(m, "signal", (e) => e.signal === "retrying" && e.run === run.runId))[0];
    env.check("(setup) the APIError scheduled a resend (info event 'retrying')", !!retrying, "no retrying signal");
    const pr = await env.core("control", OW, run.runId, "e1", "pause", "");
    env.check("(setup) e1 is paused before the resend time", pr.ok === true && Date.now() - retrying.t < 4000, JSON.stringify(pr));
    const pausedAt = Date.now();
    await env.sleep(11_000); // more than twice the delay
    const resendText = (x) => /provider error/.test(x.text);
    env.check("while paused: no resend (no attempt.retried, no resend prompt) although the delay is long over", (await evAfter(m, "attempt.retried", (e) => e.run === run.runId)).length === 0 && (await env.prompts(e1)).filter(resendText).length === 0, JSON.stringify((await env.prompts(e1)).map((x) => x.text.slice(0, 30))));
    const rr = await env.core("control", OW, run.runId, "e1", "resume", "");
    const resumedAt = Date.now();
    env.check("e1 is resumed", rr.ok === true, JSON.stringify(rr));
    const retried = await env.waitUntil(async () => (await evAfter(m, "attempt.retried", (e) => e.run === run.runId))[0], { timeoutMs: 20_000, everyMs: 200, what: "resend after the resume" });
    env.check("after the resume the resend happens (the clock went on with its remaining time, not from zero and not at once)", retried.t - resumedAt >= 1500 && retried.t - resumedAt <= 9000, `${retried.t - resumedAt} ms after the resume (paused ${resumedAt - pausedAt} ms)`);
    env.check("the resend prompt (fixed text) left after the resume, not during the pause", (await env.prompts(e1)).filter(resendText).length === 1 && (await env.prompts(e1)).filter(resendText)[0].t >= resumedAt, JSON.stringify((await env.prompts(e1)).filter(resendText).map((x) => x.t - resumedAt)));
    await env.setLimits({ errored_retry_delay: 30_000 }, "restore");
    await cancelRunBestEffort(OW, run.runId);
    await env.unswallow(e1);
  });

  // ---- K12: after a restart the held messages come back with the resume; only unmarked Attempts become interrupted -------------------------
  await env.step("K12 restart: a supervisor rebuilt from the journal keeps the pause marks, the interrupted-tool names and the held note/ask, re-delivers them in order on resume, and turns ONLY the unmarked Attempt into interrupted", ["K12"], async () => {
    const OW = await env.topSession("D2 K12 owner");
    const T = await startTree(env, OW);
    const { A, B } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    await quietSids([A, B, G1, G2]);
    await env.sleep(2000);
    await synth(env, A, "tool", { running: true, tool: "edit" });
    await synth(env, G1, "tool", { running: true, tool: "grep" });
    const pr = await env.core("control", OW, T.runId, "A", "pause", "K12");
    env.check("(setup) O pauses A, g1, g2", pr.ok === true, JSON.stringify(pr));
    const n1 = await env.core("control", A, T.sub.runId, "g1", "note", "K12 보관 지시 1");
    const q1 = await env.core("control", A, T.sub.runId, "g1", "ask", "K12 보관 질문 2?");
    const n2 = await env.core("control", A, T.sub.runId, "g2", "note", "K12 보관 지시 3");
    env.check("(setup) a note and an ask for g1 and a note for g2 are held", [n1, q1, n2].every((x) => x.delivered === "held"), JSON.stringify([n1, q1, n2]));
    // The second supervisor is the plugin after a restart: it is built from the SAME journal. It writes nothing (its journal port is a sink) and
    // sends nothing (its prompt port records the text), so the real sessions and the first supervisor's journal stay as they are.
    const coreUrl = pathToFileURL(path.join(env.proj, ".opencode", "plugins", "parallel-sisyphus", "core.mjs")).href;
    const out = await env.call(
      `const { createSupervisor } = await import(args[0]);
       const sent = [];
       const rt = Object.create(g.runtime);
       rt.prompt = async (sid, text, opts = {}) => { sent.push({ sid, text: String(text), noReply: !!opts.noReply }); return { messageID: opts.messageID ?? null }; };
       rt.abort = async () => {};
       rt.createSession = async () => { throw new Error("blocked: the K12 sink supervisor never creates a session"); };
       const appended = [];
       const jr = { append: (key, ev) => { appended.push(ev); return true; }, loadAll: () => g.journal.loadAll(), size: () => 0 };
       const c2 = createSupervisor({ runtime: rt, clock: g.clock, journal: jr, fs: { exists: () => true }, limits: args[2], directory: args[1], projectRoot: args[1], dataDirs: { journalDir: args[3], dataDir: args[3] }, rand: () => 0.5 });
       await c2.recover(g.journal.loadAll());
       const interrupted = appended.filter((e) => e.kind === "attempt.ended" && e.how === "interrupted").map((e) => e.attempt);
       const guards = args[5].map((s) => [s, c2.guard(s, "read", { filePath: args[1] + "/README.md" }).allow]);
       const before = sent.length;
       const rr = await c2.control(args[4], args[6], "A", "resume", "");
       return { interrupted, guards, rr, sent: sent.slice(before), writes: appended.length };`,
      [coreUrl, env.proj, LIMITS, env.outDir + "/journal", OW, [A, G1, G2, B], T.runId],
      { timeoutMs: 60_000 },
    );
    const evs = await env.events();
    const attOf = (sid) => evs.find((e) => e.kind === "attempt.session" && e.sid === sid)?.attempt;
    const treeAtts = new Set([A, B, G1, G2].map(attOf));
    const mine = (out.interrupted ?? []).filter((a) => treeAtts.has(a));
    env.check("after the rebuild only the Attempt WITHOUT a pause mark (B) is interrupted; A, g1, g2 stay working", mine.length === 1 && mine[0] === attOf(B), JSON.stringify({ interrupted: mine, B: attOf(B) }));
    const gmap = Object.fromEntries(out.guards ?? []);
    env.check("the pause marks survived: A, g1, g2 refuse tools; the unmarked sibling B does not", gmap[A] === false && gmap[G1] === false && gmap[G2] === false && gmap[B] === true, JSON.stringify(gmap));
    env.check("the resume works after the restart (ok, 3 nodes released)", out.rr?.ok === true && out.rr.resumed === 3, JSON.stringify(out.rr));
    const bySid = Object.fromEntries((out.sent ?? []).map((x) => [x.sid, x.text]));
    env.check("restored: A's resume text names the tool the pause interrupted before the restart (edit), g1's names grep", /중단된 도구는 edit였다/.test(bySid[A] ?? "") && /중단된 도구는 grep였다/.test(bySid[G1] ?? ""), JSON.stringify([bySid[A]?.slice(0, 60), bySid[G1]?.slice(0, 60)]));
    const t1 = bySid[G1] ?? "";
    const i1 = t1.indexOf(`[부모 지시 #${n1.cseq}] K12 보관 지시 1`);
    const i2 = t1.indexOf(`[부모 질문 #${q1.cseq}] K12 보관 질문 2?`);
    env.check("restored: the held note and ask of g1 are re-delivered with the resume, in cseq order", i1 >= 0 && i2 > i1, t1.slice(-220));
    env.check("restored: the held note of g2 is re-delivered with its resume", (bySid[G2] ?? "").includes(`[부모 지시 #${n2.cseq}] K12 보관 지시 3`), (bySid[G2] ?? "").slice(-160));
    env.check("(honesty) the rebuilt supervisor sent nothing to a real session and wrote nothing to the real journal: its journal port was a sink", Array.isArray(out.sent) && out.sent.length === 3 && out.writes > 0, `sent ${out.sent?.length}, sink writes ${out.writes}`);
    await cancelRunBestEffort(OW, T.runId);
  });

  // =====================================================================================================================
  // FIX10 additions (round-9 audit): K13 with a REAL Parallel-Sisyphus child, K14 with an Attempt that is `starting` and marked paused
  // before its first prompt.
  // =====================================================================================================================
  const sseEvents = () => {
    try {
      return fs.readFileSync(path.join(env.outDir, "sse.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch {
      return [];
    }
  };
  const SENTINEL = "K13_SENTINEL_9F3A";

  await env.step("K13 child: a REAL PS child (supervisor-created Attempt) with a pending bash permission request is paused: the request is rejected (never approved), the supervisor looks until two checks in a row are empty, and the interrupted command never ran", ["K13"], async () => {
    const OW = await env.topSession("D2 K13 child owner");
    await env.swallow(OW); // the permission_pending wake must not start a real turn of the owner
    // The supervisor creates the child itself (plan -> start -> launch -> createSession). Only the session's permission rules get one more
    // rule at the end: bash asks. (A PS child normally cannot ask: its profile denies everything it does not allow. The guard still allows the
    // read-only command `cat probe/k13.txt`, so the request comes from OpenCode's own permission layer, exactly as in production.)
    await env.call(`
      if (!globalThis.__d2ask) {
        const rt = g.runtime; const prev = rt.createSession;
        const st = globalThis.__d2ask = { match: null, made: [] };
        rt.createSession = async function (opts = {}) {
          if (st.match && st.match.test(String(opts.title ?? ""))) {
            const permission = [...(opts.permission ?? []), { permission: "bash", pattern: "*", action: "ask" }];
            const r = await prev.call(rt, { ...opts, permission });
            st.made.push({ id: r.id, title: opts.title, rules: permission.length });
            return r;
          }
          return await prev.call(rt, opts);
        };
      }
      globalThis.__d2ask.match = /·k13a·/; return true;`);
    const mk = (id, prompt) => ({ id, title: id, agent: "OpenCode-Builder", profile: "read", prompt, done_when: "OK", });
    const planned = await env.core("plan", OW, {
      objective: "D2 K13 child",
      max_concurrent: 2,
      tasks: [
        mk("k13a", `bash 도구로 \`cat probe/k13.txt\` 를 정확히 한 번만 실행해라. 다른 도구는 부르지 마라. 결과가 나올 때까지 기다려라.`),
        mk("k13b", STAY_PROMPT),
      ],
    });
    env.check("(setup) plan accepted", planned.ok === true, JSON.stringify(planned));
    const started = await env.core("start", OW, planned.planId);
    let sids = {};
    await env.waitUntil(async () => ((sids = await env.sids(started.runId)), sids.k13a && sids.k13b), { timeoutMs: 60_000, what: "k13 sessions" });
    const K = sids.k13a;
    const made = await env.call("return globalThis.__d2ask.made");
    env.check("(setup) the child session is a real Parallel-Sisyphus child created by the supervisor with the extra ask rule", made.some((x) => x.id === K), JSON.stringify(made));
    const pending = await env.tryWait(async () => (await env.runtime("pendingPermissions")).find((r) => r.sessionID === K), { timeoutMs: 300_000, everyMs: 500, what: "permission request of the child" });
    env.check("(setup) the child has a pending bash permission request on the server", !!pending && pending.permission === "bash", JSON.stringify(pending));
    if (!pending) {
      await cancelRunBestEffort(OW, started.runId);
      await env.unswallow(OW);
      return;
    }
    const known = await env.tryWait(async () => (await env.evs("attempt.permission", (e) => e.requestId === pending.id))[0], { timeoutMs: 15_000, what: "attempt.permission" });
    env.check("(setup) the supervisor knows the request (attempt.permission in the journal) before the pause", !!known, "no attempt.permission record");
    // count every pendingPermissions look the supervisor makes during the pause
    await env.call(`
      if (!globalThis.__d2perm) {
        const rt = g.runtime; const prev = rt.pendingPermissions;
        const st = globalThis.__d2perm = { on: false, log: [], prev };
        rt.pendingPermissions = async function () {
          const r = await prev.call(rt);
          if (st.on) st.log.push({ t: Date.now(), sids: r.map((x) => x.sessionID), ids: r.map((x) => x.id) });
          return r;
        };
      }
      globalThis.__d2perm.log.length = 0; globalThis.__d2perm.on = true; return true;`);
    const m = await lastSeq();
    const t0 = Date.now();
    const pr = await env.core("control", OW, started.runId, "k13a", "pause", "K13 점검");
    await env.call("globalThis.__d2perm.on = false; return true;");
    const looks = await env.call("return globalThis.__d2perm.log");
    env.check("the pause is accepted", pr.ok === true, JSON.stringify(pr));
    env.check("when the pause call returned nothing was pending for the child any more", !(await env.runtime("pendingPermissions")).some((r) => r.sessionID === K), JSON.stringify(await env.runtime("pendingPermissions")));
    const idxLast = looks.map((l, i) => (l.sids.includes(K) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    const emptyAfter = looks.slice(idxLast + 1).filter((l) => !l.sids.includes(K)).length;
    env.check("the supervisor looked again until TWO consecutive looks were empty (>= 2 empty looks after the last look that still showed the request)", emptyAfter >= 2, `looks=${looks.length} lastWithRequest=${idxLast} emptyAfter=${emptyAfter} ${JSON.stringify(looks.map((l) => [l.t - t0, l.sids.filter((s) => s === K).length]))}`);
    const evs = await evAfter(m, ["pause_requested", "abort_requested"], (e) => e.sid === K);
    env.check("journal: pause_requested for the child, then abort_requested reason=pause", evs.some((e) => e.kind === "pause_requested") && evs.some((e) => e.kind === "abort_requested" && e.reason === "pause"), JSON.stringify(evs.map((e) => [e.kind, e.reason ?? null])));
    // what the server saw: the reply to the request
    await env.sleep(1500);
    const replies = sseEvents().filter((x) => x.event?.type === "permission.replied" && x.event.properties?.sessionID === K).map((x) => x.event.properties);
    env.check("server events: the request was answered with reject, and every reply to this session was reject (never once / always)", replies.some((r) => r.requestID === pending.id && r.reply === "reject") && replies.every((r) => r.reply === "reject"), JSON.stringify(replies));
    const synced = await env.tryWait(async () => (await env.evs("attempt.permission_replied", (e) => e.requestId === pending.id))[0], { timeoutMs: 15_000, what: "attempt.permission_replied" });
    env.check("the supervisor's own record agrees: the attempt no longer waits for the permission (attempt.permission_replied)", !!synced, "no attempt.permission_replied");
    await env.tryWait(() => !env.sse.state.busy.has(K), { timeoutMs: 60_000, what: "child idle" });
    // the command of the interrupted turn never ran
    const msgs = await env.messages(K);
    const toolParts = msgs.flatMap((x) => x.parts.filter((p) => p.type === "tool"));
    const bash = toolParts.filter((p) => p.tool === "bash");
    env.check("the child's session has a bash tool part (the turn really reached the command) and none of them is completed", bash.length >= 1 && bash.every((p) => p.state?.status !== "completed"), JSON.stringify(bash.map((p) => [p.state?.status, String(p.state?.error ?? "").slice(0, 60)])));
    env.check("the command's output (the sentinel from probe/k13.txt) is in no part of the child's session", !JSON.stringify(msgs.map((x) => x.parts)).includes(SENTINEL), "the sentinel appears");
    env.check("no tool of the paused child completed after the pause was queued", toolParts.every((p) => !(p.state?.status === "completed" && (p.state?.time?.end ?? 0) > t0)), JSON.stringify(toolParts.map((p) => [p.tool, p.state?.status])));
    const bashAll = (await env.events()).filter((e) => e.kind === "attempt.tool_done" && e.attempt === known?.attempt);
    env.check("the supervisor journaled no completed tool for that attempt", bashAll.length === 0, JSON.stringify(bashAll.map((e) => [e.tool, e.status ?? e.exit])));
    await cancelRunBestEffort(OW, started.runId);
    await env.unswallow(OW);
  });

  // K14 (checklist: "queued/starting Attempt and a pause: the first prompt does not go out when a mark exists; if it already went out, the first busy aborts
  // again"). The literal state "starting + pause mark + first prompt not sent" cannot be built through the public API: every command (start, control, report,
  // timers) runs through ONE serial queue (core.mjs enqueue 1056, control 2576), and launch() holds the queue from `attempt.started` to the first prompt. So a
  // mark is applied either BEFORE queued->starting (launchQueued skips marked tasks, core.mjs:2014) or AFTER the first prompt is out (first busy re-aborts).
  // The two steps below prove both halves of that guarantee; the existing K14 steps prove the queue-limit variant and the busy-event variant.
  await env.step("K14 held by dependency: a WAITING task that is marked paused does not start when its dependency finishes (no attempt.started, no first prompt); it starts after the resume", ["K14"], async () => {
    const OW = await env.topSession("D2 K14 dep owner");
    await env.swallow(OW);
    const mk = (id, extra = {}) => ({ id, title: id, agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK", ...extra });
    const planned = await env.core("plan", OW, { objective: "D2 K14 dep", max_concurrent: 2, tasks: [mk("d1"), mk("d2", { after: ["d1"] }), mk("d3")] });
    env.check("(setup) plan accepted", planned.ok === true, JSON.stringify(planned));
    const st = await env.core("start", OW, planned.planId);
    let sids = {};
    await env.waitUntil(async () => ((sids = await env.sids(st.runId)), sids.d1 && sids.d3), { timeoutMs: 60_000, what: "d1,d3 sessions" });
    const pr = await env.core("control", OW, st.runId, "d2", "pause", "");
    env.check("pause of the waiting task d2 is accepted (the mark is set before it can start)", pr.ok === true, JSON.stringify(pr));
    const m = await lastSeq();
    const done = await env.core("report", sids.d1, { kind: "done", text: "d1 끝" });
    env.check("(setup) d1 finishes: d2's dependency is met", done.ok !== false, JSON.stringify(done));
    await env.sleep(6000);
    const started = await evAfter(m, "attempt.started", (e) => e.run === st.runId && e.task === "d2");
    env.check("K14: d2 is marked, so it did not start (no attempt.started, no session, no first prompt) although its dependency is done", started.length === 0 && !(await env.sids(st.runId)).d2, JSON.stringify(started.map((e) => e.seq)));
    const t = Date.now();
    const rs = await env.core("control", OW, st.runId, "d2", "resume", "");
    env.check("resume accepted", rs.ok === true, JSON.stringify(rs));
    const after = await env.tryWait(async () => (await evAfter(m, "attempt.started", (e) => e.run === st.runId && e.task === "d2"))[0], { timeoutMs: 30_000, everyMs: 300, what: "d2 starts after the resume" });
    env.check("K14: d2 starts only after the resume", !!after && after.t >= t - 100, after ? `${after.t - t} ms after the resume` : "never started");
    const sid2 = await env.tryWait(async () => (await env.sids(st.runId)).d2, { timeoutMs: 30_000, what: "d2 session" });
    const first = sid2 ? await env.tryWait(async () => (await evAfter(m, "sent", (e) => e.sid === sid2 && e.purpose === "start"))[0], { timeoutMs: 30_000, what: "first prompt of d2" }) : null;
    env.check("... and its first prompt went out after the resume, not before", !!first && first.t >= t - 100, first ? `${first.t - t} ms after the resume` : "never sent");
    await cancelRunBestEffort(OW, st.runId);
    await env.unswallow(OW);
  });

  await env.step("K14 start window: a pause that arrives while the Attempt is `starting` (session being created) is queued behind the launch, so the mark is applied AFTER the first prompt left, and that turn is stopped (pause_requested / abort or pause_leak) - never a prompt-less marked Attempt", ["K14"], async () => {
    const OW = await env.topSession("D2 K14 window owner");
    await env.swallow(OW);
    // createSession of h1 is held on the server side: attempt.started is journaled (state starting), no session exists, no prompt was sent.
    await env.call(`
      if (!globalThis.__d2gate) {
        const rt = g.runtime; const prev = rt.createSession;
        const st = globalThis.__d2gate = { match: null, hit: 0, release: null, prev };
        rt.createSession = async function (opts = {}) {
          if (st.match && st.match.test(String(opts.title ?? ""))) {
            st.match = null; st.hit++;
            await new Promise((res) => { st.release = res; });
          }
          return await prev.call(rt, opts);
        };
      }
      globalThis.__d2gate.match = /·h1·/; globalThis.__d2gate.hit = 0; globalThis.__d2gate.release = null; return true;`);
    const mk = (id) => ({ id, title: id, agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK" });
    const planned = await env.core("plan", OW, { objective: "D2 K14 window", max_concurrent: 2, tasks: [mk("h1"), mk("h2")] });
    env.check("(setup) plan accepted", planned.ok === true, JSON.stringify(planned));
    const m = await lastSeq();
    const startP = env.core("start", OW, planned.planId).catch((e) => ({ ok: false, error: String(e) }));
    await env.waitUntil(async () => (await env.call("return globalThis.__d2gate.hit")) > 0, { timeoutMs: 30_000, what: "createSession of h1 held" });
    const created = (await evAfter(m, "run.created", (e) => e.owner === OW))[0];
    const runId = created?.run;
    const att = (await evAfter(m, "attempt.started", (e) => e.run === runId && e.task === "h1"))[0];
    env.check("(setup) h1's Attempt is `starting`: attempt.started is journaled, no attempt.session, no prompt yet", !!att && (await evAfter(m, "attempt.session", (e) => e.attempt === att.attempt)).length === 0 && (await evAfter(m, "sent", (e) => e.purpose === "start")).length === 0, JSON.stringify(att));
    let pauseDone = false;
    const pauseP = env.core("control", OW, runId, "h1", "pause", "K14 시작 중").then((r) => ((pauseDone = true), r), (e) => ((pauseDone = true), { ok: false, error: String(e) }));
    await env.sleep(3000);
    env.check("the pause waits in the serial command queue behind the launch: not answered, no pause_added yet while the Attempt is starting", !pauseDone && (await evAfter(m, "pause_added", (e) => e.run === runId && e.task === "h1")).length === 0, `answered=${pauseDone}`);
    await env.call("globalThis.__d2gate.release(); return true;"); // the session is created now
    const pr = await pauseP;
    await startP;
    env.check("the pause is accepted once the launch is over", pr.ok === true, JSON.stringify(pr));
    const sid = (await evAfter(m, "attempt.session", (e) => e.attempt === att?.attempt))[0]?.sid;
    const sent = sid ? (await evAfter(m, "sent", (e) => e.sid === sid && e.purpose === "start"))[0] : null;
    const mark = (await evAfter(m, "pause_added", (e) => e.run === runId && e.task === "h1"))[0];
    env.check("order in the journal: the first prompt (sent purpose=start) comes BEFORE the pause mark (the mark never meets a starting Attempt without a prompt)", !!sent && !!mark && sent.seq < mark.seq, JSON.stringify([sent?.seq, mark?.seq]));
    const halted = sid ? await env.tryWait(async () => (await evAfter(m, ["pause_requested", "abort_requested", "pause_leak"], (e) => e.sid === sid || e.attempt === att?.attempt)).length > 0, { timeoutMs: 40_000, what: "the pause stopped the turn" }) : null;
    const rec = sid ? await evAfter(m, ["pause_requested", "abort_requested", "pause_leak"], (e) => e.sid === sid || e.attempt === att?.attempt) : [];
    env.check("the turn the first prompt started is stopped: pause_requested + abort_requested (reason pause), and pause_leak / re-abort if the turn started after the first abort", !!halted && rec.some((e) => e.kind === "pause_requested") && rec.some((e) => e.kind === "abort_requested"), JSON.stringify(rec.map((e) => [e.kind, e.reason ?? null])));
    if (sid) await env.tryWait(() => !env.sse.state.busy.has(sid), { timeoutMs: 60_000, what: "h1 idle" });
    env.check("h1 is idle afterwards (nothing keeps running under the mark)", !sid || !env.sse.state.busy.has(sid), "still busy");
    env.check("the other task h2 was not paused and started normally", !!(await env.tryWait(async () => (await env.sids(runId)).h2, { timeoutMs: 30_000, what: "h2 session" })), "h2 has no session");
    await cancelRunBestEffort(OW, runId);
    await env.unswallow(OW);
  });
});
