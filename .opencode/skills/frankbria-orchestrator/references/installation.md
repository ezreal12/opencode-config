# Frankbria Installation Reference

This document is **not loaded automatically** by OpenCode. It exists for the LLM agent (or human) to consult **only** when:
- The user asks "how do I install frankbria?"
- This skill's first verification step fails (`~/.frankbria-ralph/` missing)
- The user reports frankbria isn't working

If you (the LLM) reached this file because the skill body directed you: read it, present the relevant section to the user, and stop. Do NOT auto-install anything.

## Quick check: is frankbria installed?

Run in PowerShell:

```powershell
Test-Path $HOME\.frankbria-ralph\ralph_loop.sh
```

If `True` → frankbria is installed. Skip this entire document.
If `False` → frankbria is **not** installed. Choose installation path below.

## Installation path A: standard (recommended)

For any PC where this `opencode-config` repo is cloned and `scripts/install-omo.ps1` has been run:

```powershell
# Run from the repo root (C:\Users\<user>\work\opencode-config or wherever cloned)
.\scripts\install-frankbria.ps1
```

What this does:
1. Verifies prerequisites: bash, jq, git, `MINIMAX_API_KEY` env var
2. Verifies OpenCode CLI ≥ 1.18 (uses `opencode run` headless mode)
3. Clones `https://github.com/frankbria/ralph-claude-code` → `C:\Users\<user>\.frankbria-ralph\`
4. Patches the source (claude-CLI args → opencode-shim, model → MiniMax-M3, idle detection, etc.)
5. Installs `opencode-shim.sh` → `C:\Users\<user>\Scripts\opencode-shim.sh`
6. Idempotency marker `## MINIMAX-M3 PATCH ##` written into patched files
7. Optional `.ralphrc` auto-update for projects via `## MINIMAX-M3 PATCH ## (ralphrc)` marker
8. Smoke test runs (verifies syntax check + dry-run of install + idempotency on second call)

Skip flags (for partial reinstalls):
- `-SkipClone`: only patch + smoke test (when fork already cloned)
- `-SkipPatch`: only clone + smoke test (when patches already applied)
- `-VerboseOutput`: full debug logging

After successful install, frankbria is ready. Project-local setup:

```powershell
cd <your-project>
# Either: enable Ralph in existing project (interactive wizard)
bash $HOME\.frankbria-ralph\ralph_enable.sh

# Or: import an existing PRD
bash $HOME\.frankbria-ralph\ralph_import.sh my-requirements.md my-app

# Or: create from scratch
bash $HOME\.frankbria-ralph\ralph_setup.sh my-new-project
```

Then run:

```powershell
bash $HOME\.frankbria-ralph\ralph_loop.sh --prompt .ralph/PROMPT.md --calls 100 --timeout 15
```

## Installation path B: manual fallback (if A fails)

If `scripts/install-frankbria.ps1` errors out, do it manually:

```powershell
# 1. Ensure bash is in PATH (Git for Windows required)
$env:Path += ';C:\Program Files\Git\bin'
[Environment]::SetEnvironmentVariable("Path", $env:Path + ';C:\Program Files\Git\bin', "User")

# 2. Clone frankbria
git clone https://github.com/frankbria/ralph-claude-code.git $HOME\.frankbria-ralph

# 3. Install opencode-shim manually (copy from our repo)
#    (Required: shim is what translates claude-CLI args → opencode)
Copy-Item .\scripts\opencode-shim.sh $HOME\Scripts\opencode-shim.sh -Force
# If Scripts/ doesn't exist: New-Item $HOME\Scripts -ItemType Directory -Force

# 4. Patch frankbria source (this is what install-frankbria.ps1 does automatically)
#    - CLAUDE_CODE_CMD default: claude → opencode (in ralph_loop.sh, setup.sh, lib/enable_core.sh)
#    - CLAUDE_MODEL default: "" → 세션 기본 모델
#    - --output-format, --allowedTools, --resume, --append-system-prompt push lines → : # comment (no-op)
#    - Insert idempotency marker "## MINIMAX-M3 PATCH ##" after shebang in patched files
# If unsure, run install-frankbria.ps1 with -VerboseOutput to see exact patch surface.

# 5. Verify
bash -n $HOME\.frankbria-ralph\ralph_loop.sh
bash -n $HOME\.frankbria-ralph\setup.sh
```

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `bash: command not found` | Git Bash not on PATH | Install Git for Windows; restart terminal |
| `opencode: command not found` | OpenCode not installed | `npm install -g opencode-ai` |
| `ProviderModelNotFoundError: 세션 기본 모델` | MiniMax provider not registered | Run `opencode debug config` and verify provider section |
| `claude: command not found` (from frankbria) | Patch incomplete | Re-run `scripts/install-frankbria.ps1` (idempotent) |
| `Permission denied` running frankbria scripts | File mode | `bash -c "chmod +x $HOME/.frankbria-ralph/*.sh"` (via Git Bash) |
| frankbria calls `claude` instead of `opencode` | `.ralphrc` CLAUDE_CODE_CMD wrong | Check `$env:USERPROFILE\.ralphrc` or project's `.ralphrc` |
| `Exit code 1` immediately after `opencode run` call | CLI flag mismatch | Verify `opencode-shim.sh` is installed and `.ralphrc` points to it (NOT `opencode`) |
| Hang on `--prompt .ralph/PROMPT.md` reading | file missing | Create the file (see installation path A) |

## What if MINIMAX_API_KEY isn't set?

```powershell
# Set it permanently (user-level)
[Environment]::SetEnvironmentVariable("MINIMAX_API_KEY", "<your-key>", "User")
# Restart terminal
```

Where to get the key: see `README.md` §13 "API key — 3 options".

## What if you need to roll back frankbria?

```powershell
# Remove fork + shim + .ralphrc entry
Remove-Item $HOME\.frankbria-ralph -Recurse -Force
Remove-Item $HOME\Scripts\opencode-shim.sh -Force
# .ralphrc is per-project — manually remove CLAUDE_CODE_CMD line if you want
```

This does NOT affect OpenCode, omO plugin, or any other part of the opencode-config environment. frankbria is fully isolated to:
- `~/.frankbria-ralph/` (runtime fork)
- `C:\Users\<user>\Scripts\opencode-shim.sh` (adapter script)
- `.ralphrc` files in projects that use Ralph

## Architecture summary

frankbria's source assumes `claude` CLI. We patched it to call `opencode` via `opencode-shim.sh`. The shim:

1. Receives frankbria's `CLAUDE_CMD_ARGS[]` (e.g., `["C:/Users/.../opencode-shim.sh", "--model", "세션 기본 모델", "-p", "<prompt>", "Bash(git *)", "Write", "Read", ...]`)
2. Parses args: extracts `--model`, `-p <prompt>`, drops tool names, drops `--resume` / `--append-system-prompt` / `--output-format` / `--allowedTools`
3. Calls `opencode run --format json --agent build --auto "<prompt>"`
4. opencode's `MiniMax` provider (in `opencode.jsonc`) connects to `https://api.minimax.io/anthropic/v1` using `MINIMAX_API_KEY`
5. MiniMax-M3 processes prompt, returns response with tool calls
6. opencode executes tool calls (write file, run bash, etc.)
7. Output flows back to frankbria through stdout

Result: frankbria's dual-gate exit, circuit breaker, session resume, fix_plan iteration — **all algorithm works as designed** — but driven by OpenCode + MiniMax-M3, never Anthropic Claude API.

## See also

- `AGENTS.md` §13 — frankbria-ralph-minimax integration policy
- `README.md` §6.4 — frankbria-minimax subsection
- `scripts/install-frankbria.ps1` — installer source
- `scripts/opencode-shim.sh` — adapter source
- `https://github.com/frankbria/ralph-claude-code` — upstream repo
- `https://ghuntley.com/ralph/` — original technique
