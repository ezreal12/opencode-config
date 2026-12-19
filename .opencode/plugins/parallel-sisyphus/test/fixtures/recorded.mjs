// Rebuilds raw plugin `event` payloads ({ type, properties }) from the CONDENSED lines that the gate recorders
// (docs/evidence/2026-11-07-ps-v2-gates-r4/g19..g24) wrote. The recorders kept the fields the plugin reads
// (p.info.*, p.part.*, p.sessionID, p.status.type, p.error.name); this puts them back under those property paths.
//
// Excerpts copied next to this file:
//   g19-abort-run1.session.jsonl  one session of g19 run1: user turn, tool running, abort (error + idle pair),
//                                 late tool error, late assistant update, second idle pair
//   g24-sse-excerpt.jsonl         first turn of g24: a user message with a caller-chosen id and the assistant reply
//                                 whose parentID points at it
//   g22-session-events.jsonl      session.created/updated events carrying metadata.ps (G22)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function rebuild(row) {
  const sid = row.sid ?? row.id;
  switch (row.type ?? row.kind) {
    case "session.created":
    case "session.updated":
    case "session.deleted":
      return {
        type: row.type ?? row.kind,
        properties: { info: { id: sid, parentID: row.parentID ?? null, title: row.title ?? "t", metadata: row.metadata ?? undefined, permission: row.permission ?? undefined } },
      };
    case "message.updated": {
      const info = { id: row.mid, sessionID: sid, role: row.role, time: { created: row.created ?? row.t } };
      if (row.parentID) info.parentID = row.parentID;
      if (row.completed) info.time.completed = row.completed;
      if (row.error_name) info.error = { name: row.error_name, data: { message: row.error_msg ?? "" } };
      if (row.finish) info.finish = row.finish;
      if (row.role === "assistant") info.agent = "OpenCode-Builder";
      return { type: "message.updated", properties: { info } };
    }
    case "message.part.updated": {
      const part = { id: row.pid, sessionID: sid, messageID: row.mid, type: row.ptype };
      if (typeof row.text === "string") part.text = row.text;
      else if (typeof row.len === "number") part.text = "x".repeat(row.len);
      if (row.ptype === "tool") part.state = { status: row.tstatus, ...(row.terror ? { error: row.terror } : {}) }, (part.tool = row.tool), (part.callID = row.pid);
      return { type: "message.part.updated", properties: { part } };
    }
    case "session.status":
      return { type: "session.status", properties: { sessionID: sid, status: { type: typeof row.status === "string" ? row.status : row.status?.type } } };
    case "session.idle":
      return { type: "session.idle", properties: { sessionID: sid } };
    case "session.error":
      return { type: "session.error", properties: { sessionID: sid, error: { name: row.error_name, data: JSON.parse(row.error_data ?? "{}") } } };
    default:
      return { type: row.type, properties: { sessionID: sid } };
  }
}

export function loadRecorded(name) {
  return fs
    .readFileSync(path.join(HERE, name), "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => rebuild(JSON.parse(l)));
}
