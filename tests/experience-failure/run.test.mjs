// Experience system robustness - failure injection.
//
// Run:
//   bun test tests/experience-failure/run.test.mjs
//   node --test tests/experience-failure/run.test.mjs
//
// Evidence class: SYNTHETIC. Every failure is injected in-process through the
// real core hooks (fake client + fake fetch). No live service is started.
//
// Contract under test: a failing read, a locked database, a failing audit sink,
// or a network error must not throw out of the hook, must not retry forever,
// and must not permanently block the turn. Recovery must still work.
//
// The service also owns a SQLite DB. A hung socket is not one of the named
// failure modes here; it is probed separately and reported as a finding rather
// than hidden by a weaker assertion.

import test from "node:test";
import assert from "node:assert/strict";

import {
  createExperienceSystem,
  FALLBACK_MARKER,
  TURN_INSTRUCTION_MARKER,
} from "../../.opencode/plugins/experience-system/core.mjs";
import { createMemoryAudit } from "../../.opencode/plugins/experience-system/audit.mjs";
import { DATA_BOUNDARY } from "../../.opencode/plugins/experience-system/render.mjs";

const A = "exp-system-agent";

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

function response(status, body) {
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

function makeClient() {
  const gets = [];
  const prompts = [];
  const client = {
    session: {
      async get(input) {
        gets.push(input);
        return { data: { id: input.path.id } };
      },
      async promptAsync(input) {
        prompts.push(input);
        return {};
      },
    },
  };
  return { client, gets, prompts };
}

function makeCore({ fetchImpl, rows = [], idleRetryLimit = 1, audit, log, env } = {}) {
  const { client, gets, prompts } = makeClient();
  const calls = [];
  const wrappedFetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return fetchImpl(url, options);
  };
  const created = createExperienceSystem({
    tool: fakeTool,
    client,
    directory: "C:/work/project",
    fetchImpl: wrappedFetch,
    env: env ?? {},
    log: log ?? (() => {}),
    audit: audit ?? createMemoryAudit(),
    idleRetryLimit,
  });
  return { created, hooks: created.hooks, calls, gets, prompts, rows };
}

