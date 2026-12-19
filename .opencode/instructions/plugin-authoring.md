# OpenCode plugin 작성 규칙

`.opencode/plugins/*.{js,ts}` 를 만들거나 고칠 때 적용한다.

## 절대 규칙: 함수 export 는 plugin 팩토리 하나뿐

OpenCode 는 plugin 모듈의 **모든 함수 export 를 plugin 팩토리로 보고 `fn(input)` 을 호출**해 그 반환값을 hook 목록에 넣는다.
테스트용 helper 를 `export function parse(...)` 로 내보내면, 그 helper 가 `null`/숫자/문자열을 반환하는 순간 모든 hook 호출이 `null.provider` 류 TypeError 로 죽고 사용자에게는 `Unexpected server error` 만 보인다 (사고: 2026-11-21 `verifier-loop-controller.js` 의 `parseEngineCaps`, 전 프로젝트 `opencode` 기동 불가).

- 이름 있는 export 는 `export const XxxPlugin = async (input) => ({ ...hooks })` 형태의 **async 팩토리만** 허용한다. 팩토리는 항상 객체를 반환한다 (`null`/`undefined` 반환 금지, 비활성이면 `{}`).
- helper · 상수 · 클래스 · `export { ... }` · `export * from` 은 모두 금지.
- 테스트가 helper 를 써야 하면 export 하지 말고 모듈 로드 시 등록한다:
  `globalThis[Symbol.for("<plugin-name>.testHelpers")] = Object.freeze({ helper })`
  테스트는 모듈을 import 한 뒤 같은 Symbol 키로 읽는다.
- 코드 재사용용 모듈은 `plugins/<name>/` **하위 폴더**에 둔다 (자동 스캔은 `plugins/` 최상위 파일만 읽는다).

## 강제 수단

- `scripts/check-plugin-exports.mjs` : 정적(R1·R2) + 동적(R3: 각 export 를 호출해 객체 반환 확인) 검사. `bun scripts/check-plugin-exports.mjs` (정적만: `--static`).
- `scripts/sync-global-config.ps1` 이 전역 반영 **전에** 이 검사를 돌리고, 위반이면 아무것도 sync 하지 않고 중단한다.
- 새 plugin 은 `.opencode/templates/plugin-template.js` 를 복사해서 시작한다.

## 체크리스트 (plugin 수정 후)

1. `bun scripts/check-plugin-exports.mjs` 가 `violations=0` 인가.
2. `.\scripts\sync-global-config.ps1` → `-Verify` 로 전역 사본이 일치하는가.
3. 다른 폴더에서 `opencode run "Reply with exactly: OK"` 가 `OK` 를 출력하는가 (hook 경로까지 태우는 가장 싼 확인).
