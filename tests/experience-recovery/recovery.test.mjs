// Isolated verification for exp_recover (agent-driven service recovery).
//
// Isolation contract:
//   - a random high port, never the live 127.0.0.1:18791;
//   - a temporary DB and state directory (EXP_DB_PATH / EXP_RECOVER_STATE_DIR);
//   - the live port is probed before and after and must be unchanged.
//
// The test proves the real chain: service down -> exp_learn fails with a
// connection error -> exp_recover starts service.py -> exp_learn succeeds.

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createExperienceSystem } from "../../.opencode/plugins/experience-system/core.mjs";
import { resolveServiceTarget, stopService } from "../../.opencode/plugins/experience-system/recovery.mjs";
import { createMemoryAudit } from "../../.opencode/plugins/experience-system/audit.mjs";

const AGENT = "exp-system-agent";
const LIVE_PORT = 18791;

function schemaNode() {
  const node = {
    optional: () => node,
    describe: () => node,
    min: () => node,
    max: () => node,
  };
  return node;
}
function fakeTool(definition) {
  return definition;
}
fakeTool.schema = {
  string: () => schemaNode(),
  number: () => schemaNode(),
  array: () => schemaNode(),
  object: () => schemaNode(),
  enum: () => schemaNode(),
};

function isListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function makeClient() {
  return {
    session: {
      get: async ({ path: p }) => ({ data: { id: p.id } }),
      promptAsync: async () => ({}),
    },
  };
}

async function say(hooks, sessionID, agent) {
  await hooks["chat.message"](
    { sessionID, agent, messageID: "m1" },
    {
      message: {
        id: "m1",
        sessionID,
        role: "user",
        time: { created: 1 },
        agent,
        model: { providerID: "test", modelID: "test" },
      },
      parts: [{ type: "text", text: "do the task" }],
    },
  );
}

function pickPort() {
  return 19700 + Math.floor(Math.random() * 200);
}

function makeSystem({ port, dbPath, stateDir, env, serviceScript, directory = process.cwd() }) {
  const logs = [];
  const created = createExperienceSystem({
    tool: fakeTool,
    client: makeClient(),
    directory,
    env: {
      EXPERIENCE_SERVICE_URL: `http://127.0.0.1:${port}`,
      EXP_DB_PATH: dbPath,
      EXP_RECOVER_STATE_DIR: stateDir,
      EXP_SERVICE_SCRIPT: serviceScript,
      EXP_RECOVER_TIMEOUT_MS: "180000",
      EXP_FETCH_TIMEOUT_MS: "10000",
      ...env,
    },
    log: (message) => logs.push(message),
    audit: createMemoryAudit(),
  });
  return { created, hooks: created.hooks, logs };
}

function parseTool(result) {
  assert.ok(result && typeof result.output === "string", "tool returns an output string");
  return JSON.parse(result.output);
}

