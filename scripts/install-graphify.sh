#!/usr/bin/env bash
# scripts/install-graphify.sh
# shellcheck disable=SC2034  # VERBOSE/DRY_RUN/SCRIPT_TAG are read by lib/common.sh (sourced), not in this file
# graphify CLI + MCP server 설치 (Ubuntu/Linux bash 포트). 원본: scripts/install-graphify.ps1
#
# PyPI 패키지 "graphifyy[mcp]" 를 핀 고정 버전으로 uv tool 에 격리 설치한다. idempotent:
# 같은 버전이 이미 설치돼 있으면 설치를 건너뛰고 검증만 한다.
#
# 생성되는 명령:
#   graphify      - CLI (extract / query / path / explain / update)
#   graphify-mcp  - MCP 서버 (graphify.serve). OpenCode 가 opencode.jsonc mcp.graphify 로 띄운다.
#
# 코드 파싱은 로컬 tree-sitter AST 이며 LLM / API key 를 쓰지 않는다.
# LLM 차단: GRAPHIFY_BACKEND=none 을 로그인 셸 프로필(~/.profile)의 표시된 블록에 기록한다.
# (Windows 원본은 User 환경변수에 기록. Linux 에는 그에 대응하는 사용자 환경 저장소가 없어 프로필을 쓴다.)
set -euo pipefail
SCRIPT_TAG="install-graphify"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

VERSION="0.9.119"        # 2026-11-25 확인. docs/01-model-and-versions.md 와 함께 갱신.
DRY_RUN_FLAG=false
ALLOW_LLM=false
PROFILE_FILE="$HOME/.profile"
BLOCK_BEGIN="# >>> graphify (GRAPHIFY_BACKEND=none; managed by scripts/install-graphify.sh) >>>"
BLOCK_END="# <<< graphify (GRAPHIFY_BACKEND=none) <<<"

log_ok() { printf '[%s] OK: %s\n' "$SCRIPT_TAG" "$*"; }

usage() {
    cat <<'EOF'
Usage: scripts/install-graphify.sh [--version X.Y.Z] [--dry-run] [--verbose] [--allow-llm] [-h|--help]

  --version X.Y.Z   PyPI 버전 핀 (기본 0.9.119)
  --dry-run         계획만 출력하고 종료 (설치 안 함)
  --verbose         상세 로그
  --allow-llm       GRAPHIFY_BACKEND=none 정책을 건드리지 않는다 (LLM 기능 허용)
  -h, --help        도움말
EOF
}

# 현재 설치된 graphifyy 버전 (없으면 빈 문자열). uv tool list 출력 파싱.
installed_version() {
    timeout 60 uv tool list </dev/null 2>/dev/null \
        | sed -n -E 's/.*graphifyy[[:space:]]+v([0-9][0-9A-Za-z.-]*).*/\1/p' \
        | head -n1 || true
}

# 프로필 블록 갱신 (python3 -I). 인자: profile tmp begin end block
# 출력: CHANGED (tmp 파일에 새 내용 기록) 또는 UNCHANGED
profile_block_py() {
    python3 -I - "$1" "$2" "$3" "$4" "$5" <<'PY'
import os, re, sys
profile, tmp, begin, end, block = sys.argv[1:6]
text = ""
if os.path.exists(profile):
    with open(profile, encoding="utf-8", newline="") as f:
        text = f.read()
pat = re.compile(re.escape(begin) + r".*?" + re.escape(end), re.S)
if pat.search(text):
    new = pat.sub(lambda m: block, text, count=1)
else:
    sep = "" if (text == "" or text.endswith("\n")) else "\n"
    new = text + sep + ("\n" if text else "") + block + "\n"
if new == text:
    print("UNCHANGED")
else:
    with open(tmp, "w", encoding="utf-8", newline="") as f:
        f.write(new)
    print("CHANGED")
PY
}

ensure_profile_block() {
    local block tmp status
    block="$(printf '%s\n%s\n%s' "$BLOCK_BEGIN" 'export GRAPHIFY_BACKEND=none' "$BLOCK_END")"
    tmp="$PROFILE_FILE.graphify-tmp"
    status="$(profile_block_py "$PROFILE_FILE" "$tmp" "$BLOCK_BEGIN" "$BLOCK_END" "$block")"
    if [[ "$status" == UNCHANGED ]]; then
        log_info "  [SKIP] $PROFILE_FILE 에 graphify 블록 이미 존재 (변경 없음)"
        return 0
    fi
    if [[ -f "$PROFILE_FILE" ]]; then
        local bak
        bak="$PROFILE_FILE.pre-graphify-$(date +%Y%m%d-%H%M%S).bak"
        cp "$PROFILE_FILE" "$bak"
        log_info "  [BAK] $PROFILE_FILE -> $bak"
    fi
    mv "$tmp" "$PROFILE_FILE"
    log_ok "  GRAPHIFY_BACKEND=none 블록 기록: $PROFILE_FILE (새 로그인 세션부터 적용)"
}

