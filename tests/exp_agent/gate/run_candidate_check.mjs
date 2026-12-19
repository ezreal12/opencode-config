// C14 helper: drives the gate candidate recorder and prints one JSON object.
// Exit 0 only when every assertion passes. The Python final checker
// (scripts/exp_agent/final/check_c14.py) wraps this runner.
//
// Contract under test:
//   - four signals are recorded automatically:
//       tool_error, verification_failure, user_correction, turn_end
//   - completion tool is blocked before /learned is true
//   - completion tool is allowed after exp_learn succeeds
//   - session.idle sends exactly one promptAsync (retry)
//   - a second idle stores exactly one incomplete stub
//   - further idle events do nothing (0 loops)
import {
  createGate,
  isCompletionTool,
  SIGNAL_NAMES,
} from "../../../.opencode/plugins/exp_agent/gate/gate.js";

const assertions = [];
function check(name, ok, detail) {
  assertions.push({ name, ok: ok === true, detail });
}

const promptCalls = [];
const stubCalls = [];
const storedCandidates = [];

const gate = createGate({
  promptAsync: async (sessionID, text) => {
    promptCalls.push({ sessionID, text });
  },
  storeStub: (record) => {
    stubCalls.push(record);
    return { ok: true };
  },
  storeCandidate: (record) => {
    storedCandidates.push(record);
    return { ok: true };
  },
});

const hooks = gate.hooks;
const before = hooks["tool.execute.before"];
const after = hooks["tool.execute.after"];
const chatMessage = hooks["chat.message"];
const idle = (sessionID) =>
  hooks.event({ event: { type: "session.idle", properties: { sessionID } } });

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

let learnAllowed = true;
try {
  await before({ tool: "exp_learn", sessionID: learnSession }, { args: { trigger: "x" } });
} catch {
  learnAllowed = false;
}
check("exp_learn_allowed", learnAllowed, "exp_learn was blocked");

await after({ tool: "exp_learn", sessionID: learnSession }, { title: "exp_learn" });

let allowedAfter = true;
try {
  await before({ tool: "vs_report", sessionID: learnSession }, { args: { kind: "done" } });
} catch {
  allowedAfter = false;
}
check("allowed_after", allowedAfter, "vs_report(done) was still blocked after exp_learn");
check("learned_state", gate.getState(learnSession).learned === true, gate.getState(learnSession));

// --- automatic candidate recording on four signals ------------------------
const signalSession = "sess-signals";
await after({ tool: "bash", sessionID: signalSession, error: "exit 1" }, {});
await after(
  { tool: "exp_verify", sessionID: signalSession, args: { pass: false } },
  { status: "failed" }
);
await chatMessage(
  { sessionID: signalSession },
  { parts: [{ type: "text", text: "Actually that's wrong - correction: use grep first." }] }
);
await idle("sess-idle");

const signalState = gate.getState(signalSession);
check("tool_error_recorded", signalState.signals.tool_error === 1, signalState.signals);
check(
  "verification_failure_recorded",
  signalState.signals.verification_failure === 1,
  signalState.signals
);
check(
  "user_correction_recorded",
  signalState.signals.user_correction === 1,
  signalState.signals
);

// --- idle retry then stub, no loop ---------------------------------------
await idle("sess-idle");
await idle("sess-idle");
await idle("sess-idle");

const idleState = gate.getState("sess-idle");
check("turn_end_recorded", idleState.signals.turn_end >= 1, idleState.signals);
check("retry_once", promptCalls.length === 1, promptCalls.length);
check("stub_once", stubCalls.length === 1, stubCalls.length);
check("retry_count_1", idleState.retrySent === 1, idleState.retrySent);
check("stub_count_1", idleState.stubStored === 1, idleState.stubStored);
check("loop_count_0", idleState.loops === 0, idleState.loops);

const totals = gate.totals();
const recordedSignals = SIGNAL_NAMES.filter((name) => (totals.signals[name] || 0) > 0);
check("signals_recorded_4", recordedSignals.length === 4, totals.signals);
check("totals_retry_1", totals.retry_sent === 1, totals);
check("totals_stub_1", totals.stub_stored === 1, totals);
check("totals_loops_0", totals.loops === 0, totals);

const storedSignalNames = new Set(storedCandidates.map((entry) => entry.signal));
check(
  "store_callback_all_signals",
  SIGNAL_NAMES.every((name) => storedSignalNames.has(name)),
  [...storedSignalNames]
);
check(
  "candidates_count_matches",
  totals.candidates === storedCandidates.length,
  { totals: totals.candidates, stored: storedCandidates.length }
);
check(
  "candidate_entries_are_candidates",
  storedCandidates.every((entry) => entry.status === "candidate"),
  storedCandidates.map((entry) => entry.status)
);

const failures = assertions.filter((entry) => !entry.ok);
const passed = assertions.length - failures.length;

console.log(
  JSON.stringify({
    pass: failures.length === 0,
    signals: totals.signals,
    signals_recorded: recordedSignals.length,
    signals_expected: 4,
    blocked_before: assertions.find((a) => a.name === "blocked_before").ok,
    allowed_after: assertions.find((a) => a.name === "allowed_after").ok,
    retry_count: idleState.retrySent,
    stub_count: idleState.stubStored,
    loop_count: idleState.loops,
    prompt_calls: promptCalls.length,
    stub_calls: stubCalls.length,
    candidates_recorded: totals.candidates,
    candidates_stored: storedCandidates.length,
    assertions_passed: passed,
    assertions_total: assertions.length,
    failures,
  })
);
process.exit(failures.length === 0 ? 0 : 1);
