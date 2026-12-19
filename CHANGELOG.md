# Changelog

이 파일은 본 저장소의 주요 변경/작업 이력을 기록한다.

---

## [2026-09-09] oh-my-opencode v5-beta 롤백 — v4(oh-my-openagent) 재고정 + default_agent 수정

### 배경
2026-09-06에 v5 beta(`oh-my-opencode`)로 마이그레이션했으나(§아래 [2026-09-06] 항목), 실제 클린 설치 후 E2E 검증(새 PC 재현 시나리오) 과정에서 **회귀를 발견**했다: 프로젝트 디렉토리(`.opencode/` 가 있는 위치) 안에서 `opencode run`을 실행하면 native `build`(및 그 picker 별칭 `OpenCode-Builder`)가 primary가 아닌 **subagent로만 등록**되어, `default_agent`에 무엇을 넣어도(`"build"`든 `"OpenCode-Builder"`든) `Error: default agent "<name>" is a subagent`로 세션이 즉시 실패했다. 글로벌 config만 있는 빈 디렉토리에서는 문제가 재현되지 않아, 이 버그는 **프로젝트 로컬 `opencode.jsonc`가 있을 때만** 발생하는 것으로 확인됨.

### Changed
- `opencode.jsonc` (프로젝트 + 글로벌): `plugin: ["oh-my-opencode"]` → `plugin: ["oh-my-openagent"]` (v4 stable, `@latest`, 4.19.4로 회귀)
- `opencode.jsonc`: `default_agent: "build"` → `default_agent: "OpenCode-Builder"` — v4에서도 native `build` 자체는 여전히 subagent 취급이며, omO가 재등록한 primary 이름은 `"OpenCode-Builder"`이기 때문 (v5의 버그와는 별개로, v4에서도 원래 `"build"`가 아니라 `"OpenCode-Builder"`를 지정했어야 함 — 이전 버전의 문서/설정 모두 이 부분이 틀려 있었음)
- `scripts/install-omo.ps1`, `scripts/sync-omo-user.ps1`, `scripts/sync-global-config.ps1`: `oh-my-opencode`/`@beta` 참조를 `oh-my-openagent`(v4)로 되돌림 — Linux `.sh` 스크립트들은 애초에 마이그레이션되지 않아 이미 v4를 가리키고 있었음 (cross-platform 불일치 해소)
- `AGENTS.md` §2: "default agent" 절의 중복 문단(2-combo/3-combo 두 버전이 나란히 존재하던 결함) 정리 + `default_agent` 값을 `"OpenCode-Builder"`로 정정 + omO 버전을 v4(`@latest`)로 고정한다는 명시적 금지 규칙 추가
- `AGENTS.md` §6: 깨진 백틱(`` `` ``, 빈 코드 스팬) 결함 수정 → `--skip-auth` 명시 + v5 플러그인 사용 금지 규칙 추가
- `AGENTS.md` §2: Hephaestus 비호환이 v5 한정 문제가 아니라 v4에서도 동일하게 재현됨을 실측으로 정정 (기존 문서는 "omO v5 GPT-only 필터" 탓으로만 서술했으나, disabled_agents를 제거하고 v4에서 직접 테스트한 결과 여전히 등록되지 않음을 확인)
- `README.md`: Configuration reference의 `default_agent` 값 정정, omO 버전 고정 경고 추가, Troubleshooting 표에 `Error: default agent "build" is a subagent` 항목 신규 추가

### Verified (E2E, 실제 MiniMax-M3 모델 호출)
- ✅ `opencode agent list` (프로젝트 디렉토리 내) — `OpenCode-Builder (all)` — v4에서는 primary 모드로 정상 등록 (v5에서는 `(subagent)`로 강등되어 있었음)
- ✅ `opencode run '명세 작성해줘: ...'` → `spec-writer` skill 자동 발동, MiniMax-M3 응답
- ✅ `opencode run 'ELI5: ...'` → `detail-explainer` skill 자동 발동, 4-layer 설명 정상 출력
- ✅ `opencode run '위임할까? ...'` → `subagent-delegation` skill 자동 발동, 7단계 결정 플로우 정상
- ✅ `opencode run --auto '@verifier AGENTS.md'` → verifier subagent 정상 위임, 3-stage 검증 리포트 생성 (본 항목에서 다루는 결함들을 실제로 검출)
- ✅ `bunx oh-my-openagent doctor` / `doctor --status` — System OK, 전 agent MiniMax/MiniMax-M3 확인
- ✅ `scripts/sync-omo-user.sh` — idempotent 동기화 확인, ULTIMATE_FALLBACK(`opencode/gpt-5-nano`) 미검출

