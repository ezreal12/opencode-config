// Experience system robustness - concurrency.
//
// Run:
//   bun test tests/experience-concurrency/run.test.mjs
//   node --test tests/experience-concurrency/run.test.mjs
//
// Evidence class: SYNTHETIC. No live OpenCode process and no live service are
// started. The real core/audit modules are imported and driven through their
// real hooks with an in-process fake client and fetch.
//
// Covered:
//   - two top-level sessions run at the same time and do not share retrieval,
//     turn, system-prompt, or learn state
//   - a process/session restart (dispose + new instance) leaves no stale block,
//     gate, retry, or lesson behind
//   - a learn, a fallback, or an agent switch in one session never touches
//     another session
//   - one human turn sends exactly one POST /learn, even with concurrent calls,
//     a duplicate delivery of the same message id, or two sessions at once

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  createExperienceSystem,
  FALLBACK_MARKER,
  TURN_INSTRUCTION_MARKER,
} from "../../.opencode/plugins/experience-system/core.mjs";
import { createMemoryAudit } from "../../.opencode/plugins/experience-system/audit.mjs";
import { DATA_BOUNDARY } from "../../.opencode/plugins/experience-system/render.mjs";

const A = "exp-system-agent";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SERVICE_DIR = path.join(REPO_ROOT, "scripts", "experience-system");

// ---- harness --------------------------------------------------------------

function schemaNode() {
  const node = {
    optional: () => node,
    describe: () => node,
    min: () => node,
    max: () => node,
  };
  return node;
}

function fakeTool(definition) {
  return definition;
}
fakeTool.schema = {
  string: () => schemaNode(),
  number: () => schemaNode(),
  array: () => schemaNode(),
};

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

function row(id, trigger) {
  return {
    id,
    status: "active",
    trigger,
    mistake: `mistake-${id}`,
    action_text: `action-${id}`,
  };
}

// A barrier so two concurrent /retrieve calls are provably in flight together.
function makeBarrier(expected) {
  let arrived = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return {
    arrive() {
      arrived += 1;
      if (arrived >= expected) release();
    },
    wait() {
      return gate;
    },
  };
}

