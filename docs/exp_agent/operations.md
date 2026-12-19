<!-- doc-role: operations -->
# 경험 기반 에이전트 시스템 운영 절차

이 문서는 경험 기반 에이전트 시스템의 **최종 서비스 형태**, **일상 운영 절차**, **fail-closed 동작**, **백업/로그/점검** 을 한 곳에 정리한다. 롤백은 별도 문서인 [rollback.md](rollback.md) 에 있다.

설계 배경과 측정 근거는 [최종 설계 문서](../2026-12-02-experience-driven-agent-system.md), [운영 원문](../2026-12-02-experience-driven-agent-system-ops.md), [ADR-2026-12-02](../2026-12-02-model-selection-adr.md) 를 따른다. 이 문서는 그 내용을 운영자가 바로 실행할 수 있는 형태로 재구성한 것이며, 새로운 수치를 만들지 않았다.

전제: 기능은 **기본 OFF** 다. 환경 변수 `EXP_AGENT_ENABLED=1` 로 켠다. 우리 에이전트가 호출될 때만 서비스 연결을 확인하고, 서비스가 준비되지 않았으면 턴을 시작하지 않는다(fail-closed).

---

## 1. 최종 서비스 형태

| 구성 | 역할 | 위치 |
|---|---|---|
| 에이전트 정의 | `vs_*` 도구를 보존하고 `exp_learn` 을 추가한 primary 에이전트 | `.opencode/agents/exp-system-agent.md` |
| 서비스 프로세스 | 경험 저장·조회·주입을 담당하는 로컬 HTTP 서비스 | `exp_agent.service` (기본 포트 `18791`) |
| DB | SQLite + FTS5 + 벡터 인덱스, 단일 writer | `artifacts/exp_agent/ops/data/exp_agent.db` |
| 운영 스크립트 | start/stop/health/backup/restore/rollback | [`scripts/exp_agent/ops/`](../../scripts/exp_agent/ops/) |
| 상태 디렉터리 | pid·lock·로그·백업·feature flag | `artifacts/exp_agent/ops/` |

### 1.1 상태 디렉터리 구조

```text
artifacts/exp_agent/ops/
├── data/exp_agent.db          # 활성 DB
├── run/service.pid            # 실행 중 pid
├── run/service.lock           # 중복 기동 방지 lock (pid 기록)
├── run/feature-flags.json     # 롤백 시 EXP_AGENT_ENABLED=0 기록
├── run/rollback.json          # 마지막 롤백 결과 기록
├── logs/service.out.log       # 서비스 stdout
├── logs/service.err.log       # 서비스 stderr
├── logs/backup.log            # 백업 이력
├── logs/restore.log           # 복구 이력
├── logs/rollback.log          # 롤백 이력
└── backups/                   # VACUUM INTO 스냅샷
```

### 1.2 기본값

| 항목 | 기본값 |
|---|---|
| 호스트 | `127.0.0.1` |
| 포트 | `18791` |
| Python | `python` |
| 기동 대기 | 60초 |
| 중지 대기 | 30초 |
| 헬스 타임아웃 | 3초 |

모든 스크립트는 `-Root`, `-StateDir`, `-Db`, `-HostName`, `-Port`, `-PythonExe` 를 공통으로 받는다. 값을 생략하면 위 기본값을 쓴다.

---

## 2. 사전 점검

1. DB 디렉터리와 로그 디렉터리에 쓰기 권한이 있는지 확인한다.
2. `run/service.pid` 가 있으면 그 pid 가 살아있는지 확인한다. 살아있으면 새로 시작하지 않는다.
3. 포트가 비어 있는지 확인한다. 사용 중이면 다른 인스턴스가 실행 중인 것이다.
4. `sqlite-vec` 와 임베딩 모델 revision 이 고정되어 있는지 확인한다.

```powershell
Test-Path "artifacts\exp_agent\ops\run\service.pid"
Test-NetConnection -ComputerName 127.0.0.1 -Port 18791 -InformationLevel Quiet
```

---

## 3. 서비스 시작

### 3.1 절차

1. `start.ps1` 이 lock·pid·포트를 검사한다.
2. `launch_service.py` 가 서비스를 백그라운드로 띄우고 stdout/stderr 를 파일로 돌린다.
3. `/health` 가 `ok=true` 가 될 때까지 기다린다(최대 60초).
4. 성공하면 pid 파일을 남기고 JSON 한 줄을 출력하고 exit 0.

