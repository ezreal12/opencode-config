// W3 core + E2E harness for .opencode/plugins/verifier-loop-controller.js
//
// Self-contained ESM test. It builds a throw-away sandbox under os.tmpdir(),
// installs a minimal fake of @opencode-ai/plugin, loads the controller by file
// URL, and drives the exported tools + hooks directly. No external deps.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEED = path.resolve(HERE, "..", "..");
const CONTROLLER = path.join(SEED, ".opencode", "plugins", "verifier-loop-controller.js");
const CORE_MJS = path.join(SEED, ".opencode", "plugins", "verifier-engine", "core.mjs");
const EVIDENCE = path.join(HERE, "evidence");

const LOG = [];
const CORE_RESULTS = [];
const E2E_RESULTS = [];
const LEGACY_RESULTS = [];
let NODE_CHECK_OK = false;
let FORBIDDEN_OK = false;

function log(...parts) {
  const line = parts
    .map((p) => (typeof p === "string" ? p : JSON.stringify(p)))
    .join(" ");
  LOG.push(line);
  console.log(line);
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(
      label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual),
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordInto(list, name, pass, detail) {
  list.push({ name, pass: Boolean(pass), detail: String(detail) });
  log((pass ? "PASS " : "FAIL ") + name + ": " + detail);
}

async function runCaseInto(list, name, fn) {
  try {
    const detail = await fn();
    recordInto(list, name, true, detail === undefined ? "ok" : detail);
  } catch (err) {
    recordInto(list, name, false, err && err.message ? err.message : String(err));
  }
}

async function runCase(name, fn) {
  return runCaseInto(CORE_RESULTS, name, fn);
}

async function runE2E(name, fn) {
  return runCaseInto(E2E_RESULTS, name, fn);
}

async function runLegacy(name, fn) {
  return runCaseInto(LEGACY_RESULTS, name, fn);
}

const FAKE_PLUGIN_INDEX = [
  "const schema = () => { const o = {}; o.optional=()=>o; o.describe=()=>o; o.min=()=>o; o.max=()=>o; return o; };",
  "const z = { string: schema, array: schema, boolean: schema, number: schema, object: schema, union: schema, any: schema };",
  "const tool = (def) => def;",
  "tool.schema = z;",
  "export { tool };",
  "",
].join("\n");

function buildSandbox() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "vtl-w3-"));
  fs.writeFileSync(path.join(sandbox, "package.json"), JSON.stringify({ type: "module" }), "utf8");
  fs.copyFileSync(CONTROLLER, path.join(sandbox, "plugin.mjs"));
  const pkgDir = path.join(sandbox, "node_modules", "@opencode-ai", "plugin");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "@opencode-ai/plugin", version: "0.0.0", type: "module", main: "index.js" }),
    "utf8",
  );
  fs.writeFileSync(path.join(pkgDir, "index.js"), FAKE_PLUGIN_INDEX, "utf8");
  return sandbox;
}

const INJECTIONS = [];

const FAKE_CLIENT = {
  session: {
    promptAsync: async (payload) => {
      INJECTIONS.push(payload);
      return {};
    },
    prompt: async (payload) => {
      INJECTIONS.push(payload);
      return {};
    },
  },
};

function injectionsFor(sessionID) {
  return INJECTIONS.filter((p) => p && p.path && p.path.id === sessionID).map((p) => {
    const part = p.body && Array.isArray(p.body.parts) ? p.body.parts[0] : null;
    return {
      payload: p,
      text: part && typeof part.text === "string" ? part.text : "",
    };
  });
}

let projectCounter = 0;

