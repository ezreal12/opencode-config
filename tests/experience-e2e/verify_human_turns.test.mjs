// Experience system E2E: human-turn matrix (synthetic harness).
//
// Run:
//   node --test tests/experience-e2e/verify_human_turns.test.mjs
//   bun test tests/experience-e2e/verify_human_turns.test.mjs
//
// Evidence class: SYNTHETIC. No live OpenCode process is started. This file
// imports the real plugin entry (the same file OpenCode loads), the real
// Verifier-Engine in-server runtime, and drives their hooks with an in-process
// fake client/fetch. The live end-to-end proof (real local model + real HTTP
// service + global install) is tests/experience-e2e/e2e.py; this file only
// proves the human-turn accounting and event-origin separation.
//
// Covered scenarios:
//   1. five human turns            -> exactly five exp_learn writes
//   2. same-turn second exp_learn  -> no second POST /learn
//   3. fifteen engine wake events  -> zero retrieval, zero exp_learn
//   4. child session + synthetic   -> zero retrieval, zero exp_learn
//   5. mixed stream (5 human + 15 engine + child + synthetic)
//                                  -> exactly five retrieval and five writes

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ExperienceSystemPlugin } from "../../.opencode/plugins/experience-system.js";
import { hasHumanText } from "../../.opencode/plugins/experience-system/core.mjs";
import { createMemoryAudit } from "../../.opencode/plugins/experience-system/audit.mjs";
import { DATA_BOUNDARY } from "../../.opencode/plugins/experience-system/render.mjs";
import { createInServerRuntime } from "../../.opencode/plugins/verifier-engine/runtime-inserver.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const A = "exp-system-agent";
// The literal header the Verifier-Engine Supervisor emits in core.mjs `wakeText`.
const WAKE_HEADER = "[Verifier-Engine] events from your runs:";
const OWNER_WAKE_ORIGIN = "verifier-engine:owner-wake";

// ---- wire harness ---------------------------------------------------------

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

// Records every request. Only /retrieve and /learn are allowed here.
function makeFetch({ rows = [], retrieveStatus = 200, learnStatus = 201 } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: (options && options.method) || "GET", options });
    const text = String(url);
    if (text.includes("/retrieve")) {
      return jsonResponse(retrieveStatus, {
        ok: retrieveStatus < 400,
        count: rows.length,
        items: rows,
      });
    }
    if (text.includes("/learn")) {
      return jsonResponse(
        learnStatus,
        learnStatus < 400
          ? { ok: true, id: 42, status: "candidate" }
          : { ok: false, error: "learn_failed" },
      );
    }
    throw new Error(`unexpected URL in test: ${text}`);
  };
  return { fetchImpl, calls };
}

// session.get is the single source of top-level status: an id in
// childSessionIDs gets a parentID, every other id is a top-level session.
function makeClient({ childSessionIDs = [] } = {}) {
  const children = new Set(childSessionIDs);
  const gets = [];
  const prompts = [];
  const client = {
    session: {
      async get(input) {
        gets.push(input);
        const id = input.path.id;
        const info = { id };
        if (children.has(id)) info.parentID = `parent-of-${id}`;
        return { data: info };
      },
      async promptAsync(input) {
        prompts.push(input);
        return {};
      },
    },
  };
  return { client, gets, prompts };
}

async function makePlugin(options = {}) {
  const { fetchImpl, calls } = makeFetch(options);
  const { client, gets, prompts } = makeClient({
    childSessionIDs: options.childSessionIDs,
  });
  const audit = options.audit ?? createMemoryAudit();
  const hooks = await ExperienceSystemPlugin(
    {
      client,
      directory: "C:/work/project",
      serverUrl: new URL("http://127.0.0.1:4096"),
    },
    {
      fetchImpl,
      env: options.env ?? {},
      log: () => {},
      audit,
      idleRetryLimit: options.idleRetryLimit,
      auditRaw: options.auditRaw,
    },
  );
  return { hooks, fetchCalls: calls, gets, prompts, audit };
}

