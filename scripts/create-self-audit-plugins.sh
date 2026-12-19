#!/usr/bin/env bash
# scripts/create-self-audit-plugins.sh
# ============================================================
# create-self-audit-plugins.ps1 의 Ubuntu/Linux 포팅.
# self-audit 용 OpenCode 플러그인 2개를 생성한다.
#   - ~/.config/opencode/plugins/veritaserum-stop.ts
#   - ~/.config/opencode/plugins/selfcheckgpt.ts
#
# 멱등: 대상 파일이 이미 있으면 SKIP (--force 로 덮어쓰기).
# 플러그인 등록(opencode.jsonc)은 수동 작업이다 (원본과 동일, 자동 수정 안 함).
#
# 차이점 (Windows 원본 대비):
#   - selfcheckgpt.ts 의 기본 PYTHON_BIN 을 "python" 에서 "python3" 으로 바꾼다
#     (Ubuntu 기본 설치에는 python 명령이 없다). PYTHON_BIN 환경변수로 override 가능.
#
# 사용법:
#   ./scripts/create-self-audit-plugins.sh [--force] [--dry-run] [--verbose]
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 sourced lib/common.sh 가 읽는다
SCRIPT_TAG="create-self-audit-plugins"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

FORCE=false
PLUGINS_DIR="$(opencode_config_dir)/plugins"

usage() {
    cat <<'EOF'
Usage: create-self-audit-plugins.sh [--force] [--dry-run] [--verbose]

  --force     이미 있는 플러그인 파일을 덮어쓴다 (원본 -Force)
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

# install_plugin <file-name> — 표준입력의 내용을 $PLUGINS_DIR/<file-name> 로 쓴다.
# 표준입력은 항상 소비한다 (건너뛰는 경우에도 heredoc 을 닫기 위해).
install_plugin() {
    local name="$1"
    local file="$PLUGINS_DIR/$name"

    if [[ -e "$file" && "$FORCE" != true ]]; then
        cat >/dev/null
        log_info "  [SKIP] $name (already exists, use --force to overwrite)"
        return 0
    fi

    if [[ "$DRY_RUN" == true ]]; then
        cat >/dev/null
        log_info "DRY-RUN: write $file"
        return 0
    fi

    mkdir -p "$(dirname "$file")"
    cat >"$file"
    log_info "  [OK] $name ($(stat -c %s "$file") bytes)"
}

echo ""
log_info "=== Creating OpenCode plugins in $PLUGINS_DIR ==="
run mkdir -p "$PLUGINS_DIR"

install_plugin veritaserum-stop.ts <<'EOF'
/**
 * veritaserum-stop: Session.idle hook plugin
 *
 * Triggers veritaserum cross-vendor audit at session.idle.
 * - Cross-family async auditor at Stop event
 * - Reads ~/.cache/veritaserum/verdict-<sessionID>.json after each turn
 * - Hard-block (Claude Code / Goose / Codex) / Soft-block (opencode: detect-and-relaunch)
 * - veritaserum Jev classifier requires TYPESAFE_API_KEY (intentionally not issued)
 *
 * Requirements:
 *   - veritaserum cloned to ~/.veritaserum/
 *   - Node.js (Bun runtime for OpenCode plugins)
 *
 * Setup:
 *   git clone https://github.com/Trusty-Squire/veritaserum ~/.veritaserum
 *   cd ~/.veritaserum && npm install && npm run build
 */
import type { Plugin } from "@opencode-ai/plugin"
import { spawn } from "bun"

const VERITASERUM_CLI = `${process.env.HOME}/.veritaserum/dist/cli.js`
const CACHE_DIR = `${process.env.HOME}/.cache/veritaserum`
const LOG_FILE = `${process.env.HOME}/.local/share/opencode/state/veritaserum-stop.log`

export const VeritaserumStop: Plugin = async (ctx) => ({
  event: async ({ event }) => {
    if (event.type === "session.idle") {
      try {
        // ensure cache dir exists
        await Bun.write(`${CACHE_DIR}/.keep`, "").catch(() => {})

        const proc = spawn(
          ["node", VERITASERUM_CLI, "hook-stop"],
          {
            cwd: process.cwd(),
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              ...process.env,
              VERITASERUM_OPENCODE: "1",
              VS_HARNESS: "opencode",
              VS_NONBLOCKING: "1",
            },
          }
        )

        let verdict = ""
        const timer = setTimeout(() => {
          proc.kill()
        }, 30_000) // 30s hard timeout

        proc.stdout.on("data", (chunk) => {
          verdict += chunk.toString()
        })

        proc.on("close", async (code) => {
          clearTimeout(timer)
          const sessionID = (ctx as any).session?.id || "unknown"
          const ts = Date.now()
          const verdictObj = {
            sessionID,
            ts,
            line: verdict.trim(),
            unsupported: [],
            contradicted: [],
            source: "veritaserum-hook-stop",
          }
          try {
            await Bun.write(
              `${CACHE_DIR}/verdict-${sessionID}.json`,
              JSON.stringify(verdictObj, null, 2)
            )
          } catch (e) {
            // best-effort: write to log
          }
          try {
            await Bun.write(
              LOG_FILE,
              `[${new Date(ts).toISOString()}] verdict for ${sessionID} (${Date.now() - ts}ms): ${verdict.trim()}\n`,
              { append: true }
            )
          } catch (e) {
            // best-effort: skip
          }
        })
      } catch (e) {
        // fail-open: log and continue
        try {
          await Bun.write(
            LOG_FILE,
            `[${new Date().toISOString()}] plugin error: ${e}\n`,
            { append: true }
          )
        } catch (_) {}
      }
    }
  },
})
EOF

