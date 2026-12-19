# Verifier Loop 즉시 중단의 근본 원인과 수정 — 2026-11-21

## 1. 증상

- `vtl-20261121-120711` 2라운드에서 검증자 `task` 호출이 즉시 `Aborted`로 끝났다.
- blocking 호출은 0초, background 호출은 26초 내 `Session error: Aborted`.
- 컨트롤러는 조건을 `retryable`로 되돌리고 `NEXT: verify`를 계속 주입했다.
- `quick` 에이전트로 바꿔도, `bash` timeout 지시를 넣어도 같았다.

## 2. 결론

**Verifier-Team-Lead의 재시도 설계가 oh-my-openagent의 per-root live-descendant 상한(24)과 충돌한다.**

1. 컨트롤러는 dispatch 실패를 `retryable`로만 되돌린다. 시도 횟수 상한이나 회로 차단기가 없다(`verifier-loop-controller.js`의 verify afterHook).
2. 재시도마다 `task`가 새 자식 세션을 만든다. 중단된 자식도 root의 live-descendant 카운트에 남는다.
3. root 카운트가 24에 도달하면 oh-my-openagent가 spawn을 거부한다.
   - 기본값: `DEFAULT_MAX_LIVE_DESCENDANTS_PER_ROOT = 24` (`oh-my-openagent/dist/index.js:139160`)
   - 검사: `currentCount >= maxDescendants` (`:139928`)
   - 오류: `Subagent spawn blocked: root session ... maxLiveDescendantsPerRoot=24` (`:139201`)
4. 이 거부가 부모에게 `Aborted`로만 전달되면, 컨트롤러의 텍스트 분류기는 spawn-block 문장을 찾지 못하고 `code=aborted`로 기록한다(`verifier-loop-controller.js:342-353`).
5. `aborted`는 다시 `retryable`이 된다. 다음 시도도 같은 카운트에 막힌다. 루프가 영구히 반복된다.

즉 **"상한 24 + 무제한 재시도 + spawn-block 사유 손실"** 세 가지가 겹친 설계 결함이다.

## 3. 증거

- 설계 문서가 이 동작을 의도했다.
  - `docs/2026-11-19-verifier-loop-v3-design.md:357` — spawn block을 `retryable`로 두고, 거부가 풀리면 같은 condition을 다시 보낸다.
  - `:361` — `maxLiveDescendantsPerRoot`는 24로 유지한다.
- 실제 ledger:
  - `vtl-20261121-120711`에서 work/verify dispatch가 반복적으로 `dispatch_failed code=aborted`.
  - `orphan_closed reason=foreign_process` event.
  - 조건 `attempts=0`인데 dispatch는 10회 이상. 시도 횟수를 세는 필드가 verdict 시도만 센다.
- 부차 요인: 컨트롤러가 전역·프로젝트 두 사본으로 로드된다.
  - `ownedHere = boot_id === PROCESS_BOOT && pid === PROCESS_PID` (`verifier-loop-controller.js:628-629`).
  - 두 인스턴스가 같은 ledger를 쓰면 서로의 inflight를 `foreign_process`로 닫는다.
  - 이 실패가 재시도를 부르고, 재시도가 descendant 카운트를 더 빨리 소진한다.

## 4. 수정

`verifier-loop-controller.js`:

- `MAX_DISPATCH_FAILURES = 3` 추가.
- 조건 생성 시 `dispatch_failures: 0` 추가.
- verify dispatch 전에 `dispatch_failures >= 3`이면 `dispatch_failure_limit` 오류로 차단.
- verify afterHook에서 dispatch 실패마다 `dispatch_failures`를 증가.
- 3회째에:
  - 해당 조건을 `blocked`로 종료(허위 PASS 없음).
  - 열린 다른 조건도 `blocked`로 종료.
  - `ledger.phase = "aborted"`.
  - `run_aborted` event 기록.
- 결과: 같은 run에서 4번째 dispatch가 나가지 않고, 보고 게이트가 `complete:false`로 끝난다.

`Verifier-Team-Lead.md` / `verifier-team-loop/SKILL.md`:

- `dispatch_failure_limit` 또는 phase `aborted`를 받으면 재시도하지 말고 중단한다.
- 사용자에게 TUI 재시작을 요청한다. 재시작은 oh-my-openagent의 in-memory descendant 카운트를 지운다.

## 5. 즉시 복구 (현재 멈춘 run)

현재 run은 수정 전 코드로 만들어져 카운트가 이미 포화 상태다. 코드 수정만으로 풀리지 않는다.

