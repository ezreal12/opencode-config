# 11. 이전 3회차 수치 주장 재검증 (prior claims)

- 검증 기준 스냅샷: `.opencode/state/abort-forensics/input/` (`_export_done.txt` = `2026-12-17T23:57:03.049Z`, `export-meta.json.generated_at_utc` = `2026-12-17T23:57:03.046Z`, `abort_count` = 327, `total_parts` = 785354)
- 사용 입력: `aborts-raw.jsonl`, `opencode.log`, `log-extract.txt`, `export-meta.json`
- 날짜 기준: 특별한 표기가 없으면 UTC (`time_created_utc[:10]`, 로그 `timestamp=` UTC)
- 용어 정의
  - **reload**: 로그의 `message="reloading config and instances"` 줄 (권한 평가 로그에서 같은 문자열을 인용한 줄은 제외)
  - **tool error part**: `aborts-raw.jsonl`에서 `part_type == "tool"` 이고 `status == "error"` 인 행
  - **log Aborted**: `opencode.log`에서 `error=Aborted` 인 줄

## 판정 표

| # | 이전 주장 | 판정 | 근거 (스냅샷 재계산) |
|---|---|---|---|
| 1 | `reloading config and instances` 가 2026-12-17 에만 26회 일어났다. | **정정** | 실제 **28회**, 전부 2026-12-17 (`opencode.log:3122183` 08:12:39.237Z ~ `opencode.log:3148528` 23:16:38.098Z; `log-extract.txt:3389..3475`도 28줄). 다른 날짜의 reload 줄은 0. 전문 검색 32건 중 4건(`opencode.log:3123069`, `3129472`, `3129486`, `3150080`)은 권한 평가 로그다. |
| 2a | 12-17 aborted 가 15건이었다. | **정정** | 로그 `error=Aborted` 2026-12-17 UTC = **21건** (`opencode.log:3129627..3148523`, `log-extract.txt:3426..3474`). DB tool error part 12-17 UTC = 13건(`aborts-raw.jsonl:264..283` 중 해당 13행). 15건은 `opencode.log` 접두 구간 `<= 2026-12-17T23:10:14.712Z`에서만 재현된다(그 구간 reload 26회, log Aborted 15건). |
| 2b | 15건 중 8건이 reload 10초 이내였다. | **정정** | 전체 스냅샷 기준 12-17 log Aborted 21건 중 직전 reload로부터 0~10초 이내는 **13건**: `opencode.log:3132711`(0.028s), `3134098`(0.040s), `3135330`(5.298s), `3144915`(0.014s), `3144916`(1.447s), `3144921`(1.739s), `3144922`(1.811s), `3144924`(3.894s), `3148511`(0.102s), `3148513`(0.805s), `3148514`(0.818s), `3148515`(0.826s), `3148523`(3.734s). `<= 23:10:14.712Z` 구간에서는 15건 중 8건으로 이전 수치가 재현된다. |
| 3 | 12-16 aborted tool error 가 59건이었다. | **정정** | UTC 2026-12-16 tool error part = **60건** (`aborts-raw.jsonl:203..262`). 59건은 로컬 KST(UTC+9) 날짜 기준이며, UTC `2026-12-16T19:11:17.926Z` `write` 1건(`aborts-raw.jsonl:262`)이 KST 12-17 로 넘어가서 생긴 차이다. |
| 4 | aborted by tool: vs_report 87, bash 36, vs_wait 12, write 12, read 6, vs_plan 5, edit 5, grep 4, task 2, vs_control 1 | **정정** | 2026-12-01..2026-12-17 UTC tool error part 170건(`aborts-raw.jsonl:99..283`)의 실제 분포: **vs_report 87, bash 35, write 12, vs_wait 9, read 6, edit 5, vs_plan 5, task 5, grep 4, vs_control 1, exp_learn 1**. 합계는 양쪽 모두 170이지만 bash(-1), vs_wait(-3), task(+3), exp_learn(+1, 이전 목록 누락)이 다르다. |
| 5 | DB 스캔 12-01..12-17 tool error part 가 171건이었다. | **정정** | 2026-12-01..2026-12-17 UTC tool error part = **170건** (`aborts-raw.jsonl:99..283`). 171건은 `status="running"` tool part 1건(`aborts-raw.jsonl:327`, 2026-12-17T23:56:25.784Z `playwright_browser_run_code_unsafe`)을 함께 센 값과 일치한다(해당 행은 조사용 코드 문자열 때문에 needle에 매치됨). 같은 기간 `part_type=="tool"` 전체(상태 무관)는 187건(error 170 + completed 16 + running 1), needle 매치 전체 행은 229건. |

## 재현 필터

```python
import json, collections
rows = [json.loads(l) for l in open(".opencode/state/abort-forensics/input/aborts-raw.jsonl", encoding="utf-8") if l.strip()]
te = [r for r in rows if r.get("part_type") == "tool" and r.get("status") == "error"]
# 날짜는 r["time_created_utc"][:10] (UTC) 또는 +9h 변환(KST)
rng = [r for r in te if "2026-12-01" <= r["time_created_utc"][:10] <= "2026-12-17"]
print(len(te), len(rng), collections.Counter(r["tool"] for r in rng).most_common())
# -> 268 170 [('vs_report', 87), ('bash', 35), ('write', 12), ...]
```

```text
reload 28건: opencode.log:3122183 .. 3148528 (전부 2026-12-17)
12-17 log error=Aborted 21건: opencode.log:3129627 .. 3148523 (그중 10초 내 13건)
12-16 UTC tool error part 60건: aborts-raw.jsonl:203 .. 262
12-01..12-17 UTC tool error part 170건: aborts-raw.jsonl:99 .. 283
```

## 유의 사항

- 수치 차이의 원인이 "이전 회차가 다른 시점에 실행되었다"는 점은 이 스냅샷만으로 확정할 수 없다. 다만 주장 1·2의 값(26, 15, 8)은 `opencode.log`에서 `2026-12-17T23:10:14.712Z` 까지의 접두 구간(그 시점 reload 26회, Aborted 15건, 10초 내 8건)과 정확히 일치한다는 사실은 재현 가능하다.
- `aborts-raw.jsonl`은 `data LIKE '%Tool execution aborted%'` 스캔 결과이므로 reasoning/text 행이나 조사 코드에 문자열이 들어간 tool 행이 섞인다. 따라서 "aborted tool error" 집계에는 `part_type=="tool" and status=="error"` 필터가 필요하다.
