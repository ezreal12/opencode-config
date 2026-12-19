#!/usr/bin/env bash
# scripts/diagnose-frankbria-launch.sh
# shellcheck disable=SC2034  # VERBOSE/DRY_RUN/SCRIPT_TAG are read by lib/common.sh (sourced), not in this file
# Frankbria launch 진단 래퍼 (읽기 전용). 원본: scripts/diagnose-frankbria-launch.ps1
#
# 목적: OpenCode TUI 조작 없이 frankbria launch 상태를 보여준다. frankbria 가 멈춘 것 같을 때,
#       run.out 이 비어 있을 때, 방금 끝난 Ralph loop 를 검증할 때 사용한다.
# 짝: scripts/install-frankbria.sh + ~/.frankbria-ralph/ralph_loop.sh
#
# 사용법:
#   scripts/diagnose-frankbria-launch.sh [--project-dir <path>] [--json] [--report-path <file>]
#
# 출력:
#   기본: 사람이 읽는 요약 (status.json, run.out, run.pid, launch.sh)
#   --json: 기계 판독용 JSON
#   --report-path: JSON 스냅샷을 파일로 기록 (실행 간 diff 용). 프로젝트 상태는 건드리지 않는다.
#
# 읽기 전용 정책: 원본의 -Stop (프로세스 종료 + .ralph 스냅샷) 은 이 포트에서 제공하지 않는다.
#   종료가 필요하면 출력된 run.pid 를 보고 직접 kill 한다.
#
set -euo pipefail
SCRIPT_TAG="diagnose-frankbria-launch"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

PROJECT_DIR="$PWD"
JSON_OUT=false
REPORT_PATH=""

usage() {
    cat <<'EOF'
Usage: scripts/diagnose-frankbria-launch.sh [--project-dir <path>] [--json] [--report-path <file>] [-h|--help]

  --project-dir <path>   진단할 프로젝트 디렉토리 (기본: 현재 디렉토리)
  --json                 JSON 으로 출력
  --report-path <file>   JSON 스냅샷을 파일에도 기록
  -h, --help             도움말

읽기 전용: 프로세스를 종료하지 않는다.
EOF
}

# status.json 파싱 (앞뒤에 잡음이 있어도 첫 '{' ~ 마지막 '}' 를 JSON 으로 읽는다). 출력은 JSON 객체.
parse_status_py() {
    python3 -I - "$1" <<'PY'
import json, os, sys
p = sys.argv[1]
out = {"exists": True, "size": os.path.getsize(p), "parsed_status": None,
       "parsed_exit_reason": None, "parsed_loop_count": None,
       "parsed_calls_made": None, "parse_error": None}
try:
    raw = open(p, encoding="utf-8", errors="replace").read()
    s, e = raw.find("{"), raw.rfind("}")
    if s >= 0 and e > s:
        j = json.loads(raw[s:e + 1])
        if not isinstance(j, dict):
            raise ValueError("JSON root is not an object")
        out["parsed_status"] = j.get("status")
        out["parsed_exit_reason"] = j.get("exit_reason")
        out["parsed_loop_count"] = j.get("loop_count")
        out["parsed_calls_made"] = j.get("calls_made_this_hour")
    else:
        out["parse_error"] = "no JSON object found in status.json"
except Exception as ex:  # 진단 도구는 파싱 실패를 값으로 남기고 계속 진행한다
    out["parse_error"] = str(ex)
print(json.dumps(out))
PY
}

# 요약 문장 (ps1 Get-Summary 와 동일한 분기)
build_summary() {
    local ralph_exists="$1" status_exists="$2" parsed_status="$3" pid_exists="$4" \
          pid_value="$5" pid_alive="$6" runout_exists="$7" runout_size="$8"
    SUMMARY=()
    if [[ "$ralph_exists" != true ]]; then
        SUMMARY+=("FAIL: .ralph/ does not exist. Run frankbria once so it creates the structure.")
    elif [[ "$status_exists" != true ]]; then
        SUMMARY+=("INFO: no status.json yet — frankbria has not produced a status file. If run.pid points at a live process, it's still in flight.")
    elif [[ "$parsed_status" == completed ]]; then
        SUMMARY+=("OK: status.json says completed. Frankbria itself reported end-of-loop. If OpenCode still appears to wait, the issue is in how OpenCode ingests the exit, not in frankbria.")
        if [[ "$pid_exists" == true ]]; then
            if [[ "$pid_alive" == true ]]; then
                SUMMARY+=("WARN: run.pid $pid_value is STILL ALIVE even though status.json says completed. Process did not exit. Investigate what is keeping the PID up (likely a long-running pipe or child process).")
            else
                SUMMARY+=("OK: run.pid $pid_value is no longer alive. Process tree exited cleanly from the OS perspective.")
            fi
        fi
    elif [[ "$parsed_status" == running ]]; then
        SUMMARY+=("INFO: status.json says running. Frankbria is still iterating. Wait, or send SIGTERM to run.pid (manual kill).")
    else
        SUMMARY+=("UNKNOWN: status.json has status=${parsed_status:-null}. Inspect raw file.")
    fi
    if [[ "$runout_exists" == true && "$runout_size" -eq 0 ]]; then
        SUMMARY+=("WARN: run.out is empty (0 bytes). Indicates stdout/stderr redirect lost the output, or process never wrote anything. Common causes: launch script that nohup'd a non-existent binary, or a 'bash -lc' invocation that hid the '&' from the parent shell.")
    fi
}

