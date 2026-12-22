# 09. mattpocock/skills 통합

> AGENTS.md §19 에서 분리 (2026-11-07). 섹션 번호를 유지했다.

## 19. mattpocock/skills 통합 (2026-10-26 추가)

[mattpocock/skills](https://github.com/mattpocock/skills) (MIT, v1.3.1) 의 **engineering 20 + productivity 7 = 27개 skill** 을 파일 복사 방식으로 등록했다. plugin 등록이 아니라 `~/.config/opencode/skills/mattpocock-skills/skills/<category>/<name>/` 에 폴더 전체를 복사하므로 OpenCode 가 startup 시 자동 스캔한다. `opencode.jsonc` 수정은 필요 없다 (user-level skills 자동 스캔).

- **버전 핀**: installer 기본값 `v1.3.1`. 변경은 `-Version` / `--version` 으로 명시한다. **`npx skills@latest add` 금지** — `vercel-labs/skills` CLI 를 거치면 npm install + 대화형 선택이 발생한다.
- **설치**: `.\scripts\install-mattpocock-skills.ps1` (Linux/macOS `install-mattpocock-skills.sh`). 멱등. `.version` marker + mtime 비교 + 3-`.bak` rotation (`~/.opencode-skill-backups/`, skills 스캔 밖).
- **수집 범위**: `skills/engineering` + `skills/productivity` 만. `deprecated` / `in-progress` / `misc` 는 제외한다 (upstream 도 배포 대상에서 뺀다).
- **이름 충돌**: `~/.config/opencode/skills` · `~/.claude/skills` · `~/.agents/skills` 에 같은 이름의 `SKILL.md` 가 있으면 그 항목은 skip 한다. 이 PC 는 `grill-me` / `grilling` 이 이미 있어 25개 설치. 강제 복사는 `-IncludeCollisions`.
- **모델 정책**: 고정 model pin 없음. Claude(`anthropic/*`) 모델도 제한하지 않는다(2026-12-22 해제).
- **repo 당 1회**: `setup-matt-pocock-skills` 로 issue tracker / triage label / docs 위치를 정한다. 나머지 engineering skill 이 그 설정을 참조한다.
- **겹침 처리**: `tdd`↔`test-driven-development`, `diagnosing-bugs`↔`systematic-debugging`, `code-review`↔`requesting-code-review`, `handoff`↔내장 `/handoff` command. 절차 준수(TDD·디버깅)는 §3 superpowers 우선 규칙(이제 `docs/08-superpowers.md` §3 부록)을 따르고, spec/ticket/triage 계열은 mattpocock 판을 쓴다.

> 추가 이력: README §"mattpocock/skills 통합".
