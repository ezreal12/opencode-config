# IMPL-STATUS FIX11 (K13, design 5.24.12 items 2-3)

Defect: a pause rejected a child's pending permission, but the core never learned it was gone (no `permission_replied` runtime case), so
`att.permissions` and `awaiting=permission` stayed set. Same stale state when a person answered in the TUI.

Changes (core.mjs):
- `haltSessions`: remembers which requests each attempt held before the reject, and after the sweep (last successful look at the
  server's pending list) journals `attempt.permission_replied { requestId, reply: "reject", source: "pause" }` for each of them that the
  server no longer lists. If the last look failed nothing is cleared here; the server event does it.
- `onRuntime`: new case `permission_replied` -> `onPermissionReplied`. Journals `attempt.permission_replied { source: "server" }` only if the
  core still holds that request id, so a supervisor reply (pause or answerPermission) followed by the server event is journaled once.
- Replay (`applyEvent` `attempt.permission_replied`) unchanged; it already clears permissions and awaiting.
- event-map.mjs already maps `permission.replied` -> `permission_replied`. No change.

Tests: test/fix11.test.mjs (7 tests). Full suite 1458 pass.

Double abort_requested (D3): not a bug. Every attempt with two records has reasons `pause` then `cancel` (task paused, then cancelled; the
gap is the time between the two driver steps). No same-reason duplicate exists in the evidence. cancel after pause needs its own mark
(the cancel abort is a separate supervisor action for abortWatch / error classification), so it is left alone.
