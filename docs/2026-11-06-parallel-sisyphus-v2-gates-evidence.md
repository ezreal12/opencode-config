# Parallel-Sisyphus v2 검증 게이트 결과 (Phase 0)

- 날짜: 2026-11-06 (실행 시각 2026-11-05 19:42~20:10 UTC)
- 대상 설계: `docs/2026-11-06-parallel-sisyphus-v2-design.md` 6장 G1~G8
- 3차(10장): omO 이어서 하기 훅이 자식을 다시 깨운다는 사실(G18)과, 감독자 코어 논리를 가짜 런타임에서 구현한 **42개 시나리오 통과**를 확인했다.
- 결론: **설계의 핵심 전제는 실제 환경에서 성립한다.** 1차: 8개 게이트가 모두 통과했고 추가 전제 5개도 통과했으며, 설계에 없던 위험 6개(F1~F6)를 찾아 설계를 고쳤다(5장). 2차(9장): 1차에서 남긴 TUI 화면·ESC·컨텍스트 감소와 감독자 핵심 동작(이벤트 대기, 질문·응답, 제어 메시지 전달, 기본 거부 권한, 재시작 복구)을 실제 TUI와 서버로 검증해 모두 통과했고, 부모 중단이 자식을 취소하지 않는 사실을 찾아 설계에 반영했다.
- 방법: mattpocock `prototype` 스킬. 일회용 스파이크 코드는 main 밖의 브랜치 `prototype/ps-v2-gates`(worktree `.worktrees/prototype-ps-v2-gates/prototypes/ps-v2-gates/`)에 있다.

---

## 1. 무엇을 어떻게 확인했나

**질문**: "같은 OpenCode 서버 안의 자식 세션 + 감독 플러그인" 구조가 이 PC의 실제 환경에서 설계대로 동작하는가.

**환경**: 사용자의 실제 전역 설정을 그대로 썼다. omO 5.1.10과 mnm 브리지, 전역 플러그인 18개, MCP, 이 PC에 설정된 `OPENCODE_SERVER_PASSWORD`가 그대로 적용됐다. OpenCode 버전은 `1.19.3+minimax.2`, 모델은 `opencode-go/deepseek-v4.1-flash`, 실행 agent는 `OpenCode-Builder`다. 저장소와 무관한 임시 프로젝트 폴더에서 `opencode serve`를 띄우고, 그 폴더의 `.opencode/plugins/`에 스파이크 플러그인 하나를 추가했다.

**스파이크 구성** (일회용)

| 파일 | 역할 |
|---|---|
| `ps-spike.plugin.js` | 도구 `spike_spawn`(호출한 세션 아래에 `parentID` 자식 세션을 만들고 프롬프트를 보냄), `spike_wait`(긴 대기, 중단 신호 처리). 훅 `event`, `tool.execute.before`(이름에 `FORBIDDEN`이 든 경로 쓰기를 차단), `permission.ask`. 모든 관찰을 jsonl로 기록 |
| `spike-run.mjs` | 서버 기동 → HTTP API로 시나리오 실행 → `results.json` 기록 → 서버 종료·임시 폴더 삭제 |

**재현 명령** (prototype worktree에서):

```text
SPIKE_OPENCODE=<opencode 경로> SPIKE_SEED_DIR=<repo>/.opencode node spike-run.mjs <증거 폴더> [--quick]
```

**실행 2회**

| 실행 | 조건 | 결과 위치 |
|---|---|---|
| 시험 실행 (`--quick`) | 대기 45/60초, 동시 3개. 실행기 점검용 | `docs/evidence/2026-11-06-ps-v2-gates/dry-run/` |
| 정식 실행 | 대기 600/300초, 동시 15개 | `docs/evidence/2026-11-06-ps-v2-gates/full-run/` |

시험 실행에서 G2가 끝나지 않았다. 실행기 결함이 아니라 실제 현상(권한 대기, 5장 F1)이었다. 그래서 정식 실행에서는 G2에 bash 허용을 명시하고, 그 현상을 G11b 시나리오로 따로 검증했다.

---

## 2. 결과 요약

