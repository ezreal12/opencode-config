#!/usr/bin/env bash
# scripts/install-pm-skills.sh
# ============================================================
# product-on-purpose/pm-skills 자동 설치 스크립트 (Linux/Ubuntu 포트, install-pm-skills.ps1 대응)
#
# 용도: GitHub `product-on-purpose/pm-skills` (v2.33.0, Apache-2.0) 의
#       68개 skill + 6개 agent + 11개 command 를 user-level
#       `~/.config/opencode/skills/<name>/` (flat) + `~/.config/opencode/{agents,commands}/pm-skills/`
#       로 복사. OpenCode 가 startup 시 자동 스캔하여 어떤 cwd 에서도
#       "Use the prd skill" 같은 자연어 호출로 발동 가능하게 함.
#
# - Git 필요 (clone + fetch)
# - OpenCode 필요 (skill 자동 스캔 + invocation)
# - Network 필요 (최초 clone; 이후 offline 가능)
# - python3 필요 (agent frontmatter 정규화에 사용, `python3 -I`)
#
# 멱등: 여러 번 실행해도 OK. target mtime 이 source mtime 보다 오래됐으면 SKIP.
# 재실행: ./scripts/install-pm-skills.sh
# 상세 로그: --verbose
# Smoke test: ./scripts/install-pm-skills.sh --dry-run  (Step 0-1 만 실행)
# npx skills add / pm-skills-mcp 는 사용하지 않는다 (docs/06-pm-skills.md).
#
# 2026-10-03 첫 작성. product-on-purpose/pm-skills v2.33.0.
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 source 하는 common.sh 의 log_* 함수가 사용
SCRIPT_TAG="install-pm-skills"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

VERSION="v2.33.0"
LOG_FILE="${TMPDIR:-/tmp}/install-pm-skills-$(date +%Y%m%d-%H%M%S).log"

show_help() {
    cat <<'EOF'
사용법: install-pm-skills.sh [--version vX.Y.Z] [--verbose] [--dry-run] [-h|--help]

  --version vX.Y.Z  설치할 pm-skills 태그 (기본: v2.33.0, PowerShell -Version)
  --verbose         단계 로그를 LOG_FILE 에도 기록 (PowerShell -VerboseOutput)
  --dry-run         git / opencode 확인까지만 수행 (PowerShell -DryRun)
  -h, --help        도움말
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --version)
            [[ $# -ge 2 ]] || die "--version 에 값이 필요함 (예: --version v2.33.0)"
            VERSION="$2"
            shift 2
            ;;
        --verbose|-v) VERBOSE=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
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

REPO_URL="https://github.com/product-on-purpose/pm-skills.git"
CLONE_DIR="${HOME}/.pm-skills"
GLOBAL_CONFIG_DIR="$(opencode_config_dir)"
GLOBAL_SKILLS="${GLOBAL_CONFIG_DIR}/skills"
BACKUP_ROOT="${HOME}/.opencode-skill-backups"       # outside the skill scan path (avoids duplicate registration)
TARGET_DIR="${BACKUP_ROOT}/pm-skills-raw"            # raw nested layout (backup/reference)
GLOBAL_AGENTS="${GLOBAL_CONFIG_DIR}/agents"
PM_AGENTS="${GLOBAL_AGENTS}/pm-skills"
GLOBAL_COMMANDS="${GLOBAL_CONFIG_DIR}/commands"
PM_COMMANDS="${GLOBAL_COMMANDS}/pm-skills"

# agent frontmatter 의 `tools:` 정규화 (Claude Code 단일 라인 -> OpenCode object-of-booleans).
# 이미 매핑 형식이면 아무것도 하지 않는다 (idempotent). 변경되면 "1", 아니면 "0" 을 출력한다.
# 원본 .ps1 의 Normalize-AgentToolsFrontmatter 와 같은 규칙. 인용부호는 따옴표 없이 둔다.
read -r -d '' NORMALIZE_PY <<'PY' || true
import re
import sys


def normalize(path):
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    trailing = text.endswith("\n")
    lines = text.split("\n")
    if trailing:
        lines = lines[:-1]

    dashes = []
    for i, line in enumerate(lines):
        if line.rstrip("\r") == "---":
            dashes.append(i)
            if len(dashes) == 2:
                break
    if len(dashes) < 2:
        return False
    fm_start, fm_end = dashes

    tools_idx = -1
    tools_value = ""
    for i in range(fm_start + 1, fm_end):
        m = re.match(r"^tools:\s*(.+)$", lines[i].rstrip("\r"))
        if m:
            captured = m.group(1).strip()
            if captured:
                tools_idx = i
                tools_value = captured
            break
    if tools_idx == -1:
        return False

    raw = tools_value.strip()
    if raw.startswith("[") and raw.endswith("]"):
        raw = raw[1:-1]
    names = []
    for tok in raw.split(","):
        t = tok.strip()
        if len(t) >= 2 and ((t[0] == '"' and t[-1] == '"') or (t[0] == "'" and t[-1] == "'")):
            t = t[1:-1]
        t = t.strip()
        if t:
            names.append(t)
    if not names:
        return False

    block = ["tools:"] + ["  %s: true" % n for n in names]
    new_lines = lines[:tools_idx] + block + lines[tools_idx + 1:]
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(new_lines) + ("\n" if trailing else ""))
    return True


