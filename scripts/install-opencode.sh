#!/usr/bin/env bash
# scripts/install-opencode.sh
# shellcheck disable=SC2034  # SCRIPT_TAG/DRY_RUN/VERBOSE are read by lib/common.sh; PROGRESS_FILES is read via nameref
# ============================================================
# OpenCode 설치기 — MiniMax thinking effort fork 우선 (Ubuntu/Linux 포트)
# (원본: scripts/install-opencode.ps1, 2026-10-21 첫 작성)
#
# 용도:
#   우리 프로젝트가 권장하는 OpenCode 를 설치한다.
#
#   1순위 — private fork (MiniMax M3.1 thinking effort 제어)
#     https://github.com/ezreal12/opencode-bun144-thinking-effort
#     gh 로 접근 가능하면 clone -> 빌드 -> 설치.
#
#   2순위 — fork 접근 불가
#     (gh 미설치 / 로그인 없음 / 권한 없음 / 클론 실패 / 빌드 실패)
#     -> 사용자가 직접 설치한 opencode 가 있는지 확인.
#     -> 있으면 그 버전으로 계속 진행 (exit 0).
#     -> 없으면 설치를 강제하고 종료 (exit 1).
#
# 함께 하는 일:
#   1. prereq 검증 (git / node / npm 은 필수, gh / bun 은 선택)
#   2. gh 인증 상태 + fork 저장소 접근 판정
#   3. (접근 가능) clone -> bun install -> 빌드 -> 배치 -> PATH 등록 -> 검증
#   4. (접근 불가) 셀프 설치본 확인. 없으면 강제 종료.
#
# 포크 빌드 산출물 규칙:
#   - OPENCODE_CHANNEL=minimax 로 빌드한다. 이 채널은 npm 에 없으므로
#     내부 업데이트 조회가 실패한다. 그 결과 `opencode upgrade` 가
#     공식 바이너리로 덮어쓰지 않는다.
#     (installation/index.ts:74 — NPM_TAG = InstallationChannel)
#   - OPENCODE_VERSION 로 포크임을 표시한다.
#   - OPENCODE_DISABLE_AUTOUPDATE=1 을 사용자 환경변수로 둔다 (이중 안전망).
#   - OPENCODE_DISABLE_CHANNEL_DB=1 도 사용자 환경변수로 둔다 (기존 opencode.db 공유).
#
# Linux 차이점:
#   - PATH / 환경변수: Windows 사용자 환경변수 대신 ~/.bashrc 끝에 표시된 블록
#     (BEGIN/END 마커)을 쓴다. 다시 실행하면 블록만 교체한다.
#     Ubuntu 기본 ~/.profile 은 로그인 셸에서 ~/.bashrc 를 읽으므로 bash 로그인
#     셸에서도 적용된다. 다른 셸(zsh 등)을 쓰면 해당 rc 파일에 같은 블록을 넣어야 한다.
#   - 빌드 툴체인: Visual Studio C++ 대신 cc / c++ / make 를 본다.
#     없으면 설치 명령을 출력만 하고 sudo 는 실행하지 않는다.
#   - 설치 명령 안내: winget 대신 apt / 공식 설치 스크립트 명령을 출력한다.
#
# 멱등: 여러 번 실행해도 OK. 같은 버전이 있으면 건너뛴다.
# 재실행: ./scripts/install-opencode.sh
# 미리보기: ./scripts/install-opencode.sh --dry-run
# 상세 로그: --verbose
#
# fork 경로 선행 조건:
#   - gh CLI 로그인 (활성 계정에 private 저장소 접근 권한 필요)
#   - bun (모노레포 빌드. 루트 package.json 이 bun@^1.4.4 요구)
#   - 디스크 약 2 GB (node_modules)
#
# 옵션:
#   --build-native     C/C++ 툴체인이 있으면 bun 설치 스크립트를 실행한다 (ps1 -BuildNative)
#   --skip-web-ui      웹 화면 묶음을 빌드에서 제외한다 (ps1 -SkipWebUi)
#   --force-fallback   fork 경로를 건너뛰고 셀프 설치 경로로 간다 (ps1 -ForceFallback)
#   --source-dir DIR   클론 위치 지정 (기본: ~/.opencode-fork-src)
#   --install-dir DIR  설치 위치 지정 (기본: ~/.opencode/bin). 지정하면 PATH/환경변수를 건드리지 않는다.
#   --dry-run          미리보기 (ps1 -DryRun)
#   --verbose          상세 로그 (ps1 -VerboseOutput)
# ============================================================

