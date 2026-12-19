# verifier-loop-controller v3 harness

Self-contained test harness for `.opencode/plugins/verifier-loop-controller.js`.

## Run

```powershell
node tests/verifier-loop-v3/w3-harness.mjs
```

Run it from the repository root. Exit code 0 and `RESULT PASS core=9/9 e2e=8/8 legacy=1/1`
means all 18 checks passed (core A-H plus F2, E2E 1-8, legacy I). F2 reproduces the
live BUG-01 sequence: a work task blocked after the ledger write, then retried.

## How it works

- Builds a throw-away sandbox under the OS temp directory.
- Installs a minimal fake `@opencode-ai/plugin` module so the controller can be
  imported without the real runtime.
- Loads the **repo** controller from
  `.opencode/plugins/verifier-loop-controller.js` (the harness resolves the
  repository root with `path.resolve(HERE, "..", "..")`).
- Drives the exported tools and hooks directly, then writes the raw results into
  `tests/verifier-loop-v3/evidence/`.
- The `legacy_state` case drops a pre-v3 (version 2) ledger with old field names
  into a temp project, points `current.json` at it, and checks that `status`/`next`
  return structured results (or `no_active_run`) instead of crashing.

No network access and no external dependencies are required. The harness
rewrites the `w3-*.json`, `w3-*-summary.md`, and `w3-*.log` evidence files on
every run; those regenerated files are expected to differ from the W3 seed
copies.
