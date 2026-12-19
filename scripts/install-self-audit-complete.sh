#!/usr/bin/env bash
# scripts/install-self-audit-complete.sh
# ============================================================
# install-self-audit-complete.ps1 의 Ubuntu/Linux 포팅.
# 5-layer self-audit 마스터 설치 스크립트.
#   [1] 선행 도구 점검 (node, npm, git, python3, opencode)
#   [2] omO / mnm 선행 설치 점검
#   [3] omO 규칙 6개 생성   -> create-self-audit-rules.sh
#   [4] SKILL.md 3개 생성   -> create-self-audit-skills.sh
#   [5] 플러그인 2개 생성   -> create-self-audit-plugins.sh
#   [6] 외부 repo (veritaserum, selfcheckgpt)  [--skip-external 로 생략]
#   [7] opencode.jsonc 플러그인 등록 점검      [--skip-opencode 로 생략]
#
# 멱등: 여러 번 실행해도 안전하다.
# 자동으로 opencode.jsonc 를 수정하지 않는다 (원본과 동일, 안내만 출력).
#
# 차이점 (Windows 원본 대비):
#   - 원본은 -DryRun 을 하위 스크립트에 전달하지 않았다. 여기서는 --dry-run 과
#     --force 를 하위 스크립트에 그대로 넘긴다 (문서의 "실행 없이 명령만 표시" 계약 준수).
#   - pip / python 은 python3 를 쓴다. Ubuntu 는 PEP 668 로 시스템 pip install 이
#     막혀 있으므로, 실패하면 venv 사용법을 안내하고 계속 진행한다 (비치명적).
#   - MINIMAX_API_KEY 는 환경변수로만 확인한다 (Windows 사용자 환경변수/레지스트리 대신).
#     값은 출력하지 않는다.
#
# 사용법:
#   ./scripts/install-self-audit-complete.sh [--dry-run] [--force] [--skip-external] [--skip-opencode] [--verbose]
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 sourced lib/common.sh 가 읽는다
SCRIPT_TAG="install-self-audit-complete"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

FORCE=false
SKIP_EXTERNAL=false
SKIP_OPENCODE=false
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
    cat <<'EOF'
Usage: install-self-audit-complete.sh [--dry-run] [--force] [--skip-external] [--skip-opencode] [--verbose]

  --dry-run         파일 쓰기/설치를 실행하지 않고 명령만 출력한다 (원본 -DryRun)
  --force           하위 스크립트에 --force 를 전달해 기존 규칙/스킬/플러그인을 덮어쓴다 (원본 -Force)
  --skip-external   veritaserum / SelfCheckGPT 설치를 건너뛴다 (원본 -SkipExternal)
  --skip-opencode   opencode.jsonc 점검을 건너뛴다 (원본 -SkipOpencode)
  --verbose         상세 로그를 출력한다 (원본 -VerboseOutput)
  -h, --help        이 도움말을 출력한다

Ubuntu 선행 조건: node 18+, npm 9+, git, python3 3.12+, opencode CLI
  (apt 로 설치 시 예: sudo apt install git python3 python3-venv nodejs npm  — 이 스크립트는 sudo 를 실행하지 않는다)
EOF
}

# shellcheck disable=SC2034  # VERBOSE 은 sourced lib/common.sh 가 읽는다
while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run) DRY_RUN=true ;;
        --force) FORCE=true ;;
        --skip-external) SKIP_EXTERNAL=true ;;
        --skip-opencode) SKIP_OPENCODE=true ;;
        --verbose) VERBOSE=true ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "알 수 없는 인자: $1"; usage >&2; exit 2 ;;
    esac
    shift
done

# 하위 스크립트에 전달할 공통 인자
CHILD_ARGS=()
if [[ "$FORCE" == true ]]; then CHILD_ARGS+=(--force); fi
if [[ "$DRY_RUN" == true ]]; then CHILD_ARGS+=(--dry-run); fi
if [[ "$VERBOSE" == true ]]; then CHILD_ARGS+=(--verbose); fi

OC_CONFIG_DIR="$(opencode_config_dir)"

echo ""
echo "========================================"
echo "  5-Layer Self-Audit Tools Installer"
echo "  (omO + mnm + veritaserum + SelfCheckGPT + 8 rules + 3 skills + 2 plugins)"
echo "========================================"

# --- Step 0: detect opencode-config repo ---
echo ""
log_info "[0] opencode-config repo: $REPO_ROOT"
if [[ ! -f "$REPO_ROOT/AGENTS.md" ]]; then
    log_err "AGENTS.md not found in $REPO_ROOT"
    log_err "       Run this from the opencode-config repo root."
    exit 1