function makeProject(sandbox, label) {
  projectCounter += 1;
  const dir = path.join(
    sandbox,
    "projects",
    String(projectCounter).padStart(2, "0") + "-" + label,
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function vt(prompt) {
  const lines = String(prompt).split("\n");
  let first = "";
  for (const line of lines) {
    if (line.trim() !== "") {
      first = line.trim();
      break;
    }
  }
  if (!first.startsWith("VTL:")) return null;
  try {
    return JSON.parse(first.slice(4));
  } catch {
    return null;
  }
}

let DSHARED = null;
let FSHARED = null;

async function main() {
  fs.mkdirSync(EVIDENCE, { recursive: true });

  const sandbox = buildSandbox();
  log("sandbox=" + sandbox);
  log("controller=" + CONTROLLER);
  const pluginMod = await import(pathToFileURL(path.join(sandbox, "plugin.mjs")).href);
  // Helpers are not module exports (OpenCode would call them as plugin factories).
  const mod = {
    ...pluginMod,
    ...(globalThis[Symbol.for("verifier-loop-controller.testHelpers")] || {}),
  };
  log(
    "controller export ok: parseEnvelope=" +
      typeof mod.parseEnvelope +
      " factory=" +
      typeof mod.VerifierLoopControllerPlugin,
  );

  async function makeApi(projectDir, sessionID) {
    const plugin = await mod.VerifierLoopControllerPlugin({
      client: FAKE_CLIENT,
      directory: projectDir,
    });
    const api = {
      plugin,
      projectDir,
      sessionID,
      async call(toolName, args, sid, agent) {
        const ctx = { sessionID: sid === undefined ? sessionID : sid };
        if (agent !== undefined) ctx.agent = agent;
        const out = await plugin.tool[toolName].execute(args || {}, ctx);
        return JSON.parse(out);
      },
      before(input, output) {
        return plugin["tool.execute.before"](input, output);
      },
      after(input, output) {
        return plugin["tool.execute.after"](input, output);
      },
    };
    return api;
  }

  async function openOne(api, task) {
    const r = await api.call("verifier_loop_open", {
      task: task || "single-condition task",
      conditions: [{ id: "C1", text: "the single condition" }],
    });
    assert(r && r.ok === true, "open one failed: " + JSON.stringify(r));
    return r;
  }

  async function openTwo(api) {
    const r = await api.call("verifier_loop_open", {
      task: "two-condition task",
      conditions: [
        { id: "C1", text: "first condition" },
        { id: "C2", text: "second condition" },
      ],
    });
    assert(r && r.ok === true, "open two failed: " + JSON.stringify(r));
    return r;
  }

  // The verifier progress gate requires a todowrite before dispatch. Mark the
  // session the way a real lead does.
  async function markTodos(api) {
    await api.before(
      { tool: "todowrite", sessionID: api.sessionID },
      { args: { todos: [{ content: "work unit", status: "in_progress" }] } },
    );
  }

  async function doWork(api, callID) {
    await markTodos(api);
    const nx = await api.call("verifier_loop_next", {});
    assertEqual(nx.action, "work", "doWork next.action");
    assert(Array.isArray(nx.calls) && nx.calls.length === 1, "doWork expected one call");
    const prompt = nx.calls[0].prompt;
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID },
      { args: { prompt } },
    );
    await api.after(
      { tool: "task", sessionID: api.sessionID, callID, args: { prompt } },
      {},
    );
    return nx;
  }

  // -------------------------------------------------------------------------
  // A. envelope
  // -------------------------------------------------------------------------
  await runCase("A.envelope", async () => {
    const good = mod.parseEnvelope(
      'VTL: {"v":1,"run_id":"x","phase":"work","condition":null,"token":""}\nbody',
    );
    assertEqual(good.ok, true, "good.ok");
    assertEqual(good.envelope.run_id, "x", "good.run_id");

    const missing = mod.parseEnvelope("no envelope\nbody");
    assertEqual(missing.ok, false, "missing.ok");
    assertEqual(missing.error.code, "missing_envelope", "missing.code");

    const invalid = mod.parseEnvelope("VTL: {bad json}");
    assertEqual(invalid.ok, false, "invalid.ok");
    assertEqual(invalid.error.code, "invalid_json", "invalid.code");

    return "ok=true; missing -> missing_envelope; bad json -> invalid_json";
  });

  // -------------------------------------------------------------------------
  // B. zero conditions
  // -------------------------------------------------------------------------
  await runCase("B.zero", async () => {
    const dir = makeProject(sandbox, "zero");
    const api = await makeApi(dir, "ses-zero");

    const denied = await api.call("verifier_loop_open", { task: "z", conditions: [] });
    assertEqual(denied.ok, false, "denied.ok");
    assertEqual(denied.error.code, "zero_not_authorized", "denied.code");

    const allowed = await api.call("verifier_loop_open", {
      task: "z",
      conditions: [],
      zero_authorized: true,
      zero_reason: "user said zero",
    });
    assertEqual(allowed.ok, true, "allowed.ok");

    const six = [
      { id: "C1", text: "cap one" },
      { id: "C2", text: "cap two" },
      { id: "C3", text: "cap three" },
      { id: "C4", text: "cap four" },
      { id: "C5", text: "cap five" },
      { id: "C6", text: "cap six" },
    ];
    const leadCap = await api.call(
      "verifier_loop_open",
      { task: "lead cap", conditions: six },
      "ses-cap-lead",
    );
    assertEqual(leadCap.ok, false, "lead 6th condition ok");
    assertEqual(leadCap.error.code, "invalid_conditions", "lead 6th condition code");

    const sisCap = await api.call(
      "verifier_loop_open",
      { task: "sisyphus cap", conditions: six },
      "ses-cap-sisyphus",
      "Verifier-Sisyphus",
    );
    assertEqual(sisCap.ok, true, "sisyphus 6 conditions ok");

    const coreText = fs.readFileSync(CORE_MJS, "utf8");
    const realCaps = mod.parseEngineCaps(coreText);
    assert(realCaps, "parseEngineCaps(core.mjs) returned null");
    assertEqual(realCaps.global_limit, 15, "core global_limit");
    assertEqual(realCaps.tree_task_max, 30, "core tree_task_max");
    assertEqual(realCaps.max_live_sessions, 45, "core max_live_sessions");
    const ctrlCaps = mod.resolveEngineCaps(SEED);
    assertEqual(ctrlCaps.global_limit, realCaps.global_limit, "controller global_limit");
    assertEqual(ctrlCaps.tree_task_max, realCaps.tree_task_max, "controller tree_task_max");
    assertEqual(ctrlCaps.max_live_sessions, realCaps.max_live_sessions, "controller max_live_sessions");
    assertEqual(mod.conditionCapForAgent("Verifier-Sisyphus", ctrlCaps), 30, "sisyphus condition cap");
    assertEqual(mod.conditionCapForAgent("Verifier-Team-Lead", ctrlCaps), 5, "lead condition cap");

    const second = await mod.VerifierLoopControllerPlugin({ client: FAKE_CLIENT, directory: api.projectDir });
    assert(second && typeof second === "object", "second factory instance not an object");
    assert(!second.tool, "second instance exposed a tool map (duplicate-load guard failed)");
    assert(!second["tool.execute.before"], "second instance exposed a before hook");

    return "unauthorized -> zero_not_authorized; authorized -> ok; lead 6th rejected; sisyphus 6 allowed; caps match core.mjs 15/30/45; duplicate load inert";
  });

  // -------------------------------------------------------------------------
  // C. malformed envelope + run mismatch
  // -------------------------------------------------------------------------
  await runCase("C.malformed_and_run_mismatch", async () => {
    const dir = makeProject(sandbox, "mismatch");
    const api = await makeApi(dir, "ses-c");
    await openOne(api);

    const nx = await api.call("verifier_loop_next", {});
    assertEqual(nx.action, "work", "next.action");
    const prompt = nx.calls[0].prompt;
    const sane = mod.parseEnvelope(prompt);
    assertEqual(sane.ok, true, "controller-generated prompt parses");

    let runErr = null;
    try {
      await api.before(
        { tool: "task", sessionID: api.sessionID, callID: "mm-1" },
        {
          args: {
            prompt:
              'VTL: {"v":1,"run_id":"vtl-wrong","phase":"work","condition":null,"token":""}\nbody',
          },
        },
      );
    } catch (err) {
      runErr = err;
    }
    assert(runErr, "task with wrong run_id did not throw");
    assert(
      /run_mismatch/.test(String(runErr && runErr.message ? runErr.message : runErr)),
      "run_mismatch missing: " + String(runErr && runErr.message ? runErr.message : runErr),
    );

    let envelopeErr = null;
    try {
      await api.before(
        { tool: "task", sessionID: api.sessionID, callID: "mm-2" },
        { args: { prompt: "please do the work, no envelope here" } },
      );
    } catch (err) {
      envelopeErr = err;
    }
    assert(envelopeErr, "task without VTL line did not throw");
    assert(
      /missing_envelope/.test(
        String(envelopeErr && envelopeErr.message ? envelopeErr.message : envelopeErr),
      ),
      "missing_envelope missing: " +
        String(envelopeErr && envelopeErr.message ? envelopeErr.message : envelopeErr),
    );

    return "wrong run_id -> run_mismatch; no VTL line -> missing_envelope";
  });

  // -------------------------------------------------------------------------
  // D. begin_dispatch subset
  // -------------------------------------------------------------------------
  await runCase("D.begin_dispatch_subset", async () => {
    const dir = makeProject(sandbox, "dispatch");
    const api = await makeApi(dir, "ses-d");
    await openTwo(api);
    await doWork(api, "work-d");

    const subset = await api.call("verifier_loop_begin_dispatch", {
      condition_ids: ["C1"],
    });
    assertEqual(subset.ok, false, "subset.ok");
    assertEqual(subset.error.code, "missing_conditions", "subset.code");

    const full = await api.call("verifier_loop_begin_dispatch", {
      condition_ids: ["C1", "C2"],
    });
    assertEqual(full.ok, true, "full.ok");
    assertEqual(full.calls.length, 2, "full.calls.length");

    DSHARED = { api, full };
    return "subset [C1] -> missing_conditions; full -> ok with 2 calls";
  });

  // -------------------------------------------------------------------------
  // E. record_verdict
  // -------------------------------------------------------------------------
  await runCase("E.record_verdict", async () => {
    assert(DSHARED, "D did not complete; E cannot run");
    const { api, full } = DSHARED;
    const runId = full.run_id;

    let c1 = null;
    for (const c of full.calls) {
      const env = vt(c.prompt);
      if (env && env.condition === "C1") c1 = env;
    }
    assert(c1, "no verify call for C1 in dispatch result");
    assertEqual(c1.run_id, runId, "C1 envelope run_id");
    assert(typeof c1.token === "string" && c1.token.length > 0, "C1 token is empty");
    writeChecklist(api.projectDir, runId, "verify-01.md");
    const c1call = full.calls.find((c) => {
      const env = vt(c.prompt);
      return env && env.condition === "C1";
    });
    assert(c1call, "no C1 call for dispatch");
    const c1CallID = "verify-C1-e";
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID: c1CallID },
      { args: { prompt: c1call.prompt } },
    );

    const bad = await api.call("verifier_loop_record_verdict", {
      run_id: runId,
      condition_id: "C1",
      token: "bad",
      verdict: "PASS",
    }, api.sessionID + "-verifier");
    assertEqual(bad.ok, false, "bad token ok");
    assertEqual(bad.error.code, "invalid_token", "bad token code");

    const good = await api.call("verifier_loop_record_verdict", {
      run_id: runId,
      condition_id: "C1",
      token: c1.token,
      verdict: "PASS",
      reason: "checked",
    }, api.sessionID + "-verifier");
    assertEqual(good.ok, true, "good verdict ok");
    assertEqual(good.status, "pass", "good verdict status");

    const again = await api.call("verifier_loop_record_verdict", {
      run_id: runId,
      condition_id: "C1",
      token: c1.token,
      verdict: "PASS",
    }, api.sessionID + "-verifier");
    assertEqual(again.ok, false, "second verdict ok");
    assertEqual(again.error.code, "condition_not_dispatched", "second verdict code");

    return "bad token -> invalid_token; real token PASS -> pass; second -> condition_not_verifiable";
  });

  // -------------------------------------------------------------------------
  // F. BUG-01: before without after must time out and retry work
  // -------------------------------------------------------------------------
  await runCase("F.bug01_before_without_after", async () => {
    const dir = makeProject(sandbox, "bug01");
    const api = await makeApi(dir, "ses-f");
    await openOne(api);

    const nx = await api.call("verifier_loop_next", {});
    assertEqual(nx.action, "work", "first next.action");
    const prompt = nx.calls[0].prompt;

    await api.before(
      { tool: "task", sessionID: api.sessionID, callID: "blocked-1" },
      { args: { prompt } },
    );
    // Deliberately do NOT call after: simulate a blocked/aborted task call.

    process.env.VTL_WORK_TIMEOUT_MS = "100";
    try {
      await sleep(150);
      const st = await api.call("verifier_loop_status", {});
      assertEqual(st.ok, true, "status.ok");
      assert(typeof st.run_id === "string" && st.run_id !== "", "status.run_id");

      const ledgerPath = path.join(
        dir,
        ".opencode",
        "state",
        "verifier-team-loop",
        st.run_id,
        "ledger.json",
      );
      assert(fs.existsSync(ledgerPath), "ledger missing at " + ledgerPath);
      const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
      const units = ledger.work && Array.isArray(ledger.work.units) ? ledger.work.units : [];
      const running = units.filter((u) => u.status === "running");
      assertEqual(running.length, 0, "running work units");
      assertEqual(Object.keys(ledger.inflight || {}).length, 0, "inflight entries");

      const nx2 = await api.call("verifier_loop_next", {});
      assertEqual(nx2.action, "work", "next after timeout");

      FSHARED = { api };
      return "stale work cleared (no running unit, inflight empty); next -> work";
    } finally {
      delete process.env.VTL_WORK_TIMEOUT_MS;
    }
  });

  // -------------------------------------------------------------------------
  // F2. BUG-01 live sequence: the first work task is blocked by another
  // plugin's before hook after the controller recorded it; the retry must
  // release the stale unit instead of leaving a second running unit forever.
  // -------------------------------------------------------------------------
  await runCase("F2.bug01_blocked_first_call", async () => {
    const dir = makeProject(sandbox, "bug01-live");
    const api = await makeApi(dir, "ses-f2");
    const opened = await openTwo(api);
    const runId = opened.run_id;

    const nx = await api.call("verifier_loop_next", {});
    assertEqual(nx.action, "work", "blocked-first next.action");
    const prompt = nx.calls[0].prompt;

    // The controller's before hook records the call, then a different plugin
    // throws before the tool body runs. No after hook will ever fire.
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID: "blocked-first" },
      { args: { prompt } },
    );
    let ledger = readLedgerFile(dir, runId);
    const staleUnits = ledger.work.units.filter(
      (u) => u.status === "running" || u.status === "dispatching",
    );
    assertEqual(staleUnits.length, 1, "precondition: one stale live unit");
    assertEqual(staleUnits[0].status, "dispatching", "precondition: stale unit is provisional");
    assert(ledger.inflight["blocked-first"], "precondition: stale inflight entry missing");

    // The lead retries the same prompt with a new callID.
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID: "retry-first" },
      { args: { prompt } },
    );

    ledger = readLedgerFile(dir, runId);
    // Two-phase dispatch: an unconfirmed retry is `dispatching`, never `running`.
    const running = ledger.work.units.filter(
      (u) => u.status === "running" || u.status === "dispatching",
    );
    assertEqual(running.length, 1, "exactly one live unit after retry");
    assertEqual(running[0].id, "retry-first", "live unit is the retry call");
    assertEqual(running[0].status, "dispatching", "retry unit stays provisional until child evidence");
    const blocked = ledger.work.units.find((u) => u.id === "blocked-first");
    assert(blocked, "blocked unit disappeared");
    assertEqual(blocked.status, "failed", "blocked unit status");
    assertEqual(blocked.reason, "superseded", "blocked unit reason");
    assertEqual(Object.keys(ledger.inflight).length, 1, "inflight entries after retry");
    assert(ledger.inflight["retry-first"], "retry inflight entry missing");
    assert(!ledger.inflight["blocked-first"], "stale inflight entry survived");
    assert(
      ledger.events.some((e) => e.type === "stale_work_released"),
      "stale_work_released event missing",
    );

    await markTodos(api);
    // The real barrier still holds while the retry is genuinely running.
    const bd = await api.call("verifier_loop_begin_dispatch", {});
    assertEqual(bd.ok, false, "begin_dispatch during retry work ok");
    assert(
      typeof (bd.error && bd.error.code) === "string" && bd.error.code.length > 0,
      "begin_dispatch error code missing during retry",
    );
    const barrierLedger = readLedgerFile(dir, runId);
    assertEqual(barrierLedger.batch, null, "no batch opened during retry work");
    const nxWait = await api.call("verifier_loop_next", {});
    assertEqual(nxWait.action, "wait", "next while retry runs");

    await api.after(
      { tool: "task", sessionID: api.sessionID, callID: "retry-first", args: { prompt } },
      {},
    );
    const nxDispatch = await api.call("verifier_loop_next", {});
    assertEqual(nxDispatch.action, "begin_dispatch", "next after retry work done");

    // Same class of bug for a blocked verifier call: a retry must release it.
    await markTodos(api);
    const dispatch = await api.call("verifier_loop_begin_dispatch", {
      condition_ids: ["C1", "C2"],
    });
    assert(dispatch && dispatch.ok === true, "dispatch after retry failed");
    const c1 = dispatch.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
    assert(c1, "no verify call for C1");
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID: "blocked-verify" },
      { args: { prompt: c1.prompt } },
    );
    let verifyErr = null;
    try {
      await api.before(
        { tool: "task", sessionID: api.sessionID, callID: "retry-verify" },
        { args: { prompt: c1.prompt } },
      );
    } catch (err) {
      verifyErr = err;
    }
    assert(!verifyErr, "blocked verifier retry threw: " + String(verifyErr && verifyErr.message));
    ledger = readLedgerFile(dir, runId);
    const lc1 = ledger.conditions.find((c) => c.id === "C1");
    assertEqual(lc1.status, "dispatching", "C1 status after verify retry (provisional)");
    assert(!ledger.inflight["blocked-verify"], "blocked verify inflight survived");
    assert(ledger.inflight["retry-verify"], "retry verify inflight missing");

    return (
      "blocked work call -> retry released stale unit (failed/superseded, one running unit); barrier held during retry; blocked verify call -> retry released without condition_not_verifiable"
    );
  });


  // -------------------------------------------------------------------------
  // G. non-VTL inert when no run
  // -------------------------------------------------------------------------
  await runCase("G.non_vtl_inert", async () => {
    const dir = makeProject(sandbox, "inert");
    const api = await makeApi(dir, "ses-g");
    let err = null;
    try {
      await api.before(
        { tool: "task", sessionID: api.sessionID, callID: "plain-1" },
        { args: { prompt: "Do the work. There is no VTL envelope and no run." } },
      );
    } catch (e) {
      err = e;
    }
    assert(!err, "inert before threw: " + String(err && err.message ? err.message : err));
    return "no active run -> plain task passes the before hook untouched";
  });

  // -------------------------------------------------------------------------
  // H. todowrite block
  // -------------------------------------------------------------------------
  await runCase("H.todowrite_block", async () => {
    assert(FSHARED, "F did not complete; H cannot run");
    const { api } = FSHARED;

    let emptyErr = null;
    try {
      await api.before(
        { tool: "todowrite", sessionID: api.sessionID },
        { args: { todos: [] } },
      );
    } catch (e) {
      emptyErr = e;
    }
    assert(emptyErr, "empty todos did not throw");
    assert(
      /todo_clear_blocked/.test(String(emptyErr && emptyErr.message ? emptyErr.message : emptyErr)),
      "todo_clear_blocked missing: " +
        String(emptyErr && emptyErr.message ? emptyErr.message : emptyErr),
    );

    let condErr = null;
    try {
      await api.before(
        { tool: "todowrite", sessionID: api.sessionID },
        { args: { todos: [{ content: "[R1] C1 test", status: "completed" }] } },
      );
    } catch (e) {
      condErr = e;
    }
    assert(condErr, "completed condition todo did not throw");
    assert(
      /condition_todo_blocked/.test(String(condErr && condErr.message ? condErr.message : condErr)),
      "condition_todo_blocked missing: " +
        String(condErr && condErr.message ? condErr.message : condErr),
    );

    let workerErr = null;
    try {
      await api.before(
        { tool: "todowrite", sessionID: api.sessionID },
        { args: { todos: [{ content: "Implement controller", status: "completed" }] } },
      );
    } catch (e) {
      workerErr = e;
    }
    assert(
      !workerErr,
      "worker todo threw: " + String(workerErr && workerErr.message ? workerErr.message : workerErr),
    );

    return "[] -> todo_clear_blocked; [R1] C1 completed -> condition_todo_blocked; worker item allowed";
  });

  // =========================================================================
  // E2E scenarios 1-8
  // =========================================================================

  let callSeq = 0;
  function nextCallId(prefix) {
    callSeq += 1;
    return prefix + "-" + callSeq;
  }

  function runDir(projectDir, runId) {
    return path.join(projectDir, ".opencode", "state", "verifier-team-loop", runId);
  }

  function readLedgerFile(projectDir, runId) {
    return JSON.parse(fs.readFileSync(path.join(runDir(projectDir, runId), "ledger.json"), "utf8"));
  }

  function writeChecklist(projectDir, runId, name) {
    fs.mkdirSync(runDir(projectDir, runId), { recursive: true });
    fs.writeFileSync(
      path.join(runDir(projectDir, runId), name),
      "# checklist " + name + "\n\n- checked: yes\n",
      "utf8",
    );
  }

  function tokenByCondition(calls) {
    const map = {};
    for (const call of calls) {
      const env = vt(call.prompt);
      if (env && env.condition) map[env.condition] = env.token;
    }
    return map;
  }

  async function dispatchBoth(api) {
    const r = await api.call("verifier_loop_begin_dispatch", { condition_ids: ["C1", "C2"] });
    assert(r && r.ok === true, "begin_dispatch both failed: " + JSON.stringify(r));
    assertEqual(r.calls.length, 2, "begin_dispatch both calls");
    return r;
  }

  async function verifyCall(api, call, verdict, reason) {
    const env = vt(call.prompt);
    assert(env && env.condition, "verify call has no envelope");
    const callID = nextCallId("verify-" + env.condition);
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID },
      { args: { prompt: call.prompt } },
    );
    const r = await api.call("verifier_loop_record_verdict", {
      run_id: env.run_id,
      condition_id: env.condition,
      token: env.token,
      verdict,
      reason: reason || "",
    }, api.sessionID + "-verifier");
    await api.after(
      { tool: "task", sessionID: api.sessionID, callID, args: { prompt: call.prompt } },
      {},
    );
    return { env, result: r };
  }

  async function applyRun(api) {
    const nx = await api.call("verifier_loop_next", {});
    assertEqual(nx.action, "apply", "applyRun next.action");
    assert(nx.calls.length === 1, "applyRun expected one apply call");
    const prompt = nx.calls[0].prompt;
    const env = vt(prompt);
    assert(env && env.phase === "work", "apply prompt is not a work envelope");
    const applyEnv = vt(prompt);
    assert(applyEnv && applyEnv.run_id, "apply prompt has no run_id");
    const applyRunDir = runDir(api.projectDir, applyEnv.run_id);
    fs.mkdirSync(applyRunDir, { recursive: true });
    fs.writeFileSync(
      path.join(applyRunDir, "apply-report.json"),
      JSON.stringify({ changed_files: ["changed.txt"], check_summary: "ok" }),
      "utf8",
    );
    const callID = nextCallId("apply");
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID },
      { args: { prompt } },
    );
    await api.after(
      { tool: "task", sessionID: api.sessionID, callID, args: { prompt } },
      {},
    );
    return prompt;
  }

  async function bringToAllPass(api, label) {
    await openTwo(api);
    await doWork(api, nextCallId("work-" + label));
    const full = await dispatchBoth(api);
    const runId = full.run_id;
    writeChecklist(api.projectDir, runId, "verify-01.md");
    writeChecklist(api.projectDir, runId, "verify-02.md");
    for (const call of full.calls) {
      const res = await verifyCall(api, call, "PASS", "ok");
      assertEqual(res.result.ok, true, "verdict ok");
      assertEqual(res.result.status, "pass", "verdict status");
    }
    return { runId, full };
  }

  // 1. N=2 PASS + apply + report
  await runE2E("E1.n2_pass_apply_report", async () => {
    const dir = makeProject(sandbox, "e2e1");
    const api = await makeApi(dir, "ses-e2e1");
    const { runId } = await bringToAllPass(api, "e1");

    const nxApply = await api.call("verifier_loop_next", {});
    assertEqual(nxApply.action, "apply", "next before apply");
    assertEqual(nxApply.calls.length, 1, "apply call count");

    const pre = await api.call("verifier_loop_report", {});
    assertEqual(pre.can_report, true, "report pre-apply can_report");
    assertEqual(pre.complete, false, "report pre-apply complete");
    assertEqual(pre.phase, "apply", "report pre-apply phase");

    const nxAgain = await api.call("verifier_loop_next", {});
    assertEqual(nxAgain.action, "apply", "next stays apply after report");

    await applyRun(api);

    const done = await api.call("verifier_loop_report", {});
    assertEqual(done.can_report, true, "report post-apply can_report");
    assertEqual(done.complete, true, "report post-apply complete");
    assertEqual(done.phase, "done", "report post-apply phase");

    const ledger = readLedgerFile(dir, runId);
    assertEqual(ledger.applied, true, "final ledger applied");
    return "2 pass -> report(can_report=true, complete=false, phase=apply) -> apply -> report(complete=true, done); ledger applied=true";
  });

  // 2. N=2 one FAIL then full re-verification
  await runE2E("E2.fail_then_full_reverify", async () => {
    const dir = makeProject(sandbox, "e2e2");
    const api = await makeApi(dir, "ses-e2e2");
    await openTwo(api);
    await doWork(api, nextCallId("work-e2a"));
    const r1 = await dispatchBoth(api);
    const runId = r1.run_id;
    writeChecklist(dir, runId, "verify-01.md");
    writeChecklist(dir, runId, "verify-02.md");
    const tok1 = tokenByCondition(r1.calls);

    const c1r1 = r1.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
    const c2r1 = r1.calls.find((c) => (vt(c.prompt) || {}).condition === "C2");
    assert(c1r1 && c2r1, "round 1 verify calls missing");
    await verifyCall(api, c1r1, "PASS", "round1 ok");
    const failRes = await verifyCall(api, c2r1, "FAIL", "round1 broken");
    assertEqual(failRes.result.ok, true, "round1 C2 FAIL recorded");

    const nx = await api.call("verifier_loop_next", {});
    assertEqual(nx.action, "work", "next after FAIL");
    let ledger = readLedgerFile(dir, runId);
    assertEqual(ledger.round, 2, "ledger round after FAIL");

    const fixRound = await doWork(api, nextCallId("work-e2b"));
    const fixPrompt = fixRound.calls[0].prompt;
    assert(fixPrompt.includes("Use category: quick."), "fix work prompt missing category: quick");
    assert(fixPrompt.includes('load_skills: ["fable-method"]'), "fix work prompt missing load_skills");
    assert(fixPrompt.includes("run_in_background: false"), "fix work prompt missing run_in_background: false");
    assert(
      fixPrompt.includes("FIX: C2 previous verdict FAIL - round1 broken."),
      "fix work prompt missing C2 FIX reason: " + fixPrompt,
    );
    assert(!fixPrompt.includes("FIX: C1"), "fix work prompt added a bogus FIX for passed C1");
    const r2 = await dispatchBoth(api);
    const tok2 = tokenByCondition(r2.calls);
    assert(tok1.C1 && tok2.C1 && tok1.C1 !== tok2.C1, "C1 token did not change in round 2");
    assert(tok1.C2 && tok2.C2 && tok1.C2 !== tok2.C2, "C2 token did not change in round 2");

    const c1r2 = r2.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
    const c2r2 = r2.calls.find((c) => (vt(c.prompt) || {}).condition === "C2");
    assert(c1r2 && c2r2, "round 2 verify calls missing");
    await verifyCall(api, c1r2, "PASS", "round2 ok");
    await verifyCall(api, c2r2, "PASS", "round2 ok");

    await applyRun(api);
    const rep = await api.call("verifier_loop_report", {});
    assertEqual(rep.can_report, true, "report can_report");
    assertEqual(rep.complete, true, "report complete");
    assertEqual(rep.phase, "done", "report phase done");

    ledger = readLedgerFile(dir, runId);
    const lc1 = ledger.conditions.find((c) => c.id === "C1");
    const lc2 = ledger.conditions.find((c) => c.id === "C2");
    assertEqual(lc1.prior_verdict, "PASS", "C1 prior_verdict");
    assertEqual(lc2.prior_verdict, "FAIL", "C2 prior_verdict");
    assertEqual(ledger.applied, true, "ledger applied");
    assertEqual(ledger.round, 2, "ledger round final");
    return "FAIL round1 -> next work, round=2; both tokens changed; full re-verify PASS; prior_verdict C1=PASS C2=FAIL; apply+report complete";
  });

  // 3. Zero conditions
  await runE2E("E3.zero_conditions", async () => {
    const dir = makeProject(sandbox, "e2e3");
    const api = await makeApi(dir, "ses-e2e3");
    const opened = await api.call("verifier_loop_open", {
      task: "zero e2e",
      conditions: [],
      zero_authorized: true,
      zero_reason: "user authorized",
    });
    assertEqual(opened.ok, true, "zero open ok");
    const runId = opened.run_id;

    await doWork(api, nextCallId("work-e3"));

    const nx = await api.call("verifier_loop_next", {});
    assertEqual(nx.action, "report", "next after zero work");

    const rep = await api.call("verifier_loop_report", {});
    assertEqual(rep.ok, true, "zero report ok");
    assertEqual(rep.can_report, true, "zero can_report");
    assertEqual(rep.complete, true, "zero complete");

    const ledger = readLedgerFile(dir, runId);
    assertEqual(ledger.verification_skipped, true, "verification_skipped");
    assertEqual(ledger.conditions.length, 0, "zero conditions");
    assertEqual(ledger.batch, null, "no verifier batch");
    return "VERIFICATION: skipped - zero conditions, no verifier run, report complete=true";
  });

  // 4. Work barrier
  await runE2E("E4.work_barrier", async () => {
    const dir = makeProject(sandbox, "e2e4");
    const api = await makeApi(dir, "ses-e2e4");
    const opened = await openOne(api);
    const runId = opened.run_id;
    const nx = await api.call("verifier_loop_next", {});
    assertEqual(nx.action, "work", "barrier next work");
    const prompt = nx.calls[0].prompt;
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID: "barrier-1" },
      { args: { prompt } },
    );

    await markTodos(api);
    const bd = await api.call("verifier_loop_begin_dispatch", {});
    assertEqual(bd.ok, false, "begin_dispatch during running work ok");
    const code = bd.error && bd.error.code;
    assert(typeof code === "string" && code.length > 0, "begin_dispatch error code missing");
    const ledger = readLedgerFile(dir, runId);
    assertEqual(ledger.batch, null, "no batch opened during work barrier");
    return "running work -> begin_dispatch rejected with " + code + "; batch stayed null";
  });

  // 5. One verify task per condition
  await runE2E("E5.one_verify_task_per_condition", async () => {
    const dir = makeProject(sandbox, "e2e5");
    const api = await makeApi(dir, "ses-e2e5");
    await openTwo(api);
    await doWork(api, nextCallId("work-e5"));
    const full = await dispatchBoth(api);
    const c1 = full.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
    const c2 = full.calls.find((c) => (vt(c.prompt) || {}).condition === "C2");
    assert(c1 && c2, "missing verify calls");

    const dupCallID = "dup-C1";
    await api.before(
      { tool: "task", sessionID: api.sessionID, callID: dupCallID },
      { args: { prompt: c1.prompt } },
    );
    let dupErr = null;
    try {
      await api.before(
        { tool: "task", sessionID: api.sessionID, callID: dupCallID },
        { args: { prompt: c1.prompt } },
      );
    } catch (e) {
      dupErr = e;
    }
    assert(dupErr, "duplicate verify before did not throw");
    assert(
      /condition_not_verifiable|duplicate/.test(
        String(dupErr && dupErr.code ? dupErr.code : dupErr),
      ),
      "duplicate verify unexpected: " +
        String(dupErr && dupErr.message ? dupErr.message : dupErr),
    );

    // Simulate the verifier task ending with no verdict: the batch closes, C1 retryable.
    await api.after(
      { tool: "task", sessionID: api.sessionID, callID: dupCallID, args: { prompt: c1.prompt } },
      {},
    );

    let batchErr = null;
    try {
      await api.before(
        { tool: "task", sessionID: api.sessionID, callID: "out-C2" },
        { args: { prompt: c2.prompt } },
      );
    } catch (e) {
      batchErr = e;
    }
    assert(batchErr, "verify for condition outside batch did not throw");
    assertEqual(batchErr.code, "not_in_batch", "outside-batch code");
    return (
      "second verify for same condition -> " +
      (dupErr.code || "condition_not_verifiable") +
      "; condition outside batch -> not_in_batch"
    );
  });

  // 6. Apply gate
  await runE2E("E6.apply_gate", async () => {
    const dir = makeProject(sandbox, "e2e6");
    const api = await makeApi(dir, "ses-e2e6");
    await openTwo(api);
    await doWork(api, nextCallId("work-e6"));
    const full = await dispatchBoth(api);
    const runId = full.run_id;
    writeChecklist(dir, runId, "verify-01.md");
    writeChecklist(dir, runId, "verify-02.md");
    const c1 = full.calls.find((c) => (vt(c.prompt) || {}).condition === "C1");
    await verifyCall(api, c1, "PASS", "only one passed");

    const applyPrompt =
      "VTL: " +
      JSON.stringify({ v: 1, run_id: runId, phase: "work", condition: null, token: "" }) +
      "\nAPPLY: premature";
    let err = null;
    try {
      await api.before(
        { tool: "task", sessionID: api.sessionID, callID: "premature-apply" },
        { args: { prompt: applyPrompt } },
      );
    } catch (e) {
      err = e;
    }
    assert(err, "premature apply did not throw");
    assert(
      /apply_blocked|work_wrong_phase/.test(String(err && err.code ? err.code : err)),
      "premature apply unexpected: " +
        String(err && err.message ? err.message : err),
    );
    const ledger = readLedgerFile(dir, runId);
    assertEqual(ledger.applied, false, "premature apply did not set applied");
    return "premature apply -> " + (err.code || "work_wrong_phase") + "; applied stayed false";
  });

  // 7. Idle injection
  await runE2E("E7.idle_injection", async () => {
    const dir = makeProject(sandbox, "e2e7");
    const api = await makeApi(dir, "ses-e2e7");
    await openOne(api);
    await doWork(api, nextCallId("work-e7"));

    const beforeInjections = injectionsFor(api.sessionID).length;
    await api.plugin.event({
      event: { type: "session.idle", properties: { sessionID: api.sessionID } },
    });
    const afterFirst = injectionsFor(api.sessionID);
    assertEqual(afterFirst.length, beforeInjections + 1, "first idle injection count");
    const text = afterFirst[afterFirst.length - 1].text;
    assert(text.includes("NEXT: verify"), "injection text missing NEXT: verify: " + text);
    assert(!/PHASE:|CONDITION:|VERDICT:/.test(text), "injection text has forbidden markers: " + text);

    const full = await api.call("verifier_loop_begin_dispatch", {});
    assertEqual(full.ok, true, "idle run dispatch ok");
    const runId = full.run_id;
    writeChecklist(dir, runId, "verify-01.md");
    await verifyCall(api, full.calls[0], "PASS", "idle run pass");
    await applyRun(api);

    const countAfterApply = injectionsFor(api.sessionID).length;
    await sleep(1600);
    await api.plugin.event({
      event: { type: "session.idle", properties: { sessionID: api.sessionID } },
    });
    assertEqual(
      injectionsFor(api.sessionID).length,
      countAfterApply,
      "no injection after applied",
    );
    return "idle -> NEXT: verify, no PHASE/CONDITION/VERDICT markers; applied idle -> no new injection";
  });

  // 8. Report gate
  await runE2E("E8.report_gate", async () => {
    const dir = makeProject(sandbox, "e2e8");
    const api = await makeApi(dir, "ses-e2e8");
    const { runId } = await bringToAllPass(api, "e8");

    const pre = await api.call("verifier_loop_report", {});
    assertEqual(pre.can_report, true, "pre-apply can_report");
    assertEqual(pre.complete, false, "pre-apply complete");

    const c1Checklist = path.join(runDir(dir, runId), "verify-01.md");
    assert(fs.existsSync(c1Checklist), "C1 checklist missing before removal");
    fs.rmSync(c1Checklist);
    const missing = await api.call("verifier_loop_report", {});
    assertEqual(missing.can_report, false, "can_report with missing checklist");
    const listed = Array.isArray(missing.missing_checklists)
      ? missing.missing_checklists.filter((m) => m.condition_id === "C1")
      : [];
    assertEqual(listed.length, 1, "C1 listed in missing_checklists");

    writeChecklist(dir, runId, "verify-01.md");
    const restored = await api.call("verifier_loop_report", {});
    assertEqual(restored.can_report, true, "can_report after restore");
    assertEqual(restored.complete, false, "complete false before apply");

    await applyRun(api);
    const done = await api.call("verifier_loop_report", {});
    assertEqual(done.can_report, true, "can_report after apply");
    assertEqual(done.complete, true, "complete after apply");
    assertEqual(done.phase, "done", "phase done after apply");
    return "pre-apply can_report=true/complete=false; missing checklist -> can_report=false lists C1; restore -> apply -> complete=true/done";
  });

  // =========================================================================
  // I. legacy state: a pre-v3 (version 2) ledger must not crash v3 tools
  // =========================================================================
  await runLegacy("I.legacy_state", async () => {
    const dir = makeProject(sandbox, "legacy");
    const runId = "vtl-20261118-000000";
    const stateDir = path.join(dir, ".opencode", "state", "verifier-team-loop");
    const runDirPath = runDir(dir, runId);
    fs.mkdirSync(runDirPath, { recursive: true });

    // Old field names written by the v2 controller: version 2 marker,
    // work.dispatched/completed, prompt_hashes, last_error, todo_seen.
    const legacyLedger = {
      version: 2,
      run_id: runId,
      session_id: "ses-legacy",
      task: "legacy task carried over from v2",
      phase: "workers",
      created_at: "2026-11-18T00:00:00.000Z",
      updated_at: "2026-11-18T00:00:00.000Z",
      seq: 7,
      max_rounds: 3,
      round: 1,
      injections: 2,
      no_progress: 0,
      last_progress_signature: "workers|1|false|C1:pending:0",
      stalled: false,
      user_stop: false,
      applied: false,
      fanout_ok: true,
      needs_user: false,
      needs_user_reason: null,
      batch_count: 1,
      batch: null,
      work: { dispatched: ["legacy-unit-1"], completed: [] },
      inflight: {},
      todo_seen: {},
      events: [{ seq: 7, at: "2026-11-18T00:00:00.000Z", type: "run_open", detail: null }],
      conditions: [
        {
          id: "C1",
          text: "legacy condition one",
          status: "pending",
          attempts: 0,
          prompt_hashes: ["legacy-hash"],
          checklist: path.join(".opencode", "state", "verifier-team-loop", runId, "verify-01.md"),
          verdict: null,
          last_error: null,
          dispatched_at: null,
          settled_at: null,
        },
      ],
    };
    fs.writeFileSync(path.join(runDirPath, "ledger.json"), JSON.stringify(legacyLedger, null, 2), "utf8");
    fs.writeFileSync(
      path.join(stateDir, "current.json"),
      JSON.stringify(
        { run_id: runId, session_id: "ses-legacy", phase: "workers", updated_at: legacyLedger.updated_at },
        null,
        2,
      ),
      "utf8",
    );

    const api = await makeApi(dir, "ses-legacy");

    let statusErr = null;
    let status = null;
    try {
      status = await api.call("verifier_loop_status", {});
    } catch (err) {
      statusErr = err;
    }
    assert(
      !statusErr,
      "status crashed on a legacy ledger: " + String(statusErr && statusErr.message ? statusErr.message : statusErr),
    );
    assert(status && typeof status === "object", "legacy status did not return a structured object");
    assertEqual(status.ok, true, "legacy status.ok");
    assertEqual(status.run_id, runId, "legacy status.run_id");
    assertEqual(status.phase, "workers", "legacy status.phase");
    assert(Array.isArray(status.table), "legacy status.table is not an array");

    let nextErr = null;
    let nx = null;
    try {
      nx = await api.call("verifier_loop_next", {});
    } catch (err) {
      nextErr = err;
    }
    assert(
      !nextErr,
      "next crashed on a legacy ledger: " + String(nextErr && nextErr.message ? nextErr.message : nextErr),
    );
    assert(nx && typeof nx === "object", "legacy next did not return a structured object");
    assertEqual(nx.ok, true, "legacy next.ok");
    assertEqual(nx.run_id, runId, "legacy next.run_id");
    assert(typeof nx.action === "string" && nx.action.length > 0, "legacy next.action missing");
    const legacyEnvelope =
      Array.isArray(nx.calls) && nx.calls.length > 0 ? vt(nx.calls[0].prompt) : null;
    assert(legacyEnvelope && legacyEnvelope.run_id === runId, "legacy next produced no valid envelope");

    // A different session must get a clear code, not a crash.
    // Duplicate-load guard: a second factory instance for the same directory is
    // inert, so query the other session through the same instance.
    const other = await api.call("verifier_loop_status", {}, "ses-legacy-other");
    assertEqual(other.ok, false, "legacy wrong-session status.ok");
    assertEqual(other.error.code, "no_active_run", "legacy wrong-session code");

    return (
      "v2 ledger (version 2, work.dispatched/completed, prompt_hashes/last_error) -> status ok=true phase=workers rows=" +
      status.table.length +
      "; next ok=true action=" +
      nx.action +
      " envelope run_id=" +
      legacyEnvelope.run_id +
      "; wrong session -> no_active_run; no crash"
    );
  });
}

