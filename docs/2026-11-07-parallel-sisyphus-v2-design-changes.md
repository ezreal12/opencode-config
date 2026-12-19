# Parallel-Sisyphus v2 설계 수정 내역 (2026-11-07)

정본: `docs/2026-11-06-parallel-sisyphus-v2-design.md`. 이 문서는 "무엇이 왜 바뀌었는가"만 모은 변경 기록이다.
사실 근거: `docs/evidence/2026-11-07-ps-v2-gates-r4/` 아래 g19-abort, g20-g21, g22-fork-token-guard, g23-pause-wait, g24-messageid. 시험용 코드는 `.worktrees/prototype-ps-v2-gates/prototypes/ps-v2-gates/`(커밋하지 않음).

## 1. 바뀐 이유

1. 이전 구현은 조상이 손자에게 직접 지시하고 자식이 형제를 볼 수 있었다. 설계가 이 부분에 침묵했다(사용자 지적).
2. 사용자 요구(2026-11-07)가 설계의 가장 큰 변경이 됐다.
   - 자기 부모·자기 자식하고만 양방향으로 소통한다. 손자에게 할 말은 손자의 부모에게 한다.
   - 자식은 완료·단계 진행·문제를 부모에게 반드시 보고한다. 전달은 보장되고 부모는 폴링하지 않는다.
   - 자손이 있는 에이전트는 자기 하위 트리 전체의 현황과 작업 시간을 필요할 때 볼 수 있다. 부모·형제 정보는 볼 수 없다.
   - 최상위의 통제권은 더 강해야 한다. 이 추가 기능은 에이전트가 필요하다고 판단할 때만 쓴다.
3. 사용자가 모든 추천안을 수락했다(Q1~Q13). 이후 결정 21~31은 `/goal` 위임에 따라 추천안으로 확정했다.

## 2. 설계서에서 바뀐 곳

| 곳 | 변경 |
|---|---|
| 5.24 (신설, 정본) | 5.24.1~5.24.19. 원칙·범위표, 보고와 전달, 통제 동작, 전파·주인 종료·예산, 에스컬레이션, 상속, 조회, 넘겨받기, 사람 개입, 지휘 Task 동작, 일시정지 절차, **전달 확인(13)**, **슬롯 계산(14)**, **통제 규칙 충돌 정리(15)**, **위협 모델(16)**, **보강 규칙(17)**, **소유자 없는 Run(18)**, **도구 인자·오류 코드(19)** |
| 5.3 / 5.4 / 5.5 | 도구 표(`ps_view`에 `after`), 스키마(`milestones`, 지휘 Task `write_scope`, 새 거부 규칙), Run 상태(frozen, orphaned, paused 두 종류)와 전이 |
| 5.6 ~ 5.9 | 깨움 등급, `delivered`를 일지 전용으로 변경, 슬롯 상한을 리프 기준으로 변경, busy 부모는 `noReply` |
| 5.14 ~ 5.20 | 범위별 감사·입력, 일지 보호(fsync, `activity_summary`), 넘겨받기 규칙 |
| 6장 | 결과 4차(G19), 결과 5차(G22~G24), 남은 가정 A1~A12 |
| 7장 | 단위 테스트 행 대폭 추가, 결정적 드라이버 D1~D4, 불변 조건 I1~I13과 "행동 관찰" 분리 |
| 10장 | 결정 8~31 |
| 11장 | 추적표 U5~U9 정직화(단계 보고는 사후 표시, 손자 하나만 멈추는 수단 없음) |
| 상태 표기 | "Validated"는 5.24 이전 규칙에 한함. "7장 시나리오 전부 통과" 문구 삭제 |

## 3. 결정 8~31

| 번호 | 결정 |
|---|---|
| 8~19 | 사용자가 추천안을 수락한 소통·통제·조회 규칙(보고 등급, 독촉, 단계 보고, 에스컬레이션 120초, 상속, 하위 트리 전파, 주인 종료 동결 등). 정본은 5.24 |
| 20 | 일시정지는 즉시 중단 후 같은 세션 재개(G19) |
| 21 | 최상위 Run 넘겨받기는 `ps_start` 결과의 Run 토큰·호출 ID로 소유자의 포크를 확인(G22로 동작 확인) |
| 22 | PS 자식의 포크: guard가 자식 프로필 전체를 직접 집행, 세션 id·복사된 메타데이터·`parentID` 사슬로 알아봄(G22) |
| 23 | 부모는 자기 Run 진행 중에는 턴을 끝내지 않고 `ps_wait`를 이어 감(G20) |
| 24 | E2E는 `opencode serve` + `opencode run --attach`(G20, G23) |
| 25 | 전달 확인: 두 단계 기록, 수신 확인 뒤에만 전달됨, 재전송은 새 `messageID`로 30·60·120초 간격 최대 5번(G24) |
| 26 | 슬롯: 15개는 리프(하위 Run 없는 일하는 Attempt) 기준, 대신 `max_live_sessions` 45 |
| 27 | 통제 규칙 충돌 정리(`stop`·`cancel`은 동결 아님, `paused`는 재시작 뒤 유지, 예산은 새 시작만 막음 등) |
| 28 | 위협 모델: 자식은 협조적 LLM으로 가정, 알려진 구멍과 한계를 표로 명시 |
| 29 | 소유자 없는 Run은 `orphan:true`로 넘겨받음 |
| 30 | 결정적 드라이버 시나리오 D1~D4로 규칙 커버리지 보장, LLM 시나리오는 스모크 |
| 31 | 전달 보장 범위는 "서버와 소유 세션이 살아 있는 동안 소유자의 컨텍스트에 최소 한 번" |

