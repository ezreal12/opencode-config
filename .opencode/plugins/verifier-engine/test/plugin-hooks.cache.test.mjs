// Unit tests for the 2026-12-21 VS session lookup failure cache (task w03):
//   - a failing runtime.sessionInfo() is looked up once per TTL window (negative cache) and logged once per sid/window
//   - ensure() still fails open (false) and keeps the self -> journal -> ancestor identification order
//   - session.created / session.updated / session.deleted invalidate the negative cache
// Run: node --test .opencode/plugins/verifier-engine/test/plugin-hooks.cache.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createHooks, LOOKUP_FAIL_TTL_MS } from "../plugin-hooks.mjs";

function makeClock(start = 1_000_000) {
  let now = start;
  const timeouts = [];
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const handle = { at: now + ms, fn, done: false };
      timeouts.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.done = true;
    },
    jump(ms) {
      now += ms;
      for (const h of timeouts.filter((x) => !x.done && x.at <= now).sort((a, b) => a.at - b.at)) {
        h.done = true;
        h.fn();
      }
    },
  };
}

function makeHooks({ sessionInfo, restoreFromJournal = async () => false, clock = makeClock() } = {}) {
  let lookupCalls = 0;
  let journalCalls = 0;
  const logs = [];
  const forks = [];
  const order = [];
  const marks = new Map();
  const core = {
    psContext: (sid) => marks.get(sid) ?? null,
    isPsSession: (sid) => marks.has(sid),
    registerFork: (sid, mark) => {
      order.push(`fork:${sid}`);
      forks.push({ sid, mark });
      marks.set(sid, mark);
    },
    restoreFromJournal: async (sid) => {
      journalCalls++;
      order.push(`journal:${sid}`);
      return restoreFromJournal(sid);
    },
    guard: () => ({ allow: true }),
    onRuntime: () => {},
  };
  const runtime = {
    async sessionInfo(sid) {
      lookupCalls++;
      order.push(`lookup:${sid}`);
      return sessionInfo(sid);
    },
  };
  const hooks = createHooks({ core, runtime, clock, log: (line) => logs.push(String(line)) });
  return {
    hooks,
    logs,
    forks,
    order,
    clock,
    get lookupCalls() {
      return lookupCalls;
    },
    get journalCalls() {
      return journalCalls;
    },
  };
}

const failing = () => {
  throw new Error("lookup boom");
};

test("100 failing ensure() calls: one lookup, one log line, fail-open", async () => {
  const h = makeHooks({ sessionInfo: async () => failing() });
  const results = [];
  for (let i = 0; i < 100; i++) results.push(await h.hooks.ensure("ses_fail"));
  assert.equal(results.length, 100);
  assert.ok(results.every((r) => r === false), "ensure() fails open (false)");
  assert.equal(h.lookupCalls, 1, "negative cache: runtime.sessionInfo called once");
  assert.equal(h.logs.length, 1, "failure log rate-limited to one line");
  assert.match(h.logs[0], /session lookup failed for ses_fail: lookup boom/);
});

test("negative cache TTL is 5-15s and expires", async () => {
  assert.ok(LOOKUP_FAIL_TTL_MS >= 5000 && LOOKUP_FAIL_TTL_MS <= 15000, `TTL ${LOOKUP_FAIL_TTL_MS} must be 5-15s`);
  const h = makeHooks({ sessionInfo: async () => failing() });
  assert.equal(await h.hooks.ensure("ses_ttl"), false);
  assert.equal(h.lookupCalls, 1);
  assert.equal(h.logs.length, 1);

  h.clock.jump(LOOKUP_FAIL_TTL_MS - 1);
  assert.equal(await h.hooks.ensure("ses_ttl"), false);
  assert.equal(h.lookupCalls, 1, "still inside the negative TTL window");
  assert.equal(h.logs.length, 1, "log still rate-limited");

  h.clock.jump(1);
  assert.equal(await h.hooks.ensure("ses_ttl"), false);
  assert.equal(h.lookupCalls, 2, "TTL expired: a new lookup is attempted");
  assert.equal(h.logs.length, 2, "the new failure is logged after the TTL window");
});

