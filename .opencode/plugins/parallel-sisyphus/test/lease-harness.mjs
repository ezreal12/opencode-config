// Sandbox test harness that puts a real file lease in front of the supervisor core.
//
// The ONLY wiring change from test/fake-runtime.mjs: the `liveInstances` Set handed to
// createSupervisor is refreshed from lease.listLive(ttlMs) before every recover() and tick().
// The core holds that Set by reference (core.mjs:1060), so mutating it in place updates
// foreignLive() (core.mjs:1067) for the next command.
//
// Nothing here touches the production plugin; this is a sandbox proof of the lifecycle.

import { createSupervisor } from "../core.mjs";
import { createLease } from "../lease.mjs";
import {
  createFakeRuntime,
  createFakeClock,
  createMemoryJournal,
  createFakeFs,
  T,
  P,
} from "./fake-runtime.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One supervisor process with its own clock/runtime/fs/rand, a lease heartbeat, and a
 * live-lease-refreshed Set of instance tokens.
 */
export function createLeasedSupervisor({
  dir,
  token,
  journal = createMemoryJournal(),
  limits = {},
  seed = 7,
  ttlMs = 10_000,
  lease,
  generation,
  heartbeatOnRefresh = true,
  register = true,
} = {}) {
  const clock = createFakeClock();
  const runtime = createFakeRuntime({ clock });
  const fs = createFakeFs();
  const lz = lease ?? createLease({ dir });
  const live = new Set(); // the very object passed to the core
  let gen = generation;
  let stopped = false;

  if (register) {
    const r = lz.heartbeat(token, gen === undefined ? {} : { generation: gen });
    if (r.ok) gen = r.generation;
  }

  let s = seed;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const core = createSupervisor({ runtime, clock, journal, fs, limits, instanceToken: token, liveInstances: live, rand });
  runtime.attach((event) => core.onRuntime(event));

  /**
   * Refresh this process's heartbeat, then rebuild the live Set from the lease files.
   * A fenced heartbeat (a newer generation exists) stops this process's heartbeats.
   */
  function refresh() {
    if (!stopped && heartbeatOnRefresh) {
      const r = lz.heartbeat(token, gen === undefined ? {} : { generation: gen });
      if (r.ok) gen = r.generation;
      else if (r.reason === "fenced") stopped = true;
    }
    live.clear();
    for (const t of lz.listLive(ttlMs)) live.add(t);
    return live;
  }

  /** Recovery with a live set that reflects the files on disk right now. */
  async function recover(contents) {
    refresh();
    return core.recover(contents);
  }

  /** The supervisor tick, preceded by a lease refresh. */
  async function tick() {
    refresh();
    return core.tick();
  }

  /** Simulated crash: stop heartbeating. `removeFile` also unlinks the lease (crash + cleanup). */
  function crash({ removeFile = false } = {}) {
    stopped = true;
    if (removeFile) lz.remove(token);
  }

  /** Clean shutdown: stop heartbeating and remove the lease. */
  function shutdown() {
    stopped = true;
    lz.remove(token);
  }

  return {
    core,
    runtime,
    clock,
    journal,
    fs,
    token,
    lease: lz,
    live,
    refresh,
    recover,
    tick,
    crash,
    shutdown,
    get generation() { return gen; },
    get stopped() { return stopped; },
    current: () => lz.read(token),
  };
}

/** plan + start; returns the new run id. */
export async function planAndStart(sup, tasks, owner = "root") {
  const planned = await sup.core.plan(owner, P(tasks));
  if (!planned.ok) throw new Error(`plan rejected: ${JSON.stringify(planned.errors)}`);
  const started = await sup.core.start(owner, planned.planId);
  if (!started.ok) throw new Error(`start failed: ${JSON.stringify(started)}`);
  return started.runId;
}

export const stateOf = (sup, runId) => sup.core.snapshot(runId)?.tasks.map((t) => t.state) ?? null;
export const taskOf = (sup, runId, id) => sup.core.snapshot(runId)?.tasks.find((t) => t.id === id) ?? null;

/** Prompts this process sent for one run (buildPrompt embeds "run <id>", core.mjs:2085). */
export function promptsForRun(sup, runId) {
  const re = new RegExp(`(^|\\s)run ${runId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9])`);
  return sup.runtime.prompts().filter((p) => typeof p.text === "string" && re.test(p.text));
}

/** All run.created events in a journal map, in first-seen order. */
export function createdRuns(contents) {
  const out = [];
  for (const list of contents.values()) {
    if (!Array.isArray(list)) continue;
    for (const ev of list) if (ev.kind === "run.created") out.push(ev);
  }
  return out;
}

/**
 * Classify every run in the journal against this process's live set. This is what makes the
 * legacy rule explicit instead of silent: a run with no instance is reported as `legacy`.
 */
export function auditOwnership(sup, contents) {
  const own = sup.token;
  const out = { own: [], foreignLive: [], foreignDead: [], legacy: [] };
  for (const ev of createdRuns(contents)) {
    if (ev.instance === undefined || ev.instance === null) out.legacy.push(ev.run);
    else if (ev.instance === own) out.own.push(ev.run);
    else if (sup.live.has(ev.instance)) out.foreignLive.push(ev.run);
    else out.foreignDead.push(ev.run);
  }
  return out;
}

export { sleep, T, P };
