/**
 * Verifier-Engine v2 plugin entry (design: docs/2026-11-06-verifier-engine-v2-design.md, 5.24; contract: verifier-engine/CONTRACT-v2.md).
 *
 * One plugin instance == one Supervisor. Child sessions live in the same OpenCode server (parentID), so reports,
 * wakeups, health checks and the TUI tree all come from server facts, not from LLM-written files.
 * The wiring of hooks lives in verifier-engine/plugin-hooks.mjs; this file only builds the real parts.
 *
 * Only ONE function is exported on purpose: OpenCode calls every export of a plugin module as a plugin.
 *
 * Environment (all optional):
 *   VS_JOURNAL_DIR  journal folder (default: <data>/opencode/verifier-engine/<project hash>)
 *   VS_LOG_FILE     append plugin diagnostics here
 *   VS_LIMITS_JSON  JSON object that overrides Supervisor limits (tool_running_max is merged per profile)
 *   VS_TICK_MS      health-check interval (default 5000)
 *   VS_RETENTION_DAYS journal retention (default 14)
 *   VS_INSTANCE_TOKEN  explicit instance token to resume (default: the workspace's persisted token)
 *   VS_LEASE_TTL_MS     heartbeat lease TTL (default 15000)
 *   VS_LEASE_HEARTBEAT_MS heartbeat interval (default 5000)
 *   VS_E2E_EXPOSE_CORE=1  test only: publish { core, runtime, journal, hooks, ... } as globalThis.__psE2E for e2e/drivers.
 *                         Needs VS_E2E_MARKER (any non-empty text naming the harness) as well; without it nothing is published.
 *                         When it is published, one warning line goes to VS_LOG_FILE.
 */
import { tool } from "@opencode-ai/plugin";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSupervisor, DEFAULTS } from "./verifier-engine/core.mjs";
import { createLease } from "./verifier-engine/lease.mjs";
import { createForkProver } from "./verifier-engine/fork-prover.mjs";
import { touched as touchedMs } from "./verifier-engine/fsport.mjs";
import { createJournalStore } from "./verifier-engine/journal.mjs";
import { createHooks, usableTools } from "./verifier-engine/plugin-hooks.mjs";
import * as render from "./verifier-engine/render.mjs";
import { createInServerRuntime } from "./verifier-engine/runtime-inserver.mjs";
import { createTools } from "./verifier-engine/tools.mjs";

function parseLimits() {
  try {
    const raw = process.env.VS_LIMITS_JSON;
    if (!raw) return {};
    const o = JSON.parse(raw);
    if (o.tool_running_max) o.tool_running_max = { ...DEFAULTS.tool_running_max, ...o.tool_running_max };
    return o;
  } catch {
    return {};
  }
}

function dataDir() {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode");
}

function journalDir(directory) {
  if (process.env.VS_JOURNAL_DIR) return process.env.VS_JOURNAL_DIR;
  const id = crypto.createHash("sha1").update(String(directory)).digest("hex").slice(0, 12);
  return path.join(dataDir(), "verifier-engine", id);
}

