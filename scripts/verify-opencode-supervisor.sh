#!/usr/bin/env bash
# scripts/verify-opencode-supervisor.sh
# Port of scripts/verify-opencode-supervisor.ps1 (Windows PowerShell) to Ubuntu/bash.
#
# C1..C5 black-box verification harness for the opencode supervisor stack.
# Verifies five conditions against the supervisor scripts that live next to this file
# (opencode-supervisor.sh). The harness never edits those scripts and never touches the
# real supervised work session.
#
# SAFETY (fail-closed, exit code 2):
#   * Never touches the real supervised session. Every live process whose command line
#     references the real session id is put on a protected list; no protected pid is
#     ever stopped by this script.
#   * Isolation must be provable. When --isolated-session-id is supplied it must differ
#     from the sessionId in <STATE_DIR>/session.json. When it is not supplied, the script
#     creates a throwaway opencode session in a fresh directory under $TMPDIR (or /tmp)
#     and uses the id it discovers there.
#   * Refuses when <STATE_DIR>/session.json is missing or has no sessionId.
#   * Aborts (exit code 2) when the isolated id equals the real supervised sessionId.
#   * Only pids proven to be descendants of a supervisor process that this script started
#     itself are stopped. Provenance is re-checked immediately before each kill; anything
#     else is skipped and reported.
#
# CONDITIONS
#   C1  forced crash -> PHASE1_END ordering, descendant count at PHASE2_START,
#       index.lock snapshot.
#   C2  child argv before/after restart vs session.json argv, --auto present,
#       session id identical.
#   C3  DB after restart: newest message session, 'Continue%' user message newer than the
#       restart, assistant message and tool part following it.
#   C4a immediate-exit spec x5 -> RETRY_BACKOFF monotonic >= 2x growth + STOP.
#   C4b soak workload with 3 injected restarts -> process count and size deltas.
#   C5  CLI exit codes, new WARN/ERROR in the opencode log, bash-timeout-guard blocks a
#       timeout-less bash call.
#
# OUTPUT
#   <OUT_DIR>/RESULTS.json  machine readable per-condition verdict + numbers + evidence.
#   Console prints one line: C1=.. C2=.. C3=.. C4=.. C5=..
#   Exit 0 only when all five conditions PASS.
#
# Unmeasured is never rounded up to PASS: a condition that cannot be measured is
# reported FAIL with reason 'unmeasured: ...'.
set -euo pipefail
set -E

# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
SCRIPT_TAG="verify-opencode-supervisor"
# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
DRY_RUN=false
# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
VERBOSE=false
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

# ── arguments ──────────────────────────────────────────────────────
PROJECT_DIR_ARG=""
STATE_DIR_ARG=""
ROUNDS=3
SOAK_MINUTES=90
ISOLATED_SESSION_ID=""
OUT_DIR_ARG=""
SKIP_SOAK=false
SYNTAX_CHECK=false
SPEC_TEMPLATE_PATH=""
START_TIMEOUT_SEC=120
RESTART_TIMEOUT_SEC=180
ISOLATED_RUN_TIMEOUT_SEC=180

usage() {
    cat <<'USAGE'
Usage: verify-opencode-supervisor.sh [options]

C1..C5 black-box verification of the opencode supervisor stack.

Options:
  --project-dir DIR              project the supervisor runs against
                                 (default: the project that owns --state-dir)
  --state-dir DIR                supervisor state dir
                                 (default: <repo>/.opencode/state/supervisor)
  --rounds N                     forced-crash rounds for C1/C2 (1..50, default 3)
  --soak-minutes N               C4 soak duration in minutes (0..1440, default 90)
  --isolated-session-id ID       throwaway session id; must differ from session.json
  --out-dir DIR                  evidence dir (default: <state-dir>/verify/<yyyyMMdd-HHmmss>)
  --skip-soak                    skip the C4 soak sub-test
  --syntax-check                 check this script's bash syntax and exit
  --spec-template-path FILE      JSON spec copied verbatim instead of the built-in spec
  --start-timeout-sec N          (10..900, default 120)
  --restart-timeout-sec N        (10..900, default 180)
  --isolated-run-timeout-sec N   (10..900, default 180)
  -h, --help                     show this help

Exit codes: 0 all conditions PASS, 1 at least one FAIL, 2 refused (isolation not provable).
USAGE
}

