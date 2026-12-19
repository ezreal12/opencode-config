// Experience system integration: audit records, hashes, and the zero-row turn.
//
// Run:
//   node --test tests/experience-integration/verify_audit.test.mjs
//   bun test tests/experience-integration/verify_audit.test.mjs
//
// Evidence class: SYNTHETIC. No live OpenCode process is started. This file
// imports the real plugin entry and drives its hooks with an in-process fake
// client/fetch, then inspects the real audit sink records the plugin produces.
//
// Covered scenarios:
//   - a human turn with rows writes one chat.retrieve and one system.transform
//     record with IDs, scores, counts, and hashes
//   - the transform record hashes come from the actual system array: the
//     before hash is hashSystem(input), the after hash is hashSystem(output),
//     and they differ because the block was appended
//   - a zero-row turn sets dbInjected=false (only the turn instruction is
//     injected) yet still changes the prompt hash
//   - raw query text and the full prompt are absent by default and appear only
//     when auditRaw:true
//   - the JSONL file sink appends one record per event and stores hashes/IDs
//   - a policy-off turn keeps the legacy query+top_k=0 URL and still audits
//   - with the policy flag on, the selected policy metadata (policy/ranker/
//     reranker/degraded) is surfaced for audit (retrieveDetailed.meta) and the
//     plugin still writes one retrieval + one transform. NOTE: the persisted
//     JSONL record does not yet carry those policy fields (a core.mjs wiring
//     gap tracked outside this suite's write scope).
//   - child, synthetic, and non-exp messages produce no audit records

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ExperienceSystemPlugin } from "../../.opencode/plugins/experience-system.js";
import { TURN_INSTRUCTION_MARKER } from "../../.opencode/plugins/experience-system/core.mjs";
import { DATA_BOUNDARY } from "../../.opencode/plugins/experience-system/render.mjs";
import {
  createFileAudit,
  createMemoryAudit,
  hashSystem,
  sha256,
} from "../../.opencode/plugins/experience-system/audit.mjs";
import { retrieveDetailed, SELECTED_POLICY } from "../../.opencode/plugins/experience-system/service.mjs";

const A = "exp-system-agent";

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

