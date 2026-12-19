# Exa MCP API Key — 프로젝트 로컬 통합 가이드

> **목적**: OpenCode + oh-my-openagent 환경에서 Exa 웹 서치 MCP를 **API 키 인증으로 무제한 사용**하도록 설정합니다.
> **적용 범위**: 특정 프로젝트 한정 (글로벌 무료 티어가 아닌, 키 인증된 Exa MCP가 그 프로젝트에서만 우선 사용).
> **최초 작성**: 2026-09-18
> **검증 완료 환경**: Windows 11 + PowerShell 5.1 + OpenCode (oh-my-openagent v4 stable) + Exa API 키

---

## 0. 핵심 요약 (TL;DR)

```text
1. Exa 대시보드에서 API 키 발급 (https://dashboard.exa.ai/api-keys)
2. 운영체제별 환경변수 EXA_API_KEY에 키 저장
3. 프로젝트 루트에 opencode.jsonc 작성 (아래 스니펫 그대로)
4. OpenCode 세션 재시작
5. 검증: websearch_web_search_exa 1회 호출 → 결과 받으면 성공
```

**작성할 `opencode.jsonc`**:
```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "exa": {
      "type": "remote",
      "url": "https://mcp.exa.ai/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "x-api-key": "{env:EXA_API_KEY}"
      }
    }
  }
}
```

**중요 규칙 (AGENTS.md 정책 준수)**:
- ❌ `opencode.jsonc`에 API 키 **평문 절대 금지** — 항상 `{env:EXA_API_KEY}` 참조만 사용
- ❌ API 키를 채팅 / Git 커밋 / 스크린샷에 노출 금지
- ✅ 키는 운영체제 환경변수에만 저장

---

## 1. 사전 조건 (Prerequisites)

| 항목 | 버전 / 위치 | 비고 |
|---|---|---|
| OpenCode | v1.x 이상 | `opencode --version` |
| oh-my-openagent | v4 stable (4.x) | v5 beta 비호환 (AGENTS.md §2) |
| Exa API 키 | https://dashboard.exa.ai/api-keys | 무료 티어 → 유료 티어 (월 $9+ 시작) |
| 셸 환경 | PowerShell 5.1+ / bash / zsh | 운영체제별 명령 차이 있음 |

**확인 명령**:
```bash
opencode --version
opencode mcp list
# "websearch" 서버가 보이면 omO 기본 Exa MCP가 글로벌에 등록된 상태
```

---

## 2. Step 1 — Exa API 키 발급

