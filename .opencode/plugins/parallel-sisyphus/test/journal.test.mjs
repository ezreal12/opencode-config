import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJournalStore } from "../journal.mjs";

// Seam: createJournalStore({ dir, clock, fs? }) -> { append, loadAll, cleanup, lastError }
// Real temp directories are used; nothing is mocked except the clock (a plain value object).

let dir;
let nowMs;
const clock = { now: () => nowMs, setTimeout: () => 0, clearTimeout: () => {} };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ps-journal-"));
  nowMs = 1_800_000_000_000;
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const store = (extra = {}) => createJournalStore({ dir, clock, ...extra });

describe("append + loadAll round trip", () => {
  test("events come back per run in append order, Hangul intact", () => {
    const j = store();
    j.append("r1", { seq: 1, t: 10, signal: "started", note: "시작합니다" });
    j.append("r2", { seq: 2, t: 11, signal: "blocked", note: "event.go를 w02도 고침" });
    j.append("r1", { seq: 3, t: 12, signal: "done", note: "끝 ✅ 𠮷" });

    const all = j.loadAll();
    assert.ok(all instanceof Map);
    assert.deepEqual([...all.keys()].sort(), ["r1", "r2"]);
    assert.deepEqual(all.get("r1").map((e) => e.seq), [1, 3]);
    assert.equal(all.get("r1")[1].note, "끝 ✅ 𠮷");
    assert.equal(all.get("r2")[0].note, "event.go를 w02도 고침");
  });

  test("a fresh store over the same dir replays what an earlier store wrote", () => {
    store().append("r1", { seq: 1, note: "한글" });
    const again = store().loadAll();
    assert.deepEqual(again.get("r1"), [{ seq: 1, note: "한글" }]);
  });

  test("on disk: one UTF-8 JSONL file per run id, one event per line", () => {
    const j = store();
    j.append("r1", { a: 1, note: "가나다" });
    j.append("r1", { a: 2, note: "라마바\n둘째 줄" }); // embedded newline must not break the line format
    const raw = fs.readFileSync(path.join(dir, "r1.jsonl"), "utf8");
    const lines = raw.split("\n").filter(Boolean);
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).note, "가나다");
    assert.equal(JSON.parse(lines[1]).note, "라마바\n둘째 줄");
    assert.ok(raw.endsWith("\n"));
  });

  test("_global is a normal run id", () => {
    const j = store();
    j.append("_global", { signal: "boot" });
    assert.deepEqual(j.loadAll().get("_global"), [{ signal: "boot" }]);
  });

  test("dir that does not exist yet is created on first append; loadAll on a missing dir is empty", () => {
    const nested = path.join(dir, "a", "b");
    const empty = createJournalStore({ dir: nested, clock });
    assert.equal(empty.loadAll().size, 0);
    empty.append("r1", { x: 1 });
    assert.deepEqual(empty.loadAll().get("r1"), [{ x: 1 }]);
  });
});

describe("path-traversal safety", () => {
  test("hostile run ids never escape dir and still round trip under the same id", () => {
    const j = store();
    const hostile = ["../escape", "..", ".", "a/b", "a\\b", "C:\\evil", "x:y*?\"<>|", "한글/런", "", "con"];
    for (const id of hostile) j.append(id, { id });

    const outside = fs.readdirSync(path.dirname(dir)).filter((n) => n === "escape.jsonl" || n === "evil.jsonl");
    assert.deepEqual(outside, []);
    for (const f of fs.readdirSync(dir)) assert.ok(/^[A-Za-z0-9_%.-]+\.jsonl$/.test(f), `unsafe file name ${f}`);
    assert.ok(!fs.existsSync(path.join(dir, "a")), "no sub directory created");

    const all = j.loadAll();
    for (const id of hostile.filter((x) => x !== "")) assert.deepEqual(all.get(id), [{ id }], `id ${JSON.stringify(id)}`);
    // empty id is stored as _global
    assert.deepEqual(all.get("_global"), [{ id: "" }]);
    assert.equal(j.lastError(), null);
  });
});