function makeFetch({ rows = [], retrieveStatus = 200, learnStatus = 201, policyMeta = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: (options && options.method) || "GET", options });
    const text = String(url);
    if (text.includes("/retrieve")) {
      return jsonResponse(retrieveStatus, {
        ok: retrieveStatus < 400,
        count: rows.length,
        items: rows,
        ...(policyMeta || {}),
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

async function makePlugin(options = {}) {
  const { fetchImpl, calls } = makeFetch(options);
  const { client, gets, prompts } = makeClient({ parentID: options.parentID });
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

async function transform(hooks, sessionID) {
  const output = { system: ["BASE"] };
  await hooks["experimental.chat.system.transform"]({ sessionID, model: {} }, output);
  return output.system;
}

function makeRows(count) {
  const rows = [];
  for (let i = 1; i <= count; i += 1) {
    rows.push({
      id: i,
      status: "active",
      trigger: `Lesson ${i}`,
      mistake: `Mistake ${i}`,
      action_text: `Action ${i}`,
    });
  }
  return rows;
}

function recordsFor(audit) {
  return audit.records.filter((record) => record !== null && typeof record === "object");
}

// ---- 1. rows: retrieval + transform records with hashes ------------------

test("a human turn with rows writes retrieval and transform records with IDs, scores, and hashes", async () => {
  const rows = makeRows(3);
  rows[0].score = 0.91;
  const { hooks, fetchCalls, audit } = await makePlugin({ rows });

  await say(hooks, "sAudit", A, { messageID: "mA", text: "synthetic query probe" });
  const system = await transform(hooks, "sAudit");

  const defaultRetrieveUrl = fetchCalls.find((call) => call.url.includes("/retrieve")).url;
  assert.ok(
    defaultRetrieveUrl.includes(`policy=${SELECTED_POLICY}`),
    "the default (no-flag) path selects baseline_budget",
  );

  assert.equal(audit.records.length, 2, "one retrieval and one transform record");

  const retrieval = audit.records[0];
  assert.equal(retrieval.event, "chat.retrieve");
  assert.equal(retrieval.sessionID, "sAudit");
  assert.equal(retrieval.messageID, "mA");
  assert.equal(retrieval.agent, A);
  assert.equal(retrieval.retrievalCount, 3, "count of retrieved rows");
  assert.deepEqual(retrieval.ids, [1, 2, 3], "IDs are stored");
  assert.deepEqual(retrieval.scores, [0.91, null, null], "scores are stored");
  assert.equal(retrieval.dbInjected, true, "rows exist, so the DB block was injected");
  assert.equal(retrieval.instructionInjected, true);
  assert.equal(typeof retrieval.blockSHA256, "string", "block hash is stored");
  assert.equal(typeof retrieval.queryHash, "string", "query hash is stored");
  assert.equal(typeof retrieval.ts, "string", "timestamp is stored");
  assert.equal(typeof retrieval.startedAt, "string");
  assert.equal(typeof retrieval.finishedAt, "string");
  assert.equal(typeof retrieval.durationMs, "number");

  const transformRecord = audit.records[1];
  assert.equal(transformRecord.event, "system.transform");
  assert.equal(transformRecord.sessionID, "sAudit");
  assert.equal(transformRecord.messageID, "mA");
  assert.equal(transformRecord.retrievalCount, 3);
  assert.deepEqual(transformRecord.ids, [1, 2, 3]);
  assert.equal(transformRecord.dbInjected, true);
  assert.equal(transformRecord.instructionInjected, true);
  assert.equal(transformRecord.changed, true);
  assert.equal(transformRecord.systemBeforeSHA256, hashSystem(["BASE"]));
  assert.equal(transformRecord.systemAfterSHA256, hashSystem(system));
  assert.equal(
    transformRecord.blockSHA256,
    sha256(system[1]),
    "the block hash is taken over the exact appended prompt",
  );
});

// ---- 2. actual prompt hashes changed when rows exist ---------------------

test("actual prompt hashes change when rows exist and are recorded from the real system array", async () => {
  const { hooks, audit } = await makePlugin({ rows: makeRows(2) });

  await say(hooks, "sHash", A, { messageID: "mHash", text: "hash task" });
  assert.equal(hashSystem(["BASE"]), hashSystem(["BASE"]), "hashSystem is deterministic");

  const before = ["BASE"];
  const output = { system: before.slice() };
  await hooks["experimental.chat.system.transform"]({ sessionID: "sHash", model: {} }, output);

  const transformRecord = audit.records.find((record) => record.event === "system.transform");
  assert.ok(transformRecord, "a transform record exists");
  assert.equal(transformRecord.systemBeforeSHA256, hashSystem(before));
  assert.equal(transformRecord.systemAfterSHA256, hashSystem(output.system));
  assert.notEqual(
    transformRecord.systemBeforeSHA256,
    transformRecord.systemAfterSHA256,
    "the prompt hash must differ after the block is appended",
  );
  assert.equal(transformRecord.changed, true);
  assert.ok(output.system[1].includes(DATA_BOUNDARY), "the data block was appended");

  // Reusing the same array is idempotent: the second transform appends nothing.
  await hooks["experimental.chat.system.transform"]({ sessionID: "sHash", model: {} }, output);
  const transforms = audit.records.filter((record) => record.event === "system.transform");
  assert.equal(transforms.length, 2);
  assert.equal(transforms[1].changed, false);
  assert.equal(
    transforms[1].systemBeforeSHA256,
    transforms[1].systemAfterSHA256,
    "no change on a reused array",
  );
});

// ---- 3. zero-row turn -> dbInjected false -------------------------------

test("a zero-row turn marks dbInjected false and injects only the turn instruction", async () => {
  const { hooks, audit } = await makePlugin({ rows: [] });

  await say(hooks, "sZero", A, { messageID: "mZero", text: "no rows task" });
  const system = await transform(hooks, "sZero");

  const retrieval = audit.records.find((record) => record.event === "chat.retrieve");
  const transformRecord = audit.records.find((record) => record.event === "system.transform");
  assert.ok(retrieval && transformRecord, "both records exist even with zero rows");

  assert.equal(retrieval.retrievalCount, 0);
  assert.deepEqual(retrieval.ids, []);
  assert.equal(retrieval.dbInjected, false, "zero rows => no DB block");
  assert.equal(retrieval.instructionInjected, true, "the turn instruction is still injected");
  assert.equal(typeof retrieval.blockSHA256, "string");

  assert.equal(transformRecord.dbInjected, false, "zero rows => transform dbInjected false");
  assert.equal(transformRecord.instructionInjected, true);
  assert.equal(transformRecord.changed, true, "the turn instruction still changes the prompt");
  assert.notEqual(
    transformRecord.systemBeforeSHA256,
    transformRecord.systemAfterSHA256,
  );

  assert.equal(system.length, 2);
  assert.ok(system[1].includes(TURN_INSTRUCTION_MARKER), "instruction is present");
  assert.ok(!system[1].includes(DATA_BOUNDARY), "no data block without rows");
});

// ---- 4. raw text is opt-in and off by default ---------------------------

test("raw query text and full prompt are absent by default and appear only with auditRaw", async () => {
  const syntheticRawProbe = "synthetic raw query probe (not private)";

  const off = await makePlugin({ rows: makeRows(1) });
  await say(off.hooks, "sRawOff", A, { messageID: "mRawOff", text: syntheticRawProbe });
  await transform(off.hooks, "sRawOff");
  const offRecords = recordsFor(off.audit);
  assert.equal(offRecords.length, 2);
  for (const record of offRecords) {
    assert.equal(record.query, undefined, "raw query is not stored by default");
    assert.equal(record.block, undefined, "raw prompt is not stored by default");
    assert.equal(record.rawIncluded, false);
  }
  assert.ok(
    !JSON.stringify(offRecords).includes(syntheticRawProbe),
    "the raw probe text must not appear anywhere in the default audit",
  );

  const on = await makePlugin({ rows: makeRows(1), auditRaw: true });
  await say(on.hooks, "sRawOn", A, { messageID: "mRawOn", text: syntheticRawProbe });
  await transform(on.hooks, "sRawOn");
  const onRecords = recordsFor(on.audit);
  assert.equal(onRecords.length, 2);
  const retrieval = onRecords.find((record) => record.event === "chat.retrieve");
  const transformRecord = onRecords.find((record) => record.event === "system.transform");
  assert.equal(retrieval.rawIncluded, true);
  assert.equal(retrieval.query, syntheticRawProbe, "opt-in stores the raw query");
  assert.equal(typeof retrieval.block, "string", "opt-in stores the rendered block");
  assert.equal(transformRecord.rawIncluded, true);
  assert.equal(typeof transformRecord.block, "string", "opt-in stores the transform block");
});

// ---- 5. file audit JSONL ------------------------------------------------

test("the file audit appends one JSON line per retrieval and transform with hashes and IDs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "exp-audit-integration-"));
  const filePath = path.join(dir, "audit.jsonl");
  const audit = createFileAudit({ filePath });
  const { hooks } = await makePlugin({ rows: makeRows(2), audit });

  await say(hooks, "sFile", A, { messageID: "mFile", text: "file task" });
  await transform(hooks, "sFile");

  const lines = fs.readFileSync(filePath, "utf8").trim().split("\n");
  assert.equal(lines.length, 2, "one JSONL record per event");

  const retrieval = JSON.parse(lines[0]);
  const transformRecord = JSON.parse(lines[1]);
  assert.equal(retrieval.event, "chat.retrieve");
  assert.equal(transformRecord.event, "system.transform");
  assert.deepEqual(transformRecord.ids, [1, 2]);
  assert.equal(typeof transformRecord.systemBeforeSHA256, "string");
  assert.equal(typeof transformRecord.systemAfterSHA256, "string");
  assert.equal(transformRecord.dbInjected, true);
  assert.equal(retrieval.query, undefined, "file audit keeps raw text out by default");
  assert.equal(retrieval.block, undefined);
});

// ---- 6. non-human streams are not audited -------------------------------

test("child, synthetic, and non-exp messages produce no audit records", async () => {
  const child = await makePlugin({ rows: makeRows(1), parentID: "p1" });
  await say(child.hooks, "sChild", A, { messageID: "c1", text: "child" });
  assert.equal(child.audit.records.length, 0, "child session is not audited");

  const other = await makePlugin({ rows: makeRows(1) });
  await say(other.hooks, "sOther", "Verifier-Sisyphus", { messageID: "o1", text: "other" });
  assert.equal(other.audit.records.length, 0, "non-exp agent is not audited");

  const synthetic = await makePlugin({ rows: makeRows(1) });
  await say(synthetic.hooks, "sSyn", A, {
    messageID: "r1",
    text: "retry prompt",
    synthetic: true,
  });
  assert.equal(synthetic.audit.records.length, 0, "synthetic message is not audited");
});

// ---- 7. policy-off path stays legacy and still audits -------------------

test("policy off keeps the legacy retrieve URL and still audits one transform", async () => {
  const { hooks, fetchCalls, audit } = await makePlugin({
    rows: makeRows(2),
    env: { EXPERIENCE_POLICY_ENABLED: "0" },
  });

  await say(hooks, "sLegacy", A, { messageID: "mLegacy", text: "legacy task" });
  await transform(hooks, "sLegacy");

  const retrieveUrl = fetchCalls.find((call) => call.url.includes("/retrieve")).url;
  assert.ok(!retrieveUrl.includes("policy="), "policy-off (explicit) keeps the legacy path");
  assert.ok(retrieveUrl.includes("top_k=0"), "legacy request pins top_k=0");

  const retrieval = audit.records.find((record) => record.event === "chat.retrieve");
  const transformRecord = audit.records.find((record) => record.event === "system.transform");
  assert.ok(retrieval && transformRecord, "both audit records exist on the legacy path");
  assert.equal(retrieval.policy, undefined, "the legacy path carries no policy field");
  assert.equal(transformRecord.dbInjected, true);
  assert.notEqual(
    transformRecord.systemBeforeSHA256,
    transformRecord.systemAfterSHA256,
    "rows exist, so the prompt hash changes",
  );
});

// ---- 8. selected policy metadata is surfaced for audit ------------------

test("selected policy metadata is surfaced for audit and the policy path still writes one transform", async () => {
  const policyMeta = {
    policy: SELECTED_POLICY,
    ranker: "vector",
    reranker: null,
    degraded: false,
    model: "paraphrase-multilingual-MiniLM-L12-v2",
    threshold: 0.3,
    score_kind: "cross-encoder",
  };
  const rows = makeRows(2);

  // The service client exposes the selected policy metadata that the audit is
  // meant to consume (service.mjs: "the service response ... supplies the audit
  // meta (policy/ranker/reranker/degraded)").
  const { fetchImpl } = makeFetch({ rows, policyMeta });
  const detailed = await retrieveDetailed({
    query: "policy task",
    env: { EXPERIENCE_POLICY_ENABLED: "1" },
    fetchImpl,
  });
  assert.equal(detailed.meta.policy, SELECTED_POLICY);
  assert.equal(detailed.meta.policy, "baseline_budget", "the final policy is baseline_budget");
  assert.equal(detailed.meta.ranker, "vector");
  assert.equal(detailed.meta.reranker, null);
  assert.equal(detailed.meta.degraded, false);

  // With the flag on, the plugin sends the selected policy and the audit sink
  // still writes one retrieval + one transform with hashes taken from the
  // actual system array.
  const { hooks, fetchCalls, audit } = await makePlugin({
    rows,
    policyMeta,
    env: { EXPERIENCE_POLICY_ENABLED: "1" },
  });
  await say(hooks, "sPolicy", A, { messageID: "mPolicy", text: "policy task" });
  const system = await transform(hooks, "sPolicy");

  const retrieveUrl = fetchCalls.find((call) => call.url.includes("/retrieve")).url;
  assert.ok(retrieveUrl.includes(`policy=${SELECTED_POLICY}`), "the selected policy is sent");

  const retrieval = audit.records.find((record) => record.event === "chat.retrieve");
  const transformRecord = audit.records.find((record) => record.event === "system.transform");
  assert.ok(retrieval && transformRecord, "both audit records exist on the policy path");
  assert.equal(retrieval.retrievalCount, 2);
  assert.equal(transformRecord.retrievalCount, 2);
  assert.equal(transformRecord.dbInjected, true);
  assert.equal(transformRecord.systemBeforeSHA256, hashSystem(["BASE"]));
  assert.equal(transformRecord.systemAfterSHA256, hashSystem(system));
  assert.notEqual(
    transformRecord.systemBeforeSHA256,
    transformRecord.systemAfterSHA256,
    "the selected-policy block changes the prompt hash",
  );
});