| 게이트 | 전제 | 판정 | 핵심 관찰 (정식 실행) | 증거 |
|---|---|---|---|---|
| G1 | 플러그인이 만든 `parentID` 세션이 자식으로 연결된다 | **통과 (데이터)** | root → child-1 → grandchild-1 연결 확인. `GET /session/{id}/children`이 자식을 돌려줌. 세 세션 모두 기대 응답(`ROOT-OK`·`CHILD-OK`·`LEAF-OK`). DB 형태가 omO 네이티브 서브에이전트 세션과 같다(`parent_id` 설정). TUI 화면은 미확인(6장) | `full-run/results.json` → `G1_…` |
| (다단계) | 자식이 같은 도구로 손자를 만든다 (자기 복제) | **통과** | child-1이 `spike_spawn`을 불러 grandchild-1을 만듦. `subagent_depth`나 `call_omo_agent` 제한에 걸리지 않음 | `raw/spawn.jsonl` |
| G2 | 실행 중인 자식에게 넣은 `noReply` 메시지를 자식이 다음 단계에서 본다 | **통과** | 첫 `sleep 20` 실행 중에 "Codeword: BLUEBIRD"를 넣음 → 두 번째 단계도 그대로 수행한 뒤 최종 답 `NOTES: BLUEBIRD` | `G2_noreply_into_busy_child` |
| G2b | 실행 중인 자식에게 일반 프롬프트를 넣으면? | **관찰 (1회)** | 다음 단계에서 새 지시를 따르고 남은 단계(두 번째 sleep)는 버림 → `ACK-REDFOX`. **redirect처럼 동작** | `G2b_normal_prompt_into_busy_child` |
| G3 | 플러그인 훅(omO → mnm 브리지 포함)이 자식 세션에서도 실행된다 | **통과** | 도구를 호출한 세션 10개 모두(플러그인이 만든 child-1 포함)에 omO claude-code-hooks transcript(`~/.claude/transcripts/<sessionID>.jsonl`)가 생김. 이 브리지는 세션을 거르지 않고 transcript 기록 직후 mnm PreToolUse 훅을 실행한다(omO `dist/index.js:97212-97231`). 스파이크의 `tool.execute.before`도 자식·손자 세션에서 실행됨 | `G3_…`, omO 코드 |
| G4 | 세션 생성 시 `permission`이 그 세션의 도구를 제한한다 | **통과 (우회 있음)** | 규칙이 그대로 저장되고 agent 규칙보다 우선함. `edit: deny`이면 write 도구가 사라진다. **그러나 모델이 bash(`[IO.File]::WriteAllText`, 시험 실행에서는 `echo > file`)로 파일을 만들어 우회함.** `bash *rollback*: deny`는 거부되고 같은 세션의 다른 bash는 허용됨(시험 실행) | `G4_…session_permission`, `dry-run` 같은 항목 |
| G4 (guard) | 플러그인 `tool.execute.before`가 범위 밖 쓰기를 막는다 | **통과** | write 호출이 `PS-SPIKE GUARD: write outside write_scope is blocked` 오류로 끝나고 파일이 생기지 않음. 모델은 오류를 그대로 보고 | `G4_…plugin_guard`, `raw/tool-hook.jsonl` |
| G5 | 프롬프트의 agent 지정이 subagent에도 통하고, 없는 agent는 조용히 대체되지 않는다 | **통과** | `general`(subagent)로 실행 → 세션·메시지 agent 모두 `general`. 없는 agent → HTTP는 **204(수락)** 이지만 `session.error` "Agent not found…"가 오고 응답 메시지는 0개. 다른 agent로 대체되지 않음 | `G5_agent_selection` |
| G6 | 서버 비밀번호가 설정돼 있어도 플러그인 내부 client가 동작한다 | **통과** | `password_env_set: true` 상태에서 `client.app.agents()`(37개)와 `client.session.list()` 성공 | `G6_…`, `raw/plugin.jsonl` |
| G7 | 플러그인 도구가 10분 대기해도 끊기지 않고, 중단 신호에 바로 반환된다 | **통과** | 600.17초 대기 완료. `POST /session/{id}/abort` 후 0.022초 만에 도구가 중단 신호를 받고, 0.37초 안에 도구 상태가 끝남. 도구 상태는 `completed`이고 내용은 도구가 돌려준 값("aborted after 15.3s") | `G7_…`, `raw/wait.jsonl` |
| G8 | 이벤트로 합산한 비용·토큰이 세션 정보와 같다 | **통과** | 비교 가능한 25개 세션 모두 일치(비용·입력·출력 토큰) | `G8_…` |
| G9 (추가) | 자식 세션의 이벤트가 플러그인에 전달된다 | **통과** | 자식·손자에 대해 `session.status`(busy/idle/retry), `message.updated`, `message.part.updated`, `session.idle`, `session.error`, `permission.asked/replied`가 모두 들어옴 | `full-run/results.json` → `event_counts` |
| G10 (추가) | 일반 프롬프트는 쉬고 있는 부모의 턴을 시작시키고, `noReply`는 시작시키지 않는다 | **통과** | 일반 → 새 응답 `WOKE`. `noReply` → 25초 동안 새 응답 없음, 메시지는 기록됨 | `G1_…` → `wake` |
| G11 (추가) | 자식의 권한 대기가 밖에서 보이고, 감독자가 답할 수 있다 | **통과** | `GET /permission`에 그 세션의 요청이 보임. `POST /permission/{id}/reply`(reject)가 반영되어 도구가 거부 메시지로 끝남. 이벤트 `permission.asked/replied` 수신 | `G11_…` |
| G12 (추가) | 한 서버에서 자식 15개가 동시에 돈다 | **통과** | 동시 busy 최대 15, 15개 모두 정답, 오류 0. 4개 세션이 제공자 재시도(`retry`)를 거친 뒤 성공. 최대 96.6초 | `G12_…` |

