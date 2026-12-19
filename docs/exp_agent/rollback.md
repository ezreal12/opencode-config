<!-- doc-role: rollback -->
# 경험 기반 에이전트 시스템 롤백 절차

이 문서는 경험 기반 에이전트 시스템의 **롤백 트리거**, **사전 조건**, **실행 절차**, **실행 후 확인** 을 정리한다. 일상 운영(시작·중지·헬스·백업)은 [operations.md](operations.md) 를 따른다.

롤백의 목표는 **이전에 검증된 코드·의존성·DB 스냅샷으로 돌아가 서비스를 다시 건강하게 만드는 것** 이다. 롤백은 데이터 손실을 0으로 만들지 않는다. 백업 시점 이후에 저장된 경험은 사라진다. 그래서 업그레이드 전 백업과 시각 기록이 필수다.

설계 배경과 수치 근거는 [최종 설계 문서](../2026-12-02-experience-driven-agent-system.md), [운영 원문](../2026-12-02-experience-driven-agent-system-ops.md), [ADR-2026-12-02](../2026-12-02-model-selection-adr.md) 를 따른다.

---

## 1. 롤백 트리거

다음 중 하나라도 해당하면 롤백을 시작한다.

- 업그레이드 후 `/health` 가 반복 실패한다.
- fail-closed 매트릭스에서 차단이 깨진다(예: `model_requests` 가 0이 아니거나 차단되어야 할 장애가 통과한다).
- 100k 조회 p95 가 기준의 3배를 넘는다.
- 데이터 마이그레이션 후 `PRAGMA integrity_check` 가 실패한다.
- 새 버전이 주입 저널에 이전 버전과 호환되지 않는 흔적을 남긴다.

롤백 여부가 애매하면 먼저 `health.ps1` 과 백업 무결성을 확인하고, 실패가 재현되면 롤백한다. 실패를 성공으로 덮어쓰지 않는다.

---

## 2. 사전 조건

1. 롤백 대상 **업그레이드 전 백업** 이 있고 무결성 검사를 통과한다.
2. 현재 스키마 버전과 모델 revision 을 기록했다.
3. 이전 코드와 의존성 버전을 알고 있다.
4. 서비스 중지·재시작 권한이 있다.
5. 롤백 사유를 한 줄로 적었다(로그와 `rollback.json` 에 남는다).

백업이 없으면 롤백하지 않는다. 이 경우 먼저 현재 DB 를 백업하고, 손상 여부를 격리 보관한 뒤 복구 경로를 새로 정한다.

```powershell
Test-Path "artifacts\exp_agent\ops\backups\exp_agent-20261202T000000Z.db"
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\exp_agent\ops\health.ps1
```

---

## 3. 절차

### 3.1 수동 절차

1. **기능 플래그를 끈다.** `EXP_AGENT_ENABLED=0`. 우리 에이전트는 경험 조회·주입 없이 동작한다.
2. **서비스를 중지한다.** `stop.ps1` 로 pid·포트·WAL 을 정리한다.
3. **새 버전 DB 를 격리한다.** 삭제하지 않고 `isolated-<UTC>.db` 로 옮긴다.
4. **업그레이드 전 백업을 복원한다.** `restore.ps1 -Backup <snapshot> -Restart`.
5. **이전 코드와 의존성으로 되돌린다.** 새 마이그레이션은 되돌리기 스크립트로 처리한다.
6. **서비스를 시작하고 확인한다.** `/health`, 샘플 조회, 주입 저널을 확인한다.
7. **기록한다.** 롤백 사유, 시각, 복원한 백업 파일을 로그에 남긴다.

### 3.2 스크립트 절차

`rollback.ps1` 은 위 1~6단계 중 플래그 기록·중지·격리·복원·재시작을 한 번에 수행한다.

```powershell
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\exp_agent\ops\rollback.ps1 `
  -Backup "artifacts\exp_agent\ops\backups\exp_agent-20261202T000000Z.db" `
  -Reason "upgrade health regression" `
  -TimeoutSeconds 60
