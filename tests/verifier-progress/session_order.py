#!/usr/bin/env python3
"""session_order.py -- verifier progress ordering contract checker.

Proves that a verifier session recorded its progress (todowrite) BEFORE it
dispatched work, which is the shared verifier-progress contract.

Usage
-----
  # DB mode (default source): query the live OpenCode sqlite DB.
  python session_order.py <session_id> --track vs

  # Transcript mode: parse a JSONL/JSON-lines transcript produced by `opencode run`.
  python session_order.py --track lead --transcript <path.jsonl>
  python session_order.py <session_id> --track vs --transcript <path.jsonl>

  # Helper used by run_e2e_vs.ps1: print the newest matching session id.
  python session_order.py --find-newest --cwd <repo> --since-ms <epoch_ms> --agent Verifier-Sisyphus

Checks (all must pass; exit 0 = PASS, exit 1 = FAIL)
---------------------------------------------------
  1. a todowrite entry exists
  2. the FIRST todowrite time is before:
       vs   -> the first child session `created_at` (session.parent_id == session_id)
       lead -> the first `verifier_loop_begin_dispatch` or `task` entry
  3. at least 2 todowrite calls
  4. [C1] and [C2] items exist (plus [W...] for the lead track)

Exit 0 on PASS, 1 on FAIL, 2 on usage/source error.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_DB = Path(os.path.expanduser("~")) / ".local" / "share" / "opencode" / "opencode.db"
TRACKS = ("vs", "lead")
VS_REFERENCE_TOOLS = ("verifier_loop_begin_dispatch", "task")


def _safe_stdout() -> None:
    # cp949 consoles cannot encode every todo string; never crash the checker on that.
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def human_ms(ms: int | None) -> str:
    if ms is None:
        return "n/a"
    try:
        return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception:
        return str(ms)


def normalize_path(p: str | None) -> str:
    if not p:
        return ""
    q = str(p).replace("\\", "/").rstrip("/").lower()
    return q


def open_db(db_path: Path) -> sqlite3.Connection:
    uri = Path(db_path).resolve().as_uri() + "?mode=ro"
    return sqlite3.connect(uri, uri=True, timeout=30.0)


# ---------------------------------------------------------------------------
# Event extraction
# ---------------------------------------------------------------------------

def _todos_from_input(inp) -> list[str]:
    out: list[str] = []
    if isinstance(inp, dict):
        todos = inp.get("todos")
        if isinstance(todos, list):
            for t in todos:
                if isinstance(t, dict):
                    out.append(str(t.get("content", "")))
                elif isinstance(t, str):
                    out.append(t)
    return out


def events_from_db(conn: sqlite3.Connection, session_id: str) -> list[dict]:
    events: list[dict] = []
    cur = conn.execute(
        "select id, time_created, data from part where session_id = ? order by time_created",
        (session_id,),
    )
    for _pid, tc, data in cur:
        if not isinstance(data, str):
            continue
        if '"type":"tool"' not in data:
            continue
        try:
            d = json.loads(data)
        except Exception:
            continue
        if d.get("type") != "tool":
            continue
        state = d.get("state") or {}
        inp = state.get("input") if isinstance(state, dict) else None
        events.append(
            {
                "tool": d.get("tool"),
                "ts": tc,
                "todos": _todos_from_input(inp),
                "note": "db",
            }
        )
    return events


def _read_transcript_text(path: Path) -> str:
    raw = Path(path).read_bytes()
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        return raw.decode("utf-16")
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw.decode("utf-8-sig")
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        # PowerShell redirects may drop the BOM on UTF-16 output.
        return raw.decode("utf-16-le")


_TOOL_RE = re.compile(r'"tool"\s*:\s*"([^"]+)"')
_TS_RE = re.compile(r'"timestamp"\s*:\s*(\d+)')
_TYPE_TOOL_RE = re.compile(r'"type"\s*:\s*"tool_use"')
_TOKEN_RE = re.compile(r"\[(C\d+|W\d*)\]")


def events_from_transcript(path: Path) -> tuple[list[dict], int, set[str]]:
    """Return (events, skipped_line_count, tokens_seen_in_any_line)."""
    text = _read_transcript_text(path)
    events: list[dict] = []
    skipped = 0
    tokens: set[str] = set()
    for line in text.splitlines():
        s = line.strip()
        if not s:
            continue
        tokens.update(_TOKEN_RE.findall(s))
        try:
            e = json.loads(s)
        except Exception:
            # A read/tool output can carry unescaped characters and break strict
            # JSON. Recover the tool name + timestamp so ordering still sees it.
            skipped += 1
            if _TYPE_TOOL_RE.search(s) and _TOOL_RE.search(s):
                ts_m = _TS_RE.search(s)
                events.append(
                    {
                        "tool": _TOOL_RE.search(s).group(1),
                        "ts": int(ts_m.group(1)) if ts_m else None,
                        "todos": [],
                        "note": "regex-fallback",
                    }
                )
            continue
        part = e.get("part") or {}
        if not isinstance(part, dict) or part.get("type") != "tool":
            continue
        state = part.get("state") or {}
        inp = state.get("input") if isinstance(state, dict) else None
        events.append(
            {
                "tool": part.get("tool"),
                "ts": e.get("timestamp"),
                "todos": _todos_from_input(inp),
                "sid": e.get("sessionID"),
                "note": "jsonl",
            }
        )
    return events, skipped, tokens


def most_common_session_id(events: list[dict]) -> str | None:
    counts: dict[str, int] = {}
    for e in events:
        sid = e.get("sid")
        if sid:
            counts[sid] = counts.get(sid, 0) + 1
    if not counts:
        return None
    return max(counts.items(), key=lambda kv: kv[1])[0]


# ---------------------------------------------------------------------------
# DB lookups
# ---------------------------------------------------------------------------

def first_child_created_at(conn: sqlite3.Connection, session_id: str) -> tuple[int | None, int]:
    rows = conn.execute(
        "select id, time_created from session where parent_id = ? order by time_created asc",
        (session_id,),
    ).fetchall()
    if not rows:
        return None, 0
    return rows[0][1], len(rows)


def todo_table_rows(conn: sqlite3.Connection, session_id: str) -> list[tuple[str, str]]:
    try:
        return conn.execute(
            "select content, status from todo where session_id = ? order by position",
            (session_id,),
        ).fetchall()
    except Exception:
        return []


# ---------------------------------------------------------------------------
# find-newest helper (used by run_e2e_vs.ps1)
# ---------------------------------------------------------------------------

def cmd_find_newest(db_path: Path, cwd: str, since_ms: int, agent: str) -> int:
    conn = open_db(db_path)
    want = normalize_path(cwd)
    rows = conn.execute(
        "select id, agent, time_created, directory from session "
        "where agent = ? and time_created >= ? order by time_created desc limit 200",
        (agent, since_ms),
    ).fetchall()
    conn.close()
    for sid, _ag, _tc, directory in rows:
        if normalize_path(directory) == want:
            print(sid)
            return 0
    return 3


# ---------------------------------------------------------------------------
# Main checker
# ---------------------------------------------------------------------------

def main(argv: list[str]) -> int:
    _safe_stdout()
    ap = argparse.ArgumentParser(description="verifier progress ordering contract checker")
    ap.add_argument("session_id", nargs="?", help="main verifier session id (DB mode)")
    ap.add_argument("--track", "--mode", dest="track", choices=TRACKS, default=None)
    ap.add_argument("--transcript", default=None, help="JSONL transcript path (overrides DB event source)")
    ap.add_argument("--db", default=os.environ.get("OPENCODE_DB", str(DEFAULT_DB)))
    ap.add_argument("--conditions", type=int, default=0, help="expected condition count (>=2)")
    ap.add_argument("--find-newest", dest="find_newest", action="store_true")
    ap.add_argument("--cwd", default=None)
    ap.add_argument("--since-ms", dest="since_ms", type=int, default=0)
    ap.add_argument("--agent", default="Verifier-Sisyphus")
    args = ap.parse_args(argv)

    db_path = Path(args.db)

    if args.find_newest:
        if not args.cwd:
            print("ERROR: --find-newest requires --cwd", file=sys.stderr)
            return 2
        try:
            return cmd_find_newest(db_path, args.cwd, args.since_ms, args.agent)
        except Exception as exc:  # noqa: BLE001
            print(f"ERROR: db lookup failed: {exc}", file=sys.stderr)
            return 2

    track = args.track or ("vs" if (args.session_id and not args.transcript) else "lead")
    n_conditions = max(2, args.conditions or 0)

    conn = None
    skipped = 0
    tokens_from_raw: set[str] = set()
    transcript_path = None

    try:
        if args.transcript:
            transcript_path = Path(args.transcript)
            if not transcript_path.exists():
                print(f"ERROR: transcript not found: {transcript_path}", file=sys.stderr)
                return 2
            events, skipped, tokens_from_raw = events_from_transcript(transcript_path)
            source = f"transcript:{transcript_path}"
            sid = args.session_id or most_common_session_id(events)
        else:
            sid = args.session_id
            if not sid:
                print("ERROR: session_id is required for DB mode (or pass --transcript)", file=sys.stderr)
                return 2
            conn = open_db(db_path)
            events = events_from_db(conn, sid)
            source = f"db:{db_path}"
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: could not load events: {exc}", file=sys.stderr)
        return 2

    # Child sessions are only knowable from the DB. Open it for vs ordering even
    # in transcript mode; failure is reported as an unverifiable check, not a crash.
    child_conn = conn
    if track == "vs" and child_conn is None:
        try:
            child_conn = open_db(db_path)
        except Exception:
            child_conn = None

    todowrites = sorted(
        [e for e in events if e.get("tool") == "todowrite" and e.get("ts") is not None],
        key=lambda e: e["ts"],
    )
    tw_count = len(todowrites)
    first_tw = todowrites[0]["ts"] if todowrites else None

    # Collect all todo text for item checks: parsed inputs + raw tokens + DB todo table.
    pieces: list[str] = []
    for e in todowrites:
        pieces.extend(str(t) for t in (e.get("todos") or []))
    for tok in tokens_from_raw:
        pieces.append(f"[{tok}]")
    if conn is not None and sid:
        for content, _status in todo_table_rows(conn, sid):
            pieces.append(str(content))
    combined = "\n".join(pieces)

    def has_item(tag: str) -> bool:
        return re.search(r"\[" + re.escape(tag) + r"\]", combined) is not None

    # Reference event for ordering.
    child_count = 0
    ref_ts = None
    ref_name = ""
    if track == "vs":
        child_count = 0
        if child_conn is not None and sid:
            ref_ts, child_count = first_child_created_at(child_conn, sid)
        ref_name = "first child session created_at"
        ref_ok = ref_ts is not None and child_count > 0
    else:
        dispatch_ts = [
            e["ts"]
            for e in events
            if e.get("tool") in VS_REFERENCE_TOOLS and e.get("ts") is not None
        ]
        ref_ts = min(dispatch_ts) if dispatch_ts else None
        ref_name = "first verifier_loop_begin_dispatch/task"
        ref_ok = ref_ts is not None

    ordering_ok = bool(
        first_tw is not None and ref_ts is not None and first_tw < ref_ts
    )

    required_conditions = [f"C{i}" for i in range(1, n_conditions + 1)]
    missing_conditions = [c for c in required_conditions if not has_item(c)]
    c_ok = not missing_conditions
    w_required = track == "lead"
    has_w = re.search(r"\[W\d*\]", combined) is not None
    w_ok = (not w_required) or has_w

    checks: list[tuple[str, bool]] = [
        ("a todowrite entry exists", tw_count >= 1),
        ("first todowrite before " + ref_name, ordering_ok and ref_ok),
        ("at least 2 todowrite calls", tw_count >= 2),
        ("[" + "]/[".join(required_conditions) + "] items present", c_ok),
    ]
    if w_required:
        checks.append(("[W...] item present (lead)", w_ok))

    # ---- evidence ----
    print("== session_order check ==")
    print(f"source        : {source}")
    print(f"session_id    : {sid}")
    print(f"track         : {track}")
    if skipped:
        print(f"parse         : {skipped} unparseable line(s) skipped (regex fallback used)")
    print(f"todowrite     : {tw_count} call(s)")
    for idx, e in enumerate(todowrites, 1):
        print(
            f"  tw#{idx}       : {e['ts']} ({human_ms(e['ts'])}) "
            f"items={len(e.get('todos') or [])} [{e.get('note')}]"
        )
    if track == "vs":
        print(f"children      : {child_count} child session(s)")
        print(f"reference     : {ref_ts} ({human_ms(ref_ts)}) {ref_name}")
    else:
        print(f"reference     : {ref_ts} ({human_ms(ref_ts)}) {ref_name}")
        dispatch = [
            (e["ts"], e["tool"])
            for e in events
            if e.get("tool") in VS_REFERENCE_TOOLS and e.get("ts") is not None
        ]
        dispatch.sort()
        for ts, tool in dispatch[:4]:
            print(f"  dispatch    : {ts} ({human_ms(ts)}) {tool}")
    if first_tw is not None and ref_ts is not None:
        print(f"ordering      : {first_tw} < {ref_ts} -> {'OK' if first_tw < ref_ts else 'VIOLATED'} ({first_tw - ref_ts:+d} ms)")
    else:
        print("ordering      : cannot compare (missing todowrite or reference)")

    present = [c for c in required_conditions if has_item(c)]
    absent = [c for c in required_conditions if not has_item(c)]
    print(f"items         : present={present or 'none'} missing={absent or 'none'} [W]={'yes' if has_w else 'no'}")

    print("checks:")
    failed: list[str] = []
    for name, ok in checks:
        print(f"  - {name:<45}: {'PASS' if ok else 'FAIL'}")
        if not ok:
            failed.append(name)

    overall = not failed
    print(f"RESULT: {'PASS' if overall else 'FAIL'}")
    if failed:
        print("failed: " + "; ".join(failed))
        if track == "vs" and not ref_ok:
            print("  note: no child session found for this id, or the DB is unavailable")
        if track == "lead" and not ref_ok:
            print("  note: no verifier_loop_begin_dispatch/task entry in the event source")

    if conn is not None:
        conn.close()
    if child_conn is not None and child_conn is not conn:
        child_conn.close()

    return 0 if overall else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
