#!/usr/bin/env bash
# scripts/install-verifier-team-loop.sh
# ============================================================
# verifier-team-loop baseline pin + ownership guard
# (port of install-verifier-team-loop.ps1 for Ubuntu/Linux)
#
# 소유권 (단일 source of truth = 이 repo):
#   Verifier-Team-Lead.md        repo-owned  (.opencode/agents/)
#   Verifier-Team-Member.md      repo-owned  (.opencode/agents/)
#   verifier-team-loop/SKILL.md  repo-owned  (.opencode/skills/)
#   verifier-loop-controller.js  repo-owned  (이 installer 대상 아님)
#
# upstream ezreal12/verifier-team-loop 는 read-only baseline 이다.
# upstream 의 프롬프트/스킬은 v3 포크 이전 판이므로 덮어쓰기 권위가 없다.
# 정식 배포 경로는 scripts/sync-global-config.sh 이다 (아직 포팅 전이면 .ps1).
#
# 따라서 이 installer 는:
#   1) 고정 ref 를 checkout 하고 HEAD 가 그 ref 와 같은지 검증한다.
#   2) 소유권/해시/manifest 를 근거로 덮어쓰기를 거부한다.
#      - repo-owned 대상은 기본적으로 배포하지 않는다 (--include-repo-owned 로만 포함).
#        --include-repo-owned 의 배포 소스는 upstream clone 이 아니라 이 repo 다.
#      - 이 installer 가 마지막으로 쓴 파일(manifest 해시 일치)만 무프롬프트 교체한다.
#      - 그 밖의 파일(외부 배포/로컬 편집/더 최신)은 --force 없이는 건드리지 않는다.
#   3) baseline 증거를 ~/.verifier-team-loop/.version + install manifest 에 남긴다.
#
# 사용:
#   scripts/install-verifier-team-loop.sh                       # pin 검증 + baseline (배포 0)
#   scripts/install-verifier-team-loop.sh --dry-run             # 선행 조건 + ref 정책만
#   scripts/install-verifier-team-loop.sh --ref <sha>           # 다른 커밋으로 baseline 이동
#   scripts/install-verifier-team-loop.sh --allow-floating-ref --ref main
#   scripts/install-verifier-team-loop.sh --include-repo-owned --force
#   scripts/install-verifier-team-loop.sh --self-test           # 오프라인 로직 테스트
#
# 종료 코드: 0 성공, 1 선행/검증 실패, 2 ref 정책 위반, 3 덮어쓰기 차단
#
# 이력: 2026-11-18 첫 작성 (초기 ref bcd6776). 2026-11-19 소유권/핀/덮어쓰기 가드 추가.
# Linux 포트: PowerShell 의 Get-FileHash/ConvertFrom-Json/Copy-Item 은 sha256sum,
#   python3 -I (JSON), cp 로 대체. git 비대화형(GIT_TERMINAL_PROMPT=0, timeout) 강제.
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="install-vtl"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

usage() {
    cat <<'EOF'
Usage: install-verifier-team-loop.sh [options]

  --ref <sha|main>        Baseline ref (default: pinned 40-hex SHA). Alias: --version.
  --repo-url <url>       Upstream repo URL (default: https://github.com/ezreal12/verifier-team-loop.git).
  --dry-run              Run prerequisite and ref-policy checks only; clone/copy nothing.
  --verbose              Also append step messages to the log file.
  --allow-floating-ref   Accept a branch ref (not reproducible).
  --include-repo-owned   Include repo-owned files as deploy candidates (source = this repo).
  --force                Replace foreign/newer files (backup is taken first).
  --self-test            Offline policy tests; no network, no writes.
  -h, --help             Show this help.

Exit codes: 0 success, 1 prerequisite/verification failure, 2 ref policy violation,
            3 overwrite blocked.
EOF
}

# ============================================================
# Parameters
# ============================================================
PINNED_REF='8519da4c7513659478375024c5d22c99c5c15b59'
REF="$PINNED_REF"
REPO_URL='https://github.com/ezreal12/verifier-team-loop.git'
ALLOW_FLOATING=false
INCLUDE_REPO_OWNED=false
FORCE=false
SELF_TEST=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --ref|--version) [[ $# -ge 2 ]] || die "$1 requires a value"; REF="$2"; shift 2 ;;
        --repo-url) [[ $# -ge 2 ]] || die "--repo-url requires a value"; REPO_URL="$2"; shift 2 ;;
        --dry-run) DRY_RUN=true; shift ;;
        --verbose) VERBOSE=true; shift ;;
        --allow-floating-ref) ALLOW_FLOATING=true; shift ;;
        --include-repo-owned) INCLUDE_REPO_OWNED=true; shift ;;
        --force) FORCE=true; shift ;;
        --self-test) SELF_TEST=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown option: $1" ;;
    esac
done

LOG_FILE="${TMPDIR:-/tmp}/install-verifier-team-loop-$(date +%Y%m%d-%H%M%S).log"

