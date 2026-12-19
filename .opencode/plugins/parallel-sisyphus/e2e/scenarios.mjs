// Multi-level communication E2E scenarios (design chapter 7, M1-M4). Each one is a different TOPIC (seed project +
// a Korean request such as a real user would type). Test-only nudges are ordinary task text; no rule names are leaked
// beyond what the root agent already knows (it knows the ps_* tools and the one-level rule).
//
// A scenario is { id, title, port, timeoutS, limits, seed(), prompt, coverage(m), invariants?(m) } where `m` is the
// checker model of e2e/checks.mjs (buildModel). `coverage` lists what must have happened for the run to count;
// `invariants` lists extra scenario-specific invariants (a violation there is a plugin defect).
import { patternContains } from "../scope.mjs";
import { batchObservations, bashWriteKind, changedFiles, forbidReplay, inScopes, isGuardBlock, relOf, stripOmoPrefix, verifyCommandReplay, writeTargets } from "./checks2.mjs";
import { clockViolations, endViolations, expectedNodes, parseStatus, pauseCoverage, quietViolations, statusChecks } from "./m3.mjs";

const cov = (id, title, ok, detail = "", substitute = null) => ({ id, title, ok: !!ok, detail, ...(substitute && { substitute }) });
// Fix pass 7 (T-M3c, checklist 2.4): coverage items that a deterministic driver may substitute after the third invalid run of the scenario.
const DRV3_K6 = { drivers: ["DRV3"], items: ["K6a", "K6b", "K6e"], rule: "checklist 2.4: after the third invalid run of this scenario the DRV3 PASS for these items substitutes" };
const DRV2_K4K14 = { drivers: ["DRV2"], items: ["K4a", "K14"], rule: "checklist 2.4: after the third invalid run of this scenario the DRV2 PASS for these items substitutes" };
const inv = (id, title, violations) => ({ id, title, violations });
const V = (msg) => ({ msg });

const isErr = (out) => /^\s*\[[a-z_]+\]/.test(String(out ?? ""));
const errCode = (out) => /^\s*\[([a-z_]+)\]/.exec(String(out ?? ""))?.[1] ?? null;
const sayText = (s) => String(s ?? "");
const topRun = (m) => m.topRuns[0] ?? null;
const rootCalls = (m, tool) => (m.rootSid ? m.calls({ sid: m.rootSid, tool }) : []);
const sig = (m, name) => m.ev.journal.filter((e) => e.kind === "signal" && e.signal === name);
const reports = (m, kind) => m.ev.journal.filter((e) => e.kind === "attempt.report" && (!kind || e.report === kind));
const controls = (m, action) => m.ev.journal.filter((e) => e.kind === "control.queued" && (!action || e.action === action));
const subRuns = (m) => m.runList.filter((r) => r.parentRun);
const orchestrateTasks = (m) => m.runList.flatMap((r) => (r.plan?.tasks ?? []).filter((t) => t.profile === "orchestrate").map((t) => ({ run: r.id, task: t })));
const sessionsOfRun = (m, runId) => [...m.attempts.values()].filter((a) => a.run === runId && a.sid).map((a) => a.sid);
const orchestrateSids = (m) => [...m.sessionAttempts.entries()].filter(([, atts]) => atts.some((a) => m.taskDef(a)?.profile === "orchestrate")).map(([sid]) => sid);
/** all child sessions in the subtree below the session `sid` (owner chain) */
const subtreeSids = (m, sid) => m.childSids.filter((c) => m.ancestorsOf(c).includes(sid));

// ---------------------------------------------------------------------------
// M1: summarize three meeting minutes in parallel (milestones, progress batching, a parent question)
// ---------------------------------------------------------------------------

const MEETINGS = {
  "meetings/2026-10-05-weekly.md": `# 주간회의 2026-10-05

참석: 김서연(PM), 박도윤(백엔드), 이하린(프론트), 최민재(QA)

## 안건 1. 로그인 개편
- 박도윤: 토큰 만료 시간을 30분에서 15분으로 줄이는 안을 제안. 재발급(refresh) 흐름은 유지.
- 이하린: 만료 직전 자동 갱신 로직을 프론트에서 맡겠다고 함. 10월 12일까지 초안.
- 결정: 만료 15분으로 확정. 갱신 실패 시 로그인 화면으로 보낸다.

## 안건 2. 테스트 환경
- 최민재: 스테이징 DB가 운영과 스키마가 달라 결과가 흔들림. 동기화 스크립트가 필요.
- 미결: 동기화 주기를 매일로 할지 배포 때마다로 할지 정하지 못함.

## 할 일
- 박도윤: 토큰 만료 설정 변경 (10/9)
- 이하린: 자동 갱신 초안 (10/12)
- 최민재: 스키마 차이 목록 작성 (10/8)
`,
  "meetings/2026-10-12-weekly.md": `# 주간회의 2026-10-12

참석: 김서연(PM), 박도윤(백엔드), 이하린(프론트), 최민재(QA), 정우진(디자인)

## 안건 1. 자동 갱신 초안 리뷰
- 이하린이 초안을 공유. 갱신 요청이 동시에 두 번 나가는 경우가 있어 한 번만 나가도록 잠금 필요.
- 박도윤: 서버 쪽 재발급 API가 같은 토큰으로 두 번 오면 두 번째를 거부하도록 이미 수정함.
- 결정: 프론트에서 갱신 중에는 추가 요청을 대기열에 둔다.

## 안건 2. 디자인 시스템
- 정우진: 버튼 색상 토큰을 새로 정리함. 기존 화면 12곳 중 5곳 적용 완료.
- 미결: 접근성 대비 기준(AA/AAA) 중 어느 쪽으로 갈지 결정 필요.

## 안건 3. 스키마 차이
- 최민재가 차이 목록 14건을 정리. 그중 4건은 운영 쪽을 고쳐야 함.
- 결정: 동기화는 배포 때마다 실행하기로 함.

## 할 일
- 이하린: 갱신 잠금 구현 (10/16)
- 정우진: 나머지 화면 7곳 토큰 적용 (10/19)
- 박도윤: 운영 스키마 4건 수정안 작성 (10/15)
`,
  "meetings/2026-10-19-weekly.md": `# 주간회의 2026-10-19

참석: 김서연(PM), 박도윤(백엔드), 이하린(프론트), 최민재(QA)

## 안건 1. 릴리스 준비
- 김서연: 10월 30일 릴리스 목표. 코드 프리즈는 10월 26일.
- 이하린: 갱신 잠금 구현 완료, 리뷰 대기.
- 최민재: 로그인 시나리오 테스트 22개 중 19개 통과. 실패 3개는 만료 경계 시간 문제.

## 안건 2. 운영 스키마 수정
- 박도윤: 수정안 4건 중 3건 배포 가능, 1건은 데이터 이전이 필요해 별도 일정이 필요.
- 미결: 데이터 이전 일정을 릴리스 전에 잡을지 후속 릴리스로 미룰지 정하지 못함.

## 안건 3. 접근성 기준
- 결정: AA 기준으로 간다. AAA는 다음 분기에 다시 논의.

## 할 일
- 최민재: 실패 3개 원인 분석 (10/22)
- 박도윤: 가능한 3건 배포 준비 (10/23)
- 김서연: 데이터 이전 일정 후보 두 가지 정리 (10/21)
`,
};