describe("robustness", () => {
  test("corrupt and truncated lines are skipped, the rest keep order", () => {
    const file = path.join(dir, "r1.jsonl");
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ seq: 1 }),
        "{not json",
        "",
        "42",
        "null",
        JSON.stringify({ seq: 2, note: "정상" }),
        '{"seq":3,"note":"잘린',
      ].join("\n"),
      "utf8",
    );
    assert.deepEqual(store().loadAll().get("r1"), [{ seq: 1 }, { seq: 2, note: "정상" }]);
  });

  test("a run file with no readable events is left out", () => {
    fs.writeFileSync(path.join(dir, "bad.jsonl"), "garbage\n{broken\n", "utf8");
    fs.writeFileSync(path.join(dir, "notes.txt"), "ignore me", "utf8");
    assert.equal(store().loadAll().size, 0);
  });

  test("appending after a crash that left a partial last line does not glue onto it", () => {
    const file = path.join(dir, "r1.jsonl");
    fs.writeFileSync(file, JSON.stringify({ seq: 1 }) + '\n{"seq":2,"note":"잘', "utf8");
    const j = store();
    j.append("r1", { seq: 3, note: "복구 후" });
    assert.deepEqual(j.loadAll().get("r1").map((e) => e.seq), [1, 3]);
  });

  test("append never throws on IO failure and reports it through lastError()", () => {
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "i am a file, not a directory");
    const j = createJournalStore({ dir: path.join(blocker, "sub"), clock });
    assert.equal(j.lastError(), null);
    assert.doesNotThrow(() => j.append("r1", { x: 1 }));
    const err = j.lastError();
    assert.ok(err, "error recorded");
    assert.equal(typeof err.message, "string");
    assert.equal(err.op, "append");
    assert.equal(err.runId, "r1");
    assert.equal(err.t, nowMs);
    assert.equal(j.loadAll().size, 0); // loadAll does not throw either
  });

  test("append never throws on events that cannot be serialized", () => {
    const j = store();
    const circular = {};
    circular.self = circular;
    assert.doesNotThrow(() => j.append("r1", circular));
    assert.doesNotThrow(() => j.append("r1", { big: 10n }));
    assert.doesNotThrow(() => j.append("r1", undefined));
    assert.ok(j.lastError());
    j.append("r1", { ok: true });
    assert.deepEqual(j.loadAll().get("r1"), [{ ok: true }]);
  });

  test("an injected fs is the only thing the store touches", () => {
    const calls = [];
    const stub = new Proxy(fs, {
      get(target, prop) {
        const v = target[prop];
        return typeof v === "function" ? (...a) => (calls.push(String(prop)), v.apply(target, a)) : v;
      },
    });
    const j = createJournalStore({ dir, clock, fs: stub });
    j.append("r1", { x: 1 });
    assert.deepEqual(j.loadAll().get("r1"), [{ x: 1 }]);
    assert.ok(calls.length > 0);
  });
});