function numberFromEnv(name, fallback, min, max) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function freshInstanceToken() {
  return `inst_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

/**
 * Pick and exclusively claim this process's instance token.
 *
 * One workspace has one persisted token so a normal restart resumes its run namespace.
 * A second TUI on the same workspace cannot claim that live token; it gets its own token
 * instead, so both processes have separate run/attempt namespaces and journals.
 *
 * w05: an observer (the persisted token was live at plugin load) promotes with claimFreshToken
 * only when it really participates (first VS tool call), leaving the live persisted token file
 * and its owner's lease untouched.
 */
function acquireInstanceLease({ lease, ttlMs, log, promoteObserver = false }) {
  const explicit = String(process.env.VS_INSTANCE_TOKEN ?? "").trim();
  if (explicit) {
    const claimed = lease.claimToken(explicit, { ttlMs });
    if (!claimed.ok) throw new Error(`VS_INSTANCE_TOKEN ${explicit} is ${claimed.reason}`);
    return { token: explicit, generation: claimed.generation };
  }

  if (promoteObserver) {
    // Still live? Promote to a fresh participant without stealing the owner's token file or generation.
    const observed = lease.observePersisted({ ttlMs });
    if (observed && observed.ok && observed.observer) {
      const promoted = lease.claimFreshToken({ ttlMs });
      if (!promoted.ok) throw new Error(`could not promote observer: ${promoted.reason}`);
      return { token: promoted.token, generation: promoted.generation, promoted: true };
    }
  }

  const saved = lease.loadToken();
  if (saved) {
    const claimed = lease.claimToken(saved, { ttlMs });
    if (claimed.ok) return { token: saved, generation: claimed.generation };
    log(`persisted instance token ${saved} is ${claimed.reason}; starting with a new token`);
  }

  const token = freshInstanceToken();
  const claimed = lease.claimToken(token, { ttlMs });
  if (!claimed.ok) throw new Error(`could not claim a fresh instance token: ${claimed.reason}`);
  if (!saved) {
    try { lease.persistToken(token); } catch (e) { log(`could not persist instance token: ${e?.message || e}`); }
  }
  return { token, generation: claimed.generation };
}

function guardTools(tools, isLost) {
  const out = {};
  for (const [name, def] of Object.entries(tools)) {
    if (!def || typeof def.execute !== "function") { out[name] = def; continue; }
    out[name] = {
      ...def,
      async execute(...args) {
        if (isLost()) throw new Error("Verifier-Engine: this instance's lease was taken over; use the live process");
        return def.execute(...args);
      },
    };
  }
  return out;
}

// VS_HIDDEN_DIRS may arrive as a JSON array or a delimited list. On POSIX a
// harness may join with ':' (path.delimiter) or ';' (the Windows separator),
// and both must split. On Windows ':' is a drive separator ("C:"), so only
// ';' divides a list there and a drive letter must survive intact.
function splitHiddenDirs(raw, delimiter = path.delimiter) {
  if (typeof raw !== "string" || raw === "") return [];
  if (delimiter === ";") return raw.split(";");
  return raw.split(/[:;]/);
}

// Tests read this instead of adding a second module export (OpenCode calls
// every export as a plugin factory).
globalThis[Symbol.for("verifier-engine.testHelpers")] = Object.freeze({ splitHiddenDirs });

const VS_SINGLETON = Symbol.for("verifier-engine.singleton.v1");
const singletonRegistry = () => (globalThis[VS_SINGLETON] ??= new Map());

async function createPlugin({ client, serverUrl, directory = process.cwd() }) {
  const logFile = process.env.VS_LOG_FILE;
  const log = (msg) => {
    if (!logFile) return;
    try {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`, "utf8");
    } catch {}
  };
  const clock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h) };

  // VS_HIDDEN_DIRS (E2E harness only): extra folders/files PS children must not read, as a JSON array or a path.delimiter list. The harness
  // loads the plugin from a copy inside the seed project; children would read the plugin's own source there and plan from it.
  const hiddenDirs = () => {
    const raw = process.env.VS_HIDDEN_DIRS;
    if (!raw) return [];
    let list;
    try { list = JSON.parse(raw); } catch { list = splitHiddenDirs(raw); }
    const out = [];
    for (const p of Array.isArray(list) ? list : []) {
      if (typeof p !== "string" || !p.trim()) continue;
      const abs = path.resolve(directory, p);
      out.push(abs, abs.split(path.sep).join("/"));
    }
    return [...new Set(out)];
  };

  try {
    const jdir = journalDir(directory);
    const leaseTtlMs = numberFromEnv("VS_LEASE_TTL_MS", 15_000, 2_000, 600_000);
    const heartbeatMs = numberFromEnv("VS_LEASE_HEARTBEAT_MS", 5_000, 500, Math.max(500, Math.floor(leaseTtlMs / 2)));
    const tickMs = Number(process.env.VS_TICK_MS || 5000);
    const lease = createLease({ dir: jdir });
    const runtime = createInServerRuntime({ client, serverUrl, directory, clock });

    // w05 scoped/observer/lazy: plugin load claims nothing, reads no journal, recovers nothing and starts no timers.
    // A live persisted owner makes this process a read-only observer until the first VS tool call promotes it.
    const observed = lease.observePersisted({ ttlMs: leaseTtlMs });
    const isObserver = !!(observed && observed.ok && observed.observer);
    const state = { active: null, activating: null, mode: isObserver ? "observer" : "lazy", leaseLost: false };
    if (isObserver) log(`plugin observer directory=${directory} journal=${jdir} token=${observed.token} generation=${observed.generation}`);
    else log(`plugin lazy directory=${directory} journal=${jdir} persisted=${observed?.reason ?? "none"}`);

    // Tools are registered eagerly (their schemas are static) but every core call goes through this proxy,
    // so nothing touches the supervisor until the first tool call activates the plugin.
    const coreProxy = new Proxy({}, {
      get(_target, prop) {
        if (prop === "then") return undefined;
        return (...args) => {
          const core = state.active?.core;
          if (!core) throw new Error("Verifier-Engine core is not initialized");
          const fn = core[prop];
          if (typeof fn !== "function") throw new Error(`Verifier-Engine core has no method ${String(prop)}`);
          return fn.apply(core, args);
        };
      },
      has(_target, prop) {
        return !!state.active?.core && prop in state.active.core;
      },
    });

    const rawTools = usableTools(createTools({ core: coreProxy, runtime, render, tool, clock, log }), log);
    const guardedTools = guardTools(rawTools, () => state.leaseLost);
    const wrappedTools = {};

    function buildCore({ token, journal }) {
      return createSupervisor({
        runtime,
        clock,
        journal,
        fs: {
          exists: (p) => fs.existsSync(path.isAbsolute(p) ? p : path.join(directory, p)),
          // B5 / round 6 P2: newest of mtime, ctime and birthtime in ms (artifact freshness of a write task: made, moved or changed in this
          // Attempt); undefined when the file is missing or unreadable
          touched: (p) => touchedMs(path.isAbsolute(p) ? p : path.join(directory, p)),
        },
        limits: parseLimits(),
        directory,
        rand: () => Math.random(),
        projectRoot: path.resolve(directory),
        dataDirs: { journalDir: path.resolve(jdir), dataDir: path.resolve(dataDir()), hiddenDirs: hiddenDirs() },
        forkProver: createForkProver({ runtime, log }),
        instanceToken: token,
      });
    }

    async function doActivate() {
      const promoteObserver = state.mode === "observer";
      const acquired = acquireInstanceLease({ lease, ttlMs: leaseTtlMs, log, promoteObserver });
      const token = acquired.token;
      let generation = acquired.generation;
      try {
        const journal = createJournalStore({ dir: jdir, clock });
        const core = buildCore({ token, journal });
        try {
          const retentionMs = Number(process.env.VS_RETENTION_DAYS || 14) * 86_400_000;
          journal.cleanup(retentionMs);
          // Scoped recovery (w01/w05): only this instance token's run_<token>_* and _global_<token>* files.
          const events = typeof journal.loadForInstance === "function" ? journal.loadForInstance(token) : journal.loadAll();
          await core.recover(events);
        } catch (e) {
          log(`startup recovery failed: ${e?.stack || e}`);
        }

        const { hooks, ensure, stop } = createHooks({ core, runtime, tools: wrappedTools, clock, log, env: process.env, serverUrl, directory });
        const active = { lease, token, generation, journal, runtime, core, hooks, ensure, stop, timers: [] };
        state.active = active;
        state.mode = promoteObserver ? "promoted" : "active";

        const releaseLease = () => {
          try { lease.releaseToken(token, { generation: active.generation }); } catch { /* process is exiting */ }
        };
        process.once("exit", releaseLease);

        // Test-only: the deterministic E2E drivers (e2e/drivers) script the core of THIS instance. They load a second,
        // project-local plugin that reads this handle; nothing is exposed unless the harness sets the variable.
        // Default off. A flag alone is not enough: the harness must also name itself in VS_E2E_MARKER, so a stray variable in a
        // normal environment cannot hand the core to other code in the server process.
        if (process.env.VS_E2E_EXPOSE_CORE === "1") {
          const marker = String(process.env.VS_E2E_MARKER ?? "").trim();
          if (marker) {
            globalThis.__psE2E = { core, runtime, journal, hooks, ensure, tools: wrappedTools, clock, log };
            log(`WARNING VS_E2E_EXPOSE_CORE active (marker=${marker}): the core is published as globalThis.__psE2E. Test use only.`);
          } else {
            log("VS_E2E_EXPOSE_CORE ignored: VS_E2E_MARKER is not set");
          }
        }

        const beat = () => {
          try { return lease.heartbeat(token, { generation: active.generation }); }
          catch (e) { return { ok: false, reason: `heartbeat_error:${e?.message || e}` }; }
        };
        const lose = (reason) => {
          if (state.leaseLost) return;
          state.leaseLost = true;
          active.leaseLost = true;
          for (const t of active.timers) clearInterval(t);
          try { stop?.(); } catch { /* best effort */ }
          log(`instance lease lost token=${token} generation=${active.generation} reason=${reason}`);
        };

        const heartbeatTimer = setInterval(() => {
          const beatResult = beat();
          if (!beatResult.ok) { lose(beatResult.reason); return; }
          active.generation = beatResult.generation;
        }, heartbeatMs);
        heartbeatTimer.unref?.();
        active.timers.push(heartbeatTimer);

        const tickTimer = setInterval(() => {
          Promise.resolve()
            .then(() => {
              if (state.leaseLost) return;
              const beatResult = beat();
              if (!beatResult.ok) { lose(beatResult.reason); return; }
              active.generation = beatResult.generation;
              return core.tick();
            })
            .catch((e) => log(`tick failed: ${e?.stack || e}`));
        }, tickMs);
        tickTimer.unref?.();
        active.timers.push(tickTimer);

        generation = active.generation;
        log(`plugin init directory=${directory} serverUrl=${serverUrl} journal=${jdir} token=${token} generation=${generation} ttlMs=${leaseTtlMs} heartbeatMs=${heartbeatMs} tickMs=${tickMs} tools=${Object.keys(wrappedTools).join(",")}${promoteObserver ? " mode=promoted" : ""}`);
        return active;
      } catch (e) {
        try { lease.releaseToken(token, { generation }); } catch { /* best effort */ }
        throw e;
      }
    }

    function activate() {
      if (state.active) return Promise.resolve(state.active);
      if (state.activating) return state.activating;
      state.activating = doActivate().finally(() => { state.activating = null; });
      return state.activating;
    }

    for (const [name, def] of Object.entries(guardedTools)) {
      if (!def || typeof def.execute !== "function") { wrappedTools[name] = def; continue; }
      wrappedTools[name] = {
        ...def,
        async execute(...args) {
          if (!state.active) {
            try {
              await activate();
            } catch (e) {
              return `[error] Verifier-Engine 초기화 실패: ${e?.message || e}`;
            }
          }
          return def.execute(...args);
        },
      };
    }

    const hookNames = ["event", "tool.execute.before", "tool.execute.after", "chat.message", "shell.env", "experimental.session.compacting"];
    const hooksObject = { tool: wrappedTools };
    for (const name of hookNames) {
      hooksObject[name] = async (...args) => {
        let active = state.active;
        if (!active) {
          // An observer never promotes on hooks: only the first VS tool call promotes it (w05).
          if (state.mode === "observer") return;
          try { active = await activate(); } catch { return; }
        }
        const fn = active.hooks?.[name];
        if (typeof fn !== "function") return;
        return fn(...args);
      };
    }

    // Test-only E2E handle: keep the historical eager publication when the harness explicitly asks for it.
    if (process.env.VS_E2E_EXPOSE_CORE === "1" && String(process.env.VS_E2E_MARKER ?? "").trim()) {
      try { await activate(); } catch { /* logged by doActivate */ }
    }

    return hooksObject;
  } catch (e) {
    log(`plugin init failed: ${e?.stack || e}`);
    return {};
  }
}

/**
 * The only export: OpenCode calls every export of a plugin module as a plugin, so two copies of this
 * file (project + global) or two loads of it land in one process and must not build two supervisors
 * for the same workspace. A child created by core A is unknown to core B, whose guard then falls back
 * to an ancestor read profile and denies that child's writes.
 *
 * The registry is keyed by the workspace directory and lives on globalThis under a Symbol.for key, so
 * every module instance in this process shares it while other processes and other workspaces do not.
 */
export const VerifierEnginePlugin = async (args) => {
  const registry = singletonRegistry();
  const key = String(args?.directory ?? process.cwd());
  const existing = registry.get(key);
  if (existing) return existing;
  // The registry holds the Promise, not the resolved hooks, so two loads that race on the same tick
  // still share one init (and therefore one lease, one journal owner and one supervisor).
  const pending = createPlugin(args ?? {}).then(
    (hooks) => {
      // A failed init returns {} and releases its lease, so the next load must be allowed to try again.
      if (!hooks || Object.keys(hooks).length === 0) registry.delete(key);
      return hooks;
    },
    (err) => {
      registry.delete(key);
      throw err;
    },
  );
  registry.set(key, pending);
  return pending;
};