fi

# --- Step 1: prerequisite ---
echo ""
log_info "[1] Prerequisites"
prereq_ok=true
for cmd in node npm git python3 opencode; do
    if out="$(timeout 20 "$cmd" --version </dev/null 2>/dev/null)" && [[ -n "$out" ]]; then
        log_info "  [OK] $cmd : $(printf '%s\n' "$out" | head -n1)"
    else
        log_warn "  [MISSING] $cmd"
        prereq_ok=false
    fi
done
if [[ "$prereq_ok" != true ]]; then
    echo ""
    log_err "Missing prerequisites. Install Node.js 18+, npm 9+, git, Python 3.12+, OpenCode CLI"
    exit 1
fi

# --- Step 2: omO + mnm prerequisite ---
echo ""
log_info "[2] omO + mnm prerequisite check"
omo_installed=false
mnm_installed=false

omo_pkg="$OC_CONFIG_DIR/node_modules/oh-my-openagent"
if [[ -d "$omo_pkg" ]] && find "$omo_pkg" -mindepth 1 -maxdepth 1 -type d -print -quit | grep -q .; then
    log_info "  [OK] omO installed"
    omo_installed=true
else
    log_warn "  [MISSING] omO"
    log_warn "           Run: ./scripts/install-omo.sh"
fi

mnm_src="$HOME/.make-no-mistakes"
if [[ -e "$mnm_src" ]]; then
    log_info "  [OK] mnm source installed"
    mnm_installed=true
else
    log_warn "  [MISSING] mnm source"
    log_warn "           Run: ./scripts/install-mnm.sh"
fi

if [[ "$omo_installed" != true || "$mnm_installed" != true ]]; then
    echo ""
    log_warn "omO + mnm prerequisite missing. Run install-omo + install-mnm first."
    log_warn "Continuing with self-audit-only installation (rules/skills/plugins can be created without omO)"
fi

# --- Step 3: Create 6 omO rules (L4) ---
echo ""
log_info "[3] Create 6 omO rules (L4 layer)"
"$SCRIPT_DIR/create-self-audit-rules.sh" "${CHILD_ARGS[@]}"

# --- Step 4: Create 3 SKILL.md (L3) ---
echo ""
log_info "[4] Create 3 SKILL.md (L3 layer)"
"$SCRIPT_DIR/create-self-audit-skills.sh" "${CHILD_ARGS[@]}"

# --- Step 5: Create 2 OpenCode plugins (L2) ---
echo ""
log_info "[5] Create 2 OpenCode plugins (L2 layer)"
"$SCRIPT_DIR/create-self-audit-plugins.sh" "${CHILD_ARGS[@]}"

# --- Step 6: External repos (L5) ---
if [[ "$SKIP_EXTERNAL" != true ]]; then
    echo ""
    log_info "[6] External repos (L5 layer)"

    # veritaserum
    veritaserum_dir="$HOME/.veritaserum"
    if [[ -d "$veritaserum_dir" ]]; then
        log_info "  [OK] veritaserum already cloned: $veritaserum_dir"
    elif [[ "$DRY_RUN" == true ]]; then
        log_info "  [DRYRUN] git clone https://github.com/Trusty-Squire/veritaserum $veritaserum_dir"
    else
        log_info "  [INSTALL] veritaserum..."
        if timeout 600 git clone https://github.com/Trusty-Squire/veritaserum "$veritaserum_dir" </dev/null; then
            if (cd "$veritaserum_dir" && timeout 900 npm install </dev/null); then
                (cd "$veritaserum_dir" && timeout 600 npm run build </dev/null) || log_warn "veritaserum npm run build failed (non-fatal)"
                log_info "  [OK] veritaserum installed"
            else
                log_warn "veritaserum npm install failed"
            fi
        else
            log_err "  [FAIL] veritaserum clone failed"
        fi
    fi

    # SelfCheckGPT
    selfcheck_pip="$(timeout 120 python3 -m pip list </dev/null 2>/dev/null | grep -i 'selfcheckgpt' || true)"
    if [[ -n "$selfcheck_pip" ]]; then
        log_info "  [OK] selfcheckgpt already installed: $(echo "$selfcheck_pip" | head -n1 | xargs)"
    elif [[ "$DRY_RUN" == true ]]; then
        log_info "  [DRYRUN] python3 -m pip install selfcheckgpt"
    else
        log_info "  [INSTALL] selfcheckgpt..."
        if timeout 900 python3 -m pip install selfcheckgpt </dev/null; then
            timeout 900 python3 -m spacy download en_core_web_sm </dev/null || log_warn "spacy model download failed (non-fatal)"
        else
            log_warn "  selfcheckgpt pip install failed. On Ubuntu (PEP 668) use a venv instead:"
            log_warn "    python3 -m venv \$HOME/.local/share/opencode-selfaudit/venv"
            log_warn "    \$HOME/.local/share/opencode-selfaudit/venv/bin/pip install selfcheckgpt"
            log_warn "    export PYTHON_BIN=\$HOME/.local/share/opencode-selfaudit/venv/bin/python   # for the selfcheckgpt plugin"
        fi
    fi

    # AbstentionBench (manual, not auto)
    abbench_dir="$HOME/.abstention-bench"
    if [[ -d "$abbench_dir" ]]; then
        log_info "  [OK] AbstentionBench already cloned (manual install): $abbench_dir"
    else
        log_warn "  [SKIP] AbstentionBench not auto-installed (intentional, 2026-10-07)"
        log_warn "         To install manually:"
        log_warn "           git clone https://github.com/facebookresearch/AbstentionBench $abbench_dir"
        log_warn "           pip install -e $abbench_dir"
    fi