test("session.created / session.updated / session.deleted invalidate the negative cache", async () => {
  for (const type of ["session.created", "session.updated", "session.deleted"]) {
    const h = makeHooks({ sessionInfo: async () => failing() });
    const sid = "ses_inv";
    assert.equal(await h.hooks.ensure(sid), false);
    assert.equal(h.lookupCalls, 1);
    assert.equal(h.logs.length, 1);

    await h.hooks.hooks.event({ event: { type, properties: { info: { id: sid } } } });
    assert.equal(await h.hooks.ensure(sid), false);
    assert.equal(h.lookupCalls, 2, `${type} invalidates the negative cache`);
    assert.equal(h.logs.length, 2, `${type} also resets the failure log rate limit`);
  }
});

test("failure log rate-limit is per session", async () => {
  const h = makeHooks({ sessionInfo: async () => failing() });
  assert.equal(await h.hooks.ensure("ses_a"), false);
  assert.equal(await h.hooks.ensure("ses_a"), false);
  assert.equal(await h.hooks.ensure("ses_b"), false);
  assert.equal(h.lookupCalls, 2);
  assert.equal(h.logs.length, 2);
  assert.match(h.logs[0], /ses_a/);
  assert.match(h.logs[1], /ses_b/);
});

test("concurrent ensure() calls share one in-flight lookup", async () => {
  const h = makeHooks({ sessionInfo: async () => failing() });
  const results = await Promise.all(Array.from({ length: 10 }, () => h.hooks.ensure("ses_c")));
  assert.ok(results.every((r) => r === false));
  assert.equal(h.lookupCalls, 1);
  assert.equal(h.logs.length, 1);
});

test("identification order is preserved: self -> journal -> ancestor", async () => {
  const mark = { run: "r1", task: "t1", attempt: "a1", profile: "write" };
  const infos = {
    ses_self: { id: "ses_self", parentID: null, metadata: { ve: mark } },
    ses_journal: { id: "ses_journal", parentID: null, metadata: null },
    ses_child: { id: "ses_child", parentID: "ses_parent", metadata: null },
    ses_parent: { id: "ses_parent", parentID: null, metadata: { ve: mark } },
  };
  const lookup = async (sid) => infos[sid] ?? null;

  // self mark with a profile: identified by self, journal is never consulted
  const hSelf = makeHooks({ sessionInfo: lookup });
  assert.equal(await hSelf.hooks.ensure("ses_self"), true);
  assert.deepEqual(hSelf.order, ["lookup:ses_self", "fork:ses_self"]);
  assert.equal(hSelf.forks[0].mark.via, "self");
  assert.equal(hSelf.journalCalls, 0);

  // no self mark: journal restore is tried before the ancestor chain
  const hJournal = makeHooks({ sessionInfo: lookup, restoreFromJournal: async (sid) => sid === "ses_journal" });
  assert.equal(await hJournal.hooks.ensure("ses_journal"), true);
  assert.deepEqual(hJournal.order, ["lookup:ses_journal", "journal:ses_journal"]);
  assert.equal(hJournal.forks.length, 0);

  // no self mark and no journal: ancestor mark is used last
  const hAncestor = makeHooks({ sessionInfo: lookup });
  assert.equal(await hAncestor.hooks.ensure("ses_child"), true);
  assert.deepEqual(hAncestor.order, ["lookup:ses_child", "journal:ses_child", "lookup:ses_parent", "fork:ses_child"]);
  assert.equal(hAncestor.forks[0].mark.via, "ancestor");
  assert.equal(hAncestor.forks[0].mark.ancestor, "ses_parent");
});

test("a successful lookup after TTL expiry is cached positively", async () => {
  let fail = true;
  const h = makeHooks({
    sessionInfo: async (sid) => {
      if (fail) throw new Error("lookup boom");
      return { id: sid, parentID: null, metadata: { ve: { run: "r1", task: "t1", attempt: "a1", profile: "read" } } };
    },
  });
  assert.equal(await h.hooks.ensure("ses_recover"), false);
  assert.equal(h.lookupCalls, 1);

  h.clock.jump(LOOKUP_FAIL_TTL_MS);
  fail = false;
  assert.equal(await h.hooks.ensure("ses_recover"), true);
  assert.equal(h.lookupCalls, 2);
  assert.equal(h.logs.length, 1, "a success adds no failure log");

  // positive cache: another ensure() makes no new runtime lookup
  assert.equal(await h.hooks.ensure("ses_recover"), true);
  assert.equal(h.lookupCalls, 2);
});
