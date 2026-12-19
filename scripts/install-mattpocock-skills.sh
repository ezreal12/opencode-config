#!/usr/bin/env bash
# scripts/install-mattpocock-skills.sh
# ============================================================
# mattpocock/skills 자동 설치 스크립트 (Linux/Ubuntu 포트, install-mattpocock-skills.ps1 대응)
#
# 용도: GitHub `mattpocock/skills` (v1.3.1, MIT) 의
#       engineering 20개 + productivity 7개 = 27개 skill 을
#       user-level `~/.config/opencode/skills/mattpocock-skills/` 로 복사.
#       OpenCode 가 startup 시 자동 스캔하여 어떤 cwd 에서도 사용 가능.
#
# - Git 필요 (clone + fetch)
# - OpenCode 필요 (skill 자동 스캔 + invocation)
# - Network 필요 (최초 clone; 이후 offline 가능)
#
# 멱등: 여러 번 실행해도 OK. 같은 version 이고 source 가 더 오래됐으면 SKIP.
# 재실행: ./scripts/install-mattpocock-skills.sh
# 상세 로그: --verbose
# Smoke test: ./scripts/install-mattpocock-skills.sh --dry-run  (Step 0-1 만 실행)
#
# 이름 충돌: `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills`
# 에 같은 이름의 skill 이 이미 있으면 그 항목은 복사하지 않는다 (OpenCode 가
# 같은 name 을 두 번 등록하는 것을 피한다). 강제로 복사하려면 --include-collisions.
#
# npx skills@latest add 는 사용하지 않는다 (AGENTS.md §19).
#
# 2026-10-26 첫 작성. mattpocock/skills v1.3.1.
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 source 하는 common.sh 의 log_* 함수가 사용
SCRIPT_TAG="install-mattpocock-skills"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

VERSION="v1.3.1"
INCLUDE_COLLISIONS=false
LOG_FILE="${TMPDIR:-/tmp}/install-mattpocock-skills-$(date +%Y%m%d-%H%M%S).log"

show_help() {
    cat <<'EOF'
사용법: install-mattpocock-skills.sh [--version vX.Y.Z] [--include-collisions] [--verbose] [--dry-run] [-h|--help]

  --version vX.Y.Z        설치할 mattpocock/skills 태그 (기본: v1.3.1, PowerShell -Version)
  --include-collisions    같은 이름의 기존 skill 이 있어도 복사 (PowerShell -IncludeCollisions)
  --verbose               단계 로그를 LOG_FILE 에도 기록 (PowerShell -VerboseOutput)
  --dry-run               git / opencode 확인까지만 수행 (PowerShell -DryRun)
  -h, --help              도움말
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --version)
            [[ $# -ge 2 ]] || die "--version 에 값이 필요함 (예: --version v1.3.1)"
            VERSION="$2"
            shift 2
            ;;
        --verbose|-v) VERBOSE=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        --include-collisions) INCLUDE_COLLISIONS=true; shift ;;
        -h|--help) show_help; exit 0 ;;
        *) log_err "unknown argument: $1"; show_help >&2; exit 1 ;;
    esac
done

# 단계 로그: 화면 + (verbose 일 때) LOG_FILE
step() {
    log_info "$*"
    if [[ "$VERBOSE" == true ]]; then
        printf '[%s] %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
    fi
}
warn_step() {
    log_warn "$*"
    printf '[%s] WARN: %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
}
err_step() {
    log_err "$*"
    printf '[%s] ERROR: %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
}
fail() { err_step "$*"; exit 1; }

REPO_URL="https://github.com/mattpocock/skills.git"
CLONE_DIR="${HOME}/.mattpocock-skills"
GLOBAL_SKILLS="$(opencode_config_dir)/skills"
TARGET="${GLOBAL_SKILLS}/mattpocock-skills"
BACKUP_ROOT="${HOME}/.opencode-skill-backups"
CATEGORIES=(engineering productivity)
MARKER="${TARGET}/.version"

