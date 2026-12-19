// W3 guard: a wait result that claims reason=event but carries no event must never reach the model.
// Pure function with no tool/handler dependency, so it can be unit-tested without @opencode-ai/plugin.
export function blockEmptyEventResult(res) {
  if (!res) return { blocked: false };
  const claimsEvent = res.reason === undefined || res.reason === "event";
  const empty = !Array.isArray(res.events) || res.events.length === 0;
  return claimsEvent && empty ? { blocked: true, error: "empty_event_blocked" } : { blocked: false };
}
