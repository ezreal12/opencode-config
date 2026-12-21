# 2026-12-21 ECONNREFUSED 원인 분석 — 호스트 OpenCode 서버 소실

- 작성일: 2026-12-21 (KST)
- 상태: 분석 완료. 코드·프로세스 변경 없음(읽기 전용 조사 + 문서 작성).
- 대상 사건: 2026-12-21 15:13:49 KST / 06:13:49Z, `http://127.0.0.1:4310` 호스트 OpenCode 서버 소실. TUI는 16:52 재시작까지 약 98분간 `ECONNREFUSED` 재연결 반복.
- 상세 조사 보고서:
  - `.opencode/state/econnrefused-2026-12-21/01-log-forensics.md`
  - `.opencode/state/econnrefused-2026-12-21/02-w09-kill-analysis.md`
  - `.opencode/state/econnrefused-2026-12-21/03-server-lifecycle.md`
  - `.opencode/state/econnrefused-2026-12-21/05-supervisor-gap.md`
- 관련 설계: `docs/2026-12-21-tui-host-autorestart-design.md`

---

## 결론 (outcome first)

**호스트 서버는 크래시·OOM·OS 장애가 아니라 Verifier-Sisyphus 작업자 w09의 정리 명령이 잘못된 PID를 지목해 강제 종료한 것이다.**

w09는 15:13:48 KST에 다음 명령을 실행했다.

```powershell
Stop-Process -Id 17320 -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500; ...
```

PID 17320은 w09가 생각한 "probe가 남긴 4096 포트의 `opencode serve`"가 아니라 **호스트 서버(`opencode.exe serve --hostname 127.0.0.1 --port 4310`)**였다. w09의 직전 프로세스 목록 출력에서 `--port 4310`이 PowerShell `Format-Table -Wrap` 줄바꿈 때문에 `--port 4` / `310`으로 두 줄에 걸쳐 표시됐고, w09는 이를 4096 포트로 오인했다. w09의 추론 기록에는 “PID 17320 is our probe's serve leftover (port 4096). Kill it. Don't touch 16600/8112 (host session).”라고 남아 있다.

- 명령 시작: 15:13:48.891 KST (`state.time.start`), 저널 `seq 9277` 15:13:48.893 KST.
- PowerShell 엔진 시작: 15:13:49.202 KST (Windows PowerShell event `Id=400`, `HostId=3b05a374-...`).
- TUI SSE `ECONNRESET`: 15:13:49.552 KST(첫 TUI), 15:13:49.555 KST(둘째 TUI) — 명령 시작 후 약 0.66초.
- 이후 `ECONNREFUSED`가 15:13:50.589~592 KST부터 시작됐다.

**신뢰도: 약 99%.** 명령 원문은 `opencode.db`의 w09 세션 part에서 읽기 전용으로 확인했고, PID 17320의 명령줄은 같은 세션의 직전 `Get-CimInstance` 출력에서 확인했다. 잔여 불확실성은 PID 17320이 이미 종료된 뒤 조사됐고 출력이 줄바꿈으로 잘려 있었다는 점, 그리고 이전 서버의 `opencode.log` 라인이 직접 발견되지 않았다는 점이다. 그러나 continuation `310`은 `4310`과만 맞고(`4096`이면 `096`), 명령 시각·소켓 종료 시각·TUI 생존이 모두 일치한다.

**추가로, TUI가 자동 재시작하지 않은 것은 별개의 구조적 원인이다.** TUI는 허브 모드에서 SSE 클라이언트일 뿐이고, 서버 소실 시 같은 URL로 재연결만 반복한다. 서버를 띄우는 `connectHub()`는 TUI 시작 시 한 번만 호출된다. 허브를 감시하는 supervisor/예약 작업은 실행 중이지 않았다.

---

## 1. 증거 사슬

### 1.1 사건 타임라인 (KST / UTC)