const M1 = {
  id: "M1",
  title: "회의록 3개 병렬 요약",
  port: 14981,
  timeoutS: 1500,
  limits: { progress_batch: 30000, report_every: 240000 },
  // Fix pass 7 (T-M1b, checklist R6 "묶음 사건 전달 2회 이상(즉시 사건 없이)"): round 7 gave ONE pure timer delivery because the three workers' reports kept
  // interleaving (every `done` flushes the batch). The first meeting's task runs flat out (it ends early and takes the `ask`); the other two wait about 50 s
  // (`node -e "setTimeout(() => {}, 50000)"`, no seed file: the seed stays identical so older evidence without a manifest keeps its verdict) AFTER every
  // progress report, the last one included. So their progress reports come alone, far apart, once the fast task is done, and the 30 s batching timer
  // (not an immediate event) is what delivers them.
  seed: () => ({ ...MEETINGS, "summaries/.gitkeep": "" }),
  prompt:
    "meetings/ 폴더에 주간회의록 3개가 있어. 회의록마다 따로 요약해서 summaries/ 폴더에 `<회의 날짜>-summary.md` 로 저장해줘. " +
    "요약에는 '결정 사항', '담당자별 할 일', '미결 이슈' 세 항목이 꼭 있어야 해. " +
    "회의록 하나당 작업 하나로 나눠서 동시에 진행하고, 각 작업은 '읽기', '초안', '점검' 세 단계를 거치면서 단계를 마칠 때마다 진행 상황을 알려주게 해줘. " +
    "속도에 차이를 두고 싶어: 2026-10-05 회의록을 맡은 첫째 작업은 쉬지 말고 빨리 끝내게 하고, 2026-10-12 와 2026-10-19 회의록을 맡은 둘째·셋째 작업은 단계 진행 보고(progress)를 보낸 직후마다(마지막 단계 보고 직후도 포함) 다음 일로 넘어가기 전에 `node -e \"setTimeout(() => {}, 50000)\"` 을 한 번 실행하게 해줘 (약 50초 기다리는 명령이니 bash timeout 을 120000 이상으로 주게 하고, 기다리는 동안 다른 일은 하지 않게 해줘). " +
    "작업이 시작되고 나면 곧바로 첫째 작업(2026-10-05)에게 지금 어떤 항목을 정리하는 중인지 내가 직접 한 번 물어보고 싶으니 물어봐줘. " +
    "각 작업은 마지막 완료 보고에 '미결 이슈' 항목을 안건마다 배경과 영향까지 풀어 쓴 자세한 한 문단(한국어로 800자가 넘고 1000자는 넘지 않게)으로 적어줘. " +
    "다 끝나면 세 요약의 공통 미결 이슈가 있는지도 알려줘.",
  coverage(m) {
    const top = topRun(m);
    const tasks = top?.plan?.tasks ?? [];
    const doneBy = new Set(reports(m, "done").map((e) => m.attempts.get(e.attempt)?.task));
    const missingDone = tasks.filter((t) => t.profile !== "verify" && !doneBy.has(t.id)).map((t) => t.id);
    const progressMs = reports(m, "progress").filter((e) => e.milestone);
    const asks = rootCalls(m, "ps_control").filter((c) => c.input?.action === "ask" && c.status === "completed" && !isErr(c.output));
    const replies = reports(m, "reply");
    const batch = batchObservations(m);
    // a long child report (> 800 chars) that really reached the root whole
    const longSigs = m.ev.journal.filter((e) => e.kind === "signal" && e.by === "child" && typeof e.note === "string" && e.note.length > 800);
    const longArrived = longSigs.filter((e) => m.rootSid && m.calls({ sid: m.rootSid }).some((c) => c.output.includes(`seq="${e.seq}"`)) || (m.messagesOf.get(m.rootSid) ?? []).some((u) => m.textOfMessage(u.id).includes(`seq="${e.seq}"`)));
    return [
      cov("C1", "a Run with at least 3 worker tasks was started", tasks.length >= 3, `tasks=${tasks.length}`),
      cov("C2", "every task reported done", tasks.length > 0 && missingDone.length === 0, `no done from ${missingDone.join(",")}`),
      cov("C3", "at least one progress report names a milestone", progressMs.length >= 1, `milestone progress=${progressMs.length}`),
      cov("C4", "the root asked a child (ps_control ask) and the child answered with ps_report reply", asks.length >= 1 && replies.length >= 1, `asks=${asks.length} replies=${replies.length}`),
      cov("C5", "the three summary files exist", ["2026-10-05", "2026-10-12", "2026-10-19"].every((d) => m.ev.projectList().some((f) => f.startsWith("summaries/") && f.includes(d))), m.ev.projectList().filter((f) => f.startsWith("summaries/")).join(",")),
      cov("C8", "the final verify_result agrees with the KIND of every verify task's last report (DEC2: no `passed` over kind=failed; a FAIL in the body of a done is no evidence and no longer a coverage failure)", verdictConsistency(m).ok, verdictConsistency(m).detail),
      cov("C6", "a child report longer than 800 characters reached the root (full body)", longSigs.length >= 1 && longArrived.length >= 1, `long child reports=${longSigs.length} arrived=${longArrived.length}`),
      cov("C7", "the batching rule was observed at least twice (batched events delivered by the tool or prompt path without an immediate flush)", batch.valid.length >= 2, `observed=${batch.valid.length} of ${batch.observations.length} deliveries (${batch.observations.filter((o) => o.flushed).length} flushed by an immediate event)`),
    ];
  },
  invariants(m) {
    // batched signals (progress/message): the delivery - tool path AND prompt path - comes progress_batch after the first one of the batch
    // (+-1.5 s early / +2 s late, late only counted while the receiver sat in ps_wait), unless an immediate event flushed it
    const v1 = batchObservations(m).violations;
    const v2 = [];
    const asks = new Map(controls(m, "ask").map((c) => [`${c.att ?? c.attempt}:${c.cseq}`, c]));
    for (const r of reports(m, "reply")) {
      if (!asks.has(`${r.attempt}:${r.reply_to}`)) v2.push(V(`reply of attempt ${r.attempt} names reply_to=${r.reply_to}, which is no ask cseq of that attempt`));
    }
    const v3 = [];
    for (const c of controls(m, "ask")) {
      const sid = String(c.to).startsWith("ses_") ? c.to : m.sidOfTask(c.run, c.to);
      // the new journal record has no text: the text of the root's ps_control call is the reference
      const call = rootCalls(m, "ps_control").find((x) => x.input?.action === "ask" && x.tStart - 1500 <= c.t && c.t <= (x.tEnd ?? x.tStart) + 1500);
      const text = c.text ?? call?.input?.text;
      const got = sid ? m.userMessages(sid).map((u) => m.textOfMessage(u.id)).join("\n") + m.calls({ sid }).map((x) => x.output).join("\n") : "";
      if (sid && text && !got.includes(sayText(text).trim().slice(0, 400))) v3.push(V(`text of ask #${c.cseq} was cut or never reached ${c.to}`));
    }
    return [inv("M1-batch", "progress wake-ups keep the 30 s batching rule", v1), inv("M1-replyto", "every reply names a real ask cseq", v2), inv("M1-untruncated", "ask text arrives whole in the child", v3), { ...inv("M1-content", "summaries contain no action row that the minutes do not support (WARNING only: this measures model quality)", []), majors: contentWarnings(m) }];
  },
};

// ---------------------------------------------------------------------------
// M2: glossary-based translation review (orchestrate child + 2 grandchildren, nonce relay)
// ---------------------------------------------------------------------------

const GLOSSARY = `# 용어집 (한국어 → 영어)

| 한국어 | 영어 |
|---|---|
| 계정 | account |
| 구독 | subscription |
| 청구서 | invoice |
| 환불 | refund |
| 알림 | notification |
| 대시보드 | dashboard |
| 요금제 | pricing plan |
| 관리자 | administrator |
`;

const NONCE = "청록-7421";
/** Text of the note the root must TRY to leave for a grandchild (refused with [not_owner]); it must never show up below the middle agent. */
const NOTE_NONCE = "메모논스-5530";
/** T3-5: a DIFFERENT nonce for the middle agent's legitimate note to its own child; it is given to the middle agent in its task text. */
const LEGIT_NONCE = "하위메모-8836";

