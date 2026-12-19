// Parallel-Sisyphus v2 - inheritance of upper constraints into a child plan (design 5.24.7, 5.24.16, 5.4).
//
// Pure function over plain objects. A child plan can only be as free as its nearest ancestor allows. The
// inherited values are WRITTEN INTO the returned plan ("materialized"), so the journal records them and a
// replay needs no ancestor lookup. A plan that tries to loosen something is rejected, never silently fixed.
//
// What is inherited (parentRunPlan is the parent Run's own materialized plan, so it already carries what
// its ancestors imposed):
//   constraints.read_only        any ancestor true -> child true; an explicit false is `constraint_relaxed`
//   constraints.forbid_commands  union, no removal. Every plan (top level too, F1-5) gets every pattern wrapped as `*pattern*` (5.24.7:
//                                chained commands such as `cd x && git push` must still match). Not an error
//                                to omit them - the child is not allowed to know the parent's list.
//   budget.max_cost_usd          absolute cap; child <= nearest ancestor cap else `budget_above_parent`
//   budget.max_depth             display metadata only: it is neither inherited nor enforced (2026-11 roleless design)
//   budget.max_tasks_total       child <= parent, else `constraint_relaxed`
//   tree task total              limits.tree_task_max over the whole tree (caller passes the current count)
//   orchestrate write_scope      write tasks need the parent orchestrate task's write_scope (5.24.7)
//
// Error text rule (5.24.16): a message may name the child's own input, never an ancestor's or sibling's value.

import { patternContains } from "./scope.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
const isCost = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isCount = (v) => Number.isInteger(v) && v >= 0;
const nonEmptyStrings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === "string" && s.trim() !== "") : []);

const MSG = {
  relaxed: "상속된 제약은 완화할 수 없다",
  budget: "예산이 상위 한도를 넘는다",
  tasks: "하위 트리 한도 초과",
  noScope: "상위 지휘 Task에 write_scope가 없어(the orchestrate task has no write_scope) 하위에 write Task를 둘 수 없다",
  outside: "쓰기 범위가 상위 지휘 Task의 범위 밖이다",
  readOnly: "읽기 전용 계획에서는 지휘 Task에 쓰기 범위를 둘 수 없다",
};

const clip = (s, max) => (Array.from(s).length <= max ? s : `${Array.from(s).slice(0, max - 1).join("")}…`);

function error(code, detail, task) {
  return task === undefined ? { code, detail } : { code, task, detail };
}

/** `git push*` -> `*git push*`. Idempotent. */
function wrapPattern(pattern) {
  let p = pattern.trim();
  if (p === "") return null;
  if (!p.startsWith("*")) p = `*${p}`;
  if (!p.endsWith("*")) p = `${p}*`;
  return p;
}

/** Wraps and de-duplicates a list of forbid_commands patterns (empty and blank entries are dropped). */
export function wrapForbidCommands(list) {
  return [...new Set(nonEmptyStrings(list).map(wrapPattern).filter((p) => p !== null))];
}

function shapeErrors(child) {
  if (!isObj(child)) return "plan must be an object";
  if (!Array.isArray(child.tasks) || !child.tasks.every(isObj)) return "tasks must be an array of objects";
  if (child.constraints !== undefined && !isObj(child.constraints)) return "constraints must be an object";
  if (child.budget !== undefined && !isObj(child.budget)) return "budget must be an object";
  if (child.constraints?.forbid_commands !== undefined && !isStringArray(child.constraints.forbid_commands)) return "forbid_commands must be strings";
  if (child.constraints?.allow_commands !== undefined && !isStringArray(child.constraints.allow_commands)) return "allow_commands must be strings";
  if (child.tasks.some((t) => t.write_scope !== undefined && !isStringArray(t.write_scope))) return "write_scope must be strings";
  return null;
}


/**
 * @param {object|null} parentRunPlan  the parent Run's materialized plan, or null for a top-level plan
 * @param {object} childInput           the plan the caller wants to submit (never mutated)
 * @param {object} opts
 * @param {number|((parent,child)=>number)} [opts.depthOf]  ignored (kept for callers; depth is display metadata)
 * @param {object} [opts.limits]        { tree_task_max 30 }
 * @param {string} [opts.projectRoot]
 * @param {string} [opts.platform]      only for tests
 * @param {object} [opts.parentTask]    the orchestrate task (of the parent Run) that this plan runs under
 * @param {string} [opts.parentTaskId]  same, looked up in parentRunPlan.tasks
 * @param {number} [opts.treeTaskCount] Tasks already in the whole tree before this plan
 * @param {number} [opts.budgetCap]     extra absolute cost cap of an ancestor (set with ps_control budget)
 * @returns {{ok:true, plan:object} | {ok:false, errors:{code:string, task?:string, detail:string}[]}}
 */
