#!/usr/bin/env bash
# scripts/create-self-audit-rules.sh
# ============================================================
# create-self-audit-rules.ps1 의 Ubuntu/Linux 포팅.
# self-audit 용 omO 규칙 6개를 ~/.omo/rules 로 설치한다.
#
# 원본 소스: 저장소의 추적 파일 .omo/rules/*.md (단일 진실 공급원).
# 파일은 바이트 그대로 복사한다 (PowerShell 원본은 BOM 을 강제로 붙였지만
# 여기서는 저장소 파일 내용을 그대로 유지한다).
#
# 멱등: 대상 파일이 이미 있으면 SKIP (--force 로 덮어쓰기).
# 폐기된 규칙(superseded)은 ~/.omo/rules-archive/<날짜>/ 로 옮긴다.
#
# 사용법:
#   ./scripts/create-self-audit-rules.sh [--force] [--dry-run] [--verbose]
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 sourced lib/common.sh 가 읽는다
SCRIPT_TAG="create-self-audit-rules"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

FORCE=false

usage() {
    cat <<'EOF'
Usage: create-self-audit-rules.sh [--force] [--dry-run] [--verbose]

  --force     이미 있는 규칙 파일을 덮어쓴다 (원본 -Force)
  --dry-run   파일을 쓰지 않고 수행할 명령만 출력한다
  --verbose   상세 로그를 출력한다
  -h, --help  이 도움말을 출력한다
EOF
}

# shellcheck disable=SC2034  # VERBOSE 은 sourced lib/common.sh 가 읽는다
while [[ $# -gt 0 ]]; do
    case "$1" in
        --force) FORCE=true ;;
        --dry-run) DRY_RUN=true ;;
        --verbose) VERBOSE=true ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "알 수 없는 인자: $1"; usage >&2; exit 2 ;;
    esac
    shift
done

RULES_SRC="$REPO_ROOT/.omo/rules"
OMO_RULES_DIR="$HOME/.omo/rules"
ARCHIVE_ROOT="$HOME/.omo/rules-archive"

# 원본 소스 확인 (원본: throw "Rule source not found")
if [[ ! -d "$RULES_SRC" ]]; then
    die "Rule source not found: $RULES_SRC"
fi

RULE_FILES=()
while IFS= read -r -d '' f; do
    RULE_FILES+=("$f")
done < <(find "$RULES_SRC" -maxdepth 1 -type f -name '*.md' -print0 | sort -z)

if [[ ${#RULE_FILES[@]} -eq 0 ]]; then
    die "No rule files found in $RULES_SRC"
fi

echo ""
log_info "=== Creating omO rules in $OMO_RULES_DIR ==="
run mkdir -p "$OMO_RULES_DIR"

for src in "${RULE_FILES[@]}"; do
    name="$(basename "$src")"
    target="$OMO_RULES_DIR/$name"
    if [[ -e "$target" && "$FORCE" != true ]]; then
        log_info "  [SKIP] $name (already exists, use --force to overwrite)"
    else
        run cp -f "$src" "$target"
        if [[ "$DRY_RUN" != true ]]; then
            log_info "  [OK] $name ($(stat -c %s "$target") bytes)"
        fi
    fi
done

# 병합된 세트와 충돌하지 않도록 폐기 규칙을 아카이브로 옮긴다.
SUPERSEDED=(
    'cove-mandatory.md'
    'icalm-abstain-mandatory.md'
    'harsh-critic-mandatory.md'
    'anti-fabrication-no-invent.md'
    'citation-required.md'
    'no-stop-on-narrate.md'
)
PRESENT_SUPERSEDED=()
for name in "${SUPERSEDED[@]}"; do
    if [[ -e "$OMO_RULES_DIR/$name" ]]; then
        PRESENT_SUPERSEDED+=("$name")
    fi
done

if [[ ${#PRESENT_SUPERSEDED[@]} -gt 0 ]]; then
    archive_dir="$ARCHIVE_ROOT/$(date +%Y-%m-%d)"
    run mkdir -p "$archive_dir"
    for name in "${PRESENT_SUPERSEDED[@]}"; do
        run mv -f "$OMO_RULES_DIR/$name" "$archive_dir/$name"
        log_info "  [ARCHIVE] $name -> $archive_dir"
    done
fi

echo ""
log_info "=== ${#RULE_FILES[@]} omO rules installed ==="
