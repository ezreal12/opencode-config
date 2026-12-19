// FIX10 (checklist K6e, design 5.24.6): the level >= 2 escalation sentence names the conducting child by its Task id,
// never by a session id.
import test from "node:test";
import assert from "node:assert/strict";
import { createEscalation } from "../escalation.mjs";
import { createHarness, T, startRun, sidOf } from "./fake-runtime.mjs";

const LIMITS = { escalate_after: 120_000 };
const SES_A = "ses_aaaaaaaaaaaaTbiJWgLxxxxxxxxxxxx";
const SES_P = "ses_e439e04c9ffeTbiJWgLyyyyyyyyyyyy";
const SES_PP = "ses_bbbbbbbbbbbbTbiJWgLzzzzzzzzzzzz";
const LABELS = { [SES_A]: "m", [SES_P]: "a", [SES_PP]: "root" };

const cause = (extra = {}) => ({
  key: { run: "run17", seq: 622 }, kind: "blocked", owner: SES_A, ownerParent: SES_P, ancestors: [SES_PP],
  task: "run17:h1", ownerLabel: "m", t: 0, ...extra,
});

test("level 2 sentence carries the Task id of the conducting child, not its session id", () => {
  const esc = createEscalation({ limits: LIMITS, labelOf: (sid) => LABELS[sid] });
  esc.track(cause());
  const [l1] = esc.due(120_000);
  const [l2] = esc.due(240_000);
  assert.equal(l1.level, 1);
  assert.equal(l1.summary, "m의 하위에서 미해결 1건: run17:h1 막힘 2분째");
  assert.equal(l2.level, 2);
  assert.equal(l2.summary, "a의 하위에서 미해결 1건: run17:h1 막힘 4분째");
  assert.doesNotMatch(l2.summary, /ses_/);
});

test("level 1 text is unchanged with or without a resolver", () => {
  const withResolver = createEscalation({ limits: LIMITS, labelOf: (sid) => LABELS[sid] });
  const without = createEscalation({ limits: LIMITS });
  withResolver.track(cause());
  without.track(cause());
  assert.equal(withResolver.due(120_000)[0].summary, without.due(120_000)[0].summary);
  assert.equal(without.due(120_000).length, 0);
});

test("a session the resolver does not know falls back to the id (resolver returning nothing, or no resolver)", () => {
  for (const labelOf of [() => undefined, () => null, () => "", undefined]) {
    const esc = createEscalation({ limits: LIMITS, labelOf });
    esc.track(cause());
    esc.due(120_000);
    const [l2] = esc.due(240_000);
    assert.match(l2.summary, /^ses_/, String(labelOf));
  }
});

test("the sentence never carries grandchild text: only Task id label, kind, #seq/minutes", () => {
  const esc = createEscalation({ limits: LIMITS, labelOf: (sid) => LABELS[sid] });
  esc.track(cause({ task: "run17:h1" }));
  esc.due(120_000);
  const [l2] = esc.due(240_000);
  assert.equal(l2.summary, "a의 하위에서 미해결 1건: run17:h1 막힘 4분째");
  assert.doesNotMatch(l2.summary, /need a decision|deep problem|SECRET/);
});

test("core: three-level chain, the level 2 event note, wake text and toast name the Task id of the conducting child", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")], { budget: { max_depth: 3 } });
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("m", { profile: "orchestrate", write_scope: ["src/x/**"] }), T("n")], {}, a);
  const m = sidOf(h, run2, "m");
  const run3 = await startRun(h, [T("x"), T("y")], {}, m);
  await h.core.report(sidOf(h, run3, "x"), { kind: "blocked", text: "GRANDCHILD-SECRET-TEXT" });
  await h.advance(125_000, 5_000);
  await h.advance(120_000, 5_000);
  const events = h.journal.all().filter((e) => e.kind === "signal" && e.signal === "subtree_unresolved" && !/정체/.test(e.note));
  assert.equal(events.length, 2);
  const [l1, l2] = events;
  assert.match(l1.note, /^m의 하위에서 미해결 1건:/);
  assert.match(l2.note, /^a의 하위에서 미해결 1건:/);
  for (const e of events) {
    assert.doesNotMatch(e.note, /ses_/);
    assert.doesNotMatch(e.note, /GRANDCHILD-SECRET-TEXT/);
  }
  const top = h.fake.toasts().filter((t) => /reached the top/.test(t));
  assert.equal(top.length, 1);
  assert.match(top[0], /: a의 하위에서 미해결 1건: run3:x 막힘/);
  assert.doesNotMatch(top[0], /GRANDCHILD-SECRET-TEXT/);
});
