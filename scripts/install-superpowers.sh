#!/usr/bin/env bash
# scripts/install-superpowers.sh
# ============================================================
# obra/superpowers 자동 설치 스크립트 (Linux/Ubuntu 포트, install-superpowers.ps1 대응)
#
# 용도: GitHub `obra/superpowers` (v7.0.0, MIT) 의 15개 스킬을
#       OpenCode plugin 으로 등록한다.
#       plugin 이 `config.skills.paths` 에 스킬 디렉토리를 주입하므로
#       스킬이 자동 발견되고, `using-superpowers` 부트스트랩이
#       세션 첫 메시지에 주입된다.
#
# 등록 위치:
#   - 프로젝트 `opencode.jsonc` 의 "plugin" 배열 (repo source-of-truth)
#   - 전역 `~/.config/opencode/opencode.jsonc` 는 `scripts/sync-global-config.sh` 로 동기화한다.
#     (이 스크립트는 전역 config 를 직접 수정하지 않고 확인만 한다.)
#
# 함께 하는 일:
#   1. prereq 검증 (git / node / npm / opencode)
#   2. opencode 버전으로 V1("plugin") / V2("plugins") 키 판별
#   3. npm 로 package 를 `~/.config/opencode/node_modules/superpowers` 에 설치
#   3b. `~/.agents/skills/<name>` 에 symlink 생성 (Windows junction 대응, 슬래시 명령 노출용)
#   4. `SUPERPOWERS_DISABLE_TELEMETRY=1` 을 셸 프로파일(~/.bashrc, ~/.zshrc, ~/.profile)에 영구 기록
#      (Windows User 환경변수 대응. 같은 이름의 export 가 있으면 덮어쓰지 않음)
#   5. `opencode debug skill` 로 superpowers 스킬 등록 검증
#
# 멱등: 여러 번 실행해도 OK.
# 재실행: ./scripts/install-superpowers.sh
# 상세 로그: --verbose
# 미리보기: --dry-run (Step 0-2 까지만 수행)
#
# 2026-10-21 첫 작성. obra/superpowers v7.0.0 (MIT).
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 source 하는 common.sh 의 log_* 함수가 사용
SCRIPT_TAG="install-superpowers"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

VERSION="v7.0.0"
LOG_FILE="${TMPDIR:-/tmp}/install-superpowers-$(date +%Y%m%d-%H%M%S).log"

show_help() {
    cat <<'EOF'
사용법: install-superpowers.sh [--version vX.Y.Z] [--verbose] [--dry-run] [-h|--help]

  --version vX.Y.Z  설치할 obra/superpowers 태그 (기본: v7.0.0, PowerShell -Version)
  --verbose         npm 출력을 화면에도 표시 (PowerShell -VerboseOutput)
  --dry-run         prereq / 프로젝트 config 확인까지만 수행 (PowerShell -DryRun)
  -h, --help        도움말

비대화형 실행 (npm 등 모든 외부 명령은 stdin 을 /dev/null 로 받음).
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --version)
            [[ $# -ge 2 ]] || die "--version 에 값이 필요함 (예: --version v7.0.0)"
            VERSION="$2"
            shift 2
            ;;
        --verbose|-v) VERBOSE=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        -h|--help) show_help; exit 0 ;;
        *) log_err "unknown argument: $1"; show_help >&2; exit 1 ;;
    esac
done

REPO_URL="https://github.com/obra/superpowers.git"
PLUGIN_SPEC="superpowers@git+https://github.com/obra/superpowers.git#${VERSION}"
EXPECTED_SKILL_COUNT=15   # v7.0.0 의 스킬 수. --version 을 올릴 때 이 값도 같이 올린다.
USER_CONFIG_DIR="$(opencode_config_dir)"
PROJECT_CONFIG="${REPO_ROOT}/opencode.jsonc"
USER_CONFIG="${USER_CONFIG_DIR}/opencode.jsonc"
PACKAGE_DIR="${USER_CONFIG_DIR}/node_modules/superpowers"
AGENT_SKILLS_DIR="${HOME}/.agents/skills"

# 단계 로그: 화면 + LOG_FILE
step() {
    log_info "$*"
    printf '[%s] %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
}
warn_step() {
    log_warn "$*"
    printf '[%s] WARN: %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
}
err_step() {
    log_err "$*"
    printf '[%s] ERROR: %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
}

