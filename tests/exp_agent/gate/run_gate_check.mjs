// C10 helper: drives the completion gate state machine and prints one JSON
// object. Exit 0 only when every assertion passes. The Python checker
// (scripts/exp_agent/check_c10.py) wraps this runner.
//
// Contract under test:
//   - completion tool is blocked before /learned is true
//   - completion tool is allowed after exp_learn succeeds
//   - session.idle sends exactly one promptAsync (retry)
//   - a second idle stores exactly one incomplete stub
//   - further idle events do nothing (0 loops)
import { createGate, isCompletionTool } from "../../../.opencode/plugins/exp_agent/gate/gate.js";

const assertions = [];
function check(name, ok, detail) {
  assertions.push({ name, ok: ok === true, detail });
}

const promptCalls = [];
const stubCalls = [];

const gate = createGate({
  promptAsync: async (sessionID, text) => {
    promptCalls.push({ sessionID, text });
  },
  storeStub: (record) => {
    stubCalls.push(record);
    return { ok: true };
  },
});
const hooks = gate.hooks;
const before = hooks["tool.execute.before"];
const after = hooks["tool.execute.after"];
const idle = (sessionID) => hooks.event({ event: { type: "session.idle", properties: { sessionID } } });

// --- completion predicate sanity -----------------------------------------
check("completion_vs_report_done", isCompletionTool("vs_report", { kind: "done" }), "vs_report done");
check("completion_vs_view_report", isCompletionTool("vs_view", { mode: "report" }), "vs_view report");
check("non_completion_vs_report_progress", !isCompletionTool("vs_report", { kind: "progress" }), "vs_report progress");
check("non_completion_vs_view_status", !isCompletionTool("vs_view", { mode: "status" }), "vs_view status");

// --- blocked before learn, allowed after learn ----------------------------
const learnSession = "sess-learn";
let blockedBefore = false;
try {
  await before({ tool: "vs_report", sessionID: learnSession }, { args: { kind: "done" } });
} catch {
  blockedBefore = true;
}
check("blocked_before", blockedBefore, "vs_report(done) was not blocked before exp_learn");

// exp_learn itself must pass the gate.
let learnAllowed = true;
try {
  await before({ tool: "exp_learn", sessionID: learnSession }, { args: { trigger: "x" } });
} catch {
  learnAllowed = false;
}
check("exp_learn_allowed", learnAllowed, "exp_learn was blocked");

// Successful exp_learn flips /learned.
await after({ tool: "exp_learn", sessionID: learnSession }, { title: "exp_learn" });

let allowedAfter = true;
try {
  await before({ tool: "vs_report", sessionID: learnSession }, { args: { kind: "done" } });
} catch {
  allowedAfter = false;
}
check("allowed_after", allowedAfter, "vs_report(done) was still blocked after exp_learn");
check(
  "learned_state",
  gate.getState(learnSession).learned === true,
  gate.getState(learnSession)
);

// --- idle retry then stub, no loop ---------------------------------------
const idleSession = "sess-idle";
await idle(idleSession);
const afterFirstIdle = { prompts: promptCalls.length, stubs: stubCalls.length };
check("retry_once", afterFirstIdle.prompts === 1, afterFirstIdle);

await idle(idleSession);
const afterSecondIdle = { prompts: promptCalls.length, stubs: stubCalls.length };
check("stub_once", afterSecondIdle.prompts === 1 && afterSecondIdle.stubs === 1, afterSecondIdle);

await idle(idleSession);
await idle(idleSession);
const afterExtraIdle = { prompts: promptCalls.length, stubs: stubCalls.length };
check(
  "no_loop",
  afterExtraIdle.prompts === 1 && afterExtraIdle.stubs === 1,
  afterExtraIdle
);

const idleState = gate.getState(idleSession);
check("retry_count_1", idleState.retrySent === 1, idleState.retrySent);
check("stub_count_1", idleState.stubStored === 1, idleState.stubStored);
check("loop_count_0", idleState.loops === 0, idleState.loops);

const totals = gate.totals();
check("totals_retry_1", totals.retry_sent === 1, totals);
check("totals_stub_1", totals.stub_stored === 1, totals);
check("totals_loops_0", totals.loops === 0, totals);

const failures = assertions.filter((entry) => !entry.ok);
const passed = assertions.length - failures.length;
const blockedBeforeOk = assertions.find((a) => a.name === "blocked_before").ok;
const allowedAfterOk = assertions.find((a) => a.name === "allowed_after").ok;

console.log(
  JSON.stringify({
    pass: failures.length === 0,
    blocked_before: blockedBeforeOk,
    allowed_after: allowedAfterOk,
    retry_count: idleState.retrySent,
    stub_count: idleState.stubStored,
    loop_count: idleState.loops,
    prompt_calls: promptCalls.length,
    stub_calls: stubCalls.length,
    assertions_passed: passed,
    assertions_total: assertions.length,
    failures,
  })
);
process.exit(failures.length === 0 ? 0 : 1);
