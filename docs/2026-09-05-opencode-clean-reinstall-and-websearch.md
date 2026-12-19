# opencode 클린 재설치 & 내장 websearch 활성화 — 트러블슈팅 기록

**날짜**: 2026-09-05
**환경**: Windows 11, opencode-ai (npm 전역 설치), LLM 프로바이더: MiniMax (Anthropic 호환 엔드포인트)

## 1. 배경

기존에 전역 설치되어 있던 opencode 환경에 이상 증상이 있어, `oh-my-openagent`(omo, alias: `lazycodex`)를 포함해 opencode 관련 설치·설정·캐시·환경변수를 전부 제거한 뒤 클린 상태로 재설치했다. 이 문서는 재설치 이후 "opencode 내장 웹서치 도구가 동작하지 않는" 문제를 조사하고 해결한 과정을 기록한다.

## 2. 제거 내역 (재설치 전 클린업)

- npm 전역 패키지 제거: `opencode-ai`, `oh-my-openagent`(EXA 웹서치 MCP가 내장되어 있던 패키지)
- 전역 폴더 삭제: `~/.config/opencode`, `~/.cache/opencode`, `~/.local/share/opencode`(세션 DB 약 3.8GB 포함), `~/.omo`
- 사용자 환경변수 제거: `OMO_DISABLE_POSTHOG`, `OMO_SEND_ANONYMOUS_TELEMETRY`
- 유지: `MINIMAX_API_KEY` (다른 용도로도 사용 중이라 존치), 이 프로젝트 저장소 및 opencode로 개발 중이던 다른 프로젝트 폴더는 전혀 건드리지 않음
- 실행 중이던 `opencode.exe` 프로세스 종료 후 삭제 진행

## 3. 클린 재설치

```
npm install -g opencode-ai@latest   # 1.18.29 설치 확인
```

`~/.config/opencode`가 재생성되긴 하지만 실행 시 자동 생성되는 빈 폴더일 뿐, 이전 프로젝트 설정(`opencode.jsonc`, agents, skills 등)은 전혀 이식하지 않은 완전 클린 상태로 시작.

