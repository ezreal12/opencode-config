#!/usr/bin/env bash
# scripts/install-mnm.sh
# shellcheck disable=SC2034  # VERBOSE/DRY_RUN/SCRIPT_TAG are read by lib/common.sh (sourced), not in this file
# =====================================================================
# make-no-mistakes(mnm) 설치 스크립트 (Ubuntu/Linux bash 포트). 원본: scripts/install-mnm.ps1
#
# 용도: make-no-mistakes(mnm) v0.13.0+ 설치 + OpenCode hook bridge(omO) + git-hook backstop.
#
# - OpenCode >= 1.18 (omO hook-loader 사용)
# - python3 (mnm pre-commit hook 에 필요)
# - git >= 2.x
# - bash (/bin/bash)
#
# 라이선스: 이 스크립트는 idempotent (재실행 안전). settings.json 은 백업 후 키를 보존하며 병합한다.
#
set -euo pipefail
SCRIPT_TAG="install-mnm"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

MNM_REPO_URL="https://github.com/momomuchu/make-no-mistakes"
MNM_ROOT="$HOME/.make-no-mistakes"
MNM_SKILLS=(make-no-mistakes mnm-planner mnm-test-author mnm-verify mnm-integrator)
CLAUDE_SKILLS_DIR="$HOME/.claude/skills"
AGENTS_SKILLS_DIR="$HOME/.agents/skills"
CLAUDE_DIR="$HOME/.claude"
SETTINGS_PATH="$CLAUDE_DIR/settings.json"

FORCE=false   # --force: settings.json 백업 생략 (원본 -Force 동작)

log_ok() { printf '[%s] OK: %s\n' "$SCRIPT_TAG" "$*"; }

usage() {
    cat <<'EOF'
Usage: scripts/install-mnm.sh [--force] [--verbose] [-h|--help]

  --force     settings.json 백업을 만들지 않는다 (원본 -Force)
  --verbose   상세 로그
  -h, --help  도움말

설치 대상:
  ~/.make-no-mistakes           mnm source (git clone)
  ~/.claude/skills, ~/.agents/skills   mnm skill 5개 심볼릭 링크
  ~/.claude/settings.json       mnm PreToolUse / Stop hook 병합 (백업 후)
  <repo>/.githooks/pre-commit   mnm backstop 복사 + git config core.hooksPath .githooks
EOF
}

# 백업 파일 이름은 원본 ps1 과 동일하게 <path>.pre-mnm-<stamp>.bak
backup_pre_mnm() {
    local path="$1" bak
    bak="$path.pre-mnm-$(date +%Y%m%d-%H%M%S).bak"
    cp "$path" "$bak"
    log_info "  [BAK] $path -> $bak"
}

# ── Step 3 helper: settings.json 병합 (python3 -I, 키 보존, idempotent) ─────
merge_settings_py() {
    python3 -I - "$1" "$2" "$3" <<'PY'
import json, os, sys

path, pre_cmd, stop_cmd = sys.argv[1], sys.argv[2], sys.argv[3]
PRE_KEY, STOP_KEY = "pretooluse-protect.sh", "stop-loop.sh"
PRE_MATCHER = "Write|Edit|MultiEdit|Read|Bash"

def fail(msg):
    print(f"settings.json merge failed: {msg}", file=sys.stderr)
    sys.exit(1)

raw = ""
if os.path.exists(path):
    with open(path, encoding="utf-8") as f:
        raw = f.read()
if not raw.strip():
    obj = {}
else:
    try:
        obj = json.loads(raw)
    except json.JSONDecodeError as e:
        fail(f"JSON 파싱 실패 ({e}); 파일은 수정하지 않았습니다")
if not isinstance(obj, dict):
    fail("settings.json 최상위가 객체가 아닙니다")

hooks = obj.setdefault("hooks", {})
if not isinstance(hooks, dict):
    fail("'hooks' 가 객체가 아닙니다")
for event in ("PreToolUse", "Stop"):
    hooks.setdefault(event, [])
    if not isinstance(hooks[event], list):
        fail(f"'hooks.{event}' 가 배열이 아닙니다")

changed = False

def wire(event, key, cmd, new_entry, label):
    """mnm hook 이 이미 있으면 명령만 교정하고, 없으면 새 entry 를 추가한다. 다른 hook 은 건드리지 않는다."""
    global changed
    found = False
    repaired = False
    for entry in hooks[event]:
        if not isinstance(entry, dict):
            continue
        for h in entry.get("hooks") or []:
            if isinstance(h, dict) and key in str(h.get("command", "")):
                found = True
                if h.get("command") != cmd:
                    h["command"] = cmd
                    repaired = True
    if repaired:
        changed = True
        print(f"[FIX] mnm {label} command repaired -> {cmd}")
    elif not found:
        hooks[event].append(new_entry)
        changed = True
        print(f"[+] added mnm {label} entry")
    else:
        print(f"[OK] mnm {label} already wired")

wire("PreToolUse", PRE_KEY, pre_cmd,
     {"matcher": PRE_MATCHER, "hooks": [{"type": "command", "command": pre_cmd}]},
     "PreToolUse")
wire("Stop", STOP_KEY, stop_cmd,
     {"hooks": [{"type": "command", "command": stop_cmd}]},
     "Stop")

if changed:
    tmp = path + ".mnm-tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(json.dumps(obj, indent=2, ensure_ascii=False) + "\n")
    os.replace(tmp, path)
    print("[OK] settings.json merged with mnm hooks")
else:
    print("[OK] settings.json already contains mnm hooks (no change)")
PY
}

main() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --force) FORCE=true ;;
            --verbose) VERBOSE=true ;;
            -h|--help) usage; exit 0 ;;
            *) log_err "unknown option: $1"; usage >&2; exit 2 ;;
        esac
        shift
    done

    # ── Step 1: prereq verify ─────────────────────────────────────────
    log_info "verifying prereqs"
    if ! command -v git >/dev/null 2>&1; then
        log_err "Git not installed. 설치: sudo apt install git"
        exit 1
    fi
    log_info "  Git: $(git --version)"

    if ! command -v python3 >/dev/null 2>&1; then
        log_err "Python 3 not installed. mnm pre-commit hook requires python3 in PATH."
        log_err "설치: sudo apt install python3"
        exit 1
    fi
    log_info "  Python: $(python3 -I --version 2>&1)"

    # Step 1b (Windows 전용): PYTHONUTF8=1 / python3.cmd wrapper / User PATH 등록.
    # Ubuntu 는 네이티브 python3 + UTF-8 로캐일을 쓰므로 wrapper 와 환경변수 설정이 필요 없어 생략한다.
    log_info "[skip] Step 1b (Windows 전용: PYTHONUTF8 + python3 wrapper + User PATH) — Ubuntu 는 네이티브 python3 사용"

    # ── Step 1c: 실제 bash 해석 (Ubuntu 에는 WSL 런처 문제가 없다) ───────
    local mnm_bash
    mnm_bash="$(command -v bash || true)"
    if [[ -z "$mnm_bash" || ! -x "$mnm_bash" ]]; then
        log_err "No real bash found. mnm hooks would fail silently."
        log_err "설치: sudo apt install bash"
        exit 1
    fi
    log_ok "  bash for mnm hooks: $mnm_bash"

    # OpenCode
    local oc_ver
    if ! oc_ver="$(timeout 30 opencode --version </dev/null 2>&1)"; then
        log_err "OpenCode not installed. 설치: npm install -g opencode-ai"
        exit 1
    fi
    log_info "  OpenCode: $oc_ver"

    log_info "  mnm target: $MNM_ROOT"

    # ── Step 2: git clone (or skip if already cloned) ──────────────────
    log_info "fetching make-no-mistakes source"
    if [[ -e "$MNM_ROOT" ]]; then
        log_info "  [SKIP] $MNM_ROOT already exists. Run 'git -C $MNM_ROOT pull' manually if you want updates."
    else
        if ! GIT_TERMINAL_PROMPT=0 timeout 300 git clone "$MNM_REPO_URL" "$MNM_ROOT" </dev/null >/dev/null; then
            log_err "git clone failed"
            log_err "Manual: git clone $MNM_REPO_URL $MNM_ROOT"
            exit 1
        fi
        log_ok "  cloned to $MNM_ROOT"
    fi

    # install.sh CRLF -> LF (원본 ps1 과 동일: CR 바이트 전부 제거)
    local install_sh="$MNM_ROOT/install.sh" cr_count
    if [[ -f "$install_sh" ]]; then
        cr_count="$(tr -cd '\r' < "$install_sh" | wc -c)"
        cr_count="${cr_count//[[:space:]]/}"
        if (( cr_count > 0 )); then
            tr -d '\r' < "$install_sh" > "$install_sh.lf.tmp"
            cat "$install_sh.lf.tmp" > "$install_sh"   # cat 로 덮어써 파일 모드 보존
            rm -f -- "$install_sh.lf.tmp"
            log_info "  [FIX] install.sh: removed $cr_count CR bytes (CRLF -> LF)"
        fi
    fi

    # ── Step 3: link 5 mnm skills (Windows junction -> symlink) ────────
    log_info "linking 5 mnm skills to ~/.claude/skills + ~/.agents/skills (symlink)"
    mkdir -p "$CLAUDE_SKILLS_DIR" "$AGENTS_SKILLS_DIR"

    local linked=0 s src dest link
    for s in "${MNM_SKILLS[@]}"; do
        src="$MNM_ROOT/skills/$s"
        if [[ ! -d "$src" ]]; then
            log_err "missing source skill: $src"
            continue
        fi
        for dest in "$CLAUDE_SKILLS_DIR" "$AGENTS_SKILLS_DIR"; do
            link="$dest/$s"
            if [[ -e "$link" || -L "$link" ]]; then
                log_info "    [OK] $s already linked to $dest"
                continue
            fi
            ensure_symlink "$src" "$link"
            linked=$((linked + 1))
            log_ok "    $s -> $link"
        done
    done
    log_info "  [OK] $linked new symlink(s) created (existing links preserved)"

    # ── Step 4: wire mnm hooks into ~/.claude/settings.json ────────────
    log_info "wiring mnm hooks into ~/.claude/settings.json (omO hook bridge: claude_code.hooks=true)"
    if [[ ! -d "$CLAUDE_DIR" ]]; then
        mkdir -p "$CLAUDE_DIR"
        log_info "  created $CLAUDE_DIR"
    fi

    if [[ -f "$SETTINGS_PATH" && "$FORCE" != true ]]; then
        backup_pre_mnm "$SETTINGS_PATH"
    fi

    local pre_sh="$MNM_ROOT/skills/make-no-mistakes/hooks/pretooluse-protect.sh"
    local stop_sh="$MNM_ROOT/skills/make-no-mistakes/hooks/stop-loop.sh"
    [[ -f "$pre_sh" ]] || { log_err "mnm pretooluse-protect.sh missing: $pre_sh"; exit 1; }
    [[ -f "$stop_sh" ]] || { log_err "mnm stop-loop.sh missing: $stop_sh"; exit 1; }

    # 절대경로 bash 를 기록 (bare `bash` 대신). 재실행 시 명령이 다르면 자동 교체된다.
    local pre_cmd="\"$mnm_bash\" \"$pre_sh\""
    local stop_cmd="\"$mnm_bash\" \"$stop_sh\""

    local merge_out
    if ! merge_out="$(merge_settings_py "$SETTINGS_PATH" "$pre_cmd" "$stop_cmd" 2>&1)"; then
        log_err "$merge_out"
        log_err "Backup of pre-state: $SETTINGS_PATH.pre-mnm-*.bak"
        exit 1
    fi
    local line
    while IFS= read -r line; do
        [[ -n "$line" ]] && log_info "  $line"
    done <<< "$merge_out"

    # ── Step 5: mnm OS-level git-hook into current repo (optional) ────
    local repo_root="$REPO_ROOT"
    if [[ ! -e "$repo_root/.git" ]]; then
        repo_root="$PWD"   # fallback: CWD
    fi

    if [[ -e "$repo_root/.git" ]]; then
        log_info "git repo detected: $repo_root"
        log_info "  wiring mnm pre-commit OS-level backstop"

        local githooks_dir="$repo_root/.githooks"
        local src_hook="$MNM_ROOT/.githooks/pre-commit"
        local dst_hook="$githooks_dir/pre-commit"

        mkdir -p "$githooks_dir"
        if [[ ! -f "$src_hook" ]]; then
            log_err "mnm .githooks/pre-commit missing: $src_hook"
            exit 1
        fi

        if [[ -f "$dst_hook" ]]; then
            # 기존 훅은 .pre-mnm-<stamp>.bak 로 보존 (원본 ps1 동작)
            backup_pre_mnm "$dst_hook"
        fi
        cp "$src_hook" "$dst_hook"
        chmod 755 "$dst_hook"   # git hook 은 Linux 에서 실행 비트가 필요

        if ! git -C "$repo_root" config core.hooksPath .githooks </dev/null; then
            log_err "git config core.hooksPath failed"
            exit 1
        fi
        log_ok "  git config core.hooksPath = .githooks (per-repo)"
        log_ok "  .githooks/pre-commit deployed (refuses commit unless DONE verdict)"
    else
        log_info "  [SKIP] no .git directory; git-hook backstop not installed"
        log_info "  Run from inside a git repo to enable OS-layer enforcement"
    fi

    # ── Step 6: verify install ─────────────────────────────────────────
    log_info "verification"

    local missing=() inClaude inAgents
    for s in "${MNM_SKILLS[@]}"; do
        inClaude=false; inAgents=false
        [[ -f "$CLAUDE_SKILLS_DIR/$s/SKILL.md" ]] && inClaude=true
        [[ -f "$AGENTS_SKILLS_DIR/$s/SKILL.md" ]] && inAgents=true
        if [[ "$inClaude" != true || "$inAgents" != true ]]; then
            missing+=("$s")
        fi
    done
    if (( ${#missing[@]} == 0 )); then
        log_ok "  all 5 mnm skills discoverable (Claude + Codex + OpenCode)"
    else
        log_err "missing skills: ${missing[*]}"
        exit 1
    fi

    if [[ -f "$SETTINGS_PATH" ]]; then
        if grep -q 'pretooluse-protect\.sh' "$SETTINGS_PATH" && grep -q 'stop-loop\.sh' "$SETTINGS_PATH"; then
            log_ok "  settings.json contains mnm hooks (PreToolUse + Stop)"
        else
            log_warn "settings.json does NOT contain mnm hooks. Manual fix needed (see docs/04-frankbria-and-mnm.md)."
        fi
    fi

    # 3-layer enforcement (L2 mnm source, L3 .githooks/pre-commit, L4 omO bridge via ~/.claude/settings.json)
    # L1 mnm-force OpenCode plugin 은 2026-10-04 에 제거되었다 (commit 2e26f4e).
    local cfg_path="$repo_root/opencode.jsonc"
    if [[ -f "$cfg_path" ]]; then
        if grep -q 'mnm-force' "$cfg_path"; then
            log_warn "opencode.jsonc still has mnm-force entry. L1 was removed 2026-10-04 (commit 2e26f4e). The plugin was 0% working -- absolute path rejected by OpenCode 1.18.34 (issue #9434). Run the project -> user config sync script to sync."
        else
            log_ok "  opencode.jsonc has no mnm-force entry (L1 removed; L4 omO bridge is the active enforcement)"
        fi
    else
        log_info "  [SKIP] opencode.jsonc not found at $cfg_path"
    fi

    if [[ -e "$repo_root/.git" ]]; then
        local current_hooks_path
        current_hooks_path="$(git -C "$repo_root" config --get core.hooksPath </dev/null 2>/dev/null || true)"
        if [[ "$current_hooks_path" == ".githooks" ]]; then
            log_ok "  git core.hooksPath = .githooks (L3 commit gate active)"
        else
            log_warn "git core.hooksPath is '$current_hooks_path' (expected '.githooks'). Commit-time gate will not fire."
        fi
    fi

    log_info "  [INFO] L1 self-test removed (L1 plugin deleted 2026-10-04). Verify L4 via: cat .mnm/verdict.log after mnm_start.sh + a frozen file write attempt."

    cat <<EOF

============================================
make-no-mistakes installation complete.

Activated layers (per docs/04-frankbria-and-mnm.md):
  L2 mnm source:           $MNM_ROOT/ (untouched from upstream v0.13.0; 18+ scripts + 3 hook scripts + 5 skills)
  L3 OS git-hook:          .githooks/pre-commit (DONE-verdict-gated commits; requires 'git config core.hooksPath .githooks')
  L4 omO bridge:           ~/.claude/settings.json hook entries (PreToolUse + Stop) -> mnm/pretooluse-protect.sh + mnm/stop-loop.sh, dispatched by omO 5.1.10 createClaudeCodeHooksHook

E2E test (in a test repo):
  bash $MNM_ROOT/skills/make-no-mistakes/scripts/mnm_start.sh my-task M
  # ... work on the task ...
  bash $MNM_ROOT/skills/make-no-mistakes/scripts/log_verdict.sh terminal my-task <hash> DONE 'done'
  git commit -m 'task complete'  # should pass

Escape hatch (with audit log): MNM_OVERRIDE=reason git commit ...

OpenCode restart required to pick up new hooks + skills.
============================================
EOF
}

main "$@"
