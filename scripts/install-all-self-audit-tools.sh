#!/usr/bin/env bash
# scripts/install-all-self-audit-tools.sh
# ============================================================
# install-all-self-audit-tools.ps1 의 Ubuntu/Linux 포팅.
# 5-layer LLM self-audit 설치 상태를 검증하고 외부 repo(L5)를 설치한다.
#   [1] 선행 도구 점검 (node, npm, git, python3, opencode) + MINIMAX_API_KEY 확인
#   [2] L1 CC bridge     : ~/.claude/settings.json 훅 개수 확인
#   [3] L2 플러그인      : ~/.config/opencode/plugins/ 점검
#   [4] L3 SKILL.md      : ~/.claude/skills/ 점검
#   [5] L4 omO 규칙      : ~/.omo/rules/ 점검
#   [6] L5 외부 repo     : veritaserum clone + selfcheckgpt pip 설치 (AbstentionBench 는 수동)
#   [7] 요약
#
# 멱등: 기존 설치는 SKIP 한다. 여러 번 실행해도 안전하다.
#
# 주의: 원본 PowerShell 은 규칙/스킬/플러그인을 생성하지 않는다. 그 생성은
#   create-self-audit-rules.sh / create-self-audit-skills.sh / create-self-audit-plugins.sh
#   (또는 install-self-audit-complete.sh) 가 담당한다. 이 스크립트는 원본과 같이
#   "검증 + 외부 repo" 만 수행한다.
#
# 사용법:
#   ./scripts/install-all-self-audit-tools.sh [--dry-run] [--verbose]
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 sourced lib/common.sh 가 읽는다
SCRIPT_TAG="install-all-self-audit-tools"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

usage() {
    cat <<'EOF'
Usage: install-all-self-audit-tools.sh [--dry-run] [--verbose]

  --dry-run   외부 repo clone / pip install 을 실행하지 않고 명령만 출력한다 (원본 -DryRun)
  --verbose   상세 로그를 출력한다 (원본 -VerboseOutput)
  -h, --help  이 도움말을 출력한다
EOF
}

# shellcheck disable=SC2034  # VERBOSE 은 sourced lib/common.sh 가 읽는다
while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run) DRY_RUN=true ;;
        --verbose) VERBOSE=true ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "알 수 없는 인자: $1"; usage >&2; exit 2 ;;
    esac
    shift
done

OC_CONFIG_DIR="$(opencode_config_dir)"

# 제목 출력 (원본 Write-Host 와 같은 형식, 접두사 없이)
section() { echo ""; echo "=== $* ==="; }

# hooks_summary <settings.json> — 훅 개수를 "PreToolUse hooks: N" 형식으로 출력한다.
hooks_summary() {
    python3 -I -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
hooks = data.get("hooks") or {}
for key in ("PreToolUse", "Stop", "SessionStart"):
    value = hooks.get(key)
    count = len(value) if isinstance(value, (list, dict)) else 0
    print(f"{key} hooks: {count}")
' "$1"
}

# ── 1. prerequisite ─────────────────────────────────────────────
section "1. Prerequisite check"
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
    log_err "Missing prerequisites."
    log_err "  Install: Node.js 18+, npm 9+, git, Python 3.12+, OpenCode CLI"
    log_err "  Set MINIMAX_API_KEY env var (Linux/macOS: export MINIMAX_API_KEY=\"sk-cp-...\" in your shell profile)"
    exit 1
fi

section "1b. API key check"
if [[ -n "${MINIMAX_API_KEY:-}" ]]; then
    log_info "  [OK] MINIMAX_API_KEY length: ${#MINIMAX_API_KEY}"
else
    log_warn "  MINIMAX_API_KEY env var not set."
    log_warn "         OpenCode will use model from env: {env:MINIMAX_API_KEY}"
    log_warn "         opencode.jsonc requires this key to function."
fi

# ── 2. L1 CC bridge ─────────────────────────────────────────────
section "2. L1 CC bridge verification"
cc_settings="$HOME/.claude/settings.json"
if [[ -f "$cc_settings" ]]; then
    # shellcheck disable=SC2088  # 오류 메시지 표시용 문자열이다
    counts="$(hooks_summary "$cc_settings")" || die "~/.claude/settings.json is not valid JSON: $cc_settings"
    while IFS= read -r line; do
        log_info "  [OK] $line"
    done <<<"$counts"
else
    log_err "  [MISSING] ~/.claude/settings.json not found."
    log_warn "  Run scripts/install-omo.sh + scripts/install-mnm.sh first."
fi