## 4. 검증에서 확인된 사실과 설계 영향

| 게이트 | 사실 | 설계 영향 |
|---|---|---|
| G19 | 서버에 턴을 죽이지 않는 멈춤이 없다. 중단 뒤 같은 세션 재개는 기록이 유지된다. 중단 오류에는 중단한 쪽이 없다. 권한 대기 중 중단하면 요청이 남고 늦은 `once`가 명령을 실행한다 | 결정 20, 5.24.12 |
| G20 | 일반 `opencode run`은 루트가 idle이 되면 수십 ms 안에 서버·플러그인과 함께 끝난다. 이후 깨움은 사라지고 일하던 자식이 중단된다(2건). 서버가 살아 있으면 idle 루트도 깨워진다 | 결정 23·24, I11·I12 |
| G21 | 서버는 포크 계보를 기록하지 않는다. 포크는 `parentID`·권한이 없는 최상위 세션이다 | 결정 21·22 |
| G22 | 토큰 증명은 전체·시점·포크의 포크에서 일치하고 호출 이전 포크·무관한 세션·글로 쓴 토큰에서는 일치하지 않는다. 포크 세션에서 훅이 호출되어 막을 수 있다. `task` 자식은 메타데이터를 물려받지 않는다 | 5.24.9, 결정 22 보완 4가지 |
| G23 | 3단 트리가 약 1.4~1.5초에 완전히 멈추고 이후 새 활동 0건(34개 세션). 중단 반환 전 0.3~1.4초 동안 도구가 시작될 수 있다. 대기 중 부모의 조기 해제 0ms, 사건 5개 순서 보존, 6분 대기 도구 정상, `attach`에서 루트 종료 뒤 150.7초 후 보고가 쉬는 루트를 깨움. 깨움 프롬프트만 보내면 부모가 `ps_wait`에 갇힐 수 있음(96.8초, 70.3초) | 5.24.12 변경 3가지, 5.24.13 "대기열과 프롬프트를 함께" |
| G24 | 서버는 `msg`로 시작하는 `messageID`를 그대로 저장하고 어시스턴트 `parentID`가 이어진다. 같은 ID 재전송은 병합되어 응답이 나오지 않는다. 쌓인 여러 건 중 마지막만 `parentID`로 연결된다. 204는 저장 전이다. 사람 ESC와 감독자 `abort`는 서버에서 구분되지 않는다 | 5.24.13 ack 조건·사람 구분·재전송 규칙 |

## 5. 적대적 리뷰 기록

리뷰는 설계서를 읽기 전용으로 검토하는 독립 서브에이전트가 했고, 지적은 원문과 대조한 뒤에 반영했다. 설계서 안의 리뷰 라벨(B1~B7, M1~M31, m1~m9, A1~A19)은 아래 라운드의 지적 번호다.

| 라운드 | 판정 | 주요 지적(처리) |
|---|---|---|
| 1차 (5.24 신설 직후) | REVISE | 소유자 종료 동결, 단계 보고 강제, 소유권 재정의, E2E 판정 이분화 등 → 5.24.5, 5.24.3, 결정 12~19로 반영 |
| 2차 (`B1~B3`, `M1~M31`, `m1~m9`) | REVISE | 슬롯 교착, "전달됨=보냄" 문제, 자식의 부수 채널(일지·DB·HTTP), 옛 `adopt` 문장 잔존, `stop`과 일시정지 충돌, 재시작 시 `paused`, 예산 모순, 검증 표기 과장 등 → 5.24.13~18과 직접 수정으로 반영 |
| 3차 (`A1~A19`, `B`, `C`, `D`, `E`) | REVISE | 아래 6장 참고 |

3차에서 반영한 것: 재전송 상한·백오프, `delivered` 일지 전용화, 순서 규칙 통일, 보고를 버리는 병합·상한 제거, 여러 Run 소유자의 대기, 슬롯 판정을 "진행 중인 하위 Run 유무"로 통일, 에스컬레이션 종류·이름공간·해소 행, Run 상태 모델(frozen, orphaned), 일시정지 겹침(항목 집합), 상태 줄 형식·작업 시간 정의·쪽 넘김, `verify` 프로필의 허용 목록 순서, 시계·재시작, `stop` 전파 시간, `abort_requested` 일반화, 시작 중 경쟁, `orchestrate` 도구 실행 시간, 소유자 없음 표시 조건, 일지 `activity_summary`·fsync, 게이트 주장 문구 정정, 불변 조건 I1·I3·I6·I7·I8·I11 보정, 누락된 시험 행·드라이버 보정, 예산 시험 행 모순 정리, 도구 인자·오류 코드 표(5.24.19), 전달 보장 범위(결정 31), 추적표 문구.

## 6. 구현 불가능한 요구는 없다. 남은 한계와 미검증 가정

사용자 요구 중 어떤 방법으로도 구현할 수 없는 것은 없었다. 다만 증거 없이 기대는 부분이 남아 있고, 설계서 6장 "남은 가정"에 적었다.

