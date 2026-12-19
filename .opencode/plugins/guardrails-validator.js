/**
 * Guardrails validator — hooks tool.execute.after to scan tool outputs for jargon.
 * Pain Point 2: 어려운 단어 사용 — 강도 B (regex 결정적 검증)
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
// Ubuntu usually ships only `python3`; the Windows launcher is `python`.
const PYTHON = process.platform === "win32" ? "python" : "python3";

const JARGON_TERMS = [
  "ephemeral", "paradigm", "leverage", "synergy", "holistic", "robust",
  "delve", "tapestry", "cutting-edge", "state-of-the-art", "disruptive",
  "unlock the potential", "navigate the complexities", "the landscape of",
];
const JARGON_REGEX = new RegExp(`\\b(${JARGON_TERMS.join("|")})\\b`, "i");

function runPythonValidate(text) {
  const r = spawnSync(PYTHON, ["-c", `
import sys
sys.path.insert(0, r"${PROJECT_ROOT.replace(/\\/g, "\\\\")}")
from src.constraints.guardrails_layer import validate_response_for_jargon
import json
findings = validate_response_for_jargon(sys.stdin.read())
print(json.dumps(findings))
  `], { input: text, encoding: "utf8" });
  if (r.status !== 0) return [];
  try { return JSON.parse(r.stdout); } catch { return []; }
}

export const GuardrailsValidatorPlugin = async ({ client }) => {
  return {
    "tool.execute.after": async (input, output) => {
      const text = String(output.output ?? "");
      if (!text) return;
      // Fast regex check (in-process)
      if (JARGON_REGEX.test(text)) {
        // Slow Python verification for accuracy
        const findings = runPythonValidate(text);
        await client.app.log({
          body: {
            service: "guardrails",
            level: "warn",
            message: "jargon detected",
            extra: { tool: input.tool, findings },
          },
        });
        output.output = `${text}\n\n[GUARDRAILS REJECTED: jargon detected (${findings.join(", ")}); rewrite in plain language]`;
      }
    },
  };
};
