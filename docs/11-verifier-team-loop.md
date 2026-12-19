# 11. verifier-team-loop 통합

> AGENTS.md §21 에서 분리 (2026-11-18). 섹션 번호는 유지한다. v3 컨트롤러 동기화 절차는 2026-11-19 에 추가했다.

## 21. verifier-team-loop 통합 (2026-11-18 추가)

비공개 repo [ezreal12/verifier-team-loop](https://github.com/ezreal12/verifier-team-loop) 는 **baseline** 으로만 쓴다. 소스를 이 repo 에 vendoring 하지 않고, installer 가 **ref(SHA) 고정**으로 clone 해서 baseline 을 고정한다. 전역 배포는 이 repo 가 소유하는 4파일을 `sync-global-config.ps1` 이 담당한다.

## 구성

| 배포물 | 복사 위치 | 역할 | 소유 |
|---|---|---|---|
| `.opencode/plugins/verifier-loop-controller.js` | `~/.config/opencode/plugins/` | v3 루프 제어. VTL envelope, 원장, report/apply gate | 이 repo (`sync-global-config.ps1`) |
| `.opencode/agents/Verifier-Team-Lead.md` | `~/.config/opencode/agents/` | primary. 파일을 쓰지 않고 루프를 구동 | 이 repo (`sync-global-config.ps1`) |
| `.opencode/agents/Verifier-Team-Member.md` | `~/.config/opencode/agents/` | subagent. 조건 1개를 적대 검증 | 이 repo (`sync-global-config.ps1`) |
| `.opencode/skills/verifier-team-loop/SKILL.md` | `~/.config/opencode/skills/verifier-team-loop/` | 절차서 | 이 repo (`sync-global-config.ps1`) |

`runs/`, `.omo/`, `undefined/`, `.opencode/state/` 는 upstream `.gitignore` 대상이므로 설치하지 않는다.

## 소유권 (single source of truth)

네 파일의 정본은 이 repo 다. upstream `ezreal12/verifier-team-loop` 는 읽기 전용 baseline 이고, v3 포크 이전 판이므로 덮어쓰기 권위가 없다.

```text
OWNER=repo      .opencode/plugins/verifier-loop-controller.js
OWNER=repo      .opencode/agents/Verifier-Team-Lead.md
OWNER=repo      .opencode/agents/Verifier-Team-Member.md
OWNER=repo      .opencode/skills/verifier-team-loop/SKILL.md
OWNER=baseline  ezreal12/verifier-team-loop@8519da4c7513659478375024c5d22c99c5c15b59
```

- 전역 파일을 직접 수정하지 않는다. repo 를 고친 뒤 sync 한다.
- 충돌하면 repo 사본이 이긴다. 순서는 install -> sync -> verify -> TUI restart 다.

## 컨트롤러 플러그인 v3 (2026-11-19)

`verifier-loop-controller.js` v3는 대화 텍스트를 읽지 않는다. 상태는 원장과 task 첫 줄의 VTL envelope로만 결정한다.

```text
VTL: {"v":1,"run_id":"vtl-20261119-052036","phase":"work","condition":null,"token":""}
VTL: {"v":1,"run_id":"vtl-20261119-052036","phase":"verify","condition":"C1","token":"<uuid>"}
```

- 0조건은 `zero_authorized:true` + 비어 있지 않은 `zero_reason` 이 있을 때만 허용한다.
- 조건 1개당 검증자 1명이다. `begin_dispatch` 는 ready 전원을 요구한다.
- 검증자는 `verifier_loop_record_verdict` 도구로만 판정을 기록한다. 컨트롤러는 `VERDICT:` 줄이나 체크리스트 내용을 파싱하지 않는다.
- work가 실행 중이면 verifier dispatch를 거부한다. FAIL이면 모든 조건을 다시 검증한다.
- BUG-01 stale inflight: TTL 정리와 시작/완료 분리, 그리고 재dispatch가 이전 running unit을 `superseded`로 닫는 구조 규칙으로 수정됐다. 차단된 task가 영구 inflight를 남기지 않는다.
- report gate는 모든 조건 terminal + 체크리스트 존재, `complete` 는 all pass + applied 일 때만 true다.
- active 원장이 없는 일반 세션은 inert다.
- 상세: `docs/12-verifier-sisyphus.md`, 설계: `docs/2026-11-19-verifier-loop-v3-design.md`.

## v3 동기화 (W6)

### 1. 백업

`sync-global-config.ps1` 는 verifier 4파일을 복사하기 전에 기존 전역 파일을 다음 위치에 백업한다.

```text
~/.opencode-skill-backups/verifier-loop-v3/<yyyy-MM-ddTHH-mm-ss-fffZ>/
```

백업 대상은 controller, lead, member, skill 네 파일이다. 기존 파일이 없으면 그 파일은 백업 목록에서 건너뛴다.

### 2. 복사

스크립트는 verifier 4파일만 별도 블록에서 복사한다. 다른 plugin, agent, instruction, `opencode.jsonc`, `AGENTS.md` 동기화는 기존 동작을 유지한다.

### 3. 해시 비교

```powershell
$root = (Get-Location).Path
$pairs = @(
  @{ s = "$root\.opencode\plugins\verifier-loop-controller.js"; d = "$env:USERPROFILE\.config\opencode\plugins\verifier-loop-controller.js" },
  @{ s = "$root\.opencode\agents\Verifier-Team-Lead.md";        d = "$env:USERPROFILE\.config\opencode\agents\Verifier-Team-Lead.md" },
  @{ s = "$root\.opencode\agents\Verifier-Team-Member.md";      d = "$env:USERPROFILE\.config\opencode\agents\Verifier-Team-Member.md" },
  @{ s = "$root\.opencode\skills\verifier-team-loop\SKILL.md";  d = "$env:USERPROFILE\.config\opencode\skills\verifier-team-loop\SKILL.md" }
)
foreach ($p in $pairs) {
  $a = (Get-FileHash -LiteralPath $p.s -Algorithm SHA256).Hash
  $b = (Get-FileHash -LiteralPath $p.d -Algorithm SHA256).Hash
  "{0}: {1}" -f (Split-Path -Leaf $p.d), $(if ($a -eq $b) { 'MATCH' } else { 'DIFF' })
}
```

`-Verify` 는 위 비교를 스크립트 안에서 수행하고, 하나라도 `DIFF` 또는 `MISSING` 이면 exit 1 로 끝난다.

### 4. W6 명령

```powershell
.\scripts\sync-global-config.ps1; if ($?) { .\scripts\sync-global-config.ps1 -Verify }
```

성공 기준은 두 단계 모두 exit 0, 그리고 `-Verify` 출력의 네 줄이 전부 `MATCH` 인 것이다. 2026-11-19 재검증에서 4/4 MATCH, exit 0을 확인했고 백업은 `C:\Users\<user>\.opencode-skill-backups\verifier-loop-v3\2026-11-19T08-37-10-680Z` 에 있다.

### 5. installer 소유권/덮어쓰기 가드

`install-verifier-team-loop.ps1` 은 upstream 을 **baseline** 으로만 고정한다. v3 파일의 배포자가 아니다.

- 기본 실행은 repo-owned 4파일 중 어느 것도 배포하지 않는다. 배포 대상은 0개다.
- `-IncludeRepoOwned` 를 줘야 lead/member/skill 을 배포 후보로 본다. 이때 배포 소스는 upstream clone 이 아니라 **이 repo** 다. upstream 은 ref/해시 비교용 baseline 으로만 쓴다.
- 그래도 무조건 덮지 않는다. `~/.config/opencode/.verifier-team-loop-install.json` manifest 에 기록된 해시와 현재 대상 해시가 같은 파일만 교체한다.
- manifest 에 없거나, 해시가 다르거나, 대상 mtime 이 마지막 설치 시각보다 새로우면 `BLOCKED_FOREIGN` / `BLOCKED_NEWER` 로 멈춘다 (exit 3).
- 우회는 명시적 `-IncludeRepoOwned -Force` 하나뿐이다. 이때도 백업을 먼저 만든다.
- ref 는 기본값이 40-hex SHA 다. checkout 후 `HEAD` 가 그 ref 와 같은지 검증한다. branch 는 `-AllowFloatingRef` 없이는 exit 2 다. short SHA 는 거부한다.
- `-SelfTest` 는 네트워크 없이 ref 정책, 소스 루트, 덮어쓰기 결정을 검사한다 (25개).
- installer 실행 뒤에도 정본 배포는 sync 다. **install -> sync -> verify -> TUI restart** 순서를 지킨다.
- upstream 저장소 자체는 수정하지 않는다.

### 6. TUI 재시작

plugin, agent, skill registry는 OpenCode 시작 시 1회 로드된다. CLI는 같은 프로세스에서 즉시 인식하지만, TUI는 재시작해야 새 컨트롤러와 에이전트 정의를 읽는다. 재시작 전에 `-Verify` 가 모두 MATCH 인지 확인한다.

### 7. live E2E 검증 (2026-11-19)

전역 설치본으로 실제 `opencode run --agent Verifier-Team-Lead --auto --format json` 프로세스 3개를 임시 프로젝트에서 실행했다. 기존 state 디렉터리는 재사용하지 않았다.

| 시나리오 | run_id | 결과 |
|---|---|---|
| N=2 둘 다 PASS → apply → report | `vtl-20261119-083836` | phase=done, round=1, applied=true |
| N=2 하나 FAIL → fix → 전체 재검증 PASS | `vtl-20261119-084346` | phase=done, round=2, C2 prior=FAIL |
| 0조건 + 명시적 사용자 승인 | `vtl-20261119-085305` | phase=done, verification_skipped=true |

증거는 `tests/verifier-loop-v3/evidence/live/` (transcript, ledger, verify-*.md, command, prompt) 에 있고 상세 문서는 `docs/2026-11-19-verifier-loop-v3-live-test.md` 다.

## 리드 프롬프트 병합 (C2, 2026-11-19)

`374/130` 은 저장소 어디에도 정의가 없다. 이번 작업의 해석은 다음과 같다.

- `374` = upstream 고정 ref `8519da4` 의 `.opencode/agents/Verifier-Team-Lead.md` 줄 수. `[IO.File]::ReadAllLines()` 실측은 373줄이고, 끝 개행을 한 줄로 세면 374다.
- `130` = 2026-11-18 컨트롤러 프로토타입 적용 시점의 이 repo 리드 줄 수. 근거는 `docs/evidence/2026-11-18-verifier-loop-controller/APPLY-REPORT.md:13` (`Verifier-Team-Lead.md | 130 | E97C...`).
- 즉 "upstream 374줄 리드에서 130줄 프로토타입으로 줄이면서 빠진 규칙"을 뜻한다.

병합한 규칙:

- Instruction precedence, 하드 리밋(bash read-only, 파일 생성 금지), Gate 1-7 (PURPOSE/PAIN, 5조건 예산, 질문 우선, KEEP/MODIFY/DELETE, DECISION/COST/NEXT, continue 범위 아님, 아부 금지)
- 조건 도출 3-5개 규칙, answer contract, ASD-STE100 한국어 규칙, 예시, failure modes, pre-send checklist

유지한 v3 규칙: VTL envelope, 0조건 명시 승인, 1조건=1검증자, work barrier, begin_dispatch 전체 배치, ledger/next/wait/report 만 제어 신호, report/apply gate, user-only stop, multi-run.

최종 텍스트 훅: `VTL_FINAL: {"v":1,...}` 한 줄. `verifier_loop_report` 의 `run_id/can_report/complete/terminal/all_pass/applied/phase/checklist_paths` 를 그대로 복사한다. `can_report=true` 일 때만 쓴다. `DECISION: done` 은 `complete=true` 이고 (`applied=true` 또는 0조건) 일 때만 쓴다. `complete=false` 면 `DECISION` 은 `not done` 또는 `blocked` 다. 계약 테스트는 `tests/verifier-loop-v3/test-c2-c3-contract.ps1` 이 검사한다.

## upstream 상태 (실측 2026-11-18)

| 항목 | 값 | 확인 |
|---|---|---|
| 공개 여부 | PRIVATE | `gh repo view ezreal12/verifier-team-loop --json visibility` |
| 기본 브랜치 | `main` | 동일 |
| 커밋 | 5개 (`8519da4`) | `git log --oneline` |
| 태그 / 릴리스 | 없음 | `git tag`, `git ls-remote --tags`, `gh release list` 모두 공백 |
| LICENSE | 없음 | `git ls-files` 에 LICENSE/NOTICE/COPYING 없음 |
| 요구 OpenCode | 1.19+ (`permission.edit` 경로 패턴) | upstream `README.md` |

- **태그가 없으므로 기본 ref 는 커밋 SHA 다.** 현재 `8519da4c7513659478375024c5d22c99c5c15b59`.
- **LICENSE 가 없다.** 개인 repo 로 쓰는 동안은 문제가 없지만, 제3자 배포·public 전환 시 라이선스가 먼저 필요하다.

## 설치 (1회, 멱등)

```powershell
.\scripts\install-verifier-team-loop.ps1 -SelfTest             # 오프라인 정책 테스트
.\scripts\install-verifier-team-loop.ps1                       # pin 검증 + baseline (배포 0)
.\scripts\install-verifier-team-loop.ps1 -Ref <commit-sha>     # 다른 커밋으로 baseline 이동
.\scripts\install-verifier-team-loop.ps1 -AllowFloatingRef -Ref main
.\scripts\install-verifier-team-loop.ps1 -IncludeRepoOwned     # repo 파일까지 후보로
.\scripts\install-verifier-team-loop.ps1 -IncludeRepoOwned -Force
.\scripts\install-verifier-team-loop.ps1 -DryRun               # 선행 조건 + ref 정책
```

`-Version` 은 `-Ref` 의 alias 다. 종료 코드는 0 성공, 1 선행/검증 실패, 2 ref 정책 위반, 3 덮어쓰기 차단이다.

**스크립트가 하는 일**

1. **prereq + ref 정책.** Git, OpenCode(1.19 미만이면 경고), 비공개 repo 접근을 확인한다. `git ls-remote` 결과로 ref 종류를 분류하고 branch/short SHA/미확인 이름을 거부한다.
2. **source 준비 + pin 검증.** clone 또는 fetch + `checkout --force $Ref` 후, `HEAD` 와 `$Ref^{commit}` 이 같은지 검사한다. 다르면 exit 2 로 멈춘다.
3. **배포물 검증.** upstream 3파일이 실제로 존재하는지 확인한다. 없으면 구조 변경으로 보고 중단한다.
4. **소유권/manifest 계획.** repo-owned 는 기본 skip 한다. 배포 후보는 manifest 해시와 비교해 CREATE/SKIP/UPDATE 로 나누고, foreign/newer 는 `BLOCKED_*` 로 차단한다.
5. **백업 + 복사.** 허용된 파일만 `~/.opencode-skill-backups/verifier-team-loop/bak.<ts>/` 에 백업한 뒤 교체한다 (최대 3개 보관).
6. **검증 + 기록.** 존재, 크기 > 100 bytes, source 해시 일치를 확인한다. `.version` 과 install manifest 에 ref/HEAD/파일 해시를 기록하고, `opencode debug skill` 인식은 best-effort 로 확인한다.

installer 는 upstream baseline 을 고정하고 덮어쓰기를 막는 가드다. repo-owned 4파일의 정본 배포는 `sync-global-config.ps1` 이 한다. 순서는 **install -> sync -> verify** 다.

## 검증

```powershell
# 1. source clone + marker
Get-Content "$env:USERPROFILE\.verifier-team-loop\.version"

# 2. 네 파일 해시 일치 (repo -> global)
$root = (Get-Location).Path
$pairs = @(
  @{ s = "$root\.opencode\plugins\verifier-loop-controller.js"; d = "$env:USERPROFILE\.config\opencode\plugins\verifier-loop-controller.js" },
  @{ s = "$root\.opencode\agents\Verifier-Team-Lead.md";        d = "$env:USERPROFILE\.config\opencode\agents\Verifier-Team-Lead.md" },
  @{ s = "$root\.opencode\agents\Verifier-Team-Member.md";      d = "$env:USERPROFILE\.config\opencode\agents\Verifier-Team-Member.md" },
  @{ s = "$root\.opencode\skills\verifier-team-loop\SKILL.md";  d = "$env:USERPROFILE\.config\opencode\skills\verifier-team-loop\SKILL.md" }
)
foreach ($p in $pairs) {
  $a = (Get-FileHash -LiteralPath $p.s -Algorithm SHA256).Hash
  $b = (Get-FileHash -LiteralPath $p.d -Algorithm SHA256).Hash
  "{0}: {1}" -f (Split-Path -Leaf $p.d), $(if ($a -eq $b) { 'MATCH' } else { 'DIFF' })
}

# 3. 스크립트 내장 검증
.\scripts\sync-global-config.ps1 -Verify

# 4. OpenCode 인식
opencode agent list | Select-String 'Verifier-Team'
# expected: Verifier-Team-Lead (primary), Verifier-Team-Member (subagent)

opencode debug skill | Select-String 'verifier-team-loop'
# expected: name + location = ~/.config/opencode/skills/verifier-team-loop/SKILL.md
```

**2026-11-18 실측 결과**: DryRun exit 0, 실제 설치 exit 0, 2회차 실행 `이미 최신 (해시 동일). SKIP.`, 3파일 해시 전부 MATCH, `opencode agent list` 에 두 에이전트 표시, `opencode debug skill` 에 `verifier-team-loop` 표시. 설치 직후 CLI 는 이미 인식했고, TUI 는 재시작해야 반영된다.

**v3 (2026-11-19)**: 컨트롤러 core 9/9 + E2E 8/8 + legacy 1/1 = 18/18 PASS. 전역 4파일 동기화와 live run까지 완료했다. 증거: `tests/verifier-loop-v3/evidence/w3-summary.md`.

## 사용

```text
TASK: <한 문장으로 무엇을 만들거나 해야 하는지>
COND: <합격 조건 1>
COND: <합격 조건 2>
```

- 검증 에이전트 수 = 조건 수. 조건 1개당 검증자 1명이다.
- 조건 0개는 사용자가 `zero_authorized:true` 와 `zero_reason` 을 명시했을 때만 허용한다. 리드가 추론하지 않는다.
- 리드는 파일을 쓰지 않는다. 검증 체크리스트만 `.opencode/state/verifier-team-loop/<run_id>/verify-NN.md` 에 남는다.
- 모든 조건이 PASS이고 apply가 끝나야 완료 보고가 가능하다. 실패 시 최대 3라운드, 라운드마다 전체 재검증이다.
- 계약 전문: `docs/12-verifier-sisyphus.md`.

## 업데이트

```powershell
# 1) baseline 을 최신 main 으로 (재현성 낮음, 명시적 opt-in)
.\scripts\install-verifier-team-loop.ps1 -AllowFloatingRef -Ref main

# 2) 권장: 정본 배포 + 해시 검증
.\scripts\sync-global-config.ps1; if ($?) { .\scripts\sync-global-config.ps1 -Verify }

# 3) TUI 재시작
```

repo-owned 파일은 installer 기본 배포 대상이 아니다. `-IncludeRepoOwned` 를 쓰면 manifest/foreign/newer 가드가 먼저 적용된다. **버전을 올릴 때는 installer 의 기본 `$Ref` 값을 함께 갱신한다.** installer 실행 후 sync를 생략하면 전역 파일은 바뀌지 않지만, 새 baseline 만 기록된다.

## 제거

```powershell
Remove-Item "$env:USERPROFILE\.config\opencode\agents\Verifier-Team-Lead.md"   -Force
Remove-Item "$env:USERPROFILE\.config\opencode\agents\Verifier-Team-Member.md" -Force
Remove-Item "$env:USERPROFILE\.config\opencode\skills\verifier-team-loop"      -Recurse -Force
Remove-Item "$env:USERPROFILE\.config\opencode\plugins\verifier-loop-controller.js" -Force
Remove-Item "$env:USERPROFILE\.verifier-team-loop"                            -Recurse -Force
Remove-Item "$env:USERPROFILE\.opencode-skill-backups\verifier-team-loop"      -Recurse -Force
Remove-Item "$env:USERPROFILE\.opencode-skill-backups\verifier-loop-v3"        -Recurse -Force
```

## 다른 PC 재현

1. `git clone` this repo
2. `gh auth login` (또는 git credential 설정). **비공개 repo 라 인증이 없으면 설치가 실패한다**
3. `.\scripts\install-verifier-team-loop.ps1 -SelfTest` 로 정책을 확인한 뒤 `.\scripts\install-verifier-team-loop.ps1` (baseline 고정, repo 파일 배포 0)
4. `.\scripts\sync-global-config.ps1; if ($?) { .\scripts\sync-global-config.ps1 -Verify }`
5. OpenCode TUI 재시작

## 알려진 한계 / Anti-patterns

- **비공개 repo + 템플릿 배포의 충돌.** 이 repo 를 제3자에게 주면, 그 사람이 `ezreal12/verifier-team-loop` 접근 권한이 없으면 installer 가 `git ls-remote` 단계에서 실패한다. 배포 대상이 본인 PC 들뿐일 때만 이 구조가 성립한다. 제3자 배포가 필요하면 (a) collaborator 초대, (b) public 전환 + LICENSE 추가, (c) 릴리스 아티팩트 배포 중 하나를 먼저 정해야 한다.
- **태그 없음.** `-Ref` 기본값이 SHA 라 재현성은 확보되지만, "최신"을 사람이 읽기 어렵다. upstream 에 semver 태그를 추가하는 것을 권장한다.
- **LICENSE 없음.** upstream 에 라이선스 파일이 없다. public 전환 전에 추가해야 한다.
- **installer 로 repo-owned 파일을 덮지 않는다.** 기본 배포는 0개다. 정본 배포는 sync 이고, 순서는 **install -> sync -> verify -> TUI restart** 다.
- **`opencode.jsonc` 수정 불필요.** skill 은 user-level 자동 스캔, agent 는 `~/.config/opencode/agents/` 자동 스캔이다. 권한 패턴도 에이전트 frontmatter 의 `permission` 블록이 담당한다.
- **`sync-global-config.ps1` 소유 범위는 verifier 4파일이다.** controller, lead, member, skill 을 백업 후 복사한다. installer 는 baseline/guard 만 담당한다. 그 밖의 config, plugin, agent, instruction, `AGENTS.md` 동기화는 기존 동작을 유지한다.
- **TUI 재시작.** config 와 skill registry 는 startup 에 1회 로드된다. CLI 는 즉시 반영되지만 TUI 는 재시작해야 한다.
- **`vendor/` submodule 을 쓰지 않은 이유.** private submodule 은 권한 없는 clone 에서 `--recursive` 실패를 만들고, `--recursive` 없이 clone 하면 빈 디렉터리가 조용히 생긴다. 그리고 에이전트를 `.opencode/agents/` 로 노출하는 문제는 submodule 로 해결되지 않아 installer 가 어차피 필요하다.