else
    echo ""
    log_warn "[6] External repos SKIPPED (--skip-external)"
fi

# --- Step 7: OpenCode jsonc plugin registration ---
if [[ "$SKIP_OPENCODE" != true ]]; then
    echo ""
    log_info "[7] OpenCode plugin registration"
    oc_config="$OC_CONFIG_DIR/opencode.jsonc"
    if [[ -f "$oc_config" ]]; then
        additions=()
        if ! grep -q 'veritaserum-stop\.ts' "$oc_config"; then
            # shellcheck disable=SC2088  # 사용자에게 보여주는 표시용 문자열이다
            additions+=("~/.config/opencode/plugins/veritaserum-stop.ts")
        fi
        if ! grep -q 'selfcheckgpt\.ts' "$oc_config"; then
            # shellcheck disable=SC2088  # 사용자에게 보여주는 표시용 문자열이다
            additions+=("~/.config/opencode/plugins/selfcheckgpt.ts")
        fi

        if [[ ${#additions[@]} -gt 0 ]]; then
            log_warn "  opencode.jsonc needs manual plugin entry:"
            for a in "${additions[@]}"; do
                log_warn "          Add to plugin[]: \"$a\""
            done
            log_warn "          See https://opencode.ai/docs/plugins/"
        else
            log_info "  [OK] opencode.jsonc already has self-audit plugins"
        fi
    else
        log_warn "  opencode.jsonc not found: $oc_config"
    fi
else
    echo ""
    log_warn "[7] OpenCode plugin registration SKIPPED (--skip-opencode)"
fi

# --- Final summary ---
cat <<'EOF'

========================================
  Installation Summary
========================================

  7 self-audit tools:
    1. veritaserum     (cross-vendor 'false done claim' judge)
    2. SelfCheckGPT    (hallucination quantifier)
    3. CoVe            (4-step verification)
    4. I-CALM          (abstention framework)
    5. harsh-critic    (5-phase multi-perspective review)
    6. MnM             (3-layer enforcement)
    7. AbstentionBench (manual baseline; not auto-installed)

  5 layers (3 omO bridge, 2 plugins, 3 skills, 8 rules, 2 external):
    L1 CC bridge       - omO 5.1.10 + ~/.claude/settings.json
    L2 OpenCode plugin - veritaserum-stop.ts + selfcheckgpt.ts
    L3 SKILL.md        - cove-verify, icalm-abstain, harsh-critic
    L4 omO rules       - 8 rules (auto-injected via alwaysApply)
    L5 external repos  - veritaserum clone + selfcheckgpt pip

=== NEXT STEPS ===
  1. Add self-audit plugins to opencode.jsonc plugin[] array (if not done)
  2. Set MINIMAX_API_KEY env var (Linux/macOS: export MINIMAX_API_KEY="sk-cp-..." in your shell profile)
  3. Restart OpenCode TUI to load new config + rules + skills + plugins
  4. Smoke test: opencode run --auto 'verification complete: false done claim test'
  5. veritaserum Jev classifier requires TYPESAFE_API_KEY (intentionally not issued)
  6. veritaserum is fail-open: 'Jev did not run' verdict without blocking

=== Installation complete ===
EOF
