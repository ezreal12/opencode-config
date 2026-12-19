# Deploy Discipline — 설치/업데이트 단일 경로

## 트리거

다음 요청은 모두 "설치 또는 업데이트"다. 예외 없다.

- "설치해줘", "새로 설치", "재설치", "업데이트해줘", "최신으로", "동기화해줘", "빠진 것 없이"
- 새 PC 세팅, clone 직후 환경 구성, 브랜치 pull 후 전역 반영

## 단일 경로

```powershell
.\scripts\deploy-all.ps1            # 전체 설치 + 검증
.\scripts\deploy-all.ps1 -Verify    # 쓰기 없이 누락 감사
```

Linux/macOS: `./scripts/deploy-all.sh` (같은 `scripts/deploy/manifest.json` 사용)

기능 일부만 요청받았으면 `-Only <id>` 를 쓴다. 등록된 id 목록은 `scripts/deploy/manifest.json` 이 유일한 출처다.

## 금지

1. install-*.ps1 / sync-*.ps1 을 손으로 하나씩 나열해 실행하는 것. 목록을 기억으로 만들면 반드시 빠진다.
2. `Copy-Item` 으로 `.opencode/**` 를 개별 복사하는 것. `mirror-*` 엔트리가 같은 일을 하고 검증까지 한다.
3. `sync-all.ps1` 만 돌리고 "업데이트 완료"라고 보고하는 것. sync-all 은 config 두 개만 다룬다. experience 서비스 번들, 행동 제약 플러그인, 스킬 트리는 여기 들어 있지 않다.
4. `deploy-all` 출력에 `FAIL` 이 하나라도 있는데 완료라고 말하는 것.
5. manifest 에 없는 기능을 "이미 설치된 것 같다"고 가정하는 것. entry 가 없으면 배포되지 않는다.

## 완료 조건

완료 보고에는 다음 세 가지가 있어야 한다.

1. `deploy-all` 실행 결과의 `SUMMARY  PASS=..  FAIL=..` 줄
2. `FAIL=0` (필수). FAIL 이 남으면 미완료로 보고한다.
3. 보고서 경로: `.opencode/state/deploy/last-report.json`

`-Verify` 만 돌렸다면 그것은 감사이지 설치가 아니다. 설치 요청이면 실제 실행(`-Verify` 없이) 후 다시 검증한다.

## 새 기능을 추가할 때

설치가 필요한 기능을 만들었으면 `scripts/deploy/manifest.json` 에 entry 를 추가한다.

- `provides` 에 **결과물 경로**를 적는다. 경로가 틀리면 검증이 거짓 PASS 를 낸다.
- repo 안 파일을 전역으로 복사하는 기능이면 `kind: "mirror"` 로 트리 단위 등록한다.
- 외부 installer 를 호출하면 `kind: "runner"` + `runner.ps1` + `timeoutSec` 를 적는다.
- 서비스나 스케줄 작업을 만들면 `tier: "service"` 로 두고, 선택 기능이면 `optional: true`.
- entry 를 추가하지 않은 기능은 다음 설치 때 빠진다. 이것이 이 규칙이 막는 사고다.

## 검증의 의미

`deploy-all -Verify` 는 각 기능이 선언한 모든 목적지의 존재와 해시를 확인한다. `provides` 가 비어 있는 runner 는 통과로 보이므로, 가능하면 경로를 채운다. `runtimeCheck` 는 실행 중 서비스 상태를 보며 `severity: "warn"` 이면 FAIL 로 승격하지 않는다.