---

## 3. 게이트별 근거 요약

- **G1·다단계**: 자식 세션 정보에 `parentID`와 `[PS-SPIKE] child-1` 제목이 그대로 저장됐다. DB를 비교하면 omO가 만든 네이티브 서브에이전트 세션(예: `Review b2b and dealer changes (@explore subagent)`)과 같은 형태다. 둘 다 `parent_id`만으로 부모와 연결된다. TUI의 자식 세션 표시도 같은 필드를 쓰므로 화면에서도 보일 가능성이 높지만, 화면 자체는 확인하지 않았다.
- **G2·G2b**: 두 실행 모두 주입 시점에 bash 도구가 실행 중이었다. `noReply` 메시지는 원래 작업을 계속하면서 반영됐다. 일반 메시지는 원래 작업을 대체했다. G2b는 1회 관찰이라 모델에 따라 달라질 수 있다.
- **G3**: 브리지 코드에 세션을 거르는 조건이 없다. 실행 기록(transcript)은 도구를 호출한 모든 자식 세션에 남았다. mnm 훅 자체는 `.mnm/lock`이 없으면 조용히 통과하도록 설계되어 있어서, 이번 검증은 "훅이 불렸다"까지이고 "mnm이 차단했다"는 아니다.
- **G4**: 세션 권한은 마지막에 맞는 규칙이 이긴다. agent 규칙 뒤에 세션 규칙이 붙는다는 사실은 오류 메시지의 규칙 목록으로 확인했다.
- **G7**: TUI의 ESC는 같은 abort 경로를 쓰지만, 키 입력 자체는 확인하지 않았다.

---

## 4. 확인한 사실 중 설계를 단순하게 해 주는 것

1. **개입 경로가 더 단순해진다.** 설계 5.8은 redirect를 "중단 후 지시"로 정했다. 그러나 일반 프롬프트만 넣어도 다음 단계에서 새 지시가 우선한다(G2b). 따라서 note는 `noReply`, redirect는 일반 프롬프트, stop은 abort면 된다.
2. **권한 대기를 밖에서 처리할 수 있다.** `GET /permission`과 `permission.asked` 이벤트로 감지하고 `POST /permission/{id}/reply`로 답한다(G11, G11b).
3. **비용 집계는 이벤트만으로 정확하다** (G8). 세션 정보를 주기적으로 조회할 필요가 없다.

---

## 5. 설계에 없던 위험 (설계 수정 필요)