**한계(설계에 명시)**
- 전달 보장은 "서버와 소유 세션이 살아 있는 동안 최소 한 번"이다. 일반 `opencode run`에서 루트가 쉬면 프로세스가 끝나므로 결정 23(턴 종료 금지)과 24(`attach`)에 기댄다.
- 자식은 협조적인 LLM이라고 가정한다. 악의적인 자식이 서버 HTTP를 직접 부르는 것은 `shell.env` 훅이 비밀번호를 지울 수 있을 때(A4)만 막고, 아니면 사후 DB 대조(I1·I2)로 잡는다.
- 포크 확인은 실수 방지 장치이고 보안 경계가 아니다.
- 서버에 일시정지 기능이 없어 "중단 후 같은 세션 재개"로 대신한다. 모델이 중단된 명령을 다시 하는 정도는 1개 모델·작은 표본으로만 확인했다.
- 최상위가 손자 하나만 골라 멈추는 수단은 두지 않는다(결정 11).
- 단계 보고는 사후에 누락을 표시하며 강제 거부는 아니다(결정 16).

**미검증 가정(구현 첫 단계에서 확인)**
- A4 `shell.env`로 자식 셸의 서버 비밀번호 제거, A5 연결 명령 거부 순서, A6 감독자 상태의 서버 프로세스 공유, A7 G2b·G18 단일 관찰 기반 값, A8 일시정지 세션과 omO 이어서 하기 훅, A9 mnm 훅의 실제 차단, A10 자동 압축 뒤 `ps_start` 도구 파트, A11 6분 초과 대기·15개 동시 일시정지·TUI 경로, A12 TUI 사람 메시지·TUI ESC·실제 제공자의 `retry` 상태.
- 5.24 규칙 전체는 아직 코드도 테스트도 없다. 이전 구현(워크트리 `.worktrees/ps-v2-impl`, 단위 테스트 363개, 커밋 안 함)은 조상 통제 모델이라 새 설계와 맞지 않는다.

## 7. 구현 착수 전 상태

- 설계서 형식 검사: 절 참조 끊김 0, 사용자 이야기 70개 연속, 추적표 누락 0.
- 구현 계획: 모듈 경계 계약서 → 병렬 구현(코어 / 도구·렌더러·프롬프트 / 하네스·시나리오·드라이버) → 통합 → 결정적 드라이버 D1~D4와 LLM 스모크 M1~M4. 사용자 승인 후 시작한다.

## 8. 2026-11-08 추가 변경

배경: 2026-11-08 적대적 검토(체크리스트 대 설계, 소스 대 설계 3갈래)의 지적 통합본은 `docs/2026-11-08-review-findings.md`다. 사용자가 "전부 개선하고 보고하세요"라고 지시했다. 그래서 통합본의 결정 DEC1~DEC4를 **추천안으로 적용**했다. 사용자는 아래 어느 줄이든 되돌릴 수 있다. 되돌린 줄은 이 절에 적힌 "전 → 후"의 전으로 돌리면 된다.

원칙은 둘이다. ① 구현이 설계보다 나은 곳(구현자가 먼저 넣은 유효한 규칙)은 설계에 적었다. ② 구현이 설계와 달라서 틀린 곳은 설계를 약하게 하지 않고 코드가 설계를 따르게 했다(8.4).

### 8.1 설계서에서 바뀐 곳

표기: 모든 새 문장에는 `(2026-11-08, 사용자 '전부 개선' 지시로 추천안 적용)` 표지가 붙어 있다. 근거 열의 DEC는 결정 번호, 알파벳 번호는 통합본의 지적 번호, F/R/N은 구현 로그(`INTEGRATION-LOG.md`)의 번호다.

