// D3 escalation / freeze (design 7, 5.24.5, 5.24.6, 5.24.14, 5.24.17, 5.24.18): `about` semantics of the escalation
// clock, the owner ending without completion (freeze + retry prompt), an owner-less Run and `adopt` with orphan:true,
// and the slot rule (orchestrate tasks do not use up the leaf slots).
// W8 (checklist v2, DRV3): R9 done refused while a sub-run is live, K6c ps_view is no resolution. R12/R13: d6.mjs.
//
//   node e2e/drivers/d3.mjs --out <dir> [--port 14987]
import { DRIVER_AGENT, OWNER_AGENT, QUIET_LIMITS, STAY_PROMPT, api, callTool, cancelEverything, cancelRunBestEffort, endOfSid, head, runDriver, startReadRun, startTree, synth, userTexts } from "./common.mjs";

const LIMITS = { ...QUIET_LIMITS, escalate_after: 4000, orphan_after: 3000, global_limit: 6 };

async function twoLevel(env, owner, name) {
  const plan = {
    objective: `D3 ${name}`,
    max_concurrent: 2,
    tasks: [
      { id: "A", title: "지휘", agent: "OpenCode-Builder", profile: "orchestrate", write_scope: ["src/**"], prompt: STAY_PROMPT, done_when: "OK" },
      { id: "B", title: "곁가지", agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK" },
    ],
  };
  const planned = await env.core("plan", owner, plan);
  if (!planned.ok) throw new Error(`top plan rejected: ${JSON.stringify(planned)}`);
  const started = await env.core("start", owner, planned.planId);
  const sid = {};
  await env.waitUntil(async () => {
    const evs = await env.events();
    for (const e of evs) if (e.kind === "attempt.session" && e.run === started.runId) {
      const a = evs.find((x) => x.kind === "attempt.started" && x.attempt === e.attempt);
      if (a) sid[a.task] = e.sid;
    }
    return sid.A && sid.B;
  }, { what: "A and B sessions" });
  const sub = await startReadRun(env, sid.A, { tasks: ["g1", "g2"], prompt: STAY_PROMPT }); // W8: a real child that is not told to stay reports done by itself (child footer) and ends what the script plays
  await env.sleep(2500);
  return { runId: started.runId, sid, sub };
}

await runDriver({ id: "D3", defaultPort: 14987, limits: LIMITS }, async (env) => {
  const O = await env.topSession("D3 owner");
  await env.realTurn(O, "OK만 답하라.", { agent: OWNER_AGENT });
  const t1 = await twoLevel(env, O, "escalation");
  const { A } = t1.sid;
  const G1 = t1.sub.sids.g1;
  const G2 = t1.sub.sids.g2;
  // W8: the middle agent A is a REAL model session. When the supervisor wakes it (the children's events are A's events) it answered the children by
  // itself with ps_control ("OK - proceed and report done"), which resolved the causes this driver wants to leave open and ended the sub-run before the
  // freeze step. The script plays A, so the supervisor's prompts to A are dropped by the probe (A got its first prompt already).
  await env.probes();
  await env.swallow(A);
  let adopter = null; // the top-level session that adopted the owner-less Run
  let orphanRun = null;
  const unresolved = async () => (await env.events()).filter((e) => e.kind === "signal" && e.signal === "subtree_unresolved");

  await env.step("an unanswered blocked report goes up exactly one step after escalate_after, once per cause", ["K6a","K6b"], async () => {
    await env.core("report", G1, { kind: "blocked", text: "막힘 1" });
    const t = Date.now();
    const res = await env.core("wait", O, { runId: t1.runId, timeoutMs: 20_000 });
    const hit = (res.events ?? []).find((e) => e.signal === "subtree_unresolved");
    env.check("the root gets subtree_unresolved", !!hit, JSON.stringify(res).slice(0, 300));
    env.check("after about escalate_after (4 s), not at once", Date.now() - t >= 3000 && Date.now() - t < 15_000, `${Date.now() - t} ms`);
    env.check("it concerns the middle agent's task A", hit?.task === "A", JSON.stringify(hit));
    await env.core("wait", O, { runId: t1.runId, timeoutMs: 300 }); // ack
    await env.sleep(7000);
    env.check("the same cause is not escalated a second time", (await unresolved()).length === 1, `signals=${(await unresolved()).length}`);
  });

  await env.step("a ps_report with about for the event stops the clock (no escalation)", ["K6c"], async () => {
    const before = (await unresolved()).length;
    await env.core("report", G2, { kind: "blocked", text: "막힘 2" });
    const ev = (await env.events()).filter((e) => e.kind === "signal" && e.run === t1.sub.runId && /blocked/.test(String(e.signal))).at(-1);
    const rep = await env.core("report", A, { kind: "blocked", text: "올립니다: 손자 막힘", about: [{ run: t1.sub.runId, seq: ev.seq }] });
    env.check("A's report with about is accepted", rep.ok !== false, JSON.stringify(rep));
    await env.sleep(7000);
    env.check("no new subtree_unresolved for the covered cause", (await unresolved()).length === before, `before=${before} after=${(await unresolved()).length}`);
  });

  await env.step("a ps_ask WITHOUT about does not stop the clock", ["K6c"], async () => {
    const before = (await unresolved()).length;
    await env.core("report", G1, { kind: "conflict", text: "충돌 3" });
    void env.core("ask", A, { question: "관련 없는 질문", timeoutMs: 12_000 }).catch(() => {});
    await env.sleep(8000);
    env.check("the conflict was escalated although A was asking something unrelated", (await unresolved()).length === before + 1, `before=${before} after=${(await unresolved()).length}`);
  });

  await env.step("the middle agent fails: its sub-run freezes, the parent gets subtree_unresolved, no prompt goes to the ended session", ["K9"], async () => {
    const f = await env.core("report", A, { kind: "failed", text: "지휘 실패" });
    env.check("A's failed report accepted", f.ok !== false, JSON.stringify(f));
    await env.waitUntil(async () => (await env.events()).some((e) => e.kind === "run.state" && e.run === t1.sub.runId && e.state === "frozen"), { timeoutMs: 30_000, what: "frozen sub-run" });
    env.check("the sub-run is frozen in the journal", true);
    const n = (await userTexts(env, A)).length;
    await env.sleep(3000);
    env.check("the ended session got no further prompt", (await userTexts(env, A)).length === n);
  });

  await env.step("retry: a new Attempt takes over the frozen sub-run and its first prompt lists it", ["K9"], async () => {
    const r = await env.core("control", O, t1.runId, "A", "retry", "", { mode: "fresh" });
    env.check("retry accepted", r.ok, JSON.stringify(r));
    const sess = await env.waitUntil(async () => {
      const evs = await env.events();
      return evs.filter((e) => e.kind === "attempt.session" && evs.find((x) => x.kind === "attempt.started" && x.attempt === e.attempt && x.run === t1.runId && x.task === "A" && x.n >= 2))[0];
    }, { timeoutMs: 40_000, what: "second attempt session" });
    const texts = (await userTexts(env, sess.sid)).join("\n");
    env.check("the start prompt names the sub-run id", texts.includes(t1.sub.runId), texts.slice(0, 300));
    env.check("... and says the sub-run already ran (ps_view runs / ps_wait)", /ps_view/.test(texts) && /ps_wait/.test(texts), texts.slice(0, 300));
    env.check("the sub-run runs again (frozen -> running)", (await env.events()).some((e) => e.kind === "run.state" && e.run === t1.sub.runId && e.state === "running" && e.t > Date.now() - 60_000));
  });

  await env.step("owner session deleted for real: OpenCode deletes the child sessions with it, so the Run ends and nobody prompts the dead sessions", ["X2"], async () => {
    const O2 = await env.topSession("D3 vanishing owner");
    const run2 = await startReadRun(env, O2, { tasks: ["o1", "o2"], prompt: STAY_PROMPT });
    const dead = new Set([O2, ...Object.values(run2.sids)]);
    const del = await api(env, "DELETE", `/session/${encodeURIComponent(O2)}`);
    const deletedAt = Date.now();
    env.check("the owner session was deleted", del.status < 300, `${del.status}`);
    await env.sleep(5000);
    env.check("the child sessions went with it (server cascade)", (await api(env, "GET", `/session/${encodeURIComponent(run2.sids.o1)}`)).status === 404);
    await env.sleep(35_000); // longer than the first resend window of a wake prompt
    const evs = await env.events();
    const last = evs.filter((e) => e.kind === "run.state" && e.run === run2.runId).at(-1);
    env.check("the Run ended instead of hanging (its sessions are gone)", ["failed", "cancelled", "done", "done_unverified", "orphaned"].includes(last?.state), JSON.stringify(last));
    const late = evs.filter((e) => e.kind === "sent" && dead.has(e.sid) && e.t > deletedAt + 3000);
    env.check("no prompt went to a deleted session after the deletion", late.length === 0, JSON.stringify(late.slice(0, 3)));
  });

  await env.step("an owner-less Run (owner gone, children alive) is listed for new sessions and can be adopted with orphan:true", ["X2"], async () => {
    // A real deletion cannot produce this state (the server cascades), so the runtime event is synthesized for a LIVE owner:
    // the core only sees "session_deleted", exactly what the event hook would hand it. Adoption itself is the real call.
    const O5 = await env.topSession("D3 owner to orphan");
    const run5 = await startReadRun(env, O5, { tasks: ["p1", "p2"], prompt: STAY_PROMPT });
    await env.core("onRuntime", { sid: O5, type: "session_deleted" });
    await env.sleep(6000); // orphan_after is 3 s
    const O3 = await env.topSession("D3 new session");
    adopter = O3;
    const view = await env.core("view", O3, { mode: "runs" });
    env.check("the new top-level session sees the orphaned Run", JSON.stringify(view).includes(run5.runId), JSON.stringify(view).slice(0, 400));
    const child = run5.sids.p1;
    const refused = await env.core("control", child, run5.runId, "*", "adopt", "", { orphan: true });
    env.check("a PS child cannot adopt an orphaned Run", refused.ok === false || (refused.results ?? []).every((r) => !r.ok), JSON.stringify(refused));
    const ok = await env.core("control", O3, run5.runId, "*", "adopt", "", { orphan: true });
    env.check("a top-level session of the project adopts it", ok.ok === true || (ok.results ?? []).some((r) => r.ok), JSON.stringify(ok));
    env.check("adopted_orphan is journaled", (await env.events()).some((e) => e.kind === "adopted_orphan"));
    orphanRun = run5.runId;
  });

  await env.step("slots count leaves: 3 orchestrate tasks with global_limit 6 still let their 6 sub-tasks start", ["X4"], async () => {
    // The earlier steps left live attempts that hold leaf slots (a frozen or paused attempt keeps its session). Free them so
    // the six sub-tasks below are the only leaves, then six leaves fit into global_limit 6 only if the three orchestrators
    // do not count as leaves.
    await env.core("control", O, t1.runId, "", "cancel", "slot test");
    if (adopter && orphanRun) await env.core("control", adopter, orphanRun, "", "cancel", "slot test");
    await env.waitUntil(async () => {
      const evs = await env.events();
      // an attempt ends with attempt.ended, or by its own terminal report (done / failed)
      const ended = new Set(evs.filter((e) => e.kind === "attempt.ended" || (e.kind === "attempt.report" && (e.report === "done" || e.report === "failed"))).map((e) => e.attempt));
      return evs.filter((e) => e.kind === "attempt.started").every((e) => ended.has(e.attempt));
    }, { timeoutMs: 120_000, what: "all earlier attempts ended" });
    const O4 = await env.topSession("D3 slots");
    const orch = (id) => ({ id, title: id, agent: "OpenCode-Builder", profile: "orchestrate", write_scope: [`src/${id}/**`], prompt: STAY_PROMPT, done_when: "OK" });
    const planned = await env.core("plan", O4, { objective: "D3 slots", max_concurrent: 3, tasks: [orch("x1"), orch("x2"), orch("x3")] });
    env.check("plan with 3 orchestrate tasks accepted", planned.ok, JSON.stringify(planned));
    const st = await env.core("start", O4, planned.planId);
    const sids = {};
    await env.waitUntil(async () => {
      const evs = await env.events();
      for (const e of evs) if (e.kind === "attempt.session" && e.run === st.runId) {
        const a = evs.find((x) => x.kind === "attempt.started" && x.attempt === e.attempt);
        if (a) sids[a.task] = e.sid;
      }
      return Object.keys(sids).length === 3;
    }, { what: "three orchestrators" });
    const subs = [];
    for (const id of ["x1", "x2", "x3"]) subs.push(await startReadRun(env, sids[id], { tasks: [`${id}a`, `${id}b`], prompt: STAY_PROMPT }));
    env.check("all six sub-tasks got a session", subs.every((s) => Object.keys(s.sids).length === 2));
  });

  // =====================================================================================================================
  // W8 additions (checklist v2 DRV3): R9 done refused while a sub-run is live (attempt on record), K6c ps_view is no resolution.
  // (R12 nag path and R13 orchestrator exceptions need other limits: e2e/drivers/d6.mjs.)
  // =====================================================================================================================
  await env.step("(setup) cancel the runs of the earlier steps", async () => {
    await cancelEverything(env);
  });

  await env.step("R9: an orchestrate child cannot report done while its sub-run is live: [subruns_active] (scripted, by tool, and by a real child's tool call); done is accepted after the sub-run is over", ["R9"], async () => {
    const O9 = await env.topSession("D3 R9 owner");
    const T = await startTree(env, O9);
    const { A } = T.sid;
    const scripted = await env.core("report", A, { kind: "done", text: "너무 일찍 끝" });
    env.check("core.report(done) is refused with subruns_active", scripted.ok === false && scripted.error === "subruns_active", JSON.stringify(scripted));
    const viaTool = await callTool(env, "ps_report", { kind: "done", text: "너무 일찍 끝 (tool)" }, A);
    env.check("tool ps_report(done) answers [subruns_active] (the attempt is on record in driver-calls.jsonl)", /^\[subruns_active\]/.test(viaTool), head(viaTool));
    env.check("A is still working and no done signal exists for A", !(await endOfSid(env, A)) && (await env.signals("done", (e) => e.run === T.runId && e.task === "A")).length === 0, "A ended or a done signal exists");
    // the real thing: a real child's own tool call (a tool part in the DB)
    await env.realTurn(A, "ps_report 도구를 kind=\"done\", text=\"끝\" 으로 정확히 한 번 호출해라. 호출한 뒤에는 결과의 첫 줄만 그대로 답해라. 다른 도구는 부르지 마라.");
    const hasRealPart = async () => (await env.messages(A)).some((m) => m.parts.some((p) => p.type === "tool" && p.tool === "ps_report" && p.state?.status === "completed" && /subruns_active/.test(String(p.state?.output ?? ""))));
    let real = await hasRealPart();
    if (!real) {
      await env.realTurn(A, "ps_report 도구 호출이 필요하다. 지금 ps_report(kind=\"done\", text=\"끝\") 를 호출해라.");
      real = await hasRealPart();
    }
    env.check("a REAL child call: the DB holds a completed ps_report tool part whose output is [subruns_active]", real, "the model did not call ps_report(done) in two tries");
    const done0 = (await env.signals("done", (e) => e.run === T.runId && e.task === "A")).length;
    env.check("... and the Run still has no accepted done from A", done0 === 0, `${done0}`);
    env.fact("R9", { attempted: true, error: viaTool, subRunState: (await env.snap(T.sub.runId)).state, acceptedDone: done0 > 0, realToolPartInDb: real });
    // after the sub-run is over the same call is accepted and the supervisor adds the sub-run summary
    await env.core("control", A, T.sub.runId, "", "cancel", "R9: sub-run done");
    await env.tryWait(async () => (await env.snap(T.sub.runId)).state === "cancelled", { timeoutMs: 15_000 });
    const ok = await env.core("report", A, { kind: "done", text: "하위가 끝나서 완료" });
    env.check("done is accepted once no sub-run is live", ok.ok === true, JSON.stringify(ok));
    const sig = (await env.signals("done", (e) => e.run === T.runId && e.task === "A"))[0];
    env.check("the done event carries the supervisor's sub-run summary", /하위 Run:/.test(String(sig?.note)), JSON.stringify(sig));
    await cancelRunBestEffort(env, O9, T.runId);
  });

  await env.step("K6c: looking (ps_view, ps_wait) is NOT a resolution: the cause still climbs after escalate_after", ["K6c", "K6b"], async () => {
    const O10 = await env.topSession("D3 K6c owner");
    const T = await startTree(env, O10);
    const { A } = T.sid;
    const G1 = T.sub.sids.g1;
    const t0 = Date.now();
    await env.core("report", G1, { kind: "blocked", text: "ps_view 는 해소가 아니다" });
    const causeAt = (await env.signals("blocked", (e) => e.run === T.sub.runId))[0]?.t ?? t0;
    const viewAt = Date.now();
    // A looks at the problem several times while the clock runs
    for (let i = 0; i < 3; i++) {
      await callTool(env, "ps_view", { run_id: T.sub.runId, mode: "status" }, A);
      await callTool(env, "ps_view", { run_id: T.sub.runId, mode: "node", node: "g1" }, A);
      await env.sleep(700);
    }
    const hit = await env.tryWait(async () => (await env.signals("subtree_unresolved", (e) => e.run === T.runId && e.task === "A"))[0], { timeoutMs: 20_000, everyMs: 200, what: "subtree_unresolved" });
    env.check("the cause was escalated although A looked at it with ps_view (3 x 2 calls)", !!hit, "no subtree_unresolved");
    env.check("K6b: and not before escalate_after (4 s - 1 s) of the cause", !hit || hit.t - t0 >= 3000, `${hit ? hit.t - t0 : "?"} ms`);
    env.check("the climbing sentence carries no word of the grandchild's own text", !hit || !/해소가 아니다/.test(String(hit.note)), JSON.stringify(hit));
    env.fact("K6c", { viewAt, causeAt, escalateAfter: 4000, escalatedAt: hit?.t ?? null });
    await cancelRunBestEffort(env, O10, T.runId);
  });

  // =====================================================================================================================
  // FIX8 additions (round-8 audit, DRV3): K6c (every resolution action), K6e (level 2, ps_ask about, top-level wake), K9 (cancel of the
  // frozen sub-run), X2 (orphan_after inactivity). Every step builds its own tree and cancels it; the middle agents are PLAYED by the
  // script (their prompts are swallowed by the probe) so a real model cannot resolve a cause the step wants to leave open.
  // =====================================================================================================================
  const evidence = (env.meta.fix8 = {});
  const note = (key, value) => {
    evidence[key] = value;
    console.log(`[D3] evidence ${key}: ${JSON.stringify(value)}`);
  };
  const ESC = LIMITS.escalate_after;

  /** plan + start a Run owned by `ownerSid` (a middle agent) and wait for all its sessions. tasks: [{ id, profile?, write_scope? }] */
  async function startSub(env, ownerSid, tasks, extra = {}) {
    const plan = {
      objective: `D3 fix8 sub-run of ${ownerSid.slice(-6)}`,
      max_concurrent: Math.max(2, tasks.length),
      tasks: tasks.map((t) => ({ id: t.id, title: t.id, agent: DRIVER_AGENT, profile: t.profile ?? "read", prompt: STAY_PROMPT, done_when: "OK", ...(t.write_scope && { write_scope: t.write_scope }) })),
      ...extra,
    };
    const planned = await env.core("plan", ownerSid, plan);
    if (!planned?.ok) throw new Error(`sub plan rejected: ${JSON.stringify(planned).slice(0, 400)}`);
    const started = await env.core("start", ownerSid, planned.planId);
    if (!started?.ok) throw new Error(`sub start failed: ${JSON.stringify(started).slice(0, 300)}`);
    let sids = {};
    await env.waitUntil(async () => ((sids = await env.sids(started.runId)), tasks.every((t) => sids[t.id])), { timeoutMs: 90_000, what: `sessions of ${started.runId}` });
    return { runId: started.runId, sids };
  }

  /** the seq (and time) of the latest signal of one kind that a task of a Run raised */
  async function causeOf(env, runId, taskId, kind) {
    const e = (await env.signals(kind, (x) => x.run === runId && x.task === taskId)).at(-1);
    if (!e) throw new Error(`no ${kind} signal of ${runId}:${taskId}`);
    return { seq: e.seq, t: e.t };
  }

  /** subtree_unresolved events (all levels) that are about the cause { run, seq } */
  const climbs = async (env, key) => (await env.signals("subtree_unresolved", (e) => (e.about ?? []).some((a) => a.run === key.run && a.seq === key.seq)));

  /** the escalation bookkeeping of the supervisor (journaled snapshot): the entry of one cause, or null */
  async function causeEntry(env, key) {
    const snap = (await env.evs("escalation_snapshot")).at(-1)?.snapshot;
    return snap?.causes?.find((c) => c.key.run === key.run && c.key.seq === key.seq) ?? null;
  }

  await env.step("K6c: answer, redirect, stop, retry and cancel by the owner each resolve their own cause (one cause per action): none climbs; a ps_view-only cause beside them does", ["K6c"], async () => {
    await env.probes();
    const OK = await env.topSession("D3 K6c actions owner");
    const T = await startTree(env, OK, { withSub: false });
    const AA = T.sid.A;
    await env.core("control", OK, T.runId, "B", "cancel", "free a leaf slot: 6 sub-tasks need all of global_limit 6");
    await env.swallow(AA);
    const ids = ["g1", "g2", "g3", "g4", "g5", "g6"];
    const sub = await startSub(env, AA, ids.map((id) => ({ id })));
    await env.swallow(...Object.values(sub.sids));
    // the control cause: only looked at with ps_view; it must climb
    await env.core("report", sub.sids.g6, { kind: "blocked", text: "nobody resolves this one" });
    const ctrl = await causeOf(env, sub.runId, "g6", "blocked");
    const cases = [
      { id: "g1", kind: "blocked", action: "answer", text: "K6c answer: take option A" },
      { id: "g2", kind: "conflict", action: "redirect", text: "K6c redirect: use the other file" },
      { id: "g3", kind: "blocked", action: "stop", text: "" },
      { id: "g4", kind: "failed", action: "retry", text: "", opts: { mode: "fresh" } }, // retry is refused for a working attempt: the cause is the child's own failure
      { id: "g5", kind: "blocked", action: "cancel", text: "K6c cancel" },
    ];
    const done = [];
    for (const c of cases) {
      const rep = await env.core("report", sub.sids[c.id], { kind: c.kind, text: `K6c ${c.action}: cause` });
      const cause = await causeOf(env, sub.runId, c.id, c.kind);
      const res = await env.core("control", AA, sub.runId, c.id, c.action, c.text, c.opts ?? {});
      const landedAfter = Date.now() - cause.t;
      done.push({ ...c, cause, landedAfter, accepted: res.ok === true, reportOk: rep.ok !== false });
      env.check(`${c.action}: the ${c.kind} report and the owner's ${c.action} were accepted`, rep.ok !== false && res.ok === true, JSON.stringify({ rep, res }).slice(0, 300));
      env.check(`${c.action}: it landed inside the window (${landedAfter} ms < escalate_after ${ESC} ms), so the test is valid`, landedAfter < ESC - 300, `${landedAfter} ms`);
    }
    // a plain ps_view of the unresolved cause does not resolve it (A looks twice)
    await callTool(env, "ps_view", { run_id: sub.runId, mode: "status" }, AA);
    await callTool(env, "ps_view", { run_id: sub.runId, mode: "node", node: "g6" }, AA);
    const key = (cause) => ({ run: sub.runId, seq: cause.seq });
    const hit = await env.tryWait(async () => (await climbs(env, key(ctrl)))[0], { timeoutMs: 20_000, everyMs: 250, what: "the control cause climbs" });
    env.check("the control cause (ps_view only) climbed once after escalate_after", !!hit && hit.run === T.runId && hit.task === "A" && hit.level === 1, JSON.stringify(hit));
    await env.sleep(ESC + 2500); // every cause started within seconds of the control cause: any wrongly open one would have climbed by now
    for (const d of done) {
      const up = await climbs(env, key(d.cause));
      const entry = await causeEntry(env, key(d.cause));
      env.check(`${d.action}: its cause did not climb (no subtree_unresolved about #${d.cause.seq})`, up.length === 0, JSON.stringify(up.map((x) => ({ seq: x.seq, level: x.level }))));
      // cancel ends the attempt first, which settles a blocked cause as "ended" before the cancel action itself is recorded; both are the owner's resolution
      const okHow = d.action === "cancel" ? ["cancel", "ended"] : [d.action];
      env.check(`${d.action}: the supervisor marks the cause resolved (how=${entry?.how})`, entry?.resolved === true && okHow.includes(entry.how), JSON.stringify(entry));
      d.how = entry?.how ?? null;
    }
    const ctrlEntry = await causeEntry(env, key(ctrl));
    env.check("the ps_view-only cause is still unresolved in the bookkeeping (a view is no resolution)", ctrlEntry?.resolved === false, JSON.stringify(ctrlEntry));
    env.check("only the control cause climbed (one subtree_unresolved for the whole sub-run)", (await env.signals("subtree_unresolved", (e) => (e.about ?? []).some((a) => a.run === sub.runId))).length === 1);
    note("K6c", { escalateAfter: ESC, control: { seq: ctrl.seq, escalatedAfterMs: hit ? hit.t - ctrl.t : null }, resolved: done.map((d) => ({ action: d.action, kind: d.kind, seq: d.cause.seq, landedAfterMs: d.landedAfter, how: d.how, climbed: false })) });
    await cancelRunBestEffort(env, OK, T.runId);
  });

  // FIX10 (checklist K6c, design 5.24.6 table row "질문 | 답함, 또는 질문 시간 초과"): a question cause (a child's ps_ask) is resolved by the owner's answer.
  await env.step("K6c: a child's ps_ask (kind question) that its owner ANSWERS is resolved and does not climb; a second question beside it that nobody answers does", ["K6c"], async () => {
    await env.probes();
    const OK = await env.topSession("D3 K6c question owner");
    const T = await startTree(env, OK);
    const AA = T.sid.A;
    await env.swallow(AA);
    await env.swallow(...Object.values(T.sub.sids));
    const { g1, g2 } = T.sub.sids;
    // two REAL ps_ask tool calls (the tool layer of the plugin, as OpenCode would run them): both stay open until answered
    const settle = (p) => { const s = { done: false, value: null }; p.then((v) => { s.done = true; s.value = v; }, (e) => { s.done = true; s.value = String(e); }); return s; };
    const answeredAsk = settle(callTool(env, "ps_ask", { text: "K6c question: which option, A or B?" }, g1, { timeoutMs: 120_000 }));
    const bareAsk = settle(callTool(env, "ps_ask", { text: "K6c question: nobody answers this one" }, g2, { timeoutMs: 120_000 }));
    const sig = async (task) => env.tryWait(async () => (await env.signals("question", (e) => e.run === T.sub.runId && e.task === task)).at(-1), { timeoutMs: 15_000, everyMs: 100, what: `question signal of ${task}` });
    const q1 = await sig("g1");
    const q2 = await sig("g2");
    env.check("both children's ps_ask raised a `question` signal in the sub-run (two open question causes)", !!q1 && !!q2, JSON.stringify({ q1: !!q1, q2: !!q2 }));
    if (!q1 || !q2) return;
    const res = await env.core("control", AA, T.sub.runId, "g1", "answer", "K6c answer: take option A");
    const landedAfter = Date.now() - q1.t;
    env.check("the owner A answers g1's question (accepted)", res.ok === true, JSON.stringify(res));
    env.check(`the answer landed inside the window (${landedAfter} ms < escalate_after ${ESC} ms), so the test is valid`, landedAfter < ESC - 300, `${landedAfter} ms`);
    await env.waitUntil(() => answeredAsk.done, { timeoutMs: 15_000, what: "g1's ps_ask returns" }).catch(() => null);
    env.check("g1's ps_ask tool returned the owner's answer", answeredAsk.done && /take option A/.test(String(answeredAsk.value)), head(answeredAsk.value));
    // the contrast: the same KIND of cause that nobody answered climbs
    const hit = await env.tryWait(async () => (await climbs(env, { run: T.sub.runId, seq: q2.seq }))[0], { timeoutMs: 20_000, everyMs: 250, what: "the unanswered question climbs" });
    env.check("the unanswered question (g2, same kind) climbed once after escalate_after, to A's parent (top Run, task A, level 1)", !!hit && hit.run === T.runId && hit.task === "A" && hit.level === 1, JSON.stringify(hit));
    await env.sleep(ESC + 2500); // the answered cause started within a second of the unanswered one: if it were still open it would have climbed by now
    const up = await climbs(env, { run: T.sub.runId, seq: q1.seq });
    env.check(`the ANSWERED question did not climb (no subtree_unresolved about #${q1.seq}) although more than escalate_after + 2.5 s passed`, up.length === 0, JSON.stringify(up.map((x) => ({ seq: x.seq, level: x.level }))));
    const e1 = await causeEntry(env, { run: T.sub.runId, seq: q1.seq });
    env.check(`the supervisor marks the answered question resolved, kind=question, how=answer (kind=${e1?.kind}, how=${e1?.how})`, e1?.resolved === true && e1.kind === "question" && e1.how === "answer", JSON.stringify(e1));
    const e2 = await causeEntry(env, { run: T.sub.runId, seq: q2.seq });
    env.check("the unanswered question is still unresolved in the bookkeeping", e2?.resolved === false && e2.kind === "question", JSON.stringify(e2));
    env.check("only the unanswered question climbed (one subtree_unresolved for the whole sub-run)", (await env.signals("subtree_unresolved", (e) => (e.about ?? []).some((a) => a.run === T.sub.runId))).length === 1);
    note("K6c-question", { escalateAfter: ESC, answeredSeq: q1.seq, answeredLandedAfterMs: landedAfter, answeredHow: e1?.how ?? null, answeredClimbed: up.length > 0, unansweredSeq: q2.seq, unansweredEscalatedAfterMs: hit ? hit.t - q2.t : null });
    await cancelRunBestEffort(env, OK, T.runId);
    await Promise.race([env.waitUntil(() => bareAsk.done, { timeoutMs: 15_000, what: "g2's ask released by the cancel" }), env.sleep(15_000)]).catch(() => null);
  });

  await env.step("K6e: a cause nobody handles climbs a second level when the conducting child's own parent has a parent; the grandparent's text does not ride up", ["K6e"], async () => {
    await env.probes();
    const OK = await env.topSession("D3 K6e levels owner");
    const sub = (id, profile, extra = {}) => ({ id, title: id, agent: DRIVER_AGENT, profile, prompt: STAY_PROMPT, done_when: "OK", ...extra });
    const T = await startTree(env, OK, {
      topExtra: { budget: { max_depth: 3 } },
      subTasks: ["C", "g2"],
      subExtra: { tasks: [sub("C", "orchestrate", { write_scope: ["src/c/**"] }), sub("g2", "read")] },
    });
    const AA = T.sid.A;
    const CC = T.sub.sids.C;
    // The owner rests AFTER it started its Run, as in real use (ps_start inside a turn, the turn ends): from then on the core sees its idle state.
    await env.realTurn(OK, "OK만 답하라.", { agent: OWNER_AGENT });
    await env.swallow(AA, CC);
    const nest = await startSub(env, CC, [{ id: "h1" }, { id: "h2" }]);
    await env.swallow(...Object.values(nest.sids));
    // h1: nobody handles it. h2: its owner C answers it at once (the contrast: a handled cause never climbs, at any level)
    await env.core("report", nest.sids.h1, { kind: "blocked", text: "K6E-LEAK-WORD unhandled" });
    await env.core("report", nest.sids.h2, { kind: "blocked", text: "K6E-LEAK-WORD handled" });
    const c1 = await causeOf(env, nest.runId, "h1", "blocked");
    const c2 = await causeOf(env, nest.runId, "h2", "blocked");
    const ans = await env.core("control", CC, nest.runId, "h2", "answer", "K6e: decided");
    env.check("C answers its child h2 (the handled contrast)", ans.ok === true, JSON.stringify(ans));
    const l1 = await env.tryWait(async () => (await climbs(env, { run: nest.runId, seq: c1.seq })).find((e) => e.level === 1), { timeoutMs: 20_000, everyMs: 250, what: "level 1" });
    env.check("level 1: the cause reaches C's parent A (subtree_unresolved in A's sub-run, about the task C)", !!l1 && l1.run === T.sub.runId && l1.task === "C", JSON.stringify(l1));
    env.check("level 1 came after escalate_after of the cause", !!l1 && l1.t - c1.t >= ESC - 1000, `${l1 ? l1.t - c1.t : "?"} ms`);
    const l2 = await env.tryWait(async () => (await climbs(env, { run: nest.runId, seq: c1.seq })).find((e) => e.level === 2), { timeoutMs: 25_000, everyMs: 250, what: "level 2" });
    env.check("level 2: the same cause is raised one level further, to the top owner (subtree_unresolved in the top Run, about the task A)", !!l2 && l2.run === T.runId && l2.task === "A", JSON.stringify(l2));
    env.check("level 2 came escalate_after after level 1, not at once", !!l1 && !!l2 && l2.t - l1.t >= ESC - 1000, `${l1 && l2 ? l2.t - l1.t : "?"} ms`);
    env.check("a cause is raised once per level: no third subtree_unresolved for it", (await climbs(env, { run: nest.runId, seq: c1.seq })).length === 2);
    env.check("the handled cause (answered by C) did not climb at any level", (await climbs(env, { run: nest.runId, seq: c2.seq })).length === 0);
    const notes = [l1, l2].map((e) => String(e?.note ?? "")).join(" | ");
    env.check("the climbing sentences carry no word of the grandchild's own text", !!l1 && !!l2 && !/K6E-LEAK-WORD/.test(notes), notes);
    env.check("the climbing sentence names the Task id, kind label and elapsed time (actionable information only)", /h1|C|A/.test(notes) && /막힘/.test(notes) && /분째/.test(notes), notes);
    // FIX10: the sentence names the conducting child's Task id ("C의 하위에서 미해결 1건"), never a (truncated) session id. A session id tells nobody what to do.
    // The sender of a hop is the conducting child whose sub-tree holds the problem: C at level 1 (C's sub-run), A at level 2 (A's sub-tree, seen from the top Run).
    const names = (id) => (s) => new RegExp(`(^|[^A-Za-z0-9_])${id}의 하위에서 미해결 1건`).test(String(s ?? ""));
    const namesC = names("C");
    const namesA = names("A");
    env.check("level 1: the sentence names the conducting child's Task id ('C의 하위에서 미해결 1건') and carries no ses_ id", namesC(l1?.note) && !/ses_/.test(String(l1?.note)), String(l1?.note));
    env.check("level 2: the sentence names the conducting child's Task id ('A의 하위에서 미해결 1건': A is the conducting child of the top owner) and carries no ses_ id", namesA(l2?.note) && !/ses_/.test(String(l2?.note)), String(l2?.note));
    note("K6e-level2", { escalateAfter: ESC, level1After: l1 ? l1.t - c1.t : null, level2After: l1 && l2 ? l2.t - l1.t : null, level1: { run: l1?.run, task: l1?.task }, level2: { run: l2?.run, task: l2?.task, note: l2?.note } });

    // (c) the top-level owner is NOT in ps_wait: level 2 wakes it (a prompt while it rests) and a toast says that it reached the top
    const top = await env.tryWait(async () => (await env.prompts(OK)).find((p) => p.t >= (l2?.t ?? Infinity) - 200 && /subtree_unresolved/.test(p.text)), { timeoutMs: 20_000, everyMs: 300, what: "wake prompt of the top owner" });
    env.check("the idle top-level owner (not in ps_wait) got a wake prompt (not noReply) with the level-2 event", !!top && top.swallowed === false && top.noReply === false, JSON.stringify(top));
    const toasts = await env.toasts();
    env.check("a toast said that the problem reached the top", toasts.some((x) => /unresolved problem reached the top/.test(x.message) && x.t >= (l2?.t ?? Infinity) - 200), JSON.stringify(toasts.slice(-4)));
    env.check("... and the immediate-event toast named 하위 트리 미해결", toasts.some((x) => /하위 트리 미해결/.test(x.message) && x.t >= (l2?.t ?? Infinity) - 200), JSON.stringify(toasts.slice(-4)));
    env.check("the wake prompt of the top owner names the conducting child's Task id ('A의 하위에서 미해결 1건') and carries no ses_ id", !!top && namesA(top.text) && !/ses_/.test(String(top.text)), String(top?.text).slice(0, 300));
    const topToasts = toasts.filter((x) => x.t >= (l2?.t ?? Infinity) - 200);
    const reached = topToasts.find((x) => /unresolved problem reached the top/.test(x.message));
    env.check("the 'reached the top' toast names the conducting child's Task id ('A의 하위에서 미해결 1건')", !!reached && namesA(reached.message), JSON.stringify(reached));
    env.check("no toast shown for level 2 carries a ses_ id", topToasts.length > 0 && topToasts.every((x) => !/ses_/.test(x.message)), JSON.stringify(topToasts.map((x) => x.message)));
    note("K6e-top-wake-idle", { prompt: top ? { noReply: top.noReply, t: top.t, text: top.text.slice(0, 160) } : null, toasts: toasts.filter((x) => x.t >= (l2?.t ?? Infinity) - 200).map((x) => x.message.slice(0, 100)) });
    await env.waitUntil(async () => (await env.evs("delivered", (e) => e.to === OK && (e.seqs ?? []).includes(l2?.seq))).length > 0, { timeoutMs: 120_000, everyMs: 500, what: "level-2 wake confirmed by the top owner" }).catch(() => null);

    // the same top owner while it is BUSY (core status "busy", synthesized: the real session is not generating) gets the wake as noReply
    await env.waitUntil(() => !env.sse.state.busy.has(OK), { timeoutMs: 60_000, what: "top owner idle" }).catch(() => null);
    await env.sleep(1500);
    await synth(env, OK, "busy");
    await env.core("report", nest.sids.h2, { kind: "conflict", text: "K6E-LEAK-WORD third cause" });
    const c3 = await causeOf(env, nest.runId, "h2", "conflict");
    const l2b = await env.tryWait(async () => (await climbs(env, { run: nest.runId, seq: c3.seq })).find((e) => e.level === 2), { timeoutMs: 30_000, everyMs: 250, what: "level 2 of the third cause" });
    env.check("a second unhandled cause climbs to level 2 as well", !!l2b && l2b.run === T.runId, JSON.stringify(l2b));
    const topB = await env.tryWait(async () => (await env.prompts(OK)).find((p) => p.t >= (l2b?.t ?? Infinity) - 200 && /subtree_unresolved/.test(p.text)), { timeoutMs: 20_000, everyMs: 300, what: "noReply wake of the busy top owner" });
    env.check("the busy top-level owner (not in ps_wait) is woken with a noReply message", !!topB && topB.noReply === true && topB.swallowed === false, JSON.stringify(topB));
    note("K6e-top-wake-busy", { prompt: topB ? { noReply: topB.noReply, t: topB.t, text: topB.text.slice(0, 160) } : null, how: "core status busy was synthesized with onRuntime(busy); the noReply prompt itself is a real server call" });
    await synth(env, OK, "idle"); // the unconfirmed noReply wake is resent as a real prompt now that the owner rests (5.24.13)
    const resent = await env.tryWait(async () => (await env.prompts(OK)).find((p) => p.t > (topB?.t ?? Infinity) && p.noReply === false && /subtree_unresolved/.test(p.text)), { timeoutMs: 30_000, everyMs: 300, what: "resent wake" });
    env.check("when the owner rests, the unconfirmed noReply wake is resent as a real prompt", !!resent, "no resend");
    await env.waitUntil(async () => (await env.evs("delivered", (e) => e.to === OK && (e.seqs ?? []).includes(l2b?.seq))).length > 0, { timeoutMs: 120_000, everyMs: 500, what: "resent wake confirmed" }).catch(() => null);
    await cancelRunBestEffort(env, OK, T.runId);
  });

  await env.step("K6e: while the owner has a ps_ask about the cause open, that cause's clock stands still (a cause beside it climbs); after the answer the clock runs on", ["K6e"], async () => {
    await env.probes();
    const OK = await env.topSession("D3 K6e ask owner");
    const T = await startTree(env, OK);
    const AA = T.sid.A;
    await env.swallow(AA);
    await env.swallow(...Object.values(T.sub.sids));
    const { g1, g2 } = T.sub.sids;
    await env.core("report", g1, { kind: "blocked", text: "K6e ask: covered by the ask" });
    await env.core("report", g2, { kind: "blocked", text: "K6e ask: not covered" });
    const covered = await causeOf(env, T.sub.runId, "g1", "blocked");
    const bare = await causeOf(env, T.sub.runId, "g2", "blocked");
    // A asks its parent about g1's cause (ps_ask about=[cause]); the question stays open for a long time
    const asked = callTool(env, "ps_ask", { text: "K6e: what shall I do about g1?", about: [{ run: T.sub.runId, seq: covered.seq }] }, AA, { timeoutMs: 120_000 });
    let askSettled = false;
    asked.then(() => (askSettled = true), () => (askSettled = true));
    const askAt = Date.now();
    const bareHit = await env.tryWait(async () => (await climbs(env, { run: T.sub.runId, seq: bare.seq }))[0], { timeoutMs: 20_000, everyMs: 250, what: "the uncovered cause climbs" });
    env.check("the cause beside it (no about) climbed after escalate_after: the clock works", !!bareHit && bareHit.run === T.runId && bareHit.task === "A", JSON.stringify(bareHit));
    await env.sleep(ESC * 2);
    const heldFor = Date.now() - askAt;
    env.check(`the covered cause did NOT climb while the ask was open (${heldFor} ms > 2 x escalate_after)`, (await climbs(env, { run: T.sub.runId, seq: covered.seq })).length === 0 && heldFor > ESC * 2, JSON.stringify((await climbs(env, { run: T.sub.runId, seq: covered.seq })).map((x) => x.seq)));
    env.check("the ask is still open (no answer, no timeout)", !askSettled);
    const entryOpen = await causeEntry(env, { run: T.sub.runId, seq: covered.seq });
    env.check("the cause itself is still unresolved (only its clock stood still)", entryOpen?.resolved === false, JSON.stringify(entryOpen));
    env.check("the supervisor holds a clock pause for it (reason ask, key = the cause)", !!(await env.evs("escalation_snapshot")).at(-1)?.snapshot?.pauses?.some((p) => p.reason === "ask" && p.key === JSON.stringify([T.sub.runId, covered.seq]) && p.to === null), JSON.stringify((await env.evs("escalation_snapshot")).at(-1)?.snapshot?.pauses));
    // the owner answers the ask: the clock runs again and the cause climbs after the rest of its time
    const answered = await env.core("control", OK, T.runId, "A", "answer", "K6e: leave it to me");
    const answerAt = Date.now();
    env.check("the top owner answers the ask", answered.ok === true, JSON.stringify(answered));
    const asRes = await Promise.race([asked, env.sleep(15_000).then(() => null)]);
    env.check("the ps_ask tool returned the answer", typeof asRes === "string" && /leave it to me/.test(asRes), head(asRes));
    const lateHit = await env.tryWait(async () => (await climbs(env, { run: T.sub.runId, seq: covered.seq }))[0], { timeoutMs: 20_000, everyMs: 250, what: "the covered cause climbs after the ask" });
    env.check("after the ask ended the covered cause climbs (clock resumed)", !!lateHit && lateHit.t >= answerAt - 200, JSON.stringify(lateHit));
    note("K6e-ask", { escalateAfter: ESC, uncoveredEscalatedAfterMs: bareHit ? bareHit.t - bare.t : null, coveredHeldForMs: heldFor, coveredEscalatedAfterAnswerMs: lateHit ? lateHit.t - answerAt : null });
    await cancelRunBestEffort(env, OK, T.runId);
  });

  /** A fails with a live sub-run (g1, g2): the sub-run freezes. Returns the tree. */
  async function failedConductor(env, title) {
    await env.probes();
    const OK = await env.topSession(title);
    const T = await startTree(env, OK);
    const f = await env.core("report", T.sid.A, { kind: "failed", text: "K9: the conducting child failed" });
    if (f.ok === false) throw new Error(`A's failed report refused: ${JSON.stringify(f)}`);
    await env.waitUntil(async () => (await env.snap(T.sub.runId)).state === "frozen", { timeoutMs: 30_000, what: "the sub-run freezes" });
    return { OK, T };
  }

  const gone = async (env, T, tCancel, label) => {
    await env.waitUntil(async () => (await env.snap(T.sub.runId)).state === "cancelled", { timeoutMs: 40_000, what: "the frozen sub-run is cancelled" });
    const state = (await env.snap(T.sub.runId)).state;
    env.check(`${label}: the frozen sub-run is cancelled (state ${state})`, state === "cancelled");
    let evs = await env.events();
    const subAttempts = evs.filter((e) => e.kind === "attempt.started" && e.run === T.sub.runId).map((e) => e.attempt);
    await env.tryWait(async () => (await env.evs("abort_requested", (e) => subAttempts.includes(e.attempt) && e.t >= tCancel - 200)).length >= 2, { timeoutMs: 15_000, everyMs: 200 });
    evs = await env.events(); // re-read: the abort_requested records are journaled just after the state change we waited for
    const ended = evs.filter((e) => e.kind === "attempt.ended" && subAttempts.includes(e.attempt) && e.t >= tCancel - 200);
    env.check(`${label}: both grandchildren's attempts were ended by the cancel (${ended.map((e) => `${e.how}/${e.reason}`).join(",")})`, subAttempts.length === 2 && ended.length >= 2 && ended.every((e) => e.reason === "cancel"), JSON.stringify(ended));
    // FIX10: one abort_requested per grandchild is the normal case; a second record for the same attempt a few hundred ms later was seen in one run of two (the cancel cascade
    // reaches the attempt twice). Both are aborts of the same two sessions, so the check counts DISTINCT attempts (and prints the records when there are more).
    const abortRecs = evs.filter((e) => e.kind === "abort_requested" && subAttempts.includes(e.attempt) && e.t >= tCancel - 200);
    env.check(`${label}: the grandchildren's sessions were aborted (${abortRecs.length} abort_requested records for ${new Set(abortRecs.map((e) => e.attempt)).size} attempts)`, new Set(abortRecs.map((e) => e.attempt)).size === 2, JSON.stringify(abortRecs.map((e) => [e.attempt, e.t])));
    const late = (await env.prompts(T.sid.A)).filter((p) => p.t > tCancel);
    env.check(`${label}: no prompt went to the ended conductor's session after the cancel`, late.length === 0, JSON.stringify(late.slice(0, 2)));
    const back = evs.filter((e) => e.kind === "run.state" && e.run === T.sub.runId && e.t > tCancel && e.state !== "cancelled");
    env.check(`${label}: the sub-run never left "cancelled" again`, back.length === 0, JSON.stringify(back));
  };

  await env.step("K9: cancel of the failed conducting child's task by its owner cancels the frozen sub-run and the grandchildren with it", ["K9"], async () => {
    const { OK, T } = await failedConductor(env, "D3 K9 cancel owner");
    env.check("(precondition) the sub-run is frozen and the owner was told once: subtree_unresolved about A", (await env.signals("subtree_unresolved", (e) => e.run === T.runId && e.task === "A" && (e.frozen ?? []).includes(T.sub.runId))).length === 1);
    const tCancel = Date.now();
    const res = await env.core("control", OK, T.runId, "A", "cancel", "K9: cancel the frozen subtree");
    env.check("the owner's cancel of the failed task A is accepted", res.ok === true, JSON.stringify(res));
    await gone(env, T, tCancel, "task cancel");
    note("K9-task-cancel", { subRun: T.sub.runId, subRunState: (await env.snap(T.sub.runId)).state, topRunState: (await env.snap(T.runId)).state });
    await cancelRunBestEffort(env, OK, T.runId);
  });

  await env.step("K9: cancel of the whole top Run by the owner also cancels the frozen sub-run of the failed conducting child", ["K9"], async () => {
    const { OK, T } = await failedConductor(env, "D3 K9 run cancel owner");
    const tCancel = Date.now();
    const res = await env.core("control", OK, T.runId, "", "cancel", "K9: cancel the run");
    env.check("the owner's cancel of the Run is accepted", res.ok === true, JSON.stringify(res));
    await gone(env, T, tCancel, "run cancel");
    env.check("the top Run is cancelled too", (await env.snap(T.runId)).state === "cancelled");
  });

  await env.step("X2: an owner session that rests for orphan_after with an unconfirmed immediate event is marked orphaned (no deletion); an owner that answers its wake is not", ["X2"], async () => {
    await env.probes();
    // O7 is quiet: its wake prompts are dropped (a deterministic "never confirmed"), so it shows no sign of life after its last turn
    const O7 = await env.topSession("D3 idle owner (inactivity)");
    const run7 = await startReadRun(env, O7, { tasks: ["q1", "q2"], prompt: STAY_PROMPT });
    await env.realTurn(O7, "OK만 답하라.", { agent: OWNER_AGENT }); // the owner rests after ps_start, as in real use (the core sees its idle state only from then on)
    await env.swallow(O7);
    // O8 is the contrast: same Run, but it answers its wake (the event is confirmed, the session shows life)
    const O8 = await env.topSession("D3 answering owner (inactivity)");
    const run8 = await startReadRun(env, O8, { tasks: ["q1", "q2"], prompt: STAY_PROMPT });
    await env.realTurn(O8, "OK만 답하라.", { agent: OWNER_AGENT });
    await env.core("report", run7.sids.q1, { kind: "blocked", text: "X2 idle owner: nobody reads this" });
    await env.core("report", run8.sids.q1, { kind: "blocked", text: "X2 answering owner" });
    const ev7 = await causeOf(env, run7.runId, "q1", "blocked");
    const orphaned = await env.tryWait(async () => (await env.evs("run.state", (e) => e.run === run7.runId && e.state === "orphaned"))[0], { timeoutMs: 30_000, everyMs: 250, what: "run7 orphaned" });
    env.check("the Run of the resting, unconfirmed owner became orphaned", !!orphaned, "no run.state orphaned");
    const after = orphaned ? orphaned.t - ev7.t : null;
    env.check(`it took orphan_after (3 s) from the unconfirmed event, not less (${after} ms)`, after !== null && after >= LIMITS.orphan_after - 500 && after < 25_000, `${after} ms`);
    env.check("the owner session was NOT deleted (the inactivity path, not session_deleted)", (await api(env, "GET", `/session/${encodeURIComponent(O7)}`)).status === 200);
    env.check("the owner never confirmed: its wake prompts were dropped, nothing of the event is journaled as delivered", (await env.evs("delivered", (e) => e.to === O7)).length === 0);
    await env.sleep(Math.max(0, 11_000 - (Date.now() - ev7.t)));
    const states8 = (await env.evs("run.state", (e) => e.run === run8.runId)).map((e) => e.state);
    env.check(`the contrast Run of the owner that answered its wake was never orphaned (${states8.join(",") || "no state change"})`, !states8.includes("orphaned"), states8.join(","));
    env.check("... because its wake was confirmed", (await env.evs("delivered", (e) => e.to === O8)).length > 0);
    // the orphan can be found and taken over from a new top-level session
    const O9 = await env.topSession("D3 adopter (inactivity)");
    const view = await env.core("view", O9, { mode: "runs" });
    env.check("a new top-level session sees the orphaned Run in ps_view runs, but not the contrast Run", JSON.stringify(view).includes(run7.runId) && !JSON.stringify(view).includes(run8.runId), JSON.stringify(view).slice(0, 400));
    const ok = await env.core("control", O9, run7.runId, "*", "adopt", "", { orphan: true });
    env.check("it adopts the orphaned Run with orphan:true", ok.ok === true || (ok.results ?? []).some((r) => r.ok), JSON.stringify(ok));
    env.check("adopted_orphan is journaled for it, naming the old owner", (await env.evs("adopted_orphan", (e) => e.run === run7.runId && e.previous === O7 && e.owner === O9)).length === 1);
    note("X2-inactivity", { orphanAfter: LIMITS.orphan_after, orphanedAfterMs: after, deleted: false, contrastRunStates: states8 });
    await cancelRunBestEffort(env, O9, run7.runId);
    await cancelRunBestEffort(env, O8, run8.runId);
  });

  // FIX10 (checklist X2 "공급자 재시도 중 제외", design 5.24.18): an owner whose session is in a provider retry (session.status retry) does not count as inactive.
  await env.step("X2: an owner session in a provider retry state for longer than orphan_after is NOT orphaned (a quiet twin is); after the retry ends and it stays inactive, it becomes orphaned", ["X2"], async () => {
    await env.probes();
    const OA = Math.max(0, LIMITS.orphan_after);
    // R: the owner under test. Q: the quiet twin (identical set-up, no retry) that proves the set-up orphans in ~orphan_after.
    const mk = async (title) => {
      const owner = await env.topSession(title);
      const run = await startReadRun(env, owner, { tasks: ["q1", "q2"], prompt: STAY_PROMPT });
      await env.realTurn(owner, "OK만 답하라.", { agent: OWNER_AGENT }); // the owner rests after ps_start, as in real use
      await env.swallow(owner); // its wake prompts are dropped: a deterministic "never confirmed"
      return { owner, run };
    };
    const R = await mk("D3 retrying owner (provider retry)");
    const Q = await mk("D3 quiet twin owner (no retry)");
    await env.core("report", R.run.sids.q1, { kind: "blocked", text: "X2 retry: unconfirmed event of the retrying owner" });
    await env.core("report", Q.run.sids.q1, { kind: "blocked", text: "X2 retry: unconfirmed event of the quiet twin" });
    const cr = await causeOf(env, R.run.runId, "q1", "blocked");
    const cq = await causeOf(env, Q.run.runId, "q1", "blocked");
    // the owner R is in a provider retry from now on: exactly the server fact that event-map turns into a core `retry` event
    await synth(env, R.owner, "retry");
    const retryAt = Date.now();
    const stateEvents = (run) => env.evs("run.state", (e) => e.run === run.runId && e.state === "orphaned");
    const twin = await env.tryWait(async () => (await stateEvents(Q.run))[0], { timeoutMs: 30_000, everyMs: 250, what: "quiet twin orphaned" });
    env.check(`the quiet twin (same set-up, no retry) became orphaned ${twin ? twin.t - cq.t : "?"} ms after its unconfirmed event (orphan_after ${OA} ms): the set-up does orphan an inactive owner`, !!twin && twin.t - cq.t >= OA - 500 && twin.t - cq.t < 25_000, JSON.stringify(twin));
    const HOLD = 4 * OA; // the retry state lasts 4 x orphan_after
    await env.sleep(Math.max(0, HOLD - (Date.now() - retryAt)));
    const heldFor = Date.now() - retryAt;
    const duringRetry = await stateEvents(R.run);
    env.check(`the retrying owner's Run was NOT orphaned although its unconfirmed event is ${Date.now() - cr.t} ms old (> ${OA} ms) and the retry state lasted ${heldFor} ms (> 2 x orphan_after)`, duringRetry.length === 0 && (await env.snap(R.run.runId)).state === "running", `${JSON.stringify(duringRetry)} state=${(await env.snap(R.run.runId)).state}`);
    env.check("the owner session still exists (no deletion) and never confirmed the wake (nothing delivered): the only thing that keeps it alive is the retry state", (await api(env, "GET", `/session/${encodeURIComponent(R.owner)}`)).status === 200 && (await env.evs("delivered", (e) => e.to === R.owner)).length === 0);
    // the retry ends: the session shows one sign of life (idle) and then stays inactive
    await synth(env, R.owner, "idle");
    const idleAt = Date.now();
    const orphaned = await env.tryWait(async () => (await stateEvents(R.run))[0], { timeoutMs: 30_000, everyMs: 250, what: "retrying owner orphaned after the retry ended" });
    const afterIdle = orphaned ? orphaned.t - idleAt : null;
    env.check(`after the retry state ended and the owner stayed inactive, its Run became orphaned (${afterIdle} ms after the end of the retry, orphan_after ${OA} ms)`, !!orphaned && afterIdle >= OA - 500 && afterIdle < 25_000, JSON.stringify(orphaned));
    env.check("... and only because of the retry it took more than 4 x orphan_after after the unconfirmed event (not ~orphan_after like the quiet twin)", !!orphaned && orphaned.t - cr.t >= HOLD, `${orphaned ? orphaned.t - cr.t : "?"} ms`);
    note("X2-provider-retry", { orphanAfter: OA, quietTwinOrphanedAfterMs: twin ? twin.t - cq.t : null, retryStateHeldMs: heldFor, orphanedDuringRetry: duringRetry.length > 0, orphanedAfterRetryEndMs: afterIdle, orphanedAfterEventMs: orphaned ? orphaned.t - cr.t : null, how: "session status retry/idle were synthesized with onRuntime (a real provider retry cannot be produced on demand); the Run, the sessions and the unconfirmed wake are real" });
    await cancelRunBestEffort(env, R.owner, R.run.runId);
    await cancelRunBestEffort(env, Q.owner, Q.run.runId);
  });
});