set -euo pipefail

SCRIPT_TAG="install-opencode"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

usage() {
    cat <<'EOF'
Usage: scripts/install-opencode.sh [options]

OpenCode 설치기 (MiniMax thinking effort fork 우선). Ubuntu/Linux 포트.
  fork 접근 가능: gh clone -> bun 빌드 -> ~/.opencode/bin/opencode 설치 -> ~/.bashrc 블록으로 PATH 등록
  fork 접근 불가: 기존 opencode 확인 (있으면 계속, 없으면 exit 1)

Options:
  --dry-run          실제 변경 없이 계획만 출력
  --verbose          상세 로그
  --skip-web-ui      웹 화면 묶음을 빌드에서 제외 (--skip-embed-web-ui)
  --force-fallback   fork 경로를 건너뛰고 기존 설치본 확인으로 진행
  --build-native     C/C++ 툴체인(cc, c++, make)이 있으면 bun 설치 스크립트 실행
  --source-dir DIR   클론 위치 (기본: ~/.opencode-fork-src)
  --install-dir DIR  설치 위치 (기본: ~/.opencode/bin). 지정 시 PATH/환경변수는 건드리지 않음
  -h, --help         이 도움말
EOF
}

# ── 상수 ──────────────────────────────────────────────────────────
FORK_OWNER="ezreal12"
FORK_REPO="opencode-bun144-thinking-effort"
FORK_URL="https://github.com/$FORK_OWNER/$FORK_REPO.git"
FORK_WEB_URL="https://github.com/$FORK_OWNER/$FORK_REPO"
FORK_BRANCH="main"
FORK_CHANNEL="minimax"
FORK_VERSION="1.19.4+minimax.5"
OFFICIAL_VERSION="1.19.4"
REQUIRED_BUN_VERSION="1.4.4"
USER_BIN_REL=".opencode/bin"

PATH_BLOCK_BEGIN="# >>> opencode-config: opencode fork PATH (install-opencode.sh) >>>"
PATH_BLOCK_END="# <<< opencode-config: opencode fork PATH (install-opencode.sh) <<<"

