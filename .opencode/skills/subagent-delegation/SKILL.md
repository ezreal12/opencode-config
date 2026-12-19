---
name: subagent-delegation
description: Use this skill when deciding whether to delegate work to a subagent. Triggers on requests like "should I use a subagent?", "is this task worth delegating?", "help me decide the delegation strategy", or any task where you want a structured 7-step decision flow before invoking @verifier or @research-coordinator. Do NOT use for simple 1-line fixes or when the work is already decided.
license: MIT
compatibility: opencode claude-code codex
allowed-tools: Read
---

# Subagent Delegation

Main agent가 작업을 subagent에 위임할지 결정할 때 사용하는 7단계 플로우. 위임 비용 (15× multiplier)을 정당화할 만큼 독립적·검증 가능한 작업인지 판단한다.

## Quick Decision Flow

```
[작업 도착]
 → 1. 메인 컨텍스트 영향?
 → 2. 복잡도 그래뉘러리티
 → 3. Read-heavy vs Write-heavy
 → 4. 독립성 / 의존성
 → 5. 검증 필요?
 → 6. 비용 추정 (15×)
 → 7. 최종 결정 (GO / NO)
```

---

## Step 1: 메인 컨텍스트에 영향을 주는가?

| 영향 | 판정 |
|------|------|
| ❌ 없음 — 단순 명령 ("파일 열어줘"), 도구 1-2회, 짧은 응답 | 위임 불필요 |
| ✅ 있음 — 검색 결과/로그/파일을 다시 안 볼 것 같음, 100K 토큰+ 누적 위험 | Step 2로 |

> "side task가 메인 컨텍스트를 잠식할 위험" — Claude Code Docs

---

## Step 2: 복잡도 그래뉘러리티 (CRITICAL)

| 복잡도 | Subagent 수 | 도구 호출 (subagent당) | 액션 |
|--------|-------------|------------------------|------|
| **Simple fact-finding** | 1 | 3-10 | 메인 직접 (or 1 subagent) |
| **Direct comparison** | 2-4 | 10-15 | fan-out |
| **Complex research** | >10 | 분담 | multi-phase + Lead |

⚠️ **Anti-pattern**: 50 subagents for simple query → 그래뉘러리티 무시 = 비용 폭증 + 조정 실패

> 정량 그래뉘러리티 — Anthropic Multi-Agent Research

---

## Step 3: Read-heavy vs Write-heavy

### ✅ Read-heavy → 병렬 subagent 안전
- 코드베이스 탐색, PR 리뷰, 테스트 분석, 로그 분석, 트리아지

### ⚠️ Write-heavy → 신중
- 코드 동시 편집, 마이그레이션 (단일 transaction), DB 스키마 변경

**해법**: 각 subagent를 별도 worktree에 격리 (Claude Code) — 5-30 subagents 병렬 PR 생성 가능

---

## Step 4: 독립성 / 의존성

### ✅ 독립 → 동시 fan-out 가능

| 차원 | 예시 |
|------|------|
| 기능 모듈 | frontend / backend / infra |
| 검토 관점 | security / quality / bug / maintainability |
| 데이터 모듈 | user-service / order-service / payment-service |

### ❌ 의존성 → 순차 또는 단일 subagent
- 결과가 다음 단계 입력이 되는 경우
- 단일 transaction 필요
- 동일 자원에 write

---

## Step 5: 검증이 필요한가?

### ✅ YES → Adversarial Verification

```
[메인 작업] → Worker subagent → Finding list →
Verifier subagent (독립 검증) → Majority vote → Confirmed
```

**anti-pattern**: 검증 subagent의 false positive 추격
→ 프롬프트에 "Tell the reviewer to flag only gaps that affect correctness or the stated requirements"

> 모델별 환각률 비교 — Chroma Research

---

## Step 6: 비용 추정 (15× Multiplier)

```
단일 agent chat: X tokens
multi-agent: ~15X tokens (Anthropic 공식)
```

| 절감 전략 | 효과 |
|----------|------|
| Subagent를 저가 모델에 | ~70% 비용 ↓ |
| 도구 loadout 좁히기 (≤30) | confusion 회피, 속도 ↑ |
| Summary만 main으로 | main 컨텍스트 절약 |
| Artifact 시스템 (filesystem) | game of telephone 회피 |

---

## Step 7: 최종 결정

### ✅ 위임 GO (모두 만족)

| 조건 | 만족 여부 |
|------|----------|
| 메인 컨텍스트 잠식 위험 있음 | ✅ |
| 복잡도가 subagent 1개+ 정당화 | ✅ |
| Read-heavy 또는 격리 가능 | ✅ |
| 독립 차원 (또는 검증 가능) | ✅ |
| 비용 < 작업 가치 | ✅ |

### ❌ 위임 NO (하나라도 해당)