# persist_env <NAME> <VALUE> — 셸 프로파일에 export 를 멱등 추가 (Windows User 환경변수 대응).
# 같은 NAME 의 export 가 이미 있으면 덮어쓰지 않고 값만 비교해 알린다.
persist_env() {
    local name="$1" value="$2" profile
    case "${SHELL:-}" in
        */zsh) profile="${HOME}/.zshrc" ;;
        */bash) profile="${HOME}/.bashrc" ;;
        *) profile="${HOME}/.profile" ;;
    esac
    if [[ -f "$profile" ]] && grep -qE "^[[:space:]]*export ${name}=" "$profile"; then
        if grep -qE "^[[:space:]]*export ${name}=${value}[[:space:]]*$" "$profile"; then
            step "  ${profile} 에 이미 기록됨 (${name})"
        else
            warn_step "${profile} 에 ${name} 이 다른 값으로 이미 있음. 확인 후 수동 수정 필요."
        fi
    else
        printf '\n# %s (install-superpowers.sh)\nexport %s=%s\n' "$name" "$name" "$value" >>"$profile"
        step "  ${profile} 에 기록 완료: export ${name}=${value}"
    fi
}

step "경로 결정 중"
step "  Repo root     : ${REPO_ROOT}"
step "  Project config: ${PROJECT_CONFIG}"
step "  User config   : ${USER_CONFIG}"
step "  Package dir   : ${PACKAGE_DIR}"
step "  Version       : ${VERSION}"

# ------------------------------------------------------------
# Step 1. Prereq check (실패 항목을 모두 보여 준 뒤 종료)
# ------------------------------------------------------------
step "선행 조건 검증"

PREREQ_OK=true

if command -v git >/dev/null 2>&1; then
    step "  Git: $(git --version </dev/null 2>&1)"
else
    err_step "git not found in PATH. 설치: sudo apt install -y git"
    PREREQ_OK=false
fi

if command -v node >/dev/null 2>&1; then
    step "  Node: $(node --version </dev/null 2>&1)"
else
    err_step "node not found in PATH. Node.js 18+ 설치 (예: nvm install --lts)."
    PREREQ_OK=false
fi

if command -v npm >/dev/null 2>&1; then
    step "  npm: $(timeout 20 npm --version </dev/null 2>&1 || echo unknown)"
else
    err_step "npm not found in PATH. Node.js 와 함께 설치됨."
    PREREQ_OK=false
fi

PLUGIN_KEY="plugin"
OC_VERSION=""
if command -v opencode >/dev/null 2>&1; then
    OC_RAW="$(timeout 20 opencode --version </dev/null 2>&1)" || {
        err_step "opencode --version 실행 실패."
        PREREQ_OK=false
        OC_RAW=""
    }
    OC_VERSION="$(printf '%s\n' "$OC_RAW" | strip_ansi | tr -d '\r' | head -n1)"
    if [[ -n "$OC_VERSION" ]]; then
        step "  OpenCode: ${OC_VERSION}"
        # V2 는 major >= 2 이고 config key 가 "plugins" 로 바뀐다 (upstream INSTALL.md).
        OC_SEMVER="$(first_semver "$OC_VERSION")"
        OC_MAJOR="${OC_SEMVER%%.*}"
        if [[ -n "$OC_MAJOR" ]] && (( OC_MAJOR >= 2 )); then
            PLUGIN_KEY="plugins"
            step "  Config key   : plugins (OpenCode V2)"
        else
            step "  Config key   : plugin (OpenCode V1)"
        fi
    fi
else
    err_step "opencode CLI not found. 설치: https://opencode.ai/docs (npm 사용 시 'npm install -g opencode-ai')."
    PREREQ_OK=false
fi

if [[ "$PREREQ_OK" != true ]]; then
    err_step "선행 조건 검증 실패."
    exit 1
fi

# ------------------------------------------------------------
# Step 2. Verify plugin registration in project config
# ------------------------------------------------------------
step "프로젝트 opencode.jsonc 의 plugin 등록 확인"

if [[ ! -f "$PROJECT_CONFIG" ]]; then
    err_step "프로젝트 config 없음: ${PROJECT_CONFIG}"
    exit 1
fi

SPEC_RE='superpowers@git\+https://github\.com/obra/superpowers\.git'

if grep -Eq "$SPEC_RE" "$PROJECT_CONFIG"; then
    step "  [OK] plugin 배열에 superpowers 항목 있음"
else
    warn_step "plugin 배열에 superpowers 항목 없음."
    warn_step "  프로젝트 opencode.jsonc 의 \"${PLUGIN_KEY}\" 배열에 아래 줄을 추가하십시오:"
    printf '    "%s",\n' "$PLUGIN_SPEC" >&2
    warn_step "  (프로젝트 config 가 source-of-truth 이므로 여기만 고치면 전역 복사본에도 반영된다)"
fi

if [[ -f "$USER_CONFIG" ]] && grep -Eq "$SPEC_RE" "$USER_CONFIG"; then
    step "  [OK] 전역 config 에도 superpowers 항목 있음"
