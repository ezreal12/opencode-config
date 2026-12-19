// C07 identity check runner.
//
// Reads the 5-path fixture matrix, drives the real identity module, and prints
// one JSON object. Exit 0 only when every assertion passes:
//   - 5 paths x 4 hooks = 20 cells, all 20 judged
//   - our agent resolved from output.message.agent and injected exactly once
//   - non-our agent injected 0 times
//   - every path's agent is detectable (5/5)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  OUR_AGENT,
  HOOK_POINTS,
  isOurAgent,
  agentFromHook,
  shouldInject,
  evaluateMatrix,
} from "../../../.opencode/plugins/exp_agent/identity/identity.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(fs.readFileSync(path.join(here, "fixtures.json"), "utf8"));

const byName = Object.fromEntries(fixtures.map((entry) => [entry.name, entry]));
const ourEnv = byName.our_agent.env;
const tuiEnv = byName.tui.env;

const assertions = [];
function check(name, ok, detail) {
  assertions.push({ name, ok: ok === true, detail });
}

// Exact-match contract.
check("our_agent_exact", isOurAgent(OUR_AGENT) === true, OUR_AGENT);
check("other_agent_false", isOurAgent("build") === false, "build");
check("null_false", isOurAgent(null) === false, null);
check("array_contains_ours", isOurAgent(["title", OUR_AGENT]) === true, "array");
check("prefix_is_not_ours", isOurAgent(`${OUR_AGENT}-copy`) === false, "suffix");

// output.message.agent is the primary signal.
check(
  "output_message_agent_ours",
  agentFromHook("chat.message.output.message.agent", ourEnv) === OUR_AGENT,
  agentFromHook("chat.message.output.message.agent", ourEnv)
);
check(
  "output_message_agent_build",
  agentFromHook("chat.message.output.message.agent", tuiEnv) === "build",
  agentFromHook("chat.message.output.message.agent", tuiEnv)
);
check("inject_ours", shouldInject(ourEnv) === true, "our_agent");
check("inject_non_ours", shouldInject(tuiEnv) === false, "tui");

const matrix = evaluateMatrix(fixtures);
const nonOur = fixtures.filter((entry) => entry.expect_ours !== true);

check("cells_total_20", matrix.cells_total === 20, matrix.cells_total);
check("cells_judged_20", matrix.cells_judged === 20, matrix.cells_judged);
check("detected_paths_5", matrix.detected_paths === 5, matrix.detected_paths);
check("non_our_injected_0", matrix.non_our_injected === 0, matrix.non_our_injected);
check("our_agent_injected_1", matrix.our_agent_injected === 1, matrix.our_agent_injected);

for (const entry of nonOur) {
  const path = matrix.per_path[entry.name];
  check(`path_not_injected:${entry.name}`, path.inject === false, path.inject);
}
check("no_hook_dropped", HOOK_POINTS.length === 4 && Object.keys(matrix.per_path).length === 5, {
  hooks: HOOK_POINTS.length,
  paths: Object.keys(matrix.per_path).length,
});

const failed = assertions.filter((entry) => !entry.ok);
const payload = {
  checker: "c07-identity",
  our_agent: OUR_AGENT,
  paths: matrix.paths,
  hooks: matrix.hooks,
  cells_total: matrix.cells_total,
  cells_judged: matrix.cells_judged,
  detected_paths: matrix.detected_paths,
  our_agent_injected: matrix.our_agent_injected,
  non_our_injected: matrix.non_our_injected,
  assertions_total: assertions.length,
  assertions_passed: assertions.length - failed.length,
  failures: failed,
  pass: failed.length === 0,
  matrix: matrix.per_path,
};

process.stdout.write(JSON.stringify(payload) + "\n");
process.exit(failed.length === 0 ? 0 : 1);
