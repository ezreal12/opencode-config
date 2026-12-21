# 패치 식별과 기준 시각

- 작성: 2026-12-18 (w6)
- 소스: 포크 저장소 `C:\Users\SiuSiu\Desktop\work\opencode-bun144-thinking-effort` 의 git 메타데이터(읽기 전용)
- DB·OpenCode 데이터 폴더는 읽지 않았다.

## 패치 커밋

| 항목 | 값 |
|---|---|
| 커밋 | `7faef80ba47d0c218378b788e3ad6620d9d3192d` (`7faef80ba4`) |
| 제목 | `feat(hub): reload config and skills on disk changes without restart` |
| 커밋 시각 | `2026-12-17 17:30:17 +0900` (= `2026-12-17T08:30:17Z`, epoch `1797496217`) |
| 부모 커밋 | `579bcb0db8b0ba1fa97da24ca1bd2ae498795078` (`579bcb0db8`) |
| 포크 작업 트리 HEAD | `7faef80ba4` (브랜치 `fix/model-inheritance-2026-12-08`) |

검증 명령:
```
git -C <fork> show -s --format="%H%n%ci%n%P" 7faef80ba4
  → 7faef80ba47d0c218378b788e3ad6620d9d3192d / 2026-12-17 17:30:17 +0900 / parent 579bcb0db8b0ba1fa97da24ca1bd2ae498795078
```

## 기준 시각

로그 시각은 UTC(`Z`), DB 시각은 epoch ms 이므로 비교 기준은 UTC 로 둔다.

기준 시각: 2026-12-17T08:30:17Z

(= 커밋 시각 `2026-12-17 17:30:17 +0900` 의 UTC 환산. epoch ms 는 `1797496217000`.)

## 설치본과 후보 커밋 구분

- 설치된 opencode 버전: `1.19.4+minimax.2` (`opencode --version`, 2026-12-18 실행).
- 이 버전 문자열은 `579bcb0db8` 커밋 메시지의 릴리스 표기(`release 1.19.4+minimax.2`)와 일치한다. 즉 설치본은 **패치 전** 후보 `579bcb0db8` 에 해당한다.
- `7faef80ba4` 는 포크 작업 트리 HEAD 이지만 설치본 버전 문자열(`minimax.2`)과 일치하지 않으므로, 현재 실행 중인 바이너리가 `7faef80ba4` 를 포함한다는 증거는 없다(패치 후보로만 취급).

| 후보 | 커밋 | 커밋 시각 (+0900) | 제목 |
|---|---|---|---|
| 패치 전 (설치본 버전과 일치) | `579bcb0db8` | 2026-12-09 15:51:33 | `feat(hub): one background server runs every session; browser console; release 1.19.4+minimax.2` |
| 패치 후 (작업 트리 HEAD) | `7faef80ba4` | 2026-12-17 17:30:17 | `feat(hub): reload config and skills on disk changes without restart` |

`579bcb0db8` 와 `7faef80ba4` 사이에 별도 커밋은 없으며 `7faef80ba4` 의 부모가 `579bcb0db8` 이다.

## 미확정

- 설치된 바이너리(`~/.opencode/bin/opencode` 추정 위치)의 빌드 시각·소스 리비전은 버전 문자열 외에 확인하지 않았다. 버전 `1.19.4+minimax.2` 는 `579bcb0db8` 릴리스와 일치하지만, 바이너리를 `7faef80ba4` 로 재빌드했는지는 미확정이다.
- `7faef80ba4` 가 언제 처음 빌드·설치되었는지는 이 저장소의 git 증거만으로는 확정할 수 없다.
