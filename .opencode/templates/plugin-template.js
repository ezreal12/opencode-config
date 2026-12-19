// plugin-template.js — copy to .opencode/plugins/<name>.js and rename.
// (This file lives in .opencode/templates/ on purpose: only .opencode/plugins/*.js is auto-loaded.)
//
// RULES (enforced by scripts/check-plugin-exports.mjs and scripts/sync-global-config.ps1):
//   1. The ONLY named export is one async factory that returns a hooks OBJECT.
//   2. NEVER `export` helpers, constants, classes, or `export { ... }`.
//      OpenCode calls every function export as a plugin factory; a helper returning
//      null/number/string breaks every hook -> "Unexpected server error".
//   3. Helpers the tests need are registered on globalThis (below), not exported.
//   4. Shared code goes in a subfolder (plugins/<name>/lib.mjs); only top-level files auto-load.
//
// Details: .opencode/instructions/plugin-authoring.md

const NAME = "my-plugin";

// Private helper: NOT exported.
function normalize(value) {
  return typeof value === "string" ? value.trim() : "";
}

// Tests read helpers from here instead of importing them.
globalThis[Symbol.for(`${NAME}.testHelpers`)] = Object.freeze({ normalize });

export const MyPlugin = async ({ client, directory } = {}) => {
  // Always return an object. Return {} when the plugin is inactive; never null/undefined.
  return {
    "tool.execute.before": async (input, output) => {
      // inspect input/output; throw new Error("reason") to block a tool call
    },
  };
};
