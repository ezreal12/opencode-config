// The single entry the verifier agents call:
//
//   node e2e/run-scenario.mjs <M1|M2|M3|M4> --round <n> [--out-root <dir>] [--port <p>] [--timeout-s <s>] [--model provider/model] [--check-only]
//
// Runs the scenario on its own `opencode serve` (ports 14981-14984 by default), runs the checks on the evidence and
// prints the evidence directory plus the verdict. Exit code: 0 VALID, 1 INVALID (plugin defect), 3 NO_COVERAGE / SCENARIO_DEFECT (re-run), 4 CHECKER_ERROR (the checker crashed).
// --check-only re-checks an existing evidence dir without a server: the evidence dir is <out-root>/<round>/<scenario>.
// Any evidence dir can also be re-checked directly:   node e2e/checks.mjs <evidenceDir> [--json] [--no-write]
// The report lists every invariant (I1-I8, I10, I11, I13-I17 and the scenario ones), coverage, MAJOR warnings, LEGACY_EVIDENCE notes and the environment fingerprint.
import fs from "node:fs";
import path from "node:path";
import { exitCodeOf, formatReport, runChecks } from "./checks.mjs";
import { runScenario } from "./harness.mjs";
import { scenarios } from "./scenarios.mjs";
import { DEFAULT_MODEL, DEFAULT_OUT_ROOT } from "./lib.mjs";

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};
const id = argv.find((a) => !a.startsWith("--") && scenarios[a]);
if (!id) {
  console.error(`usage: node e2e/run-scenario.mjs <${Object.keys(scenarios).join("|")}> --round <n> [--out-root dir] [--port p] [--timeout-s s] [--model m] [--check-only] [--no-write]`);
  process.exit(2);
}
const round = arg("--round", "r0");
const outRoot = path.resolve(arg("--out-root", DEFAULT_OUT_ROOT));
const scn = scenarios[id];

let outDir = path.join(outRoot, String(round), id);
if (!argv.includes("--check-only")) {
  const res = await runScenario(scn, {
    round,
    outRoot,
    port: arg("--port") ? Number(arg("--port")) : undefined,
    timeoutS: arg("--timeout-s") ? Number(arg("--timeout-s")) : undefined,
    model: arg("--model", DEFAULT_MODEL),
  });
  outDir = res.outDir;
}
if (!fs.existsSync(outDir)) {
  console.error(`no evidence at ${outDir}`);
  process.exit(2);
}
// old evidence has no omO log excerpt: --check-only reads the live omO log for the sessions of the evidence
const report = await runChecks(outDir, { scenario: scn, omoLogFallback: argv.includes("--check-only") });
if (!argv.includes("--no-write")) fs.writeFileSync(path.join(outDir, "checks.json"), JSON.stringify(report, null, 2), "utf8"); // --no-write: re-check frozen evidence without touching it (fix pass 6)
console.log(`EVIDENCE_DIR=${outDir}`);
console.log(formatReport(report));
process.exit(exitCodeOf(report));
