// Experience system audit: persisted retrieval-policy metadata.
//
// Run:
//   node --test tests/experience-audit/verify_policy_metadata.test.mjs
//   bun test tests/experience-audit/verify_policy_metadata.test.mjs
//
// Evidence class: SYNTHETIC. No live OpenCode process is started. This file
// imports the real plugin entry, drives its hooks with an in-process fake
// client/fetch, and inspects the real audit sink records the plugin produces.
//
// Contract under test (w22 audit gap):
//   - service.mjs attaches `rows.meta` with policy/ranker/reranker/degraded/
//     topK/maxRows/maxChars/model/threshold
//   - core.mjs persists those fields into BOTH the `chat.retrieve` and the
//     `system.transform` JSONL audit records when a policy is active
//   - the legacy (no-policy) path keeps its original shape: no policy field,
//     and model/threshold keep their previous fallbacks
//   - privacy defaults are unchanged: no raw query and no full prompt are
//     stored by default
//
// These assertions fail if core.mjs stops writing the metadata.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ExperienceSystemPlugin } from "../../.opencode/plugins/experience-system.js";
import {
  createFileAudit,
  createMemoryAudit,
} from "../../.opencode/plugins/experience-system/audit.mjs";
import { SELECTED_POLICY } from "../../.opencode/plugins/experience-system/service.mjs";

const A = "exp-system-agent";

// The nine metadata fields the task requires on both audit records.
const METADATA_FIELDS = [
  "policy",
  "ranker",
  "reranker",
  "degraded",
  "topK",
  "maxRows",
  "maxChars",
  "model",
  "threshold",
];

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

function makeFetch({ rows = [], policyMeta = null, retrieveStatus = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push({ url: String(url) });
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
      return jsonResponse(201, { ok: true, id: 1, status: "candidate" });
    }
    throw new Error(`unexpected URL in test: ${text}`);
  };
  return { fetchImpl, calls };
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

async function makePlugin(options = {}) {
  const { fetchImpl, calls } = makeFetch(options);
  const { client, gets, prompts } = makeClient();
  const audit = options.audit ?? createMemoryAudit();
  const hooks = await ExperienceSystemPlugin(
    { client, directory: "C:/work/project", serverUrl: new URL("http://127.0.0.1:4096") },
    {
      fetchImpl,
      env: options.env ?? {},
      log: () => {},
      audit,
      auditRaw: options.auditRaw,
    },
  );
  return { hooks, fetchCalls: calls, gets, prompts, audit };
}

async function say(hooks, sessionID, options = {}) {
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
      parts: [{ type: "text", text: options.text ?? "do the task" }],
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
      score: 0.9 - i * 0.01,
      trigger: `Lesson ${i}`,
      mistake: `Mistake ${i}`,
      action_text: `Action ${i}`,
    });
  }
  return rows;
}

// A complete active-policy response, shaped exactly like the Python service.
function activePolicyMeta() {
  return {
    policy: "rerank_crossencoder",
    ranker: "rerank",
    reranker: "cross-encoder/ms-marco-MiniLM-L-6-v2",
    degraded: false,
    model: "paraphrase-multilingual-MiniLM-L12-v2",
    threshold: 0.3,
    score_kind: "cross-encoder",
    top_k: 2,
    max_rows: 3,
    max_chars: 1200,
    count: 2,
  };
}

const POLICY_ENV = { EXPERIENCE_POLICY_ENABLED: "1" };

function retrievalRecord(audit) {
  return audit.records.find((record) => record.event === "chat.retrieve");
}

function transformRecord(audit) {
  return audit.records.find((record) => record.event === "system.transform");
}

