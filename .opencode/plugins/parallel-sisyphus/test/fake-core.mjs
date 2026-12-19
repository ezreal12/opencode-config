// Fake core + fake render + fake runtime for tools.test.mjs.
// Follows CONTRACT-v2.md section 4 (core API) and the render API of render.mjs. Every call is recorded in `calls`.
// Return shapes below are the shapes tools.mjs documents as its assumptions about the real core (see IMPL-STATUS-B.md).

const snapshot = (runId) => ({
  id: runId, root: runId, parentRun: null, owner: "ses_parent", depth: 0, state: "running", verified: false, cost: 0.2, createdAt: 1,
  plan: { objective: "목표", campaign: null, max_concurrent: 2, budget: {}, constraints: {}, verify: null },
  tasks: [
    { id: "w01", title: "첫째", agent: "explore", profile: "read", state: "active", depth: 1, attempts: 1, sid: "ses_w01", attemptState: "working", lastActivity: 0, awaiting: null, summary: "", cost: 0.1, stalled: false },
    { id: "w02", title: "둘째", agent: "explore", profile: "read", state: "done", depth: 1, attempts: 1, sid: "ses_w02", attemptState: "reported_done", lastActivity: 0, awaiting: null, summary: "끝", cost: 0.1, stalled: false },
  ],
});

/** Default `data` of core.view() per mode. */
export function defaultViewData(mode, req = {}) {
  const runId = req.runId ?? "run7f3a";
  switch (mode) {
    case "tree":
      return { runs: [snapshot(runId)], active: 1, total: 2, queued: 0, cost: 0.2, focusRun: runId };
    case "status":
      return {
        header: { active: 1, total: 2, queued: 0, cost: 0.2 },
        nodes: [{ id: "w01", depth: 1, parent: null, run: runId, state: "running", agent: "explore", startedAt: 1, elapsedMs: 60_000, workMs: 50_000, sinceReportMs: 10_000, sinceActivityMs: 5_000, lastSummary: "", awaiting: null, ignored: 0, milestones: { done: 0, total: 0 }, cost: 0.1 }],
        rest: { count: 1, workMs: 30_000, cost: 0.1 },
      };
    case "comm":
      return { events: [{ seq: 1, t: 0, run: runId, from: "w01", to: "root", signal: "question", delivered: true }] };
    case "node":
      return { task: snapshot(runId).tasks.find((t) => t.id === (req.node ?? "w01")) ?? null, events: [{ seq: 1, t: 0, signal: "blocked", task: req.node ?? "w01", note: "충돌", run: runId, wake: true }] };
    case "runs":
      return { runs: [snapshot(runId)], orphaned: [] };
    case "report":
      return { run: snapshot(runId), events: [{ seq: 1, t: 0, signal: "blocked", task: "w01", note: "충돌", run: runId, wake: true }], subRuns: [] };
    default:
      return {};
  }
}

export function createFakeCore(overrides = {}) {
  const calls = [];
  let waiter = null;
  const rec = (method, ...args) => calls.push({ method, args });
  const psSessions = new Set(["ses_w01", "ses_w02", "ses_child"]);

  const core = {
    calls,
    psSessions,
    hold: false, // when true, wait() stays pending until interruptWait()/release()
    async plan(owner, input) {
      rec("plan", owner, input);
      return { ok: true, planId: "p1_ab12cd", hash: "0123456789ab", waves: [["w01", "w02"]], estimate: { tasks: input?.tasks?.length ?? 0, usd: 0.4 } };
    },
    async start(owner, planId, opts) {
      rec("start", owner, planId, opts);
      return { ok: true, runId: "run7f3a", token: "PSTOK-7f3a9c21" };
    },
    wait(owner, opts) {
      rec("wait", owner, opts);
      if (core.hold) return new Promise((resolve) => { waiter = resolve; });
      return Promise.resolve({ reason: "event", events: [] });
    },
    interruptWait(owner) {
      rec("interruptWait", owner);
      if (!waiter) return false;
      const w = waiter; waiter = null;
      w({ reason: "interrupted", events: [] });
      return true;
    },
    async control(caller, runId, target, action, text, opts) {
      rec("control", caller, runId, target, action, text, opts);
      return { ok: true, results: [{ task: target ?? "*", ok: true, seq: 3 }] };
    },
    async report(sid, input) {
      rec("report", sid, input);
      return { ok: true, pending: [] };
    },
    async ask(sid, input) {
      rec("ask", sid, input);
      return { answer: "A안으로 진행", pending: [] };
    },
    // W2 (fix pass 5): a ps_ask that the child gave up (ESC / pause) goes back to the stored state; the answer may still arrive later.
    cancelAsk(sid) {
      rec("cancelAsk", sid);
      return { ok: true, cancelled: true };
    },
    async view(caller, req) {
      rec("view", caller, req);
      return { ok: true, data: defaultViewData(req?.mode, req) };
    },
    isPsSession(sid) {
      return psSessions.has(sid);
    },
    psContext(sid) {
      return psSessions.has(sid) ? { kind: "child", run: "run7f3a", task: "w02", attempt: 1 } : null;
    },
    release(result = { reason: "event", events: [] }) {
      if (waiter) { const w = waiter; waiter = null; w(result); }
    },
  };
  return Object.assign(core, overrides);
}

export function createFakeRender() {
  const calls = [];
  const rec = (method, ...args) => calls.push({ method, args });
  return {
    calls,
    renderPlanTable(res, plan) { rec("renderPlanTable", res, plan); return `TABLE ${plan.objective} (${res.planId})`; },
    renderEvents(events, opts) { rec("renderEvents", events, opts); return events.map((e) => `#${e.seq} ${e.task} ${e.signal}: ${e.note}`).join("\n"); },
    renderTree(tree, opts) { rec("renderTree", tree, opts); return `TREE runs=${tree.runs.length} focus=${opts?.focusRun ?? ""}`; },
    renderNode(task, events, opts) { rec("renderNode", task, events, opts); return `NODE ${task.id} events=${events.length}`; },
    renderRuns(runs, opts) { rec("renderRuns", runs, opts); return `RUNS ${runs.map((r) => r.id).join(",")} orphaned=${opts?.orphaned?.length ?? 0}`; },
    renderReport(run, events, opts) { rec("renderReport", run, events, opts); return `REPORT ${run.id} events=${events.length}`; },
    renderStatus(data, opts) { rec("renderStatus", data, opts); return `STATUS nodes=${data.nodes.length}`; },
    renderComm(data, opts) { rec("renderComm", data, opts); return `COMM events=${(data.events ?? data).length}`; },
    fitEventCount(events, opts) { rec("fitEventCount", events, opts); return events.length; },
  };
}

export function createFakeRuntime() {
  const calls = [];
  return {
    calls,
    async selectSession(sid) { calls.push({ method: "selectSession", args: [sid] }); },
  };
}

export function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance(ms) { t += ms; }, setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (h) => globalThis.clearTimeout(h) };
}