| # | 발견 | 증거 | 설계 반영 |
|---|---|---|---|
| F1 | **기본 agent 규칙의 `bash: ask` 때문에 자식이 무한 대기한다.** 대기 중 세션 상태는 `busy`로 보인다 | 시험 실행 G2 두 세션이 5분 넘게 멈춤. 정식 실행 G11b에서 45초 동안 멈춰 있다가 감독자가 승인(`once`)하자 완료 | 5.11: 자식 세션 권한은 프로필별 allow/deny로 **빠짐없이** 채워 `ask`가 남지 않게 한다. 그래도 생긴 `permission.asked`는 `permission_pending` 깨움 사건으로 처리한다. 5.7: busy여도 권한 대기 중이면 "작업 중"으로 보지 않는다 |
| F2 | **`edit: deny`는 bash로 우회된다** | G4: write 도구가 없어지자 bash로 파일 생성(두 실행 모두) | 5.11: `read`·`verify`·`orchestrate` 프로필의 bash는 허용 목록 방식으로 한다(기본 deny). 5.10의 "bash 변경은 통합 감사로 사후 탐지"를 필수 단계로 둔다 |
| F3 | **동시 실행 중 제공자 429 과부하가 실제로 생긴다.** 대부분은 자동 재시도로 회복되지만, 일부는 재시도 5회 뒤 `APIError`로 턴이 끝난다 | 정식 G12: 15개 중 4개 재시도 후 성공. 시험 실행 `g4-plugin-guard`와 정식 실행 `g4-session-permission`은 429로 턴이 끝남 | 5.7·5.9: `errored(APIError)` Attempt는 감독자가 같은 세션에 이어서 다시 보낸다(지연 후, 최대 횟수). `retry` 상태가 많아지면 동시 실행 수를 일시적으로 낮춘다 |
| F4 | **없는 agent는 HTTP 204로 수락된 뒤 `session.error`로만 실패한다** | G5 | 5.12: `ps_plan`의 사전 확인에 더해, 시작 직후 `session.error`의 "Agent not found"를 `agent_mismatch`와 같은 즉시 실패로 처리한다 |
| F5 | **`permission.ask` 플러그인 훅은 한 번도 호출되지 않았다** | 두 실행 모두 `permission-hook.jsonl`이 생기지 않음(권한 요청이 시험 실행 3건, 정식 실행 2건 실제로 있었는데도) | 5.11: 권한 처리는 이 훅에 기대지 않고 이벤트와 `/permission` API로만 한다 |
| F6 | **자식 하나가 약 11.4만 토큰의 기본 컨텍스트를 안고 시작한다.** 전역 환경(omO 프롬프트, MCP 도구 스키마, 지시문, 스킬 목록)이 모두 실리기 때문이다. 캐시가 맞으면 한 턴 $0.00035, 안 맞으면 $0.0168 | G12: 15개 모두 첫 턴 113,953 토큰. G1 자식들도 11만 대 | 5.13: 계획표의 예상 비용에 이 기본값을 넣는다. 자식이 처음부터 "smart zone"(약 15만 토큰) 가까이에서 시작하므로, 프로필별로 쓰지 않는 도구를 끄는 방법을 새 게이트 **G13**으로 검증한다. 안전장치를 얻는 대가이며, v1이 `--pure`로 피하던 비용이다 |
| 관찰 | omO 훅(todo-continuation-enforcer, atlas, keyword-detector, auto-compact)이 자식 세션에도 작동한다 | G3 omO 로그 태그 | 5.7: omO가 자식에 이어서 하기 메시지를 넣으면 "보고 없이 끝남" 판정과 겹칠 수 있다. 구현 단계에서 지켜본다 |

---

## 6. 확인하지 못한 것 (1차 시점) → 2차에서 해소

| 항목 | 1차 시점의 이유 | 2차 결과 |
|---|---|---|
| TUI 화면에서 자식 세션이 보이고 이동되는지 (G1 화면) | 헤드리스 서버로 검증해서 화면이 없었다 | **해소**: 9장 R2-5 |
| TUI의 ESC 키 중단 (G7) | API abort만 확인했다 | **해소**: 9장 R2-6 |
| 프로필별 도구 끄기로 기본 컨텍스트 줄이기 (G13) | 이번 범위 밖에서 발견됨 | **해소**: 9장 R2-4 |
| worktree 경로로 자식 세션 띄우기 | 설계에서 v2.0 범위 밖 | 그대로 범위 밖 |

---

## 7. 비용과 부작용

- 스파이크 세션 43개(`[PS-SPIKE]` 제목), 합계 **$0.4524**. 대부분은 F6의 기본 컨텍스트 비용이다.
- 세션은 OpenCode DB에 임시 폴더 경로(삭제됨)를 디렉터리로 남아 있다. 이 저장소의 세션 목록에는 섞이지 않는다. 지워도 되지만 증거로 남겨 두었다.
- 서버 프로세스와 임시 폴더는 모두 정리됐다(포트 14983·14985 리스닝 0, `ps-v2-spike-*` 폴더 0).
- 증거 파일 21개(288KB)에 비밀값 패턴이 없음을 확인했다(`authorization`, `basic`, `bearer`, `sk-`, `api_key`).

---

## 9. 2차 검증 (2026-11-06, 라운드 2 + 실제 TUI)

1차에서 설계가 의존하지만 직접 확인하지 못한 동작을 추가로 검증했다. 스파이크 플러그인 `ps-spike2.plugin.js`는 감독자의 핵심 동작(이벤트 대기 도구, 질문·응답 도구, 제어 메시지 전달)을 한 플러그인 인스턴스 안에서 흉내 낸다. TUI 검증은 **격리된 tmux 서버**(`-L psspike`)에서 실제 `opencode` TUI를 띄워 화면을 캡처했다(사용자의 기본 tmux 서버는 건드리지 않음).

**실행 4회**