| 절 | 전 → 후 | 이유 · 근거 |
|---|---|---|
| 상단 상태 | 2026-11-07 판 상태만 → 2026-11-08 검토 반영 문장 추가 | 이력. 이 절을 가리킨다 |
| 5.3 `ps_report` | `done` 거부 사유가 산출물 없음·하위 Run 진행 중 → `verify` Task가 선언 명령 실행 증거 없이 처음 `done`하면 `verify_commands_missing`으로 한 번 거부, 두 번째는 수락 | 구현 F3-1이 먼저 넣은 규칙. DEC2 |
| 5.3 `ps_ask` | `ps_ask(question, options?, timeout_s ≤ 900)` → `ps_ask(text, about?)`, 대기 시간 기본 600초 고정 | 5.3과 5.24.19가 충돌했다. 5.24.19로 정리. 구현은 600초 고정(C10) |
| 5.5 Run 일시정지 두 종류 | `paused_control` = 부모의 `pause` 또는 동결 → 일시정지된 Task의 **하위 Run**에만 붙고 그 Task를 가진 Run은 `running`. 동결은 별도 `frozen` | B7. 구현이 의도한 동작을 문구로 확정. 5.5의 "동결" 문구는 `frozen` 상태 정의(같은 절)와 겹쳐 있었다 |
| 5.6 참고 사건 | 참고 사건 8종 → `control_unseen` 추가 설명(60초, 모델 호출 안·`ps_ask` 대기 사정 표시, 중단 안 함). 일지 `control.unreachable`(재전송 5번 소진) | A11·B15. 구현 F1-6, F2-2, F4-3 |
| 5.9 서버 전체 상한 | Task 총수 30개 이하 → 감독자가 통합 단계에서 더하는 `verify` Task(`integration` 표시)는 `max_tasks_total`에 세지 않음 | B17. 구현 F2-10(문서화된 결정 2) |
| 5.11 | 읽기 허용 목록이 `git status/log/diff/show`, `rg`, `ls`, `cat` → `grep`, `head`, `tail`, `wc`, `git remote -v`, `git branch --show-current`·`--list`, `git rev-parse`, `git config --get` 추가. `git --no-pager <읽기 명령>`은 정규형으로 판정·되쓰기. 메타문자 deny와 `--output`·`--pre`·`git -c` deny는 유지. 거부 문구가 걸린 규칙과 허용 형태를 알림 | B19. 구현 F3-3, F4-6, F2-16. 실제 읽기 git이 거부되던 오탐 제거 |
| 5.14 막힌 위반 | 구현자가 먼저 넣은 문장("guard가 막은 범위 위반은 Run을 실패시키지 않는다") → **유지**하고 "정보로만 남고 에스컬레이션하지 않는다(5.24.6)"를 더함 | DEC1. 막힌 도구 호출은 작업 트리에 흔적을 남기지 않으므로 Run을 실패시킬 근거가 없다. F1-1, F2-7 |
| 5.14 `audit_ignore` | 기본값 `["undefined/**"]` → 기본값 `[]`. E2E 하네스가 격리 `HOME`과 `PS_LIMITS_JSON=["undefined/**"]`를 주입 | DEC1. 사용자의 전역 플러그인이 `HOME` 없이 `undefined/...`를 쓰는 환경 결함을 설계 기본값으로 박으면 실제 결함도 가린다. F3-5의 기본값을 되돌림 |
| 5.14 결과 상태 | 검증 정의 없음만 `done_unverified` → 선언 명령의 실행 증거가 모자라도 `done_unverified`. 검증자가 `failed`를 보고하거나 범위 위반이 남으면 `failed` | DEC2, B8, B10. F1-4, F3-1, F4-1 |
| 5.14 검증 증거 (신설) | 없음 → 선언 명령은 **정상 시작 + 종료 코드 0**인 bash 도구 파트가 있을 때만 "실행됨". 이유별 분류 `not_started`·`failed_exit`·`missing`, 보고 필드 `ran_instead`·`denied_cmds`. 판정 `passed`/`unverified`, Run `done_unverified`. 검증자 불합격은 `ps_report kind=failed`로만 판정 | DEC2. 구현 F1-4, F3-1, F4-1 + B8(PowerShell 5.1 `&&` ParserError가 증거로 인정되던 결함) |
| 5.14 검증 Task | 없음 → 계획 중간의 `verify` 프로필 Task는 Run의 `verify_result`를 내지 않음(조용한 `verify_progress`). `ps_plan` 경고 3개(`verify_task_and_plan_verify`, `verify_command_undeclared`, `verify_command_shell_syntax`). verifier가 둘이면 서로의 보고 본문 대신 산출물만 입력 | 구현 F2-10, F4-6, F2-12 + B8 |
| 5.24.3 참고 사건 | `report_overdue`·`intervened`까지 → `control_unseen` 추가 | 5.6과 같은 이유 |
| 5.24.4 | 일지 `from`·`to` 한 문장 → 하향 통제 일지 기록 단락 신설(`control.queued`·`control.rejected`·`control.seen`·`control.moot`, 고정 문구의 `purpose`) | A11. 구현 F1-6, R-3, F3-2. E2E 불변 조건 I1의 근거가 되는 기록이라 설계에 적었다 |
| 5.24.6 해소 표 | 행 8개 → 행 2개 추가(자식 자신의 `done`·`failed`·`reply`·Attempt 종료가 그 자식의 열린 `blocked`·`conflict`·질문을 해소, `interrupted`는 제외 / 의미가 없어진 원인은 `moot`으로 버림). "범위 위반"을 "실행된 것"으로 한정. guard가 막은 위반은 추적·상향 안 함. 에스컬레이션 문구가 `#seq`와 요약을 이름으로 적음 | B16. 구현 R-6, F2-7 |
| 5.24.7 상속 | 표 5줄 → `constraints.rules` 행 추가(조상 규칙 원문 그대로 앞에 붙이고 하위는 더하기만, 다시 쓴 규칙은 옆에 더해짐). 깊이·총수 행에 "상한을 올리는 입력은 `constraint_relaxed`". 지휘 Task에 `write_scope`가 없을 때의 거부는 `write_scope_outside_parent`이고 문구로 구분. 최상위 `forbid_commands`도 `*패턴*` 포장. 포장의 한계(`rm *` → `confirm foo`)를 적음 | B14, B13, B12. 구현 F3-4, F1-5 |
| 5.24.8 `status` | 끝난 노드는 처음부터 합계 한 줄 → 4,000자 안에서는 개별 한 줄, 넘으면 가장 오래된 것부터 접고 `after=` 안내. 깊이는 절대 깊이(루트 d0). 하위 Run이 없으면 "아직 하위 Run 이 없다" | DEC3, A10. 구현 F2-6, F2-15 |
| 5.24.17 상태 형식 | 끝난 노드 합계 한 줄 → 5.24.8과 같은 규칙. 예의 `d2`가 절대 깊이임을 명시 | DEC3 |
| 5.24.12 항 4 | "Run은 `paused_control`이 된다" → "일시정지된 Task의 하위 Run이 `paused_control`이 되고 그 Task를 가진 Run은 `running`으로 남는다" | B7. 5.5와 같은 정정 |
| 5.24.16 위협 모델 | 표 4행 → 행 2개 추가: omO `non-interactive-env` 접두어 벗기기(**omO 5.1.10에 묶임**, 버전을 올리면 재확인), `PS_HIDDEN_DIRS`(**하네스 전용 옵션**, 기본값 아님) | B18, R-8. 구현 F1-3 |
| 5.24.18 | 소유 세션 삭제 시 `orphaned` 문장만 → 실측 보완 단락(서버가 소유자 삭제 때 자식 세션도 함께 지운다. 삭제만으로는 넘겨받을 Run이 생기지 않는다) | 구현 로그 D-9·N-1. 목록 밖 추가. 8.3 참고 |
| 5.24.19 | `ps_ask`에 기본 600초 명시. 오류 코드 7개 추가(`verify_commands_missing`, `ask_pending`, `question_required`, `text_required`, `target_not_allowed`, `node_not_found`, `invalid_milestone`). `ps_control text` 1,000자 초과는 `too_long`. `ps_plan` 경고 3개 나열 | C10, C11, A9, B10. `invalid_milestone`은 목록 밖 추가(A11) |
| 6장 남은 가정 | A12까지 → A13 추가(omO 접두어 문구가 5.1.10 관측과 같다) | B18의 의존을 가정으로 남김 |
| 7장 드라이버 | D1~D4 → **D5 추가**(바쁜 자식 통제, omO 접두어, 중첩 Run 범위 감사, 검증 증거). 3곳의 "D1~D4"를 D1~D5로 고침(결정 30 포함) | 구현 로그 "Driver D5". 드라이버가 실제로 있고 규칙 커버리지를 맡는다 |
| 7장 공통 불변 조건 | 담당 구분 없음 → "모든 시나리오(M1~M4, D1~D5)에서 판정. 면제는 열거된 것만" 규칙. 드라이버의 면제는 I8 `tool` 경로 하나만 열거 | 체크리스트 F1 |
| 7장 귀책 규칙 | 없음 → 귀책 M(모델)은 행동 관찰(I9, I12, `write` 프로필 bash 범위 밖 변경 등)에만. 사용자 요구에서 나온 불변 조건(I1·I2, I7·I8, I13 등) 위반은 원인이 모델이어도 귀책 P(플러그인) | 체크리스트 F2. 설계 7장에는 J1이라는 항목이 없어 이름은 쓰지 않았다 |

