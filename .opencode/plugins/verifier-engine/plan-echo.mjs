// Rejection echo for vs_plan (2026-12-05 rejection-loop fix).
//
// Failure mode: a refused vs_plan used to return only error codes + hints, so the caller
// regenerated the whole plan JSON from memory on every retry and silently dropped nested
// fields (write_scope inside tasks[i]). This module renders a compact summary of what was
// actually submitted, appended to the rejection text, so a retry PATCHES the named field
// instead of rewriting the plan from scratch. Pure functions; no state.

const clip = (s, n) => {
  const chars = [...String(s ?? "")];
  return chars.length <= n ? chars.join("") : `${chars.slice(0, Math.max(0, n - 1)).join("")}…`;
};

const isText = (v) => typeof v === "string" && v.trim().length > 0;

const scopeText = (v) =>
  Array.isArray(v) && v.length ? `write_scope=[${clip(v.join("|"), 80)}]` : "write_scope=(없음)";

/**
 * One line per task: id, profile, agent, done_when presence, prompt length, write_scope.
 * Returns a string, or null when the input carries nothing renderable.
 */
export function planEcho(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const lines = [];
  if (isText(input.objective)) lines.push(`objective: ${clip(input.objective, 60)}`);
  for (const t of Array.isArray(input.tasks) ? input.tasks : []) {
    if (!t || typeof t !== "object" || Array.isArray(t)) {
      lines.push("- (객체가 아닌 task)");
      continue;
    }
    const bits = [
      `profile=${t.profile ?? "task(기본)"}`,
      t.agent !== undefined ? `agent=${clip(t.agent, 40)}` : "agent=(없음)",
      `done_when=${isText(t.done_when) ? "있음" : "(없음)"}`,
      `prompt=${isText(t.prompt) ? `${t.prompt.length}자` : "(없음)"}`,
      scopeText(t.write_scope),
    ];
    lines.push(`- ${clip(t.id ?? "(id 없음)", 24)}: ${bits.join(", ")}`);
  }
  if (input.verify !== undefined) {
    const v = input.verify;
    lines.push(v && typeof v === "object" && !Array.isArray(v)
      ? Object.keys(v).length
        ? `verify: {${Object.keys(v).join(", ")}}`
        : "verify: {}(빈 객체 — 블록째로 생략 권장)"
      : "verify: (객체가 아님)");
  }
  const readOnly = input.constraints && typeof input.constraints === "object" ? input.constraints.read_only : undefined;
  if (readOnly !== undefined) lines.push(`constraints.read_only: ${readOnly}`);
  if (!lines.length) return null;
  return [
    "제출 페이로드 요약 — 새로 작성하지 말고, 거부 [코드]가 가리키는 필드를 이 항목에서 채우세요:",
    ...lines,
  ].join("\n");
}
