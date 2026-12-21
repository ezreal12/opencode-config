// Unit tests for stack-safe recover and scoped restoreFromJournal (wave 1, w04):
//   - 200k-event recover completes without RangeError and replay matches the live snapshot
//   - computeWaves handles 200k `after` dependencies without Math.max(...arr) spread overflow
//   - restoreFromJournal uses the session index + loadRun (never loadAll when scoped APIs exist)
//   - restoreFromJournal falls back to loadForInstance(instance) when there is no session index
//   - restoreFromJournal keeps the legacy loadAll fallback for journal ports without scoped APIs
// Run: node --test .opencode/plugins/verifier-engine/test/core.recover-stack.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import nodeFs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSupervisor, computeWaves } from "../core.mjs";
import { createJournalStore } from "../journal.mjs";

const NOW = 5_000_000;
const clock = { now: () => NOW, setTimeout: () => 0, clearTimeout: () => {} };
const runtime = {
  async toast() {},
  async prompt() {},
  async abort() {},
  async sessionInfo() {
    return null;
  },
  async sessionAgent() {
    return null;
  },
};
const fsPort = { exists: () => false };

function tempDir(t) {
  const dir = nodeFs.mkdtempSync(path.join(os.tmpdir(), "vs-recover-stack-"));
  t.after(() => {
    try {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
  });
  return dir;
}

function writeJsonl(dir, name, lines) {
  nodeFs.mkdirSync(dir, { recursive: true });
  nodeFs.writeFileSync(path.join(dir, name), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
}

function countedFs(counter, readNames = []) {
  return new Proxy(nodeFs, {
    get(target, prop) {
      if (prop === "readdirSync") {
        return (...args) => {
          counter.readdirCalls = (counter.readdirCalls ?? 0) + 1;
          return target.readdirSync(...args);
        };
      }
      if (prop === "readFileSync") {
        return (...args) => {
          counter.readFileCalls = (counter.readFileCalls ?? 0) + 1;
          readNames.push(path.basename(String(args[0])));
          return target.readFileSync(...args);
        };
      }
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function buildRecoverEvents(total) {
  const run = "run_repro_recover";
  const plan = {
    objective: "recover stack safety",
    max_concurrent: 1,
    tasks: [
      {
        id: "a",
        title: "a",
        agent: "Verifier-Worker",
        profile: "read",
        prompt: "work a",
        done_when: "a done",
        timeout_s: 300,
      },
    ],
  };
  const events = [
    { seq: 1, t: 1_000, kind: "run.created", run, owner: "ses_root", depth: 0, root: run, plan },
    { seq: 2, t: 1_001, kind: "attempt.started", run, task: "a", attempt: "att1", n: 1, agent: "Verifier-Worker", t: 1_001 },
    { seq: 3, t: 1_002, kind: "attempt.session", run, attempt: "att1", sid: "ses_child", t: 1_002 },
  ];
  for (let seq = 4; seq <= total; seq++) {
    if (seq % 2 === 0) {
      events.push({
        seq,
        t: 1_000 + seq,
        kind: "signal",
        run,
        attempt: "att1",
        task: "a",
        signal: "progress",
        cls: "batched",
        wake: false,
        from: "a",
        to: "root",
        by: "worker",
        note: "p",
      });
    } else {
      events.push({ seq, t: 1_000 + seq, kind: "attempt.activity", run, attempt: "att1", task: "a" });
    }
  }
  return { run, events };
}

test("recover replays 200k events without RangeError and replay equals the live snapshot", async () => {
  const TOTAL = 200_000;
  const { run, events } = buildRecoverEvents(TOTAL);
  const appended = [];
  const journal = {
    append(_runId, ev) {
      appended.push(ev);
      return true;
    },
    loadAll() {
      return new Map();
    },
    size() {
      return 0;
    },
  };
  const core = createSupervisor({ runtime, clock, journal, fs: fsPort, rand: () => 0.5 });
  await core.recover(events);
  const live = core.snapshot(run);
  assert.ok(live, "the recovered run is visible");
  assert.equal(live.tasks[0].state, "failed", "the working attempt is interrupted on recovery");
  const expectedSignals = events.filter((e) => e.kind === "signal").length + appended.filter((e) => e.kind === "signal").length;
  assert.equal(core.events(run).length, expectedSignals, "every signal event (including recovery's interrupted signal) is in signalLog");
  const replayed = core.replay([...events, ...appended]);
  assert.deepEqual(replayed.get(run), live, "replay of journal + recovery emissions equals the live state");
});

test("computeWaves handles 200k dependencies without spread overflow", () => {
  const COUNT = 200_000;
  const tasks = [{ id: "hub", after: [] }];
  for (let i = 0; i < COUNT; i++) {
    const id = `t${i}`;
    tasks.push({ id, after: [] });
    tasks[0].after.push(id);
  }
  const waves = computeWaves(tasks);
  assert.equal(waves.get("hub"), 1);
  assert.equal(waves.get("t0"), 0);
  assert.equal(waves.get("t199999"), 0);
});

test("restoreFromJournal uses the session index + loadRun and never loadAll", async (t) => {
  const dir = tempDir(t);
  const runId = "run_inst_w04_1";
  const sid = "ses_child";
  writeJsonl(dir, "run_inst_w04_1.jsonl", [
    {
      seq: 1,
      t: 1,
      kind: "run.created",
      run: runId,
      owner: "ses_owner",
      depth: 0,
      root: runId,
      plan: {
        objective: "restore from journal",
        max_concurrent: 1,
        constraints: { forbid_commands: ["git push*"] },
        tasks: [
          {
            id: "a",
            title: "a",
            agent: "Verifier-Worker",
            profile: "write",
            prompt: "work a",
            done_when: "a done",
            timeout_s: 300,
            write_scope: ["src/**"],
          },
        ],
      },
    },
    { seq: 2, t: 2, kind: "attempt.started", run: runId, task: "a", attempt: "att_inst_w04_1", n: 1, agent: "Verifier-Worker", t: 2 },
    { seq: 3, t: 3, kind: "attempt.session", run: runId, attempt: "att_inst_w04_1", sid, t: 3 },
    { seq: 4, t: 4, kind: "session.mark", run: runId, task: "a", attempt: "att_inst_w04_1", sid, policy: { v: 2 }, t: 4 },
  ]);
  writeJsonl(dir, "run_other_1.jsonl", [
    { seq: 1, t: 1, kind: "run.created", run: "run_other_1", owner: "ses_other", depth: 0, root: "run_other_1", plan: { objective: "other", max_concurrent: 1, tasks: [] } },
    { seq: 2, t: 2, kind: "attempt.session", run: "run_other_1", attempt: "att_other", sid: "ses_other_child", t: 2 },
  ]);
  writeJsonl(dir, "_global_inst_w04.jsonl", [{ seq: 1, t: 1, kind: "sent", sid: "ses_global" }]);

  const counter = {};
  const readNames = [];
  const store = createJournalStore({ dir, clock, fs: countedFs(counter, readNames) });
  assert.equal(store.lookupSession(sid), runId, "session index resolves the sid");
  counter.readFileCalls = 0;
  counter.readdirCalls = 0;
  readNames.length = 0;

  let loadAllCalls = 0;
  store.loadAll = () => {
    loadAllCalls += 1;
    throw new Error("loadAll must not be used when scoped loaders exist");
  };
  const core = createSupervisor({ runtime, clock, journal: store, fs: fsPort, rand: () => 0.5, instanceToken: "inst_w04" });
  assert.equal(await core.restoreFromJournal(sid), true);
  assert.equal(loadAllCalls, 0, "loadAll is never called");
  assert.equal(counter.readFileCalls, 1, "only the resolved run file is read");
  assert.deepEqual(readNames, ["run_inst_w04_1.jsonl"]);
  assert.equal(counter.readdirCalls, 0, "the cached session index avoids another folder scan");
  const ctx = core.psContext(sid);
  assert.equal(ctx?.kind, "fork");
  assert.equal(ctx?.authorization, "journal");
  assert.equal(ctx?.policy?.profile, "write");
  assert.deepEqual(ctx?.policy?.write_scope, ["src/**"]);
  assert.deepEqual(ctx?.policy?.forbid_commands, ["git push*"]);
});

test("restoreFromJournal falls back to loadForInstance(instance) when there is no session index", async () => {
  const runId = "run_inst_w04_1";
  const sid = "ses_child";
  const events = [
    {
      seq: 1,
      t: 1,
      kind: "run.created",
      run: runId,
      owner: "ses_owner",
      depth: 0,
      root: runId,
      plan: {
        objective: "instance scoped restore",
        max_concurrent: 1,
        tasks: [
          {
            id: "a",
            title: "a",
            agent: "Verifier-Worker",
            profile: "read",
            prompt: "work a",
            done_when: "a done",
            timeout_s: 300,
          },
        ],
      },
    },
    { seq: 2, t: 2, kind: "attempt.started", run: runId, task: "a", attempt: "att1", n: 1, agent: "Verifier-Worker", t: 2 },
    { seq: 3, t: 3, kind: "attempt.session", run: runId, attempt: "att1", sid, t: 3 },
  ];
  const calls = [];
  const journal = {
    loadForInstance(token) {
      calls.push(token);
      return new Map([[runId, events]]);
    },
    loadAll() {
      throw new Error("loadAll must not be used when loadForInstance is available");
    },
  };
  const core = createSupervisor({ runtime, clock, journal, fs: fsPort, rand: () => 0.5, instanceToken: "inst_w04" });
  assert.equal(await core.restoreFromJournal(sid), true);
  assert.deepEqual(calls, ["inst_w04"]);
  assert.equal(core.psContext(sid)?.policy?.profile, "read");
});

test("restoreFromJournal keeps the legacy loadAll fallback for ports without scoped APIs", async () => {
  const runId = "run1";
  const sid = "ses_legacy";
  const events = [
    {
      seq: 1,
      t: 1,
      kind: "run.created",
      run: runId,
      owner: "ses_owner",
      depth: 0,
      root: runId,
      plan: {
        objective: "legacy restore",
        max_concurrent: 1,
        tasks: [
          {
            id: "a",
            title: "a",
            agent: "Verifier-Worker",
            profile: "read",
            prompt: "work a",
            done_when: "a done",
            timeout_s: 300,
          },
        ],
      },
    },
    { seq: 2, t: 2, kind: "attempt.started", run: runId, task: "a", attempt: "att1", n: 1, agent: "Verifier-Worker", t: 2 },
    { seq: 3, t: 3, kind: "attempt.session", run: runId, attempt: "att1", sid, t: 3 },
  ];
  let loadAllCalls = 0;
  const journal = {
    loadAll() {
      loadAllCalls += 1;
      return new Map([[runId, events]]);
    },
  };
  const core = createSupervisor({ runtime, clock, journal, fs: fsPort, rand: () => 0.5 });
  assert.equal(await core.restoreFromJournal(sid), true);
  assert.equal(loadAllCalls, 1);
  assert.equal(core.psContext(sid)?.policy?.profile, "read");
});
