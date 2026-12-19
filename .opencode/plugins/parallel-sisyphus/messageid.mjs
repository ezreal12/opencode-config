// Parallel-Sisyphus v2 - message ID helpers (design 5.24.13, evidence G24).
//
// The OpenCode server accepts any `messageID` that STARTS WITH "msg" (G24 Q1b/b2). It orders messages
// by `time_created` and only then by id, so the id format is not load-bearing for ordering; we still
// produce the exact server shape so our ids look like the server's own and sort by time:
//
//   "msg_" + 12 hex digits + 14 base62 chars
//   12 hex = low 48 bits of (timeMs * 4096 + counter)   (same arithmetic as the server's id.ts)
//   14 base62 = from the injected rand() (never Math.random)
//
// The time field keeps only the low 48 bits (like the server), so it wraps about every 2.18 years; ordering
// is decided by the server on time_created, not by id text.
//
// Pure apart from one tiny module-level counter that keeps ids strictly ascending inside one millisecond
// (the server keeps the same counter). Nothing here reads a clock.

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MASK_48 = (1n << 48n) - 1n;
const RANDOM_LENGTH = 14;

let lastMs = -1;
let counter = 0;

/**
 * @param {number} nowMs  epoch milliseconds from the injected clock (non-negative finite number)
 * @param {() => number} rand  injected random source returning a number in [0, 1]
 * @returns {string} strict-shape message id
 */
export function makeMessageID(nowMs, rand) {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || nowMs < 0) throw new TypeError("makeMessageID: nowMs must be a non-negative finite number");
  if (typeof rand !== "function") throw new TypeError("makeMessageID: rand must be a function");
  const ms = Math.floor(nowMs);

  if (ms !== lastMs) {
    lastMs = ms;
    counter = 0;
  }
  counter += 1;

  const time = (BigInt(ms) * 0x1000n + BigInt(counter)) & MASK_48;
  let tail = "";
  for (let i = 0; i < RANDOM_LENGTH; i += 1) {
    const r = rand();
    if (typeof r !== "number" || !Number.isFinite(r) || r < 0 || r > 1) throw new TypeError("makeMessageID: rand() must return a number in [0, 1]");
    tail += BASE62[Math.min(61, Math.floor(r * 62))];
  }
  return `msg_${time.toString(16).padStart(12, "0")}${tail}`;
}

/** Everything the server accepts: a string that starts with "msg" (G24: the server checks nothing else). */
export function isMessageID(s) {
  return typeof s === "string" && s.startsWith("msg");
}

/** True only for ids shaped exactly like `makeMessageID` output (and the server's own ids). */
export function isStrictMessageID(s) {
  return typeof s === "string" && /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(s);
}