# step: stdout always; log file only with --verbose (matches -VerboseOutput).
step() {
    log_info "$*"
    if [[ "$VERBOSE" == true ]]; then
        log_file "$*"
    fi
}
warn_step() {
    log_warn "$*"
    log_file "WARN: $*"
}
error_step() {
    log_err "$*"
    log_file "ERROR: $*"
}
log_file() {
    printf '[%s] %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE" 2>/dev/null || true
}

# git without credential prompts (a prompt would hang a non-interactive run).
git_q() {
    GIT_TERMINAL_PROMPT=0 timeout 300 git "$@" </dev/null
}

sha256_of() {
    sha256sum -- "$1" | awk '{print $1}'
}

# ============================================================
# Pure policy helpers (no side effects; exercised by --self-test)
# ============================================================

is_full_sha() {
    [[ "$1" =~ ^[0-9a-fA-F]{40}$ ]]
}

ref_kind() {
    local v="$1"
    if is_full_sha "$v"; then
        echo sha
    elif [[ "$v" =~ ^[0-9a-fA-F]{7,39}$ ]]; then
        echo short-sha
    elif [[ "$v" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]]; then
        echo tag
    else
        echo name
    fi
}

# ref_policy <value>  — uses REMOTE_REFS (array, may be empty).
# Sets POLICY_KIND, POLICY_PINNED, POLICY_REQUIRES_FLOATING, POLICY_BLOCKED, POLICY_REASON.
ref_policy() {
    local value="$1" kind is_branch=false is_tag=false r
    kind="$(ref_kind "$value")"
    for r in "${REMOTE_REFS[@]+"${REMOTE_REFS[@]}"}"; do
        if [[ "$r" == "refs/heads/$value" ]]; then
            is_branch=true
        fi
        if [[ "$r" == "refs/tags/$value" || "$r" == "refs/tags/$value^{}" ]]; then
            is_tag=true
        fi
    done

    POLICY_KIND="$kind"
    POLICY_PINNED=false
    POLICY_REQUIRES_FLOATING=false
    POLICY_BLOCKED=false
    if [[ "$is_branch" == true ]]; then
        POLICY_KIND=branch
        POLICY_REQUIRES_FLOATING=true
        POLICY_REASON='branch refs can move; pass --allow-floating-ref to accept a non-reproducible checkout'
    elif [[ "$kind" == sha ]]; then
        POLICY_PINNED=true
        POLICY_REASON='full 40-hex commit id; HEAD is verified against it'
    elif [[ "$kind" == short-sha ]]; then
        POLICY_BLOCKED=true
        POLICY_REASON='short SHA is ambiguous; use the full 40-hex commit id'
    elif [[ "$kind" == tag || "$is_tag" == true ]]; then
        POLICY_KIND=tag
        POLICY_REASON='tag resolves to a commit and is recorded; tags can be moved upstream'
    else
        POLICY_KIND=name
        POLICY_BLOCKED=true
        POLICY_REASON='ref is not a 40-hex SHA, semver tag, or known remote ref'
    fi
}

# overwrite_decision <dest_exists> <src_hash> <dest_hash> <managed_hash> <dest_newer> <force>
# Sets DEC_CODE, DEC_NEEDS_FORCE, DEC_WAS_BLOCKED.
overwrite_decision() {
    local exists="$1" src="$2" dst="$3" managed="$4" newer="$5" force="$6"
    local blocked
    DEC_NEEDS_FORCE=false
    DEC_WAS_BLOCKED=""
    if [[ "$exists" != true ]]; then
        DEC_CODE=CREATE
        return 0
    fi
    if [[ -n "$src" && -n "$dst" && "$src" == "$dst" ]]; then
        DEC_CODE=SKIP_IDENTICAL
        return 0
    fi
    if [[ -n "$managed" && -n "$dst" && "$managed" == "$dst" ]]; then
        DEC_CODE=UPDATE_MANAGED
        return 0
    fi
    blocked=BLOCKED_FOREIGN
    if [[ "$newer" == true ]]; then
        blocked=BLOCKED_NEWER
    fi
    if [[ "$force" == true ]]; then
        DEC_CODE=ALLOW_FORCED
        DEC_WAS_BLOCKED="$blocked"
        return 0
    fi
    DEC_CODE="$blocked"
    DEC_NEEDS_FORCE=true
    DEC_WAS_BLOCKED="$blocked"
}

# deploy_scope <owner> <include_repo_owned>  — sets SCOPE_DEPLOY, SCOPE_REASON.
deploy_scope() {
    local owner="$1" include="$2"
    SCOPE_REASON=""
    if [[ "$owner" == repo && "$include" != true ]]; then
        SCOPE_DEPLOY=false
        SCOPE_REASON='repo-owned; canonical deployer is scripts/sync-global-config.sh'
        return 0
    fi
    SCOPE_DEPLOY=true
}