step "경로 결정"
step "  Clone   : ${CLONE_DIR}"
step "  Target  : ${TARGET}"
step "  Backup  : ${BACKUP_ROOT} (skills scan 밖)"
step "  Version : ${VERSION}"

# ------------------------------------------------------------
# Step 1. Prereq check
# ------------------------------------------------------------
step "선행 조건 검증"

if command -v git >/dev/null 2>&1; then
    step "  Git     : $(git --version </dev/null 2>&1)"
else
    fail "git not found in PATH. 설치: sudo apt install -y git"
fi

if command -v opencode >/dev/null 2>&1; then
    OC_LINE="$(timeout 20 opencode --version </dev/null 2>&1 | strip_ansi | head -n 1 || true)"
    step "  OpenCode: ${OC_LINE:-unknown}"
else
    fail "opencode CLI not found. 설치: https://opencode.ai/docs (또는 npm install -g opencode-ai)"
fi

if [[ "$DRY_RUN" == true ]]; then
    step "[DRY-RUN] Step 0-1 통과. 실제 clone/복사 안 함."
    step "[DRY-RUN] 실 실행: ./scripts/install-mattpocock-skills.sh  (--dry-run 빼고)"
    exit 0
fi

# ------------------------------------------------------------
# Step 2. Clone or update source
# ------------------------------------------------------------
step "Source clone (version ${VERSION})"

# git 이 자격 증명을 물어 hang 되지 않도록 프롬프트를 끈다. 네트워크 호출은 timeout 으로 감싼다.
export GIT_TERMINAL_PROMPT=0

if [[ -d "${CLONE_DIR}/.git" ]]; then
    step "  기존 clone 발견: ${CLONE_DIR}"
    step "  fetch + checkout ${VERSION} (idempotent)"
    timeout 300 git -C "$CLONE_DIR" fetch --tags --prune </dev/null >>"$LOG_FILE" 2>&1 || \
        warn_step "  git fetch 실패 (오프라인일 수 있음). 기존 checkout 으로 계속 진행."
    if ! git -C "$CLONE_DIR" checkout "$VERSION" </dev/null >>"$LOG_FILE" 2>&1; then
        step "  tag ${VERSION} not found, falling back to main"
        git -C "$CLONE_DIR" checkout main </dev/null >>"$LOG_FILE" 2>&1 || true
        timeout 120 git -C "$CLONE_DIR" pull --ff-only </dev/null >>"$LOG_FILE" 2>&1 || \
            warn_step "  git pull --ff-only 실패. 현재 checkout 으로 계속 진행."
    fi
    step "  checkout 완료: ${VERSION} (또는 main fallback)"
else
    step "  새 clone 시작 (shallow, --depth 1 --branch ${VERSION})"
    rc=0
    timeout 300 git clone --depth 1 --branch "$VERSION" "$REPO_URL" "$CLONE_DIR" </dev/null >>"$LOG_FILE" 2>&1 || rc=$?
    if [[ ! -d "${CLONE_DIR}/.git" ]]; then
        fail "git clone failed (exit ${rc}): ${CLONE_DIR}/.git 없음. log: ${LOG_FILE}"
    fi
    step "  clone 완료: ${CLONE_DIR}"
fi

# ------------------------------------------------------------
# Step 3. Collect upstream skills
# ------------------------------------------------------------
step "upstream skill 수집"

# 각 줄: category<TAB>name<TAB>source-dir
SOURCE_LIST="$(mktemp)"
EXISTING_LIST="$(mktemp)"
trap 'rm -f "$SOURCE_LIST" "$EXISTING_LIST"' EXIT