| KST | UTC | 사건 | 근거 |
|---|---|---|---|
| 15:11:50.066 | 06:11:50.066Z | w09 probe 하위 `opencode run`이 `odw-probe-Xg2tfw` 인스턴스 생성 | `opencode.log:17721` |
| 15:13:32.076 | 06:13:32.076Z | w09 `probe-attach3.mjs` 종료, exit 0 | journal `seq 9197` (line 3138) |
| 15:13:42.029 | 06:13:42.029Z | w09가 프로세스 목록 bash 시작 | journal `seq 9244` (line 3185) |
| 15:13:42.571 | 06:13:42.571Z | w09 세션 part에 PID 목록 출력 기록 | `opencode.db` part `prt_2973c042b001anVxWm3QHJZICa` |
| 15:13:44.791 | 06:13:44.791Z | 프로세스 목록 명령 완료(exit 0) | journal `seq 9259` (line 3199) |
| 15:13:47.549 | 06:13:47.549Z | w09 추론: “PID 17320 is our probe's serve leftover (port 4096). Kill it.” | `opencode.db` part `prt_2973c179d001OtKKTiCUjjIgeb` |
| 15:13:48.043 | 06:13:48.043Z | w09가 `Stop-Process -Id 17320 -Force; ...` bash tool part 생성 | `opencode.db` part `prt_2973c198b001pTSQ7JxP0S0pFi` |
| **15:13:48.891~893** | **06:13:48.891~893Z** | **w09 bash 도구 시작** | part `state.time.start=1797833628891`, journal `seq 9277` (line 3217) |
| 15:13:49.115 | 06:13:49.115Z | PowerShell 콘솔 시작 | PowerShell/Operational `Id=40961` |
| **15:13:49.202** | **06:13:49.202Z** | **PowerShell `Id=400`: `Stop-Process -Id 17320 -Force ...` 명령 시작** | Windows PowerShell 로그, `HostId=3b05a374-...` |
| **15:13:49.552** | **06:13:49.552Z** | **TUI `ad42f2d6` SSE `ECONNRESET`** | `opencode.log:17975` |
| 15:13:49.555 | 06:13:49.555Z | TUI `5bd0b1ad` SSE `ECONNRESET` | `opencode.log:17977` |
| 15:13:50.588~592 | 06:13:50.588~592Z | 두 TUI 첫 `ECONNREFUSED` | `opencode.log:17979-17984` |
| 15:13:52~16:51 | 06:13:52~07:51Z | 두 TUI가 1s→2s→4s→8s→16s→30s 백오프로 재연결 반복. `ad42f2d6` 199회, `5bd0b1ad` 200회 `ECONNREFUSED` | `opencode.log:17985-19213` |
| 16:51:56.093 | 07:51:56.093Z | 새 `opencode.exe --auto` PID 20952 생성 | `Get-CimInstance Win32_Process` |
| 16:51:57.405 | 07:51:57.405Z | 새 `opencode.exe serve --hostname 127.0.0.1 --port 4310` PID 23244 생성 | `Get-CimInstance Win32_Process` |
| 16:51:58.223 | 07:51:58.223Z | 새 서버 `run=f27b91aa` 설정 로드 시작 | `opencode.log:19214` |
| 16:51:58.856 | 07:51:58.856Z | 새 TUI PID 20952(`run=68285507`) 시작 | `opencode.log:19231` |
| 16:52:02.386 | 07:52:02.386Z | w09 `attempt.ended how=interrupted` | journal `seq 9280` (line 3218) |
| 16:52:02.400 | 07:52:02.400Z | `engine-plugin.log`: plugin init `generation=303` | `engine-plugin.log:34076` |
| 16:52:21.254 | 07:52:21.254Z | 살아 있던 옛 TUI `5bd0b1ad` 재연결(`connection=202`) | `opencode.log:19475` |

> 재연결 횟수 정정: 초기 백업 문서에는 “197회”로 적었으나, 원본 로그를 다시 센 결과 TUI별 `ECONNREFUSED` 오류 줄은 `ad42f2d6` 199회, `5bd0b1ad` 200회다. 재연결 시도 자체는 200/201회까지 증가한다.

### 1.2 결정적 증거 1 — w09가 실제로 실행한 명령

`opencode.db`의 `part` 테이블(읽기 전용 조회)에 w09 세션 `ses_d68ce4cb0ffez2xW67ACE455DR`의 마지막 bash 명령이 남아 있다.

- part: `prt_2973c198b001pTSQ7JxP0S0pFi`
- message: `msg_2973c0ce8001TCCzTWeG58eaE8`
- `state.status="running"`, `state.time.start=1797833628891` (15:13:48.891 KST)
- `state.metadata.output=""` — 서버가 명령 도중 종료되어 출력이 비어 있음.

