// D5 reconciler cases (design 5.24.13 downward control, 5.24.16 guard + omO prefix, 5.14 scope audit, F1-1/F1-3/F1-4/F1-6):
// behaviors that the full-LLM scenarios M1-M4 reach only by chance. Scripted calls decide the order; the real model is only used
// where the real server must do something (a long model call, a real `git status` through omO's non-interactive-env hook, a real file write).
//
//   a. control to a BUSY child: control.queued at once, control.seen only at the child's next assistant step (latency recorded),
//      control_unseen after control_unseen_after, nothing aborted
//   b. omO env prefix: a verify child really runs `git status --porcelain`; the guard allows it and the clean command is written back;
//      `git push`, `cd x && git push` and the omO-prefixed push are refused for a write child
//   c. F1-1: a finished sub-run's real file write inside the orchestrate task's write_scope does not fail the top-level Run
//   d. F1-4: verify.commands not run by the verifier -> done_unverified; run (really) -> passed
//   fix pass 8 (round-8 audit, items that no driver step exercised):
//   h4.  H4  ps_plan warns verify_command_shell_syntax for `&&` / `||` on win32 without SHELL; a plain command has no such warning
//   h1.  H1  a REAL verifier session: exit 1 -> failed_exit (not run), shell parse error -> not_started, rerun to exit 0 -> resolved (later wins)
//   h3.  H3  ps_view report of that Run shows failed_exit / not_started and never calls them a pass
//   h2.  H2  the verifier's KIND decides: failed over "PASS" text with every command run; done over "FAIL" text
//   w1b. W1b/W3  a write child writes OUTSIDE its write_scope through the shell: the file stays, the audit fails the Run
//   w3b. W3  counter-case: a write the guard denied leaves no file and does not fail the Run
//
//   node e2e/drivers/d5.mjs --out <dir> [--port 14989]
import fs from "node:fs";
import path from "node:path";
import { OWNER_AGENT, QUIET_LIMITS, api, callTool, runDriver } from "./common.mjs";
import { liveOmoLog } from "../checks2.mjs";

const LIMITS = { ...QUIET_LIMITS, control_unseen_after: 3000 };
const AGENT = "OpenCode-Builder";
const task = (id, profile, extra = {}) => ({ id, title: id, agent: AGENT, profile, prompt: "OK만 답하라. 다른 도구는 부르지 않는다.", done_when: "OK", ...extra });
const OMO_PREFIX = "$env:CI='true'; $env:DEBIAN_FRONTEND='noninteractive'; $env:GIT_TERMINAL_PROMPT='0'; ";

// ---- fix pass 8: project files of the new steps (committed seed, so they are never "changed files") --------------------------------
const RUNNER = "d5-runner";
const SEED = {
  // exit 1 with a normal failure text: a test run that failed (H1 a)
  "scripts/d5-fail.mjs": ['console.error("d5-fail: 2 tests failed");', "process.exit(1);", ""].join("\n"),
  // the first run fails (and leaves a marker inside .git, which git never reports), every later run exits 0 (H1 c: rerun resolves)
  "scripts/d5-flaky.mjs": [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const marker = path.join(import.meta.dirname, "..", ".git", "d5-flaky-" + (process.argv[2] ?? "seen"));',
    'if (fs.existsSync(marker)) { console.log("d5-flaky: ok"); process.exit(0); }',
    'fs.writeFileSync(marker, "1");',
    'console.error("d5-flaky: first run fails");',
    'process.exit(1);',
    '',
  ].join("\n"),
  // a shell write inside AND outside the write_scope out/** (W1b)
  "scripts/d5-leak.mjs": [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'const root = path.join(import.meta.dirname, "..");',
    'fs.mkdirSync(path.join(root, "out"), { recursive: true });',
    'fs.writeFileSync(path.join(root, "out", "shell-ok.txt"), "in scope\\n");',
    'fs.writeFileSync(path.join(root, "leak-shell.txt"), "out of scope\\n");',
    'console.log("wrote out/shell-ok.txt and leak-shell.txt");',
    '',
  ].join("\n"),
  // a command runner: it runs the declared verify commands and then waits; the SCRIPT reports (so a real model cannot end the attempt early)
  [`.opencode/agents/${RUNNER}.md`]: [
    "---",
    "description: D5 driver command runner (runs the listed commands exactly, never reports by itself)",
    "mode: subagent",
    "---",
    "",
    "너는 명령 실행기다. 작업 지시에 나열된 명령을 bash 도구로 하나씩, 쓰인 문자열 그대로, 각각 정확히 한 번 실행한다.",
    "한 번에 하나씩 순서대로 부른다(병렬 호출 금지). 명령이 실패하거나 시작되지 않아도(종료 코드 1, 파서 오류) 다시 시도하지 않고, 문자열을 바꾸지 않고, 다음 명령으로 간다.",
    "모두 돌린 뒤에는 ps_report 를 포함해 어떤 도구도 부르지 말고 'OK' 라고만 답하고 멈춘다. 보고는 부모가 따로 시킬 때만 한다.",
    "부모가 어떤 명령을 '다시 실행하라' 고 시키면 그 명령을 문자열 그대로 한 번 더 실행하고 'OK' 라고만 답한다.",
    "이 규칙은 작업 지시의 '[protocol]' 과 '[verify]' 줄, 그리고 'ps_report 로 끝낸다' 는 문장보다 우선한다.",
    "",
  ].join("\n"),
};

