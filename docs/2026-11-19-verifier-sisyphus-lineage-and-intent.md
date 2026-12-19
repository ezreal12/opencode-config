# Verifier-Sisyphus 계보·판정·개발 의도 기록

- 작성일: 2026-11-19
- 목적: 계보에 관한 검증된 사실과 사용자 진술 의도를 후속 세션이 잊지 않도록 고정한다.
- 성격: §2~§5는 저장소 문서 근거가 있는 사실이다. §1은 사용자 진술이며 설계 문서에는 기록된 적이 없다(§6).

---

## 1. 개발 의도 (사용자 진술, 2026-11-19)

원래 의도는 다음과 같다.

> Verifier-Team-Lead의 작업 방식, 작업 구조, 작업 규칙을 그대로 따르되, 서브 에이전트 부분을 OpenCode 기본 서브 에이전트가 아니라 자식·자손 병렬 디스패치가 가능한 Parallel-Sisyphus로 교체한다. 서브 에이전트 부분만 바꾼다.

따라서 보존 대상은 다음과 같다.

| 보존 대상 | 내용 |
|---|---|
| 운용 방침 | 리드가 파일을 쓰지 않는다, 조건 1개당 검증자 1명 등 |
| 작업 구조 | 조건 원장, todo, 단계 순서 |
| 작업 규칙 | 완료 판정, 보고 게이트, 재시도 규칙 |
| 워크플로우 | workers → verifiers → verify → apply → report |

교체 대상은 실행 수단, 즉 서브에이전트를 만드는 엔진뿐이다.

---

## 2. 계보 (문서 근거 있음)

| 순서 | 시점 | 실체 | 엔진 | 근거 |
|---|---|---|---|---|
| 1 | 2026-11-18 초안 | Verifier-Sisyphus 초안 | **Parallel-Sisyphus 기반** | `docs/2026-11-18-verifier-sisyphus-design.md:6` "같은 날짜의 초안(Parallel-Sisyphus 기반)을 대체한다" |
| 2 | 2026-11-18 확정 | Verifier-Team-Lead + `verifier-loop-controller` | **Parallel-Sisyphus 배제** | 같은 문서 `:6`, `:35` (D3, "사용자 확정") |
| 3 | 2026-11-18 후속 | Verifier-Sisyphus (현재) | **Parallel-Sisyphus 복제 = `verifier-engine`** | `docs/2026-11-18-verifier-engine-clone-design.md:7`, `:24`, `:79`, `:92` |

핵심 문장이다.

- `clone-design:7` — "이 문서는 Parallel-Sisyphus 엔진을 Verifier-Sisyphus 전용 엔진으로 **복제**하는 설계를 기록한다."
- `clone-design:24` — "그 뒤 **Verifier-Sisyphus가 Parallel-Sisyphus 기반으로 등장했다.**"
- `clone-design:79` — "**복제 범위는 엔진 폴더 전체**다. 원본 `parallel-sisyphus/`는 0줄 수정한다."
- `clone-design:92` — "두 트랙은 서로 다른 엔진을 쓴다. Verifier-Team-Lead는 `verifier-loop-controller` 원장을, Verifier-Sisyphus는 복제 엔진을 쓴다."

---

## 3. 판정표

| # | 주장 | 판정 | 근거 |
|---|---|---|---|
| 1 | Verifier-Sisyphus의 엔진 원본은 Parallel-Sisyphus다 | 참 | `clone-design:7`, `:24`, `:79` |
| 2 | 최초 초안도 Parallel-Sisyphus 기반이었다 | 참 | `sisyphus-design:6` |
| 3 | 엔진 수정이 필요했다 | 참 | `clone-design:94-104` (필수 변경 5개) |
| 4 | 원본 수정 금지 때문에 분리했다 | 참 | `clone-design:77` (B안 기각), `:88` ("원본 수정 0줄, 사용자 제약 'PS에 영향 0'") |
| 5 | 기술적으로 분리만이 유일한 방법이었다 | 거짓 | `clone-design:77` — B안(원본 직접 수정)도 기술적으로 가능했다. 제약이 금지했을 뿐이다 |
| 6 | 첫 확정 설계부터 Parallel-Sisyphus였다 | 거짓 | `sisyphus-design:6`, `:35` (D3) — 첫 확정 설계는 PS를 명시적으로 배제했다 |

---

## 4. 분리가 필요했던 이유 (문서 근거)

`clone-design:94` — "복제가 성립하려면 다음 다섯 곳을 **반드시** 바꾼다. 이 다섯 곳을 빼면 두 엔진이 같은 journal과 같은 lease를 두고 서로의 상태를 덮어쓴다."

| # | 대상 | 이유 | 줄 |
|---|---|---|---|
| 1 | 도구 이름 `ps_*` → `vs_*` | 같은 이름으로 두 번 등록 불가 | `:100` |
| 2 | journal 경로 | 같은 폴더면 복제본이 원본 run을 replay | `:101` |
| 3 | lease 경로 | 같은 경로면 owner 토큰 경합 | `:102` |
| 4 | 환경변수 `PS_*` → `VS_*` | 원본 설정이 복제본에 유출 | `:103` |
| 5 | 워커 에이전트 | 프롬프트가 `ps_report`를 지시하면 자식이 없는 도구를 부름 | `:104` |

삭제 위험도 기록돼 있다(`:114`). `journal.mjs`의 `cleanup()`이 보존 기간이 지난 journal을 `fs.unlinkSync`로 지운다. 두 엔진이 같은 디렉터리를 쓰면 복제본의 cleanup이 원본 run 파일을 지운다.

---

## 5. 현재 두 트랙

| 트랙 | 에이전트 | 엔진 | 상태 원본 | 도구 |
|---|---|---|---|---|
| (a) | `Verifier-Team-Lead` | `verifier-loop-controller` | 조건 원장(ledger) | `verifier_loop_*` |
| (b) | `Verifier-Sisyphus` | `verifier-engine` | run별 append-only journal | `vs_*` |

트랙 (a)의 확정 결정 D1~D16은 `docs/2026-11-18-verifier-sisyphus-design.md:33-48`에 있다.

---

## 6. 기록 공백 (이 문서를 만든 이유)

| 공백 | 내용 | 확인 방법 |
|---|---|---|
| G1 | 개발 의도(§1)가 어느 설계 문서에도 없다 | `docs/` 검색에서 "Team-Lead 규칙 보존 + 서브에이전트만 교체" 진술 0건 |
| G2 | `todowrite: false`(`.opencode/agents/Verifier-Sisyphus.md:14`)의 근거가 없다 | 설계 문서 2건 모두 `todowrite` 언급 0건 |
| G3 | D1~D16이 현재 Verifier-Sisyphus에서 어떻게 대응되는지 매핑 문서가 없다 | 두 설계 문서 모두 대응표 없음 |

---

## 7. 이 문서를 갱신해야 하는 조건

1. Verifier-Sisyphus가 Team-Lead 규칙 보존 여부를 바꿀 때
2. 새 트랙을 추가하거나 트랙 간 엔진을 옮길 때
3. 개발 의도(§1)가 사용자에 의해 변경될 때
4. `verifier-engine`의 원본이 Parallel-Sisyphus가 아니게 될 때

---

## 8. 한 문장

Parallel-Sisyphus가 Verifier-Sisyphus 엔진의 시초이고, 분리는 "수정 필요 + 원본 불가침" 제약의 결과이며, 그 사이에 PS를 배제한 확정 설계가 한 번 있었다. 이 세 가지를 함께 기억해야 계보를 왜곡하지 않는다.