### 8.2 DEC1~DEC4에 기대는 줄 (사용자가 되돌릴 수 있는 곳)

| 결정 | 적용한 설계 줄 | 되돌리려면 |
|---|---|---|
| DEC1 막힌 위반은 Run을 실패시키지 않음, `audit_ignore` 기본 `[]` | 5.14 막힌 위반 문장, 5.14 `audit_ignore` 문장, 5.24.6 | 막힌 위반을 실패로 치려면 5.14 해당 문장과 5.24.6 마지막 단락을 지우고 `scope_violation`을 일반 위반으로 둔다. 기본값을 `["undefined/**"]`로 되돌리면 하네스의 `PS_LIMITS_JSON` 주입은 필요 없어진다 |
| DEC2 FAIL 글자 파싱 삭제, 실행 증거 유지, `verify_commands_missing` 유지 | 5.14 검증 증거 블록, 5.3 `ps_report`, 5.24.19 오류 코드 | `done` 본문 글자로 판정을 되살리려면 5.14 판정 항목과 5.5의 원칙 인용을 고쳐야 한다. 5.5 "LLM이 쓴 값은 상태 전이의 근거가 아니다"와 충돌하므로 권하지 않는다 |
| DEC3 끝난 노드 개별 표시 | 5.24.8, 5.24.17 | 두 절의 "끝난 노드" 문장을 이전 판(처음부터 합계 한 줄)으로 되돌린다 |
| DEC4 목록의 유효 12건을 설계에 반영 | 5.3, 5.6, 5.9, 5.11, 5.14, 5.24.6, 5.24.7, 5.24.8·17, 5.24.12, 5.24.16, 5.24.19 | 줄별로 위 표의 "전"으로 되돌린다 |

### 8.3 구현자가 먼저 넣어 설계에 채택한 것과 목록 밖 추가

- 채택(위 표에 있음): `verify_commands_missing` 1회 거부, 검증 증거 분류(`not_started`·`failed_exit`·`ran_instead`·`denied_cmds`), 중간 `verify` Task의 비-`verify_result`, 통합 `verify` Task의 `max_tasks_total` 예외, 읽기 허용 목록 확장과 `--no-pager` 정규화, 조상 규칙 원문 상속, `control.*` 일지 기록, 해소 보강과 `moot`, 끝난 노드 개별 표시, 절대 깊이, omO 접두어 벗기기, 막힌 위반의 비실패.
- 목록 밖이지만 위 규칙의 일부라 같이 적은 것: verifier 입력을 산출물로 한정(F2-12), 에스컬레이션 문구의 `#seq` 표기(F2-7), `invalid_milestone` 오류 코드(A11), 5.24.18 실측 보완(N-1), 드라이버의 I8 `tool` 경로 면제(D-4).
- **N-1 실측**: 서버가 소유자 세션을 지우면 자식 세션도 같이 지워진다. 그래서 "소유 세션 삭제 → 넘겨받을 Run"은 실제 서버에서 만들어지지 않는다. 이전 설계 문장은 틀렸다고 단정하지 않고 보완 단락으로 한계를 적었다. 사용자가 이 단락이 설계 범위 밖이라고 보면 지워도 된다.

