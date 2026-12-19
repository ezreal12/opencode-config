# create-self-audit-plugins.ps1
# Auto-generate 2 OpenCode plugins for self-audit
# Run on a fresh PC after install-omo.ps1

[CmdletBinding()]
param(
    [switch]$Force
)

$ErrorActionPreference = "Stop"
$utf8Bom = New-Object System.Text.UTF8Encoding $true

$pluginsDir = "$env:USERPROFILE\.config\opencode\plugins"
if (-not (Test-Path $pluginsDir)) {
    New-Item -ItemType Directory -Path $pluginsDir -Force | Out-Null
}

# veritaserum-stop.ts
$veritaserumContent = @'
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
'@

# selfcheckgpt.ts
$selfcheckContent = @'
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

const PYTHON_BIN = process.env.PYTHON_BIN || "python"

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
'@

Write-Host ""
Write-Host "=== Creating OpenCode plugins in $pluginsDir ===" -ForegroundColor Cyan

$plugins = @{
    "veritaserum-stop.ts" = $veritaserumContent
    "selfcheckgpt.ts"     = $selfcheckContent
}

foreach ($kv in $plugins.GetEnumerator()) {
    $file = Join-Path $pluginsDir $kv.Key
    if ((Test-Path $file) -and (-not $Force)) {
        Write-Host "  [SKIP] $($kv.Key) (already exists, use -Force to overwrite)" -ForegroundColor Yellow
    } else {
        [System.IO.File]::WriteAllText($file, $kv.Value, $utf8Bom)
        $size = (Get-Item $file).Length
        Write-Host "  [OK] $($kv.Key) ($size bytes)" -ForegroundColor Green
    }
}

# Plugin 등록 가이드
Write-Host ""
Write-Host "=== Plugin registration (manual) ===" -ForegroundColor Yellow
Write-Host "  Edit ~/.config/opencode/opencode.jsonc and add to plugin array:" -ForegroundColor Yellow
Write-Host '    "plugin": [' -ForegroundColor Yellow
Write-Host '      "oh-my-openagent",' -ForegroundColor Yellow
Write-Host '      "~/.config/opencode/plugins/veritaserum-stop.ts",' -ForegroundColor Yellow
Write-Host '      "~/.config/opencode/plugins/selfcheckgpt.ts"' -ForegroundColor Yellow
Write-Host '    ]' -ForegroundColor Yellow
Write-Host ""
Write-Host "=== 2 OpenCode plugins created ===" -ForegroundColor Green
