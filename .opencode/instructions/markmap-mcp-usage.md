# Markmap MCP 사용 규칙

전역 OpenCode 환경에 `markmap` MCP 서버가 등록되어 있다. 마인드맵을 만들 때 아래 규칙을 따른다.

## 호출 경로

MCP 도구는 네이티브 도구 이름으로 부른다. `skill_mcp` 도구는 쓰지 않는다.

| 기능 | 호출 이름 |
| ---- | --------- |
| 마인드맵 생성 | `markmap_markdown_to_mindmap` |
| 파일 목록 | `markmap_list_mindmaps` |
| 파일 읽기 | `markmap_get_mindmap` |
| 파일 정리 | `markmap_cleanup_mindmaps` |

`skill_mcp`로 호출하면 `MCP server "markmap" not found` 오류가 난다. 이 오류는 연결 실패가 아니라 잘못된 호출 경로다. 네이티브 도구를 쓴다.

## 마인드맵 만들기

1. `markdown` 파라미터로 마크다운을 직접 쓴다. 이미 있는 파일은 `inputPath`로 준다.
2. 두 값을 함께 주면 `markdown`이 우선한다. 파일은 무시된다.
3. 라벨은 짧은 구로 쓴다. 설명, 근거, 수치, 파일 위치는 노드 상세로 옮긴다.
4. 노드 상세는 노드 아래에 인라인 인용문으로 쓴다. 표, 이름 붙은 줄, 목록, 코드 블록 중 하나를 쓴다. 문단으로만 쓰지 않는다.
5. 노드가 20개 넘으면 상세가 하나 이상 있어야 한다. 상세가 없으면 서버가 맵을 거절한다.
6. 0.2.0 에는 품질 검사 옵션이 없다(`MARKMAP_QUALITY` 미지원). 도구가 오류를 내면 마크다운 구조를 고쳐 다시 만든다.

## 서버 설정

서버 설정은 시작할 때 정한다. 한 번 실행하는 동안에는 바뀌지 않는다.

| 항목 | 값 |
| ---- | -- |
| 출력 폴더 | 생략 시 서버 기본값 `~/.markmap-mcp`. 바꿔야 하면 `mcp.markmap.environment.MARKMAP_DIR` |
| 브라우저 자동 열기 | 꺼짐 (`MARKMAP_OPEN=never`) |
| 반환 방식 | 경로만 (`MARKMAP_RETURN_MODE=path`) |
| 품질 검사 | 0.2.0 에는 해당 env 가 없다 (`MARKMAP_QUALITY` 미지원) |

생성된 파일 이름은 `markmap-` 로 시작한다. `list_mindmaps`와 `cleanup_mindmaps`는 이 접두사 파일만 다룬다.

## 이미지 내보내기

`format`을 `png`, `jpg`, `svg`로 주면 Playwright가 HTML을 이미지로 바꾼다. 서버는 시스템 Chrome을 먼저 쓰고, 없으면 설치된 Chromium을 쓴다.

## 파일 정리

`cleanup_mindmaps`의 `dryRun` 기본값은 `false`다. 생략하면 실제로 지운다. 먼저 `dryRun: true`로 대상 목록을 확인한다.