1. https://dashboard.exa.ai/api-keys 접속 → 로그인
2. **"Create API Key"** 클릭
3. 이름 입력 (예: "opencode-local") → 키 생성
4. **생성 직후 키 값 복사** (재확인 불가)
5. 키 형식: UUID (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`)

**보안 권장사항**:
- 키 이름에 사용 환경 명시 (예: "opencode-laptop", "opencode-work")
- 키 회전 주기: 90일
- 유출 의심 시 즉시 **Revoke** → 재발급

---

## 3. Step 2 — 환경변수 저장

운영체제별 명령. **영구 적용** 권장 (프로젝트마다 재설정 불필요).

### 3.1 Windows (PowerShell 5.1+)

**현재 사용자 영구 저장** (가장 일반적):
```powershell
[Environment]::SetEnvironmentVariable("EXA_API_KEY", "<YOUR_KEY>", "User")
```

**기존 값 덮어쓰기 (이미 설정된 경우)**:
```powershell
[Environment]::SetEnvironmentVariable("EXA_API_KEY", "<NEW_KEY>", "User")
```

**검증** (새 PowerShell 창에서):
```powershell
Get-ChildItem Env:EXA_API_KEY | Format-List Name,Value
# 출력에 Value: <YOUR_KEY> 보이면 성공
```

**현재 세션 한정** (영구 저장 없이):
```powershell
$env:EXA_API_KEY = "<YOUR_KEY>"
# 이 셸 종료 시 사라짐 — 테스트용으로만 사용
```

### 3.2 macOS / Linux (bash)

**`~/.bashrc` 또는 `~/.bash_profile`에 추가** (영구):
```bash
echo 'export EXA_API_KEY="<YOUR_KEY>"' >> ~/.bashrc
source ~/.bashrc
```

**검증**:
```bash
echo "$EXA_API_KEY"
# 출력에 키 값 보이면 성공
```

### 3.3 macOS / Linux (zsh)

**`~/.zshrc`에 추가** (영구):
```bash
echo 'export EXA_API_KEY="<YOUR_KEY>"' >> ~/.zshrc
source ~/.zshrc
```

### 3.4 WSL (Windows Subsystem for Linux)

WSL 안은 별도 Linux 환경이므로 **3.2 또는 3.3** 절차 그대로 따를 것. Windows 환경변수와 자동 공유되지 않음.

---

## 4. Step 3 — `opencode.jsonc` 작성

### 4.1 파일 위치

**프로젝트 루트** (가장 가까운 Git 디렉토리까지 traverse):
```
<project_root>/opencode.jsonc
```

예: `C:\Users\<user>\Desktop\work\myproject\opencode.jsonc`

**왜 프로젝트 루트인가** (출처: https://opencode.ai/docs/config/):
- OpenCode의 config 병합 우선순위: **프로젝트 로컬이 글로벌을 override**
- 다른 프로젝트에는 영향 없음 (전역 무료 티어 그대로)
- 저장소별로 다른 키 사용 가능

### 4.2 파일 내용 (그대로 복사)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "exa": {
      "type": "remote",
      "url": "https://mcp.exa.ai/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "x-api-key": "{env:EXA_API_KEY}"
      }
    }
  }
}
```

### 4.3 각 필드 설명

| 필드 | 값 | 의미 |
|---|---|---|
| `type` | `"remote"` | 원격 MCP 서버 (로컬 stdio 아님) |
| `url` | `https://mcp.exa.ai/mcp` | Exa 공식 MCP 엔드포인트 |
| `enabled` | `true` | 자동 연결 활성화 |
| `oauth` | `false` | OAuth 자동 감지 비활성화 (헤더 우선 강제) |
| `headers.x-api-key` | `{env:EXA_API_KEY}` | Exa 공식 인증 헤더 (출처: https://docs.exa.ai/reference/exa-mcp) |

### 4.4 작성 방법

**옵션 A — 메모장으로 직접 작성** (Windows):
1. 메모장 열기
2. 위 내용 붙여넣기
3. **다른 이름으로 저장**:
   - 파일 형식: **모든 파일 (*.*)**
   - 파일 이름: `opencode.jsonc`
   - 인코딩: UTF-8

**옵션 B — PowerShell로 작성**:
```powershell
@'
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "exa": {
      "type": "remote",
      "url": "https://mcp.exa.ai/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "x-api-key": "{env:EXA_API_KEY}"
      }
    }
  }
}
'@ | Set-Content -LiteralPath "opencode.jsonc" -Encoding UTF8
```

**옵션 C — bash / zsh**:
```bash
cat > opencode.jsonc << 'EOF'
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "exa": {
      "type": "remote",
      "url": "https://mcp.exa.ai/mcp",
      "enabled": true,
      "oauth": false,
      "headers": {
        "x-api-key": "{env:EXA_API_KEY}"
      }
    }
  }
}
EOF
```

### 4.5 JSONC 유효성 검증 (작성 직후)

**Windows (Python)**:
```powershell
Get-Content -LiteralPath "opencode.jsonc" -Raw | %{ $_ -replace '(?m)^\s*//.*$', '' -replace '(?s)/\*.*?\*/', '' } | python -m json.tool
```

에러 없이 pretty-print 출력되면 OK.

**macOS / Linux**:
```bash
# 주석 제거 후 검증
sed 's|//.*||g; /^\s*$/d' opencode.jsonc | python3 -m json.tool
```

**jq가 있다면 더 간단**:
```bash
jq . opencode.jsonc
```

### 4.6 평문 키 미포함 검증 (필수!)

```bash
grep -E '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' opencode.jsonc
```

출력 0줄이어야 함 (UUID 패턴 미존재). 1줄이라도 나오면 **키를 평문으로 적은 것** → 즉시 제거하고 `{env:EXA_API_KEY}`로 교체.

---

## 5. Step 4 — OpenCode 세션 재시작

`opencode.jsonc` 변경은 **OpenCode 세션 시작 시점**에 한 번 로드됩니다. 환경변수와 마찬가지로 세션 진행 중 변경 불가.

**재시작 방법**:
- **TUI 환경**: `Ctrl+C` → `opencode` 재실행
- **새 PowerShell / 터미널 창**에서 `opencode` 실행
- **VS Code / IDE 확장**: 확장 재로드 또는 IDE 재시작

**재시작 이유**:
- MCP 클라이언트는 세션 시작 시점에 환경변수와 config를 읽어옴
- 실행 중 변경 시: 헤더 없는 기존 연결이 그대로 사용됨 → 429

---

## 6. Step 5 — 검증

### 6.1 MCP 서버 상태 확인

```bash
opencode mcp list
```

**기대 출력**:
```
| ??exa         connected
|               https://mcp.exa.ai/mcp
| ??websearch   connected          ← omO 기본 (글로벌, 무료 티어)
|               https://mcp.exa.ai/mcp?tools=web_search_exa
```

**`exa`가 `connected`로 표시되지 않으면**:
- 환경변수 설정 확인 (3.x 절차 재실행)
- `opencode.jsonc` JSON 유효성 재확인 (4.5)
- OpenCode 세션 재시작 (5번)

### 6.2 머지된 설정 확인 (선택)

```bash
opencode debug config | grep -A 5 "exa"
```

`x-api-key: <마스킹된_키>` 가 보이면 정상. 보이지 않으면 헤더 미적용.

### 6.3 실제 검색 테스트

OpenCode 세션 내에서:
```
> websearch_web_search_exa 도구로 "opencode MCP setup" 검색해줘
```

**성공 신호**:
- 200 응답 + 실제 결과 텍스트 반환
- 429 에러 미발생
- 결과의 URL / 제목 / 요약이 정상

**실패 신호** (트러블슈팅으로 이동):
- "hit Exa's free MCP rate limit" → 7.1 참조
- "401 Unauthorized" → 7.2 참조
- "no such tool" → 7.3 참조

---

## 7. 트러블슈팅

### 7.1 "You've hit Exa's free MCP rate limit" (429)

**증상**: 검색 호출 시 429 에러.

**원인**: `EXA_API_KEY` 환경변수가 비어있거나 MCP 클라이언트가 이를 못 읽음.

**해결**:
1. 새 PowerShell 창에서 환경변수 확인:
   ```powershell
   Get-ChildItem Env:EXA_API_KEY | Format-List Name,Value
   ```
2. 빈 값이면 다시 설정:
   ```powershell
   [Environment]::SetEnvironmentVariable("EXA_API_KEY", "<YOUR_KEY>", "User")
   ```
3. **OpenCode 세션 재시작** (이 단계 빠뜨리면 그대로 429)

### 7.2 "401 Unauthorized"

**증상**: 검색 시 401 에러.

**원인**:
- (a) 키 값 자체가 잘못됨 (오타, 폐기된 키)
- (b) `x-api-key` 헤더가 Exa 서버에 도달하지 못함 (OAuth 자동 감지가 우선)

**해결**:
1. Exa 대시보드에서 키 값 재확인 (https://dashboard.exa.ai/api-keys)
2. `opencode.jsonc`에 `"oauth": false` 있는지 확인 — 이게 없으면 OAuth가 자동 감지되어 헤더 무시될 수 있음
3. 대체 헤더 시도 — `x-api-key` 대신 `Authorization: Bearer`:
   ```jsonc
   "headers": {
     "Authorization": "Bearer {env:EXA_API_KEY}"
   }
   ```
4. OpenCode 세션 재시작

### 7.3 "Tool not found: websearch_web_search_exa"

**증상**: 검색 도구가 목록에 없음.

**원인**: `opencode.jsonc`의 MCP 서버 이름이 `exa`인데 호출 시 `websearch_web_search_exa`를 찾음. omO 기본 `websearch` 서버는 비활성화되었거나 우선순위 변경됨.

**해결**:
- 다른 프로젝트의 동작과 비교 (이 프로젝트 한정 문제인지)
- `opencode mcp list`로 서버 이름 확인 — 글로벌 `websearch`가 살아있는지 확인
- 도구 이름은 MCP 서버 이름 기반이므로, 환경에 따라 도구 이름이 다를 수 있음

### 7.4 "headers configured but not forwarded" (알려진 버그)

**증상**: `opencode mcp auth` 또는 `opencode mcp debug` 명령 실행 시 헤더가 누락되어 404/401 발생.

**원인**: OpenCode 이슈 [#20286](https://github.com/anomalyco/opencode/issues/20286) — OAuth 흐름과 디버그 명령에서 헤더 미전송 버그.

**영향**: 우리는 `oauth: false` + API 키 직접 헤더 방식을 사용하므로 **정상 검색에는 영향 없음**. `mcp auth`/`mcp debug` 명령 사용 시에만 발생.

**우회**: 이 명령들을 사용하지 않고, 일반 도구 호출 + `opencode mcp list`로 상태 확인.

### 7.5 환경변수 셋업 후에도 OpenCode가 못 읽음

**증상**: `Get-ChildItem Env:EXA_API_KEY`로 값이 보이지만 OpenCode가 빈 키로 요청.

**원인**:
- (a) PowerShell 5.1이 영구 env 변경을 **이미 열린 프로세스에 반영하지 않음** (정상 동작)
- (b) OpenCode 세션이 환경변수를 **세션 시작 시 캐시**하고 실행 중 변경 무시

**해결**: OpenCode 완전 종료 후 새 세션 시작.

### 7.6 다른 프로젝트에 적용하고 싶음

이 가이드는 **프로젝트 로컬** 설정입니다. 다른 프로젝트에도 같은 적용:
1. 해당 프로젝트 루트에 `opencode.jsonc` 복사 (또는 동일 내용 작성)
2. 이미 `EXA_API_KEY`는 글로벌 환경변수에 설정되어 있으므로 추가 작업 불필요
3. OpenCode 세션 재시작

**글로벌로 키를 쓰고 싶다면** (권장하지 않음):
- `~/.config/opencode/opencode.jsonc`에 동일 `mcp.exa` 블록 추가
- 모든 프로젝트에서 인증된 Exa 사용

---

## 8. 보안 체크리스트

| # | 항목 | 상태 |
|---|---|---|
| 1 | `opencode.jsonc`에 평문 키 없음 (`grep UUID` 0줄) | [ ] |
| 2 | 키가 환경변수에만 저장됨 | [ ] |
| 3 | 키가 Git 커밋되지 않음 (`.gitignore`에 키 파일 없음 확인) | [ ] |
| 4 | 키가 채팅 / 스크린샷에 노출되지 않음 | [ ] |
| 5 | 키 회전 주기 설정 (90일 권장) | [ ] |
| 6 | 키 폐기 절차 숙지 (Exa 대시보드 → Revoke) | [ ] |

---

## 9. 롤백 절차 (문제 발생 시)

이전 상태로 되돌리려면:

**옵션 A — 프로젝트에서만 제거**:
```bash
# 프로젝트 루트에서
rm opencode.jsonc
# OpenCode 세션 재시작
```

이후 글로벌 `websearch` (무료 티어)로 자동 fallback.

**옵션 B — 환경변수도 제거** (Windows):
```powershell
[Environment]::SetEnvironmentVariable("EXA_API_KEY", $null, "User")
```

**옵션 C — Exa 측에서 키 폐기**:
1. https://dashboard.exa.ai/api-keys → 해당 키 **Revoke**
2. (선택) 새 키 발급 후 3.x 절차 반복

---

## 10. 참고 자료

| 주제 | URL |
|---|---|
| Exa MCP 공식 문서 | https://docs.exa.ai/reference/exa-mcp |
| Exa API 키 발급 | https://dashboard.exa.ai/api-keys |
| OpenCode MCP 서버 설정 | https://opencode.ai/docs/mcp-servers/ |
| OpenCode Config 우선순위 | https://opencode.ai/docs/config/ |
| OpenCode 이슈 #20286 (헤더 누락 버그) | https://github.com/anomalyco/opencode/issues/20286 |

---

## 11. 검증 체크리스트 (재현 후)

새 PC에서 이 가이드를 따라 설정한 후, 아래 항목을 모두 확인:

- [ ] `Get-ChildItem Env:EXA_API_KEY` 가 키 값 출력 (또는 `echo $EXA_API_KEY`)
- [ ] `opencode.jsonc` 존재 + `grep UUID opencode.jsonc` 0줄
- [ ] `python -m json.tool` (또는 `jq`) 통과
- [ ] `opencode mcp list` 에서 `exa` `connected`
- [ ] `websearch_web_search_exa` 호출 시 200 + 실제 결과 반환
- [ ] 429 에러 미발생
- [ ] 키가 Git 추적되지 않음 (`git status` 또는 `git log -p`로 확인)

모두 통과하면 통합 완료.

---

## 12. 변경 이력

| 날짜 | 변경 |
|---|---|
| 2026-09-18 | 초안 작성. Windows PowerShell 5.1 + OpenCode + oh-my-openagent v4 환경에서 검증 완료. |
