---
description: "MnM (make-no-mistakes) enforcement: the omO bridge spawns mnm hooks, the Stop/PreToolUse hook gate blocks unsupported work, and the OS git-hook gates commits. Escape hatch: MNM_OVERRIDE."
alwaysApply: true
---

# MnM (make-no-mistakes) enforcement, MANDATORY

Four enforcement points. The names follow the AGENTS.md section 14 convention (omO bridge, mnm source, OS git-hook, hook gate), with no numbered layer labels.

| Point | Mechanism | What it does |
|---|---|---|
| omO bridge (claude_code.hooks) | omO 5.1.10 reads `~/.claude/settings.json` and spawns the original mnm scripts at OpenCode lifecycle events: tool.execute.before -> PreToolUse, tool.execute.after -> PostToolUse, chat.message -> UserPromptSubmit, session.idle -> Stop | Fires mnm at the right moment |
| hook gate (Stop/PreToolUse) | `pretooluse-protect.sh` on every Write/Edit/Read/Bash; `stop-loop.sh` at turn end | exit 2 = block, exit 0 = allow |
| mnm source (~/.make-no-mistakes) | upstream v0.13.0, preserved 100 percent | The hook scripts themselves |
| OS git-hook (.githooks/pre-commit) | verifies the `.mnm/verdict.log` hash chain at commit time | Commit refused unless the verdict is DONE and the chain is intact |

Self-gating: with no `~/.mnm/lock`, the mnm source is a silent pass-through because no mnm session was started. Non-blocking is the intended default.

When an mnm session is active:
- PreToolUse fires on every tool call (Write/Edit/Read/Bash)
- Stop fires at every turn end (verdict gate)
- exit 2 = block, exit 0 = allow

Override: `MNM_OVERRIDE=reason git commit ...` forces a commit through and records an audit entry. The omO bridge stage has no override.

Failure caught: "validated" with no transcript, no frozen definition of done, no rubric check.