install_plugin selfcheckgpt.ts <<'EOF'
/**
 * selfcheckgpt: tool.execute.after hook plugin
 *
 * Triggers SelfCheckGPT hallucination quantifier when answer.md changes.
 * - BERTScore-based consistency check
 * - Reads ~/.selfcheckgpt-state/last-report.json
 * - Current mode: n_samples=1 DEGRADED (BERTScore against itself = uninformative)
 *
 * Requirements:
 *   - pip install selfcheckgpt
 *   - python -m spacy download en_core_web_sm
 *   - environment variable MINIMAX_API_KEY (for any future model-based variant)
 *
 * Outputs:
 *   - ~/.selfcheckgpt-state/last-report.json
 */
import type { Plugin } from "@opencode-ai/plugin"
import { spawn } from "bun"

const REPORT_DIR = `${process.env.HOME}/.selfcheckgpt-state`
const REPORT_FILE = `${REPORT_DIR}/last-report.json`

const PYTHON_BIN = process.env.PYTHON_BIN || "python3"

function buildReport(result: any, path: string) {
  try {
    const fs = require("fs")
    if (!fs.existsSync(REPORT_DIR)) {
      fs.mkdirSync(REPORT_DIR, { recursive: true })
    }
    fs.writeFileSync(REPORT_FILE, JSON.stringify(result, null, 2))
  } catch (e) {
    // best-effort
  }
}

export const SelfCheckGPTPlugin: Plugin = async (ctx) => ({
  "tool.execute.after": async (input, output) => {
    const trigger = (input.tool === "bash" && /answer\.md|답변.*\.md/.test(String(output.output))) ||
      input.tool === "edit" || input.tool === "write"

    if (!trigger) return

    try {
      const proc = spawn(
        [PYTHON_BIN, "-m", "selfcheck_gpt", "--file", "answer.md", "--n-samples", "1"],
        { stdio: ["ignore", "pipe", "pipe"] }
      )

      let out = ""
      let err = ""
      proc.stdout.on("data", (c) => { out += c.toString() })
      proc.stderr.on("data", (c) => { err += c.toString() })

      proc.on("close", (code) => {
        const score = parseFloat((out.match(/score[:\s]+([0-9.]+)/) || [, "0"])[1])
        const flag = score > 0.5
        const report = {
          ok: code === 0,
          method: "bertscore-degenerate-single-sample",
          n_samples: 1,
          score,
          threshold: 0.5,
          hallucination_flag: flag,
          path: "answer.md",
          note: "Single-sample degenerate run.",
        }
        buildReport(report, "answer.md")

        if (flag) {
          // best-effort: inject warning
          try {
            ;(ctx as any).client.session.prompt({
              path: { id: (ctx as any).session?.id },
              body: {
                parts: [{
                  type: "text",
                  text: `[SelfCheckGPT WARNING] answer.md hallucination score=${score} (above threshold 0.5)`,
                }],
              },
            })
          } catch (_) { /* non-fatal */ }
        }
      })
    } catch (e) {
      buildReport({ ok: false, error: String(e) }, "answer.md")
    }
  },
})
EOF

echo ""
log_info "=== Plugin registration (manual) ==="
cat <<'EOF'
  Edit ~/.config/opencode/opencode.jsonc and add to plugin array:
    "plugin": [
      "oh-my-openagent",
      "~/.config/opencode/plugins/veritaserum-stop.ts",
      "~/.config/opencode/plugins/selfcheckgpt.ts"
    ]
EOF

echo ""
log_info "=== 2 OpenCode plugins created ==="