# Repo-owned targets deploy the repo copy. The upstream clone is baseline only.
source_root() {
    local owner="$1" repo_root="$2" clone_dir="$3"
    if [[ "$owner" == repo ]]; then
        printf '%s\n' "$repo_root"
    else
        printf '%s\n' "$clone_dir"
    fi
}

# 3개 배포 후보. Owner 는 이 repo 기준으로 고정한다 (upstream 은 baseline 일 뿐).
T_NAME=(Verifier-Team-Lead.md Verifier-Team-Member.md SKILL.md)
T_OWNER=(repo repo repo)
T_SRC=(
    '.opencode/agents/Verifier-Team-Lead.md'
    '.opencode/agents/Verifier-Team-Member.md'
    '.opencode/skills/verifier-team-loop/SKILL.md'
)
REPO_ROOT="${REPO_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"

# ============================================================
# Self-test (offline)
# ============================================================
REMOTE_REFS=()
SELF_TOTAL=0
SELF_FAIL=0

# t <name> <status 0=pass> [detail]
t() {
    SELF_TOTAL=$(( SELF_TOTAL + 1 ))
    if [[ "$2" -eq 0 ]]; then
        printf '  PASS %s\n' "$1"
    else
        SELF_FAIL=$(( SELF_FAIL + 1 ))
        printf '  FAIL %s %s\n' "$1" "${3:-}"
    fi
}

run_self_test() {
    SELF_TOTAL=0
    SELF_FAIL=0
    step 'SELF-TEST (offline)'

    # --- ref policy ---
    ref_policy "$PINNED_REF"
    t 'ref: 40-hex is pinned' "$(if [[ "$POLICY_KIND" == sha && "$POLICY_PINNED" == true && "$POLICY_BLOCKED" == false ]]; then echo 0; else echo 1; fi)" "got=$POLICY_KIND"

    REMOTE_REFS=(refs/heads/main refs/tags/v1.0.0)
    ref_policy main
    t 'ref: branch requires --allow-floating-ref' "$(if [[ "$POLICY_KIND" == branch && "$POLICY_REQUIRES_FLOATING" == true && "$POLICY_BLOCKED" == false ]]; then echo 0; else echo 1; fi)" "got=$POLICY_KIND"

    ref_policy v1.0.0
    t 'ref: tag is accepted but not pinned' "$(if [[ "$POLICY_KIND" == tag && "$POLICY_PINNED" == false && "$POLICY_BLOCKED" == false ]]; then echo 0; else echo 1; fi)" "got=$POLICY_KIND"

    REMOTE_REFS=()
    ref_policy 8519da4
    t 'ref: short SHA is blocked' "$(if [[ "$POLICY_KIND" == short-sha && "$POLICY_BLOCKED" == true ]]; then echo 0; else echo 1; fi)" "got=$POLICY_KIND"

    REMOTE_REFS=(refs/heads/main)
    ref_policy release-branch
    t 'ref: unknown name is blocked' "$(if [[ "$POLICY_KIND" == name && "$POLICY_BLOCKED" == true ]]; then echo 0; else echo 1; fi)" "got=$POLICY_KIND"
    REMOTE_REFS=()

    t 'ref: default is a full SHA' "$(is_full_sha "$REF"; echo $?)" "REF=$REF"
    t 'ref: documented pin matches default' "$(if [[ "$PINNED_REF" == "$REF" ]]; then echo 0; else echo 1; fi)" "PinnedRef=$PINNED_REF REF=$REF"

    # --- overwrite gate ---
    overwrite_decision false A '' '' false false
    t 'overwrite: missing destination -> CREATE' "$(if [[ "$DEC_CODE" == CREATE ]]; then echo 0; else echo 1; fi)" "got=$DEC_CODE"

    overwrite_decision true A A '' false false
    t 'overwrite: identical -> SKIP' "$(if [[ "$DEC_CODE" == SKIP_IDENTICAL ]]; then echo 0; else echo 1; fi)" "got=$DEC_CODE"

    overwrite_decision true B A A false false
    t 'overwrite: manifest match -> UPDATE' "$(if [[ "$DEC_CODE" == UPDATE_MANAGED ]]; then echo 0; else echo 1; fi)" "got=$DEC_CODE"

    overwrite_decision true B A Z false false
    t 'overwrite: foreign file -> BLOCKED_FOREIGN' "$(if [[ "$DEC_CODE" == BLOCKED_FOREIGN && "$DEC_NEEDS_FORCE" == true ]]; then echo 0; else echo 1; fi)" "got=$DEC_CODE"

    overwrite_decision true B A Z true false
    t 'overwrite: newer file -> BLOCKED_NEWER' "$(if [[ "$DEC_CODE" == BLOCKED_NEWER && "$DEC_NEEDS_FORCE" == true ]]; then echo 0; else echo 1; fi)" "got=$DEC_CODE"

    overwrite_decision true B A Z true true
    t 'overwrite: --force allows but records prior block' "$(if [[ "$DEC_CODE" == ALLOW_FORCED && "$DEC_WAS_BLOCKED" == BLOCKED_NEWER ]]; then echo 0; else echo 1; fi)" "got=$DEC_CODE"

    # --- ownership scope ---
    deploy_scope repo false
    t 'ownership: repo-owned skipped by default' "$(if [[ "$SCOPE_DEPLOY" == false ]]; then echo 0; else echo 1; fi)" "Deploy=$SCOPE_DEPLOY"

    deploy_scope repo true
    t 'ownership: --include-repo-owned includes repo files' "$(if [[ "$SCOPE_DEPLOY" == true ]]; then echo 0; else echo 1; fi)" "Deploy=$SCOPE_DEPLOY"

    deploy_scope upstream false
    t 'ownership: upstream-owned deploys by default' "$(if [[ "$SCOPE_DEPLOY" == true ]]; then echo 0; else echo 1; fi)" "Deploy=$SCOPE_DEPLOY"

    t 'ownership: repo source root is the repo' "$(if [[ "$(source_root repo R C)" == R ]]; then echo 0; else echo 1; fi)"
    t 'ownership: upstream source root is the clone' "$(if [[ "$(source_root upstream R C)" == C ]]; then echo 0; else echo 1; fi)"

    # --- repo invariants ---
    local i path
    for i in 0 1 2; do
        path="$REPO_ROOT/${T_SRC[$i]}"
        t "repo file exists: ${T_NAME[$i]}" "$(if [[ -f "$path" ]]; then echo 0; else echo 1; fi)" "$path"
        t "owner declared: ${T_NAME[$i]}" "$(if [[ "${T_OWNER[$i]}" == repo || "${T_OWNER[$i]}" == upstream ]]; then echo 0; else echo 1; fi)" "owner=${T_OWNER[$i]}"
    done

    local controller="$REPO_ROOT/.opencode/plugins/verifier-loop-controller.js"
    t 'repo file exists: verifier-loop-controller.js' "$(if [[ -f "$controller" ]]; then echo 0; else echo 1; fi)" "$controller"

    echo ''
    if (( SELF_FAIL > 0 )); then
        printf '[%s] SELFTEST FAIL %d/%d\n' "$SCRIPT_TAG" "$SELF_FAIL" "$SELF_TOTAL"
        return 1
    fi
    printf '[%s] SELFTEST PASS %d/%d\n' "$SCRIPT_TAG" "$SELF_TOTAL" "$SELF_TOTAL"
    return 0
}

