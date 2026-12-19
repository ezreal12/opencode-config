# 프로젝트 환경의 전역 이식 & `opencode run` headless 실행 이슈 — 트러블슈팅 기록

**날짜**: 2026-09-06
**환경**: Windows 11, opencode-ai 1.18.29, oh-my-openagent(omo), MiniMax(Anthropic 호환) 프로바이더

## 1. 배경

`opencode-config` 저장소(현재 브랜치 `handover/2026-08-27-skill-research`, 작업 트리에 uncommitted 변경 포함)의 환경 — `opencode.jsonc`, 4개 skill, 2개 subagent, 1개 slash command, omo 플러그인 설정 — 을 README에 문서화된 "Full setup — with global apply" 절차를 따라 사용자 전역 OpenCode 환경(`~/.config/opencode/`)에 그대로 이식하고, 실제로 `opencode run`으로 정상 동작하는지 검증했다. 이 과정에서 두 가지 별개의 이슈가 발생했다.

## 2. 이슈 A — `install-omo.ps1` / `sync-omo-user.ps1` 파싱 실패

### 증상

README가 시키는 대로 `.\scripts\install-omo.ps1`을 실행하자, 스크립트 로직이 실행되기도 전에 PowerShell 파서 자체가 실패했다:

```
Missing closing ')' in expression.
Missing closing '}' in statement block or type definition.
```

에러가 가리키는 줄(113, 179, 213번째 줄)을 직접 열어보면 괄호·따옴표 모두 정상이었다 — 코드 문제가 아니라 **PowerShell이 파일을 잘못 읽고 있는 것**이었다.

### 원인

`xxd`로 파일 첫 바이트를 확인하니 두 스크립트 모두 **BOM(Byte Order Mark) 없는 순수 UTF-8**로 저장돼 있었다. Windows PowerShell 5.1은 `.ps1` 파일에 BOM이 없으면 UTF-8 여부를 자동 판별하지 못하고 시스템 기본 코드페이지로 바이트 단위로 읽는다. 그 결과 한글이나 em-dash(—) 같은 멀티바이트 UTF-8 시퀀스가 깨지면서, 우연히 따옴표/괄호처럼 보이는 바이트가 섞여 나와 파서가 "괄호가 안 닫혔다"고 오판했다.

이는 `README.md`의 (별개 사건인) mojibake 문제와는 무관한, **스크립트 실행 자체를 막는 진짜 버그**였다.

### 해결

두 파일에 UTF-8 BOM을 강제로 추가:

```powershell
$content = Get-Content -LiteralPath $f -Raw -Encoding UTF8
[System.IO.File]::WriteAllText($f, $content, [System.Text.UTF8Encoding]::new($true))  # $true = BOM 포함
```

재실행 결과 정상 동작 확인:
- `install-omo.ps1` → `bunx oh-my-openagent install` 성공, `doctor`도 통과 (ast-grep 미가용 경고 1개만 남음, 무관한 사항)
- `sync-omo-user.ps1` → `.omo/omo.jsonc`(MiniMax 전용 agent 오버라이드)를 `~/.omo/omo.jsonc`에 동기화 성공

### 교훈

이 저장소의 `.ps1` 스크립트에 한글 주석/문자열이 포함된 경우, **반드시 UTF-8 BOM 포함으로 저장**해야 Windows PowerShell 5.1 환경에서 안전하게 실행된다. BOM 없는 UTF-8은 macOS/Linux(pwsh 7+, bash)에서는 문제없이 동작하지만 Windows PowerShell 5.1에서는 파싱이 깨질 수 있다.

## 3. 이슈 B — `opencode run`(headless)에서 bash 권한 정책 때문에 응답 없이 종료

### 증상

전역 이식이 끝난 뒤, 새 빈 디렉터리에서 `--agent`/`-m` 지정 없이 순수 전역 설정만으로 다음 프롬프트를 실행했다:

> "playwright MCP 도구만 사용해서: 1) https://ko-fi.com/s/16ed6d5411 접속 2) 끝까지 스크롤 3) 반드시 스크린샷을 찍어서 파일로 저장해."

