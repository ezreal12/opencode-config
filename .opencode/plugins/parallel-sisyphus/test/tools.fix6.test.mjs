// Fix pass 6 (round 6): tool texts. P1 (in-flight control), P2 (artifact wording).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { tool } from "@opencode-ai/plugin";
import { createTools } from "../tools.mjs";
import * as realRender from "../render.mjs";
import { createFakeCore, createFakeRuntime, fakeClock } from "./fake-core.mjs";

const setup = (over = {}) => ({ tools: createTools({ core: createFakeCore(over), runtime: createFakeRuntime(), render: realRender, tool, clock: fakeClock() }) });
const ctx = (sessionID = "ses_w02") => ({ sessionID, abort: new AbortController().signal, directory: "C:/proj" });
const call = (name, tools) => (args, c = ctx()) => tools[name].execute(args, c);

describe("fix pass 6: P1 in-flight control", () => {
  test("ps_wait released by an in-flight control: first line reason=parent_message, the note says where the instruction is", async () => {
    const { tools } = setup({ wait: () => Promise.resolve({ reason: "parent_message", events: [], note: "부모 지시 #17 이 세션에 있다. 이 호출을 끝내고 다음 단계에서 읽는다." }) });
    const out = await call("ps_wait", tools)({});
    assert.equal(out.split("\n")[0], "reason=parent_message");
    assert.match(out, /부모 지시 #17 이 세션에 있다/);
    assert.doesNotMatch(out, /새 사건 없음/);
  });

  test("ps_ask that was not sent because a parent instruction is in the session says so and does not claim 'no answer'", async () => {
    const { tools } = setup({ ask: async () => ({ answer: null, parentMessage: true, cseq: 17, pending: [] }) });
    const out = await call("ps_ask", tools)({ text: "q" });
    assert.match(out, /부모 지시 #17 이 세션에 있다/);
    assert.match(out, /질문은 보내지 않았다/);
    assert.doesNotMatch(out, /시간 초과/);
  });
});
