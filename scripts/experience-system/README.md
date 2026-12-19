# Minimal Experience Service

One local Python service and one global SQLite database. Core only.

## Paths

| Item | Path |
|---|---|
| DB (Windows) | `%LOCALAPPDATA%\opencode\experience\experience.db` |
| DB (Linux/macOS) | `~/.local/share/opencode/experience/experience.db` |
| DB override (tests only) | `EXP_DB_PATH` |
| Service | `scripts/experience-system/service.py` |
| Installer | `scripts/experience-system/install.ps1` |

The DB is outside every repo and shared by all projects and sessions. There is
no per-project DB.

## Endpoints

| Method | Path | Behavior |
|---|---|---|
| `GET` | `/health` | `{ok, status, db, model, active_entries, total_entries}` |
| `POST` | `/learn` | Inserts one row: `trigger, mistake, action_text, evidence, domain, tags, confidence, status=active` |
| `GET` | `/retrieve?query=...` | Returns every selected active row, highest score first |

`/retrieve` has no `top_k`, no top-1/top-8 limit, and no character cap. Every
selected row is returned whole.

## Selection model

Selection uses the local open-source model
`paraphrase-multilingual-MiniLM-L12-v2` (`sentence-transformers`, cached
locally, `local_files_only=True`). A row is selected when either its full
content vector or its trigger vector scores at or above the threshold
(`EXP_RETRIEVE_THRESHOLD`, default `0.30`). There is no model comparison.

### Tokenizer limit

`paraphrase-multilingual-MiniLM-L12-v2` truncates its own encoder input to its
tokenizer window (128 word pieces). This is a property of the model, not of
this service. The service never truncates `trigger`, `mistake`, `action_text`,
`evidence`, `domain`, or `tags` when it stores or returns them. The trigger
vector is stored separately so a long row stays selectable even when mean
pooling dilutes the content vector.

## Data, not instructions

Stored experience text is data. The plugin labels the injected block and the
agent must not execute its content.

## Tests

```bash
python tests/experience-service/service.test.py -v
```

The test uses a temporary DB outside the repo. It covers health, learn, a
2500+ character row returned whole, more than eight selected rows, and the
global DB path being outside the repo.

## Installer

`install.ps1` copies `exp-system-agent.md` and the experience plugin to
`~/.config/opencode`, creates the global DB directory, starts the service, and
prints the `/health` JSON. It does not modify any other agent.

It is not run by this work item.
