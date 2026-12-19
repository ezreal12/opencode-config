#!/usr/bin/env python
"""
Phase 3: Merge user-prompts + LLM-generated summaries + LLM-generated insights
        -> single self-contained HTML.

v3.2 (2026-10-03): Five changes from v3.1 (per direct user feedback):
  - Drop 1: remove "최근 활동 (most recent 7 sessions)" recent-strip block + CSS + JS
  - Drop 2: remove "최근 30일" scope filter; rename button "전체"
  - Drop 3: remove project-grouping in main view; flat sort by date DESC
            (sidebar still groups for navigation)
  - Add 1: new "인사이트" button next to "전체"; toggles setView('insights')
  - Add 2: each card shows insight block at top (when available, in insights view)
            where each insight is an LLM-generated 2-4 sentence Korean analysis
            of the project's recent 14-day sessions answering
            "what was the user's goal? how far did it progress?"

UI is intentionally minimal: no statistics, no heatmap, no cost widgets.
"""

import argparse
import hashlib
import html as h
import json
import sys
from datetime import datetime, timezone
from pathlib import Path


CSS = """
:root{--bg:#0f1115;--card:#181b22;--card-hover:#1f232c;--border:#2a2f3a;--text:#d4d4d4;--text-dim:#8b8f99;--accent:#7aa2f7;--accent-2:#bb9af7;--user:#1e3a5f;--assistant:#2d2a3f;--good:#9ece6a;--warn:#e0af68;--bad:#f7768e;--code-bg:#0d0f14}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans KR","Malgun Gothic",sans-serif;font-size:14px;line-height:1.55}
.topbar{position:sticky;top:0;z-index:100;background:rgba(15,17,21,.95);backdrop-filter:blur(8px);border-bottom:1px solid var(--border);padding:14px 24px;display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.topbar h1{margin:0;font-size:16px;color:var(--accent);font-weight:600}
.topbar .toggle button{background:var(--card);color:var(--text);border:1px solid var(--border);padding:4px 10px;font-size:11px;cursor:pointer;border-radius:4px;margin-left:4px}
.topbar .toggle button.active{background:var(--accent);color:#0f1115;border-color:var(--accent)}
.layout{display:grid;grid-template-columns:240px 1fr;min-height:calc(100vh - 60px)}
aside{position:sticky;top:60px;align-self:start;height:calc(100vh - 60px);overflow-y:auto;border-right:1px solid var(--border);background:#13151a;padding:14px 0}
aside .search{padding:0 14px 10px}
aside .search input{width:100%;padding:6px 10px;background:#0d0f14;color:var(--text);border:1px solid var(--border);border-radius:4px;font-size:12px}
aside ul{list-style:none;padding:0;margin:0}
aside li.group-label{padding:8px 14px 4px;font-size:10px;color:var(--text-dim);text-transform:uppercase;letter-spacing:.5px;border-top:1px solid solid var(--border);margin-top:6px}
aside li.group-label:first-child{border-top:none;margin-top:0}
aside li.project{padding:5px 14px;cursor:pointer;font-size:12px;display:flex;flex-direction:column;gap:1px}
aside li.project:hover{background:var(--card-hover)}
aside li.project .label{color:var(--text);font-weight:500}
aside li.project .count{color:var(--text-dim);font-size:10px}
main{padding:18px 24px;overflow-x:hidden}
.project-card{background:var(--card);border:1px solid var(--border);border-radius:6px;padding:16px;margin-bottom:16px}
.project-card h2{margin:0 0 4px 0;font-size:14px;color:var(--accent)}
.project-card .pmeta{color:var(--text-dim);font-size:11px;margin-bottom:10px}
.project-card .pmeta code{background:var(--code-bg);padding:1px 6px;border-radius:3px}
.project-card .insight-block{background:#0d0f14;border:1px solid var(--border);border-left:3px solid var(--accent-2);border-radius:4px;padding:10px 14px;margin:10px 0;font-size:13px;line-height:1.6;color:var(--text)}
.project-card .insight-block .insight-label{color:var(--accent-2);font-size:10px;text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px;font-weight:600}
.project-card .insight-block .insight-status{display:inline-block;font-size:10px;padding:1px 6px;border-radius:3px;margin-left:6px}
.project-card .insight-block .insight-status.in_progress{background:var(--warn);color:#0f1115}
.project-card .insight-block .insight-status.completed{background:var(--good);color:#0f1115}
.project-card .insight-block .insight-status.blocked{background:var(--bad);color:#0f1115}
.project-card.view-all .insight-block{display:none}
.session-row{border-top:1px solid var(--border);padding:8px 0;display:flex;gap:10px;align-items:baseline}
.session-row:first-of-type{border-top:none}
.project-card .insight-block+.sessions .session-row:first-of-type{border-top:none}
.session-row .sdate{color:var(--text-dim);font-size:11px;font-family:ui-monospace,Consolas,monospace;flex-shrink:0;width:140px}
.session-row .ssum{flex:1;font-size:13px;color:var(--text);cursor:pointer}
.session-row .ssum:hover{color:var(--accent)}
.session-row .ssum .arrow{color:var(--text-dim);font-size:10px;margin-left:6px}
.session-detail{display:none;background:#0d0f14;border:1px solid var(--border);border-radius:4px;padding:10px 14px;margin:6px 0 12px 150px;font-size:12px}
.session-detail.open{display:block}
.session-detail .chat-msg{padding:6px 10px;border-radius:4px;margin:4px 0;line-height:1.5}
.session-detail .chat-msg.user{background:var(--user);color:#d4d4d4}
.session-detail .chat-msg.assistant{background:var(--assistant);color:#d4d4d4}
.session-detail .chat-msg .role{color:var(--text-dim);font-size:9px;text-transform:uppercase;letter-spacing:.5px;margin-bottom:2px}
.show-more{padding:6px 14px;background:var(--card-hover);border:1px solid var(--border);border-radius:4px;color:var(--text-dim);font-size:11px;cursor:pointer;margin-top:8px}
.show-more:hover{color:var(--text)}
.no-summary{color:var(--text-dim);font-style:italic;font-size:12px}
.view-insights .project-card .insight-block{display:block}
.view-insights .project-card .sessions{display:none}
"""


