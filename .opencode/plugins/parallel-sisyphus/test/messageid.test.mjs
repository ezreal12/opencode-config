import { test } from "node:test";
import assert from "node:assert/strict";
import { makeMessageID, isMessageID, isStrictMessageID } from "../messageid.mjs";

const fixedRand = () => 0; // always base62 digit "0"
const seq = (values) => { let i = 0; return () => values[i++ % values.length]; };

test("makeMessageID produces the server shape: msg_ + 12 hex + 14 base62", () => {
  const id = makeMessageID(1_800_000_000_000, fixedRand);
  assert.match(id, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.equal(id.length, 30);
});

test("the 12 hex digits encode time*4096+counter exactly like the server (known literals)", () => {
  // Expected values computed independently with Python: hex((ms*4096 + counter) & (2**48-1)).
  // 1_700_000_000_000 is used by no other test, so the same-millisecond counter starts fresh at 1.
  const first = makeMessageID(1_700_000_000_000, fixedRand);
  const second = makeMessageID(1_700_000_000_000, fixedRand);
  assert.equal(first.slice(4, 16), "bcfe56800001");
  assert.equal(second.slice(4, 16), "bcfe56800002");
});

test("base62 suffix comes only from the injected rand()", () => {
  const rand = seq([0, 0.5, 61 / 62 + 0.001]);
  const id = makeMessageID(1_800_000_000_000, rand);
  const tail = id.slice(16);
  assert.equal(tail[0], "0");
  assert.equal(tail[1], "V"); // index 31 -> 'V'
  assert.equal(tail[2], "z"); // index 61 -> 'z'
  assert.equal(tail.length, 14);
});

test("rand() returning exactly 1 never indexes past 'z'", () => {
  const id = makeMessageID(1_800_000_000_000, () => 1);
  assert.match(id, /^msg_[0-9a-f]{12}z{14}$/);
});

test("ids ascend with increasing time and within the same millisecond", () => {
  const ids = [];
  for (const t of [1_800_000_000_000, 1_800_000_000_000, 1_800_000_000_000, 1_800_000_000_001, 1_800_000_005_000]) {
    ids.push(makeMessageID(t, () => 0.99));
  }
  const sorted = [...ids].sort();
  assert.deepEqual(ids, sorted);
  assert.equal(new Set(ids).size, ids.length);
});

test("rejects a non-finite or negative time and a bad rand()", () => {
  assert.throws(() => makeMessageID(Number.NaN, fixedRand), TypeError);
  assert.throws(() => makeMessageID(-1, fixedRand), TypeError);
  assert.throws(() => makeMessageID(1.5e12, "x"), TypeError);
  assert.throws(() => makeMessageID(1.5e12, () => Number.NaN), TypeError);
  assert.throws(() => makeMessageID(1.5e12, () => -0.1), TypeError);
});

test("isMessageID accepts everything the server accepts: any string starting with msg", () => {
  assert.equal(isMessageID(makeMessageID(1_800_000_000_000, fixedRand)), true);
  for (const ok of ["msg", "msg_", "msg_PS_12_hello", "msg_a b/c?d", `msg_${"x".repeat(500)}`]) assert.equal(isMessageID(ok), true, ok);
});

test("isMessageID rejects what the server rejects (G24 Q1b)", () => {
  for (const bad of ["abc123", "", "MSG_abc", "ses_abc", " msg_x", 42, null, undefined, {}]) assert.equal(isMessageID(bad), false, String(bad));
});

test("isStrictMessageID is true for our ids only", () => {
  assert.equal(isStrictMessageID(makeMessageID(1_800_000_123_456, () => 0.3)), true);
  assert.equal(isStrictMessageID("msg_PS_12_hello"), false);
  assert.equal(isStrictMessageID("msg_3185c5000001" + "0".repeat(13)), false);
});

test("fractional milliseconds are floored, never rounded up", () => {
  const a = makeMessageID(1_600_000_000_999.9, () => 0);
  const b = makeMessageID(1_600_000_000_999, () => 0);
  assert.equal(a.slice(4, 16).slice(0, 10), b.slice(4, 16).slice(0, 10)); // same millisecond bucket (only the counter differs)
});
