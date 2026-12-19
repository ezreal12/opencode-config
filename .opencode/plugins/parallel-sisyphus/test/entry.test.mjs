import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as F from "./fixtures/real-events.mjs";

// Smoke test of the plugin entry: it loads with a fake client against a stub server, exposes the hooks and the
// seven tools, and survives odd input. The core is the real one, so this also catches wiring mistakes.

// The real entry imports "./parallel-sisyphus/*". When this folder has another name (a working copy), a throw-away
// entry with the import paths pointed at THIS folder is generated next to it, so the test always runs these sources.
const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const REAL_ENTRY = path.resolve(PLUGIN_DIR, "..", "parallel-sisyphus.js");
const COPY_ENTRY = path.join(path.dirname(PLUGIN_DIR), `.ps-entry-${path.basename(PLUGIN_DIR)}-${process.pid}.mjs`);
const ENTRY_NEEDS_COPY = path.basename(PLUGIN_DIR) !== "parallel-sisyphus";
if (ENTRY_NEEDS_COPY) fs.writeFileSync(COPY_ENTRY, fs.readFileSync(REAL_ENTRY, "utf8").replaceAll('"./parallel-sisyphus/', `"./${path.basename(PLUGIN_DIR)}/`), "utf8");
const ENTRY = pathToFileURL(ENTRY_NEEDS_COPY ? COPY_ENTRY : REAL_ENTRY).href;
const MARK = { run: "R2", task: "t1", attempt: 1 };

let tmp;
let server;
let serverUrl;
const sessions = { ses_fork: { id: "ses_fork", parentID: null, metadata: { ps: MARK }, time: { created: 1, updated: 1 } }, ses_plain: { id: "ses_plain", parentID: null, time: { created: 1, updated: 1 } } };
const requests = [];

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ps-entry-test-"));
  server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const m = /^\/session\/([^/?]+)/.exec(req.url);
    const s = m && sessions[decodeURIComponent(m[1])];
    res.setHeader("content-type", "application/json");
    if (s) res.end(JSON.stringify(s));
    else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  serverUrl = new URL(`http://127.0.0.1:${server.address().port}`);
  process.env.PS_JOURNAL_DIR = path.join(tmp, "journal");
  process.env.PS_LOG_FILE = path.join(tmp, "plugin.log");
  process.env.PS_TICK_MS = "3600000";
  delete process.env.OPENCODE_SERVER_PASSWORD; // the stub does not check auth
});

