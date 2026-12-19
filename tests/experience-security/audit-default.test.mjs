// Runtime proof that the default audit sink stores no raw query and no full
// prompt. Run: node --test tests/experience-security/audit-default.test.mjs
//
// It drives the real experience-system core with an in-memory audit sink, the
// same way tests/experience-plugin/plugin.test.mjs does. The default path must
// keep hashes, IDs, scores, and counts only. `auditRaw: true` is the only path
// that adds the raw query and the injected block, and that path is opt-in.

import test from "node:test";
import assert from "node:assert/strict";

import { createExperienceSystem } from "../../.opencode/plugins/experience-system/core.mjs";
import { createMemoryAudit } from "../../.opencode/plugins/experience-system/audit.mjs";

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

function makeFetch() {
  return async (url) => {
    const text = String(url);
    if (text.includes("/retrieve")) {
      return jsonResponse(200, { ok: true, count: 0, items: [] });
    }
    if (text.includes("/learn")) {
      return jsonResponse(201, { ok: true, id: 1, status: "candidate" });
    }
    throw new Error(`unexpected URL: ${text}`);
  };
}

function makeClient() {
  return {
    session: {
      async get(input) {
        return { data: { id: input.path.id } };
      },
      async promptAsync() {
        return {};
      },
    },
  };
}

async function run(options = {}) {
  const audit = createMemoryAudit();
  const created = createExperienceSystem({
    tool: fakeTool,
    client: makeClient(),
    directory: "C:/work/project",
    fetchImpl: makeFetch(),
    env: {},
    log: () => {},
    audit,
    ...(options.auditRaw !== undefined ? { auditRaw: options.auditRaw } : {}),
  });
  const hooks = created.hooks;

  await hooks["chat.message"](
    { sessionID: "s1", agent: "exp-system-agent", messageID: "m1" },
    {
      message: {
        id: "m1",
        sessionID: "s1",
        role: "user",
        time: { created: 1 },
        agent: "exp-system-agent",
        model: { providerID: "test", modelID: "test" },
      },
      parts: [
        { type: "text", text: "raw human query that must not be stored" },
      ],
    },
  );

  const output = { system: ["BASE"] };
  await hooks["experimental.chat.system.transform"](
    { sessionID: "s1", model: {} },
    output,
  );
  return { records: audit.records, output };
}

test("default audit stores hashes/IDs/scores only, never the raw query or prompt", async () => {
  const { records } = await run();
  assert.ok(records.length >= 2, `expected 2 audit records, got ${records.length}`);

  for (const record of records) {
    assert.equal(record.rawIncluded, false, "rawIncluded must default to false");
    for (const key of ["query", "block", "prompt", "system", "messages"]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(record, key),
        false,
        `forbidden raw key in default audit record: ${key}`,
      );
    }
  }

  const serialized = JSON.stringify(records);
  assert.equal(
    serialized.includes("raw human query"),
    false,
    "the raw human query text must not appear anywhere in the audit records",
  );
});

test("auditRaw:true is the only way the raw query and block are stored", async () => {
  const { records } = await run({ auditRaw: true });
  assert.ok(records.length >= 2, `expected 2 audit records, got ${records.length}`);
  assert.ok(
    records.some((record) => typeof record.query === "string"),
    "an opt-in record should carry the raw query",
  );
  assert.ok(
    records.some((record) => typeof record.block === "string"),
    "an opt-in record should carry the injected block",
  );
});