describe("cleanup(retentionMs)", () => {
  const age = (name, ageMs) => {
    const file = path.join(dir, name);
    const when = new Date(nowMs - ageMs);
    fs.utimesSync(file, when, when);
  };

  test("removes only .jsonl files older than the retention, using the injected clock", () => {
    const j = store();
    j.append("old", { x: 1 });
    j.append("fresh", { x: 2 });
    j.append("edge", { x: 3 });
    fs.writeFileSync(path.join(dir, "keep.txt"), "not a journal");
    age("old.jsonl", 15 * 86_400_000);
    age("fresh.jsonl", 1 * 86_400_000);
    age("edge.jsonl", 14 * 86_400_000); // exactly at retention: not older than, so kept
    age("keep.txt", 99 * 86_400_000);

    assert.deepEqual(j.cleanup(14 * 86_400_000), { removed: 1 });
    assert.deepEqual(fs.readdirSync(dir).sort(), ["edge.jsonl", "fresh.jsonl", "keep.txt"]);
    assert.deepEqual([...j.loadAll().keys()].sort(), ["edge", "fresh"]);
  });

  test("moving the clock forward expires more files", () => {
    const j = store();
    j.append("r1", { x: 1 });
    age("r1.jsonl", 0);
    assert.deepEqual(j.cleanup(1000), { removed: 0 });
    nowMs += 5000;
    assert.deepEqual(j.cleanup(1000), { removed: 1 });
    assert.equal(j.loadAll().size, 0);
  });

  test("missing dir is not an error; a directory named like a journal file is ignored", () => {
    const j = createJournalStore({ dir: path.join(dir, "nope"), clock });
    assert.deepEqual(j.cleanup(1), { removed: 0 });
    assert.equal(j.lastError(), null);

    // a directory named like a journal file cannot be unlinked as a file
    fs.mkdirSync(path.join(dir, "weird.jsonl"));
    age("weird.jsonl", 10 * 86_400_000);
    const k = store();
    k.append("old", { x: 1 });
    age("old.jsonl", 10 * 86_400_000);
    assert.doesNotThrow(() => k.cleanup(1000));
    assert.ok(!fs.existsSync(path.join(dir, "old.jsonl")));
    assert.equal(k.loadAll().size, 0); // directory entry ignored by loadAll
  });
});

// ---------------------------------------------------------------- v2 additions (CONTRACT-v2 section 5)

const recordingFs = () => {
  const calls = [];
  const stub = new Proxy(fs, {
    get(target, prop) {
      const v = target[prop];
      return typeof v === "function" ? (...a) => (calls.push(String(prop)), v.apply(target, a)) : v;
    },
  });
  return { stub, calls };
};

