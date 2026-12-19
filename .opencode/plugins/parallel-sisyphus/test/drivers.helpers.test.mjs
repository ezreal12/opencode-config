// Unit tests for the pure helpers of the deterministic drivers (e2e/drivers/common.mjs). The drivers themselves need a real server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { E2E_MARKER, codeOfOutput, head, pluginLimits } from "../e2e/drivers/common.mjs";

test("pluginLimits injects the DEC1 audit_ignore workaround unless the driver sets its own", () => {
  assert.deepEqual(pluginLimits({ ack_timeout: 3000 }), { ack_timeout: 3000, audit_ignore: ["undefined/**"] });
  assert.deepEqual(pluginLimits({ audit_ignore: [] }), { audit_ignore: [] });
  assert.deepEqual(pluginLimits({ audit_ignore: ["x/**"] }), { audit_ignore: ["x/**"] });
  const a = pluginLimits({});
  const b = pluginLimits({});
  a.audit_ignore.push("changed");
  assert.deepEqual(b.audit_ignore, ["undefined/**"], "each call gets its own array");
});

test("the E2E marker is a non-empty text (the plugin needs it next to PS_E2E_EXPOSE_CORE)", () => {
  assert.equal(typeof E2E_MARKER, "string");
  assert.ok(E2E_MARKER.trim().length > 0);
});

test("codeOfOutput reads the [code] a ps_* error output starts with", () => {
  assert.equal(codeOfOutput("[out_of_scope] 볼 수 없는 대상이다."), "out_of_scope");
  assert.equal(codeOfOutput("  [too_long] x"), "too_long");
  assert.equal(codeOfOutput("reason=timeout"), null);
  assert.equal(codeOfOutput(undefined), null);
});

test("head folds white space and cuts", () => {
  assert.equal(head("a\n  b\tc", 100), "a b c");
  assert.equal(head("x".repeat(500), 10), "xxxxxxxxxx");
  assert.equal(head(null), "");
});