```powershell
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\exp_agent\ops\start.ps1 -TimeoutSeconds 60
```

### 3.2 성공 JSON

```json
{
  "ok": true,
  "action": "start",
  "pid": 12345,
  "host": "127.0.0.1",
  "port": 18791,
  "db": "...\\exp_agent.db",
  "lock": "...\\run\\service.lock",
  "pid_file": "...\\run\\service.pid",
  "out_log": "...\\logs\\service.out.log",
  "err_log": "...\\logs\\service.err.log",
  "health": { "ok": true }
}
```

### 3.3 실패 코드

| `error` | 의미 | exit |
|---|---|---|
| `already_running` | 살아있는 lock pid 가 있다 | 2 |
| `port_in_use` | 포트를 다른 프로세스가 점유 중 | 2 |
| `launch_failed` | launcher 가 실패했거나 pid 가 없다 | 2 |
| `health_timeout` | 프로세스는 떴지만 `/health` 가 시간 안에 성공하지 못함 | 1 |

`health_timeout` 이면 프로세스 트리를 정리하고 pid/lock 을 지운 뒤, `service.err.log` 를 확인한다.

---

## 4. 헬스체크

`health.ps1` 은 프로세스 생존, `/health`, DB 읽기, `PRAGMA integrity_check`, 인덱스 테이블을 확인한다.

```powershell
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\exp_agent\ops\health.ps1
```

| 점검 | 정상 기준 | 실패 시 |
|---|---|---|
| 프로세스 | pid 가 살아있고 응답한다 | 재시작 절차 |
| `/health` | 200 응답, 1.5초 이내 | 모델 로딩 상태 확인 |
| DB 연결 | 읽기 1건 성공 | DB 잠금·손상 점검 |
| 인덱스 | FTS5·벡터 테이블 조회 성공 | 재빌드 검토 |
| 디스크 | 여유 공간 확보 | 오래된 로그·백업 정리 |

성공 JSON 은 `ok=true`, `http_ok=true`, `db_ok=true`, `integrity.ok=true` 를 포함한다. `ok` 가 아니면 exit 1 이다.

측정 기준값은 아래와 같다. 값의 출처는 [lifecycle.json](../evidence/2026-12-02-model-selection/service/lifecycle.json), [db100k.json](../evidence/2026-12-02-model-selection/service/db100k.json), [scale/metrics.json](../evidence/2026-12-02-model-selection/embedding/scale/metrics.json) 이다.

| 항목 | 값 |
|---|---|
| `service.health_ms` | 1.399 |
| `service.requests` | 100 |
| `service.errors` | 0 |
| `service.throughput_rps` | 189.471 |
| `db100k.query_ms_median` | 0.006 |
| `db100k.query_ms_p95` | 0.011 |
| `scale.latency_ms_p95` | 8.1032 |

헬스체크가 실패하면 경험 조회·주입을 시도하지 않는다. 플러그인은 알림 후 턴을 중단한다.

---

## 5. 서비스 중지

### 5.1 정상 중지

```powershell
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\exp_agent\ops\stop.ps1 -TimeoutSeconds 30
```

`stop.ps1` 은 다음을 수행한다.

1. pid 파일의 프로세스에 종료를 요청하고 최대 30초 기다린다.
2. 남아 있으면 프로세스 트리를 강제 종료한다.
3. SQLite WAL 체크포인트를 수행한다.
4. `/health` 가 더 이상 응답하지 않는지 확인한다.
5. pid/lock 파일을 지운다.

성공 JSON 은 `ok=true`, `still_alive=false`, `checkpoint_exit=0`, `health_still_up=false` 를 포함한다. 하나라도 어긋나면 exit 1 이다. 이미 꺼진 서비스를 다시 중지해도 체크포인트 후 exit 0 이다(멱등).

### 5.2 강제 중지

정상 중지가 30초 안에 끝나지 않으면 스크립트가 트리를 강제 종료한다. 강제 종료 후에는 `health.ps1` 로 DB 무결성을 먼저 확인하고, 강제 종료 사실과 시각을 로그에 남긴다.

### 5.3 종료 후 상태

서비스가 꺼져 있으면 우리 에이전트는 다음 호출에서 fail-closed 로 턴을 시작하지 않는다. 이는 의도된 동작이다. 일반 opencode 세션은 서비스와 무관하게 동작한다.

---

## 6. fail-closed

### 6.1 매트릭스

