import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_PATH = path.join(HERE, "opendeepwiki-agent-autostart.js");
const COMMIT = "e4068d0fb3aff95c1ea81bcb0547af3fee040305";
const OTHER_COMMIT = "1111111111111111111111111111111111111111";

const SYMBOLS = {
  singleton: Symbol.for("opendeepwiki-agent-autostart.v1"),
  status: Symbol.for("opendeepwiki-agent-autostart.status"),
  cache: Symbol.for("opendeepwiki-agent-autostart.probe-cache"),
};

function clearPluginGlobals() {
  delete globalThis[SYMBOLS.singleton];
  delete globalThis[SYMBOLS.status];
  delete globalThis[SYMBOLS.cache];
}

async function loadPlugin() {
  const url = `${pathToFileURL(PLUGIN_PATH).href}?test=${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const mod = await import(url);
  assert.equal(typeof mod.OpendeepwikiAgentAutostartPlugin, "function");
  return mod.OpendeepwikiAgentAutostartPlugin;
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function startMockService(options = {}) {
  const commit = options.versionCommit ?? options.commit ?? COMMIT;
  const productName = options.productName ?? "OpenDeepWiki";
  const counts = { health: 0, version: 0, other: 0, requests: [] };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    counts.requests.push(pathname);
    if (pathname === "/health") {
      counts.health += 1;
      if (options.healthResponder) {
        options.healthResponder(req, res);
        return;
      }
      sendJson(res, options.healthStatusCode ?? 200, options.healthBody ?? { status: "healthy" });
      return;
    }
    if (pathname === "/api/system/version") {
      counts.version += 1;
      if (options.versionResponder) {
        options.versionResponder(req, res);
        return;
      }
      sendJson(res, options.versionStatusCode ?? 200, options.versionBody ?? {
        success: true,
        data: { productName, version: `2.0.6+${commit}` },
      });
      return;
    }
    counts.other += 1;
    sendJson(res, 404, { error: "not found" });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    counts,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

async function getClosedPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function saveEnv() {
  const keys = [
    "USERPROFILE",
    "HOME",
    "OPENDEEPWIKI_AGENT_AUTOSTART",
    "OPENDEEPWIKI_AGENT_HEALTH_URL",
    "OPENDEEPWIKI_AGENT_START_TIMEOUT_MS",
  ];
  const saved = {};
  for (const key of keys) saved[key] = process.env[key];
  return {
    restore() {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    },
  };
}

async function withScenario(options, fn) {
  const originalWriteFileSync = fs.writeFileSync;
  const rawWriteFileSync = originalWriteFileSync.bind(fs);
  const savedEnv = saveEnv();
  const service = options.closedPort
    ? null
    : await startMockService(options.service ?? {});
  const port = options.port ?? (service ? service.port : await getClosedPort());
  const configured = typeof options.configure === "function" ? options.configure(port) : {};
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "odw-autostart-test-"));
  const installDir = path.join(tmpHome, ".opendeepwiki-agent");
  const dataDir = path.join(installDir, "data");
  const metrics = { writes: 0, writtenPaths: [] };
  const logs = [];

  try {
    fs.mkdirSync(dataDir, { recursive: true });
    if (options.installMarker !== false) {
      const markerPort = configured.markerPort ?? options.markerPort ?? port;
      const markerCommit = configured.markerCommit ?? options.markerCommit ?? COMMIT;
      const mcpUrl = configured.mcpUrl ?? options.mcpUrl ?? `http://127.0.0.1:${markerPort}/api/mcp`;
      rawWriteFileSync(
        path.join(dataDir, "install.json"),
        `${JSON.stringify(
          {
            id: "opendeepwiki-agent",
            commit: markerCommit,
            port: markerPort,
            mcpUrl,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }
    if (options.launcherScript !== undefined) {
      const launcherName = process.platform === "win32" ? "run-opendeepwiki-agent.ps1" : "run-opendeepwiki-agent.sh";
      rawWriteFileSync(path.join(dataDir, launcherName), options.launcherScript, "utf8");
    }

    process.env.USERPROFILE = tmpHome;
    process.env.HOME = tmpHome;
    process.env.OPENDEEPWIKI_AGENT_AUTOSTART = options.autostart ?? "";
    process.env.OPENDEEPWIKI_AGENT_HEALTH_URL =
      options.healthUrl ?? `http://127.0.0.1:${port}/health`;
    process.env.OPENDEEPWIKI_AGENT_START_TIMEOUT_MS = String(options.timeoutMs ?? 3000);
    clearPluginGlobals();

    const resolvedDataDir = path.resolve(dataDir);
    fs.writeFileSync = function countingWriteFileSync(target, ...rest) {
      try {
        if (
          typeof target === "string" &&
          (path.resolve(target) === resolvedDataDir ||
            path.resolve(target).startsWith(`${resolvedDataDir}${path.sep}`))
        ) {
          metrics.writes += 1;
          metrics.writtenPaths.push(path.relative(resolvedDataDir, target));
        }
      } catch (error) {
        originalWriteFileSync.call(fs, path.join(os.tmpdir(), `odw-autostart-test-instrument-${process.pid}.log`), String(error));
      }
      return originalWriteFileSync.call(this, target, ...rest);
    };

    const plugin = await loadPlugin();
    const client = {
      app: {
        log: async (entry) => {
          logs.push(entry && entry.body ? entry.body : entry);
        },
      },
    };
    const invoke = async (count = 1) => {
      const calls = [];
      for (let i = 0; i < count; i++) {
        // Simulate concurrent OpenCode processes sharing the on-disk state.
        delete globalThis[SYMBOLS.singleton];
        calls.push(plugin({ client }));
      }
      await Promise.all(calls);
    };
    const readStatus = () => {
      const statusPath = path.join(dataDir, "autostart-status.json");
      if (!fs.existsSync(statusPath)) return null;
      return JSON.parse(fs.readFileSync(statusPath, "utf8"));
    };
    const writeRaw = (target, content) => rawWriteFileSync(target, content, "utf8");
    const seedStaleTmp = (name = "autostart-status.json.99999.tmp", ageMs = 2 * 60 * 60 * 1000) => {
      const file = path.join(dataDir, name);
      rawWriteFileSync(file, "stale", "utf8");
      const old = new Date(Date.now() - ageMs);
      fs.utimesSync(file, old, old);
      return file;
    };

    return await fn({
      plugin,
      client,
      logs,
      port,
      service,
      tmpHome,
      installDir,
      dataDir,
      metrics,
      invoke,
      readStatus,
      writeRaw,
      seedStaleTmp,
    });
  } finally {
    fs.writeFileSync = originalWriteFileSync;
    savedEnv.restore();
    clearPluginGlobals();
    if (service) await service.close();
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    } catch (error) {
      console.error(`failed to remove temp home ${tmpHome}: ${String(error)}`);
    }
  }
}

