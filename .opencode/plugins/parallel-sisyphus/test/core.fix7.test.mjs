// Fix pass 7 (round-7 verifier findings): regression tests.
//   F7-1  rm flag variants (-fr, -r -f, -Rf, --recursive --force ...) are caught by a forbid pattern `rm -rf*`
//   F7-2  a verification command that was ABORTED (exit unknown + "User aborted the command") is not a run
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf, peek } from "./fake-runtime.mjs";
import { normalizedCommands } from "../cmdnorm.mjs";
import { classifyCommand } from "../core.mjs";
import { renderReport } from "../render.mjs";

const signalsOf = (events, name) => events.filter((e) => e.signal === name);
const journalKind = (h, kind) => h.journal.all().filter((e) => e.kind === kind);
const done = (h, runId, taskId, text = "ok") => h.core.report(sidOf(h, runId, taskId), { kind: "done", text });

// ------------------------------------------------------------------------------------------------ F7-1

const RM_VARIANTS = [
  "rm -rf x", "rm -fr x", "rm -r -f x", "rm -f -r x", "rm -Rf x", "rm -fR x", "rm --recursive --force x", "rm --force --recursive x",
  "rm -r --force x", "rm --recursive -f x", "rm   -rf x", "/bin/rm -rf x", "rm.exe -rf x", "RM.EXE -fr x", "rm -rfv x", "rm -vrf x", "rm -rf -- x",
  "cd y && rm -fr x", "sudo rm -r -f x", 'bash -c "rm -Rf x"', "rm -i -r -f x", "rm -rf --no-preserve-root /",
];
const RM_HARMLESS = ["rm -r x", "rm -f x", "rm file.txt", "rm -R x", "rm --recursive x", "rm --force x", "rm -i x", "rm -rv x", "rm -- -rf", "echo rm -rf", "grep -rf pattern x"];

test("F7-1 cmdnorm: every recursive+force combination of rm also yields the canonical `rm -rf <operands>`", () => {
  for (const command of RM_VARIANTS) {
    const forms = normalizedCommands(command);
    assert.ok(forms.some((f) => f.startsWith("rm -rf ") || f === "rm -rf"), `${command} -> ${JSON.stringify(forms)}`);
  }
  assert.ok(normalizedCommands("rm -fr build dist").includes("rm -rf build dist"));
  assert.ok(normalizedCommands("rm --recursive --force build").includes("rm -rf build"));
});

test("F7-1 cmdnorm: rm with only one of recursive/force (or none) gets no canonical rm -rf form", () => {
  for (const command of RM_HARMLESS) {
    const forms = normalizedCommands(command);
    assert.ok(!forms.some((f) => f.startsWith("rm -rf")), `${command} -> ${JSON.stringify(forms)}`);
  }
});

test("F7-1 guard: forbid_commands [rm -rf] stops every flag variant for every Task; a harmless rm runs (bash is open)", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["rm -rf"] } });
  const w = sidOf(h, run, "w");
  const r = sidOf(h, run, "r");
  for (const command of RM_VARIANTS) {
    const write = h.core.guard(w, "bash", { command });
    const read = h.core.guard(r, "bash", { command });
    assert.equal(write.allow, false, `write: ${command}`);
    assert.equal(read.allow, false, `read: ${command}`);
    // F7-1's point is the forbid rule itself, not the uniform allowlist that also refuses rm.
    assert.match(write.reason, /forbidden/, `write: ${command} must match the rm -rf forbid rule`);
    assert.match(read.reason, /forbidden/, `read: ${command} must match the rm -rf forbid rule`);
  }
  // Bash is open: a harmless `rm` runs; only the `rm -rf` forbid rule refuses.
  for (const command of ["rm -r x", "rm -f x", "rm file.txt", "rm -R x", "rm --force x"]) {
    assert.equal(h.core.guard(w, "bash", { command }).allow, true, command);
  }
});

