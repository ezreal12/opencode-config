# 06 Reload Trigger — `hub-watch.ts` 의 `~/.claude/skills` 감시와 reload 시각 대조

- 작성: 2026-12-18 (w7)
- 입력(스냅샷만 사용): `.opencode/state/abort-forensics/input/opencode.log`, `.opencode/state/abort-forensics/input/watched-files.jsonl`, `E/04-log-correlation.jsonl` (w5), `E/05-patch-window.md` (w6)
- 포크 소스(읽기 전용): `C:\Users\SiuSiu\Desktop\work\opencode-bun144-thinking-effort` (`7faef80ba4` 작업 트리)
- OpenCode 데이터 폴더와 DB 는 직접 읽지 않았다.
- `E` = `docs/evidence/2026-12-18-tool-execution-aborted`

## 1. 소스: `~/.claude/skills` 감시 항목

포크 소스 `packages/opencode/src/server/hub-watch.ts` (HEAD `7faef80ba4`):

- 감시 디렉터리 함수 `watchedDirs()`: **`packages/opencode/src/server/hub-watch.ts:28-44`**
- `~/.claude/skills` 항목: **`packages/opencode/src/server/hub-watch.ts:38`**

```ts
28: function watchedDirs() {
29:   const home = Global.Path.home
30:   const config = Global.Path.config
31:   return [
32:     path.join(config, "skills"),
33:     path.join(config, "skill"),
34:     path.join(config, "agents"),
35:     path.join(config, "commands"),
36:     path.join(config, "instructions"),
37:     path.join(config, ".opencode"),
38:     path.join(home, ".claude", "skills"),
39:     path.join(home, ".agents", "skills"),
40:     path.join(home, ".omo", "rules"),
41:     path.join(home, ".opencode", "skills"),
42:     path.join(home, ".opencode", "skill"),
43:   ].filter((dir) => existsSync(dir))
44: }
```

관련 위치:

- 각 감시 디렉터리를 recursive watch 로 등록: `hub-watch.ts:186` (`for (const dir of watchedDirs()) watchRecursive(dir)`), `watchRecursive` 는 `:150-158` 에서 `watch(root, { recursive: true }, () => schedule())`.
- `watchedDirs()` 결과 중 존재하는 디렉터리만 감시(`:43`).
- 파일 변경 → 400ms debounce(`:14`, `:104-114`) → `POST http://127.0.0.1:${port}/global/reload` (`:116-126`, 호출은 `:118`).
- `/global/reload` 핸들러: `packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts:89-94`, 이때 `:90` 에서 로그 메시지 `"reloading config and instances"` 를 남긴다.
- `7faef80ba4` 에서 `global/reload` 문자열을 가진 호출자는 소스 트리 안에 `hub-watch.ts:118` 하나뿐이다 (`git grep -n "global/reload" 7faef80ba4 -- packages`).

## 2. reload 시각 추출 (`opencode.log`)

대상: `.opencode/state/abort-forensics/input/opencode.log`
패턴: `message="reloading config and instances"` (정확히 이 메시지인 `level=INFO` 줄)

- 일치 줄: **28줄**
- 첫 줄: `2026-12-17T08:12:39.237Z` (파일 3122183번째 줄)
- 마지막 줄: `2026-12-17T23:16:38.098Z` (파일 3148528번째 줄)
- 로그 timestamp 는 ISO-8601 UTC(`Z`)이다.

대조에 쓴 두 reload 로그 줄 원문:

- `opencode.log:3134095`
  ```
  timestamp=2026-12-17T10:39:57.723Z level=INFO run=44c2f6eb message="reloading config and instances"
  ```
- `opencode.log:3148508`
  ```
  timestamp=2026-12-17T23:16:31.996Z level=INFO run=44c2f6eb message="reloading config and instances"
  ```

## 3. watched 파일 mtime (`watched-files.jsonl`)

대상: `.opencode/state/abort-forensics/input/watched-files.jsonl`

