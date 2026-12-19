import { test } from "node:test";
import assert from "node:assert/strict";
import { createEscalation } from "../escalation.mjs";

const SEC = 1000;
const LIMITS = { escalate_after: 120_000 };
const key = (run, seq) => ({ run, seq });

// One cause: owner A (child of P, which is a child of PP, which is top-level).
const cause = (extra = {}) => ({
  key: key("r1", 5), kind: "question", owner: "A", ownerParent: "P", ancestors: ["PP"], task: "c1", t: 0, ...extra,
});
const fresh = (opts = {}) => createEscalation({ limits: LIMITS, ...opts });

// ---- what can be escalated -----------------------------------------------------------------------------------------

test("every escalatable kind is tracked", () => {
  const esc = fresh();
  const kinds = ["question", "blocked", "conflict", "stalled", "failed", "timeout", "ended_without_report", "errored_final",
    "interrupted", "agent_mismatch", "permission_pending", "scope_violation", "budget_exceeded", "ask_unanswered"];
  kinds.forEach((kind, i) => assert.equal(esc.track(cause({ key: key("r1", i + 1), kind })), true, kind));
});

test("normal flow and subtree_unresolved itself are never tracked", () => {
  const esc = fresh();
  for (const kind of ["done", "run_done", "reply", "progress", "message", "info", "subtree_unresolved", "budget_warn", "", undefined]) {
    assert.equal(esc.track(cause({ kind })), false, String(kind));
  }
  assert.deepEqual(esc.due(10 * 60 * SEC), []);
});

test("a cause whose owner has no parent (top level) is not tracked", () => {
  const esc = fresh();
  assert.equal(esc.track(cause({ ownerParent: undefined })), false);
  assert.equal(esc.track(cause({ ownerParent: null })), false);
});

test("tracking the same {run,seq} twice is ignored, and the same seq in another run is a different cause", () => {
  const esc = fresh();
  assert.equal(esc.track(cause()), true);
  assert.equal(esc.track(cause({ t: 50_000 })), false);
  assert.equal(esc.track(cause({ key: key("r2", 5) })), true);
  assert.equal(esc.due(120_000).length, 2);
});

test("a malformed key is a programming error", () => {
  const esc = fresh();
  assert.throws(() => esc.track(cause({ key: undefined })), TypeError);
  assert.throws(() => esc.track(cause({ key: { run: "r1" } })), TypeError);
  assert.throws(() => esc.track(cause({ t: "now" })), TypeError);
});

// ---- the 120 second clock ------------------------------------------------------------------------------------------------

test("nothing is due before escalate_after, and the cause rises once it is reached", () => {
  const esc = fresh();
  esc.track(cause());
  assert.deepEqual(esc.due(119_999), []);
  const due = esc.due(120_000);
  assert.equal(due.length, 1);
  assert.deepEqual(due[0].key, key("r1", 5));
  assert.equal(due[0].level, 1);
  assert.equal(due[0].to, "P");
});

test("the summary names the child task, the kind and the minutes, in Korean, within 120 characters", () => {
  const esc = fresh();
  esc.track(cause({ ownerLabel: "A" }));
  const [item] = esc.due(120_000);
  assert.equal(item.summary, "A의 하위에서 미해결 1건: c1 질문 2분째");
  const long = fresh();
  long.track(cause({ ownerLabel: "긴이름".repeat(50), task: "😀".repeat(50) }));
  const [big] = long.due(120_000);
  assert.ok(Array.from(big.summary).length <= 120);
  assert.match(big.summary, /😀/u);
});

test("limits.escalate_after changes the delay", () => {
  const esc = createEscalation({ limits: { escalate_after: 1000 } });
  esc.track(cause());
  assert.equal(esc.due(999).length, 0);
  assert.equal(esc.due(1000).length, 1);
});