# ── 인자 ──────────────────────────────────────────────────────────
SKIP_WEB_UI=false
FORCE_FALLBACK=false
BUILD_NATIVE=false
SOURCE_DIR=""
INSTALL_DIR=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run) DRY_RUN=true ;;
        --verbose) VERBOSE=true ;;
        --skip-web-ui) SKIP_WEB_UI=true ;;
        --force-fallback) FORCE_FALLBACK=true ;;
        --build-native) BUILD_NATIVE=true ;;
        --source-dir)
            [[ $# -ge 2 ]] || die "--source-dir needs a value"
            SOURCE_DIR="$2"
            shift
            ;;
        --install-dir)
            [[ $# -ge 2 ]] || die "--install-dir needs a value"
            INSTALL_DIR="$2"
            shift
            ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "unknown argument: $1"; usage >&2; exit 1 ;;
    esac
    shift
done

# ── 출력 헬퍼 (콘솔 + 로그 파일) ─────────────────────────────────────
LOG_FILE="${TMPDIR:-/tmp}/install-opencode-$(date +%Y%m%d-%H%M%S).log"
_to_log() { printf '[%s] %s\n' "$(date -Is)" "$*" >>"$LOG_FILE" 2>/dev/null || true; }
step() { log_info "$*"; _to_log "$*"; }
warn_step() { log_warn "$*"; _to_log "WARN: $*"; }
err_step() { log_err "$*"; _to_log "ERROR: $*"; }
detail() { log_verbose "$*"; _to_log "$*"; }

# 네트워크/외부 명령 래퍼: 프롬프트 금지, stdin 차단.
gh_run() { GH_PROMPT_DISABLED=1 timeout 60 gh "$@" </dev/null; }

# 첫 줄 버전 문자열 (실패하면 빈 값)
tool_version() {
    local out
    out="$(timeout 20 "$@" </dev/null 2>&1)" || return 1
    out="$(strip_ansi <<<"$out")"
    printf '%s\n' "${out%%$'\n'*}"
}

# ================================================================
# Step 0. 경로 결정
# ================================================================
step "경로 결정 중"

REPO_ROOT_DIR="$REPO_ROOT"
USER_HOME="$HOME"
if [[ -z "$SOURCE_DIR" ]]; then SOURCE_DIR="$USER_HOME/.opencode-fork-src"; fi
CUSTOM_INSTALL=false
if [[ -n "$INSTALL_DIR" ]]; then
    CUSTOM_INSTALL=true
else
    INSTALL_DIR="$USER_HOME/$USER_BIN_REL"
fi
USER_BIN="$INSTALL_DIR"
FORK_BINARY="$USER_BIN/opencode"

step "  Repo root   : $REPO_ROOT_DIR"
step "  Fork URL    : $FORK_URL"
step "  Source dir  : $SOURCE_DIR"
step "  Install dir : $USER_BIN"
step "  Log file    : $LOG_FILE"

# ================================================================
# Step 1. 선행 조건 검증
# ================================================================
step "선행 조건 검증"

hard_ok=true
HAS_TOOLCHAIN=false
FORK_OK=false
FORK_REASON=""
FORK_ACCOUNT=""
FORK_INSTALLED=false
INSTALLED_VERSION=""

if command -v git >/dev/null 2>&1; then
    step "  Git   : $(tool_version git --version)"
else
    err_step "git 를 PATH 에서 찾지 못함. 설치: sudo apt install git  (https://git-scm.com/ 참고)"
    hard_ok=false
fi

if command -v node >/dev/null 2>&1; then
    step "  Node  : $(tool_version node --version)"
else
    err_step "node 를 PATH 에서 찾지 못함. https://nodejs.org/ 참고 (18+ 필요)."
    hard_ok=false
fi

if command -v npm >/dev/null 2>&1; then
    step "  npm   : $(tool_version npm --version)"
else
    err_step "npm 을 PATH 에서 찾지 못함. Node.js 와 함께 설치된다."
    hard_ok=false
fi

if command -v gh >/dev/null 2>&1; then
    step "  gh    : $(tool_version gh --version)"
else
    warn_step "  gh    : 없음. fork 설치 대신 셀프 설치 경로로 진행한다. (설치: sudo apt install gh 또는 https://cli.github.com/ 참고)"
fi

bun_ok=false
if command -v bun >/dev/null 2>&1; then
    bun_version="$(tool_version bun --version)"
    step "  bun   : $bun_version (빌드 요구: >= $REQUIRED_BUN_VERSION)"
    if [[ "$(printf '%s\n%s\n' "$REQUIRED_BUN_VERSION" "$bun_version" | sort -V | head -n1)" == "$REQUIRED_BUN_VERSION" ]]; then
        bun_ok=true
    else
        warn_step "  bun 이 $REQUIRED_BUN_VERSION 미만이다. fork 빌드는 bun@^$REQUIRED_BUN_VERSION 을 요구한다 (packages/script/src/index.ts)."
    fi
else
    warn_step "  bun   : 없음. fork 빌드에 필요하다. 공식 설치: curl -fsSL https://bun.sh/install | bash (https://bun.sh/ 참고)"
fi

if command -v cc >/dev/null 2>&1 && command -v c++ >/dev/null 2>&1 && command -v make >/dev/null 2>&1; then
    HAS_TOOLCHAIN=true
    step "  C/C++ : 탐지됨 (네이티브 의존성 빌드 가능)"
else
    warn_step "  C/C++ : 없음 (cc / c++ / make). 네이티브 빌드(tree-sitter-powershell)를 건너뛴다."
    warn_step "           이 패키지는 WASM 문법을 함께 배포한다. PowerShell 구문 강조만 약해진다."
    warn_step "           툴체인이 필요하면 'sudo apt install build-essential' 실행 후 --build-native 로 다시 실행하라 (sudo 는 직접 실행)."
fi

if [[ "$hard_ok" != true ]]; then
    err_step "선행 조건 검증 실패."
    exit 1
fi

# ================================================================
# Step 2. fork 접근 판정
# ================================================================
test_fork_access() {
    FORK_OK=false
    FORK_ACCOUNT=""
    if [[ "$FORCE_FALLBACK" == true ]]; then
        FORK_REASON="--force-fallback 로 강제된 우회 경로"
        return 0
    fi
    if ! command -v gh >/dev/null 2>&1; then
        FORK_REASON="gh CLI 가 PATH 에 없음"
        return 0
    fi
    if ! gh_run auth status >/dev/null 2>&1; then
        FORK_REASON="gh 로그인 상태가 아님 ('gh auth login' 필요)"
        return 0
    fi
    FORK_ACCOUNT="$(gh_run api user --jq .login 2>/dev/null)" || FORK_ACCOUNT=""
    if [[ -z "$FORK_ACCOUNT" ]]; then FORK_ACCOUNT="(확인 불가)"; fi
    if ! gh_run repo view "$FORK_OWNER/$FORK_REPO" --json name,visibility >/dev/null 2>&1; then
        FORK_REASON="활성 계정 '$FORK_ACCOUNT' 이(가) private 저장소에 접근할 수 없음"
        return 0
    fi
    FORK_OK=true
    FORK_REASON="접근 가능"
}

step "fork 저장소 접근 판정 중"
test_fork_access
step "  대상      : $FORK_WEB_URL"
step "  판정      : $FORK_REASON"
if [[ -n "$FORK_ACCOUNT" ]]; then step "  활성 계정 : $FORK_ACCOUNT"; fi

# bun 이 1.4.4 미만이면 빌드 wrapper(packages/script/src/index.ts)가
# 'requires bun@^1.4.4' 로 실패한다. clone/install 시간을 낭비하지 않도록
# fork 경로를 건너뛰고 fallback 으로 간다. (DryRun 은 그대로 진행)
if [[ "$FORK_OK" == true && "$bun_ok" != true && "$DRY_RUN" != true ]]; then
    warn_step "fork 접근은 가능하지만 bun 이 $REQUIRED_BUN_VERSION 미만이다. fork 빌드를 건너뛴다."
    FORK_OK=false
    FORK_REASON="bun < $REQUIRED_BUN_VERSION (빌드는 bun@^$REQUIRED_BUN_VERSION 필요)"
fi

# 원본 .ps1 의 Remove-Item 과 같은 역할이지만, 집/루트 같은 위험한 경로는 거부한다.
safe_remove_source() {
    case "$SOURCE_DIR" in
        ""|"/"|"$HOME"|"$HOME/") die "refusing to delete unsafe source dir: '$SOURCE_DIR'" ;;
    esac
    rm -rf -- "$SOURCE_DIR"
}

# ── Step 3-A. fork 설치 (성공 시 FORK_INSTALLED=true) ─────────────
install_fork() {
    step "fork 설치 시작"

    if [[ "$DRY_RUN" == true ]]; then
        step "  [DryRun] clone $FORK_URL -> $SOURCE_DIR (branch $FORK_BRANCH)"
        step "  [DryRun] bun install"
        step "  [DryRun] bun run build --single (channel=$FORK_CHANNEL version=$FORK_VERSION)"
        step "  [DryRun] 배치 -> $FORK_BINARY"
        return 0
    fi

    # ── 클론 ──
    local source_ready=false
    if [[ -e "$SOURCE_DIR" ]]; then
        if [[ -e "$SOURCE_DIR/.git" ]]; then
            step "  기존 클론 있음. origin/$FORK_BRANCH 로 갱신 시도."
            if GIT_TERMINAL_PROMPT=0 timeout 300 git -C "$SOURCE_DIR" fetch --depth 1 origin "$FORK_BRANCH" </dev/null >>"$LOG_FILE" 2>&1 \
                && GIT_TERMINAL_PROMPT=0 timeout 120 git -C "$SOURCE_DIR" reset --hard "origin/$FORK_BRANCH" </dev/null >>"$LOG_FILE" 2>&1; then
                step "  갱신 완료: origin/$FORK_BRANCH"
                source_ready=true
            fi
            if [[ "$source_ready" != true ]]; then
                step "  갱신 실패. 폴더를 지우고 다시 클론한다."
                safe_remove_source
            fi
        else
            step "  기존 폴더가 git 저장소가 아니다. 지우고 다시 클론한다."
            safe_remove_source
        fi
    fi

    if [[ "$source_ready" != true ]]; then
        mkdir -p "$(dirname "$SOURCE_DIR")"
        if gh_run_clone; then
            step "  클론 완료: $SOURCE_DIR"
            source_ready=true
        else
            warn_step "  클론 실패 (로그: $LOG_FILE)"
            FORK_OK=false
            FORK_REASON="클론 실패"
            return 1
        fi
    fi

    # ── 의존성 설치 ──
    step "  bun install 실행 중 (모노레포. 수 분 걸릴 수 있다)"
    local -a install_args=(install)
    # 설치 스크립트를 건너뛴다. 툴체인이 없거나 --build-native 가 없으면 네이티브 빌드를 생략한다.
    if [[ "$BUILD_NATIVE" != true || "$HAS_TOOLCHAIN" != true ]]; then
        install_args+=(--ignore-scripts)
    fi
    local install_log="${LOG_FILE%.log}.bun-install.log"
    if ! ( cd "$SOURCE_DIR" && timeout 3600 bun "${install_args[@]}" ) >"$install_log" 2>&1 </dev/null; then
        warn_step "  bun install 실패 (로그: $install_log)"
        FORK_OK=false
        FORK_REASON="bun install 실패"
        return 1
    fi

    # ── 빌드 ──
    step "  빌드 실행 중 (OPENCODE_CHANNEL=$FORK_CHANNEL OPENCODE_VERSION=$FORK_VERSION)"
    local -a build_args=(run --cwd packages/opencode build --single)
    if [[ "$SKIP_WEB_UI" == true ]]; then build_args+=(--skip-embed-web-ui); fi
    local build_log="${LOG_FILE%.log}.bun-build.log"
    if ! ( cd "$SOURCE_DIR" && OPENCODE_CHANNEL="$FORK_CHANNEL" OPENCODE_VERSION="$FORK_VERSION" timeout 3600 bun "${build_args[@]}" ) >"$build_log" 2>&1 </dev/null; then
        warn_step "  빌드 실패 (로그: $build_log)"
        FORK_OK=false
        FORK_REASON="빌드 실패"
        return 1
    fi
    detail "빌드 로그: $build_log"

    # ── 산출물 배치 ──
    local built
    built="$(find "$SOURCE_DIR/packages/opencode/dist" -type f -name opencode -print -quit 2>/dev/null || true)"
    if [[ -z "$built" ]]; then
        warn_step "  빌드 산출물을 찾지 못함."
        FORK_OK=false
        FORK_REASON="빌드 산출물 없음"
        return 1
    fi
    # install_fork 는 `|| true` 로 호출되어 set -e 가 꺼진 상태이므로 실패 지점을 직접 검사한다.
    if ! mkdir -p "$USER_BIN"; then
        warn_step "  설치 디렉터리 생성 실패: $USER_BIN"
        FORK_OK=false
        FORK_REASON="설치 디렉터리 생성 실패"
        return 1
    fi
    # install 은 대상 파일을 먼저 unlink 하므로 실행 중인 바이너리가 있어도 덮어쓸 수 있다.
    if ! install -m 0755 "$built" "$FORK_BINARY"; then
        warn_step "  배치 실패: $FORK_BINARY"
        FORK_OK=false
        FORK_REASON="배치 실패"
        return 1
    fi
    step "  배치 완료: $FORK_BINARY"

    if [[ "$CUSTOM_INSTALL" == true ]]; then
        step "  사용자 지정 설치 경로라 PATH 와 사용자 환경변수를 건드리지 않는다."
        warn_step "  OPENCODE_DISABLE_AUTOUPDATE 와 OPENCODE_DISABLE_CHANNEL_DB 도 설정되지 않는다."
        warn_step "  그러면 자동 갱신 알림이 살아 있고 세션 기록이 opencode-minimax.db 로 분리된다."
    else
        remove_npm_global_opencode
        if ! register_user_path_and_env; then
            warn_step "  ~/.bashrc 갱신 실패. PATH 와 환경변수를 직접 설정하라."
            FORK_OK=false
            FORK_REASON="bashrc 갱신 실패"
            return 1
        fi
    fi

    FORK_INSTALLED=true
    return 0
}

gh_run_clone() {
    GH_PROMPT_DISABLED=1 timeout 900 gh repo clone "$FORK_OWNER/$FORK_REPO" "$SOURCE_DIR" \
        -- --branch "$FORK_BRANCH" --depth 1 </dev/null >>"$LOG_FILE" 2>&1
}

# npm 전역 설치본이 남아 있으면 `opencode` 명령이 그쪽을 먼저 잡는다.
remove_npm_global_opencode() {
    local npm_global
    npm_global="$(timeout 120 npm ls -g --depth=0 </dev/null 2>&1 || true)"
    if grep -Fq 'opencode-ai@' <<<"$npm_global"; then
        step "  npm 전역 opencode-ai 발견. 제거해서 포크로 대체한다."
        if timeout 300 npm uninstall -g opencode-ai </dev/null >>"$LOG_FILE" 2>&1; then
            step "  npm 전역 opencode-ai 제거 완료"
        else
            warn_step "  npm 제거 실패. 권한 문제면 직접 실행: npm uninstall -g opencode-ai"
        fi
    else
        step "  npm 전역 opencode-ai 없음. 대체할 대상이 없다."
    fi
}

# ~/.bashrc 끝에 표시된 블록을 (다시) 쓴다. 기존 블록을 제거한 뒤 맨 끝에 새로 붙인다.
# 내용이 같으면 파일을 건드리지 않는다 (백업도 만들지 않는다) = 멱등.
register_user_path_and_env() {
    local rc_file="$HOME/.bashrc"
    local tmp_file="$HOME/.bashrc.install-opencode.tmp"
    local existed=false block
    if [[ -e "$rc_file" ]]; then existed=true; fi
    block="$(cat <<EOF
$PATH_BLOCK_BEGIN
export PATH="$USER_BIN:\$PATH"
export OPENCODE_DISABLE_AUTOUPDATE=1
export OPENCODE_DISABLE_CHANNEL_DB=1
$PATH_BLOCK_END
EOF
)"

    if [[ "$existed" == true ]] && grep -Fxq "$PATH_BLOCK_BEGIN" "$rc_file"; then
        awk -v b="$PATH_BLOCK_BEGIN" -v e="$PATH_BLOCK_END" \
            '$0 == b { skip = 1; next } $0 == e { skip = 0; next } !skip' "$rc_file" >"$tmp_file" || return 1
    elif [[ "$existed" == true ]]; then
        cp "$rc_file" "$tmp_file" || return 1
        printf '\n' >>"$tmp_file"
    else
        : >"$tmp_file"
    fi
    printf '%s\n' "$block" >>"$tmp_file"

    if [[ "$existed" == true ]] && cmp -s "$tmp_file" "$rc_file"; then
        rm -f -- "$tmp_file"
        step "  ~/.bashrc 의 PATH/환경변수 블록이 이미 최신이다 (변경 없음)"
    else
        if [[ "$existed" == true ]]; then backup_file "$rc_file"; fi
        cat "$tmp_file" >"$rc_file" || return 1
        rm -f -- "$tmp_file"
        step "  ~/.bashrc 블록 기록: $rc_file"
    fi

    step "  PATH 맨 앞 등록 (~/.bashrc 블록): $USER_BIN (새 터미널 필요)"
    step "  OPENCODE_DISABLE_AUTOUPDATE=1 설정 (자동 갱신 알림 차단)"
    step "  OPENCODE_DISABLE_CHANNEL_DB=1 설정 (기존 opencode.db 를 공유한다)"
    step "    채널이 latest/beta/prod 가 아니면 기본값은 opencode-<채널>.db 로 분리된다."
    step "    이 변수를 두면 기존 세션 기록이 보존된다."
    step "  주의: ~/.profile 은 로그인 셸에서 ~/.bashrc 를 읽는다(Ubuntu 기본). 다른 셸을 쓰면 그 rc 파일에도 같은 블록이 필요하다."
}

if [[ "$FORK_OK" == true ]]; then
    install_fork || true
    if [[ "$FORK_OK" != true && "$FORK_INSTALLED" != true ]]; then
        warn_step "  fork 설치 중단: $FORK_REASON"
    fi
else
    warn_step "fork 경로 건너뜀: $FORK_REASON"
fi

# ================================================================
# Step 4. 결과 판정
# ================================================================
step "설치 상태 확인"

if [[ "$DRY_RUN" == true && "$FORK_OK" == true ]]; then
    step "[DryRun] fork 설치가 끝나면 다음이 성립한다."
    step "  버전      : $FORK_VERSION"
    step "  설치 경로 : $FORK_BINARY"
    step "  채널      : $FORK_CHANNEL (opencode upgrade 가 공식 빌드로 덮어쓰지 않는다)"
    FORK_INSTALLED=true
    INSTALLED_VERSION="$FORK_VERSION"
fi

if [[ "$FORK_INSTALLED" == true ]]; then
    # fork 를 설치했다면 PATH 반영 전에 직접 바이너리를 확인한다.
    if [[ "$DRY_RUN" != true ]]; then
        raw="$(timeout 30 "$FORK_BINARY" --version </dev/null 2>&1 || true)"
        raw="$(strip_ansi <<<"$raw")"
        INSTALLED_VERSION="${raw%%$'\n'*}"
        step "  설치됨: $INSTALLED_VERSION (fork, 채널 $FORK_CHANNEL)"
        if [[ "$INSTALLED_VERSION" != "$FORK_VERSION" ]]; then
            warn_step "  버전 문자열이 기대값과 다르다: 기대 '$FORK_VERSION' / 실제 '$INSTALLED_VERSION'"
        fi
    fi
else
    # ────────────────────────────────────────────────────────────
    # fallback — 사용자가 직접 설치한 opencode 를 확인한다.
    # ────────────────────────────────────────────────────────────
    if command -v opencode >/dev/null 2>&1; then
        INSTALLED_VERSION="$(tool_version opencode --version || true)"
        step "  기존 설치본 사용: $INSTALLED_VERSION"
        warn_step "  fork 기능(방향키 강도 조절 / ctrl+o 전용 창)은 쓸 수 없다."
        warn_step "  그래도 MiniMax M3.1 강도 5단계는 opencode.jsonc 의 reasoning_options 설정으로 동작한다."
    else
        err_step "opencode 가 설치되어 있지 않다."
        err_step "아래 둘 중 하나로 직접 설치한 뒤 이 스크립트를 다시 실행하라."
        err_step "  1) 공식 빌드 : npm install -g opencode-ai@$OFFICIAL_VERSION"
        err_step "  2) fork 빌드 : $FORK_WEB_URL 를 gh 로 클론한 뒤 빌드"
        err_step "fork 접근이 필요하면 'gh auth login' 후 활성 계정을 확인하라."
        err_step "  gh auth switch --user $FORK_OWNER"
        exit 1
    fi
fi

if [[ "$DRY_RUN" == true ]]; then
    step "  다음 단계 : ./scripts/install-omo.sh  (DryRun 모드 — 실제 변경 없음)"
    exit 0
fi

# ================================================================
# Step 5. 요약
# ================================================================
step "완료"
step "  버전      : $INSTALLED_VERSION"
if [[ "$FORK_INSTALLED" == true ]]; then
    step "  설치 경로 : $FORK_BINARY"
else
    step "  설치 경로 : $(command -v opencode || echo '(unknown)')"
fi
step "  fork 저장소: $FORK_WEB_URL"
step ""
step "다음 단계: ./scripts/install-omo.sh"
exit 0