if [[ "$SELF_TEST" == true ]]; then
    run_self_test
    exit $?
fi

# ============================================================
# Step 0. Resolve paths
# ============================================================
USER_HOME="$HOME"
CLONE_DIR="$USER_HOME/.verifier-team-loop"
GLOBAL_CONFIG_DIR="$(opencode_config_dir)"
AGENTS_DIR="$GLOBAL_CONFIG_DIR/agents"
SKILL_DIR="$GLOBAL_CONFIG_DIR/skills/verifier-team-loop"
BACKUP_ROOT="$USER_HOME/.opencode-skill-backups/verifier-team-loop"
MARKER_PATH="$CLONE_DIR/.version"
MANIFEST_PATH="$GLOBAL_CONFIG_DIR/.verifier-team-loop-install.json"

T_DST=()
for i in 0 1 2; do
    if [[ "${T_NAME[$i]}" == SKILL.md ]]; then
        T_DST+=("$SKILL_DIR/${T_NAME[$i]}")
    else
        T_DST+=("$AGENTS_DIR/${T_NAME[$i]}")
    fi
done

step '경로 확인'
step "  RepoRoot : $REPO_ROOT"
step "  RepoUrl  : $REPO_URL"
step "  Ref      : $REF"
step "  Source   : $CLONE_DIR"
step "  Agents   : $AGENTS_DIR"
step "  Skill    : $SKILL_DIR"
step "  Manifest : $MANIFEST_PATH"

# ============================================================
# Step 1. Prereq check
# ============================================================
step '선행 조건 검증'

if ! command -v git >/dev/null 2>&1; then
    error_step "git not found in PATH. https://git-scm.com/ 또는 'sudo apt-get install -y git' (스크립트는 sudo 를 실행하지 않습니다)."
    exit 1
fi
step "  Git: $(git --version 2>&1 | head -n1)"

if ! command -v opencode >/dev/null 2>&1; then
    error_step "opencode CLI not found. 'npm install -g opencode-ai' 또는 scripts/install-opencode.sh."
    exit 1
fi
if ! oc_raw="$(timeout 30 opencode --version </dev/null 2>&1)"; then
    error_step "opencode CLI not found. 'npm install -g opencode-ai' 또는 scripts/install-opencode.sh."
    exit 1
