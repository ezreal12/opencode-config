// Verifier progress guard — hooks tool.execute.before and refuses dispatch
// (vs_start / verifier_loop_begin_dispatch) until the session has written a
// non-empty todo list.
//
// Why: the verifier progress contract requires the lead to materialize its
// [Cx]/[Wx] items with todowrite before dispatching work or verifiers. A rule
// in prose is not enforcement; this hook is. The controller carries the same
// gate, so a build without this plugin still honors the contract.
//
// Inert otherwise: no writes, no network, no top-level side effects.

import { shouldBlockDispatch } from "./verifier-progress-guard-core.mjs";

const MESSAGE =
  "[todo_required_before_dispatch] Call todowrite with the full list before dispatching. See the verifier-progress skill.";

export const VerifierProgressGuardPlugin = async () => {
  // Per-session todo state. A session is marked only when todowrite carried a
  // non-empty list, so an empty/clearing todowrite cannot unlock dispatch.
  const hasTodoBySession = new Map();
  let fallbackHasTodo = false;

  const sessionOf = (input) => {
    if (!input || typeof input !== "object") return undefined;
    if (typeof input.sessionID === "string") return input.sessionID;
    if (typeof input.session_id === "string") return input.session_id;
    return undefined;
  };

  const setHasTodo = (sessionID, hasTodo) => {
    if (typeof sessionID === "string" && sessionID !== "") hasTodoBySession.set(sessionID, hasTodo);
    else fallbackHasTodo = hasTodo;
  };

  const getHasTodo = (sessionID) =>
    typeof sessionID === "string" && sessionID !== ""
      ? hasTodoBySession.get(sessionID) === true
      : fallbackHasTodo;

  const todoListOf = (args) => {
    if (!args || typeof args !== "object") return null;
    if (Array.isArray(args.todos)) return args.todos;
    if (Array.isArray(args.items)) return args.items;
    return null;
  };

  return {
    "tool.execute.before": async (input, output) => {
      const tool = input && input.tool;
      const args = (output && output.args) || {};
      const sessionID = sessionOf(input);

      if (tool === "todowrite") {
        const list = todoListOf(args);
        if (list) setHasTodo(sessionID, list.length > 0);
        return;
      }

      const verdict = shouldBlockDispatch({ tool, hasTodo: getHasTodo(sessionID) });
      if (verdict.block) throw new Error(MESSAGE);
    },
  };
};