test("a cause rises once per level: asking again right away returns nothing", () => {
  const esc = fresh();
  esc.track(cause());
  assert.equal(esc.due(120_000).length, 1);
  assert.deepEqual(esc.due(120_001), []);
  assert.deepEqual(esc.due(200_000), []);
});

test("a very late due() still raises only one level, and the next level waits a full period from that moment", () => {
  const esc = fresh();
  esc.track(cause());
  const first = esc.due(1_000_000);
  assert.deepEqual(first.map((d) => [d.level, d.to]), [[1, "P"]]);
  assert.deepEqual(esc.due(1_000_001), []);
  assert.deepEqual(esc.due(1_119_999), []);
  assert.deepEqual(esc.due(1_120_000).map((d) => [d.level, d.to]), [[2, "PP"]]);
});

// ---- climbing ----------------------------------------------------------------------------------------------------------------

test("it climbs one parent at a time and stops at the top", () => {
  const esc = fresh();
  esc.track(cause());
  const l1 = esc.due(120_000);
  const l2 = esc.due(240_000);
  const l3 = esc.due(360_000);
  assert.deepEqual(l1.map((d) => [d.level, d.to, d.top]), [[1, "P", false]]);
  assert.deepEqual(l2.map((d) => [d.level, d.to, d.top]), [[2, "PP", true]]);
  assert.deepEqual(l3, []);
  assert.deepEqual(esc.due(10_000_000), []);
});

test("without further ancestors the first level is also the top", () => {
  const esc = fresh();
  esc.track(cause({ ancestors: undefined }));
  assert.deepEqual(esc.due(120_000).map((d) => [d.to, d.top]), [["P", true]]);
  assert.deepEqual(esc.due(10_000_000), []);
});

test("parentOf(session) extends the chain above the ancestors given to track", () => {
  const parents = { PP: "PPP", PPP: null };
  const esc = createEscalation({ limits: LIMITS, parentOf: (sid) => parents[sid] ?? null });
  esc.track(cause());
  assert.equal(esc.due(120_000)[0].to, "P");
  assert.equal(esc.due(240_000)[0].to, "PP");
  const l3 = esc.due(360_000);
  assert.deepEqual(l3.map((d) => [d.to, d.top]), [["PPP", true]]);
});

test("parentOf alone can supply the whole chain above ownerParent", () => {
  const esc = createEscalation({ limits: LIMITS, parentOf: (sid) => ({ P: "PP" })[sid] ?? null });
  esc.track(cause({ ancestors: undefined }));
  assert.deepEqual(esc.due(120_000).map((d) => [d.to, d.top]), [["P", false]]);
  assert.deepEqual(esc.due(240_000).map((d) => [d.to, d.top]), [["PP", true]]);
});

test("a cycle in parentOf cannot loop forever", () => {
  const esc = createEscalation({ limits: LIMITS, parentOf: (sid) => (sid === "PP" ? "P" : null) });
  esc.track(cause());
  for (let t = 120_000; t < 10_000_000; t += 120_000) esc.due(t);
  assert.ok(true);
});

// ---- resolve ---------------------------------------------------------------------------------------------------------------------

test("a resolved cause never rises", () => {
  const esc = fresh();
  esc.track(cause());
  assert.equal(esc.resolve(key("r1", 5), "answer"), true);
  assert.deepEqual(esc.due(10_000_000), []);
});

test("resolving after the first rise stops the climb", () => {
  const esc = fresh();
  esc.track(cause());
  assert.equal(esc.due(120_000).length, 1);
  assert.equal(esc.resolve(key("r1", 5), "retry"), true);
  assert.deepEqual(esc.due(240_000), []);
});

test("resolve returns false for an unknown or already resolved key", () => {
  const esc = fresh();
  esc.track(cause());
  assert.equal(esc.resolve(key("r9", 1), "answer"), false);
  assert.equal(esc.resolve(key("r1", 5), "answer"), true);
  assert.equal(esc.resolve(key("r1", 5), "answer"), false);
});

