# Ubuntu 포트 (2026-11-27)

대상: Ubuntu (aarch64, bash). 원본 `scripts/*.ps1` 37개는 수정하지 않았다.
포트는 같은 이름의 `scripts/*.sh` 로 추가했고, 공용 헬퍼는 `scripts/lib/common.sh` 이다.

## 1. 포트 매핑

| 그룹 | 원본 (.ps1) | 포트 (.sh) |
|---|---|---|
| core-sync | install-opencode, sync-global-config, sync-omo-user, sync-all, enable-opencode-localdumps | 동일 이름 `.sh` |
| omo-skills | install-omo, install-superpowers, install-mattpocock-skills, install-pm-skills, install-ripgrep | 동일 이름 `.sh` |
| frankbria-mnm | install-frankbria, install-mnm, install-graphify, diagnose-frankbria-launch | 동일 이름 `.sh` |
| verifier-sup | install-verifier-team-loop, install-opencode-supervisor, opencode-supervisor, opencode-supervisor-start | 동일 이름 `.sh` |
| sup-tools | opencode-continue, opencode-crash-cleanup, opencode-housekeeping, verify-opencode-supervisor | 동일 이름 `.sh` |
| self-audit | install-self-audit-complete, install-all-self-audit-tools, create-self-audit-{plugins,rules,skills}, install-cross-project-session-insight | 동일 이름 `.sh` |
| diag | diagnose-opencode-env, compare-diagnosis, measure-rule-context, audit-agent-capabilities, probe-agent-tools | 동일 이름 `.sh` |
| docs-tools | install-mdbook, install-opendeepwiki-agent | 동일 이름 `.sh` |
| 기존 파일 | opencode-shim.sh (기본 agent `build`→`OpenCode-Builder`, Windows 경로 주석 제거) | 수정 |

`check-plugin-exports.mjs` 는 Node 스크립트라 포트가 필요 없다.
`.opencode/plugins/*.js` 중 `python` 을 직접 부르던 4개는 `python3` 로 바꿨다 (Windows 는 `python`).
`install-opendeepwiki-agent.sh` 는 Windows 원본과 같이 고정 커밋 `e4068d0fb3aff95c1ea81bcb0547af3fee040305` pin 검증, fresh/legacy DB 마이그레이션, JWT 고유 비밀값, 이전 설치 잔재 정리, 업그레이드 후 healthy 서버 재기동, fail-closed 오류 보고를 수행한다(무음 대체 없음).

### 공통 변환 규칙

- 경로: `$env:USERPROFILE` → `$HOME`, 설정 디렉터리는 `opencode_config_dir` (`~/.config/opencode`).
- 사용자 환경변수(HKCU): `~/.bashrc` / `~/.profile` 의 마커 블록 (멱등).
- winget / 시스템 설치: 명령을 **출력만** 하고 sudo 는 자동 실행하지 않는다.
- 작업 스케줄러: `systemd --user` 유닛을 쓰되 enable 은 수동 (`loginctl enable-linger` 는 헤드리스용 안내).
- WER LocalDumps (HKCU): 대응 없음. 보고 + 수동 명령 안내만 한다.
- JSON: `python3 -I` 로 처리 (`-I` 는 현재 디렉터리 import 차단).
- junction: `ln -sfn`.

## 2. 검증 (포트별, 모두 샌드박스 HOME 기준)

