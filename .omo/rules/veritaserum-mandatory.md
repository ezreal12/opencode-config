---
description: "veritaserum cross-vendor audit: at session.idle an async judge audits the final claim set. Hard prohibition on declaring done without transcript evidence."
alwaysApply: true
---

# veritaserum cross-vendor audit, MANDATORY

Plugin: `~/.config/opencode/plugins/veritaserum-stop.ts`. At every `session.idle` (turn end) the cross-vendor judge audits your final claim set automatically.

**HARD PROHIBITION (zero-tolerance):** you may not declare a task "done", "complete", "implemented", "fixed", "passing", or "verified" unless the evidence backing the claim is in this session's own transcript.

What counts as verification:
- concrete tool output from this turn (test results, file contents, command output)
- a citation to an earlier tool result in this session
- not memory, not training data, not inference

What the plugin does:
- cross-family async auditor at `session.idle`
- writes `~/.cache/veritaserum/verdict-<sessionID>.json` after each turn
- hard-blocks unsupported or contradicted claims (Claude Code / Goose / Codex)
- soft-blocks on opencode (detect-and-relaunch)

Failure caught: the DGDP case, a "검증 완료" claim with 19 unfixed errors and no transcript evidence.

Companion rules: `verification-gate.md` (Step 0 evidence gate, then CoVe, then harsh-critic) and `mnm-mandatory.md` (the hook gate (Stop/PreToolUse) plus the OS git-hook (.githooks/pre-commit)).