test("AUTOSTART=off keeps plugin inert (no probes, writes, or tmp cleanup)", async () => {
  await withScenario({ autostart: "off" }, async (ctx) => {
    const staleTmp = ctx.seedStaleTmp();
    await ctx.invoke(1);
    assert.equal(ctx.service.counts.health, 0);
    assert.equal(ctx.service.counts.version, 0);
    assert.equal(ctx.metrics.writes, 0);
    assert.equal(ctx.readStatus(), null);
    assert.equal(fs.existsSync(staleTmp), true);
  });
});

test("concurrent ready probes share cache, skip identical rewrite, and clean stale tmp", async () => {
  await withScenario({}, async (ctx) => {
    const staleTmp = ctx.seedStaleTmp();
    const freshTmp = path.join(ctx.dataDir, "autostart-status.json.12345.tmp");
    ctx.writeRaw(freshTmp, "fresh");

    await ctx.invoke(5);

    assert.equal(ctx.service.counts.health, 1);
    assert.equal(ctx.service.counts.version, 1);
    assert.equal(ctx.service.counts.health + ctx.service.counts.version, 2);
    assert.equal(ctx.metrics.writes, 1);
    const status = ctx.readStatus();
    assert.equal(status.ok, true);
    assert.equal(status.state, "ready_reused");
    assert.equal(status.ready, true);
    assert.equal(status.productName, "OpenDeepWiki");
    assert.equal(status.healthStatus, "healthy");
    assert.equal(status.runningCommit, COMMIT);
    assert.equal(status.expectedCommit, COMMIT);
    assert.equal(fs.existsSync(staleTmp), false, "stale .tmp should be removed");
    assert.equal(fs.existsSync(freshTmp), true, "fresh .tmp must be kept");

    // Ready probe TTL cache: a new invocation within TTL performs no HTTP request or write.
    await ctx.invoke(1);
    assert.equal(ctx.service.counts.health + ctx.service.counts.version, 2);
    assert.equal(ctx.metrics.writes, 1);

    // Expire both in-memory and status-file caches; a fresh probe runs again,
    // but the resulting status is identical, so the rewrite is skipped.
    delete globalThis[SYMBOLS.cache];
    const statusPath = path.join(ctx.dataDir, "autostart-status.json");
    const staleStatus = JSON.parse(fs.readFileSync(statusPath, "utf8"));
    staleStatus.updatedAt = new Date(Date.now() - 60_000).toISOString();
    ctx.writeRaw(statusPath, `${JSON.stringify(staleStatus, null, 2)}\n`);
    ctx.seedStaleTmp();
    await ctx.invoke(1);
    assert.equal(ctx.service.counts.health + ctx.service.counts.version, 4);
    assert.equal(ctx.metrics.writes, 1, "identical ready status must not be rewritten");
  });
});

