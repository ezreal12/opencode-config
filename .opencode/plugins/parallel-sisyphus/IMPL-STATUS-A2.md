# IMPL-STATUS-A2 (pure helpers)

Status: DONE. Four dependency-free modules, each importable on its own, plus tests. Delivered in the order messageid, scope, inherit, escalation.

Test run (this folder):

    node --test "test/scope.test.mjs" "test/inherit.test.mjs" "test/escalation.test.mjs" "test/messageid.test.mjs"
    tests 128, pass 128, fail 0

Per file: messageid 10, scope 34, inherit 39, escalation 45. A mutation pass (15 hand-made mutants such as `<` for `<=`, dropped checks, removed `~` rule, root-as-secret guard) found no surviving mutant after the hardening tests were added.

No `Date.now`, no `Math.random`, no timers, no file IO in any of the four modules. Korean and emoji text round-trips (tests). `core.mjs` and other agents' files were not touched.

## Exported signatures (as implemented)

```js
// messageid.mjs
makeMessageID(nowMs: number, rand: () => number) -> string       // "msg_" + 12 hex + 14 base62, throws TypeError on bad input
isMessageID(s) -> boolean                                         // typeof s === "string" && s.startsWith("msg")
isStrictMessageID(s) -> boolean                                   // /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/ (extra)

// scope.mjs   (platform is optional everywhere, default process.platform; pass it only in tests)
normalizeRel(p, projectRoot?, platform?) -> string | null         // "." for the root itself
foldCase(p, platform?) -> string
patternContains(parentPattern, childPattern, projectRoot, platform?) -> boolean
pathInScope(path, patterns, projectRoot, platform?) -> boolean
isSecretPath(absPath, { journalDir, dataDir } = {}, platform?) -> boolean
globMatch(glob, path) -> boolean                                  // extra: same semantics the guard uses
scopesOverlap(a: string[], b: string[], projectRoot?, platform?) -> boolean   // extra: segment-based replacement for core's scopesOverlap

// inherit.mjs
inheritPlan(parentRunPlan | null, childInput, opts) -> { ok: true, plan } | { ok: false, errors: [{ code, task?, detail }] }
  opts = { limits, projectRoot, depthOf, parentTask?, parentTaskId?, treeTaskCount?, budgetCap?, platform? }

// escalation.mjs
createEscalation({ limits, parentOf? }) -> {
  track({ key:{run,seq}, kind, owner, ownerParent, task, t, ancestors?, ownerLabel? }) -> boolean
  resolve(key, how) -> boolean
  pauseClock(subject, t, { reason?, key? }?) -> void
  resumeClock(subject, t, { reason?, key? }?) -> void
  markDowntime(fromT, toT) -> void
  markRaised(key, level, t) -> boolean           // extra, for journal replay of a subtree_unresolved event
  due(now) -> [{ key, level, to, top, summary }]
  open() -> [{ key, kind, owner, task, level }]  // extra
  snapshot() -> plain JSON object { v:1, causes, pauses, downtime }
  restore(snapshotObjectOrJsonString) -> void
}
```

## How A1 should call `inheritPlan`

- `parentRunPlan`: the parent Run's own stored (already materialized) plan, or `null` for a top-level plan. A materialized parent already carries what its ancestors imposed, so the nearest plan is enough.
- `opts.depthOf`: number, or `(parent, child) => number`. It is the depth of the session that submits the plan (root session = 0). Fallback when absent: 0 for top level, 1 under a parent.
- `opts.parentTask` (task object) or `opts.parentTaskId` (looked up in `parentRunPlan.tasks`): the orchestrate Task this plan runs under. Its `write_scope` is what write tasks must stay inside. If it cannot be found, write tasks are refused with `orchestrate_write_scope_missing` (fail closed). A1 must pass one of the two.
- `opts.treeTaskCount`: Tasks already planned in the whole tree before this plan (default 0).
- `opts.budgetCap`: an extra absolute cost cap from an ancestor (for example one set with `ps_control budget`). The effective cap is the minimum of `parentRunPlan.budget.max_cost_usd` and `budgetCap`.
- The returned `plan` is a deep copy with inheritance written in: `constraints.read_only`, `constraints.forbid_commands` (union, every pattern wrapped as `*pattern*`, deduplicated), `budget.max_cost_usd`, `budget.max_tasks_total`, `budget.max_depth`. Top-level plans are returned unchanged (forbid patterns keep the text as written).
- Error codes: `constraint_relaxed`, `budget_above_parent`, `write_scope_outside_parent`, `write_scope_in_read_only`, `depth_exceeded`, `task_limit_exceeded`, `orchestrate_write_scope_missing`, plus `invalid_input` for a malformed plan shape or a non-numeric budget. All errors are collected, not only the first. Messages are fixed Korean sentences. They contain no ancestor or sibling values. `write_scope_outside_parent` repeats only the child's own pattern (clipped to 80 characters). `task_limit_exceeded` says "하위 트리 한도 초과" with no digits. `budget_above_parent` carries no amount.

## Ambiguities resolved conservatively (please check)

