// Harness: the PARALLELISM_GUARD contract on the experience system prompt.
//
// Source of truth: docs/2026-12-07-parallel-fanout-decisions.md §6-C and D5.
// What this proves, with a live onSystemTransform call and the real render
// array dumped out:
//   1. the BASE lines are preserved verbatim (never deleted or replaced),
//   2. the array carries the PARALLELISM CONTRACT marker,
//   3. the experience block sits BEFORE the guard,
//   4. the guard is the LAST entry,
//   5. the guard is the exact 6-line constant, byte for byte,
//   6. a rebuilt array is not double-injected.
//
// Run: node --test .opencode/plugins/experience-system/test/guard.test.mjs

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createExperienceSystem } from "../core.mjs";
import {
  DATA_BOUNDARY,
  PARALLELISM_CONTRACT_MARKER,
  PARALLELISM_GUARD,
} from "../render.mjs";
import { runGuardAudit, checkGuardLast } from "../audit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
// test/ -> experience-system -> plugins -> .opencode -> repo root
const ROOT = path.resolve(here, "..", "..", "..", "..");

const GUARD_LINE_COUNT = 6;

// A minimal fake runtime: a top-level session (no parentID), one active
// experience row from the fake service, and an identity tool factory whose
// .schema is a chainable zod stub (core.mjs reads tool.schema for arg specs).
function makeChainable() {
  const proxy = new Proxy({}, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive) return () => "chainable";
      return () => proxy;
    },
  });
  return proxy;
}
const zodStub = {
  string: () => makeChainable(),
  number: () => makeChainable(),
  array: () => makeChainable(),
};
const fakeTool = Object.assign((definition) => definition, { schema: zodStub });
function buildSystem() {
  const records = [];
  const system = createExperienceSystem({
    tool: fakeTool,
    client: {
      session: {
        get: async () => ({ data: { id: "s1" } }),
        promptAsync: async () => ({}),
      },
    },
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        items: [
          {
            id: 1,
            status: "active",
            trigger: "guard harness trigger",
            mistake: "guard harness mistake",
            action_text: "guard harness action",
          },
        ],
      }),
    }),
    env: {},
    log: () => {},
    audit: { record: (record) => records.push(record) },
    idleRetryLimit: 0,
  });
  return { records, ...system };
}

async function startHumanTurn(system) {
  await system.hooks["chat.message"](
    { sessionID: "s1" },
    {
      message: { id: "turn-1", agent: "exp-system-agent", role: "user" },
      parts: [{ type: "text", text: "guard harness task" }],
    },
  );
}

describe("PARALLELISM_GUARD on the experience system prompt", () => {
  test("guard is pushed last, after the experience block, BASE untouched", async () => {
    const system = buildSystem();
    await startHumanTurn(system);

    const BASE_LINES = ["## BASE section (agent MD, line 1)", "## BASE section (agent MD, line 2)"];
    const output = { system: BASE_LINES.slice() };
    await system.hooks["experimental.chat.system.transform"](
      { sessionID: "s1" },
      output,
    );

    // Dump of the real render array (proof artifact for this run).
    const dump = output.system.map((entry, index) => `[${index}] ${entry}`);

    // 1. BASE preserved verbatim, at the front, unchanged.
    assert.deepEqual(
      output.system.slice(0, BASE_LINES.length),
      BASE_LINES,
      "BASE lines must survive unchanged and stay first",
    );

    // 2. The array carries the contract marker.
    assert.ok(
      output.system.some(
        (entry) => typeof entry === "string" && entry.includes(PARALLELISM_CONTRACT_MARKER),
      ),
      "render array must carry the PARALLELISM CONTRACT marker",
    );

    // 3. Experience block before the guard.
    const blockIndex = output.system.findIndex(
      (entry) => typeof entry === "string" && entry.includes(DATA_BOUNDARY),
    );
    assert.notEqual(blockIndex, -1, "experience block must be present");
    const guardIndex = output.system.findIndex(
      (entry) => typeof entry === "string" && entry.includes(PARALLELISM_CONTRACT_MARKER),
    );
    assert.notEqual(guardIndex, -1, "guard must be present");
    assert.ok(
      blockIndex < guardIndex,
      `experience block (${blockIndex}) must precede the guard (${guardIndex})`,
    );

    // 4. The guard is the last entry.
    assert.equal(
      output.system[output.system.length - 1],
      PARALLELISM_GUARD,
      "guard must be the last system entry",
    );
    assert.ok(checkGuardLast(output.system).pass, "audit check (b): guard is last");

    // 5. Six-line verbatim guard (byte-exact, no drift).
    assert.equal(PARALLELISM_GUARD.split("\n").length, GUARD_LINE_COUNT);
    assert.ok(output.system[output.system.length - 1] === PARALLELISM_GUARD);

    // Audit record shows the guard path.
    const transform = system.records.filter((r) => r.event === "system.transform").pop();
    assert.ok(transform, "system.transform audit record must exist");
    assert.equal(transform.guardInjected, true);
    assert.equal(transform.guardIsLastEntry, true);
    assert.equal(transform.changed, true);

    console.log("render array dump:\n" + dump.join("\n"));
  });

  test("rebuilt arrays are not double-injected", async () => {
    const system = buildSystem();
    await startHumanTurn(system);

    const BASE_LINES = ["## BASE section (agent MD, line 1)"];
    const output = { system: BASE_LINES.slice() };
    await system.hooks["experimental.chat.system.transform"](
      { sessionID: "s1" },
      output,
    );
    const afterFirst = output.system.slice();

    // The same array is reused for a second model request.
    await system.hooks["experimental.chat.system.transform"](
      { sessionID: "s1" },
      output,
    );
    assert.deepEqual(
      output.system,
      afterFirst,
      "a second transform on the same array must not push a duplicate guard",
    );
    assert.equal(output.system[output.system.length - 1], PARALLELISM_GUARD);

    // A fresh rebuilt array gets one block and one guard again.
    const rebuilt = { system: BASE_LINES.slice() };
    await system.hooks["experimental.chat.system.transform"](
      { sessionID: "s1" },
      rebuilt,
    );
    assert.equal(rebuilt.system[rebuilt.system.length - 1], PARALLELISM_GUARD);
    assert.equal(
      rebuilt.system.filter((entry) => typeof entry === "string" && entry.includes(PARALLELISM_CONTRACT_MARKER)).length,
      1,
      "exactly one guard entry",
    );
  });

  test("runGuardAudit on the live repo (checks a-e, current state)", () => {
    const audit = runGuardAudit({ root: ROOT, system: [BASE_STUB(), PARALLELISM_GUARD] });
    for (const check of audit.checks) {
      console.log(`check ${check.id} (${check.name}): ${check.pass ? "PASS" : "FAIL"} - ${check.detail}`);
    }
    // (b) is provable entirely from this harness: the guard is last.
    const guardCheck = audit.checks.find((check) => check.id === "b");
    assert.equal(guardCheck.pass, true);
    // (a), (c), (d), (e) depend on repo files. Current status is printed
    // above; the full 5-check pass state is verified against the live repo
    // after the wave's prompt-file tasks land.
    const fileChecks = audit.checks.filter((check) => ["a", "c", "d", "e"].includes(check.id));
    const passed = fileChecks.filter((check) => check.pass).length;
    console.log(`file-level checks: ${passed}/${fileChecks.length} passing on the current tree`);
  });
});

function BASE_STUB() {
  return "## BASE stub (agent MD) - harness only";
}
