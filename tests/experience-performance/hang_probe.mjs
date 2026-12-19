// Hang-timeout probe for the experience-system plugin fetch bound.
//
// Starts a TCP server that accepts a connection and never responds, then calls
// the production `retrieveDetailed` from the plugin client. The client must
// reject within EXP_FETCH_TIMEOUT_MS instead of blocking the agent turn.
//
// Prints one JSON object per line (one per case) to stdout.
//
// Run:
//   node tests/experience-performance/hang_probe.mjs
//
// Exit code 0 when every case rejected inside its bound.

import net from "node:net";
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
const { retrieveDetailed } = await import(new URL(`file://${pluginPath.replace(/\\/g, "/")}`));

function startHangingServer() {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // Intentionally never write a response and never end the socket.
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

async function runCase(label, timeoutMs) {
  const hanging = await startHangingServer();
  const started = Date.now();
  let rejected = false;
  let name = null;
  let code = null;
  let message = null;
  try {
    await retrieveDetailed({
      baseUrl: hanging.baseUrl,
      query: "hang probe",
      policyEnabled: "1",
      env: { EXP_FETCH_TIMEOUT_MS: String(timeoutMs) },
    });
  } catch (error) {
    rejected = true;
    name = error && error.name ? error.name : null;
    code = error && error.code ? error.code : null;
    message = error && error.message ? error.message : String(error);
  } finally {
    await hanging.close();
  }
  return {
    case: label,
    timeoutMs,
    elapsedMs: Date.now() - started,
    rejected,
    name,
    code,
    message,
    withinBound: rejected && Date.now() - started <= timeoutMs + 2000,
  };
}

const cases = [
  await runCase("configured_500ms", 500),
  await runCase("production_default_10000ms", 10000),
];

for (const result of cases) console.log(JSON.stringify(result));
process.exit(cases.every((result) => result.withinBound) ? 0 : 1);