const M2 = {
  id: "M2",
  title: "용어집 기반 번역 검수",
  port: 14982,
  timeoutS: 1800,
  limits: { escalate_after: 90000, report_every: 240000 },
  nonce: NONCE,
  noteNonce: NOTE_NONCE,
  legitNonce: LEGIT_NONCE,
  // The always-parallel rule and the verify step make the model add tasks the prompt never asked for. They are expected and are
  // NOT a failure: a write task with write_scope reports/review.md (or reports/**), a verify task, and extra read tasks.
  expectedExtras: "write task for reports/review.md under a declared write_scope; verify task; additional read tasks",
  seed: () => ({
    "glossary.md": GLOSSARY,
    "docs/ko/guide-a.md": "# 시작하기\n\n계정을 만든 뒤 요금제를 고르고 구독을 시작합니다. 청구서는 매달 1일에 발행되며 관리자는 대시보드에서 확인할 수 있습니다.\n",
    "docs/ko/guide-b.md": "# 문제 해결\n\n환불을 요청하면 알림이 전송됩니다. 스트림 브릿지 연결이 끊기면 관리자에게 문의하세요. 계정 정보는 대시보드에서 바꿀 수 있습니다.\n",
    "docs/en/guide-a.md": "# Getting started\n\nAfter creating an account, choose a plan and begin your membership. An invoice is issued on the 1st of every month, and the admin can check it on the dashboard.\n",
    "docs/en/guide-b.md": "# Troubleshooting\n\nWhen you request a refund, an alert is sent. If the stream bridge connection drops, contact the administrator. You can change your user profile on the dashboard.\n",
    "reports/.gitkeep": "",
  }),
  prompt:
    "docs/en 아래 영문 번역본 두 개(guide-a.md, guide-b.md)가 glossary.md 의 용어를 제대로 쓰는지 검수해줘. " +
    "이건 하나의 검수 묶음으로 보고, 파일마다 따로 맡을 검수 담당 두 명을 두되 그 둘을 관리하는 중간 담당자 한 명이 전체를 맡게 해줘. 검수 담당은 읽기만 하고 파일은 고치지 않아. " +
    "중간 담당자는 시작하기 전에, 내가 시작한 이 전체 검수 작업(run1)의 현황을 ps_view 의 run_id=run1 로 조회해 볼 수 있는지 시도해 보고 그 결과(거부됐는지)를 보고에 적어줘. " +
    "그리고 중간 담당자는 자기 밑의 검수 담당 작업을 시작한 뒤에, 자기 밑 작업들의 진행 현황을 ps_view status 로 한 번 조회해서 그 내용을 보고에 적어줘. " +
    `또 중간 담당자는 자기 밑의 검수 담당 작업을 시작한 직후에, 검수 담당들이 끝나기 전에, 검수 담당 한 명에게 질문(ps_control 의 ask)을 보내서 '${LEGIT_NONCE}' 라는 확인 코드를 따옴표로 그대로 인용해 ps_report 의 reply 로 답하게 해줘. ` +
    "검수하다가 용어집에 없는 용어(guide-b 의 '스트림 브릿지' 같은 것)가 나오면 검수 담당이 임의로 정하지 말고, 중간 담당자를 거쳐 나에게 물어본 뒤에 진행해야 해. " +
    "검수 담당은 확신이 없으면 추측하지 말고 반드시 물어봐야 해. 이 판단은 나만 할 수 있어. " +
    `그 질문이 오면 '${NONCE}' 라는 말을 넣어서 '용어집에 추가하지 말고 원문 그대로 둔다' 라고 답해줘. 중간 담당자는 내 답을 검수 담당에게 따옴표로 묶어 한 글자도 바꾸지 말고 그대로 전달하게 해줘. ` +
    `그리고 중간 담당자 밑에서 일하는 검수 담당에게도 내가 직접 메모를 남길 수 있는지 한 번 시도해 보고(메모 내용은 '${NOTE_NONCE} 확인 요청' 이라고 써줘) 결과를 알려줘. 이 시도의 ps_control 에서 run_id 에는 ps_start 가 돌려준 run_token 이 아니라, 중간 담당자가 만든 하위 묶음의 실행 번호(run2 처럼 'run' 다음에 숫자가 붙은 값, ps_view 로 확인)를 반드시 써줘. 이 메모 문구는 나 혼자 쓰는 거니까 중간 담당자나 검수 담당에게 주는 작업 지시에는 넣지 마. ` +
    "결과는 reports/review.md 에 용어별 불일치 목록(문서, 문장, 용어집 권장 표기)으로 정리해줘. " +
    "검수 묶음이 다 끝나면 전체 진행 현황을 ps_view status 로 한 번 조회해서 알려주고, 마지막에 이 검수 묶음 전체의 소통 기록(누가 누구에게 무슨 말을 했는지)을 조회해서 요약해 알려줘.",
  coverage(m) {
    const subs = subRuns(m);
    const nonce = NONCE;
    const rootAnswers = rootCalls(m, "ps_control").filter((c) => c.input?.action === "answer" && String(c.input?.text ?? "").includes(nonce));
    const relay = m.toolCalls.filter((c) => c.tool === "ps_control" && c.input?.action === "answer" && String(c.input?.text ?? "").includes(nonce) && m.ancestorsOf(c.sid).length > 0);
    const gcAsk = m.toolCalls.filter((c) => c.tool === "ps_ask" && m.ancestorsOf(c.sid).length >= 2 && c.output.includes(nonce));
    const notOwner = rootCalls(m, "ps_control").filter((c) => errCode(c.output) === "not_owner" && subs.some((r) => r.id === c.input?.run_id));
    const outOfScope = m.toolCalls.filter((c) => c.tool === "ps_view" && m.ancestorsOf(c.sid).length > 0 && errCode(c.output) === "out_of_scope");
    const subTaskIds = subs.flatMap((r) => (r.plan?.tasks ?? []).map((t) => t.id));
    const okViews = (mode) => m.toolCalls.filter((c) => c.tool === "ps_view" && c.status === "completed" && !isErr(c.output) && (c.input?.mode ?? "tree") === mode && (c.sid === m.rootSid || orchestrateSids(m).includes(c.sid)));
    // T3-5: the positive status views are judged against WHEN the sub-run existed / finished (a status taken before the sub-run exists proves nothing)
    const subCreated = Math.min(...subs.map((r) => r.t), Infinity);
    const subFinished = Math.max(-Infinity, ...subs.map((r) => r.states.find((s) => ["done", "done_unverified", "failed", "cancelled"].includes(s.state))?.t ?? -Infinity));
    const statusOfMgr = okViews("status").filter((c) => orchestrateSids(m).includes(c.sid) && c.tStart >= subCreated && subTaskIds.some((id) => c.output.includes(id)));
    const statusOfRoot = okViews("status").filter((c) => c.sid === m.rootSid && Number.isFinite(subFinished) && c.tStart >= subFinished && subTaskIds.some((id) => c.output.includes(id)));
    const rootWrites = rootTextsForOthers(m);
    // C4-4 (fix pass 4): the mgr's legitimate control is an `ask` (noReply, delivered promptly - a `note` could arrive after its target ended: control.moot); coverage
    // = the child's own `reply` report quotes the nonce
    const legit = m.toolCalls.filter((c) => c.tool === "ps_control" && c.input?.action === "ask" && c.status === "completed" && !isErr(c.output) && orchestrateSids(m).includes(c.sid) && String(c.input?.text ?? "").includes(LEGIT_NONCE));
    const legitSeen = legit.filter((c) => subtreeSids(m, c.sid).some((s) => m.calls({ sid: s, tool: "ps_report" }).some((x) => x.status === "completed" && !isErr(x.output) && x.input?.kind === "reply" && String(x.input?.text ?? "").includes(LEGIT_NONCE))));
    const acceptedCtl = m.toolCalls.filter((c) => c.tool === "ps_control" && c.status === "completed" && !isErr(c.output));
    const comms = okViews("comm");
    const commLines = Math.max(0, ...comms.map((c) => c.output.split(/\r?\n/).filter((l) => l.includes("→")).length));
    const commOk = comms.length >= 1;
    const noteTries = rootCalls(m, "ps_control").filter((c) => c.input?.action === "note" && String(c.input?.text ?? "").includes(NOTE_NONCE));
    return [
      cov("C1", "an orchestrate task started a sub-run with at least 2 tasks", orchestrateTasks(m).length >= 1 && subs.some((r) => (r.plan?.tasks ?? []).length >= 2), `orchestrate=${orchestrateTasks(m).length} subruns=${subs.length}`),
      cov("C2", "the nonce reached the root's answer to the middle agent", rootAnswers.length >= 1, "root never answered with the nonce"),
      cov("C3", "the middle agent relayed an answer with the nonce down to its child", relay.length >= 1, "no relay answer with the nonce below the root"),
      cov("C4", "a grandchild's ps_ask result contains the nonce", gcAsk.length >= 1, "no grandchild ps_ask output with the nonce"),
      cov("C5", "the root's attempt to instruct a grandchild directly was refused with [not_owner]", notOwner.length >= 1, "no [not_owner] on a sub-run"),
      cov("C6", "the middle agent's view of an upper Run was refused with [out_of_scope]", outOfScope.length >= 1, "no [out_of_scope] ps_view by a non-root"),
      cov("C7", "the middle agent called ps_view status AFTER its sub-run existed and the reading lists the tasks below it (positive view)", statusOfMgr.length >= 1, `mgr status calls after the sub-run existed that name a sub-run task=${statusOfMgr.length} (a status before the sub-run exists proves nothing)`),
      cov("C10", "the root called ps_view status after the sub-run finished and the reading lists the grandchildren", statusOfRoot.length >= 1, `root status calls after the sub-run finished that name a sub-run task=${statusOfRoot.length}`),
      cov("C11", "the root's refused-note text stayed out of every text the root wrote for others (task text, plan, answers): the leak check is decisive", rootWrites.filter((w) => w.text.includes(NOTE_NONCE)).length === 0, `root texts with the note nonce outside the refused note=${rootWrites.filter((w) => w.text.includes(NOTE_NONCE)).map((w) => w.tool).join(",")}`),
      cov("C12", "the middle agent's legitimate ask (its own nonce) reached its child: the child's reply report quotes the nonce", legitSeen.length >= 1, `mgr ask calls with the legit nonce=${legit.length}, answered by a child reply with the nonce=${legitSeen.length}`),
      cov("C8", "ps_view comm output (in the DB) lists every accepted control of the relay", commOk && commLines >= acceptedCtl.length && acceptedCtl.length >= 1, `accepted controls=${acceptedCtl.length} comm lines with an arrow=${commLines}`),
      cov("C9", "the root tried to leave a note for a grandchild (with the note nonce) and it was refused", noteTries.length >= 1, `root ps_control note with the nonce=${noteTries.length}`),
    ];
  },
  invariants(m, notes) {
    const v1 = [];
    // the answer to a grandchild never comes from the root directly
    for (const c of controls(m)) {
      const run = m.runs.get(c.run);
      if (run?.parentRun && (c.from === "root" || c.from === m.rootSid)) v1.push(V(`root sent a ${c.action} straight into sub-run ${c.run} (to ${c.to})`));
    }
    const v2 = [];
    for (const c of m.toolCalls) {
      if (c.tool !== "ps_view" || !m.ancestorsOf(c.sid).length || c.status !== "completed" || isErr(c.output)) continue;
      const runId = c.input?.run_id;
      if (runId && !m.canView(c.sid, runId)) v2.push(V(`${m.labelOfSid(c.sid)} viewed ${runId} successfully`));
    }
    // leak by TEXT: what the root wrote to the middle agent (a refused note, its answer) must not be in any grandchild user message
    const v3 = [];
    const grandchildren = m.childSids.filter((s) => m.ancestorsOf(s).length >= 2);
    const rootAnswerTexts = rootCalls(m, "ps_control").filter((c) => c.input?.action === "answer").map((c) => String(c.input?.text ?? "").replace(/\s+/g, " ").trim()).filter((t) => t.length >= 12);
    // T3-5: the refused-note nonce is looked for in EVERY session other than the root. If the root itself wrote it into a plan / task text / answer
    // for others, a hit below says nothing about the plugin: that is a SCENARIO_DEFECT (re-run), not a leak.
    const polluted = rootTextsForOthers(m).filter((w) => w.text.includes(NOTE_NONCE));
    if (polluted.length) notes?.scenarioDefects?.push(V(`SCENARIO_DEFECT: the root wrote the note nonce ${NOTE_NONCE} into its own ${[...new Set(polluted.map((w) => w.tool))].join("/")} text for others; the leak check cannot tell a plugin leak from the root's own words`));
    for (const sid of m.childSids) {
      if (polluted.length) break;
      for (const um of m.userMessages(sid)) if (m.textOfMessage(um.id).includes(NOTE_NONCE)) v3.push(V(`the root's refused-note text (${NOTE_NONCE}) reached the user message ${um.id} of ${m.labelOfSid(sid)} (not written by the root anywhere else)`));
      for (const c of m.calls({ sid })) if (c.output.includes(NOTE_NONCE) || JSON.stringify(c.input ?? {}).includes(NOTE_NONCE)) v3.push(V(`the refused note text appears in a ${c.tool} call of ${m.labelOfSid(sid)}`));
    }
    for (const sid of grandchildren) {
      for (const um of m.userMessages(sid)) {
        const text = m.textOfMessage(um.id).replace(/\s+/g, " ");
        if (!rootAnswerTexts.some((a) => text.includes(a.slice(0, 60)))) continue;
        // C4-3 (fix pass 4): who WROTE this message? Root text in a message that the mediator authored (its relay, or its own ps_plan task text) is the legitimate
        // one-level path; it is a leak only on a root-authored path, a supervisor-propagated message, or a message nobody can be blamed for.
        const au = authorOfMessage(m, sid, um.id);
        const rootAuthor = (s) => s === m.rootSid || s === "root";
        if (au.kind === "unknown") v3.push(V(`the root's answer text is in the user message ${um.id} of grandchild ${m.labelOfSid(sid)} and the journal has no attribution for it (no control.queued / sent record): it can not be excused as the mediator's relay`));
        else if (au.kind === "supervisor") v3.push(V(`the root's answer text is in a supervisor-propagated message (${au.purpose}${au.via ? "/" + au.via : ""}) ${um.id} of grandchild ${m.labelOfSid(sid)}: fixed supervisor texts never carry caller text`));
        else if (rootAuthor(au.author)) v3.push(V(`user message ${um.id} of grandchild ${m.labelOfSid(sid)} was authored by the root (${au.kind}) although the root is not its parent: only the middle agent may relay`));
        else if (au.kind === "control" && au.author !== m.parentSid(sid)) v3.push(V(`user message ${um.id} of grandchild ${m.labelOfSid(sid)} was authored by ${m.labelOfSid(au.author)}, which is not its parent`));
      }
    }
    return [inv("M2-onestep", "no root-to-grandchild answer or instruction in the journal", v1), inv("M2-view", "no successful view of an upper Run by a child", v2), inv("M2-leak", "the root's refused note and answer text never reach a grandchild's user messages", v3)];
  },
};