print(1 if normalize(sys.argv[1]) else 0)
PY

step "경로 결정 중"
step "  Clone        : ${CLONE_DIR}"
step "  Target (raw) : ${TARGET_DIR} (nested, backup only)"
step "  Target (flat): ${GLOBAL_SKILLS}/<name>/SKILL.md (OpenCode standard)"
step "  Version      : ${VERSION}"

# ------------------------------------------------------------
# Step 1. Prereq check
# ------------------------------------------------------------
step "선행 조건 검증"

if command -v git >/dev/null 2>&1; then
    step "  Git: $(git --version </dev/null 2>&1)"
else
    fail "git not found in PATH. 설치: sudo apt install -y git"
fi

if command -v opencode >/dev/null 2>&1; then
    OC_LINE="$(timeout 20 opencode --version </dev/null 2>&1 | strip_ansi | head -n 1 || true)"
    step "  OpenCode: ${OC_LINE:-unknown}"
else
    fail "opencode CLI not found. 설치: npm install -g opencode-ai (또는 https://opencode.ai/docs)"
fi

if [[ "$DRY_RUN" == true ]]; then
    step "[DRY-RUN] Step 0-1 통과. 실제 clone/복사 안 함."
    step "[DRY-RUN] 실 실행: ./scripts/install-pm-skills.sh  (--dry-run 빼고)"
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

SOURCE_SKILLS_DIR="${CLONE_DIR}/skills"
if [[ ! -d "$SOURCE_SKILLS_DIR" ]]; then
    err_step "skills/ 디렉토리가 clone 안에 없습니다: ${SOURCE_SKILLS_DIR}"
    fail "  pm-skills repo 구조가 변경되었을 수 있습니다. version=${VERSION} 확인."
fi

# ------------------------------------------------------------
# Step 3. Copy to user-level skills/ (flat layout for OpenCode)
# ------------------------------------------------------------
step "User-level skill 동기화"

mkdir -p "$GLOBAL_SKILLS"

# 3a. raw nested layout 이 source 보다 최신이면 SKIP (3b-3c 도 이 분기 안에서만 수행; 원본 .ps1 과 동일)
SHOULD_COPY_RAW=true
if [[ -d "$TARGET_DIR" ]]; then
    if [[ ! "$CLONE_DIR" -nt "$TARGET_DIR" ]]; then
        step "  raw nested layout 이미 최신. SKIP."
        SHOULD_COPY_RAW=false
    else
        step "  새 버전 발견. raw nested layout 재설치."
    fi
fi

