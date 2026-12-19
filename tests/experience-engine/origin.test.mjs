// Focused test: the Verifier-Engine prompt path marks owner wake/event prompts as
// synthetic (with a wake origin) so the experience plugin never treats them as a
// human turn, while ordinary child task prompts stay untagged and are excluded by
// the child session's parentID instead.
//
// Run: bun test tests/experience-engine/origin.test.mjs
//
// The test drives the real modules, not a re-implementation:
//   - createInServerRuntime(...).prompt() produces the actual prompt body part.
//   - ExperienceSystemPlugin hooks consume that exact part.
// It also asserts the detector prefix equals the literal the Supervisor actually
// emits (core.mjs wakeText), so the marker cannot drift from its producer.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createInServerRuntime } from "../../.opencode/plugins/verifier-engine/runtime-inserver.mjs";
import { hasHumanText } from "../../.opencode/plugins/experience-system/core.mjs";
import { ExperienceSystemPlugin } from "../../.opencode/plugins/experience-system.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WAKE_HEADER = "[Verifier-Engine] events from your runs:";
const OWNER_WAKE_ORIGIN = "verifier-engine:owner-wake";
const AGENT = "exp-system-agent";

// ---- Verifier-Engine runtime under test -------------------------------------------------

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

function partOf(payload) {
  assert.ok(payload && payload.body && Array.isArray(payload.body.parts), "prompt body carries parts");
  assert.equal(payload.body.parts.length, 1, "one text part per prompt");
  return payload.body.parts[0];
}

// ---- Experience system under test (wire-level: records /retrieve and /learn) ------------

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

function makeExperience({ childSessionIDs = [] } = {}) {
  const children = new Set(childSessionIDs);
  const gets = [];
  const urls = [];
  const client = {
    session: {
      async get(input) {
        gets.push(input);
        const id = input.path.id;
        const info = { id };
        if (children.has(id)) info.parentID = `parent-of-${id}`;
        return { data: info };
      },
      async promptAsync() {
        return {};
      },
    },
  };
  const fetchImpl = async (url) => {
    const text = String(url);
    urls.push(text);
    if (text.includes("/retrieve")) return jsonResponse(200, { ok: true, count: 0, items: [] });
    if (text.includes("/learn")) return jsonResponse(201, { ok: true, id: 1, status: "candidate" });
    throw new Error(`unexpected URL in test: ${text}`);
  };
  return { client, fetchImpl, gets, urls };
}

async function makeExperiencePlugin(options = {}) {
  const { client, fetchImpl, gets, urls } = makeExperience(options);
  const hooks = await ExperienceSystemPlugin(
    { client, directory: "C:/work/project", serverUrl: new URL("http://127.0.0.1:4096") },
    { fetchImpl, env: {}, log: () => {} },
  );
  return { hooks, gets, urls };
}

// Feed one prompt part into the real experience chat.message hook as if the part
// had arrived as a user message for `sessionID`.
async function driveChat(hooks, sessionID, parts) {
  const messageID = "m1";
  await hooks["chat.message"](
    { sessionID, agent: AGENT, messageID },
    {
      message: {
        id: messageID,
        sessionID,
        role: "user",
        time: { created: 1 },
        agent: AGENT,
        model: { providerID: "test", modelID: "test" },
      },
      parts,
    },
  );
}

const retrieves = (urls) => urls.filter((u) => u.includes("/retrieve")).length;

// ---- Tests ------------------------------------------------------------------------------

test("owner wake prompt is marked synthetic with the wake origin", async () => {
  const { runtime, calls } = makeRuntime();
  const wakeText = `${WAKE_HEADER}\n#1 run1 done (12:00:01)\nDo not process a #seq twice. Continue with vs_wait or vs_view.`;

  await runtime.prompt("ses_owner", wakeText, { agent: AGENT, messageID: "msg_wake" });

  assert.equal(calls.length, 1, "one promptAsync call");
  const part = partOf(calls[0]);
  assert.equal(part.type, "text");
  assert.equal(part.text, wakeText, "the wake text is unchanged");
  assert.equal(part.synthetic, true, "the owner wake part must be synthetic");
  assert.deepEqual(part.metadata, { origin: OWNER_WAKE_ORIGIN }, "the wake origin is recorded");
  assert.equal(hasHumanText([part]), false, "the experience detector must skip the wake");
});

test("ordinary child task prompt stays untagged human text", async () => {
  const { runtime, calls } = makeRuntime();
  const childText =
    "[task w01] wave 1 · profile write · run run1\n" +
    "[done_when] implement the change\n" +
    "[write_scope] src/**\n" +
    "body";

  await runtime.prompt("ses_child", childText, { agent: AGENT, messageID: "msg_child" });

  const part = partOf(calls[0]);
  assert.equal(part.text, childText);
  assert.equal(part.synthetic, undefined, "a child task prompt must not be synthetic");
  assert.equal(part.metadata, undefined, "a child task prompt must not carry a wake origin");
  assert.equal(hasHumanText([part]), true, "a child task prompt stays untagged (human-shaped)");
});

test("explicit synthetic/origin options mark the part", async () => {
  const { runtime, calls } = makeRuntime();

  await runtime.prompt("ses_a", "explicit synthetic", { synthetic: true });
  const syntheticPart = partOf(calls[0]);
  assert.equal(syntheticPart.synthetic, true, "the synthetic option sets the flag");

  await runtime.prompt("ses_b", "explicit origin", { origin: "caller:test" });
  const originPart = partOf(calls[1]);
  assert.deepEqual(originPart.metadata, { origin: "caller:test" }, "the origin option is recorded");
  assert.equal(originPart.synthetic, undefined, "an origin-only call does not set synthetic by itself");
});

test("the detected wake header matches the real Supervisor producer (core.mjs)", () => {
  const core = fs.readFileSync(
    path.join(REPO_ROOT, ".opencode", "plugins", "verifier-engine", "core.mjs"),
    "utf8",
  );
  assert.ok(
    core.includes(`["${WAKE_HEADER}"]`),
    "core.mjs wakeText must emit the exact header the runtime detects",
  );
});

test("owner wake part is excluded at the experience layer by the synthetic marker", async () => {
  const { hooks, gets, urls } = await makeExperiencePlugin(); // ses_owner is top-level
  const { runtime, calls } = makeRuntime();

  await runtime.prompt("ses_owner", `${WAKE_HEADER}\n#1 run1 done`, { agent: AGENT });
  const part = partOf(calls[0]);
  assert.equal(part.synthetic, true);

  await driveChat(hooks, "ses_owner", [part]);

  assert.equal(gets.length, 0, "a synthetic wake is rejected before any parentID lookup");
  assert.equal(retrieves(urls), 0, "a synthetic wake must not retrieve experiences");
});

test("child session prompt is excluded at the experience layer by parentID", async () => {
  const { hooks, gets, urls } = await makeExperiencePlugin({ childSessionIDs: ["ses_child"] });
  const { runtime, calls } = makeRuntime();

  await runtime.prompt("ses_child", "[task w01] wave 1 · profile write · run run1\nbody", {
    agent: AGENT,
  });
  const part = partOf(calls[0]);
  assert.equal(part.synthetic, undefined, "the child part is untagged");

  await driveChat(hooks, "ses_child", [part]);

  assert.equal(gets.length, 1, "the parentID lookup runs on the untagged child part");
  assert.equal(retrieves(urls), 0, "the child session must not retrieve experiences");
});
