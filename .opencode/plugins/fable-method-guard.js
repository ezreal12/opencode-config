/**
 * fable-method-guard — enforce "load the fable-method skill before doing work".
 *
 * WHY A PLUGIN: AGENTS.md section 0 states the rule, but a markdown rule is
 * advisory. OpenCode awaits `tool.execute.before` before running a tool, so a
 * thrown Error becomes the tool result the model sees and the tool never runs.
 *
 * ENFORCEMENT
 *   - Top-level sessions are gated on mutating tools until the skill is loaded.
 *   - Every `task` delegation must name the skill in `load_skills`, whatever the
 *     session. The task tool then injects the whole SKILL.md body into the child's
 *     system prompt, so a subagent starts with the method and needs no extra turn.
 *   - Child sessions stay exempt from the per-session load check, because they
 *     receive the skill through that injection instead of loading it themselves.
 *   - The skill is considered loaded only after a successful `skill` call whose
 *     output names fable-method. Failed calls (unknown name, denied permission)
 *     never reach `tool.execute.after`, so they cannot satisfy the gate.
 *   - `experimental.session.compacting` clears the flag, because compaction may
 *     drop the skill body from the context.
 *   - The plugin only activates when a fable-method SKILL.md is resolvable, so a
 *     project without the skill is never blocked.
 *
 * ESCAPE HATCHES
 *   FABLE_GUARD=off            disable the guard for this process
 *   FABLE_GUARD_MAX_BLOCKS=N   blocks allowed per session before fail-open (0 = never; default 8)
 *   FABLE_GUARD_DEBUG=1        append diagnostics to <tmp>/fable-method-guard.log
 *
 * Installed by scripts/sync-global-config.ps1 into ~/.config/opencode/plugins/
 * so it applies to every project on this PC. The copy under
 * .opencode/plugins/ is the source of truth and is deduped per process.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SKILL = "fable-method";
const SERVICE = "fable-method-guard";
const SINGLETON = Symbol.for("fable-method-guard.v1");
const DEBUG_LOG = path.join(os.tmpdir(), "fable-method-guard.log");

// Tools that change state. Read-only tools stay available so the agent can
// gather evidence (fable-method step 2) before it loads the skill.
const GATED = new Set(["write", "edit", "apply_patch", "patch", "multiedit", "bash", "execute", "task"]);

const DISABLED = String(process.env.FABLE_GUARD ?? "").toLowerCase() === "off";
const DEBUG = process.env.FABLE_GUARD_DEBUG === "1";
const MAX_BLOCKS = (() => {
  const raw = Number(process.env.FABLE_GUARD_MAX_BLOCKS ?? "8");
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 8;
})();

function debug(line) {
  if (!DEBUG) return;
  try {
    fs.appendFileSync(DEBUG_LOG, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
  } catch {}
}

function resolveSkillFile(directory) {
  const home = os.homedir();
  const candidates = [
    path.join(directory ?? process.cwd(), ".opencode", "skills", SKILL, "SKILL.md"),
    path.join(home, ".config", "opencode", "skills", SKILL, "SKILL.md"),
    path.join(home, ".claude", "skills", SKILL, "SKILL.md"),
    path.join(home, ".agents", "skills", SKILL, "SKILL.md"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

// omO replaces the built-in skill tool and returns a plain string that starts
// with "## Skill: <name>". The built-in tool returns { metadata.name } instead.
// Both shapes are accepted so the guard survives either provider.
function skillOutputMatches(output) {
  const text = String(output ?? "");
  if (new RegExp(`^##[ \\t]+Skill:[ \\t]*${SKILL}\\b`, "m").test(text)) return true;
  return text.includes(`<skill_content name="${SKILL}">`);
}

export const FableMethodGuardPlugin = async ({ client, directory }) => {
  if (DISABLED) {
    debug("DISABLED by FABLE_GUARD=off");
    return {};
  }
  if (globalThis[SINGLETON]) {
    debug("DUPLICATE_SKIP (another copy of this guard already loaded)");
    return {};
  }

  const skillFile = resolveSkillFile(directory);
  if (!skillFile) {
    debug(`INACTIVE no ${SKILL} SKILL.md for dir=${directory}`);
    return {};
  }

  const state = { loaded: new Set(), isRoot: new Map(), blocks: new Map() };
  globalThis[SINGLETON] = state;
  debug(`FACTORY dir=${directory} skill=${skillFile} maxBlocks=${MAX_BLOCKS}`);

  const report = async (level, message, extra) => {
    try {
      await client?.app?.log({ body: { service: SERVICE, level, message, extra } });
    } catch {}
  };

  return {
    event: async ({ event }) => {
      try {
        const type = event?.type;
        const info = event?.properties?.info ?? event?.properties;
        if (type === "session.created" && info?.id) {
          state.isRoot.set(info.id, !info.parentID);
          debug(`SESSION_CREATED id=${info.id} parentID=${info.parentID ?? "none"}`);
        } else if (type === "session.deleted" && info?.id) {
          state.loaded.delete(info.id);
          state.isRoot.delete(info.id);
          state.blocks.delete(info.id);
        }
      } catch {}
    },

    // Compaction can drop the skill body from the context; force a reload.
    "experimental.session.compacting": async (input) => {
      if (input?.sessionID && state.loaded.delete(input.sessionID)) {
        debug(`RESET after compaction session=${input.sessionID}`);
      }
    },

    "tool.execute.after": async (input, output) => {
      if (input?.tool !== "skill") return;
      if (skillOutputMatches(output?.output)) {
        state.loaded.add(input.sessionID);
        debug(`SKILL_LOADED session=${input.sessionID}`);
      } else {
        debug(`SKILL_NOT_MATCHED session=${input.sessionID}`);
      }
    },

    "tool.execute.before": async (input, output) => {
      const tool = input?.tool;
      if (!GATED.has(tool)) return;

      // A child session starts with an empty context, so the skill must travel
      // with the delegation. The task tool injects the whole SKILL.md body into
      // the child's system prompt when load_skills names it.
      if (tool === "task") {
        const requested = output?.args?.load_skills;
        const names = Array.isArray(requested)
          ? requested.map((name) => String(name).trim().toLowerCase())
          : [];
        if (!names.includes(SKILL)) {
          debug(`BLOCK_TASK session=${input?.sessionID} load_skills=${JSON.stringify(requested ?? null)}`);
          await report("warn", "blocked delegation without the skill", {
            sessionID: input?.sessionID,
            loadSkills: requested ?? null,
          });
          throw new Error(
            `BLOCKED: every subagent must receive the "${SKILL}" skill. ` +
              `Call task again with load_skills: ["${SKILL}"] (keep the same category and prompt), then retry. ` +
              `If the subagent needs the skill's reference files, put this line at the top of the prompt: ` +
              `Base directory for the ${SKILL} skill: ${path.dirname(skillFile)}`
          );
        }
      }

      const sessionID = input?.sessionID ?? "unknown";
      if (state.loaded.has(sessionID)) return;
      if (state.isRoot.get(sessionID) === false) return; // subagent session

      const count = (state.blocks.get(sessionID) ?? 0) + 1;
      state.blocks.set(sessionID, count);

      if (MAX_BLOCKS > 0 && count > MAX_BLOCKS) {
        debug(`FAIL_OPEN session=${sessionID} tool=${tool} blocks=${count}`);
        await report("error", "block limit reached; allowing tool use", {
          sessionID,
          tool,
          blocks: count,
        });
        return;
      }

      debug(`BLOCK session=${sessionID} tool=${tool} blocks=${count}`);
      await report("warn", "blocked tool use before skill load", {
        sessionID,
        tool,
        blocks: count,
      });

      // The thrown message becomes the tool result the model reads, so it must
      // contain the exact recovery call.
      throw new Error(
        `BLOCKED: the "${SKILL}" skill must be loaded before using the "${tool}" tool. ` +
          `Call skill({ name: "${SKILL}" }), then retry the same action.`,
      );
    },
  };
};
