#!/usr/bin/env python
"""
Phase 1: Extract user prompts from OpenCode SQLite DB.

Reads the user-level `opencode.db` (which contains ALL sessions across all
projects on the PC), extracts the first N user prompts per session, and
writes a JSONL file for downstream Phase 2 LLM summarization.

std-lib only (sqlite3, json, argparse, pathlib, datetime, sys).

Usage:
    python extract_user_prompts.py
    python extract_user_prompts.py --db /path/to/opencode.db --out /path/to/out.jsonl
    python extract_user_prompts.py --max-prompts 5 --max-chars 1500
"""

import argparse
import json
import os
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path


def project_label(directory: str) -> str:
    """Project label = last 2 path components, e.g. 'work/opencode-config'."""
    if not directory:
        return "(unknown)"
    d = directory.replace("\\", "/").rstrip("/")
    parts = [p for p in d.split("/") if p]
    # Strip Windows drive prefix
    if parts and parts[0].endswith(":"):
        parts = parts[1:]
    if not parts:
        return "(root)"
    if len(parts) == 1:
        return parts[0]
    return "/".join(parts[-2:])


def is_sandbox(directory: str) -> bool:
    d = (directory or "").lower().replace("\\", "/")
    return any(m in d for m in ("/temp/", "/tmp/", "scratchpad", "agent-trace", "auto-generated"))


def sandbox_label(directory: str) -> str:
    d = directory.replace("\\", "/").rstrip("/")
    leaf = d.split("/")[-1] if "/" in d else d
    return f"Sandbox {leaf[:30]}"


def group_and_label(directory: str) -> tuple[str, str]:
    """Return (group, project_label) for a directory. Group: 'projects' / 'sandbox' / 'oneoff'."""
    d = directory.replace("\\", "/")
    if is_sandbox(d):
        return ("sandbox", sandbox_label(d))
    parts = [p for p in d.split("/") if p]
    if parts and parts[0].endswith(":"):
        depth = len(parts) - 1
    else:
        depth = len(parts)
    if depth <= 2:
        return ("oneoff", "/".join(parts) or "(root)")
    # Real project
    leaf = parts[-1]
    parent = parts[-2] if len(parts) >= 2 else ""
    return ("projects", f"{parent}/{leaf}" if parent else leaf)


def iso_date(epoch_ms: int | None) -> str | None:
    if not epoch_ms:
        return None
    try:
        return datetime.fromtimestamp(epoch_ms / 1000, tz=timezone.utc).isoformat()
    except (ValueError, OSError, TypeError):
        return None


def main():
    parser = argparse.ArgumentParser(description="Extract user prompts from OpenCode DB")
    default_db = os.environ.get("OPENCODE_DB_PATH", str(Path.home() / ".local" / "share" / "opencode" / "opencode.db"))
    parser.add_argument("--db", default=default_db, help=f"Path to opencode.db (default: {default_db})")
    parser.add_argument("--out", required=True, help="Output JSONL file path")
    parser.add_argument("--max-prompts", type=int, default=5, help="Max user prompts to extract per session (default 5)")
    parser.add_argument("--max-chars", type=int, default=1500, help="Max total chars of user prompts per session (default 1500)")
    parser.add_argument("--min-date", default=None, help="Filter: only sessions with time_created >= this ISO date (default: all)")
    args = parser.parse_args()

    db_path = Path(args.db)
    if not db_path.exists():
        print(f"ERROR: opencode.db not found at {db_path}. Set OPENCODE_DB_PATH env var or install OpenCode.", file=sys.stderr)
        sys.exit(1)

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    print(f"[extract] opening db: {db_path}", file=sys.stderr)
    # Read-only URI mode if available
    uri = f"file:{db_path}?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True)
    except sqlite3.OperationalError:
        conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row

    # 1. Query sessions
    session_query = """
        SELECT id, directory, title, agent, model,
               time_created, time_updated, time_archived,
               cost, tokens_input, tokens_output
        FROM session
        WHERE time_created IS NOT NULL
    """
    params = []
    if args.min_date:
        try:
            min_epoch = int(datetime.fromisoformat(args.min_date).timestamp() * 1000)
            session_query += " AND time_created >= ?"
            params.append(min_epoch)
        except ValueError:
            print(f"ERROR: --min-date must be ISO format (e.g. 2026-09-01)", file=sys.stderr)
            sys.exit(1)
    session_query += " ORDER BY time_created DESC"

    cur = conn.execute(session_query, params)
    sessions = cur.fetchall()
    print(f"[extract] {len(sessions)} sessions loaded", file=sys.stderr)

    # 2. For each session, query user text parts (limited)
    written = 0
    with open(out_path, "w", encoding="utf-8") as f:
        for s in sessions:
            sid = s["id"]
            directory = s["directory"] or ""
            group, label = group_and_label(directory)
            # User prompts from message.data (role=user) -> part.data (type=text)
            msg_cur = conn.execute(
                """
                SELECT m.id AS message_id, p.data AS part_data
                FROM message m
                JOIN part p ON p.message_id = m.id
                WHERE m.session_id = ?
                  AND json_extract(m.data, '$.role') = 'user'
                  AND json_extract(p.data, '$.type') = 'text'
                ORDER BY m.time_created ASC, p.time_created ASC
                LIMIT ?
                """,
                (sid, args.max_prompts * 2),
            )
            prompts = []
            total_chars = 0
            for row in msg_cur:
                try:
                    pd = json.loads(row["part_data"] or "{}")
                except (json.JSONDecodeError, TypeError):
                    continue
                text = (pd.get("text") or "").strip()
                if not text:
                    continue
                # Truncate each individual prompt to 600 chars to keep chunks small
                if len(text) > 600:
                    text = text[:597] + "..."
                if total_chars + len(text) > args.max_chars:
                    break
                prompts.append(text)
                total_chars += len(text)
                if len(prompts) >= args.max_prompts:
                    break

            # If session has no user prompts, still emit a row (LLM will mark as <no clear task>)
            iso_created = iso_date(s["time_created"])
            rec = {
                "session_id": sid,
                "project_group": group,
                "project_label": label,
                "directory": directory,
                "title": s["title"] or "",
                "agent": s["agent"] or "",
                "model": s["model"] or "",
                "date": iso_created,
                "tokens_in": s["tokens_input"] or 0,
                "tokens_out": s["tokens_output"] or 0,
                "cost": s["cost"] or 0.0,
                "user_prompts": prompts,
            }
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            written += 1

    conn.close()
    print(f"[extract] wrote {written} session records to {out_path}", file=sys.stderr)
    print(f"OUTPUT_PATH:{out_path}")


if __name__ == "__main__":
    main()
