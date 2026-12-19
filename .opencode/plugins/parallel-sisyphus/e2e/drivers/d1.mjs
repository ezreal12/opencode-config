// D1 delivery (design 7, 5.24.13): immediate / batched / info classes, ack by the next ps call or a new assistant step,
// redelivery after a restart with the same #seq, 5 events in 100 ms keep their order, output over 1,500 characters carries
// over without loss.
//
//   node e2e/drivers/d1.mjs --out <dir> [--port 14985]
//
// W8 (checklist v2, DRV1): N1-N3 per-path delivery of a parent's message to a child, R10 idle/busy parent, R11 a-e delivery failure
// (resend with a new messageID, unreachable + toast, too_long, rate_limited), R14, R7.
//
// The script plays the children (core.report with the child's session id); the owner session O is a top-level session.
import { OWNER_AGENT, QUIET_LIMITS, STAY_PROMPT, api, callTool, head, runDriver, startReadRun, startTree, synth } from "./common.mjs";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

// note_busy_wait / control_unseen_after: a delayed note waits 4 s instead of 60 s (W8 part); no control_unseen noise in the 10-minute run
const LIMITS = { ...QUIET_LIMITS, progress_batch: 3000, ack_timeout: 3000, ack_backoff: [3000, 6000, 12000], merge_window: 0, note_busy_wait: 4000, control_unseen_after: 600_000, ask_timeout: 5000 };