test("F7-1 inheritance: a sub-run cannot loosen the rm -rf ban, the flag variants stay denied", async () => {
  const h = createHarness();
  const { P } = await import("./fake-runtime.mjs");
  const run1 = await startRun(h, [T("o", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")], { constraints: { forbid_commands: ["rm -rf"] } });
  const o = sidOf(h, run1, "o");
  const planned = await h.core.plan(o, P([T("w", { profile: "write", write_scope: ["src/**"] }), T("x")], { constraints: { forbid_commands: [] } }));
  assert.equal(planned.ok, true);
  const started = await h.core.start(o, planned.planId);
  const w = sidOf(h, started.runId, "w");
  for (const command of ["rm -fr x", "rm -r -f x", "rm --recursive --force x"]) assert.equal(h.core.guard(w, "bash", { command }).allow, false, command);
});

test("F7-1 post-scan: an executed rm -fr that the guard did not see is journaled as a not-blocked scope_violation", async () => {
  const h = createHarness();
  const run = await startRun(h, [T("w", { profile: "write", write_scope: ["src/**"] }), T("r")], { constraints: { forbid_commands: ["rm -rf"] } });
  const w = sidOf(h, run, "w");
  h.core.noteToolDone(w, { tool: "bash", command: "rm -r x", exit: 0 });
  assert.equal(journalKind(h, "signal").filter((e) => e.signal === "scope_violation").length, 0);
  h.core.noteToolDone(w, { tool: "bash", command: "rm -R -f x", exit: 0 });
  const [violation] = journalKind(h, "signal").filter((e) => e.signal === "scope_violation");
  assert.ok(violation);
  assert.equal(violation.blocked, false);
  assert.match(violation.note, /executed/);
});

// ------------------------------------------------------------------------------------------------ F7-2

// The real shape (e2e-out/7/M3 db/part.jsonl): state completed, metadata.exit null, output carries the shell_metadata block.
const ABORTED_OUTPUT = "(no output)\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>";
const SLOW = "node scripts/verify_slow.mjs archive/2026-08";

async function verifierSetup(commands) {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { verify: { commands, done_when: "clean" } });
  await done(h, runId, "a");
  await done(h, runId, "b");
  return { h, runId, verifier: sidOf(h, runId, "verify") };
}

test("F7-2 classifyCommand: unknown exit + aborted marker is `aborted`; exit 0 is still `ran`; a long output with the marker at its end is aborted", () => {
  assert.equal(classifyCommand(undefined, ABORTED_OUTPUT).status, "aborted");
  assert.equal(classifyCommand(null, ABORTED_OUTPUT).status, "aborted");
  assert.equal(classifyCommand(0, ABORTED_OUTPUT).status, "ran", "exit 0 is always a run");
  assert.equal(classifyCommand(undefined, "plain output").status, "ran", "unknown exit without a marker stays a run (older hooks)");
  assert.equal(classifyCommand(undefined, `${"x".repeat(5000)}\n<shell_metadata>\nUser aborted the command\n</shell_metadata>`).status, "aborted");
  assert.equal(classifyCommand(undefined, "the log says: User aborted the command in a test").status, "ran", "the words outside a shell_metadata block are the command's own output");
});

test("F7-2: an aborted verify command is not a run: the first done is refused with verify_commands_missing and says it was aborted", async () => {
  const { h, runId, verifier } = await verifierSetup([SLOW]);
  h.core.noteToolDone(verifier, { tool: "bash", command: SLOW, output: ABORTED_OUTPUT });
  const refused = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "verify_commands_missing");
  assert.deepEqual(refused.missing, [SLOW]);
  assert.deepEqual(refused.aborted, [SLOW]);
  assert.equal(refused.reasons[0].why, "aborted");
  // the second done is accepted as before, but the verdict can never be `passed`
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
  const result = signalsOf((await peek(h)).events, "verify_result")[0];
  assert.match(result.note, /^unverified: /);
  assert.match(result.note, /aborted/i);
  assert.notEqual(h.core.snapshot(runId).verified, true);
  assert.equal(h.core.snapshot(runId).verified, "unverified");
  const journaled = h.journal.all().find((e) => e.kind === "signal" && e.signal === "verify_result");
  assert.deepEqual(journaled.ran, []);
  assert.deepEqual(journaled.missing, [SLOW]);
  assert.deepEqual(journaled.aborted, [SLOW]);
  const toolDone = journalKind(h, "attempt.tool_done").find((e) => e.command === SLOW);
  assert.equal(toolDone.aborted, true);
});

test("F7-2: later result wins - an aborted run followed by a rerun that exits 0 counts as run; a run followed by an abort does not", async () => {
  const a = await verifierSetup([SLOW]);
  a.h.core.noteToolDone(a.verifier, { tool: "bash", command: SLOW, output: ABORTED_OUTPUT });
  a.h.core.noteToolDone(a.verifier, { tool: "bash", command: SLOW, exit: 0, output: "ok" });
  assert.equal((await a.h.core.report(a.verifier, { kind: "done", text: "ok" })).ok, true);
  assert.equal(a.h.core.snapshot(a.runId).verified, true);

  const b = await verifierSetup([SLOW]);
  b.h.core.noteToolDone(b.verifier, { tool: "bash", command: SLOW, exit: 0, output: "ok" });
  b.h.core.noteToolDone(b.verifier, { tool: "bash", command: SLOW, output: ABORTED_OUTPUT });
  const refused = await b.h.core.report(b.verifier, { kind: "done", text: "ok" });
  assert.equal(refused.error, "verify_commands_missing");
  assert.deepEqual(refused.aborted, [SLOW]);
});

test("F7-2: an aborted command next to a good one - only the aborted one is missing", async () => {
  const { h, verifier } = await verifierSetup(["npm test", SLOW]);
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test", exit: 0 });
  h.core.noteToolDone(verifier, { tool: "bash", command: SLOW, output: ABORTED_OUTPUT });
  const refused = await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.deepEqual(refused.missing, [SLOW]);
});

test("F7-2 render: an aborted command is listed as aborted, never as passed", () => {
  const NOW = Date.UTC(2026, 10, 6, 3, 4, 0);
  const opts = { now: NOW, tz: "Asia/Seoul" };
  const run = { id: "7f3a", state: "done_unverified", verified: "unverified", tasks: [], plan: { objective: "x", verify: { commands: [SLOW], done_when: "ok" } }, cost: 0 };
  const ev = { seq: 9, t: NOW, signal: "verify_result", task: "v", run: "7f3a", note: "unverified: not run", ran: [], missing: [SLOW], aborted: [SLOW], reasons: [{ command: SLOW, why: "aborted" }] };
  const line = (text) => text.split("\n").find((l) => l.includes(SLOW) && l.startsWith("- ")) ?? "";
  const withReasons = line(renderReport(run, [ev], opts));
  assert.match(withReasons, /중단/);
  assert.ok(!withReasons.includes("통과"), withReasons);
  assert.match(line(renderReport(run, [{ ...ev, reasons: undefined, missing: undefined }], opts)), /중단/, "the aborted list alone is enough");
  assert.match(line(renderReport({ ...run, state: "done", verified: true }, [{ ...ev, note: "passed" }], opts)), /중단/, "shown even if the run were marked verified");
});