function assertPolicyFields(record, expected, label) {
  assert.ok(record, `${label}: audit record exists`);
  for (const field of METADATA_FIELDS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(record, field),
      `${label}: persisted audit record is missing "${field}"`,
    );
  }
  assert.equal(record.policy, expected.policy, `${label}: policy`);
  assert.equal(record.ranker, expected.ranker, `${label}: ranker`);
  assert.equal(record.reranker, expected.reranker, `${label}: reranker`);
  assert.equal(record.degraded, expected.degraded, `${label}: degraded`);
  assert.equal(record.topK, expected.topK, `${label}: topK`);
  assert.equal(record.maxRows, expected.maxRows, `${label}: maxRows`);
  assert.equal(record.maxChars, expected.maxChars, `${label}: maxChars`);
  assert.equal(record.model, expected.model, `${label}: model`);
  assert.equal(record.threshold, expected.threshold, `${label}: threshold`);
}

// ---- 1. both records carry the policy metadata (memory sink) --------------

test("policy metadata is persisted on both retrieval and injection audit records", async () => {
  const { hooks, fetchCalls, audit } = await makePlugin({
    rows: makeRows(2),
    policyMeta: activePolicyMeta(),
    env: POLICY_ENV,
  });

  await say(hooks, "sPolicy", { messageID: "mPolicy", text: "policy task" });
  await transform(hooks, "sPolicy");

  const retrieveUrl = fetchCalls.find((call) => call.url.includes("/retrieve")).url;
  assert.ok(retrieveUrl.includes(`policy=${SELECTED_POLICY}`), "the selected policy is sent");

  const expected = {
    policy: "rerank_crossencoder",
    ranker: "rerank",
    reranker: "cross-encoder/ms-marco-MiniLM-L-6-v2",
    degraded: false,
    topK: 2,
    maxRows: 3,
    maxChars: 1200,
    model: "paraphrase-multilingual-MiniLM-L12-v2",
    threshold: 0.3,
  };

  assertPolicyFields(retrievalRecord(audit), expected, "chat.retrieve");
  assertPolicyFields(transformRecord(audit), expected, "system.transform");
});

// ---- 2. the JSONL file carries the same metadata --------------------------

test("the JSONL audit file persists policy metadata for both events", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "exp-policy-audit-"));
  const filePath = path.join(dir, "audit.jsonl");
  const audit = createFileAudit({ filePath });

  const { hooks } = await makePlugin({
    rows: makeRows(2),
    policyMeta: activePolicyMeta(),
    env: POLICY_ENV,
    audit,
  });

  await say(hooks, "sFile", { messageID: "mFile", text: "policy file task" });
  await transform(hooks, "sFile");

  const lines = fs.readFileSync(filePath, "utf8").trim().split("\n");
  assert.equal(lines.length, 2, "one JSONL record per event");

  const expected = {
    policy: "rerank_crossencoder",
    ranker: "rerank",
    reranker: "cross-encoder/ms-marco-MiniLM-L-6-v2",
    degraded: false,
    topK: 2,
    maxRows: 3,
    maxChars: 1200,
    model: "paraphrase-multilingual-MiniLM-L12-v2",
    threshold: 0.3,
  };

  const retrieval = JSON.parse(lines[0]);
  const transformParsed = JSON.parse(lines[1]);
  assert.equal(retrieval.event, "chat.retrieve");
  assert.equal(transformParsed.event, "system.transform");
  assertPolicyFields(retrieval, expected, "jsonl chat.retrieve");
  assertPolicyFields(transformParsed, expected, "jsonl system.transform");
});

// ---- 3. degradation is recorded honestly ----------------------------------

