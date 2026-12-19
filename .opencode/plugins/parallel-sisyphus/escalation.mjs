// Parallel-Sisyphus v2 - escalation of unresolved problems, one level at a time (design 5.24.6, 5.24.17).
//
// Pure bookkeeping. No timers, no clock reads: the caller passes every time (`t`, `now`) from the injected
// clock/journal, so a journal replay rebuilds the same state (snapshot()/restore() round-trip through JSON).
//
// Model
//   A cause is an immediate-class event in Run R owned by A, where A is a child of P (A = chain[0], P = chain[1],
//   P's parent = chain[2], ...). If nothing resolves it for `escalate_after` of RUNNING time, due() reports it
//   once for the next parent up. Raising level n (n = 1, 2, ...) sends it to chain[n]; the clock for level n
//   starts when level n-1 was raised (level 1: when the cause was tracked). It keeps climbing only while the
//   recipient itself has a parent; `top: true` marks the last stop (the caller then also toasts the human).
//
// The clock does not run (5.24.6 "시계 정지", 5.24.17 "시계와 재시작"):
//   - while the sender of that level or its child is paused (pauseClock/resumeClock). Level 1: the owner A and
//     the child task; level n >= 2: chain[n-1] and chain[n-2].
//   - while the sender asks its parent about this very cause: the caller calls pauseClock(sender, t,
//     { reason, key }) and resumeClock with the same reason and key. A pause with a key stops only that cause.
//   - while the supervisor was down (markDowntime).
//
// Subjects are compared by strict equality with the `owner`, `ownerParent`, `ancestors` and `task` strings the
// caller put into track(). Use values that are unique across the tree (session ids, or "run:task" for tasks).

const DEFAULT_ESCALATE_AFTER = 120_000;
const MAX_CHAIN = 16;

/** What may climb (5.24.6). done, run_done, reply, progress, message, info and subtree_unresolved may not. */
const ELIGIBLE = new Set([
  "question", "blocked", "conflict", "stalled", "failed", "timeout", "ended_without_report", "errored_final",
  "interrupted", "agent_mismatch", "permission_pending", "scope_violation", "budget_exceeded", "ask_unanswered",
]);

const KIND_KO = {
  question: "질문", blocked: "막힘", conflict: "충돌", stalled: "정체", failed: "실패", timeout: "시간 초과",
  ended_without_report: "보고 없는 종료", errored_final: "오류 종료", interrupted: "중단", agent_mismatch: "agent 불일치",
  permission_pending: "권한 대기", scope_violation: "범위 위반", budget_exceeded: "예산 초과", ask_unanswered: "질문 무응답",
};

const SNAPSHOT_VERSION = 1;

const isTime = (t) => typeof t === "number" && Number.isFinite(t);
const isStr = (s) => typeof s === "string" && s !== "";

function clip(text, max) {
  const chars = Array.from(String(text ?? ""));
  return chars.length <= max ? chars.join("") : `${chars.slice(0, Math.max(0, max - 1)).join("")}…`;
}

function checkKey(key) {
  if (key === null || typeof key !== "object" || !isStr(key.run) || !Number.isInteger(key.seq)) {
    throw new TypeError("escalation: key must be { run: string, seq: integer }");
  }
}

const keyId = (key) => JSON.stringify([key.run, key.seq]);

