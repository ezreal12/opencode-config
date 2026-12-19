# 14. 설치·업데이트 단일 경로 (deploy-all)

작성: 2026-12-07. 계기: 같은 날 `local_llm` 프로젝트에서 `exp-system-agent` 가 서비스 다운을 스스로 복구하지 못했다. 원인은 복구 기능이 아니라 **설치 누락**이었다. 경험 플러그인과 에이전트는 전역에 배포됐지만, `exp_recover` 가 기동에 쓰는 `~/.config/opencode/experience-service/service.py` 번들은 어떤 installer 실행 목록에도 들어 있지 않았다. "최신으로 누락없이 업데이트" 요청을 개별 스크립트 나열로 처리한 결과다.

## 목표

설치가 필요한 모든 기능을 **하나의 레지스트리**에 등록하고, **하나의 실행기**가 그것을 순회하며, 실행 후 **선언된 목적지 전부**를 검증한다. 기능을 추가할 때 레지스트리에 등록하지 않으면 배포되지 않고, 등록했는데 결과물이 없으면 FAIL 로 드러난다.

## 구성

| 파일 | 역할 |
|---|---|
| `scripts/deploy/manifest.json` | 기능 레지스트리. 기능마다 tier, runner, provides, 전제조건, 부작용을 선언 |
| `scripts/deploy-all.ps1` | Windows 실행기 + 검증기. manifest 만 읽는다 |
| `scripts/deploy-all.sh` | Linux/macOS 실행기. 같은 manifest 사용 |
| `.opencode/instructions/deploy-discipline.md` | 상시 주입 규칙 (트리거·금지·완료 조건) |
| `AGENTS.md` §25 | 프로젝트 전역 규칙 |
| `.opencode/state/deploy/last-report.json` | 실행 결과 (gitignored) |

## tier

| tier | 의미 | 네트워크 |
|---|---|---|
| `assets` | repo 파일을 전역 설정으로 동기화 | 없음 |
| `skills` | 서드파티 스킬 번들 clone/copy | 첫 실행 시 |
| `tools` | 외부 바이너리·저장소 (opencode fork, omo, mnm, frankbria, graphify, ripgrep, self-audit) | 있음 |
| `service` | 상주 프로세스 또는 예약 작업 (experience service, supervisor) | 설치에 따라 |

기본 실행은 전체 tier 다. `-Tier assets` 는 네트워크 없이 안전하게 돌릴 수 있다.

## manifest entry 계약

### runner

```json
{
  "id": "experience-system",
  "tier": "service",
  "kind": "runner",
  "runner": { "ps1": "scripts/experience-system/install.ps1", "sh": "", "ps1Args": [], "timeoutSec": 600 },
  "requires": { "bins": ["python"], "env": [] },
  "provides": [{ "path": "~/.config/opencode/experience-service/service.py", "kind": "file" }],
  "runtimeCheck": { "ps1": "...", "severity": "warn", "hint": "..." }
}
```

- `provides` 는 **결과물 경로**다. 존재 검사이며, 오타는 거짓 FAIL 을 만든다.
- `kind: "file" | "dir" | "glob"`. glob 은 최소 1개 매칭이면 통과.
- `verifyCommand` 는 실행 검사가 필요할 때 쓴다 (`npm ls -g`, `rg --version` 등). `expectExit` 기본 0.
- `runtimeCheck` 는 실행 중 상태(예: `/health`)를 본다. `severity: "warn"` 이면 FAIL 로 승격하지 않고 경고만 남긴다.
- `optional: true` 는 `-IncludeOptional` 없이는 건너뛴다. `requiresParams: true` 는 필수 인자(예: supervisor 의 `-ProjectDir`)가 있어야만 의미가 있으므로 같은 취급을 한다.

### mirror

```json
{
  "id": "mirror-plugins",
  "tier": "assets",
  "kind": "mirror",
  "mirror": {
    "source": ".opencode/plugins",
    "dest": "~/.config/opencode/plugins",
    "exclude": [".test/**", "exp-toolgate.js", "outlines-tools.js"]
  }
}
```

- 트리 단위로 **없으면 복사, 다르면 덮어쓰기, 같으면 건너뛰기**.
- `include` 가 있으면 source 루트의 해당 이름만 대상으로 한다 (등록 경로가 따로 있는 플러그인 4종).
- `-Verify` 는 해시까지 비교하고, `include` 가 있는 항목은 목적지의 잉여 파일도 보고한다.

## 왜 이 구조가 누락을 막는가