### 8.4 설계를 약하게 하지 않고 코드가 설계를 따르게 하는 항목

다음은 설계 문구를 바꾸지 않았다. 구현이 설계와 달랐고, 다른 에이전트가 코드를 고치고 있다.

- 전달 순서: 등급 순 → seq 순(5.24.13). 구현의 "같은 Task의 오래된 사건을 앞으로 끌어올림"(F4-4)은 철회한다. 대기를 깨운 사건은 첫 반환에 반드시 들어간다.
- 프롬프트로 이미 알린 즉시 사건은 다음 `ps_wait`를 한 번 푼다(5.24.13 "깨움만 보내면 부모가 대기에 갇힌다"). 구현의 "알린 사건은 대기를 풀지 못함"(F4-4)은 철회한다. 구현 로그 끝의 "설계가 받아들일 결정"은 받아들이지 않는다.
- `stop`도 `ps_wait` 해제와 `ps_ask` 결과 전달 경로를 먼저 탄다(5.24.4 경로 2·3). `ps_ask`는 지시문·`paused`·`ended` 결과를 읽는다. `ps_control text`는 1,000자 초과면 `too_long`.
- 산출물 확인에 "Attempt 시작 이후 수정됨" 검사를 넣는다(5.14 항 2).
- `orchestrate` Task의 `write_scope`도 겹침 검사에 넣는다(5.4, 5.24.7).
- 검증 증거는 종료 코드 0과 정상 시작으로 판정한다(5.14 검증 증거). `done` 본문의 FAIL 글자는 증거가 아니다(DEC2).
- 그 밖에 통합본의 소스 지적(A3, A5~A8, B2, B6, C2~C4, C6~C7, C14~C17)은 설계에 이미 있는 규칙을 구현이 따르게 하는 일이라 이 문서에 따로 줄을 두지 않았다. 통합본이 근거다.

### 8.5 남은 열린 가정과 설계에 넣지 않은 것

**열린 가정**
- A13: omO 5.1.10의 접두어 문구에 guard가 묶여 있다. omO를 올리면 재확인이 필요하다.
- A4 보완 후보: 구현 실측에서 `shell.env` 훅의 `output.env`는 훅이 불릴 때 비어 있어 변수를 지우는 방식은 안 되고 빈 문자열로 덮어쓰기만 된다(IMPL-STATUS-C, 이번 단계에서 다시 재지 않음). 설계 A4와 5.24.16의 "지울 수 있다"는 그대로 두었다. 확정되면 고친다.
- 검증 증거의 `not_started` 판정에 쓰는 출력 문구 목록은 영어 PowerShell/bash 메시지 기준이다. 다른 로캘의 셸 메시지는 확인하지 못했다.
- `verify_command_shell_syntax` 경고의 조건(Windows, `SHELL` 없음, `&&`·`||`)은 PowerShell 5.1 관측에 기댄다.
- 실제 서버에서 아직 안 돌린 것: 실제 ESC로 `ps_wait` 중단, `max_live_sessions`(`session_limit`), 재개 프롬프트 재전송, `model_slow` 일지, `run:task` 대상의 실제 도구 경로, `PS_JOURNAL_DIR` 기본 경로.
- 5.3 `ps_ask`에서 `options`와 `timeout_s`를 없앤 것은 구현이 600초 고정이라는 사실에 맞춘 것이다. 도구가 `options`를 여전히 받는지는 확인하지 않았다.

**설계에 넣지 않은 구현자 제안(필요하면 후속)**
- F2-6 `node=`·`ps_control target=`의 `run:task` 표기, 코드에만 있는 오류 코드(`task_not_found`, `run_not_found`, `unknown_action`, `attempt_not_active`, `still_running`, `stale_attempt`, `attempt_ended`, `plan_not_found`, `no_pending_question`, `artifact_missing`, `paused`, `invalid_args`, `not_a_ps_session`).
- F2-13 보고 본문을 들여쓰기 없이 전달, F2-9 보고서·비용에 하위 Run 합산, F2-14 `attempt.model_slow` 일지, F1-2 실패 원인 표시, F4-5 wave 번호 1부터, F2-11 자식 프로토콜 꼬리말.
- N-2: 일시정지·동결된 Attempt가 리프 슬롯을 계속 차지한다(작은 `global_limit`에서 새 작업을 막을 수 있다). 5.24.14에 아직 없다.
- 체크리스트 쪽 요구(통합본 ①): 하위 트리 `stop`·`cancel`·`budget` 전파 단계(K5a~c)를 드라이버에 넣는 일은 하네스 작업이다. 설계 7장에 D5의 4항목만 적었고 K5 단계는 적지 않았다.
- 7장 단위 테스트 표에 이번 새 규칙의 행(예: `verify_commands_missing`, `control_unseen`)을 추가하지 않았다.

**깨끗하게 적용하지 못한 결정**: 없음. 다만 통합본 F2의 "J1"은 설계 7장에 없는 이름이라 귀책 규칙에는 쓰지 않았다.

### 8.6 2026-11-08 6차 수정 (실제 E2E 6차 결과, 확인된 결함 P-1·P1·P2·P3와 후보 3건)