JS = """
function filterSidebar(q){q=(q||'').toLowerCase();var items=document.querySelectorAll('aside li.project');items.forEach(function(li){var label=li.dataset.label||'';li.style.display=label.indexOf(q)>=0?'':'none'})}
function toggleSession(id){var el=document.getElementById(id);if(!el)return;el.classList.toggle('open')}
function showMore(card){var hidden=card.querySelectorAll('.session-row.hidden,.session-detail.hidden');hidden.forEach(function(el){el.classList.remove('hidden')});var btn=card.querySelector('.show-more');if(btn)btn.style.display='none'}
function setView(view){var root=document.body;root.classList.remove('view-all','view-insights');root.classList.add('view-'+view);document.querySelectorAll('.view-btn').forEach(function(b){b.classList.remove('active')});var active=document.querySelector('.view-btn[data-view="'+view+'"]');if(active)active.classList.add('active')}
"""


def esc(s) -> str:
    if s is None:
        return ""
    return h.escape(str(s))


def card_id_for(group: str, label: str) -> str:
    """Deterministic id used by both render_project_card and render_sidebar."""
    return "p-" + group + "-" + hashlib.md5((group + "/" + label).encode("utf-8")).hexdigest()[:10]


def load_prompts(path: Path) -> list:
    records = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return records


def load_summaries(path: Path) -> dict:
    out = {}
    if not path or not path.exists():
        return out
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
                sid = d.get("session_id")
                summary = d.get("summary", "")
                if sid:
                    out[sid] = summary
            except json.JSONDecodeError:
                continue
    return out


def load_insights(path: Path) -> dict:
    """Returns {(project_group, project_label): {insight, status, confidence}}"""
    out = {}
    if not path or not path.exists():
        return out
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                d = json.loads(line)
                key = (d.get("project_group", "?"), d.get("project_label", "?"))
                if key[0] != "?" and key[1] != "?":
                    out[key] = {
                        "insight": d.get("insight", ""),
                        "status": d.get("status", "in_progress"),
                        "confidence": d.get("confidence", "medium"),
                    }
            except json.JSONDecodeError:
                continue
    return out


def group_records(records):
    """For sidebar navigation: 3-tier grouping (projects / sandbox / oneoff)."""
    groups = {}
    for r in records:
        key = (r.get("project_group", "projects"), r.get("project_label", "(unknown)"))
        groups.setdefault(key, []).append(r)
    for k in groups:
        groups[k].sort(key=lambda r: r.get("date") or "", reverse=True)
    order = ["projects", "sandbox", "oneoff"]
    ordered = {}
    for g in order:
        for (grp, lbl), recs in groups.items():
            if grp == g:
                ordered[(grp, lbl)] = recs
    return ordered