await runDriver({ id: "D1", defaultPort: 14985, limits: LIMITS }, async (env) => {
  const O = await env.topSession("D1 owner");
  await env.realTurn(O, "OK만 답하라.", { agent: OWNER_AGENT });
  const MILESTONES = [...[1, 2, 3, 4, 5].map((i) => `단계${i}`), ...[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `큰단계${i}`)];
  // Since the child protocol footer (F2-11) a real child reports `done` on its own as soon as it has answered, which ended c1/c2 in the middle of
  // this script (the driver then reports into an ended attempt). The task text therefore tells the child to stay: the SCRIPT plays the reports.
  const run = await startReadRun(env, O, { tasks: ["c1", "c2", "c3"], milestones: MILESTONES, prompt: STAY_PROMPT });
  const { c1, c2, c3 } = run.sids;
  const wait = (opts) => env.core("wait", O, { runId: run.runId, ...opts });
  const seqs = (res) => (res.events ?? []).map((e) => e.seq);

  await env.step("immediate class wakes a waiting owner at once", ["R3"], async () => {
    const t = Date.now();
    const pending = wait({ timeoutMs: 20_000 });
    await env.sleep(300);
    await env.core("report", c3, { kind: "failed", text: "즉시 등급 시험: 실패" });
    const res = await pending;
    env.check("wait returns reason=event for an immediate event", res.reason === "event", JSON.stringify(res).slice(0, 300));
    env.check("... within 2 s of the report", Date.now() - t < 2500, `${Date.now() - t} ms`);
    env.check("... and the event is class immediate", (res.events ?? []).some((e) => e.cls === "immediate" && /failed/.test(String(e.signal))), JSON.stringify(res.events));
  });

  await env.step("batched class is held for progress_batch and arrives together", ["R6"], async () => {
    await env.core("wait", O, { runId: run.runId, timeoutMs: 500 }); // drain: acks the previous delivery by this next call
    await env.core("report", c1, { kind: "progress", text: "묶음 1" });
    const t = Date.now();
    const pending = wait({ timeoutMs: 20_000 });
    await env.sleep(500);
    await env.core("report", c2, { kind: "message", text: "묶음 2" });
    const res = await pending;
    const dt = Date.now() - t;
    env.check("the wait returned after about progress_batch (3 s), not at once", dt >= 2200 && dt < 12_000, `${dt} ms`);
    env.check("both batched events came in the one return", (res.events ?? []).length >= 2 && (res.events ?? []).every((e) => e.cls === "batched" || e.cls === "info"), JSON.stringify(res.events));
  });

  await env.step("an info event rides along with the next return and never wakes by itself", ["R7"], async () => {
    await env.core("wait", O, { runId: run.runId, timeoutMs: 300 });
    await env.core("onRuntime", { sid: c1, type: "retry" }); // provider retry -> info event "retrying"
    const t = Date.now();
    const quiet = await wait({ timeoutMs: 2500 });
    env.check("an info event alone does not release the wait early", quiet.reason === "timeout" || Date.now() - t >= 2000, JSON.stringify(quiet).slice(0, 200));
    await env.core("report", c1, { kind: "blocked", text: "막힘: 동봉 시험" });
    const res = await wait({ timeoutMs: 5000 });
    // the info event rides along with the NEXT RETURN, whichever it is: here the quiet wait that timed out took it
    const all = [...(quiet.events ?? []), ...(res.events ?? [])];
    const classes = all.map((e) => e.cls);
    env.check("the info event rode along with a return and the immediate event arrived", classes.includes("immediate") && classes.includes("info"), JSON.stringify(all));
    env.check("the info event was not delivered twice", all.filter((e) => e.signal === "retrying").length === 1, JSON.stringify(all.map((e) => e.signal)));
  });

  await env.step("ack by the next call: a delivered event is not delivered twice, and the journal has delivering+delivered", ["R4","R11"], async () => {
    await env.core("report", c2, { kind: "conflict", text: "충돌 A" });
    const first = await wait({ timeoutMs: 5000 });
    const seq = seqs(first)[0];
    const second = await wait({ timeoutMs: 2000 }); // the next ps call acks the first delivery
    env.check("the same #seq is not returned again", !seqs(second).includes(seq), JSON.stringify(seqs(second)));
    const evs = await env.events();
    const has = (kind) => evs.some((e) => e.kind === kind && (e.seqs ?? []).includes(seq));
    env.check("the journal records delivering and delivered for it", has("delivering") && has("delivered"), `seq ${seq}`);
  });

  await env.step("five events within 100 ms keep their order", ["R7"], async () => {
    await env.core("wait", O, { runId: run.runId, timeoutMs: 300 });
    for (let i = 1; i <= 5; i++) await env.core("report", c1, { kind: "progress", milestone: `단계${i}`, text: `순서 ${i}` });
    const res = await wait({ timeoutMs: 15_000 });
    let got = res.events ?? [];
    if (got.length < 5) got = got.concat((await wait({ timeoutMs: 8000 })).events ?? []);
    const order = got.map((e) => e.seq);
    env.check("all five arrived", got.length >= 5, `${got.length} events`);
    env.check("in seq order", order.every((s, i) => i === 0 || s > order[i - 1]), JSON.stringify(order));
  });

  await env.step("output over 1,500 characters is carried over, nothing is lost (ps_wait tool)", ["R5","R7"], async () => {
    await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 1 }, O); // drain
    const sent = [];
    for (let i = 1; i <= 8; i++) {
      const text = `큰 보고 ${i} ` + "가".repeat(880);
      await env.core("report", c1, { kind: "progress", milestone: `큰단계${i}`, text });
      sent.push(`큰 보고 ${i}`);
    }
    let all = "";
    for (let round = 0; round < 12 && !sent.every((s) => all.includes(s)); round++) {
      const out = await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 20 }, O);
      env.check(`ps_wait output ${round + 1} stays within 1,500 characters`, [...out].length <= 1600, `${[...out].length} chars`);
      if (round === 0) env.check("the first return says how many events remain", /남은 사건\s*\d+/.test(out), out.slice(-200));
      all += out;
    }
    env.check("every one of the 8 reports was delivered across the returns", sent.every((s) => all.includes(s)), sent.filter((s) => !all.includes(s)).join(","));
  });

  await env.step("an IDLE owner (not in ps_wait) gets a batched event by PROMPT after progress_batch: not early, not late (prompt path of the batching rule)", ["R6","R10"], async () => {
    await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 1 }, O); // drain: acks the earlier deliveries
    await env.realTurn(O, "OK만 답하라.", { agent: OWNER_AGENT }); // the owner's turn is over: it is idle
    const text = `유휴 소유자 시험 ${Date.now()}`;
    await env.core("report", c1, { kind: "progress", text });
    let signal = null;
    let delivering = null;
    for (let i = 0; i < 60 && !delivering; i++) {
      await env.sleep(300);
      const evs = await env.events();
      signal = evs.find((e) => e.kind === "signal" && e.signal === "progress" && String(e.note ?? "").includes(text)) ?? signal;
      delivering = signal ? evs.find((e) => e.kind === "delivering" && e.path === "prompt" && (e.seqs ?? []).includes(signal.seq)) : null;
    }
    env.check("the batched event was sent to the idle owner by prompt", !!delivering, signal ? `signal #${signal.seq}` : "signal missing");
    const delta = delivering && signal ? delivering.t - signal.t : -1;
    env.check("... not earlier than progress_batch - 1.5 s", delta >= LIMITS.progress_batch - 1500, `${delta} ms`);
    env.check("... and not later than progress_batch + one tick + 2 s", delta >= 0 && delta <= LIMITS.progress_batch + 7000, `${delta} ms`);
    // let the owner's real turn answer the wake (its next assistant step is the ack) so that the next steps start from a quiet owner
    for (let i = 0; i < 400; i++) {
      const evs = await env.events();
      if (evs.some((e) => e.kind === "delivered" && (e.seqs ?? []).includes(signal?.seq))) break;
      await env.sleep(500);
    }
    await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 1 }, O);
  });

  await env.step("restart: an event that was returned but never acked is recomputed from the journal and delivered again with the same #seq", ["R4"], async () => {
    await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 1 }, O);
    // F4-4: an event a wake prompt announced does not release a wait any more, and the owner (a real session) is woken by a prompt as soon as the
    // report is journaled. The owner must be INSIDE ps_wait when the event arrives, so that it reaches the owner by the tool result only.
    const pendingFirst = wait({ timeoutMs: 20_000 });
    await env.sleep(300);
    await env.core("report", c2, { kind: "blocked", text: "재시작 시험" });
    const first = await pendingFirst;
    const seq = seqs(first)[0];
    // A second supervisor built from the same journal = the plugin after a restart; the first one never saw an ack. T-1 cleanup (fix pass 10): the
    // replay supervisor writes to a SINK journal (like the D2 K12 step) and sends/aborts nothing, so the real journal gets no supervisor_resumed /
    // interrupted records and no duplicate seq numbers from it.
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
       const res = await c2.wait(args[4], { timeoutMs: 3000 });
       return { res, sent, sinkWrites: appended.length, sinkKinds: [...new Set(appended.map((e) => e.kind))] };`,
      [coreUrl, env.proj, LIMITS, env.outDir + "/journal", O],
      { timeoutMs: 30_000 },
    );
    const again = out.res;
    env.check("the restarted supervisor returns the same #seq again", seqs(again).includes(seq), `first=${seq} again=${JSON.stringify(seqs(again))}`);
    env.check("(honesty) the replay supervisor sent nothing to a real session and wrote only to its sink (it did write: the sink saw records)", (out.sent ?? []).length === 0 && out.sinkWrites > 0, `sent ${(out.sent ?? []).length}, sink writes ${out.sinkWrites} ${JSON.stringify(out.sinkKinds)}`);
    const evsNow = await env.events();
    const seqList = evsNow.map((e) => e.seq).filter((x) => x != null);
    env.check("the REAL journal has no supervisor_resumed record and no duplicate seq number from the replay (T-1 cleanup)", !evsNow.some((e) => e.kind === "supervisor_resumed") && new Set(seqList).size === seqList.length, `${evsNow.filter((e) => e.kind === "supervisor_resumed").length} supervisor_resumed, ${seqList.length - new Set(seqList).size} duplicate seq`);
  });

  // =====================================================================================================================
  // W8 additions (checklist v2 DRV1): N1-N3 delivery of a parent's message per path, R10 idle/busy parent, R11 delivery failure,
  // R5/R11 d,e too_long + rate_limited, R14 owner with two Runs, R7 class order. Every step has its own owner and Run.
  // =====================================================================================================================
  await env.probes();
  const cancelRun = async (owner, runId) => {
    try { await env.core("control", owner, runId, "", "cancel", "driver cleanup"); } catch { /* best effort */ }
  };
  const quiet = (sids) => env.waitUntil(() => sids.every((s) => !env.sse.state.busy.has(s)), { timeoutMs: 300_000, what: "first turns over" });
  const evAfter = async (seq, kinds, pred = () => true) => (await env.evs(kinds, (e) => e.seq > seq && pred(e)));
  const lastSeq = async () => (await env.events()).at(-1)?.seq ?? 0;
  const hasSeq = (text, n) => new RegExp(`#${n}(?!\\d)`).test(String(text ?? ""));
  const delivered = (r) => r?.delivered ?? r?.results?.[0]?.delivered;

  // ---- N1 / N2 / N3: a parent's message reaches a child by the first path that works -------------------------------------------------
  await env.step("N1 path 1: a note for a busy child waits note_busy_wait and rides the child's next ps_* tool result with its label", ["N1", "K8"], async () => {
    const OW = await env.topSession("D1 N1 owner");
    const run = await startReadRun(env, OW, { tasks: ["n1", "n2"], prompt: STAY_PROMPT });
    const { n1 } = run.sids;
    await quiet(Object.values(run.sids));
    await env.sleep(2000); // the plugin forwards the last real idle event a moment after the driver saw it; a synthetic busy must come after it
    await synth(env, n1, "busy"); // a child that is busy (inside a model call or a tool): idle mark cleared
    const m = await lastSeq();
    const res = await env.core("control", OW, run.runId, "n1", "note", "메모-툴경로 확인용");
    env.check("note accepted and queued (child is busy: not sent at once)", res.ok === true && delivered(res) === "queued", JSON.stringify(res));
    env.check("... nothing left for the child in the first 2 s", (await env.prompts(n1)).filter((x) => /메모-툴경로/.test(x.text)).length === 0, "sent early");
    const out = await callTool(env, "ps_report", { kind: "progress", text: "단계 확인" }, n1);
    env.check("the next ps_report result carries PENDING CONTROL with the labelled note", /PENDING CONTROL:/.test(out) && new RegExp(`\\[부모 지시 #${res.cseq}\\] 메모-툴경로 확인용`).test(out), head(out, 300));
    const deliv = (await evAfter(m, "delivering", (e) => e.control === true && (e.cseqs ?? []).includes(res.cseq)))[0];
    env.check("journal: delivering path=tool for that cseq", deliv?.path === "tool", JSON.stringify(deliv));
    env.factPush("N1-3", "cases", { route: "tool_result", sentText: "메모-툴경로 확인용", receivedText: String(out).split("\n").find((l) => /\[부모 지시 #\d+\]/.test(l)) ?? out, label: `[부모 지시 #${res.cseq}]` });
    await callTool(env, "ps_report", { kind: "progress", text: "다음 호출이 앞 결과의 수신 확인" }, n1);
    await env.waitUntil(async () => (await evAfter(m, "control.seen", (e) => e.cseq === res.cseq)).length > 0, { timeoutMs: 10_000, what: "control.seen" });
    env.check("receipt = the child's next ps_* call (control.seen how=next_call, a real fact, no fake ack)", (await evAfter(m, "control.seen", (e) => e.cseq === res.cseq))[0]?.how === "next_call", JSON.stringify(await evAfter(m, "control.seen", (e) => e.cseq === res.cseq)));
    await env.sleep(5000); // longer than note_busy_wait: the delayed copy must not go out once the child has it
    env.check("the delayed noReply copy did not go out (the child already had it)", (await env.prompts(n1)).filter((x) => /메모-툴경로/.test(x.text)).length === 0, "sent after receipt");
    await cancelRun(OW, run.runId);
  });

  await env.step("N1 path 3: a note for a busy child that makes no ps call goes out as noReply after note_busy_wait (stored, no reply); ask goes out as noReply at once; redirect as a normal prompt at once", ["N1"], async () => {
    const OW = await env.topSession("D1 N1b owner");
    const run = await startReadRun(env, OW, { tasks: ["n2", "n3"], prompt: STAY_PROMPT });
    const { n2, n3 } = run.sids;
    await quiet([n2, n3]);
    await env.sleep(2000); // (see path 1)
    await synth(env, n2, "busy");
    await synth(env, n3, "busy");
    await env.swallow(n3); // n3 only shows which path the core chose; nobody answers
    const m = await lastSeq();
    const t0 = Date.now();
    const note = await env.core("control", OW, run.runId, "n2", "note", "메모-noReply경로");
    env.check("note to a busy child is queued", delivered(note) === "queued", JSON.stringify(note));
    const nd = await env.waitUntil(async () => (await evAfter(m, "delivering", (e) => e.control === true && (e.cseqs ?? []).includes(note.cseq)))[0], { timeoutMs: 30_000, what: "noReply delivery of the note" });
    env.check("it went out as noReply", nd.path === "noReply", JSON.stringify(nd));
    env.check("... not before note_busy_wait (4 s - 0.5 s) and not later than one tick + 3 s after it", nd.t - t0 >= 3500 && nd.t - t0 <= 4000 + 3500, `${nd.t - t0} ms`);
    await env.sleep(1500);
    const msgs = await env.messages(n2);
    const stored = msgs.find((x) => x.role === "user" && /\[부모 지시 #\d+\] 메모-noReply경로/.test(x.text));
    env.check("the labelled message is stored in the child's session", !!stored, JSON.stringify(msgs.map((x) => x.role)));
    env.check("noReply: the child produced no reply to it", stored && !msgs.some((x) => x.role === "assistant" && x.parent === stored.id), "an assistant message answers it");
    env.factPush("N1-3", "cases", { route: "noReply", sentText: "메모-noReply경로", receivedText: stored?.text, label: stored?.text });
    const ask = await env.core("control", OW, run.runId, "n3", "ask", "질문-noReply경로?");
    env.check("ask to a busy child: delivered noReply at once", delivered(ask) === "noReply", JSON.stringify(ask));
    const red = await env.core("control", OW, run.runId, "n3", "redirect", "지시-일반프롬프트");
    env.check("redirect to a busy child: a normal prompt right away", delivered(red) === "prompt_redirect", JSON.stringify(red));
    const pl = (await env.prompts(n3)).filter((x) => /질문-noReply경로|지시-일반프롬프트/.test(x.text));
    env.check("prompt log: the ask has noReply=true, the redirect has noReply=false; both carry their label", pl.length === 2 && pl.find((x) => /질문-noReply/.test(x.text))?.noReply === true && pl.find((x) => /지시-일반/.test(x.text))?.noReply === false && /\[부모 질문 #\d+\]/.test(pl.map((x) => x.text).join("\n")) && /\[부모 지시 #\d+\]/.test(pl.map((x) => x.text).join("\n")), JSON.stringify(pl.map((x) => [x.noReply, x.text.slice(0, 30)])));
    await cancelRun(OW, run.runId);
    await env.unswallow(n3);
  });

  await env.step("N1 path 2: a note for an idle child is a normal prompt at once; the child's next assistant step is the receipt", ["N1", "K8"], async () => {
    const OW = await env.topSession("D1 N1c owner");
    const run = await startReadRun(env, OW, { tasks: ["n4", "n5"], prompt: STAY_PROMPT });
    const { n4 } = run.sids;
    await quiet(Object.values(run.sids));
    await env.sleep(1500);
    const m = await lastSeq();
    const res = await env.core("control", OW, run.runId, "n4", "note", "메모-유휴경로. 받았으면 OK 라고만 답하라. 어떤 도구도 부르지 마라.");
    env.check("note to an idle child: delivered as a normal prompt", delivered(res) === "prompt", JSON.stringify(res));
    const pl = (await env.prompts(n4)).filter((x) => /메모-유휴경로/.test(x.text));
    env.check("prompt log: normal prompt (noReply=false) with the label", pl.length === 1 && pl[0].noReply === false && /\[부모 지시 #\d+\]/.test(pl[0].text), JSON.stringify(pl));
    const seen = await env.waitUntil(async () => (await evAfter(m, "control.seen", (e) => e.cseq === res.cseq))[0], { timeoutMs: 180_000, everyMs: 500, what: "control.seen by the child's assistant step" });
    env.check("receipt = the child's next assistant step (control.seen how=assistant_step)", seen.how === "assistant_step", JSON.stringify(seen));
    {
      const stored = (await env.messages(n4)).find((x) => x.role === "user" && /메모-유휴경로/.test(x.text));
      env.factPush("N1-3", "cases", { route: "prompt", sentText: "메모-유휴경로. 받았으면 OK 라고만 답하라. 어떤 도구도 부르지 마라.", receivedText: stored?.text, label: stored?.text });
    }
    await cancelRun(OW, run.runId);
  });

  await env.step("N2: a child inside ps_wait is released at once with reason=parent_message and the instruction in FULL (990 characters)", ["N2", "N1"], async () => {
    const OW = await env.topSession("D1 N2 owner");
    const run = await startReadRun(env, OW, { tasks: ["w1", "w2"], prompt: STAY_PROMPT });
    const { w1 } = run.sids;
    await quiet(Object.values(run.sids));
    const text = ("가나다라마바사아자차" + "0123456789").repeat(33).slice(0, 960) + " 끝-전문"; // about 970 characters, one line
    const waitP = callTool(env, "ps_wait", { timeout_s: 60 }, w1, { timeoutMs: 120_000 }); // w1 owns no Run: ps_wait of a child without sub-runs just waits
    await env.sleep(1000);
    const t0 = Date.now();
    const res = await env.core("control", OW, run.runId, "w1", "note", text);
    env.check("note delivered through the ps_wait of the child (delivered:ps_wait)", delivered(res) === "ps_wait", JSON.stringify(res));
    const out = await waitP;
    env.check("ps_wait returned within 3 s with reason=parent_message", /reason=parent_message/.test(out) && Date.now() - t0 < 3000, `${Date.now() - t0} ms ${head(out, 100)}`);
    env.check("the whole text (not cut at 120 characters) and the label are in the result", out.includes(text.slice(0, 900)) && out.includes("끝-전문") && /\[부모 지시 #\d+\]/.test(out), `${[...out].length} chars: ${head(out, 200)}`);
    const deliv = (await env.evs("delivering", (e) => e.control === true && (e.cseqs ?? []).includes(res.cseq)))[0];
    env.check("journal: path=tool", deliv?.path === "tool", JSON.stringify(deliv));
    env.factPush("N1-3", "cases", { route: "ps_wait", sentText: text, receivedText: out, label: out });
    await cancelRun(OW, run.runId);
  });

  await env.step("N3: a child inside ps_ask: answer is the answer, note rides along with it, redirect ends the ask with the instruction (not 'no answer')", ["N3"], async () => {
    const OW = await env.topSession("D1 N3 owner");
    const run = await startReadRun(env, OW, { tasks: ["q1", "q2"], prompt: STAY_PROMPT });
    const { q1 } = run.sids;
    await quiet(Object.values(run.sids));
    // 1. note during the ask rides along with the answer
    const ask1 = callTool(env, "ps_ask", { text: "첫째 질문?" }, q1, { timeoutMs: 120_000 });
    await env.waitUntil(async () => (await env.signals("question", (e) => e.run === run.runId)).length > 0, { timeoutMs: 20_000, what: "question event" });
    const note = await env.core("control", OW, run.runId, "q1", "note", "동봉-메모");
    env.check("a note meets the ps_ask: kept for the answer (queued), the ask goes on", delivered(note) === "queued", JSON.stringify(note));
    const ans = await env.core("control", OW, run.runId, "q1", "answer", "정답은 42");
    env.check("answer: delivered as the result of the child's ps_ask", delivered(ans) === "tool_result", JSON.stringify(ans));
    const out1 = await ask1;
    env.check("the ps_ask result is the answer and the note rides along (PENDING CONTROL)", /답: 정답은 42/.test(out1) && /PENDING CONTROL:/.test(out1) && /\[부모 지시 #\d+\] 동봉-메모/.test(out1), head(out1, 400));
    // 2. redirect ends the ask with the instruction
    const ask2 = callTool(env, "ps_ask", { text: "둘째 질문?" }, q1, { timeoutMs: 120_000 });
    await env.waitUntil(async () => (await env.signals("question", (e) => e.run === run.runId)).length > 1, { timeoutMs: 20_000, what: "second question" });
    const red = await env.core("control", OW, run.runId, "q1", "redirect", "방향-전환");
    env.check("redirect meets the ps_ask: delivered through it (delivered:ps_ask)", delivered(red) === "ps_ask", JSON.stringify(red));
    const out2 = await ask2;
    env.check("the ps_ask result is the instruction, the question ends without 'no answer (timeout)'", /\[부모 지시 #\d+\] 방향-전환/.test(out2) && !/답 없음\(시간 초과\)/.test(out2) && /질문은 답 없이 끝났다/.test(out2), head(out2, 400));
    env.factPush("N1-3", "cases", { route: "ps_ask", sentText: "방향-전환", receivedText: out2, label: out2, instructionEndsAsk: /\[부모 지시 #\d+\] 방향-전환/.test(out2) && !/답 없음\(시간 초과\)/.test(out2) });
    env.factPush("N1-3", "cases", { route: "ps_ask", sentText: "동봉-메모", receivedText: out1, label: out1 });
    await cancelRun(OW, run.runId);
  });

  // ---- R10: wake a parent by its state ---------------------------------------------------------------------------------------------
  await env.step("R10 idle parent: an immediate event is a wake PROMPT within the watch period (+5 s); the text carries #seq; the parent's next assistant step confirms it", ["R10", "R11"], async () => {
    const OW = await env.topSession("D1 R10 idle owner");
    await env.realTurn(OW, "OK만 답하라.", { agent: OWNER_AGENT }); // idle for real
    const run = await startReadRun(env, OW, { tasks: ["i1", "i2"], prompt: STAY_PROMPT });
    // The plugin forwards session events only for sessions the core knows (children and Run owners): the idle event of the turn above came BEFORE this
    // session owned a Run, so the core never saw it and would treat the owner as busy (noReply path). A real owner calls ps_start INSIDE its turn.
    await synth(env, OW, "idle");
    await quiet(Object.values(run.sids));
    const m = await lastSeq();
    await env.core("report", run.sids.i1, { kind: "blocked", text: "쉬는 부모 깨움 시험" });
    const sig = (await evAfter(m, "signal", (e) => e.signal === "blocked" && e.run === run.runId))[0];
    const deliv = await env.waitUntil(async () => (await evAfter(m, "delivering", (e) => e.to === OW && e.path === "prompt" && (e.seqs ?? []).includes(sig.seq)))[0], { timeoutMs: 30_000, everyMs: 200, what: "wake prompt" });
    env.check("the wake went out as a normal prompt within the next watch period + 5 s of the event (production tick is 5 s: <= 10 s)", deliv.t - sig.t <= 10_000, `${deliv.t - sig.t} ms`);
    const pl = (await env.prompts(OW)).filter((x) => x.messageID === deliv.messageID);
    env.check("the prompt text carries the #seq and the data marker; noReply=false", pl.length === 1 && pl[0].noReply === false && hasSeq(pl[0].text, sig.seq) && /데이터/.test(pl[0].text), JSON.stringify(pl).slice(0, 300));
    const d = await env.waitUntil(async () => (await evAfter(m, "delivered", (e) => e.to === OW && (e.seqs ?? []).includes(sig.seq)))[0], { timeoutMs: 180_000, everyMs: 500, what: "delivered by the owner's assistant step" });
    env.check("the owner's next assistant step confirmed it (delivered how=assistant_step)", d.how === "assistant_step", JSON.stringify(d));
    await cancelRun(OW, run.runId);
  });

  await env.step("R10 busy parent: no normal prompt - a noReply message; the next ps_wait returns the announced event ONCE marked '이미 알림', immediately; a returned-then-idle owner is not woken twice", ["R10", "R11"], async () => {
    const OW = await env.topSession("D1 R10 busy owner");
    await synth(env, OW, "busy"); // a parent that is inside a turn
    const run = await startReadRun(env, OW, { tasks: ["b1", "b2"], prompt: STAY_PROMPT });
    await quiet(Object.values(run.sids));
    const m = await lastSeq();
    await env.core("report", run.sids.b1, { kind: "blocked", text: "바쁜 부모 시험" });
    const sig = (await evAfter(m, "signal", (e) => e.signal === "blocked" && e.run === run.runId))[0];
    const deliv = await env.waitUntil(async () => (await evAfter(m, "delivering", (e) => e.to === OW && (e.seqs ?? []).includes(sig.seq)))[0], { timeoutMs: 20_000, everyMs: 200, what: "delivery to the busy owner" });
    env.check("path=noReply for a busy parent (no normal prompt)", deliv.path === "noReply", JSON.stringify(deliv));
    const pl = (await env.prompts(OW)).filter((x) => x.messageID === deliv.messageID);
    env.check("the prompt call had noReply=true and carries #seq", pl.length === 1 && pl[0].noReply === true && hasSeq(pl[0].text, sig.seq), JSON.stringify(pl).slice(0, 300));
    const t0 = Date.now();
    const out = await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 60 }, OW, { timeoutMs: 90_000 });
    env.check("the next ps_wait returned immediately (< 5 s, not stuck in a 30-97 s wait) with the event", Date.now() - t0 < 5000 && hasSeq(out, sig.seq), `${Date.now() - t0} ms ${head(out, 200)}`);
    env.check("... marked '이미 알림' (announced before)", /이미 알림/.test(out), head(out, 200));
    const again = await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 2 }, OW, { timeoutMs: 30_000 });
    env.check("the event is not returned a second time", !hasSeq(again, sig.seq), head(again, 200));
    env.check("journal: consumed for that seq (announced + read once)", (await evAfter(m, "consumed", (e) => (e.seqs ?? []).includes(sig.seq))).length > 0, "no consumed record");
    await synth(env, OW, "idle");
    await env.sleep(3000);
    env.check("when the owner turns idle the already consumed event is not sent again", (await env.prompts(OW)).filter((x) => hasSeq(x.text, sig.seq)).length === 1, JSON.stringify((await env.prompts(OW)).map((x) => x.text.slice(0, 40))));
    await cancelRun(OW, run.runId);
  });

  // ---- R11 a,b,c: unconfirmed prompts -----------------------------------------------------------------------------------------------
  await env.step("R11 a,b,c: an unconfirmed wake prompt is resent with a NEW messageID at growing gaps, max ack_max sends, then the owner is unreachable (journal + toast); busy owners do not count; #seq in every text", ["R11"], async () => {
    // How the ack fails deterministically: runtime.prompt of the probe drops every prompt to the owner (the core journals `sent` and believes it left;
    // the session never stores it and never answers). The owner is truly idle, so the core's idle/retry rule does not hold the clock.
    const OW = await env.topSession("D1 R11 owner");
    await synth(env, OW, "idle");
    const run = await startReadRun(env, OW, { tasks: ["r1", "r2"], prompt: STAY_PROMPT });
    await quiet(Object.values(run.sids));
    await env.swallow(OW);
    const m = await lastSeq();
    await env.core("report", run.sids.r1, { kind: "blocked", text: "재전송 시험" });
    const sig = (await evAfter(m, "signal", (e) => e.signal === "blocked" && e.run === run.runId))[0];
    const tag = `#${sig.seq}`;
    await env.waitUntil(async () => (await evAfter(m, "unreachable", (e) => e.to === OW)).length > 0, { timeoutMs: 120_000, everyMs: 500, what: "unreachable" });
    const sent = (await env.prompts(OW)).filter((x) => hasSeq(x.text, sig.seq));
    env.check("the event was sent ack_max (5) times, no more", sent.length === 5, `${sent.length}`);
    env.check("every send is a NEW messageID (same ID never reused)", new Set(sent.map((x) => x.messageID)).size === sent.length && sent.every((x) => /^msg_/.test(x.messageID ?? "")), JSON.stringify(sent.map((x) => x.messageID)));
    env.check("every text carries the #seq and the same event", sent.every((x) => hasSeq(x.text, sig.seq)), "a text without the #seq");
    const gaps = sent.slice(1).map((x, i) => x.t - sent[i].t);
    const want = [LIMITS.ack_timeout, ...LIMITS.ack_backoff.slice(0, 3)]; // the window after send k: ack_timeout, then the backoff list, last entry repeated
    env.check("the gaps between sends follow ack_timeout, then ack_backoff[0..2] (scaled 30/30/60/120 s), each within -0.3 s / +2.5 s", gaps.length === 4 && gaps.every((g, i) => g >= want[i] - 300 && g <= want[i] + 2500), `gaps=${JSON.stringify(gaps)} want=${JSON.stringify(want)}`);
    const sentRecords = (await evAfter(m, "sent", (e) => e.sid === OW && e.purpose === "wake"));
    env.check("journal `sent` records: 5 wake sends, 5 distinct messageIDs", sentRecords.length === 5 && new Set(sentRecords.map((e) => e.messageID)).size === 5, `${sentRecords.length}`);
    const un = (await evAfter(m, "unreachable", (e) => e.to === OW))[0];
    env.check("b: `unreachable` is journaled with the number of tries (5)", un.attempts === 5, JSON.stringify(un));
    const toast = (await env.toasts()).find((x) => x.t >= un.t - 2000 && /did not confirm/.test(x.message) && x.message.includes(OW));
    env.check("b: a TUI toast named the session that did not confirm", !!toast && toast.variant === "error", JSON.stringify((await env.toasts()).slice(-3)));
    env.fact("R11b", { tries: sent.length, ackMax: env.meta.limits?.ack_max ?? 5, unreachableJournaled: !!un, toast: !!toast });
    // c: after the owner is reachable again the event is not sent again; ps_wait gives it exactly once
    await env.unswallow(OW);
    await env.human(OW, "OK만 답하라. 도구는 부르지 마라.", { agent: OWNER_AGENT });
    await env.sleep(1500);
    await env.waitUntil(() => !env.sse.state.busy.has(OW), { timeoutMs: 180_000, what: "owner answered" });
    await env.sleep(3000);
    env.check("c: after the owner answered nothing sent the confirmed/announced event again (still 5 sends)", (await env.prompts(OW)).filter((x) => hasSeq(x.text, sig.seq)).length === 5, `${(await env.prompts(OW)).filter((x) => hasSeq(x.text, sig.seq)).length}`);
    const out1 = await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 5 }, OW, { timeoutMs: 30_000 });
    const out2 = await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 2 }, OW, { timeoutMs: 30_000 });
    env.check("c: ps_wait returns the event exactly once and never again", hasSeq(out1, sig.seq) && !hasSeq(out2, sig.seq), `${head(out1, 150)} || ${head(out2, 100)}`);
    await cancelRun(OW, run.runId);

    // a (second half): a busy or retrying owner does not run the ack clock
    const OW2 = await env.topSession("D1 R11 busy-owner");
    await synth(env, OW2, "idle");
    const run2 = await startReadRun(env, OW2, { tasks: ["s1", "s2"], prompt: STAY_PROMPT });
    await quiet(Object.values(run2.sids));
    await env.swallow(OW2);
    const m2 = await lastSeq();
    await env.core("report", run2.sids.s1, { kind: "blocked", text: "처리 중 시험" });
    const sig2 = (await evAfter(m2, "signal", (e) => e.signal === "blocked" && e.run === run2.runId))[0];
    await env.waitUntil(async () => (await env.prompts(OW2)).filter((x) => hasSeq(x.text, sig2.seq)).length >= 1, { timeoutMs: 20_000, what: "first send" });
    await synth(env, OW2, "busy"); // the owner is processing (busy / provider retry): the unconfirmed clock must not run
    await env.sleep(2 * LIMITS.ack_timeout + 3000);
    env.check("while the owner is busy there is no resend (clock not counted)", (await env.prompts(OW2)).filter((x) => hasSeq(x.text, sig2.seq)).length === 1, `${(await env.prompts(OW2)).filter((x) => hasSeq(x.text, sig2.seq)).length} sends`);
    await synth(env, OW2, "idle");
    await env.waitUntil(async () => (await env.prompts(OW2)).filter((x) => hasSeq(x.text, sig2.seq)).length >= 2, { timeoutMs: 30_000, what: "resend after idle" });
    env.check("when it is idle again and still silent, the resend follows", true);
    await cancelRun(OW2, run2.runId);
    await env.unswallow(OW2);
  });

  // ---- FIX13 R11a: the ack clock does not run while the owner is in a provider retry (core.mjs checkInflight: processing = busy || retry || assistantOpen) -----
  await env.step("R11a retry: an unconfirmed wake is not resent while the owner is in the provider `retry` state (longer than the ack interval, several windows); after it goes idle the resend clock proceeds and the resend follows", ["R11"], async () => {
    const OW3 = await env.topSession("D1 R11a retry-owner");
    await synth(env, OW3, "idle");
    const run3 = await startReadRun(env, OW3, { tasks: ["y1", "y2"], prompt: STAY_PROMPT });
    await quiet(Object.values(run3.sids));
    await env.swallow(OW3); // every prompt to the owner is dropped: the wake is never confirmed
    const m3 = await lastSeq();
    await env.core("report", run3.sids.y1, { kind: "blocked", text: "재시도 중 시험" });
    const sig3 = (await evAfter(m3, "signal", (e) => e.signal === "blocked" && e.run === run3.runId))[0];
    const countSends = async () => (await env.prompts(OW3)).filter((x) => hasSeq(x.text, sig3.seq)).length;
    await env.waitUntil(async () => (await countSends()) >= 1, { timeoutMs: 20_000, what: "first send" });
    env.check("control: exactly one send before the owner enters the retry state", (await countSends()) === 1, `${await countSends()}`);
    await synth(env, OW3, "retry"); // the owner session status becomes `retry` (a provider retry), same helper as the busy step
    const holdMs = 3 * LIMITS.ack_timeout + 3000; // 12 s: four ack windows for attempt 1 (ack_timeout 3 s)
    const tRetry = Date.now();
    await env.sleep(holdMs);
    const held = await countSends();
    env.check(`while the owner is in retry for ${holdMs} ms (> 3x the ack interval ${LIMITS.ack_timeout} ms) there is no resend and no new sent record`, held === 1 && (await evAfter(m3, "sent", (e) => e.sid === OW3 && e.purpose === "wake")).length === 1, `${held} sends`);
    env.check("... and the owner is not declared unreachable while it retries", (await evAfter(m3, "unreachable", (e) => e.to === OW3)).length === 0, "");
    // longer: a second hold, so the clock is shown to be restarted continuously, not just delayed once
    await env.sleep(2 * LIMITS.ack_timeout);
    env.check("a further two ack windows in retry: still one send", (await countSends()) === 1, `${await countSends()}`);
    const tIdle = Date.now();
    await synth(env, OW3, "idle"); // the retry ends and the owner is still silent: the clock runs again
    await env.waitUntil(async () => (await countSends()) >= 2, { timeoutMs: 30_000, what: "resend after the retry ended" });
    const sends = (await env.prompts(OW3)).filter((x) => hasSeq(x.text, sig3.seq));
    const afterIdle = sends[1].t - tIdle;
    env.check("the resend came only after the retry ended: it is later than the idle moment and within ack_timeout + 3 s of it (the clock started again at the end of the retry, not at the first send)", afterIdle >= -500 && afterIdle <= LIMITS.ack_timeout + 3000, `resend ${afterIdle} ms after idle (first send ${tIdle - sends[0].t} ms before idle, retry ${tIdle - tRetry} ms)`);
    env.check("the resend is a NEW messageID with the same #seq", sends[1].messageID !== sends[0].messageID && hasSeq(sends[1].text, sig3.seq), JSON.stringify(sends.map((x) => x.messageID)));
    env.check(`evidence: retry held ${tIdle - tRetry} ms, ${held} send during it, the resend ${afterIdle} ms after idle (ack_timeout ${LIMITS.ack_timeout} ms)`, held === 1 && afterIdle <= LIMITS.ack_timeout + 3000, "");
    await cancelRun(OW3, run3.runId);
    await env.unswallow(OW3);
  });

  // ---- R5 / R11 d,e: too_long and rate_limited -------------------------------------------------------------------------------------------------
  await env.step("R11 d: a report/ask/control over 1,000 characters is refused [too_long] (never cut); exactly 1,000 arrives byte for byte", ["R11", "R5"], async () => {
    const OW = await env.topSession("D1 R11d owner");
    await synth(env, OW, "idle");
    await env.swallow(OW);
    const run = await startReadRun(env, OW, { tasks: ["t1", "t2"], prompt: STAY_PROMPT });
    const { t1 } = run.sids;
    await quiet(Object.values(run.sids));
    const mid = "\n  나\t다  ";
    const exact = "가".repeat(496) + mid + "라".repeat(1000 - 496 - [...mid].length - 1) + "끝"; // 1,000 code points with newline, tab and spaces
    env.check("(setup) the exact text has 1,000 code points", [...exact].length === 1000, `${[...exact].length}`);
    const long = exact + "가"; // 1,001
    const rLong = await env.core("report", t1, { kind: "progress", text: long });
    env.check("core: 1,001 characters -> too_long (max 1000)", rLong.ok === false && rLong.error === "too_long" && rLong.max === 1000, JSON.stringify(rLong));
    const tLong = await callTool(env, "ps_report", { kind: "progress", text: long }, t1);
    env.check("tool ps_report: 1,001 characters -> [too_long]", /^\[too_long\]/.test(tLong), head(tLong));
    const askLong = await callTool(env, "ps_ask", { text: long }, t1);
    env.check("tool ps_ask: 1,001 characters -> [too_long]", /^\[too_long\]/.test(askLong), head(askLong));
    const ctlLong = await callTool(env, "ps_control", { run_id: run.runId, target: "t1", action: "note", text: long }, OW);
    env.check("tool ps_control note: 1,001 characters -> [too_long]", /^\[too_long\]/.test(ctlLong), head(ctlLong));
    // the needle holds the newline/tab block, which no other text of this driver has (the earlier 880-character reports are plain)
    const journaledLong = JSON.stringify(await env.events()).includes(JSON.stringify(mid + "라".repeat(30)).slice(1, -1));
    env.check("the refused texts are in no journal record", !journaledLong, "a refused text was journaled");
    env.fact("R11d", { length: [...long].length, error: tLong, journaled: journaledLong });
    const m = await lastSeq();
    const rOk = await env.core("report", t1, { kind: "message", text: exact });
    env.check("exactly 1,000 characters are accepted", rOk.ok !== false, JSON.stringify(rOk));
    const sig = (await evAfter(m, "signal", (e) => e.signal === "message" && e.run === run.runId))[0];
    env.check("R5: the body in the journal is the input byte for byte (newline, tab, spaces kept; nothing cut)", sig?.note === exact, `${[...(sig?.note ?? "")].length} chars`);
    await cancelRun(OW, run.runId);
    await env.unswallow(OW);
  });

  await env.step("R11 e: more than 20 progress/message reports in a minute: [rate_limited] with the retry time and a report_flood info event for the parent; immediate classes are not limited", ["R11"], async () => {
    const OW = await env.topSession("D1 R11e owner");
    await synth(env, OW, "idle");
    await env.swallow(OW);
    const run = await startReadRun(env, OW, { tasks: ["f1", "f2"], prompt: STAY_PROMPT });
    const { f1 } = run.sids;
    await quiet(Object.values(run.sids));
    const m = await lastSeq();
    const t0 = Date.now();
    const results = [];
    for (let i = 1; i <= 21; i++) results.push(await env.core("report", f1, { kind: i % 2 ? "progress" : "message", text: `폭주 ${i}` }));
    env.check("the first 20 are accepted", results.slice(0, 20).every((r) => r.ok !== false), JSON.stringify(results.slice(0, 20).filter((r) => r.ok === false)));
    env.check("the 21st is refused rate_limited with a retry time about one minute after the first", results[20].ok === false && results[20].error === "rate_limited" && Math.abs(results[20].retryAt - (t0 + 60_000)) < 8000, JSON.stringify(results[20]));
    const tOut = await callTool(env, "ps_report", { kind: "progress", text: "폭주 22" }, f1);
    env.check("tool output: [rate_limited] with a clock time to retry", /^\[rate_limited\]/.test(tOut) && /\d\d:\d\d:\d\d/.test(tOut), head(tOut, 200));
    const flood = await evAfter(m, "signal", (e) => e.signal === "report_flood" && e.run === run.runId);
    env.check("the parent got exactly one report_flood info event (class info) for the minute", flood.length === 1 && flood[0].cls === "info", `${flood.length}`);
    const blk = await env.core("report", f1, { kind: "blocked", text: "즉시 등급은 제한 없음" });
    env.check("an immediate-class report (blocked) is not limited", blk.ok !== false, JSON.stringify(blk));
    env.fact("R11e", { sentInMinute: 22, limit: 20, rateLimited: results[20].error === "rate_limited" && /^\[rate_limited\]/.test(tOut), retryAtShown: /\d\d:\d\d:\d\d/.test(tOut) && Number.isFinite(results[20].retryAt), reportFlood: flood.length === 1, immediateLimited: blk.ok === false });
    await cancelRun(OW, run.runId);
    await env.unswallow(OW);
  });

  // ---- R14 + R7 -------------------------------------------------------------------------------------------------------------------------------
  await env.step("R14: ps_wait(run_id) only narrows what is RETURNED: an immediate event of another Run still releases it with a one-line summary and stays unread for ps_wait()", ["R14"], async () => {
    const OW = await env.topSession("D1 R14 owner");
    await synth(env, OW, "idle");
    await env.swallow(OW);
    const ra = await startReadRun(env, OW, { tasks: ["a1", "a2"], prompt: STAY_PROMPT });
    const rb = await startReadRun(env, OW, { tasks: ["c1", "c2"], prompt: STAY_PROMPT });
    await quiet([...Object.values(ra.sids), ...Object.values(rb.sids)]);
    const waitP = callTool(env, "ps_wait", { run_id: ra.runId, timeout_s: 30 }, OW, { timeoutMs: 60_000 });
    await env.sleep(800);
    const t0 = Date.now();
    await env.core("report", rb.sids.c1, { kind: "blocked", text: "다른 Run 의 즉시 사건" });
    const out = await waitP;
    env.check("the wait on Run A was released within 5 s by an immediate event of Run B", Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
    env.check("it returned a one-line summary that points at ps_wait without run_id (not the foreign body)", /other_run_event|다른 Run|ps_wait/.test(out) && !/다른 Run 의 즉시 사건/.test(out), head(out, 300));
    const out2 = await callTool(env, "ps_wait", { timeout_s: 3 }, OW, { timeoutMs: 30_000 });
    env.check("the event stayed unread: ps_wait() returns it", /다른 Run 의 즉시 사건/.test(out2), head(out2, 300));
    env.fact("R14", { waitedRun: ra.runId, otherRunImmediateReleased: Date.now() - t0 < 5000, summaryLine: /other_run_event|다른 Run|ps_wait/.test(out) && !/다른 Run 의 즉시 사건/.test(out), laterWaitReturnedIt: /다른 Run 의 즉시 사건/.test(out2) });
    await cancelRun(OW, ra.runId);
    await cancelRun(OW, rb.runId);
    await env.unswallow(OW);
  });

  await env.step("R7 class order: an immediate event comes before an older aged batched event of the same task", ["R7"], async () => {
    const OW = await env.topSession("D1 R7 owner");
    await synth(env, OW, "idle");
    await env.swallow(OW);
    const run = await startReadRun(env, OW, { tasks: ["o1", "o2"], prompt: STAY_PROMPT });
    const { o1 } = run.sids;
    await quiet(Object.values(run.sids));
    await env.core("report", o1, { kind: "progress", text: "오래된 묶음 사건" });
    await env.sleep(LIMITS.progress_batch + 800); // aged
    await env.core("report", o1, { kind: "blocked", text: "새 즉시 사건" });
    const out = await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 5 }, OW, { timeoutMs: 30_000 });
    const iNew = out.indexOf("새 즉시 사건");
    const iOld = out.indexOf("오래된 묶음 사건");
    env.check("both events are in the return; the immediate one is listed first (class, then seq)", iNew >= 0 && iOld >= 0 && iNew < iOld, head(out, 300));
    await cancelRun(OW, run.runId);
    await env.unswallow(OW);
  });

  // =====================================================================================================================
  // FIX10 additions (round-9 audit): N1 (stop to a busy child), R7 (carry-over mixed with an immediate event), K8 (a session that is gone).
  // =====================================================================================================================

  // ---- N1: stop is never delayed -------------------------------------------------------------------------------------------------------------
  await env.step("N1 stop to a BUSY child: a normal prompt at once (not noReply, not after note_busy_wait); the label is on it; no delayed copy follows", ["N1"], async () => {
    const OW = await env.topSession("D1 N1 stop owner");
    const run = await startReadRun(env, OW, { tasks: ["st1", "st2"], prompt: STAY_PROMPT });
    const { st1 } = run.sids;
    await quiet(Object.values(run.sids));
    await env.sleep(2000); // the plugin forwards the last real idle event a moment after the driver saw it; a synthetic busy must come after it
    await synth(env, st1, "busy"); // inside a model call or a tool: the idle mark is cleared
    await env.swallow(st1); // the stop prompt is logged by the probe and nobody answers it
    const m = await lastSeq();
    const t0 = Date.now();
    const res = await env.core("control", OW, run.runId, "st1", "stop", "");
    env.check("stop of a busy child is accepted and delivered=prompt (the busy-note path 'queued' is not used)", res.ok === true && delivered(res) === "prompt", JSON.stringify(res));
    const pl = (await env.prompts(st1)).filter((x) => /Stop as soon as it is safe/.test(x.text));
    env.check("prompt log: exactly one stop prompt, noReply=false, labelled [부모 지시 #N], left within 2 s (note_busy_wait is 4 s here)", pl.length === 1 && pl[0].noReply === false && /\[부모 지시 #\d+\]/.test(pl[0].text) && pl[0].t - t0 < 2000, JSON.stringify(pl.map((x) => [x.noReply, x.t - t0, x.text.slice(0, 40)])));
    const dv = (await evAfter(m, "delivering", (e) => e.control === true && (e.cseqs ?? []).includes(res.cseq)))[0];
    env.check("journal: delivering path=prompt for that cseq, within 2 s of the call", dv?.path === "prompt" && dv.t - t0 < 2000, JSON.stringify(dv));
    await env.sleep(LIMITS.note_busy_wait + 1500); // longer than the wait a note would have had
    const all = (await env.prompts(st1)).filter((x) => /Stop as soon as it is safe/.test(x.text));
    const noReplyDelivery = await evAfter(m, "delivering", (e) => e.control === true && (e.cseqs ?? []).includes(res.cseq) && e.path === "noReply");
    env.check("no delayed noReply copy of the stop followed after note_busy_wait", all.length === 1 && noReplyDelivery.length === 0, `${all.length} prompts, ${noReplyDelivery.length} noReply deliveries`);
    await cancelRun(OW, run.runId);
    await env.unswallow(st1);
  });

  // ---- R7: carry-over mixed with an immediate event ------------------------------------------------------------------------------------------
  await env.step("R7 carry-over: three big batched reports queue while the owner waits, an immediate event releases the wait: the immediate event is in the FIRST return (first in it), is never carried over; the batched ones that did not fit follow in seq order", ["R7"], async () => {
    const OW = await env.topSession("D1 R7 carry owner");
    await synth(env, OW, "idle");
    await env.swallow(OW); // nothing answers a wake prompt: ps_wait is the only way the events reach the owner
    const run = await startReadRun(env, OW, { tasks: ["k1", "k2"], prompt: STAY_PROMPT, milestones: ["R7큰1", "R7큰2", "R7큰3"] });
    const { k1 } = run.sids;
    await quiet(Object.values(run.sids));
    await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 1 }, OW, { timeoutMs: 30_000 }); // drain
    const m = await lastSeq();
    const waitP = callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 40 }, OW, { timeoutMs: 90_000 });
    await env.sleep(800);
    for (let i = 1; i <= 3; i++) {
      await env.core("report", k1, { kind: "progress", milestone: `R7큰${i}`, text: `R7c-B${i} ` + "가".repeat(880) });
      await env.sleep(40);
    }
    await env.sleep(300);
    const tImm = Date.now();
    await env.core("report", k1, { kind: "blocked", text: "R7c-IMM " + "나".repeat(200) });
    const out1 = await waitP;
    env.check("the wait was released at once by the immediate event (< 3 s) although the batched events were not aged", Date.now() - tImm < 3000 && /reason=event/.test(out1), `${Date.now() - tImm} ms ${head(out1, 120)}`);
    env.check("(setup) the first return is within 1,500 characters and says events remain (carry-over really happened)", [...out1].length <= 1600 && /남은 사건\s*\d+/.test(out1), `${[...out1].length} chars: ${out1.slice(-160)}`);
    const iImm = out1.indexOf("R7c-IMM");
    const iB = [1, 2, 3].map((i) => out1.indexOf(`R7c-B${i} `));
    env.check("the immediate event that released the wait is in the first return, and it comes BEFORE every batched event of that return (class order), although it has the highest seq", iImm >= 0 && iB.filter((x) => x >= 0).every((x) => iImm < x), `imm@${iImm} batched@${JSON.stringify(iB)}`);
    const outs = [out1];
    for (let round = 0; round < 6 && ![1, 2, 3].every((i) => outs.join("\n").includes(`R7c-B${i} `)); round++) outs.push(await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 8 }, OW, { timeoutMs: 30_000 }));
    const later = outs.slice(1).join("\n");
    env.check("the immediate event was NOT carried over: it is in no later return", !later.includes("R7c-IMM"), head(later, 200));
    env.check("every batched event arrived exactly once across the returns (the carried-over ones came later, nothing lost, nothing twice)", [1, 2, 3].every((i) => outs.join("\n").split(`R7c-B${i} `).length === 2), JSON.stringify([1, 2, 3].map((i) => outs.join("\n").split(`R7c-B${i} `).length - 1)));
    const order = outs.join("\n");
    const pos = [1, 2, 3].map((i) => order.indexOf(`R7c-B${i} `));
    env.check("the batched events keep their seq order across the carry-over (B1 before B2 before B3)", pos[0] >= 0 && pos[0] < pos[1] && pos[1] < pos[2], JSON.stringify(pos));
    env.check("the carried-over batched events are the ones the first return had no room for (at least one came in a later return)", [1, 2, 3].some((i) => later.includes(`R7c-B${i} `)), "all three came in the first return");
    // journal: the tool-path delivering records
    const immSig = (await evAfter(m, "signal", (e) => e.signal === "blocked" && /R7c-IMM/.test(String(e.note))))[0];
    const dl = await evAfter(m, "delivering", (e) => e.path === "tool" && e.to === OW);
    const withImm = dl.filter((e) => (e.seqs ?? []).includes(immSig?.seq));
    env.check("journal: the immediate event's seq is in exactly ONE tool-path delivering record, and that record is the first of the returns", withImm.length === 1 && dl[0] === withImm[0], JSON.stringify(dl.map((e) => e.seqs)));
    await callTool(env, "ps_wait", { run_id: run.runId, timeout_s: 1 }, OW, { timeoutMs: 30_000 });
    await cancelRun(OW, run.runId);
    await env.unswallow(OW);
  });

  // =====================================================================================================================
  // FIX8 additions (round-8 audit): sub-requirements of N4, K8 and S5 that no earlier step exercised.
  // =====================================================================================================================

  // ---- N4: question and answer are paired by the cseq of the ask --------------------------------------------------------------------------
  await env.step("N4: the ask returns its cseq; the child's reply(reply_to=cseq) pairs with it, wakes the parent at once and carries the body whole; a reply with no pending ask or a wrong reply_to is [no_pending_ask]; an ask nobody answers becomes ask_unanswered (immediate)", ["N4"], async () => {
    const OW = await env.topSession("D1 N4 owner");
    const run = await startReadRun(env, OW, { tasks: ["p1", "p2"], prompt: STAY_PROMPT });
    const { p1, p2 } = run.sids;
    await quiet([p1, p2]);
    await env.swallow(p1, p2); // the real children are not asked: the script plays them
    await env.core("wait", OW, { runId: run.runId, timeoutMs: 300 }); // drain
    const ask = await env.core("control", OW, run.runId, "p1", "ask", "N4 질문: 값은 얼마인가?");
    env.check("the parent's ask is accepted and returns its cseq", ask.ok === true && Number.isInteger(ask.cseq) && ask.cseq > 0, JSON.stringify(ask));
    const qrec = (await env.evs("control.queued", (e) => e.cseq === ask.cseq))[0];
    env.check("journal: control.queued action=ask for that cseq, from the owner to p1", qrec?.action === "ask" && qrec.from === OW && qrec.to === p1, JSON.stringify(qrec));
    const body = "N4 답: 값은 42 이다. 줄바꿈\n도 그대로.";
    const t0 = Date.now();
    const waitHere = (opts) => env.core("wait", OW, { runId: run.runId, ...opts });
    const pending = waitHere({ timeoutMs: 20_000 });
    await env.sleep(500);
    const out = await callTool(env, "ps_report", { kind: "reply", reply_to: ask.cseq, text: body }, p1);
    env.check("the child's reply(reply_to=cseq) is accepted", /^보고 접수: reply/.test(out), head(out, 200));
    const res = await pending;
    env.check("the reply woke the waiting parent at once (< 3 s) with reason=event", res.reason === "event" && Date.now() - t0 < 3500, `${res.reason} ${Date.now() - t0} ms`);
    const ev = (res.events ?? []).find((e) => e.signal === "reply");
    const sigRec = (await env.signals("reply", (e) => e.run === run.runId))[0];
    env.check("the event is the reply, class immediate; the journal signal pairs it with the ask (reply_to = the ask's cseq)", !!ev && ev.cls === "immediate" && sigRec?.seq === ev.seq && sigRec.reply_to === ask.cseq, JSON.stringify([ev, sigRec]));
    env.check("... and the body arrives as it was written (newline kept, nothing cut)", String(ev?.note ?? "") === body, JSON.stringify(ev?.note));
    const rep = (await env.evs("attempt.report", (e) => e.report === "reply" && e.reply_to === ask.cseq))[0];
    env.check("journal: attempt.report kind=reply with reply_to=cseq (the pair is on record)", !!rep && rep.summary === body, JSON.stringify(rep));
    // no pending ask / wrong reply_to
    const again = await callTool(env, "ps_report", { kind: "reply", reply_to: ask.cseq, text: "두 번째 답" }, p1);
    env.check("a second reply to the same (answered) ask -> [no_pending_ask]", /^\[no_pending_ask\]/.test(again), head(again, 200));
    const wrong = await callTool(env, "ps_report", { kind: "reply", reply_to: ask.cseq + 999, text: "엉뚱한 번호" }, p1);
    env.check("a reply with a wrong reply_to -> [no_pending_ask]", /^\[no_pending_ask\]/.test(wrong), head(wrong, 200));
    const none = await callTool(env, "ps_report", { kind: "reply", reply_to: 1, text: "질문 받은 적 없음" }, p2);
    env.check("a reply from a child that was never asked -> [no_pending_ask]", /^\[no_pending_ask\]/.test(none), head(none, 200));
    const core = await env.core("report", p2, { kind: "reply", reply_to: ask.cseq, text: "남의 질문" });
    env.check("core: the answer to ANOTHER child's ask is refused no_pending_ask too (pairing is per child)", core.ok === false && core.error === "no_pending_ask", JSON.stringify(core));
    const refusedJournaled = (await env.evs("attempt.report", (e) => e.report === "reply" && ["두 번째 답", "엉뚱한 번호", "질문 받은 적 없음", "남의 질문"].includes(e.summary))).length;
    env.check("the refused replies left no report in the journal and no event for the parent", refusedJournaled === 0 && (await env.signals("reply", (e) => e.run === run.runId)).length === 1, `${refusedJournaled}`);
    // ask_unanswered
    const qT = Date.now();
    const toolAsk = await callTool(env, "ps_control", { run_id: run.runId, target: "p2", action: "ask", text: "N4 답 없는 질문?" }, OW);
    const qn = /#(\d+)/.exec(toolAsk)?.[1];
    env.check("ps_control ask answers with the question number (the child's reply_to)", /개입 접수: ask/.test(toolAsk) && !!qn, head(toolAsk, 200));
    const un = await env.waitUntil(async () => (await env.signals("ask_unanswered", (e) => e.run === run.runId && e.task === "p2"))[0], { timeoutMs: 30_000, everyMs: 300, what: "ask_unanswered" });
    env.check("nobody answered within ask_timeout: ask_unanswered, class immediate, for the parent, about p2", un.cls === "immediate" && un.wake === true && un.task === "p2", JSON.stringify(un));
    env.check("... not before ask_timeout (5 s - 0.5 s) and not later than one tick + 3 s after it", un.t - qT >= 4500 && un.t - qT <= 5000 + 3500, `${un.t - qT} ms`);
    env.check("... and it carries the question text (the parent knows which ask)", /N4 답 없는 질문/.test(String(un.note)), JSON.stringify(un.note));
    const count = (await env.signals("ask_unanswered", (e) => e.run === run.runId && e.task === "p2")).length;
    await env.sleep(1500);
    env.check("exactly once (the timer is not re-armed)", count === 1 && (await env.signals("ask_unanswered", (e) => e.run === run.runId && e.task === "p2")).length === 1, `${count}`);
    await cancelRun(OW, run.runId);
    await env.unswallow(p1, p2);
  });

  // ---- K8: delivery failure of a control: control.unreachable; control_unseen stays an info event ---------------------------------------------
  await env.step("K8 unreachable: a resume text the child never confirms is sent ack_max times with NEW messageIDs, then control.unreachable is journaled and the owner gets the info event control_unseen", ["K8"], async () => {
    const OW = await env.topSession("D1 K8 unreachable owner");
    const run = await startReadRun(env, OW, { tasks: ["u1", "u2"], prompt: STAY_PROMPT });
    const { u1 } = run.sids;
    await quiet(Object.values(run.sids));
    await env.sleep(1500);
    const pr = await env.core("control", OW, run.runId, "u1", "pause", "");
    env.check("(setup) u1 is paused", pr.ok === true, JSON.stringify(pr));
    await env.sleep(2500);
    await env.swallow(u1); // the prompt keeps failing to reach the child: the core journals `sent`, the session never stores it
    const m = await lastSeq();
    const rr = await env.core("control", OW, run.runId, "u1", "resume", "");
    env.check("resume accepted (the fixed text is sent)", rr.ok === true, JSON.stringify(rr));
    const q = (await evAfter(m, "control.queued", (e) => e.action === "resume" && e.to === u1))[0];
    const un = await env.waitUntil(async () => (await evAfter(m, "control.unreachable", (e) => e.to === u1))[0], { timeoutMs: 120_000, everyMs: 500, what: "control.unreachable" });
    env.check("journal: control.unreachable names the child, the control (cseq) and 5 tries (ack_max)", un.tries === 5 && (un.cseqs ?? []).includes(q.cseq) && un.purpose === "resume", JSON.stringify(un));
    const sends = (await env.prompts(u1)).filter((x) => /일시정지했다가 재개/.test(x.text));
    env.check("the fixed text was sent 5 times, each with a NEW messageID (never the same ID twice)", sends.length === 5 && new Set(sends.map((x) => x.messageID)).size === 5, JSON.stringify(sends.map((x) => x.messageID)));
    const gaps = sends.slice(1).map((x, i) => x.t - sends[i].t);
    const want = [LIMITS.ack_timeout, LIMITS.ack_backoff[1], LIMITS.ack_backoff[2], LIMITS.ack_backoff[2]];
    env.check("the gaps follow ack_timeout, then the backoff list (3 s, 6 s, 12 s, 12 s in this driver), each within -0.3 s / +2.5 s", gaps.length === 4 && gaps.every((g, i) => g >= want[i] - 300 && g <= want[i] + 2500), `gaps=${JSON.stringify(gaps)} want=${JSON.stringify(want)}`);
    const seenRec = (await evAfter(m, "control.seen", (e) => e.cseq === q.cseq)).length;
    env.check("no fake ack: no control.seen for the resume that never arrived", seenRec === 0, `${seenRec}`);
    const told = await env.waitUntil(async () => (await evAfter(m, "signal", (e) => e.signal === "control_unseen" && e.run === run.runId && e.cseq === q.cseq))[0], { timeoutMs: 10_000, what: "control_unseen" });
    env.check("the owner is told: control_unseen about that control, class info (it does not wake)", told.cls === "info" && told.wake === false && told.task === "u1", JSON.stringify(told));
    const t = Date.now();
    const quietWait = await env.core("wait", OW, { runId: run.runId, timeoutMs: 2500 });
    env.check("an info event alone does not release a wait, it rides along with the return", (quietWait.reason === "timeout" || Date.now() - t >= 2000) && (quietWait.events ?? []).some((e) => e.signal === "control_unseen" && e.cls === "info"), JSON.stringify(quietWait).slice(0, 300));
    await env.unswallow(u1);
    await cancelRun(OW, run.runId);
  });

  await env.step("K8 control_unseen: a note the working child does not take in is reported ONCE as an info event after control_unseen_after; a note whose prompt keeps failing is flagged prompt_failed and still reported", ["K8"], async () => {
    const OW = await env.topSession("D1 K8 unseen owner");
    const run = await startReadRun(env, OW, { tasks: ["v1", "v2"], prompt: STAY_PROMPT });
    const { v1, v2 } = run.sids;
    await quiet(Object.values(run.sids));
    await env.sleep(1500);
    await env.setLimits({ control_unseen_after: 4000 }, "K8 control_unseen: 4 s instead of 60 s");
    await env.swallow(v1); // the note leaves, the child never sees it
    const m = await lastSeq();
    const t0 = Date.now();
    const note = await env.core("control", OW, run.runId, "v1", "note", "K8 못 본 메모");
    env.check("(setup) the note to the idle v1 went out as a prompt (swallowed)", delivered(note) === "prompt", JSON.stringify(note));
    const sig = await env.waitUntil(async () => (await evAfter(m, "signal", (e) => e.signal === "control_unseen" && e.cseq === note.cseq))[0], { timeoutMs: 30_000, everyMs: 300, what: "control_unseen" });
    env.check("control_unseen, class info, wake=false, about that cseq, after control_unseen_after (not before 3.5 s, not later than one tick + 3 s)", sig.cls === "info" && sig.wake === false && sig.t - t0 >= 3500 && sig.t - t0 <= 4000 + 3500, `${sig.t - t0} ms ${JSON.stringify(sig).slice(0, 200)}`);
    await env.sleep(6000);
    env.check("reported once (a second sweep does not repeat it)", (await evAfter(m, "signal", (e) => e.signal === "control_unseen" && e.cseq === note.cseq)).length === 1, "more than one control_unseen");
    env.check("no control.seen was invented for it (receipt = what the child really saw)", (await evAfter(m, "control.seen", (e) => e.cseq === note.cseq)).length === 0, "control.seen exists");
    // a prompt that keeps failing (the session cannot be reached): runtime.prompt throws at once. (A really deleted session is not used: the checker's
    // DB invariants I6/I17 flag a deleted session; see IMPL-QUESTIONS-FIX8-D12.md.) The failed call is logged as swallowed so the checker explains it.
    await env.call(`
      if (!globalThis.__d1fail) {
        const rt = g.runtime; const prev = rt.prompt;
        globalThis.__d1fail = { sids: new Set() };
        rt.prompt = async function (sid, text, opts = {}) {
          if (globalThis.__d1fail.sids.has(sid)) {
            globalThis.__w8.log.push({ t: Date.now(), sid, messageID: opts.messageID ?? null, noReply: !!opts.noReply, swallowed: true, failed: true, text: String(text).slice(0, 600) });
            throw new Error("driver: prompt refused, the session cannot be reached");
          }
          return await prev.call(rt, sid, text, opts);
        };
      }
      globalThis.__d1fail.sids.add(args[0]); return true;`, [v2]);
    const m2 = await lastSeq();
    const dn = await env.core("control", OW, run.runId, "v2", "note", "K8 닿지 않는 세션");
    env.check("a note whose prompt fails is accepted but flagged: delivered=queued with warning=prompt_failed (the owner learns the prompt did not leave)", dn.ok === true && dn.delivered === "queued" && dn.warning === "prompt_failed", JSON.stringify(dn));
    const unseen2 = await env.tryWait(async () => (await evAfter(m2, "signal", (e) => e.signal === "control_unseen" && e.cseq === dn.cseq))[0], { timeoutMs: 20_000, everyMs: 300, what: "control_unseen for the unreachable session" });
    env.check("and the unseen sweep still reports it (info) instead of dropping it silently", !!unseen2 && unseen2.cls === "info", JSON.stringify(unseen2));
    env.check("no control.seen for it (nothing reached the child)", (await evAfter(m2, "control.seen", (e) => e.cseq === dn.cseq)).length === 0, "control.seen exists");
    await env.call("globalThis.__d1fail.sids.delete(args[0]); return true;", [v2]);
    await env.setLimits({ control_unseen_after: 600_000 }, "restore");
    await env.unswallow(v1);
    await cancelRun(OW, run.runId);
  });

  // ---- K8: a control whose target session no longer exists ------------------------------------------------------------------------------------
  // The session is REALLY deleted on the server (DELETE /session/:id). The generic DB invariants I6 / I17 see a gone session: see IMPL-QUESTIONS-FIX10-D12.md.
  const sseDeleted = (sid) => {
    try {
      return fs.readFileSync(path.join(env.outDir, "sse.jsonl"), "utf8").split("\n").some((l) => l.includes('"session.deleted"') && l.includes(sid));
    } catch {
      return false;
    }
  };
  await env.step("K8 gone session: a resume queued for a child whose session is deleted before it confirms -> control.unreachable (reason session_gone) + the owner's info event; nothing is sent to the gone session afterwards; a note written AFTER the deletion ends the same way", ["K8"], async () => {
    const OW = await env.topSession("D1 K8 gone owner");
    const run = await startReadRun(env, OW, { tasks: ["gn1", "gn2"], prompt: STAY_PROMPT });
    const { gn1, gn2 } = run.sids;
    await quiet(Object.values(run.sids));
    await env.sleep(1500);
    // path A: a resume that is out (unconfirmed) when the session disappears
    const pr = await env.core("control", OW, run.runId, "gn1", "pause", "");
    env.check("(setup) gn1 is paused", pr.ok === true, JSON.stringify(pr));
    await env.sleep(2500);
    await env.swallow(gn1); // the resume prompt leaves the core but never reaches the session: no confirmation can come
    const m = await lastSeq();
    const rr = await env.core("control", OW, run.runId, "gn1", "resume", "");
    env.check("resume accepted (the fixed text is sent)", rr.ok === true, JSON.stringify(rr));
    const q = (await evAfter(m, "control.queued", (e) => e.action === "resume" && e.to === gn1))[0];
    await env.waitUntil(async () => (await env.prompts(gn1)).some((x) => /일시정지했다가 재개/.test(x.text)), { timeoutMs: 15_000, what: "the resume prompt left" });
    const sentBefore = (await env.prompts(gn1)).length;
    const del = await api(env, "DELETE", `/session/${encodeURIComponent(gn1)}`);
    env.check("(setup) DELETE /session/<gn1> on the real server succeeded", del.status >= 200 && del.status < 300, `${del.status} ${JSON.stringify(del.json)}`);
    const un = await env.tryWait(async () => (await evAfter(m, "control.unreachable", (e) => e.to === gn1))[0], { timeoutMs: 30_000, everyMs: 300, what: "control.unreachable of the gone session" });
    env.check("journal: control.unreachable names the child, the resume control (cseq) and reason=session_gone", !!un && un.reason === "session_gone" && (un.cseqs ?? []).includes(q?.cseq) && un.purpose === "resume", JSON.stringify(un));
    env.check("... recorded as session_gone after the FIRST send (tries 1), not after ack_max (5) sends", !!un && un.tries === 1, JSON.stringify(un));
    await env.sleep(2 * LIMITS.ack_timeout + 3000); // longer than the first retransmit windows (3 s, 6 s): a live ledger entry would have been sent again
    env.check("nothing was sent to the gone session after the deletion (prompt log of gn1 did not grow)", (await env.prompts(gn1)).length === sentBefore, `${sentBefore} -> ${(await env.prompts(gn1)).length}`);
    env.check("exactly one control.unreachable for it (the ledger entry left, it is not reported again)", (await evAfter(m, "control.unreachable", (e) => e.to === gn1)).length === 1, `${(await evAfter(m, "control.unreachable", (e) => e.to === gn1)).length}`);
    env.check("no fake ack: no control.seen for the resume that could never arrive", (await evAfter(m, "control.seen", (e) => e.cseq === q?.cseq)).length === 0, "control.seen exists");
    const told = (await evAfter(m, "signal", (e) => e.signal === "control_unseen" && e.run === run.runId && e.cseq === q?.cseq))[0];
    env.check("the owner is told: control_unseen about that control, class info, does not wake, about gn1, the text says the session is gone", !!told && told.cls === "info" && told.wake === false && told.task === "gn1" && /gone/.test(String(told.note)), JSON.stringify(told));
    env.check("... told once (the unseen sweep does not repeat it)", (await evAfter(m, "signal", (e) => e.signal === "control_unseen" && e.cseq === q?.cseq)).length === 1, "more than one control_unseen");
    const t = Date.now();
    const quietWait = await env.core("wait", OW, { runId: run.runId, timeoutMs: 2500 });
    env.check("the info event rides along with the owner's next return and does not release a wait by itself", (quietWait.reason === "timeout" || Date.now() - t >= 2000) && (quietWait.events ?? []).some((e) => e.signal === "control_unseen" && e.cls === "info"), JSON.stringify(quietWait).slice(0, 300));
    await env.unswallow(gn1);

    // path B: the session is already gone when a note is written for the (still working) attempt
    const del2 = await api(env, "DELETE", `/session/${encodeURIComponent(gn2)}`);
    env.check("(setup) DELETE /session/<gn2> succeeded", del2.status >= 200 && del2.status < 300, `${del2.status}`);
    await env.waitUntil(() => sseDeleted(gn2), { timeoutMs: 15_000, what: "the session.deleted event of gn2" });
    await env.sleep(1500); // the plugin forwards the event to the core
    const m2 = await lastSeq();
    const nb = await env.core("control", OW, run.runId, "gn2", "note", "K8 사라진 세션");
    env.check("a note for a gone session is accepted but flagged: delivered=queued with warning=prompt_failed", nb.ok === true && nb.delivered === "queued" && nb.warning === "prompt_failed", JSON.stringify(nb));
    const un2 = await env.tryWait(async () => (await evAfter(m2, "control.unreachable", (e) => e.to === gn2 && (e.cseqs ?? []).includes(nb.cseq)))[0], { timeoutMs: 15_000, everyMs: 300, what: "control.unreachable for the note" });
    env.check("journal: control.unreachable reason=session_gone for the note's cseq", !!un2 && un2.reason === "session_gone", JSON.stringify(un2));
    const told2 = await env.tryWait(async () => (await evAfter(m2, "signal", (e) => e.signal === "control_unseen" && e.cseq === nb.cseq))[0], { timeoutMs: 10_000, what: "control_unseen of the note" });
    env.check("the owner is told once (control_unseen, info) and no control.seen was invented", !!told2 && told2.cls === "info" && (await evAfter(m2, "signal", (e) => e.signal === "control_unseen" && e.cseq === nb.cseq)).length === 1 && (await evAfter(m2, "control.seen", (e) => e.cseq === nb.cseq)).length === 0, JSON.stringify(told2));
    env.check("the session is really gone on the server (GET /session -> 404): the failed prompt call stored nothing", (await api(env, "GET", `/session/${encodeURIComponent(gn2)}`)).status === 404, "the session still exists");
    await cancelRun(OW, run.runId);
  });

  // ---- S5: a caller's text never crosses a level ------------------------------------------------------------------------------------------
  await env.step("S5: pause, resume and stop written with a caller text through a 3-level tree: the grandchildren get only the supervisor's fixed phrases, the caller's text is in no message, prompt or journal record addressed to them", ["S5"], async () => {
    const SECRET = "SECRET-CALLER-TEXT";
    const OW = await env.topSession("D1 S5 owner");
    const T = await startTree(env, OW);
    const { A, B } = T.sid;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    await quiet([A, B, G1, G2]);
    await env.sleep(2000);
    const m = await lastSeq();
    const pr = await env.core("control", OW, T.runId, "A", "pause", SECRET);
    env.check("O pauses A (with a caller text) - the pause spreads to g1 and g2", pr.ok === true && pr.paused >= 3, JSON.stringify(pr));
    await env.sleep(2500);
    const rr = await env.core("control", OW, T.runId, "A", "resume", SECRET);
    env.check("O resumes A (with a caller text)", rr.ok === true && rr.resumed >= 3, JSON.stringify(rr));
    const resumeText = (sid) => env.prompts(sid).then((l) => l.filter((x) => /일시정지했다가 재개/.test(x.text)));
    await env.waitUntil(async () => (await resumeText(G1)).length >= 1 && (await resumeText(G2)).length >= 1, { timeoutMs: 20_000, what: "resume prompts to g1 and g2" });
    const cascade = await evAfter(m, "control.queued", (e) => e.action === "resume" && [G1, G2].includes(e.to));
    env.check("the resume below the target is a cascade record with NO caller text (via=cascade, text empty)", cascade.length === 2 && cascade.every((e) => e.via === "cascade" && (e.text ?? "") === ""), JSON.stringify(cascade.map((e) => [e.to.slice(-6), e.via, e.text])));
    const top = (await evAfter(m, "control.queued", (e) => e.action === "resume" && e.to === A))[0];
    env.check("(contrast) the target's own record keeps what the caller wrote: the caller's text is on record, only for the node it addressed", top?.text === SECRET && !top.via, JSON.stringify(top));
    // stop with a caller text: the sub-tasks get the supervisor's fixed stop sentence
    // The grandchildren's stop prompts are swallowed (the probe log is the evidence): the checker's rule I1(c) takes the supervisor's own cascade sentence for a
    // spread caller text when the same sentence is stored in two sessions (see IMPL-QUESTIONS-FIX8-D12.md).
    await env.swallow(G1, G2);
    const sr = await env.core("control", OW, T.runId, "A", "stop", SECRET);
    env.check("O stops A (with a caller text)", sr.ok === true, JSON.stringify(sr));
    await env.waitUntil(async () => {
      const d = await evAfter(m, "delivering", (e) => e.control === true && [G1, G2].includes(e.to));
      const stops = (await evAfter(m, "control.queued", (e) => e.action === "stop" && [G1, G2].includes(e.to)));
      return stops.length === 2 && d.length >= 4; // two resume deliveries and two stop deliveries
    }, { timeoutMs: 30_000, what: "stop messages to g1 and g2" });
    const stopRecs = await evAfter(m, "control.queued", (e) => e.action === "stop" && [G1, G2].includes(e.to));
    env.check("the stop below the target is a cascade record whose text is the supervisor's sentence, not the caller's", stopRecs.length === 2 && stopRecs.every((e) => e.via === "cascade" && /Stop as soon as it is safe/.test(String(e.text)) && !String(e.text).includes(SECRET)), JSON.stringify(stopRecs.map((e) => [e.via, String(e.text).slice(0, 40)])));
    await env.sleep(2500); // let the messages be stored
    // what the grandchildren really got
    for (const [name, sid] of [["g1", G1], ["g2", G2]]) {
      const userTexts = (await env.messages(sid)).filter((x) => x.role === "user").map((x) => x.text);
      const prompts = (await env.prompts(sid)).map((x) => x.text);
      env.check(`${name}: the caller's text is in no message of its session (DB), no prompt the core made and no ps tool result`, ![...userTexts, ...prompts].some((t) => t.includes(SECRET)), JSON.stringify([...userTexts, ...prompts]).slice(0, 300));
      env.check(`${name}: it received the fixed resume phrase (stored in its session) and the fixed, labelled stop sentence (prompt log)`, userTexts.some((t) => /감독자가 일시정지했다가 재개했다/.test(t)) && prompts.some((t) => /\[부모 지시 #\d+\] Stop as soon as it is safe/.test(t)), JSON.stringify([userTexts, prompts]).slice(0, 400));
    }
    const all = await env.events();
    const toDescendant = all.filter((e) => [G1, G2].includes(e.to) || [G1, G2].includes(e.sid));
    env.check("no journal record addressed to or about a grandchild session contains the caller's text", !toDescendant.some((e) => JSON.stringify(e).includes(SECRET)), JSON.stringify(toDescendant.filter((e) => JSON.stringify(e).includes(SECRET)).map((e) => [e.kind, e.seq])));
    env.check("(contrast, informational) the caller's text is on record only for the child it addressed and the owner's own rows", true, JSON.stringify(all.filter((e) => JSON.stringify(e).includes(SECRET)).map((e) => `${e.kind}:${e.action ?? ""}:${(e.to ?? "").slice(-6)}`)));
    await cancelRun(OW, T.runId);
    await env.unswallow(G1, G2);
  });
});