test("a degraded policy is persisted honestly: degraded true and reranker null", async () => {
  const degradedMeta = {
    ...activePolicyMeta(),
    policy: "hybrid_rrf",
    ranker: "rrf",
    reranker: null,
    degraded: true,
    model: null,
    threshold: 0.25,
    top_k: null,
    max_rows: 2,
    max_chars: 800,
  };

  const { hooks, audit } = await makePlugin({
    rows: makeRows(1),
    policyMeta: degradedMeta,
    env: POLICY_ENV,
  });

  await say(hooks, "sDegraded", { messageID: "mDegraded", text: "degraded task" });
  await transform(hooks, "sDegraded");

  const expected = {
    policy: "hybrid_rrf",
    ranker: "rrf",
    reranker: null,
    degraded: true,
    topK: null,
    maxRows: 2,
    maxChars: 800,
    // meta.model is null on this degraded response, so the record keeps the
    // existing message-model fallback instead of writing null.
    model: "test/test",
    threshold: 0.25,
  };

  assertPolicyFields(retrievalRecord(audit), expected, "degraded chat.retrieve");
  assertPolicyFields(transformRecord(audit), expected, "degraded system.transform");
});

// ---- 4. the legacy path keeps its current shape --------------------------

test("the legacy path persists no policy field and keeps the model/threshold fallback", async () => {
  // No policyMeta, policy flag off: the response is the legacy shape.
  const { hooks, fetchCalls, audit } = await makePlugin({
    rows: makeRows(2),
    env: { EXPERIENCE_POLICY_ENABLED: "0" },
  });

  await say(hooks, "sLegacy", { messageID: "mLegacy", text: "legacy task" });
  await transform(hooks, "sLegacy");

  const retrieveUrl = fetchCalls.find((call) => call.url.includes("/retrieve")).url;
  assert.ok(!retrieveUrl.includes("policy="), "legacy request carries no policy");
  assert.ok(retrieveUrl.includes("top_k=0"), "legacy request pins top_k=0");

  const retrieval = retrievalRecord(audit);
  const transformParsed = transformRecord(audit);
  assert.equal(retrieval.policy, undefined, "legacy retrieval has no policy field");
  assert.equal(transformParsed.policy, undefined, "legacy transform has no policy field");
  assert.equal(retrieval.model, "test/test", "legacy model keeps the message model label");
  assert.equal(retrieval.threshold, null, "legacy threshold keeps the option default");
});

// ---- 4b. legacy policy=null means no policy-only fields appear --------------

test("the legacy policy=null path carries none of the policy-only fields", async () => {
  const { hooks, audit } = await makePlugin({ rows: makeRows(1) });

  await say(hooks, "sLegacyShape", { messageID: "mLegacyShape", text: "legacy shape task" });
  await transform(hooks, "sLegacyShape");

  // When the service reports policy = null, core must not invent any of the
  // policy-only fields; only the original base fields stay.
  const policyOnlyFields = [
    "policy",
    "ranker",
    "reranker",
    "degraded",
    "topK",
    "maxRows",
    "maxChars",
  ];
  for (const [label, record] of [
    ["legacy chat.retrieve", retrievalRecord(audit)],
    ["legacy system.transform", transformRecord(audit)],
  ]) {
    assert.ok(record, `${label}: audit record exists`);
    for (const field of policyOnlyFields) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(record, field),
        false,
        `${label}: must not carry policy-only field "${field}"`
      );
    }
    assert.equal(record.model, "test/test", `${label}: model fallback`);
    assert.equal(record.threshold, null, `${label}: threshold default`);
  }
});

// ---- 5. privacy defaults are unchanged -----------------------------------

test("raw query and prompt stay out of the default audit even with policy metadata", async () => {
  const syntheticRawProbe = "synthetic policy query probe (not private)";
  const { hooks, audit } = await makePlugin({
    rows: makeRows(1),
    policyMeta: activePolicyMeta(),
    env: POLICY_ENV,
  });

  await say(hooks, "sPrivacy", { messageID: "mPrivacy", text: syntheticRawProbe });
  await transform(hooks, "sPrivacy");

  for (const record of audit.records) {
    assert.equal(record.rawIncluded, false, "rawIncluded defaults to false");
    assert.equal(record.query, undefined, "no raw query by default");
    assert.equal(record.block, undefined, "no raw prompt by default");
  }
  assert.ok(
    !JSON.stringify(audit.records).includes(syntheticRawProbe),
    "the raw probe must not appear in the default audit",
  );
});