1. `isMessageID`: CONTRACT-v2 says `/^msg_/`; the task text and G24 (Q1b/b2) say the server accepts any string starting with `msg`. Implemented the server rule (superset). Use `isStrictMessageID` for our own shape.
2. `forbid_commands` and `constraint_relaxed`: the task text lists "drop forbid_commands" as `constraint_relaxed`, but design 5.24.7 says the union is added automatically with no rejection code, and the child must not know the parent's list, so omission cannot be an error. Design wins: `forbid_commands` is never rejected. `constraint_relaxed` fires for an explicit `read_only: false` under a read-only ancestor, for `budget.max_depth` above the parent's, and for `budget.max_tasks_total` above the parent's.
3. Depth rule: a plan submitted by an owner at depth d puts its Task sessions at d+1; an orchestrate Task at d+1 would put its children at d+2. Cap = `budget.max_depth` (child <= parent; at top level <= `depth_max` 3) else `depth_default` 2. If d+1 exceeds the cap, ONE plan-level `depth_exceeded` is returned (no task id). Otherwise each orchestrate Task with d+2 over the cap gets its own `depth_exceeded`.
4. Containment (`patternContains`): equal after normalization; parent `**`; or parent `dir/**` with a wildcard-free `dir`, and the child's wildcard-free leading segments start with `dir` segment by segment. The bare directory `src/foo` is NOT inside `src/foo/**` (the glob does not match the directory entry); an exact child below the directory (`src/foo/a.js`) is. Parents with wildcards in the directory part contain only themselves. Both sides must normalize or the answer is false.
5. `globMatch` differs from the v1 core in two ways: `**/` may match zero directories (`src/**/a.js` matches `src/a.js`), and every regex special character, including `?`, is escaped (core did not escape `?`, so `a?` meant "optional a"). `?` and `[` stay literal like in core, but `scopesOverlap`/containment treat a segment containing `*?[` as a wildcard segment (shorter fixed prefix, more conservative). A1 should use `scope.globMatch` in the guard so guard and plan inheritance agree.
6. `scopesOverlap` now compares fixed prefixes by path segment (`src/foo` no longer "overlaps" `src/foobar/**`, which core's string prefix test did) and treats an unusable pattern as overlapping everything.
7. `normalizeRel` also refuses, on win32 only: segments ending in `.` or space, segments containing `:`, drive-relative `C:foo`. Any segment equal to `~` is refused as well as a leading `~`. `\\?\C:\...` is stripped to `C:\...`. UNC shares and an absolute path with another drive or outside the root give null. Junctions, symlinks and 8.3 short names are not resolved (documented in the file header).
8. `isSecretPath`: `.`/`..` are resolved before comparing (a `..` that climbs into the data dir is caught). The database rule is `opencode[^/]*\.db` over the whole path, so `opencode.db`, `opencode.db-wal`, `opencode.db-shm` and the fork's `opencode-minimax.db` match, and `scripts/parallel-sisyphus.ps1` does not. An empty or filesystem-root directory is never treated as secret. A relative path can only be caught by the database rule. NUL bytes count as secret; a non-string or empty value is "not secret".
9. `makeMessageID` keeps one module-level counter so ids stay strictly ascending inside one millisecond (the server does the same). It is the only state. The 12-hex time keeps the low 48 bits of `ms*4096+counter`, so it wraps about every 2.18 years like the server's.
10. Escalation details the design leaves open:
    - `ownerParent` is the first recipient. Further stops come from `track({ancestors:[PP, PPP]})` (nearest first) and/or the optional `parentOf(sessionID)` given to `createEscalation`. A cause with no `ownerParent` is not tracked (returns false).
    - `due()` raises at most one level per cause per call, even if much time passed. The clock for the next level starts at the `now` of that `due()` call (matches the journal time of the `subtree_unresolved` event). Use `markRaised(key, level, t)` when replaying that event.
    - `top: true` on a due item means the recipient has no parent (last stop); the caller should also show the toast/wake for the human (5.24.6).
    - Clock subjects, compared by strict string equality with the strings given to `track`: level 1 = `owner` and `task`; level n >= 2 = `chain[n-1]` and `chain[n-2]`. Use values unique across the tree (session ids; "run:task" for tasks).
    - A pause with `key` stops only that cause (the "owner asks its parent with `about`" case: caller does `pauseClock(owner, t, {reason:'ask', key})` and the same arguments on `resumeClock`). `resumeClock` must match subject, reason and key exactly; an unmatched resume does nothing. Pauses and downtime are merged as a union, so overlaps are counted once. A pause that began before the cause was tracked counts only from the cause's own start.
    - `key` for a level >= 2 pause is the ORIGINAL cause key.
    - `resolve(key, how)` marks the cause resolved at every level; `how` is stored as free text. Deciding what counts as a resolution (5.24.6 table) is the caller's job.
    - `snapshot()` contains no `undefined` values and is stable through `JSON.stringify`/`JSON.parse`. `limits` and `parentOf` are not part of the snapshot (they come from the constructor).

## Not done / out of scope

- No wiring into `core.mjs` (A1 imports these files).
- No Windows junction/symlink/8.3 resolution (needs filesystem access; the modules are pure).
- `ps_ask` `about` mapping to `pauseClock` calls is the caller's responsibility (core), as agreed.
