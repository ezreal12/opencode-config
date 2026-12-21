# 2026-12-21 Verifier-Sisyphus·OpenDeepWiki 작업 내역 전체 백업

- 작성일: 2026-12-21 (KST)
- 목적: 2026-12-21 세션에서 수행한 감사·계획·VS Run 실행·장애 분석의 모든 작업 내역을 문서 1개에 누락 없이 보존한다.
- 현재 상태: 2차 VS Run은 호스트 OpenCode 서버 소실(15:13:49 KST)로 **failed**. 사용자는 VS 시스템 신뢰 상실을 선언했고, 남은 업무는 VS 없이 진행하기로 했다. 추가로 **ECONNREFUSED 자동 감지·호스트 서버 재기동** 문제가 새로 제기되었다.
- 관련 Run
  - 1차 감사: `run_inst_fef2a6b485b04b84af3f_1` / plan `p1_3598ab` (완료, 전 조건 PASS, $1.38)
  - 2차 수정: `run_inst_fef2a6b485b04b84af3f_2` / plan `p2_9d4d88` (중단, failed, $0.64)

---

## 0. 한눈에 보기

| 항목 | 내용 |
|---|---|
| 1차 감사 | OpenCode 커스텀 빌드·Verifier-Sisyphus·OpenDeepWiki·스토리지·플러그인·런타임 조사. 보고서 8개(`00`~`07`)와 측정 스크립트 2개 작성. 11 work + 10 condition 전부 PASS. |
| 2차 계획 | Verifier-Sisyphus 클론(`verifier-engine`)과 OpenDeepWiki만 대상. 재현(baseline→after) G 조건 포함. 작업 14개(w01~w14) + 검증조건 13개(C1~C5, G1~G8) + 검증자 v01~v13. 최대 동시 7, 5 wave. |
| 2차 실행 결과 | 완료: w01, w02, w03, w06, w08, w14, v02. 중단: w04, w09, v03, v11. 나머지 dependency_failed 취소. Run `failed`, `verification=failed`, `acceptance=rejected`, `can_report=false`, 비용 $0.64. |
| 장애 | 15:13:49 KST에 호스트 OpenCode 서버(`127.0.0.1:4310`)가 사라짐. TUI는 16:52 재시작까지 약 98분간 `ECONNREFUSED`로 재연결 반복(원문 로그 기준 TUI별 199~200회). |
| 장애 원인(후속 분석 확정) | w09가 `Stop-Process -Id 17320 -Force`로 호스트 서버(PID 17320, 4310)를 오살. `--port 4310`이 `Format-Table -Wrap`으로 `--port 4`/`310`으로 보여 probe(4096)로 오인. 상세: `docs/2026-12-21-econnrefused-rootcause.md`. |
| 새 요구 | 호스트 서버가 사라졌을 때 TUI/감독자가 자동으로 감지하고 서버를 재기동해야 한다. 현재는 사용자가 TUI 세션을 재시작할 때까지 멈춰 있었다. |

---

## 1. 사용자 요구와 제약 (원문)

1. “Verifier-Sisyphus나 그외의 모든 도구의 **모든 기능과 로직, 아키텍처, 동작 구조 등을 포기하거나 타협할 생각은 절대로 없습니다.**”
2. “가령, "최적화를 위해 Verifier-Sisyphus 등의 서브 에이전트 수를 제한해야한다" 등의 기존 설계를 훼손하거나 왜곡하는 답안은 절대로 고려조차 하지 않습니다. 이런건 받아들일수 없습니다.”
3. “Opencode 커스텀 빌드 버전의 프로그래밍 언어를 바꾸거나, Bun을 포기하거나 등의 방안까지도 고려하고 있습니다. 이런식의 근본적인 리펙토링을 수행하면서 기존 아키텍처와 로직 등을 그대로 보존하는 방법은 고민해볼만 합니다. 물론 가능하면 그외의 빠르고 근본적인 방법이 있다면 그쪽을 채택하는게 더 낫습니다.”
4. “모든 작업은 최대한 나누어 분배하여 서브 에이전트를 최대한 동시운용하며 병렬로 동시에 작업하세요. 이번에 조사되는 모든 내용은 md 문서 파일로 저장되어야합니다.”
5. “좋습니다. 그럼 결국 Verifier-Sisyphus, OpenDeepWiki에 관한 문제만 해결해야할듯 합니다.”
6. “이번 작업으로 인해 문제가 온전히 해결되었는가?”를 검증하는 검증조건이 부족한듯 합니다. 특히 이를 위해선 문제 재현까지 해야할것입니다.”
7. 최신: “일단 이번 문제 발견으로 인해 vs 시스템에 관한 신뢰가 사라져서, 남은 모든 업무는 vs 시스템 없이 작업하겠습니다. **그리고, 이번에 발견된 ECONNREFUSED 문제도 해결해야합니다. 호스트 opencode 서버가 사라진것도 문제이지만, 이런 문제가 발견되었을때 자동으로 감지하고 호스트 opencode 서버를 재기동하지않아 사용자가 tui 세션을 재시작할때까지 멈춰있던게 더 큰 문제입니다.**”
8. “일단 지금까지 모든 작업 내역을 문서 파일 1개에 전부 누락없이 백업해주세요.”

프로젝트 규칙(AGENTS.md) 요약:
- 비단순 작업은 `fable-method` 로드.
- Verifier-Sisyphus 작업은 `verifier-progress` 스킬, `vs-wait-log-format` 규칙, 병렬 계약(`verifier-sisyphus-parallelism.md`) 준수.
- `parallel-sisyphus/**`·`parallel-sisyphus.js`는 0줄 수정(`docs/2026-11-18-verifier-engine-clone-design.md:79,88`).
- `anthropic/claude-*` 모델 ID 금지, API key 커밋 금지, `--force`/`--no-verify` 금지.

---

## 2. 1차 감사 (완료, VS Run #1)

- Run: `run_inst_fef2a6b485b04b84af3f_1`, plan `p1_3598ab`, campaign `opencode-perf-audit-2026-12-21`.
- 결과: Task done 21/21, 조건 C1~C8·G1~G2 전부 PASS, `VTL_FINAL` 발행, 비용 $1.38.
- 보고서 위치: `.opencode/state/opencode-perf-audit-2026-12-21/`
  - `00-baseline-measurements.md` (256줄)
  - `01-opencode-fork-analysis.md` (246줄)
  - `02-plugin-runtime-analysis.md` (260~261줄)
  - `03-verifier-sisyphus-analysis.md` (307줄)
  - `04-opendeepwiki-analysis.md` (215줄)
  - `05-storage-and-state-analysis.md` (300~301줄)
  - `06-runtime-and-language-options.md` (175줄)
  - `07-recommendation.md` (239줄)
  - 측정: `measure-baseline.mjs`, `bench-journal-load.mjs`
- 체크리스트: `.opencode/state/verifier-team-perfaudit-20261221/verify-01.md` ~ `verify-10.md`

### 2.1 핵심 측정값