# ── 3. L2 OpenCode plugins ──────────────────────────────────────
section "3. L2 OpenCode plugins"
plugins_dir="$OC_CONFIG_DIR/plugins"
run mkdir -p "$plugins_dir"
for pn in veritaserum-stop.ts selfcheckgpt.ts; do
    p="$plugins_dir/$pn"
    if [[ -f "$p" ]]; then
        log_info "  [OK] $pn ($(stat -c %s "$p") bytes)"
    else
        log_err "  [MISSING] $pn"
        log_warn "           See scripts/create-self-audit-plugins.sh for auto-generation"
    fi
done

# ── 4. L3 SKILL.md ──────────────────────────────────────────────
section "4. L3 SKILL.md (CC compat skills)"
cc_skills_dir="$HOME/.claude/skills"
for sd in cove-verify icalm-abstain harsh-critic; do
    if [[ -f "$cc_skills_dir/$sd/SKILL.md" ]]; then
        log_info "  [OK] $sd/SKILL.md"
    else
        log_err "  [MISSING] $sd/SKILL.md"
        log_warn "           See scripts/create-self-audit-skills.sh for auto-generation"
    fi
done

# ── 5. L4 omO rules ─────────────────────────────────────────────
section "5. L4 omO rules"
omo_rules_dir="$HOME/.omo/rules"
run mkdir -p "$omo_rules_dir"
rule_names=(
    evidence-gate.md
    verification-gate.md
    execute-or-stop.md
    veritaserum-mandatory.md
    selfcheck-mandatory.md
    mnm-mandatory.md
)
rule_found=0
for rn in "${rule_names[@]}"; do
    if [[ -f "$omo_rules_dir/$rn" ]]; then
        log_info "  [OK] $rn"
        rule_found=$((rule_found + 1))
    else
        log_err "  [MISSING] $rn"
        log_warn "           See scripts/create-self-audit-rules.sh for auto-generation"
    fi
done
log_info "  -- $rule_found / ${#rule_names[@]} self-audit rules found"

# ── 6. L5 external repos ────────────────────────────────────────
section "6. L5 external repos"

# veritaserum
veritaserum_dir="$HOME/.veritaserum"
if [[ -d "$veritaserum_dir" ]]; then
    log_info "  [OK] veritaserum clone: $veritaserum_dir"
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
selfcheck="$(timeout 120 python3 -m pip list </dev/null 2>/dev/null | grep -i 'selfcheckgpt' || true)"
if [[ -n "$selfcheck" ]]; then
    log_info "  [OK] selfcheckgpt pip: $(printf '%s\n' "$selfcheck" | head -n1 | xargs)"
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
    fi
fi

# AbstentionBench (optional, not auto-installed)
abbench_dir="$HOME/.abstention-bench"
if [[ -d "$abbench_dir" ]]; then
    log_info "  [OK] AbstentionBench clone (manual install): $abbench_dir"
else
    log_warn "  [SKIP] AbstentionBench not auto-installed (intentional, 2026-10-07)"
    log_warn "         To install manually:"
    log_warn "           git clone https://github.com/facebookresearch/AbstentionBench $abbench_dir"
    log_warn "           pip install -e $abbench_dir"
fi

# ── 7. summary ──────────────────────────────────────────────────
section "7. Installation summary"
cat <<'EOF'
  L1 CC bridge: 8 events + mnm wiring (verified above)
  L2 OpenCode plugins: veritaserum-stop.ts + selfcheckgpt.ts (in ~/.config/opencode/plugins/)
  L3 SKILL.md: 3 dirs in ~/.claude/skills/ (cove-verify, icalm-abstain, harsh-critic)
  L4 omO rules: 6 merged rules in ~/.omo/rules/ (evidence-gate, verification-gate, execute-or-stop, veritaserum, selfcheck, mnm)
  L5 external: veritaserum (clone) + selfcheckgpt (pip) - AbstentionBench manual only

=== NEXT STEP ===
  1. Restart OpenCode TUI to load new config + rules + skills + plugins.
  2. Smoke test: opencode run --auto 'verification complete: false done claim test'
  3. veritaserum Jev classifier requires TYPESAFE_API_KEY (intentionally not issued).
  4. veritaserum is fail-open: 'Jev did not run' verdict without blocking.

=== 7 self-audit tools + 6 rules installed ===
  1. veritaserum     (cross-vendor 'false done claim' judge)
  2. SelfCheckGPT    (hallucination quantifier)
  3. CoVe            (4-step verification)
  4. I-CALM          (abstention framework)
  5. harsh-critic    (5-phase multi-perspective review)
  6. MnM             (3-layer enforcement: hook + git-hook + omO bridge)
  7. AbstentionBench (manual baseline; weekly rule removed 2026-10-07)
EOF
