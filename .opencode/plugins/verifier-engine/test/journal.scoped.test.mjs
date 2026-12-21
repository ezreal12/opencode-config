// Unit tests for the scoped verifier-engine journal loaders (wave 1, w01):
//   - loadAll() is unchanged (every .jsonl file, torn/malformed lines skipped)
//   - loadForInstance(token) reads only run_<token>_* and _global_<token>* files
//   - loadRun(runId) reads a single run's file
//   - lookupSession(sid) uses a session index updated by append and rebuilt with one scan when absent
//   - cleanup() keeps its 14-day .jsonl retention semantics and drops removed index entries
// Run: node --test .opencode/plugins/verifier-engine/test/journal.scoped.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJournalStore } from "../journal.mjs";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const clock = { now: () => NOW };

function tempDir(t) {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), "vs-journal-scoped-"));
  t.after(() => {
    try {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
  });
  return dir;
}

/** Write JSONL lines; a string line is written verbatim (for torn/malformed fixtures). */
function writeJsonl(dir, name, lines) {
  nodeFs.mkdirSync(dir, { recursive: true });
  const body = lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
  const file = path.join(dir, name);
  nodeFs.writeFileSync(file, body, "utf8");
  return file;
}

/** node:fs proxy that counts readdirSync/readFileSync calls. */
function countedFs(counter) {
  return new Proxy(nodeFs, {
    get(target, prop) {
      if (prop === "readdirSync" || prop === "readFileSync") {
        return (...args) => {
          counter[prop] = (counter[prop] ?? 0) + 1;
          return target[prop](...args);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("loadAll keeps reading every journal file and skips torn or malformed lines", (t) => {
  const dir = tempDir(t);
  writeJsonl(dir, "run1.jsonl", [{ kind: "legacy", n: 1 }]);
  writeJsonl(dir, "_global.jsonl", [{ kind: "sent", sid: "ses_g" }]);
  writeJsonl(dir, "run_A_1.jsonl", [
    { kind: "attempt.session", run: "run_A_1", sid: "ses_a1" },
    "{torn",
    "",
    "[1,2]",
    '"text"',
    { kind: "attempt.session", run: "run_A_1", sid: "ses_a2" },
  ]);
  writeJsonl(dir, "run_B_1.jsonl", [{ kind: "run.created", run: "run_B_1", owner: "ses_b" }]);
  writeJsonl(dir, "notes.txt", [{ ignored: true }]);

  const store = createJournalStore({ dir, clock });
  const all = store.loadAll();
  assert.deepEqual([...all.keys()].sort(), ["_global", "run1", "run_A_1", "run_B_1"]);
  assert.equal(all.get("run_A_1").length, 2);
  assert.equal(all.get("run1")[0].kind, "legacy");
  assert.equal(store.lastError(), null);
});

test("loadForInstance reads only the token's run_<token>_* and _global_<token>* files", (t) => {
  const dir = tempDir(t);
  writeJsonl(dir, "run_A_1.jsonl", [{ run: "run_A_1", n: 1 }, { run: "run_A_1", n: 2 }]);
  writeJsonl(dir, "run_A_2.jsonl", [{ run: "run_A_2", n: 1 }]);
  writeJsonl(dir, "_global_A.jsonl", [{ g: "A" }]);
  writeJsonl(dir, "_global_A_extra.jsonl", [{ g: "A-extra" }]);
  // Other tokens (including one whose name starts with token A) and legacy keys.
  writeJsonl(dir, "run_AB_1.jsonl", [{ run: "run_AB_1" }]);
  writeJsonl(dir, "_global_AB.jsonl", [{ g: "AB" }]);
  writeJsonl(dir, "run_B_1.jsonl", [{ run: "run_B_1" }]);
  writeJsonl(dir, "_global_B.jsonl", [{ g: "B" }]);
  writeJsonl(dir, "run1.jsonl", [{ run: "run1" }]);
  writeJsonl(dir, "_global.jsonl", [{ g: "legacy" }]);

  const counter = {};
  const store = createJournalStore({ dir, clock, fs: countedFs(counter) });
  const got = store.loadForInstance("A");
  assert.deepEqual([...got.keys()].sort(), ["_global_A", "_global_A_extra", "run_A_1", "run_A_2"]);
  assert.equal(got.get("run_A_1").length, 2);
  assert.equal(got.get("run_A_1")[1].n, 2);
  assert.equal(counter.readdirSync, 1);
  assert.equal(counter.readFileSync, 4, "only the 4 matching files are read");

  const gotB = store.loadForInstance("B");
  assert.deepEqual([...gotB.keys()].sort(), ["_global_B", "run_B_1"]);

  assert.equal(store.loadForInstance("").size, 0);
  assert.equal(store.loadForInstance(null).size, 0);
  assert.equal(store.loadForInstance(undefined).size, 0);
});

test("loadForInstance matches encoded token names written by append", (t) => {
  const dir = tempDir(t);
  const store = createJournalStore({ dir, clock });
  assert.equal(store.append("run_i.nst_1", { n: 1 }), true);
  assert.equal(store.append("_global_i.nst", { g: 1 }), true);
  const got = store.loadForInstance("i.nst");
  assert.deepEqual([...got.keys()].sort(), ["_global_i.nst", "run_i.nst_1"]);
});

test("loadRun reads only the requested run's file", (t) => {
  const dir = tempDir(t);
  writeJsonl(dir, "run_A_1.jsonl", [{ run: "run_A_1", n: 1 }, { run: "run_A_1", n: 2 }]);
  writeJsonl(dir, "run_A_2.jsonl", [{ run: "run_A_2", n: 1 }]);
  writeJsonl(dir, "run_torn.jsonl", [{ ok: 1 }, "{bad", "", "[1,2]", '"str"', { ok: 2 }]);

  const store = createJournalStore({ dir, clock });
  assert.deepEqual(store.loadRun("run_A_1"), [{ run: "run_A_1", n: 1 }, { run: "run_A_1", n: 2 }]);
  assert.deepEqual(store.loadRun("run_torn"), [{ ok: 1 }, { ok: 2 }]);
  assert.deepEqual(store.loadRun("run_missing"), []);
  assert.deepEqual(store.loadRun(""), []);
  assert.equal(store.lastError(), null);
});

test("lookupSession indexes append updates and rebuilds from disk with one scan", (t) => {
  const dir = tempDir(t);
  const counter = {};
  const store = createJournalStore({ dir, clock, fs: countedFs(counter) });

  // First lookup builds the index once (empty folder), then appends keep it current.
  assert.equal(store.lookupSession("ses_missing"), null);
  assert.equal(counter.readdirSync, 1);
  store.append("run_A_1", { kind: "run.created", run: "run_A_1", owner: "ses_boss", t: 1 });
  store.append("run_A_1", { kind: "attempt.session", run: "run_A_1", attempt: "att1", sid: "ses_child", t: 2 });
  store.append("run_A_2", { kind: "attempt.session", run: "run_A_2", attempt: "att2", sid: "ses_worker", t: 3 });
  store.append("run_A_3", { kind: "run.created", run: "run_A_3", owner: "ses_worker", t: 4 }); // the worker owns a sub-run
  store.append("run_A_4", { kind: "run.created", run: "run_A_4", owner: "ses_boss", t: 5 });
  store.append("run_A_5", { kind: "delivering", run: "run_A_5", to: "ses_target", t: 6 });
  store.append(undefined, { kind: "sent", sid: "ses_global_only", owner: "ses_global_owner", t: 7 });

  assert.equal(store.lookupSession("ses_child"), "run_A_1");
  assert.equal(store.lookupSession("ses_worker"), "run_A_2", "own attempt session outranks a run it owns");
  assert.equal(store.lookupSession("ses_boss"), "run_A_4");
  assert.equal(store.lookupSession("ses_target"), "run_A_5");
  assert.equal(store.lookupSession("ses_global_only"), null);
  assert.equal(store.lookupSession(""), null);
  assert.equal(store.lookupSession(null), null);
  assert.equal(counter.readdirSync, 1, "updates after the first scan do not rescan");

  // A fresh store rebuilds the same index from disk, scanning once for all lookups.
  const counter2 = {};
  const store2 = createJournalStore({ dir, clock, fs: countedFs(counter2) });
  assert.equal(store2.lookupSession("ses_child"), "run_A_1");
  assert.equal(store2.lookupSession("ses_worker"), "run_A_2");
  assert.equal(store2.lookupSession("ses_boss"), "run_A_4");
  assert.equal(store2.lookupSession("ses_target"), "run_A_5");
  assert.equal(store2.lookupSession("ses_unknown"), null);
  assert.equal(counter2.readdirSync, 1);

  // Explicit rebuild rescans and picks up files written by someone else.
  writeJsonl(dir, "run_B_1.jsonl", [{ kind: "attempt.session", run: "run_B_1", sid: "ses_disk" }]);
  assert.ok(store2.rebuildSessionIndex() >= 4);
  assert.equal(store2.lookupSession("ses_disk"), "run_B_1");
  assert.equal(store2.lookupSession("ses_child"), "run_A_1");
  assert.equal(counter2.readdirSync, 2);
});

test("cleanup keeps 14-day .jsonl retention and drops removed index entries", (t) => {
  const dir = tempDir(t);
  const setAge = (name, ageMs) => {
    const file = path.join(dir, name);
    const d = new Date(NOW - ageMs);
    nodeFs.utimesSync(file, d, d);
  };
  const oldRun = writeJsonl(dir, "run_A_old.jsonl", [{ kind: "attempt.session", run: "run_A_old", sid: "ses_old" }]);
  const oldGlobal = writeJsonl(dir, "_global_A.jsonl", [{ kind: "sent", sid: "ses_g" }]);
  const oldOther = writeJsonl(dir, "run_B_old.jsonl", [{ run: "run_B_old" }]);
  const recent = writeJsonl(dir, "run_A_new.jsonl", [{ kind: "attempt.session", run: "run_A_new", sid: "ses_new" }]);
  const keptOld = writeJsonl(dir, "notes.txt", [{ note: 1 }]);
  setAge("run_A_old.jsonl", 15 * DAY);
  setAge("_global_A.jsonl", 20 * DAY);
  setAge("run_B_old.jsonl", 20 * DAY);
  setAge("run_A_new.jsonl", 1 * DAY);
  setAge("notes.txt", 30 * DAY);

  const store = createJournalStore({ dir, clock });
  assert.equal(store.lookupSession("ses_old"), "run_A_old"); // builds the index before the removal
  const res = store.cleanup(14 * DAY);
  assert.equal(res.removed, 3);
  assert.equal(nodeFs.existsSync(oldRun), false);
  assert.equal(nodeFs.existsSync(oldGlobal), false);
  assert.equal(nodeFs.existsSync(oldOther), false, "cleanup is not limited to one instance token");
  assert.equal(nodeFs.existsSync(recent), true);
  assert.equal(nodeFs.existsSync(keptOld), true);
  assert.equal(store.lookupSession("ses_old"), null, "removed runs leave the session index");
  assert.equal(store.lookupSession("ses_new"), "run_A_new");
  assert.equal(store.loadRun("run_A_new").length, 1);
});