def render_project_card(group, label, records, summaries, insight=None):
    if not records:
        return ""
    first = records[0]
    last_date = first.get("date") or ""
    last_dt = ""
    if last_date:
        try:
            dt = datetime.fromisoformat(last_date.replace("Z", "+00:00"))
            last_dt = dt.strftime("%Y-%m-%d %H:%M UTC")
        except ValueError:
            last_dt = last_date[:16]
    n_total = len(records)
    directory = first.get("directory") or ""
    default_n = 10
    shown = records[:default_n]
    hidden = records[default_n:]
    rows = [render_session_row(r, summaries, False) for r in shown]
    hidden_rows = [render_session_row(r, summaries, True) for r in hidden]
    show_more_html = ""
    if hidden:
        show_more_html = '<button class="show-more" onclick="showMore(this.closest(\'.project-card\'))">Show more (' + str(len(hidden)) + ' more sessions)</button>'
    card_id = card_id_for(group, label)

    insight_html = ""
    if insight and insight.get("insight"):
        status = h.escape(insight.get("status", "in_progress"))
        confidence = h.escape(insight.get("confidence", "medium"))
        insight_text = h.escape(insight["insight"]).replace("\n", "<br>")
        insight_html = (
            f'<div class="insight-block">'
            f'<div class="insight-label">인사이트 <span class="insight-status {status}">{status} · confidence {confidence}</span></div>'
            f'{insight_text}'
            f'</div>'
        )

    return (
        f'<div class="project-card" id="{card_id}">'
        f'<h2>{esc(label)}</h2>'
        f'<div class="pmeta">'
        f'<code>{esc(directory)}</code><br>'
        f'{n_total} sessions · last activity {esc(last_dt)}'
        f'</div>'
        f'{insight_html}'
        f'<div class="sessions">' + "".join(rows) + "".join(hidden_rows) + '</div>'
        f'{show_more_html}'
        f'</div>'
    )


def render_session_row(r, summaries, hidden=False):
    sid = r.get("session_id", "")
    date = r.get("date") or ""
    date_short = ""
    if date:
        try:
            dt = datetime.fromisoformat(date.replace("Z", "+00:00"))
            date_short = dt.strftime("%Y-%m-%d %H:%M")
        except ValueError:
            date_short = date[:16]
    summary = summaries.get(sid) or ""
    if not summary or summary.strip() == "<no clear task>":
        title = (r.get("title") or "").strip()
        if title and title.lower() not in ("new session", "untitled", ""):
            summary = title
        else:
            up = r.get("user_prompts") or []
            if up and up[0]:
                txt = up[0].strip()
                summary = (txt[:120] + "...") if len(txt) > 120 else txt
            else:
                summary = "(요약 없음)"
    detail_id = "sd-" + sid[:12]
    detail_html = render_session_detail(r)
    cls = "session-row" + (" hidden" if hidden else "")
    detail_cls = "session-detail" + (" hidden" if hidden else "")
    return (
        f'<div class="{cls}">'
        f'<div class="sdate">{esc(date_short)}</div>'
        f'<div class="ssum" onclick="toggleSession(\'{detail_id}\')">{esc(summary)}<span class="arrow">▸</span></div>'
        f'</div>'
        f'<div id="{detail_id}" class="{detail_cls}">{detail_html}</div>'
    )


def render_session_detail(r):
    parts = []
    for p in r.get("user_prompts", []):
        parts.append(
            f'<div class="chat-msg user"><div class="role">user</div>{esc(p).replace(chr(10), "<br>")}</div>'
        )
    if not parts:
        parts.append('<div class="no-summary">(이 세션은 user prompt가 없습니다)</div>')
    return "".join(parts)


def render_sidebar(ordered_groups):
    items = []
    group_counts = {g: sum(1 for (gg, _) in ordered_groups if gg == g) for g in ["projects", "sandbox", "oneoff"]}
    items.append('<li class="group-label">projects (' + str(group_counts["projects"]) + ')</li>')
    for (group, label), recs in ordered_groups.items():
        if group != "projects":
            continue
        items.append(_sidebar_item(group, label, recs))
    items.append('<li class="group-label">sandbox (' + str(group_counts["sandbox"]) + ')</li>')
    for (group, label), recs in ordered_groups.items():
        if group != "sandbox":
            continue
        items.append(_sidebar_item(group, label, recs))
    items.append('<li class="group-label">oneoff (' + str(group_counts["oneoff"]) + ')</li>')
    for (group, label), recs in ordered_groups.items():
        if group != "oneoff":
            continue
        items.append(_sidebar_item(group, label, recs))
    return (
        '<aside>'
        '<div class="search">'
        '<input type="search" placeholder="project / session search..." oninput="filterSidebar(this.value)"/>'
        '</div>'
        '<ul>' + "".join(items) + '</ul>'
        '</aside>'
    )