| 항목 | 값 |
|---|---|
| `opencode.db` | 40,377,667,584 bytes (37.57 GiB) |
| `snapshot` | 8,311,011,273 bytes (7.74 GiB) |
| verifier-engine 저널 | 170,273,735 bytes / 2,105 files (기준선 169,016,854 / 2,105) |
| parallel-sisyphus 저널 | 17,508,083 bytes / 2,102 files |
| `plugin init` 누적 | 2,350~2,354회, 고유 directory 287, 고유 token 1,284 |
| OpenCode 프로세스 | 3~4개, free 5.4~6.7 GB / 14.0 GB |
| engine log | 34,071줄 / 5.5 MB |
| `session lookup failed` | 30,592회 (ECONNREFUSED 12,281, Unable to connect 17,463, HTTP 848) |
| `startup recovery failed` | 66회 (전부 `RangeError: Maximum call stack size exceeded`, 2026-12-08~11) |
| lease lost | 4회 (ENOSPC 2, fenced 2) |
| publish 디렉터리 init | 860회 |
| `loadAll()` 실측 | `51c3e06ce89f` 190파일·231,690이벤트 → 587.7ms / +88.6MB; `opencode-config` 2파일·3,401이벤트 → 4.0ms |
| 합성 벤치 | 1MB 5.4412ms → 10MB 36.7988ms |

### 2.2 근본 원인 순위 (`07-recommendation.md`)

1. `verifier-engine`/`parallel-sisyphus`가 초기화마다 전체 저널을 동기 `loadAll()`·recover하고 정리·회전 누락. VE 14일 초과 268파일 64.3MB, 67디렉터리; `_global` 374개 29.8MB; `_instances` 1,248개(해제 988).
2. OpenDeepWiki가 LLM 호출마다 새 `opencode` 자식 생성. `ParallelCount=5`, `MaxConcurrentGenerations=1`, publish에서 MCP 12개·플러그인 22개, `--pure` 미전달. 호출당 275.8~796.8MiB.
3. 스토리지 누적: DB 37.57GiB, snapshot 7.74GiB, `_archive-20261221` 5.06GiB, `.opencode/state` 2.63GiB. delta마다 durable event insert + `session_message.data` 전체 재작성.
4. 플러그인 중복·stale 사본(전역 16 + repo 13, Behavior Constraints 4개 해시 DIFF)과 동기 Python/Node spawn 훅 비용.
5. 포크 시작 경로: 첫 TUI 동기화 때 MCP 6개 무제한 동시 연결, 스킬 전수 스캔, hub-watch 동기 지문 계산. 시작 시간 미측정.
6. `session lookup failed` 반복: 실패 캐시 없음 → tool call마다 재시도 + 로그 누적.
7. 허브/업로드 안정성 누수: reload 실패 재시도 누락, 감시 오류 무음, `process.exit(0)` 정리 우회, 콘솔 업로드 선버퍼링·tmp 미정리.

### 2.3 런타임·언어 옵션 판단 (`06-runtime-and-language-options.md`)

| 대안 | 판정 |
|---|---|
| (a) Bun 1.4.4 유지 + 근본 원인 수정 | **1순위 채택**. 런타임·플러그인 계약·빌드 산출물 유지, 기존 측정으로 효과 비교 가능. |
| (b) Node.js 22+ 런타임 교체 | 조건부 2순위. 서버는 이미 `node:http`/`NodeHttpServer` 기반이고 `#sqlite`/`#pty`/`#fff` Node 분기와 `build-node.ts` 스캐폴드 존재. 그러나 `bun:ffi`, `bun:sqlite`(editor-zed), `Bun.stringWidth`, `Bun.file/write`, `Bun.stdin`, `Bun.hash`, 플러그인 `Bun.$`, fff Node 스텁(ripgrep 폴백) 대체 필요. Bun보다 빠르다는 근거 없음. Bun 전용 장애가 입증될 때만. |
| (c) Go/Rust 등 언어 재작성 | 미채택. 플러그인이 in-process JS 동적 import(`loader.ts:139`, `plugin/index.ts:129`) 구조라 JS 런타임을 함께 유지해야 함. 장기적으로 부분 네이티브 추출(c2)부터. |

### 2.4 Bun 크래시·대체 런타임 질문에 대한 답 (요약)

- 감사·로그에서 `Bun has crashed`/panic/segfault 문자열은 발견되지 않았고, 유일한 크래시성 오류는 verifier-engine recover의 `RangeError: Maximum call stack size exceeded` 66건(대량 이벤트 spread 추정, `core.mjs:4970/4972/4977/4990`). 이는 JS 공통 스택 오버플로라 Node로 바꿔도 같은 코드면 발생 가능.
- 검증된 “Bun 크래시를 피하는 대체 런타임”은 없음. Node는 유일한 현실적 후보이나 크래시 회피 효과 미검증. Deno는 분기·검증 없음. Go/Rust 재작성은 플러그인 아키텍처 때문에 부적합.
- 크래시 유형(OOM/FFI segfault/외부 kill)을 확정하려면 실제 Bun 크래시 메시지·종료 코드·스택 수집이 선행되어야 함.

### 2.5 커스텀 빌드 자체 최적화 전략 (답변 요약, 순위)

1. MCP 초기화 점진·비차단화(첫 TUI 동기화의 `mcp.status`가 6개 MCP를 unbounded 동시 연결·대기).
2. 플러그인 초기화 lazy화 + 로더 I/O 병렬화(순서 보존).
3. CLI 명령 모듈 지연 로딩(`index.ts` 정적 import).
4. 스킬 디스커버리 캐시·중복 루트 정리.
5. 허브 감시 비동기·증분화 + reload 성공 후 지문 확정 + 실패 재시도.
6. 인스턴스 캐시 유휴 축출.
7. 안정성·누수 묶음(graceful restart, 업로드 수명주기, 자동 재개 재시도).
8. (조건부) Node.js 런타임 교체.
9. (장기) 부분 네이티브 추출 c2 / 전면 재작성 c1 미권장.
10. 저우선: `Bun.stringWidth` 캐시, 설정 로드 부작용, 이전 바이너리 정리 등.

---

## 3. 2차 작업 계획 (VS Run #2, plan `p2_9d4d88`)

### 3.1 목표와 제약

- 목표: Verifier-Sisyphus 클론과 OpenDeepWiki의 전체 저널 로드·반복 초기화·자식 프로세스 증식·조회 실패 폭주를 기능·로직·아키텍처 보존 상태로 해결하고, baseline/after 재현으로 문제 해소를 증명한다.
- `max_concurrent`: 7 (즉시 준비 7개: w01,w02,w03,w06,w08,w09,w14)
- campaign: `odw-vs-fix-2026-12-21`
- `constraints.verification`: `receipts`
- 공통 규칙:
  1. Verifier-Sisyphus 클론(`verifier-engine*`)과 OpenDeepWiki(`opendeepwiki-agent-autostart.js`, `scripts/patches/opendeepwiki-agent-fixes.patch`, 설치 경로)만 다룬다.
  2. 기능·로직·아키텍처를 보존한다. `--pure` 강제, 플러그인/MCP 비활성, `OPENDEEPWIKI_AGENT_AUTOSTART=off` 전파, 동시성/서브에이전트 강제 하향, `snapshot:false` 금지.
  3. `parallel-sisyphus/**`·`parallel-sisyphus.js`는 0줄 수정. `verifier-loop-controller.js`와 포크도 수정하지 않는다. 쓰기는 write_scope 안에서만. 검증 task는 체크리스트만 edit한다. `git push/commit/reset --hard/clean` 금지. `~/.local/share/opencode` 저널·DB 직접 수정 금지.
  4. 수정 전 baseline을 `repro/*-baseline.json`에, 수정 후 after를 `repro/*-after.json`에 저장한다. 재현 스크립트는 baseline 미재현 또는 after 기준 미달 시 exit≠0. 모든 주장에 명령 출력·path:line 근거. 보고는 한국어.
  5. OpenDeepWiki 변경은 패치 파일에 반영한다. 막히면 추정하지 말고 `vs_report(kind='blocked'|'failed')`로 원문 오류 보고.