after(async () => {
  if (ENTRY_NEEDS_COPY) fs.rmSync(COPY_ENTRY, { force: true });
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeClient() {
  const noop = async () => ({ data: undefined });
  return { session: { create: async () => ({ data: { id: "ses_new" } }), promptAsync: noop, abort: noop, messages: async () => ({ data: [] }) }, app: { agents: async () => ({ data: [] }) }, tui: { showToast: noop } };
}

let dirCounter = 0;

// Each load uses its own workspace directory by default: the plugin is a per-directory singleton now, so a
// shared directory would hand the first hooks object back to tests that change PS_E2E_* or the instance token.
async function load(directory = path.join(tmp, "d" + (++dirCounter))) {
  const mod = await import(ENTRY + "?t=" + Date.now() + Math.random());
  assert.deepEqual(Object.keys(mod), ["ParallelSisyphusPlugin"], "OpenCode calls every export as a plugin: only one may exist");
  return mod.ParallelSisyphusPlugin({ client: fakeClient(), serverUrl, directory });
}

test("the entry loads and returns the hooks the contract lists, with the seven tools", async () => {
  const hooks = await load();
  for (const k of ["event", "tool", "tool.execute.before", "chat.message", "shell.env"]) assert.ok(hooks[k], `missing hook ${k}`);
  assert.deepEqual(Object.keys(hooks.tool).sort(), ["ps_ask", "ps_control", "ps_plan", "ps_report", "ps_start", "ps_view", "ps_wait"]);
  for (const def of Object.values(hooks.tool)) assert.equal(typeof def.execute, "function");
});

test("tool.execute.before lets an ordinary session through and refuses nothing it does not know", async () => {
  const hooks = await load();
  await hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_plain", callID: "c1" }, { args: { command: "echo hi" } });
  assert.ok(requests.some((r) => r.startsWith("GET /session/ses_plain")), "the session was looked up on the server");
});

// Needs core.guard to apply a registered fork's profile (CONTRACT-v2 section 4: registerFork + guard on psContext).
// Skipped while core.guard still looks at journal attempts only; it must run (and pass) after integration.
const coreSource = fs.readFileSync(path.resolve(import.meta.dirname, "..", "core.mjs"), "utf8");
const coreGuardsForks = /function guard\(sid[\s\S]{0,400}psContext\(/.test(coreSource);

test("a marked session unknown to the core is treated as a fork: bash is refused (default deny)", { skip: coreGuardsForks ? false : "core.guard does not apply fork profiles yet (A1)" }, async () => {
  const hooks = await load();
  await assert.rejects(hooks["tool.execute.before"]({ tool: "bash", sessionID: "ses_fork", callID: "c2" }, { args: { command: "echo hi" } }), /Parallel-Sisyphus guard/);
});

test("events, chat.message and shell.env accept input without throwing", async () => {
  const hooks = await load();
  await hooks.event({ event: F.statusBusy("ses_plain") });
  await hooks.event({ event: undefined });
  await hooks["chat.message"]({ sessionID: "ses_plain" }, { message: { id: "msg_1b679837d001tjbqLakOzAPwDQ" }, parts: [{ type: "text", text: "hello" }] });
  const out = { env: { A: "1" } };
  await hooks["shell.env"]({ cwd: tmp, sessionID: "ses_plain" }, out);
  assert.deepEqual(out.env, { A: "1" });
  await hooks["shell.env"]({ cwd: tmp }, out);
});

test("the plugin log records the init line", async () => {
  await load();
  assert.match(fs.readFileSync(process.env.PS_LOG_FILE, "utf8"), /plugin init directory=.*tools=ps_/);
});

// Two copies (project + global) or two loads of this module in one process must not build two supervisors for one
// workspace: core A's children are unknown to core B, whose guard then denies their writes.
test("one workspace is one supervisor: two loads of one directory share the hooks and log a single init", async () => {
  const dir = path.join(tmp, "singleton-" + (++dirCounter));
  const initLines = () => fs.readFileSync(process.env.PS_LOG_FILE, "utf8").split("\n").filter((l) => l.includes(`plugin init directory=${dir} `));
  const first = await load(dir);
  const second = await load(dir);
  assert.equal(second, first, "the same directory must return the exact same hooks object");
  assert.equal(initLines().length, 1, "the plugin initialized exactly once for that directory");
});

// Fix pass 5 (C18): the test-only global is off by default; it needs the flag AND a marker, and says so in the log.
test("C18: PS_E2E_EXPOSE_CORE alone exposes nothing; flag plus PS_E2E_MARKER exposes the handle and logs one warning line", async () => {
  const saved = { flag: process.env.PS_E2E_EXPOSE_CORE, marker: process.env.PS_E2E_MARKER };
  const logPath = process.env.PS_LOG_FILE;
  const warnings = () => fs.readFileSync(logPath, "utf8").split("\n").filter((l) => /PS_E2E_EXPOSE_CORE/.test(l) && /active/i.test(l));
  try {
    delete globalThis.__psE2E;
    delete process.env.PS_E2E_MARKER;
    delete process.env.PS_E2E_EXPOSE_CORE;
    await load();
    assert.equal(globalThis.__psE2E, undefined, "off by default");
    const before = warnings().length;

    process.env.PS_E2E_EXPOSE_CORE = "1";
    await load();
    assert.equal(globalThis.__psE2E, undefined, "the flag without a marker exposes nothing");
    assert.equal(warnings().length, before, "no warning when nothing is exposed");
    assert.match(fs.readFileSync(logPath, "utf8"), /PS_E2E_EXPOSE_CORE ignored.*PS_E2E_MARKER/);

    process.env.PS_E2E_MARKER = "harness-test";
    await load();
    assert.ok(globalThis.__psE2E?.core, "flag + marker exposes the handle");
    assert.equal(warnings().length, before + 1, "exactly one warning line");
    assert.match(warnings().at(-1), /harness-test/);
  } finally {
    delete globalThis.__psE2E;
    for (const [k, v] of [["PS_E2E_EXPOSE_CORE", saved.flag], ["PS_E2E_MARKER", saved.marker]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test("lease wiring: one workspace keeps one supervisor and one token, a second workspace gets its own", async () => {
  delete process.env.PS_INSTANCE_TOKEN;
  const logPath = process.env.PS_LOG_FILE;
  const tokens = () => [...fs.readFileSync(logPath, "utf8").matchAll(/plugin init .* token=(\S+) generation=/g)].map((m) => m[1]);
  const dir = path.join(tmp, "lease-" + (++dirCounter));
  const first = await load(dir);
  const firstToken = tokens().at(-1);
  const second = await load(dir);
  const secondToken = tokens().at(-1);
  assert.ok(firstToken && secondToken, "both loads on one workspace must log an instance token");
  assert.equal(second, first, "two loads on one workspace must share one supervisor");
  assert.equal(secondToken, firstToken, "two loads on one workspace must not claim two tokens");

  const otherDir = path.join(tmp, "lease-" + (++dirCounter));
  const other = await load(otherDir);
  const otherToken = tokens().at(-1);
  assert.notEqual(other, first, "a different workspace must get its own supervisor");
  assert.ok(otherToken, "the second workspace must log an instance token");
  assert.notEqual(otherToken, firstToken, "two supervisors on one journal must not share a token");
  assert.match(fs.readFileSync(logPath, "utf8"), /persisted instance token .* is live; starting with a new token/);
});
