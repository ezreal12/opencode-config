// E2E test for OpenCode plugins — verifies hooks fire correctly.
// Run with: node .opencode/plugins/.test/_e2e.js
// Total: 7 tests (sycophancy x2, guardrails x1, outlines x1, instructor x1, integration x1, bash-timeout-guard x1)

import { SycophancyDefensePlugin } from "../sycophancy-defense.js";
import { GuardrailsValidatorPlugin } from "../guardrails-validator.js";
import { OutlinesToolsPlugin } from "../outlines-tools.js";
import { InstructorToolsPlugin } from "../instructor-tools.js";
import { BashTimeoutGuardPlugin } from "../bash-timeout-guard.js";

import path from "node:path";
import { fileURLToPath } from "node:url";

let testResults = [];

async function runTest(name, fn) {
  try {
    await fn();
    testResults.push({ name, status: "PASS" });
    console.log(`PASS  ${name}`);
  } catch (e) {
    testResults.push({ name, status: "FAIL", error: e.message });
    console.log(`FAIL  ${name}: ${e.message}`);
  }
}

// Test 1: Sycophancy transform emitted to logs
await runTest("sycophancy: '이거 맞죠?' emits transform log", async () => {
  const logs = [];
  const stub = {
    client: { app: { log: async (entry) => { logs.push(entry); } } },
    directory: process.cwd(),
    project: {},
    worktree: process.cwd(),
  };
  const handlers = await SycophancyDefensePlugin(stub);
  const part = { type: "text", role: "user", text: "이거 맞죠?" };
  await handlers["message.part.updated"]({ part }, {});
  const transformLog = logs.find((l) => l.body?.message === "transform applied");
  if (!transformLog) throw new Error("No transform log emitted");
  if (!transformLog.body.extra?.from.includes("맞죠")) throw new Error("Transform log missing input text");
});

// Test 2: Sycophancy circuit breaker
// 응답을 "맞습니다" 단일 단어로 단순화 — 패턴 매칭 변동성 제거
await runTest("sycophancy: 3 '맞습니다' responses triggers circuit breaker", async () => {
  const logs = [];
  const stub = {
    client: { app: { log: async (entry) => { logs.push(entry); } } },
    directory: process.cwd(),
    project: {},
    worktree: process.cwd(),
  };
  const handlers = await SycophancyDefensePlugin(stub);
  await handlers["session.created"]({}, {});
  // 각 응답은 단일 동의 표현("맞습니다") — 다른 동의 단어가 streak에 추가로 잡힐 위험 없음
  for (let i = 0; i < 3; i++) {
    const part = { type: "text", role: "assistant", text: "맞습니다" };
    await handlers["message.part.updated"]({ part }, {});
  }
  const cbLog = logs.find((l) => l.body?.message === "circuit breaker triggered");
  if (!cbLog) throw new Error("Circuit breaker did not trigger after 3 agreements");
});

// Test 3: Guardrails rejects jargon in tool output
await runTest("guardrails: jargon in tool output gets rejection marker", async () => {
  const logs = [];
  const stub = {
    client: { app: { log: async (entry) => { logs.push(entry); } } },
  };
  const handlers = await GuardrailsValidatorPlugin(stub);
  const input = { tool: "bash" };
  const output = { output: "We need to leverage cutting-edge technology to navigate the complexities." };
  await handlers["tool.execute.after"](input, output);
  if (!String(output.output).includes("[GUARDRAILS REJECTED")) {
    throw new Error("No rejection marker appended");
  }
  if (!logs.some((l) => l.body?.message === "jargon detected")) {
    throw new Error("No jargon log emitted");
  }
});

// Test 4: Outlines custom tool registered
await runTest("outlines: outlines_generate tool registered", async () => {
  const stub = { client: { app: { log: async () => {} } }, $: {} };
  const handlers = await OutlinesToolsPlugin(stub);
  if (!handlers.tool?.outlines_generate) throw new Error("outlines_generate tool not registered");
});

// Test 5: Instructor custom tools registered
await runTest("instructor: instructor_summarize + instructor_simple_answer tools registered", async () => {
  const stub = { client: { app: { log: async () => {} } }, $: {} };
  const handlers = await InstructorToolsPlugin(stub);
  if (!handlers.tool?.instructor_summarize) throw new Error("instructor_summarize not registered");
  if (!handlers.tool?.instructor_simple_answer) throw new Error("instructor_simple_answer not registered");
});

// Test 6: Outlines + Guardrails integration — outlines_generate 결과가 guardrails validator를 통과하는지 검증
await runTest("integration: outlines_generate output flows through guardrails validator", async () => {
  const logs = [];
  const stub = {
    client: { app: { log: async (entry) => { logs.push(entry); } } },
    directory: process.cwd(),
    project: {},
    worktree: process.cwd(),
    $: {},
  };
  const outlinesHandlers = await OutlinesToolsPlugin(stub);
  const guardrailsHandlers = await GuardrailsValidatorPlugin(stub);

  // 1) Outlines tool이 등록되어 있는지 확인
  const outlinesTool = outlinesHandlers.tool?.outlines_generate;
  if (!outlinesTool) throw new Error("outlines_generate not registered");

  // 2) 같은 stub에서 guardrails validator도 등록되어 hook chain이 완성되는지 확인
  if (typeof guardrailsHandlers["tool.execute.after"] !== "function") {
    throw new Error("guardrails validator not registered alongside outlines");
  }

  // 3) Outlines 결과가 guardrails를 통과 — jargon 포함 시 자동 거부되어야 함
  const simulatedJargonOutput = { output: "leverage cutting-edge technology" };
  await guardrailsHandlers["tool.execute.after"]({ tool: "outlines_generate" }, simulatedJargonOutput);
  if (!String(simulatedJargonOutput.output).includes("[GUARDRAILS REJECTED")) {
    throw new Error("Guardrails did not reject jargon from outlines_generate output");
  }
});

// Test 7: bash-timeout-guard — timeout 없는 bash 호출은 실행 전 차단, timeout 이 있으면 통과
await runTest("bash-timeout-guard: blocks a bash call without timeout, allows one with it", async () => {
  const logs = [];
  const stub = {
    client: { app: { log: async (entry) => { logs.push(entry); } } },
    directory: process.cwd(),
    project: {},
    worktree: process.cwd(),
  };
  const handlers = await BashTimeoutGuardPlugin(stub);
  const before = (tool, args) =>
    handlers["tool.execute.before"]({ tool, sessionID: "ses_e2e", callID: "call_e2e" }, { args });

  let blocked = false;
  try {
    await before("bash", { command: "npm run dev" });
  } catch (e) {
    blocked = true;
    const msg = String(e.message);
    if (!msg.includes("BASH TIMEOUT REQUIRED")) throw new Error(`unexpected block message: ${msg}`);
    if (!msg.includes("다시 실행하세요")) throw new Error("block message missing the retry instruction");
    if (!msg.includes("늘려 다시 시도하세요")) throw new Error("block message missing the increase-timeout instruction");
  }
  if (!blocked) throw new Error("bash call without timeout was not blocked");

  // timeout 이 있으면 통과, bash 가 아닌 tool 은 손대지 않는다
  await before("bash", { command: "npm test", timeout: 30000 });
  await before("read", { filePath: "x" });

  if (!logs.some((l) => l.body?.message === "bash call blocked: no explicit timeout")) {
    throw new Error("block was not logged");
  }
});

console.log("\n" + "=".repeat(50));
const passed = testResults.filter((r) => r.status === "PASS").length;
const failed = testResults.filter((r) => r.status === "FAIL").length;
console.log(`E2E Tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);