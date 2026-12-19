// Unit test for the pure decision helper behind verifier-progress-guard.js.
// Run: node tests/verifier-progress/guard.test.mjs   (expect 6/6, exit 0)

import { shouldBlockDispatch } from "../../.opencode/plugins/verifier-progress-guard-core.mjs";

const results = [];

function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, pass: true, detail: detail === undefined ? "ok" : String(detail) });
  } catch (err) {
    results.push({ name, pass: false, detail: err && err.message ? err.message : String(err) });
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
  }
}

check("1. vs_start without todo blocks", () => {
  const r = shouldBlockDispatch({ tool: "vs_start", hasTodo: false });
  assertEqual(r.block, true, "block");
  return "block=true";
});

check("2. verifier_loop_begin_dispatch without todo blocks", () => {
  const r = shouldBlockDispatch({ tool: "verifier_loop_begin_dispatch", hasTodo: false });
  assertEqual(r.block, true, "block");
  return "block=true";
});

check("3. vs_start with todo allows", () => {
  const r = shouldBlockDispatch({ tool: "vs_start", hasTodo: true });
  assertEqual(r.block, false, "block");
  return "block=false";
});

check("4. verifier_loop_begin_dispatch with todo allows", () => {
  const r = shouldBlockDispatch({ tool: "verifier_loop_begin_dispatch", hasTodo: true });
  assertEqual(r.block, false, "block");
  return "block=false";
});

check("5. unrelated tool allows", () => {
  const r = shouldBlockDispatch({ tool: "todowrite", hasTodo: false });
  assertEqual(r.block, false, "block");
  return "block=false";
});

check("6. blocked code is todo_required_before_dispatch", () => {
  const r = shouldBlockDispatch({ tool: "verifier_loop_begin_dispatch", hasTodo: false });
  assertEqual(r.code, "todo_required_before_dispatch", "code");
  return "code=" + r.code;
});

for (const r of results) {
  console.log((r.pass ? "PASS " : "FAIL ") + r.name + ": " + r.detail);
}

const passed = results.filter((r) => r.pass).length;
console.log("");
console.log(passed + "/" + results.length + " passed");
process.exitCode = passed === results.length ? 0 : 1;
