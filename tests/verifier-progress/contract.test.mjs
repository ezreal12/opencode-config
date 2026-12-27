// Contract test for the verifier-progress / verifier-team-loop source files.
// Exit 0 when all 14 assertions pass; exit 1 with a clear message otherwise.
//
// Run: node tests/verifier-progress/contract.test.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");

const PATHS = {
  vs: resolve(REPO_ROOT, ".opencode/agents/Verifier-Sisyphus.md"),
  lead: resolve(REPO_ROOT, ".opencode/agents/Verifier-Team-Lead.md"),
  progress: resolve(REPO_ROOT, ".opencode/skills/verifier-progress/SKILL.md"),
  teamLoop: resolve(REPO_ROOT, ".opencode/skills/verifier-team-loop/SKILL.md"),
};

function load(p, label) {
  try {
    return readFileSync(p, "utf8");
  } catch (err) {
    console.error(`FATAL: cannot read ${label} at ${p}\n  ${err.message}`);
    process.exit(1);
  }
}

const vs = load(PATHS.vs, "Verifier-Sisyphus.md");
const lead = load(PATHS.lead, "Verifier-Team-Lead.md");
const progress = load(PATHS.progress, "verifier-progress/SKILL.md");
const teamLoop = load(PATHS.teamLoop, "verifier-team-loop/SKILL.md");