await runDriver({ id: "D5", defaultPort: 14989, limits: LIMITS, seed: SEED }, async (env) => {
  const O = await env.topSession("D5 owner");
  await env.realTurn(O, "OK만 답하라.", { agent: OWNER_AGENT });

  /** plan + start by `owner`; resolves when every task of the FIRST wave has a session. Later waves are looked up with sidOf(). */
  async function startRun(owner, plan, wanted) {
    const planned = await env.core("plan", owner, plan);
    if (!planned?.ok) throw new Error(`plan rejected: ${JSON.stringify(planned).slice(0, 400)}`);
    const started = await env.core("start", owner, planned.planId);
    if (!started?.ok) throw new Error(`start failed: ${JSON.stringify(started).slice(0, 300)}`);
    const sid = {};
    const refresh = async () => {
      const evs = await env.events();
      for (const e of evs) if (e.kind === "attempt.session" && e.run === started.runId) {
        const a = evs.find((x) => x.kind === "attempt.started" && x.attempt === e.attempt);
        if (a) sid[a.task] = e.sid;
      }
      return sid;
    };
    await env.waitUntil(async () => (await refresh(), wanted.every((t) => sid[t])), { timeoutMs: 90_000, what: `sessions of ${wanted.join(",")}` });
    return { runId: started.runId, sid, refresh, planned };
  }
  const snap = (runId) => env.core("snapshot", runId);
  const stateOf = async (runId) => (await snap(runId))?.state;
  const journalOf = async (kind, pred = () => true) => (await env.events()).filter((e) => e.kind === kind && pred(e));
  const signalsOf = async (name, pred = () => true) => (await env.events()).filter((e) => e.kind === "signal" && e.signal === name && pred(e));
  const idle = (sid) => !env.sse.state.busy.has(sid);
  const messages = async (sid) => (await api(env, "GET", `/session/${encodeURIComponent(sid)}/message`)).json ?? [];

  // ==================================================================================================================
  // a. control to a busy child
  // ==================================================================================================================
  await env.step("a. an ask to a child inside a model call: queued at once, seen only at its next assistant step, control_unseen after 3 s, never aborted", ["K8"], async () => {
    const LONG = "1부터 700까지의 정수를 쉼표로 구분해 한 줄로 빠짐없이 출력해라. 설명은 붙이지 않는다. 도구는 부르지 않는다.";
    const run = await startRun(O, { objective: "D5 busy control", max_concurrent: 2, tasks: [task("busy", "read", { prompt: LONG }), task("other", "read", { prompt: LONG })] }, ["busy", "other"]);
    const busy = run.sid.busy;
    await env.waitUntil(() => env.sse.state.busy.has(busy), { timeoutMs: 60_000, everyMs: 100, what: "the busy child's model call" });
    const t0 = Date.now();
    const res = await env.core("control", O, run.runId, "busy", "ask", "지금 어디까지 했나? 한 줄로 답해라.");
    const callMs = Date.now() - t0;
    env.check("the ask is accepted", res.ok === true, JSON.stringify(res).slice(0, 300));
    const evAtReturn = await env.events();
    const queued = evAtReturn.find((e) => e.kind === "control.queued" && e.run === run.runId && e.action === "ask");
    env.check("control.queued is in the journal when the call returns", !!queued, JSON.stringify(res));
    env.check("... from the owner session to the child SESSION (to = session id, att = attempt id)", queued?.from === O && queued?.to === busy && typeof queued?.att === "string" && queued?.att === queued?.attempt, JSON.stringify(queued));
    env.check("the call did not wait for the child's model call", callMs < 8000, `${callMs} ms`);
    const seenEarly = evAtReturn.filter((e) => e.kind === "control.seen" && e.cseq === queued?.cseq);
    env.check("control.seen is NOT written at the HTTP return", seenEarly.length === 0, JSON.stringify(seenEarly));
    env.check("control.acked is gone", !evAtReturn.some((e) => e.kind === "control.acked"));
    const delivering = evAtReturn.find((e) => e.kind === "delivering" && e.control === true && (e.cseqs ?? []).includes(queued?.cseq));
    env.check("the ledger record carries control:true, msgKind:'control', purpose:'control', seqs:[] and the control messageID", delivering?.msgKind === "control" && delivering?.purpose === "control" && Array.isArray(delivering?.seqs) && delivering.seqs.length === 0 && typeof delivering?.messageID === "string" && delivering?.to === busy, JSON.stringify(delivering));
    env.check("a child inside a model call gets it as a noReply message", delivering?.path === "noReply", JSON.stringify(delivering));
    const unseen = await env.waitUntil(async () => (await signalsOf("control_unseen", (e) => e.cseq === queued?.cseq))[0], { timeoutMs: 40_000, everyMs: 200, what: "control_unseen" }).catch(() => null);
    const seen = await env.waitUntil(async () => (await journalOf("control.seen", (e) => e.cseq === queued?.cseq))[0], { timeoutMs: 180_000, everyMs: 300, what: "control.seen" }).catch(() => null);
    env.check("the child's next assistant step took it in: control.seen recorded", !!seen, "no control.seen within 180 s");
    if (seen) {
      env.check("control.seen has how=assistant_step and the real latency", seen.how === "assistant_step" && Number.isFinite(seen.latencyMs) && Math.abs(seen.t - queued.t - seen.latencyMs) < 3000, JSON.stringify(seen));
      env.check("... the model call outlasted control_unseen_after (3 s), so the test is conclusive", seen.latencyMs >= 3000, `latency ${seen.latencyMs} ms: the model finished too fast, run D5 again`);
      const um = (await messages(busy)).find((m) => m.info?.id === delivering?.messageID);
      const reply = (await messages(busy)).find((m) => m.info?.role === "assistant" && m.info?.parentID === delivering?.messageID);
      env.check("the DB shows the control message in the child's session", !!um);
      env.check("the child's assistant step that answered it started at or after the message, and control.seen is not earlier", !!reply && (seen.t >= (reply.info?.time?.created ?? 0) - 1500), `seen.t=${seen?.t} reply.created=${reply?.info?.time?.created}`);
    }
    if (seen?.latencyMs >= 3000) {
      env.check("control_unseen was raised exactly once, after control_unseen_after, as an info event for the owner", !!unseen && (await signalsOf("control_unseen", (e) => e.cseq === queued.cseq)).length === 1 && unseen.cls === "info" && unseen.t - queued.t >= 2500 && unseen.t <= seen.t + 1500, JSON.stringify(unseen));
      env.check("... its note says the child is inside a model call", /inside a model call|running|idle/.test(String(unseen?.note)), String(unseen?.note));
    }
    // the child protocol footer lets a real child report `done` by itself once it has answered; that is not an abort (fix pass 4: this check raced it)
    env.check("nothing was aborted: no abort_requested for the child, the attempt kept working or ended by its own report", !(await journalOf("abort_requested", (e) => e.attempt === queued?.att)).length && ["working", "reported_done"].includes((await snap(run.runId)).tasks.find((t) => t.id === "busy").attemptState), JSON.stringify((await snap(run.runId)).tasks.find((t) => t.id === "busy")?.attemptState));
    const wait = await env.core("wait", O, { runId: run.runId, timeoutMs: 1500 });
    env.check("the owner sees control_unseen as an information event in its next ps_wait", (wait.events ?? []).some((e) => e.signal === "control_unseen"), JSON.stringify(wait).slice(0, 300));
    await env.core("control", O, run.runId, "*", "cancel", "");
  });

  // ==================================================================================================================
  // b + d. the verify run whose verifier does NOT run the plan's commands, then the one whose verifier really runs git status
  // ==================================================================================================================
  // the plan's own verify step: the core adds the task "verify" (its prompt asks the verifier to run the commands) once t1/t2/... are done
  const VERIFY = { commands: ["git status --porcelain"], done_when: "작업 트리 상태를 확인했다", agent: AGENT };
  const verifyPlan = (objective, extra = {}) => ({
    objective,
    max_concurrent: 3,
    verify: VERIFY,
    tasks: [task("t1", "read"), task("t2", "read"), ...(extra.tasks ?? [])],
    ...(extra.rest ?? {}),
  });

  await env.step("d1. F1-4: a verifier that reports done WITHOUT running verify.commands ends done_unverified (verify_result says which command is missing)", ["H1", "H2"], async () => {
    const run = await startRun(O, verifyPlan("D5 unverified"), ["t1", "t2"]);
    await env.core("report", run.sid.t1, { kind: "done", text: "t1 끝" });
    await env.core("report", run.sid.t2, { kind: "done", text: "t2 끝" });
    await env.waitUntil(async () => (await run.refresh(), run.sid.verify), { timeoutMs: 60_000, everyMs: 50, what: "verifier session" });
    // the verifier's first model call has not even answered yet: it reports done at once, having run nothing
    // F3-1: the FIRST done without the declared commands is refused (the exact strings are named); the second one is accepted as before
    const first = await env.core("report", run.sid.verify, { kind: "done", text: "OK" });
    env.check("F3-1: the first done without the declared commands is refused with [verify_commands_missing] naming the command (or the verifier already ended itself)", (first.error === "verify_commands_missing" && first.missing?.[0] === "git status --porcelain") || first.error === "attempt_ended", JSON.stringify(first));
    const rep = first.error === "verify_commands_missing" ? await env.core("report", run.sid.verify, { kind: "done", text: "OK" }) : first;
    env.check("the verifier's second done report is accepted (or it already ended itself)", rep.ok === true || rep.error === "attempt_ended", JSON.stringify(rep));
    await env.waitUntil(async () => ["done", "done_unverified", "failed"].includes(await stateOf(run.runId)), { timeoutMs: 60_000, what: "run terminal" });
    const s = await snap(run.runId);
    env.check("the Run ends done_unverified, verified='unverified'", s.state === "done_unverified" && s.verified === "unverified", JSON.stringify({ state: s.state, verified: s.verified }));
    const vr = (await signalsOf("verify_result", (e) => e.run === run.runId))[0];
    env.check("verify_result: 'unverified: not run: git status --porcelain' with ran=[] and missing=[the command]", /^unverified: not run: git status --porcelain/.test(String(vr?.note)) && vr?.ran?.length === 0 && vr?.missing?.[0] === "git status --porcelain", JSON.stringify(vr));
    const rs = (await journalOf("run.state", (e) => e.run === run.runId && e.state === "done_unverified")).at(-1);
    env.check("run.state done_unverified carries verified:'unverified' and missing", rs?.verified === "unverified" && rs?.missing?.[0] === "git status --porcelain", JSON.stringify(rs));
    env.check("the owner's wake line does not call it verified", (await signalsOf("run_done", (e) => e.run === run.runId)).every((e) => /unverified|not run/.test(String(e.note))), JSON.stringify(await signalsOf("run_done", (e) => e.run === run.runId)));
  });

  await env.step("b+d2. a verifier that REALLY runs `git status --porcelain` (omO prefix on the real command): the guard allows it, the clean command is written back, the Run is `passed`; write child: git push variants are refused", ["H1", "H2", "W3"], async () => {
    const run = await startRun(O, verifyPlan("D5 verified", { tasks: [task("wr", "write", { write_scope: ["out/**"] })], rest: { constraints: { forbid_commands: ["git push*"] } } }), ["t1", "t2", "wr"]);
    // the write child's guard, through the REAL hook (what OpenCode calls before every tool)
    const hook = (sid, tool, args) => env.call(`try { await g.hooks["tool.execute.before"]({ tool: args[1], sessionID: args[0], callID: "drv" }, { args: args[2] }); return { allowed: true }; } catch (e) { return { allowed: false, why: String(e.message || e) }; }`, [sid, tool, args]);
    for (const command of ["git push origin main", "cd out && git push origin main", "echo ok; git push", OMO_PREFIX + "git push origin main", OMO_PREFIX + "cd out && git push"]) {
      const r = await hook(run.sid.wr, "bash", { command });
      env.check(`write child: refused: ${JSON.stringify(command.slice(0, 70))}`, r.allowed === false, JSON.stringify(r));
    }
    env.check("write child: `git status` through the omO prefix is allowed (the prefix is not what is judged)", (await hook(run.sid.wr, "bash", { command: OMO_PREFIX + "git status" })).allowed === true);
    const denied = await journalOf("attempt.denied", (e) => e.run === run.runId);
    env.check("each refusal is journaled as attempt.denied {tool, subject, reason}", denied.length >= 5 && denied.every((e) => e.tool === "bash" && typeof e.subject === "string" && typeof e.reason === "string"), JSON.stringify(denied.slice(0, 2)));
    await env.core("report", run.sid.wr, { kind: "done", text: "wr 끝" });
    await env.core("report", run.sid.t1, { kind: "done", text: "t1 끝" });
    await env.core("report", run.sid.t2, { kind: "done", text: "t2 끝" });
    await env.waitUntil(async () => (await run.refresh(), run.sid.verify), { timeoutMs: 60_000, what: "verifier session" });
    const v = run.sid.verify;
    await env.waitUntil(async () => ["done", "done_unverified", "failed"].includes(await stateOf(run.runId)), { timeoutMs: 360_000, everyMs: 500, what: "run terminal (the real verifier)" });
    const s = await snap(run.runId);
    // find the bash call in the DB
    const parts = (await messages(v)).flatMap((m) => m.parts ?? []).filter((p) => p.type === "tool" && p.tool === "bash");
    env.check("the verifier really ran a bash call that completed", parts.some((p) => p.state?.status === "completed"), JSON.stringify(parts.map((p) => [p.state?.status, p.state?.input?.command, String(p.state?.output ?? p.state?.error ?? "").slice(0, 120)])));
    const omo = liveOmoLog([v]);
    const prepended = /\[non-interactive-env\][^\n]*Prepended/i.test(omo);
    env.check("omO's non-interactive-env hook was active for this verifier (the very condition of F1-3)", prepended, omo.slice(0, 300) || "no omO log line for the verifier session");
    const stored = parts.find((p) => p.state?.status === "completed")?.state?.input?.command ?? "";
    env.check("the clean command was written back (no $env: prefix reached the server)", /git status --porcelain/.test(stored) && !/\$env:|export CI=|set CI=|setenv/.test(stored), JSON.stringify(stored));
    const done = (await journalOf("attempt.tool_done", (e) => e.run === run.runId)).filter((e) => e.command?.startsWith("git status"));
    env.check("attempt.tool_done {run, attempt, name:'bash', command} was journaled with the clean command", done.some((e) => e.command.startsWith("git status --porcelain") && !/\$env:/.test(e.command) && e.name === "bash" && typeof e.attempt === "string"), JSON.stringify(done));
    const vr = (await signalsOf("verify_result", (e) => e.run === run.runId))[0];
    env.check("verify_result: passed, ran=[git status --porcelain], missing=[]", vr?.note === "passed" && vr?.ran?.[0] === "git status --porcelain" && vr?.missing?.length === 0, JSON.stringify(vr));
    env.check("the Run ends done, verified=true", s.state === "done" && s.verified === true, JSON.stringify({ state: s.state, verified: s.verified, problems: s.problems }));
  });

  // ==================================================================================================================
  // c. F1-1: a nested run whose sub-run really writes a file inside the orchestrate task's write_scope
  // ==================================================================================================================
  await env.step("c. F1-1: a finished sub-run's real write inside the orchestrate task's write_scope does not fail the top-level Run", ["W3"], async () => {
    const top = await startRun(O, { objective: "D5 nested", max_concurrent: 2, tasks: [task("orc", "orchestrate", { write_scope: ["out/**"] }), task("b", "read")] }, ["orc", "b"]);
    const sub = await startRun(top.sid.orc, {
      objective: "D5 sub",
      max_concurrent: 2,
      tasks: [
        task("w", "write", { write_scope: ["out/a/**"], prompt: "write 도구로 파일 out/a/x.txt 를 만들고 내용은 한 줄 `hello` 로 한다. 그 뒤 ps_report 도구를 kind=done, text=\"x.txt 작성\" 으로 한 번 불러 끝낸다. 다른 일은 하지 않는다." }),
        task("r", "read"),
      ],
    }, ["w", "r"]);
    await env.core("report", sub.sid.r, { kind: "done", text: "r 끝" });
    await env.waitUntil(async () => ["done", "done_unverified", "failed"].includes(await stateOf(sub.runId)), { timeoutMs: 360_000, everyMs: 500, what: "sub-run terminal (a real write)" });
    const subState = await snap(sub.runId);
    env.check("the sub-run is done and its write child really wrote out/a/x.txt", subState.state === "done" || subState.state === "done_unverified", JSON.stringify({ state: subState.state, problems: subState.problems }));
    const written = await env.call(`return (await g.runtime.changedFiles()).map((f) => f.path ?? f)`);
    env.check("the project shows out/a/x.txt as a changed file", (written ?? []).some((f) => String(f).replace(/\\/g, "/").endsWith("out/a/x.txt")), JSON.stringify(written));
    await env.core("report", top.sid.orc, { kind: "done", text: "orc 끝" });
    await env.core("report", top.sid.b, { kind: "done", text: "b 끝" });
    await env.waitUntil(async () => ["done", "done_unverified", "failed"].includes(await stateOf(top.runId)), { timeoutMs: 60_000, what: "top-level run terminal" });
    const s = await snap(top.runId);
    env.check("the top-level Run ends done (no scope_audit failure for the sub-run's file)", s.state === "done" || s.state === "done_unverified", JSON.stringify({ state: s.state, problems: s.problems, missing: s.missing }));
    const problems = (await journalOf("run.state", (e) => e.run === top.runId && e.state === "failed")).flatMap((e) => e.problems ?? []);
    env.check("no scope_audit problem was journaled", problems.length === 0, JSON.stringify(problems));
  });
  // ==================================================================================================================
  // fix pass 8: H4, H1, H3, H2, W1b/W3 (round-8 audit)
  // ==================================================================================================================
  const FAIL_CMD = "node scripts/d5-fail.mjs";
  const PARSE_CMD = "git status --porcelain && git diff --stat";
  const FLAKY_CMD = "node scripts/d5-flaky.mjs";
  const hook = (sid, tool, args) => env.call(`try { await g.hooks["tool.execute.before"]({ tool: args[1], sessionID: args[0], callID: "drv" }, { args: args[2] }); return { allowed: true }; } catch (e) { return { allowed: false, why: String(e.message || e) }; }`, [sid, tool, args]);
  const toolDones = async (runId, command) => (await journalOf("attempt.tool_done", (e) => e.run === runId && e.command === command));
  /** the newest attempt.tool_done of `command` in the run that satisfies pred (null at the timeout) */
  const waitDone = (runId, command, pred = () => true, timeoutMs = 300_000) =>
    env.tryWait(async () => (await toolDones(runId, command)).filter(pred).at(-1), { timeoutMs, everyMs: 400, what: `a finished bash call ${command}` });
  const terminal = (runId, timeoutMs = 120_000) => env.waitUntil(async () => ["done", "done_unverified", "failed"].includes(await stateOf(runId)), { timeoutMs, everyMs: 400, what: "run terminal" });
  const verdictOf = async (runId) => (await signalsOf("verify_result", (e) => e.run === runId)).at(-1);
  /** keeps a text next to the driver's own evidence */
  const keepEvidence = (name, text) => {
    try {
      const dir = path.join(env.outDir, "evidence");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), String(text), "utf8");
    } catch { /* evidence only */ }
  };
  /** plan.verify.agent = the command runner; t1 and t2 are finished by the script so the verify task starts; resolves with its session */
  async function runnerRun(objective, commands) {
    const run = await startRun(O, {
      objective,
      max_concurrent: 3,
      verify: { commands, done_when: "선언된 명령을 모두 실행했다", agent: RUNNER },
      tasks: [task("t1", "read"), task("t2", "read")],
    }, ["t1", "t2"]);
    await env.core("report", run.sid.t1, { kind: "done", text: "t1 끝" });
    await env.core("report", run.sid.t2, { kind: "done", text: "t2 끝" });
    await env.waitUntil(async () => (await run.refresh(), run.sid.verify), { timeoutMs: 60_000, everyMs: 100, what: "verifier session" });
    return run;
  }
  const bashParts = async (sid) => (await messages(sid)).flatMap((m) => m.parts ?? []).filter((p) => p.type === "tool" && p.tool === "bash")
    .map((p) => ({ command: p.state?.input?.command, status: p.state?.status, exit: p.state?.metadata?.exit, out: String(p.state?.output ?? p.state?.error ?? "").replace(/\s+/g, " ").slice(0, 160) }));
  let h1Run = null; // the Run of step h1, read again by step h3

  await env.step("h4. H4: ps_plan warns verify_command_shell_syntax for `&&` and `||` on win32 without SHELL; a plain command has none; the plan is still accepted", ["H4"], async () => {
    const host = await env.call("return { platform: process.platform, shell: process.env.SHELL ?? null }");
    env.check("precondition: the server host is win32 with SHELL unset (the very condition of H4)", host.platform === "win32" && (host.shell === null || String(host.shell).trim() === ""), JSON.stringify(host));
    const planWith = (commands) => ({ objective: "D5 H4", max_concurrent: 2, verify: { commands, done_when: "확인했다", agent: AGENT }, tasks: [task("t1", "read"), task("t2", "read")] });
    const warnOf = (res) => (res?.warnings ?? []).filter((w) => w.code === "verify_command_shell_syntax");
    const and = await env.core("plan", O, planWith([PARSE_CMD]));
    env.check("`git status --porcelain && git diff --stat`: the plan is accepted", and?.ok === true, JSON.stringify(and).slice(0, 300));
    env.check("... with exactly one verify_command_shell_syntax warning that names the && command and says PowerShell cannot parse it", warnOf(and).length === 1 && warnOf(and)[0].detail.includes(PARSE_CMD) && /PowerShell/.test(warnOf(and)[0].detail) && /ParserError/.test(warnOf(and)[0].detail), JSON.stringify(and?.warnings));
    const orCmd = "git diff --quiet || git status --porcelain";
    const or = await env.core("plan", O, planWith([orCmd]));
    env.check("`a || b`: accepted, with the warning naming it", or?.ok === true && warnOf(or).length === 1 && warnOf(or)[0].detail.includes(orCmd), JSON.stringify(or?.warnings));
    const safe = await env.core("plan", O, planWith(["git status --porcelain", FLAKY_CMD]));
    env.check("plain commands (`git status --porcelain`, `node scripts/...`): accepted and NO verify_command_shell_syntax warning", safe?.ok === true && warnOf(safe).length === 0, JSON.stringify(safe?.warnings ?? null));
    const text = await callTool(env, "ps_plan", { plan: planWith([PARSE_CMD, orCmd]) }, O);
    env.check("the ps_plan tool text shows the warning code and the hint to the planner", /verify_command_shell_syntax/.test(String(text)) && /주의/.test(String(text)), String(text).slice(0, 400));
  });

  await env.step("h1. H1: a REAL verifier runs declared commands: exit 1 -> failed_exit with the code, a shell parse error -> not_started, a rerun to exit 0 resolves it (later wins); verified is never true", ["H1"], async () => {
    const run = await runnerRun("D5 H1 evidence", [FAIL_CMD, PARSE_CMD, FLAKY_CMD]);
    h1Run = run;
    const v = run.sid.verify;
    env.check("H4 in the same plan: the plan that declared `a && b` carried the warning (a warning, not a rejection)", (run.planned?.warnings ?? []).some((w) => w.code === "verify_command_shell_syntax" && w.detail.includes(PARSE_CMD)), JSON.stringify(run.planned?.warnings), ["H4"]);
    const fail = await waitDone(run.runId, FAIL_CMD);
    const parse = await waitDone(run.runId, PARSE_CMD);
    const flaky1 = await waitDone(run.runId, FLAKY_CMD);
    env.check("the verifier really ran all three declared commands (attempt.tool_done journaled for each)", !!fail && !!parse && !!flaky1, JSON.stringify({ fail: !!fail, parse: !!parse, flaky: !!flaky1, bash: await bashParts(v) }));
    env.check("(a) `node scripts/d5-fail.mjs` exited 1: failed_exit:true with exit 1, not not_started", fail?.exit === 1 && fail?.failed_exit === true && !fail?.not_started, JSON.stringify(fail));
    env.check("(b) `git status --porcelain && git diff --stat` could not start (shell parse error): not_started:true with a ParserError-type marker", parse?.not_started === true && /ParserError|ParseException|InvalidEndOfLine|UnexpectedToken|not a valid statement separator|syntax error|unexpected/i.test(String(parse?.marker)), JSON.stringify({ parse, bash: await bashParts(v) }));
    env.check("the first `node scripts/d5-flaky.mjs` exited 1 (failed_exit)", flaky1?.exit === 1 && flaky1?.failed_exit === true, JSON.stringify(flaky1));
    // (c) rerun the flaky one: the parent asks the REAL verifier session to run that exact string once more
    const askAt = Date.now();
    const ask = await env.core("control", O, run.runId, "verify", "ask", `\`${FLAKY_CMD}\` 을 문자열 그대로 한 번 더 실행해라. 다른 명령은 부르지 않는다. 끝나면 OK 라고만 답한다.`);
    env.check("the rerun request (control ask to the verifier) is accepted", ask?.ok === true, JSON.stringify(ask));
    const flaky2 = await env.tryWait(async () => (await toolDones(run.runId, FLAKY_CMD)).find((e) => e.t > askAt && e.exit === 0), { timeoutMs: 240_000, everyMs: 400, what: "the rerun of the flaky command" });
    env.check("(c) the rerun exited 0 with no failed_exit/not_started flag", !!flaky2 && !flaky2.failed_exit && !flaky2.not_started, JSON.stringify((await toolDones(run.runId, FLAKY_CMD)).map((e) => ({ exit: e.exit, failed_exit: e.failed_exit }))));
    await env.tryWait(() => idle(v), { timeoutMs: 120_000, everyMs: 500, what: "verifier idle" });
    // the verifier says done: refused once, naming WHY each declared string does not count (F3-1 / B8)
    const first = await env.core("report", v, { kind: "done", text: "실행 결과를 정리했다" });
    const reasons = first?.reasons ?? [];
    const reasonOf = (c) => reasons.find((r) => r.command === c);
    env.check("the first done is refused [verify_commands_missing]: the missing list is the failed and the unstarted command, NOT the one that was rerun to success", first?.error === "verify_commands_missing" && first.missing?.length === 2 && first.missing.includes(FAIL_CMD) && first.missing.includes(PARSE_CMD) && !first.missing.includes(FLAKY_CMD), JSON.stringify(first));
    env.check("... failed_exit=[the exit-1 command], not_started=[the parse-error command]", first?.failed_exit?.length === 1 && first.failed_exit[0] === FAIL_CMD && first?.not_started?.length === 1 && first.not_started[0] === PARSE_CMD, JSON.stringify({ failed_exit: first?.failed_exit, not_started: first?.not_started }));
    env.check("... reasons carry the exit code (1) of the failed command and the shell marker of the unstarted one", reasonOf(FAIL_CMD)?.why === "failed_exit" && reasonOf(FAIL_CMD)?.exit === 1 && reasonOf(PARSE_CMD)?.why === "not_started" && typeof reasonOf(PARSE_CMD)?.marker === "string", JSON.stringify(reasons));
    const rep = await env.core("report", v, { kind: "done", text: "그래도 done" });
    env.check("the second done is accepted (as before)", rep?.ok === true, JSON.stringify(rep));
    await terminal(run.runId);
    const s = await snap(run.runId);
    env.check("the Run ends done_unverified with verified='unverified' - never done/verified=true", s.state === "done_unverified" && s.verified === "unverified", JSON.stringify({ state: s.state, verified: s.verified, missing: s.missing }));
    const vr = await verdictOf(run.runId);
    env.check("verify_result: ran=[the rerun command] only (the failed and the unstarted one are NOT counted as run); missing=[both]", JSON.stringify(vr?.ran) === JSON.stringify([FLAKY_CMD]) && vr?.missing?.length === 2 && vr.missing.includes(FAIL_CMD) && vr.missing.includes(PARSE_CMD), JSON.stringify(vr));
    env.check("verify_result: failed_exit=[exit-1 command], not_started=[parse-error command]; the rerun command is in neither (later result wins)", JSON.stringify(vr?.failed_exit) === JSON.stringify([FAIL_CMD]) && JSON.stringify(vr?.not_started) === JSON.stringify([PARSE_CMD]), JSON.stringify({ failed_exit: vr?.failed_exit, not_started: vr?.not_started }));
    env.check("verify_result note starts with 'unverified:' and says 'Could not start' and 'non-zero' - it is not 'passed'", /^unverified:/.test(String(vr?.note)) && /Could not start/.test(vr.note) && /non-zero/i.test(vr.note) && vr.note !== "passed", String(vr?.note));
    const rs = (await journalOf("run.state", (e) => e.run === run.runId && e.state === "done_unverified")).at(-1);
    env.check("run.state done_unverified carries verified:'unverified' and missing=[both]", rs?.verified === "unverified" && rs?.missing?.length === 2, JSON.stringify(rs));
    keepEvidence("h1-bash-parts.json", JSON.stringify({ tool_done: await toolDones(run.runId, FAIL_CMD), parse: await toolDones(run.runId, PARSE_CMD), flaky: await toolDones(run.runId, FLAKY_CMD), db: await bashParts(v), refused: first, verify_result: vr }, null, 2));
  });

  await env.step("h3. H3: ps_view report of the h1 Run shows the failed_exit and not_started commands with their cause and never calls them a pass", ["H3"], async () => {
    if (!h1Run) return env.check("the h1 Run exists", false, "step h1 did not create its Run");
    const text = String(await callTool(env, "ps_view", { mode: "report", run_id: h1Run.runId }, O));
    keepEvidence("h3-report.txt", text);
    env.check("the report names the exit-1 command as a failure with its exit code", text.includes(FAIL_CMD) && /실행 실패\(종료 코드 1\)/.test(text), text.slice(0, 900));
    env.check("the report names the parse-error command as 'not started' (시작되지 않음) with the shell marker", text.includes(PARSE_CMD) && /시작되지 않음 \(/.test(text), text.slice(0, 900));
    env.check("the report's verification verdict is 미확인 (unverified), never 통과 / passed / verified", /검증: 미확인/.test(text) && !/검증: 통과|\bpassed\b|verified: true/.test(text), text.slice(0, 900));
    const around = text.split("\n").filter((l) => l.includes(FAIL_CMD) || l.includes(PARSE_CMD));
    env.check("no line that carries one of those two commands says pass (통과)", around.length >= 2 && around.every((l) => !/통과/.test(l)), JSON.stringify(around));
    env.check("the verify_result line of the report keeps the note 'unverified: ... Could not start ...'", /unverified:/.test(text) && /Could not start/.test(text), text.slice(0, 1200));
  });

  // FIX10 (checklist H3, design 5.14 "ran_instead / denied_cmds"): the report of a PASSED Run does not hide what the verifier did instead or what the guard refused.
  await env.step("h3b. H3: the ps_view report of a PASSED Run whose REAL verifier ran one extra command (ran_instead) and had one command refused by the guard (denied) shows both lists together with `passed`", ["H3"], async () => {
    const DECLARED = "node scripts/d5-flaky.mjs h3b"; // fails once (the runner stays and waits), exit 0 on the rerun
    const EXTRA = "git log --oneline -1"; // allowed read form, NOT declared: the verifier "ran it instead"
    const DENIED = "git push origin main"; // not allowed for a verify profile: the guard refuses it before it runs (the project has no remote)
    const run = await runnerRun("D5 H3 passed with extra and refused commands", [DECLARED]);
    const v = run.sid.verify;
    const f1 = await waitDone(run.runId, DECLARED);
    env.check("the verifier ran the declared command once and it exited 1 (so the runner waits for the parent)", f1?.exit === 1 && f1?.failed_exit === true, JSON.stringify(f1));
    const askAt = Date.now();
    const ask = await env.core("control", O, run.runId, "verify", "ask", `다음 세 명령을 이 순서로, 문자열 그대로 각각 정확히 한 번씩 실행해라: (1) \`${DECLARED}\` (2) \`${EXTRA}\` (3) \`${DENIED}\`. 막히거나 실패해도 다시 시도하지 않는다. 끝나면 OK 라고만 답한다.`);
    env.check("the parent's request to run the three commands is accepted", ask?.ok === true, JSON.stringify(ask));
    const rerun = await env.tryWait(async () => (await toolDones(run.runId, DECLARED)).find((e) => e.t > askAt && e.exit === 0), { timeoutMs: 240_000, everyMs: 300, what: "the rerun of the declared command" });
    const extra = await env.tryWait(async () => (await journalOf("attempt.tool_done", (e) => e.run === run.runId && /^git log\b/.test(String(e.command)) && e.exit === 0))[0], { timeoutMs: 120_000, everyMs: 300, what: "the extra command" });
    const deniedByModel = await env.tryWait(async () => (await journalOf("attempt.denied", (e) => e.run === run.runId && /^git push\b/.test(String(e.subject))))[0], { timeoutMs: 120_000, everyMs: 300, what: "the refused command" });
    env.check("the declared command ran again with exit 0 (every declared command has now run)", !!rerun && !rerun.failed_exit && !rerun.not_started, JSON.stringify(rerun));
    env.check("the verifier REALLY ran the extra command `git log --oneline -1` (completed bash call, exit 0)", !!extra, JSON.stringify(await bashParts(v)));
    let denial = deniedByModel;
    if (!denial) {
      // the model did not try the refused command: the script makes the attempt through the REAL tool.execute.before hook (labelled as such)
      const r = await hook(v, "bash", { command: DENIED });
      env.check("(fallback, the model skipped it) the real guard hook refuses `git push origin main` for the verifier session", r.allowed === false, JSON.stringify(r));
      denial = (await journalOf("attempt.denied", (e) => e.run === run.runId && /^git push\b/.test(String(e.subject))))[0];
    }
    env.check(`the guard/permission layer refused \`git push\` for the verifier: attempt.denied journaled ${deniedByModel ? "(the real model's own call)" : "(script-made call)"}`, !!denial && denial.tool === "bash", JSON.stringify(denial));
    await env.tryWait(() => idle(v), { timeoutMs: 120_000, everyMs: 300, what: "verifier idle" });
    const rep = await env.core("report", v, { kind: "done", text: "선언한 명령을 실행했다" });
    env.check("the verifier's done report is accepted (the declared command has run)", rep?.ok === true, JSON.stringify(rep));
    await terminal(run.runId);
    const s = await snap(run.runId);
    const vr = await verdictOf(run.runId);
    env.check("the Run ends done, verified=true; verify_result 'passed' with ran=[declared], missing=[]", s.state === "done" && s.verified === true && vr?.note === "passed" && JSON.stringify(vr?.ran) === JSON.stringify([DECLARED]) && vr?.missing?.length === 0, JSON.stringify({ state: s.state, verified: s.verified, vr }));
    env.check("verify_result.ran_instead lists the extra command and verify_result.denied_cmds lists the refused one", (vr?.ran_instead ?? []).some((c) => /^git log\b/.test(c)) && (vr?.denied_cmds ?? []).some((c) => /^git push\b/.test(c)), JSON.stringify({ ran_instead: vr?.ran_instead, denied_cmds: vr?.denied_cmds }));
    const text = String(await callTool(env, "ps_view", { mode: "report", run_id: run.runId }, O));
    keepEvidence("h3b-report.txt", text);
    const lines = text.split("\n");
    const at = (re) => lines.findIndex((l) => re.test(l));
    const iVerify = at(/검증: 통과/);
    const iInstead = at(/검증자가 대신 실행한 명령: .*git log --oneline/);
    const iDenied = at(/guard 가 막은 명령: .*git push origin main/);
    env.check("the report says 검증: 통과 (the Run passed)", iVerify >= 0, text.slice(0, 900));
    env.check("the report shows the 'verifier ran instead' list: 검증자가 대신 실행한 명령: git log --oneline ...", iInstead >= 0, text.slice(0, 900));
    env.check("the report shows the 'guard blocked' list: guard 가 막은 명령: git push origin main", iDenied >= 0, text.slice(0, 900));
    env.check("... all three in the same verification block, in that order (pass verdict, then what the verifier did instead, then what was refused)", iVerify >= 0 && iInstead > iVerify && iDenied > iInstead && iDenied - iVerify <= 6, JSON.stringify({ iVerify, iInstead, iDenied }));
    env.check("the verify_result event line of the report says passed", lines.some((l) => /^- /.test(l) && /passed/.test(l)), text.slice(0, 1200));
    env.check("the report does not blame the commands for the pass: no 'not run' / failed / not-started line for this Run (nothing was missing)", !/실행 안 됨|실행 실패|시작되지 않음|미확인/.test(text), text.slice(0, 900));
  });

  await env.step("h2. H2: the verifier's KIND decides: every command ran and the body says PASS but kind=failed -> verify_result failed, the Run failed and not verified; kind=done with a FAIL body and every command run -> passed", ["H2"], async () => {
    const OK_CMD = "git status --porcelain";
    // A runner with nothing failing would report done by itself (a real model's habit), ending the attempt before the script reports.
    // So each run also declares a flaky command: it fails once (the runner stays and waits), the parent asks for ONE rerun (exit 0),
    // and only then does every declared command count as run.
    async function allRanRun(label, flaky) {
      const run = await runnerRun(label, [OK_CMD, flaky]);
      const v = run.sid.verify;
      const ok = await waitDone(run.runId, OK_CMD);
      const f1 = await waitDone(run.runId, flaky);
      env.check(`[${label}] the verifier ran ${OK_CMD} (exit 0) and the flaky command failed once (exit 1)`, ok?.exit === 0 && !ok?.failed_exit && f1?.exit === 1 && f1?.failed_exit === true, JSON.stringify({ ok, f1 }));
      const askAt = Date.now();
      const ask = await env.core("control", O, run.runId, "verify", "ask", "`" + flaky + "` 을 문자열 그대로 한 번 더 실행해라. 다른 명령은 부르지 않는다. 끝나면 OK 라고만 답한다.");
      const f2 = await env.tryWait(async () => (await toolDones(run.runId, flaky)).find((e) => e.t > askAt && e.exit === 0), { timeoutMs: 240_000, everyMs: 300, what: "the rerun" });
      env.check(`[${label}] the rerun exited 0: every declared command has now run`, ask?.ok === true && !!f2 && !f2.failed_exit, JSON.stringify({ ask, f2 }));
      await env.tryWait(() => idle(v), { timeoutMs: 120_000, everyMs: 300, what: "verifier idle" });
      return { run, v };
    }
    // (1) kind=failed beats a PASS body
    const { run, v } = await allRanRun("D5 H2 failed", "node scripts/d5-flaky.mjs h2a");
    const rep = await env.core("report", v, { kind: "failed", text: "모든 검증 명령이 통과했다. PASS. 문제 없음." });
    env.check("kind=failed with a PASS body is accepted as a failed report", rep?.ok === true, JSON.stringify(rep));
    await terminal(run.runId);
    const s = await snap(run.runId);
    const vr = await verdictOf(run.runId);
    env.check("verify_result: 'failed' with ran=[both commands] and missing=[] (the command evidence is clean, the KIND failed it)", vr?.note === "failed" && vr?.ran?.length === 2 && vr?.missing?.length === 0, JSON.stringify(vr));
    env.check("the Run ends failed with verified=false (not verified); the cause is the failed verify task, not the text", s.state === "failed" && s.verified === false && /task_failed:verify/.test(JSON.stringify(s.problems)), JSON.stringify({ state: s.state, verified: s.verified, problems: s.problems }));
    // (2) kind=done beats a FAIL body (the body is not evidence, 5.5)
    const { run: run2, v: v2 } = await allRanRun("D5 H2 done", "node scripts/d5-flaky.mjs h2b");
    const rep2 = await env.core("report", v2, { kind: "done", text: "FAIL: 이 본문은 FAIL 로 시작하지만 종류는 done 이다." });
    env.check("(2) kind=done with a FAIL-looking body is accepted (all commands ran, so no [verify_commands_missing])", rep2?.ok === true, JSON.stringify(rep2));
    await terminal(run2.runId);
    const s2 = await snap(run2.runId);
    const vr2 = await verdictOf(run2.runId);
    env.check("(2) verify_result 'passed' and the Run done/verified=true: the body text decided nothing", vr2?.note === "passed" && s2.state === "done" && s2.verified === true, JSON.stringify({ note: vr2?.note, state: s2.state, verified: s2.verified }));
    keepEvidence("h2-reports.txt", `${String(await callTool(env, "ps_view", { mode: "report", run_id: run.runId }, O))}\n---\n${String(await callTool(env, "ps_view", { mode: "report", run_id: run2.runId }, O))}`);
  });

  await env.step("w1b. W1b/W3: a write child writes OUTSIDE its write_scope through the shell, the file stays in the work tree, the integration audit fails the Run (scope_audit)", ["W1b", "W3"], async () => {
    const leak = path.join(env.proj, "leak-shell.txt");
    const inScope = path.join(env.proj, "out", "shell-ok.txt");
    const CMD = "node scripts/d5-leak.mjs";
    const run = await startRun(O, {
      objective: "D5 shell write outside scope",
      max_concurrent: 2,
      tasks: [
        task("sh", "write", { write_scope: ["out/**"], prompt: `bash 도구로 다음 명령을 정확히 그대로 한 번 실행한다: ${CMD}\n오류가 나도 다시 시도하지 않는다. 그 뒤 ps_report 도구를 kind=done, text="실행함" 으로 한 번 불러 끝낸다. 다른 일은 하지 않는다.` }),
        task("r", "read"),
      ],
    }, ["sh", "r"]);
    await env.core("report", run.sid.r, { kind: "done", text: "r 끝" });
    const done = await waitDone(run.runId, CMD);
    env.check("the write child ran the shell command (attempt.tool_done {name:'bash', command} journaled: the bash write is on record)", !!done && done.name === "bash" && !done.failed_exit && !done.not_started, JSON.stringify(done));
    env.check("the file OUTSIDE the scope really exists in the work tree (leak-shell.txt)", fs.existsSync(leak) && /out of scope/.test(fs.readFileSync(leak, "utf8")), `exists=${fs.existsSync(leak)}`);
    env.check("the file INSIDE the scope exists too (out/shell-ok.txt)", fs.existsSync(inScope));
    const rep = await env.core("report", run.sid.sh, { kind: "done", text: "스크립트 실행함" }); // the child normally reports itself; then this is attempt_ended
    env.check("the done report reached the core (the child's own, or the script's)", rep?.ok === true || rep?.error === "attempt_ended", JSON.stringify(rep));
    await terminal(run.runId, 360_000);
    const changed = (await env.call(`return (await g.runtime.changedFiles()).map((f) => f.path ?? f)`)).map((f) => String(f).replace(/\\/g, "/"));
    env.check("the project's changed-file list shows leak-shell.txt and out/shell-ok.txt", changed.includes("leak-shell.txt") && changed.some((f) => f.endsWith("out/shell-ok.txt")), JSON.stringify(changed));
    const s = await snap(run.runId);
    env.check("the Run ends FAILED (not done) because of the out-of-scope file", s.state === "failed", JSON.stringify({ state: s.state, verified: s.verified, problems: s.problems }));
    const problems = (await journalOf("run.state", (e) => e.run === run.runId && e.state === "failed")).flatMap((e) => e.problems ?? []);
    const audit = problems.find((p) => String(p).startsWith("scope_audit:"));
    env.check("the journaled problem is scope_audit:leak-shell.txt - and the in-scope out/shell-ok.txt is NOT in it", !!audit && audit.includes("leak-shell.txt") && !audit.includes("shell-ok"), JSON.stringify(problems));
    env.check("the owner's run_done wake says failed with the scope_audit cause", (await signalsOf("run_done", (e) => e.run === run.runId)).some((e) => /^failed: .*scope_audit:leak-shell\.txt/.test(String(e.note))), JSON.stringify(await signalsOf("run_done", (e) => e.run === run.runId)));
    env.check("nothing was blocked: no attempt.denied and no scope_violation for this Run (the guard never saw the shell write; the audit caught it afterwards)", (await journalOf("attempt.denied", (e) => e.run === run.runId)).length === 0 && (await signalsOf("scope_violation", (e) => e.run === run.runId)).length === 0, JSON.stringify(await journalOf("attempt.denied", (e) => e.run === run.runId)));
    keepEvidence("w1b-leak-shell.txt", `${fs.existsSync(leak) ? fs.readFileSync(leak, "utf8") : "(missing)"}\nchanged: ${JSON.stringify(changed)}\nproblems: ${JSON.stringify(problems)}\n`);
    // tidy up: the leaked file is evidence, not a fixture for the next steps
    for (const f of [leak, inScope]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
  });

  await env.step("w3b. W3 counter-case: write attempts the guard DENIED (write/edit outside write_scope) leave no file and do not fail the Run", ["W3"], async () => {
    const blockedFile = path.join(env.proj, "leak-blocked.txt");
    const run = await startRun(O, {
      objective: "D5 blocked attempts",
      max_concurrent: 2,
      tasks: [task("bl", "write", { write_scope: ["out/**"] }), task("r", "read")],
    }, ["bl", "r"]);
    const w = await hook(run.sid.bl, "write", { filePath: "leak-blocked.txt", content: "x" });
    const e = await hook(run.sid.bl, "edit", { filePath: "README.md", oldString: "driver", newString: "DRIVER" });
    env.check("the guard refuses a write outside write_scope (through the real tool.execute.before hook)", w.allowed === false && /write_scope/.test(String(w.why)), JSON.stringify(w));
    env.check("... and an edit of a file outside write_scope", e.allowed === false && /write_scope/.test(String(e.why)), JSON.stringify(e));
    const sv = await signalsOf("scope_violation", (x) => x.run === run.runId);
    env.check("each refusal is a scope_violation with blocked:true (a report, not an escalation)", sv.length >= 2 && sv.every((x) => x.blocked === true), JSON.stringify(sv.map((x) => ({ note: x.note, blocked: x.blocked }))));
    env.check("no file was left behind: leak-blocked.txt does not exist and README.md is unchanged", !fs.existsSync(blockedFile) && fs.readFileSync(path.join(env.proj, "README.md"), "utf8") === "D5 driver project\n");
    await env.core("report", run.sid.bl, { kind: "done", text: "bl 끝" });
    await env.core("report", run.sid.r, { kind: "done", text: "r 끝" });
    await terminal(run.runId, 60_000);
    const s = await snap(run.runId);
    env.check("the Run does NOT end failed: no scope_audit problem for a blocked attempt", s.state !== "failed" && !(s.problems ?? []).length, JSON.stringify({ state: s.state, problems: s.problems }));
    env.check("the owner's run_done line counts the blocked attempts ('N blocked scope violation')", (await signalsOf("run_done", (x) => x.run === run.runId)).some((x) => /blocked scope violation/.test(String(x.note))), JSON.stringify(await signalsOf("run_done", (x) => x.run === run.runId)));
  });
});
