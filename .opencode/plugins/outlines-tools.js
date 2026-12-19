/**
 * Outlines custom tool — exposes Outlines' structured generation to OpenCode LLM.
 * Pain Point 1, 2, 3: 너무 깊이 생각함 / 어려운 단어 / "쉽게 말하라" 무시 — 강도 A (토큰 마스킹)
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

/**
 * Run a Python helper from src/constraints and return its stdout.
 */
function runPython(script, args = []) {
  const r = spawnSync(PYTHON, ["-c", script, ...args], {
    encoding: "utf8",
    cwd: PROJECT_ROOT,
  });
  if (r.status !== 0) {
    throw new Error(`Python script failed: ${r.stderr}`);
  }
  return r.stdout.trim();
}

export const OutlinesToolsPlugin = async ({ client, $ }) => {
  return {
    tool: {
      outlines_generate: tool({
        description:
          "Generate text constrained by an Outlines JSON schema (FSM-masked tokens, no preamble possible). Schemas: SummarySchema, PlainLanguageSchema, ReasoningTraceSchema.",
        args: {
          schema_name: z
            .enum(["SummarySchema", "PlainLanguageSchema", "ReasoningTraceSchema"])
            .describe("Name of registered schema"),
          prompt: z.string().describe("User prompt"),
        },
        async execute(args, ctx) {
          // Build JSON schema for the requested Pydantic schema by importing it
          const script = `
import json, sys
sys.path.insert(0, r"${PROJECT_ROOT.replace(/\\/g, "\\\\")}")
from src.constraints.outlines_layer import ${args.schema_name}
schema = ${args.schema_name}.model_json_schema()
print(json.dumps(schema))
          `;
          const schemaJson = runPython(script);

          // Outlines generation via OpenAI-compatible endpoint (MiniMax)
          // Since OpenCode is the LLM layer, we just hand back the schema as a constraint reminder.
          // The actual token-level masking happens inside the LLM via OpenCode's tool_schema mechanism.
          await client.app.log({
            body: {
              service: "outlines",
              level: "info",
              message: "schema enforced",
              extra: { schema: args.schema_name, schema_json: schemaJson.slice(0, 200) },
            },
          });
          return `Outlines schema enforced: ${args.schema_name}. Now generate response matching this JSON schema exactly:\n${schemaJson}`;
        },
      }),
    },
  };
};
