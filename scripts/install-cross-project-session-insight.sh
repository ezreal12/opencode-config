#!/usr/bin/env bash
# scripts/install-cross-project-session-insight.sh
# ============================================================
# cross-project-session-insight 스킬 전역 설치 스크립트 (Linux / Ubuntu).
# install-cross-project-session-insight.ps1 의 포팅.
#
# 용도: 프로젝트 `.opencode/skills/cross-project-session-insight/`를
#       user-level `~/.config/opencode/skills/`로 동기화. 이로써
#       어떤 cwd에서 `opencode run --auto '모든 세션 한눈에'`를
#       호출해도 자동 발동됨.
#
# - Python 3 필요 (skill의 build script)
# - OpenCode >= 1.18 필요
# - DB 경로: $OPENCODE_DB_PATH (override) 또는 ~/.local/share/opencode/opencode.db (default)
# - skill은 user-level로만 등록; opencode의 project-scoped .opencode/skills/도 자동 merge.
#
# 멱등: 여러 번 실행해도 OK. source 디렉토리 mtime 이 target 보다 오래됐으면 SKIP.
# 재실행: ./scripts/install-cross-project-session-insight.sh
# 상세 로그: --verbose (로그 파일은 ${TMPDIR:-/tmp}/install-cpsi-<시각>.log)
#
# 기존 target 이 있으면 <target>.bak.<시각> 으로 옮기고, 백업은 최신 3개만 유지한다.
# 2026-10-03 첫 작성 (Windows). Ubuntu 포팅: scripts/lib/common.sh 사용.
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 sourced lib/common.sh 가 읽는다
SCRIPT_TAG="install-cross-project-session-insight"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

usage() {
    cat <<'EOF'
Usage: install-cross-project-session-insight.sh [--verbose]

  --verbose   상세 로그를 출력하고 로그 파일을 남긴다 (원본 -VerboseOutput)
  -h, --help  이 도움말을 출력한다
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --verbose) VERBOSE=true ;;
        -h|--help) usage; exit 0 ;;
        *) echo "[install-cpsi] ERROR: 알 수 없는 인자: $1" >&2; usage >&2; exit 2 ;;
    esac
    shift
done

LOG_FILE="${TMPDIR:-/tmp}/install-cpsi-$(date +%Y%m%d-%H%M%S).log"

write_step() {
    echo "[install-cpsi] $*"
    if [[ "$VERBOSE" == true ]]; then
        printf '[%s] %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
    fi
}

write_error_step() {
    echo "[install-cpsi] ERROR: $*" >&2
    printf '[%s] ERROR: %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
}

die_cpsi() {
    write_error_step "$*"
    exit 1
}

# ============================================================
# Step 0. Resolve source + destination paths
# ============================================================
write_step "경로 결정 중"

SOURCE_DIR="$REPO_ROOT/.opencode/skills/cross-project-session-insight"
GLOBAL_SKILLS_DIR="$(opencode_config_dir)/skills"
TARGET_DIR="$GLOBAL_SKILLS_DIR/cross-project-session-insight"

if [[ ! -d "$SOURCE_DIR" ]]; then
    write_error_step "소스 skill 폴더를 찾을 수 없습니다: $SOURCE_DIR"
    write_error_step "  이 스크립트는 opencode-config repo의 scripts/ 안에서 실행되어야 합니다."
    exit 1
fi
write_step "  Source : $SOURCE_DIR"
write_step "  Target : $TARGET_DIR"

# ============================================================
# Step 1. Prereq check
# ============================================================
write_step "선행 조건 검증"

# Python
if py_version="$(timeout 20 python3 --version </dev/null 2>&1)"; then
    write_step "  Python: $py_version"
else
    write_error_step "Python 3 not found in PATH. Ubuntu: sudo apt install python3 (직접 실행하세요)."
    exit 1
fi

# OpenCode
if oc_version="$(timeout 20 opencode --version </dev/null 2>&1)"; then
    oc_version="$(printf '%s\n' "$oc_version" | head -n1)"
    write_step "  OpenCode: $oc_version"
else
    write_error_step "opencode CLI not found. install with 'npm install -g opencode-ai'."
    exit 1
fi

# ============================================================
# Step 2. Copy skill to user-level
# ============================================================
write_step "User-level skill 동기화"

# Ensure target parent exists
if [[ ! -d "$GLOBAL_SKILLS_DIR" ]]; then
    run mkdir -p "$GLOBAL_SKILLS_DIR"
    write_step "  생성: $GLOBAL_SKILLS_DIR"