fi
oc_version="$(printf '%s\n' "$oc_raw" | head -n1)"
step "  OpenCode: $oc_version"
oc_semver="$(first_semver "$oc_version")"
if [[ -n "$oc_semver" ]] && ! version_gte "$oc_semver" 1.19.0; then
    warn_step "OpenCode 1.19 미만입니다. verifier-team-loop 는 permission.edit 경로 패턴이 필요합니다."
fi

# 비공개 repo 접근 확인 + ref 분류용 remote 목록. 비대화형 (GIT_TERMINAL_PROMPT=0).
set +e
probe_out="$(GIT_TERMINAL_PROMPT=0 timeout 60 git ls-remote --heads --tags "$REPO_URL" </dev/null 2>&1)"
probe_exit=$?
set -e

if (( probe_exit != 0 )); then
    error_step "비공개 저장소 접근 실패: $REPO_URL"
    error_step "  git: $(printf '%s' "$probe_out" | strip_ansi | tr -d '\r')"
    error_step "  해결 1: gh auth login 후 gh auth switch --user ezreal12"
    error_step "  해결 2: git credential helper 설정 (예: git config --global credential.helper cache)"
    exit 1
fi

REMOTE_REFS=()
while IFS= read -r line; do
    line="${line//$'\r'/}"
    if [[ "$line" == *$'\t'* ]]; then
        REMOTE_REFS+=("$(printf '%s' "$line" | cut -f2)")
    fi
done <<<"$probe_out"
step '  저장소 접근: OK (비공개, 인증됨)'

# --- ref policy gate: 핀 고정 보장 ---
ref_policy "$REF"
step "  ref 정책: kind=$POLICY_KIND pinned=$POLICY_PINNED ($POLICY_REASON)"
if [[ "$POLICY_BLOCKED" == true ]]; then
    error_step "ref 거부: $POLICY_REASON"
    error_step "  예: --ref $PINNED_REF"
    exit 2
fi
if [[ "$POLICY_REQUIRES_FLOATING" == true && "$ALLOW_FLOATING" != true ]]; then
    error_step "branch ref 는 재현성이 없습니다: $REF"
    error_step "  허용하려면 명시적으로 --allow-floating-ref 를 추가하세요. 권장: 40-hex SHA."
    exit 2
fi
if [[ "$POLICY_REQUIRES_FLOATING" == true && "$ALLOW_FLOATING" == true ]]; then
    warn_step "--allow-floating-ref 활성: $REF 는 이동할 수 있습니다. 설치된 HEAD 를 manifest 에 기록합니다."
fi
if [[ "$POLICY_KIND" == tag && "$POLICY_PINNED" != true ]]; then
    warn_step "tag ref 는 upstream 에서 이동할 수 있습니다: $REF (HEAD 는 manifest 에 기록)."
fi

# --- ownership scope 표시 ---
step '소유권/배포 범위'
for i in 0 1 2; do
    deploy_scope "${T_OWNER[$i]}" "$INCLUDE_REPO_OWNED"
    state=skip
    if [[ "$SCOPE_DEPLOY" == true ]]; then
        state=deploy
    fi
    step "  [$state] ${T_NAME[$i]} owner=${T_OWNER[$i]}"
    if [[ "$SCOPE_DEPLOY" != true ]]; then
        step "        $SCOPE_REASON"
    fi
done

if [[ "$DRY_RUN" == true ]]; then
    step '[DRY-RUN] Step 0-1 통과. clone/복사는 하지 않았습니다.'
    step "[DRY-RUN] 실 실행: scripts/install-verifier-team-loop.sh"
    exit 0
fi

# ============================================================
# Step 2. Clone or update source at $REF
# ============================================================
step "소스 준비 (ref: $REF)"

if [[ -e "$CLONE_DIR/.git" ]]; then
    step "  기존 clone 발견: $CLONE_DIR"
    git_q -C "$CLONE_DIR" fetch --tags --prune origin >/dev/null 2>&1 || true
    if ! git_q -C "$CLONE_DIR" checkout --force "$REF" >/dev/null 2>&1; then
        step "  checkout 실패 -> fetch origin $REF 후 FETCH_HEAD 로 재시도"
        git_q -C "$CLONE_DIR" fetch origin "$REF" >/dev/null 2>&1 || true
        git_q -C "$CLONE_DIR" checkout --force FETCH_HEAD >/dev/null 2>&1 || true
    fi
else
    if [[ -e "$CLONE_DIR" ]]; then
        error_step "디렉토리가 있으나 git repo 가 아닙니다: $CLONE_DIR"
        error_step "  내용을 확인한 뒤 직접 정리하고 다시 실행하세요."
        exit 1
    fi
    step "  새 clone: $REPO_URL"
    git_q clone "$REPO_URL" "$CLONE_DIR" >/dev/null 2>&1 || true
    if [[ -e "$CLONE_DIR/.git" ]]; then
        git_q -C "$CLONE_DIR" checkout --force "$REF" >/dev/null 2>&1 || true
    fi
fi

