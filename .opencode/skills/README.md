# Skills 카탈로그

`.opencode/skills/` 디렉토리에 등록된 OpenCode 자동 발동 skill의 카탈로그. 사용자 요청의 trigger 키워드를 OpenCode가 description과 매칭하여 자동으로 해당 skill을 로딩한다.

## 메타데이터

| 항목 | 값 |
|---|---|
| Project skills 수 | 13 |
| Plugin-registered skills | 15 (obra/superpowers v7.0.0 — plugin 이 `config.skills.paths` 로 주입) |
| Auto-discovery | OpenCode TUI 자동 로드 (`.opencode/skills/` 스캔) |
| Trigger 방식 | `description` 매칭 (OpenCode 자동) |
| Compatibility | opencode / claude-code / codex |
| Built-in | OpenCode 내장 `customize-opencode` skill 자동 포함 (아래 참고) |

## Skill 카탈로그 (요약)

| Skill | 폴더 | 발동 trigger (verbatim, 영문) | 용도 |
|---|---|---|---|
| spec-writer | `spec-writer/SKILL.md` | "write a spec", "draft requirements", "document the design", "what should we build" | 모호한 요청 → 검증 가능한 SPEC.md로 변환 |
| persistent-agent | `persistent-agent/SKILL.md` | "let's work on X over time", "pick this up tomorrow", "resume the task", "continue where we left off" | multi-session / compaction survive 작업 진행 |
| detail-explainer | `detail-explainer/SKILL.md` | "explain X in detail", "how does Y work under the hood", "walk me through Z" | 비전문가 친화 다층 설명 (30초 → 10분 → expert) |
| subagent-delegation | `subagent-delegation/SKILL.md` | "should I use a subagent?", "is this task worth delegating?", "help me decide the delegation strategy" | 작업 위임 결정 7단계 플로우 |
| frankbria-orchestrator | `frankbria-orchestrator/SKILL.md` | "frankbria 실행해줘", "랄프 루프 시작", "PRD 따라서 알아서 구현해줘", "iterate until complete", "autonomous agent loop 돌려줘" | frankbria(Ralph Wiggum) autonomous loop 실행. OpenCode+MiniMax-M3 경유. `nohup ... &` 패턴은 DEPRECATED (2026-09-22 my-paper hang 사건). `references/installation.md`는 자동 로드 안 됨 (선택적) |
| cross-project-session-insight | `cross-project-session-insight/SKILL.md` | "모든 세션 한눈에", "cross-project session view", "세션 히스토리 대시보드", "session insight HTML", "각 프로젝트별 작업 요약", "내 모든 opencode 세션" | PC의 모든 OpenCode 세션(1155+ 세션 / 41 프로젝트)을 한 HTML 파일로 집계. 프로젝트별 요약 + 세션별 chat transcript까지 drill-down. 절대경로 반환. (2026-10-03 추가) |
| compound-engineering-loop | `compound-engineering-loop/SKILL.md` | "compound engineering", "/ce-brainstorm", "/ce-plan", "/ce-work", "/ce-code-review", "/ce-compound", "/lfg", "brainstorm → plan → work", "전체 파이프라인 실행" | EveryInc/compound-engineering-plugin (25.2k★) 6-stage 파이프라인 패턴 (brainstorm→plan→work→simplify→review→compound) 래퍼. plugin 직접 설치 X — MiniMax 정책 + omO 충돌 회피 (2026-09-22 추가) |
| gradle-build | `gradle-build/SKILL.md` | "Gradle build", "Android build", "gradlew" | Gradle 데몬이 stdout 파이프를 붙잡아 tool 호출이 멈추는 문제를 방지 + hang 복구 (2026-11-07 추가) |
| markmap | `markmap/SKILL.md` | "마인드맵", "mindmap", "markmap" | Markdown 개요를 인터랙티브 마인드맵 HTML로 변환. MCP 도구를 네이티브 이름으로 호출 (2026-11-07 추가) |
| fable-method | `fable-method/SKILL.md` | "use the fable method", "/fable-method", "approach this like Fable" | 문제 분류 → 완료 정의 → 증거 수집 → 단일 결정 → 최소 수정 → 관찰 검증 → 결과 우선 보고 (2026-11-09 추가, MIT) |
| fable-loop | `fable-loop/SKILL.md` | "/fable-loop", "run the fable loop", "do this the way Fable would" | 4단계 오케스트레이션. VERIFY 에서 적대적 attacker 서브에이전트가 반박하고, 실패 finding 은 Stage 2 로 되돌아간다 (3회 상한) |
| fable-judge | `fable-judge/SKILL.md` | "/fable-judge", "judge this work", "did that actually work?" | 완료 주장을 명제 집합으로 분해해 재검증·diff·약화된 테스트 탐지 후 VERIFIED / CAVEATS / REFUTED 판정 |
| fable-domain | `fable-domain/SKILL.md` | "/fable-domain SECTOR", "make a skill for DOMAIN" | 도메인 인터뷰 + 실제 소스 조사 → flowchart·adapter·trap fixture·smoke eval 을 포함한 스킬 번들 생성 |
| superpowers (15 skills) | plugin 등록 — `.opencode/skills/` 에 없음 | "before any creative work", "write a spec", "implementing any feature or bugfix", "any bug, test failure", "requesting code review" | [obra/superpowers](https://github.com/obra/superpowers) (MIT, v7.0.0) 의 15개 개발 방법론 스킬. `opencode.jsonc` 의 `plugin` 배열에 git spec 으로 등록. 설치: `scripts/install-superpowers.ps1` |
|

---

## 상세 설명

### spec-writer

**한 줄**: 모호한 요청을 검증 가능한 명세로 변환 (Karpathy의 Goal-Driven Execution 적용).

**핵심 trigger 문장**:
- "write a spec for X"
- "draft requirements for Y"
- "document the design"
- "what should we build"
- 한국어: "명세 작성", "스펙 작성", "API 설계", "요구사항 정리", "design doc"

**사용하지 말아야 할 때**:
- 단순 typo / 1줄 수정
- 기존 코드 review
- "그냥 해줘" (사용자가 명시적으로 spec 단계 생략 요청)
- 순수 리서치/탐색

**권장 사용 패턴 (한국어)**:
> "이 기능에 대한 SPEC.md 작성해줘. 사용자 인증 + 세션 유지 + 로그아웃 포함. 단, 소셜 OAuth는 다음 단계로 미룸."

skill은 AskUserQuestion으로 트레이드오프(예: 세션 저장소 선택, 토큰 만료 정책)를 먼저 묻고, 검증 가능한 success criteria가 포함된 SPEC.md를 출력한다.

---

### persistent-agent

**한 줄**: compaction / 세션 종료 / 재시작을 견디는 multi-session 작업 진행 (Claude Code multi-window 패턴).

**핵심 trigger 문장**:
- "let's work on X over time"
- "pick this up tomorrow"
- "resume the task"
- "continue where we left off"
- 한국어: "장기 작업", "내일 이어서", "multi-step", "DB 마이그레이션", "멀티세션"

**사용하지 말아야 할 때**:
- single-shot 작업 (한 번 prompt → 한 번 응답)
- 빠른 버그 수정
- state가 의미 없는 리서치/탐색

**권장 사용 패턴 (한국어)**:
> "DB 마이그레이션 작업을 내일 이어서 할 거야. 시작하기 전에 plan/progress/tests.json/active.md 4개 파일 만들어줘."

skill은 `.opencode/state/<task>/` (또는 `dev/active/<task>/`) 아래 4개 파일을 생성하고, 매 turn마다 갱신한다. compaction 후에는 `cat active.md` + 통합 테스트 1회로 resume한다.

> AGENTS.md §5에 따라 본 repo에서는 `.opencode/state/<task>/` 경로를 사용한다 (메인 컨텍스트 오염 방지).

---

### detail-explainer

**한 줄**: 사용자 수준에 맞춘 다층 deep-dive 설명 (30초 → 2분 → 10분 → expert).

**핵심 trigger 문장**:
- "explain X in detail"
- "how does Y work under the hood"
- "walk me through Z"
- 한국어: "자세히 설명", "ELI5", "비전문가용 설명", "어떻게 동작해", "deep dive"

**사용하지 말아야 할 때**:
- yes/no 질문
- 짧은 정의 (1문장)
- 코드를 원하는데 설명을 원하는 경우
- 1단락 이내로 충분한 주제

**권장 사용 패턴 (한국어)**:
> "JWT 인증이 어떻게 동작하는지 비전문가도 이해할 수 있게 자세히 설명해줘. 4단계 레이어로."

skill은 자동으로:
1. 30초 TL;DR
2. 2분 직관 설명 + analogy
3. 10분 mechanism (코드 + 다이어그램)
4. Expert edge cases + anti-patterns

구조로 답변한다. 예제는 `<example index="1">` XML 태그로 구분.

---

## Skill 추가/수정 방법

### 새 skill 추가

1. 폴더 생성:
   ```
   .opencode/skills/<name>/SKILL.md
   ```
2. frontmatter 작성 (형식 제약):
   ```yaml
   ---
   name: <name>              # lowercase-hyphen, 최대 64자
   description: Use when...  # third-person, 명확한 trigger 키워드 포함
   license: MIT
   compatibility: opencode claude-code codex
   allowed-tools: Read Write Edit Glob Grep [Bash]
   ---
   ```
3. **반드시 이 README 카탈로그도 동시 갱신** (위 표 + 상세 섹션).
4. 검증: TUI에서 trigger 문장 입력 → 자동 발동 확인.

### 기존 skill 수정

- trigger가 더 잘 매칭되도록 `description:`을 다듬을 수 있다.
- 본문(`## How I work`)은 자유롭게 확장 가능.
- 단, 카탈로그의 trigger 문장 표시는 verbatim으로 유지할 것.

---

### subagent-delegation

**한 줄**: 작업을 subagent에 위임할지 7단계로 결정 (위임 비용/복잡도/read-heavy/독립성/검증).

**핵심 trigger 문장**:
- "should I use a subagent?"
- "is this task worth delegating?"
- "help me decide the delegation strategy"
- "7-step decision flow"
- 한국어: "위임할까", "subagent 써?", "7단계 위임", "위임 전략", "fan-out 결정"

**사용하지 말아야 할 때**:
- 이미 위임 결정이 명확한 경우 (`@verifier <X>` 호출)
- 단순 1-2줄 작업
- 위임 결정이 main 에이전트 자율 영역인 경우

**권장 사용 패턴 (한국어)**:
> "이 DB 마이그레이션 작업, subagent로 위임할까? 작업 복잡도와 read/write 비율 고려해서 7단계 결정 도와줘."

skill은 7단계 결정 플로우 (메인 컨텍스트 영향 → 복잡도 → Read/Write → 독립성 → 검증 필요 → 비용 추정 → 최종 결정) + 4종 트리거 문구 템플릿 (단순 위임 / fan-out / 검증 / 동적 fan-out) + 위임 거부 권고 패턴 (anti-patterns)을 제시한다.

---

### frankbria-orchestrator

**한 줄**: frankbria(Ralph Wiggum) autonomous agent loop을 OpenCode+MiniMax-M3로 실행. claude CLI 미사용 (opencode-shim 경유).

**핵심 trigger 문장**:
- "frankbria 실행해줘"
- "랄프 루프 시작"
- "PRD 따라서 알아서 구현해줘"
- "iterate until complete"
- "autonomous agent loop 돌려줘"
- "AI agent가 알아서 task 끝까지 처리하게 해줘"

**사용하지 말아야 할 때**:
- single-shot 코드 편집 (한 prompt → 한 응답)
- interactive 작업 (질문/명료화 필요한 경우)
- read-only 분석/탐색
- 단일 tool 호출로 끝나는 작업

**Optional parameters** (사용자 prompt에 자연어로 명시 가능):
- `--model <provider/model>` — 기본값 `세션 기본 모델`
- `--agent <name>` — 기본값 `build` (=OpenCode-Builder). 옵션: `plan`, `sisyphus`, `prometheus`, `OpenCode-Builder`
- `--max-calls N` — 시간당 호출 제한 (기본 100)
- `--timeout N` — iteration당 타임아웃 분 (기본 15)
- `--dry-run` — API 호출 없이 시뮬레이션

**권장 사용 패턴 (한국어)**:
> "login 기능 frankbria로 구현해줘. 5번 호출 안에 끝내줘."

> "이 PRD sisyphus agent로 autonomous하게 끝내줘. MiniMax M3로."

skill은 다음을 수행한다:
1. `~/.frankbria-ralph/` 설치 확인 (없으면 references/installation.md를 LLM이 read)
2. user prompt에서 옵션 파싱 (model/agent/calls/timeout)
3. .ralph 프로젝트 구조 확인/생성 (.ralphrc, .ralph/PROMPT.md, fix_plan.md, AGENT.md)
4. `bash ~/.frankbria-ralph/ralph_loop.sh --prompt .ralph/PROMPT.md ...` 실행
5. .ralph/status.json, logs/ralph.log, progress.txt, git diff 읽어서 사용자에게 보고

**내부 동작 흐름 (참고용)**:
```
ralph_loop.sh → opencode-shim.sh → opencode run → MiniMax-M3 API
                ↓                       ↓                                          ↓
         claude args 변환     opencode headless mode              Anthropic 호환 endpoint
```

frankbria가 직접 `claude` CLI를 호출하지 않는다. `opencode-shim.sh`가 `claude -p <prompt>` 형식의 args를 받아 `opencode run "<prompt>"` 형식으로 변환한다. MiniMax-M3만 사용되며 `anthropic/claude-*` 모델 ID는 0개.

**Auxiliary file (자동 로드 안 됨)**:
- `references/installation.md` (152 lines): frankbria 미설치 시 설치 경로 + troubleshooting. YAML frontmatter 없음 → description 매칭 자동 트리거 대상 아님. LLM이 `Read` tool로 명시적으로 읽을 때만 로드.

**연관**: commit `1596dde` (frankbria + opencode-shim 정식화) + `scripts/install-frankbria.ps1` (idempotent installer).

### compound-engineering-loop

**한 줄**: EveryInc/compound-engineering-plugin (25.2k★) 의 6-stage 파이프라인 패턴 (brainstorm→plan→work→simplify→review→compound) 을 MiniMax 정책 + omO 환경에 맞춘 프롬프트-래퍼.

**핵심 trigger 문장**:
- "compound engineering", "CE loop", "PIFRA 실행해줘", "/ce-plan", "/ce-work", "/lfg"
- "brainstorm → plan → work → review 파이프라인 돌려줘"
- "전체 작업 파이프라인으로 진행해줘"

**사용하지 말아야 할 때**:
- 단일 파일 편집 (OpenCode-Builder 직접)
- 읽기 전용 분석 (@explore / @research-coordinator)
- 다른 구조화 워크플로우가 이미 실행 중 (/orchestrate, frankbria)

**특징**:
- plugin 직접 설치 X (MiniMax 정책 + omO 충돌 회피). 패턴만 차용.
- Stage 5 (review) → Stage 3 (work) fix 루프, 최대 3회 반복 후 사람 escalate
- Stage 6 (compound) 항상 실행 — 실패 시에도 학습으로 기록
- 모든 stage prompt에 POLICY CONSTRAINTS 헤더 포함 (anthropic/* 금지, MiniMax 단일 강제)

**연관**: `EveryInc/compound-engineering-plugin` (upstream, MIT) — 어댑테이션 결정 + ADR은 `.opencode/research/adversarial-loop/INDEX.md` 참조.

### cross-project-session-insight

**한 줄**: PC의 모든 OpenCode 세션을 SQLite(`~/.local/share/opencode/opencode.db`)에서 bulk-load 후 한 HTML 파일로 집계. 프로젝트별 요약 + 세션별 chat transcript까지 drill-down. 절대경로 반환.

**핵심 trigger 문장**:
- "모든 세션 한눈에" / "내 모든 opencode 세션"
- "cross-project session view" / "session insight HTML"
- "세션 히스토리 대시보드" / "각 프로젝트별 작업 요약"
- "이 PC에서 한 OpenCode 세션 다 보여줘"

**사용하지 말아야 할 때**:
- 단일 세션만 다시 열고 싶을 때 (`opencode run --session <id>`)
- 특정 세션의 chat을 분석/수정할 때 (이 skill은 read-only)
- 새 세션을 추가/저장하고 싶을 때 (DB modify 안 함)

**동작 방식**:
1. skill 발동 시 메인 세션이 `python .opencode/skills/cross-project-session-insight/scripts/build_insight.py` 실행
2. build script는 `~/.local/share/opencode/opencode.db` (override: `$OPENCODE_DB_PATH`)에서 1) sessions 2) messages 3) parts 를 3번 query로 bulk load
3. per-session 집계: `tool_count` / `patch_count` / `first_user_prompt` / `last_assistant_text` / `chat` (전체 transcript)
4. 그룹핑: `directory` → top-level (`C:/Users/.../Desktop/work/foo/(any child)` 같은 형제 세션 통합), `/AppData/Local/Temp` 같은 sandbox는 `Sandboxes (auto-generated)` 별도 그룹
5. 단일 self-contained HTML 1개 출력 (CSS/JS inline, CDN 없음, 외부 의존 없음). 위치: `<skill-dir>/.out/session-insight.html`. override: `$CROSS_PROJECT_INSIGHT_OUTPUT_PATH`.
6. build script stdout 마지막 줄에 `OUTPUT_PATH:<abs path>` 출력 → 메인 세션이 이 줄을 파싱해 사용자에게 절대경로 전달

**HTML 구조** (138MB 정도, 1,155 세션 / 11 프로젝트 기준):
- 상단 KPI: total sessions / projects / cost / tokens / time range
- 좌측 sticky sidebar: 프로젝트별 anchor + 세션 수 + last activity
- 메인: 프로젝트별 카드 → 세션 행 (id / title / agent / model / updated / duration / cost / tool count / file edit count / first user prompt / last assistant excerpt)
- 세션 행 클릭 → 전체 chat transcript 펼침 (user bubble + assistant bubble + tool pill with input/output JSON)
- 검색 (사이드바) + agent filter + column sort

**연관**:
- 데이터 소스: `~/.local/share/opencode/opencode.db` (OpenCode가 모든 프로젝트 세션을 단일 SQLite로 관리)
- 연구 자료: `.opencode/research/cross-project-session-history/` (4-tier 권고의 Tier 0 "SQLite 직접 쿼리" 결론을 직접 구현)
- 한계: `summary_additions/deletions/files` 컬럼이 OpenCode v1.18에서 0 (아직 populate 안 됨) — progress는 tool/edit count로 대용
- 의존성: stdlib only (sqlite3, html, json, datetime, collections, pathlib, re). pip 패키지 0개.


## 검증 명령

```powershell
# 등록된 skill 목록 확인 (OpenCode CLI)
opencode debug skill

# TUI에서 trigger 발동 확인
opencode run "write a spec for hello world endpoint"

# description 직접 검사
Select-String -Path .opencode\skills\*\SKILL.md -Pattern "^description:"
```

정상 발동 시:
- skill 이름이 응답 상단에 명시됨
- skill 본문의 워크플로우 단계를 따름 (예: spec-writer는 AskUserQuestion → SPEC.md 출력)

발동이 안 되면:
- `description:` 필드의 trigger 문장 매칭 확인
- frontmatter의 YAML 문법 오류 확인 (들여쓰기 / 콜론 / 따옴표)
- OpenCode 재시작

---

## Built-in: customize-opencode

OpenCode는 자체 내장 `<built-in>` skill을 함께 로딩한다:

| Built-in skill | 자동 발동 조건 |
|---|---|
| `customize-opencode` | OpenCode 자신의 config (`opencode.json`, `opencode.jsonc`, `.opencode/`, `~/.config/opencode/`) 편집/생성/수정 시, 또는 opencode의 agents/subagents/skills/plugins/MCP servers/permission rules 생성·수정 시 |

따라서 이 repo에서 `opencode.jsonc`를 만지거나 `.opencode/agents/*.md`를 작성하면 자동으로 이 skill이 발동된다 — 일반 application code 작업과는 구분된다.

> 사용자 자신의 application code에는 customize-opencode가 발동되지 않는다. config 자체 작업에만 발동.

---

## 관련 파일

- `../AGENTS.md` — 프로젝트 전역 규칙 (skill 자동 발동 트리거 표 포함)
- `../../README.md` — repo 최상위 가이드 (provider/API key/restore 절차)
- `../agents/` — agent 정의 (verifier / research-coordinator = read-only subagent, ste100-sisyphus = primary agent)
- `../state/` — persistent-agent가 사용하는 task state 저장소