- `forbid_commands`: `*git push*`, `*git commit*`, `*git reset --hard*`, `*git clean*`, `*format *`, `*shutdown*`, `*Restart-Computer*`, `*Stop-Computer*`
  - 주의: `*format *`가 `--format json` 인라인 명령을 막는 부작용이 있었다(w09 1회 scope_violation 후 스크립트 파일로 우회).
- 계획 수준 `verify` 블록(엔진 게이트 task 1개 추가, 조건 검증자와 별개):
  - agent: `Verifier-Team-Member`
  - commands(13개):
    1. `git status --porcelain`
    2. `git diff --name-only`
    3. `node --test .opencode/plugins/verifier-engine/test/journal.scoped.test.mjs .opencode/plugins/verifier-engine/test/lease.cleanup.test.mjs .opencode/plugins/verifier-engine/test/plugin-hooks.cache.test.mjs .opencode/plugins/verifier-engine/test/core.recover-stack.test.mjs .opencode/plugins/verifier-engine/test/entry.lazy-init.test.mjs scripts/verifier-engine-maintenance.test.mjs`
    4. `node --test .opencode/plugins/verifier-engine/test/`
    5. `node tests/verifier-loop-v3/w3-harness.mjs`
    6. `node scripts/repro-vs-journal.mjs`
    7. `node scripts/repro-vs-lookup.mjs`
    8. `node scripts/repro-vs-child-init.mjs`
    9. `node --test .opencode/plugins/opendeepwiki-agent-autostart.test.mjs`
    10. `node scripts/repro-autostart.mjs`
    11. `dotnet test C:\Users\SiuSiu\.opendeepwiki-agent\tests\OpenDeepWiki.Tests\OpenDeepWiki.Tests.csproj --no-build --filter "FullyQualifiedName~OpenCodeAttachServerPoolTests" --nologo -v q`
    12. `node scripts/repro-odw-attach.mjs`
    13. `powershell -NoProfile -File scripts/verify-opendeepwiki-agent.ps1 -Mode RuntimeCheck`
  - done_when: “모든 검증 task(v01~v13)가 완료되고 각 체크리스트에 PASS 또는 FAIL 판정이 기록되었다.”

### 3.2 작업 14개와 최종 상태

| ID | 제목 | agent/profile | write_scope(요약) | after | timeout | 최종 상태 |
|---|---|---|---|---|---|---|
| w01 | VS 저널 scoped 로드 + 세션 인덱스 | Verifier-Worker/write | `verifier-engine/journal.mjs`, `test/journal.scoped.test.mjs` | - | 900s | **done** |
| w02 | VS lease observer + tombstone 정리 | Verifier-Worker/write | `verifier-engine/lease.mjs`, `test/lease.cleanup.test.mjs` | - | 900s | **done** |
| w03 | VS lookup 부정 캐시 + 로그 제한 + 재현 | Verifier-Worker/write | `plugin-hooks.mjs`, 테스트, `scripts/repro-vs-lookup.mjs`, `repro/lookup-*.json` | - | 900s | **done** |
| w04 | VS core 스택 안전 recover + 인덱스 복원 + 재현 | Verifier-Worker/write | `core.mjs`, 테스트, `scripts/repro-vs-journal.mjs`, `repro/journal-*.json` | w01 | 900s | interrupted(failed) |
| w05 | VS 진입점 scoped/observer/lazy + 승격 + 재현 | Verifier-Worker/write | `verifier-engine.js`, 테스트, `scripts/repro-vs-child-init.mjs`, `repro/child-init-*.json` | w01,w02,w04 | 900s | cancelled |
| w06 | VS 저널 유지보수 스크립트 | Verifier-Worker/write | `scripts/verifier-engine-maintenance.mjs`, 테스트 | - | 600s | **done** |
| w07 | VS 통합: 엔진 테스트 + 18/18 하네스 | Verifier-Worker/write | `verifier-engine/**`, `verifier-engine.js`, `verify-harness.txt` | w01~w06 | 900s | cancelled |
| w08 | OpenDeepWiki autostart probe 캐시 + tmp 정리 + 재현 | Verifier-Worker/write | autostart 플러그인, 테스트, `scripts/repro-autostart.mjs`, `repro/autostart-*.json` | - | 900s | **done** |
| w09 | OpenDeepWiki 워커 풀 코어 + 패치 + baseline 재현 | Verifier-Worker/write | 패치, `scripts/repro-odw-attach.mjs`, `repro/odw-baseline.json`, `odw/**` | - | 900s | interrupted(failed) |
| w10 | OpenDeepWiki 어댑터·클라이언트·DI 연결 | Verifier-Worker/write | 패치, `odw/**` | w09 | 900s | cancelled |
| w11 | OpenDeepWiki 패치 적용·빌드·테스트 + after 재현 | Verifier-Worker/write | 패치, `repro-odw-attach.mjs`, `repro/odw-after.json`, `odw/**` | w09,w10 | 900s | cancelled |
| w12 | OpenDeepWiki 설치·재기동 + RuntimeCheck + 실제 재현 | Verifier-Worker/write | `odw-deploy.md` | w11 | 900s | cancelled |
| w13 | 최종 요약 보고서 + 증거 인덱스 | Verifier-Worker/write | `SUMMARY.md` | w07,w08,w11,w12 | 600s | cancelled |
| w14 | 검증 체크리스트 빈 파일 13개 생성 | Verifier-Worker/write | `state/verifier-team-odwvsfix-20261221/**` | - | 300s | **done** |

### 3.3 검증조건 13개와 최종 상태

| ID | 조건 ID | 유형 | 조건 원문 | 최종 상태 |
|---|---|---|---|---|
| v01 | C1 | C | VS 변경 파일과 신규 테스트 5개, 재현 스크립트 3개가 존재하고, parallel-sisyphus 원본은 변경되지 않았으며 변경 범위가 허용 목록 안이다. | cancelled |
| v02 | C2 | C | scripts/verifier-engine-maintenance.mjs와 그 테스트가 존재한다. | **done (PASS)** |
| v03 | C3 | C | opendeepwiki-agent-autostart.js 변경, 테스트, scripts/repro-autostart.mjs, baseline/after JSON이 존재한다. | interrupted(failed), 체크리스트 PASS 작성됨 |
| v04 | C4 | C | OpenDeepWiki 패치에 공유 서버·전용 워커·브리지 재바인딩·--attach 변경과 테스트가 포함되고, scripts/repro-odw-attach.mjs와 baseline/after JSON이 존재한다. | cancelled |
| v05 | C5 | C | SUMMARY.md에 각 재현의 baseline/after 수치, 변경 파일, 검증 증거, 롤백 절차, 미해결 항목이 있다. | cancelled |
| v06 | G1 | G | VE 신규 테스트 5개와 maintenance 테스트가 모두 통과한다. | cancelled |
| v07 | G2 | G | VE 전체 테스트와 verifier-loop-v3 하네스 18/18이 통과한다. | cancelled |
| v08 | G3 | G | VS 저널/recover 재현에서 기존 loadAll의 전체 로드가 baseline으로 재현되고, 신규 scoped 로드가 현재 토큰 파일만 읽으며 heap delta가 baseline의 50% 이하이고, 20만 이벤트 recover가 RangeError 없이 replay 동등성을 유지한다. | cancelled |
| v09 | G4 | G | VS lookup 재현에서 baseline은 100회 호출·100회 로그를 재현하고, after는 sessionInfo 호출 2회 이하·실패 로그 2회 이하이다. | cancelled |
| v10 | G5 | G | VS child-init 재현에서 baseline은 live 토큰에서 새 토큰과 global 파일을 만들고, after는 observer로 0개를 만들며 첫 VS 도구 호출 시 정상 승격된다. | cancelled |
| v11 | G6 | G | autostart 재현에서 baseline은 5 동시 probe에 요청 10회·쓰기 5회·tmp 1개 이상을 재현하고, after는 요청 2회 이하·쓰기 1회 이하·tmp 0개이며 테스트가 통과한다. | interrupted(failed), 체크리스트 PASS 작성됨 |
| v12 | G7 | G | OpenDeepWiki 워커 풀 테스트가 통과하고, 같은 프로필 순차 2회에 serve 1회·attach 2회, 동시 5회에 serve 5회·attach 5회, 도구 라우팅과 timeout 시 워커 교체를 확인한다. | cancelled |
| v13 | G8 | G | 실제 opencode 재현에서 기존 opencode run 2회는 호출당 plugin init을 재현하고, serve 1회 + --attach 2회는 서버 1회 init·attach 추가 init 0회이며 RuntimeCheck가 exit 0이다. | cancelled |

