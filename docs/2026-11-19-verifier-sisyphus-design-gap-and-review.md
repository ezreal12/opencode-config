# Verifier-Sisyphus 설계 결손 — 탐색 경위·대화 기록·병렬 리뷰

- 작성일: 2026-11-19
- 관련 문서: `docs/2026-11-19-verifier-sisyphus-lineage-and-intent.md` (계보·의도 기록)
- 상태: 조사 완료. 코드 수정 미착수. 결정 대기.
- 성격: §4는 이 세션의 실제 대화 기록, §5~§7은 파일 근거가 있는 조사 결과, §8은 분석, §9는 미결 사항.

---

## 1. 이 문서를 만든 이유

사용자 요청(2026-11-19):

> "이번 설계 문제를 문서 파일로 백업해주세요. 이번 문제를 탐색하게된 이유/계기/문제, 저와의 대화 내역 등 관련된 모든 내용을 문서 파일로 백업하세요."

목적은 세 가지다.

1. 이 조사가 왜 시작됐고 무엇이 문제였는지 보존한다.
2. 어떤 질문에 어떤 답이 오갔는지 보존한다.
3. 확인된 설계 결손과 아직 결정되지 않은 사항을 다음 세션이 이어받게 한다.

---

## 2. 계기

출발점은 한 문장짜리 질문이었다.

> "Verifier-Team-Lead에는 … N개의 조건에 따라 N개의 검증 에이전트를 디스패치하여 적대적 검증하고, ALL PASS가 나오지 않으면 TODO를 수정하여 다시 재실행한다는 내용이 있습니다. … Verifier-Sisyphus에도 이러한 내용이 구현되어있나요?"

첫 답은 "일부만"이었다. 그 답에서 두 가지가 드러났다.

| 드러난 사실 | 결과 |
|---|---|
| `todowrite: false` — TODO 구조가 없다 | "왜 없나" 질문으로 이어짐 |
| N개 조건 매핑은 프롬프트에만 있고 강제되지 않는다 | "왜 강제가 없나" 질문으로 이어짐 |

이후 질문이 누적되면서 단일 질문이 설계 감사로 확장됐다.

---

## 3. 문제 정의

| ID | 문제 | 확인 시점 |
|---|---|---|
| P-A | 개발 의도는 "Team-Lead의 규칙·순서·워크플로우 보존 + 서브에이전트만 PS로 교체"였는데, 실제 구현은 Team-Lead의 **제어 계층 전체**를 교체했다 | §5, §6 |
| P-B | Team-Lead 결정 16개 중 온전히 보존된 것은 3개다 | §6 |
| P-C | 2026-11-17 사고의 실패 모드 2개(1명만 발송, 조건 누락 보고)가 구조적으로 재발 가능하다 | §6 D11, D4 |
| P-D | 엔진이 도구 생성에 실패하면 **fail-open**으로 로드된다 | §6 D16 |
| P-E | 위 판단들의 근거가 설계 문서에 기록되지 않았다 | §7 |

---

## 4. 대화 기록

아래는 이 세션에서 사용자가 실제로 보낸 메시지의 발췌와, 그에 대한 답의 결론이다.

### 4.1 질문 1 — Team-Lead의 구조가 Verifier-Sisyphus에도 있나

> "Verifier-Team-Lead에는 스킬 로드시 사용자에게 작업 내용과, N개의 조건을 입력받고, 이 N개의 조건에 따라 서브 에이전트들이 작업을 완료하면 N개의 조건에 따라 N개의 검증 에이전트를 디스패치하여 각 내용을 적대적 검증하고, ALL PASS가 나오지 않는 경우 TODO를 수정하여 다시 재실행한다는 내용이 있습니다. 또한, 이 TODO는 메인 에이전트가 제어하며, 이 TODO는 파일이 아닌 오직 opencode에서 제공하는 TODO만 수정하며, 메인 에이전트 자체는 어떠한 파일도 Write 할수 없다. 라는 내용이 있습니다. Verifier-Sisyphus에도 이러한 내용이 구현되어있나요? 어떤 방식으로 구현되어잇나요?"

답의 결론:

| 요소 | 판정 |
|---|---|
| TASK + N COND 입력 | 있음 (`Verifier-Sisyphus.md:49-55`) |
| COND 1개 = 검증자 1명 | 있음, 단 프롬프트 규칙 (`:60`) |
| ALL PASS 전 보고 금지 | 있음 (`:117-121`) |
| 리드 파일 Write 불가 | 있음 (`:10-11`, `:22-23`) |
| **TODO만 수정하며 진행** | **없음 — `todowrite: false` (`:14`)** |
| 자동 재실행 | 부분 — 최대 3라운드, 모델 판단, 라운드마다 새 Run |

### 4.2 질문 2 — "서버 API"가 무슨 뜻인가 (1차)

> "그 '서버 API'라는게 구체적으로 뭔지도 모르겠고, '서버'라는게 뭔지도 모르겠다는 의미입니다. 저게 어떻게 가능한건지, 어떻게 동작하는건지 자세하게, 초보자도 알기 쉽게 설명하세요. 지금 제가 한 요청과 당신의 답변들을 대조해서, 당신의 답변들에서 뭐가 부족했는지 적대적으로 검토하세요."

답: 서버·API·세션의 일반 개념을 설명. **실패**: 어느 서버인지 이름을 말하지 않았다.

### 4.3 질문 3 — "무슨 서버인지" (2차)

> "자꾸 저랑 당신이 장난치는 느낌이 드는데, '서버랑 API가 뭐냐'를 묻는게 아닙니다. 서버가 무슨서버인지, 뭔 동작을 하는 서버인지, 어떤 API인지 묻는겁니다. 예를 들어, opencode 서버도 있고, 웹 서버도 있고, MSA 서버도 있을수있고, 서버가 세상에 한둘이아닌데 페러렐-시시포스는 뭔 서버를썼길래 opencode에서 기본제공하는 방법 외에도 자식/자손 에이전트를 디스패치하고 결과를 받을수 있는건지 동작원리를 쉽게 설명하라고 계속 요구하는겁니다."

답의 결론:

| 항목 | 내용 |
|---|---|
| 서버 | OpenCode 자신의 서버 (로컬, 웹 서버·MSA 아님) |
| API | OpenCode HTTP API |
| 자식 생성 | `POST /session` (`session.ts:87`) |
| 첫 지시 | `POST /session/{id}/prompt_async` (`session.ts:96`) |
| 호출 경로 | 플러그인이 로드 시 `client`, `serverUrl`을 받음 (`verifier-engine.js:118`) |
| 프로세스 | 새 프로세스 없음. 같은 서버가 세션 행을 추가 |

### 4.4 질문 4 — PS와 Team-Lead를 합친 것인데 왜 핵심이 누락됐나

> "Verifier-Sisyphus는 분명 페러렐-시시포스와 Verifier-Team-Lead를 합쳐서 만든 시스템이고, 제가 언급한 이러한 TODO 구조와 N개 검증 구조는 Verifier-Team-Lead의 가장 중요한 시스템일텐데 왜 이게 누락되었나요? 증거/근거 기반으로 설명해주세요."

답의 결론:

| 정정 | 근거 |
|---|---|
| "합친 것"이 아니라 별도 두 트랙 | `docs/2026-11-18-verifier-sisyphus-design.md:6`, `:35`; `docs/2026-11-18-verifier-engine-clone-design.md:92` |
| N개 검증 구조는 누락 아님 | `Verifier-Sisyphus.md:49-77` |
| 빠진 것은 **강제 계층** | 엔진에 COND 개념 0건 |
| TODO 근거는 문서에 없음 | 설계 문서 2건 모두 `todowrite` 언급 0건 |

### 4.5 질문 5 — 엔진의 시초가 PS라는 주장 검증

> "원래 Verifier-Sisyphus의 엔진은 페러렐-시시포스였으며, 엔진의 수정이 가해져야하는 이유가 생겨 불가피하게 페러렐-시시포스와 분리한 별도의 엔진을 적용하였지만, 그 엔진의 원본이자 시초는 페러렐-시시포스입니다. 제 언급이 사실인지 적대적으로 검증해주세요."

답의 결론:

| 주장 | 판정 | 근거 |
|---|---|---|
| 엔진 원본은 PS | 참 | `clone-design:7`, `:24`, `:79` |
| 최초 초안도 PS 기반 | 참 | `sisyphus-design:6` |
| 수정이 필요했다 | 참 | `clone-design:94-104` (필수 변경 5개) |
| 원본 금지 때문에 분리 | 참 | `clone-design:77`, `:88` |
| 기술적으로 분리만 유일 | 거짓 | B안(원본 수정)도 가능했다 |
| 첫 확정 설계부터 PS | 거짓 | `sisyphus-design:6`, `:35` (D3) |

### 4.6 질문 6 — 기록 + 원래 의도 기준 병렬 리뷰

> "이 사실을 나중에 잊어버리지 않도록 기록 문서 파일로 저장해주세요. 이후, Verifier-Sisyphus 도구의 개발 배경이자 개발 목적부터 다시 보겠습니다. Verifier-Sisyphus는 **Verifier-Team-Lead의 작업 방식, 작업 구조, 작업 규칙을 그대로 따르되, 서브 에이전트 부분을 opencode에서 제공하는 서브 에이전트를 쓰는게 아니라, 대신 자식/자손도 자유롭게 병렬 디스패치가 가능한 페러렐-시시포스를 채용하자. 서브 에이전트 부분만 페러렐-시시포스를 적용하자" 였씁니다.** 즉, Verifier-Team-Lead의 운용 방침/규칙/순서/워크플로우는 반드시 보존되어야할 내용입니다. 이 부분에 관해 현재 Verifier-Sisyphus를 병렬로 동시에 리뷰해주세요."

처리:

| 단계 | 내용 |
|---|---|
| 기록 | `docs/2026-11-19-verifier-sisyphus-lineage-and-intent.md` 작성 (107줄) |
| 리뷰 | explore 에이전트 3개 병렬 디스패치 (D1-D6 / D7-D12 / D13-D16) |
| 통합 | 16행 판정표 (§6) |

### 4.7 질문 7 — 이 문서

> "이번 설계 문제를 문서 파일로 백업해주세요. …"

이 문서가 그 결과다.

---

## 5. 검증된 계보 (요약)

| 순서 | 실체 | 엔진 | 근거 |
|---|---|---|---|
| 1 | 초안 | PS 기반 | `sisyphus-design:6` |
| 2 | 첫 확정 설계 | PS 배제 (Team-Lead + controller) | `sisyphus-design:6`, `:35` |
| 3 | 현재 | PS 복제 (`verifier-engine`) | `clone-design:7`, `:24`, `:79`, `:92` |

두 트랙은 같은 날 만들어진 분기이며, 병합이 아니다.

| 트랙 | 에이전트 | 엔진 | 상태 원본 |
|---|---|---|---|
| (a) | `Verifier-Team-Lead` | `verifier-loop-controller` | 조건 원장 |
| (b) | `Verifier-Sisyphus` | `verifier-engine` | run별 journal |

---

## 6. 병렬 리뷰 결과 (D1~D16)

Team-Lead 계약 원문: `docs/2026-11-18-verifier-sisyphus-design.md:33-48`.

근거 표기: ✅ = 이 세션에서 직접 열어 확인, ◐ = 병렬 리뷰 에이전트가 연 파일 인용.