if [[ "$SHOULD_COPY_RAW" == true ]]; then
    if [[ -d "$TARGET_DIR" ]]; then
        # 백업은 스킬 스캔 경로 밖(BACKUP_ROOT)에 둔다. skills/ 안에 두면 중복 스킬로 등록될 수 있다.
        bak="${TARGET_DIR}.bak.$(date +%Y%m%d-%H%M%S)"
        mv "$TARGET_DIR" "$bak"
        step "  백업 생성: ${bak}"
        OLD_BAKS=()
        while IFS= read -r old; do
            OLD_BAKS+=("$old")
        done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d -name 'pm-skills-raw.bak.*' \
                    -printf '%T@ %p\n' 2>/dev/null | sort -rn | tail -n +4 | cut -d' ' -f2-)
        for old in "${OLD_BAKS[@]}"; do
            rm -rf "$old"
            step "  오래된 백업 삭제: $(basename "$old")"
        done
    fi

    mkdir -p "$TARGET_DIR"

    # raw nested layout 복사 (lint 도구 등 참조용)
    cp -R "$SOURCE_SKILLS_DIR" "${TARGET_DIR}/skills"
    step "  복사: skills/ (nested, 68개 SKILL.md — backup/reference)"

    # 3b. flat layout — OpenCode standard skill discovery
    #     ~/.config/opencode/skills/<name>/SKILL.md (SKILL.md 만 복사, 원본 .ps1 과 동일)
    FLAT_COPIED=0
    for src_dir in "$SOURCE_SKILLS_DIR"/*/; do
        [[ -d "$src_dir" ]] || continue
        name="$(basename "$src_dir")"
        src_md="${src_dir}SKILL.md"
        [[ -f "$src_md" ]] || continue
        mkdir -p "${GLOBAL_SKILLS}/${name}"
        cp "$src_md" "${GLOBAL_SKILLS}/${name}/SKILL.md"
        FLAT_COPIED=$((FLAT_COPIED + 1))
    done
    step "  복사: flat layout (${FLAT_COPIED}개 SKILL.md → ${GLOBAL_SKILLS}/<name>/)"

    # 3c. agents/ + commands/ to user-level
    mkdir -p "$GLOBAL_AGENTS" "$GLOBAL_COMMANDS"

    # source 가 더 새로우면 교체 (원본 .ps1 과 동일한 mtime 비교)
    if [[ -d "$PM_AGENTS" && -d "${CLONE_DIR}/agents" && "${CLONE_DIR}/agents" -nt "$PM_AGENTS" ]]; then
        rm -rf "$PM_AGENTS"
    fi
    if [[ ! -d "$PM_AGENTS" ]]; then
        cp -R "${CLONE_DIR}/agents" "$PM_AGENTS"
        step "  복사: agents/ (6개 pm-* agent) → ${PM_AGENTS}"
    else
        step "  agents/ 이미 최신. SKIP."
    fi

    if [[ -d "$PM_COMMANDS" && -d "${CLONE_DIR}/commands" && "${CLONE_DIR}/commands" -nt "$PM_COMMANDS" ]]; then
        rm -rf "$PM_COMMANDS"
    fi
    if [[ ! -d "$PM_COMMANDS" ]]; then
        cp -R "${CLONE_DIR}/commands" "$PM_COMMANDS"
        step "  복사: commands/ (11개 workflow-*) → ${PM_COMMANDS}"
    else
        step "  commands/ 이미 최신. SKIP."
    fi

    step "  복사 완료: ${TARGET_DIR} (raw) + flat layout + agents/ + commands/"
fi

# tools: frontmatter 정규화 — 복사 직후든 SKIP 경로든 매번 실행한다 (원본 .ps1 주석의 의도).
# 이미 매핑 형식이면 변경 없는 no-op 이므로 재실행해도 안전하다.
NORMALIZED_COUNT=0
if [[ -d "$PM_AGENTS" ]]; then
    while IFS= read -r -d '' agent_md; do
        changed="$(python3 -I -c "$NORMALIZE_PY" "$agent_md")" || fail "tools: 정규화 실패: ${agent_md}"
        if [[ "$changed" == 1 ]]; then
            NORMALIZED_COUNT=$((NORMALIZED_COUNT + 1))
            if [[ "$VERBOSE" == true ]]; then
                step "    정규화: $(basename "$agent_md") (tools: → object-of-booleans)"
            fi
        fi
    done < <(find "$PM_AGENTS" -type f -name '*.md' -print0)
fi
step "  tools: frontmatter 정규화 완료 (${NORMALIZED_COUNT}개 파일 수정)"

# ------------------------------------------------------------
# Step 4. Verify
# ------------------------------------------------------------
step "설치 검증"

# 4a. raw nested skills/ (68 expected, 최소 60)
SKILL_COUNT_RAW="$(find "${TARGET_DIR}/skills" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')"
if (( SKILL_COUNT_RAW < 60 )); then
    fail "raw nested skill 폴더가 60개 미만: ${SKILL_COUNT_RAW} 개 발견."
fi
step "  검증: raw nested skills/ 안에 ${SKILL_COUNT_RAW} 개 디렉토리"

# 4b. flat layout (68 expected). 원본과 같이 pm-skills/skills/ 아래 raw 사본만 제외하고 센다.
FLAT_COUNT="$(find "$GLOBAL_SKILLS" -name SKILL.md -type f -not -path '*/pm-skills/skills/*' 2>/dev/null | wc -l | tr -d ' ')"
step "  검증: flat layout SKILL.md count = ${FLAT_COUNT}"

# 4c. agents/ (6 expected) / commands/ (11 expected)
if [[ -d "$PM_AGENTS" ]]; then
    AGENT_COUNT="$(find "$PM_AGENTS" -maxdepth 1 -name '*.md' -type f | wc -l | tr -d ' ')"
    step "  검증: agents/pm-skills/ 안에 ${AGENT_COUNT} 개 .md (6개 기대)"
fi
if [[ -d "$PM_COMMANDS" ]]; then
    CMD_COUNT="$(find "$PM_COMMANDS" -maxdepth 1 -name '*.md' -type f | wc -l | tr -d ' ')"
    step "  검증: commands/pm-skills/ 안에 ${CMD_COUNT} 개 .md (11개 기대)"
fi

# 4d. .claude-plugin/plugin.json version
PLUGIN_JSON="${CLONE_DIR}/.claude-plugin/plugin.json"
if [[ -f "$PLUGIN_JSON" ]]; then
    PLUGIN_VERSION="$(python3 -I -c 'import json, sys
try:
    print(json.load(open(sys.argv[1], encoding="utf-8")).get("version", "unknown"))
except Exception:
    print("unknown")' "$PLUGIN_JSON" 2>/dev/null || echo unknown)"
    step "  검증: .claude-plugin/plugin.json version=${PLUGIN_VERSION} (요청 ${VERSION})"
else
    warn_step "  [WARN] .claude-plugin/plugin.json 없음"
fi

# ------------------------------------------------------------
# Step 5. Done
# ------------------------------------------------------------
cat <<EOF

============================================================
product-on-purpose/pm-skills 설치 완료
============================================================

Source     : ${CLONE_DIR} (version ${VERSION})
Raw nested : ${TARGET_DIR}/skills/ (backup/reference, 68개)
Flat layout: ${GLOBAL_SKILLS}/<name>/SKILL.md (OpenCode 자동 스캔, ${FLAT_COUNT} 개)
agents     : ${PM_AGENTS} (6개)
commands   : ${PM_COMMANDS} (11개)

다음 단계: OpenCode TUI 재시작 — startup 시 skill catalog reload

사용법 (어디서든):
  opencode run --auto 'Use the prd skill to create requirements for my feature'
  opencode run --auto 'Use the lean-canvas skill'
  opencode run --auto 'Use the retrospective skill for last sprint'

업데이트:
  ./scripts/install-pm-skills.sh              (latest version 으로 재실행, --version 으로 핀 가능)

제거:
  for n in \$(ls "${CLONE_DIR}/skills"); do rm -rf "${GLOBAL_SKILLS}/\$n"; done
  rm -rf "${PM_AGENTS}" "${PM_COMMANDS}" "${TARGET_DIR}"
  rm -rf "${CLONE_DIR}"   # source 도 제거

EOF

step "log: ${LOG_FILE}"
exit 0
