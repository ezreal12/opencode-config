#!/usr/bin/env node
// check-plugin-exports.mjs
//
// Guard for OpenCode plugin files (<dir>/*.js|*.ts).
//
// WHY: OpenCode calls EVERY function export of a plugin module as a plugin
// factory (`fn(input)`) and pushes the result into the hook list. A helper that
// is exported "for tests" and returns null/number/string poisons that list, and
// every hook dispatch then dies with
//   "Unexpected server error"  /  "null is not an object (evaluating 'x.provider')"
// (incident 2026-11-21, verifier-loop-controller.js parseEngineCaps).
//
// RULES (static, always):
//   R1. Every named export must be an async function / async arrow
//       (`export const XPlugin = async (...) => ...`, `export async function ...`).
//   R2. No `export { ... }`, `export * from`, `export class`, non-async function,
//       or non-function named export. `export default` is allowed.
// RULES (dynamic, default on; skip with --static):
//   R3. Each function export, called with a stub input, must resolve to a
//       non-null object (the hooks object).
//
// Need a helper for tests? Do NOT export it. Register it instead:
//   globalThis[Symbol.for("<plugin-name>.testHelpers")] = Object.freeze({ helper });
//
// Usage: node|bun scripts/check-plugin-exports.mjs [--static] [dir ...]
//   default dir = <repo>/.opencode/plugins ; exit 0 = clean, 1 = violations.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const staticOnly = args.includes("--static");
const dirs = args.filter((a) => !a.startsWith("--"));
if (dirs.length === 0) {
  dirs.push(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".opencode", "plugins"));
}

const PLUGIN_FILE = /\.(js|ts)$/;
const failures = [];
const fail = (file, msg) => failures.push(`FAIL ${file}: ${msg}`);

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/^\s*\/\/.*$/gm, "");
}

function staticCheck(file, src) {
  const text = stripComments(src);
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!/^export\b/.test(line)) return;
    const where = `${file}:${i + 1}`;
    if (/^export\s+default\b/.test(line)) return;
    let m = /^export\s+(async\s+)?function\s*\*?\s*([\w$]+)/.exec(line);
    if (m) {
      if (!m[1]) fail(where, `non-async function export "${m[2]}" would be called as a plugin factory. Un-export it (see header of this script).`);
      return;
    }
    m = /^export\s+(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(async\b)?/.exec(line);
    if (m) {
      if (!m[2]) fail(where, `export "${m[1]}" is not an async function; OpenCode would call/choke on it as a plugin. Un-export it.`);
      return;
    }
    if (/^export\s*\{/.test(line) || /^export\s*\*/.test(line)) {
      fail(where, "re-export list (`export { }` / `export *`) cannot be verified; export only the async plugin factory declaration.");
      return;
    }
    if (/^export\s+(?:abstract\s+)?class\b/.test(line)) {
      fail(where, "class export would be called as a plugin factory. Un-export it.");
      return;
    }
    if (/^export\s+(type|interface|enum)\b/.test(line)) return; // TS-only, erased or inert
    fail(where, `unrecognized export form: ${line.trim().slice(0, 80)}`);
  });
}

async function dynamicCheck(file, full, probeDir) {
  let mod;
  try {
    mod = await import(pathToFileURL(full).href);
  } catch (e) {
    fail(file, `import failed: ${String(e && e.message).slice(0, 160)}`);
    return;
  }
  const input = {
    client: {},
    project: { id: "plugin-export-check", worktree: probeDir },
    directory: probeDir,
    worktree: probeDir,
    serverUrl: new URL("http://localhost:4096"),
    $: () => ({}),
  };
  for (const [name, fn] of Object.entries(mod)) {
    if (name === "default" || typeof fn !== "function") continue;
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => fn(input)),
        new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error("init timeout 8s")), 8000);
        }),
      ]);
      if (result === null || typeof result !== "object") {
        fail(file, `export "${name}" returned ${result === null ? "null" : typeof result}, not a hooks object. OpenCode will crash on it.`);
      }
    } catch (e) {
      fail(file, `export "${name}" threw during init: ${String(e && e.message).slice(0, 160)}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-export-check-"));
let scanned = 0;
for (const dir of dirs) {
  if (!fs.existsSync(dir)) {
    console.log(`SKIP ${dir} (not found)`);
    continue;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !PLUGIN_FILE.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    scanned++;
    const before = failures.length;
    staticCheck(full, fs.readFileSync(full, "utf8"));
    if (!staticOnly) await dynamicCheck(full, full, probeDir);
    console.log(`${failures.length === before ? "OK  " : "BAD "} ${full}`);
  }
}
try {
  fs.rmSync(probeDir, { recursive: true, force: true });
} catch {}

for (const f of failures) console.log(f); // stdout on purpose: PowerShell 5.1 turns native stderr into a terminating error
console.log(`plugin-export-check: scanned=${scanned} violations=${failures.length}${staticOnly ? " (static only)" : ""}`);
process.exit(failures.length === 0 ? 0 : 1);