if [[ ! -e "$CLONE_DIR/.git" ]]; then
    error_step "clone 실패: $CLONE_DIR/.git 없음"
    exit 1
fi

# --- HEAD pin verification: fail closed ---
head_sha="$(git -C "$CLONE_DIR" rev-parse HEAD 2>/dev/null | head -n1 || true)"
resolved="$(git -C "$CLONE_DIR" rev-parse --verify --quiet "${REF}^{commit}" 2>/dev/null | head -n1 || true)"

if [[ -z "$resolved" ]]; then
    error_step "ref 를 커밋으로 해석할 수 없습니다: $REF"
    exit 2
fi
if [[ "$resolved" != "$head_sha" ]]; then
    error_step "ref/HEAD 불일치: ref=$REF -> $resolved, HEAD=$head_sha"
    exit 2
fi
if is_full_sha "$REF" && [[ "$head_sha" != "${REF,,}" ]]; then
    error_step "핀 검증 실패: 요청 SHA=$REF, 실제 HEAD=$head_sha"
    exit 2
fi
step "  HEAD: $head_sha (pinned check OK)"

# ============================================================
# Step 3. Verify the 3 payload files exist in source
# ============================================================
step '소스 배포물 검증'

missing=()
for i in 0 1 2; do
    if [[ ! -f "$CLONE_DIR/${T_SRC[$i]}" ]]; then
        missing+=("upstream:${T_SRC[$i]}")
    fi
    root="$(source_root "${T_OWNER[$i]}" "$REPO_ROOT" "$CLONE_DIR")"
    if [[ ! -f "$root/${T_SRC[$i]}" ]]; then
        missing+=("${T_OWNER[$i]}:${T_SRC[$i]}")
    fi