for category in "${CATEGORIES[@]}"; do
    category_dir="${CLONE_DIR}/skills/${category}"
    if [[ ! -d "$category_dir" ]]; then
        err_step "skills/${category} 디렉토리가 없습니다: ${category_dir}"
        fail "  mattpocock/skills repo 구조가 변경되었을 수 있습니다. version=${VERSION} 확인."
    fi
    for src in "$category_dir"/*/; do
        [[ -f "${src}SKILL.md" ]] || continue
        name="$(basename "$src")"
        printf '%s\t%s\t%s\n' "$category" "$name" "${src%/}" >>"$SOURCE_LIST"
    done
done

SOURCE_COUNT="$(wc -l <"$SOURCE_LIST" | tr -d ' ')"
if (( SOURCE_COUNT == 0 )); then
    fail "upstream 에서 SKILL.md 를 하나도 찾지 못했습니다."
fi
step "  발견: ${SOURCE_COUNT}개 skill"

# ------------------------------------------------------------
# Step 4. Detect name collisions
# ------------------------------------------------------------
step "이름 충돌 검사"

# skill 이름 -> 이미 설치된 위치 (target 밖의 SKILL.md 만, 먼저 찾은 것 우선)
declare -A EXISTING=()
for root in "$GLOBAL_SKILLS" "${HOME}/.claude/skills" "${HOME}/.agents/skills"; do
    [[ -d "$root" ]] || continue
    while IFS= read -r f; do
        case "$f" in
            "$TARGET"/*) continue ;;
        esac
        name="$(basename "$(dirname "$f")")"
        if [[ -z "${EXISTING[$name]:-}" ]]; then
            EXISTING[$name]="$f"
        fi
    done < <(find "$root" -name SKILL.md -type f 2>/dev/null | sort)
done

INSTALL_LIST=()
SKIP_LIST=()
while IFS=$'\t' read -r category name src; do
    if [[ "$INCLUDE_COLLISIONS" == false && -n "${EXISTING[$name]:-}" ]]; then
        SKIP_LIST+=("${name}|${EXISTING[$name]}")
    else
        INSTALL_LIST+=("${category}"$'\t'"${name}"$'\t'"${src}")
    fi
done <"$SOURCE_LIST"

SKIP_COUNT="${#SKIP_LIST[@]}"
INSTALL_COUNT="${#INSTALL_LIST[@]}"

if (( SKIP_COUNT > 0 )); then
    step "  같은 이름의 skill 이 이미 있어 건너뜀: ${SKIP_COUNT}개"
    for item in "${SKIP_LIST[@]}"; do
        step "    - ${item%%|*}  (기존: ${item#*|})"
    done
    step "  현재 version 을 강제로 덮으려면 --include-collisions 사용."
else
    step "  충돌 없음."
fi

# ------------------------------------------------------------
# Step 5. Sync to user-level skills/
# ------------------------------------------------------------
step "User-level skill 동기화"

mkdir -p "$GLOBAL_SKILLS"

SHOULD_COPY=true
if [[ -f "$MARKER" && -d "$TARGET" ]]; then
    installed_version="$(tr -d '[:space:]' <"$MARKER")"
    # source(clone) 가 target 보다 새롭지 않으면 같은 version 일 때 SKIP
    if [[ "$installed_version" == "$VERSION" ]] && ! [[ "$CLONE_DIR" -nt "$TARGET" ]]; then
        step "  이미 최신 (${installed_version}). SKIP."
        SHOULD_COPY=false
    else
        step "  새 version 또는 source 변경 감지. 재설치."
    fi
fi

if [[ "$SHOULD_COPY" == true ]]; then
    if [[ -d "$TARGET" ]]; then
        mkdir -p "$BACKUP_ROOT"
        bak="${BACKUP_ROOT}/mattpocock-skills.bak.$(date +%Y%m%d-%H%M%S)"
        mv "$TARGET" "$bak"
        step "  백업 생성: ${bak}"
        # 최신 3개만 유지 (새 백업 포함). find|sort|tail 은 파이프 실패가 set -e 를 깨지 않도록 process substitution 사용.
        OLD_BAKS=()
        while IFS= read -r old; do
            OLD_BAKS+=("$old")
        done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name 'mattpocock-skills.bak.*' \
                    -printf '%T@ %p\n' 2>/dev/null | sort -rn | tail -n +4 | cut -d' ' -f2-)
        for old in "${OLD_BAKS[@]}"; do
            rm -rf "$old"
            step "  오래된 백업 삭제: $(basename "$old")"
        done
    fi

    mkdir -p "$TARGET"
    for item in "${INSTALL_LIST[@]+"${INSTALL_LIST[@]}"}"; do
        IFS=$'\t' read -r category name src <<<"$item"
        mkdir -p "${TARGET}/skills/${category}"
        cp -R "$src" "${TARGET}/skills/${category}/${name}"
    done

    printf '%s\n' "$VERSION" >"$MARKER"
    step "  복사 완료: ${INSTALL_COUNT}개 skill -> ${TARGET}/skills/<category>/<name>"
fi

# ------------------------------------------------------------
# Step 6. Verify
# ------------------------------------------------------------
step "설치 검증"

INSTALLED_COUNT="$(find "${TARGET}/skills" -name SKILL.md -type f 2>/dev/null | wc -l | tr -d ' ')"
if (( INSTALLED_COUNT < 1 )); then
    fail "설치된 SKILL.md 가 없습니다: ${TARGET}/skills"
fi

step "  검증: SKILL.md ${INSTALLED_COUNT} 개 (이번 실행 복사 ${INSTALL_COUNT} 개, 건너뜀 ${SKIP_COUNT} 개)"

# -print -quit 로 파이프 대신 첫 파일만 취해 SIGPIPE 로 인한 pipefail 실패를 피한다.
FIRST_SKILL_MD="$(find "${TARGET}/skills" -name SKILL.md -type f -print -quit)"
FIRST_SIZE="$(wc -c <"$FIRST_SKILL_MD" | tr -d ' ')"
if (( FIRST_SIZE < 100 )); then
    fail "첫 SKILL.md 가 100 bytes 미만입니다: ${FIRST_SKILL_MD}"
fi
step "  검증: frontmatter 포함 확인 ($(basename "$(dirname "$FIRST_SKILL_MD")"), ${FIRST_SIZE} bytes)"

PLUGIN_JSON="${CLONE_DIR}/.claude-plugin/plugin.json"
if [[ -f "$PLUGIN_JSON" ]]; then
    PLUGIN_VERSION="$(python3 -I -c 'import json, sys
try:
    print(json.load(open(sys.argv[1], encoding="utf-8")).get("version", "unknown"))
except Exception:
    print("unknown")' "$PLUGIN_JSON" 2>/dev/null || echo unknown)"
    step "  검증: .claude-plugin/plugin.json version=${PLUGIN_VERSION} (요청 ${VERSION})"
else
    warn_step "  .claude-plugin/plugin.json 없음"
fi

# ------------------------------------------------------------
# Step 7. Done
# ------------------------------------------------------------
cat <<EOF

============================================================
mattpocock/skills 설치 완료
============================================================

Source : ${CLONE_DIR} (version ${VERSION})
Target : ${TARGET}/skills/ (OpenCode 자동 스캔, ${INSTALLED_COUNT} 개)

다음 단계: OpenCode TUI 재시작 — startup 시 skill catalog reload

사용법 (어디서든):
  opencode run --auto 'grill me about this plan'
  opencode run --auto 'use the tdd skill for the checkout feature'
  opencode run --auto 'use the to-spec skill on this conversation'
  opencode run --auto 'use the code-review skill on the current diff'
  opencode run --auto 'use the setup-matt-pocock-skills skill'

업데이트:
  ./scripts/install-mattpocock-skills.sh              (핀 version 재적용)
  ./scripts/install-mattpocock-skills.sh --version v1.4.0

제거:
  rm -rf "${TARGET}"
  rm -rf "${CLONE_DIR}"   # source 도 제거

EOF

step "log: ${LOG_FILE}"
exit 0