test("open() lists unresolved causes with how far each has risen", () => {
  const esc = fresh();
  esc.track(cause());
  esc.track(cause({ key: key("r1", 6), kind: "blocked" }));
  esc.resolve(key("r1", 6), "answer");
  esc.due(120_000);
  assert.deepEqual(esc.open().map((c) => [c.key.seq, c.kind, c.level]), [[5, "question", 1]]);
});

// ---- pausing the clock --------------------------------------------------------------------------------------------------------------

test("time while the owner is paused does not count", () => {
  const esc = fresh();
  esc.track(cause());
  esc.pauseClock("A", 30_000);
  esc.resumeClock("A", 90_000);
  assert.deepEqual(esc.due(179_999), []); // 179.999 - 60 paused = 119.999
  assert.equal(esc.due(180_000).length, 1);
});

test("the clock stays stopped while the pause is still open", () => {
  const esc = fresh();
  esc.track(cause());
  esc.pauseClock("A", 30_000);
  assert.deepEqual(esc.due(10_000_000), []);
  esc.resumeClock("A", 10_000_000);
  assert.deepEqual(esc.due(10_000_000 + 89_999), []);
  assert.equal(esc.due(10_000_000 + 90_000).length, 1);
});

test("a pause of the child task stops the clock too", () => {
  const esc = fresh();
  esc.track(cause());
  esc.pauseClock("c1", 0);
  esc.resumeClock("c1", 100_000);
  assert.deepEqual(esc.due(219_999), []);
  assert.equal(esc.due(220_000).length, 1);
});

test("a pause that began before the cause was tracked counts only from the cause's own start", () => {
  const esc = fresh();
  esc.pauseClock("A", 0);
  esc.track(cause({ t: 10_000 }));
  esc.resumeClock("A", 40_000);
  assert.deepEqual(esc.due(159_999), []); // 40s -> 159.999 = 119.999 running
  assert.equal(esc.due(160_000).length, 1);
});

test("a pause of someone else does not matter", () => {
  const esc = fresh();
  esc.track(cause());
  esc.pauseClock("B", 0);
  assert.equal(esc.due(120_000).length, 1);
});

test("a pause with an about-key stops only that cause", () => {
  const esc = fresh();
  esc.track(cause());
  esc.track(cause({ key: key("r1", 6), kind: "blocked" }));
  esc.pauseClock("A", 0, { reason: "ask", key: key("r1", 5) });
  const due = esc.due(120_000);
  assert.deepEqual(due.map((d) => d.key.seq), [6]);
  esc.resolve(key("r1", 6), "answer");
  esc.resumeClock("A", 130_000, { reason: "ask", key: key("r1", 5) });
  assert.deepEqual(esc.due(249_999), []);
  assert.deepEqual(esc.due(250_000).map((d) => d.key.seq), [5]);
});

test("two overlapping pauses are not subtracted twice", () => {
  const esc = fresh();
  esc.track(cause());
  esc.pauseClock("A", 10_000, { reason: "pause" });
  esc.pauseClock("A", 20_000, { reason: "ask", key: key("r1", 5) });
  esc.resumeClock("A", 40_000, { reason: "pause" });
  esc.resumeClock("A", 50_000, { reason: "ask", key: key("r1", 5) });
  // paused 10s..50s = 40s once; running = t - 40s
  assert.deepEqual(esc.due(159_999), []);
  assert.equal(esc.due(160_000).length, 1);
});

test("resume must match the pause exactly; an unmatched resume changes nothing", () => {
  const esc = fresh();
  esc.track(cause());
  esc.pauseClock("A", 0, { reason: "ask", key: key("r1", 5) });
  esc.resumeClock("A", 10_000); // wrong reason/key
  esc.resumeClock("Z", 10_000);
  assert.deepEqual(esc.due(10_000_000), []);
});

