# Upstream

| 항목 | 값 |
|---|---|
| Source | https://github.com/Sahir619/fable-method |
| Commit | `9924067e82bd48cf3b0426378db93238bfb33e9b` |
| License | MIT |
| Imported | 2026-11-09, branch `experiment/fable-method` |
| Files | `skills/fable-{method,loop,judge,domain}/**` 를 해당 커밋에서 그대로 복사 |

## 수정 금지

이 디렉터리의 `SKILL.md` 와 `references/` 는 업스트림 원본이다. 우리 환경에 맞춘 동작이 필요하면
업스트림을 수정하지 말고 래퍼 스킬이나 `.opencode/instructions/` 에서 조정한다.

## 갱신 방법

```powershell
# 업스트림 새 커밋 확인 후, 같은 경로로 다시 내려받는다
git -C <temp> clone https://github.com/Sahir619/fable-method
# 또는 raw URL 로 교체
# https://raw.githubusercontent.com/Sahir619/fable-method/<sha>/skills/<name>/SKILL.md
```

갱신 시 이 파일의 Commit 값을 함께 바꾼다.