/** Total length of the union of [from,to] ranges clipped to [lo, hi]. */
function coveredLength(ranges, lo, hi) {
  const clipped = ranges
    .map(([a, b]) => [Math.max(a, lo), Math.min(b, hi)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let curStart = null;
  let curEnd = null;
  for (const [a, b] of clipped) {
    if (curEnd === null || a > curEnd) {
      if (curEnd !== null) total += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else if (b > curEnd) {
      curEnd = b;
    }
  }
  if (curEnd !== null) total += curEnd - curStart;
  return total;
}

/**
 * @param {{ limits?: {escalate_after?: number}, parentOf?: (sessionID: string) => string|null|undefined, labelOf?: (sessionID: string) => string|null|undefined }} [options]
 *   parentOf is optional: it continues the chain above the `ancestors` given to track().
 *   labelOf is optional: it turns a session id into the Task id of that session, for the sentence of level >= 2.
 */
export function createEscalation({ limits = {}, parentOf, labelOf } = {}) {
  const after = isTime(limits.escalate_after) && limits.escalate_after > 0 ? limits.escalate_after : DEFAULT_ESCALATE_AFTER;

  /** @type {Map<string, object>} insertion order = report order */
  let causes = new Map();
  /** @type {{subject:string, key:string|null, reason:string|null, from:number, to:number|null}[]} */
  let pauses = [];
  /** @type {[number, number][]} */
  let downtime = [];

  function chainOf(c) {
    const chain = [c.owner, c.ownerParent, ...c.ancestors];
    if (typeof parentOf === "function") {
      while (chain.length < MAX_CHAIN) {
        const next = parentOf(chain[chain.length - 1]);
        if (!isStr(next) || chain.includes(next)) break;
        chain.push(next);
      }
    }
    return chain;
  }

  /** Subjects whose pause stops the clock of level n. */
  function subjectsOf(c, chain, n) {
    return n === 1 ? [c.owner, c.task] : [chain[n - 1], chain[n - 2]];
  }

  /** Running time in [from, to]: wall time minus pauses (that apply) and downtime, each counted once. */
  function runningTime(c, subjects, from, to) {
    if (to <= from) return 0;
    const id = keyId(c.key);
    const ranges = downtime.slice();
    for (const p of pauses) {
      if (p.key !== null && p.key !== id) continue;
      if (!subjects.includes(p.subject)) continue;
      ranges.push([p.from, p.to ?? Infinity]);
    }
    return to - from - coveredLength(ranges, from, to);
  }

  function track(input) {
    checkKey(input?.key);
    if (!isTime(input.t)) throw new TypeError("escalation: t must be a finite number");
    if (!ELIGIBLE.has(input.kind)) return false;
    if (!isStr(input.owner) || !isStr(input.ownerParent)) return false;
    const id = keyId(input.key);
    if (causes.has(id)) return false;
    causes.set(id, {
      key: { run: input.key.run, seq: input.key.seq },
      kind: input.kind,
      owner: input.owner,
      ownerParent: input.ownerParent,
      ancestors: Array.isArray(input.ancestors) ? input.ancestors.filter(isStr) : [],
      task: isStr(input.task) ? input.task : null,
      label: isStr(input.ownerLabel) ? input.ownerLabel : null,
      t: input.t,
      raised: 0,
      raisedAt: input.t,
      resolved: false,
      how: null,
    });
    return true;
  }

  function resolve(key, how) {
    checkKey(key);
    const c = causes.get(keyId(key));
    if (!c || c.resolved) return false;
    c.resolved = true;
    c.how = how === undefined || how === null ? null : String(how);
    return true;
  }

  function holder(subject, opts) {
    if (!isStr(subject)) throw new TypeError("escalation: subject must be a non-empty string");
    if (opts?.key !== undefined && opts?.key !== null) checkKey(opts.key);
    return {
      subject,
      key: opts?.key ? keyId(opts.key) : null,
      reason: isStr(opts?.reason) ? opts.reason : null,
    };
  }

  function pauseClock(subject, t, opts = {}) {
    if (!isTime(t)) throw new TypeError("escalation: t must be a finite number");
    const h = holder(subject, opts);
    if (pauses.some((p) => p.to === null && p.subject === h.subject && p.key === h.key && p.reason === h.reason)) return;
    pauses.push({ ...h, from: t, to: null });
  }

  function resumeClock(subject, t, opts = {}) {
    if (!isTime(t)) throw new TypeError("escalation: t must be a finite number");
    const h = holder(subject, opts);
    for (const p of pauses) {
      if (p.to === null && p.subject === h.subject && p.key === h.key && p.reason === h.reason) p.to = Math.max(t, p.from);
    }
  }

  function markDowntime(fromT, toT) {
    if (!isTime(fromT) || !isTime(toT)) throw new TypeError("escalation: downtime bounds must be finite numbers");
    if (toT > fromT) downtime.push([fromT, toT]);
  }

  function markRaised(key, level, t) {
    checkKey(key);
    if (!Number.isInteger(level) || level < 1 || !isTime(t)) throw new TypeError("escalation: markRaised needs level >= 1 and a time");
    const c = causes.get(keyId(key));
    if (!c) return false;
    if (level > c.raised) {
      c.raised = level;
      c.raisedAt = t;
    }
    return true;
  }

  /** Task id of the session that conducts a level >= 2 hop (never a session id when it can be resolved). */
  function taskLabel(sid) {
    if (typeof labelOf !== "function") return null;
    const label = labelOf(sid);
    return isStr(label) ? label : null;
  }

  function summaryOf(c, chain, n, now) {
    const sender = n === 1 ? (c.label ?? c.owner) : taskLabel(chain[n - 1]) ?? chain[n - 1];
    const minutes = Math.floor(runningTime(c, subjectsOf(c, chain, 1), c.t, now) / 60_000);
    const parts = [`${clip(sender, 24)}의 하위에서 미해결 1건:`];
    if (c.task) parts.push(clip(c.task, 24));
    parts.push(KIND_KO[c.kind] ?? c.kind, `${minutes}분째`);
    return clip(parts.join(" "), 120);
  }

  function due(now) {
    if (!isTime(now)) throw new TypeError("escalation: now must be a finite number");
    const out = [];
    for (const c of causes.values()) {
      if (c.resolved) continue;
      const chain = chainOf(c);
      const n = c.raised + 1;
      const to = chain[n];
      if (!isStr(to)) continue;
      if (runningTime(c, subjectsOf(c, chain, n), c.raisedAt, now) < after) continue;
      out.push({ key: { ...c.key }, level: n, to, top: !isStr(chain[n + 1]), summary: summaryOf(c, chain, n, now) });
      c.raised = n;
      c.raisedAt = now;
    }
    return out;
  }

  function open() {
    return [...causes.values()].filter((c) => !c.resolved).map((c) => ({
      key: { ...c.key }, kind: c.kind, owner: c.owner, task: c.task, level: c.raised,
    }));
  }

  function snapshot() {
    return {
      v: SNAPSHOT_VERSION,
      causes: [...causes.values()].map((c) => ({ ...c, key: { ...c.key }, ancestors: [...c.ancestors] })),
      pauses: pauses.map((p) => ({ ...p })),
      downtime: downtime.map(([a, b]) => [a, b]),
    };
  }

  function restore(input) {
    const s = typeof input === "string" ? JSON.parse(input) : input;
    if (s === null || typeof s !== "object" || s.v !== SNAPSHOT_VERSION || !Array.isArray(s.causes) || !Array.isArray(s.pauses) || !Array.isArray(s.downtime)) {
      throw new TypeError("escalation: not a snapshot");
    }
    const nextCauses = new Map();
    for (const c of s.causes) {
      checkKey(c?.key);
      nextCauses.set(keyId(c.key), { ...c, key: { run: c.key.run, seq: c.key.seq }, ancestors: [...(c.ancestors ?? [])] });
    }
    causes = nextCauses;
    pauses = s.pauses.map((p) => ({ ...p }));
    downtime = s.downtime.map(([a, b]) => [a, b]);
  }

  return { track, resolve, pauseClock, resumeClock, markDowntime, markRaised, due, open, snapshot, restore };
}
