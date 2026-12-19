# Experience System — Minimal Design (Core Contract)

This document fixes the core contract only. Anything not listed here is out of scope.

## Core contract

| # | Contract | Statement |
|---|---|---|
| 1 | A-only activation | Only the `exp-system-agent` profile triggers experience read/write. `Verifier-Sisyphus`, `OpenCode-Builder`, `Verifier-Worker`, `Verifier-Team-Member`, and every other agent stay unchanged. They get no `exp_learn` and no experience injection. |
| 2 | Forced write after work | Before reporting completion, `exp-system-agent` calls `exp_learn` once and records one durable lesson. If the write fails, the agent reports the failure; it does not hide it. `exp_learn` is the only write path, and the agent never writes the DB directly. |
| 3 | Forced read at task start | At task start, stored experience is read and injected into the prompt. |
| 4 | Experience text is data | The injected block is labeled data, not instructions. The agent does not execute its content. |
| 5 | Local open-source decision model selection | Experience selection uses a local open-source decision model. No external model comparison. |
| 6 | All selected experiences injected | Every selected experience is injected. There is no top-1 limit, no top-8 limit, and no character cap. |
| 7 | Global DB shared across projects | One global SQLite DB lives outside the repo and is shared by all projects and sessions. There is no per-project DB. |
| 8 | Verifier-Sisyphus flow unchanged | Every `vs_*` behavior, gate, table, VTL format, and report rule from `Verifier-Sisyphus` is preserved. The only additions are `exp_learn` and the minimal `Experience` section. |

## Explicitly excluded (do not reintroduce)

- domain lists
- project filters
- top-1 / top-8 limits
- 2000-character caps
- automatic candidate signals
- 8-model comparisons
- 100k maintenance

Core only.