describe("append(runId, ev, { sync })", () => {
  test("sync:true flushes with fsync before returning; the event is readable", () => {
    const { stub, calls } = recordingFs();
    const j = createJournalStore({ dir, clock, fs: stub });
    j.append("r1", { seq: 1, kind: "blocked", text: "충돌: event.go" }, { sync: true });
    assert.ok(calls.includes("fsyncSync"), "fsyncSync was called");
    assert.ok(calls.indexOf("fsyncSync") < calls.lastIndexOf("closeSync"), "fsync happens before the file is closed");
    assert.deepEqual(j.loadAll().get("r1"), [{ seq: 1, kind: "blocked", text: "충돌: event.go" }]);
    assert.equal(j.lastError(), null);
  });

  test("sync is off by default and with sync:false (no fsync cost for activity events)", () => {
    const { stub, calls } = recordingFs();
    const j = createJournalStore({ dir, clock, fs: stub });
    j.append("r1", { seq: 1 });
    j.append("r1", { seq: 2 }, { sync: false });
    j.append("r1", { seq: 3 }, {});
    assert.ok(!calls.includes("fsyncSync"));
    assert.deepEqual(j.loadAll().get("r1").map((e) => e.seq), [1, 2, 3]);
  });

  test("sync and non-sync appends interleave in order on one file", () => {
    const j = store();
    j.append("r1", { seq: 1 });
    j.append("r1", { seq: 2 }, { sync: true });
    j.append("r1", { seq: 3 });
    j.append("r1", { seq: 4 }, { sync: true });
    assert.deepEqual(j.loadAll().get("r1").map((e) => e.seq), [1, 2, 3, 4]);
  });

  test("sync:true after a torn tail still starts on its own line", () => {
    fs.writeFileSync(path.join(dir, "r1.jsonl"), JSON.stringify({ seq: 1 }) + '\n{"seq":2,"te', "utf8");
    const j = store();
    j.append("r1", { seq: 3, text: "복구" }, { sync: true });
    assert.deepEqual(j.loadAll().get("r1").map((e) => e.seq), [1, 3]);
  });

  test("an fsync failure never throws; it is reported through lastError()", () => {
    const broken = new Proxy(fs, {
      get(target, prop) {
        if (prop === "fsyncSync") return () => { throw Object.assign(new Error("disk gone"), { code: "EIO" }); };
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const j = createJournalStore({ dir, clock, fs: broken });
    assert.doesNotThrow(() => j.append("r1", { seq: 1 }, { sync: true }));
    const err = j.lastError();
    assert.equal(err.op, "append");
    assert.equal(err.code, "EIO");
  });

  test("sync:true returns whether the write reached the disk (true) so callers can refuse a report", () => {
    const j = store();
    assert.equal(j.append("r1", { seq: 1 }, { sync: true }), true);
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "file");
    const bad = createJournalStore({ dir: path.join(blocker, "sub"), clock });
    assert.equal(bad.append("r1", { seq: 1 }, { sync: true }), false);
  });
});

describe("loadAll tolerance (torn writes)", () => {
  test("a last line cut in the middle of a Hangul character (byte level) is ignored, earlier lines survive", () => {
    const whole = Buffer.from(JSON.stringify({ seq: 2, text: "가나다라마" }) + "\n", "utf8");
    const torn = whole.subarray(0, whole.length - 6); // cuts inside a 3-byte character
    fs.writeFileSync(path.join(dir, "r1.jsonl"), Buffer.concat([Buffer.from(JSON.stringify({ seq: 1, text: "한글" }) + "\n", "utf8"), torn]));
    let all;
    assert.doesNotThrow(() => { all = store().loadAll(); });
    assert.deepEqual(all.get("r1"), [{ seq: 1, text: "한글" }]);
  });

  test("a malformed line in the middle is skipped and does not hide later lines", () => {
    fs.writeFileSync(path.join(dir, "r1.jsonl"), [JSON.stringify({ seq: 1 }), "{{{{", JSON.stringify({ seq: 3 })].join("\n") + "\n", "utf8");
    assert.deepEqual(store().loadAll().get("r1").map((e) => e.seq), [1, 3]);
  });

  test("an unreadable file is skipped, other runs still load, nothing throws", () => {
    const j = store();
    j.append("good", { seq: 1 });
    fs.mkdirSync(path.join(dir, "dirlike.jsonl"));
    let all;
    assert.doesNotThrow(() => { all = j.loadAll(); });
    assert.deepEqual([...all.keys()], ["good"]);
  });

  test("Hangul events round trip through sync append and a fresh store", () => {
    const text = "회의록 요약 — 결정 3건: ① 일정 ② 예산 ③ 담당자 😀";
    store().append("r1", { seq: 1, from: "c1", to: "A", kind: "done", text }, { sync: true });
    assert.equal(store().loadAll().get("r1")[0].text, text);
  });
});

describe("size(runId)", () => {
  test("is the byte size of the run file (UTF-8), 0 when the run has no file", () => {
    const j = store();
    assert.equal(j.size("none"), 0);
    j.append("r1", { t: "가" });
    const expected = Buffer.byteLength(JSON.stringify({ t: "가" }) + "\n", "utf8");
    assert.equal(j.size("r1"), expected);
    j.append("r1", { t: "나" }, { sync: true });
    assert.equal(j.size("r1"), fs.statSync(path.join(dir, "r1.jsonl")).size);
    assert.ok(j.size("r1") > expected);
  });

  test("never throws, even when the directory is missing", () => {
    const j = createJournalStore({ dir: path.join(dir, "nope"), clock });
    assert.equal(j.size("r1"), 0);
    assert.equal(j.lastError(), null);
  });

  test("hostile run ids map to the same file append used", () => {
    const j = store();
    j.append("../x", { a: 1 });
    assert.ok(j.size("../x") > 0);
    assert.equal(j.size("x"), 0);
  });
});
