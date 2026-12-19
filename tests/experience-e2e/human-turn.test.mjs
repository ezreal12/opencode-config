// Experience system end-to-end: human-turn contract.
//
// Run: bun test tests/experience-e2e/human-turn.test.mjs
//
// This harness imports the actual ExperienceSystemPlugin (the same entry
// OpenCode loads) and drives its hooks with a fake client and a fake fetch.
// It proves the corrected contract that the incident session
// ses_dea8d6ec2ffe1PuYD3gjW7RU16 violated:
//
//   1. two separate top-level human messages create exactly two exp_learn
//      POST /learn calls (one write per human turn);
//   2. a second exp_learn in the same human turn is a no-op and sends no
//      second POST /learn;
//   3. a child-session message produces no retrieval and no POST /learn;
//   4. a synthetic text part does not start or reset a human turn;
//   5. the team_* tool/permission denial is readable from both agent files.
//
// The fake client's session.get returns no parentID for human sessions and a
// parentID for child sessions. The fake fetch records every /retrieve and
// /learn call so the assertions are about the wire, not about internal flags.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ExperienceSystemPlugin } from "../../.opencode/plugins/experience-system.js";
import { TURN_INSTRUCTION_MARKER } from "../../.opencode/plugins/experience-system/core.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const A = "exp-system-agent";
const RETRY_PROMPT =
  "experience-system: before completing, call exp_learn once with a durable lesson " +
  "(trigger and evidence at minimum), then retry the completion report.";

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

// Records every request. /retrieve and /learn are the only URLs the plugin
// is allowed to call here; anything else fails the test.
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

// session.get is the single source of top-level status. A session id in
// childSessionIDs gets a parentID; every other id is a top-level session.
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
    },
  );
  return { hooks, fetchCalls: calls, gets, prompts };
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
  await hooks["experimental.chat.system.transform"](
    { sessionID, model: {} },
    output,
  );
  return output.system;
}

function learnCalls(fetchCalls) {
  return fetchCalls.filter((call) => call.url.includes("/learn"));
}

function retrieveCalls(fetchCalls) {
  return fetchCalls.filter((call) => call.url.includes("/retrieve"));
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(match, "agent file must start with YAML frontmatter");
  return match[1];
}

test("two separate top-level human messages produce exactly two exp_learn POST /learn calls", async () => {
  const { hooks, fetchCalls, gets } = await makePlugin({ rows: [] });

  await say(hooks, "s-human", A, { messageID: "m1", text: "first human task" });
  const first = await learn(hooks, "s-human", A, {
    trigger: "first turn lesson",
    evidence: "turn:m1",
  });
  assert.equal(first?.metadata?.status, "candidate", "the first turn writes");

  await say(hooks, "s-human", A, { messageID: "m2", text: "second human task" });
  const second = await learn(hooks, "s-human", A, {
    trigger: "second turn lesson",
    evidence: "turn:m2",
  });
  assert.equal(second?.metadata?.status, "candidate", "the second turn writes");

  assert.equal(gets.length, 2, "each human message is checked for a parent");
  assert.equal(retrieveCalls(fetchCalls).length, 2, "one retrieval per human turn");
  assert.equal(learnCalls(fetchCalls).length, 2, "exactly two POST /learn calls");

  const bodies = learnCalls(fetchCalls).map((call) => JSON.parse(call.options.body));
  assert.deepEqual(
    bodies.map((body) => body.trigger).sort(),
    ["first turn lesson", "second turn lesson"],
    "each POST carries the lesson from its own turn",
  );
});