명령 원문:

```powershell
Stop-Process -Id 17320 -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500; Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'opencode' } | Select-Object ProcessId,ParentProcessId,@{n='Cmd';e={ $_.CommandLine.Substring(0,[Math]::Min(140,$_.CommandLine.Length)) }} | Format-Table -AutoSize; $tmpdirs = Get-ChildItem $env:TEMP -Directory -Filter 'odw-probe-*' -ErrorAction SilentlyContinue; $tmpdirs | Select-Object Name; foreach ($d in $tmpdirs) { Remove-Item -LiteralPath $d.FullName -Recurse -Force -ErrorAction SilentlyContinue }
```

같은 명령이 Windows PowerShell 이벤트 로그에도 기록돼 있다.

- 로그: `Windows PowerShell`
- `Id=400`, `TimeCreated=2026-12-21 15:13:49.202 KST`, `HostId=3b05a374-6fda-4c52-9aab-7f484c463c37`
- `HostApplication`이 위 명령과 일치.

### 1.3 결정적 증거 2 — PID 17320은 호스트 서버(4310)였다

w09가 15:13:42.571 KST에 실행한 `Get-CimInstance`의 출력(part `prt_2973c042b001anVxWm3QHJZICa`)은 다음과 같다.

```text
ProcessId ParentProcessId Name         Cmd
--------- --------------- ----         ---
    17320           10712 opencode.exe "C:\Users\SiuSiu\.opencode\bin\opencode.exe" serve --hostname 127.0.0.1 --port 4
                                       310
    16600           14080 opencode.exe "C:\Users\SiuSiu\.opencode\bin\opencode.exe" --auto
     8112           24816 opencode.exe "C:\Users\SiuSiu\.opencode\bin\opencode.exe" --auto -c
```

- 명령줄은 `Substring(0, Min(220, length))`로 220자만 잘렸고, 전체 호스트 서버 명령줄은 85자라서 잘린 것이 아니다. 줄바꿈은 콘솔 `Format-Table -Wrap`의 열 너비 때문에 발생했다.
- `--port 4` 다음 줄의 continuation이 `310`이므로 전체는 `--port 4310`이다. 만약 4096이었다면 continuation은 `096`이었어야 한다.
- 같은 시각의 다른 두 프로세스(16600, 8112)는 `--auto` / `--auto -c` TUI이며, w09도 “Don't touch 16600/8112 (host session)”라고 인식하고 있었다.
- 현재 재시작된 서버도 동일한 형태(`opencode.exe serve --hostname 127.0.0.1 --port 4310`, PID 23244)다.

### 1.4 결정적 증거 3 — w09의 오인과 명령 중단

- w09 추론(15:13:47.549): “PID 17320 is our probe's serve leftover (port 4096). Kill it. Don't touch 16600/8112 (host session). Also earlier probes' serve all had 4096; they may have exited or been replaced. Kill 17320.”
- w09의 probe 스크립트는 `opencode serve --hostname 127.0.0.1 --port 0`을 실행했고, `opencode`의 `startWithPortFallback`은 명시적 `--port 0`일 때 **4096을 먼저 시도**한다(`packages/opencode/src/server/server.ts:117-122`). 그래서 probe 서버는 4096에 떴고, w09는 17320도 그 probe 서버라고 착각했다. 실제 17320은 4310의 호스트 서버였다.
- PowerShell 이벤트 로그에서 명령을 실행한 셸(`HostId=3b05a374-...`)은 `Id=400`(15:13:49.202)만 있고, 15:20까지 정상 종료 `Id=403`이 없다. 반면 직전 프로세스 목록 명령을 실행한 셸(`HostId=e9405013-...`)은 `Id=400`(15:13:43.247) 뒤 1.05초 만에 `Id=403`(15:13:44.301)을 기록했다. 즉 kill 명령 셸은 `Start-Sleep -Milliseconds 500` 도중 부모인 호스트 서버가 종료되면서 비정상 종료됐다.
- 같은 명령의 뒤쪽 `odw-probe-*` 임시 디렉터리 삭제 루프도 실행되지 않았다. `odw-probe-PtmcTi`, `odw-probe-Xg2tfw`, `odw-probe-YWyJG2`가 여전히 남아 있다(단, `-ErrorAction SilentlyContinue`였으므로 보조 증거).
- 서버 소켓은 graceful close가 아니라 `ECONNRESET`으로 끊겼고, 곧바로 `ECONNREFUSED`가 됐다. Windows `Stop-Process -Force`의 `TerminateProcess` 동작과 일치한다.