| 실행 | 증거 위치 | 비고 |
|---|---|---|
| 라운드 2 | `docs/evidence/2026-11-06-ps-v2-gates/round2-run/` | G13·G14·G15·G15b·G16·G17. 첫 시도는 서버 준비 대기(5초)가 짧아 `server not ready`로 실패해 대기를 45초로 늘려 재실행 |
| 라운드 2b | `…/round2b-g14/` | G14만 따로, 이벤트를 자기 자식으로 한정하고 자식이 20초 뒤 질문하도록 바꿔 재실행 |
| TUI | `…/tui-run/` | 화면 캡처 5장 `raw/screen-*.txt` |

| # | 전제 | 판정 | 관찰 | 증거 |
|---|---|---|---|---|
| R2-1 (G14) | 대기 도구가 차단되어 있다가 사건이 오면 바로 깨어난다 | **통과** | 격리 재실행의 세 번째 대기 호출이 **16.065초 차단**되었다가 자식의 `ask` 이벤트에 **1ms 뒤** 반환(`ask` t=…324705, 반환 t=…324706). 앞 두 호출은 제공자 429 재시도 이벤트(`session.retry`)로 즉시 반환됨 | `round2b-g14/results.json`, `raw/wait2.jsonl` |
| R2-2 (G15) | 자식이 질문하고 부모가 답하면 자식이 답을 받는다 | **통과** | 라운드 2: 자식 최종 응답 `GOT:GREEN`, 자식 도구 결과 `ANSWER:GREEN`. 토스트 호출(`client.tui.showToast`)도 오류 없이 반환 | `round2-run/results.json` → `G14_G15_…` |
| R2-3 (G15b) | 부모가 쌓아 둔 제어 메시지가 자식의 도구 결과로 전달된다 | **통과** | 자식의 두 번째 `spike_report` 결과에 `PENDING CONTROL MESSAGES: #1 USE-BLUE`가 실려 오고 최종 응답이 `FINAL:USE-BLUE`. 첫 보고에는 대기 메시지 없음. 즉 **도구 결과 수신이 곧 수신 확인** | `…` → `G15b_…`, `raw/report.jsonl` |
| R2-4 (G13) | 프로필별 권한으로 자식 기본 컨텍스트를 줄인다 | **통과** | 규칙 없음 **114,424** 토큰(비용 $0.0172) → 도구 ID별 거부 35개 **70,314**($0.0102) → 기본 거부 + 핵심 도구 9개 허용 **49,608**($0.0071). 모두 응답 `OK` | `…` → `G13_…` |
| R2-5 (G1 화면) | TUI가 플러그인이 만든 자식 세션을 자식으로 표시하고 이동된다 | **통과** | `POST /tui/select-session`(HTTP 200)로 이동한 자식 화면 하단에 **`Subagent (1 of 1)   Parent up  Prev left  Next right`**. 네이티브 서브에이전트와 같은 UI. 부모 화면에는 `spike_spawn`·`spike_wait` 도구 호출과 컨텍스트 115,439 토큰·$0.02가 표시됨 | `tui-run/raw/screen-02…`, `screen-03…` |
| R2-6 (G7 ESC) | TUI의 ESC 키가 플러그인의 긴 도구를 중단한다 | **통과** | 부모가 `spike_wait 300`을 실행 중일 때 ESC 두 번 → 플러그인의 중단 신호까지 **0.777초**, 도구 상태 종료(경과 16.46초). 화면에는 `· interrupted` 표시 | `tui-run/results.json` → `esc`, `screen-05-after-esc.txt` |
| R2-7 (G16) | 기본 거부 + 허용 목록 권한이 동작하고 bash 우회가 막힌다 | **통과** | 규칙: `* deny` 뒤에 `read`·`grep`·`glob`·`bash "git status*"`·`spike_report` 허용. 결과: read 성공, **write 도구는 목록에서 사라짐**, `echo x > out-bash.txt` 거부, 연결 명령 `echo x > out-bash.txt; git status`도 거부(패턴이 명령 전체 문자열 기준), `git status`·`spike_report` 성공. 파일 두 개 모두 생성되지 않음. **권한 질문(`permission.asked`) 0건** | `…` → `G16_…` |
| R2-8 (G17) | 서버가 재시작돼도 세션을 이어 갈 수 있다 | **통과 (정리는 안 됨)** | 도구 실행 중(`busy`)에 서버를 강제 종료하고 재기동. 재기동 직후 세션 상태는 유휴(`null`), 세션은 그대로 존재. **중단된 bash 도구는 DB에서 `running`, 어시스턴트 메시지는 `completed: null`로 영구히 남음.** 같은 세션에 새 프롬프트를 보내면 정상 응답(`RESUMED`) | `…` → `G17_…` |
| R2-9 | 부모가 중단돼도 자식은 취소되는가 | **취소되지 않음 (설계에 반영)** | 부모를 ESC로 중단한 뒤에도 자식 상태는 `busy` | `tui-run/results.json` → `child_status_after_root_esc` |

