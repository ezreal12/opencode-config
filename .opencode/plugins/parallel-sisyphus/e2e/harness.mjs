// E2E harness (design chapter 7, CONTRACT-v2 section 8): runs ONE scenario against its own `opencode serve`.
//
//   serve (own port, password inherited from the environment) -> `opencode run --attach` as the human user ->
//   keep the server alive until the root Run is finished and the root is quiet (or the hard timeout) ->
//   evidence into <outRoot>/<round>/<scenario>/ :
//     meta.json          scenario id, ports, project path, model, timestamps, harness-recorded human inputs
//     run.out.jsonl run.err.txt   stdout / stderr of `opencode run`
//     sse.jsonl          every server event of the project directory, with the receive time
//     server.out.txt server.err.txt   server log (INFO)
//     plugin.log         plugin diagnostics (PS_LOG_FILE)
//     journal/*.jsonl    the supervisor journal (PS_JOURNAL_DIR)
//     db/*.jsonl         read-only snapshot of the project's sessions, messages and parts
//     project/           final state of the seed project's files (without .git/.opencode)
//
// Port rules: scenario runs use 14981-14989. Never 14995-14999.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_MODEL,
  HARNESS_VERSION,
  PLUGIN_FIX,
  DEFAULT_OUT_ROOT,
  OPENCODE,
  buildProject,
  captureSse,
  codeFreezeFiles,
  collectEnv,
  commandRecord,
  copyDir,
  followUpArgs,
  hashesEqual,
  journalProgress,
  killTree,
  makeScratchHome,
  pluginLimits,
  readJsonl,
  safeRemoveTree,
  settleBeforeSnapshot,
  sha256Files,
  sleep,
  snapshotDb,
  startServer,
  writeJson,
  writeOmoLogExcerpt,
} from "./lib.mjs";

export const E2E_PORTS = { min: 14981, max: 14989 };

/** The follow-up message is a human input: the checker's allow list (I1) must know it. */
export function recordFollowUp(meta, text, t = Date.now()) {
  meta.humanInputs.push({ kind: "follow_up", t, text });
  return meta;
}

function assertPort(port) {
  if (!Number.isInteger(port) || port < 14981 || port > 14994) throw new Error(`port ${port} is outside the allowed ranges (14981-14989 for E2E, 14990-14994 for development)`);
}

/**
 * @param scn   scenario object from scenarios.mjs ({ id, seed, prompt, limits, timeoutS, tickMs })
 * @param opts  { round, outRoot, port, model, timeoutS, quietMs, log }
 * @returns     { outDir, proj, meta }
 */