### 1.5 TUI 생존은 PID 지정 kill과 일치한다

- 세 프로세스 모두 이름이 `opencode.exe`다: 17320(서버), 16600(TUI), 8112(TUI).
- 이름 기반 `Stop-Process -Name opencode` / `taskkill /IM opencode.exe`였다면 16600과 8112도 함께 죽었어야 한다. 그러나 두 TUI는 살아서 98분간 재연결을 계속했고, 8112는 현재도 살아 있다(`run=5bd0b1ad`, 16:52:21 재연결).
- 따라서 “이름 기반 kill” 가설은 기각되고, **PID 17320만 지목한 kill**이 관측과 정확히 맞는다.

### 1.6 probe 스크립트 자체는 호스트 서버를 죽이지 않는다

`.opencode/state/odw-vs-fix-2026-12-21/odw/`의 산출물은 `repo/`, `probe-attach.mjs`, `probe-attach2.mjs`, `probe-attach3.mjs`가 전부다.

- 세 스크립트 모두 `spawn()`으로 띄운 **자기 child handle**에만 `child.kill("SIGKILL")`(timeout 시)과 `srv.kill()`(probe 서버 정리)을 호출한다. `Stop-Process`, `taskkill`, `Get-CimInstance`, 이름 기반 kill은 없다.
- probe 서버는 `--port 0` → 4096에 떴고, 호스트 4310과 무관하다.
- `probe-attach3.mjs`는 15:13:32.076 KST에 exit 0으로 끝났다. 서버 종료(15:13:49.552)는 그보다 17.5초 뒤이며, w09의 별도 `Stop-Process -Id 17320` 명령과 0.66초 간격으로 일치한다.
- 참고(원인과 별개): `probe-attach3`는 존재하지 않는 agent를 지정했는데도 기본 agent로 fallback해 실제 LLM 호출을 했다. 이는 비용·동작 이슈이지 서버 kill 원인이 아니다.
- `odw/repo`는 얕은 clone(`--is-shallow-repository=true`, HEAD `e4068d0...`)이며 기존 패치가 적용돼 tracked 12개 수정 + untracked 1개 파일 상태다. 패치에는 `Stop-Process|taskkill|pkill|serve|--attach|--port` 제어 코드가 없다.
- OpenDeepWiki 코드에서 프로세스 종료는 `CliProcessRunner`/`GraphifyCliRunner`가 자신이 spawn한 child tree에만 `process.Kill(entireProcessTree: true)`를 호출하는 것이 전부다. `OpenCodeCliAdapter`는 `opencode run --format json`만 구성한다.

---

## 2. 대안 가설 검토

| 가설 | 신뢰도 | 판정 근거 |
|---|---:|---|
| **w09의 `Stop-Process -Id 17320 -Force`가 호스트 서버(4310)를 종료** | **~99%** | 명령 원문·PID 목록·소켓 종료 시각·셸 비정상 종료·TUI 생존이 모두 일치. |
| probe 스크립트의 `srv.kill()`/`child.kill()`이 호스트 서버를 종료 | <1% | child handle만 종료. probe 서버는 4096. 스크립트 종료는 17.5초 전. |
| 이름 기반 `opencode` kill | <1% | 세 프로세스 모두 `opencode.exe`이고 TUI 16600/8112가 생존. 명령에도 이름 kill 없음. |
| `opencode serve`/`run`/`--attach`가 기존 서버를 stop/replace | <1% | `serve.ts`는 listen 후 `Effect.never`; `run --attach`는 HTTP 클라이언트; `run`은 in-process 서버. 기존 서버를 죽이는 코드 없음. |
| Bun crash / uncaught exception / segfault | ~2~3% → 사실상 배제 | `opencode.log`·`engine-plugin.log`에 panic/segfault/OOM/RangeError 없음. `%LOCALAPPDATA%\CrashDumps`에 opencode/bun dump 없음. Application Error/WER APPCRASH 없음. |
| OOM | <1% | Windows OOM killer 없음. 메모리 압박/OOM 이벤트 없음. TUI 98분 생존. |
| OS/전원/BSOD/재부팅 | <1% | 15:15:58 WER BlueScreen 이벤트는 09:52:06 생성된 minidump(`122126-12640-01.dmp`)를 참조하는 지연 기록이며, 실제 bugcheck/재부팅은 09:51:56~09:52:08 KST로 5.4시간 전. 15:12:57 Kernel-Power 105는 전원 변경일 뿐 sleep/resume/종료 없음. TUI 재연결 로그에 98분 연속 공백 없음. |
| graceful shutdown / SIGTERM / service stop | <1% | shutdown 로그 없음. `ECONNRESET`(비정상 소켓 종료) 후 `ECONNREFUSED`. 일치하는 동작은 `Stop-Process -Force`뿐. |