1. **열거의 출처가 하나다.** 실행기는 feature 이름을 모른다. 새 기능은 manifest 에만 추가될 수 있고, 추가하지 않으면 배포 대상이 아니다.
2. **검증이 복사 목록이 아니라 선언 목록을 본다.** "무엇을 복사했는지"가 아니라 "무엇이 있어야 하는지"를 확인한다. 복사 코드가 빠져도 검증이 잡는다.
3. **경로 소유자가 하나다.** 각 목적지에는 정확히 하나의 entry 가 있다. `mirror-*` 는 전역 자산 트리, runner 는 그 밖의 것을 소유한다. 그래서 같은 파일을 두 곳에서 관리하다 한쪽만 갱신되는 상태가 생기지 않는다.
4. **FAIL 이 완료 주장을 막는다.** exit 1 과 `gaps` 목록이 남는다. 규칙 문서는 `FAIL=0` 과 report 경로를 완료 조건으로 요구한다.

## 운영

```powershell
.\scripts\deploy-all.ps1                 # 전체 + 검증
.\scripts\deploy-all.ps1 -Tier assets    # 전역 자산만 (네트워크 없음)
.\scripts\deploy-all.ps1 -Only experience-system,mirror-skills
.\scripts\deploy-all.ps1 -Skip opencode-fork
.\scripts\deploy-all.ps1 -DryRun         # 계획 + 현재 격차, 쓰기 없음
.\scripts\deploy-all.ps1 -Verify         # 감사만
.\scripts\deploy-all.ps1 -Json           # 기계 판독용
```

`-DryRun` 과 `-Verify` 는 아무것도 쓰지 않는다. `-Verify` 는 설치가 아니다.

## 기능 추가 절차

1. installer 또는 복사 대상을 만든다.
2. `scripts/deploy/manifest.json` 에 entry 를 추가한다. `provides` 는 실제 결과물 경로로 채운다.
3. `.\scripts\deploy-all.ps1 -Verify` 로 **설치 전** FAIL 을 확인한다 (없으면 이미 통과이거나 provides 가 틀렸다는 뜻이다).
4. `.\scripts\deploy-all.ps1 -Only <id>` 로 실행하고 `FAIL=0` 을 확인한다.
5. `provides` 가 비어 있는 runner 는 통과로 보인다. 가능하면 경로를 채운다.

## 알려진 함정

- **경로 확장**: `~` 는 홈, `%NAME%` 은 환경변수. `%LOCALAPPDATA%` 는 Windows 에서만 의미가 있다.
- **다른 사용자 경로 기본값**: `install-opencode-supervisor.ps1` 과 `opencode-housekeeping.ps1` 의 `-ProjectDir`/`-OpencodeDir` 기본값은 다른 PC 경로다. supervisor 는 `optional` + `requiresParams` 로 두어 기본 실행에서 빠진다. 쓰려면 명시 인자로 직접 실행한다.
- **기본 배포가 0 인 installer**: `install-verifier-team-loop.ps1` 은 모든 대상이 `Owner=repo` 라 `-IncludeRepoOwned` 없이는 payload 를 쓰지 않는다. 대신 `global-config` + `mirror-agents` + `mirror-skills` 가 그 경로를 소유한다.
- **`~/.claude/skills`**: self-audit 3개 스킬은 OpenCode 설정 트리가 아니라 `~/.claude/skills` 에 놓인다. opencode 트리만 도는 검증기는 이들을 없는 것으로 오판한다.
- **npm 전역 경로**: `install-omo.ps1` 은 skip 판정에서 `~/.config/opencode/node_modules/oh-my-openagent` 를 보지만 실제 설치는 `npm -g` 다. 그래서 manifest 는 `verifyCommand: npm ls -g` 를 쓴다.
- **데몬 상속**: runner 가 백그라운드 서비스를 띄우면 그 프로세스가 호출자의 stdin/stdout 을 상속해 파이프를 붙잡을 수 있다. `deploy-all.ps1` 은 자식에게 빈 stdin 파일을 리다이렉트해 이 hang 을 막는다.

## 2026-12-07 사고 기록

- 증상: `local_llm` 세션에서 `exp_learn` → `ECONNREFUSED`, `exp_recover` → `service_script_missing`.
- 원인: `~/.config/opencode/experience-service/` 부재. `recovery.mjs` 의 후보 경로 4개 중 어느 것도 존재하지 않았다.
- 왜: `install.ps1` 의 번들 복사 단계는 `25af1b1` 에서 추가됐고, 그 커밋 이후 installer 를 실행한 적이 없다. 플러그인 파일만 수동 복사됐다.
- 수정: `deploy-all.ps1 -Only experience-system` 실행 → 번들 4파일 배치 + 서비스 기동 + `/health` `ready:true` 확인.
- 재발 방지: `experience-system` entry 의 `provides` 가 번들 4파일을 요구하고, `runtimeCheck` 가 `/health` 를 본다.