### 3.4 병렬 계약 체크포인트

- 계획 제시: `DECOMPOSITION: units 14, waves 5, max_concurrent 7`, `SERIAL: none`, `SLOTS: ready 7/slots 7`
- 실행 중 SLOTS 기록: W01 running 6/max 7/ready 0 → W02 running 6 → W03 running 6 → W04 running 5 → W05 running 5 → W06 running 5 → W07 running 4 → W08 running 3 → W09 running 2 → W10(중단 시점) running 4(v02/v03/v11/w04/w09 포함).
- 1차 감사 Run은 `max_concurrent: 9`, 11 work + 10 condition, $1.38.

---

## 4. 2차 실행 타임라인 (KST, 로그 근거)

| 시각 | 사건 | 근거 |
|---|---|---|
| 15:00 | 세션 Goal 생성(2차 작업 목표). | `create_goal` 결과 |
| 15:02 | VS Run `run_inst_fef2a6b485b04b84af3f_2` 시작. w01,w02,w03,w06,w08,w09,w14 dispatch. | journal `run.created`, `vs_view` |
| 15:02:18 | w14 완료(체크리스트 13개 0 bytes). | journal seq 6253 |
| 15:04 | w03 `scope_violation: edit (unknown path)` 1회(차단). 노트 #27로 write_scope 안내. | journal, vs_wait #7012 |
| 15:05:55 | w09 `scope_violation: bash forbidden ... (matches *format *)` 1회(차단). 노트 #28로 스크립트 파일 우회 안내. | journal seq 7253-7255 |
| 15:06 | w03 완료: plugin-hooks 부정 캐시+로그 제한, 테스트 7 pass, repro baseline 100/100 → after 1/1. | w03 보고 |
| 15:07 | w02 완료: lease observer/claimFreshToken/cleanupTombstones, 테스트 4 pass. | w02 보고 |
| 15:08 | w01 완료: journal scoped load/세션 인덱스, 테스트 6 pass, 기존 회귀 65 pass. | w01 보고 |
| 15:09 | w06 완료: maintenance 스크립트+테스트 7 pass. w09 진행 보고: clone+기존 패치 apply, `run` 2회→plugin init 2회 확인, serve 시작 확인, attach 무효 모델 타임아웃. | w06/w09 보고 |
| 15:10 | w08 완료: autostart probe 캐시+tmp 정리, 테스트 10 pass, repro baseline 10/5/1 → after 2/1/0. | w08 보고 |
| 15:11 | v02(C2) 첫 시도 failed: verify.commands 전체를 실행해 아직 없는 repro-vs-journal/child-init/odw-attach/dotnet DLL에서 실패. C2 자체는 PASS. | v02 보고 |
| 15:11 | v02 retry(continue) + 노트 #36(“자기 조건만 판정”). w04 시작(15:08), v03/v11 dispatch. | vs_view |
| 15:13:24 | w03 repro after JSON 생성(`lookup-after.json` 1/1). | JSON |
| 15:13:25 | w08 repro after JSON 생성(`autostart-after.json` 2/1/0). | JSON |
| 15:13:32 | w09 `probe-attach3.mjs` 실행 exit 0. | journal seq 9197 |
| 15:13:42 | w09 `Get-CimInstance Win32_Process \| Where-Object { $_.Name -match 'opencode\|bun' } ...` 실행 exit 0. | journal seq 9259 |
| 15:13:48.893 | w09가 다음 bash 도구 시작(`attempt.tool running:true`). 명령 원문 미기록. | journal seq 9277 |
| **15:13:49.552** | TUI 이벤트 스트림 `ECONNRESET` (서버 소켓 끊김). | `opencode.log:17974-17976` |
| 15:13:50.588 | TUI 재연결 시도 → `ECONNREFUSED` (127.0.0.1:4310). | `opencode.log:17979-17981` |
| 15:13:50~16:52 | TUI 2개(`ad42f2d6`, `5bd0b1ad`)가 30초 간격으로 재연결 197회 반복. 서버는 돌아오지 않음. | `opencode.log:17974~19192` |
| 16:52:02.400 | 새 OpenCode 서버 기동, `engine-plugin.log`에 opencode-config plugin init generation 303. | `engine-plugin.log:34076` |
| 16:52:02 | 새 서버가 w04/w09/v03/v11을 interrupted 처리, 나머지 dependency_failed 취소, Run failed. | journal seq 9280-9326 |
| 16:52:22 | nexen_claude plugin init generation 34. | `engine-plugin.log:34077` |
| 16:53:05 | `/stop-continuation` 명령 실행(사용자). | `opencode.log:19687` |
| 16:53:07~11 | 재시작 직후 TUI `TypeError: undefined is not an object (evaluating 'e[d]')` 8회(refresh 경로). 이후 멈춤. | `opencode.log:19692-19712` |
| 16:53:28~ | 새 세션(Verifier-Sisyphus, 현 세션)에서 이 백업 문서 작성. | 현재 세션 |

---

## 5. 완료된 작업 상세

### 5.1 w01 — VS 저널 scoped 로드 + 세션 인덱스 (done)

- 수정: `.opencode/plugins/verifier-engine/journal.mjs`
  - `:71` `indexEvent`/세션 인덱스(`sessionOwn` 우선, `sessionRef` 보조)
  - `:201` `loadForInstance(token)` — encoded stem 기준 `run_<token>_*` 및 `_global_<token>(_*)`만 읽음. 빈/비문자열 토큰은 빈 Map.
  - `:228` `loadRun(runId)` — 단일 파일 로드(누락→[], torn/malformed skip)
  - `:234` `rebuildSessionIndex`, `:260` `lookupSession` — 최초 1회 스캔 후 캐시, append 시 갱신
  - `:179` `loadAll()` 기존 동작 유지
  - `:266` `cleanup` 14일 `.jsonl` 의미 유지 + 삭제 run 인덱스 제거
  - `:297` export 확장
- 신규 테스트: `.opencode/plugins/verifier-engine/test/journal.scoped.test.mjs`
  - 다른 토큰/레거시 제외(매칭 파일만 readFileSync 4회), encoded 토큰, 단일 run, 인덱스 1회 스캔·재구성·attempt sid 우선, cleanup 14일.
- 검증: `node --test .opencode/plugins/verifier-engine/test/journal.scoped.test.mjs` → tests 6 pass 6 fail 0 exit 0. 기존 회귀(core.* 5파일 + e2e.nesting-contract) 65 pass 0 fail.
- 미생성: `repro/*-baseline.json`/`after.json`은 write_scope 밖이라 w01은 만들지 않음(w04가 담당 예정이었음).

