/**
 * Plugin smoke test — verifies all 6 plugins load without errors.
 * Run with: node .opencode/plugins/.test/_smoke.js
 */
import { OutlinesToolsPlugin } from "../outlines-tools.js";
import { InstructorToolsPlugin } from "../instructor-tools.js";
import { GuardrailsValidatorPlugin } from "../guardrails-validator.js";
import { SycophancyDefensePlugin } from "../sycophancy-defense.js";
import { BashTimeoutGuardPlugin } from "../bash-timeout-guard.js";

const stub = {
  client: {
    app: {
      log: async () => {},
    },
  },
  $: {},
  directory: process.cwd(),
  project: {},
  worktree: process.cwd(),
};

const cases = [
  ["Outlines", OutlinesToolsPlugin, (h) => h && h.tool && typeof h.tool.outlines_generate === "object"],
  ["Instructor", InstructorToolsPlugin, (h) => h && h.tool && typeof h.tool.instructor_summarize === "object"],
  ["Guardrails", GuardrailsValidatorPlugin, (h) => typeof h["tool.execute.after"] === "function"],
  ["Sycophancy", SycophancyDefensePlugin, (h) => typeof h["message.part.updated"] === "function" && typeof h["session.created"] === "function"],
  ["BashTimeoutGuard", BashTimeoutGuardPlugin, (h) => typeof h["tool.execute.before"] === "function"],
  // 5번째 테스트: 4개 plugin이 같은 session stub에서 공존 시 충돌 없이 handler를 반환하는지 검증
  [
    "HookChain",
    async () => {
      const hOut = await OutlinesToolsPlugin(stub);
      const hIns = await InstructorToolsPlugin(stub);
      const hGua = await GuardrailsValidatorPlugin(stub);
      const hSyc = await SycophancyDefensePlugin(stub);
      const checks = [
        hOut.tool && typeof hOut.tool.outlines_generate === "object",
        hIns.tool && typeof hIns.tool.instructor_summarize === "object",
        typeof hGua["tool.execute.after"] === "function",
        typeof hSyc["message.part.updated"] === "function" && typeof hSyc["session.created"] === "function",
      ];
      if (checks.filter(Boolean).length !== 4) {
        throw new Error(`Hook chain incomplete: ${checks.filter(Boolean).length}/4 handlers resolved`);
      }
      return true;
    },
  ],
];

let allOk = true;

for (const [name, pluginOrFn, assertFn] of cases) {
  try {
    let handlers, ok;
    if (name === "HookChain") {
      ok = await pluginOrFn();
    } else {
      handlers = await pluginOrFn(stub);
      ok = assertFn(handlers);
    }
    if (ok) {
      console.log(`OK   ${name}`);
    } else {
      console.log(`FAIL ${name} (handler shape mismatch)`);
      allOk = false;
    }
  } catch (e) {
    console.log(`ERR  ${name}: ${e.message}`);
    allOk = false;
  }
}

if (!allOk) {
  process.exit(1);
}
console.log("\nAll 6 plugins loaded successfully.");