근거: `.opencode/plugins/parallel-sisyphus/ROUND6-FINDINGS.md`(6차 증거 `e2e-out/6/`). 사용자 지시(2026-11-08)로 결함을 고친 것이며, 설계의 목적은 바뀌지 않는다. 아래 각 항목에 설계서의 어느 줄이 어떻게 바뀌었는지와 되돌리는 방법을 적었다. 코드 위치는 `.opencode/plugins/parallel-sisyphus/` 기준이다.

**8.6.1 바뀐 곳과 되돌리는 방법**

| # | 결함 | 설계서에서 바뀐 곳 | 코드 | 되돌리려면 |
|---|---|---|---|---|
| P-1 | `forbid_commands`가 `git -C blog push`·`git.exe push`·공백·따옴표·래퍼·연결 변형을 막지 못해 M4에서 실제 push가 일어남 | 5.24.7에 "금지 명령의 정규화" 항 추가. 5.24.16 표의 "허용 목록의 연결 명령" 행 끝에 한 구절 | 새 `cmdnorm.mjs`(`normalizedCommands`, `deriveForbidPatterns`). `core.mjs`: `profileRules`(파생 deny를 원래 패턴 앞에), guard의 `forbiddenVariant`, `noteToolDone`의 사후 스캔. 시험 `test/cmdnorm.test.mjs`, `test/core.fix6.test.mjs` P-1 | 5.24.7 항과 5.24.16 구절을 지운다. 코드는 guard의 "P-1 (round 6)" 블록 한 개, `noteToolDone`의 "P-1 (round 6): post-scan" 두 줄, `profileRules`의 파생 루프(원래 `for (const pattern of …) rules.push(deny("bash", pattern))`)를 되돌리면 된다. `cmdnorm.mjs`는 남겨도 쓰이지 않는다 |
| P1 | 대기 중이 아닐 때 프롬프트로 나간 지시를 자식이 나중에 `ps_wait`로 71초 막힘 | 5.24.4 전달 경로 2 아래에 "2b" 추가 | `core.mjs`: `unseenControl`, `wait()`·`ask()` 시작부. `tools.mjs`: `ps_wait`의 `res.note`, `ps_ask`의 `res.parentMessage` 문구. 시험 core.fix6 P1, tools.fix6 | 2b 항을 지우고 `wait()`·`ask()`의 "P1 (round 6)" 블록 두 개와 `unseenControl`을 지운다 |
| P2 | `done`이 정상 `Move-Item`으로 옮긴 산출물을 "Attempt 시작 뒤 수정되지 않음"으로 6번 거부. 워커가 mtime을 위조. 읽기·검증 Task의 디렉터리 산출물은 영원히 통과 못 함. 거부는 일지에 없었음 | 5.14 항 2 전면 교체(신선도는 `write`만, 시각은 `touched`, 거부 일지 `attempt.report_refused`, 경고 `artifacts_on_read_profile`) | 새 `fsport.mjs`(`touched`)와 엔트리 `parallel-sisyphus.js`의 fs 포트(`mtime` → `touched`; 코어는 옛 `mtime` 포트도 읽는다). `core.mjs`: `artifactState(path, since, fresh)`, `report`의 `mustBeFresh`, 거부 `emit`, 리듀서 `attempt.report_refused` → `att.reportRefusals`, `artifactsOnReadProfile`. `tools.mjs`: `artifacts` 인자 설명과 자식 프롬프트 문구 | 5.14 항 2를 이전 문장("존재하고 Attempt 시작 이후 수정됐는지")으로 되돌린다. 코드는 `mustBeFresh`를 항상 `true`로, `fs.touched` 대신 `fs.mtime`을 쓰면 이전 동작이 된다(거부 일지와 경고는 남겨도 무해) |
| P3 | `verify_result.task`가 v2 실패인데 v1을 가리킴 | 5.14 결과 상태 문단 끝에 한 문장 | `core.mjs` `maybeIntegrate`의 `failedVerifier` | 그 문장과 `failedVerifier` 줄을 지운다(`verifiers[0]` 사용) |
| 후보 | `ps_view comm`이 조상의 거부된 통제를 지휘 자식에게 보임 | 5.24.8 `mode=comm`에 한 문장 | `core.mjs` `commData(roots, caller)`의 `above` 필터 | 문장과 `above` 필터를 지운다 |
| 후보 | 출력 한도로 이월된 묶음 사건을 다음 `ps_wait`가 새 묶음 타이머만큼 또 기다림 | 5.24.13 "순서" 항에 한 문장 | `core.mjs` `carriedOver`(집합)·`waitReleasable`·`takeForWait` | 문장과 `carriedOver` 세 군데를 지운다 |

**8.6.2 이번 수정에서 정한 사항 (설계자 판단)**

