---
description: Multi-agent orchestration workflow — subagent 위임·통합·검증을 7단계로 실행한다.
agent: build
---

# orchestrate — multi-agent workflow 실행기

> **호출**: `/orchestrate <args>` — TUI가 호출 시 본문을 prompt로 실행, `$ARGUMENTS`에 사용자 입력 치환.
> **환경**: 세션 기본 모델 전용. multi-agent는 토큰 비용 ~15× 주의. subagent_depth: 2.

---

## Step 1 — 의도 파악

`$ARGUMENTS`에서 다음을 추출하라:

- **주제/목표**: 사용자가 무엇을 원하는가
- **subagent 종류**: `@verifier` / `@research-coordinator` / `@general` / `@explore` / `@plan` / 조합
- **동시성**: 순차(sequential) / 병렬(parallel, 단일 메시지에 다중 `task` 호출)
- **출력 형식**: 요약 / 상세 / 표 / 파일 저장

분류가 애매하면 Step 2에서 사용자에게 확인한다.

---

## Step 2 — 4요소 검증 (Objective / Output / Tools / Boundaries)

다음을 모두 채워라. 미비하면 사용자에게 clarification 요청 후 **명시적 답변까지 대기**:

| 요소 | 질문 | 미비 시 기본값 |
|---|---|---|
| **Objective** | 무엇을 달성하는가? | 사용자 질문 |
| **Output** | 어떤 형태 결과물인가? | 통합 markdown 보고서 |
| **Tools** | 어떤 도구/리소스가 필요한가? | read, grep, glob |
| **Boundaries** | 범위 제한은? (디렉토리, 깊이, 시간) | 프로젝트 루트, depth=2 |

---

## Step 3 — 위임 결정 (7단계 플로우)

1. **단순 작업인가?** (1-2줄 수정, 오타, 환경설정 1개 값) → main session 직접 처리, subagent 호출 안 함
2. **컨텍스트 절약이 큰가?** (>50% 절약) → 위임 정당
3. **독립 workstream인가?** (병렬화 가능) → 위임 정당
4. **도구 권한 분리가 필요한가?** (read-only 검증 등) → 위임 정당
5. **모두 아니면** → main session 직접 처리
6. **15× 토큰 비용** 고려 — fan-out은 3-5 workstream 이내로 cap
7. **subagent_depth ≤ 2** 강제 — nested 3단계 금지

정당화되지 않으면 subagent 호출을 건너뛰고 main session에서 처리한다.

---

## Step 4 — Subagent 호출

`$ARGUMENTS`에 명시된 종류에 따라 호출. **병렬**이면 한 메시지에 다중 `task` 호출.

### `@verifier` (read-only, 3-stage 검증)
```
task(description="<요약>", prompt="<검증 대상·기준·출력 형식>", subagent_type="verifier")
```

### `@research-coordinator` (3-5 workstream fan-out)
```
task(description="<요약>", prompt="<주제·workstream 분할·출처 요구>", subagent_type="research-coordinator")
```

### `@general` / `@explore` (built-in)
```
task(description="<요약>", prompt="<목표·제약·출력>", subagent_type="general")
```

### `@plan` (plan mode, 실행 전 설계)
```
task(description="<요약>", prompt="<설계 요구·trade-off>", subagent_type="plan")
```

각 subagent는 **단일 텍스트 보고**로 반환. **파일 수정은 본 세션에서만**.

---

## Step 5 — 결과 수집 + 통합

각 subagent 출력을 main context에서 텍스트로 수신한 뒤:

1. **Cross-referencing**: 발견 간 일치/모순 식별
2. **패턴 도출**: 공통 주제·반복 위험·트렌드
3. **모순 해결**: subagent 간 충돌 시 사용자 판단 요청 또는 더 신뢰 가능한 출처 채택
4. **단일 통합 보고서** 합성 (Step 7 형식)

---

## Step 6 — Adversarial Verification

통합 보고서를 **별도 context의 `@verifier`**로 재검증:

```
task(description="orchestrate 결과 검증", prompt="<통합 보고서 전문 + 4-tier 평가 기준>", subagent_type="verifier")
```

**4-tier 출력 요구**:

- `CRITICAL` — 즉시 수정 (보안, 손실, 깨진 빌드)
- `IMPORTANT` — 머지 전 수정 (정합성, 누락, 잘못된 인용)
- `SUGGESTION` — 개선 권장 (스타일, 성능, 가독성)
- `POSITIVE` — 잘된 점 (보존할 모범 사례)

- **통과** (CRITICAL 0, IMPORTANT 0 또는 사용자 승인) → Step 7
- **실패** (CRITICAL ≥ 1) → Step 4 루프 (수정 후 재위임·재검증)

---

## Step 7 — 최종 보고

다음 형식으로 사용자에게 제출하라. **file:line 참조** 포함.

```markdown
# Orchestration Report

**Task**: <원본 의도>
**Date**: <ISO timestamp>
**Subagents**: <호출된 subagent 목록과 read-only/도구 범위>

## Findings
[CRITICAL / IMPORTANT / SUGGESTION / POSITIVE 4-tier]

## Cross-references
[서로 모순되거나 보완되는 발견. file:line refs 포함]

## Final verdict
[PASS / FAIL / NEEDS-FIX / READY-TO-SHIP]

## Next steps
[권장 후속 작업 — 실행 가능한 명령형으로 작성]
```

---

## 환경 제약 (프로젝트 전역)

- 모든 subagent `세션 기본 모델` 강제. 다른 모델 ID 금지.
- multi-agent fan-out: 3-5 workstream cap (15× 토큰 비용)
- subagent_depth ≤ 2 (nested 3단계 금지)
- subagent는 **read-only** — 파일 수정은 메인 세션에서만
- API key 등 비밀 값은 subagent 입력에 포함 금지
- `--force`, `--no-verify` 사용 금지 (사용자 명시 요청 제외)

---

## 사용 예시 (한국어)

- `/orchestrate "이 저장소의 SKILL.md 3종을 @verifier로 검증해줘"`
- `/orchestrate "OpenCode vs Claude Code 비교" → @research-coordinator 3-5 workstream`
- `/orchestrate "방금 변경한 파일들 @verifier + @general 양쪽으로 리뷰"`
