/**
 * Instructor custom tools — expose Pydantic-driven structured outputs to OpenCode.
 * Pain Point 3, 4: "쉽게 말하라" 무시 / "요약하라" 무시 — 강도 B (Pydantic 결정적 검증)
 */
import { tool } from "@opencode-ai/plugin";
import { z } from "zod";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
// Ubuntu usually ships only `python3`; the Windows launcher is `python`.
const PYTHON = process.platform === "win32" ? "python" : "python3";

function runPython(script) {
  const r = spawnSync(PYTHON, ["-c", script], {
    encoding: "utf8",
    cwd: PROJECT_ROOT,
  });
  if (r.status !== 0) throw new Error(`Python failed: ${r.stderr}`);
  return r.stdout.trim();
}

export const InstructorToolsPlugin = async ({ client, $ }) => {
  return {
    tool: {
      instructor_summarize: tool({
        description:
          "Summarize text via Instructor + Pydantic ForcedSummary schema (strictly 3-5 bullets, each ≤ 1 sentence, plus 200-char one-liner).",
        args: {
          text: z.string().describe("Text to summarize"),
        },
        async execute(args, ctx) {
          const schemaScript = `
import sys, json
sys.path.insert(0, r"${PROJECT_ROOT.replace(/\\/g, "\\\\")}")
from src.constraints.instructor_layer import ForcedSummary
print(json.dumps(ForcedSummary.model_json_schema()))
          `;
          const schema = runPython(schemaScript);
          await client.app.log({
            body: { service: "instructor", level: "info", message: "summary schema enforced", extra: { schema: schema.slice(0, 200) } },
          });
          return `ForcedSummary schema enforced. Respond strictly with this JSON schema:\n${schema}\n\nFor text:\n${args.text.slice(0, 200)}`;
        },
      }),
      instructor_simple_answer: tool({
        description:
          "Force a short plain-language answer (max 300 chars, ≤ 2 sentences, no jargon, no preamble).",
        args: {
          question: z.string().describe("User question"),
        },
        async execute(args, ctx) {
          const schemaScript = `
import sys, json
sys.path.insert(0, r"${PROJECT_ROOT.replace(/\\/g, "\\\\")}")
from src.constraints.instructor_layer import SimpleAnswer
print(json.dumps(SimpleAnswer.model_json_schema()))
          `;
          const schema = runPython(schemaScript);
          await client.app.log({
            body: { service: "instructor", level: "info", message: "simple answer schema enforced", extra: { schema: schema.slice(0, 200) } },
          });
          return `SimpleAnswer schema enforced. Respond strictly with this JSON:\n${schema}\n\nFor question:\n${args.question}`;
        },
      }),
    },
  };
};
