/**
 * Sycophancy defense — hooks message.part.updated to transform user conviction-statements
 * into verification questions, plus tracks response agreement streak for circuit breaking.
 * Pain Point 6: 무비판적 동의 — 강도 A (입력 변환 + 런타임 회로)
 *
 * Note on state: Python subprocess is spawned fresh each call, so module-level
 * singleton in Python doesn't survive across calls. We keep the streak state
 * in Node.js here, and use Python only for the (pure) transformation + counting.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
// Ubuntu usually ships only `python3`; the Windows launcher is `python`.
const PYTHON = process.platform === "win32" ? "python" : "python3";
const PROJECT_ROOT_ESC = PROJECT_ROOT.replace(/\\/g, "\\\\");

const AGREEMENT_THRESHOLD = 3;

function tmpFile(prefix) {
  return path.join(os.tmpdir(), `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`);
}

function runPython(script, inputText, label) {
  const tmp = tmpFile(label);
  fs.writeFileSync(tmp, inputText, "utf8");
  const tmpEsc = tmp.replace(/\\/g, "\\\\");
  const finalScript = script.replace(/__INPUT_FILE__/g, tmpEsc);
  const r = spawnSync(PYTHON, ["-c", finalScript], { encoding: "utf8", cwd: PROJECT_ROOT });
  try { fs.unlinkSync(tmp); } catch {}
  return r;
}

const TRANSFORM_SCRIPT = `
import sys
sys.path.insert(0, r"${PROJECT_ROOT_ESC}")
from src.constraints.sycophancy_defense import transform_user_input
with open(r"__INPUT_FILE__", encoding="utf8") as f:
    result = transform_user_input(f.read())
print(result)
`;

const COUNT_AGREEMENT_SCRIPT = `
import sys, json
sys.path.insert(0, r"${PROJECT_ROOT_ESC}")
from src.constraints.sycophancy_defense import SycophancyCircuitBreaker
with open(r"__INPUT_FILE__", encoding="utf8") as f:
    n = SycophancyCircuitBreaker._count_agreement_signals(f.read())
print(json.dumps({"n": n}))
`;

const COUNT_DISAGREEMENT_SCRIPT = `
import sys, json
sys.path.insert(0, r"${PROJECT_ROOT_ESC}")
from src.constraints.sycophancy_defense import SycophancyCircuitBreaker
with open(r"__INPUT_FILE__", encoding="utf8") as f:
    n = SycophancyCircuitBreaker._count_disagreement_signals(f.read())
print(json.dumps({"n": n}))
`;

function runTransform(text) {
  const r = runPython(TRANSFORM_SCRIPT, text, "syc_in");
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout.trim();
}

function countAgreement(text) {
  const r = runPython(COUNT_AGREEMENT_SCRIPT, text, "syc_a");
  if (r.status !== 0) return 0;
  try { return JSON.parse(r.stdout).n; } catch { return 0; }
}

function countDisagreement(text) {
  const r = runPython(COUNT_DISAGREEMENT_SCRIPT, text, "syc_d");
  if (r.status !== 0) return 0;
  try { return JSON.parse(r.stdout).n; } catch { return 0; }
}

// State held in Node.js to survive across Python subprocess calls
let agreementStreak = 0;

function recordResponseJS(text) {
  const dis = countDisagreement(text);
  const agr = countAgreement(text);
  if (dis > 0) {
    agreementStreak = 0;
    return { broken: false, modified: text, streak: agreementStreak };
  }
  if (agr > 0) {
    agreementStreak += 1;
  }
  if (agreementStreak >= AGREEMENT_THRESHOLD) {
    const modified = `[SYCOPHANCY CIRCUIT BREAKER: 동의 패턴이 ${agreementStreak}회 누적됨. 다음부터 비판적 분석을 강화합니다.]\n\n${text}`;
    agreementStreak = 0;
    return { broken: true, modified, streak: 3 };
  }
  return { broken: false, modified: text, streak: agreementStreak };
}

export const SycophancyDefensePlugin = async ({ client }) => {
  return {
    "session.created": async () => {
      await client.app.log({
        body: { service: "sycophancy", level: "info", message: "sycophancy defense active (transform + circuit breaker, JS-side state)" },
      });
    },
    "message.part.updated": async (input, output) => {
      const part = input?.part;
      if (!part || part.type !== "text") return;
      const text = part.text ?? "";
      if (part.role === "user" && text) {
        const transformed = runTransform(text);
        if (transformed && transformed !== text) {
          await client.app.log({
            body: {
              service: "sycophancy",
              level: "info",
              message: "transform applied",
              extra: { from: text.slice(0, 100), to: transformed.slice(0, 100) },
            },
          });
          try {
            part.text = transformed;
          } catch (_) {
            await client.app.log({
              body: { service: "sycophancy", level: "warn", message: "transform logged but not applied (part frozen)" },
            });
          }
        }
      } else if (part.role === "assistant" && text) {
        const result = recordResponseJS(text);
        if (result.broken) {
          await client.app.log({
            body: {
              service: "sycophancy",
              level: "warn",
              message: "circuit breaker triggered",
              extra: { modified: result.modified.slice(0, 100), streak: result.streak },
            },
          });
          try {
            part.text = result.modified;
          } catch (_) {}
        }
      }
    },
  };
};
