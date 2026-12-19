# Experience system robustness — defect evidence

Date: 2026-12-05
Environment: Windows, Node v26.13.1, Bun 1.4.2, Python 3.12.10
Scope: `tests/experience-failure/**` robustness work. The only production file
changed is `.opencode/plugins/experience-system/service.mjs` (DEF-1 fetch bound).
`core.mjs` and `service.py` were not modified.

## DEF-1 — a hung service blocks the agent turn (no fetch timeout) — CLOSED

**Severity:** medium. A local service that accepts the connection but never
responds is an outage. The comment in `core.mjs` says an outage must not break
the agent's work; before this fix the hung-socket case did.

**Status: CLOSED (2026-12-05).** The regression test below failed against the
pre-fix `service.mjs` and passes against the fixed one. No earlier "reported but
not asserted" exception remains.

### Root cause (before the fix)

- `service.mjs` `retrieveDetailed` called `await doFetch(url)` with no
  `AbortSignal` and no timeout.
- `service.mjs` `postLearn` called `await doFetch(request.url, {...})` with no
  `AbortSignal` and no timeout.
- `core.mjs` `onChatMessage` awaits `retrieveActive(...)` before the turn can
  finish, so a never-resolving `/retrieve` blocked `chat.message` forever.

### Fix applied (service.mjs only)

- `DEFAULT_FETCH_TIMEOUT_MS = 10000`.
- `resolveFetchTimeoutMs(options)` reads `options.fetchTimeoutMs` /
  `options.timeoutMs` / `options.timeout_ms`, else `EXP_FETCH_TIMEOUT_MS`. An
  unset, non-numeric, or non-positive value falls back to
  `DEFAULT_FETCH_TIMEOUT_MS`, so the bound can never be lost.
- `fetchWithTimeout(doFetch, url, init, timeoutMs)` creates an `AbortController`,
  passes its `AbortSignal` to `fetch`, and races the request against a timer.
  On timeout it aborts and throws an `AbortError` (`code:
  "EXP_FETCH_TIMEOUT"`). Because of the race, a fetch that ignores the signal
  still loses and rejects.
- `retrieveDetailed` and `postLearn` both use it. The thrown `AbortError` is
  caught by the existing core outage paths: a timed-out read injects only the
  turn instruction and keeps the completion gate; a timed-out `exp_learn`
  rejects like a refused connection.

### Regression tests (tests/experience-failure/run.test.mjs)

- `hung fetch: a never-resolving socket times out, the turn completes, no hang (DEF-1)`
- `fetch timeout config: a bad EXP_FETCH_TIMEOUT_MS falls back to a safe default (DEF-1)`

### Evidence A — before the fix (FAILS)

The exact pre-fix `service.mjs` was restored temporarily (the fixed file was
saved and restored byte-for-byte afterward — SHA-256 unchanged), then:

```text
$ node --test --test-name-pattern "hung fetch" tests/experience-failure/run.test.mjs
✖ hung fetch: a never-resolving socket times out, the turn completes, no hang (DEF-1) (1505.843ms)
ℹ tests 1
ℹ suites 0
ℹ pass 0
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1654.0109

✖ failing tests:

test at tests\experience-failure\run.test.mjs:419:1
✖ hung fetch: a never-resolving socket times out, the turn completes, no hang (DEF-1) (1505.843ms)
  Error: chat.message exceeded 1500 ms
```

Exit code 1. The hang is the defect: `chat.message` never resolves.

### Evidence B — after the fix (PASSES)

```text
$ node --test tests/experience-failure/run.test.mjs
✔ service down: the read/write fail closed, one attempt each, no loop, no hang (26.122ms)
✔ DB lock: HTTP 503 database-is-locked does not throw or block, and work recovers (3.6251ms)
✔ network failure: fetch rejects and the turn still completes without a loop (1.5266ms)
✔ audit write failure: the sink throws, work continues, one record attempt per event (0.9608ms)
✔ one session's failing retrieval does not block a concurrent healthy session (2.1224ms)
✔ hung fetch: a never-resolving socket times out, the turn completes, no hang (DEF-1) (139.3243ms)
✔ fetch timeout config: a bad EXP_FETCH_TIMEOUT_MS falls back to a safe default (DEF-1) (1.6145ms)
ℹ tests 7
ℹ suites 0
ℹ pass 7
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 303.3763
```

The four original failure modes (service down, DB lock, network failure, audit
write failure) and the concurrent-session test stay green.

### Evidence C — adjacent suites (no regression)

```text
$ node --test tests/experience-failure/run.test.mjs tests/experience-service/service-client.test.mjs
ℹ tests 14
ℹ pass 14
ℹ fail 0

$ node --test tests/experience-plugin tests/experience-e2e tests/experience-integration \
    tests/experience-security tests/experience-engine tests/experience-concurrency
ℹ tests 56
ℹ pass 56
ℹ fail 0
```

### Recorded failures

- Pre-fix hung fetch: `Error: chat.message exceeded 1500 ms` (Evidence A). This
  is the failure the new test now pins.
- No guard-denied path or cold-start timeout was exercised by this task. If one
  appears later, it must be recorded here with its command output.

### Notes on the open items

- This change is not a retrieval-policy change, so the fresh-holdout rule does
  not apply. The holdout critical miss stays open until its own dedicated test
  passes; DEF-1 is closed only because its dedicated test passes above.
- `core.mjs` and `service.py` are unchanged. `EXP_FETCH_TIMEOUT_MS` is read from
  the `env` the plugin already passes (`process.env` in production).