function writeEvidence() {
  fs.mkdirSync(EVIDENCE, { recursive: true });

  // Parse check must run on an .mjs copy: `node --check` treats a bare .js as
  // CommonJS first, which can mask an unbalanced ESM body.
  const checkTarget = path.join(os.tmpdir(), "vtl-nodecheck-" + process.pid + ".mjs");
  fs.copyFileSync(CONTROLLER, checkTarget);
  const nc = spawnSync(process.execPath, ["--check", checkTarget], { encoding: "utf8" });
  fs.rmSync(checkTarget, { force: true });
  NODE_CHECK_OK = nc.status === 0;
  const ncText = [
    "$ node --check <controller>.mjs",
    "exit=" + (nc.status === null ? "null" : String(nc.status)),
    String(nc.stdout || ""),
    String(nc.stderr || ""),
  ].join("\n");
  fs.writeFileSync(path.join(EVIDENCE, "w3-node-check.txt"), ncText, "utf8");
  log("NODE_CHECK exit=" + nc.status);

  const pattern =
    "looksLike|lastAssistantText|resolveAgentModel|checklistValid|phaseLine|conditionLine|verdictLine|attemptLine|hasRunArtifacts|client\\.session\\.messages";
  let forbiddenText;
  const rg = spawnSync("rg", ["-n", pattern, CONTROLLER], { encoding: "utf8" });
  if (rg.error) {
    const re = new RegExp(pattern);
    const lines = fs.readFileSync(CONTROLLER, "utf8").split("\n");
    const hits = [];
    for (let i = 0; i < lines.length; i += 1) if (re.test(lines[i])) hits.push(i + 1 + ":" + lines[i]);
    FORBIDDEN_OK = hits.length === 0;
    forbiddenText = [
      '$ rg -n "' + pattern + '" ' + CONTROLLER,
      "rg unavailable (" + rg.error.message + "); node fallback used",
      "exit=" + (hits.length === 0 ? "1" : "0"),
      hits.join("\n"),
    ].join("\n");
  } else {
    FORBIDDEN_OK = rg.status === 1;
    forbiddenText = [
      '$ rg -n "' + pattern + '" ' + CONTROLLER,
      "exit=" + (rg.status === null ? "null" : String(rg.status)),
      String(rg.stdout || ""),
      String(rg.stderr || ""),
    ].join("\n");
  }
  fs.writeFileSync(path.join(EVIDENCE, "w3-forbidden-grep.txt"), forbiddenText, "utf8");
  log("FORBIDDEN_GREP " + (FORBIDDEN_OK ? "clean (no matches)" : "found matches or rg error"));

  const writeResults = (file, list) => {
    fs.writeFileSync(path.join(EVIDENCE, file), JSON.stringify(list, null, 2) + "\n", "utf8");
  };
  const writeTable = (file, title, list) => {
    const md = [];
    md.push("# " + title);
    md.push("");
    md.push("| name | pass | detail |");
    md.push("| --- | --- | --- |");
    for (const r of list) {
      md.push(
        "| " +
          r.name +
          " | " +
          (r.pass ? "PASS" : "FAIL") +
          " | " +
          r.detail.replace(/\|/g, "\\|") +
          " |",
      );
    }
    md.push("");
    fs.writeFileSync(path.join(EVIDENCE, file), md.join("\n"), "utf8");
  };

  writeResults("w3-core-results.json", CORE_RESULTS);
  writeResults("w3-e2e-results.json", E2E_RESULTS);
  writeTable("w3-core-summary.md", "W3 core harness results", CORE_RESULTS);
  writeTable("w3-e2e-summary.md", "W3 E2E harness results", E2E_RESULTS);
  writeResults("w3-legacy-results.json", LEGACY_RESULTS);
  writeTable("w3-legacy-summary.md", "W3 legacy harness results", LEGACY_RESULTS);

  const corePass = CORE_RESULTS.filter((r) => r.pass).length;
  const e2ePass = E2E_RESULTS.filter((r) => r.pass).length;
  const legacyPass = LEGACY_RESULTS.filter((r) => r.pass).length;
  const combined = [];
  combined.push("# W3 combined results");
  combined.push("");
  combined.push("| suite | pass | total |");
  combined.push("| --- | --- | --- |");
  combined.push("| core (A-H) | " + corePass + " | " + CORE_RESULTS.length + " |");
  combined.push("| e2e (1-8) | " + e2ePass + " | " + E2E_RESULTS.length + " |");
  combined.push("| legacy (I) | " + legacyPass + " | " + LEGACY_RESULTS.length + " |");
  combined.push(
    "| total | " +
      (corePass + e2ePass + legacyPass) +
      " | " +
      (CORE_RESULTS.length + E2E_RESULTS.length + LEGACY_RESULTS.length) +
      " |",
  );
  combined.push("");
  combined.push("- node --check: " + (NODE_CHECK_OK ? "pass" : "fail"));
  combined.push("- forbidden grep: " + (FORBIDDEN_OK ? "clean" : "not clean"));
  combined.push("");
  fs.writeFileSync(path.join(EVIDENCE, "w3-summary.md"), combined.join("\n"), "utf8");

  const totalPass = corePass + e2ePass + legacyPass;
  const total = CORE_RESULTS.length + E2E_RESULTS.length + LEGACY_RESULTS.length;
  LOG.push(
    "SUMMARY core=" +
      corePass +
      "/" +
      CORE_RESULTS.length +
      " e2e=" +
      e2ePass +
      "/" +
      E2E_RESULTS.length +
      " legacy=" +
      legacyPass +
      "/" +
      LEGACY_RESULTS.length +
      " total=" +
      totalPass +
      "/" +
      total +
      " node_check=" +
      (NODE_CHECK_OK ? "pass" : "fail") +
      " forbidden_clean=" +
      (FORBIDDEN_OK ? "true" : "false"),
  );
  const logText = LOG.join("\n") + "\n";
  fs.writeFileSync(path.join(EVIDENCE, "w3-run.log"), logText, "utf8");
  fs.writeFileSync(path.join(EVIDENCE, "w3-e2e-run.log"), logText, "utf8");

  return { corePass, e2ePass, legacyPass };
}

