---
name: cross-project-session-insight
description: Use this skill when the user wants to see what they recently worked on across all their OpenCode projects on the PC, with per-session summaries ("이 PC에서 최근에 어떤 프로젝트에서 무슨 작업을 했는지 / 각 세션의 요약"). Triggers on requests like "모든 세션 한눈에", "내 모든 opencode 세션", "최근 30일 작업 요약", "이 PC에서 한 OpenCode 세션 다 보여줘", "각 세션에서 무슨 일 했는지 요약해줘", "cross-project session view with summaries", "session insight HTML", "내 모든 프로젝트의 OpenCode 세션 요약", "what did I work on recently across all my OpenCode projects". Do NOT use for editing a single session, debugging one specific project, or short single-session queries.
license: MIT
compatibility: opencode claude-code codex
allowed-tools: Read Bash Write
---

# Cross-Project Session Insight (v3)

Build a single self-contained HTML report that aggregates every OpenCode session on this PC, with **per-project recent activity** and **per-session LLM-generated summaries** (1줄 요약). UI is intentionally minimal: no statistics, no heatmaps, no cost charts, no dashboard views, no right-rail widgets. Just: which project, which session, what was it about.

> **v3 (2026-10-03)**: User feedback stated v2's statistical visualizations (KPI bar / heatmap / dashboard view / cost widgets) were unwanted. v3 is summary-only and project-recent-activity focused. v2 dropped.

## When to use me

- "내 모든 OpenCode 세션 한눈에 보고싶다"
- "최근 30일 동안 어떤 프로젝트에서 무슨 작업을 했는지 요약"
- "각 세션에서 무슨 일 했는지 한 줄 요약으로"
- "all my opencode sessions / cross-project session summary view"
- "session history with per-session summaries"

## When NOT to use me

- Single session only (use `opencode run --session <id>` or `/session`)
- Resume a session (use `opencode session list` → `opencode run --session <id>`)
- Modify the DB (read-only skill)
- Statistical / cost analysis (this skill is summary-only, not metrics)
- Heatmap / timeline view (intentionally removed per user feedback 2026-10-03)

## Output

- A single self-contained HTML file at `<skill-dir>/.out/session-insight.html` (override: `$CROSS_PROJECT_INSIGHT_OUTPUT_PATH`)
- Default scope: **all sessions, with default UI focused on the most recent 30 days**
- The HTML is read-only (no CDN, no external deps); pure inline CSS/JS, stdlib-only Python build script
- Build script prints `OUTPUT_PATH:<absolute path>` as its last stdout line — parent agent extracts this and surfaces it to the user

## How I work — 3-phase pipeline with mandatory parallel summarization

> **CRITICAL: Phase 2 (LLM summarization) is MANDATORY PARALLEL.**
> This phase fans out to multiple subagents. Do NOT collapse it into a single sequential call. The 1,155-session user reported 5+ minute wall time on a single sequential LLM call; parallel fan-out cuts this to ~1 minute.

### Phase 1: Extract user prompts from SQLite (fast, no LLM)

```bash
python "$SKILL_DIR/scripts/extract_user_prompts.py" \
    --db "$OPENCODE_DB_PATH" \
    --out "$SKILL_DIR/.out/user-prompts.jsonl"
```

Output: one JSONL line per session, e.g. `{"session_id": "...", "project_label": "work/opencode-config", "date": "2026-10-03T10:30:00", "user_prompts": ["first prompt text", "...", "..."]}`.

Implementation: SQLite read-only → join `session` + `message` + `part` → extract `text` parts with `role="user"` per session → truncate to first 1,500 chars total (long sessions are summarized to top prompts only).

### Phase 2: Split into chunks AND fan out to subagents in parallel (LLM, MANDATORY PARALLEL)

> **Hard rule: Do NOT sequentially summarize. Do NOT do this in the parent agent. Fan out to 5-8 subagents simultaneously.**

```bash
# 2a. Split JSONL into N chunks (default 8, range 5-8 based on total session count)
python "$SKILL_DIR/scripts/split_chunks.py" \
    --in "$SKILL_DIR/.out/user-prompts.jsonl" \
    --out-dir "$SKILL_DIR/.out/chunks/" \
    --chunks 8
```

Then dispatch 5-8 subagents **in parallel** with `task()` calls — all in one turn if possible:

```typescript
// For each chunk file, fire a subagent in parallel:
// load_skills: [] — the LLM just needs to read the chunk and write summaries
// subagent_type: "general"
// run_in_background: true
// All 5-8 task() calls in a single message → true parallel fan-out
```

Each subagent prompt template (use this verbatim, replace `<CHUNK_FILE>` and `<CHUNK_INDEX>`):

```
You are a subagent for the cross-project-session-insight skill. Your job: read one chunk of pre-extracted session user prompts and produce a 1-line Korean summary for each session.

INPUT FILE: <CHUNK_FILE>
This is JSONL. Each line is:
{"session_id": "...", "project_label": "...", "date": "YYYY-MM-DDTHH:MM:SS", "user_prompts": ["first user prompt", "second user prompt", ...]}

OUTPUT FILE: <OUTPUT_DIR>/chunk-<CHUNK_INDEX>.summaries.jsonl
One JSONL line per session, same order as input:
{"session_id": "...", "summary": "1줄 한국어 요약 (≤200자)"}

Rules:
- summary MUST be Korean, ≤200 chars, action-oriented ("JWT 인증 구현", "OpenChamber submodule 추가", "migrate to omO v5")
- summary MUST focus on the FIRST user prompt (the user's stated intent); later prompts are context only
- Do NOT include project label, date, or session_id in summary (they're in the metadata)
- Do NOT include tool names / function names / technical jargon — just the user's task in plain Korean
- If user prompts are empty or vague, use "<no clear task>" as summary
- Write the output file with `write` tool, one JSON object per line, no other text

Speed: 30-50 sessions per subagent. If a chunk is larger than 50 sessions, split it.
```