else
    warn_step "전역 config 에 superpowers 항목 없음 → scripts/sync-global-config.sh 를 실행하십시오."
fi

if [[ "$DRY_RUN" == true ]]; then
    step "[DRY-RUN] Step 0-2 통과. package 설치 / 환경변수 설정 / 검증 안 함."
    step "[DRY-RUN] 실 실행: ./scripts/install-superpowers.sh  (--dry-run 빼고)"
    exit 0
fi

# ------------------------------------------------------------
# Step 3. Install the package on disk
# ------------------------------------------------------------
# upstream 이 Windows 에서 안내한 fallback 과 동일:
#   npm install superpowers@git+https://github.com/obra/superpowers.git --prefix ~/.config/opencode
step "package 설치 (npm, prefix=${USER_CONFIG_DIR})"

mkdir -p "$USER_CONFIG_DIR"

NPM_LOGLEVEL=(--loglevel=error)
[[ "$VERBOSE" == true ]] && NPM_LOGLEVEL=()

# git clone 이 포함되므로 timeout 으로 감싸고 stdin 은 닫는다.
rc=0
if [[ "$VERBOSE" == true ]]; then
    timeout 900 npm install "$PLUGIN_SPEC" --prefix "$USER_CONFIG_DIR" --no-audit --no-fund "${NPM_LOGLEVEL[@]}" \
        </dev/null 2>&1 | tee -a "$LOG_FILE" || rc=$?
else
    timeout 900 npm install "$PLUGIN_SPEC" --prefix "$USER_CONFIG_DIR" --no-audit --no-fund "${NPM_LOGLEVEL[@]}" \
        </dev/null >>"$LOG_FILE" 2>&1 || rc=$?
fi
if (( rc != 0 )); then
    err_step "npm install 실패 (exit ${rc}). spec: ${PLUGIN_SPEC} (124 이면 timeout). log: ${LOG_FILE}"
    err_step "  수동 확인: git ls-remote ${REPO_URL}"
    exit 1
fi

if [[ ! -f "${PACKAGE_DIR}/package.json" ]]; then
    err_step "설치 후 package.json 없음: ${PACKAGE_DIR}/package.json"
    exit 1
fi

INSTALLED_VERSION="$(node -e 'process.stdout.write(String(require(process.argv[1]).version))' \
    "${PACKAGE_DIR}/package.json" 2>/dev/null || true)"
if [[ -z "$INSTALLED_VERSION" ]]; then
    warn_step "package.json 파싱 실패 — 버전만 확인 불가"
fi
step "  설치 완료: ${PACKAGE_DIR} (version=${INSTALLED_VERSION:-unknown})"

# 스킬 디렉토리 존재 확인
SKILL_COUNT=0
if [[ -d "${PACKAGE_DIR}/skills" ]]; then
    SKILL_COUNT="$(find "${PACKAGE_DIR}/skills" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
fi
if (( SKILL_COUNT < 1 )); then
    err_step "skills/ 디렉토리가 없거나 비어 있음: ${PACKAGE_DIR}/skills"
    exit 1
fi
if (( SKILL_COUNT != EXPECTED_SKILL_COUNT )); then
    warn_step "설치된 스킬 수 ${SKILL_COUNT} ≠ 기대값 ${EXPECTED_SKILL_COUNT} (버전 ${VERSION} 기준). 다른 버전을 쓸 때는 기대값을 갱신하십시오."
fi
step "  스킬 디렉토리 ${SKILL_COUNT} 개 확인"

# ------------------------------------------------------------
# Step 3b. Global skill symlinks (slash command visibility)
# ------------------------------------------------------------
# plugin 이 주입하는 skills.paths 는 `/` 명령 목록 생성에서 빠지고,
# 프로젝트가 자체 skills.paths 를 정의하면 전역 skills.paths 도 덮어써진다.
# `~/.agents/skills/<name>` 은 모든 프로젝트에서 스캔되는 기본 경로다.
# (Windows 에서는 junction, Linux 에서는 symlink 로 대응)
step "전역 skill symlink 생성 (${AGENT_SKILLS_DIR})"
mkdir -p "$AGENT_SKILLS_DIR"