test("ready probe cache TTL is configured in 2~5 seconds", () => {
  const source = fs.readFileSync(PLUGIN_PATH, "utf8");
  const match = source.match(/const\s+READY_PROBE_TTL_MS\s*=\s*(\d+)\s*;/);
  assert.ok(match, "READY_PROBE_TTL_MS constant must exist");
  const ttl = Number(match[1]);
  assert.ok(ttl >= 2000 && ttl <= 5000, `READY_PROBE_TTL_MS=${ttl} must be between 2000 and 5000`);
});

test("error probes are not cached and stale version fails closed", async () => {
  await withScenario(
    { service: { versionCommit: OTHER_COMMIT } },
    async (ctx) => {
      await ctx.invoke(1);
      assert.equal(ctx.service.counts.health, 1);
      assert.equal(ctx.service.counts.version, 1);
      let status = ctx.readStatus();
      assert.equal(status.ok, false);
      assert.equal(status.ready, false);
      assert.equal(status.state, "error");
      assert.equal(status.error.kind, "version_stale");
      assert.ok(ctx.metrics.writes >= 1);
      const writesAfterFirst = ctx.metrics.writes;

      await ctx.invoke(1);
      assert.equal(ctx.service.counts.health, 2, "error must not be served from cache");
      assert.equal(ctx.service.counts.version, 2, "error must not be served from cache");
      status = ctx.readStatus();
      assert.equal(status.ok, false);
      assert.equal(status.error.kind, "version_stale");
      assert.equal(ctx.metrics.writes, writesAfterFirst, "identical error status rewrite is skipped");
    },
  );
});

test("health, product, port, and mcp origin mismatches remain fail-closed", async (t) => {
  const cases = [
    {
      name: "health not ready",
      options: { service: { healthBody: { status: "degraded" } } },
      expectedKind: "health_not_ready",
      expectedHealth: 1,
      expectedVersion: 0,
    },
    {
      name: "product mismatch",
      options: { service: { productName: "NotOpenDeepWiki" } },
      expectedKind: "binding_product_mismatch",
      expectedHealth: 1,
      expectedVersion: 1,
    },
    {
      name: "port mismatch",
      options: { configure: (ctxPort) => ({ markerPort: ctxPort + 1, mcpUrl: `http://127.0.0.1:${ctxPort + 1}/api/mcp` }) },
      expectedKind: "binding_port_mismatch",
      expectedHealth: 1,
      expectedVersion: 0,
    },
    {
      name: "mcp origin mismatch",
      options: { configure: (ctxPort) => ({ mcpUrl: `http://localhost:${ctxPort}/api/mcp` }) },
      expectedKind: "binding_mcp_origin_mismatch",
      expectedHealth: 1,
      expectedVersion: 0,
    },
  ];

  for (const entry of cases) {
    await t.test(entry.name, async () => {
      await withScenario(entry.options, async (ctx) => {
        await ctx.invoke(1);
        const status = ctx.readStatus();
        assert.equal(status.ok, false, `${entry.name}: status must be fail-closed`);
        assert.equal(status.ready, false);
        assert.equal(status.state, "error");
        assert.equal(status.error.kind, entry.expectedKind);
        assert.equal(ctx.service.counts.health, entry.expectedHealth);
        assert.equal(ctx.service.counts.version, entry.expectedVersion);
        assert.ok(ctx.logs.some((log) => log.level === "error"), "error must be reported via client.app.log");
      });
    });
  }
});

test("autostart.lock prevents a second launch while owned by a live process", async () => {
  const closedPort = await getClosedPort();
  const markerFile = path.join(os.tmpdir(), `odw-autostart-lock-marker-${process.pid}-${Date.now()}`);
  const launcherScript =
    process.platform === "win32"
      ? `Set-Content -LiteralPath '${markerFile.replaceAll("'", "''")}' -Value 'spawned'\n`
      : `#!/bin/sh\ntouch '${markerFile.replaceAll("'", "'\\''")}'\n`;

  try {
    await withScenario(
      {
        closedPort: true,
        port: closedPort,
        timeoutMs: 1200,
        launcherScript,
      },
      async (ctx) => {
        const lockPath = path.join(ctx.dataDir, "autostart.lock");
        const heldLock = {
          service: "opendeepwiki-agent-autostart",
          token: "held-by-another-process",
          pid: process.pid,
          launcherPid: null,
          startedAt: new Date().toISOString(),
          startedAtMs: Date.now(),
        };
        ctx.writeRaw(lockPath, `${JSON.stringify(heldLock)}\n`);

        await ctx.invoke(1);

        const status = ctx.readStatus();
        assert.equal(status.ok, false);
        assert.equal(status.error.kind, "autostart_wait_timeout");
        assert.equal(status.holder && status.holder.token, "held-by-another-process");
        assert.equal(fs.existsSync(markerFile), false, "launcher must not be spawned while lock is held");
        const lockAfter = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        assert.equal(lockAfter.token, "held-by-another-process", "foreign lock must not be removed or overwritten");
      },
    );
  } finally {
    try {
      fs.rmSync(markerFile, { force: true });
    } catch (error) {
      console.error(`failed to remove lock marker ${markerFile}: ${String(error)}`);
    }
  }
});
