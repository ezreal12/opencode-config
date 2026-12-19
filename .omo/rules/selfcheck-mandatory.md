---
description: "SelfCheckGPT sampling consistency: a plugin-side hallucination signal (n=1 degraded mode)."
alwaysApply: true
---

# SelfCheckGPT (plugin-side signal)

The plugin `~/.config/opencode/plugins/selfcheckgpt.ts` runs on `tool.execute.after` when `answer.md` changes and writes `~/.selfcheckgpt-state/last-report.json`.
Mode is **n=1 DEGRADED** (BERTScore against itself): score above 0.5 sets `hallucination_flag = true` (warn), score below 0.5 passes; the n=20 full mode needs a stochastic endpoint and is not wired yet.
This is a plugin-side consistency signal, not proof: it never replaces `evidence-gate.md`, and a passing score does not authorize a completion claim (see `verification-gate.md`).