1. OpenCode TUI를 재시작한다. (descendant 카운트 초기화)
2. 현재 run을 닫는다.
   - `.opencode/state/verifier-team-loop/vtl-20261121-120711/USER_STOP` 생성 후 `verifier_loop_stop`
3. 같은 조건 5개로 새 run을 연다. 이번에는 3회 실패 시 자동으로 `aborted`가 된다.

## 6. 검증

- `node --check .opencode/plugins/verifier-loop-controller.js` — 통과.
- `node tests/verifier-loop-v3/w3-harness.mjs` — 18/18 PASS (core 9/9, e2e 8/8, legacy 1/1).
- `scripts/sync-global-config.ps1` + `-Verify` — 4개 verifier 파일 SHA256 일치 확인.

## 7. 남은 한계

- `dispatch_failures`는 run 단위다. 새 run은 0에서 시작한다.
- TUI 재시작 없이 새 run을 열면 카운트가 그대로라 첫 dispatch부터 막힌다.
- 근본적으로는 상한 24를 넘지 않도록 verifier 세션을 재사용하는 설계가 더 낫다. 이번 수정은 무한 루프를 막는 최소 안전장치다.
- 두 컨트롤러 사본 문제는 별도로 정리해야 한다. 한 인스턴스만 로드되게 하거나, owner 판정을 세션 기준으로 바꿔야 한다.

## 8. 실행 중 확인된 오류 (확정)

```text
Subagent spawn blocked: root session ses_e0584952afferY8KNiHYTP2hG3 already has 24 live descendants, reaching background_task.maxLiveDescendantsPerRoot=24.
  at reserveSubagentSpawn (oh-my-openagent/dist/index.js:139929)
  at executeSyncTask (oh-my-openagent/dist/index.js:133109)
```

- C1·C2는 슬롯이 잠시 빈 사이에 실행되어 PASS했다.
- C3는 같은 오류로 두 번 연속 차단됐다.
- 수정한 컨트롤러와 64 설정은 **실행 중 프로세스에 hot-reload되지 않았다**. ledger에 `dispatch_failures` 필드가 없고, 오류 메시지도 여전히 24다.
- 따라서 TUI 재시작이 필요하다. 재시작 후 64 상한과 회로 차단기가 로드된다.
- 재시작 후 이 run을 이어가려면: `verifier_loop_begin_dispatch(["C3","C4","C5"])` → 검증자 1명씩 dispatch. C1·C2는 이미 PASS다.

## 9. 재시작 후 확인된 두 번째 결함 (max_rounds 교착)

- 재시작 후 C3·C4·C5가 실행됐다. C3 PASS, C4 PASS, C5 FAIL(§5 가 soft 층을 겨냥).
- §5 수정 후 라운드 3 전체 재검증에서 C1이 FAIL했다. 사유는 내용이 아니라 **인용 낡음**이다. 컨트롤러가 1928줄로 늘어 `:525`→`:526`, `:1535-1539`→`:1537-1541`, `:1895`→`:1921`, 해시 `525B1FE7`→`5F98F1AD`가 됐다. 보고서 §1.1 (e)·(f)와 D5 `:170`→`:169`를 정정했다.
- C1 FAIL이 **max_rounds(3)** 에서 발생하자 컨트롤러는 `phase: report`로 갔지만, 실패 조건만 `blocked`로 바꾸고 나머지 `ready` 조건(C2~C5)을 남겼다. 결과: `can_report: false` + `NEXT: report` 교착.
- 수정: 라운드 소진 시 **모든 non-terminal 조건**을 `blocked` + `reason: rounds_exhausted`로 종료. `node --check` 통과, 하네스 18/18.
- 현재 run `vtl-20261121-120711`은 구 코드로 만들어져 이 교착에 남아 있다. 새 reconcile 규칙이 로드되면 첫 `status` 호출에서 열린 조건을 `blocked`로 정리해 `report` 게이트가 열린다.
- 다음: TUI 재시작(슬롯 초기화 + 새 컨트롤러 로드) → `verifier_loop_status` → `verifier_loop_report`(complete:false) → `verifier_loop_close` → 같은 5조건으로 새 run. 보고서는 이미 정정되어 C1이 통과할 조건이다.
- 참고: reconcile 복구 규칙은 `phase === "report"` 이고 non-terminal 조건이 있으면 모두 `blocked` + `report_with_open_conditions`로 닫는다. 따라서 `USER_STOP` 없이 닫을 수 있다.