export function inheritPlan(parentRunPlan, childInput, opts = {}) {
  const shape = shapeErrors(childInput);
  if (shape !== null) return { ok: false, errors: [error("invalid_input", shape)] };

  const parent = isObj(parentRunPlan) ? parentRunPlan : null;
  const limits = { tree_task_max: 30, ...(opts.limits ?? {}) };
  const platform = opts.platform;
  const projectRoot = opts.projectRoot;
  const plan = structuredClone(childInput);
  const errors = [];

  // ---- read_only and forbid_commands -------------------------------------------------------------------------
  const inheritedReadOnly = parent?.constraints?.read_only === true;
  if (inheritedReadOnly && childInput.constraints?.read_only === false) errors.push(error("constraint_relaxed", `${MSG.relaxed} (read_only)`));
  const readOnly = inheritedReadOnly || childInput.constraints?.read_only === true;

  // 5.24.7 / 5.24.16: every pattern is written as `*pattern*`, at the top level too, so a chained command such as
  // `cd x && git push` or `export A=1; git push` still matches. Without this a top-level pattern like `git push*` only
  // matched commands that START with git push.
  {
    const merged = [...nonEmptyStrings(parent?.constraints?.forbid_commands), ...nonEmptyStrings(childInput.constraints?.forbid_commands)];
    const forbid = [...new Set(merged.map(wrapPattern).filter((p) => p !== null))];
    if (parent ? readOnly || forbid.length > 0 : forbid.length > 0) {
      plan.constraints = { ...(plan.constraints ?? {}) };
      if (parent && readOnly) plan.constraints.read_only = true;
      if (forbid.length > 0) plan.constraints.forbid_commands = forbid;
    }
  }

  // ---- constraints.allow_commands (2026-11-20) ------------------------------------------------------------------
  // A child may keep the parent's grants, never add one: a plan that could grant itself a command would let a
  // worker run exactly what its parent withheld. A child that tries is rejected (`constraint_relaxed`), never
  // silently trimmed (same doctrine as read_only and forbid_commands). Top-level plans keep their own list.
  {
    const parentAllow = nonEmptyStrings(parent?.constraints?.allow_commands);
    const ownAllow = nonEmptyStrings(childInput.constraints?.allow_commands);
    const extra = ownAllow.filter((p) => !parentAllow.includes(p));
    if (parent && extra.length > 0) errors.push(error("constraint_relaxed", `${MSG.relaxed} (allow_commands)`));
    const merged = parent ? parentAllow : ownAllow;
    plan.constraints = { ...(plan.constraints ?? {}) };
    if (merged.length > 0) plan.constraints.allow_commands = merged;
    else delete plan.constraints.allow_commands;
    if (Object.keys(plan.constraints).length === 0) delete plan.constraints;
  }

  // ---- constraints.rules (F3-4) -----------------------------------------------------------------------------------
  // The free-text rules of the whole ancestor chain go first, word for word. The child plan may ADD rules; a rule it rewrites
  // is added next to the inherited one and never replaces it (round 3: a child plan rewrote rule 2 and every grandchild got it).
  {
    const inherited = (parent?.constraints?.rules ?? []).filter((r) => typeof r === "string");
    if (inherited.length > 0) {
      const own = nonEmptyStrings(childInput.constraints?.rules).filter((r) => !inherited.includes(r));
      plan.constraints = { ...(plan.constraints ?? {}), rules: [...inherited, ...own] };
    }
  }

  // ---- budget ---------------------------------------------------------------------------------------------------
  const budget = { ...(childInput.budget ?? {}) };
  const caps = [parent?.budget?.max_cost_usd, opts.budgetCap].filter(isCost);
  const costCap = caps.length > 0 ? Math.min(...caps) : undefined;
  let cost = budget.max_cost_usd;
  if (cost !== undefined && !isCost(cost)) {
    errors.push(error("invalid_input", "budget.max_cost_usd must be a non-negative number"));
    cost = undefined;
  } else if (cost !== undefined && costCap !== undefined && cost > costCap) {
    errors.push(error("budget_above_parent", MSG.budget));
    cost = costCap;
  }
  if (cost === undefined) cost = costCap;

  let maxTasks = budget.max_tasks_total;
  const parentMaxTasks = parent?.budget?.max_tasks_total;
  if (maxTasks !== undefined && !isCount(maxTasks)) {
    errors.push(error("invalid_input", "budget.max_tasks_total must be a non-negative integer"));
    maxTasks = undefined;
  } else if (maxTasks !== undefined && isCount(parentMaxTasks) && maxTasks > parentMaxTasks) {
    errors.push(error("constraint_relaxed", `${MSG.relaxed} (max_tasks_total)`));
    maxTasks = parentMaxTasks;
  }
  if (maxTasks === undefined && isCount(parentMaxTasks)) maxTasks = parentMaxTasks;

  if (parent) {
    if (cost !== undefined) budget.max_cost_usd = cost;
    if (maxTasks !== undefined) budget.max_tasks_total = maxTasks;
    if (Object.keys(budget).length > 0) plan.budget = budget;
  }
  // ---- tree task total --------------------------------------------------------------------------------------------
  const treeCount = isCount(opts.treeTaskCount) ? opts.treeTaskCount : 0;
  const treeMax = Math.min(limits.tree_task_max, isCount(maxTasks) ? maxTasks : Infinity);
  if (treeCount + childInput.tasks.length > treeMax) errors.push(error("task_limit_exceeded", MSG.tasks));

  // ---- orchestrate write_scope -------------------------------------------------------------------------------------
  const parentTask = opts.parentTask ?? (parent && opts.parentTaskId !== undefined && Array.isArray(parent.tasks)
    ? parent.tasks.find((t) => isObj(t) && t.id === opts.parentTaskId)
    : undefined);
  const allowed = nonEmptyStrings(parentTask?.write_scope);

  for (const task of childInput.tasks) {
    const id = typeof task.id === "string" ? task.id : undefined;
    const scope = nonEmptyStrings(task.write_scope);
    if (task.profile === "orchestrate" && readOnly && scope.length > 0) {
      errors.push(error("write_scope_in_read_only", MSG.readOnly, id));
    }
    if (!parent) continue;

    const reachesWrite = scope.length > 0;
    if (!reachesWrite) continue;
    // A parent without a declared write_scope imposes no file boundary: under the roleless design every
    // task may write. Only a parent that declared a scope constrains its child.
    if (allowed.length === 0) continue;
    for (const pattern of scope) {
      if (!allowed.some((p) => patternContains(p, pattern, projectRoot, platform))) {
        errors.push(error("write_scope_outside_parent", `${MSG.outside}: ${clip(pattern, 80)}`, id));
      }
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, plan };
}