**2차의 방법상 주의**
- 라운드 2의 첫 G14는 네 시나리오를 동시에 돌려 다른 시나리오의 이벤트가 섞였다. 대기가 0초에 반환되어 "차단 후 깨어남"의 증거가 못 되었으므로, 이벤트를 자식으로 한정한 격리 재실행(2b)의 값만 증거로 쓴다.
- 라운드 2의 G17 `seconds_to_ready_after_start` 필드(260초)는 측정 버그(준비 완료 *이후*부터 끝까지를 잼)라 버린다. 코드를 고쳤으나 재측정은 하지 않았다. 재기동 자체는 한 번의 실패 폴링 뒤 정상 준비됐다.
- 라운드 2b 격리 실행에서 부모 모델이 첫 `spike_answer`를 자식의 질문 전에 호출해 `no pending ask`를 받았다. 이후 올바른 시점에 다시 호출해 전달에 성공했다(`delivered`). 실제 감독자는 부모가 호출하는 `ps_control answer`가 대기 중인 질문 없이 오면 오류로 돌려주는 동작이 필요하다(설계 5.3의 "끝난 대상은 오류"와 같은 규칙).

**설계 반영 (2차)**
1. `ps_wait`는 자기 Run의 자식 사건만 보고, 참고 사건(재시도 등)에는 깨어나지 않는다 (5.3, 5.6).
2. 부모 ESC는 Run을 취소하지 않는다. 취소는 명시적 `cancel`만 한다 (5.6).
3. 프로필 규칙은 "기본 거부 + 허용 목록" 형태로 구체화한다 (5.11).
4. 프로필별 컨텍스트 실측값을 예상 비용에 쓴다. 남는 약 5만 토큰은 줄지 않는다 (5.13).
5. 재시작 후 DB의 중단 상태를 믿지 않고 Journal로 `interrupted`를 판정한다 (5.19).

**2차 이후에도 확인하지 못한 것**
- omO의 이어서 하기 훅(todo-continuation-enforcer 등)이 자식 세션에 "계속하라"는 메시지를 넣어 `ended_without_report` 판정과 겹치는지. **1차 실행의 증거로 부분 확인**: 보고 도구 없이 끝난 자식 15개(G12) 모두 사용자 메시지 1개, `session.idle` 1회로, omO가 메시지를 넣지 않았다(`full-run/raw/events.jsonl`). 단 그 작업들은 todo 목록이 없는 한 줄 응답이었다. todo를 만드는 긴 작업에서는 겹칠 수 있으므로 구현 단계에서 todo를 쓰는 자식으로 한 번 더 확인한다.
- TUI의 세션 목록 대화상자(`open-sessions`)에 자식이 나타나는지. 캡처 화면은 렌더링이 겹쳐 판독 불가다. 자식 화면 이동은 확인했으므로 목록 노출은 필수 요건이 아니다.
- 실제 감독자 코드(상태 기계, 예산, 대기열, 일지). 스파이크는 감독자의 *환경 의존 동작*만 검증했고 감독자 자체는 구현 단계(Phase 1)의 테스트가 검증한다.

---

## 10. 3차 검증 (2026-11-06): 이어서 하기 훅(G18) + 감독자 코어 논리

2차가 남긴 두 가지, "omO 이어서 하기 훅 겹침"과 "감독자 로직 자체"를 검증했다.

### 10.1 G18: omO 이어서 하기 훅이 자식에게 메시지를 넣는가

**방법**: 자식(기본 거부 + `todowrite`·`spike_report` 허용)에게 "todo 3개를 만들고 1개만 완료한 뒤 `STOPPED-EARLY`만 답하고 멈춰라"를 시키고 150초 동안 관찰했다. 실행: `spike-run2.mjs --only=todo` (증거 `round3-todo/`).

**결과**: **주입된다.** 메시지 시각표(DB `message.time_created`, 자식 시작 기준):

| 시각 | 역할 | 내용 |
|---|---|---|
| +0.0s | user | 지시 |
| +52.8s | assistant | `STOPPED-EARLY` (자식 완료 +54.5s) |
| **+56.6s** | **user** | `[SYSTEM DIRECTIVE: OH-MY-OPENCODE - TODO CONTINUATION] Incomplete tasks remain in your todo list…` |
| +56.6s ~ +75.4s | assistant | 자식이 다시 돌아 `STOPPED-EARLY` |