test("pausing twice with the same holder is one pause", () => {
  const esc = fresh();
  esc.track(cause());
  esc.pauseClock("A", 0);
  esc.pauseClock("A", 5_000);
  esc.resumeClock("A", 60_000);
  assert.deepEqual(esc.due(179_999), []);
  assert.equal(esc.due(180_000).length, 1);
});

test("at level 2 a pause of A (the child of P) stops the clock as well", () => {
  const esc = fresh();
  esc.track(cause());
  esc.due(120_000); // level 1 raised at 120s
  esc.pauseClock("A", 130_000); // A paused: irrelevant for level 2 clock? A is P's child at level 2
  esc.resumeClock("A", 160_000);
  // level-2 clock subjects are P and A (the child of P): the 30s of A's pause do not count
  assert.deepEqual(esc.due(269_999), []);
  assert.equal(esc.due(270_000).length, 1);
});

test("at level 2 a pause of P stops the clock", () => {
  const esc = fresh();
  esc.track(cause());
  esc.due(120_000);
  esc.pauseClock("P", 130_000);
  esc.resumeClock("P", 230_000);
  assert.deepEqual(esc.due(339_999), []);
  assert.equal(esc.due(340_000)[0].to, "PP");
});

// ---- supervisor downtime ----------------------------------------------------------------------------------------------------------

test("supervisor downtime is not counted for any cause", () => {
  const esc = fresh();
  esc.track(cause());
  esc.track(cause({ key: key("r1", 6), t: 50_000 }));
  esc.markDowntime(60_000, 160_000); // 100s down
  assert.deepEqual(esc.due(219_999), []);
  assert.deepEqual(esc.due(220_000).map((d) => d.key.seq), [5]);
  assert.deepEqual(esc.due(270_000).map((d) => d.key.seq), [6]);
});

test("a downtime that overlaps a pause is counted once", () => {
  const esc = fresh();
  esc.track(cause());
  esc.pauseClock("A", 0);
  esc.resumeClock("A", 60_000);
  esc.markDowntime(30_000, 90_000);
  // excluded 0..90s (union), running = t - 90s
  assert.deepEqual(esc.due(209_999), []);
  assert.equal(esc.due(210_000).length, 1);
});

test("markDowntime ignores empty or backwards ranges", () => {
  const esc = fresh();
  esc.track(cause());
  esc.markDowntime(50_000, 50_000);
  esc.markDowntime(90_000, 10_000);
  assert.equal(esc.due(120_000).length, 1);
});

// ---- snapshot / replay ----------------------------------------------------------------------------------------------------------

test("snapshot survives a JSON round trip and the copy behaves the same", () => {
  const a = fresh({ parentOf: undefined });
  a.track(cause());
  a.track(cause({ key: key("r1", 6), kind: "blocked", t: 20_000 }));
  a.pauseClock("A", 30_000);
  a.resumeClock("A", 50_000);
  a.pauseClock("A", 60_000, { reason: "ask", key: key("r1", 6) });
  a.markDowntime(70_000, 80_000);
  a.due(150_000);
  a.resolve(key("r1", 6), "answer");

  const copy = fresh();
  copy.restore(JSON.parse(JSON.stringify(a.snapshot())));
  assert.deepEqual(copy.snapshot(), a.snapshot());
  for (const t of [150_001, 250_000, 400_000, 900_000]) assert.deepEqual(copy.due(t), a.due(t), String(t));
});

test("restore accepts a JSON string and replaces earlier state", () => {
  const a = fresh();
  a.track(cause());
  const b = fresh();
  b.track(cause({ key: key("old", 1) }));
  b.restore(JSON.stringify(a.snapshot()));
  assert.deepEqual(b.due(120_000).map((d) => d.key.run), ["r1"]);
});

test("restore rejects something that is not a snapshot", () => {
  const esc = fresh();
  assert.throws(() => esc.restore({ v: 99 }), TypeError);
  assert.throws(() => esc.restore(null), TypeError);
  assert.throws(() => esc.restore("not json"));
});

