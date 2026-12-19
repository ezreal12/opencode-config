// Pure decision helper for verifier-progress-guard.js.
//
// Lives in a .mjs module because OpenCode auto-loads every function export of
// .opencode/plugins/*.js|*.ts as a plugin factory. Only the .js entry point is
// scanned; this module is imported, never loaded as a plugin.

export function shouldBlockDispatch({ tool, hasTodo }) {
  if ((tool === "vs_start" || tool === "verifier_loop_begin_dispatch") && !hasTodo) {
    return { block: true, code: "todo_required_before_dispatch" };
  }
  return { block: false };
}