done
if (( ${#missing[@]} > 0 )); then
    error_step "필수 파일이 없습니다: ${missing[*]}"
    error_step "  baseline 또는 repo 구조가 바뀌었을 수 있습니다. ref=$REF 확인."
    exit 1
fi
step '  OK (3 payload files present)'

# --- ownership evidence: repo vs upstream baseline ---
step 'repo vs upstream baseline'
for i in 0 1 2; do
    repo_path="$REPO_ROOT/${T_SRC[$i]}"
    src_path="$CLONE_DIR/${T_SRC[$i]}"
    if [[ -f "$repo_path" ]]; then
        repo_hash="$(sha256_of "$repo_path")"
        src_hash="$(sha256_of "$src_path")"
        verdict=DIFF
        if [[ "$repo_hash" == "$src_hash" ]]; then
            verdict=MATCH
        fi
        step "$(printf '  %-28s %s repo=%s upstream=%s' "${T_NAME[$i]}" "$verdict" "${repo_hash:0:12}" "${src_hash:0:12}")"
    else
        warn_step "repo 파일 없음: $repo_path"
    fi
done

# ============================================================
# Step 4. Plan + overwrite gate (no silent overwrite)
# ============================================================
step '배포 계획 (덮어쓰기 가드)'

declare -A MANAGED=()
INSTALLED_EPOCH=""

# Reads the install manifest via python3 -I. Prints M<TAB>name<TAB>sha256 and I<TAB>epoch.
IFS= read -r -d '' PY_MANIFEST_READ <<'PYEOF' || true
import datetime, json, re, sys
path = sys.argv[1]
try:
    with open(path, encoding="utf-8-sig") as f:
        obj = json.load(f)
except Exception:
    print("E\tparse")
    sys.exit(0)
files = obj.get("files") if isinstance(obj, dict) else None
if isinstance(files, dict):
    for name, v in files.items():
        if isinstance(v, dict) and v.get("sha256"):
            print("M\t%s\t%s" % (name, str(v["sha256"]).lower()))
ia = obj.get("installed_at") if isinstance(obj, dict) else None
if ia:
    s = re.sub(r"(\.\d{6})\d+", r"\1", str(ia))
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        print("I\t%d" % int(dt.timestamp()))
    except ValueError:
        pass
PYEOF

# Writes the install manifest via python3 -I. Entries arrive on stdin as TSV:
# name, sha256, owner, dest, source, source_root. Existing managed entries are kept.
IFS= read -r -d '' PY_MANIFEST_WRITE <<'PYEOF' || true
import datetime, json, os, sys
manifest = os.environ["VTL_MANIFEST"]
files = {}
try:
    with open(manifest, encoding="utf-8-sig") as f:
        old = json.load(f)
    for k, v in (old.get("files") or {}).items():
        if isinstance(v, dict) and v.get("sha256"):
            files[k] = {"sha256": str(v["sha256"])}
except Exception:
    files = {}
for line in sys.stdin.read().splitlines():
    if not line:
        continue
    name, sha, owner, dest, src, root = line.split("\t")
    files[name] = {"sha256": sha, "owner": owner, "dest": dest, "source": src, "source_root": root}
out = {
    "schema": 1,
    "ref": os.environ["VTL_REF"],
    "head": os.environ["VTL_HEAD"],
    "repo_url": os.environ["VTL_REPO_URL"],
    "installed_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
    "files": files,
}
with open(manifest, "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
    f.write("\n")
print(len(files))
PYEOF

if [[ -f "$MANIFEST_PATH" ]]; then
    manifest_out="$(python3 -I -c "$PY_MANIFEST_READ" "$MANIFEST_PATH" || true)"
    if [[ "$manifest_out" == *$'E\tparse'* ]]; then
        warn_step "manifest 파싱 실패 - 빈 manifest 로 취급: $MANIFEST_PATH"
    else
        while IFS=$'\t' read -r kind a b; do
            case "$kind" in
                M) MANAGED["$a"]="$b" ;;
                I) INSTALLED_EPOCH="$a" ;;
            esac
        done <<<"$manifest_out"
        step "  manifest 로드: ${#MANAGED[@]} managed file(s)"
    fi
else
    step "  manifest 없음 (첫 실행). 모든 기존 대상은 unmanaged 로 취급."
fi

PLAN_ACTION=()
PLAN_NOTE=()
PLAN_SRC_HASH=()
PLAN_DST_HASH=()
for i in 0 1 2; do
    deploy_scope "${T_OWNER[$i]}" "$INCLUDE_REPO_OWNED"
    src_root="$(source_root "${T_OWNER[$i]}" "$REPO_ROOT" "$CLONE_DIR")"
    src_path="$src_root/${T_SRC[$i]}"
    src_hash="$(sha256_of "$src_path")"
    dst="${T_DST[$i]}"
    dst_exists=false
    dst_hash=""
    dst_newer=false
    if [[ -e "$dst" ]]; then
        dst_exists=true
        dst_hash="$(sha256_of "$dst")"
        if [[ -n "$INSTALLED_EPOCH" ]]; then
            dst_mtime="$(stat -c %Y -- "$dst")"
            if (( dst_mtime > INSTALLED_EPOCH )); then
                dst_newer=true
            fi
        fi
    fi
    managed_hash="${MANAGED[${T_NAME[$i]}]:-}"

    PLAN_SRC_HASH+=("$src_hash")
    PLAN_DST_HASH+=("$dst_hash")
    if [[ "$SCOPE_DEPLOY" != true ]]; then
        PLAN_ACTION+=(SKIP_REPO_OWNED)
        PLAN_NOTE+=("$SCOPE_REASON")
        continue
    fi

    overwrite_decision "$dst_exists" "$src_hash" "$dst_hash" "$managed_hash" "$dst_newer" "$FORCE"
    PLAN_ACTION+=("$DEC_CODE")
    PLAN_NOTE+=("")
done

blocked_count=0
for i in 0 1 2; do
    line="$(printf '  %-22s %s' "${PLAN_ACTION[$i]}" "${T_NAME[$i]}")"
    if [[ -n "${PLAN_NOTE[$i]}" ]]; then
        line+=" (${PLAN_NOTE[$i]})"
    fi
    step "$line"
    case "${PLAN_ACTION[$i]}" in
        BLOCKED_*) blocked_count=$(( blocked_count + 1 )) ;;
    esac
done

if (( blocked_count > 0 )); then
    error_step "덮어쓰기 차단: $blocked_count file(s) 는 이 installer 가 만든 파일이 아니거나 더 최신입니다."
    for i in 0 1 2; do
        case "${PLAN_ACTION[$i]}" in
            BLOCKED_*) error_step "  ${PLAN_ACTION[$i]}: ${T_DST[$i]}" ;;
        esac
    done
    error_step "  의도한 교체라면 --force 를 추가하세요. repo-owned 대상은 --include-repo-owned 도 필요합니다."
    exit 3
fi

TO_WRITE=()
for i in 0 1 2; do
    case "${PLAN_ACTION[$i]}" in
        CREATE|UPDATE_MANAGED|ALLOW_FORCED) TO_WRITE+=("$i") ;;
    esac
done

# ============================================================
# Step 5. Backup + copy
# ============================================================
if [[ ! -d "$AGENTS_DIR" ]]; then
    mkdir -p -- "$AGENTS_DIR"
    step "  생성: $AGENTS_DIR"
fi
if [[ ! -d "$SKILL_DIR" ]]; then
    mkdir -p -- "$SKILL_DIR"
    step "  생성: $SKILL_DIR"
fi