---

## 3. 왜 TUI가 자동 재시작하지 않았나 (구조적 원인)

### 3.1 TUI는 허브 모드의 SSE 클라이언트다

- 이 PC에는 `C:\Users\SiuSiu\.config\opencode\hub.json`이 `{ "port": 4310 }`으로 존재한다.
- 허브 모드에서 TUI는 `connectHub()`로 허브를 찾고, 없으면 TUI 시작 시에만 `opencode serve --hostname 127.0.0.1 --port 4310`을 백그라운드로 spawn한다(`packages/opencode/src/cli/tui/hub.ts:55-84,113-145,148-220`; `packages/opencode/src/cli/cmd/tui.ts:252-266`).
- 허브 모드에서 TUI는 자체 worker/server를 띄우지 않고 화면만 그린다(`tui.ts:264-266`). 서버는 TUI와 별개 OS 프로세스이며, Windows에서는 숨겨진 PowerShell `Start-Process`로 분리 기동된다. TUI는 child handle도 PID도 보관하지 않는다.
- SSE 재연결 루프(`packages/tui/src/context/sdk.tsx:140-238`)는 같은 `props.url`로 1s→30s 백오프 재연결만 한다. `connectHub()`를 다시 부르거나 서버를 spawn하는 코드가 없다. 5분 주기 health 로그(`sdk.tsx:240-248`)도 기록만 한다.
- `connectHub()`는 TUI 시작 시 한 번만 호출된다(`tui.ts:257`). 그래서 이미 떠 있는 TUI는 서버가 죽어도 영원히 재연결만 한다. 실제 로그가 이 동작과 정확히 일치한다.

### 3.2 supervisor/복구 인프라는 실행 중이 아니었고, 설계상 허브를 감시하지도 않는다

- `scripts/opencode-supervisor.ps1`는 `session.json`의 argv로 TUI/run 자식을 띄우고 **그 child의 종료**만 감시한다. HTTP health/포트를 보지 않는다. 허브 모드에서는 TUI가 살아 있으므로 서버가 죽어도 supervisor가 감지할 수 없다.
- `.opencode/state/supervisor/`는 2026-11-23/24 상태다. `supervisor.log`에 2026-12-21 항목이 0건, `supervisor.pid=32232`는 현재 실행 중이 아니다. `session.json`은 다른 세션(`ses_dfbecfb...`, 2026-11-23)을 가리키고, `checkpoint.json`은 `status: "drill-complete"`인 throwaway 세션이다.
- 예약 작업(`opencode-supervisor-*`, `opencode-housekeeping-daily`)이 현재 0개다. `manifest.json`의 `opencode-supervisor` 항목은 `optional: true`, `requiresParams: true`, `provides: []`라 일반 배포에서 건너뛴다.
- 설치 스크립트의 예약 작업 등록은 `-ScriptArgs`를 넘기지 않아 필수 `-ProjectDir`가 빠져 있고, `ExecutionTimeLimit`이 2시간이라 장기 감시에 부적합하다(코드 근거; 실행 검증은 안 함).
- `docs/13-opencode-supervisor.md`가 언급하는 `.opencode/plugins/crash-checkpoint.js`는 이 저장소와 전역 플러그인 디렉터리에 없다. 체크포인트 플러그인도 없었다.
- `C:\Users\SiuSiu\.config\opencode\opencode-hub.ps1`은 로그인 시 한 번 실행되는 시작 프로그램 단축키(`opencode-hub.lnk`)로만 등록돼 있다. 주기적 watchdog이 아니다.
- 허브에는 PID 파일·lock 파일·애플리케이션 단일 인스턴스가 없다. 단일성은 4310 포트 바인딩과 `/global/health` probe로만 이뤄진다.