let fatal = null;
try {
  await main();
} catch (err) {
  fatal = err;
  recordInto(CORE_RESULTS, "HARNESS.fatal", false, err && err.stack ? err.stack : String(err));
}

const { corePass, e2ePass, legacyPass } = writeEvidence();
const coreOk = fatal === null && CORE_RESULTS.length === 9 && corePass === 9;
const e2eOk = fatal === null && E2E_RESULTS.length === 8 && e2ePass === 8;
const legacyOk = fatal === null && LEGACY_RESULTS.length === 1 && legacyPass === 1;
const allPassed = coreOk && e2eOk && legacyOk;
const ok = allPassed && NODE_CHECK_OK && FORBIDDEN_OK;
console.log(
  "RESULT " +
    (ok ? "PASS" : "FAIL") +
    " core=" +
    corePass +
    "/" +
    CORE_RESULTS.length +
    " e2e=" +
    e2ePass +
    "/" +
    E2E_RESULTS.length +
    " legacy=" +
    legacyPass +
    "/" +
    LEGACY_RESULTS.length +
    " node_check=" +
    (NODE_CHECK_OK ? "pass" : "fail") +
    " forbidden_clean=" +
    (FORBIDDEN_OK ? "true" : "false"),
);
process.exitCode = ok ? 0 : 1;
