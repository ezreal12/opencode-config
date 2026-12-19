#!/usr/bin/env bash
# scripts/measure-rule-context.sh
# ────────────────────────────────────────────────────────────────────
# Measures the always-on rule context: instructions[] from opencode.jsonc,
# the global AGENTS.md, and every .omo/rules/*.md. Char counts are used because
# byte counts inflate Korean text; tokens are a rough estimate (chars / 3.5).
# Linux/Ubuntu port of scripts/measure-rule-context.ps1.
#
# Usage:
#   scripts/measure-rule-context.sh
#   scripts/measure-rule-context.sh --config-root DIR --omo-rules DIR
#
# Defaults: config root = $XDG_CONFIG_HOME/opencode (or ~/.config/opencode),
#           omo rules   = ~/.omo/rules

set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="measure-rule-context"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

CONFIG_ROOT="$(opencode_config_dir)"
OMO_RULES="${HOME:?HOME is not set}/.omo/rules"

usage() {
    cat <<'EOF'
Usage: scripts/measure-rule-context.sh [--config-root DIR] [--omo-rules DIR]

Print a table of always-on rule files with character counts, then totals.
  --config-root DIR  OpenCode config dir containing opencode.jsonc and AGENTS.md
                     (default: $XDG_CONFIG_HOME/opencode or ~/.config/opencode)
  --omo-rules DIR    omO rules dir (default: ~/.omo/rules)
  -h, --help         show this help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --config-root)
            [[ $# -ge 2 ]] || die "--config-root requires a value"
            CONFIG_ROOT="$2"; shift 2 ;;
        --omo-rules)
            [[ $# -ge 2 ]] || die "--omo-rules requires a value"
            OMO_RULES="$2"; shift 2 ;;
        -h|--help)
            usage; exit 0 ;;
        *)
            usage >&2
            die "unknown option: $1" ;;
    esac
done

rc=0
python3 -I - "$CONFIG_ROOT" "$OMO_RULES" <<'PY' || rc=$?
import os
import re
import sys

config_root = sys.argv[1]
omo_rules = sys.argv[2]


def char_count(path):
    """PowerShell .Length of Get-Content -Raw: UTF-16 code units (astral chars count 2)."""
    if not os.path.isfile(path):
        return None
    with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
        s = f.read()
    return sum(2 if ord(ch) > 0xFFFF else 1 for ch in s)


def fail(msg):
    sys.stderr.write("[measure-rule-context] ERROR: %s\n" % msg)
    sys.exit(1)


# 1) instructions[] — opencode.jsonc has comments, so parse with regex.
jsonc = os.path.join(config_root, "opencode.jsonc")
if not os.path.isfile(jsonc):
    fail("opencode.jsonc not found: %s" % jsonc)
with open(jsonc, encoding="utf-8-sig", errors="replace", newline="") as f:
    raw = f.read()
m = re.search(r'"instructions"\s*:\s*\[(?P<body>[\s\S]*?)\]', raw)
if not m:
    fail("instructions[] not found in %s" % jsonc)
entries = re.findall(r'"([^"]+)"', m.group("body"))

rows = []  # (group, file, chars, missing)
seen = set()

for e in entries:
    p = e if os.path.isabs(e) else os.path.join(config_root, e)
    key = os.path.normpath(p)
    if key in seen:
        continue
    seen.add(key)
    c = char_count(p)
    if c is None:
        rows.append(("instructions", e, 0, True))
    else:
        rows.append(("instructions", e, c, False))

# 2) global AGENTS.md (skipped when already counted via instructions[])
agents = os.path.join(config_root, "AGENTS.md")
c = char_count(agents)
if c is not None and os.path.normpath(agents) not in seen:
    rows.append(("global", "AGENTS.md", c, False))

# 3) omO rules (top level only, *.md, case-insensitive like Get-ChildItem -Filter on Windows)
if os.path.isdir(omo_rules):
    for name in sorted(os.listdir(omo_rules)):
        p = os.path.join(omo_rules, name)
        if name.lower().endswith(".md") and os.path.isfile(p):
            rows.append(("omo-rules", name, char_count(p), False))

rows.sort(key=lambda r: (r[0], -r[2]))  # Sort-Object Group, Chars desc

# Format-Table -AutoSize (Group, File, Chars, Missing)
headers = ["Group", "File", "Chars", "Missing"]
table = [[g, f, str(ch), "True" if miss else "False"] for g, f, ch, miss in rows]
widths = [max([len(headers[i])] + [len(r[i]) for r in table]) for i in range(4)]


def fmt(cells):
    out = []
    for i, v in enumerate(cells):
        out.append(v.rjust(widths[i]) if i == 2 else v.ljust(widths[i]))
    return " ".join(out).rstrip()


if table:
    print(fmt(headers))
    print(fmt(["-" * w for w in widths]))
    for r in table:
        print(fmt(r))

total = sum(r[2] for r in rows)
missing = sum(1 for r in rows if r[3])
est_tokens = int(total / 3.5 + 0.5)  # .NET N0 rounds half away from zero
print("")
print("TOTAL_CHARS   = {:,}".format(total))
print("EST_TOKENS    = {:,}  (chars / 3.5, rough)".format(est_tokens))
print("FILES         = {}".format(len(rows)))
print("MISSING_REFS  = {}".format(missing))
PY

exit "$rc"