```

동작 순서:

1. `run/feature-flags.json` 에 `EXP_AGENT_ENABLED=0`, `reason`, `at` 을 기록한다.
2. `restore.ps1` 을 별도 프로세스로 실행한다(중지 → 격리 → 복사 → 무결성 → 재시작).
3. 결과를 `run/rollback.json` 과 `logs/rollback.log` 에 기록한다.

재시작을 원하지 않으면 `-NoRestart` 를 준다. 이 경우 서비스는 꺼진 상태로 남고, 이후 `start.ps1` 로 수동 기동한다.

### 3.3 성공 JSON

```json
{
  "ok": true,
  "action": "rollback",
  "reason": "upgrade health regression",
  "feature_flags": "...\\run\\feature-flags.json",
  "restore": {
    "ok": true,
    "action": "restore",
    "restored_from": "...\\backups\\exp_agent-20261202T000000Z.db",
    "isolated_to": "...\\data\\isolated-20261202T010000Z.db",
    "integrity": { "ok": true },
    "start": { "ok": true }
  },
  "restore_exit": 0,
  "log": "...\\logs\\rollback.log"
}
```

### 3.4 exit code

| exit | 의미 |
|---|---|
| 0 | 복원이 `ok=true` 이고 재시작까지 성공 |
| 1 | 복원 또는 재시작 실패. `restore` 안의 `copy_error`, `integrity_exit`, `start_exit` 를 본다 |
| 2 | `-Backup` 이 없거나 경로가 잘못됨(`backup_missing`) |

`ok=false` 이면 서비스를 켜지 말고 `logs/rollback.log` 와 `logs/restore.log` 를 확인한다.

---

## 4. 롤백 후 확인

| 항목 | 기준 | 확인 방법 |
|---|---|---|
| 서비스 | `/health` 200 응답 | `health.ps1` exit 0, `http_ok=true` |
| DB 무결성 | `PRAGMA integrity_check` 통과 | `integrity.ok=true` |
| 데이터 | 100k 조회 p95 가 이전 수준으로 복귀 | `db100k.query_ms_p95=0.011` 수준 |
| fail-closed | 6모드 차단 유지 | `failclosed.json` 30/30 |
| 주입 | 주입 저널에 새 버전 흔적이 없음 | 저널 해시·id 확인 |
| 흔적 | 롤백 사유·시각·백업 파일 기록 | `run/rollback.json`, `logs/rollback.log` |

복구 후 벡터 인덱스 재빌드가 필요할 수 있다. 재빌드 값은 `scale.rebuild_ms=1150.8633`, `scale.rebuild_rows=100000` 이다.

```powershell
powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\scripts\exp_agent\ops\health.ps1
Get-Content "artifacts\exp_agent\ops\logs\rollback.log" -Tail 5
```

---

## 5. 롤백 후 재업그레이드

롤백한 버전을 다시 올리려면 새 백업을 먼저 만든다.

1. `backup.ps1` 로 현재 DB 스냅샷을 만든다.
2. 무결성 검사가 통과하는지 확인한다.
3. 업그레이드 사전 조건을 다시 채운다(스키마 버전, 모델 revision, 마이그레이션·롤백 스크립트).
4. [operations.md](operations.md) 의 업그레이드 절차를 처음부터 다시 실행한다.

같은 실패가 반복되면 롤백을 반복하지 말고 원인을 먼저 고친다. `rollback.json` 의 `restore.integrity` 와 `restore.start` 가 모두 `ok=true` 인데도 `/health` 가 실패하면, 문제는 DB 복원이 아니라 코드·의존성·모델 캐시에 있다.

---

## 6. 데이터 손실과 보존

- 롤백은 백업 시점 이후의 경험을 되돌린다. 손실을 0으로 만들 수 없다.
- 손상되거나 새 버전인 DB 는 삭제하지 않고 `isolated-<UTC>.db` 로 보관한다.
- 활성 DB 는 백업 대상에서 제외하고 스냅샷만 보관한다.
- 은퇴 레코드는 별도 보관 파일로 옮기고 30일 후 완전 삭제한다.
- 핀 행은 삭제하지 않는다. 핀이 상한의 5%를 넘으면 새 저장을 거부하고 경고한다.

---

## 7. 링크

| 문서 | 링크 |
|---|---|
| 운영 절차 | [operations.md](operations.md) |
| 에이전트 README | [README.md](README.md) |
| 최종 설계 | [2026-12-02-experience-driven-agent-system.md](../2026-12-02-experience-driven-agent-system.md) |
| 운영 원문 | [2026-12-02-experience-driven-agent-system-ops.md](../2026-12-02-experience-driven-agent-system-ops.md) |
| 모델 선정 ADR | [2026-12-02-model-selection-adr.md](../2026-12-02-model-selection-adr.md) |
| 서비스 수명주기 | [lifecycle.json](../evidence/2026-12-02-model-selection/service/lifecycle.json) |
| fail-closed | [failclosed.json](../evidence/2026-12-02-model-selection/service/failclosed.json) |
| 100k DB | [db100k.json](../evidence/2026-12-02-model-selection/service/db100k.json) |
| 스케일 수치 | [scale/metrics.json](../evidence/2026-12-02-model-selection/embedding/scale/metrics.json) |