if (( ${#TO_WRITE[@]} == 0 )); then
    step '  배포할 파일 없음 (repo-owned skip 또는 이미 최신).'
else
    existing=()
    for i in "${TO_WRITE[@]}"; do
        if [[ -e "${T_DST[$i]}" ]]; then
            existing+=("$i")
        fi
    done
    if (( ${#existing[@]} > 0 )); then
        bak_dir="$BACKUP_ROOT/bak.$(date +%Y%m%d-%H%M%S)"
        mkdir -p -- "$bak_dir"
        for i in "${existing[@]}"; do
            cp -f -- "${T_DST[$i]}" "$bak_dir/$(basename -- "${T_DST[$i]}")"
        done
        step "  백업 생성: $bak_dir (${#existing[@]}개)"
        # Keep the 3 newest backup directories.
        mapfile -t baks < <(ls -1dt -- "$BACKUP_ROOT"/bak.* 2>/dev/null || true)
        for (( k = 3; k < ${#baks[@]}; k++ )); do
            rm -rf -- "${baks[$k]}"
            step "  오래된 백업 삭제: $(basename -- "${baks[$k]}")"
        done
    fi
    for i in "${TO_WRITE[@]}"; do
        src_root="$(source_root "${T_OWNER[$i]}" "$REPO_ROOT" "$CLONE_DIR")"
        cp -f -- "$src_root/${T_SRC[$i]}" "${T_DST[$i]}"
        tag="복사"
        if [[ "${PLAN_ACTION[$i]}" == ALLOW_FORCED ]]; then
            tag="강제 복사"
        fi
        log_info "  $tag (${PLAN_ACTION[$i]}): ${T_SRC[$i]} -> ${T_DST[$i]}"
    done
fi

# ============================================================
# Step 6. Verify by observation
# ============================================================
step '배포 검증'

verify_ok=true
verified_names=()
for i in 0 1 2; do
    dst="${T_DST[$i]}"
    if [[ "${PLAN_ACTION[$i]}" == SKIP_REPO_OWNED ]]; then
        step "  SKIP ${T_NAME[$i]} (repo-owned)"
        continue
    fi
    if [[ ! -e "$dst" ]]; then
        if [[ "${PLAN_ACTION[$i]}" == CREATE ]]; then
            error_step "  누락: $dst"
            verify_ok=false
        fi
        continue
    fi
    size="$(stat -c %s -- "$dst")"
    if (( size < 100 )); then
        error_step "  너무 작음 ($size bytes): $dst"
        verify_ok=false
        continue
    fi
    src_root="$(source_root "${T_OWNER[$i]}" "$REPO_ROOT" "$CLONE_DIR")"
    src_hash="$(sha256_of "$src_root/${T_SRC[$i]}")"
    dst_hash="$(sha256_of "$dst")"
    if [[ "$src_hash" != "$dst_hash" ]]; then
        error_step "  해시 불일치: $dst"
        verify_ok=false
        continue
    fi
    verified_names+=("${T_NAME[$i]}")
    log_info "  OK $dst ($size bytes)"
done

if [[ "$verify_ok" != true ]]; then
    error_step '검증 실패. 배포 상태를 확인하세요.'
    exit 1
fi

# ============================================================
# Step 7. Record marker + install manifest
# ============================================================
printf '%s' "$head_sha" > "$MARKER_PATH"
step "  version marker: $MARKER_PATH ($head_sha)"

manifest_entries=""
for i in 0 1 2; do
    dst="${T_DST[$i]}"
    if [[ ! -e "$dst" ]]; then
        continue
    fi
    case "${PLAN_ACTION[$i]}" in
        SKIP_REPO_OWNED|BLOCKED_*) continue ;;
    esac
    source_root_name=upstream
    if [[ "${T_OWNER[$i]}" == repo ]]; then
        source_root_name=repo
    fi
    manifest_entries+="${T_NAME[$i]}"$'\t'"$(sha256_of "$dst")"$'\t'"${T_OWNER[$i]}"$'\t'"$dst"$'\t'"${T_SRC[$i]}"$'\t'"$source_root_name"$'\n'
done

file_count="$(printf '%s' "$manifest_entries" | VTL_MANIFEST="$MANIFEST_PATH" VTL_REF="$REF" VTL_HEAD="$head_sha" VTL_REPO_URL="$REPO_URL" python3 -I -c "$PY_MANIFEST_WRITE")"
step "  install manifest: $MANIFEST_PATH ($file_count file(s))"

# best-effort: OpenCode 가 실제로 인식하는지. startup 1회 스캔이므로 재시작 전에는 안 보일 수 있다.
skill_out="$(timeout 60 opencode debug skill </dev/null 2>&1 || true)"
if grep -q 'verifier-team-loop' <<<"$skill_out"; then
    log_info "  OpenCode skill 인식: verifier-team-loop"
else
    warn_step "OpenCode 가 아직 verifier-team-loop 를 나열하지 않았습니다. TUI 재시작 후 재확인하세요."
fi

# ============================================================
# Step 8. Summary
# ============================================================
step "완료 (ref: $REF, HEAD: $head_sha)"
step "  deployed : ${#TO_WRITE[@]} file(s)"
step "  verified : ${#verified_names[@]} file(s)"
step '  소유권    : lead/member/skill = repo-owned (canonical deployer: scripts/sync-global-config.sh)'
step '다음: scripts/sync-global-config.sh && scripts/sync-global-config.sh --verify'
step "로그: $LOG_FILE"
exit 0