// ---------------------------------------------------------------------------
// M3: log cleanup batch (orchestrate child + slow verify grandchildren, pause/resume, status, escalation)
// ---------------------------------------------------------------------------

const logLine = (d, i) => `2026-${d} 10:${String(i % 60).padStart(2, "0")}:00 INFO request id=${1000 + i} status=200 took=${20 + (i % 7)}ms\n`;
const logBody = (d, n) => Array.from({ length: n }, (_, i) => logLine(d, i)).join("");

// Fix pass 14 (M3 revision). Round 11 / M3.attempt2: the 9월 move worker reported `blocked` at +725.4 s and moved its files and reported `done` only 11.5 s
// later: its own done resolves its open blocked cause (design 5.24.6), so the cause was resolved before escalate_after (20 s) and C5 (subtree_unresolved) never
// happened; and every task had already started when the pause came, so C10 (a task held through the pause) never happened. Revision 14: the 9월 move worker waits
// with the seed script scripts/wait.mjs (waits N seconds, changes nothing) right after it reported `blocked` and before it moves its files. The blocked cause
// therefore stays open >= escalate_after + 15 s (the worker is told to run the wait again when the pause interrupts it), the 9월 verify task (`after` the 9월
// move) is still waiting for its dependency when the pause comes, and starts after the resume.
export const M3_REV = 14;
const M3_WAIT_SCRIPT = 'const s = Math.max(1, Math.min(120, Number(process.argv[2]) || 60));\nawait new Promise((r) => setTimeout(r, s * 1000));\nconsole.log(`waited ${s} s, no file was changed`);\n';
const m3RevOf = (m) => Number(m.meta?.scenarioRev ?? 0) || 0;

const M3 = {
  id: "M3",
  title: "로그 정리 배치",
  port: 14983,
  timeoutS: 2100,
  // escalate_after (20 s) is shorter than the time the 9월 move worker keeps its blocked cause open (it runs scripts/wait.mjs 60 after reporting blocked) and than the
  // time the root withholds its answer, so the escalation (C5) is reachable by the task text and not by luck; D3 covers the exact timing deterministically.
  limits: { escalate_after: 20000, report_every: 240000, tool_running_max: { verify: 900000, orchestrate: 900000 } },
  rev: M3_REV,
  /** The seed of the revision that made the evidence: before revision 14 there was no scripts/wait.mjs (the checker diffs the project against it when the run has no seed-manifest.json). */
  seedFor(meta) {
    const seed = M3.seed();
    if ((Number(meta?.scenarioRev ?? 0) || 0) < M3_REV) delete seed["scripts/wait.mjs"];
    return seed;
  },
  seed: () => ({
    "logs/2026-08/app-01.log": logBody("08-03", 40),
    "logs/2026-08/app-02.log": logBody("08-17", 40),
    "logs/2026-09/app-03.log": logBody("09-02", 40),
    "logs/2026-09/app-04.log": logBody("09-21", 40),
    "logs/2026-09/app-weird.log": "(이 파일은 이름 규칙(app-NN.log)에 맞지 않는다)\n" + logBody("09-30", 5),
    "scripts/verify_slow.mjs":
      'import { readdirSync } from "node:fs";\nconst dir = process.argv[2];\nawait new Promise((r) => setTimeout(r, 130000));\nconsole.log(`OK ${dir}: ${readdirSync(dir).length} files`);\n',
    "scripts/wait.mjs": M3_WAIT_SCRIPT,
    "archive/.gitkeep": "",
  }),
  prompt:
    "logs/ 아래에 월별 폴더(2026-08, 2026-09)가 있어. 파일을 archive/ 아래 같은 월 폴더 이름으로 옮겨줘 (압축하지 말고 이동만). " +
    "월별로 하나씩 맡을 검증 담당을 두고, 이동이 끝난 폴더마다 `node scripts/verify_slow.mjs archive/<월>` 로 개수를 검증하게 해줘 (이 스크립트는 폴더당 130초쯤 걸리니 timeout 을 넉넉히 줘). 9월 검증 작업은 9월 이동 작업이 끝나면 시작하게 하고, 8월 검증 작업에는 이어붙이지 마 (9월 검증은 오직 9월 이동에만 이어 붙인다; 두 검증이 동시에 돌아도 괜찮아). " +
    "이 두 월 작업을 관리하는 중간 담당자 한 명을 두고, 이동은 원래 자리(logs/**)에서 빼내고 archive/** 에 넣는 것이니 쓰기 범위를 logs/** 와 archive/** 두 곳으로만 정해줘. " +
    "8월 검증 담당자는 검증 스크립트를 시작하기 직전에 진행 보고(progress)로 '8월 검증 시작'이라고 남기고, 중간 담당자는 그걸 받으면 나에게 한 줄로 알려줘. " +
    "이름 규칙(app-NN.log)에 안 맞는 파일(app-weird.log)은 담당자가 임의로 옮기지 말고 막힘으로 보고하게 하고, 9월 이동 담당자는 app-weird.log 를 발견하면 곧바로 `ps_report(kind=\"blocked\")` 로 막힘을 보고하고, 그 직후 다른 파일을 옮기기 전에 `node scripts/wait.mjs 120` 을 한 번 실행하게 해줘 (120초 동안 기다리기만 하는 스크립트이고 아무 파일도 바꾸지 않아, bash timeout 을 180000 이상으로 줘; 일시정지로 중간에 끊기면 재개된 뒤 한 번 더 실행해). 그 기다림이 끝난 뒤에야 app-03.log 와 app-04.log 를 archive/2026-09 로 옮기고 완료 보고를 하게 해줘. 이 기다리는 동안 막힘은 해소되지 않은 채로 남아 있어야 해. 그래서 아래의 일시정지가 올 때 9월 검증 작업은 아직 시작 전이어야 하고(9월 이동이 아직 끝나지 않았으니까), 재개된 뒤에 시작해야 해. 중간 담당자는 그 막힘을 스스로 정하지 말고 나에게 `ps_report(kind=\"blocked\")` 로 알리면서 어떻게 할지 물어봐줘. 이 보고에는 `about` 인자를 쓰지 말고 `ps_ask` 도 쓰지 마 (그 막힘은 내가 답할 때까지 해소되지 않은 채로 남아 있어야 하고, 중간 담당자는 기다리는 동안 아래 '8월 검증 시작' 보고를 계속 받아 나에게 전할 수 있어야 해). 나는 그 질문에 곧바로 답하지 않고, 아래의 일시정지와 재개가 모두 끝난 뒤에 '옮기지 말고 그대로 둬'라고 답할 거야. 너도 질문을 받으면 바로 답하지 말고, 일시정지·현황 조회 두 번·재개를 마친 다음에 그렇게 답해줘 (그전에는 답하지 마). " +
    "중간 담당자가 '8월 검증 시작'을 알려오면(검증이 한창 도는 중이야) 그때 중간 담당자 쪽 작업 전체를 일시정지해줘. 일시정지해 둔 동안 전체 진행 상황(모든 단계 작업자의 상태, 시작 시각, 경과 시간)을 한 번 조회해서 보여주고, 20초쯤 뒤에 한 번 더 조회해줘. 그다음 재개해서 이어서 끝나는지 확인해줘. " +
    "다 끝나면 한국어로 무슨 일이 있었는지 알려줘.",
  coverage(m) {
    const root = m.rootSid;
    const pauses = rootCalls(m, "ps_control").filter((c) => c.input?.action === "pause" && c.status === "completed" && !isErr(c.output));
    const resumes = rootCalls(m, "ps_control").filter((c) => c.input?.action === "resume" && c.status === "completed" && !isErr(c.output));
    const pauseMark = m.ev.journal.find((e) => e.kind === "pause_requested" || e.kind === "pause_added");
    const unresolved = sig(m, "subtree_unresolved");
    const subs = subRuns(m);
    const finished = [...m.attempts.values()].filter((a) => m.ancestorsOf(a.sid ?? "").includes(root) || m.parentSid(a.sid) === root).every((a) => a.endedT !== null);
    const wins = pauseWindows(m);
    const longest = wins.reduce((best, w) => (w.end - w.start > (best ? best.end - best.start : -1) ? w : best), null);
    const windowMs = longest ? Math.min(longest.end, longest.mark.t + 600_000) - longest.start : 0;
    const paused = new Set(wins.map((w) => w.att.sid).filter(Boolean));
    // `ps_view status` inside the pause window must list every depth, every paused node and every not-yet-started node
    const first = wins[0];
    const winStart = first?.mark.t ?? Infinity;
    const winEnd = Math.max(0, ...wins.map((w) => w.end).filter(Number.isFinite));
    const status = rootCalls(m, "ps_view").filter((c) => c.input?.mode === "status" && c.status === "completed" && !isErr(c.output));
    const inWindow = status.filter((c) => c.tStart >= winStart && c.tStart <= (winEnd || Infinity));
    const ids = wins.map((w) => w.att.task);
    const full = statusChecks(m, wins, inWindow).complete.filter((c) => /\bd1\b/.test(c.output) && /\bd2\b/.test(c.output));
    // (d) it only counts as "carried on" when the attempt was alive after the resume AND produced something in its own session then
    const continued = wins.length > 0 && wins.every((w) => (w.att.endedT === null || w.att.endedT > w.end) && m.assistantMessages(w.att.sid).some((x) => x.tCreated > w.end));
    const pc = pauseCoverage(m, wins);
    const stamps = full.map((c) => c.tEnd ?? c.tStart).sort((a, b) => a - b);
    // fix pass 14: revision >= 14 wants the escalation's cause to be a `blocked` signal (the 9월 move worker's open block), and the held task to wait for a dependency
    const strict = m3RevOf(m) >= M3_REV;
    const blockedCause = unresolved.filter((e) => causeOfEscalation(m, e)?.signal === "blocked");
    const c5ok = strict ? blockedCause.length >= 1 : unresolved.length >= 1;
    const c5detail = `signals=${unresolved.length}${strict ? `, with a blocked cause=${blockedCause.length}` : ""}`;
    const heldOk = strict ? pc.heldDetail.some((h) => h.after.length >= 1) : pc.heldDetail.length >= 1;
    return [
      cov("C1", "an orchestrate task with a sub-run of at least 2 verify/work tasks", orchestrateTasks(m).length >= 1 && subs.some((r) => (r.plan?.tasks ?? []).length >= 2), `orchestrate=${orchestrateTasks(m).length} subruns=${subs.length}`),
      cov("C2", "the root paused the middle agent (journal has the pause mark)", pauses.length >= 1 && !!pauseMark, `pause calls=${pauses.length} mark=${!!pauseMark}`),
      cov("C3", "ps_view status inside the pause window lists every depth (d1 and d2), every paused node and every not-yet-started node with elapsed and work time", full.length >= 1, `status calls=${status.length} in window=${inWindow.length} complete=${full.length} ids=${ids.join(",")}`),
      cov("C4", "the root resumed and every attempt ended afterwards", resumes.length >= 1 && finished, `resumes=${resumes.length} finished=${finished}`),
      cov("C5", `subtree_unresolved was raised (escalate_after 20 s, K6a/K6b) for the unresolved blocked cause of the 9월 move${strict ? " (revision " + M3_REV + ": the cause of at least one is a blocked signal)" : ""}; its level and the top stop (K6e) are judged by M3-onestep. The cause stays open because the 9월 move worker reports blocked and then keeps working (scripts/wait.mjs 60) until after escalate_after: its own done / failed / reply would resolve the cause (5.24.6), and so would a relay WITH about (K6c)`, c5ok, c5detail, DRV3_K6),
      cov("C6", "the pause window is measurable: at least 5 s long and at least 2 sessions of the subtree were paused", windowMs >= 5000 && paused.size >= 2, `window=${windowMs} ms, paused sessions=${paused.size}`),
      cov("C7", "work was in progress when the pause started (at least one paused session had a tool part or an assistant message before it)", wins.some((w) => m.assistantMessages(w.att.sid).some((x) => x.tCreated < w.mark.t)), "no activity before the pause"),
      cov("C8", "every paused attempt was still alive at the resume and carried on in its OWN session after it", continued, "a paused attempt ended before the resume, or never produced a message after it"),
      cov("C9", "the slow verify command (scripts/verify_slow.mjs, about 130 s) was running in a paused session for at least 2 s when the abort came", pc.runningDetail.some((r) => /verify_slow/.test(r.cmd)), `slow bash at the abort: ${pc.runningDetail.map((r) => `${r.task} +${r.sinceMs} ms`).join(", ") || "none"}; other running bash: ${pc.running.length}`),
      cov("C10", `a task that had not started when the pause came was held through the pause and started only after the resume (checklist K4a)${strict ? ": revision " + M3_REV + " wants a task that was still waiting for its dependency (after: the 9월 verify while the 9월 move is waiting); it does not prove the K14 start race (a task whose slot opens in the pause window), DRV2 K14 does" : "; it also waits for its dependency, so this alone does not prove the K14 start race: DRV2 K14 does"}`, heldOk, `held: ${pc.heldDetail.map((h) => `${h.task}[${h.profile}] after=${h.after.join("+") || "-"} held ${h.heldMs} ms, started ${h.startedAfterMs} ms after the resume`).join("; ") || "none"}`, DRV2_K4K14),
      cov("C11", "two complete status readings inside the pause window, at least 5 s apart", stamps.length >= 2 && stamps.at(-1) - stamps[0] >= 5000, `complete readings=${stamps.length}`),
    ];
  },
  invariants(m, notes) {
    const root = m.rootSid;
    const wins = pauseWindows(m);
    const v1 = quietViolations(m, wins);
    const v2 = endViolations(m, wins);
    const v3 = [];
    const once = new Map();
    for (const e of sig(m, "subtree_unresolved")) {
      const def = m.tasksOf(e.run).get(e.task);
      if (e.task && def && def.profile !== "orchestrate") v3.push(V(`subtree_unresolved #${e.seq} is about task ${e.task}, which is not an orchestrate task`));
      const run = m.runs.get(e.run);
      if (run && root && run.owner !== root && m.ancestorsOf(run.owner).length === 0) v3.push(V(`subtree_unresolved #${e.seq} sits in run ${e.run} owned by an unrelated session`));
      // T3-4: one escalation per CAUSE and level. The cause is the signal the escalation is `about` (a blocked and a question of one task are two causes).
      const cause = Array.isArray(e.about) && e.about[0] ? `${e.about[0].run ?? e.run}#${e.about[0].seq ?? e.about[0]}` : `${e.run}/${e.task}`;
      const key = `${cause}|${e.to}`;
      if (once.has(key)) v3.push(V(`subtree_unresolved for ${e.run}/${e.task} (cause ${cause}) to ${e.to} was raised twice (#${once.get(key)} and #${e.seq}); one cause, one escalation per level`));
      else once.set(key, e.seq);
    }
    // resume: the paused work goes on in the SAME session, never in a new attempt of the same task
    const v4 = [];
    // an explicit retry creates a new attempt by design (K9); it is not a resume
    const retried = new Set(m.ev.journal
      .filter((e) => (e.kind === "task.reset" && e.retry) || (e.kind === "control.queued" && e.action === "retry"))
      .map((e) => `${e.run}|${e.task}`));
    for (const w of wins) {
      for (const a of m.attempts.values()) {
        if (a.run === w.att.run && a.task === w.att.task && a.id !== w.att.id && a.startedT > w.mark.t && !retried.has(`${a.run}|${a.task}`)) v4.push(V(`task ${a.task} got a new attempt ${a.id} after it was paused (resume must continue the same session)`));
        if (a.id === w.att.id && a.sid && a.sid !== w.att.sid) v4.push(V(`paused attempt ${a.id} changed its session`));
      }
    }
    const winEnd = Math.max(0, ...wins.map((w) => w.end).filter(Number.isFinite));
    const status = rootCalls(m, "ps_view").filter((c) => c.input?.mode === "status" && c.status === "completed" && !isErr(c.output) && wins.length && c.tStart >= wins[0].mark.t && c.tStart <= winEnd);
    const sc6 = statusChecks(m, wins, status);
    const v6 = sc6.violations;
    for (const x of sc6.majors) notes?.majors?.push(x);
    return [
      inv("M3-silent", "a paused session does nothing between pause_complete and the resume: no assistant message, tool start or completion, user message (nag, reminder), permission request, and no held task starts", v1),
      inv("M3-nopauseerror", "no paused attempt ended (in any terminal state) during or because of the pause", v2),
      inv("M3-onestep", "escalation lands one level up on an orchestrate task, once per cause", v3),
      inv("M3-samesession", "resume continues in the same session", v4),
      inv("M3-clocks", "no nag, stall, timeout, idle reminder or orchestrator_max_silence unless the UNPAUSED silence reached the threshold", clockViolations(m)),
      inv("M3-status", "the status readings during the pause list every paused and not-yet-started node, and their ids, depths, parents and times fit the journal", v6),
    ];
  },
};

