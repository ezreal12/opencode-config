# 10. 원인별 대표 표본 20건

- 입력: `E/08-causes.jsonl` (327행, w9 산출물)
- 출력: 이 문서. 쓰기 범위는 `E/10-sample.md` 하나다.
- 목적: 원인 분류가 서로 다른 사례를 빠짐없이 대조할 수 있게, `cause` 별로 고른 part_id 20건을 나열한다.

## 선정 방법

1. `E/08-causes.jsonl` 327행을 `cause` 로 나눈 뒤, 근거 구조가 다른 경우 하위 층(stratum)으로 나눴다.
   - `subagent-cancel` 은 `supporting.parent_cancel_log_count > 0` (부모 dispatcher cancel 로그 존재, 125건)과 `= 0` (row metadata 의 parent_session_id 일치만 존재, 64건)으로 구분.
   - `미확정` 은 `in_scope=true` (분류 대상이지만 `log_evidence=[]`, 27건), `in_scope=false` + `t_abort_anchor` 없음 (57건), `in_scope=false` + `t_abort_anchor` 있음 (2건)으로 구분.
   - `session-abort` 29건, `process-exit` 15건, `reload-dispose` 8건은 각각 하나의 층으로 둔다.
2. 각 층 안에서 `part_id` 오름차순으로 정렬한다 (결정적 순서, 난수 없음).
3. 층별로 미리 정한 할당 수 `k` 만큼, 정렬된 목록의 인덱스 `round(i*(n-1)/(k-1))` (i=0..k-1, k=1 이면 인덱스 0) 에 해당하는 행을 고른다. 즉 층 내부에서 균등 간격으로 뽑는다.
4. 할당 수는 전체 비율 그대로가 아니라 소수 원인도 충분히 보이도록 균형 있게 잡았다. 합계 20건.

| 층 | 모집단 n | 할당 k | 선정 인덱스 |
|---|---:|---:|---|
| subagent-cancel / 부모 cancel 로그 존재 | 125 | 4 | 0, 41, 83, 124 |
| subagent-cancel / metadata parent match (로그 0) | 64 | 2 | 0, 63 |
| session-abort | 29 | 4 | 0, 9, 19, 28 |
| process-exit | 15 | 4 | 0, 5, 9, 14 |
| reload-dispose | 8 | 3 | 0, 4, 7 |
| 미확정 / in_scope=true, 로그 없음 | 27 | 1 | 0 |
| 미확정 / in_scope=false, anchor 없음 | 57 | 1 | 0 |
| 미확정 / in_scope=false, anchor 있음 | 2 | 1 | 0 |
| **합계** | **327** | **20** | |

## 표본 20건

| # | part_id | cause | 하위 층 | `in_scope` | `t_abort_anchor` | `delta_ms` | 근거 (`evidence` 수) |
|---:|---|---|---|---|---|---:|---|
| 1 | `prt_1ed235d90001ZtOA7Kv0qBrIwT` | subagent-cancel | 부모 cancel 로그 존재 | true | 2026-11-18T05:31:21.756Z | 7 | 1 (부모 cancel 로그 32건) |
| 2 | `prt_2204c9e69001f7VpgFFHCZ277R` | subagent-cancel | 부모 cancel 로그 존재 | true | 2026-11-28T03:57:06.863Z | 13 | 1 (부모 cancel 로그 24건) |
| 3 | `prt_235b3a336001h6YXEA0iid7olf` | subagent-cancel | 부모 cancel 로그 존재 | true | 2026-12-02T07:43:10.493Z | 2 | 1 (부모 cancel 로그 24건) |
| 4 | `prt_28611c5fe001rgVBNHdMJFPKzw` | subagent-cancel | 부모 cancel 로그 존재 | true | 2026-12-17T22:14:42.263Z | 184 | 1 (부모 cancel 로그 2건) |
| 5 | `prt_202969f2b0013lhWOGvbo6MCn1` | subagent-cancel | metadata parent match (로그 0) | true | 2026-11-22T09:29:18.457Z | 14 | 1 |
| 6 | `prt_280441fa6001UFge2DW16RNhT0` | subagent-cancel | metadata parent match (로그 0) | true | 2026-12-16T19:11:18.476Z | 2 | 1 |
| 7 | `prt_1eba556bd001fVwDJyctBneEP3` | session-abort | session-abort | true | 2026-11-17T22:34:04.268Z | 1 | 1 |
| 8 | `prt_203b56039001IobYMyg1XzdyCw` | session-abort | session-abort | true | 2026-11-22T14:42:29.943Z | 12 | 1 |
| 9 | `prt_2396ecf6e001bterkwGirdXVpr` | session-abort | session-abort | true | 2026-12-03T01:05:25.786Z | 2 | 1 |
| 10 | `prt_286447614001wyvez2TLpFtZB3` | session-abort | session-abort | true | 2026-12-17T23:10:14.712Z | 16 | 1 |
| 11 | `prt_1fd5e4476001TPK5dXqyQsx5o7` | process-exit | process-exit | true | 2026-11-21T09:10:08.363Z | 212 | 2 |
| 12 | `prt_207234a4a001W8raIbrPGqP6Jh` | process-exit | process-exit | true | 2026-11-23T06:45:15.710Z | 70 | 2 |
| 13 | `prt_22204345d001pW5WcoPwU6GqCM` | process-exit | process-exit | true | 2026-11-28T11:57:39.251Z | 816 | 2 |
| 14 | `prt_28343d9f90010xegF8UdgyRaOE` | process-exit | process-exit | true | 2026-12-17T09:09:57.896Z | 71 | 1 |
| 15 | `prt_28362d49b001pmPfaNqFPdeSau` | reload-dispose | reload-dispose | true | 2026-12-17T09:43:44.987Z | 28 | 4 |
| 16 | `prt_286125834001rEkYgZb44loOtz` | reload-dispose | reload-dispose | true | 2026-12-17T22:14:41.899Z | 1447 | 3 |
| 17 | `prt_28646d70700119sasgDj3l0BW2` | reload-dispose | reload-dispose | true | 2026-12-17T23:16:32.822Z | 826 | 3 (+ watched files 241건) |
| 18 | `prt_1f648a35b001Hi0dJFO9wAoVkn` | 미확정 | in_scope=true, 로그 없음 | true | null | null | 0 |
| 19 | `prt_2396fc12d001dXPulZoYO47u2f` | 미확정 | in_scope=false, anchor 없음 | false | null | null | 0 |
| 20 | `prt_251c6ec35001b3kvtYmjci6ZNB` | 미확정 | in_scope=false, anchor 있음 | false | 2026-12-07T18:32:24.035Z | null | 0 |

## 표본 분포와 검증

- `cause` 분포: `subagent-cancel` 6, `session-abort` 4, `process-exit` 4, `reload-dispose` 3, `미확정` 3 (합계 20). `stream-error` 는 모집단 327건 중 0건이므로 표본에도 없다.
- part_id 20개 모두 서로 다르며, `E/08-causes.jsonl` 및 `E/03-aborts.jsonl` 의 part_id 집합(각 327건) 안에 존재함을 확인했다.
- 표의 `cause` 값은 `E/08-causes.jsonl` 의 `cause` 필드를 그대로 옮겼다. 해석이 갈릴 수 있는 `미확정` 3건은 근거가 비어 있으므로 미확정으로 남긴다.
