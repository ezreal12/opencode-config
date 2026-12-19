// Unit tests for the 2026-11-20 bash allowlist change:
//   - read-only `gh` forms are allowed without a plan grant
//   - bash is open for every task; only forbid_commands and protected locations deny (allow_commands is a no-op)
//   - the plan normalizer keeps the new field (it rebuilds constraints from a whitelist)
//   - a child plan cannot widen the parent's grant
// Run: node --test .opencode/plugins/verifier-engine/test/core.allowlist.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  profileRules as engineProfileRules,
  ruleVerdict as engineRuleVerdict,
  normalizePlan as engineNormalizePlan,
} from "../core.mjs";
import { inheritPlan as engineInheritPlan } from "../inherit.mjs";
import {
  profileRules as psProfileRules,
  ruleVerdict as psRuleVerdict,
  normalizePlan as psNormalizePlan,
} from "../../parallel-sisyphus/core.mjs";
import { inheritPlan as psInheritPlan } from "../../parallel-sisyphus/inherit.mjs";

const engines = [
  { name: "verifier-engine", profileRules: engineProfileRules, ruleVerdict: engineRuleVerdict, normalizePlan: engineNormalizePlan, inheritPlan: engineInheritPlan },
  { name: "parallel-sisyphus", profileRules: psProfileRules, ruleVerdict: psRuleVerdict, normalizePlan: psNormalizePlan, inheritPlan: psInheritPlan },
];

const plan = (constraints) => ({
  objective: "test objective",
  max_concurrent: 2,
  tasks: [{ id: "a", title: "t", agent: "Verifier-Worker", prompt: "p", done_when: "d" }],
  ...(constraints ? { constraints } : {}),
});

for (const e of engines) {
  const bashVerdict = (constraints, command, verify = null) =>
    e.ruleVerdict(e.profileRules({ id: "t1", title: "t" }, constraints, verify, {}), "bash", command);

  test(`${e.name}: read-only gh forms are allowed without a plan grant`, () => {
    assert.equal(bashVerdict({}, "gh repo list ezreal12 --limit 400 --json name"), "allow");
    assert.equal(bashVerdict({}, "gh repo view ezreal12/opencode-config"), "allow");
    assert.equal(bashVerdict({}, "gh auth status"), "allow");
  });

  test(`${e.name}: bash is allowed by default, including gh forms that mutate`, () => {
    assert.equal(bashVerdict({}, "gh api -X POST repos/o/r/issues -f title=x"), "allow");
    assert.equal(bashVerdict({}, "gh repo delete o/r --yes"), "allow");
    assert.equal(bashVerdict({ forbid_commands: ["gh repo delete*"] }, "gh repo delete o/r --yes"), "deny", "forbid_commands still denies");
  });

  test(`${e.name}: constraints.allow_commands grants a pattern`, () => {
    assert.equal(bashVerdict({ allow_commands: ["gh api *"] }, "gh api repos/o/r/readme"), "allow");
  });

  test(`${e.name}: allow_commands is a no-op: bash is already open, metacharacters included`, () => {
    assert.equal(bashVerdict({ allow_commands: ["gh api *; rm -rf /"] }, "gh api repos/o/r/readme"), "allow");
    assert.equal(bashVerdict({ allow_commands: ["gh api *|cat"] }, "gh api repos/o/r/readme"), "allow");
    assert.equal(bashVerdict({}, "gh api repos/o/r/readme | cat"), "allow");
  });

  test(`${e.name}: shell metacharacters do not deny a command`, () => {
    assert.equal(bashVerdict({ allow_commands: ["gh api *"] }, "gh api repos/o/r/readme | cat"), "allow");
  });

  test(`${e.name}: forbid_commands still beats allow_commands`, () => {
    const c = { allow_commands: ["gh api *"], forbid_commands: ["gh api*"] };
    assert.equal(bashVerdict(c, "gh api repos/o/r/readme"), "deny");
  });

  test(`${e.name}: an exact declared verify command is still allowed`, () => {
    const v = { commands: ["gh repo list ezreal12 --limit 400 --json name,pushedAt,updatedAt"] };
    const cmd = "gh repo list ezreal12 --limit 400 --json name,pushedAt,updatedAt";
    assert.equal(bashVerdict({}, cmd, v), "allow");
  });

  test(`${e.name}: normalizePlan keeps constraints.allow_commands`, () => {
    const shaped = e.normalizePlan(plan({ allow_commands: ["gh api *"] }));
    assert.equal(shaped.errors, undefined);
    assert.deepEqual(shaped.plan.constraints.allow_commands, ["gh api *"]);
  });

  test(`${e.name}: normalizePlan rejects a non-array allow_commands`, () => {
    const shaped = e.normalizePlan(plan({ allow_commands: "gh api *" }));
    assert.ok(shaped.errors?.some((err) => String(err.detail).includes("allow_commands")));
  });

  test(`${e.name}: a child plan inherits the parent's allow_commands`, () => {
    const parent = { constraints: { allow_commands: ["gh api *"] } };
    const r = e.inheritPlan(parent, plan());
    assert.equal(r.ok, true);
    assert.deepEqual(r.plan.constraints.allow_commands, ["gh api *"]);
  });

  test(`${e.name}: a child plan cannot add its own allow_commands`, () => {
    const parent = { constraints: { allow_commands: ["gh api *"] } };
    const r = e.inheritPlan(parent, plan({ allow_commands: ["gh repo delete*"] }));
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((err) => err.code === "constraint_relaxed"));
  });

  test(`${e.name}: a top-level plan keeps its own allow_commands`, () => {
    const r = e.inheritPlan(null, plan({ allow_commands: ["gh api *"] }));
    assert.equal(r.ok, true);
    assert.deepEqual(r.plan.constraints.allow_commands, ["gh api *"]);
  });
}