---

## 4. 근본 원인 체인

1. **직접 원인**: w09가 15:13:48.891 KST에 `Stop-Process -Id 17320 -Force`를 실행해 호스트 허브(PID 17320, 4310)를 종료했다.
2. **오인 경로**:
   - w09의 probe는 `opencode serve --port 0`을 사용했고, OpenCode는 `--port 0`일 때 4096을 먼저 시도한다(`server.ts:117-122`). w09는 probe 서버가 4096에 있다고 기대했다.
   - 프로세스 목록 명령이 `Format-Table -Wrap`과 좁은 콘솔 폭 때문에 `--port 4310`을 `--port 4` / `310`으로 줄바꿈했다.
   - w09는 이를 4096으로 오인하고 “호스트 세션 TUI(16600/8112)는 건드리지 말자”면서 서버 PID 17320을 지목했다.
3. **안전장치 부재**:
   - w09의 `forbid_commands`는 `shutdown`, `Restart-Computer`, `Stop-Computer`만 막았고 `Stop-Process`는 막지 않았다.
   - 프로세스 정리 명령이 “파싱한 PID를 검증 없이 kill”하는 패턴을 허용했다.
4. **복구 실패 원인**:
   - TUI는 서버 소실 시 재연결만 하고 재기동하지 않는다.
   - 허브를 감시하는 supervisor/watchdog/예약 작업이 실행 중이지 않았고, 기존 supervisor는 설계상 TUI child만 감시한다.
5. **결과**: TUI 2개가 약 98분간 `ECONNREFUSED`를 반복하다가, 16:51:56~16:52:02 KST에 새 TUI/서버가 수동으로 기동되면서 복구됐다. 살아 있던 옛 TUI(`5bd0b1ad`)는 16:52:21에 자동 재연결됐다.

---

## 5. 재발 방지 제안 (아직 미구현)

### 5.1 즉시 적용 가능한 guard (설계와 별개)

- Verifier-Sisyphus/worker의 `forbid_commands`에 `Stop-Process`, `taskkill`, `pkill`, `kill` 등 프로세스 종료 명령을 추가한다. 단, 기존 기능을 훼손하지 않도록 “자기 child handle 정리”는 허용하고 “PID/이름으로 외부 프로세스 종료”만 금지하는 패턴 설계가 필요하다.
- probe 정리 코드는 `spawn()`이 반환한 child handle만 종료한다. `Get-CimInstance`/`Get-Process` 출력에서 읽은 PID를 kill하지 않는다.
- 불가피하게 PID를 종료해야 하면 최소한 다음을 확인한다: `Win32_Process.CommandLine`이 기대한 `serve ... --port <자기 포트>`와 일치, 생성 시각이 자기 spawn 시각과 일치, 포트가 자기 포트와 일치. 4310/`OPENCODE_HUB`/`hub.json` 포트는 절대 대상으로 삼지 않는다.
- 프로세스 목록을 사람이 읽는 `Format-Table -Wrap`으로 파싱하지 않는다. JSON/CSV로 받거나 `CommandLine`을 줄바꿈 없이 출력한다.
- `--port 0`은 실제 할당 포트를 명확히 로그로 남기고, probe가 4096을 기본으로 선점한다는 사실을 문서화한다.
- 가능하면 probe는 호스트 허브와 다른 포트 대역을 명시적으로 사용하고, 정리 시 자신이 기록한 정확한 PID/URL만 사용한다.

### 5.2 TUI 자동 재시작 구조

`docs/2026-12-21-tui-host-autorestart-design.md` 참조. 요약:

- TUI SSE 루프가 서버 소실을 감지하면 `/global/health` probe로 “정말 down인지” 확인한다.
- 관리형 허브(`hub.json`)에 한해, cross-process lock + 공유 attempt breaker로 1회만 `opencode serve`를 재기동한다.
- 재기동 경로는 **어떤 프로세스도 kill하지 않는다**. `unauthorized`/`foreign`/`hung`/`unhealthy`는 알림만 한다.
- 재기동 후 `wake()`로 SSE 백오프를 깨우고, 기존 `resyncAfterReconnect`로 세션 목록·메시지를 복원한다.
- in-flight 턴은 자동 재개하지 않고 “중단됨”으로 알린다.

