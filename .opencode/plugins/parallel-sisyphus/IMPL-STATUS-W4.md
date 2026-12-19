# IMPL-STATUS-W4 (tools / render / hooks / prompts fixer)

Files touched: `tools.mjs`, `render.mjs`, `../parallel-sisyphus.js` (C18 block only; the `fs` port is W3's), `../../agents/Parallel-Sisyphus.md`, `Parallel-Worker.md`, `verifier.md`, `test/tools.test.mjs`, `test/render.test.mjs`, `test/entry.test.mjs`, `test/fake-core.mjs` (`cancelAsk`), `INTEGRATION-LOG.md` (section "Fix pass 5, worker W4"), `IMPL-QUESTIONS.md` (one line). `plugin-hooks.mjs`, `event-map.mjs`, `runtime-inserver.mjs`: no change needed.

## Assumed shapes and whether the real core matches (checked with REAL-core tests in `tools.test.mjs`)
- `core.cancelAsk(sid)`: sync, `{ok:true, held}`; the abandoned ask resolves `{answer:null, cancelled:true}`. MATCHES (ESC test: awaiting cleared, later answer `delivered:"held"`, shows as `[부모 답 #n]` with the next ps_report).
- `core.ask` -> `{answer:null, instruction:{action, text (already framed "[부모 지시 #n] ..."), cseq}}` for redirect AND stop; `paused:true`; `ended:true`. MATCHES for redirect/stop (real-core tests). The tool does not double the label. `paused`/`ended` covered with the fake only.
- `ps_control` text > 1,000 characters -> `{ok:false, error:"too_long"}`. MATCHES (1,001 refused, 1,000 accepted).
- `verify_commands_missing` -> `missing`, `not_started`, `failed_exit`, `reasons[{command, why, exit?, marker?}]`. MATCHES (real-core test with `npm test` exit 1).
- `verify_result` signal: `failed_exit` is a list of command STRINGS (no exit code), `reasons` only on the refusal. The renderer handles both; the report line for a failed command therefore reads "실행 실패(종료 코드가 0 이 아님)" without the number. Suggestion: add `reasons` to `evidenceFields` in core.
- `core.report`/`core.ask` `pending` items `{cseq, action, text}` with action note/redirect/stop/ask/answer. The core marks everything it returns as "on the way" (acked at the child's next tool call), so a message the output has no room for would be lost; the tool therefore carries leftovers per session and shows them first in the next ps_report/ps_ask result. If the core later offers a `fit` option like `wait`, the carry can go.
- `parent_message` events: `by:"parent"`, `note` framed and up to 1,000 characters. MATCHES; rendered in full (cap 1,200).

## Not done / not in my files
- Children really receive the core's `[protocol]` footer, not `CHILD_PROMPT_PREAMBLE` (documentation only). The stop-60-seconds line and the "unrunnable command -> kind=failed" rule need adding to `PROTOCOL_FOOTER`/`VERIFY_FOOTER` in core.mjs (IMPL-QUESTIONS).
- `e2e/drivers/common.mjs` must set `PS_E2E_MARKER` (C18), otherwise the drivers lose `globalThis.__psE2E`.
- Not tried on a real server (unit and fake-runtime tests only).

## Tests
`node --test "test/*.test.mjs"`: 1178 tests, 1175 pass, 3 fail. The 3 failures are in `test/e2e-checks.test.mjs` / `test/e2e-checks4.test.mjs` (e2e scenarios/checks, not my files; they look for `cd blog && git diff --name-only` in the M4 scenario prompt and related M4 data; someone is editing `e2e/**`). All my files pass (tools 159, render 97, entry 6, plugin-hooks, event-map).