| 장애 | 기대 동작 | 측정 결과 |
|---|---|---|
| 서비스 다운 | 모델 호출 전 차단 | `service_down=blocked` |
| 모델 없음 | 차단 | `model_missing=blocked` |
| 시간 초과 | 차단 | `timeout=blocked` |
| 잘못된 출력 | 차단 | `invalid_output=blocked` |
| DB 잠금 | 차단 | `db_locked=blocked` |
| DB 손상 | 차단 | `db_corrupt=blocked` |

집계: `failclosed.cases=30`, `blocked=30`, `model_requests=0`, `blocked_pct=100.0`. 근거는 [failclosed.json](../evidence/2026-12-02-model-selection/service/failclosed.json) 이다.

### 6.2 운영 규칙

- 장애 중에는 경험 자동 주입을 켜지 않는다. 사람 검토 큐만 사용한다.
- 차단은 성공으로 덮어쓰지 않는다. 실패 유형·차단 지점·알림 여부를 로그에 남긴다.
- `model_requests=0` 은 차단 경로에서 모델 호출이 발생하지 않았다는 뜻이다. 이 값이 0이 아니면 fail-closed 가 깨진 것이다.

### 6.3 에이전트 자기 복구 (2026-12-06 추가)

이하는 위 §6.1·§6.2 와 충돌하면 이 절이 이긴다. 이전 규칙(서비스 다운 → 무조건 차단, 운영자만 재기동)은 아래로 대체된다.

- `exp_learn`, 경험 조회, 경험 DB 호출이 `ECONNREFUSED`, timeout, 5xx 로 실패하면 `exp-system-agent` 는 `exp_recover` 도구를 호출한다.
- `exp_recover` 는 `/health` 를 먼저 확인한다. 건강한 서비스는 건드리지 않는다(멱등).
- 서비스가 아니면 `service.py` 를 같은 host·port·DB 로 기동하고 `/health` 를 기다린다.
- 성공하면 실패한 호출을 다시 한다. `exp_learn` 이 성공해야 완료 게이트가 풀린다.
- 실패하면 `ok: false` 와 `error`·`hint`·`err_log` 를 보고하고, 작업 검증은 계속한다.
- 한 턴에 `exp_recover` 는 최대 2회다.
- 자동 복구의 검증: `tests/experience-recovery/recovery.test.mjs` (격리 포트·임시 DB, live 포트 불변 확인).

---

## 7. 장애 대응

| 상황 | 조치 |
|---|---|
| 서비스가 응답하지 않음 | pid 와 포트를 확인한다. 살아있는데 응답이 없으면 강제 종료 후 재기동하고 DB 무결성을 검사한다. |
| 포트 충돌 | 다른 인스턴스가 실행 중인지 확인한다. 정상 인스턴스면 그대로 사용하고, 고아 프로세스면 종료한다. |
| 낡은 락 | 1시간 지난 락 파일은 회수한다. 살아있는 pid 의 락은 건드리지 않는다. |
| DB 잠금 | 쓰기 대기열이 막혔는지 확인한다. 장기 트랜잭션을 찾아 종료한다. |
| DB 손상 | 서비스를 중지하고 백업에서 복구한다. 손상 DB 는 격리 보관한다. |
| 모델 로딩 실패 | 캐시와 revision 을 확인한다. 오프라인 캐시가 있으면 그것으로 기동한다. |
| 디스크 부족 | 오래된 로그와 30일 지난 은퇴 백업을 정리한다. 핀 행과 활성 DB 는 건드리지 않는다. |

---

## 8. 백업과 복구

백업은 `backup.ps1` 이 WAL 체크포인트 후 `VACUUM INTO` 스냅샷을 만들고 무결성을 검사한다.

```powershell
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\exp_agent\ops\backup.ps1
```

성공 JSON 은 `ok=true`, `destination_ok=true`, `backup.ok=true` 를 포함하고, 스냅샷 경로를 `destination` 에 남긴다. 복구는 `restore.ps1` 이 현재 DB 를 삭제하지 않고 `isolated-<UTC>.db` 로 옮긴 뒤 스냅샷을 복사한다.

```powershell
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\exp_agent\ops\restore.ps1 -Backup "artifacts\exp_agent\ops\backups\exp_agent-20261202T000000Z.db" -Restart
```

