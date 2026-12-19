---
name: markmap
description: Use when the user asks for a mindmap or markmap, or says 마인드맵. Turns a Markdown outline into an interactive mind map with node details, and lists or cleans up generated files.
---

# Markmap — Mind Map Rules

The global environment registers a `markmap` MCP server. Call its tools by
native tool name; never use `skill_mcp` (that returns `MCP server "markmap"
not found` — a wrong call path, not a connection failure).

| Function | Tool name |
|---|---|
| Create a mind map | `markmap_markdown_to_mindmap` |
| List files | `markmap_list_mindmaps` |
| Read a file | `markmap_get_mindmap` |
| Clean up files | `markmap_cleanup_mindmaps` |

## Building a map

1. Pass Markdown in `markdown`; for an existing file use `inputPath`. If both
   are given, `markdown` wins and the file is ignored.
2. Keep labels short. Move explanation, evidence, numbers, and file locations
   into the node detail.
3. Write the detail as an indented quote under the node: a table, labelled
   lines, a list, or a code block. Never a bare paragraph.
4. Above 20 nodes, at least one detail is required. A map without details is
   rejected.
5. On rejection, fix the Markdown and rebuild. Do not pass `skipQualityCheck`.

## Settings and cleanup

Server settings are fixed at startup by `opencode.jsonc`
(`MARKMAP_OPEN=never`, `MARKMAP_RETURN_MODE=path`, `MARKMAP_QUALITY=enforce`).
Output folder is `mcp.markmap.environment.MARKMAP_DIR`; names start with
`markmap-`. `format` accepts `png`, `jpg`, `svg`.

`cleanup_mindmaps` defaults to `dryRun: false` — omitting it deletes for real.
Preview with `dryRun: true` first.