- 자식이 멈춘 뒤 **2.1초 만에** omO가 사용자 메시지를 넣었고, 자식은 한 번 더 돌았다. 그 뒤 약 75초 동안 추가 주입은 없었다(주입 1회).
- 1차 G12의 자식 15개(todo 없음, 보고 도구 없이 종료)에는 주입이 없었다(사용자 메시지 1개, `session.idle` 1회).
- **설계 영향**: "idle = 끝남"으로 바로 판정하면 오판한다. 설계 5.7에 `idle_grace`(10초) 유예와 "idle 도중 새 사용자 메시지가 오면 끝남 판정 취소"를 넣었고, 코어 테스트로 고정했다.

### 10.2 감독자 코어 논리 검증 (가짜 런타임)

**방법**: mattpocock `prototype`의 LOGIC 갈래. 설계 5장의 감독자(계획 검증, 스케줄링, 상태 기계, 깨우기 분류, 개입, 예산, 소유권, 통합, 재생)를 `supervisor-core.mjs`로 구현하고, 런타임·시계·파일시스템을 가짜로 꽂아 `supervisor-core.test.mjs`의 시나리오를 돌렸다. 상태는 저널 이벤트로만 바뀌고(`emit → apply`), 효과는 `runtime` 포트로만 나간다. 이것은 설계 5.2의 "순수 로직 + 포트" 구조를 그대로 구현한 것이다.

**결과**: **42개 시나리오 전부 통과**, 3회 반복 실패 0 (`supervisor-core/test-output.txt`). 스파이크와 달리 이 코어는 감독자 *로직*을 검증하며, 서버·TUI 동작은 앞선 게이트(G1~G18)가 검증했다.

| 설계 규칙 | 시나리오 (요약) | 추적 ID |
|---|---|---|
| 계획 거부 코드(5.4) | 작업 2개 미만 / 동시성 / 독립 2개 / done_when / write_scope / agent / `anthropic/*` / after 미존재·순환 / 쓰기 범위 겹침 / 깊이 | S6 |
| 겹침은 `after`로 순서가 있으면 허용 | 순서 있는 작성자 허용, 분리된 범위 허용 | R7 |
| `read_only`가 읽기 프로필 강제 | write 프로필이어도 edit 허용 없음, guard 거부 | S3 |
| `ps_start` 멱등 | 같은 `plan_id` 두 번 → 같은 Run, 세션 추가 없음 | R10 |
| 대기열·서버 전체 상한 | 상한 초과 → queued → 자리 나면 시작, Run을 넘어 합산 | R8 |
| `after` DAG, `inputs` | 앞 Task done 뒤 시작, 결과 요약 전달, 실패 시 후속 취소 + 깨움 | R8, S7 |
| `done` 산출물 확인 | 없으면 거부, 생기면 수락 | R4 |
| Attempt 분리 | 재시도 뒤 이전 Attempt 보고 `stale_attempt` | R3 |
| 정체·도구 실행 중·타임아웃 | 300초 정체(깨움), 활동 시 `recovered`(깨움 아님), 도구 600초, `timeout_s` 중단 | U3, R2 |
| 재시도 이벤트는 깨우지 않음 | 429 재시도 3건 → `ps_wait`는 timeout 반환 | F3 |
| 권한 대기 | 깨움 + `answer`가 권한 응답으로 전달 | F1 |
| agent 불일치 | 첫 응답 agent 불일치·`Agent not found` → 중단·실패·깨움, Run 완료 안 됨 | S1, F4 |
| APIError 재전송 | 30초 뒤 재전송 최대 2회, 초과 시 깨움 | F3 |
| 보고 없이 끝남 | 10초 유예 → 상기 → 120초 → `ended_without_report`; omO 주입이 오면 판정 취소 | U3, G18 |
| 제어 메시지 | 순번 보존, 도구 결과로 전달되어 수신 확인, 끝난 대상·모르는 action·비소유자 거부, `adopt` | R9, S13 |
| note/redirect/stop | 바쁜 자식에 note는 60초 뒤 `noReply`, redirect는 즉시, stop은 핸드셰이크 후 강제 중단 | R9 |
| ask/answer | 질문이 깨움, 답을 기다리는 동안 정체 아님, 답이 도구 결과로 전달 | U2 |
| 깨우기 묶음 | 30초 묶음 1회 + 토스트 1회, 줄 120자 이하; 대기 중이면 프롬프트 없음 | U1 |
| ESC | `ps_wait` 중단 → `interrupted`, Run·자식 유지 | 결정 7 |
| `ps_wait` Run 범위 | 다른 Run의 깨움 사건에 풀리지 않음 | G14 |
| 예산 | 80% 경고(참고), 100% 중지(깨움), 대기 Task 미시작, 실행 중 유지 | S11 |
| 프로필 규칙·guard | 기본 거부 우선·금지 명령 마지막, 범위 밖 write·read의 edit·금지 명령 차단 + `scope_violation` | S3, R7 |
| 통합 | 미검증 완료 / verify 자식 후 완료 / 실패 Task·범위 밖 변경·`scope_violation`·산출물 없음 → 실패 | S5 |
| 깊이·트리 | 하위 Run 깊이+1, 루트 공유, 트리 개수, 조상의 제어; 깊이 상한 2→3→절대 3 | R1 |
| 제목 | `[PS run·task·d깊이]` | R14 |
| 재생·복구 | 재생 결과가 실시간 상태와 같음, 복구 시 미종료 Attempt `interrupted` + 깨움, 이어서 `retry` | S8, S13 |
| 일지 위생 | 일지에 도구 출력 없음 | S4 |