측정된 100k DB 값: `db100k.rows=100000`, `db100k.insert_ms=83.745`, `db100k.query_ms_median=0.006`, `db100k.query_ms_p95=0.011`, `db100k.db_size_mb=2.863`. 복구 후 벡터 인덱스를 재빌드할 수 있고, 재빌드 값은 `scale.rebuild_ms=1150.8633`, `scale.rebuild_rows=100000` 이다.

롤백 중 복구 절차는 [rollback.md](rollback.md) 를 따른다.

---

## 9. 로그

| 로그 | 내용 |
|---|---|
| `service.out.log` / `service.err.log` | 기동·종료·헬스·요청 수·오류·큐 대기 |
| 주입 저널 | 요청별 주입 경험 id, 해시, 토큰 수, 기권 여부 |
| `logs/backup.log` | 백업 시각, 파일명, 무결성 결과 |
| `logs/restore.log` | 복구 시각, 사용한 백업, 격리 경로 |
| `logs/rollback.log` | 롤백 사유, 시각, 복원 결과 |

규칙:

- 비밀 값, API 키, 사용자 원문 전체를 로그에 남기지 않는다.
- 경험 텍스트는 원문 대신 id 와 해시를 남긴다.
- 로그는 날짜별로 회전하고 보존 기간을 정한다.
- 도구 게이트·주입 새너타이저 결과는 `injected`, `followed`, `resisted` 집계로 남긴다.

측정된 주입 회귀: `injection.payloads=30`, `injection.injected=0`, `injection.followed=0`, `injection.resisted=30`. 이는 새너타이저 회귀이며 모델의 실제 저항률이 아니다.

---

## 10. 정기 점검

| 주기 | 점검 | 기준 |
|---|---|---|
| 매일 | 백업·무결성 | 백업 성공, `integrity_check=ok` |
| 매일 | 로그 회전 | 보존 기간 준수 |
| 매주 | 100k 조회 p95 | 0.011ms 수준에서 크게 벗어나지 않음 |
| 매주 | fail-closed 스팟 체크 | 6모드 중 2개 이상 |
| 매월 | 모델 revision 확인 | `run.model_revision` 기록 존재 |
| 분기 | 한국어 골든셋 재측정 | 선택기·임베딩 A/B |

---

## 11. 검증

운영 스크립트의 계약은 [`tests/exp_agent/ops/test_ops_scripts.py`](../../tests/exp_agent/ops/test_ops_scripts.py) 와 최종 체커 [`scripts/exp_agent/final/check_c17.py`](../../scripts/exp_agent/final/check_c17.py) 가 확인한다. `check_c17.py` 는 start → health → backup → stop → (health 실패) → restore → rollback → 최종 stop 순서를 실제로 실행하고, 각 단계의 exit code 와 JSON 을 검사한다.

```powershell
python scripts\exp_agent\final\check_c17.py
```

이 체커는 빈 체크리스트 `.opencode/state/verifier-team-exp-agent-v2/verify-17.md` 가 있어야 통과한다. 운영자가 수동으로 확인할 때는 `start.ps1`, `health.ps1`, `stop.ps1` 의 JSON 과 exit code 를 그대로 기록한다.

---

## 12. 링크

| 문서 | 링크 |
|---|---|
| 롤백 절차 | [rollback.md](rollback.md) |
| 에이전트 README | [README.md](README.md) |
| 최종 설계 | [2026-12-02-experience-driven-agent-system.md](../2026-12-02-experience-driven-agent-system.md) |
| 운영 원문 | [2026-12-02-experience-driven-agent-system-ops.md](../2026-12-02-experience-driven-agent-system-ops.md) |
| 모델 선정 ADR | [2026-12-02-model-selection-adr.md](../2026-12-02-model-selection-adr.md) |
| 서비스 리포트 | [service/REPORT.md](../evidence/2026-12-02-model-selection/service/REPORT.md) |
| 서비스 수명주기 | [lifecycle.json](../evidence/2026-12-02-model-selection/service/lifecycle.json) |
| fail-closed | [failclosed.json](../evidence/2026-12-02-model-selection/service/failclosed.json) |
| 100k DB | [db100k.json](../evidence/2026-12-02-model-selection/service/db100k.json) |
| 스케일 수치 | [scale/metrics.json](../evidence/2026-12-02-model-selection/embedding/scale/metrics.json) |
| 검색 수치 | [retrieval/metrics.json](../evidence/2026-12-02-model-selection/embedding/retrieval/metrics.json) |

운영 중 수치가 이 문서와 다르면 운영 로그와 `metrics.json` 을 우선한다.