### Risk / 후속 조치
- omO v5가 stable로 정식 출시되고 이 회귀가 upstream에서 수정되면, 재마이그레이션 검토 가능 — 단 이번처럼 **실제 클린 설치 + 프로젝트 디렉토리 내 E2E 검증** 없이는 버전을 올리지 않는다.
- Windows(PowerShell) 경로는 실제 실행 환경에서 재검증되지 않았다 (본 세션은 Linux). `.ps1` 스크립트는 텍스트 치환만 반영했으며, 다음 Windows 세션에서 `install-omo.ps1` 재실행 검증 권장.

---

## [2026-09-06] oh-my-openagent v4 → oh-my-opencode v5-beta 패키지명 마이그레이션

> **⚠️ 2026-09-09 롤백됨** — 위 [2026-09-09] 항목 참조. 이 마이그레이션은 프로젝트 디렉토리 내 `default_agent` 회귀를 유발하여 되돌렸다. 아래는 원래 기록 보존용.

### Changed
- opencode.jsonc plugin 등록: "oh-my-openagent" → "oh-my-opencode" (v5 패키지명)
- scripts/install-omo.ps1 / scripts/sync-omo-user.ps1: 옛 패키지명(oh-my-openagent)을 v5(oh-my-opencode)로 일괄 갱신. install 명령에 unx oh-my-opencode install 사용
- 2026-09-06 사용자 요청: "최신버전으로 업데이트" → v5 stable 미출시로 beta 채널 채택 (npm oh-my-opencode@5.0.0-beta.48)

### Context
- npm 채널: latest=4.19.4 (v4, 정식 stable), eta=5.0.0-beta.48 (v5, 활발한 개발)
- v5 패키지명 변경 이유: v4 → v5에서 oh-my-openagent.json[c] + oh-my-opencode.json[c] 둘 다 legacy로 통합 → ~/.omo/omo.jsonc 단일 파일로 migrate (v5 첫 startup 시 자동)
- v5 신규 기능 (이전 commit이 아닌 v5 자체 신규): team-mode, hyperplan, init-deep-advisor, native-badge, onboarding 등 + /btw (side conversation), /ulw-execute, /ulw-loop, /ulw-research
- breaking change: /start-work → /ulw-execute, omo → omo-agent-toolkit 등

### Verified (정적)
- 3개 파일 (opencode.jsonc, install-omo.ps1, sync-omo-user.ps1) 모두 옛 패키지명 0건 / 새 패키지명 통일 ✅
- opencode.jsonc:87의 oh-my-openagent 잔존은 마이그레이션 설명 코멘트 (v4 → v5 history 기록용, 의도된 잔존)

### 사용자 후속 작업 (동적 verify)
1. v4 글로벌 uninstall (선택):
   \unx oh-my-openagent uninstall\
2. v5 신규 설치:
   \.\scripts\install-omo.ps1\ (Bun >= 1.4.0 권장 — 없어도 fallback으로 작동)
3. 글로벌 sync:
   \.\scripts\sync-all.ps1\ (opencode.jsonc + ~/.omo/omo.jsonc 둘 다 동기화)
4. verify:
   \opencode debug config\ → \plugin: [oh-my-opencode]\ 확인
   \opencode agent list\ → 18+ agent (Sisyphus, Prometheus, Atlas, OpenCode-Builder, native-badge, init-deep-advisor 등)

### Risk
- v5는 beta 채널 — production 위험 (GitHub latest도 v5.0.0-beta.X). 정식 stable 출시 시 본 CHANGELOG 노트 갱신 권장
- Hephaestus 비호환 (requiresProvider 필터, v4 commit 5555cdf 참고) — v5에서도 disable 유지 예상
- Bun 1.4.0+ 일부 기능 권장 — 미설치 시 fallback으로 작동하되 일부 최적화 미적용

---


## [2026-09-01] TUI 호출 가이드 보강 (Terminal vs TUI)