// Return the block of text from a "## <heading>" to the next top-level "## " heading.
function section(text, heading) {
  const start = text.indexOf(heading);
  if (start === -1) return "";
  const rest = text.slice(start + heading.length);
  const nextIdx = rest.search(/\n##\s/);
  return nextIdx === -1 ? rest : rest.slice(0, nextIdx);
}

function hasFrontmatterKey(text, key, value) {
  const re = new RegExp(`^\\s*${key}:\\s*${value}\\s*$`, "m");
  return re.test(text);
}

const checks = [
  {
    n: 1,
    name: "V-S has `skill: true`",
    fn: () => hasFrontmatterKey(vs, "skill", "true"),
    detail: "Expected `skill: true` in Verifier-Sisyphus.md frontmatter.",
  },
  {
    n: 2,
    name: "V-S has `todowrite: true`",
    fn: () => hasFrontmatterKey(vs, "todowrite", "true"),
    detail: "Expected `todowrite: true` in Verifier-Sisyphus.md tools block.",
  },
  {
    n: 3,
    name: "V-S has `todowrite: allow`",
    fn: () => hasFrontmatterKey(vs, "todowrite", "allow"),
    detail: "Expected `todowrite: allow` in Verifier-Sisyphus.md permission block.",
  },
  {
    n: 4,
    name: "V-S first action loads `verifier-progress`",
    fn: () => {
      const block = section(vs, "## Mandatory first action");
      return block.includes("verifier-progress") && /\bskill\b/.test(block);
    },
    detail:
      "Expected the `## Mandatory first action` section to call `skill` and name `verifier-progress`.",
  },
  {
    n: 5,
    name: "V-S has the `4a` create-before-`vs_start` step",
    fn: () => {
      const line = vs
        .split(/\r?\n/)
        .find((l) => /^\s*4a\./.test(l));
      if (!line) return false;
      return line.includes("todowrite") && line.includes("vs_start");
    },
    detail:
      "Expected a `4a.` procedure step that creates the todowrite list and blocks vs_start.",
  },
  {
    n: 6,
    name: "V-S has the handoff rule",
    fn: () =>
      /takeover/i.test(vs) &&
      /another agent/i.test(vs) &&
      /remaining work/i.test(vs),
    detail:
      "Expected a handoff rule mentioning a takeover list for remaining work from another agent.",
  },
  {
    n: 7,
    name: "V-S has no `display mirror`",
    fn: () => !/display mirror/i.test(vs),
    detail: "Expected Verifier-Sisyphus.md to contain the phrase `display mirror` (it must not).",
  },
  {
    n: 8,
    name: "Lead loads `verifier-progress` before `verifier-team-loop`",
    fn: () => {
      const iProgress = lead.indexOf('name: "verifier-progress"');
      const iLoop = lead.indexOf('name: "verifier-team-loop"');
      return iProgress !== -1 && iLoop !== -1 && iProgress < iLoop;
    },
    detail:
      'Expected a `skill` call with name: "verifier-progress" to appear before name: "verifier-team-loop".',
  },
  {
    n: 9,
    name: "Lead references the verifier-progress contract",
    fn: () => /verifier-progress contract/i.test(lead),
    detail: "Expected Verifier-Team-Lead.md to reference the `verifier-progress contract`.",
  },
  {
    n: 10,
    name: 'Lead has `No dispatch without a list.`',
    fn: () => lead.includes("No dispatch without a list."),
    detail: 'Expected the exact sentence `No dispatch without a list.` in the lead file.',
  },
  {
    n: 11,
    name: "verifier-progress skill has the 7 clauses",
    fn: () => {
      const clauses = [
        "## 1. Create before dispatch.",
        "## 2. Update before every dispatch.",
        "## 3. Update after every event.",
        "## 4. Keep the progress record separate from verdicts.",
        "## 5. Reconcile before the final report.",
        "## 6. Handoff.",
        "## 7. Fail closed.",
      ];
      const missing = clauses.filter((c) => !progress.includes(c));
      if (missing.length > 0) {
        throw new Error("missing clause headings: " + JSON.stringify(missing));
      }
      return true;
    },
    detail: "Expected all 7 numbered clause headings in verifier-progress/SKILL.md.",
  },
  {
    n: 12,
    name: "verifier-team-loop drops old heading and references verifier-progress",
    fn: () => {
      const noOld = !teamLoop.includes("## Progress record (internal todo list only)");
      const refs = /verifier-progress/.test(teamLoop);
      return noOld && refs;
    },
    detail:
      "Expected verifier-team-loop/SKILL.md to omit `## Progress record (internal todo list only)` and reference `verifier-progress`.",
  },
  {
    n: 13,
    name: "V-S delegates permission-blocked work via vs_plan to Verifier-Worker",
    fn: () => {
      const block = section(vs, "## 1a.");
      return (
        /Verifier-Worker/.test(block) &&
        /vs_plan/.test(block) &&
        /건너뛰지 않는다/.test(block) &&
        /다른 에이전트/.test(block)
      );
    },
    detail:
      "Expected the `## 1a.` section to say work blocked by the lead's own permission is delegated to a Verifier-Worker task via vs_plan, not skipped or handed to another agent.",
  },
  {
    n: 14,
    name: "V-S section 1a separates child permissions and delegates skills",
    fn: () => {
      const block = section(vs, "## 1a.");
      const perm =
        /물려받지 않는다/.test(block) && /profileRules/.test(block);
      const skill = /스킬/.test(block) && /vs_plan/.test(block);
      return perm && skill;
    },
    detail:
      "Expected the `## 1a.` section to state child sessions do not inherit permissions (profileRules) and that skill steps are delegated via vs_plan.",
  },
];

let failures = 0;
for (const check of checks) {
  let ok = false;
  let err = null;
  try {
    ok = check.fn() === true;
  } catch (e) {
    err = e;
  }
  if (ok) {
    console.log(`PASS  #${check.n}  ${check.name}`);
  } else {
    failures++;
    console.error(`FAIL  #${check.n}  ${check.name}`);
    console.error(`      ${check.detail}`);
    if (err) console.error(`      error: ${err.message}`);
  }
}

const total = checks.length;
if (failures > 0) {
  console.error(`\n${total - failures}/${total} passed — ${failures} failing assertion(s).`);
  process.exit(1);
}

console.log(`\n${total}/${total} PASS`);
process.exit(0);