async function say(hooks, sessionID, text, options = {}) {
  const messageID = options.messageID ?? "m1";
  await hooks["chat.message"](
    { sessionID, agent: A, messageID },
    {
      message: {
        id: messageID,
        sessionID,
        role: "user",
        time: { created: 1 },
        agent: A,
        model: { providerID: "test", modelID: "test" },
      },
      parts: [{ type: "text", text }],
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

function toolContext(sessionID) {
  return {
    sessionID,
    agent: A,
    messageID: "m1",
    directory: "C:/work/project",
    worktree: "C:/work/project",
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

function retrieveCalls(calls) {
  return calls.filter((call) => call.url.includes("/retrieve"));
}
function learnCalls(calls) {
  return calls.filter((call) => call.url.includes("/learn"));
}

// Fail a test instead of hanging if a failure path ever blocks.
async function within(promise, ms = 1500, label = "operation") {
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

// A down/locked service read must leave only the instruction in the prompt.
async function assertInstructionOnly(hooks, sessionID) {
  const system = await within(transform(hooks, sessionID), 1500, "transform");
  assert.equal(system.length, 2, "the turn instruction is still injected");
  assert.ok(!system[1].includes(DATA_BOUNDARY), "a failed read injects no data block");
  assert.ok(
    system[1].includes(TURN_INSTRUCTION_MARKER),
    "the dynamic turn instruction is present",
  );
  return system;
}

// ---- 1. service down (connection refused) --------------------------------

test("service down: the read/write fail closed, one attempt each, no loop, no hang", async () => {
  const down = () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:18791");
  };
  const { created, hooks, calls, prompts } = makeCore({ fetchImpl: down });

  await within(say(hooks, "sDown", "down task"), 1500, "chat.message");
  assert.equal(retrieveCalls(calls).length, 1, "exactly one retrieval attempt, no loop");
  await assertInstructionOnly(hooks, "sDown");
  await assertCompletionBlocked(hooks, "sDown", "c1");

  await assert.rejects(
    () =>
      within(
        hooks.tool.exp_learn.execute({ trigger: "x" }, toolContext("sDown")),
        1500,
        "exp_learn",
      ),
    /ECONNREFUSED/,
  );
  assert.equal(learnCalls(calls).length, 1, "exactly one learn attempt, no loop");

  // Bounded retry: one synthetic retry for this turn, then the labeled fallback.
  await within(hooks.event({ event: { type: "session.idle", properties: { sessionID: "sDown" } } }));
  assert.equal(prompts.length, 1, "one bounded retry");
  await within(hooks.event({ event: { type: "session.idle", properties: { sessionID: "sDown" } } }));
  assert.equal(prompts.length, 1, "no second retry in the same turn");
  assert.equal(created.ledger("sDown").fallbackInjected, true, "fallback is injected once");
  const system = await within(transform(hooks, "sDown"));
  assert.ok(system[1].includes(FALLBACK_MARKER), "the fallback is clearly labeled");
  await assertCompletionBlocked(hooks, "sDown", "c2");
});

// ---- 2. database lock (service returns 503) ------------------------------

test("DB lock: HTTP 503 database-is-locked does not throw or block, and work recovers", async () => {
  let mode = "locked";
  const fetchImpl = async (url) => {
    const text = String(url);
    if (mode === "locked") {
      return response(503, { ok: false, error: "database is locked" });
    }
    if (text.includes("/retrieve")) {
      return response(200, { ok: true, count: 1, items: [row(55, "recovered-row")] });
    }
    return response(201, { ok: true, id: 55, status: "active" });
  };
  const { hooks, calls, prompts } = makeCore({ fetchImpl });

  await within(say(hooks, "sLock", "locked task"), 1500, "chat.message");
  assert.equal(retrieveCalls(calls).length, 1);
  await assertInstructionOnly(hooks, "sLock");
  await assertCompletionBlocked(hooks, "sLock", "c1");

  await assert.rejects(
    () =>
      within(
        hooks.tool.exp_learn.execute({ trigger: "x" }, toolContext("sLock")),
        1500,
        "exp_learn",
      ),
    /failed with 503/,
  );
  await within(hooks.event({ event: { type: "session.idle", properties: { sessionID: "sLock" } } }));
  assert.equal(prompts.length, 1, "one bounded retry while locked");
  await within(hooks.event({ event: { type: "session.idle", properties: { sessionID: "sLock" } } }));
  assert.equal(prompts.length, 1, "no retry loop");

  // Recovery: a new human turn on a healthy service works and unlocks.
  mode = "ok";
  await within(say(hooks, "sLock", "recover task", { messageID: "m2" }), 1500);
  const recovered = await transform(hooks, "sLock");
  assert.equal(recovered.length, 2, "the recovered turn injects one block");
  assert.ok(recovered[1].includes("Experience 55:"), "recovered retrieval injected the row");
  assert.ok(recovered[1].includes(TURN_INSTRUCTION_MARKER), "the recovered instruction is present");
  assert.ok(!recovered[1].includes(FALLBACK_MARKER), "no stale fallback after recovery");
  await assertCompletionBlocked(hooks, "sLock", "c2");
  await within(
    hooks.tool.exp_learn.execute({ trigger: "recovered" }, toolContext("sLock")),
    1500,
  );
  await assertCompletionAllowed(hooks, "sLock", "c3");

  // The recovered turn injected the row.
  const finalSystem = await transform(hooks, "sLock");
  assert.ok(finalSystem[1].includes("Experience 55:"), "recovered retrieval injected the row");
});

// ---- 3. network failure ---------------------------------------------------

test("network failure: fetch rejects and the turn still completes without a loop", async () => {
  const fetchImpl = async () => {
    const error = new TypeError("fetch failed");
    error.cause = new Error("ECONNRESET");
    throw error;
  };
  const { hooks, calls, prompts } = makeCore({ fetchImpl });

  await within(say(hooks, "sNet", "network task"), 1500, "chat.message");
  assert.equal(retrieveCalls(calls).length, 1);
  await assertInstructionOnly(hooks, "sNet");
  await assertCompletionBlocked(hooks, "sNet", "c1");

  await assert.rejects(
    () =>
      within(
        hooks.tool.exp_learn.execute({ trigger: "x" }, toolContext("sNet")),
        1500,
        "exp_learn",
      ),
    /fetch failed/,
  );

  // A failed first learn must still allow a later attempt in the same turn.
  await assert.rejects(
    () =>
      within(
        hooks.tool.exp_learn.execute({ trigger: "x2" }, toolContext("sNet")),
        1500,
        "exp_learn retry",
      ),
    /fetch failed/,
  );
  await within(hooks.event({ event: { type: "session.idle", properties: { sessionID: "sNet" } } }));
  await within(hooks.event({ event: { type: "session.idle", properties: { sessionID: "sNet" } } }));
  assert.equal(prompts.length, 1, "retry stays bounded on a network error");
  assert.equal(learnCalls(calls).length, 2, "one initial learn attempt, one retry attempt");
});

// ---- 4. audit write failure ----------------------------------------------

test("audit write failure: the sink throws, work continues, one record attempt per event", async () => {
  const logs = [];
  const audit = {
    calls: 0,
    record() {
      this.calls += 1;
      throw new Error("audit disk full");
    },
  };
  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.includes("/retrieve")) {
      return response(200, { ok: true, count: 1, items: [row(9, "audit-row")] });
    }
    return response(201, { ok: true, id: 9, status: "active" });
  };
  const { hooks } = makeCore({
    fetchImpl,
    audit,
    log: (line) => logs.push(String(line)),
  });

  await within(say(hooks, "sAudit", "audit task"), 1500, "chat.message");
  assert.equal(audit.calls, 1, "one retrieval audit attempt");
  const system = await within(transform(hooks, "sAudit"));
  assert.equal(system.length, 2, "injection still ran");
  assert.ok(system[1].includes(DATA_BOUNDARY), "the data block still ran");
  assert.equal(audit.calls, 2, "one transform audit attempt");
  assert.ok(
    logs.some((line) => line.includes("audit failed")),
    "the audit failure is logged, not thrown",
  );

  await assertCompletionBlocked(hooks, "sAudit", "c1");
  await within(
    hooks.tool.exp_learn.execute({ trigger: "audit lesson" }, toolContext("sAudit")),
    1500,
  );
  await assertCompletionAllowed(hooks, "sAudit", "c2");
  assert.equal(audit.calls, 2, "no audit retry loop");
});

// ---- 5. a failing session does not block a healthy one -------------------

test("one session's failing retrieval does not block a concurrent healthy session", async () => {
  const fetchImpl = async (url) => {
    const text = String(url);
    const query = new URL(text).searchParams.get("query") || "";
    if (text.includes("/retrieve")) {
      if (query.includes("fail")) throw new Error("connect ECONNREFUSED");
      return response(200, { ok: true, count: 1, items: [row(77, "healthy-row")] });
    }
    return response(201, { ok: true, id: 77, status: "active" });
  };
  const { hooks } = makeCore({ fetchImpl });

  await within(
    Promise.all([
      say(hooks, "sFail", "fail task", { messageID: "f1" }),
      say(hooks, "sOk", "healthy task", { messageID: "o1" }),
    ]),
    2000,
    "two concurrent turns",
  );

  const failing = await transform(hooks, "sFail");
  const healthy = await transform(hooks, "sOk");
  assert.ok(!failing[1].includes(DATA_BOUNDARY), "the failing session has no data block");
  assert.ok(failing[1].includes(TURN_INSTRUCTION_MARKER), "the failing session has its instruction");
  assert.ok(healthy[1].includes("Experience 77:"), "the healthy session still got its row");

  await assertCompletionBlocked(hooks, "sFail", "c1");
  await assertCompletionBlocked(hooks, "sOk", "c2");
  await within(
    hooks.tool.exp_learn.execute({ trigger: "ok" }, toolContext("sOk")),
    1500,
  );
  await assertCompletionAllowed(hooks, "sOk", "c3");
  await assertCompletionBlocked(hooks, "sFail", "c4");
});

// ---- 6. hung socket: a stalled fetch must time out (DEF-1) ---------------

test("hung fetch: a never-resolving socket times out, the turn completes, no hang (DEF-1)", async () => {
  const hung = () => new Promise(() => {});
  const { hooks, calls } = makeCore({
    fetchImpl: hung,
    env: { EXP_FETCH_TIMEOUT_MS: "60" },
  });

  // Before the fix chat.message never resolves (a 1500 ms race would win).
  await within(say(hooks, "sHang", "hung task"), 1500, "chat.message");

  const retrieves = retrieveCalls(calls);
  assert.equal(retrieves.length, 1, "one bounded retrieval attempt");
  const signal = retrieves[0].options && retrieves[0].options.signal;
  assert.ok(signal, "the fetch was given an AbortSignal");
  assert.equal(signal.aborted, true, "the timeout aborted the hung request");

  await assertInstructionOnly(hooks, "sHang");
  await assertCompletionBlocked(hooks, "sHang", "c1");

  await assert.rejects(
    () =>
      within(
        hooks.tool.exp_learn.execute({ trigger: "x" }, toolContext("sHang")),
        1500,
        "exp_learn",
      ),
    /timed out|abort/i,
    "a hung learn POST rejects instead of blocking",
  );
  assert.equal(learnCalls(calls).length, 1, "one bounded learn attempt");
});

test("fetch timeout config: a bad EXP_FETCH_TIMEOUT_MS falls back to a safe default (DEF-1)", async () => {
  // Dynamic import keeps this file loadable against the pre-fix service, so
  // the hung-fetch regression below can show its own failure.
  const { DEFAULT_FETCH_TIMEOUT_MS, resolveFetchTimeoutMs } = await import(
    "../../.opencode/plugins/experience-system/service.mjs"
  );
  assert.equal(resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "250" } }), 250);
  assert.equal(
    resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "not-a-number" } }),
    DEFAULT_FETCH_TIMEOUT_MS,
  );
  assert.equal(
    resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "0" } }),
    DEFAULT_FETCH_TIMEOUT_MS,
  );
  assert.equal(resolveFetchTimeoutMs({ env: {} }), DEFAULT_FETCH_TIMEOUT_MS);
});