async function say(hooks, sessionID, agent, options = {}) {
  const messageID = options.messageID ?? "m1";
  const role = options.role ?? "user";
  const parts =
    options.parts ??
    [
      {
        type: "text",
        text: options.text ?? "do the task",
        ...(options.synthetic ? { synthetic: true } : {}),
      },
    ];
  await hooks["chat.message"](
    { sessionID, agent, messageID },
    {
      message: {
        id: messageID,
        sessionID,
        role,
        time: { created: 1 },
        agent,
        model: { providerID: "test", modelID: "test" },
      },
      parts,
    },
  );
}

function toolContext(sessionID, agent) {
  return {
    sessionID,
    agent,
    messageID: "m1",
    directory: "C:/work/project",
    worktree: "C:/work/project",
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

async function learn(hooks, sessionID, agent = A, payload = {}) {
  return hooks.tool.exp_learn.execute(
    { trigger: "trigger", evidence: "evidence", ...payload },
    toolContext(sessionID, agent),
  );
}

async function transform(hooks, sessionID) {
  const output = { system: ["BASE"] };
  await hooks["experimental.chat.system.transform"]({ sessionID, model: {} }, output);
  return output.system;
}

function learnCalls(fetchCalls) {
  return fetchCalls.filter((call) => call.url.includes("/learn"));
}

function retrieveCalls(fetchCalls) {
  return fetchCalls.filter((call) => call.url.includes("/retrieve"));
}

// Drive the REAL Verifier-Engine runtime so the engine-produced text part is
// not a hand-written fixture: prompt() builds the part, marks owner wakes
// synthetic, and records the wake origin.
function makeRuntime() {
  const calls = [];
  const client = {
    session: {
      async promptAsync(payload) {
        calls.push(payload);
        return {};
      },
    },
  };
  const runtime = createInServerRuntime({
    client,
    serverUrl: "http://127.0.0.1:4096",
    directory: "C:/work/project",
  });
  return { runtime, calls };
}

// ---- 1. five human turns -> five writes ----------------------------------

test("five human turns produce exactly five exp_learn writes", async () => {
  const { hooks, fetchCalls } = await makePlugin({ rows: [] });

  for (let i = 1; i <= 5; i += 1) {
    await say(hooks, "s-human", A, {
      messageID: `h${i}`,
      text: `human turn ${i}`,
    });
    const result = await learn(hooks, "s-human", A, {
      trigger: `turn ${i} lesson`,
      evidence: `turn:h${i}`,
    });
    assert.equal(
      result?.metadata?.status,
      "candidate",
      `human turn ${i} must write exactly once`,
    );
  }

  assert.equal(retrieveCalls(fetchCalls).length, 5, "one retrieval per human turn");
  assert.equal(learnCalls(fetchCalls).length, 5, "exactly five POST /learn calls");

  const triggers = learnCalls(fetchCalls).map(
    (call) => JSON.parse(call.options.body).trigger,
  );
  assert.deepEqual(
    triggers,
    [1, 2, 3, 4, 5].map((i) => `turn ${i} lesson`),
    "each POST carries the lesson from its own turn, in order",
  );
});

// ---- 2. same-turn second exp_learn -> no POST ----------------------------

test("a second exp_learn in the same human turn sends no second POST /learn", async () => {
  const { hooks, fetchCalls } = await makePlugin({ rows: [] });

  await say(hooks, "s-once", A, { messageID: "m1", text: "one human task" });
  const first = await learn(hooks, "s-once", A, {
    trigger: "accepted lesson",
    evidence: "turn:m1",
  });
  assert.equal(first?.metadata?.status, "candidate");
  assert.equal(learnCalls(fetchCalls).length, 1, "the first call writes");

  const second = await learn(hooks, "s-once", A, {
    trigger: "duplicate lesson",
    evidence: "turn:m1-again",
  });
  assert.equal(second?.metadata?.status, "already-recorded");
  assert.equal(JSON.parse(second.output).status, "already-recorded");
  assert.equal(
    learnCalls(fetchCalls).length,
    1,
    "the duplicate call must not reach POST /learn",
  );

  // Concurrent duplicates in a fresh turn also collapse to one POST.
  await say(hooks, "s-race", A, { messageID: "r1", text: "racy human task" });
  const [left, right] = await Promise.all([
    learn(hooks, "s-race", A, { trigger: "race left", evidence: "r:l" }),
    learn(hooks, "s-race", A, { trigger: "race right", evidence: "r:r" }),
  ]);
  assert.deepEqual(
    [left?.metadata?.status, right?.metadata?.status].sort(),
    ["already-recorded", "candidate"],
    "one concurrent call writes and the other sees the turn as recorded",
  );
  assert.equal(
    learnCalls(fetchCalls).length,
    2,
    "one POST for the first turn and one for the race turn",
  );
});

// ---- 3. fifteen engine events -> zero -----------------------------------

test("fifteen verifier-engine event wakes produce zero retrieval and zero exp_learn", async () => {
  const seedRows = [{ id: 1, status: "active", trigger: "seed lesson" }];
  const { hooks, fetchCalls, gets, audit } = await makePlugin({ rows: seedRows });
  const { runtime, calls } = makeRuntime();

  // The Supervisor's producer must emit the exact header the detector matches.
  const engineCore = fs.readFileSync(
    path.join(REPO_ROOT, ".opencode", "plugins", "verifier-engine", "core.mjs"),
    "utf8",
  );
  assert.ok(
    engineCore.includes(`["${WAKE_HEADER}"]`),
    "core.mjs wakeText must emit the exact header this test drives",
  );

  assert.equal(calls.length, 0);

  // 15 separate engine wake events (one prompt each), all to the exp agent.
  for (let i = 1; i <= 15; i += 1) {
    const wakeText = `${WAKE_HEADER}\n#${i} run_${i} done (12:00:${String(i).padStart(2, "0")})`;
    await runtime.prompt("s-engine", wakeText, { agent: A, messageID: `wake_${i}` });
    const part = calls[i - 1].body.parts[0];
    assert.equal(part.synthetic, true, `engine event ${i} part must be synthetic`);
    assert.deepEqual(part.metadata, { origin: OWNER_WAKE_ORIGIN });
    assert.equal(hasHumanText([part]), false, "the detector must skip the engine event");

    // Feed the exact engine-produced part into the experience layer.
    await say(hooks, "s-engine", A, { messageID: `wake_${i}`, parts: [part] });
  }

  assert.equal(calls.length, 15, "the runtime produced 15 event prompts");
  assert.equal(gets.length, 0, "engine events are rejected before the parentID lookup");
  assert.equal(retrieveCalls(fetchCalls).length, 0, "engine events must not retrieve");
  assert.equal(learnCalls(fetchCalls).length, 0, "engine events must not write");
  assert.equal(audit.records.length, 0, "engine events must not be audited");

  await assert.rejects(
    () => learn(hooks, "s-engine", A, { trigger: "engine lesson", evidence: "e:1" }),
    /top-level human turn/,
    "an engine event session cannot record a lesson",
  );
  assert.equal(learnCalls(fetchCalls).length, 0, "no POST after a rejected exp_learn");

  const system = await transform(hooks, "s-engine");
  assert.deepEqual(system, ["BASE"], "engine events get no experience block");
});

// ---- 4. child + synthetic -> zero ---------------------------------------

test("child sessions and synthetic text produce zero retrieval and zero exp_learn", async () => {
  const seedRows = [{ id: 1, status: "active", trigger: "seed lesson" }];
  const { hooks, fetchCalls, audit } = await makePlugin({
    childSessionIDs: ["s-child"],
    rows: seedRows,
  });

  // 4a. child session with human-shaped text
  await say(hooks, "s-child", A, { messageID: "c1", text: "child task" });
  await assert.rejects(
    () => learn(hooks, "s-child", A, { trigger: "child lesson", evidence: "c:1" }),
    /top-level human turn/,
    "a child session cannot record a lesson",
  );

  // 4b. synthetic text part on a top-level session
  await say(hooks, "s-syn", A, {
    messageID: "r1",
    text: "experience-system: before completing, call exp_learn once",
    synthetic: true,
  });

  // 4c. synthetic part carrying the owner-wake origin
  await say(hooks, "s-syn2", A, {
    messageID: "r2",
    parts: [
      {
        type: "text",
        text: `${WAKE_HEADER}\n#1 done`,
        synthetic: true,
        metadata: { origin: OWNER_WAKE_ORIGIN },
      },
    ],
  });

  assert.equal(retrieveCalls(fetchCalls).length, 0, "child + synthetic must not retrieve");
  assert.equal(learnCalls(fetchCalls).length, 0, "child + synthetic must not write");
  assert.equal(audit.records.length, 0, "child + synthetic are not audited");

  for (const sessionID of ["s-child", "s-syn", "s-syn2"]) {
    const system = await transform(hooks, sessionID);
    assert.deepEqual(system, ["BASE"], `${sessionID} gets no experience block`);
  }
});

// ---- 5. mixed stream -> exactly five ------------------------------------

test("mixed stream: 5 human turns, 15 engine wakes, a child and a synthetic message yield exactly five writes", async () => {
  const seedRows = [
    { id: 7, status: "active", trigger: "seed lesson", action_text: "do the right thing" },
  ];
  const { hooks, fetchCalls, audit } = await makePlugin({
    childSessionIDs: ["s-child"],
    rows: seedRows,
  });
  const { runtime, calls } = makeRuntime();

  for (let i = 1; i <= 5; i += 1) {
    // one human turn + one write
    await say(hooks, "s-mix", A, { messageID: `h${i}`, text: `human ${i}` });
    const result = await learn(hooks, "s-mix", A, {
      trigger: `mixed ${i}`,
      evidence: `turn:h${i}`,
    });
    assert.equal(result?.metadata?.status, "candidate");

    // one engine event right after the turn (does not reset it)
    await runtime.prompt("s-mix", `${WAKE_HEADER}\n#${i} run_${i} done`, {
      agent: A,
      messageID: `wake_${i}`,
    });
    await say(hooks, "s-mix", A, {
      messageID: `wake_${i}`,
      parts: calls[i - 1].body.parts,
    });
  }

  // 10 more engine events after the last human turn.
  for (let i = 6; i <= 15; i += 1) {
    await runtime.prompt("s-mix", `${WAKE_HEADER}\n#${i} run_${i} done`, {
      agent: A,
      messageID: `wake_${i}`,
    });
    await say(hooks, "s-mix", A, {
      messageID: `wake_${i}`,
      parts: calls[i - 1].body.parts,
    });
  }

  // One child message and one synthetic message add noise, not writes.
  await say(hooks, "s-child", A, { messageID: "c1", text: "child task" });
  await say(hooks, "s-mix", A, { messageID: "syn1", text: "retry", synthetic: true });

  assert.equal(calls.length, 15, "15 engine event prompts were produced");
  assert.equal(retrieveCalls(fetchCalls).length, 5, "one retrieval per human turn");
  assert.equal(learnCalls(fetchCalls).length, 5, "exactly five POST /learn calls");
  assert.equal(
    audit.records.filter((record) => record.event === "chat.retrieve").length,
    5,
    "exactly five retrieval audit records",
  );

  // The injected block still carries the data boundary for the seeded row.
  const system = await transform(hooks, "s-mix");
  assert.equal(system.length, 2, "the last human turn injects one block");
  assert.ok(system[1].includes(DATA_BOUNDARY), "the block is labeled as data");
});

// ---- 6. five turns, one duplicate each -> still exactly five ------------

test("five human turns with a same-turn duplicate in each still yield exactly five writes", async () => {
  const { hooks, fetchCalls } = await makePlugin({ rows: [] });

  for (let i = 1; i <= 5; i += 1) {
    await say(hooks, "s-dup", A, { messageID: `d${i}`, text: `human ${i}` });
    const first = await learn(hooks, "s-dup", A, {
      trigger: `dup ${i}`,
      evidence: `d:${i}:a`,
    });
    const second = await learn(hooks, "s-dup", A, {
      trigger: `dup ${i} retry`,
      evidence: `d:${i}:b`,
    });
    assert.equal(first?.metadata?.status, "candidate", `turn ${i} writes once`);
    assert.equal(
      second?.metadata?.status,
      "already-recorded",
      `turn ${i} duplicate is a no-op`
    );
  }

  assert.equal(retrieveCalls(fetchCalls).length, 5, "one retrieval per human turn");
  assert.equal(learnCalls(fetchCalls).length, 5, "exactly five POST /learn calls");
});