export async function runScenario(scn, { round = "r0", outRoot = DEFAULT_OUT_ROOT, port, model = DEFAULT_MODEL, timeoutS, quietMs = 20_000, log = console.log } = {}) {
  port ??= scn.port;
  assertPort(port);
  const hardMs = (timeoutS ?? scn.timeoutS ?? 1500) * 1000;
  const outDir = path.join(outRoot, String(round), scn.id);
  fs.rmSync(outDir, { recursive: true, force: true }); // our own evidence dir: no links inside
  fs.mkdirSync(path.join(outDir, "journal"), { recursive: true });

  const seed = typeof scn.seed === "function" ? scn.seed() : scn.seed;
  const proj = buildProject({ name: scn.id.toLowerCase(), seed });
  const t0 = Date.now();
  const meta = {
    scenario: scn.id,
    title: scn.title,
    round: String(round),
    port,
    proj,
    model,
    agent: scn.agent || "Parallel-Sisyphus",
    startedAt: t0,
    // fix pass 10: revision of the scenario text (M4 rev 10 = short escalate_after + pause script + late css edit); null for scenarios without a revision
    scenarioRev: scn.rev ?? null,
    // fix pass 5 (DEC1): what the plugin really gets in PS_LIMITS_JSON, audit_ignore included (the plugin default is now [])
    limits: pluginLimits(scn.limits ?? {}),
    // the only human input of a scenario run is this prompt (design 7: "시험 중 사람 입력은 하네스뿐이다")
    humanInputs: [{ kind: "run_prompt", t: t0, text: scn.prompt }],
    rootSessionId: null,
    runExitCode: null,
    runExitedAt: null,
    timedOut: false,
    endedBy: null,
    pluginContract: 2,
    // fix pass 3: the plugin copy under test has limits.audit_ignore (a Run no longer fails for `undefined/...` files), and the server gets its own HOME
    pluginFix: PLUGIN_FIX, // fix pass 5: classified verify evidence (ran / not_started / failed_exit), verdict by kind, audit_ignore default [], ordered ps_wait returns
    tickMs: scn.tickMs ?? 2000, // PS_TICK_MS of the plugin (the checker's watch period for R10)
    harness: HARNESS_VERSION, // fix pass 5: meta.commands (V1), meta.sha256Start/End + codeFrozen (V4), meta.snapshotAfterMs (L1)
    // V1: the argument arrays that were really spawned (never the password: it only lives in the environment)
    commands: commandRecord({ port }),
    // V4: SHA256 of the plugin files, the checker / scenario files and the checklist at the start AND at the end; codeFrozen = no difference
    sha256Start: sha256Files(codeFreezeFiles()),
    sha256End: null,
    codeFrozen: null,
    homeIsolated: false,
    env: collectEnv({ proj }),
  };
  writeJson(path.join(outDir, "meta.json"), meta);
  writeJson(path.join(outDir, "seed-manifest.json"), seed);
  const save = () => writeJson(path.join(outDir, "meta.json"), meta);

  const env = {
    PS_JOURNAL_DIR: path.join(outDir, "journal"),
    PS_LOG_FILE: path.join(outDir, "plugin.log"),
    PS_LIMITS_JSON: JSON.stringify(meta.limits),
    PS_TICK_MS: String(scn.tickMs ?? 2000),
    // Round 7 (host ran out of memory with 4 servers x 7 MCP helper processes): local MCP servers of the USER config are not needed by any scenario and are
    // switched off for the test server only (remote MCPs cost no memory). Environment only; the plugin and the scenarios are unchanged.
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: Object.fromEntries(["playwright", "chrome-devtools", "markmap", "lsp", "exa"].map((k) => [k, { enabled: false }])) }),
  };
  let server;
  let sse;
  let run;
  let home = null;
  try {
    // T3-7: global plugins (veritaserum-stop.ts, selfcheckgpt.ts) build paths from process.env.HOME, which is unset in Windows PowerShell, and wrote
    // `undefined/.cache/...` into the project. The server process gets a scratch HOME; USERPROFILE / APPDATA stay the user's.
    home = makeScratchHome();
    meta.homeIsolated = true;
    meta.homeDir = home;
    save();
    server = await startServer({ proj, port, env, outDir, home });
    log(`[${scn.id}] server up on ${server.url}, project ${proj}`);
    sse = captureSse({ url: server.url, directory: proj, file: path.join(outDir, "sse.jsonl") });
    await sleep(500);

    const runOut = fs.openSync(path.join(outDir, "run.out.jsonl"), "w");
    const runErr = fs.openSync(path.join(outDir, "run.err.txt"), "w");
    const args = ["run", "--attach", server.url, "--dir", proj, "--agent", meta.agent, "--model", model, "--format", "json", scn.prompt];
    meta.commands = commandRecord({ port, run: args });
    save();
    run = spawn(OPENCODE, args, { cwd: proj, env: { ...process.env, PWD: proj, INIT_CWD: proj, OPENCODE_DISABLE_AUTOUPDATE: "1" }, stdio: ["ignore", runOut, runErr], windowsHide: true });
    const runExit = new Promise((resolve) =>
      run.on("exit", (code) => {
        meta.runExitCode = code;
        meta.runExitedAt = Date.now();
        resolve(code);
      }),
    );

    const jdir = path.join(outDir, "journal");
    let terminalAt = null;
    const loopStart = Date.now();
    for (;;) {
      await sleep(2000);
      const now = Date.now();
      if (!meta.rootSessionId) {
        const evs = readJsonl(path.join(outDir, "run.out.jsonl"));
        meta.rootSessionId = evs.map((e) => e.sessionID || e.part?.sessionID).find(Boolean) || null;
        if (meta.rootSessionId) save();
      }
      const jp = journalProgress(jdir);
      if (jp.topRuns > 0 && jp.topTerminal === jp.topRuns) terminalAt ??= now;
      const quiet = sse.state.busy.size === 0 && now - sse.state.lastEventAt >= quietMs;
      if (terminalAt && quiet) {
        meta.endedBy = "run_done_and_quiet";
        break;
      }
      // the model never started a Run: `opencode run` is gone and nothing happens any more
      if (jp.runs === 0 && meta.runExitedAt && quiet && now - meta.runExitedAt > 30_000) {
        meta.endedBy = "no_run_started";
        break;
      }
      if (now - loopStart > hardMs) {
        meta.timedOut = true;
        meta.endedBy = "hard_timeout";
        break;
      }
    }
    // `opencode run` normally exits when the root goes idle; do not wait for it forever
    await Promise.race([runExit, sleep(15_000)]);
    if (run.exitCode === null) {
      meta.runKilledByHarness = true;
      killTree(run.pid);
    }
    // T3-6 (a): one follow-up user message into the SAME root session once the Run is done and the root is quiet
    if (scn.followUp && meta.rootSessionId && meta.endedBy === "run_done_and_quiet") {
      recordFollowUp(meta, scn.followUp);
      meta.commands = commandRecord({ port, run: args, followUp: followUpArgs({ url: server.url, proj, agent: meta.agent, model, sessionId: meta.rootSessionId, text: scn.followUp }) });
      save();
      const fOut = fs.openSync(path.join(outDir, "followup.out.jsonl"), "w");
      const fErr = fs.openSync(path.join(outDir, "followup.err.txt"), "w");
      const follow = spawn(OPENCODE, followUpArgs({ url: server.url, proj, agent: meta.agent, model, sessionId: meta.rootSessionId, text: scn.followUp }), { cwd: proj, env: { ...process.env, PWD: proj, INIT_CWD: proj, OPENCODE_DISABLE_AUTOUPDATE: "1" }, stdio: ["ignore", fOut, fErr], windowsHide: true });
      const followExit = new Promise((resolve) => follow.on("exit", (code) => resolve(code)));
      const followStart = Date.now();
      await Promise.race([followExit, sleep(300_000)]);
      if (follow.exitCode === null) {
        meta.followUpKilledByHarness = true;
        killTree(follow.pid);
      }
      meta.followUpExitCode = follow.exitCode;
      meta.followUpEndedAt = Date.now();
      for (;;) {
        await sleep(1000);
        const quiet = sse.state.busy.size === 0 && Date.now() - sse.state.lastEventAt >= quietMs;
        if (quiet || Date.now() - followStart > 360_000) break;
      }
      log(`[${scn.id}] follow-up done (exit ${meta.followUpExitCode})`);
    }
    // L1: cost events arrive late (I6). The snapshot is taken >= 5 s after the LAST activity of the run (SSE event, the exit of `opencode run`, the follow-up)
    // and the real distance is recorded; the checker fails an evidence dir whose snapshot came sooner.
    Object.assign(meta, await settleBeforeSnapshot({ getLastActivity: () => Math.max(sse.state.lastEventAt, meta.runExitedAt ?? 0, meta.followUpEndedAt ?? 0) }));
    await sse.close();
    meta.endedAt = Date.now();
    meta.snapshot = await snapshotDb({ proj, outDir });
    // V4: the files again; a difference voids the evidence (the checker reports codeFrozen:false as a test defect)
    meta.sha256End = sha256Files(codeFreezeFiles());
    meta.codeFrozen = hashesEqual(meta.sha256Start, meta.sha256End);
    // omO log lines of this run's sessions (omO rewrites bash commands: the checker needs the record to tell it from a plugin defect)
    try {
      const sids = new Set(readJsonl(path.join(outDir, "db", "session.jsonl")).map((x) => x.id));
      meta.omoLog = writeOmoLogExcerpt({ sids, outFile: path.join(outDir, "omo-log-excerpt.txt") });
    } catch (e) {
      meta.omoLog = { error: String(e) };
    }
    save();
    // final state of the project files (not .git / .opencode / .omo)
    copyDir(proj, path.join(outDir, "project"), (n, isDir) => isDir && (n === ".git" || n === ".opencode" || n === ".omo" || n === "node_modules"));
  } finally {
    try {
      await sse?.close();
    } catch {
      /* ignore */
    }
    if (run && run.exitCode === null) killTree(run.pid);
    server?.close();
    await sleep(800);
    try {
      safeRemoveTree(proj);
    } catch (e) {
      meta.cleanupError = String(e);
      save();
    }
    if (home) {
      try {
        safeRemoveTree(home); // the scratch HOME: junction-safe, refuses anything without the ps-e2e3-home- prefix
      } catch (e) {
        meta.homeCleanupError = String(e);
        save();
      }
    }
  }
  return { outDir, proj, meta };
}
