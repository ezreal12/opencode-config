// Experience system - audit sink.
//
// One JSONL record per chat retrieval and per system transform. A record holds
// hashes, IDs, scores, counts, and timestamps only. Raw query text and the full
// prompt are opt-in (`auditRaw: true`) and off by default.
//
// A broken audit sink must never block the agent. Every write is wrapped so a
// filesystem or serialization error is swallowed and the turn continues.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PARALLELISM_CONTRACT_MARKER } from "./render.mjs";

export const AUDIT_DIR = "experience-system";
export const AUDIT_FILE = "audit.jsonl";

// Deterministic SHA-256 over a string, or over JSON for any other value.
export function sha256(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

// Hash a system prompt array. The same function is used before and after the
// plugin appends its block, so `changed` can be checked from the two hashes.
export function hashSystem(system) {
  return sha256(Array.isArray(system) ? system : []);
}

export function hashBlock(block) {
  return sha256(typeof block === "string" ? block : "");
}

export function defaultAuditPath(directory) {
  const base =
    typeof directory === "string" && directory.trim().length > 0
      ? directory
      : typeof process !== "undefined" && typeof process.cwd === "function"
        ? process.cwd()
        : ".";
  return path.join(base, ".opencode", "state", AUDIT_DIR, AUDIT_FILE);
}

// In-memory sink for tests and for callers that only need the records.
export function createMemoryAudit() {
  const records = [];
  return {
    records,
    record(entry) {
      records.push(entry);
      return true;
    },
  };
}

// Append-only JSONL sink. The file is created lazily and every failure is
// swallowed: observability must never break the agent.
export function createFileAudit(options = {}) {
  const {
    filePath = defaultAuditPath(options.directory),
    fsImpl = fs,
    now = () => new Date().toISOString(),
    onError = () => {},
  } = options;

  let directoryReady = false;

  function ensureDirectory() {
    if (directoryReady) return;
    fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
    directoryReady = true;
  }

  return {
    filePath,
    record(entry) {
      try {
        const record =
          entry && typeof entry === "object" && entry.ts ? entry : { ...entry, ts: now() };
        ensureDirectory();
        fsImpl.appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
          encoding: "utf8",
        });
        return true;
      } catch (error) {
        try {
          onError(error);
        } catch {
          /* swallow a broken error callback too */
        }
        return false;
      }
    },
  };
}

// Pick the sink for a run. Priority: explicit sink object/function, then an
// explicit path or EXPERIENCE_AUDIT_PATH, then the project state directory.
export function resolveAudit(options = {}) {
  const { audit, auditPath, directory, env, log } = options;
  if (audit === false || audit === null) return null;
  if (audit && typeof audit.record === "function") return audit;
  if (typeof audit === "function") return { record: audit };

  const configured = auditPath || (env && env.EXPERIENCE_AUDIT_PATH);
  const filePath = configured ? String(configured) : defaultAuditPath(directory);
  return createFileAudit({
    filePath,
    onError(error) {
      if (typeof log === "function") {
        log(
          `experience-system: audit write failed: ${String(
            (error && error.message) || error,
          )}`,
        );
      }
    },
  });
}

// ---------------------------------------------------------------------------
// PARALLELISM GUARD static checks.
//
// Source of truth: docs/2026-12-07-parallel-fanout-decisions.md §6-C and D5.
// The guard lives in render.mjs and is pushed by core.mjs; these checks pin
// the file-level contracts around it. Every check returns { id, name, pass,
// detail } and never throws: a missing file is a failed check with a reason,
// not a crash.
//
// Check (a): the BASE agent prompt (.opencode/agents/exp-system-agent.md)
//   carries the PARALLELISM CONTRACT marker (the contract is part of BASE).
// Check (b): on a real rendered system array, the guard is the LAST entry.
// Check (c): the two per-system parallelism rule files never reference each
//   other (D3: the two systems must not share or cross-reference rules).
// Check (d): the two agent MD files never reference each other.
// Check (e): each agent MD instructs it to read ONLY its own contract file.
// ---------------------------------------------------------------------------

const AGENT_FILE_REL = {
  exp: "agents/exp-system-agent.md",
  vs: "agents/Verifier-Sisyphus.md",
};
const RULE_FILE_REL = {
  exp: "instructions/exp-system-parallelism.md",
  vs: "instructions/verifier-sisyphus-parallelism.md",
};

// Read a file under `<root>/.opencode/`. Missing or unreadable -> null.
function readOpenCodeFile(root, relative) {
  const base =
    typeof root === "string" && root.trim().length > 0
      ? root
      : typeof process !== "undefined" && typeof process.cwd === "function"
        ? process.cwd()
        : ".";
  try {
    return fs.readFileSync(path.join(base, ".opencode", relative), "utf8");
  } catch {
    return null;
  }
}

// (a) BASE carries the PARALLELISM CONTRACT marker.
export function checkBaseContractMarker(options = {}) {
  const text = readOpenCodeFile(options.root, AGENT_FILE_REL.exp);
  if (text === null) {
    return {
      id: "a",
      name: "base_contract_marker",
      pass: false,
      detail: `missing: .opencode/${AGENT_FILE_REL.exp}`,
    };
  }
  const pass = text.includes("PARALLELISM CONTRACT");
  return {
    id: "a",
    name: "base_contract_marker",
    pass,
    detail: pass
      ? `PARALLELISM CONTRACT marker found in .opencode/${AGENT_FILE_REL.exp}`
      : `PARALLELISM CONTRACT marker missing from .opencode/${AGENT_FILE_REL.exp}`,
  };
}