// Fail a test instead of hanging forever when a regression removes concurrency.
async function within(promise, ms = 3000, label = "operation") {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function makeFetch({ rowsFor = () => [], learnStatus = 201, barrier = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const text = String(url);
    calls.push({ url: text, options });
    if (text.includes("/retrieve")) {
      if (barrier) {
        barrier.arrive();
        await barrier.wait();
      }
      const query = new URL(text).searchParams.get("query") || "";
      const rows = rowsFor(query);
      return jsonResponse(200, { ok: true, count: rows.length, items: rows });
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

function makeClient({ parentID } = {}) {
  const gets = [];
  const prompts = [];
  const client = {
    session: {
      async get(input) {
        gets.push(input);
        const info = { id: input.path.id };
        if (parentID !== undefined) info.parentID = parentID;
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

function makeCore(options = {}) {
  const { fetchImpl, calls } = makeFetch(options);
  const { client, gets, prompts } = makeClient({ parentID: options.parentID });
  const audit = options.audit ?? createMemoryAudit();
  const created = createExperienceSystem({
    tool: fakeTool,
    client,
    directory: "C:/work/project",
    fetchImpl,
    env: options.env ?? {},
    log: options.log ?? (() => {}),
    audit,
    idleRetryLimit: options.idleRetryLimit ?? 1,
  });
  return { created, hooks: created.hooks, fetchCalls: calls, gets, prompts, audit };
}

async function say(hooks, sessionID, agent, text, options = {}) {
  const messageID = options.messageID ?? "m1";
  const role = options.role ?? "user";
  const parts = options.parts ?? [
    { type: "text", text, ...(options.synthetic ? { synthetic: true } : {}) },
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

async function transform(hooks, sessionID) {
  const output = { system: ["BASE"] };
  await hooks["experimental.chat.system.transform"](
    { sessionID, model: {} },
    output,
  );
  return output.system;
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

function retrieveCalls(fetchCalls) {
  return fetchCalls.filter((call) => call.url.includes("/retrieve"));
}
function learnCalls(fetchCalls) {
  return fetchCalls.filter((call) => call.url.includes("/learn"));
}

async function assertCompletionBlocked(hooks, sessionID, callID) {
  await assert.rejects(
    () =>
      hooks["tool.execute.before"](
        { tool: "vs_report", sessionID, callID },
        { args: { kind: "done" } },
      ),
    /blocked until exp_learn/,
  );
}

async function assertCompletionAllowed(hooks, sessionID, callID) {
  await hooks["tool.execute.before"](
    { tool: "vs_report", sessionID, callID },
    { args: { kind: "done" } },
  );
}

// ---- 1. two sessions concurrently ----------------------------------------

test("two sessions run concurrently without sharing retrieval, turn, prompt, or learn state", async () => {
  const barrier = makeBarrier(2);
  const { created, hooks, fetchCalls, gets } = makeCore({
    barrier,
    rowsFor: (query) =>
      query.includes("alpha") ? [row(101, "alpha-row")] : [row(202, "beta-row")],
  });

  await within(
    Promise.all([
      say(hooks, "s1", A, "alpha task", { messageID: "m1" }),
      say(hooks, "s2", A, "beta task", { messageID: "m2" }),
    ]),
    3000,
    "two concurrent turns",
  );

  assert.equal(gets.length, 2, "each session did its own parentID lookup");
  const retrieves = retrieveCalls(fetchCalls);
  assert.equal(retrieves.length, 2, "one /retrieve per session");
  assert.ok(
    retrieves.some((call) => new URL(call.url).searchParams.get("query") === "alpha task"),
    "s1 retrieved its own query",
  );
  assert.ok(
    retrieves.some((call) => new URL(call.url).searchParams.get("query") === "beta task"),
    "s2 retrieved its own query",
  );

  assert.equal(created.ledger("s1").humanTurnID, "m1");
  assert.equal(created.ledger("s2").humanTurnID, "m2");

  const block1 = (await transform(hooks, "s1"))[1];
  const block2 = (await transform(hooks, "s2"))[1];
  assert.ok(block1.startsWith(DATA_BOUNDARY), "s1 got an experience block");
  assert.ok(block1.includes("Experience 101:"), "s1 got its own row");
  assert.ok(!block1.includes("Experience 202:"), "s1 did not get s2's row");
  assert.ok(block1.includes(TURN_INSTRUCTION_MARKER), "s1 got a turn instruction");
  assert.ok(block1.includes("m1"), "s1 instruction names its own turn");
  assert.ok(block2.startsWith(DATA_BOUNDARY), "s2 got an experience block");
  assert.ok(block2.includes("Experience 202:"), "s2 got its own row");
  assert.ok(!block2.includes("Experience 101:"), "s2 did not get s1's row");
  assert.ok(block2.includes("m2"), "s2 instruction names its own turn");

  await assertCompletionBlocked(hooks, "s1", "c1");
  await assertCompletionBlocked(hooks, "s2", "c2");

  // A learn in s1 must not unlock s2.
  const first = await hooks.tool.exp_learn.execute(
    { trigger: "alpha lesson", evidence: "test:alpha" },
    toolContext("s1", A),
  );
  assert.notEqual(first?.metadata?.status, "already-recorded");
  await assertCompletionAllowed(hooks, "s1", "c3");
  await assertCompletionBlocked(hooks, "s2", "c4");

  // Both sessions learning concurrently still send exactly one POST each.
  const [second, third] = await Promise.all([
    hooks.tool.exp_learn.execute(
      { trigger: "beta lesson", evidence: "test:beta" },
      toolContext("s2", A),
    ),
    hooks.tool.exp_learn.execute(
      { trigger: "alpha duplicate", evidence: "test:alpha-dup" },
      toolContext("s1", A),
    ),
  ]);
  assert.equal(third?.metadata?.status, "already-recorded");
  assert.notEqual(second?.metadata?.status, "already-recorded");
  await assertCompletionAllowed(hooks, "s2", "c5");

  assert.equal(learnCalls(fetchCalls).length, 2, "one /learn per session");
  assert.equal(
    created.audit.records.filter((record) => record.event === "chat.retrieve").length,
    2,
    "each session audited its own retrieval",
  );
});

// ---- 2. process / session restart ----------------------------------------

test("a process restart clears sessions: no stale block, gate, retry, or lesson survives", async () => {
  const { fetchImpl, calls } = makeFetch({ rowsFor: () => [row(7, "restart-row")] });
  const { client, prompts } = makeClient();

  const first = createExperienceSystem({
    tool: fakeTool,
    client,
    directory: "C:/work/project",
    fetchImpl,
    env: {},
    log: () => {},
    audit: createMemoryAudit(),
    idleRetryLimit: 1,
  });

  await say(first.hooks, "sr", A, "first task", { messageID: "r1" });
  assert.equal(retrieveCalls(calls).length, 1);
  await assertCompletionBlocked(first.hooks, "sr", "c1");
  await first.hooks.event({
    event: { type: "session.idle", properties: { sessionID: "sr" } },
  });
  assert.equal(prompts.length, 1, "the first instance sent one bounded retry");
  await first.hooks.tool.exp_learn.execute(
    { trigger: "restart lesson", evidence: "test:restart" },
    toolContext("sr", A),
  );
  await assertCompletionAllowed(first.hooks, "sr", "c2");

  await first.hooks.dispose();
  assert.equal(first.sessions.size, 0, "dispose drops every session");

  // A new process (new instance, same fake server) knows nothing about sr.
  const second = createExperienceSystem({
    tool: fakeTool,
    client,
    directory: "C:/work/project",
    fetchImpl,
    env: {},
    log: () => {},
    audit: createMemoryAudit(),
    idleRetryLimit: 1,
  });

  assert.deepEqual(
    await transform(second.hooks, "sr"),
    ["BASE"],
    "no stale experience block after restart",
  );
  await assertCompletionAllowed(second.hooks, "sr", "c3");
  await second.hooks.event({
    event: { type: "session.idle", properties: { sessionID: "sr" } },
  });
  assert.equal(prompts.length, 1, "a restarted process does not replay a stale retry");

  // The restarted process needs a fresh human message and a fresh learn.
  await say(second.hooks, "sr", A, "after restart", { messageID: "r2" });
  assert.equal(retrieveCalls(calls).length, 2, "the new human turn retrieved again");
  assert.equal(second.ledger("sr").humanTurnID, "r2");
  await assertCompletionBlocked(second.hooks, "sr", "c4");
  await second.hooks.tool.exp_learn.execute(
    { trigger: "new lesson", evidence: "test:new" },
    toolContext("sr", A),
  );
  await assertCompletionAllowed(second.hooks, "sr", "c5");
  assert.equal(learnCalls(calls).length, 2, "one learn per process per human turn");
});

// ---- 3. no cross-session state -------------------------------------------

test("learn, fallback, and agent switch state never leaks to another session", async () => {
  const { created, hooks, fetchCalls, prompts } = makeCore({
    rowsFor: () => [row(3, "shared-row")],
  });

  await say(hooks, "sA", A, "session A", { messageID: "a1" });
  await say(hooks, "sB", A, "session B", { messageID: "b1" });
  assert.equal(retrieveCalls(fetchCalls).length, 2);

  // sA exhausts its bounded retry and gets the labeled fallback. sB must not.
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "sA" } } });
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "sA" } } });
  assert.equal(prompts.length, 1, "sA sent one retry");
  assert.equal(created.ledger("sA").fallbackInjected, true, "sA got the fallback");
  assert.equal(created.ledger("sB").fallbackInjected, false, "sB was untouched");
  const sBBlock = (await transform(hooks, "sB"))[1];
  assert.ok(!sBBlock.includes(FALLBACK_MARKER), "sB has no fallback marker");

  // sA learning does not mark sB as learned.
  await hooks.tool.exp_learn.execute(
    { trigger: "A lesson", evidence: "test:A" },
    toolContext("sA", A),
  );
  assert.equal(created.ledger("sA").learnedForTurn, true);
  assert.equal(created.ledger("sB").learnedForTurn, false);
  await assertCompletionBlocked(hooks, "sB", "b2");

  // An agent switch in sA deactivates only sA.
  await say(hooks, "sA", "Verifier-Sisyphus", "switched", { messageID: "a2" });
  assert.deepEqual(await transform(hooks, "sA"), ["BASE"], "sA block is gone");
  const sBStill = await transform(hooks, "sB");
  assert.equal(sBStill.length, 2, "sB still has its block");
  assert.ok(sBStill[1].includes("Experience 3:"), "sB row is intact");

  // sB still requires and accepts its own learn.
  await assertCompletionBlocked(hooks, "sB", "b3");
  await hooks.tool.exp_learn.execute(
    { trigger: "B lesson", evidence: "test:B" },
    toolContext("sB", A),
  );
  await assertCompletionAllowed(hooks, "sB", "b4");
});

// ---- 4. no duplicate learn ------------------------------------------------

test("one human turn sends exactly one POST /learn across concurrent calls and duplicate delivery", async () => {
  const { created, hooks, fetchCalls } = makeCore({ rowsFor: () => [] });

  await say(hooks, "sD", A, "dedup task", { messageID: "m1" });
  assert.equal(retrieveCalls(fetchCalls).length, 1);

  const [left, right] = await Promise.all([
    hooks.tool.exp_learn.execute(
      { trigger: "left", evidence: "test:left" },
      toolContext("sD", A),
    ),
    hooks.tool.exp_learn.execute(
      { trigger: "right", evidence: "test:right" },
      toolContext("sD", A),
    ),
  ]);
  assert.equal(learnCalls(fetchCalls).length, 1, "concurrent calls collapse to one POST");
  assert.deepEqual(
    [left?.metadata?.status, right?.metadata?.status].sort(),
    ["already-recorded", "candidate"],
  );

  // Re-delivering the same message id may refresh retrieval, but it must not
  // reset the turn's learned flag or add a second POST /learn.
  await say(hooks, "sD", A, "duplicate delivery", { messageID: "m1" });
  assert.equal(
    created.ledger("sD").learnedForTurn,
    true,
    "a duplicate delivery keeps the turn learned",
  );
  const again = await hooks.tool.exp_learn.execute(
    { trigger: "again", evidence: "test:again" },
    toolContext("sD", A),
  );
  assert.equal(again?.metadata?.status, "already-recorded");
  assert.equal(learnCalls(fetchCalls).length, 1, "same turn still has one POST");
  await assertCompletionAllowed(hooks, "sD", "c1");

  // A new message id starts a new turn: retrieve and learn once more.
  const beforeNewTurn = retrieveCalls(fetchCalls).length;
  await say(hooks, "sD", A, "new turn", { messageID: "m2" });
  assert.equal(
    retrieveCalls(fetchCalls).length,
    beforeNewTurn + 1,
    "a new turn retrieves again",
  );
  await assertCompletionBlocked(hooks, "sD", "c2");
  const next = await hooks.tool.exp_learn.execute(
    { trigger: "next", evidence: "test:next" },
    toolContext("sD", A),
  );
  assert.notEqual(next?.metadata?.status, "already-recorded");
  assert.equal(learnCalls(fetchCalls).length, 2, "a new turn gets one new POST");
  assert.equal(created.ledger("sD").learnedForTurn, true);
});

// ---- 5. service process restart (global DB persistence) ------------------

test("service process restart: the global DB keeps a learned row across two processes", { timeout: 30000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "exp-restart-"));
  const db = path.join(dir, "experience.db");
  const serviceDir = JSON.stringify(SERVICE_DIR);
  const dbLiteral = JSON.stringify(db);

  const writer = [
    "import json, sys",
    `sys.path.insert(0, ${serviceDir})`,
    "import service",
    "service.embed = lambda text: [1.0, 0.0]",
    `db = ${dbLiteral}`,
    "service.init_db(db)",
    "res = service.learn(db, {'trigger': 'restart trigger', 'mistake': 'm', 'action_text': 'a', 'evidence': 'e', 'confidence': 0.9})",
    "print(json.dumps(res))",
  ].join("\n");

  const reader = [
    "import json, sys",
    `sys.path.insert(0, ${serviceDir})`,
    "import service",
    "service.embed = lambda text: [1.0, 0.0]",
    `db = ${dbLiteral}`,
    "out = service._retrieve_legacy(db, 'restart trigger', 0.0)",
    "print(json.dumps({'ids': [i['id'] for i in out['items']]}))",
  ].join("\n");

  try {
    const written = JSON.parse(
      execFileSync("python", ["-c", writer], {
        encoding: "utf8",
        timeout: 120000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    );
    const readBack = JSON.parse(
      execFileSync("python", ["-c", reader], {
        encoding: "utf8",
        timeout: 120000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    );
    assert.equal(written.ok, true);
    assert.ok(Number.isInteger(written.id));
    assert.deepEqual(readBack.ids, [written.id], "a second process sees the learned row");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
