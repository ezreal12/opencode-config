// Dedicated hang-timeout regression test for the plugin fetch bound.
//
// The production plugin must not let a service that accepts a socket but never
// replies block the agent turn. This pins the behavior with a real TCP server
// and the production client module.

import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginPath = path.resolve(
  here,
  "..",
  "..",
  ".opencode",
  "plugins",
  "experience-system",
  "service.mjs",
);
const { retrieveDetailed, resolveFetchTimeoutMs } = await import(
  new URL(`file://${pluginPath.replace(/\\/g, "/")}`)
);

function startHangingServer() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

test("hung socket rejects within EXP_FETCH_TIMEOUT_MS", async () => {
  const hanging = await startHangingServer();
  const started = Date.now();
  await assert.rejects(
    () =>
      retrieveDetailed({
        baseUrl: hanging.baseUrl,
        query: "hang probe",
        policyEnabled: "1",
        env: { EXP_FETCH_TIMEOUT_MS: "500" },
      }),
    (error) => {
      assert.equal(error.name, "AbortError");
      assert.equal(error.code, "EXP_FETCH_TIMEOUT");
      return true;
    },
  );
  const elapsed = Date.now() - started;
  await hanging.close();
  assert.ok(elapsed < 2500, `timeout took ${elapsed} ms (bound 500 ms + slack)`);
});

test("bad or missing EXP_FETCH_TIMEOUT_MS falls back to the 10 s default", () => {
  assert.equal(resolveFetchTimeoutMs({ env: {} }), 10000);
  assert.equal(resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "nope" } }), 10000);
  assert.equal(resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "0" } }), 10000);
  assert.equal(resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "-5" } }), 10000);
  assert.equal(resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "500" } }), 500);
});