fi

# Idempotency: target 이 있고 source mtime <= target mtime 이면 SKIP
should_copy=true
if [[ -e "$TARGET_DIR" ]]; then
    source_mtime="$(stat -c %Y "$SOURCE_DIR")"
    target_mtime="$(stat -c %Y "$TARGET_DIR")"
    if (( source_mtime <= target_mtime )); then
        write_step "  이미 최신 버전 (source mtime <= target mtime). SKIP."
        should_copy=false
    else
        write_step "  새 버전 발견 (source mtime > target mtime). 재설치 진행."
    fi
fi

if [[ "$should_copy" == true ]]; then
    # Backup rotation: .bak 최대 3개 유지
    if [[ -e "$TARGET_DIR" ]]; then
        bak_name="$TARGET_DIR.bak.$(date +%Y%m%d-%H%M%S)"
        run mv "$TARGET_DIR" "$bak_name"
        write_step "  백업 생성: $bak_name"

        # 최신순 정렬 후 4번째 이후 삭제 (원본 Select-Object -Skip 3)
        baks=()
        while IFS=$'\t' read -r _mtime bak_path; do
            baks+=("$bak_path")
        done < <(find "$GLOBAL_SKILLS_DIR" -mindepth 1 -maxdepth 1 -type d \
                    -name 'cross-project-session-insight.bak.*' \
                    -printf '%T@\t%p\n' | sort -rn)
        for ((i = 3; i < ${#baks[@]}; i++)); do
            run rm -rf -- "${baks[i]}"
            write_step "  오래된 백업 삭제: $(basename "${baks[i]}")"
        done
    fi
    # Copy
    run cp -r "$SOURCE_DIR" "$TARGET_DIR"
    write_step "  복사 완료: $TARGET_DIR"
fi

# Verify both files exist
skill_md="$TARGET_DIR/SKILL.md"
build_script="$TARGET_DIR/scripts/build_insight.py"
if [[ ! -f "$skill_md" ]]; then
    die_cpsi "SKILL.md not found at $skill_md after copy"
fi
if [[ ! -f "$build_script" ]]; then
    die_cpsi "build_insight.py not found at $build_script after copy"
fi
write_step "  검증: SKILL.md + scripts/build_insight.py 모두 존재"

# ============================================================
# Step 3. Run skill once to verify it works in this user-level location
# ============================================================
write_step "Skill 동작 검증 (build script syntax check + argparse)"

# build_insight.py 는 --prompts/--out 이 필수라 dry-build 가 어렵다.
# 대신 --help 로 파싱 가능 여부와 argparse 동작을 확인한다.
# python3 -I: 현재 디렉토리의 모듈 import 를 막아 격리한다.
stdout_file="$(mktemp)"
stderr_file="$(mktemp)"
trap 'rm -f "$stdout_file" "$stderr_file"' EXIT
rc=0
timeout 60 python3 -I "$build_script" --help </dev/null >"$stdout_file" 2>"$stderr_file" || rc=$?
help_text="$(cat "$stdout_file")"
rm -f "$stdout_file" "$stderr_file"
trap - EXIT

if [[ "$rc" -ne 0 ]]; then
    die_cpsi "build script syntax check failed with exit $rc"
fi
if ! { grep -q 'usage:' <<<"$help_text" && grep -q -- '--prompts' <<<"$help_text"; }; then
    die_cpsi "build script --help 출력에 필요한 인자가 안 보입니다 (script 손상 가능성)"
fi
write_step "  검증 통과: build_insight.py syntax OK, --prompts/--out 인식"

# ============================================================
# Step 4. Done
# ============================================================
echo ""
echo "============================================================"
echo "cross-project-session-insight skill 설치 완료"
echo "============================================================"
echo ""
echo "위치: $TARGET_DIR"
echo ""
echo "사용법 (어디서든):"
echo "  opencode run --auto '모든 세션 한눈에'"
echo "  opencode run --auto '내 모든 opencode 세션 보여줘'"
echo "  opencode run --auto 'cross-project session view'"
echo ""
echo "DB 경로 override: export OPENCODE_DB_PATH='<custom path>'"
echo "출력 경로 override: export CROSS_PROJECT_INSIGHT_OUTPUT_PATH='<custom html path>'"
echo ""
echo "HTML 위치: $TARGET_DIR/.out/session-insight.html"
echo "브라우저에서 열어서 확인하세요."
echo ""
write_step "log: $LOG_FILE"