set_llm_off_policy() {
    if [[ "${GRAPHIFY_BACKEND:-}" == none ]]; then
        log_info "GRAPHIFY_BACKEND=none already set in current environment; LLM features off"
    else
        log_info "GRAPHIFY_BACKEND set to 'none' ($PROFILE_FILE); LLM features off"
    fi
    ensure_profile_block
    export GRAPHIFY_BACKEND=none
    log_info "  To allow LLM features again: delete the graphify block in $PROFILE_FILE, or run with --allow-llm"
}

main() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --version)
                [[ $# -ge 2 ]] || { log_err "--version requires a value"; exit 2; }
                VERSION="$2"; shift ;;
            --dry-run) DRY_RUN_FLAG=true ;;
            --verbose) VERBOSE=true ;;
            --allow-llm) ALLOW_LLM=true ;;
            -h|--help) usage; exit 0 ;;
            *) log_err "unknown option: $1"; usage >&2; exit 2 ;;
        esac
        shift
    done

    local package="graphifyy[mcp]==$VERSION"

    # ── 1. Prerequisites ──────────────────────────────────────────────
    if ! command -v uv >/dev/null 2>&1; then
        log_err "uv is not installed or not on PATH."
        log_info "  Install uv first:"
        log_info "    curl -LsSf https://astral.sh/uv/install.sh | sh"
        log_info "  Then open a new terminal and re-run this script."
        exit 1
    fi
    log_verbose "uv: $(command -v uv)"

    # graphifyy requires Python >= 3.11.5,<3.15. 3.12 를 고정해 resolve 를 결정적으로 만든다.
    local python_ver="" cand
    for cand in 3.12 3.13 3.11; do
        if timeout 60 uv python find "$cand" </dev/null >/dev/null 2>&1; then
            python_ver="$cand"
            break
        fi
    done
    if [[ -z "$python_ver" ]]; then
        log_warn "No Python 3.11.5-3.14 found locally; uv will download a managed 3.12."
        python_ver="3.12"
    fi
    log_verbose "python: $python_ver"

    # ── 2. Install ────────────────────────────────────────────────────
    local installed
    installed="$(installed_version)"
    log_info "target: $package (installed: ${installed:-none})"

    if [[ "$DRY_RUN_FLAG" == true ]]; then
        log_info "DRY RUN: would run -> uv tool install \"$package\" --python $python_ver --reinstall"
        exit 0
    fi

    if [[ "$installed" == "$VERSION" ]]; then
        log_info "already installed at $VERSION; skipping install"
    else
        log_info "installing $package ..."
        # ps1 의 --force 는 uv 의 --reinstall 로 매핑 (동작 차이는 보고서 참고).
        if ! timeout 900 uv tool install "$package" --python "$python_ver" --reinstall </dev/null; then
            log_err "uv tool install failed"
            exit 1
        fi
    fi

    # ── 3. Verify ─────────────────────────────────────────────────────
    local uv_bin_dir
    uv_bin_dir="$(timeout 30 uv tool dir --bin </dev/null 2>/dev/null || true)"
    if [[ -z "$uv_bin_dir" ]]; then
        uv_bin_dir="$HOME/.local/bin"
    fi
    if [[ ! -d "$uv_bin_dir" ]]; then
        log_warn "$uv_bin_dir does not exist; uv may have used a different tool bin dir."
    fi
    # 새로 설치된 tool 의 bin 디렉토리를 현재 프로세스 PATH 에 반영 (Windows 의 Update-PathFromEnvironment 대응)
    export PATH="$uv_bin_dir:$PATH"

    local mcp
    mcp="$(command -v graphify-mcp || true)"
    if [[ -z "$mcp" ]]; then
        log_err "graphify-mcp is not on PATH."
        log_info "  It should be at $uv_bin_dir/graphify-mcp"
        log_info "  Add the directory to PATH, or open a new terminal (uv tool update-shell)."
        exit 1
    fi

    local help_out
    help_out="$(timeout 30 "$mcp" --help </dev/null 2>&1 || true)"
    if ! grep -q 'Serve a graphify knowledge graph over MCP' <<<"$help_out"; then
        log_err "graphify-mcp --help did not print the expected usage block."
        printf '%s\n' "$help_out"
        exit 1
    fi

    local cli cli_version
    cli="$(command -v graphify || true)"
    if [[ -n "$cli" ]]; then
        cli_version="$(timeout 30 "$cli" --version </dev/null 2>&1 || true)"
        log_info "graphify:  $cli ($cli_version)"
    else
        log_warn "graphify CLI not on PATH (graphify-mcp is; MCP will still work)."
    fi
    log_info "graphify-mcp: $mcp"

    # ── 4. Next steps ─────────────────────────────────────────────────
    if [[ "$ALLOW_LLM" == false ]]; then
        set_llm_off_policy
    else
        log_warn "--allow-llm: GRAPHIFY_BACKEND left untouched; LLM features stay available"
    fi

    log_ok "verification passed"
    cat <<'EOF'

Next:
  1. Build a graph for a project (local AST parse, no API key):
       graphify extract . --code-only
       graphify cluster-only . --no-label
     Writes graphify-out/graph.json, GRAPH_REPORT.md and graph.html
  2. Restart OpenCode so mcp.graphify loads (config is read once at startup)
  3. Check it:  opencode mcp list
EOF
    exit 0
}

main "$@"