| 조건 | 우선순위 |
|------|----------|
| Scope 명확 + 1문장 diff 가능 | 메인에서 직접 |
| 단순 LLM + RAG로 충분 | 메인에서 직접 |
| 컨텍스트 공유 필수 | 순차 단일 |
| Write-heavy 동시 작업 | 순차 단일 또는 worktree 격리 |
| 비용 대비 가치 불분명 | 메인에서 직접 (1차 시도) |

---

## 트리거 문구 템플릿

### 1. 단순 위임 (Codex 스타일)

```text
Use the X subagent to handle [task].
Wait for it to finish, then integrate the result.
```

### 2. Fan-out (Codex 6-PR 스타일)

```text
Review this branch with parallel subagents.
Spawn one subagent for [dimension 1],
one for [dimension 2],
one for [dimension 3].
Wait for all three, then summarize the findings by category with file references.
```

### 3. 검증 (Claude Best Practices 스타일)

```text
Use a subagent to review the [deliverable] against [plan/spec].
Check that every requirement is implemented,
the listed edge cases have tests,
and nothing outside the task's scope changed.
Report gaps, not style preferences.
```

### 4. 동적 fan-out (Deep Agents 스타일)

```text
Run a workflow that [processes N items].
Use [subagent-type] for each item in parallel,
collect results, and synthesize.
```

---

## 위임 거부 권고 (anti-patterns)

### ❌ 하지 말아야 할 위임

1. **"research X" (모호)** → objective + output format + tools/sources + boundaries 4요소 누락 → 중복 작업
2. **50 subagents for simple query** → 복잡도 그래뉘러리티 무시
3. **컨텍스트 공유 필수 작업** → Context Quarantine 부적합
4. **동시 write-heavy** → 충돌 위험

### ✅ 위임 정당화 패턴

1. **"Review this PR with parallel subagents. Spawn one for security, one for test gaps, one for maintainability. Wait for all three..."** → 4요소 모두 포함
2. **3-5 subagents 병렬** → 복잡도 그래뉘러리티 적합
3. **독립 read-heavy 차원** → write 충돌 없음
4. **검증 subagent (Adversarial Verification)** → false positive 비용 큰 경우

---

## 이 프로젝트의 subagent 카탈로그 (MiniMax 환경)

| Subagent | Mode | Tool | 용도 |
|----------|------|------|------|
| `@verifier` | subagent | git read-only | 검증 (read-only + git diff/log/status) |
| `@research-coordinator` | subagent | read + web | 3-5 workstream fan-out |
| `@general` (built-in) | subagent | full | 일반 위임 |
| `@explore` (built-in) | subagent | full | 탐색 |
| `@plan` (built-in) | primary | edit:deny | plan mode |

우리 환경: `subagent_depth: 2` → primary → custom subagent까지 가능 (3단계 nested).

---

## MiniMax 환경 특이사항

- **모든 subagent 모델**: `세션 기본 모델` (MiniMax provider만 사용, `anthropic/claude-*` 절대 금지 — AGENTS.md §2)
- **multi-agent 비용 15× multiplier** 그대로 적용 — subagent 1개 = main 15×
- **저가 모델 라우팅 불가** (MiniMax 단일 모델) → subagent 수 자체를 줄이는 전략만 가능
- **도구 loadout 좁히기** (`tools:` 화이트리스트) — confusion 회피 + 속도 ↑ 효과 동일

---

## 우리 AGENTS.md §4 연결

| 상황 | 호출 |
|------|------|
| 코드/설정 변경 후 검증 | `@verifier <대상 디렉토리 또는 파일>` |
| 다관점 웹 리서치 필요 | `@research-coordinator <주제>` (3-5 workstream fan-out) |
| 1-2줄 단순 수정 (오타, 환경설정 1개 값) | 호출 안 함 |

subagent는 **read-only**이다. 파일 수정은 메인 세션에서 한다.

---

## Quick Start (5분)

### 1분: 작업 도착 시
→ Step 1 (메인 컨텍스트 영향?) 만 판단. YES면 Step 2.

### 3분: 4요소 검증
```
[작업] → objective (1문장) / output format / tools / boundaries
```
4요소 모두 채워지지 않으면 → description 보강 후 위임.

### 1분: 트리거 문구 결정
- 단순 → `"Use the X subagent to handle..."`
- Fan-out → `"Spawn N subagents for..."`
- 검증 → `"Use a subagent to review..."`
- 동적 → `"Run a workflow that..."`

---

## Working if

이 skill이 효과적이면:
- 사용자가 "위임해?" 질문 안 함 (main agent가 자동 판단)
- 위임 결정 일관성 유지 (Step 1-7 체크리스트 통과)
- fan-out 과용 없음 (15× 비용 정당화)
- 검증 subagent 자동 활용 (코드 변경 후 `@verifier` 자동 호출)