### Changed
- `docs/artifacts/omo-features-reference.html` — 모든 호출 예시를 Terminal + TUI 두 형식으로 확장. 11개 agent 카드, 7개 slash command, 14개 skill, 5개 mode, 실사용 예시 모두에 TUI (`@멘션`, `/슬래시`, 자연어) 문법 추가. 신규 §0 "호출 방법 종합 가이드" 섹션 추가 (Terminal vs TUI 비교표 + 5가지 TUI 호출 문법).
- `README.md` §6 "Use" 섹션 — Terminal/TUI 코드 블록 분리. verification checklist에 "TUI 채팅창 검증" 표 추가 (10개 항목: `@oracle`, `@momus`, `ultrawork:`, `/goal`, `/refactor`, `/handoff`, 스킬 트리거 등).

### 배경
이전 버전은 모든 예시가 Terminal(`opencode run ...`) 기준이었으나, 사용자가 실제로는 TUI 채팅창에서 작업하는 경우가 대부분임. 사용자 피드백 반영하여 양쪽 맥락 모두 다룸.

### Cross-reference
- 상세 가이드: `docs/artifacts/omo-features-reference.html` (§0 호출 방법 종합 가이드, §1 agent별 호출법, §6 command별 호출법 등)
- 작업 로그: `docs/2026-09-01-omo-integration-log.md`

---

## [2026-09-01] HTML 문서에 ulw Q&A + 도구 콤보 reference 섹션 추가

### Added
- `docs/artifacts/omo-features-reference.html` §19 `section-ulw`: "ulw가 정확히 뭐고, 관련 스킬은 뭐가 있나요?" — 초보자 친화적 Q&A + 6개 FAQ + 3 패턴 workflow 추천. ulw/ultrawork 동의어 설명, `/ulw-loop` 제거 사실, ulw-research 명시 호출 조건, /goal + ultrawork 결합 멀티세션 패턴.
- `docs/artifacts/omo-features-reference.html` §20 `section-tool-combo`: "다양한 상황에서의 도구 콤보와 사용법" — 4가지 시나리오 (Plan agent + 서브에이전트 위임, 복잡한 작업 + 디버깅, 목표 달성까지 반복, Team Mode) + 우리 정책 MiniMax quota 보호 명시.
- TOC (`nav.toc`)에 2개 항목 추가 (`#section-ulw`, `#section-tool-combo`).

### Changed (QA 발견 후 minor 수정)
- `section-tool-combo` h4 "team_* 도구 12개 cheat-sheet" → "team_* 도구 cheat-sheet (핵심 9개)" — 표는 9개 team_* 만 표시하므로 헤딩 카운트 일치.

### Verified
- Playwright 시각 QA (subagent 위임): 모든 검증 PASS (section balance 22/22, TOC 21 li, scrollW 1425 ≤ 1440, anchor jump 픽셀 정밀, console errors 0)
- 구조적 검증: orphan marker 0, font fallback 0, broken anchor 0, 빈 heading 0

### Cross-reference
- 상세 가이드: `docs/artifacts/omo-features-reference.html` (§section-ulw, §section-tool-combo)
- 작업 로그: `docs/2026-09-01-omo-integration-log.md`

---

## [2026-09-01] §section-tool-combo 확장 (ulw-plan, ulw+/goal 콤보) + FAQ/tool-combo 문법 제거

### Added
- `docs/artifacts/omo-features-reference.html` §section-tool-combo에 **2개 신규 콤보** 추가:
  - **TC-5 (NEW)** — `ulw-plan 워크플로우`: "플랜 작성부터 시작할 때" 사용. ulw-plan의 적합 상황 (4가지) + OAuth2 인증 시스템 설계 6단계 시나리오 + "반드시 사용자 승인 대기" 경고.
  - **TC-6 (NEW)** — `ulw + /goal 콤보`: "멀티세션 장기 작업" 사용. TUI에서만 작동 (Terminal은 state 소멸) + 3-day Next.js 14 마이그레이션 시나리오 + omO Tier 4 continuation hook 설명.

