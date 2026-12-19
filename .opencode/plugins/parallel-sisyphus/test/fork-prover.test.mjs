import { test } from "node:test";
import assert from "node:assert/strict";
import { createForkProver } from "../fork-prover.mjs";

// Shapes follow the G22 recording: a completed ps_start tool part holds the token in its output (first line).
const TOKEN = "RT-0123456789abcdef";
const part = (over = {}) => ({ callID: "call_1", messageID: "m1", output: `RUN-TOKEN=${TOKEN}\nrun=7f3a`, ...over });

function prover(parts, { fail } = {}) {
  const calls = [];
  const runtime = {
    async completedToolParts(sid, tool) {
      calls.push([sid, tool]);
      if (fail) throw new Error("server down");
      return parts;
    },
  };
  return { forkProver: createForkProver({ runtime }), calls };
}

test("a completed ps_start part with the same callID and the token proves the history", async () => {
  const { forkProver, calls } = prover([part()]);
  assert.equal(await forkProver("ses_fork", { callID: "call_1", token: TOKEN }), true);
  assert.deepEqual(calls, [["ses_fork", "ps_start"]]);
});

test("a different callID, a missing token, or an output without the token does not prove", async () => {
  assert.equal(await prover([part({ callID: "call_2" })]).forkProver("s", { callID: "call_1", token: TOKEN }), false);
  assert.equal(await prover([part({ output: "RUN-TOKEN=other" })]).forkProver("s", { callID: "call_1", token: TOKEN }), false);
  assert.equal(await prover([part()]).forkProver("s", { callID: "call_1" }), false);
  assert.equal(await prover([part()]).forkProver("s", { token: TOKEN }), false);
  assert.equal(await prover([]).forkProver("s", { callID: "call_1", token: TOKEN }), false);
});

test("without an expectation it lists the completed ps_start parts", async () => {
  const { forkProver } = prover([part(), part({ callID: "call_9" })]);
  assert.deepEqual((await forkProver("s")).map((p) => p.callID), ["call_1", "call_9"]);
});

test("an unreadable history never proves anything and never throws", async () => {
  const { forkProver } = prover([part()], { fail: true });
  assert.equal(await forkProver("s", { callID: "call_1", token: TOKEN }), false);
  assert.deepEqual(await forkProver("s"), []);
});