render_human() {
    local d="$1"
    echo "=== diagnose-frankbria-launch.sh ==="
    echo "Project: $(jq -r '.project_dir' <<<"$d")"
    echo "Timestamp: $(jq -r '.timestamp_utc' <<<"$d") (UTC)"
    echo ""
    echo "--- .ralph/ existence ---"
    echo "  ralph_dir_exists: $(jq -r '.ralph_dir_exists' <<<"$d")"
    if [[ "$(jq -r '.ralph_dir_exists' <<<"$d")" == true ]]; then
        echo "  fix_plan: $(jq -r '.ralph_files.fix_plan_exists' <<<"$d") | prompt: $(jq -r '.ralph_files.prompt_exists' <<<"$d") | agent: $(jq -r '.ralph_files.agent_exists' <<<"$d")"
    fi
    echo ""
    echo "--- status.json ---"
    if [[ "$(jq -r '.status_json.exists' <<<"$d")" == true ]]; then
        echo "  size: $(jq -r '.status_json.size' <<<"$d") bytes"
        echo "  parsed_status: $(jq -r '.status_json.parsed_status' <<<"$d")"
        echo "  parsed_exit_reason: $(jq -r '.status_json.parsed_exit_reason' <<<"$d")"
        echo "  parsed_loop_count: $(jq -r '.status_json.parsed_loop_count' <<<"$d")"
        echo "  parsed_calls_made: $(jq -r '.status_json.parsed_calls_made' <<<"$d")"
    else
        echo "  (no status.json)"
    fi
    echo ""
    echo "--- run.pid + run.out ---"
    echo "  run.pid_exists: $(jq -r '.run_pid.exists' <<<"$d")"
    echo "  run.pid_value: $(jq -r '.run_pid.value' <<<"$d")"
    echo "  run.pid_process_alive: $(jq -r '.run_pid.process_alive' <<<"$d")"
    echo "  run.out_exists: $(jq -r '.run_out.exists' <<<"$d")"
    echo "  run.out_size: $(jq -r '.run_out.size' <<<"$d") bytes"
    echo ""
    echo "--- launch.sh ---"
    if [[ "$(jq -r '.launch_script.exists' <<<"$d")" == true ]]; then
        echo "  path: $(jq -r '.launch_script.path' <<<"$d")"
        echo "  size: $(jq -r '.launch_script.size' <<<"$d") bytes (executable: $(jq -r '.launch_script.executable' <<<"$d"))"
    else
        echo "  (no launch.sh — frankbria was invoked directly, not via a wrapper)"
    fi
    echo ""
    echo "=== Diagnosis summary ==="
    jq -r '.summary[]' <<<"$d" | sed 's/^/  /'
}

main() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --project-dir)
                [[ $# -ge 2 ]] || { log_err "--project-dir requires a value"; exit 2; }
                PROJECT_DIR="$2"; shift ;;
            --report-path)
                [[ $# -ge 2 ]] || { log_err "--report-path requires a value"; exit 2; }
                REPORT_PATH="$2"; shift ;;
            --json) JSON_OUT=true ;;
            --stop|--watchdog-timeout)
                log_err "$1 은 읽기 전용 Linux 포트에서 지원하지 않습니다. run.pid 를 확인한 뒤 직접 kill 하세요."
                exit 2 ;;
            -h|--help) usage; exit 0 ;;
            *) log_err "unknown option: $1"; usage >&2; exit 2 ;;
        esac
        shift
    done

    local ralph_dir="$PROJECT_DIR/.ralph"
    local ts_utc ralph_exists=false
    ts_utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    [[ -e "$ralph_dir" ]] && ralph_exists=true

    local fix_plan=false prompt=false agent=false
    if [[ "$ralph_exists" == true ]]; then
        [[ -e "$ralph_dir/fix_plan.md" ]] && fix_plan=true
        [[ -e "$ralph_dir/PROMPT.md" ]] && prompt=true
        [[ -e "$ralph_dir/AGENT.md" ]] && agent=true
    fi

    # status.json
    local status_path="$ralph_dir/status.json" status_json status_exists=false parsed_status=""
    if [[ -f "$status_path" ]]; then
        status_exists=true
        status_json="$(parse_status_py "$status_path")"
        parsed_status="$(jq -r '.parsed_status // empty' <<<"$status_json")"
    else
        status_json='{"exists":false,"size":0,"parsed_status":null,"parsed_exit_reason":null,"parsed_loop_count":null,"parsed_calls_made":null,"parse_error":null}'
    fi

    # run.pid + liveness
    local pid_path="$ralph_dir/logs/run.pid" pid_exists=false pid_value="" pid_alive="null"
    if [[ -f "$pid_path" ]]; then
        pid_exists=true
        pid_value="$(tr -d '[:space:]' < "$pid_path")"
        if [[ "$pid_value" =~ ^[0-9]+$ ]]; then
            if kill -0 "$pid_value" 2>/dev/null || [[ -d "/proc/$pid_value" ]]; then
                pid_alive=true
            else
                pid_alive=false
            fi
        fi
    fi
    local pid_json
    pid_json="$(jq -n --argjson exists "$pid_exists" --arg value "$pid_value" --argjson alive "$pid_alive" \
        '{exists:$exists, value:(if $value == "" then null else $value end), process_alive:$alive}')"

    # run.out
    local runout_path="$ralph_dir/logs/run.out" runout_exists=false runout_size=0
    if [[ -f "$runout_path" ]]; then
        runout_exists=true
        runout_size="$(stat -c %s "$runout_path")"
    fi
    local runout_json
    runout_json="$(jq -n --argjson exists "$runout_exists" --argjson size "$runout_size" '{exists:$exists, size:$size}')"

    # launch.sh
    local launch_path="$ralph_dir/launch.sh" launch_exists=false launch_size=0 launch_exec="null" launch_path_json="null"
    if [[ -f "$launch_path" ]]; then
        launch_exists=true
        launch_size="$(stat -c %s "$launch_path")"
        launch_path_json="$(jq -n --arg p "$launch_path" '$p')"
        if [[ -x "$launch_path" ]]; then launch_exec=true; else launch_exec=false; fi
    fi
    local launch_json
    launch_json="$(jq -n --argjson exists "$launch_exists" --argjson path "$launch_path_json" \
        --argjson size "$launch_size" --argjson executable "$launch_exec" \
        '{exists:$exists, path:$path, size:$size, executable:$executable}')"

    build_summary "$ralph_exists" "$status_exists" "$parsed_status" "$pid_exists" "$pid_value" "$pid_alive" \
        "$runout_exists" "$runout_size"
    local summary_json
    summary_json="$(printf '%s\n' "${SUMMARY[@]}" | jq -R -s 'split("\n") | map(select(length > 0))')"

    local data
    data="$(jq -n \
        --arg project_dir "$PROJECT_DIR" --arg ts "$ts_utc" \
        --argjson ralph_dir_exists "$ralph_exists" \
        --argjson fix_plan "$fix_plan" --argjson prompt "$prompt" --argjson agent "$agent" \
        --argjson status "$status_json" --argjson pid "$pid_json" \
        --argjson run_out "$runout_json" --argjson launch "$launch_json" \
        --argjson summary "$summary_json" \
        '{project_dir:$project_dir, timestamp_utc:$ts, ralph_dir_exists:$ralph_dir_exists,
          ralph_files:{fix_plan_exists:$fix_plan, prompt_exists:$prompt, agent_exists:$agent},
          status_json:$status, run_pid:$pid, run_out:$run_out, launch_script:$launch, summary:$summary}')"

    if [[ "$JSON_OUT" == true ]]; then
        printf '%s\n' "$data"
    else
        render_human "$data"
    fi

    if [[ -n "$REPORT_PATH" ]]; then
        if mkdir -p "$(dirname "$REPORT_PATH")" && printf '%s\n' "$data" > "$REPORT_PATH"; then
            printf '[%s] report written: %s\n' "$SCRIPT_TAG" "$REPORT_PATH" >&2   # stderr: keep stdout JSON clean
        else
            log_warn "Failed to write report to $REPORT_PATH"
        fi
    fi
    exit 0
}

main "$@"