test("a second exp_learn in the same human turn is a no-op with no second POST /learn", async () => {
  const { hooks, fetchCalls } = await makePlugin({ rows: [] });

  await say(hooks, "s-once", A, { messageID: "m1", text: "one human task" });

  const first = await learn(hooks, "s-once", A, {
    trigger: "accepted lesson",
    evidence: "turn:m1",
  });
  assert.equal(first?.metadata?.status, "candidate");
  assert.equal(learnCalls(fetchCalls).length, 1);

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

  // Concurrency in a fresh turn must also collapse to one write.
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

test("a child-session message produces no retrieval and no POST /learn", async () => {
  const { hooks, fetchCalls, gets } = await makePlugin({
    rows: [{ id: 1, status: "active", trigger: "seed lesson" }],
    childSessionIDs: ["s-child"],
  });

  await say(hooks, "s-child", A, { messageID: "c1", text: "child task" });

  assert.equal(gets.length, 1, "the parentID lookup runs");
  assert.equal(retrieveCalls(fetchCalls).length, 0, "a child session must not retrieve");

  await assert.rejects(
    () => learn(hooks, "s-child", A, { trigger: "child lesson", evidence: "c:1" }),
    /top-level human turn/,
    "a child session cannot record a lesson",
  );
  assert.equal(learnCalls(fetchCalls).length, 0, "a child session must not POST /learn");

  const system = await transform(hooks, "s-child");
  assert.deepEqual(system, ["BASE"], "a child session gets no experience block");
});

test("a synthetic text part does not start or reset a human turn", async () => {
  const { hooks, fetchCalls, gets } = await makePlugin({ rows: [] });

  // A synthetic-only first message is not a human turn: no session lookup and
  // no retrieval.
  await say(hooks, "s-syn", A, {
    messageID: "r0",
    text: RETRY_PROMPT,
    synthetic: true,
  });
  assert.equal(gets.length, 0, "a synthetic message is rejected before the lookup");
  assert.equal(retrieveCalls(fetchCalls).length, 0, "a synthetic message does not retrieve");

  // A real human turn writes once.
  await say(hooks, "s-syn", A, { messageID: "h1", text: "real human task" });
  assert.equal(retrieveCalls(fetchCalls).length, 1);
  const learned = await learn(hooks, "s-syn", A, {
    trigger: "human lesson",
    evidence: "turn:h1",
  });
  assert.equal(learned?.metadata?.status, "candidate");
  assert.equal(learnCalls(fetchCalls).length, 1);

  // The synthetic retry prompt arrives with a different message id. If it
  // started a new turn, retrieval would run again and the next exp_learn
  // would POST again. Neither happens.
  await say(hooks, "s-syn", A, {
    messageID: "r1",
    text: RETRY_PROMPT,
    synthetic: true,
  });
  assert.equal(gets.length, 1, "the synthetic retry does not run the lookup");
  assert.equal(
    retrieveCalls(fetchCalls).length,
    1,
    "the synthetic retry does not retrieve",
  );

  const again = await learn(hooks, "s-syn", A, {
    trigger: "same-turn duplicate",
    evidence: "turn:h1-retry",
  });
  assert.equal(again?.metadata?.status, "already-recorded");
  assert.equal(
    learnCalls(fetchCalls).length,
    1,
    "the synthetic retry does not reset the human turn",
  );

  // A fresh human message still starts a new turn with one more write.
  await say(hooks, "s-syn", A, { messageID: "h2", text: "second human task" });
  const next = await learn(hooks, "s-syn", A, {
    trigger: "next human lesson",
    evidence: "turn:h2",
  });
  assert.equal(next?.metadata?.status, "candidate");
  assert.equal(learnCalls(fetchCalls).length, 2, "a new human message writes again");
});

test("a non-exp-system-agent message is inert and cannot record a lesson", async () => {
  const { hooks, fetchCalls, gets } = await makePlugin({
    rows: [{ id: 1, status: "active", trigger: "seed lesson" }],
  });

  await say(hooks, "s-other", "Verifier-Sisyphus", {
    messageID: "o1",
    text: "another agent task",
  });

  assert.equal(gets.length, 0, "a non-A message is rejected before the lookup");
  assert.equal(retrieveCalls(fetchCalls).length, 0, "a non-A message does not retrieve");

  await assert.rejects(
    () => learn(hooks, "s-other", "Verifier-Sisyphus"),
    /restricted to the exp-system-agent/,
    "a non-A agent cannot execute exp_learn",
  );
  assert.equal(learnCalls(fetchCalls).length, 0, "a non-A agent must not POST /learn");

  const system = await transform(hooks, "s-other");
  assert.deepEqual(system, ["BASE"], "a non-A agent gets no experience block");
});

test("team_* denial is readable from both agent files", () => {
  const verifier = fs.readFileSync(
    path.join(REPO_ROOT, ".opencode", "agents", "Verifier-Sisyphus.md"),
    "utf8",
  );
  const experience = fs.readFileSync(
    path.join(REPO_ROOT, ".opencode", "agents", "exp-system-agent.md"),
    "utf8",
  );

  const verifierFm = parseFrontmatter(verifier);
  const experienceFm = parseFrontmatter(experience);

  for (const [name, frontmatter] of [
    ["Verifier-Sisyphus.md", verifierFm],
    ["exp-system-agent.md", experienceFm],
  ]) {
    const toolDenials = frontmatter.match(/^\s*"team_\*":\s*false\s*$/gm) ?? [];
    const permissionDenials = frontmatter.match(/^\s*"team_\*":\s*deny\s*$/gm) ?? [];
    assert.equal(toolDenials.length, 1, `${name} denies team_* tools exactly once`);
    assert.equal(
      permissionDenials.length,
      1,
      `${name} denies team_* permissions exactly once`,
    );
  }

  // The same two lines are present in both agents: the denial is identical.
  const teamLines = (frontmatter) => [
    frontmatter.match(/^\s*"team_\*":\s*false\s*$/m)[0].trim(),
    frontmatter.match(/^\s*"team_\*":\s*deny\s*$/m)[0].trim(),
  ];
  assert.deepEqual(teamLines(verifierFm), teamLines(experienceFm));

  // The static Experience section is gone; the body carries no exp_learn.
  const experienceBody = experience.slice(experience.indexOf("\n---", 3) + 4);
  assert.doesNotMatch(experienceBody, /^## Experience\s*$/m);
  assert.doesNotMatch(experienceBody, /exp_learn/);
  // The Verifier-Sisyphus body still defines the final-text hook.
  assert.match(experienceBody, /VTL_FINAL:/);
});