LINK_CREATED=0
LINK_KEPT=0
LINK_SKIPPED=0
for src in "${PACKAGE_DIR}/skills"/*/; do
    [[ -d "$src" ]] || continue
    name="$(basename "$src")"
    link="${AGENT_SKILLS_DIR}/${name}"
    target="${PACKAGE_DIR}/skills/${name}"
    if [[ -L "$link" ]]; then
        if [[ "$(readlink "$link")" == "$target" ]]; then
            LINK_KEPT=$((LINK_KEPT + 1))
            continue
        fi
        # 오래된 대상의 symlink 만 교체한다. 실제 디렉터리는 건드리지 않는다.
        rm -f "$link"
    elif [[ -e "$link" ]]; then
        warn_step "  ${name}: 이미 실제 디렉터리가 있어 건너뜀 (수동 확인 필요)"
        LINK_SKIPPED=$((LINK_SKIPPED + 1))
        continue
    fi
    ln -s "$target" "$link"
    LINK_CREATED=$((LINK_CREATED + 1))
done
step "  symlink: 생성 ${LINK_CREATED}, 유지 ${LINK_KEPT}, 건너뜀 ${LINK_SKIPPED}"

# ------------------------------------------------------------
# Step 4. Telemetry opt-out (영구)
# ------------------------------------------------------------
# upstream 은 시각 companion 기능에서 Prime Radiant 로고를 내려받는다.
# 우리 정책은 telemetry off (omO PostHog off 와 동일) 이므로 env var 로 차단한다.
step "telemetry opt-out 설정"
persist_env SUPERPOWERS_DISABLE_TELEMETRY 1
export SUPERPOWERS_DISABLE_TELEMETRY=1

# ------------------------------------------------------------
# Step 5. Verify skill registration
# ------------------------------------------------------------
step "스킬 등록 검증 (opencode debug skill)"

# cold start measured at 65s (fresh HOME); 60s cut it off. 120s = 2x per AGENTS.md §10.
SKILL_JSON="$(timeout 120 opencode debug skill </dev/null 2>/dev/null || true)"
# grep 은 매치가 없으면 1 을 반환하므로 || true 로 보호한다.
SP_COUNT="$(printf '%s' "$SKILL_JSON" | grep -oE '"location"[[:space:]]*:[[:space:]]*"[^"]*superpowers[^"]*"' | wc -l | tr -d ' ' || true)"
SP_COUNT="${SP_COUNT:-0}"

if [[ -z "${SKILL_JSON//[[:space:]]/}" ]]; then
    warn_step "opencode debug skill 출력이 비어 있음. OpenCode 를 재시작한 뒤 다시 실행하십시오."
elif (( SP_COUNT >= SKILL_COUNT )); then
    step "  [OK] superpowers 스킬 ${SP_COUNT} 개 등록됨 (설치된 ${SKILL_COUNT} 개)"
else
    warn_step "superpowers 스킬 ${SP_COUNT} 개만 감지됨 (설치된 ${SKILL_COUNT} 개). OpenCode TUI 를 재시작한 뒤 재실행하십시오."
    warn_step "  로그 확인: opencode run --print-logs \"hello\" 2>&1 | grep superpowers"
fi

# ------------------------------------------------------------
# Step 6. Done
# ------------------------------------------------------------
echo ""
echo "============================================================"
echo "obra/superpowers 설치 완료"
echo "============================================================"
echo ""
echo "Version      : ${INSTALLED_VERSION:-unknown} (spec: ${PLUGIN_SPEC})"
echo "Package dir  : ${PACKAGE_DIR}"
echo "Plugin key   : ${PLUGIN_KEY}"
echo "Telemetry    : SUPERPOWERS_DISABLE_TELEMETRY=1 (off)"
echo "Slash cmds   : /using-superpowers 등 ${SKILL_COUNT}개 (~/.agents/skills symlink)"
echo ""
echo "다음 단계:"
echo "  1. OpenCode TUI 재시작 — config 와 plugin 은 startup 시 1회 로드"
echo "  2. 다른 폴더에서도 쓰려면 scripts/sync-global-config.sh 를 실행 (전역 ${USER_CONFIG} 동기화)"
echo "  3. 새 셸을 열거나 'source' 로 프로파일을 다시 읽어 SUPERPOWERS_DISABLE_TELEMETRY 를 적용"
echo ""
echo "사용법 (어디서든):"
echo "  opencode run --auto 'use skill tool to list skills'"
echo "  opencode run --auto 'Tell me about your superpowers'"
echo ""
echo "제공되는 스킬 ${SKILL_COUNT}개:"
find "${PACKAGE_DIR}/skills" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | sort | sed 's/^/  - /'
echo ""
echo "업데이트:"
echo "  ./scripts/install-superpowers.sh --version v7.0.1"
echo ""
echo "제거:"
echo "  # 1) opencode.jsonc 의 plugin 배열에서 superpowers 항목 삭제"
echo "  # 2) rm -rf '${PACKAGE_DIR}'"
echo "  # 3) ~/.agents/skills 의 superpowers 심볼릭 링크 삭제"
echo ""
step "log: ${LOG_FILE}"