`default_agent`가 omo의 `Sisyphus - ultraworker`이므로 이 에이전트가 자동 실행됐다. 로그를 보면 실제로는 작업이 다 끝났다: 접속 → 스크롤 → `.playwright-mcp/`에 스크린샷 PNG 4개(각 ~245KB) 생성. 파일을 직접 열어 육안으로 확인한 결과 ko-fi 페이지가 정상적으로 끝까지 스크롤된 상태로 캡처돼 있었다 — **핵심 작업은 완전히 성공**.

문제는 그다음이었다. Sisyphus가 저장 결과를 확인하려고 `ls -la ".playwright-mcp/"` 같은 셸 명령을 실행하려 하자, 로그에 다음이 찍혔다:

```
evaluated permission=bash pattern="ls -la ..." action.action=ask
asking id=... permission=bash patterns=[...]
! permission requested: bash (...); auto-rejecting
disposing instance
```

권한 요청이 뜨자마자 자동 거부되고 세션이 즉시 종료되어, 사용자에게 보여줄 마무리 답변(완료 메시지) 없이 런이 끝났다.

### 원인

이식된 프로젝트 `opencode.jsonc`의 권한 설정:

```jsonc
"permission": {
  "bash": {
    "*": "ask",
    "git status*": "allow", "git diff*": "allow", "git log*": "allow",
    "npm test*": "allow", "npm run lint*": "allow", "npm run typecheck*": "allow",
    "bun test*": "allow", "bun run typecheck*": "allow"
  }
}
```

`ls`/`dir`는 허용 목록에 없어 `"*": "ask"` 규칙이 적용된다. TUI(대화형 세션)에서는 이때 사용자에게 확인 팝업이 뜨지만, `opencode run`은 **비대화형(headless)** 모드라서 답할 사람이 없다 — opencode는 이런 경우 자동으로 거부 처리하고, 거부 직후 에이전트 루프 자체를 종료한다.

**이건 버그가 아니라 의도된 안전장치(임의 bash 실행은 항상 확인받기)가 무인 자동화 상황과 부딪힌 것**이다. TUI에서 사람이 직접 쓸 때는 적절하지만, `opencode run`으로 스크립트/CI에서 무인 실행할 때는 확인 단계가 필요한 모든 셸 명령에서 조용히 끊겨버리는 부작용이 있다.

### 어떻게 확인했나 (해결이 아니라 우회 검증)

권한 정책 자체는 아직 고치지 않았다. 대신:
1. 실행 로그(`--print-logs`)로 실제 어느 단계까지 성공했는지, 왜 멈췄는지 확인
2. 생성된 스크린샷 PNG 파일들을 직접 열어 육안으로 내용 검증 (ko-fi 페이지 하단이 정상적으로 캡처됨을 확인)
3. "런이 텍스트 응답 없이 끝났다"는 사실과 "작업 자체는 성공했다"는 사실을 분리해서 사용자에게 보고

즉, **`opencode run`이 최종 요약 텍스트 없이 끝났다고 해서 작업이 실패한 것은 아니다** — 로그와 실제 산출물(파일)을 반드시 별도로 확인해야 한다는 것이 이번 사례의 핵심 교훈이다.

### 미해결 / 향후 개선 후보

- headless(`opencode run`) 용도로 별도의 더 관대한 권한 프로필을 두거나, `ls`/`dir`/`cat` 등 읽기 전용 명령을 `permission.bash` allow 목록에 추가하는 방안을 검토할 수 있다. 이번 세션에서는 적용하지 않았다 (사용자 결정 대기).
- 또는 `opencode run`이 권한 거부로 조기 종료될 때 최소한 "권한 거부로 중단됨"이라는 안내 텍스트를 생성하도록 프롬프트에 명시적으로 지시하는 것도 완화책이 될 수 있다.

## 4. 결론

- 이 저장소의 `.ps1` 스크립트는 이제 UTF-8 BOM 포함으로 저장되어 있으며, 앞으로 새 `.ps1` 스크립트를 추가할 때도 같은 방식으로 저장해야 한다.
- 전역 이식(skills/agents/commands/omo) 자체는 README 절차대로 정상 완료됨을 검증했다.
- `opencode run`을 무인·자동화 목적으로 쓸 때는, 엄격한 `permission.bash: {"*": "ask"}` 정책 하에서 셸 검증 스텝이 조용히 끊길 수 있다는 것을 알고 있어야 하며, 응답 텍스트가 없어도 실제 산출물(파일, MCP 결과)을 직접 확인해서 성공 여부를 판단해야 한다.