- **P2 호스트 실측**: Windows 11/NTFS + Node에서 `Move-Item`과 `fs.renameSync`는 mtime·birthtime을 그대로 두고 ctime만 이동 시각으로 올린다. 복사는 birthtime을 복사 시각으로 올린다. `utimes`로 mtime을 위조해도 ctime이 올라간다. 그래서 `touched` = max(mtime, ctime, birthtime)이면 옮긴 파일이 신선하다고 판정되고, 위조는 막지 못한다(원래도 막으려는 검사가 아니다). 이 실측이 Linux에서도 같은지는 `test/fsport.test.mjs`가 해당 호스트에서 다시 확인한다.
- **P2 디렉터리**: 디렉터리의 `touched`는 자기 시각과 직계 항목 최대 500개의 시각 중 최대값이다. 항목이 하나도 추가·변경되지 않은 `write` Task의 디렉터리 산출물은 계속 거부된다.
- **P1 반복 상한 3**: 같은 지시로 `ps_wait`·`ps_ask`를 푸는 횟수를 3으로 제한했다(자식이 읽히지 않는 지시를 두고 즉시 반환을 되풀이하며 토큰을 쓰는 것을 막는다). 설계 지시에는 없던 안전장치다.
- **P1 `ps_ask`**: 즉시 반환하는 `ps_ask`는 질문을 부모에게 보내지 않는다(부모가 답할 수 없는 질문이 생기지 않게). 자식은 지시를 읽은 뒤 필요하면 다시 묻는다.
- **P-1 사후 스캔은 같은 정규화를 쓴다**: guard가 못 막은 변형을 사후 스캔이 새로 찾는 것은 아니다. 사후 스캔의 몫은 guard가 호출되지 않은 경로(훅 누락·실패)에서 **실행된** 금지 명령을 일지와 에스컬레이션으로 알리는 것이다. 더 느슨한(부분 수열) 매칭은 `git log --grep push` 같은 정상 명령을 위반으로 만들어 쓰지 않았다.
- **P-1 파생 권한 규칙의 과차단**: `*git -* push*`는 `git -C x log --grep push`도 막을 수 있다. 금지 패턴이 걸린 계획에서만 생기고, 5.24.7이 이미 인정한 "패턴은 좁게 쓴다"의 범위다.
- **설계 변경 아님**: 기본값과 상한, 상속 규칙, 에스컬레이션 규칙은 그대로다. 통합 감사의 산출물 재확인은 원래부터 존재만 봤다.
- 열린 점: `CONTRACT-v2.md`(다른 담당)에 새 일지 레코드 `attempt.report_refused`와 fs 포트 `touched`, `ps_wait`의 `note`, `ps_ask`의 `parentMessage` 필드를 적어야 한다.


---

## 7. 2026-11-09 전수조사 반영 (설계 §12)

2026-11-09에 OpenCode 1.19.3+minimax.2 실측, 24.7GB DB, omO 5.1.10, v2 e2e 증거를 대조한 결과를 설계에 반영했다. 정본은 설계서 §12와 체크리스트 §2.8·§3-Y·§11이다.

### 7.1 반영한 것 (문서 명확화, 코드 변경 없음)
- D3: `ps_wait`/`ps_ask` 시작 시 이미 저장된 control의 즉시 반환과 I24. 라운드 6 M3의 71.3초 지연을 근거로 한다.
- D4: 모든 전송·재전송 새 `messageID`, ack는 `message_stored` + assistant `parentID`. `prompt_async` 204는 ack가 아니다. I25.
- D5: owner 세션 삭제 시 자식 cascade 삭제. owner-delete orphan은 실제 서버 E2E로 만들 수 없고 드라이버 전용이다. I26.
- D8: 검증 명령을 `ran`/`failed_exit`/`not_started`/`aborted`로 분류하고 ParserError·126/127을 `not_started`로 둔다. I28.
- D9: `session.status`와 `session.idle`의 구분, 중복 idle 정상, 플러그인 event 훅의 fire-and-forget. I29.
- D10: `subagent_depth`는 task 도구 자식에, PS 세션은 `budget.max_depth`에 적용한다. I30.
- D11: DB 두 세대, 빈 `session_inbox`/`session_pending`, event/message/part 우선, permission 테이블은 허용 규칙. I31.
- D14: 계획 `inputs`의 데이터 이월은 S3의 예외다.
- D15: R10의 idle-parent 경로는 DRV1/D6 전용이며 M1/M2 담당에서 제거한다.

### 7.2 코드 후속이 필요한 것
- D6: pause 중 pending permission reject, 늦은 `once` 차단, sweep은 마지막 확인 뒤 새 요청 0건까지. `haltSessions`와 `attempt.permission_replied(source=pause)` 중복 방지를 맞춘다.
- D7: `cmdnorm.mjs`에 PowerShell `Remove-Item`, `ri`, `del`, `rm -Recurse`, `rm -Force`, 대소문자 변형 규칙과 테스트를 추가한다.

### 7.3 미결
- D1 `intervened`: 다음 `ps_wait`에 실을지, report-only로 둘지. 현행은 report-only.
- D2 `ps_ask` 보고: `lastReportAt`을 갱신할지, 질문은 보고가 아니라고 볼지. 현행은 갱신하지 않음.
- D12 escalation 중복: 문제 단위로 묶을지, cause 단위를 유지할지. 현행은 cause 단위.
- 결정 전에는 코드를 바꾸지 않는다. 결정이 나면 설계 §12.12와 체크리스트 §11에 추가한다.

### 7.4 근거
- `docs/2026-11-09-parallel-sisyphus-v2-handover.md` §9·§10
- `docs/2026-11-08-review-findings.md` DEC1~DEC4, A/B/C 지적
- `docs/2026-11-09-parallel-sisyphus-v2-handover.md` §9.1
- `e2e-out/6/M3`, `e2e-out/11/M3`, `e2e-out/12/M3`, 드라이버 D1·D2·D3
- OpenCode DB 25개 테이블, 배포 JS 1,355개 추출물, omO 5.1.10 `dist/index.js`