test("the snapshot keeps Korean and emoji text exactly", () => {
  const a = fresh();
  a.track(cause({ task: "태스크-😀", ownerLabel: "소유자" }));
  const b = fresh();
  b.restore(JSON.parse(JSON.stringify(a.snapshot())));
  assert.equal(b.due(120_000)[0].summary, a.due(120_000)[0].summary);
  assert.match(b.snapshot().causes[0].task, /태스크-😀/u);
});

test("markRaised replays a rise from the journal: the next level counts from that moment", () => {
  const esc = fresh();
  esc.track(cause());
  assert.equal(esc.markRaised(key("r1", 5), 1, 130_000), true);
  assert.deepEqual(esc.due(249_999), []);
  assert.deepEqual(esc.due(250_000).map((d) => [d.level, d.to]), [[2, "PP"]]);
  assert.equal(esc.markRaised(key("nope", 1), 1, 0), false);
});

test("there are no hidden timers: the module works with a frozen process clock", () => {
  const realNow = Date.now;
  Date.now = () => { throw new Error("Date.now must not be used"); };
  const realRandom = Math.random;
  Math.random = () => { throw new Error("Math.random must not be used"); };
  try {
    const esc = fresh();
    esc.track(cause());
    esc.pauseClock("A", 1);
    esc.resumeClock("A", 2);
    esc.markDowntime(3, 4);
    esc.due(500_000);
    esc.restore(esc.snapshot());
  } finally {
    Date.now = realNow;
    Math.random = realRandom;
  }
});

// ---- hardening ---------------------------------------------------------------------------------------------------------

test("the level-2 summary names the sender of that level and counts running minutes", () => {
  const esc = fresh();
  esc.track(cause({ ownerLabel: "A" }));
  esc.due(120_000);
  const [l2] = esc.due(240_000);
  assert.equal(l2.summary, "P의 하위에서 미해결 1건: c1 질문 4분째");
});

test("the summary minutes do not count paused time", () => {
  const esc = fresh();
  esc.track(cause({ ownerLabel: "A", kind: "stalled" }));
  esc.pauseClock("A", 0);
  esc.resumeClock("A", 180_000);
  const [item] = esc.due(300_000);
  assert.equal(item.summary, "A의 하위에서 미해결 1건: c1 정체 2분째");
});

test("a cause without a task still gets a readable summary", () => {
  const esc = fresh();
  esc.track(cause({ task: undefined, kind: "ask_unanswered" }));
  assert.equal(esc.due(120_000)[0].summary, "A의 하위에서 미해결 1건: 질문 무응답 2분째");
});

test("each tracked cause climbs on its own clock", () => {
  const esc = fresh();
  esc.track(cause());
  esc.track(cause({ key: key("r1", 6), t: 60_000 }));
  assert.deepEqual(esc.due(120_000).map((d) => d.key.seq), [5]);
  assert.deepEqual(esc.due(180_000).map((d) => d.key.seq), [6]);
  assert.deepEqual(esc.due(240_000).map((d) => [d.key.seq, d.level]), [[5, 2]]);
});

test("due() hands out copies: editing a result does not change the tracker", () => {
  const esc = fresh();
  esc.track(cause());
  const [item] = esc.due(120_000);
  item.key.seq = 999;
  assert.deepEqual(esc.open()[0].key, key("r1", 5));
});

test("pauseClock and resumeClock reject bad subjects and times", () => {
  const esc = fresh();
  assert.throws(() => esc.pauseClock("", 0), TypeError);
  assert.throws(() => esc.pauseClock("A", "x"), TypeError);
  assert.throws(() => esc.resumeClock(undefined, 0), TypeError);
  assert.throws(() => esc.pauseClock("A", 0, { key: { run: "r1" } }), TypeError);
  assert.throws(() => esc.markDowntime("a", 1), TypeError);
  assert.throws(() => esc.due(undefined), TypeError);
});
