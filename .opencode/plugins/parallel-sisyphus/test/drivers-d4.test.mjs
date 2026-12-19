// D4 driver source guard (FIX8): every step that proves a checklist item carries the item tag, so driver-items.json lists real
// evidence for it. The driver itself needs a real server (node e2e/drivers/d4.mjs); this test only reads its source.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const src = fs.readFileSync(fileURLToPath(new URL("../e2e/drivers/d4.mjs", import.meta.url)), "utf8");

/** name -> tags of every env.step("name", ["A","B"], ...) */
function steps() {
  const out = new Map();
  for (const m of src.matchAll(/env\.step\("((?:[^"\\]|\\.)*)",\s*(\[[^\]]*\])?/g)) out.set(m[1], m[2] ? JSON.parse(m[2]) : []);
  return out;
}

test("D4 FIX8: each of K7a, W2, W5, W7, W8, X1 is tagged on at least one step", () => {
  const tags = new Set([...steps().values()].flat());
  for (const id of ["K7a", "W2", "W5", "W7", "W8", "X1"]) assert.ok(tags.has(id), `no D4 step carries the tag ${id}`);
});

test("D4 FIX8: the pre-existing steps for W2/W5/W7/W8/X1 are tagged", () => {
  const byStart = (prefix) => [...steps()].find(([name]) => name.startsWith(prefix));
  const expect = {
    "path normalization at plan time": "W7",
    "write profile:": "W2",
    "read profile:": "W2",
    "the allow list reaches the journal/DB": "W5",
    "fork + token proof": "X1",
    "the guard on a fork of a PS child": "W8",
  };
  for (const [prefix, tag] of Object.entries(expect)) {
    const hit = byStart(prefix);
    assert.ok(hit, `step "${prefix}..." not found`);
    assert.ok(hit[1].includes(tag), `step "${prefix}..." lacks the tag ${tag}: ${JSON.stringify(hit[1])}`);
  }
});

test("D4 FIX8: the driver never logs the server password", () => {
  assert.ok(!/console\.log\([^)]*PASSWORD/.test(src));
});