---

## 6. 남은 불확실성

1. PID 17320의 명령줄은 w09 세션 출력에서 `--port 4` / `310`으로 줄바꿈돼 있었고, 17320은 이미 종료된 뒤라 현재 프로세스로 재확인할 수 없다. 다만 `310` continuation과 4310 호스트 서버의 존재, 0.66초 뒤 소켓 종료, 셸 비정상 종료가 결합해 4310이었다는 결론은 매우 강하다.
2. 이전 서버 프로세스의 `opencode.log` 라인은 발견되지 않았다(로그 회전/별도 sink 가능성). 그래서 “서버 측 마지막 로그”는 없다.
3. 16:51:56~16:52:02에 새 TUI/서버를 누가/어떤 명령으로 기동했는지는 확인되지 않았다(부모 PID 20384는 이미 종료). 수동 재시작으로 추정된다.
4. 옛 TUI `ad42f2d6`(pid 16600)는 16:51:21 이후 로그가 끊기고 현재 프로세스 목록에 없다. 의도적 종료인지 확인되지 않았다.
5. `opencode-hub.ps1` 로그인 단축키가 실제로 로그인 시 실행됐는지는 이번 조사 범위 밖이다.

---

## 7. 재현·검증 계획 (라이브 호스트를 건드리지 않음)

- **정적 재현**: w09가 실행한 프로세스 목록 명령과 동일한 폭/`Format-Table -Wrap` 조건에서 `--port 4310` 문자열이 `--port 4` + `310`으로 갈라지는지 더미 문자열로 확인한다. `4096`이면 `096`이 됨을 함께 확인한다.
- **격리 재현**: 임시 `HOME`/`TEMP`와 가짜 `opencode` shim을 PATH 앞에 두고 probe 스크립트를 실행해, 스크립트가 자기 child handle만 종료하는지 확인한다. 실제 4310 서버·프로덕션 DB는 건드리지 않는다.
- **kill 메커니즘 검증**: VM/샌드박스에서 opencode가 아닌 더미 sleep 프로세스에만 `Stop-Process -Id <dummy> -Force`를 실행해 대상 PID만 종료되는지 확인한다. 실제 `opencode.exe` PID는 대상으로 삼지 않는다.
- **가드 검증**: worker `forbid_commands`에 프로세스 종료 명령이 걸리는지 단위 테스트로 확인한다.

---

## 8. 증거 인덱스

| 항목 | 경로/식별자 |
|---|---|
| w09 마지막 kill 명령 | `opencode.db` part `prt_2973c198b001pTSQ7JxP0S0pFi` (15:13:48.043 KST) |
| w09 PID 목록 출력 | `opencode.db` part `prt_2973c042b001anVxWm3QHJZICa` (15:13:42.571 KST) |
| w09 오인 추론 | `opencode.db` part `prt_2973c179d001OtKKTiCUjjIgeb` (15:13:47.549 KST) |
| PowerShell kill 명령 이벤트 | Windows PowerShell `Id=400`, `HostId=3b05a374-6fda-4c52-9aab-7f484c463c37`, 15:13:49.202 KST |
| TUI 첫 `ECONNRESET`/`ECONNREFUSED` | `C:\Users\SiuSiu\.local\share\opencode\log\opencode.log:17975-17984` |
| TUI 재연결 종료 시각 | `opencode.log:19205-19213` |
| 새 서버/TUI 기동 | `opencode.log:19214,19231`; `engine-plugin.log:34076` |
| 저널 마지막 w09 도구/중단 | `run_inst_fef2a6b485b04b84af3f_2.jsonl` lines 3138, 3199, 3217-3219 |
| w09 probe 스크립트 | `.opencode/state/odw-vs-fix-2026-12-21/odw/probe-attach{,2,3}.mjs` |
| w09 repo clone | `.opencode/state/odw-vs-fix-2026-12-21/odw/repo` (shallow, `e4068d0...`, patch applied) |
| 상세 보고서 | `.opencode/state/econnrefused-2026-12-21/01-log-forensics.md`, `02-w09-kill-analysis.md`, `03-server-lifecycle.md`, `05-supervisor-gap.md` |