### 10.3 이 과정에서 찾은 설계·구현 오류와 반영

| # | 발견 | 반영 |
|---|---|---|
| C1 | 대기자를 깨운 **사건 자체가 반환 목록에서 빠짐**(큐에 넣기 전에 비움). 테스트 6건이 실패해 드러남 | 5.3 `ps_wait`에 명시, 회귀 테스트 |
| C2 | 상기 메시지 뒤에 자식이 응답하고 다시 idle이 되면 `ended_without_report` 판정이 영원히 나오지 않음 | 5.7: 상기 뒤 idle이 `report_grace` 이어지면 종료 |
| C3 | `stop`이 `note`용 타이머까지 만들어 정지 메시지를 `noReply`로 다시 보냄 | 5.8: 타이머는 action별로 분리 |
| C4 | 요약·경고·검증 Task·상기 시각을 저널 밖에서 바꿔 **재생하면 상태가 달라짐** | 5.5: 모든 상태 변경은 저널 이벤트로만 |
| C5 | `recovered`를 깨움으로 취급하면 `ps_wait`가 의미 없이 풀림 | 5.6: 참고 사건 |

### 10.4 한계

- 이 검증은 **감독자 논리**의 일관성이다. 프로덕션의 도구 인자 검증(zod), 일지 파일 쓰기, 한글 왕복, 실제 `client` 연결은 아직 없고 Phase 1~2의 일이다. 그 접합부(포트)가 얇고, 포트가 의존하는 서버 동작은 G1~G18로 실제 검증했다.
- 테스트의 시계·런타임은 가짜다. 실제 지연(수 ms~수 초)이 만드는 경합은 Phase 2의 E2E 스모크가 검증한다.
- 부모 모델이 도구를 정확한 순서로 부르는지는 모델 의존이다. 2b에서 부모가 첫 `spike_answer`를 일찍 호출한 사례가 있었고, 설계는 이를 오류 반환("no_pending_question")으로 처리한다.

---

## 8. 파일

| 경로 | 내용 |
|---|---|
| `docs/evidence/2026-11-06-ps-v2-gates/full-run/results.json` | 정식 실행의 모든 관찰 |
| `docs/evidence/2026-11-06-ps-v2-gates/full-run/raw/` | 플러그인 기록: `events.jsonl`, `tool-hook.jsonl`, `spawn.jsonl`, `wait.jsonl`, `plugin.jsonl`, `event-counts.json`, `runner.log`, 서버 출력 |
| `docs/evidence/2026-11-06-ps-v2-gates/full-run.console.txt` | 실행기 콘솔 출력 |
| `docs/evidence/2026-11-06-ps-v2-gates/dry-run/` | 시험 실행. F1(권한 대기)과 `*rollback*` 거부의 첫 관찰 |
| `docs/evidence/2026-11-06-ps-v2-gates/round2-run/`, `round2b-g14/` | 2차 검증 (`results.json` + `raw/`) |
| `docs/evidence/2026-11-06-ps-v2-gates/tui-run/` | 실제 TUI 화면 캡처 5장(`raw/screen-*.txt`)과 `results.json` |
| `docs/evidence/2026-11-06-ps-v2-gates/round3-todo/` | G18 (omO 이어서 하기 훅) |
| `docs/evidence/2026-11-06-ps-v2-gates/supervisor-core/` | 감독자 코어 프로토타입 `supervisor-core.mjs`, 시나리오 `supervisor-core.test.mjs`, 실행 출력 `test-output.txt` |
| 브랜치 `prototype/ps-v2-gates` | 스파이크 코드 (커밋 전, worktree에 있음) |
