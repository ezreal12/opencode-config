// Fix pass 5, worker W7 (core fixer C): child footers and verify_result reasons, at the public core interface.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf } from "./fake-runtime.mjs";

const done = (h, runId, taskId, text = "ok") => h.core.report(sidOf(h, runId, taskId), { kind: "done", text });
const verifyResult = (h) => h.journal.all().find((e) => e.kind === "signal" && e.signal === "verify_result");

async function prompts(profileTask) {
  const h = createHarness();
  const run = await startRun(h, [T("w"), T("v", profileTask)]);
  return {
    worker: h.fake.promptsTo(sidOf(h, run, "w"))[0].text,
    verifier: h.fake.promptsTo(sidOf(h, run, "v"))[0].text,
  };
}
const footerOf = (text, tag) => text.split("\n").filter((l) => l.startsWith(tag)).join("\n");

test("F5-W7-1: every child gets the stop rule (60 s, then ps_report failed|done) and keeps the reply_to rule in the [protocol] line", async () => {
  const { worker, verifier } = await prompts({ profile: "verify", agent: "verifier" });
  for (const text of [worker, verifier]) {
    const protocol = footerOf(text, "[protocol]");
    assert.match(protocol, /stop/);
    assert.match(protocol, /60초 안에/);
    assert.match(protocol, /ps_report\(failed\|done\)/);
    assert.match(protocol, /reply_to=N/);
    assert.match(protocol, /\[부모 질문 #N\]/);
    assert.ok(protocol.length < 700, `short footer (${protocol.length})`);
  }
});

test("F5-W7-1: the verify footer: run each declared command exactly, failure or a command that cannot start is kind=failed, never rewrite the string; no 'retry done' advice", async () => {
  const { worker, verifier } = await prompts({ profile: "verify", agent: "verifier" });
  assert.equal(footerOf(worker, "[verify]"), "");
  const verify = footerOf(verifier, "[verify]");
  assert.match(verify, /그대로|한 글자/, "exactly as written");
  assert.match(verify, /kind=failed/);
  assert.match(verify, /시작/, "a command that cannot start");
  assert.match(verify, /종료 코드|exit code/);
  assert.match(verify, /고쳐 쓰지|rewrite/, "never rewrite the string");
  assert.match(verify, /FAIL/);
  assert.doesNotMatch(verify, /다시 보고한다/, "no 'report again' retry advice");
  assert.ok(verify.length < 800, `short footer (${verify.length})`);
});

test("F5-W7-2: verify_result carries reasons [{command, why, exit?, marker?}] next to failed_exit / not_started, so the report can print the exit code", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { verify: { commands: ["npm test", "pwsh -c bad", "git status --short", "never run"], done_when: "clean" } });
  await done(h, runId, "a");
  await done(h, runId, "b");
  const verifier = sidOf(h, runId, "verify");
  h.core.noteToolDone(verifier, { tool: "bash", command: "npm test", exit: 2, output: "1 failing" });
  h.core.noteToolDone(verifier, { tool: "bash", command: "pwsh -c bad", exit: 1, output: "ParserError: x" });
  h.core.noteToolDone(verifier, { tool: "bash", command: "git status --short", exit: 0, output: "" });
  await h.core.report(verifier, { kind: "done", text: "ok" });
  assert.equal((await h.core.report(verifier, { kind: "done", text: "ok" })).ok, true);
  const r = verifyResult(h);
  assert.deepEqual(r.failed_exit, ["npm test"], "kept for compatibility: command strings");
  assert.deepEqual(r.not_started, ["pwsh -c bad"]);
  assert.deepEqual(r.reasons, [
    { command: "npm test", why: "failed_exit", exit: 2 },
    { command: "pwsh -c bad", why: "not_started", exit: 1, marker: "ParserError" },
    { command: "never run", why: "never_run" },
  ]);
});

test("F5-W7-2: a verify_result without a missing command has an empty reasons list (or none), never a stale one", async () => {
  const h = createHarness();
  const runId = await startRun(h, [T("a"), T("b")], { verify: { commands: ["git status --short"], done_when: "clean" } });
  await done(h, runId, "a");
  await done(h, runId, "b");
  const verifier = sidOf(h, runId, "verify");
  h.core.noteToolDone(verifier, { tool: "bash", command: "git status --short", exit: 0, output: "" });
  await h.core.report(verifier, { kind: "done", text: "ok" });
  const r = verifyResult(h);
  assert.equal(r.note, "passed");
  assert.deepEqual(r.reasons ?? [], []);
});
