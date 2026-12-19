// Two-process claim helper (sandbox-only).
//
// A real child process, not a second object in one process: it imports the same lease.mjs,
// touching the same files on disk, and prints one JSON line with its claim result.
//
// argv: claim <dir> <token> <ttlMs> <barrierId> <peers> [generation]
//
// The barrier is a spin on marker files so both children are fully loaded before either claims.
// A timer would add tens of milliseconds of skew and turn the race into a stagger.
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimToken } from "../lease.mjs";

const [mode, dir, token, ttlArg, barrierId, peersArg, genArg] = process.argv.slice(2);
const ttlMs = Number(ttlArg);
const peers = Number(peersArg);
const generation = genArg === undefined ? undefined : Number(genArg);

if (mode !== "claim") {
  process.stderr.write(`claim-child: unknown mode ${mode}\n`);
  process.exit(2);
}

const marker = join(dir, `.claim-ready-${barrierId}-${process.pid}`);
let claimed;
try {
  if (Number.isFinite(peers) && peers > 1) {
    writeFileSync(marker, "");
    const prefix = `.claim-ready-${barrierId}-`;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      let ready = 0;
      for (const name of readdirSync(dir)) if (name.startsWith(prefix)) ready += 1;
      if (ready >= peers) break;
    }
  }
  claimed = claimToken(dir, token, {
    pid: process.pid,
    ttlMs,
    ...(generation === undefined ? {} : { generation }),
  });
} finally {
  try { rmSync(marker, { force: true }); } catch { /* best effort */ }
}

process.stdout.write(JSON.stringify({ ...claimed, pid: process.pid }) + "\n");
