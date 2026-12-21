# 04 Log Correlation — Tool execution aborted

## 입력 (스냅샷만 사용)

- `E/03-aborts.jsonl` — 327줄 (w4 산출물). 각 줄의 `part_id`/`session_id`/`message_id`/`time_created` 사용.
- `.opencode/state/abort-forensics/input/opencode.log` — 원문 로그 사본 (export-meta `log_bytes` = 829188944).
- `.opencode/state/abort-forensics/input/export-meta.json` — 스냅샷 메타.
- 로컬 OpenCode 데이터 디렉터리와 DB 는 직접 읽지 않았고, 스냅샷 입력만 사용했다.

## 시간대 변환 (UTC 기준 비교)

- DB `time_created` 는 Unix epoch **milliseconds(UTC 절대시각)** 이다. 예: `1794954843837` ms.
- 로그 줄 첫 필드 `timestamp=...Z` 는 ISO-8601 **UTC** (초 단위 소수점 3자리, `Z`).
- 변환: `datetime.fromtimestamp(time_created / 1000, tz=timezone.utc)` 로 epoch ms 를 UTC instant 로 바꿔 part 의 `time_created_utc` 와 일치시켰다 (예: `1794954843837` → `2026-11-17T22:34:03.837Z`). 로그 시각은 `%Y-%m-%dT%H:%M:%S.%fZ` 를 UTC 로 파싱했다. 두 값 모두 UTC 절대시각이므로 별도 오프셋 보정은 없다.
- 로그 시각과 part `time_created` 의 차이(로그 − part, 초)를 대응 검증 지표로 계산했다: 대응된 243건에서 min `0.007`s, median `23.532`s, mean `163.027`s, max `5079.034`s, 음수 `0`건 (모든 대응 로그가 part 생성 이후).

## 상관 방법

1. `.opencode/state/abort-forensics/input/opencode.log` 전체에서 `E/03-aborts.jsonl` 의 327개 `part_id` 를 검색: **327개 모두 0회 등장** (로그 줄은 part_id 를 기록하지 않는다).
2. 로그의 abort 줄 형식은 `timestamp=... level=ERROR run=... message=process session.id=<session_id> messageID=<message_id> error=Aborted stack=undefined` 이다.
3. 각 발생(part)의 `session_id` 와 `message_id` 를 키로 하여 **정확히 같은 `session.id` + `messageID` 를 가진 `error=Aborted` 줄**을 원문 그대로 찾았다. 매칭된 키는 모두 정확히 1줄이었다(같은 키에 2줄 이상 없음).
4. 일부 메시지는 aborted tool part 를 2개 이상 포함한다(최대 4개, 공유 메시지 12개). 이 part 들은 동일한 `error=Aborted` 로그 줄 1줄을 공유한다.
5. `E/04-log-correlation.jsonl` 각 줄은 `part_id` 와 `log_evidence` 키만 가지며, `log_evidence` 는 찾은 로그 줄 원문 문자열의 배열(또는 빈 배열)이다. 로그 원문은 자르거나 수정하지 않았다.

## 결과

- 전체 part_id: 327 / `04-log-correlation.jsonl` 줄 수: 327 / part_id 집합 일치: 예.
- `log_evidence` 비어 있지 않은 part: 243건 (서로 다른 메시지 227개).
- `log_evidence` 빈 배열인 part: 84건.
  - 이 84건에 대해 같은 `(session_id, message_id)` 의 `error=Aborted` 로그 줄은 로그 스냅샷에 **없음**.
  - 그중 66건(메시지 50개)은 같은 메시지의 `level=INFO message=process` 줄(abort 오류가 아닌 처리 시작 기록)만 존재한다. abort 로그 증거가 아니므로 `log_evidence` 에 넣지 않고 빈 배열로 두었다.
  - 나머지 18건(메시지 18개)은 해당 `messageID` 를 언급하는 로그 줄이 전혀 없었다.
  - 월별(빈 배열): 2026-12=74, 2026-11=10.
- 증거가 없는 84건은 로그로 확인되지 않음(미확정)으로 남긴다. 추정으로 채우지 않았다.
