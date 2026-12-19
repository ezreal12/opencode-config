// Reconciler pass (real-server drivers and the M3 round-1 evidence): the supervisor's FIXED texts (nag, reminder, resend, the resume
// text that cascades to a resumed subtree) are not caller controls. The journal names them by purpose, so the checker can tell
// "supervisor text" from "text a caller wrote" without guessing.
import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, T, startRun, sidOf } from "./fake-runtime.mjs";

const sent = (h, sid) => h.journal.all().filter((e) => e.kind === "sent" && e.sid === sid);
const textOf = (h, messageID) => h.fake.prompts().find((p) => p.messageID === messageID)?.text;

test("R-1: the report nag is a `sent` with purpose nag, the idle reminder is reminder, the provider resend is resend", async () => {
  const h = createHarness({ limits: { report_every: 60_000, stall_after: 10_000_000, idle_grace: 30_000 } });
  const run = await startRun(h, [T("a"), T("b")]);
  const a = sidOf(h, run, "a");
  await h.advance(70_000, 5_000);
  const nag = sent(h, a).find((e) => e.purpose === "nag");
  assert.ok(nag, JSON.stringify(sent(h, a)));
  assert.match(textOf(h, nag.messageID), /진행 상황을 ps_report/);
  await h.fake.emit({ sid: a, type: "idle" });
  await h.advance(40_000, 5_000);
  const rem = sent(h, a).find((e) => e.purpose === "reminder");
  assert.ok(rem, JSON.stringify(sent(h, a)));
  assert.match(textOf(h, rem.messageID), /went idle without a report/);
  assert.equal(sent(h, a).filter((e) => e.purpose === "control").length, 0, "no fixed text is booked as a caller control");
});

test("R-1: the resume text that goes to a resumed subtree is purpose `resume`; a held caller note is still a tracked control", async () => {
  const h = createHarness();
  const run1 = await startRun(h, [T("a", { profile: "orchestrate", write_scope: ["src/**"] }), T("b")]);
  const a = sidOf(h, run1, "a");
  const run2 = await startRun(h, [T("c1"), T("c2")], {}, a);
  const c1 = sidOf(h, run2, "c1");
  const c2 = sidOf(h, run2, "c2");
  await h.core.control("root", run1, "a", "pause");
  await h.core.control("root", run1, "a", "resume");
  for (const sid of [a, c1, c2]) {
    const r = sent(h, sid).filter((e) => e.purpose === "resume");
    assert.equal(r.length, 1, `${sid}: ${JSON.stringify(sent(h, sid))}`);
    assert.match(textOf(h, r[0].messageID), /^감독자가 일시정지했다가 재개했다/);
  }
  // a note held for a paused child rides the resume prompt and stays a tracked control (it is caller text)
  await h.core.control("root", run1, "a", "pause");
  await h.core.control(a, run2, "c1", "note", "bitte beachten");
  await h.core.control("root", run1, "a", "resume");
  const note = h.journal.all().filter((e) => e.kind === "control.queued" && e.action === "note").at(-1);
  const held = h.journal.all().filter((e) => e.kind === "delivering" && e.control === true && e.to === c1).at(-1);
  assert.ok(held?.cseqs.includes(note.cseq), "the held note has a control ledger record (it rides the resume prompt; F2-2 books that prompt as `resume`)");
  assert.equal(held.purpose, "resume");
  assert.equal(sent(h, c1).filter((e) => e.purpose === "control").length, 0, "no second message: the note is part of the resume prompt");
  assert.equal(sent(h, c1).filter((e) => e.purpose === "resume").length, 2);
});