### MiniMax 프로바이더 설정 (`~/.config/opencode/opencode.jsonc`)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "MiniMax": {
      "npm": "@ai-sdk/anthropic",
      "name": "MiniMax (Anthropic-compatible)",
      "options": {
        "baseURL": "https://api.minimax.io/anthropic/v1",
        "apiKey": "{env:MINIMAX_API_KEY}"
      },
      "models": {
        "MiniMax-M3": {
          "name": "MiniMax M3",
          "limit": { "context": 1000000, "output": 524288 },
          "modalities": { "input": ["text", "image", "video"], "output": ["text"] }
        }
      }
    }
  },
  "model": "MiniMax/MiniMax-M3"
}
```

`opencode models MiniMax` → `MiniMax/MiniMax-M3` 정상 인식 확인.

## 4. 문제 발생: 내장 websearch가 동작하지 않음

`opencode run` + MiniMax 모델에게 "내장 websearch 도구를 사용해서 검색하라"고 지시했으나, 모델이 다음과 같이 답했다:

> "저는 내장 websearch 도구가 없고, 제가 가진 도구는 bash, edit, glob, grep, read, skill, task, todowrite, **webfetch**, write뿐입니다."

즉 `websearch` 툴 자체가 세션에 아예 노출되지 않았다.

## 5. 원인 분석 과정

### 5-1. 1차 진단 (틀림): "EXA_API_KEY가 없어서 그렇다"

`opencode-ai` 실행 파일(`bin/opencode.exe`)의 임베디드 문자열을 직접 grep한 결과, `websearch`라는 정식 내장 툴 코드와 UI 다국어 문자열, 권한 키(`websearch: "allow"`)가 실제로 존재함을 확인했다. 또한 다음 코드 조각을 발견했다:

```
(L.exaApiKey),"web_search_exa", ... {query:I.query, ...}
process.env.EXA_API_KEY
https://mcp.exa.ai/mcp?exaApiKey=...  (키가 있을 때)
https://mcp.exa.ai/mcp                (키가 없을 때)
```

이를 근거로 "EXA_API_KEY 환경변수가 없어서 websearch 백엔드가 비활성화된 것"이라고 결론짓고 사용자에게 EXA API 키 발급/등록 여부를 물었다.

### 5-2. 사용자 피드백: "키 없이도 기본 동작하는 것으로 알고 있다" → 재조사

사용자가 자신의 기존 이해(키 없이도 기본 웹서치가 동작해야 한다)와 다르다며 웹에서 재조사를 요청. WebSearch/WebFetch로 관련 블로그(`docs.bswen.com`, `ricostacruz.com`)를 확인한 결과, 아래 사실이 드러남:

> "You do not currently need to configure your own Exa API key for OpenCode's built-in websearch." — 단, **비활성화가 기본값**이며, 별도의 환경변수 플래그로 켜야 한다.

### 5-3. 정정된 원인

바이너리를 다시 정밀하게 grep하여 실제 게이팅 로직을 확인:

```
enableExa: env("OPENCODE_EXPERIMENTAL") || env("OPENCODE_ENABLE_EXA") || env("OPENCODE_EXPERIMENTAL_EXA")
enableParallel: env("OPENCODE_ENABLE_PARALLEL") || env("OPENCODE_EXPERIMENTAL_PARALLEL")
```

그리고 기본 권한 목록에는 이미 `websearch: "allow"`가 포함되어 있어 **권한 문제도 아니었다**.

**진짜 원인**: `websearch` 툴은 권한상으로는 항상 허용되어 있지만, 백엔드(Exa 또는 Parallel)를 활성화하는 **명시적 환경변수 플래그**(`OPENCODE_ENABLE_EXA=1` 또는 `OPENCODE_ENABLE_PARALLEL=1`)가 꺼져 있으면 모델의 도구 목록에서 아예 제외된다. `EXA_API_KEY`/`PARALLEL_API_KEY`는 "백엔드 활성화 여부"와는 무관하고, 활성화된 백엔드를 **본인 명의 계정으로 인증**할지 여부만 결정한다.

## 6. 조치 및 결과

### 6-1. `OPENCODE_ENABLE_EXA=1` 로 재테스트 (키 없음)

```bash
OPENCODE_ENABLE_EXA=1 opencode run "..." -m MiniMax/MiniMax-M3 --dir <test-dir> --format json --print-logs
```

결과: `tool: "websearch"` 호출 성공, `metadata.provider: "exa"`, 실제 검색 결과(기사 제목·URL·발췌) 반환 확인. ("Claude Opus 5" 뉴스 검색, "블리치 애니메이션 최신 뉴스" 검색 2건 모두 성공)

### 6-2. `OPENCODE_ENABLE_PARALLEL=1` 로 재테스트 (`PARALLEL_API_KEY` 없음)

```bash
OPENCODE_ENABLE_PARALLEL=1 opencode run "..." -m MiniMax/MiniMax-M3 --dir <test-dir> --format json --print-logs
```

결과: `tool: "websearch"` 호출 성공, `metadata.provider: "parallel"`, 실제 검색 결과(8건) 반환 확인. **API 키 없이도 Parallel 백엔드가 정상 동작**함을 실측으로 검증.

> 참고: 웹 검색 중 `parallel.ai/integrations/opencode` 페이지는 "Parallel API 키가 필수"라고 안내하지만, 이는 Parallel사가 별도로 제공하는 자체 플러그인/연동에 대한 설명이며, opencode 본체에 내장된 무료 websearch 경로(`OPENCODE_ENABLE_PARALLEL=1`)와는 다른 것으로 판단된다. 실측 결과가 이를 뒷받침한다.

### 6-3. 우선순위

코드상 두 플래그를 동시에 켜면 Parallel이 우선 적용된다:

```js
if ($.enableParallel) return "parallel";
if ($.enableExa) return "exa";
```

## 7. EXA / Parallel 선택적으로 이용하는 방법

opencode 내장 websearch는 두 백엔드 중 하나를 선택해서 켤 수 있다. 둘 다 **키 없이 무료(레이트리밋 있음)로 즉시 사용 가능**하며, 키를 등록하면 본인 계정 한도로 격상된다.

| 백엔드 | 활성화 플래그 | 무료 사용(키 없음) | 키 등록 시 |
|---|---|---|---|
| Exa | `OPENCODE_ENABLE_EXA=1` (레거시: `OPENCODE_EXPERIMENTAL_EXA`, 또는 `OPENCODE_EXPERIMENTAL=1`) | 가능 (opencode 공유 프록시, `https://mcp.exa.ai/mcp`) | `EXA_API_KEY` 환경변수 등록 → 본인 계정 한도로 인증 |
| Parallel | `OPENCODE_ENABLE_PARALLEL=1` (레거시: `OPENCODE_EXPERIMENTAL_PARALLEL`) | 가능 (`https://search.parallel.ai/mcp`, 인증 헤더 없이 호출) | `PARALLEL_API_KEY` 환경변수 등록 → `Authorization: Bearer` 헤더로 인증 |

### 적용 방법

1. **일회성(인라인)** — 해당 명령에만 적용:
   ```bash
   OPENCODE_ENABLE_EXA=1 opencode run "..."
   ```
2. **영구(사용자 환경변수)** — PowerShell:
   ```powershell
   [Environment]::SetEnvironmentVariable("OPENCODE_ENABLE_EXA", "1", "User")
   ```
   설정 후 **새 터미널을 열어야** 반영된다 (이미 실행 중인 셸은 이 변경을 물려받지 못함 — Windows 프로세스 환경변수 상속 특성).