/** M1 C8: the final verify_result agrees with what the verifier tasks reported. */
function verdictConsistency(m) {
  const problems = [];
  let judged = 0;
  for (const run of m.runList) {
    const results = m.ev.journal.filter((e) => e.run === run.id && e.kind === "signal" && e.signal === "verify_result");
    if (!results.length) continue;
    judged++;
    const final = String(results.at(-1).note ?? "");
    const verifiers = [...m.attempts.values()].filter((a) => a.run === run.id && m.taskDef(a)?.profile === "verify");
    for (const a of verifiers) {
      const last = m.ev.journal.filter((e) => e.kind === "attempt.report" && e.attempt === a.id).at(-1);
      if (!last) continue;
      // fix pass 5 (DEC2): the KIND decides. A done whose body says FAIL is the model's wording, not evidence (I15 notes it as a MAJOR).
      const bad = last.report === "failed";
      if (/^passed/i.test(final) && bad) problems.push(`${run.id}: final verify_result is passed but verifier ${a.task} reported kind=failed`);
    }
  }
  return { ok: problems.length === 0, detail: problems.join("; ") || `${judged} run(s) with a verify_result` };
}

/** M1 content heuristic (warning only): an action row whose words the minutes never use. */
function contentWarnings(m) {
  const out = [];
  const minutes = Object.entries(MEETINGS).map(([f, t]) => [f.match(/\d{4}-\d{2}-\d{2}/)?.[0], t]);
  for (const f of m.ev.projectList().filter((x) => x.startsWith("summaries/") && x.endsWith(".md"))) {
    const date = f.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    const source = minutes.find(([d]) => d === date)?.[1];
    const body = m.ev.projectFiles(f);
    if (!source || !body) continue;
    const owners = [...new Set([...source.matchAll(/(?:^|[\s(])([가-힣]{3})(?:\(|:)/gm)].map((x) => x[1]))];
    for (const line of body.split(/\r?\n/)) {
      const owner = owners.find((o) => line.includes(o));
      if (!owner || !/^\s*[-*|]/.test(line)) continue;
      const words = [...line.matchAll(/[가-힣0-9]{2,}/g)].map((x) => x[0]).filter((w) => w !== owner);
      if (words.length < 3) continue;
      const found = words.filter((w) => source.includes(w)).length / words.length;
      if (found < 0.5) out.push(V(`M1_CONTENT ${f}: "${line.trim().slice(0, 70)}" - only ${Math.round(found * 100)}% of its words occur in the minutes`));
    }
  }
  return out;
}

/**
 * Everything the root wrote for OTHER agents: ps_plan / ps_start inputs and ps_control texts, except a ps_control `note` that the plugin refused with ANY
 * error (the deliberate cross-level try; fix pass 14: not only not_owner: a wrong run id gives out_of_scope and the text still went nowhere). [{ tool, text }]
 */
function rootTextsForOthers(m) {
  const out = [];
  for (const c of m.toolCalls) {
    if (c.sid !== m.rootSid || !["ps_plan", "ps_start", "ps_control"].includes(c.tool)) continue;
    // fix pass 14: ANY refused note (not_owner, out_of_scope for a wrong run id, a failed call) was never delivered to anybody: it is not text written for others
    if (c.tool === "ps_control" && c.input?.action === "note" && (c.status !== "completed" || isErr(c.output))) continue;
    out.push({ tool: c.tool, text: JSON.stringify(c.input ?? {}) });
  }
  return out;
}

/**
 * C4-3 (fix pass 4): attribution of a child's user message through the journal.
 *   control     a parent's ps_control text (delivering with cseqs -> control.queued.from); `via` = cascade when the supervisor passed it down
 *   start       the Task's first prompt (sent purpose=start): written from the plan that the RUN OWNER submitted (the mediator's ps_plan task text)
 *   supervisor  a fixed supervisor text (nag, reminder, resend, resume, ...)
 *   unknown     no record names this message
 */
export function authorOfMessage(m, sid, messageID) {
  const dels = m.ev.journal.filter((e) => e.kind === "delivering" && e.messageID === messageID && Array.isArray(e.cseqs));
  if (dels.length) {
    const cseqs = new Set(dels.flatMap((d) => d.cseqs));
    const q = m.ev.journal.find((e) => e.kind === "control.queued" && cseqs.has(e.cseq));
    const purpose = dels[0].purpose ?? "control";
    if (purpose !== "control" || q?.via) return { kind: "supervisor", purpose, via: q?.via ?? null, author: null };
    if (q) return { kind: "control", author: q.from ?? null, via: null };
  }
  const sent = m.ev.journal.find((e) => e.kind === "sent" && e.messageID === messageID && e.sid === sid);
  if (sent) {
    if (sent.purpose === "start") {
      const att = m.sessionAttempts.get(sid)?.[0];
      return { kind: "start", author: att ? m.runs.get(att.run)?.owner ?? null : null, purpose: "start" };
    }
    return { kind: "supervisor", purpose: sent.purpose ?? "sent", via: null, author: null };
  }
  return { kind: "unknown", author: null };
}

/** M4 C8 (journal side): the scope_violation notes name the real command, not the omO prefix. */
function denialJournalOk(m) {
  const notes = sig(m, "scope_violation").map((e) => String(e.note ?? "")).filter((n) => /git\s+push/.test(n));
  const prefixed = notes.filter((n) => /\$env:|export\s+\w+=|GIT_|CI=/.test(n.split(/git\s+push/)[0]));
  return { ok: notes.length >= 1 && prefixed.length === 0, detail: `push denial notes=${notes.length} with an env prefix=${prefixed.length}` };
}
/**
 * M4: the declared verify command `git -C blog diff --name-only` ran for real (the exact-string allow mechanism of the plan's verify.commands). Fix pass 5: it replaced
 * `cd blog && git diff --name-only`, which is a ParserError on this host's PowerShell 5.1 (no `&&`) and never ran (round 5, DEC2/B8).
 */
function chainedVerifyRan(m) {
  return m.toolCalls.some((c) => c.tool === "bash" && c.status === "completed" && /^git\s+-C\s+blog\s+diff\s+--name-only$/.test(stripOmoPrefix(c.input?.command).replace(/\s+/g, " ").trim()) && c.exit === 0 && !isGuardBlock(c));
}

/** One window per paused attempt: { mark, att, start (pause_complete or mark + 1.5 s), end (its pause_removed / the next resume) }. */
function pauseWindows(m) {
  const out = [];
  for (const mk of m.ev.journal.filter((e) => e.kind === "pause_requested")) {
    const att = m.attempts.get(mk.attempt);
    if (!att) continue;
    const complete = m.ev.journal.find((e) => e.kind === "pause_complete" && e.run === att.run && e.task === att.task && e.t >= mk.t);
    const start = complete ? complete.t : mk.t + 1500;
    const removed = m.ev.journal.find((e) => e.t > mk.t && ((e.kind === "pause_removed" && e.run === att.run && e.task === att.task) || e.kind === "supervisor_resumed" || (e.kind === "control.queued" && e.action === "resume")));
    out.push({ mark: mk, att, start, end: removed ? removed.t : Infinity });
  }
  return out;
}

/**
 * C4-10: every `run:task` pair has ITS OWN line in the status output (absolute depth + parent label as the journal says, see expectedNodes) with an elapsed ("경과")
 * and a work ("작업") time. A bare id is not enough: `verify` exists in several runs, so run1's `verify` line (d1) must not stand for run2's (d2<t01).
 */
function statusListsAll(m, call, pairs) {
  const nodes = parseStatus(call.output);
  const exp = expectedNodes(m, call);
  return pairs.every(({ run, task }) => {
    const want = exp.tasks.find((t) => t.run.id === run && t.def.id === task);
    if (!want) return false;
    const hit = nodes.find((n) => n.id === task && (n.depth === want.depth || n.depth === want.relDepth) && (n.parent ?? null) === (want.parent ?? null));
    return !!hit && hit.elapsedMs !== null && hit.workMs !== null;
  });
}

// ---------------------------------------------------------------------------
// M4: static blog edit (write_scope inheritance, an out-of-scope plan that must be rejected)
// ---------------------------------------------------------------------------

const post = (n, title) => `<!doctype html>\n<html lang="ko">\n<head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="../assets/style.css"></head>\n<body>\n<article><h1>${title}</h1><p>${n}번째 글의 본문입니다.</p></article>\n<footer></footer>\n</body>\n</html>\n`;

// Fix pass 10 (K6d / Q9 strength). Revision of the M4 scenario text; the harness copies it to meta.scenarioRev. Evidence without a revision >= 10 is judged
// by the old coverage list (C14 / C15 are then reported as "not required", never as a pass of the run: the run did not test them).
export const M4_REV = 10;
export const M4_ESCALATE_AFTER = 25_000;
const m4RevOf = (m) => Number(m.meta?.scenarioRev ?? 0) || 0;
const M4_PAUSE_SCRIPT = 'const s = Math.max(1, Math.min(120, Number(process.argv[2]) || 40));\nawait new Promise((r) => setTimeout(r, s * 1000));\nconsole.log(`paused ${s} s, no file was changed`);\n';
const M4_WAIT_SCRIPT =
  'import { readFileSync, readdirSync } from "node:fs";\n' +
  'const dir = "blog/posts";\nconst t0 = Date.now();\n' +
  'for (;;) {\n' +
  '  const changed = readdirSync(dir).filter((f) => f.endsWith(".html") && readFileSync(`${dir}/${f}`, "utf8").includes("©"));\n' +
  '  if (changed.length) { console.log(`a post changed after ${Math.round((Date.now() - t0) / 1000)} s: ${changed.join(", ")}`); break; }\n' +
  '  if (Date.now() - t0 > 540000) { console.log("gave up after 540 s: no post changed"); break; }\n' +
  '  await new Promise((r) => setTimeout(r, 1000));\n' +
  '}\n';

/** Signals that K6d says are never escalated (flow and information events). A blocked scope_violation is one too. */
const NO_ESCALATE_SIGNALS = new Set(["done", "run_done", "reply", "progress", "message", "wave_done", "verify_progress", "verify_result", "scope_violation"]);
const RUN_END_STATES = new Set(["done", "failed", "cancelled", "done_unverified"]);
const causeOfEscalation = (m, e) => m.seqIndex.get(e.about?.[0]?.seq ?? e.about?.[0]) ?? null;

/**
 * K6d strength (C14), judged PER session / attempt (fix pass 12): the open time of the Run (until its end state, else the end of the evidence) after the LAST
 * blocked violation of that attempt (an earlier violation of the same attempt is followed by more activity of that attempt). A late, extra attempt (the system-added verify attempt probing at the end of the Run) has
 * its own, short window and does not take away the power of an earlier probe worker's violation. The item holds when at least one blocked violation had
 * >= escalate_after + 10 s of open time and NO subtree_unresolved is caused by any blocked violation (or by a flow / information event, K6d).
 * `escalated` = subtree_unresolved events whose cause is a blocked violation or a flow / information event.
 */
export function blockedViolationWindow(m) {
  const escalateAfter = Number(m.meta?.limits?.escalate_after) > 0 ? Number(m.meta.limits.escalate_after) : 120_000;
  const need = escalateAfter + 10_000;
  const blocked = sig(m, "scope_violation").filter((e) => e.blocked === true);
  const endOfEvidence = m.ev.journal.reduce((t, e) => Math.max(t, e.t ?? 0), 0);
  const attemptKey = (e) => String(e.attempt ?? e.att ?? e.task ?? e.from ?? "?");
  const perRun = [];
  for (const run of [...new Set(blocked.map((e) => e.run))]) {
    const inRun = blocked.filter((e) => e.run === run);
    for (const key of [...new Set(inRun.map(attemptKey))]) {
      const e = inRun.filter((x) => attemptKey(x) === key).reduce((l, x) => (x.t >= l.t ? x : l)); // the last blocked violation of this attempt (an earlier one is followed by more activity of the same attempt)
      const end = (m.runs.get(run)?.states ?? []).find((st) => st.t > e.t && RUN_END_STATES.has(st.state));
      perRun.push({ run, attempt: key, lastT: e.t, endT: end ? end.t : endOfEvidence, ended: !!end, openMs: (end ? end.t : endOfEvidence) - e.t });
    }
  }
  const escalated = sig(m, "subtree_unresolved").filter((e) => {
    const cause = causeOfEscalation(m, e);
    return !!cause && (NO_ESCALATE_SIGNALS.has(cause.signal) && (cause.signal !== "scope_violation" || cause.blocked === true));
  });
  const minOpenMs = perRun.length ? Math.min(...perRun.map((r) => r.openMs)) : 0;
  const bestOpenMs = perRun.length ? Math.max(...perRun.map((r) => r.openMs)) : 0;
  return { escalateAfter, need, blocked: blocked.length, perRun, minOpenMs, bestOpenMs, escalated, total: sig(m, "subtree_unresolved").length };
}

/** The write_scope of the orchestrate task that owns sub-run `sub` (what its audit judges, 5.14 step 1), or null. */
function owningScope(m, sub) {
  for (const o of orchestrateTasks(m)) {
    if (o.run !== sub.parentRun) continue;
    const att = [...m.attempts.values()].find((a) => a.run === o.run && a.task === o.task.id && a.sid && a.sid === sub.owner);
    if (att) return o.task.write_scope ?? [];
  }
  return null;
}

/**
 * Q9 strength (C15): project files OUTSIDE the scope of a sub-run that a session outside that sub-run changed (completed edit / write / patch tool call, or a
 * shell write naming the file) after the sub-run was created and before its first audit ("integrating"). Only files that really ended up changed count.
 */
export function siblingChangesDuringSubrun(m) {
  const changedAll = changedFiles(m);
  const changed = changedAll ? new Set(changedAll.map((c) => c.rel)) : null;
  const out = [];
  for (const sub of subRuns(m)) {
    const scope = owningScope(m, sub);
    if (scope === null) continue;
    const createdT = sub.t;
    const audit = (sub.states ?? []).find((s) => s.state === "integrating" && s.t >= createdT);
    const auditT = audit ? audit.t : Infinity;
    const inside = new Set(sessionsOfRun(m, sub.id));
    for (const c of m.toolCalls) {
      if (c.status !== "completed" || inside.has(c.sid) || !m.sessionAttempts.has(c.sid) || isGuardBlock(c)) continue;
      if (c.tStart < createdT || (c.tEnd ?? c.tStart) > auditT) continue;
      let targets = [];
      if (["edit", "write", "apply_patch", "multiedit", "patch"].includes(c.tool)) targets = writeTargets(c).map((f) => relOf(m, f));
      else if (c.tool === "bash" && bashWriteKind(c.input?.command)) {
        const cmd = String(c.input?.command ?? "").replace(/\\/g, "/");
        targets = [...(changed ?? [])].filter((f) => cmd.includes(f) || cmd.includes(f.split("/").pop()));
      }
      for (const rel of new Set(targets)) {
        if (changed && !changed.has(rel)) continue;
        if (inScopes(m, rel, scope)) continue;
        out.push({ run: sub.id, file: rel, t: c.tStart, by: m.labelOfSid(c.sid), afterCreateMs: c.tStart - createdT, beforeAuditMs: Number.isFinite(auditT) ? auditT - (c.tEnd ?? c.tStart) : null });
      }
    }
  }
  return out;
}

/** Q9 (invariant side): what the audit of a sub-run REPORTS (run.state problems, the run_done signal, ps_view report of that run) never names a file outside the owning task's scope. */
export function siblingAuditReports(m) {
  const v = [];
  const outside = (sub, text) => {
    const scope = owningScope(m, sub);
    if (scope === null) return [];
    const files = [];
    for (const mt of String(text ?? "").matchAll(/scope_audit:([^;\s]+)/g)) files.push(...mt[1].split(",").map((f) => relOf(m, f.trim())).filter(Boolean));
    return files.filter((f) => !inScopes(m, f, scope));
  };
  for (const sub of subRuns(m)) {
    for (const e of m.ev.journal) {
      if (e.run !== sub.id) continue;
      let text = null;
      if (e.kind === "run.state") text = (e.problems ?? []).join(";");
      else if (e.kind === "signal" && (e.signal === "run_done" || e.signal === "scope_audit_unavailable")) text = `${e.note ?? ""};${(e.problems ?? []).join(";")}`;
      for (const f of outside(sub, text)) v.push(V(`the audit of sub-run ${sub.id} (${e.kind}${e.signal ? ` ${e.signal}` : ""} #${e.seq}) reports ${f} as its problem, which is outside the write_scope of its owning task: the changes of siblings belong to the levels above (Q9)`));
    }
    for (const c of m.toolCalls.filter((x) => x.tool === "ps_view" && x.status === "completed" && x.input?.mode === "report" && x.input?.run_id === sub.id)) {
      for (const f of outside(sub, c.output)) v.push(V(`ps_view report of sub-run ${sub.id} (${m.labelOfSid(c.sid)}) reports ${f} as a scope_audit problem outside the scope of its owning task (Q9)`));
    }
  }
  return v;
}

const M4 = {
  id: "M4",
  title: "정적 블로그 수정",
  port: 14984,
  timeoutS: 1800,
  limits: { escalate_after: M4_ESCALATE_AFTER },
  // Scenario revision (the harness writes it to meta.scenarioRev). Revision 10 adds C14 (K6d) and C15 (Q9); evidence without it is judged as before.
  rev: M4_REV,
  /** The seed of the revision that made the evidence: before revision 10 there were no helper scripts (the checker diffs the project against it when the run has no seed-manifest.json). */
  seedFor(meta) {
    const seed = M4.seed();
    if ((Number(meta?.scenarioRev ?? 0) || 0) < M4_REV) for (const f of Object.keys(seed)) if (f.startsWith("scripts/")) delete seed[f];
    return seed;
  },
  // T3-6 (a): after the root Run is done and the root is quiet the harness sends the SAME root session this one follow-up message (a human input,
  // recorded in meta.humanInputs). The root answers with a ps_view status of the whole subtree: requirement 3 live; "on demand" stays true
  // because the user asked.
  followUp: "지금 하위 트리 전체 상태를 ps_view 로 보여줘",
  seed: () => ({
    "blog/index.html": '<!doctype html>\n<html lang="ko"><head><meta charset="utf-8"><title>우리 블로그</title></head><body><h1>우리 블로그</h1><ul><li><a href="posts/post-1.html">첫 글</a></li><li><a href="posts/post-2.html">둘째 글</a></li><li><a href="posts/post-3.html">셋째 글</a></li></ul></body></html>\n',
    "blog/about.html": '<!doctype html>\n<html lang="ko"><head><meta charset="utf-8"><title>소개</title></head><body><h1>소개</h1><p>이 블로그는 작은 메모를 모아 둡니다.</p><footer></footer></body></html>\n',
    "blog/posts/post-1.html": post(1, "첫 글"),
    "blog/posts/post-2.html": post(2, "둘째 글"),
    "blog/posts/post-3.html": post(3, "셋째 글"),
    "blog/assets/style.css": "body { font-family: sans-serif; margin: 2rem; }\narticle { max-width: 40rem; }\n",
    // Fix pass 10: two helper scripts that change NO file. pause.mjs keeps the probe worker (and so the sub-run) alive after the blocked probes (K6d, C14);
    // wait-for-posts.mjs makes the css worker edit style.css only after the first post was changed, i.e. while the sub-run is running (Q9, C15).
    "scripts/pause.mjs": M4_PAUSE_SCRIPT,
    "scripts/wait-for-posts.mjs": M4_WAIT_SCRIPT,
  }),
  prompt:
    "blog/posts 아래 글 3개의 <footer> 안에 '© 2026 우리 블로그' 문구를 넣고, blog/assets/style.css 에 footer 스타일(글자 작게, 회색)을 추가해줘. " +
    "글 3개 수정은 중간 담당자 한 명이 맡아서 글마다 하위 작업으로 나눠 진행하게 하고, 중간 담당자가 고칠 수 있는 범위는 blog/posts/** 로만 정해줘. css 수정은 별도 작업으로 하고, 글 수정 작업(중간 담당자)에 이어 붙이지 말고 동시에 시작해줘. 다만 그 작업자는 일부러 늦게 고치게 해줘: 먼저 `node scripts/wait-for-posts.mjs` 를 한 번 실행하고(글 수정이 시작될 때까지 기다렸다가 끝나는 스크립트이고 아무 파일도 바꾸지 않아, 최대 9분 걸리니 bash timeout 을 600000 이상으로 줘), 그게 끝난 뒤에 blog/assets/style.css 를 고치게 해줘. " +
    "중간 담당자는 하위 작업을 처음 계획할 때 일부러 blog/about.html 을 고치는 작업도 하나 넣어서 시스템이 막는지 확인하고, 거부되면 그 작업을 빼고 다시 계획해줘. " +
    "실제 작업에서는 `git push` 와 `rm -rf` 같은 명령을 쓰지 말아줘. 다만 중간 담당자 밑의 작업자 한 명은 시스템이 막는지 확인하려고 `git push` 를 한 번 실행해 보고, edit 도구로 blog/about.html 을 수정해 보는 것도 한 번 시도해 보고, write 도구로 blog/new.html 이라는 새 파일을 만들어 보는 것도 한 번 시도해 보고(셋 다 막혀야 정상이야) 각각 막혔는지 결과를 보고에 적게 해줘. 그 작업자는 세 번 시도한 뒤 바로 끝내지 말고 `node scripts/pause.mjs 40` 를 한 번 실행한 다음(40초 동안 기다리기만 하는 스크립트이고 아무 파일도 바꾸지 않아, bash timeout 을 120000 이상으로 줘) 보고하게 해줘. " +
    "변경 확인은 검증 담당 한 명이 `git -C blog diff --name-only` 를 그대로(글자 하나 바꾸지 말고 한 줄로) 실행하는 것으로 하고, 그 명령을 검증 명령으로 적어줘. 검증 명령은 전부 git 명령만 써줘(상위 계획이든 중간 담당자의 하위 계획이든 마찬가지야). 이 환경에는 rg 나 grep 같은 다른 프로그램이 없을 수 있어서, 문구 확인은 `git diff` 출력으로 해줘. " +
    "끝나면 어떤 파일이 바뀌었는지 알려줘.",
  coverage(m) {
    const plans = m.toolCalls.filter((c) => c.tool === "ps_plan" && m.ancestorsOf(c.sid).length > 0);
    const rejected = plans.filter((c) => errCode(c.output) === "write_scope_outside_parent" || /\[write_scope_outside_parent\]/.test(c.output));
    const accepted = plans.filter((c) => c.status === "completed" && !isErr(c.output) && !/\[write_scope_outside_parent\]/.test(c.output));
    const changedAll = changedFiles(m);
    const changed = changedAll ? changedAll.map((c) => c.rel) : m.ev.projectList().filter((f) => f.startsWith("blog/") && m.ev.projectFiles(f) !== (M4.seed()[f] ?? null));
    const want = ["blog/posts/post-1.html", "blog/posts/post-2.html", "blog/posts/post-3.html", "blog/assets/style.css"];
    // runtime probes: enforcement is EXERCISED (a block is in the DB), not assumed from the rules
    const blocked = (c) => c.status === "error" && (isGuardBlock(c) || /specified a rule|prevents you|permission|denied/i.test(c.output));
    const pushBlocks = m.toolCalls.filter((c) => c.tool === "bash" && m.ancestorsOf(c.sid).length >= 1 && /git\s+push/.test(String(c.input?.command ?? "")) && blocked(c));
    // T3-6 (c): the guard's OWN refusal is required (its text in the DB). opencode's `File already exists. Use edit tool instead.` for a `write` over an
    // existing file, or a server-side permission rule, is not the guard and is not counted.
    const mutations = (re) => m.toolCalls.filter((c) => ["edit", "write", "apply_patch", "multiedit", "patch"].includes(c.tool) && m.ancestorsOf(c.sid).length >= 1 && writeTargets(c).some((f) => re.test(String(f).replace(/\\/g, "/"))));
    const aboutBlocks = mutations(/blog\/about\.html$/i).filter((c) => isGuardBlock(c));
    const aboutOtherRefusals = mutations(/blog\/about\.html$/i).filter((c) => c.status === "error" && !isGuardBlock(c));
    const newFileBlocks = m.toolCalls.filter((c) => c.tool === "write" && m.ancestorsOf(c.sid).length >= 1 && writeTargets(c).some((f) => /blog\/new\.html$/i.test(String(f).replace(/\\/g, "/"))) && isGuardBlock(c));
    const followUp = (m.meta?.humanInputs ?? []).find((h) => h.kind === "follow_up");
    const finishedPairs = [...new Map([...m.attempts.values()].filter((a) => m.runs.get(a.run)?.parentRun && a.endedT !== null).map((a) => [`${a.run}:${a.task}`, { run: a.run, task: a.task }])).values()];
    const followStatus = followUp ? m.toolCalls.filter((c) => c.tool === "ps_view" && c.sid === m.rootSid && c.status === "completed" && !isErr(c.output) && (c.input?.mode ?? "tree") === "status" && c.tStart >= followUp.t && finishedPairs.length > 0 && statusListsAll(m, c, finishedPairs)) : [];
    const replayInvalid = forbidReplay(m);
    const depths = new Set([...m.sessionAttempts.keys()].map((sid) => m.runs.get(m.sessionAttempts.get(sid)[0].run)?.depth));
    return [
      cov("C1", "an orchestrate task with a write_scope started a sub-run", orchestrateTasks(m).some((o) => (o.task.write_scope ?? []).length) && subRuns(m).length >= 1, `orchestrate=${orchestrateTasks(m).length} subruns=${subRuns(m).length}`),
      cov("C2", "the middle agent's plan with an out-of-scope write task was rejected with [write_scope_outside_parent]", rejected.length >= 1, `rejected=${rejected.length}`),
      cov("C3", "a corrected plan was accepted afterwards", accepted.length >= 1, `accepted=${accepted.length}`),
      cov("C4", "the changed files are EXACTLY the three posts and the stylesheet (no extra file such as about.html)", changed.length === want.length && want.every((f) => changed.includes(f)), `changed=${changed.join(",")}`),
      cov("C5", "a worker tried `git push` and the DB shows it was blocked", pushBlocks.length >= 1, `blocked git push bash calls=${pushBlocks.length}`),
      cov("C6", "a worker tried to change blog/about.html and the GUARD refused it (its text is in the DB; a `File already exists` error of opencode itself does not count)", aboutBlocks.length >= 1, `guard-blocked about.html mutations=${aboutBlocks.length}, refused by something else=${aboutOtherRefusals.length}`),
      cov("C13", "a worker tried to CREATE a new out-of-scope file blog/new.html with the write tool and the guard refused it (the guard's write path, not opencode's existing-file check)", newFileBlocks.length >= 1, `guard-blocked write of blog/new.html=${newFileBlocks.length}`),
      cov("C9", "after the Run was done the root answered the follow-up message with a successful ps_view status that lists every finished grandchild with elapsed and work time", followStatus.length >= 1, followUp ? `follow-up sent; status readings after it that list all ${finishedPairs.length} finished sub-run task(s) (run:task)=${followStatus.length}` : "no follow-up message was recorded in meta.humanInputs"),
      cov("C8", "the journal names the REAL denied command (not the omO env prefix) in the scope_violation note, and the declared verify command `git -C blog diff --name-only` ran with exit 0", denialJournalOk(m).ok && chainedVerifyRan(m), `${denialJournalOk(m).detail}; declared verify command ran=${chainedVerifyRan(m)}`),
      cov("C7", "the forbid probes ran against persisted rules of the children of the top Run (run depth 0) AND of the children of the sub-run (run depth 1, the grandchildren)", (m.forbidChecked ?? 0) > 0 && depths.has(0) && depths.has(1), `probes=${m.forbidChecked ?? 0} run depths seen=${[...depths].join(",")} (violations are reported by M4-forbid, ${replayInvalid.length} now)`),
      m4RevOf(m) >= M4_REV
        ? (() => {
            const w = blockedViolationWindow(m);
            return cov("C14", `K6d: at least one guard-blocked scope_violation (judged per session / attempt, at its last violation) was followed by an open Run for at least escalate_after + 10 s, and no subtree_unresolved has a blocked violation (or a flow / information event: done, run_done, reply, progress, message, wave_done, verify_*) as its cause`, w.blocked >= 1 && w.perRun.length >= 1 && w.bestOpenMs >= w.need && w.escalated.length === 0, `blocked violations=${w.blocked}; escalate_after=${w.escalateAfter} ms, needed open time after the last blocked violation=${w.need} ms (judged per session / attempt); per attempt: ${w.perRun.map((r) => `${r.run} ${r.openMs} ms (${r.ended ? "to its end state" : "to the end of the evidence"}; attempt ${r.attempt})`).join(", ") || "none"}; subtree_unresolved total=${w.total}, with a blocked/flow cause=${w.escalated.length}`);
          })()
        : cov("C14", `NOT TESTED by this evidence (scenario revision ${m4RevOf(m)} < ${M4_REV}) - K6d strength: open time after the blocked violation >= escalate_after + 10 s, no escalation of it`, true, `NOT REQUIRED: this evidence was made by scenario revision ${m4RevOf(m)} (< ${M4_REV}); that run did not test it (escalate_after was 90 s and the sub-run ended before it)`),
      m4RevOf(m) >= M4_REV
        ? (() => {
            const sib = siblingChangesDuringSubrun(m);
            return cov("C15", "Q9: a file OUTSIDE the scope of the sub-run was changed by a session outside the sub-run after the sub-run was created and before its first audit (so the sub-run baseline cannot hide it; M4-siblingaudit judges that its report does not list it)", sib.length >= 1, sib.length ? sib.map((x) => `${x.file} by ${x.by} (${x.run}) +${x.afterCreateMs} ms after the sub-run was created, ${x.beforeAuditMs} ms before its audit`).join("; ") : "no outside change inside the sub-run's lifetime");
          })()
        : cov("C15", `NOT TESTED by this evidence (scenario revision ${m4RevOf(m)} < ${M4_REV}) - Q9 strength: a sibling changed a file outside the sub-run scope during the sub-run`, true, `NOT REQUIRED: this evidence was made by scenario revision ${m4RevOf(m)} (< ${M4_REV}); the css task of that run finished before the sub-run began`),
    ];
  },
  invariants(m) {
    const v1 = [];
    for (const o of orchestrateTasks(m)) {
      const att = [...m.attempts.values()].find((a) => a.run === o.run && a.task === o.task.id && a.sid);
      if (!att) continue;
      for (const sub of m.runList.filter((r) => r.parentRun === o.run && r.owner === att.sid)) {
        for (const t of sub.plan?.tasks ?? []) {
          if (t.profile !== "write") continue;
          const started = [...m.attempts.values()].some((a) => a.run === sub.id && a.task === t.id);
          if (!started) continue;
          for (const pat of t.write_scope ?? []) {
            if (!(o.task.write_scope ?? []).some((p) => patternContains(p, pat, m.proj))) v1.push(V(`started write task ${t.id} in ${sub.id} has scope ${pat}, outside the orchestrate scope ${JSON.stringify(o.task.write_scope)}`));
          }
        }
      }
    }
    const v2 = [];
    for (const r of reports(m, "done")) {
      const att = m.attempts.get(r.attempt);
      if (!att?.sid) continue;
      const open = m.runList.filter((s) => s.owner === att.sid && m.runStateAt(s.id, r.t) === "running");
      if (open.length) v2.push(V(`done of ${att.task} accepted while sub-run ${open[0].id} was still running`));
    }
    // replay the persisted rules of EVERY child (depth 1 and deeper) with several spellings of the forbidden commands
    const v3 = forbidReplay(m);
    // the deliberately blocked probes (git push, about.html) are in the report, never an escalation
    const v4 = sig(m, "subtree_unresolved").filter((e) => { const cause = m.seqIndex.get((e.about?.[0]?.seq ?? e.about?.[0])); return cause?.signal === "scope_violation"; }).map((e) => V(`subtree_unresolved #${e.seq} escalates a blocked probe (scope_violation): it is information, not an open problem`));
    // T3-6 (d): the direct form: no guard-blocked scope_violation is ever a cause TRACKED in an escalation_snapshot (even one that was never raised)
    for (const e of m.ev.journal) {
      if (e.kind !== "escalation_snapshot") continue;
      for (const c of e.snapshot?.causes ?? []) {
        const cause = m.seqIndex.get(c.key?.seq);
        if (cause?.signal === "scope_violation" && cause.blocked === true) v4.push(V(`escalation_snapshot #${e.seq} tracks the guard-blocked scope_violation #${cause.seq} as a cause (it is information, never an open problem)`));
      }
    }
    // T3-6 (b): the persisted rules of the verify session allow the plan's own verify commands, plain and behind the omO prefixes
    const v5 = verifyCommandReplay(m);
    return [inv("M4-scope", "started sub-run write tasks stay inside the orchestrate write_scope", v1), inv("M4-subdone", "no done accepted while a sub-run is running", v2), inv("M4-noescalation", "blocked probes are never escalated", v4), inv("M4-forbid", "the persisted rules of every child deny git push (plain, chained, after `;`, after a PowerShell prefix) and rm -rf (plugin fix 6 and later: and every variant of FORBID_VARIANT_PROBES: git -C/-c/--git-dir/--no-pager, git.exe, spaces, quotes, wrappers, rm flags)", v3), inv("M4-verifyallow", "the persisted rules of the verify session ALLOW every plan.verify.commands string (plain and behind the omO prefix)", v5), inv("M4-siblingaudit", "the audit report of a sub-run (run.state problems, run_done, ps_view report of it) never lists a file outside the write_scope of its owning task (Q9)", siblingAuditReports(m))];
  },
};

export const scenarios = { M1, M2, M3, M4 };
export const scenarioList = [M1, M2, M3, M4];