- 전 `.sh`: `bash -n` 통과, 실행 권한, BOM/CRLF 없음.
- `shellcheck -S warning` (uvx shellcheck-py): 전 파일 통과 (`scripts/lib/common.sh` 의 SC2155 는 통합 단계에서 수정).
- `--help`: 37개 exit 0. `opencode-shim.sh` 는 인자를 그대로 `opencode` 에 넘기는 셔임이라 `--help` 가 `opencode` 로 전달되며, 설치되지 않은 PC 에서 127 이 나온다. 정상 동작.
- 실제로 실행해 본 것: install-frankbria / install-mnm (실제 clone, 샌드박스 HOME), install-verifier-team-loop (`--self-test` 25/25, file:// fake upstream), opencode-supervisor (가짜 opencode), verify-opencode-supervisor (C1–C4 PASS, C5 FAIL, 아래 §4), mattpocock (v1.3.1 실제 clone, 27 skill), pm-skills (v2.33.0 실제 clone, 68 skill / agent 6 / command 11), diagnose-opencode-env (가짜 opencode fixture 3종), probe-agent-tools / audit-agent-capabilities (가짜 opencode, LLM 호출 없음).
- 실행하지 않은 것: 실제 `opencode` 바이너리, 실제 LLM 호출, 실제 `~/.claude` / `~/.omo` 쓰기 (샌드박스에서만 검증).

## 3. 이번 통합에서 고친 것

- `scripts/install-omo.sh`: 원본 포트 파일이 BOM + 줄바꿈 없음 상태로 깨져 있어서 재작성했다.
- `sync-global-config.sh`, `sync-omo-user.sh`: 백업 보관이 "3개 유지"라고 쓰여 있었지만 실제로는 4개가 남았다. 추가 전 2개만 남기도록 바꿨다.
- `install-frankbria.sh`: 스모크 테스트가 업스트림이 거부하는 `--max-calls` 를 써서 아무것도 검증하지 못했다. 검증으로 주장하지 않도록 SKIP 으로 바꿨다 (bash -n 과 `install.sh --help` 만 확인).
- `install-pm-skills.sh`: 백업과 raw 사본이 `skills/` 안에 있어서 OpenCode 스캔 시 중복 스킬로 등록될 수 있었다. `~/.opencode-skill-backups/` 로 옮겼다.
- `diagnose-opencode-env.sh`: `plugin.oh-my-openagent.loaded` 가 정확 일치라서 `oh-my-openagent@5.1.10` 같은 버전 항목을 놓쳤다. 접두사(`@`) 매칭으로 고쳤다.
- `scripts/lib/common.sh`: SC2155 수정.
- `.opencode/plugins/{guardrails-validator,instructor-tools,outlines-tools,sycophancy-defense}.js`: `python` → 플랫폼별 `PYTHON` 상수.
- `.opencode/skills/cross-project-session-insight/SKILL.md`: 검증 단계에 bash 형식 추가 (PowerShell 형식 유지).

## 4. 사용자 결정이 필요한 항목

1. **`install-mnm.sh` 의 `.githooks/pre-commit` 덮어쓰기**: 업스트림 훅으로 추적 중인 파일을 덮어쓴다 (백업은 매번 생성). 원본 `.ps1` 도 같은 동작인지 확인 후 결정 필요. 그 전까지 이 PC 에서 mnm 단계는 보류.
2. **`.opencode/plugins/mnm-force/` 디렉터리 없음**: `opencode.jsonc` 에는 mnm-force 항목이 있으나 저장소에 플러그인 소스가 없다. 진단 `mnm_force.plugin_source_exists` 가 critical FAIL 이다.
3. **`opencode.jsonc` 의 chrome-devtools `--userDataDir=%USERPROFILE%\...`**: Ubuntu 에서는 프로젝트 루트에 리터럴 `%USERPROFILE%` 폴더를 만든다. 플래그 제거를 권장하지만 Windows 프로필 위치가 바뀌므로 결정 필요.
4. **supervisor PHASE3 `sessionId` 미기록 (원본부터 있던 공백)**: `install-opencode-supervisor` 가 `session.json` 에 sessionId 를 쓰지 않아서 PHASE3 `continue` 가 빈 세션 ID 를 받는다. 세션을 찾는 방법 설계가 필요하다.
5. **verify C5 probe 키 불일치 (원본부터 있던 문제)**: `bash-timeout-guard.js` 는 훅을 평면 `"tool.execute.before"` 키로 돌려주는데 probe 는 중첩 키를 찾는다. probe 또는 플러그인 중 한쪽을 고쳐야 한다.
6. **Linux 고아 프로세스 정리**: DeadPid 종료 뒤 자식이 재부모화되어 cleanup 의 ppid 추적이 자식을 못 찾는다. supervisor 가 살아 있을 때 자식 PID 를 기록하거나 child subreaper 가 필요하다.
7. **`probe-agent-tools.sh` 기본 실행 여부**: 원본과 같이 기본으로 opencode 를 띄운다 (쿼터 사용). opt-in 으로 바꿀지 결정 필요.
8. **원본 `.ps1` 한글 깨짐**: `install-omo.ps1` 주석 일부와 `install-pm-skills.ps1` 한글 문자열이 이미 깨져 있다. 런타임 영향은 없지만 복구 원본이 필요하다.
9. **`.opencode/plugins/crash-checkpoint.js`**: AGENTS.md 가 언급하지만 저장소에 없다.
10. **`docs/` 의 `RESTRICTION-SURFACES` 정규식**: `.ps1` 만 인식하던 문제는 §9 에서 `.sh` 표면을 명시해 해소했다.

## 5. 미검증 (이 PC 에서 실행되지 않은 것)

- 실제 `opencode` fork 빌드와 실행 (§6 참고).
- sync-global-config 의 게이트 (bun 으로 플러그인을 로드, `@opencode-ai/plugin` / `zod` 해석 여부).
- `systemctl --user enable`, 실제 TUI stdin 동작, 실제 opencode 이벤트 스트림 형식.
- `uv --reinstall` 대 `--force` 의 동등성, `~/.profile` 대 `~/.bashrc` 의 로딩 차이.
- 인벤토리 행 수 (215 대 원본 헤더 219, pwsh 부재로 대조 불가).
- `install-verifier-team-loop` 의 실제 GitHub 저장소 접근.

## 6. 이 PC 설치 기록

- bun: 1.3.14 를 설치했다 (공식 설치기, 버전 인자 `bun-v1.3.14`). fork 루트의 `packageManager` 가 `bun@1.3.14` 로 고정돼 있다. 처음 설치한 1.4.5 는 `photon-node` 패치가 적용되지 않아 `bun install` 이 실패했다.
- gh: 로그인 상태 (계정 `ezreal12`), fork 접근 판정 "접근 가능".
- 설치 결과: 아래 §7 에 기록.

## 7. 설치 결과

- OpenCode fork: 설치 완료. `~/.opencode/bin/opencode`, 버전 `1.19.3+minimax.1`, 채널 `minimax`. 빌드는 두 번째 실행에서 약 4분 걸렸다 (bun 1.3.14). 소스 `~/.opencode-fork-src` 는 5.7GB.
- 다음 단계 대기: `install-omo.sh` (bun 필요, 완료), `sync-all.sh` 게이트 (bun 으로 플러그인 로드 검증, 미실행), `MINIMAX_API_KEY` 설정 (사용자 작업).

## 8. 검증 하네스 (2026-11-28)

`scripts/verify-ubuntu-support.sh` 는 Ubuntu 포트를 다시 검증하는 단일 진입점이다. 서브커맨드는 19개이고 `--list` 가 이름을 나열한다. 각 실행은 `PASS <name>` 또는 `FAIL <name>: <reason>` 한 줄과 exit 0/1 을 낸다. 실제 검사를 수행하며, 환경상 불가능하면 가짜 PASS 대신 FAIL 사유를 쓴다.

| 서브커맨드 | 검사 내용 |
|---|---|
| `static` | `bash -n`, `shellcheck -S warning`, BOM/CRLF, 실행 권한 |
| `pairing` | `scripts/*.ps1` 37개에 같은 이름 `.sh` 가 있는지 (37/37) |
| `plugin-gate` | `check-plugin-exports.mjs` + `.opencode/plugins/.test/_smoke.js` |
| `global-plugins` | 전역 behavior plugin 4개 존재 + `cmp` + `sync-global-config.sh --verify` |
| `config` | `%USERPROFILE%` 0, 미해결 `file://` plugin spec 0, `opencode debug config` rc0 |
| `xdg-refs` | W4 installer 3개(`install-omo.sh`, `install-mattpocock-skills.sh`, `install-superpowers.sh`)에 리터럴 config 경로 0, `.ps1` 안내 0 |
| `harness-static` | fake bootstrap, repo `node_modules` 미의존, evidence 삭제 없음 |
| `e2e-portable` | e2e `.sh` 3개의 `bash -n`, Windows 토큰 0, 프로세스 소유자 2개의 EXIT trap |
| `supervisor-static` | guard probe 키, PHASE3 토큰, opt-in probe, 고아 정리 |
| `docs` | 문서 참조 일치, 20개 이름(19 + `--list`) 기재, `RESTRICTION-SURFACES` 가 `.sh` 포함 |
| `help-static` | 포트 37개가 `-h/--help` 로 exit 0 |
| `global-runtime` | `/tmp` 에서 `opencode debug config` behavior origin 4개 + import 4/4 |
| `arch-both` | architecture invariants 9/9 (현재 트리 + `node_modules` 없는 클린 복사) |
| `diagnose-clean` | `/tmp` 에서 `diagnose-opencode-env.sh` exit 0, warning 0 |
| `sandbox-onboarding` | 전역 config 트리만 복사한 `/tmp` 샌드박스에서 `debug config`/`agent list`/`debug skill` rc0 (sync-all 없음, 실제 `~/.omo` 불변) |
| `user-smoke` | `/tmp` 에서 `opencode run --auto` 1회, 600초 제한 |
| `behavior-e2e` | `.test/_e2e.js` 6개 이상 통과 + timeout 없는 bash 거부 |
| `idempotent` | `sync-all.sh` 2회 결과 동일, backup <=3 |
| `engine-hardening` | `/tmp` 인라인 픽스처로 `:`/`;` 분할 안전 + ledger lost update 0 |

```bash
bash scripts/verify-ubuntu-support.sh --list
bash scripts/verify-ubuntu-support.sh static
bash scripts/verify-ubuntu-support.sh behavior-e2e
```

`user-smoke`, `idempotent`, `arch-both`, `sandbox-onboarding` 은 repo 밖(전역 config, `os.tmpdir`, 생성 evidence)을 건드린다. 머신 전체를 검증할 때만 실행한다.

## 9. RESTRICTION-SURFACES (Ubuntu)

`RESTRICTION-SURFACES` 는 포트 작업이 건드리지 않거나 접근하지 않아야 하는 표면이다. Windows 원본 `.ps1` 은 수정하지 않는다. Ubuntu 포트에서 보호 경로·비밀 파일 접근을 금지하는 표면은 `.sh` 기준으로도 검사한다.

| 표면 | 규칙 | 검증 |
|---|---|---|
| `scripts/*.ps1` | 수정 금지 | `pairing` 은 같은 이름 `.sh` 존재만 확인 |
| `scripts/sync-global-config.sh`, `scripts/sync-omo-user.sh` | `~/.omo`, `auth.json`, OpenCode DB 를 읽거나 출력하지 않는다 | `static`, `xdg-refs` |
| `scripts/opencode-crash-cleanup.sh` | 고아 프로세스만 정리한다 | `supervisor-static` |
| `scripts/probe-agent-tools.sh` | 기본 경로에서 opencode/LLM 을 실행하지 않는다 (`--run` opt-in) | `supervisor-static` |
| `scripts/verify-ubuntu-support.sh` | 비밀값을 출력하지 않는다 | 비밀값을 읽는 검사가 없다 |

`.sh` 참조도 `RESTRICTION-SURFACES` 로 센다. 이 문서의 §9 와 `scripts/audit-agent-capabilities.sh` 의 `RESTRICTION-SURFACES` 규칙이 `.ps1` 만 인식하던 문제는 이 절의 `.sh` 표면 명시로 해소한다.