// (b) On a rendered system array, the guard is the last entry.
export function checkGuardLast(system) {
  if (!Array.isArray(system) || system.length === 0) {
    return {
      id: "b",
      name: "guard_is_last",
      pass: false,
      detail: "system array is empty or missing",
    };
  }
  const last = system[system.length - 1];
  const pass = typeof last === "string" && last.includes(PARALLELISM_CONTRACT_MARKER);
  const snippet = typeof last === "string" ? last.slice(0, 60) : String(last).slice(0, 60);
  return {
    id: "b",
    name: "guard_is_last",
    pass,
    detail: pass
      ? `last entry is the guard (${system.length} entries)`
      : `last entry is not the guard: "${snippet}"`,
  };
}

// (c) The two per-system rule files never reference each other.
export function checkRuleFileIsolation(options = {}) {
  const exp = readOpenCodeFile(options.root, RULE_FILE_REL.exp);
  const vs = readOpenCodeFile(options.root, RULE_FILE_REL.vs);
  if (exp === null || vs === null) {
    const missing = [RULE_FILE_REL.exp, RULE_FILE_REL.vs].filter((rel, index) =>
      [exp, vs][index] === null,
    );
    return {
      id: "c",
      name: "rule_file_isolation",
      pass: false,
      detail: `missing: .opencode/${missing.join(", .opencode/")}`,
    };
  }
  const expCross = exp.includes("verifier-sisyphus-parallelism");
  const vsCross = vs.includes("exp-system-parallelism");
  const pass = !expCross && !vsCross;
  const offenders = [];
  if (expCross) offenders.push(RULE_FILE_REL.exp);
  if (vsCross) offenders.push(RULE_FILE_REL.vs);
  return {
    id: "c",
    name: "rule_file_isolation",
    pass,
    detail: pass
      ? "no cross references between the two rule files"
      : `cross references found in: ${offenders.join(", ")}`,
  };
}

// (d) The two agent MD files never reference each other.
export function checkAgentFileIsolation(options = {}) {
  const exp = readOpenCodeFile(options.root, AGENT_FILE_REL.exp);
  const vs = readOpenCodeFile(options.root, AGENT_FILE_REL.vs);
  if (exp === null || vs === null) {
    const missing = [AGENT_FILE_REL.exp, AGENT_FILE_REL.vs].filter((rel, index) =>
      [exp, vs][index] === null,
    );
    return {
      id: "d",
      name: "agent_file_isolation",
      pass: false,
      detail: `missing: .opencode/${missing.join(", .opencode/")}`,
    };
  }
  const expCross = exp.includes("Verifier-Sisyphus");
  const vsCross = vs.includes("exp-system-agent");
  const pass = !expCross && !vsCross;
  const offenders = [];
  if (expCross) offenders.push(AGENT_FILE_REL.exp);
  if (vsCross) offenders.push(AGENT_FILE_REL.vs);
  return {
    id: "d",
    name: "agent_file_isolation",
    pass,
    detail: pass
      ? "no cross references between the two agent files"
      : `cross references found in: ${offenders.join(", ")}`,
  };
}

// (e) Each agent MD points at its own contract file, and only at its own.
export function checkOwnContractOnly(options = {}) {
  const exp = readOpenCodeFile(options.root, AGENT_FILE_REL.exp);
  const vs = readOpenCodeFile(options.root, AGENT_FILE_REL.vs);
  if (exp === null || vs === null) {
    const missing = [AGENT_FILE_REL.exp, AGENT_FILE_REL.vs].filter((rel, index) =>
      [exp, vs][index] === null,
    );
    return {
      id: "e",
      name: "own_contract_only",
      pass: false,
      detail: `missing: .opencode/${missing.join(", .opencode/")}`,
    };
  }
  const problems = [];
  if (!exp.includes(RULE_FILE_REL.exp)) {
    problems.push(`${AGENT_FILE_REL.exp}: no reference to ${RULE_FILE_REL.exp}`);
  }
  if (exp.includes("verifier-sisyphus-parallelism")) {
    problems.push(`${AGENT_FILE_REL.exp}: references the other system's rule file`);
  }
  if (!vs.includes(RULE_FILE_REL.vs)) {
    problems.push(`${AGENT_FILE_REL.vs}: no reference to ${RULE_FILE_REL.vs}`);
  }
  if (vs.includes("exp-system-parallelism")) {
    problems.push(`${AGENT_FILE_REL.vs}: references the other system's rule file`);
  }
  return {
    id: "e",
    name: "own_contract_only",
    pass: problems.length === 0,
    detail: problems.length === 0
      ? "each agent file references only its own contract file"
      : problems.join("; "),
  };
}

// Run all five checks. (b) needs the rendered system array from a live
// transform; when it is omitted the check reports failed with that reason.
export function runGuardAudit(options = {}) {
  const checks = [
    checkBaseContractMarker(options),
    checkGuardLast(options.system),
    checkRuleFileIsolation(options),
    checkAgentFileIsolation(options),
    checkOwnContractOnly(options),
  ];
  return {
    passed: checks.every((check) => check.pass),
    checks,
  };
}