| # | 결정 | 판정 | 근거 | 공백 |
|---|---|---|---|---|
| D1 | 기존 3종 그대로 사용, 새 primary 금지 | CONFLICT | ◐ `Verifier-Sisyphus.md:3`, `Verifier-Worker.md:3`, `:4-16` (skill 없음) | 새 primary 2개 생성. 스킬 미로드 |
| D2 | upstream repo 수정 금지, 설치물만 참조 | PRESERVED | ◐ `:108`; `install-verifier-team-loop.ps1:164,184,247` | 규칙 문장 없음. 비사용으로 충족 |
| D3 | PS 사용 금지, PS profile 배제 | CONFLICT | ✅ `clone-design:5` ("복제"); ◐ `tools.mjs:308` (`profile`), `:289` (`isPsSession`) | 표면 개명, 소스 복제 |
| D4 | `TASK:`/`COND:` 계약 유지 | PARTIAL | ✅ `Verifier-Sisyphus.md:49-55`, `:60`; ✅ 엔진 `COND` 0건 | 조건 개수 대조 불가 |
| D5 | 리드 파일 생성·수정 금지 | PRESERVED | ✅ `:10-11`, `:22-23`, `:26-33` | 2중 강제. 이상 없음 |
| D6 | `task` 도구 사용, 새 엔진 금지 | CONFLICT | ✅ `:12`, `:24`, `:43`; ◐ `tools.mjs:671-679`, `core.mjs:2371` | task 비활성 + 신규 엔진 |
| D7 | 플러그인이 원장 소유, 리드 수정 불가 | PARTIAL | ✅ `core.mjs:4350-4352` (owner에게 allow); ◐ `core.mjs:10`, `:595` | 원장 없음. 리드 보호는 frontmatter만 |
| D8 | todo는 표시용 사본, 열린 조건 삭제 불가 | PARTIAL | ✅ 엔진 `todowrite` 0건; ✅ `:14` `todowrite:false` | 벡터는 닫힘. 사본 투영 없음 |
| D9 | 완료 = `VERDICT: PASS` + 체크리스트 | PARTIAL | ✅ `core.mjs:4260-4262` (산문 파싱 거부); ◐ `:4162` (artifacts만) | `checklist` 코드 0건 |
| D10 | 턴 소유권 + idle 주입 | PARTIAL | ◐ `tools.mjs:397`, `core.mjs:1688-1699` | owner idle 주입 없음 |
| D11 | COND 1명당 1검증자, 배치 고정 | MISSING | ✅ `begin_dispatch` 엔진 0건 | 23:25 실패 재발 가능 |
| D12 | phase 순서, 검증 전 적용 거부 | PARTIAL | ◐ `core.mjs:4292-4309`, `:169-178` | phase·apply 없음 |
| D13 | 조건별 재시도, 동일 프롬프트 금지, 3회 후 blocked | PARTIAL | ✅ `core.mjs:3432-3445` (`same_prompt`); ◐ `:509-510` | 3회 상한·blocked 상태 없음 |
| D14 | `can_report=true` 전 보고 금지 | PRESERVED | ✅ `core.mjs:4282-4283`; ✅ `render.mjs:771`; ✅ `:118-121` | 값은 코드, 금지는 프롬프트 |
| D15 | 기준선 `8519da4c…` 핀 | MISSING | ✅ 엔진·에이전트 0건; ◐ `install-verifier-team-loop.ps1:31`에만 | 클론 버전 미고정 |
| D16 | 컨트롤러 불가 시 fail-closed | CONFLICT | ✅ `verifier-engine.js:191-195` (fail-open); ✅ `Verifier-Sisyphus.md` unavailable 0건 | 유일한 비의도적 충돌 |

집계: PRESERVED 3 / PARTIAL 7 / MISSING 2 / CONFLICT 4.

---

## 7. 원인 분석

| 원인 | 내용 | 근거 |
|---|---|---|
| C1. 출발점이 다른 두 분기 | 트랙 (a)는 "PS 배제"로, 트랙 (b)는 "PS 복제"로 출발했다. 공통 부품을 공유하지 않았다 | `clone-design:92` |
| C2. 복제 범위 정의 | "복제 범위는 엔진 폴더 전체"만 정의했고, "무엇을 이식하지 않는가" 목록이 없다 | `clone-design:79`, `:94-104` |
| C3. 의도 미기록 | "서브에이전트만 교체"라는 문장이 설계 문서에 없다 | `docs/` 검색 0건 |
| C4. "교체"의 범위 확대 | 서브에이전트 생성 수단을 바꾸면 그 수단이 들고 있던 제어 기능까지 함께 사라진다 | D7·D8·D10·D11·D13 |

C4가 핵심이다. Team-Lead에서 서브에이전트를 만드는 일은 `task` 도구가 했고, 그 주변의 규칙(원장, todo 사본, 배치 고정, idle 주입, phase)은 **컨트롤러 플러그인**이 들고 있었다. `task`를 `vs_plan`으로 바꾸면서 컨트롤러를 함께 걷어냈고, 그 자리에 엔진의 journal만 남았다.

---

## 8. 우선순위