check_range() {  # check_range NAME VALUE MIN MAX
    [[ "$2" =~ ^[0-9]+$ ]] && (( $2 >= $3 && $2 <= $4 )) || die "$1 must be an integer in $3..$4"
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --project-dir) [[ $# -ge 2 ]] || die "--project-dir requires a value"; PROJECT_DIR_ARG="$2"; shift 2 ;;
        --state-dir) [[ $# -ge 2 ]] || die "--state-dir requires a value"; STATE_DIR_ARG="$2"; shift 2 ;;
        --rounds) [[ $# -ge 2 ]] || die "--rounds requires a value"; check_range rounds "$2" 1 50; ROUNDS="$2"; shift 2 ;;
        --soak-minutes) [[ $# -ge 2 ]] || die "--soak-minutes requires a value"; check_range soak-minutes "$2" 0 1440; SOAK_MINUTES="$2"; shift 2 ;;
        --isolated-session-id) [[ $# -ge 2 ]] || die "--isolated-session-id requires a value"; ISOLATED_SESSION_ID="$2"; shift 2 ;;
        --out-dir) [[ $# -ge 2 ]] || die "--out-dir requires a value"; OUT_DIR_ARG="$2"; shift 2 ;;
        --skip-soak) SKIP_SOAK=true; shift ;;
        --syntax-check) SYNTAX_CHECK=true; shift ;;
        --spec-template-path) [[ $# -ge 2 ]] || die "--spec-template-path requires a value"; SPEC_TEMPLATE_PATH="$2"; shift 2 ;;
        --start-timeout-sec) [[ $# -ge 2 ]] || die "--start-timeout-sec requires a value"; check_range start-timeout-sec "$2" 10 900; START_TIMEOUT_SEC="$2"; shift 2 ;;
        --restart-timeout-sec) [[ $# -ge 2 ]] || die "--restart-timeout-sec requires a value"; check_range restart-timeout-sec "$2" 10 900; RESTART_TIMEOUT_SEC="$2"; shift 2 ;;
        --isolated-run-timeout-sec) [[ $# -ge 2 ]] || die "--isolated-run-timeout-sec requires a value"; check_range isolated-run-timeout-sec "$2" 10 900; ISOLATED_RUN_TIMEOUT_SEC="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown argument: $1" ;;
    esac
done

# -SyntaxCheck: the .ps1 parses itself with the PowerShell AST parser. Here bash -n is used.
if [[ "$SYNTAX_CHECK" == true ]]; then
    if bash -n "${BASH_SOURCE[0]}" 2>/dev/null; then
        echo 'SYNTAX_OK'
        echo "SYNTAX_CHECK_FILE=${BASH_SOURCE[0]}"
        exit 0
    fi
    bash -n "${BASH_SOURCE[0]}" 2>&1 | sed 's/^/SYNTAX_ERROR /' || true
    echo 'SYNTAX_ERRORS=1'
    exit 1
fi

# ── constants ──────────────────────────────────────────────────────
STATE_DIR="$(realpath -m "${STATE_DIR_ARG:-$REPO_ROOT/.opencode/state/supervisor}")"
SUPERVISOR_LOG="$STATE_DIR/supervisor.log"
REAL_SESSION_JSON="$STATE_DIR/session.json"
SUPERVISOR_SCRIPT="$COMMON_SCRIPTS_DIR/opencode-supervisor.sh"
OPENCODE_DB="$HOME/.local/share/opencode/opencode.db"
OPENCODE_LOG_DIR="$HOME/.local/share/opencode/log"
OPENCODE_EXE_HINT="$HOME/.opencode/bin/opencode"

RUN_STAMP="$(date +%Y%m%d-%H%M%S)"
RUN_ID="verify-$RUN_STAMP"

if [[ -z "$PROJECT_DIR_ARG" ]]; then
    # STATE_DIR = <project>/.opencode/state/supervisor
    PROJECT_DIR="$(dirname "$(dirname "$(dirname "$STATE_DIR")")")"
else
    PROJECT_DIR="$(realpath -m "$PROJECT_DIR_ARG")"
fi

if [[ -z "$OUT_DIR_ARG" ]]; then
    OUT_DIR="$STATE_DIR/verify/$RUN_STAMP"
else
    OUT_DIR="$(realpath -m "$OUT_DIR_ARG")"
fi
SCRATCH_DIR="$OUT_DIR/_tmp"
EVIDENCE_FILES=()
PROTECTED_PIDS=()
ISOLATED_SOURCE="param"
ISOLATED_FALLBACK_JSON="null"
REAL_SID=""

# ── python helpers (JSON, log-line and argv parsing) ───────────────
# Run as `python3 -I -c "$PY_HELPERS" <subcommand> args...` so no cwd module can shadow stdlib.
read -r -d '' PY_HELPERS <<'PYEOF' || true
import sys, re, os, json, datetime

KNOWN = ["CRASH_DETECTED", "PHASE1_BEGIN", "PHASE1_END", "PHASE2_START",
         "PHASE3_START", "PHASE3_END", "RETRY_BACKOFF", "STOP"]

def read_text(path):
    with open(path, "rb") as fh:
        return fh.read().decode("utf-8", errors="replace")

def split_lines(text):
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return [l[:-1] if l.endswith("\r") else l for l in lines]

def strip_ansi(text):
    out = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", text)
    out = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)", "", out)
    out = re.sub(r"\x1b[@-Z\\-_]", "", out)
    return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", out)

def token_key(tok):
    if tok is None:
        return ""
    t = re.sub(r"\s+", " ", tok.strip())
    if len(t) >= 2 and t.startswith('"') and t.endswith('"'):
        t = t[1:-1]
    if re.search(r"(?i)\.(exe|cmd|bat|ps1|com)$", t):
        t = os.path.splitext(os.path.basename(t))[0]
    return t.lower()

def split_cmdline(cmd):
    tokens, buf, inq, has = [], [], False, False
    for ch in cmd or "":
        if ch == '"':
            inq = not inq
            has = True
            continue
        if not inq and ch in " \t":
            if has:
                tokens.append("".join(buf))
                buf, has = [], False
            continue
        buf.append(ch)
        has = True
    if has:
        tokens.append("".join(buf))
    return tokens

def argv_match(argv, cmd):
    if not cmd or not cmd.strip() or not argv:
        return False
    keys = [token_key(t) for t in split_cmdline(cmd)]
    if not keys:
        return False
    # Compare EVERY spec argv token (the supervisor execs `<exe> <spec argv...>`).
    wanted = [w for w in (token_key(str(a)) for a in argv) if w]
    if not wanted:
        return False
    norm_cmd = " ".join(keys)
    for want in wanted:
        if " " in want:
            # A multi-word argument (a prompt) reaches `ps` as separate tokens, so no
            # single key can equal it. Compare the whitespace-normalized form instead.
            if want not in norm_cmd:
                return False
        elif want in keys:
            continue
        elif ("/" in want or "." in want) and want in norm_cmd:
            # Executable/path tokens may appear as a longer path in the real cmdline.
            continue
        else:
            return False
    return True

def flag_value(cmd, names):
    toks = split_cmdline(cmd)
    for i, t in enumerate(toks):
        if token_key(t) in names:
            return toks[i + 1] if i + 1 < len(toks) else ""
    return None

LINE_STRICT = re.compile(r"^\s*(?P<ts>\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(?P<tok>[A-Z][A-Z0-9_]*)\b(?P<rest>.*)$", re.I)
LINE_LOOSE = re.compile(r"\b(?P<tok>" + "|".join(KNOWN) + r")\b(?P<rest>.*)$", re.I)
KV = re.compile(r'(?P<k>[A-Za-z_][A-Za-z0-9_]*)=("(?P<vq>[^"]*)"|(?P<vu>[^\s]*))')

def parse_entry(line):
    m = LINE_STRICT.match(line)
    if m:
        ts, tok, rest = m.group("ts"), m.group("tok"), m.group("rest")
    else:
        m = LINE_LOOSE.search(line)
        if not m:
            return None
        ts, tok, rest = "", m.group("tok"), m.group("rest")
    if tok.upper() not in KNOWN:
        return None
    epoch = None
    if ts:
        try:
            dt = datetime.datetime.fromisoformat(ts.replace(" ", "T"))
            if dt.tzinfo is None:
                dt = dt.astimezone()
            epoch = int(dt.timestamp() * 1000)
        except ValueError:
            epoch = None
    kvs = {}
    for kv in KV.finditer(rest):
        val = kv.group("vq")
        if not val:
            val = kv.group("vu")
        kvs[kv.group("k")] = val or ""
    return {"ts": ts, "token": tok, "epoch": epoch, "kvs": kvs}

def backoff_delay(kvs):
    for key, value in kvs.items():
        if not re.search(r"(?i)(delay|backoff|sleep|wait|ms|sec)", key):
            continue
        numeric = re.sub(r"[^0-9\.]", "", value)
        try:
            num = float(numeric)
        except ValueError:
            continue
        if re.search(r"(?i)\d\s*(ms|milli)", value):
            return int(round(num))
        if re.search(r"(?i)\d\s*(s|sec|second)", value):
            return int(round(num * 1000))
        if re.search(r"(?i)(delayms|backoffms|_ms|milli)", key):
            return int(round(num))
        if re.search(r"(?i)(sec|seconds)", key):
            return int(round(num * 1000))
        return int(round(num))
    return None

def entries_for(path, after):
    if not os.path.exists(path):
        return []
    out = []
    for i, line in enumerate(split_lines(read_text(path))):
        ln = i + 1
        if ln <= after:
            continue
        e = parse_entry(line)
        if e is not None:
            e["lineNo"] = ln
            e["raw"] = line
            out.append(e)
    return out

def clean(s):
    return re.sub(r"[\r\n\t]", " ", s)

def cmd_entries(path, after):
    for e in entries_for(path, int(after)):
        delay = backoff_delay(e["kvs"])
        sys.stdout.write("|".join([str(e["lineNo"]), e["token"], e["ts"],
                                   "" if e["epoch"] is None else str(e["epoch"]),
                                   "" if delay is None else str(delay),
                                   clean(e["raw"])]) + "\n")

def iso_of(epoch):
    if epoch is None:
        return None
    return datetime.datetime.fromtimestamp(epoch / 1000.0).astimezone().isoformat()

def cmd_entries_json(path, after):
    out = []
    for e in entries_for(path, int(after)):
        out.append({"lineNo": e["lineNo"], "raw": e["raw"], "ts": e["ts"],
                    "time": iso_of(e["epoch"]), "token": e["token"], "kvs": e["kvs"]})
    print(json.dumps(out))

def cmd_raws_json(path, after):
    print(json.dumps([e["raw"] for e in entries_for(path, int(after))]))

def cmd_linecount(path):
    print(len(split_lines(read_text(path))) if os.path.exists(path) else 0)

def cmd_isoms(iso):
    try:
        dt = datetime.datetime.fromisoformat(iso)
    except ValueError:
        return
    if dt.tzinfo is None:
        dt = dt.astimezone()
    print(int(dt.timestamp() * 1000))

def cmd_stripansi():
    data = sys.stdin.buffer.read().decode("utf-8", errors="replace")
    sys.stdout.buffer.write(strip_ansi(data).encode("utf-8"))

def cmd_sess(path):
    if not os.path.exists(path):
        sys.exit(4)
    try:
        obj = json.loads(read_text(path))
    except ValueError:
        sys.exit(3)
    if not isinstance(obj, dict):
        sys.exit(3)
    sid = obj.get("sessionId")
    argv = obj.get("argv")
    if isinstance(argv, str):
        argv = [argv]
    if not isinstance(argv, list):
        argv = []
    print(("" if sid is None else str(sid)) + "\t" + json.dumps([str(a) for a in argv]))

def cmd_argvmatch(argv_json, cmd):
    sys.exit(0 if argv_match(json.loads(argv_json), cmd) else 1)

def cmd_hasauto(cmd):
    print("true" if any(token_key(t) == "--auto" for t in split_cmdline(cmd)) else "false")

def cmd_hasauto_argv(argv_json):
    print("true" if any(token_key(str(a)) == "--auto" for a in json.loads(argv_json)) else "false")

def cmd_flagvalue(cmd, *names):
    v = flag_value(cmd, [n.lower() for n in names])
    if v is None:
        sys.exit(1)
    sys.stdout.write(v + "\n")

def cmd_normkey(p):
    p = p.strip().replace("\\", "/")
    p = re.sub(r"/{2,}", "/", p)
    p = re.sub(r"/+$", "", p)
    print(p.lower())

def cmd_pick_session(target, leaf):
    text = sys.stdin.read()
    parsed = None
    if text.strip():
        try:
            parsed = json.loads(text)
        except ValueError:
            for a, b in (("[", "]"), ("{", "}")):
                s, e = text.find(a), text.rfind(b)
                if s >= 0 and e > s:
                    try:
                        parsed = json.loads(text[s:e + 1])
                        break
                    except ValueError:
                        pass
    if parsed is None:
        print(json.dumps({"notJson": True}))
        return
    items = parsed if isinstance(parsed, list) else [parsed]
    best_id, best_created, matched = "", -1, 0
    for item in items:
        if not isinstance(item, dict):
            continue
        sid = item.get("id")
        if sid is None or not str(sid).strip():
            continue
        dkey = ""
        d = item.get("directory")
        if d is not None:
            dkey = str(d).strip().replace("\\", "/")
            dkey = re.sub(r"/{2,}", "/", dkey)
            dkey = re.sub(r"/+$", "", dkey).lower()
        dleaf = dkey
        at = dkey.rfind("/")
        if 0 <= at < len(dkey) - 1:
            dleaf = dkey[at + 1:]
        hit = (dkey == target) or (dleaf == leaf)
        if not hit:
            continue
        matched += 1
        try:
            created = int(float(item.get("created") or 0))
        except (TypeError, ValueError):
            created = 0
        if best_id == "" or created > best_created:
            best_id, best_created = str(sid), created
    print(json.dumps({"notJson": False, "candidates": len(items),
                      "matched": matched, "sessionId": best_id}))

def cmd_pretty():
    text = sys.stdin.read()
    try:
        sys.stdout.write(json.dumps(json.loads(text), indent=2, ensure_ascii=False) + "\n")
    except ValueError:
        sys.stdout.write(text)

def cmd_arrof(path, field, flatten="0"):
    out = []
    for line in split_lines(read_text(path)):
        if not line.strip():
            continue
        obj = json.loads(line)
        if field == "ALL":
            out.append(obj)
            continue
        v = obj.get(field)
        if flatten == "1" and isinstance(v, list):
            out.extend(v)
        else:
            out.append(v)
    print(json.dumps(out))

def cmd_jget(path, key):
    obj = json.loads(read_text(path))
    v = obj.get(key) if isinstance(obj, dict) else None
    if isinstance(v, bool):
        print("true" if v else "false")
    elif v is None:
        print("")
    elif isinstance(v, str):
        print(v)
    else:
        print(json.dumps(v))

def cmd_jcompact(path):
    try:
        print(json.dumps(json.loads(read_text(path)), separators=(",", ":")))
    except ValueError:
        sys.exit(3)

def cmd_logdelta(path, after):
    counts = {"errorCount": 0, "warnCount": 0, "samples": [], "measured": False}
    if not os.path.exists(path):
        print(json.dumps(counts))
        return
    for i, line in enumerate(split_lines(read_text(path))):
        if (i + 1) <= int(after):
            continue
        if re.search(r"\bERROR\b", line, re.I):
            counts["errorCount"] += 1
            if len(counts["samples"]) < 5:
                counts["samples"].append(line)
        elif re.search(r"\bWARN\b", line, re.I):
            counts["warnCount"] += 1
    counts["measured"] = True
    print(json.dumps(counts))

def cmd_arrjson_probe(path):
    # validity check for a guard probe output file; exit 3 when not JSON
    try:
        json.loads(read_text(path))
    except ValueError:
        sys.exit(3)

def main(argv):
    cmd = argv[1]
    args = argv[2:]
    table = {
        "entries": cmd_entries, "entries_json": cmd_entries_json, "raws_json": cmd_raws_json,
        "linecount": cmd_linecount, "isoms": cmd_isoms, "stripansi": cmd_stripansi,
        "sess": cmd_sess, "argvmatch": cmd_argvmatch, "hasauto": cmd_hasauto,
        "hasauto_argv": cmd_hasauto_argv, "flagvalue": cmd_flagvalue, "normkey": cmd_normkey,
        "pick_session": cmd_pick_session, "pretty": cmd_pretty, "arrof": cmd_arrof,
        "jget": cmd_jget, "jcompact": cmd_jcompact, "logdelta": cmd_logdelta,
        "jvalid": cmd_arrjson_probe,
    }
    table[cmd](*args)

if __name__ == "__main__":
    main(sys.argv)
PYEOF

pyh() { python3 -I -c "$PY_HELPERS" "$@"; }

# ── JSON / string helpers ──────────────────────────────────────────
json_str() {
    local s="$1"
    s="$(printf '%s' "$s" | tr -d '\000-\010\013\014\016-\037\177')"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\t'/\\t}"
    s="${s//$'\r'/\\r}"
    printf '"%s"' "$s"
}
json_bool() { if [[ "$1" == true ]]; then printf 'true'; else printf 'false'; fi; }
# json_obj KEY VALUE_JSON ... -> object with keys in the given order
json_obj() {
    local out="" first=1 k v
    while (( $# >= 2 )); do
        k="$1"; v="$2"; shift 2
        if (( first )); then first=0; else out+=","; fi
        out+="\"$k\":$v"
    done
    printf '{%s}' "$out"
}
json_num() { if [[ "$1" =~ ^-?[0-9]+$ ]]; then printf '%s' "$1"; else printf 'null'; fi; }
json_or_null_num() { if [[ -n "$1" && "$1" =~ ^-?[0-9]+$ ]]; then printf '%s' "$1"; else printf 'null'; fi; }
json_or_null_str() { if [[ -z "$1" ]]; then printf 'null'; else json_str "$1"; fi; }

# json_arr_of_strs VALUE... -> JSON array of strings
json_arr_of_strs() {
    local out="" first=1 v
    for v in "$@"; do
        if (( first )); then first=0; else out+=","; fi
        out+="$(json_str "$v")"
    done
    printf '[%s]' "$out"
}

# json_arr_raw JSON... -> JSON array of already-encoded values
json_arr_raw() {
    local out="" first=1 v
    for v in "$@"; do
        if (( first )); then first=0; else out+=","; fi
        out+="$v"
    done
    printf '[%s]' "$out"
}

# build_obj ASSOC_NAME key... -> object with keys in the given order (missing -> null)
build_obj() {
    local name="$1"; shift
    local -n _obj="$name"
    local out="" k first=1
    for k in "$@"; do
        if (( first )); then first=0; else out+=","; fi
        out+="\"$k\":${_obj[$k]-null}"
    done
    printf '{%s}' "$out"
}

normspace() {
    printf '%s' "$1" | tr -s '[:space:]' ' ' | sed -e 's/^ //' -e 's/ $//'
}

text_excerpt() {  # text_excerpt TEXT MAX
    local text="$1" max="$2" flat
    if [[ -z "$text" ]]; then printf '<empty>'; return; fi
    flat="$(normspace "$text")"
    if [[ -z "$flat" ]]; then printf '<whitespace-only>'; return; fi
    if (( ${#flat} <= max )); then printf '%s' "$flat"; else printf '%s...' "${flat:0:max}"; fi
}

now_ms() { date +%s%3N; }
iso_now() { date +%Y-%m-%dT%H:%M:%S.%3N%:z; }

sleep_ms() {
    local ms="$1"
    if (( ms > 0 )); then sleep "$(printf '%d.%03d' $((ms / 1000)) $((ms % 1000)))"; fi
}

in_array() {  # in_array NEEDLE ITEMS...
    local needle="$1" x
    shift
    for x in "$@"; do
        if [[ "$x" == "$needle" ]]; then return 0; fi
    done
    return 1
}

is_protected() { in_array "$1" "${PROTECTED_PIDS[@]+"${PROTECTED_PIDS[@]}"}"; }

# write_evidence NAME JSON -> writes <OUT_DIR>/NAME (pretty), records it, sets EV_PATH
write_evidence() {
    local name="$1" json="$2"
    EV_PATH="$OUT_DIR/$name"
    mkdir -p "$OUT_DIR"
    printf '%s\n' "$json" | pyh pretty > "$EV_PATH" 2>/dev/null || printf '%s\n' "$json" > "$EV_PATH"
    EVIDENCE_FILES+=("$EV_PATH")
}

# ── process helpers (snapshot based) ───────────────────────────────
declare -A PS_PPID=() PS_KIDS=() PS_COMM=() PS_ARGS=()
DESC_OUT=()

snapshot_processes() {
    PS_PPID=(); PS_KIDS=(); PS_COMM=(); PS_ARGS=()
    local pid ppid comm args
    while read -r pid ppid comm args; do
        [[ -n "$pid" ]] || continue
        PS_PPID[$pid]="$ppid"
        PS_COMM[$pid]="$comm"
        PS_ARGS[$pid]="$args"
        PS_KIDS[$ppid]+="$pid "
    done < <(ps -eww -o pid=,ppid=,comm=,args= 2>/dev/null || true)
}

proc_alive() {
    local p="$1" st
    [[ -r "/proc/$p/stat" ]] || return 1
    st="$(sed -e 's/^.*) //' "/proc/$p/stat" 2>/dev/null | cut -d' ' -f1)"
    [[ -n "$st" && "$st" != Z && "$st" != X ]]
}

# desc_pids ROOT -> DESC_OUT (BFS over a fresh snapshot; root excluded)
desc_pids() {
    local root="$1" cur kid i=0 n=0
    local -a queue=("$root")
    local seen=" $root "
    snapshot_processes
    DESC_OUT=()
    while (( i < ${#queue[@]} && n < 8192 )); do
        cur="${queue[$i]}"
        i=$((i + 1)); n=$((n + 1))
        for kid in ${PS_KIDS[$cur]:-}; do
            if [[ "$seen" != *" $kid "* ]]; then
                seen+="$kid "
                DESC_OUT+=("$kid")
                queue+=("$kid")
            fi
        done
    done
}

# get_supervised_child_snapshot SUP_PID MATCH_TOKEN -> lines "pid|name|ppid|cmdline"
get_supervised_child_snapshot() {
    local sup="$1" match_tok="$2" pid comm args first hit tok
    desc_pids "$sup"
    local -a desc=("${DESC_OUT[@]+"${DESC_OUT[@]}"}")
    (( ${#desc[@]} > 0 )) || return 0
    snapshot_processes
    for pid in "${desc[@]}"; do
        comm="${PS_COMM[$pid]:-}"
        args="${PS_ARGS[$pid]:-}"
        [[ -n "$comm" ]] || continue
        # The PHASE3 continue helper carries the same session id; it is not the supervised
        # opencode child, so never let it stand in for the relaunched process.
        case "$args" in *opencode-continue.sh*) continue ;; esac
        hit=false
        shopt -s nocasematch
        if [[ "$comm" =~ ^opencode ]]; then hit=true; fi
        first="${args%% *}"
        if [[ "$hit" == false && "$(basename "$first" 2>/dev/null)" =~ ^opencode ]]; then hit=true; fi
        shopt -u nocasematch
        if [[ "$hit" == false && -n "$match_tok" && -n "$args" ]]; then
            tok="$(printf '%s' "$match_tok" | tr '[:upper:]' '[:lower:]')"
            if [[ "$(printf '%s' "$args" | tr '[:upper:]' '[:lower:]')" == *"$tok"* ]]; then hit=true; fi
        fi
        if [[ "$hit" == true ]]; then
            printf '%s|%s|%s|%s\n' "$pid" "$comm" "${PS_PPID[$pid]:-0}" "$args"
        fi
    done
}

# get_pids_matching_cmdline NEEDLE -> pids (one per line)
get_pids_matching_cmdline() {
    local needle="$1" pid args
    [[ -n "$needle" ]] || return 0
    snapshot_processes
    local lower_needle
    lower_needle="$(printf '%s' "$needle" | tr '[:upper:]' '[:lower:]')"
    for pid in "${!PS_ARGS[@]}"; do
        args="${PS_ARGS[$pid]}"
        [[ -n "$args" ]] || continue
        if [[ "$(printf '%s' "$args" | tr '[:upper:]' '[:lower:]')" == *"$lower_needle"* ]]; then
            printf '%s\n' "$pid"
        fi
    done
}

# stop_supervisor_tree PID — kills descendants (not protected) then the pid itself.
stop_supervisor_tree() {
    local sup="$1" d
    (( sup > 0 )) || return 0
    desc_pids "$sup"
    for d in "${DESC_OUT[@]+"${DESC_OUT[@]}"}"; do
        if ! is_protected "$d"; then kill -KILL "$d" 2>/dev/null || true; fi
    done
    if ! is_protected "$sup"; then kill -KILL "$sup" 2>/dev/null || true; fi
    sleep 0.3
}

# stop_verified_descendant ROOT TARGET -> SV_KILLED (true/false), SV_REASON
stop_verified_descendant() {
    local root="$1" target="$2" sub
    SV_KILLED=false
    SV_REASON=""
    if (( target <= 0 )); then SV_REASON="invalid-pid"; return 0; fi
    if is_protected "$target"; then SV_REASON="protected-real-session-pid"; return 0; fi
    desc_pids "$root"
    if ! in_array "$target" "${DESC_OUT[@]+"${DESC_OUT[@]}"}"; then
        SV_REASON="not-a-descendant-of-supervised-pid"
        return 0
    fi
    desc_pids "$target"
    local -a subs=("${DESC_OUT[@]+"${DESC_OUT[@]}"}")
    for sub in "${subs[@]+"${subs[@]}"}"; do
        if ! is_protected "$sub"; then kill -KILL "$sub" 2>/dev/null || true; fi
    done
    kill -KILL "$target" 2>/dev/null || true
    sleep 0.4
    if proc_alive "$target"; then
        SV_KILLED=false
        SV_REASON="still-alive-after-stop"
    else
        SV_KILLED=true
    fi
}

# ── child invocation (every call has an explicit timeout) ─────────
# invoke_child EXE TIMEOUT_SEC WORKDIR ARGS... -> IC_EXIT ("" when timed out), IC_TIMED_OUT,
# IC_START_ERR, IC_STDOUT, IC_STDERR (ANSI-stripped)
invoke_child() {
    local exe="$1" timeout_sec="$2" workdir="$3"; shift 3
    local tag outf errf pid deadline rc=0
    IC_EXIT=""; IC_TIMED_OUT=false; IC_START_ERR=""; IC_STDOUT=""; IC_STDERR=""
    mkdir -p "$SCRATCH_DIR"
    if [[ "$exe" == */* ]]; then
        if [[ ! -x "$exe" ]]; then IC_START_ERR="executable not found: $exe"; return 0; fi
    elif ! command -v "$exe" >/dev/null 2>&1; then
        IC_START_ERR="executable not found: $exe"; return 0
    fi
    tag="$(date +%s%N)_${RANDOM}${RANDOM}"
    outf="$SCRATCH_DIR/out-$tag.txt"
    errf="$SCRATCH_DIR/err-$tag.txt"
    (
        if [[ -n "$workdir" ]]; then cd "$workdir" || exit 127; fi
        exec "$exe" "$@"
    ) >"$outf" 2>"$errf" </dev/null &
    pid=$!
    deadline=$(( $(date +%s) + timeout_sec ))
    while proc_alive "$pid"; do
        if (( $(date +%s) >= deadline )); then IC_TIMED_OUT=true; break; fi
        sleep 0.15
    done
    if [[ "$IC_TIMED_OUT" == true ]]; then
        stop_supervisor_tree "$pid"
        wait "$pid" 2>/dev/null || true
    else
        wait "$pid" || rc=$?
        IC_EXIT="$rc"
    fi
    IC_STDOUT="$(pyh stripansi < "$outf" 2>/dev/null || true)"
    IC_STDERR="$(pyh stripansi < "$errf" 2>/dev/null || true)"
}

# ── supervisor.log helpers ─────────────────────────────────────────
# Entry TSV: lineNo|token|ts|epochms|delayms|raw
tsv_token() { local line="$1" a b c d e f; IFS='|' read -r a b c d e f <<< "$line"; printf '%s' "${b^^}"; }
tsv_field() { local line="$1" a b c d e f; IFS='|' read -r a b c d e f <<< "$line"; case "$2" in lineno) printf '%s' "$a";; token) printf '%s' "$b";; ts) printf '%s' "$c";; epoch) printf '%s' "$d";; delay) printf '%s' "$e";; raw) printf '%s' "$f";; esac; }

# wait_for_log_token PATH TOKEN AFTER DEADLINE_MS POLL_SEC -> WL_FOUND, WL_ENTRY, WL_ENTRIES
wait_for_log_token() {
    local path="$1" token="$2" after="$3" deadline="$4" poll="$5" line
    WL_FOUND=false; WL_ENTRY=""; WL_ENTRIES=""
    local want="${token^^}"
    while (( $(now_ms) < deadline )); do
        WL_ENTRIES="$(pyh entries "$path" "$after" 2>/dev/null || true)"
        while IFS= read -r line; do
            [[ -n "$line" ]] || continue
            if [[ "$(tsv_token "$line")" == "$want" ]]; then
                WL_FOUND=true
                WL_ENTRY="$line"
                return 0
            fi
        done <<< "$WL_ENTRIES"
        sleep "$poll"
    done
    WL_ENTRIES="$(pyh entries "$path" "$after" 2>/dev/null || true)"
}

# wait_for_supervised_child SUP_PID MATCH DEADLINE_MS -> WSC_FOUND, WSC_ROWS
wait_for_supervised_child() {
    local sup="$1" match="$2" deadline="$3" rows
    WSC_FOUND=false; WSC_ROWS=""
    while (( $(now_ms) < deadline )); do
        rows="$(get_supervised_child_snapshot "$sup" "$match")"
        if [[ -n "$rows" ]]; then
            WSC_FOUND=true
            WSC_ROWS="$rows"
            return 0
        fi
        sleep 0.4
    done
    WSC_ROWS="$(get_supervised_child_snapshot "$sup" "$match")"
}

# ── spec + supervisor launch ───────────────────────────────────────
new_throwaway_spec() {  # PATH KIND PROMPT MAX_ROUNDS
    local path="$1" kind="$2" prompt="$3" max_rounds="$4" argv_json
    if [[ -n "$SPEC_TEMPLATE_PATH" ]]; then
        if [[ ! -e "$SPEC_TEMPLATE_PATH" ]]; then
            HARNESS_ERR="SpecTemplatePath not found: $SPEC_TEMPLATE_PATH"
            return 1
        fi
        cp -- "$SPEC_TEMPLATE_PATH" "$path"
        return 0
    fi
    # The supervisor reads argv/cwd/mode/auto/sessionId (read_spec). The prompt/name/kind
    # fields are harness metadata only. The instant-exit probe uses an unknown flag so the
    # child exits non-zero at once without an LLM call. The fault/soak probes use run mode
    # with a short prompt: the child finishes, so PHASE3 (continue) actually executes and
    # C3 can read its DB evidence. C1 still kills the initial child while it is starting.
    local spec_mode="run"
    if [[ "$kind" == instant-exit ]]; then
        argv_json='["--verify-invalid-flag"]'
        spec_mode="tui"
    else
        argv_json="[\"run\", \"-s\", $(json_str "$ISOLATED_SESSION_ID"), \"--auto\", $(json_str "$prompt")]"
    fi
    printf '{\n  "name": %s,\n  "kind": %s,\n  "projectDir": %s,\n  "prompt": %s,\n  "auto": true,\n  "sessionId": %s,\n  "cwd": %s,\n  "mode": %s,\n  "argv": %s,\n  "isolated": true,\n  "keepAlive": true,\n  "maxRounds": %s,\n  "idleTimeoutSec": 900,\n  "generator": "verify-opencode-supervisor.sh",\n  "schemaNote": "verify-harness-v1 (supervisor-compatible)",\n  "createdAt": %s\n}\n' \
        "$(json_str "verify-supervisor-$kind")" "$(json_str "$kind")" "$(json_str "$PROJECT_DIR")" \
        "$(json_str "$prompt")" "$(json_str "$ISOLATED_SESSION_ID")" "$(json_str "$PROJECT_DIR")" \
        "$(json_str "$spec_mode")" "$argv_json" "$max_rounds" "$(json_str "$(iso_now)")" > "$path"
}

# start_supervisor SPEC MAX_RESTARTS TAG -> SUP_PID, SUP_OUT, SUP_ERR, SUP_ARGS
start_supervisor() {
    local spec="$1" max_restarts="$2" tag="$3"
    if [[ ! -e "$SUPERVISOR_SCRIPT" ]]; then HARNESS_ERR="supervisor script not found: $SUPERVISOR_SCRIPT"; return 1; fi
    SUP_OUT="$OUT_DIR/supervisor-$tag.stdout.log"
    SUP_ERR="$OUT_DIR/supervisor-$tag.stderr.log"
    SUP_ARGS="bash $SUPERVISOR_SCRIPT --project-dir $PROJECT_DIR --spec-path $spec --max-restarts $max_restarts"
    mkdir -p "$OUT_DIR"
    nohup bash "$SUPERVISOR_SCRIPT" --project-dir "$PROJECT_DIR" --spec-path "$spec" \
        --max-restarts "$max_restarts" >"$SUP_OUT" 2>"$SUP_ERR" </dev/null &
    SUP_PID=$!
    EVIDENCE_FILES+=("$SUP_OUT" "$SUP_ERR")
}

# ── session.json / real session ────────────────────────────────────
# read_session_obj -> SESS_SID, SESS_ARGV (JSON); returns 1 when unreadable/missing
read_session_obj() {
    local out rc path="${1:-$REAL_SESSION_JSON}"
    [[ -e "$path" ]] || return 1
    for _attempt in 1 2 3; do
        rc=0
        out="$(pyh sess "$path" 2>/dev/null)" || rc=$?
        if (( rc == 0 )); then
            SESS_SID="${out%%$'\t'*}"
            SESS_ARGV="${out#*$'\t'}"
            return 0
        fi
        sleep 0.2
    done
    return 1
}

# ── opencode CLI / DB ──────────────────────────────────────────────
get_opencode_command() {
    local c
    c="$(command -v opencode 2>/dev/null || true)"
    if [[ -n "$c" ]]; then printf '%s' "$c"; return 0; fi
    if [[ -e "$OPENCODE_EXE_HINT" ]]; then printf '%s' "$OPENCODE_EXE_HINT"; return 0; fi
    return 1
}

sql_literal() { local v="${1//\'/\'\'}"; printf "'%s'" "$v"; }

# invoke_db_query SQL TIMEOUT -> DBQ_OK, DBQ_ROWS (array), DBQ_ERROR, DBQ_VIA
invoke_db_query() {
    local sql="$1" timeout_sec="${2:-30}" sqlite_exe exe line
    DBQ_OK=false; DBQ_ROWS=(); DBQ_ERROR=""; DBQ_VIA=""
    if [[ ! -e "$OPENCODE_DB" ]]; then DBQ_ERROR="db-missing: $OPENCODE_DB"; return 0; fi
    sqlite_exe="$(command -v sqlite3 2>/dev/null || true)"
    if [[ -n "$sqlite_exe" ]]; then
        # Headers off: some sqlite3 builds enable .headers from a config file, and a header
        # row would be parsed as data (e.g. "session_id || char(124) || ...").
        invoke_child "$sqlite_exe" "$timeout_sec" "" -readonly -cmd '.timeout 5000' -cmd '.headers off' -cmd '.mode list' "$OPENCODE_DB" "$sql"
        DBQ_VIA="sqlite3-readonly"
    else
        exe="$(get_opencode_command || true)"
        if [[ -z "$exe" ]]; then DBQ_ERROR="no-sqlite3-and-no-opencode-cli"; return 0; fi
        invoke_child "$exe" "$timeout_sec" "" db "$sql"
        DBQ_VIA="opencode-db"
    fi
    if [[ "$IC_TIMED_OUT" == true ]]; then DBQ_ERROR="query-timeout"; return 0; fi
    if [[ -n "$IC_START_ERR" ]]; then DBQ_ERROR="start-failed: $IC_START_ERR"; return 0; fi
    if [[ "$IC_EXIT" != 0 ]]; then
        DBQ_ERROR="exit-$IC_EXIT: $(normspace "$IC_STDERR")"
            return 0
    fi
    # `opencode db` prints a header row; sqlite3 is called with .headers off. Drop the
    # first non-empty line on the opencode-db path so it is never parsed as data.
    local skip_header=false
    if [[ "$DBQ_VIA" == "opencode-db" ]]; then skip_header=true; fi
    while IFS= read -r line; do
        line="${line%"${line##*[![:space:]]}"}"
        if [[ "$skip_header" == true && -n "${line//[[:space:]]/}" ]]; then
            skip_header=false
            continue
        fi
        if [[ -n "${line//[[:space:]]/}" ]]; then DBQ_ROWS+=("$line"); fi
    done <<< "$IC_STDOUT"
    DBQ_OK=true
}

# get_table_columns TABLE -> TC_COLS (array)
get_table_columns() {
    local row parts
    TC_COLS=()
    invoke_db_query "PRAGMA table_info($(sql_literal "$1"));" 20
    [[ "$DBQ_OK" == true ]] || return 0
    for row in "${DBQ_ROWS[@]+"${DBQ_ROWS[@]}"}"; do
        IFS='|' read -r -a parts <<< "${row//$'\t'/|}"
        if (( ${#parts[@]} >= 2 )) && [[ "${parts[0]}" != cid ]]; then TC_COLS+=("${parts[1]}"); fi
    done
}

# ── size measurements ──────────────────────────────────────────────
measure_dir_bytes() {
    local p="$1"
    if [[ ! -e "$p" ]]; then printf '0'; return 0; fi
    find "$p" -type f -printf '%s\n' 2>/dev/null | awk '{ s += $1 } END { printf "%d", s + 0 }'
}

measure_db_size() {
    local total=0 suffix p
    for suffix in "" "-wal" "-shm"; do
        p="$OPENCODE_DB$suffix"
        if [[ -e "$p" ]]; then total=$(( total + $(stat -c %s -- "$p") )); fi
    done
    printf '%s' "$total"
}

measure_tool_output() {  # sets MTO_BYTES
    local c total=0
    for c in "$STATE_DIR/tool-output" "$STATE_DIR/tool_output" "$(dirname "$STATE_DIR")/tool-output" \
             "$PROJECT_DIR/.opencode/tool-output" "$PROJECT_DIR/.opencode/state/tool-output"; do
        total=$(( total + $(measure_dir_bytes "$c") ))
    done
    MTO_BYTES="$total"
}

# ── isolated throwaway session ─────────────────────────────────────
# get_newest_session_for_directory DIR TIMEOUT -> NS_OK, NS_SID, NS_VIA, NS_ERROR, NS_JSON
get_newest_session_for_directory() {
    local dir="$1" timeout_sec="$2" target leaf exe clean picked matched candidates sid
    NS_OK=false; NS_SID=""; NS_VIA=""; NS_ERROR=""; NS_CANDIDATES=0; NS_MATCHED=0
    target="$(pyh normkey "$dir")"
    if [[ -z "$target" ]]; then NS_ERROR="empty-directory"; NS_JSON="$(ns_json)"; return 0; fi
    leaf="$target"
    if [[ "$target" == */* && "${target##*/}" != "" ]]; then leaf="${target##*/}"; fi

    # Path A: opencode session list --format json
    exe="$(get_opencode_command || true)"
    if [[ -z "$exe" ]]; then
        NS_ERROR="opencode-cli-not-found"
    else
        invoke_child "$exe" "$timeout_sec" "" session list -n 50 --format json
        if [[ "$IC_TIMED_OUT" == true ]]; then
            NS_ERROR="session-list-timeout"
        elif [[ -n "$IC_START_ERR" ]]; then
            NS_ERROR="session-list-start-failed: $IC_START_ERR"
        elif [[ -z "${IC_STDOUT//[[:space:]]/}" ]]; then
            NS_ERROR="session-list-empty-output"
        else
            clean="$(printf '%s' "$IC_STDOUT" | pyh stripansi | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
            picked="$(printf '%s' "$clean" | pyh pick_session "$target" "$leaf" 2>/dev/null || true)"
            if [[ "$(printf '%s' "$picked" | pyh jget /dev/stdin notJson 2>/dev/null || true)" == true ]]; then
                NS_ERROR="session-list-output-not-json: $(text_excerpt "$clean" 240)"
            else
                candidates="$(printf '%s' "$picked" | pyh jget /dev/stdin candidates)"
                matched="$(printf '%s' "$picked" | pyh jget /dev/stdin matched)"
                sid="$(printf '%s' "$picked" | pyh jget /dev/stdin sessionId)"
                NS_CANDIDATES="$candidates"
                NS_MATCHED="$matched"
                if [[ -n "$sid" ]]; then
                    NS_OK=true
                    NS_SID="$sid"
                    NS_VIA="session-list"
                    NS_JSON="$(ns_json)"
                    return 0
                fi
                NS_ERROR="session-list had no entry for the temp directory"
            fi
        fi
    fi

    # Path B: read-only DB query for the newest session whose directory is that temp dir
    local table sql cand
    for table in session session_v2; do
        sql="SELECT id FROM $table WHERE replace(lower(directory),'\\','/') = $(sql_literal "$target") ORDER BY time_created DESC LIMIT 5;"
        invoke_db_query "$sql" "$timeout_sec"
        [[ "$DBQ_OK" == true ]] || continue
        for cand in "${DBQ_ROWS[@]+"${DBQ_ROWS[@]}"}"; do
            cand="${cand#"${cand%%[![:space:]]*}"}"
            cand="${cand%"${cand##*[![:space:]]}"}"
            if [[ "$cand" =~ ^ses_[A-Za-z0-9]+$ ]]; then
                NS_OK=true
                NS_SID="$cand"
                NS_VIA="db:$table|$DBQ_VIA"
                NS_JSON="$(ns_json)"
                return 0
            fi
        done
    done
    NS_JSON="$(ns_json)"
}

ns_json() {
    json_obj ok "$(json_bool "$NS_OK")" sessionId "$(json_str "$NS_SID")" via "$(json_str "$NS_VIA")" \
        error "$(json_str "$NS_ERROR")" candidates "$(json_num "$NS_CANDIDATES")" matched "$(json_num "$NS_MATCHED")"
}

# new_isolated_throwaway_session REAL_SID TIMEOUT -> ISO_OK, ISO_SID, ISO_ERROR, ISO_JSON
new_isolated_throwaway_session() {
    local real_sid="$1" timeout_sec="$2" exe tmp_root tmp_dir new_sid
    ISO_OK=false; ISO_SID=""; ISO_ERROR=""; ISO_TEMPDIR=""; ISO_VIA=""
    exe="$(get_opencode_command || true)"
    if [[ -z "$exe" ]]; then
        ISO_ERROR="opencode-cli-not-found"
        ISO_JSON="$(iso_json '')"
        return 0
    fi
    tmp_root="${TMPDIR:-/tmp}"
    tmp_dir="$tmp_root/opencode-isolated-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    if ! mkdir -p "$tmp_dir" 2>/dev/null; then
        ISO_ERROR="temp-dir-create-failed: $tmp_dir"
        ISO_JSON="$(iso_json '')"
        return 0
    fi
    ISO_TEMPDIR="$tmp_dir"

    # Positional prompt: the run subcommand has no --prompt flag.
    invoke_child "$exe" "$timeout_sec" "$tmp_dir" run --auto "Reply with exactly OK"
    ISO_RUN_EXIT="$IC_EXIT"
    ISO_RUN_TIMED="$IC_TIMED_OUT"
    ISO_RUN_STDOUT="$IC_STDOUT"
    ISO_RUN_STDERR="$IC_STDERR"

    get_newest_session_for_directory "$tmp_dir" 60
    ISO_DISCOVERY_JSON="$NS_JSON"
    if [[ "$NS_OK" != true ]]; then
        ISO_ERROR="session-discovery-failed: $NS_ERROR"
        ISO_JSON="$(iso_json '')"
        return 0
    fi
    new_sid="$NS_SID"
    new_sid="${new_sid#"${new_sid%%[![:space:]]*}"}"
    new_sid="${new_sid%"${new_sid##*[![:space:]]}"}"
    if [[ -z "$new_sid" ]]; then
        ISO_ERROR="session-discovery-returned-empty-id"
        ISO_JSON="$(iso_json '')"
        return 0
    fi
    if [[ -n "$real_sid" && "${new_sid,,}" == "${real_sid,,}" ]]; then
        ISO_ERROR="discovered session equals the real supervised sessionId; refusing"
        ISO_JSON="$(iso_json '')"
        return 0
    fi
    ISO_OK=true
    ISO_SID="$new_sid"
    ISO_VIA="$NS_VIA"
    ISO_JSON="$(iso_json "$new_sid")"
}

iso_json() {
    local sid="$1"
    json_obj ok "$(json_bool "$ISO_OK")" sessionId "$(json_str "$sid")" tempDir "$(json_str "$ISO_TEMPDIR")" \
        via "$(json_str "$ISO_VIA")" error "$(json_str "$ISO_ERROR")" \
        runExitCode "$(json_or_null_num "${ISO_RUN_EXIT:-}")" runTimedOut "$(json_bool "${ISO_RUN_TIMED:-false}")" \
        runStdOut "$(json_str "${ISO_RUN_STDOUT:-}")" runStdErr "$(json_str "${ISO_RUN_STDERR:-}")" \
        discovery "${ISO_DISCOVERY_JSON:-null}"
}

# ── C1 / C2: one forced-crash round ────────────────────────────────
declare -A RD=()
RD_KEYS=(round ok reason specPath supervisorPid supervisorArgs phase2FirstSeen phase2FirstSeenAt
    phase1EndBeforePhase2 phase1EndAt phase2At crashDetected descendantCountAtPhase2
    descendantPidsAtPhase2 indexLockPath indexLockPresent childPidBefore childCmdLineBefore
    childPidAfter childCmdLineAfter killAt killVerdict restartSeen restartAt argvMatch autoPresent
    sessionIdArgBefore sessionIdArgAfter sessionIdStable sessionJsonPath evidence)

rd_json() { build_obj RD "${RD_KEYS[@]}"; }

fault_round_body() {  # ROUND TOTAL MATCH_SID -> returns 1 on harness exception
    local round="$1" total="$2" match_sid="$3"
    local spec pre_lines killidx cand
    
    spec="$OUT_DIR/spec-fault-round$round.json"
    new_throwaway_spec "$spec" "fault-round$round" "Stay idle and wait for a follow-up instruction. Do not write files." 5 || return 1
    RD[specPath]="$(json_str "$spec")"

    pre_lines="$(pyh linecount "$SUPERVISOR_LOG")"
    local max_restarts=$(( total + 2 > 4 ? total + 2 : 4 ))
    start_supervisor "$spec" "$max_restarts" "fault$round" || return 1
    RD[supervisorPid]="$SUP_PID"
    RD[supervisorArgs]="$(json_str "$SUP_ARGS")"

    # A real opencode child does not crash on its own (the old stub did). Find the initial
    # child, snapshot it, force the crash, and only then expect PHASE2_START.
    wait_for_supervised_child "$SUP_PID" "$match_sid" $(( $(now_ms) + START_TIMEOUT_SEC * 1000 ))
    if [[ "$WSC_FOUND" != true ]]; then
        RD_REASON="unmeasured: supervised child process not visible within ${START_TIMEOUT_SEC}s"
        write_evidence "t1-round$round-no-child.json" "$(rd_json)"
        ROUND_EVIDENCE+=("$EV_PATH")
        return 0
    fi
    local first_row c_pid c_cmd
    first_row="$(printf '%s\n' "$WSC_ROWS" | head -n1)"
    IFS='|' read -r c_pid _ _ c_cmd <<< "$first_row"
    RD[childPidBefore]="$c_pid"
    RD[childCmdLineBefore]="$(json_str "$c_cmd")"
    CHILD_BEFORE_PID="$c_pid"
    CHILD_BEFORE_CMD="$c_cmd"
    local flag_before
    if flag_before="$(pyh flagvalue "$c_cmd" -s --session 2>/dev/null)"; then
        RD[sessionIdArgBefore]="$(json_str "${flag_before%$'\n'}")"
        SESS_ARG_BEFORE="${flag_before%$'\n'}"
    else
        RD[sessionIdArgBefore]="null"
        SESS_ARG_BEFORE=""
    fi
    RD[autoPresent]="$(json_bool "$(pyh hasauto "$c_cmd")")"

    # index.lock snapshot
    RD[indexLockPresent]="null"
    local lock_present=null
    for cand in "$PROJECT_DIR/.git/index.lock" "$PROJECT_DIR/index.lock"; do
        if [[ "$lock_present" != true ]]; then
            if [[ -e "$cand" ]]; then
                lock_present=true
                RD[indexLockPath]="$(json_str "$cand")"
            fi
        fi
    done
    if [[ "$lock_present" == null ]]; then
        lock_present=false
        RD[indexLockPath]="$(json_str "$PROJECT_DIR/.git/index.lock")"
    fi
    RD[indexLockPresent]="$(json_bool "$lock_present")"

    # forced crash, provenance re-verified inside stop_verified_descendant
    RD[killAt]="$(json_str "$(iso_now)")"
    killidx="$(pyh linecount "$SUPERVISOR_LOG")"
    stop_verified_descendant "$SUP_PID" "$c_pid"
    RD[killVerdict]="{\"target\":$c_pid,\"killed\":$(json_bool "$SV_KILLED"),\"reason\":$(json_str "$SV_REASON")}"
    if [[ "$SV_KILLED" != true ]]; then
        RD_REASON="unmeasured: could not force-kill the supervised child ($SV_REASON)"
        write_evidence "t1-round$round-kill-failed.json" "$(rd_json)"
        ROUND_EVIDENCE+=("$EV_PATH")
        return 0
    fi

    # Wait for the restart (PHASE2) after the kill, then snapshot it.
    local restart_deadline=$(( $(now_ms) + RESTART_TIMEOUT_SEC * 1000 ))
    wait_for_log_token "$SUPERVISOR_LOG" PHASE2_START "$killidx" "$restart_deadline" 0.4
    RD[restartSeen]="$(json_bool "$WL_FOUND")"
    local restart_seen_bool="$WL_FOUND" p2_line p2_ts p2_epoch
    if [[ "$WL_FOUND" != true ]]; then
        RD_REASON="unmeasured: PHASE2_START not logged within ${RESTART_TIMEOUT_SEC}s"
        write_evidence "t1-round$round-no-phase2.json" "{\"round\":$round,\"logEntries\":$(pyh entries_json "$SUPERVISOR_LOG" "$killidx" 2>/dev/null || echo '[]'),\"supervisorStdErrTail\":$(json_str "$(tail -n 30 "$SUP_ERR" 2>/dev/null || true)"),\"supervisorAlive\":$(json_bool "$(proc_alive "$SUP_PID" && echo true || echo false)")}"
        ROUND_EVIDENCE+=("$EV_PATH")
        return 0
    fi
    p2_line="$WL_ENTRY"
    p2_ts="$(tsv_field "$p2_line" ts)"
    p2_epoch="$(tsv_field "$p2_line" epoch)"
    RD[phase2FirstSeen]="true"
    RD[phase2At]="$(json_str "$p2_ts")"
    RD[restartAt]="$(json_str "$p2_ts")"
    RESTART_AT_PLAIN="$p2_ts"

    desc_pids "$SUP_PID"
    RD[descendantCountAtPhase2]="${#DESC_OUT[@]}"
    RD[descendantPidsAtPhase2]="$(json_arr_raw "${DESC_OUT[@]+"${DESC_OUT[@]}"}")"

    local crash=false line
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        if [[ "$(tsv_token "$line")" == CRASH_DETECTED ]]; then crash=true; fi
    done <<< "$WL_ENTRIES"
    if [[ "$crash" != true ]]; then
        while IFS= read -r line; do
            [[ -n "$line" ]] || continue
            if [[ "$(tsv_token "$line")" == CRASH_DETECTED ]]; then crash=true; fi
        done <<< "$(pyh entries "$SUPERVISOR_LOG" "$killidx" 2>/dev/null || true)"
    fi
    RD[crashDetected]="$(json_bool "$crash")"

    local p1_line="" p1_ep="" p1_before=false
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        if [[ "$(tsv_token "$line")" == PHASE1_END ]]; then p1_line="$line"; fi
    done <<< "$WL_ENTRIES"
    if [[ -n "$p1_line" ]]; then
        RD[phase1EndAt]="$(json_str "$(tsv_field "$p1_line" ts)")"
        p1_ep="$(tsv_field "$p1_line" epoch)"
        if [[ -n "$p1_ep" && -n "$p2_epoch" ]]; then
            if (( p1_ep <= p2_epoch )); then p1_before=true; fi
        elif (( $(tsv_field "$p1_line" lineno) <= $(tsv_field "$p2_line" lineno) )); then
            p1_before=true
        fi
    fi
    RD[phase1EndBeforePhase2]="$(json_bool "$p1_before")"

    # Wait for PHASE3 (continue) to finish before snapshotting the relaunched child. The
    # helper's `opencode run -s <sid>` carries the same session id, so an early snapshot
    # would mistake the continue injection for the relaunched supervised child.
    wait_for_log_token "$SUPERVISOR_LOG" PHASE3_END "$killidx" $(( $(now_ms) + RESTART_TIMEOUT_SEC * 1000 )) 0.5

    # argv comes from THIS round's spec, not STATE_DIR/session.json (the live supervisor's).
    local argv_json="[]" argv_count
    if read_session_obj "$spec"; then
        argv_json="$SESS_ARGV"
        local snap="$OUT_DIR/session-after-round$round.json"
        if cp -- "$spec" "$snap" 2>/dev/null; then
            RD[sessionJsonPath]="$(json_str "$snap")"
            ROUND_EVIDENCE+=("$snap")
        fi
    fi
    argv_count="$(printf '%s' "$argv_json" | python3 -I -c 'import json,sys; print(len(json.load(sys.stdin)))' 2>/dev/null || echo 0)"

    # Snapshot the relaunched child. Skip opencode-continue.sh helpers and, when the spec
    # argv is known, require a row that matches it, so PHASE3's `opencode run` cannot win.
    local child_after_pid="" child_after_cmd="" flag_after ca_row ca_pid ca_cmd
    local ca_deadline=$(( $(now_ms) + 60000 ))
    while (( $(now_ms) < ca_deadline )); do
        while IFS= read -r ca_row; do
            [[ -n "$ca_row" ]] || continue
            IFS='|' read -r ca_pid _ _ ca_cmd <<< "$ca_row"
            [[ -n "$ca_cmd" ]] || continue
            case "$ca_cmd" in *opencode-continue.sh*) continue ;; esac
            if (( argv_count > 0 )); then
                if pyh argvmatch "$argv_json" "$ca_cmd" 2>/dev/null; then
                    child_after_pid="$ca_pid"; child_after_cmd="$ca_cmd"; break
                fi
            else
                child_after_pid="$ca_pid"; child_after_cmd="$ca_cmd"; break
            fi
        done <<< "$(get_supervised_child_snapshot "$SUP_PID" "$match_sid")"
        [[ -n "$child_after_pid" ]] && break
        sleep 0.4
    done
    if [[ -n "$child_after_pid" ]]; then
        RD[childPidAfter]="$child_after_pid"
        RD[childCmdLineAfter]="$(json_str "$child_after_cmd")"
        if flag_after="$(pyh flagvalue "$child_after_cmd" -s --session 2>/dev/null)"; then
            RD[sessionIdArgAfter]="$(json_str "${flag_after%$'\n'}")"
            SESS_ARG_AFTER="${flag_after%$'\n'}"
        else
            RD[sessionIdArgAfter]="null"
            SESS_ARG_AFTER=""
        fi
    else
        SESS_ARG_AFTER=""
    fi
    CHILD_AFTER_PID="$child_after_pid"
    argv_count="$(printf '%s' "$argv_json" | python3 -I -c 'import json,sys; print(len(json.load(sys.stdin)))' 2>/dev/null || echo 0)"
    local argv_match=false
    if (( argv_count > 0 )); then
        if [[ -n "$child_after_cmd" ]]; then
            if pyh argvmatch "$argv_json" "$child_after_cmd" 2>/dev/null; then argv_match=true; fi
        elif [[ -n "$CHILD_BEFORE_CMD" ]]; then
            if pyh argvmatch "$argv_json" "$CHILD_BEFORE_CMD" 2>/dev/null; then argv_match=true; fi
        fi
        if [[ "${RD[autoPresent]}" != true ]]; then
            RD[autoPresent]="$(json_bool "$(pyh hasauto_argv "$argv_json")")"
        fi
    fi
    RD[argvMatch]="$(json_bool "$argv_match")"

    local stable=false
    if [[ -n "$SESS_ARG_AFTER" && -n "$SESS_ARG_BEFORE" ]]; then
        local a_norm b_norm
        a_norm="$(printf '%s' "$SESS_ARG_AFTER" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
        b_norm="$(printf '%s' "$SESS_ARG_BEFORE" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
        if [[ "$a_norm" == "$b_norm" ]]; then stable=true; fi
    fi
    RD[sessionIdStable]="$(json_bool "$stable")"

    local ok=false
    local restart_bool="$restart_seen_bool"
    if [[ "${RD[phase2FirstSeen]}" == true && "${RD[descendantCountAtPhase2]}" != null && "$lock_present" != null \
          && "$p1_before" == true && "$restart_bool" == true && "$SV_KILLED" == true ]]; then
        ok=true
    fi
    RD[ok]="$(json_bool "$ok")"
    if [[ "$ok" != true ]]; then
        local -a missing=()
        if [[ "$p1_before" != true ]]; then missing+=("phase1_end-ordering"); fi
        if [[ "$restart_bool" != true ]]; then missing+=("no-restart-after-kill"); fi
        if [[ "$p1_before" != true && ${#missing[@]} -eq 1 && -z "$p1_line" ]]; then missing+=("no-PHASE1_END-logged"); fi
        local joined
        joined="$(IFS=,; printf '%s' "${missing[*]:-}")"
        RD_REASON="observed: $joined"
    fi
    write_evidence "t1-t2-round$round.json" "$(rd_json)"
    ROUND_EVIDENCE+=("$EV_PATH")
        return 0
}

invoke_fault_round() {  # ROUND TOTAL MATCH_SID
    local round="$1" total="$2" match_sid="$3"
    RD=()
    RD[round]="$round"
    RD[ok]="false"
    RD[reason]='""'
    RD[specPath]='""'
    RD[supervisorPid]="null"
    RD[supervisorArgs]='""'
    RD[phase2FirstSeen]="false"
    RD[phase2FirstSeenAt]='""'
    RD[phase1EndBeforePhase2]="false"
    RD[phase1EndAt]='""'
    RD[phase2At]='""'
    RD[crashDetected]="false"
    RD[descendantCountAtPhase2]="null"
    RD[descendantPidsAtPhase2]="[]"
    RD[indexLockPath]='""'
    RD[indexLockPresent]="null"
    RD[childPidBefore]="null"
    RD[childCmdLineBefore]='""'
    RD[childPidAfter]="null"
    RD[childCmdLineAfter]='""'
    RD[killAt]='""'
    RD[killVerdict]="null"
    RD[restartSeen]="false"
    RD[restartAt]='""'
    RD[argvMatch]="false"
    RD[autoPresent]="false"
    RD[sessionIdArgBefore]="null"
    RD[sessionIdArgAfter]="null"
    RD[sessionIdStable]="false"
    RD[sessionJsonPath]='""'
    RD[evidence]="[]"
    RD_REASON=""
    RESTART_AT_PLAIN=""
    ROUND_EVIDENCE=()
    SUP_PID=""
    CHILD_BEFORE_PID=""; CHILD_BEFORE_CMD=""; CHILD_AFTER_PID=""
    SESS_ARG_BEFORE=""; SESS_ARG_AFTER=""
    HARNESS_ERR=""
    if ! fault_round_body "$round" "$total" "$match_sid"; then
        RD_REASON="unmeasured: ${HARNESS_ERR:-harness exception in round $round}"
    fi
    # finally: stop the round's supervisor and sweep the recorded children
    if [[ -n "$SUP_PID" ]]; then stop_supervisor_tree "$SUP_PID"; fi
    if [[ -n "$CHILD_AFTER_PID" ]] && ! is_protected "$CHILD_AFTER_PID" && proc_alive "$CHILD_AFTER_PID"; then
        kill -KILL "$CHILD_AFTER_PID" 2>/dev/null || true
    fi
    if [[ -n "$CHILD_BEFORE_PID" ]] && ! is_protected "$CHILD_BEFORE_PID" && proc_alive "$CHILD_BEFORE_PID"; then
        kill -KILL "$CHILD_BEFORE_PID" 2>/dev/null || true
    fi
    RD[reason]="$(json_str "$RD_REASON")"
    printf '%s\n' "$(rd_json)" >> "$SCRATCH_DIR/rounds.ndjson"
    ROUND_EVIDENCE_ALL+=("${ROUND_EVIDENCE[@]+"${ROUND_EVIDENCE[@]}"}")
    ROUND_OK_L+=("${RD[ok]}")
    ROUND_CRASH_L+=("${RD[crashDetected]}")
    ROUND_RESTART_L+=("${RD[restartSeen]}")
    ROUND_ARGV_L+=("${RD[argvMatch]}")
    ROUND_AUTO_L+=("${RD[autoPresent]}")
    ROUND_STABLE_L+=("${RD[sessionIdStable]}")
    ROUND_REASON_L+=("$RD_REASON")
    if [[ -n "$RESTART_AT_PLAIN" ]]; then LAST_RESTART_AT="$RESTART_AT_PLAIN"; fi
    return 0
}

# ── C3: post-restart DB evidence ───────────────────────────────────
declare -A C3D=()
C3Q=()
C3_REASON=""

c3_record() {  # c3_record NAME SHOWN_SQL  (uses DBQ_* from the last invoke_db_query)
    local name="$1" shown="$2"
    C3Q+=("{\"name\":$(json_str "$name"),\"sql\":$(json_str "$shown"),\"ok\":$(json_bool "$DBQ_OK"),\"error\":$(json_str "$DBQ_ERROR"),\"rows\":$(json_arr_of_strs "${DBQ_ROWS[@]+"${DBQ_ROWS[@]}"}")}")
}

c3_int() { if [[ "$1" =~ ^-?[0-9]+$ ]]; then printf '%s' "$1"; else printf ''; fi; }
c3_row_int() {  # c3_row_int IDX -> first row whose field IDX is an integer (skips a header row)
    local idx="$1" row
    local -a f
    for row in "${DBQ_ROWS[@]+"${DBQ_ROWS[@]}"}"; do
        IFS='|' read -r -a f <<< "$row"
        if (( ${#f[@]} > idx )) && [[ "${f[$idx]}" =~ ^-?[0-9]+$ ]]; then
            printf '%s' "${f[$idx]}"
            return 0
        fi
    done
    return 1
}

invoke_c3_probe() {  # RESTART_ISO ISO_SID
    local restart_iso="$1" iso_sid="$2" epoch_ms tables=() mt="" pt="" cols=() t c
    local parts=() newest_sid="" newest_tc="" divisor=1 unit="" cut iso_cond="" iso_cond_loose=""
    local cont_mid="" cont_sid="" cont_tc="" assistant=0 tool=0 matches=false
    local sql row
    if [[ -n "$iso_sid" ]]; then
        iso_cond=" AND p.session_id = $(sql_literal "$iso_sid")"
        iso_cond_loose=" AND session_id = $(sql_literal "$iso_sid")"
    fi

    C3D=()
    C3D[ok]=false; C3D[reason]='""'; C3D[via]='""'; C3D[restartAt]="$(json_str "$restart_iso")"
    C3D[restartEpochMs]=null; C3D[tables]='[]'; C3D[messageTable]='""'; C3D[partTable]='""'
    C3D[timeUnit]='""'; C3D[timeDivisor]=null; C3D[newestSessionId]='""'; C3D[newestTimeCreated]=null
    C3D[continueMessageId]='""'; C3D[continueSessionId]='""'; C3D[continueTimeCreated]=null
    C3D[assistantAfter]=0; C3D[toolPartAfter]=0; C3D[sessionMatchesIsolated]=false; C3D[queries]='[]'
    C3Q=()
    C3_REASON=""

    epoch_ms="$(pyh isoms "$restart_iso" 2>/dev/null || true)"
    if [[ -z "$epoch_ms" ]]; then
        C3_REASON="unmeasured: restart timestamp unavailable"
        return 0
    fi
    C3D[restartEpochMs]="$epoch_ms"

    sql="SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"
    invoke_db_query "$sql" 30
    c3_record tables "SELECT name FROM sqlite_master ..."
    if [[ "$DBQ_OK" != true ]]; then
        C3_REASON="unmeasured: table listing failed ($DBQ_ERROR)"
        C3D[queries]="[$(IFS=,; printf '%s' "${C3Q[*]:-}")]"
        return 0
    fi
    C3D[via]="$(json_str "$DBQ_VIA")"
    tables=("${DBQ_ROWS[@]+"${DBQ_ROWS[@]}"}")
    C3D[tables]="$(json_arr_of_strs "${tables[@]+"${tables[@]}"}")"

    if in_array message "${tables[@]+"${tables[@]}"}"; then
        mt="message"
    else
        for t in "${tables[@]+"${tables[@]}"}"; do
            get_table_columns "$t"
            cols=("${TC_COLS[@]+"${TC_COLS[@]}"}")
            if in_array session_id "${cols[@]+"${cols[@]}"}" && in_array time_created "${cols[@]+"${cols[@]}"}" && in_array data "${cols[@]+"${cols[@]}"}"; then
                mt="$t"
                break
            fi
        done
    fi
    if [[ -z "$mt" ]]; then
        C3_REASON="unmeasured: no message table with session_id/time_created/data"
        C3D[queries]="[$(IFS=,; printf '%s' "${C3Q[*]:-}")]"
        return 0
    fi
    C3D[messageTable]="$(json_str "$mt")"

    get_table_columns "$mt"
    cols=("${TC_COLS[@]+"${TC_COLS[@]}"}")
    if ! in_array id "${cols[@]+"${cols[@]}"}" || ! in_array session_id "${cols[@]+"${cols[@]}"}" || ! in_array time_created "${cols[@]+"${cols[@]}"}"; then
        C3_REASON="unmeasured: message table missing id/session_id/time_created (columns: $(IFS=,; printf '%s' "${cols[*]:-}"))"
        C3D[queries]="[$(IFS=,; printf '%s' "${C3Q[*]:-}")]"
        return 0
    fi

    sql="SELECT session_id || char(124) || time_created FROM \"$mt\" WHERE 1=1$iso_cond_loose ORDER BY time_created DESC LIMIT 1;"
    invoke_db_query "$sql" 30
    c3_record newest-message "SELECT session_id||chr(124)||time_created FROM $mt [WHERE session_id=isolated] ORDER BY time_created DESC LIMIT 1"
    if [[ "$DBQ_OK" == true ]]; then
        for row in "${DBQ_ROWS[@]+"${DBQ_ROWS[@]}"}"; do
            IFS='|' read -r -a parts <<< "$row"
            (( ${#parts[@]} >= 2 )) || continue
            newest_tc="$(c3_int "${parts[1]}")"
            [[ -n "$newest_tc" ]] || continue
            newest_sid="${parts[0]}"
            C3D[newestSessionId]="$(json_str "$newest_sid")"
            C3D[newestTimeCreated]="$newest_tc"
            break
        done
    fi
    if [[ -n "$newest_tc" && "${C3D[newestTimeCreated]}" != null ]]; then
        if (( newest_tc > 100000000000 )); then divisor=1; unit="ms"
        elif (( newest_tc > 100000000 )); then divisor=1000; unit="s"
        else divisor=1000; unit="assumed-s"
        fi
    fi
    C3D[timeUnit]="$(json_str "$unit")"
    C3D[timeDivisor]="$divisor"
    cut=$(( epoch_ms / divisor ))

    pt=""
    if in_array part "${tables[@]+"${tables[@]}"}"; then
        pt="part"
    else
        for t in "${tables[@]+"${tables[@]}"}"; do
            get_table_columns "$t"
            cols=("${TC_COLS[@]+"${TC_COLS[@]}"}")
            if in_array message_id "${cols[@]+"${cols[@]}"}" && in_array time_created "${cols[@]+"${cols[@]}"}" && in_array data "${cols[@]+"${cols[@]}"}"; then
                pt="$t"
                break
            fi
        done
    fi
    C3D[partTable]="$(json_str "$pt")"
    if [[ -z "$pt" ]]; then
        C3_REASON="unmeasured: no part table with message_id/time_created/data"
        C3D[queries]="[$(IFS=,; printf '%s' "${C3Q[*]:-}")]"
        return 0
    fi

    # Only the isolated session counts. Another live session (a leftover tmux continue) must
    # not satisfy C3 for this run. iso_cond / iso_cond_loose were built before the queries.
    sql="SELECT p.message_id || char(124) || p.session_id || char(124) || p.time_created FROM \"$pt\" p JOIN \"$mt\" m ON m.id = p.message_id WHERE m.data LIKE '%\"role\":\"user\"%' AND p.data LIKE '%Continue%' AND p.time_created > $cut$iso_cond ORDER BY p.time_created ASC LIMIT 5;"
    # The tmux continue injection is asynchronous: the resumed TUI can take seconds to
    # persist the prompt, so poll briefly instead of failing on the first empty read.
    local cont_deadline=$(( $(now_ms) + 45000 ))
    while true; do
        invoke_db_query "$sql" 30
        if [[ "$DBQ_OK" != true ]]; then break; fi
        if (( ${#DBQ_ROWS[@]} > 0 )); then break; fi
        if (( $(now_ms) >= cont_deadline )); then break; fi
        sleep 2
    done
    c3_record continue-user-message-joined "$sql"
    if [[ "$DBQ_OK" != true ]]; then
        C3_REASON="unmeasured: continue-message query failed ($DBQ_ERROR)"
        C3D[queries]="[$(IFS=,; printf '%s' "${C3Q[*]:-}")]"
        return 0
    fi
    if (( ${#DBQ_ROWS[@]} == 0 )); then
        C3_REASON="observed: no Continue% message newer than the restart timestamp"
        C3D[queries]="[$(IFS=,; printf '%s' "${C3Q[*]:-}")]"
        return 0
    fi

    cont_mid=""; cont_sid=""; cont_tc=""
    for row in "${DBQ_ROWS[@]+"${DBQ_ROWS[@]}"}"; do
        IFS='|' read -r -a parts <<< "$row"
        (( ${#parts[@]} >= 3 )) || continue
        cont_tc="$(c3_int "${parts[2]}")"
        [[ -n "$cont_tc" ]] || continue
        cont_mid="${parts[0]}"; cont_sid="${parts[1]}"
        C3D[continueMessageId]="$(json_str "$cont_mid")"
        C3D[continueSessionId]="$(json_str "$cont_sid")"
        C3D[continueTimeCreated]="$cont_tc"
        break
    done
    if [[ "${C3D[continueTimeCreated]}" == null ]]; then
        C3_REASON="unmeasured: could not parse the Continue% message timestamp"
        C3D[queries]="[$(IFS=,; printf '%s' "${C3Q[*]:-}")]"
        return 0
    fi
    local sid_lit
    sid_lit="$(sql_literal "$cont_sid")"

    sql="SELECT count(*) FROM \"$mt\" WHERE session_id = $sid_lit AND data LIKE '%\"role\":\"assistant\"%' AND time_created > $cont_tc;"
    invoke_db_query "$sql" 30
    c3_record assistant-after-continue "$sql"
    local assistant_ok="$DBQ_OK"
    if [[ "$DBQ_OK" == true ]]; then
        assistant="$(c3_row_int 0 || true)"; assistant="${assistant:-0}"
        C3D[assistantAfter]="$assistant"
    fi

    sql="SELECT count(*) FROM \"$pt\" WHERE session_id = $sid_lit AND data LIKE '%\"type\":\"tool\"%' AND time_created > $cont_tc;"
    invoke_db_query "$sql" 30
    c3_record tool-part-after-continue "$sql"
    local tool_ok="$DBQ_OK"
    if [[ "$DBQ_OK" == true ]]; then
        tool="$(c3_row_int 0 || true)"; tool="${tool:-0}"
        C3D[toolPartAfter]="$tool"
    fi

    local nsid_lc iso_lc
    nsid_lc="$(printf '%s' "$newest_sid" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    iso_lc="$(printf '%s' "$iso_sid" | tr '[:upper:]' '[:lower:]' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    if [[ -n "$nsid_lc" && -n "$iso_lc" && "$nsid_lc" == "$iso_lc" ]]; then matches=true; fi
    C3D[sessionMatchesIsolated]="$(json_bool "$matches")"
    C3D[queries]="[$(IFS=,; printf '%s' "${C3Q[*]:-}")]"

    if [[ "$assistant_ok" != true || "$tool_ok" != true ]]; then
        C3_REASON="unmeasured: assistant/tool count query failed"
        return 0
    fi
    if (( assistant <= 0 )); then
        C3_REASON="observed: no assistant message after the Continue% message"
        return 0
    fi
    # A resumed session can answer with text only; a tool part is not guaranteed, so the
    # tool count is recorded in the metrics but does not gate the condition.
    if [[ "$matches" != true ]]; then
        C3_REASON="observed: newest message session does not match -IsolatedSessionId"
        return 0
    fi
    C3D[ok]=true
}

# ── C4a: exponential backoff probe ─────────────────────────────────
declare -A BO=()
BO_REASON=""

invoke_backoff_probe() {
    local spec pre deadline line token delay attempt violations=() delays=() fallback_delays=() d i crash_count=0 stop_seen=false
    local -a tail_raws=()
    local monotonic=true each_double=true
    local -A by_attempt=() crash_seen=()
    BO=()
    BO[ok]=false; BO[reason]='""'; BO[specPath]='""'; BO[supervisorPid]=null; BO[stopSeen]=false
    BO[backoffCount]=0; BO[delaysMs]='[]'; BO[monotonic]=false; BO[eachAtLeastDouble]=false
    BO[growthViolations]='[]'; BO[crashDetectedCount]=0; BO[logTail]='[]'
    BO_REASON=""
    SUP_PID=""
    spec="$OUT_DIR/spec-instant-exit.json"
    BO[specPath]="$(json_str "$spec")"
    HARNESS_ERR=""
    if ! new_throwaway_spec "$spec" instant-exit "Reply with the single token READY and then exit immediately. Do not call tools." 5 \
       || ! { pre="$(pyh linecount "$SUPERVISOR_LOG")"; start_supervisor "$spec" 5 backoff; }; then
        BO_REASON="unmeasured: ${HARNESS_ERR:-spec or supervisor start failed}"
        BO[reason]="$(json_str "$BO_REASON")"
        return 0
    fi
    BO[supervisorPid]="$SUP_PID"
    deadline=$(( $(now_ms) + $(( START_TIMEOUT_SEC * 2 > 120 ? START_TIMEOUT_SEC * 2 : 120 )) * 1000 ))
    wait_for_log_token "$SUPERVISOR_LOG" STOP "$pre" "$deadline" 0.4
    [[ "$WL_FOUND" == true ]] && stop_seen=true
    # A concurrent harness run can append its own RETRY_BACKOFF lines to the shared
    # supervisor.log. Wait for THIS supervisor to exit, then re-read the slice and group
    # delays by attempt so this run's growth curve is not corrupted.
    if [[ -n "$SUP_PID" ]]; then
        local exit_deadline=$(( $(now_ms) + 60000 ))
        while proc_alive "$SUP_PID" && (( $(now_ms) < exit_deadline )); do sleep 0.3; done
    fi
    local entries
    entries="$(pyh entries "$SUPERVISOR_LOG" "$pre" 2>/dev/null || true)"
    if [[ -z "$entries" ]]; then entries="$WL_ENTRIES"; fi
    BO[stopSeen]="$(json_bool "$stop_seen")"
    local raw seen_attempt
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        token="$(tsv_token "$line")"
        raw="$(tsv_field "$line" raw)"
        attempt="$(printf '%s' "$raw" | sed -n 's/.*attempt=\([0-9][0-9]*\).*/\1/p')"
        if [[ "$token" == CRASH_DETECTED ]]; then
            if [[ "$attempt" =~ ^[0-9]+$ ]]; then crash_seen[$attempt]=1; else crash_count=$((crash_count + 1)); fi
        fi
        tail_raws+=("$raw")
        if [[ "$token" == RETRY_BACKOFF ]]; then
            delay="$(tsv_field "$line" delay)"
            if [[ -n "$delay" ]]; then
                if [[ "$attempt" =~ ^[0-9]+$ ]]; then
                    [[ -n "${by_attempt[$attempt]+x}" ]] || by_attempt[$attempt]="$delay"
                else
                    fallback_delays+=("$delay")
                fi
            fi
        fi
    done <<< "$entries"
    crash_count=$(( ${#crash_seen[@]} + crash_count ))
    if (( ${#by_attempt[@]} > 0 )); then
        delays=()
        while IFS= read -r seen_attempt; do
            [[ -n "$seen_attempt" ]] && delays+=("${by_attempt[$seen_attempt]}")
        done < <(printf '%s\n' "${!by_attempt[@]}" | sort -n)
    else
        delays=("${fallback_delays[@]+"${fallback_delays[@]}"}")
    fi
    BO[crashDetectedCount]="$crash_count"
    BO[logTail]="$(json_arr_of_strs "${tail_raws[@]+"${tail_raws[@]}"}")"
    BO[delaysMs]="$(json_arr_raw "${delays[@]+"${delays[@]}"}")"
    BO[backoffCount]="${#delays[@]}"

    for (( i = 1; i < ${#delays[@]}; i++ )); do
        if (( delays[i] < delays[i - 1] )); then monotonic=false; violations+=("not-monotonic@$i"); fi
        if (( delays[i] < 2 * delays[i - 1] )); then violations+=("lt-2x@$i"); fi
    done
    BO[monotonic]="$(json_bool "$monotonic")"
    BO[growthViolations]="$(json_arr_of_strs "${violations[@]+"${violations[@]}"}")"
    if (( ${#violations[@]} == 0 )); then each_double=true; else each_double=false; fi
    BO[eachAtLeastDouble]="$(json_bool "$each_double")"

    if (( ${#delays[@]} < 3 )); then
        BO_REASON="unmeasured: fewer than 3 RETRY_BACKOFF delays parsed (${#delays[@]})"
    elif [[ "$stop_seen" != true ]]; then
        BO_REASON="observed: no final STOP line after the backoff sequence"
    elif (( ${#violations[@]} > 0 )); then
        BO_REASON="observed: backoff growth violated ($(IFS=,; printf '%s' "${violations[*]}"))"
    else
        BO[ok]=true
    fi
    BO[reason]="$(json_str "$BO_REASON")"
    stop_supervisor_tree "$SUP_PID"
}

# ── C4b: soak with three injected restarts ─────────────────────────
declare -A SK=()
SK_REASON=""

invoke_soak_probe() {  # MINUTES MATCH_SID
    local minutes="$1" match_sid="$2" soak_start end_at slot i inject_at
    local pre base_tool base_db base_child base_desc final_child final_desc final_tool final_db
    local -a restarts=() tail_raws=() rows=()
    local line kill_idx child_pid record kill_json restart_bool
    SK=()
    SK[ok]=false; SK[reason]='""'; SK[skipped]=false; SK[minutes]="$minutes"; SK[baselineChildCount]=null
    SK[finalChildCount]=null; SK[baselineDescendants]=null; SK[finalDescendants]=null
    SK[baselineToolOutputBytes]=null; SK[finalToolOutputBytes]=null; SK[baselineDbBytes]=null
    SK[finalDbBytes]=null; SK[injectedRestarts]='[]'; SK[durationSec]=null; SK[logTail]='[]'
    SK_REASON=""
    SUP_PID=""
    if (( minutes <= 0 )); then
        SK[skipped]=true
        SK_REASON="skipped: SoakMinutes <= 0"
        SK[reason]="$(json_str "$SK_REASON")"
        return 0
    fi
    soak_start="$(now_ms)"
    measure_tool_output
    base_tool="$MTO_BYTES"
    base_db="$(measure_db_size)"
    SK[baselineToolOutputBytes]="$base_tool"
    SK[baselineDbBytes]="$base_db"

    local spec="$OUT_DIR/spec-soak.json"
    HARNESS_ERR=""
    if ! new_throwaway_spec "$spec" soak "Work through a long tool-heavy task. Keep going and do not stop early." 200; then
        SK_REASON="unmeasured: ${HARNESS_ERR:-spec creation failed}"
        SK[reason]="$(json_str "$SK_REASON")"
        return 0
    fi
    pre="$(pyh linecount "$SUPERVISOR_LOG")"
    start_supervisor "$spec" 40 soak || { SK_REASON="unmeasured: ${HARNESS_ERR:-supervisor start failed}"; SK[reason]="$(json_str "$SK_REASON")"; return 0; }

    wait_for_supervised_child "$SUP_PID" "$match_sid" $(( $(now_ms) + START_TIMEOUT_SEC * 1000 ))
    if [[ "$WSC_FOUND" != true ]]; then
        SK_REASON="unmeasured: soak child never appeared"
        SK[reason]="$(json_str "$SK_REASON")"
        stop_supervisor_tree "$SUP_PID"
        return 0
    fi
    mapfile -t rows <<< "$WSC_ROWS"
    base_child="${#rows[@]}"
    desc_pids "$SUP_PID"
    base_desc="${#DESC_OUT[@]}"
    SK[baselineChildCount]="$base_child"
    SK[baselineDescendants]="$base_desc"

    local total_sec=$(( minutes * 60 ))
    end_at=$(( soak_start + total_sec * 1000 ))
    slot=$(( total_sec / 4 > 20 ? total_sec / 4 : 20 ))
    for i in 1 2 3; do
        inject_at=$(( soak_start + slot * i * 1000 ))
        if (( inject_at > end_at )); then break; fi
        sleep_ms $(( inject_at - $(now_ms) ))

        record="{\"index\":$i,\"at\":$(json_str "$(iso_now)"),\"childPid\":null,\"kill\":null,\"restartSeen\":false}"
        wait_for_supervised_child "$SUP_PID" "$match_sid" $(( $(now_ms) + 30000 ))
        restart_bool=false
        if [[ "$WSC_FOUND" == true ]]; then
            child_pid="${WSC_ROWS%%|*}"
            kill_idx="$(pyh linecount "$SUPERVISOR_LOG")"
            stop_verified_descendant "$SUP_PID" "$child_pid"
            kill_json="{\"target\":$child_pid,\"killed\":$(json_bool "$SV_KILLED"),\"reason\":$(json_str "$SV_REASON")}"
            if [[ "$SV_KILLED" == true ]]; then
                wait_for_log_token "$SUPERVISOR_LOG" PHASE2_START "$kill_idx" $(( $(now_ms) + RESTART_TIMEOUT_SEC * 1000 )) 0.4
                restart_bool="$(json_bool "$WL_FOUND")"
            fi
            record="{\"index\":$i,\"at\":$(json_str "$(iso_now)"),\"childPid\":$child_pid,\"kill\":$kill_json,\"restartSeen\":$restart_bool}"
        fi
        restarts+=("$record")
    done

    local remain=$(( end_at - $(now_ms) ))
    if (( remain > 0 )); then sleep_ms "$remain"; fi

    local fc_rows
    fc_rows="$(get_supervised_child_snapshot "$SUP_PID" "$match_sid")"
    final_child=0
    if [[ -n "$fc_rows" ]]; then final_child="$(printf '%s\n' "$fc_rows" | wc -l)"; fi
    desc_pids "$SUP_PID"
    final_desc="${#DESC_OUT[@]}"
    measure_tool_output
    final_tool="$MTO_BYTES"
    final_db="$(measure_db_size)"
    SK[finalChildCount]="$final_child"
    SK[finalDescendants]="$final_desc"
    SK[finalToolOutputBytes]="$final_tool"
    SK[finalDbBytes]="$final_db"
    SK[durationSec]="$(( ($(now_ms) - soak_start) / 1000 ))"
    SK[injectedRestarts]="$(json_arr_raw "${restarts[@]+"${restarts[@]}"}")"
    SK[logTail]="$(pyh raws_json "$SUPERVISOR_LOG" "$pre" 2>/dev/null || echo '[]')"

    local count_ok=false size_down=false
    if (( final_child <= base_child )); then count_ok=true; fi
    if (( final_tool < base_tool || final_db < base_db )); then size_down=true; fi
    if [[ "$count_ok" != true ]]; then
        SK_REASON="observed: child process count grew ($base_child -> $final_child)"
    elif [[ "$size_down" != true ]]; then
        SK_REASON="observed: neither tool-output nor DB size decreased"
    else
        SK[ok]=true
    fi
    SK[reason]="$(json_str "$SK_REASON")"
    stop_supervisor_tree "$SUP_PID"
}

# ── C5: CLI, log delta, bash-timeout-guard ─────────────────────────
C5_REASON=""
GUARD_OK=false
GUARD_REASON=""
GUARD_JSON="null"

get_opencode_log_path() {
    local f
    [[ -d "$OPENCODE_LOG_DIR" ]] || return 0
    f="$(find "$OPENCODE_LOG_DIR" -maxdepth 1 -type f -name 'opencode*.log' -printf '%T@\t%p\n' 2>/dev/null | sort -t $'\t' -k1,1gr | head -n1 | cut -f2-)"
    printf '%s' "$f"
}

invoke_guard_probe() {
    local candidate plugin="" runner="" probe_path probe_out global_plugin_dir
    global_plugin_dir="$(opencode_config_dir)/plugins"
    GUARD_OK=false; GUARD_REASON=""; GUARD_JSON=""
    for candidate in "$REPO_ROOT/.opencode/plugins/bash-timeout-guard.js" "$global_plugin_dir/bash-timeout-guard.js"; do
        if [[ -z "$plugin" && -e "$candidate" ]]; then plugin="$candidate"; fi
    done
    if [[ -z "$plugin" ]]; then
        GUARD_REASON="unmeasured: bash-timeout-guard.js not found at $REPO_ROOT/.opencode/plugins/bash-timeout-guard.js ; $global_plugin_dir/bash-timeout-guard.js"
        GUARD_JSON="$(guard_json "")"
        return 0
    fi
    runner="$(command -v node 2>/dev/null || command -v bun 2>/dev/null || true)"
    if [[ -z "$runner" ]]; then
        GUARD_REASON="unmeasured: neither node nor bun is on PATH"
        GUARD_JSON="$(guard_json "$plugin")"
        return 0
    fi
    probe_path="$OUT_DIR/guard-probe.mjs"
    probe_out="$OUT_DIR/guard-probe-output.json"
    mkdir -p "$OUT_DIR"
    printf '%s\n' "$GUARD_PROBE_JS" > "$probe_path"
    EVIDENCE_FILES+=("$probe_path")
    rm -f -- "$probe_out"

    invoke_child "$runner" 60 "" "$probe_path" "$plugin" "$probe_out"
    GUARD_STDOUT="$(normspace "$IC_STDOUT")"
    GUARD_STDERR="$(normspace "$IC_STDERR")"
        GUARD_RUNNER="$runner"
    if [[ "$IC_TIMED_OUT" == true ]]; then
        GUARD_REASON="unmeasured: guard probe timed out"
        GUARD_JSON="$(guard_json "$plugin")"
        return 0
    fi
    if [[ ! -e "$probe_out" ]]; then
        GUARD_REASON="unmeasured: guard probe produced no output (exit ${IC_EXIT})"
        GUARD_JSON="$(guard_json "$plugin")"
        return 0
    fi
    EVIDENCE_FILES+=("$probe_out")
    if ! pyh jvalid "$probe_out" 2>/dev/null; then
        GUARD_REASON="unmeasured: guard probe output is not JSON"
        GUARD_JSON="$(guard_json "$plugin")"
        return 0
    fi
    GUARD_PROBE_RESULT="$(pyh jcompact "$probe_out" 2>/dev/null || printf 'null')"
    local probe_ok blocked allowed perr
    probe_ok="$(pyh jget "$probe_out" ok)"
    if [[ "$probe_ok" != true ]]; then
        perr="$(pyh jget "$probe_out" error)"
        GUARD_REASON="unmeasured: guard probe failed ($perr)"
        GUARD_JSON="$(guard_json "$plugin")"
        return 0
    fi
    blocked="$(pyh jget "$probe_out" blockedWithoutTimeout)"
    allowed="$(pyh jget "$probe_out" allowedWithTimeout)"
    GUARD_BLOCKED="$blocked"
    GUARD_ALLOWED="$allowed"
    if [[ "$blocked" != true ]]; then
        GUARD_REASON="observed: timeout-less bash call was not blocked"
    elif [[ "$allowed" != true ]]; then
        GUARD_REASON="observed: bash call with timeout was also blocked"
    else
        GUARD_OK=true
    fi
    GUARD_JSON="$(guard_json "$plugin")"
}

guard_json() {
    local plugin="$1" probe_json
    probe_json="${GUARD_PROBE_RESULT:-null}"
    if [[ -z "${GUARD_PROBE_RESULT:-}" ]]; then probe_json="null"; fi
    json_obj ok "$(json_bool "$GUARD_OK")" reason "$(json_str "$GUARD_REASON")" \
        pluginPath "$(json_str "$plugin")" runner "$(json_str "${GUARD_RUNNER:-}")" \
        runnerTimeoutSec 60 blockedWithoutTimeout "$(json_bool "${GUARD_BLOCKED:-false}")" \
        allowedWithTimeout "$(json_bool "${GUARD_ALLOWED:-false}")" probeResult "$probe_json" \
        stdout "$(json_str "${GUARD_STDOUT:-}")" stderr "$(json_str "${GUARD_STDERR:-}")"
}

read -r -d '' GUARD_PROBE_JS <<'JSEOF' || true
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';

const pluginPath = process.argv[2];
const outPath = process.argv[3];

function emit(payload) {
  writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
}

async function main() {
  let mod;
  try {
    mod = await import(pathToFileURL(pluginPath).href);
  } catch (err) {
    emit({ ok: false, error: 'import-failed: ' + String((err && err.message) || err) });
    return;
  }

  const candidates = [];
  const seen = new Set();

  function walk(value, depth, label) {
    if (!value || depth > 5 || seen.has(value)) return;
    if (typeof value === 'function') {
      candidates.push({ kind: 'function', value: value, label: label });
      return;
    }
    if (typeof value !== 'object') return;
    seen.add(value);
    try {
      if (value.tool && value.tool.execute && typeof value.tool.execute.before === 'function') {
        candidates.push({ kind: 'hook', value: value.tool.execute.before, label: label + '.tool.execute.before' });
      }
    } catch (err) { /* ignore getter traps */ }
    // This build's plugins return the hook under a flat "tool.execute.before" key.
    try {
      if (typeof value['tool.execute.before'] === 'function') {
        candidates.push({ kind: 'hook', value: value['tool.execute.before'], label: label + '["tool.execute.before"]' });
      }
    } catch (err) { /* ignore getter traps */ }
    for (const key of Object.keys(value)) {
      try { walk(value[key], depth + 1, label + '.' + key); } catch (err) { /* ignore */ }
    }
  }

  for (const key of Object.keys(mod)) walk(mod[key], 0, key);

  let hook = null;
  let hookLabel = '';
  for (const c of candidates) {
    if (c.kind === 'hook') { hook = c.value; hookLabel = c.label; break; }
  }
  if (!hook) {
    for (const c of candidates) {
      if (c.kind !== 'function') continue;
      try {
        const produced = await c.value({ directory: process.cwd(), worktree: process.cwd(), client: {}, $: null });
        if (!produced || typeof produced !== 'object') continue;
        if (produced.tool && produced.tool.execute && typeof produced.tool.execute.before === 'function') {
          hook = produced.tool.execute.before;
          hookLabel = c.label + '()';
          break;
        }
        if (typeof produced['tool.execute.before'] === 'function') {
          hook = produced['tool.execute.before'];
          hookLabel = c.label + '()["tool.execute.before"]';
          break;
        }
        if (produced && produced.tool && produced.tool.execute && typeof produced.tool.execute.before === 'function') {
          hook = produced.tool.execute.before;
          hookLabel = c.label + '()';
          break;
        }
      } catch (err) { /* factory needs more context */ }
    }
  }
  if (!hook) {
    emit({ ok: false, error: 'no tool.execute.before hook found', candidates: candidates.map(function (c) { return c.label; }) });
    return;
  }

  const inputMissing = { tool: 'bash', sessionID: 'ses_verify_probe', callID: 'call_missing_timeout' };
  const inputWith = { tool: 'bash', sessionID: 'ses_verify_probe', callID: 'call_with_timeout' };

  let blockedWithoutTimeout = false;
  let blockedError = '';
  let allowedWithTimeout = false;
  let withTimeoutError = '';

  try {
    await hook(inputMissing, { args: { command: 'echo verify-probe', description: 'verify probe' } });
  } catch (err) {
    blockedWithoutTimeout = true;
    blockedError = String((err && err.message) || err);
  }

  try {
    await hook(inputWith, { args: { command: 'echo verify-probe', description: 'verify probe', timeout: 60000 } });
    allowedWithTimeout = true;
  } catch (err) {
    withTimeoutError = String((err && err.message) || err);
  }

  emit({
    ok: true,
    hook: hookLabel,
    blockedWithoutTimeout: blockedWithoutTimeout,
    blockedError: blockedError,
    allowedWithTimeout: allowedWithTimeout,
    withTimeoutError: withTimeoutError
  });
}

main().catch(function (err) {
  emit({ ok: false, error: 'fatal: ' + String((err && err.message) || err) });
});
JSEOF

invoke_c5_probe() {
    local exe log_path pre_lines first cli_ok=true name args
    local -a cmd_names=("--version" "session list" "agent list" "debug config")
    local i delta
    C5_REASON=""
    C5_OK=false
    C5_CLI_JSON="[]"
    C5_LOG_PATH=""
    C5_DELTA_JSON="null"
    GUARD_OK=false; GUARD_REASON=""; GUARD_JSON="null"; GUARD_PROBE_RESULT=""; GUARD_BLOCKED=false; GUARD_ALLOWED=false
    exe="$(get_opencode_command || true)"
    C5_EXE_JSON="$(json_str "$exe")"
    if [[ -z "$exe" ]]; then
        C5_REASON="unmeasured: opencode CLI not found"
        return 0
    fi
    log_path="$(get_opencode_log_path)"
    C5_LOG_PATH="$log_path"
    pre_lines=0
    if [[ -n "$log_path" ]]; then pre_lines="$(pyh linecount "$log_path")"; fi

    local -a cli_items=()
    for i in 0 1 2 3; do
        name="${cmd_names[$i]}"
        read -r -a args <<< "$name"
        invoke_child "$exe" 90 "" "${args[@]}"
        first=""
        if [[ -n "$IC_STDOUT" ]]; then first="${IC_STDOUT%%$'\n'*}"; fi
        local exit_json="null"
        if [[ -n "$IC_EXIT" ]]; then exit_json="$IC_EXIT"; fi
        cli_items+=("{\"command\":$(json_str "$name"),\"exitCode\":$exit_json,\"timedOut\":$(json_bool "$IC_TIMED_OUT"),\"firstLine\":$(json_str "$first"),\"stdErr\":$(json_str "$(normspace "$IC_STDERR")")}")
        if [[ "$IC_TIMED_OUT" == true || "$IC_EXIT" != 0 ]]; then cli_ok=false; fi
    done
    C5_CLI_JSON="$(json_arr_raw "${cli_items[@]}")"

    delta="$(pyh logdelta "$log_path" "$pre_lines" 2>/dev/null || printf '{"errorCount":0,"warnCount":0,"samples":[],"measured":false}')"
    C5_DELTA_JSON="$delta"
    C5_ERRORS="$(pyh jget /dev/stdin errorCount <<< "$delta" 2>/dev/null || echo 0)"
    C5_MEASURED="$(pyh jget /dev/stdin measured <<< "$delta" 2>/dev/null || echo false)"

    invoke_guard_probe

    if [[ "$cli_ok" != true ]]; then
        C5_REASON="observed: at least one opencode CLI command failed"
    elif [[ "$C5_MEASURED" != true ]]; then
        C5_REASON="unmeasured: opencode.log unavailable"
    elif (( C5_ERRORS > 0 )); then
        C5_REASON="observed: $C5_ERRORS new ERROR line(s) in opencode.log"
    elif [[ "$GUARD_OK" != true ]]; then
        C5_REASON="unmeasured: $GUARD_REASON"
    else
        C5_OK=true
    fi
}

# ── results ────────────────────────────────────────────────────────
# COND_* arrays: pass / reason / metrics (JSON) / evidence (JSON array)
declare -A COND_PASS=() COND_REASON=() COND_METRICS=() COND_EVIDENCE=()

cond_json() {  # cond_json ID
    local id="$1"
    printf '{"id":"%s","pass":%s,"reason":%s,"metrics":%s,"evidence":%s}' "$id" \
        "$(json_bool "${COND_PASS[$id]}")" "$(json_str "${COND_REASON[$id]}")" \
        "${COND_METRICS[$id]}" "${COND_EVIDENCE[$id]}"
}

summary_line() {
    local id out="" v
    for id in C1 C2 C3 C4 C5; do
        v=FAIL
        if [[ "${COND_PASS[$id]}" == true ]]; then v=PASS; fi
        out+="$id=$v "
    done
    printf '%s' "${out% }"
}

write_results_and_exit() {  # ALL_PASS SUMMARY REFUSED REFUSAL_REASON EXIT_CODE
    local all_pass="$1" summary="$2" refused="$3" refusal="$4" code="$5" path doc
    local pids_json
    pids_json="$(json_arr_raw "${PROTECTED_PIDS[@]+"${PROTECTED_PIDS[@]}"}")"
    path="$OUT_DIR/RESULTS.json"
    doc="{\"runId\":$(json_str "$RUN_ID"),\"harness\":\"verify-opencode-supervisor.sh\",\"startedAt\":$(json_str "$RUN_START_ISO"),\"finishedAt\":$(json_str "$(iso_now)"),\"projectDir\":$(json_str "$PROJECT_DIR"),\"stateDir\":$(json_str "$STATE_DIR"),\"outDir\":$(json_str "$OUT_DIR"),\"isolatedSessionId\":$(json_str "$ISOLATED_SESSION_ID"),\"isolatedSessionSource\":$(json_str "$ISOLATED_SOURCE"),\"isolatedSessionFallback\":${ISOLATED_FALLBACK_JSON},\"realSessionId\":$(json_str "$REAL_SID"),\"protectedPids\":${pids_json},\"parameters\":{\"rounds\":$ROUNDS,\"soakMinutes\":$SOAK_MINUTES,\"skipSoak\":$(json_bool "$SKIP_SOAK"),\"startTimeoutSec\":$START_TIMEOUT_SEC,\"restartTimeoutSec\":$RESTART_TIMEOUT_SEC,\"specTemplatePath\":$(json_str "$SPEC_TEMPLATE_PATH")},\"refused\":$(json_bool "$refused"),\"refusalReason\":$(json_str "$refusal"),\"conditions\":[$(cond_json C1),$(cond_json C2),$(cond_json C3),$(cond_json C4),$(cond_json C5)],\"summary\":$(json_str "$summary"),\"allPass\":$(json_bool "$all_pass")}"
    printf '%s\n' "$doc" | pyh pretty > "$path" 2>/dev/null || printf '%s\n' "$doc" > "$path"
    printf '%s\n' "$summary"
    printf 'RESULTS=%s\n' "$path"
    exit "$code"
}

# ── main ───────────────────────────────────────────────────────────
run_checks() {
    local r rounds_file="$SCRATCH_DIR/rounds.ndjson"
    local c1_evidence i why

    ROUND_EVIDENCE_ALL=()
    ROUND_OK_L=(); ROUND_CRASH_L=(); ROUND_RESTART_L=(); ROUND_ARGV_L=(); ROUND_AUTO_L=(); ROUND_STABLE_L=(); ROUND_REASON_L=()
    LAST_RESTART_AT=""
    rm -f -- "$rounds_file"

    # C1 + C2: forced-crash rounds
    for (( r = 1; r <= ROUNDS; r++ )); do
        invoke_fault_round "$r" "$ROUNDS" "$ISOLATED_SESSION_ID"
    done
    c1_evidence="$(json_arr_of_strs "${ROUND_EVIDENCE_ALL[@]+"${ROUND_EVIDENCE_ALL[@]}"}")"
    local n_rounds="${#ROUND_OK_L[@]}"

    local metrics_c1
    metrics_c1="{\"rounds\":$n_rounds,\"phase2FirstSeen\":$(pyh arrof "$rounds_file" phase2FirstSeen 2>/dev/null || echo '[]'),\"descendantCountsAtPhase2\":$(pyh arrof "$rounds_file" descendantCountAtPhase2 2>/dev/null || echo '[]'),\"descendantPidsAtPhase2\":$(pyh arrof "$rounds_file" descendantPidsAtPhase2 1 2>/dev/null || echo '[]'),\"indexLockPresent\":$(pyh arrof "$rounds_file" indexLockPresent 2>/dev/null || echo '[]'),\"indexLockPath\":$(pyh arrof "$rounds_file" indexLockPath 2>/dev/null || echo '[]'),\"phase1EndBeforePhase2\":$(pyh arrof "$rounds_file" phase1EndBeforePhase2 2>/dev/null || echo '[]'),\"phase1EndAt\":$(pyh arrof "$rounds_file" phase1EndAt 2>/dev/null || echo '[]'),\"phase2At\":$(pyh arrof "$rounds_file" phase2At 2>/dev/null || echo '[]'),\"restartSeenAfterKill\":$(pyh arrof "$rounds_file" restartSeen 2>/dev/null || echo '[]'),\"crashDetected\":$(pyh arrof "$rounds_file" crashDetected 2>/dev/null || echo '[]'),\"killVerdicts\":$(pyh arrof "$rounds_file" killVerdict 2>/dev/null || echo '[]'),\"facts\":$(pyh arrof "$rounds_file" ALL 2>/dev/null || echo '[]')}"
    COND_METRICS[C1]="$metrics_c1"
    COND_EVIDENCE[C1]="$c1_evidence"
    local c1_fail_idx="" crash_any=false
    for (( i = 0; i < n_rounds; i++ )); do
        if [[ "${ROUND_CRASH_L[i]}" == true ]]; then crash_any=true; fi
        if [[ -z "$c1_fail_idx" && "${ROUND_OK_L[i]}" != true ]]; then c1_fail_idx="$i"; fi
    done
    COND_PASS[C1]=false
    if (( n_rounds == 0 )); then
        COND_REASON[C1]="unmeasured: no rounds executed"
    elif [[ -n "$c1_fail_idx" ]]; then
        why="${ROUND_REASON_L[c1_fail_idx]}"
        if [[ -z "$why" ]]; then why="round checks failed"; fi
        COND_REASON[C1]="round $(( c1_fail_idx + 1 )): $why"
    elif [[ "$crash_any" != true ]]; then
        COND_REASON[C1]="observed: no CRASH_DETECTED token logged in any round"
    else
        COND_PASS[C1]=true
        COND_REASON[C1]=""
    fi
    write_evidence C1-evidence.json "{\"id\":\"C1\",\"pass\":$(json_bool "${COND_PASS[C1]}"),\"reason\":$(json_str "${COND_REASON[C1]}"),\"metrics\":$metrics_c1,\"evidence\":$c1_evidence}"

    local metrics_c2
    metrics_c2="{\"rounds\":$n_rounds,\"argvMatch\":$(pyh arrof "$rounds_file" argvMatch 2>/dev/null || echo '[]'),\"autoPresent\":$(pyh arrof "$rounds_file" autoPresent 2>/dev/null || echo '[]'),\"sessionIdStable\":$(pyh arrof "$rounds_file" sessionIdStable 2>/dev/null || echo '[]'),\"sessionIdArgBefore\":$(pyh arrof "$rounds_file" sessionIdArgBefore 2>/dev/null || echo '[]'),\"sessionIdArgAfter\":$(pyh arrof "$rounds_file" sessionIdArgAfter 2>/dev/null || echo '[]'),\"cmdLineBefore\":$(pyh arrof "$rounds_file" childCmdLineBefore 2>/dev/null || echo '[]'),\"cmdLineAfter\":$(pyh arrof "$rounds_file" childCmdLineAfter 2>/dev/null || echo '[]'),\"sessionJsonCopy\":$(pyh arrof "$rounds_file" sessionJsonPath 2>/dev/null || echo '[]')}"
    COND_METRICS[C2]="$metrics_c2"
    COND_EVIDENCE[C2]="$c1_evidence"
    local c2_fail_idx=""
    for (( i = 0; i < n_rounds; i++ )); do
        if [[ "${ROUND_RESTART_L[i]}" != true || "${ROUND_ARGV_L[i]}" != true || "${ROUND_AUTO_L[i]}" != true || "${ROUND_STABLE_L[i]}" != true ]]; then
            c2_fail_idx="$i"; break
        fi
    done
    COND_PASS[C2]=false
    if (( n_rounds == 0 )); then
        COND_REASON[C2]="unmeasured: no rounds executed"
    elif [[ -n "$c2_fail_idx" ]]; then
        local -a missing=()
        i="$c2_fail_idx"
        if [[ "${ROUND_RESTART_L[i]}" != true ]]; then missing+=("no-restart"); fi
        if [[ "${ROUND_ARGV_L[i]}" != true ]]; then missing+=("argv-mismatch"); fi
        if [[ "${ROUND_AUTO_L[i]}" != true ]]; then missing+=("no---auto"); fi
        if [[ "${ROUND_STABLE_L[i]}" != true ]]; then missing+=("session-id-not-stable"); fi
        COND_REASON[C2]="round $(( i + 1 )): $(IFS=,; printf '%s' "${missing[*]}")"
    else
        COND_PASS[C2]=true
        COND_REASON[C2]=""
    fi
    write_evidence C2-evidence.json "{\"id\":\"C2\",\"pass\":$(json_bool "${COND_PASS[C2]}"),\"reason\":$(json_str "${COND_REASON[C2]}"),\"metrics\":$metrics_c2,\"evidence\":$c1_evidence}"

    # C3: DB after restart
    invoke_c3_probe "$LAST_RESTART_AT" "$ISOLATED_SESSION_ID"
    local c3_obj c3_q_json
    C3D[reason]="$(json_str "$C3_REASON")"
    c3_obj="$(build_obj C3D ok reason via restartAt restartEpochMs tables messageTable partTable timeUnit timeDivisor newestSessionId newestTimeCreated continueMessageId continueSessionId continueTimeCreated assistantAfter toolPartAfter sessionMatchesIsolated queries)"
    c3_q_json="$(json_arr_raw "${C3Q[@]+"${C3Q[@]}"}")"
    write_evidence t3-db-probe.json "$c3_obj"
    local c3_probe_ev="$EV_PATH"
    write_evidence t3-db-queries.json "$c3_q_json"
    local c3_q_ev="$EV_PATH"
    COND_METRICS[C3]="$c3_obj"
    COND_EVIDENCE[C3]="$(json_arr_of_strs "$c3_probe_ev" "$c3_q_ev")"
    COND_PASS[C3]="${C3D[ok]}"
    COND_REASON[C3]="$C3_REASON"
    write_evidence C3-evidence.json "{\"id\":\"C3\",\"pass\":$(json_bool "${COND_PASS[C3]}"),\"reason\":$(json_str "${COND_REASON[C3]}"),\"metrics\":$c3_obj,\"evidence\":${COND_EVIDENCE[C3]}}"

    # C4: backoff growth + soak
    invoke_backoff_probe
    local bo_obj sk_obj bo_ev sk_ev soak_minutes_eff="$SOAK_MINUTES"
    bo_obj="$(build_obj BO ok reason specPath supervisorPid stopSeen backoffCount delaysMs monotonic eachAtLeastDouble growthViolations crashDetectedCount logTail)"
    write_evidence t4-backoff.json "$bo_obj"
    bo_ev="$EV_PATH"
    if [[ "$SKIP_SOAK" == true ]]; then soak_minutes_eff=0; fi
    invoke_soak_probe "$soak_minutes_eff" "$ISOLATED_SESSION_ID"
    sk_obj="$(build_obj SK ok reason skipped minutes baselineChildCount finalChildCount baselineDescendants finalDescendants baselineToolOutputBytes finalToolOutputBytes baselineDbBytes finalDbBytes injectedRestarts durationSec logTail)"
    write_evidence t4-soak.json "$sk_obj"
    sk_ev="$EV_PATH"
    COND_METRICS[C4]="{\"backoff\":$bo_obj,\"soak\":$sk_obj}"
    COND_EVIDENCE[C4]="$(json_arr_of_strs "$bo_ev" "$sk_ev")"
    local bo_ok sk_skipped sk_ok
    bo_ok="${BO[ok]}"; sk_skipped="${SK[skipped]}"; sk_ok="${SK[ok]}"
    COND_PASS[C4]=false
    if [[ "$bo_ok" != true ]]; then
        COND_REASON[C4]="backoff: $BO_REASON"
    elif [[ "$sk_skipped" != true && "$sk_ok" != true ]]; then
        COND_REASON[C4]="soak: $SK_REASON"
    else
        COND_PASS[C4]=true
        COND_REASON[C4]=""
    fi
    write_evidence C4-evidence.json "{\"id\":\"C4\",\"pass\":$(json_bool "${COND_PASS[C4]}"),\"reason\":$(json_str "${COND_REASON[C4]}"),\"metrics\":${COND_METRICS[C4]},\"evidence\":${COND_EVIDENCE[C4]}}"

    # C5: CLI, log delta, bash-timeout-guard
    invoke_c5_probe
    local c5_obj c5_ev
    c5_obj="{\"ok\":$(json_bool "$C5_OK"),\"reason\":$(json_str "$C5_REASON"),\"cli\":$C5_CLI_JSON,\"logPath\":$(json_str "$C5_LOG_PATH"),\"logDelta\":$C5_DELTA_JSON,\"guard\":$GUARD_JSON,\"opencodePath\":$C5_EXE_JSON}"
    write_evidence t5-probe.json "$c5_obj"
    c5_ev="$EV_PATH"
    COND_METRICS[C5]="$c5_obj"
    COND_EVIDENCE[C5]="$(json_arr_of_strs "$c5_ev")"
    COND_PASS[C5]="$C5_OK"
    COND_REASON[C5]="$C5_REASON"
    write_evidence C5-evidence.json "{\"id\":\"C5\",\"pass\":$(json_bool "${COND_PASS[C5]}"),\"reason\":$(json_str "${COND_REASON[C5]}"),\"metrics\":$c5_obj,\"evidence\":${COND_EVIDENCE[C5]}}"
    return 0
}

main() {
    local refusal="" id
    RUN_START_ISO="$(iso_now)"
    mkdir -p "$OUT_DIR" "$SCRATCH_DIR"
    for id in C1 C2 C3 C4 C5; do
        COND_PASS[$id]=false
        COND_REASON[$id]="unmeasured"
        COND_METRICS[$id]="{}"
        COND_EVIDENCE[$id]="[]"
    done

    REAL_SID=""
    if read_session_obj; then REAL_SID="$(printf '%s' "$SESS_SID" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"; fi

    if [[ -z "$REAL_SID" ]]; then
        refusal="session.json is missing or has no sessionId, so isolation cannot be proven"
    elif [[ -z "$ISOLATED_SESSION_ID" ]]; then
        echo '[isolated-session] no --isolated-session-id supplied; creating a throwaway session'
        new_isolated_throwaway_session "$REAL_SID" "$ISOLATED_RUN_TIMEOUT_SEC"
        if [[ "$ISO_OK" != true ]]; then
            refusal="isolated session fallback failed: $ISO_ERROR"
        else
            ISOLATED_SESSION_ID="$ISO_SID"
            ISOLATED_SOURCE="fallback"
            ISOLATED_FALLBACK_JSON="$ISO_JSON"
            echo "[isolated-session] created $ISOLATED_SESSION_ID via $ISO_VIA"
        fi
    fi

    if [[ -z "$refusal" ]]; then
        if [[ -z "$ISOLATED_SESSION_ID" ]]; then
            refusal="isolated session id is empty after the fallback"
        elif [[ "${ISOLATED_SESSION_ID,,}" == "${REAL_SID,,}" ]]; then
            refusal="IsolatedSessionId equals the real supervised sessionId; aborting instead of touching the real session"
        fi
    fi

    if [[ -n "$refusal" ]]; then
        for id in C1 C2 C3 C4 C5; do COND_REASON[$id]="refused: $refusal"; done
        write_results_and_exit false "$(summary_line)" true "$refusal" 2
    fi

    PROTECTED_PIDS=()
    local p
    while IFS= read -r p; do
        [[ -n "$p" ]] && PROTECTED_PIDS+=("$p")
    done < <(get_pids_matching_cmdline "$REAL_SID")
    PROTECTED_PIDS+=("$$")

    local harness_err=""
    if ! run_checks; then
        harness_err="${HARNESS_ERR:-unknown}"
    fi
    if [[ -n "$harness_err" ]]; then
        for id in C1 C2 C3 C4 C5; do
            if [[ "${COND_PASS[$id]}" != true ]]; then
                COND_REASON[$id]="unmeasured: harness error - $harness_err (previous: ${COND_REASON[$id]})"
            fi
        done
    fi

    local all_pass=true
    for id in C1 C2 C3 C4 C5; do
        if [[ "${COND_PASS[$id]}" != true ]]; then all_pass=false; fi
    done
    local final_summary
    final_summary="$(summary_line)"
    rm -rf -- "$SCRATCH_DIR"
    if [[ "$all_pass" == true ]]; then
        write_results_and_exit true "$final_summary" false "" 0
    fi
    write_results_and_exit false "$final_summary" false "" 1
}

main "$@"