### 5.2 w02 — VS lease observer + tombstone 정리 (done)

- 수정: `.opencode/plugins/verifier-engine/lease.mjs`
  - `:441` read-only observer `observePersisted`/`observeToken`/`observe`
  - `:464` 승격용 `claimFreshToken` — 신규 `inst_*` 토큰 claim, persisted token이 없을 때만 persist
  - `:522` `cleanupTombstones` — released 레코드를 토큰별 최신 1개만 유지(초과 삭제), 비-released/live 레코드 보존, 오래된 `.claim` 및 `_instances`/`_claims`/`_instance-token*.tmp` 정리
  - 기존 claim/heartbeat/release/generation fence 유지
  - live persisted token이면 새 토큰·파일 변경 없이 `{ok:true,observer:true,role:"observer",token,generation}` 반환
- 신규 테스트: `.opencode/plugins/verifier-engine/test/lease.cleanup.test.mjs`
- 검증: `node --test .opencode/plugins/verifier-engine/test/lease.cleanup.test.mjs` → tests 4 pass 4 fail 0 exit 0.

### 5.3 w03 — VS lookup 부정 캐시 + 로그 제한 + 재현 (done)

- 수정: `.opencode/plugins/verifier-engine/plugin-hooks.mjs`
  - `:25` `LOOKUP_FAIL_TTL_MS=10000` (5~15s)
  - `:58-68` negative/lastFailureLog 맵, `invalidate`가 캐시·부정캐시·로그스로틀 삭제
  - `:70-93` `getInfo` 실패 TTL 부정 캐시(재호출 없이 동일 에러 rethrow), gen 불변 시만 저장
  - `:146-155` `ensure` catch 로그 sid별 TTL 1회 제한, fail-open(false) 유지
  - `:174` session.created/updated/deleted 모두 invalidate; self→journal→ancestor 순서 유지
- 신규 테스트: `.opencode/plugins/verifier-engine/test/plugin-hooks.cache.test.mjs` (7 tests)
- 신규 재현: `scripts/repro-vs-lookup.mjs` (`--baseline` 기록, 기본 검증; baseline 100/100 또는 after lookup/log>2면 exit 1)
- 검증:
  - `node scripts/repro-vs-lookup.mjs --baseline` → `lookupCalls=100 logCalls=100 failOpen=true` EXIT=0 (`repro/lookup-baseline.json`)
  - `node scripts/repro-vs-lookup.mjs` → `lookupCalls=1 logCalls=1 failOpen=true`, baseline/after ok EXIT=0 (`repro/lookup-after.json`)
  - `node --test .../plugin-hooks.cache.test.mjs` → 7 pass 0 fail EXIT=0
  - 기존 verifier-engine 테스트 65 pass EXIT=0
- scope violation 1회: `edit (unknown path)` 차단. 노트 #27 후 정상 완료.

### 5.4 w06 — VS 저널 유지보수 스크립트 (done)

- 신규: `scripts/verifier-engine-maintenance.mjs` (707줄), `scripts/verifier-engine-maintenance.test.mjs` (311줄)
- 구현:
  - 기본 dry-run, `--apply`, `--retention-days` 14, `--root`(기본 `~/.local/share/opencode/verifier-engine`), `--archive-dir` gzip 후 삭제(실패/기존 대상 충돌 시 원본 유지)
  - `_instance-token` 보존, live `_instances` 및 해당 토큰 저널 보호
  - tombstone/빈 dir 정리는 `--prune-tombstones`·`--prune-empty-dirs` opt-in
  - 테스트 7개(임시 dir)
- 검증: `node --test scripts/verifier-engine-maintenance.test.mjs` → 7 pass 0 fail, EXIT=0. `node --check` 통과, `-h` 정상.

### 5.5 w08 — OpenDeepWiki autostart probe 캐시 + tmp 정리 + 재현 (done)

- 수정: `.opencode/plugins/opendeepwiki-agent-autostart.js`
  - ready probe TTL 3000ms 공유 캐시(`globalThis` probe-cache + in-flight 공유, ready만 저장·오류 미캐시) `L44,L131,L812-879`
  - status-file ready 캐시도 commit/port/mcpUrl·healthStatus/productName 검증 후 3s만 사용 `L812-838`
  - 동일 상태(`updatedAt` 제외) 재쓰기 생략 `L101,L717`
  - 1시간 초과 `*.tmp` 정리 `L45,L670-691`
  - fail-closed health/version/commit 검증·`autostart.lock` 단일 실행·`AUTOSTART=off` 유지 `L140`
- 신규 테스트: `.opencode/plugins/opendeepwiki-agent-autostart.test.mjs` (398줄, 10 tests)
- 신규 재현: `scripts/repro-autostart.mjs` (310줄)
- 검증:
  - `node --test .opencode/plugins/opendeepwiki-agent-autostart.test.mjs` → 10 pass 0 fail EXIT=0
  - `node scripts/repro-autostart.mjs` → `requests=2 writes=1 tmpAfter=0 pass=true` EXIT=0
  - baseline: `requests=10 writes=5 tmpAfter=1 pass=true` EXIT=0
  - JSON: `repro/autostart-baseline.json`(pluginSha256 `0f53b53f...`, 2026-12-21T06:06:06Z), `repro/autostart-after.json`(pluginSha256 `183b99f0...`, 2026-12-21T06:13:35Z)
- OpenDeepWiki 소스 변경 없어 패치 파일 수정 없음.

### 5.6 w14 — 체크리스트 빈 파일 13개 (done)

- `.opencode/state/verifier-team-odwvsfix-20261221/verify-01.md` ~ `verify-13.md` 생성(각 0 bytes).

### 5.7 v02 — C2 검증 (done, PASS)