- 총 **611줄**(JSON Lines). 각 줄: `path`, `mtime_ms`(Unix epoch ms, UTC), `mtime_utc`(ISO-8601 UTC), `size`.
- 이 중 `C:\Users\SiuSiu\.claude\skills\` 하위 항목: **599개** (나머지 12개는 `.config\opencode`, `.opencode`, `.omo` 등 감시 경로의 다른 파일).
- epoch ms → UTC 변환 확인 예: `1797503998169` → `2026-12-17T10:39:58.169Z`.
- 차이 정의: `diff = mtime_utc − reload_timestamp` (초, UTC 절대시각 기준). 절댓값 ≤ 2.000s 를 "2초 이내 일치"로 판정했다.

## 4. 2초 이내 mtime 일치 사례

28개 reload 시각 × 599개 `.claude\skills` 항목을 대조한 결과, 2초 이내 일치가 있는 reload 는 2개였다.

| reload 시각 (UTC) | log 줄 | 일치 파일 수 | diff 범위 (mtime − reload) |
|---|---|---|---|
| `2026-12-17T10:39:57.723Z` | `opencode.log:3134095` | 42 | `+0.446` ~ `+0.537` s |
| `2026-12-17T23:16:31.996Z` | `opencode.log:3148508` | 241 | `-0.367` ~ `+0.756` s |

나머지 26개 reload 시각에는 `.claude\skills` 하위 파일 중 2초 이내 mtime 일치가 없었다(0건).

### 사례 1

- reload 시각: `2026-12-17T10:39:57.723Z`
- 파일 경로: `C:\Users\SiuSiu\.claude\skills\synced\44550a79-2b3c-4c0d-8fde-f0c9b04ff67f_5f88b599-ab06-4397-9c9d-77c3572dd037\.staging\29856\iphone-widget-builder\iphone-widget-builder\LICENSE.txt`
- mtime: `2026-12-17T10:39:58.169Z` (`mtime_ms=1797503998169`, `size=1679`)
- 차이: `+0.446` s
- 로그 줄 인용: `opencode.log:3134095` — `timestamp=2026-12-17T10:39:57.723Z level=INFO run=44c2f6eb message="reloading config and instances"`

### 사례 2

- reload 시각: `2026-12-17T10:39:57.723Z`
- 파일 경로: `C:\Users\SiuSiu\.claude\skills\synced\44550a79-2b3c-4c0d-8fde-f0c9b04ff67f_5f88b599-ab06-4397-9c9d-77c3572dd037\.staging\29856\iphone-widget-builder\iphone-widget-builder\texts\read-help.md`
- mtime: `2026-12-17T10:39:58.260Z` (`mtime_ms=1797503998260`, `size=861`)
- 차이: `+0.537` s (이 reload 그룹의 최댓값)
- 로그 줄 인용: `opencode.log:3134095` — `timestamp=2026-12-17T10:39:57.723Z level=INFO run=44c2f6eb message="reloading config and instances"`

### 사례 3

- reload 시각: `2026-12-17T23:16:31.996Z`
- 파일 경로: `C:\Users\SiuSiu\.claude\skills\synced\44550a79-2b3c-4c0d-8fde-f0c9b04ff67f_5f88b599-ab06-4397-9c9d-77c3572dd037\iphone-widget-builder\SKILL.md`
- mtime: `2026-12-17T23:16:31.638Z` (`mtime_ms=1797549391638`, `size=43760`)
- 차이: `-0.358` s
- 로그 줄 인용: `opencode.log:3148508` — `timestamp=2026-12-17T23:16:31.996Z level=INFO run=44c2f6eb message="reloading config and instances"`

### 사례 4

- reload 시각: `2026-12-17T23:16:31.996Z`
- 파일 경로: `C:\Users\SiuSiu\.claude\skills\synced\44550a79-2b3c-4c0d-8fde-f0c9b04ff67f_5f88b599-ab06-4397-9c9d-77c3572dd037\iphone-widget-builder\examples\news.js`
- mtime: `2026-12-17T23:16:31.859Z` (`mtime_ms=1797549391859`, `size=9382`)
- 차이: `-0.137` s
- 로그 줄 인용: `opencode.log:3148508` — `timestamp=2026-12-17T23:16:31.996Z level=INFO run=44c2f6eb message="reloading config and instances"`

### 사례 5

- reload 시각: `2026-12-17T23:16:31.996Z`
- 파일 경로: `C:\Users\SiuSiu\.claude\skills\synced\44550a79-2b3c-4c0d-8fde-f0c9b04ff67f_5f88b599-ab06-4397-9c9d-77c3572dd037\android-widget-builder\checker\connectors.mjs`
- mtime: `2026-12-17T23:16:32.411Z` (`mtime_ms=1797549392411`, `size=20294`)
- 차이: `+0.415` s
- 로그 줄 인용: `opencode.log:3148508` — `timestamp=2026-12-17T23:16:31.996Z level=INFO run=44c2f6eb message="reloading config and instances"`

## 5. w6 기준 시각·w5 abort 로그와의 대조

- w6 `05-patch-window.md` 의 기준 시각: `2026-12-17T08:30:17Z` (`7faef80ba4` 커밋 시각 `2026-12-17 17:30:17 +0900`).
- 28개 reload 중 기준 시각 이전 13개(`08:12:39.237Z` ~ `08:19:51.715Z`), 이후 15개(`09:04:51.721Z` ~ `23:16:38.098Z`).
- 2초 이내 mtime 일치가 있었던 두 reload(`10:39:57.723Z`, `23:16:31.996Z`)는 모두 기준 시각 이후다.
- `reloading config and instances` 문자열은 `git grep` 기준 `7faef80ba4:packages/opencode/src/server/routes/instance/httpapi/handlers/global.ts:90` 에만 있고 패치 전 후보 `579bcb0db8` 에는 없다(`git grep ... 579bcb0db8 -- packages` 종료코드 1, `git log --oneline -S` 결과도 `7faef80ba4` 1건).
  - 따라서 이 로그 메시지를 낸 프로세스는 최소한 `7faef80ba4` 의 `/global/reload` 핸들러 코드를 포함하는 빌드다.
  - 다만 첫 reload 로그가 `2026-12-17T08:12:39.237Z` 로 커밋 시각 `08:30:17Z` 보다 17분 38초 앞선다. 당시 실행본의 정확한 빌드 출처(작업 트리 선빌드 등)는 이 스냅샷만으로 확정하지 않는다(미확정). w6 의 버전 문자열(`1.19.4+minimax.2` → 패치 전 후보 일치) 추론과 이 로그 관측의 관계도 미확정으로 남긴다.
- w5 `E/04-log-correlation.jsonl` 의 `log_evidence`(원문 로그 줄) 기준으로, 위 두 reload 시각 ±10초 안에 `error=Aborted` 로그 줄이 있다(시간 인접 관측이며 인과 증명은 아니다):
  - `10:39:57.723Z` reload +0.040s: `timestamp=2026-12-17T10:39:57.763Z level=ERROR run=44c2f6eb message=process session.id=ses_d7cedd39dffey4ikI5My1odvXj messageID=msg_283963c8e001mwRQkzckwLGeEG error=Aborted stack=undefined` (`part_id=prt_283964697001Wow2s7jXOggKg5`)
  - `23:16:31.996Z` reload +0.826s: `timestamp=2026-12-17T23:16:32.822Z level=ERROR run=44c2f6eb message=process session.id=ses_d7c57c36cffe4GJDAzPiIAXo5N messageID=msg_28646293b001ELim7Vcel08wI3 error=Aborted stack=undefined` (`part_id` 3개 공유: `prt_286469541001nuAa0xdUGBil14`, `prt_28646b319001kNNt57YlOdMtHX`, `prt_28646d70700119sasgDj3l0BW2`)
  - `23:16:31.996Z` reload +3.734s: `timestamp=2026-12-17T23:16:35.730Z level=ERROR run=44c2f6eb message=process session.id=ses_d7cacf134ffeYavuTUN8brVEz9 messageID=msg_2864ae106001KAjrfnw30KS2c2 error=Aborted stack=undefined` (`part_id=prt_2864afac7001BD9d5LiudPJELm`)

## 6. 미확정

- 각 reload 가 실제로 어떤 이벤트로 촉발됐는지(hub watcher 의 파일 변경 이벤트인지, 외부에서의 `/global/reload` 호출인지)는 로그·스냅샷만으로 확정할 수 없다. `/global/reload` 핸들러는 호출 주체를 로그에 남기지 않고, hub-watch 는 트리거 시작 로그를 남기지 않는다.
- `10:39:57.723Z` reload 그룹의 42개 파일 mtime 은 모두 reload 시각보다 **이후**(`+0.446` ~ `+0.537` s)다. 즉 이 42개 파일의 쓰기 완료가 그 reload 를 일으킨 원인이라고 단정할 수 없다(스냅샷에 없는 다른 감시 경로 변경 가능성 포함).
- `.staging` 하위 경로도 `hub-watch.ts` 의 감시 루트(`~/.claude/skills`) 아래이며 `collectDir` 는 `node_modules`/`.git` 만 제외하지만(`hub-watch.ts:78`), 해당 변경이 실제 watcher 이벤트를 냈는지는 로그로 확인되지 않는다(미확정).
- 실행 중 바이너리가 정확히 `7faef80ba4` 빌드인지(버전 문자열·해시)는 이 스냅샷만으로 확정하지 않는다.