After ALL 5-8 subagents complete, merge:

```bash
cat "$SKILL_DIR/.out/chunks/"*.summaries.jsonl > "$SKILL_DIR/.out/summaries.jsonl"
```

### Phase 3: Merge summaries + build HTML (fast, no LLM)

```bash
python "$SKILL_DIR/scripts/build_insight.py" \
    --prompts "$SKILL_DIR/.out/user-prompts.jsonl" \
    --summaries "$SKILL_DIR/.out/summaries.jsonl" \
    --out "$SKILL_DIR/.out/session-insight.html"
```

Output: single HTML. UI:

- **Top bar** (minimal, no KPI numbers): title "Cross-Project Session Insight" + build timestamp + total session count + "최근 30일 / 전체" toggle
- **Left sidebar (240px)**: project list grouped 3-tier (projects / sandbox / oneoff) — same as v2. Each item: project label, session count, last activity date
- **Main column (1fr)**: per-project card
  - Project label + total session count + last activity date
  - **Last 30 days sessions** (default expanded), or "Show all sessions" toggle
  - For each session: date, 1-line summary (the LLM-generated one), **click to expand** for full chat transcript (all user prompts + assistant text parts)
  - Default-visible: **last 10 sessions per project** (newest first). Click "Show more" → expand
- **No right rail, no heatmap, no dashboard view, no cost widgets**

After build, echo `OUTPUT_PATH:<abs path>` to stdout.

## Returning the path to the user

The parent agent that invoked this skill:

1. Reads build script stdout, extracts the `OUTPUT_PATH:` line
2. Surfaces the absolute path to the user
3. Optionally verifies that the output exists and is larger than 100KB: bash `test -f <output> && [ "$(stat -c%s <output>)" -gt 102400 ]`; PowerShell `Test-Path <output>` and `(Get-Item <output>).Length -gt 102400`

Typical reply:

> 세션 인사이트 HTML 생성 완료. 1,155 세션 / 41 프로젝트 분석.
>
> 📄 **파일 경로**: `<skill-dir>\.out\session-insight.html` (예: `~/.config/opencode/skills/cross-project-session-insight/.out/session-insight.html`)
>
> 브라우저에서 열어서 확인하세요. 좌측 사이드바에서 프로젝트 이동, 각 세션을 클릭하면 LLM 요약 + 전체 채팅 내역이 펼쳐집니다.

## Implementation notes for the model that updates this skill

- **stdlib only** — no `pip install` of outlines / instructor / pydantic / jinja2. The skill is reproducible.
- **Phase 2 is mandatory parallel.** The skill fails its purpose if a parent agent does this sequentially. The 5-8 subagent fan-out is not optional. If the parent agent's environment does not support parallel subagents (rare), the skill should fall back to a single subagent that processes the chunked files one-by-one with explicit "this is a sequential fallback" log message, NOT silently sequential LLM calls.
- **DB schema** (OpenCode v1.18, verified by querying user's own DB): `session(id, project_id, workspace_id, parent_id, slug, directory, path, title, version, share_url, summary_additions, summary_deletions, summary_files, summary_diffs, metadata, cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, revert, permission, agent, model, time_created, time_updated, time_compacting, time_archived)`, `message(id, session_id, time_created, time_updated, data)`, `part(id, message_id, session_id, time_created, time_updated, data)`. The `data` columns are JSON strings — parse and inspect `role`, `type`, `text`.
- **`summary_additions/deletions/files` are 0 in OpenCode v1.18** — not populated. Skill must derive summaries from `part.type=text` + `message.role=user`, NOT from these columns.

## Anti-patterns (BLOCKING)

- **Do NOT skip Phase 2 parallel fan-out and summarize sequentially in the parent agent.** This adds 5+ minutes wall time for 1,000+ sessions. The user explicitly noted 2026-10-03 "summary 추출은 LLM이 직접, 반드시 병렬" — failure to parallelize is a direct violation of the user's stated requirement.
- **Do NOT add statistical visualizations (KPI bar, heatmap, cost chart, dashboard view) back to the UI.** User explicitly removed these 2026-10-03 ("상단의 막대그래프같은 통계정보는 필요없습니다"). Adding them again is a direct violation.
- **Do NOT write the HTML to the project root or anywhere outside the skill's `.out/` directory.**
- **Do NOT use `claude` CLI directly or any `anthropic/claude-*` model.** Phase 2 subagents run on the project's `세션 기본 모델` (inherits from `~/.config/opencode/opencode.jsonc`).
- **Do NOT modify the OpenCode DB.** Read-only skill.
- **Do NOT silently fall back to empty HTML when DB is missing.** Exit non-zero with `ERROR: opencode.db not found at <path>. Set OPENCODE_DB_PATH env var or install OpenCode.`

## File layout (after build)

```
.opencode/skills/cross-project-session-insight/
├── SKILL.md                       ← this file
├── scripts/
│   ├── extract_user_prompts.py    ← Phase 1 (sqlite → JSONL)
│   ├── split_chunks.py            ← Phase 2 prep (JSONL → N chunks)
│   └── build_insight.py           ← Phase 3 (JSONL + summaries → HTML)
└── .out/
    ├── user-prompts.jsonl         ← Phase 1 output
    ├── chunks/                    ← Phase 2 chunks
    │   ├── chunk-0.jsonl
    │   ├── chunk-1.jsonl
    │   └── ...
    ├── chunks/*.summaries.jsonl   ← Phase 2 subagent outputs
    ├── summaries.jsonl            ← Phase 2 merged output
    └── session-insight.html       ← Phase 3 final HTML
```