test("service down -> exp_learn fails -> exp_recover starts it -> exp_learn succeeds (isolated)", async () => {
  const liveBefore = await isListening(LIVE_PORT);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exp-recovery-"));
  const port = pickPort();
  const dbPath = path.join(tmp, "recovery.db");
  const stateDir = path.join(tmp, "state");
  const serviceScript = path.resolve("scripts/experience-system/service.py");
  let pid = null;

  try {
    assert.equal(fs.existsSync(serviceScript), true, `service.py exists: ${serviceScript}`);
    assert.equal(await isListening(port), false, "isolated port starts free");
    assert.notEqual(port, LIVE_PORT, "test never uses the live port");

    const { hooks } = makeSystem({ port, dbPath, stateDir, serviceScript });
    await say(hooks, "s1", AGENT);

    // 1. The service is down: exp_learn must fail with a connection error.
    await assert.rejects(
      () =>
        hooks.tool.exp_learn.execute(
          { trigger: "recovery probe", evidence: "service is down before recovery" },
          { sessionID: "s1", agent: AGENT },
        ),
      /ECONNREFUSED|fetch failed|timed out|failed with/i,
      "exp_learn rejects while the service is down",
    );

    // 2. exp_recover starts the service on the isolated port.
    const recovered = parseTool(
      await hooks.tool.exp_recover.execute({}, { sessionID: "s1", agent: AGENT }),
    );
    assert.equal(recovered.ok, true, `recover ok: ${JSON.stringify(recovered)}`);
    assert.equal(recovered.action, "started");
    assert.ok(Number.isInteger(recovered.pid) && recovered.pid > 0, "recovered pid is reported");
    pid = recovered.pid;
    assert.equal(await isListening(port), true, "isolated port listens after recovery");

    // 3. A second call is idempotent and does not spawn again.
    const again = parseTool(
      await hooks.tool.exp_recover.execute({}, { sessionID: "s1", agent: AGENT }),
    );
    assert.equal(again.ok, true);
    assert.equal(again.action, "already_healthy");

    // 4. The retried exp_learn succeeds, which is what unlocks the completion gate.
    const learned = parseTool(
      await hooks.tool.exp_learn.execute(
        { trigger: "recovered service", evidence: "exp_recover started the service" },
        { sessionID: "s1", agent: AGENT },
      ),
    );
    assert.ok(
      learned.id !== undefined || learned.status !== undefined,
      `exp_learn succeeded after recovery: ${JSON.stringify(learned)}`,
    );
    assert.equal(await isListening(LIVE_PORT), liveBefore, "live port is unchanged");
  } finally {
    if (pid) await stopService(pid);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing service.py reports a machine-readable failure (no spawn)", async () => {
  const liveBefore = await isListening(LIVE_PORT);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exp-recovery-miss-"));
  const port = pickPort();
  try {
    const missingScript = path.join(tmp, "does-not-exist", "service.py");
    const { hooks } = makeSystem({
      port,
      dbPath: path.join(tmp, "recovery.db"),
      stateDir: path.join(tmp, "state"),
      serviceScript: missingScript,
      directory: tmp,
      env: { EXP_RECOVER_TIMEOUT_MS: "1500", USERPROFILE: tmp, HOME: tmp },
    });
    await say(hooks, "s2", AGENT);

    const result = parseTool(
      await hooks.tool.exp_recover.execute({}, { sessionID: "s2", agent: AGENT }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.error, "service_script_missing");
    assert.ok(Array.isArray(result.searched) && result.searched.length > 0, "search paths are listed");
    assert.equal(await isListening(LIVE_PORT), liveBefore, "live port is unchanged");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("exp_recover refuses non exp-system-agent sessions", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exp-recovery-restricted-"));
  try {
    const { hooks } = makeSystem({
      port: pickPort(),
      dbPath: path.join(tmp, "recovery.db"),
      stateDir: path.join(tmp, "state"),
      serviceScript: path.resolve("scripts/experience-system/service.py"),
    });
    await assert.rejects(
      () => hooks.tool.exp_recover.execute({}, { sessionID: "s3", agent: "build" }),
      /restricted/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveServiceTarget derives host/port/db from the plugin env", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exp-recovery-target-"));
  try {
    const target = resolveServiceTarget({
      env: {
        EXPERIENCE_SERVICE_URL: "http://127.0.0.1:19555",
        EXP_DB_PATH: path.join(tmp, "target.db"),
        EXP_RECOVER_STATE_DIR: path.join(tmp, "state"),
        EXP_SERVICE_SCRIPT: path.resolve("scripts/experience-system/service.py"),
      },
    });
    assert.equal(target.host, "127.0.0.1");
    assert.equal(target.port, 19555);
    assert.equal(target.dbPath, path.resolve(path.join(tmp, "target.db")));
    assert.equal(target.noWarm, false);
    assert.ok(target.script && target.script.endsWith("service.py"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