def _sidebar_item(group, label, recs):
    n = len(recs)
    first = recs[0]
    last_dt = ""
    if first.get("date"):
        try:
            dt = datetime.fromisoformat(first["date"].replace("Z", "+00:00"))
            last_dt = dt.strftime("%m-%d %H:%M")
        except ValueError:
            last_dt = first["date"][:10]
    anchor = card_id_for(group, label)
    onclick = f' onclick="document.getElementById(\'{anchor}\').scrollIntoView({{behavior:\'smooth\',block:\'start\'}})"'
    return (
        f'<li class="project" data-label="{esc(label.lower())}"{onclick}>'
        f'<span class="label">{esc(label)}</span>'
        f'<span class="count">{n} · {esc(last_dt)}</span>'
        f'</li>'
    )


def render_main(ordered_groups, summaries, insights):
    """v3.2: flat list (date DESC across all groups)."""
    all_recs = []
    for recs in ordered_groups.values():
        all_recs.extend(recs)
    all_recs.sort(key=lambda r: r.get("date") or "", reverse=True)

    by_proj = {}
    for r in all_recs:
        key = (r.get("project_group", "projects"), r.get("project_label", "(unknown)"))
        by_proj.setdefault(key, []).append(r)

    cards = []
    seen_keys = set()
    for r in all_recs:
        key = (r.get("project_group", "projects"), r.get("project_label", "(unknown)"))
        if key in seen_keys:
            continue
        seen_keys.add(key)
        insight = insights.get(key)
        cards.append(render_project_card(key[0], key[1], by_proj[key], summaries, insight))
    return '<main>' + "".join(cards) + '</main>'


def main():
    parser = argparse.ArgumentParser(description="Phase 3: build session-insight HTML from prompts + summaries + insights")
    parser.add_argument("--prompts", required=True, help="JSONL from Phase 1 (user prompts)")
    parser.add_argument("--summaries", required=False, default="", help="JSONL from Phase 2 (LLM summaries)")
    parser.add_argument("--insights", required=False, default="", help="JSONL from Phase 4 (LLM insights, 1 per project)")
    parser.add_argument("--out", required=True, help="Output HTML path")
    args = parser.parse_args()

    prompts_path = Path(args.prompts)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    records = load_prompts(prompts_path)
    summaries = load_summaries(Path(args.summaries)) if args.summaries else {}
    insights = load_insights(Path(args.insights)) if args.insights else {}
    print(f"[build] {len(records)} sessions loaded, {len(summaries)} summaries, {len(insights)} insights", file=sys.stderr)

    ordered_groups = group_records(records)

    sidebar = render_sidebar(ordered_groups)
    main_html = render_main(ordered_groups, summaries, insights)

    html = (
        '<!doctype html>\n'
        '<html lang="ko">\n'
        '<head>\n'
        '<meta charset="utf-8">\n'
        '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
        '<title>Cross-Project Session Insight v3.2</title>\n'
        f'<style>{CSS}</style>\n'
        '</head>\n'
        '<body class="view-all">\n'
        '<div class="topbar">\n'
        '<h1>Cross-Project Session Insight</h1>\n'
        '<div class="toggle">\n'
        '<button class="view-btn active" data-view="all" onclick="setView(\'all\')">전체</button>\n'
        '<button class="view-btn" data-view="insights" onclick="setView(\'insights\')">인사이트</button>\n'
        '</div>\n'
        '</div>\n'
        '<div class="layout">\n'
        f'{sidebar}\n'
        f'{main_html}\n'
        '</div>\n'
        f'<script>{JS}</script>\n'
        '</body>\n'
        '</html>\n'
    )

    with open(out_path, "w", encoding="utf-8-sig") as f:
        f.write(html)
    size = out_path.stat().st_size
    print(f"[build] wrote {out_path} ({size:,} bytes)", file=sys.stderr)
    print(f"OUTPUT_PATH:{out_path}")


if __name__ == "__main__":
    main()