3. **`opencode.jsonc`와 같은 폴더의 `.env` 파일** — ❌ **시도했으나 동작하지 않음** (아래 9번 항목 참고).

### 선택 기준

- 두 백엔드 모두 opencode 자체 실험 기능(experimental)이라는 점에 유의. 동시에 켜면 Parallel이 우선한다.
- 특정 API 계정의 자체 한도/청구가 필요 없다면 둘 다 무료 프록시로 충분히 검증됨.
- 더 높은 레이트리밋이나 계정별 사용량 추적이 필요하면 각각 `EXA_API_KEY` / `PARALLEL_API_KEY`를 발급받아 등록.

## 8. 결론

- opencode 내장 `websearch`는 omo/EXA MCP 패키지와 무관한 **opencode 본체의 정식 기능**이다.
- 동작하지 않았던 진짜 원인은 API 키 부재가 아니라 **`OPENCODE_ENABLE_EXA`/`OPENCODE_ENABLE_PARALLEL` 활성화 플래그 미설정**이었다.
- MiniMax(Anthropic 호환 커스텀 프로바이더) 환경에서도 두 백엔드 모두 키 없이 정상 동작함을 실측으로 확인했다.

## 9. 후속: 프로젝트 환경에 영구 반영 (2026-09-06)

사용자가 이 문서의 교훈을 바탕으로 "opencode.jsonc를 수정해서 기본 EXA 검색을 활성화해달라"고 요청. 이 과정에서 **2번째 시행착오**가 발생했다.

### 9-1. 1차 시도 (틀림): `~/.config/opencode/.env` 파일로 해결하려 함

opencode가 Bun 런타임으로 빌드되어 있고, 바이너리 문자열에 "Bun automatically loads .env, so don't use dotenv"라는 문구가 있는 것을 근거로, `opencode.jsonc`와 같은 폴더(`~/.config/opencode/.env`)에 `OPENCODE_ENABLE_EXA=1`을 넣은 `.env` 파일을 만들면 자동 로드될 것이라 가정하고 구현했다. `opencode.jsonc`에는 이를 설명하는 JSONC 주석도 추가했다.

### 9-2. 실측 검증 → 실패 확인

인라인 환경변수 없이 (`env -u OPENCODE_ENABLE_EXA`) 순수하게 `.env` 파일만 있는 상태로 `opencode run`을 실행해 확인한 결과, `websearch` 툴이 여전히 노출되지 않았다:

> "도구 목록에 `websearch`는 없습니다. `webfetch`만 있어..."

**원인**: Bun의 `.env` 자동 로딩은 **프로세스의 실행 디렉터리(cwd, `process.cwd()`) 기준**이지, opencode의 설정 폴더(`~/.config/opencode/`) 기준이 아니다. 사용자는 프로젝트 폴더에서 `opencode`를 실행하므로 config 폴더의 `.env`는 전혀 읽히지 않는다.

### 9-3. 최종 해결: 영구 Windows 사용자 환경변수

`.env` 파일을 제거하고, 실제로 동작이 검증된 방식(6장에서 이미 검증됨)을 영구화했다:

```powershell
[Environment]::SetEnvironmentVariable("OPENCODE_ENABLE_EXA", "1", "User")
```

레지스트리(`HKCU\Environment`)에 기록된 값을 다시 읽어와 별도 프로세스로 재검증 → `tool: "websearch"`, `provider: "exa"` 정상 동작 확인. 단, **이 값을 등록한 시점 이후에 새로 시작되는 터미널/세션부터** 적용되며, 이미 실행 중이던 세션은 재시작 전까지 반영되지 않는다.

`opencode.jsonc`에는 실제 JSON 키가 아닌 이유와, `.env` 동봉 방식이 왜 실패했는지, Parallel로 전환하는 방법을 설명하는 JSONC 주석을 남겼다. `README.md`에도 "Built-in web search (Exa / Parallel)" 섹션과 트러블슈팅 항목을 추가했다.

### 9-4. 교훈

- "빌드 런타임(Bun)의 일반적인 동작 방식"을 근거로 한 추론이라도, opencode가 그 동작을 config 디렉터리까지 확장해서 지원하는지는 별개 문제다 — **반드시 실측으로 검증**해야 한다.
- 같은 대화 세션에서 두 번째로, "그럴듯한 근거 있는 가정"이 실측 검증에서 틀린 사례가 나왔다(1차: EXA_API_KEY 필요설, 2차: config-dir `.env` 자동 로드설). 두 경우 모두 바이너리/런타임 문서를 근거로 삼았지만 실제 동작과는 달랐다.