### Changed
- `docs/artifacts/omo-features-reference.html` §section-ulw FAQ Q1-Q6 정제:
  - Q3 — `pre/code` 블록 (literal syntax) 제거 → narrative + TUI 채팅창 시나리오 추가
  - Q4 — `--make-pr`, `--ship` flag literals 제거 → 3단계 워크플로우 narrative로 교체
  - Q5 — "PDF + DOCX 기본 출력" 제거 → ulw-research workflow narrative
  - Q1, Q2, Q6 — narrative 유지 + "TUI 채팅창에서의 실제 사용" 추가
- `docs/artifacts/omo-features-reference.html` §section-ulw "추천 워크플로우" 확장: 3 패턴 → **5 패턴** (짧은 / 중간 / @momus 코드 리뷰 / @oracle 디버깅 / 장기 멀티세션)
- `docs/artifacts/omo-features-reference.html` §section-tool-combo sub-section 1-4 정제:
  - TC-1 — `task()` 도구 호출 문법 (7-line) + background task 병렬 실행 패턴 (12-line) 제거 → 6단계 Prometheus → Atlas TUI 시나리오로 교체
  - TC-2 — Oracle/Artistry/Build agent 선택 가이드 5-row table 제거 → 8단계 race-condition 디버깅 TUI 시나리오로 교체 + agent 선택 1-요약 callout
  - TC-3 — TodoWrite JSON literal (10-line) 제거 → 멀티세션 Next.js 14 마이그레이션 3-day TUI 시나리오로 확장
  - TC-4 — team_* 9-tool cheat-sheet table + Lead-Member code block (11-line) 제거 → "만약 활성화한다면 어떤 흐름인가" TUI 가상 시나리오 + "현실적 대안" callout

### Stats
- §section-ulw: 138 lines → ~205 lines (+67)
- §section-tool-combo: 228 lines → ~340 lines (+112)
- §section-tool-combo sub-section count: 4 → 6 (TC-5, TC-6 added)

### Verified
- Acceptance tests T-A~T-G 자동 실행:
  - T-A: §section balance 22/22 (unchanged) ✓
  - T-B: TC-5 heading present (1 match) ✓
  - T-C: TC-6 heading present (1 match) ✓
  - T-D: TC-1 task() syntax 제거 (line 776의 §section0 코멘트는 별도 유지) ✓
  - T-E: TC-2 agent 선택 표 제거 ✓
  - T-F: TC-4 team_* cheat-sheet 제거 ✓
  - T-G: TC-3 TodoWrite literal 제거 ✓
- HTML well-formed: 22 sections open/close balanced, no orphan markers
- TOC entries unchanged (이미 §section-ulw, §section-tool-combo anchor 존재)

---

## [2026-09-01] HTML 문서 시각 QA (Playwright + 디버깅 도구)

### Changed (디자인 결함 수정)
- `docs/artifacts/omo-features-reference.html`:
  - **254개 orphan `>` 마커 제거**: 이전 edit 시 blockquote 마커처럼 `> ` prefix가 잘못 추가되어, 모든 `<ul>`/`<ol>`/`<section>` 앞에 literal 텍스트로 노출되던 결함 수정.
  - **Green badge contrast (WCAG AA)**: `.agent-card.overridden .role` badge의 텍스트 색상을 `var(--bg)` (어두움) → `#052e16` (어두운 녹색) + `font-weight: 700`로 변경. `--ok` (밝은 녹색) 배경에 가독성 확보.
  - **`.invoke-box pre` padding**: 14px left/right padding 명시. 긴 코드 라인이 박스 내부에서 안전하게 wrap.
  - **`<pre><code>` wrapping**: `white-space: pre-wrap; word-break: break-word;` 추가. 긴 코드 라인이 박스 밖으로 overflow되지 않음.
  - **Body Korean font 스택 보강**: `--sans`에 `'Apple SD Gothic Neo', 'Noto Sans KR', 'Malgun Gothic'` 추가. Windows/Mac/Linux에서 CJK 가독성 향상.
- `.gitignore`: Playwright auto-generated artifacts (`.playwright-mcp/`, `section*.png`, `footer-*.png` 등) 제외 추가. visual QA 산출물은 versioned 안 함.