| 등급 | 항목 | 이유 |
|---|---|---|
| P0 | D16 fail-open | 엔진이 죽어도 에이전트가 모른 채 완료를 주장할 수 있다 |
| P0 | D11 배치 고정 없음 | 2026-11-17 23:25 실패가 그대로 재현된다 |
| P0 | D4 + D9 (COND 미인식) | 조건 3개에 검증자 1명이어도 승인된다 |
| P1 | D10 idle 주입 없음 | 리드가 보고로 끝내는 경로가 열려 있다 |
| P1 | D7 + D8 (원장·todo) | 조건 단위 진행 가시성이 없다 |
| P1 | D13 3회 상한 없음 | 같은 실패를 반복할 수 있다 |
| P2 | D12 phase·apply | 순서 강제가 없다 |
| P2 | D15 버전 핀 | 재현성이 없다 |

---

## 9. 미결 사항

| 안 | 내용 | 비용 | 비고 |
|---|---|---|---|
| A | 엔진에 제어 계층 이식 (P0부터) | 큼 | `core.mjs` 다수 수정 |
| B | Verifier-Sisyphus를 Team-Lead 계약 위에 재구성. 컨트롤러 유지 + 엔진은 디스패처로만 | 중간 | 원래 의도에 가장 가깝다 |
| C | 두 트랙 역할 분리 후 문서화 | 작음 | 규칙 준수는 (a), 고속 병렬은 (b) |

권고: B. 원래 의도가 "규칙 보존 + 서브에이전트만 교체"였으므로, 컨트롤러를 남기고 `task` 호출부만 엔진으로 바꾸는 구조가 의도와 일치한다.

---

## 10. 재현 명령

```powershell
# 1. 제어 계층 부재 확인
rg -n "todowrite|begin_dispatch|8519da4c" .opencode/plugins/verifier-engine

# 2. 보고 게이트 계산
rg -n "can_report|acceptance" .opencode/plugins/verifier-engine/core.mjs

# 3. 판정 렌더
rg -n "보고 가능" .opencode/plugins/verifier-engine/render.mjs

# 4. fail-open 확인
rg -n "loads without tools" .opencode/plugins/verifier-engine.js

# 5. 계보 확인
rg -n "복제|Parallel-Sisyphus" docs/2026-11-18-verifier-engine-clone-design.md
```

---

## 11. 참조 파일

| 구분 | 경로 |
|---|---|
| 계보·의도 | `docs/2026-11-19-verifier-sisyphus-lineage-and-intent.md` |
| Team-Lead 계약 | `docs/2026-11-18-verifier-sisyphus-design.md:33-48` |
| 복제 설계 | `docs/2026-11-18-verifier-engine-clone-design.md` |
| 컨트롤러 작업 기록 | `docs/2026-11-18-verifier-loop-controller-work-log.md` |
| 에이전트 | `.opencode/agents/Verifier-Sisyphus.md` |
| 참조 에이전트 (a) | `.opencode/agents/Verifier-Team-Lead.md` |
| 엔진 | `.opencode/plugins/verifier-engine/` (`core.mjs`, `tools.mjs`, `render.mjs`, `plugin-hooks.mjs`) |
| 엔진 진입점 | `.opencode/plugins/verifier-engine.js` |
| 컨트롤러 | `.opencode/plugins/verifier-loop-controller.js` |
| 원본 (불가침) | `.opencode/plugins/parallel-sisyphus/` |

---

## 12. 이 문서가 주장하지 않는 것

| 항목 | 상태 |
|---|---|
| 런타임 검증 | 하지 않았다. 정적 코드·문서 리뷰만 수행 |
| 줄 번호 | 파일이 바뀌면 어긋난다. `rg`로 재확인할 것 |
| 병렬 리뷰 | 에이전트 3개의 출력 중 2개가 잘렸다. 판정과 핵심 인용은 회수했고, P0 항목은 직접 재확인했다 |
| D2 판정 | "위반 없음"이지 "규칙이 구현됨"은 아니다 |

---

## 13. 변경 이력

| 날짜 | 내용 |
|---|---|
| 2026-11-19 | 최초 작성. 계보 기록(§5), 16행 리뷰(§6), 원인 분석(§7), 미결 안(§9) |
