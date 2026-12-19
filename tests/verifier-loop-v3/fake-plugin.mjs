// tests/verifier-loop-v3/fake-plugin.mjs
//
// Self-contained bootstrap for the verifier-loop-controller plugin.
//
// The controller imports the bare specifier "@opencode-ai/plugin". That
// package only exists inside a real OpenCode install (or in a repo tree
// where .opencode/node_modules was populated). This helper builds a
// throw-away sandbox that holds:
//
//   <sandbox>/package.json                          { "type": "module" }
//   <sandbox>/plugin.mjs                            copy of the real controller
//   <sandbox>/node_modules/@opencode-ai/plugin/...  minimal fake module
//
// Importing the sandbox copy therefore works on a clean checkout with no
// .opencode/node_modules. The same technique is used by w3-harness.mjs
// (see its FAKE_PLUGIN_INDEX / buildSandbox). Copying (instead of resolving
// the repo file) keeps the tmp tree self-contained; the controller locates
// its private state through the `directory` argument, not through
// import.meta.url, so the copy behaves like the original.
//
// No network access. No writes outside os.tmpdir().

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Minimal stand-in for @opencode-ai/plugin: only `tool` and `tool.schema`
// are used by the controller. Every schema chain returns itself so call sites
// such as tool.schema.string().describe(...) keep working.
export const FAKE_PLUGIN_INDEX = [
  "const schema = () => { const o = {}; o.optional=()=>o; o.describe=()=>o; o.min=()=>o; o.max=()=>o; return o; };",
  "const z = { string: schema, array: schema, boolean: schema, number: schema, object: schema, union: schema, any: schema };",
  "const tool = (def) => def;",
  "tool.schema = z;",
  "export { tool };",
  "",
].join("\n");

const FAKE_PLUGIN_PACKAGE = {
  name: "@opencode-ai/plugin",
  version: "0.0.0",
  type: "module",
  main: "index.js",
};

// createPluginSandbox({ controller }) -> { sandbox, pluginPath, pluginUrl }
// The caller owns cleanup: pass `sandbox` to removePluginSandbox when done.
export function createPluginSandbox({ controller, prefix = "vtl-arch-" } = {}) {
  if (typeof controller !== "string" || controller === "") {
    throw new Error("createPluginSandbox: controller path is required");
  }
  if (!fs.existsSync(controller)) {
    throw new Error("createPluginSandbox: controller not found at " + controller);
  }

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(
    path.join(sandbox, "package.json"),
    JSON.stringify({ type: "module" }) + "\n",
    "utf8",
  );

  const pluginPath = path.join(sandbox, "plugin.mjs");
  fs.copyFileSync(controller, pluginPath);

  const pkgDir = path.join(sandbox, "node_modules", "@opencode-ai", "plugin");
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify(FAKE_PLUGIN_PACKAGE) + "\n",
    "utf8",
  );
  fs.writeFileSync(path.join(pkgDir, "index.js"), FAKE_PLUGIN_INDEX, "utf8");

  return { sandbox, pluginPath, pluginUrl: pathToFileURL(pluginPath).href };
}

export function removePluginSandbox(sandbox) {
  if (typeof sandbox !== "string" || sandbox === "") return;
  try {
    fs.rmSync(sandbox, { recursive: true, force: true });
  } catch {
    // Cleanup is best-effort; a leftover tmp dir must not fail a test run.
  }
}