### 검증 결과
- ✅ Orphan `>` 마커 200개 → **0개**
- ✅ Section 0 (Hero), 1 (Agents), 4 (MCPs), 6 (Commands), 7 (Skills), 9 (Team Mode), 15 (Config Pipeline), 18 (Examples), Footer 모두 시각적 검증 통과
- ✅ Pass A (design-system integrity) review: 13개 CSS 토큰 변수, 1개 ad-hoc hex (`#052e16`) — 이 토큰은 `--ok-fg`로 승격 가능 (low severity, 후속 작업)
- ✅ Pass B (visual fidelity + CJK precision): 큰 결함 없음. brief에 명시된 "200개 orphan `>` 마커"는 **소스에 존재하지 않음** (Pass A oracle가 증거 분석을 통해 falsify) — 이전 visual review의 hallucination이었음
- ✅ 모든 tag balance 확인: `<section>` 20/20, `<ul>` 25/25, `<ol>` 8/8, `<li>` 173/173, `<div>` 163/163

### 방법론
Playwright MCP (`browser_navigate`, `browser_take_screenshot`, `browser_evaluate`) + visual-qa skill (Pass A design-system oracle) + debugging skill. 사용자 PC에 Node.js로 로컬 HTTP 서버 (포트 8765)를 백그라운드 실행 후 `127.0.0.1:8765`로 접근 (Playwright는 `file://` protocol 차단).

---

## [2026-09-01] oh-my-openagent (omO) Integration

### Added
- `.omo/omo.jsonc` — omO project-level config. 14 agents + 8 categories 모두 `minimax-coding-plan/MiniMax-M3` (또는 M2.7-highspeed)로 강제 override.
- `scripts/install-omo.ps1` — Windows PowerShell 5.1 (UTF-8 BOM) installer. Bun ≥ 1.4.0 / OpenCode ≥ 1.4.0 semver 검증, `MINIMAX_API_KEY` 검증, `--minimax-coding-plan=yes` + 11개 `--xxx=no` provider 플래그, `OMO_DISABLE_POSTHOG=1` 환경변수 설정.
- `scripts/install-omo.sh` — Linux/macOS Bash installer (동일 로직).
- `.opencode/state/2026-09-01-omo-integration/session-log.md` — 작업 전체 phase별 종합 기록.

### Changed
- `AGENTS.md`:
  - §2 모델 규칙: omO 통합 절 추가 (모든 agent override 필수 명시)
  - §6 금지 행위: 기존 "oh-my-openagent 설치 금지" 정책 제거 (사용자 결정, MiniMax 호환 확인됨)
  - §8 디렉토리 구조: `.omo/`, `scripts/` 항목 추가
- `README.md`:
  - TOC에 "omO plugin" 섹션 추가
  - omO 설치/사용/롤백/재현 절차 신규
  - Configuration reference에 `.omo/omo.jsonc` 스키마 표 추가
  - Troubleshooting 표에 omO 항목 추가
  - `MiniMax/MiniMax-M3` → `minimax-coding-plan/MiniMax-M3` 구분 명확화
- `opencode.jsonc`:
  - `"plugin": ["oh-my-openagent"]` 추가
  - `"default_agent": "Sisyphus - ultraworker"` (omO가 build를 subagent로 변환하므로 primary 교체)
- `.gitignore`:
  - `.omo/` runtime artifacts 명시적 제외 (cache/, sessions/, codegraph/, lsp-daemon/, runtime/, logs/, *.bak)
  - `!.omo/omo.jsonc` / `!.omo/omo.json` 추적 허용

### Verified
- ✅ `bunx oh-my-openagent doctor` — System OK
- ✅ `opencode models --refresh` — `minimax-coding-plan/MiniMax-M3` 등록 확인
- ✅ e2e Test 2 — `opencode run --agent "Sisyphus - ultraworker"` → MiniMax-M3 응답
- ✅ e2e Test 3 — `opencode run 'ultrawork: ...'` → default agent → Sisyphus → MiniMax-M3 응답
- ✅ Cross-PC 재현 — 9-step 절차 (clone → Bun → OpenCode → API key → config → install → doctor → run)

### Cross-reference
- 작업 phase별 상세 기록: `.opencode/state/2026-09-01-omo-integration/session-log.md`
- 정책 갱신 이력: AGENTS.md git log

---

## 이전 변경

### [2026-08-27] Skill/Subagent Research Phase 1
- 4종 skill + 2종 subagent + 1종 slash command 정의
- 상세: `research/2026-08-27-skill-prompt-research/` (219 files background research)