- 체크리스트: `.opencode/state/verifier-team-odwvsfix-20261221/verify-02.md`
- 1차 시도: `verify.commands` 전체를 실행해 아직 없는 `repro-vs-journal.mjs`, `repro-vs-child-init.mjs`, `repro-odw-attach.mjs`, `OpenDeepWiki.Tests.dll`에서 실패 → kind=failed. C2 자체는 PASS.
- 재시도(continue, 노트 #36: “자기 조건만 판정”): C2 PASS 보고.
- v02가 실행한 참고 명령 결과: `node --test` 5개+maintenance 24 pass, `node --test verifier-engine/test/` 82 pass, `w3-harness` core=9/9 e2e=8/8 legacy=1/1 PASS, `repro-vs-lookup` exit 0, autostart test 10 pass, `repro-autostart` pass, `verify-opendeepwiki-agent.ps1 -Mode RuntimeCheck` 7/7 PASS.

### 5.8 v03 / v11 — 체크리스트 PASS 작성, 보고 전 중단

- `verify-03.md` (C3): autostart 플러그인 변경(1022 insertions/112 deletions, SHA256 `183B99F0...`), 테스트 398줄 10 pass, repro 스크립트 310줄, baseline/after JSON 존재·해시 대조. 판정 PASS.
- `verify-11.md` (G6): baseline 10/5/1, after 2/1/0, 테스트 10/10, repro exit 0, plugin SHA 대조. 판정 PASS.
- 두 task 모두 16:52 interrupted로 failed 처리됨(`vs_report(done)` 미전송).

---

## 6. 중단·미완료 작업 상태

### 6.1 w04 — core recover 스택 안전화 + 인덱스 복원 (중단)

- 시작 15:08, 중단 16:52. 보고 없음.
- 확인된 변경 없음: `git status`에 `verifier-engine/core.mjs` 없음, `scripts/repro-vs-journal.mjs` 없음, `repro/journal-*.json` 없음.
- 예정 작업: `signalLog.push(...filtered)`/`Math.max(...arr)`를 루프/reduce로 교체(20만 이벤트 RangeError 제거), `restoreFromJournal`을 `loadAll()` 대신 세션 인덱스/`loadRun`으로 전환, `repro-vs-journal.mjs`로 `loadAll` vs `loadForInstance` 비교(baseline 587.7ms/+88.6MB급, after heap ≤50%) + 20만 이벤트 replay 동등성.

### 6.2 w09 — OpenDeepWiki 워커 풀 코어 + 패치 + baseline (중단)

- 시작 15:02, 중단 16:52. 마지막 보고 15:09:03Z(진행).
- 실제 수행:
  - pinned commit `e4068d0fb3aff95c1ea81bcb0547af3fee040305` clone을 `.opencode/state/odw-vs-fix-2026-12-21/odw/repo`에 생성. 기존 패치 `scripts/patches/opendeepwiki-agent-fixes.patch` apply-check=0, apply 성공.
  - probe 스크립트 작성·실행: `odw/probe-attach.mjs`, `odw/probe-attach2.mjs`, `odw/probe-attach3.mjs`.
  - 실제 `opencode`로 `run` 2회 → plugin init 2회 확인(baseline 재현).
  - `opencode serve --hostname 127.0.0.1 --port 0` 시작 확인. 초기 200ms 내 init 미기록, 무효 모델 attach 호출은 장시간 대기 후 타임아웃.
  - `probe-attach3.mjs` exit 0(15:13:32) — 출력 원문은 저널에 없음.
- 미완료: `OpenCodeAttachServerPool` 구현, `AgentCliToolBridge` 재바인딩, `OpenCodeCliServerPoolTests`, 패치 파일 갱신, `scripts/repro-odw-attach.mjs`, `repro/odw-baseline.json`. `scripts/patches/opendeepwiki-agent-fixes.patch`는 이번 Run에서 수정되지 않음. 설치된 `~/.opendeepwiki-agent`도 수정되지 않음.
- `--format json` 금지 패턴으로 1회 차단(15:05:55) → 스크립트 파일 실행으로 우회. 이후 `Get-CimInstance`로 opencode/bun 프로세스 목록 조회(15:13:42) 후 15:13:48 bash 시작 → 서버 소실.

### 6.3 취소된 작업

- w05, w07, w10, w11, w12, w13, v01, v04, v05, v06, v07, v08, v09, v10, v12, v13.
- 모두 `dependency_failed`로 cancelled. 작업 내용은 §3.2/§3.3 표 참조.

---

## 7. ECONNREFUSED 장애 분석 (15:13:49 ~ 16:52:02)

### 7.1 확정 사실

- 호스트 OpenCode 서버(`127.0.0.1:4310`)가 15:13:49.552 KST에 사라졌다.
  - `opencode.log:17974` 06:13:48.758Z TUI health: `lastEventAt=1797833628748 lastEventAgeMs=10`.
  - `opencode.log:17975-17976` 06:13:49.552Z `ECONNRESET: The socket connection was closed unexpectedly`.
  - `opencode.log:17979-17981` 06:13:50.588Z `ECONNREFUSED`.
- TUI 프로세스 2개(`ad42f2d6`, `5bd0b1ad`)가 30초 간격으로 재연결을 반복했고(원문 로그 기준 `ECONNREFUSED` 오류 줄 각각 199회/200회; 초기 집계 197회는 근사치), 16:52 재시작까지 서버가 없었다.
- `opencode.log`·`engine-plugin.log`에 Bun crash/panic/segfault/OOM/RangeError 로그는 없다. 엔진 로그는 04:45:41Z 이후 07:52:02Z까지 비어 있다.
- 서버 소실 0.7초 전 w09가 bash 도구를 시작했다(journal seq 9277). 직전 명령(15:13:42)은 `Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'opencode|bun' } ...`였다.
- 새 서버는 16:52:02에 기동됐고, 수정된 repo 플러그인(`journal.mjs`/`lease.mjs`/`plugin-hooks.mjs`)으로 `plugin init` generation 303이 정상 기록됐다(`engine-plugin.log:34076`). 새 서버가 w04/w09/v03/v11을 interrupted로 닫고 나머지를 취소해 Run failed가 됐다(journal seq 9280-9326).

### 7.2 원인(후속 분석으로 확정)

- w09가 15:13:48.891 KST에 `Stop-Process -Id 17320 -Force`를 실행해 호스트 서버(PID 17320, `opencode.exe serve --hostname 127.0.0.1 --port 4310`)를 종료했다. 이름 기반 kill이 아니라 PID 지정 kill이다.
- w09의 직전 프로세스 목록에서 `--port 4310`이 PowerShell `Format-Table -Wrap` 때문에 `--port 4` / `310`으로 줄바꿈됐고, w09는 이를 probe 서버(4096)로 오인했다. 명령 원문은 `opencode.db` part `prt_2973c198b001pTSQ7JxP0S0pFi`, PID 목록은 `prt_2973c042b001anVxWm3QHJZICa`에서 확인했다.
- 상세 분석: `docs/2026-12-21-econnrefused-rootcause.md`. 조사 보고서: `.opencode/state/econnrefused-2026-12-21/01-log-forensics.md`, `02-w09-kill-analysis.md`.

### 7.3 더 큰 문제: 자동 감지·재기동 부재

- 서버가 사라진 뒤 TUI는 `ECONNREFUSED`를 받고도 **재연결만 반복**했고, 호스트 서버를 재기동하거나 세션을 재개하지 않았다. 사용자가 TUI 세션을 재시작할 때까지 98분간 작업이 멈췄다.
- 현재 환경에는 `scripts/opencode-supervisor*.ps1`와 `docs/13-opencode-supervisor.md`(crash recovery)가 있으나, 이번 장애에서 자동 재기동이 동작하지 않았다(감독자 미실행 또는 TUI 재연결 경로와 미연결로 추정). `docs/13-opencode-supervisor.md:91`은 “crash-free는 보장할 수 없다. 감독자는 사후 재개일 뿐”이라고 명시한다.
- 요구사항: 서버 소실을 자동 감지하고, 같은 포트·디렉터리로 서버를 재기동하거나 TUI 세션을 재개해 사용자 개입 없이 작업이 이어져야 한다. 재기동 루프·중복 기동 방지·세션 보존·포트 충돌 처리 설계가 필요하다.
- 미구현 상태. 다음 작업에서 다뤄야 할 항목:
  1. TUI 또는 외부 watchdog에서 `ECONNREFUSED`/`ECONNRESET` 연속 감지 시 호스트 서버 자동 재기동(같은 `--port`/`--hostname`/디렉터리).
  2. 재기동 실패 시 백오프·최대 횟수·사용자 알림, 성공 시 기존 세션 재연결/재개.
  3. 이름 기반 프로세스 종료 금지(`Stop-Process -Name opencode*`, `taskkill /IM opencode*`, `Get-Process opencode | Stop-Process`), probe는 자신이 띄운 PID만 종료.
  4. `verifier-engine`/`run` 상태가 서버 소실 후 재기동 시 interrupted로 닫히는 현재 동작과 자동 재개 정책 정리.

### 7.4 재시작 직후 TUI 오류

- 16:53:07~11 `TypeError: undefined is not an object (evaluating 'e[d]')`가 `refresh` 경로에서 8회 기록(`opencode.log:19692-19712`, runs `5bd0b1ad`, `68285507`). 이후 멈췄고 현재 세션은 정상.
- 원인 미확정. 서버 중단의 원인이 아니라 재시작 직후 TUI 상태 새로고침 오류로 보임.

---

## 8. 현재 파일·디스크·Run 상태

### 8.1 Run 상태

- `run_inst_fef2a6b485b04b84af3f_2`: `failed`, `verification=failed`, `acceptance=rejected`, `can_report=false`, 비용 **$0.64**.
- problems: `task_failed:w04,w05,w07,w09,w10,w11,w12,w13,v01,v03,v04,v05,v06,v07,v08,v09,v10,v11,v12,v13`, 2 blocked scope violations.
- foreign changes(다른 프로세스/세션 변경으로 기록): `tests/verifier-loop-v3/evidence/w3-core-results.json`, `w3-core-summary.md`, `w3-e2e-results.json`, `w3-e2e-summary.md`, `w3-forbidden-grep.txt`, `w3-legacy-results.json`, `w3-legacy-summary.md`, `w3-node-check.txt`, `w3-summary.md` (9개).
- 체크리스트: `verify-02.md`(PASS), `verify-03.md`(PASS), `verify-11.md`(PASS) 내용 있음. 나머지는 빈 파일 또는 미작성.

### 8.2 이번 Run이 수정/생성한 파일 (작업자 보고·저널 기준)

수정:
- `.opencode/plugins/verifier-engine/journal.mjs` (w01)
- `.opencode/plugins/verifier-engine/lease.mjs` (w02)
- `.opencode/plugins/verifier-engine/plugin-hooks.mjs` (w03)
- `.opencode/plugins/opendeepwiki-agent-autostart.js` (w08)

신규:
- `.opencode/plugins/verifier-engine/test/journal.scoped.test.mjs` (w01)
- `.opencode/plugins/verifier-engine/test/lease.cleanup.test.mjs` (w02)
- `.opencode/plugins/verifier-engine/test/plugin-hooks.cache.test.mjs` (w03)
- `.opencode/plugins/opendeepwiki-agent-autostart.test.mjs` (w08)
- `scripts/repro-vs-lookup.mjs` (w03)
- `scripts/repro-autostart.mjs` (w08)
- `scripts/verifier-engine-maintenance.mjs` (w06)
- `scripts/verifier-engine-maintenance.test.mjs` (w06)
- `.opencode/state/odw-vs-fix-2026-12-21/repro/lookup-baseline.json` (w03)
- `.opencode/state/odw-vs-fix-2026-12-21/repro/lookup-after.json` (w03)
- `.opencode/state/odw-vs-fix-2026-12-21/repro/autostart-baseline.json` (w08)
- `.opencode/state/odw-vs-fix-2026-12-21/repro/autostart-after.json` (w08)
- `.opencode/state/odw-vs-fix-2026-12-21/odw/probe-attach.mjs`, `probe-attach2.mjs`, `probe-attach3.mjs` (w09)
- `.opencode/state/odw-vs-fix-2026-12-21/odw/repo/**` (w09가 clone한 OpenDeepWiki 소스 전체. 큰 디렉터리)
- `.opencode/state/verifier-team-odwvsfix-20261221/verify-01.md` ~ `verify-13.md` (w14 생성, 02/03/11은 검증자가 작성)

### 8.3 `git status --porcelain` 관찰값 (2026-12-21, 이 백업 작성 직전)

```
 M .opencode/plugins/opendeepwiki-agent-autostart.js
 M .opencode/plugins/verifier-engine/journal.mjs
 M .opencode/plugins/verifier-engine/lease.mjs
 M .opencode/plugins/verifier-engine/plugin-hooks.mjs
 M AGENTS.md
 M README.md
 M docs/01-model-and-versions.md
 M docs/2026-11-27-ubuntu-port.md
 M scripts/deploy/manifest.json
 M scripts/install-opendeepwiki-agent.ps1
 M scripts/install-opendeepwiki-agent.sh
?? .opencode/plugins/opendeepwiki-agent-autostart.test.mjs
?? .opencode/plugins/verifier-engine/test/journal.scoped.test.mjs
?? .opencode/plugins/verifier-engine/test/lease.cleanup.test.mjs
?? .opencode/plugins/verifier-engine/test/plugin-hooks.cache.test.mjs
?? docs/2026-12-18-tool-execution-aborted-round3-plan.md
?? docs/evidence/
?? issue/
?? scripts/patches/
?? scripts/repro-autostart.mjs
?? scripts/repro-vs-lookup.mjs
?? scripts/verifier-engine-maintenance.mjs
?? scripts/verifier-engine-maintenance.test.mjs
?? scripts/verify-opendeepwiki-agent.ps1
?? tests/verifier-loop-v3/evidence/
```

주의: `AGENTS.md`, `README.md`, `docs/01-model-and-versions.md`, `docs/2026-11-27-ubuntu-port.md`, `scripts/deploy/manifest.json`, `scripts/install-opendeepwiki-agent.ps1/.sh`, `docs/2026-12-18-...`, `docs/evidence/`, `issue/`, `scripts/patches/`, `scripts/verify-opendeepwiki-agent.ps1`는 이번 2차 Run 작업자 보고에 등장하지 않는다. 이전 세션의 미커밋 변경일 가능성이 크므로 이번 Run 소유로 단정하지 않는다.

### 8.4 주요 로그·저널 경로

- Run 저널: `C:\Users\SiuSiu\.local\share\opencode\verifier-engine\715d2728b7dd\run_inst_fef2a6b485b04b84af3f_2.jsonl` (3,266줄)
- 엔진 로그: `C:\Users\SiuSiu\.local\share\opencode\engine-plugin.log` (34,077줄)
- OpenCode 로그: `C:\Users\SiuSiu\.local\share\opencode\log\opencode.log` (19,752줄)
- 1차 감사 보고서: `.opencode/state/opencode-perf-audit-2026-12-21/`
- 2차 재현/작업: `.opencode/state/odw-vs-fix-2026-12-21/`
- 2차 체크리스트: `.opencode/state/verifier-team-odwvsfix-20261221/`

---

## 9. 남은 작업과 재개 절차 (VS 없이)

### 9.1 남은 Verifier-Sisyphus 작업

1. **w04** — `core.mjs` recover 스택 안전화(`push(...)`/`Math.max(...)` → 루프/reduce), `restoreFromJournal` 인덱스/`loadRun` 전환, `scripts/repro-vs-journal.mjs` + `repro/journal-{baseline,after}.json`, `test/core.recover-stack.test.mjs`.
2. **w05** — `verifier-engine.js` scoped/observer/lazy 초기화, 첫 VS 도구 호출 승격, `scripts/repro-vs-child-init.mjs` + `repro/child-init-{baseline,after}.json`, `test/entry.lazy-init.test.mjs`.
3. **w07** — `node tests/verifier-loop-v3/w3-harness.mjs` 18/18 + `node --test .opencode/plugins/verifier-engine/test/` 통과, 회귀 수정.
4. 남은 검증: C1, G1~G5(G3~G5는 w04/w05 산출물 필요), C4, G7, C5, G8.

### 9.2 남은 OpenDeepWiki 작업

1. **w09** — `OpenCodeAttachServerPool`/`OpenCodeAttachServer`/`OpenCodeAttachServerLease`, `AgentCliToolBridge` 함수 재바인딩, 도구 없는 프로필 공유 서버·도구 프로필 전용 워커(동시 호출 상한 없음), timeout/cancel 시 워커 교체, 유휴 TTL, `OpenCodeAttachServerPoolTests`, `scripts/repro-odw-attach.mjs`, `repro/odw-baseline.json`, 패치 파일 갱신.
2. **w10** — `OpenCodeCliAdapter` `--attach`, `CliAgentChatClient` 공유/전용 acquire·바인딩·release·fallback, `AgentFactory`/DI 싱글턴, 테스트.
3. **w11** — 설치 트리에 패치 적용, `dotnet build`/`dotnet test --filter FullyQualifiedName~OpenCodeAttachServerPoolTests`, `repro/odw-after.json`.
4. **w12** — 정식 설치 경로(`scripts/install-opendeepwiki-agent.ps1 -Ref e4068d0...` 또는 `deploy-all.ps1 -Only opendeepwiki-agent`)로 재빌드·재기동, RuntimeCheck, 실제 CLI 재현.
5. **w13** — `SUMMARY.md`(baseline/after, 변경 파일, 검증 증거, 롤백, 미해결).
6. 정리: `.opencode/state/odw-vs-fix-2026-12-21/odw/repo` 큰 clone 재사용 또는 삭제.

### 9.3 새 작업: ECONNREFUSED 자동 감지·재기동

- 호스트 서버 소실 시 자동 재기동/세션 재개 설계·구현.
- 이름 기반 `opencode` 프로세스 종료 금지 규칙을 모든 스크립트·가드에 반영.
- probe는 자신이 띄운 PID만 종료. `opencode serve`는 별도 포트·임시 디렉터리에서 실행.
- TUI 재연결 루프(197회, 98분)를 자동 복구로 전환. `opencode-supervisor`/watchdog 연결 여부 점검.
- 서버 재기동 후 verifier-engine이 interrupted 처리한 task를 어떻게 재개할지 정책 정리.

---

## 10. 부록

### 10.1 재현 JSON 원문

`repro/lookup-baseline.json`:
```json
{
  "phase": "baseline",
  "generatedAt": "2026-12-21T06:04:29.266Z",
  "scenario": "createHooks({runtime.sessionInfo throws}).ensure(sid) x100 sequential",
  "ensureCalls": 100,
  "lookupCalls": 100,
  "logCalls": 100,
  "failOpen": true,
  "sampleLog": "session lookup failed for ses_lookup_fail: lookup boom",
  "registered": [],
  "expected": { "baseline": { "lookupCalls": 100, "logCalls": 100 }, "after": { "lookupCallsMax": 2, "logCallsMax": 2 } }
}
```

`repro/lookup-after.json`:
```json
{
  "phase": "after",
  "generatedAt": "2026-12-21T06:13:24.607Z",
  "scenario": "createHooks({runtime.sessionInfo throws}).ensure(sid) x100 sequential",
  "ensureCalls": 100,
  "lookupCalls": 1,
  "logCalls": 1,
  "failOpen": true,
  "sampleLog": "session lookup failed for ses_lookup_fail: lookup boom",
  "registered": [],
  "expected": { "after": { "lookupCallsMax": 2, "logCallsMax": 2 } }
}
```

`repro/autostart-baseline.json`:
```json
{
  "generatedAt": "2026-12-21T06:06:06.169Z",
  "mode": "baseline",
  "pluginPath": ".opencode/plugins/opendeepwiki-agent-autostart.js",
  "pluginSha256": "0f53b53ff32142c2193c3470f4ab50f78fde4b0c697fefe108fba2bedfdcf079",
  "scenario": { "concurrentProbes": 5, "staleTmpSeeded": true, "commit": "e4068d0fb3aff95c1ea81bcb0547af3fee040305" },
  "metrics": { "requests": 10, "healthRequests": 5, "versionRequests": 5, "writes": 5, "tmpAfter": 1, "statusState": "ready_reused", "statusOk": true, "elapsedMs": 71 },
  "checks": { "baselineReproduced": true },
  "pass": true,
  "failures": []
}
```

`repro/autostart-after.json`:
```json
{
  "generatedAt": "2026-12-21T06:13:35.353Z",
  "mode": "after",
  "pluginPath": ".opencode/plugins/opendeepwiki-agent-autostart.js",
  "pluginSha256": "183b99f057f71aee63408c91ddd70bbd6174888681e1975bacaa3ef2f3857a24",
  "scenario": { "concurrentProbes": 5, "staleTmpSeeded": true, "commit": "e4068d0fb3aff95c1ea81bcb0547af3fee040305" },
  "metrics": { "requests": 2, "healthRequests": 1, "versionRequests": 1, "writes": 1, "tmpAfter": 0, "statusState": "ready_reused", "statusOk": true, "elapsedMs": 40 },
  "checks": { "baselineReproduced": true, "afterCriteriaMet": true },
  "pass": true,
  "failures": []
}
```

### 10.2 핵심 로그 발췌

- `opencode.log:17974-17981`:
```
2026-12-21T06:13:48.758Z INFO  tui event stream health ... lastEventAt=1797833628748 lastEventAgeMs=10
2026-12-21T06:13:49.552Z WARN  tui event stream error ... ECONNRESET: The socket connection was closed unexpectedly
2026-12-21T06:13:49.553Z WARN  tui event stream disconnected; reconnecting ... backoffMs=1000 attempt=1
2026-12-21T06:13:50.588Z INFO  tui event stream connecting ... url=http://127.0.0.1:4310 attempt=1 connection=2
2026-12-21T06:13:50.592Z WARN  tui event stream error ... ECONNREFUSED: Unable to connect
```
- `engine-plugin.log:34075-34077`:
```
2026-12-21T04:45:41.932Z plugin init directory=C:\Users\SiuSiu\Desktop\work\opencode-config ... generation=392
2026-12-21T07:52:02.400Z plugin init directory=C:\Users\SiuSiu\Desktop\work\opencode-config ... generation=303
2026-12-21T07:52:22.527Z plugin init directory=C:\Users\SiuSiu\Desktop\work\nexen_claude ... generation=34
```
- journal `run_inst_fef2a6b485b04b84af3f_2.jsonl` seq 9277 / 9280-9287:
```
{"seq":9277,"t":1797833628893,"kind":"attempt.tool","attempt":"att_inst_fef2a6b485b04b84af3f_27","running":true,"name":"bash"}
{"seq":9280,"t":1797839522386,"kind":"attempt.ended","attempt":"att_inst_fef2a6b485b04b84af3f_27","how":"interrupted"}
{"seq":9281,"t":1797839522388,"kind":"signal","task":"w09","signal":"interrupted","note":"w09 was running when the server stopped"}
```
- journal seq 9325-9326:
```
run.state: failed, verified:false, verification:failed, acceptance:rejected, can_report:false
signal run_done: failed: task_failed:w04,w05,w07,w09,w10,w11,w12,w13,v01,v03,v04,v05,v06,v07,v08,v09,v10,v11,v12,v13, 2 blocked scope violations
```

### 10.3 체크리스트 상태

| 파일 | 상태 |
|---|---|
| verify-01.md | 빈 파일 (C1 미검증) |
| verify-02.md | PASS (C2) |
| verify-03.md | PASS (C3), task interrupted |
| verify-04.md ~ verify-10.md | 빈 파일 또는 미작성 |
| verify-11.md | PASS (G6), task interrupted |
| verify-12.md ~ verify-13.md | 빈 파일 또는 미작성 |

### 10.4 경로 표기

- 저장소 루트: `C:\Users\SiuSiu\Desktop\work\opencode-config`
- OpenCode 데이터: `C:\Users\SiuSiu\.local\share\opencode`
- OpenDeepWiki 설치: `C:\Users\SiuSiu\.opendeepwiki-agent`
- 포크: `C:\Users\SiuSiu\Desktop\work\opencode-bun144-thinking-effort`
- 이 문서: `docs/2026-12-21-vs-odw-work-backup.md`
