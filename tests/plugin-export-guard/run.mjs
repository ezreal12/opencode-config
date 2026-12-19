// Regression test for scripts/check-plugin-exports.mjs.
// Usage: node tests/plugin-export-guard/run.mjs   (exit 0 = all PASS)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHECK = path.join(ROOT, "scripts", "check-plugin-exports.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "peg-"));

function run(name, files, extraArgs = []) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  const r = spawnSync(process.execPath, [CHECK, ...extraArgs, dir], { encoding: "utf8" });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

const cases = [
  // The exact 2026-11-21 incident shape: sync helper that returns null next to the factory.
  ["incident: exported null-returning helper", { "p.js": 'export function parseCaps(t){ return null }\nexport const APlugin = async () => ({})\n' }, [], 1, /non-async function export "parseCaps"/],
  ["const arrow helper", { "p.js": 'export const helper = (x) => x\nexport const APlugin = async () => ({})\n' }, [], 1, /export "helper" is not an async function/],
  ["re-export list", { "p.js": 'const APlugin = async () => ({})\nexport { APlugin }\n' }, [], 1, /re-export list/],
  ["class export", { "p.js": 'export class Foo {}\nexport const APlugin = async () => ({})\n' }, [], 1, /class export/],
  ["factory returning null (dynamic)", { "p.js": "export const APlugin = async () => null\n" }, [], 1, /returned null/],
  ["factory returning null passes --static (dynamic-only rule)", { "p.js": "export const APlugin = async () => null\n" }, ["--static"], 0, /violations=0/],
  ["clean single factory", { "p.js": 'export const APlugin = async ({ directory }) => ({ "tool.execute.before": async () => {} })\n' }, [], 0, /violations=0/],
  ["helper registered on globalThis, not exported", { "p.js": 'function h(){return null}\nglobalThis[Symbol.for("p.testHelpers")] = Object.freeze({ h })\nexport const APlugin = async () => ({})\n' }, [], 0, /violations=0/],
  ["commented-out export is ignored", { "p.js": '// export function old(){}\nexport const APlugin = async () => ({})\n' }, [], 0, /violations=0/],
  ["TS typed factory", { "p.ts": "export const APlugin: Plugin = async (ctx) => ({})\n" }, ["--static"], 0, /violations=0/],
];

let failed = 0;
for (const [name, files, args, wantCode, wantRe] of cases) {
  const { code, out } = run(name.replace(/\W+/g, "_"), files, args);
  const ok = code === wantCode && wantRe.test(out);
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} (exit=${code}, want ${wantCode})`);
  if (!ok) console.log(out.split("\n").map((l) => "    " + l).join("\n"));
}

// The real repo plugins must be clean.
const real = spawnSync(process.execPath, [CHECK], { encoding: "utf8" });
const realOk = real.status === 0;
if (!realOk) failed++;
console.log(`${realOk ? "PASS" : "FAIL"} repo .opencode/plugins clean (exit=${real.status})`);
if (!realOk) console.log((real.stdout || "") + (real.stderr || ""));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed === 0 ? `RESULT PASS ${cases.length + 1}/${cases.length + 1}` : `RESULT FAIL (${failed})`);
process.exit(failed === 0 ? 0 : 1);
