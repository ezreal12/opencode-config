// Experience system robustness - mutation gate.
//
// Run:
//   node tests/experience-mutations/run.mjs
//   bun tests/experience-mutations/run.mjs
//
// For each named mutation the harness:
//   1. copies the production module tree to a temp dir (production is never edited),
//   2. runs a killer assertion against the unmutated copy (baseline must pass),
//   3. applies one textual mutation to the copy,
//   4. runs the same killer assertion (the mutation must be caught).
//
// A mutation that survives means the suite is too weak. Exit code is 0 only
// when all 5 mutations are caught and every baseline passes.
//
// The report stores only ids, file names, SHA-256 hashes, counts, statuses, and
// timestamps. It never stores raw query text, prompt text, secrets, or keys.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const EXP_DIR = path.join(REPO_ROOT, ".opencode", "plugins", "experience-system");
const ENGINE_FILE = path.join(
  REPO_ROOT,
  ".opencode",
  "plugins",
  "verifier-engine",
  "runtime-inserver.mjs",
);
const SERVICE_DIR = path.join(REPO_ROOT, "scripts", "experience-system");
const REPORT_PATH = path.join(HERE, "mutation-report.json");

// ---- small helpers --------------------------------------------------------

function sha256(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyTree(src, dst, skip = () => false) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (skip(entry.name)) continue;
      copyTree(path.join(src, entry.name), path.join(dst, entry.name), skip);
    }
    return;
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function readText(file) {
  return fs.readFileSync(file, "utf8");
}

function replaceOnce(text, find, replacement, label) {
  const count = text.split(find).length - 1;
  if (count !== 1) {
    throw new Error(
      `${label}: mutation anchor occurs ${count} times, expected exactly 1`,
    );
  }
  return text.replace(find, replacement);
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function schemaNode() {
  const node = {
    optional: () => node,
    describe: () => node,
    min: () => node,
    max: () => node,
  };
  return node;
}

function fakeTool(definition) {
  return definition;
}
fakeTool.schema = {
  string: () => schemaNode(),
  number: () => schemaNode(),
  array: () => schemaNode(),
};

function moduleUrl(file) {
  return `${pathToFileURL(file).href}?mutation=${Date.now()}-${Math.random()}`;
}

// ---- production copies ----------------------------------------------------

function copyExperience() {
  const dir = tempDir("exp-mut-core-");
  copyTree(EXP_DIR, dir, (name) => name === "__pycache__");
  return dir;
}

function copyEngine() {
  const dir = tempDir("exp-mut-engine-");
  copyTree(path.dirname(ENGINE_FILE), dir, (name) => name === "__pycache__");
  return dir;
}

function copyService() {
  const dir = tempDir("exp-mut-service-");
  copyTree(SERVICE_DIR, dir, (name) => name === "__pycache__");
  return dir;
}

// ---- JS killers -----------------------------------------------------------

async function loadModule(file) {
  return import(moduleUrl(file));
}

async function engineOriginKiller(mod) {
  const calls = [];
  const runtime = mod.createInServerRuntime({
    client: {
      session: {
        async promptAsync(payload) {
          calls.push(payload);
          return {};
        },
      },
    },
    serverUrl: "http://127.0.0.1:4096",
    directory: "C:/work/project",
  });
  await runtime.prompt(
    "ses_owner",
    "[Verifier-Engine] events from your runs:\n#1 run1 done (12:00:01)",
    { agent: "exp-system-agent", messageID: "msg_wake" },
  );
  const part = calls[0]?.body?.parts?.[0];
  assert.ok(part, "the wake prompt produced one text part");
  assert.equal(part.type, "text");
  assert.equal(part.synthetic, true, "the owner wake part must be synthetic");
  assert.deepEqual(
    part.metadata,
    { origin: "verifier-engine:owner-wake" },
    "the owner wake origin must be recorded",
  );
}

async function humanFilterKiller(mod) {
  const retrieves = [];
  const client = {
    session: {
      async get(input) {
        return { data: { id: input.path.id } }; // top-level: no parentID
      },
      async promptAsync() {
        return {};
      },
    },
  };
  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.includes("/retrieve")) retrieves.push(text);
    return jsonResponse(200, { ok: true, count: 0, items: [] });
  };
  const created = mod.createExperienceSystem({
    tool: fakeTool,
    client,
    directory: "C:/work/project",
    fetchImpl,
    env: {},
    log: () => {},
    audit: { record() {} },
  });
  await created.hooks["chat.message"](
    { sessionID: "sSyn", agent: "exp-system-agent", messageID: "r1" },
    {
      message: {
        id: "r1",
        sessionID: "sSyn",
        role: "user",
        agent: "exp-system-agent",
        model: { providerID: "test", modelID: "test" },
      },
      parts: [{ type: "text", text: "synthetic retry", synthetic: true }],
    },
  );
  assert.equal(
    retrieves.length,
    0,
    "a synthetic message must not start a human turn",
  );
}

async function auditDisabledKiller(mod, dir) {
  const auditMod = await loadModule(path.join(dir, "audit.mjs"));
  const audit = auditMod.createMemoryAudit();
  const client = {
    session: {
      async get(input) {
        return { data: { id: input.path.id } };
      },
      async promptAsync() {
        return {};
      },
    },
  };
  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.includes("/retrieve")) {
      return jsonResponse(200, {
        ok: true,
        count: 1,
        items: [{ id: 1, status: "active", trigger: "row" }],
      });
    }
    return jsonResponse(201, { ok: true, id: 1, status: "active" });
  };
  const created = mod.createExperienceSystem({
    tool: fakeTool,
    client,
    directory: "C:/work/project",
    fetchImpl,
    env: {},
    log: () => {},
    audit,
  });

  await created.hooks["chat.message"](
    { sessionID: "sAudit", agent: "exp-system-agent", messageID: "mA" },
    {
      message: {
        id: "mA",
        sessionID: "sAudit",
        role: "user",
        agent: "exp-system-agent",
        model: { providerID: "test", modelID: "test" },
      },
      parts: [{ type: "text", text: "audit task" }],
    },
  );
  const output = { system: ["BASE"] };
  await created.hooks["experimental.chat.system.transform"](
    { sessionID: "sAudit", model: {} },
    output,
  );

  assert.equal(
    audit.records.length,
    2,
    "one retrieval record and one transform record must be written",
  );
  assert.equal(audit.records[0].event, "chat.retrieve");
  assert.equal(audit.records[1].event, "system.transform");
}

// ---- Python killers -------------------------------------------------------

const THRESHOLD_KILLER = String.raw`
import json, os, sqlite3, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import service

# No model: replace the encoder with a fixed unit vector.
service.embed = lambda text: [1.0, 0.0]
db = os.path.join(tempfile.mkdtemp(prefix="exp-mut-db-"), "experience.db")
service.init_db(db)

# cosine([1,0], [0.5, sqrt(0.75)]) == 0.5, between the real 0.30 and the 0.90 mutant.
vector = [0.5, (0.75) ** 0.5]
conn = sqlite3.connect(db)
conn.execute(
    "INSERT INTO experiences "
    "(trigger, mistake, action_text, evidence, domain, tags, confidence, status, created_at, embedding, trigger_embedding) "
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ("threshold-row", "m", "a", "e", "[]", "[]", 0.5, "active",
     "2026-01-01T00:00:00Z", json.dumps(vector), json.dumps([])),
)
conn.commit()
conn.close()

out = service._retrieve_legacy(db, "probe", None)
ids = [item["id"] for item in out["items"]]
assert out["threshold"] == 0.30, "default threshold is %r" % (out["threshold"],)
assert ids == [1], "a 0.5-scoring row must be selected at 0.30: %r" % (ids,)
print(json.dumps({"ok": True, "threshold": out["threshold"], "ids": ids}))
`;

const DEDUP_KILLER = String.raw`
import json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mmr
from selection import Candidate

def cand(exp_id, vector):
    return Candidate(experience_id=exp_id, score=0.0, vector=list(vector), render_text=exp_id)

rows = [cand("A", [1.0, 0.0]), cand("B", [0.999, 0.001]), cand("C", [0.0, 1.0])]
kept = mmr.dedup_select(rows, sim_threshold=0.95)
ids = [row.experience_id for row in kept]
assert ids == ["A", "C"], "near-duplicate B must be dropped, got %r" % (ids,)
print(json.dumps({"ok": True, "ids": ids}))
`;

function runPython(dir, scriptName) {
  try {
    const stdout = execFileSync("python", [scriptName], {
      cwd: dir,
      encoding: "utf8",
      timeout: 120000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: String(stdout).trim(), stderr: "" };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error.stdout || "").trim(),
      stderr: String(error.stderr || error.message || error).trim(),
    };
  }
}

function firstLine(text) {
  return String(text || "").split(/\r?\n/).find((line) => line.trim()) || "";
}

// The last line that names the failed assertion is the useful evidence; the
// Python traceback header alone says nothing about which invariant broke.
function pythonFailureLine(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const named = lines.filter((line) =>
    /^(AssertionError|SyntaxError|ModuleNotFoundError|NameError|TypeError|ValueError|KeyError)\b/.test(line),
  );
  return named.length > 0 ? named[named.length - 1] : lines[lines.length - 1] || "no output";
}

// ---- mutation catalogue ---------------------------------------------------

const MUTATIONS = [
  {
    id: "engine-origin-removal",
    target: "verifier-engine/runtime-inserver.mjs",
    describe:
      "owner-wake prompt loses its synthetic flag and wake origin, so the experience layer can read it as a human turn",
    prepare: copyEngine,
    file: "runtime-inserver.mjs",
    find:
      '  if (synthetic) part.synthetic = true;\n  if (typeof origin === "string" && origin.length > 0) part.metadata = { origin };',
    replace: "  // mutation: origin/synthetic marking removed",
    run: async (dir) => engineOriginKiller(await loadModule(path.join(dir, "runtime-inserver.mjs"))),
  },
  {
    id: "human-filter-removal",
    target: "experience-system/core.mjs",
    describe:
      "the role/synthetic guard and the human-text guard are removed, so machine messages start human turns",
    prepare: copyExperience,
    file: "core.mjs",
    find:
      '      if (message.role !== "user" || message.synthetic === true) return;\n      const parts = output && output.parts;\n      if (!hasHumanText(parts)) return;',
    replace: "      const parts = output && output.parts;",
    run: async (dir) => humanFilterKiller(await loadModule(path.join(dir, "core.mjs"))),
  },
  {
    id: "audit-disabled",
    target: "experience-system/audit.mjs",
    describe:
      "the in-memory audit sink stops storing records, so observability silently disappears",
    prepare: copyExperience,
    file: "audit.mjs",
    find: "    record(entry) {\n      records.push(entry);\n      return true;\n    },",
    replace: "    record() {\n      return true;\n    },",
    run: async (dir) =>
      auditDisabledKiller(await loadModule(path.join(dir, "core.mjs")), dir),
  },
  {
    id: "threshold-0.90",
    target: "experience-system/service.py (DEFAULT_THRESHOLD)",
    describe:
      "the legacy retrieval threshold moves from 0.30 to 0.90 and drops relevant rows",
    prepare: copyService,
    file: "service.py",
    find: "DEFAULT_THRESHOLD = 0.30",
    replace: "DEFAULT_THRESHOLD = 0.90",
    python: { script: "threshold_killer.py", source: THRESHOLD_KILLER },
  },
  {
    id: "dedup-removal",
    target: "experience-system/mmr.py (dedup_select)",
    describe:
      "near-duplicate suppression is disabled, so duplicated rows are injected together",
    prepare: copyService,
    file: "mmr.py",
    find: "cosine(candidate.vector, other.vector) < sim_threshold",
    replace: "True",
    python: { script: "dedup_killer.py", source: DEDUP_KILLER },
  },
];

// ---- runner ---------------------------------------------------------------

async function runOne(mutation) {
  const result = {
    id: mutation.id,
    target: mutation.target,
    describe: mutation.describe,
    baseline: { ok: false, detail: "" },
    mutant: { caught: false, detail: "" },
  };

  const sourcePath = path.join(
    mutation.id === "engine-origin-removal"
      ? path.dirname(ENGINE_FILE)
      : mutation.id === "threshold-0.90" || mutation.id === "dedup-removal"
        ? SERVICE_DIR
        : EXP_DIR,
    mutation.file,
  );
  const source = readText(sourcePath);
  result.sourceSHA256 = sha256(source);
  result.anchorSHA256 = sha256(mutation.find);

  // Baseline: the killer must pass on the unmutated copy.
  const baselineDir = mutation.prepare();
  try {
    if (mutation.python) {
      fs.writeFileSync(
        path.join(baselineDir, mutation.python.script),
        mutation.python.source,
        "utf8",
      );
      const run = runPython(baselineDir, mutation.python.script);
      result.baseline = { ok: run.ok, detail: firstLine(run.stdout) || pythonFailureLine(run.stderr) };
    } else {
      try {
        await mutation.run(baselineDir);
        result.baseline = { ok: true, detail: "killer passed on unmutated source" };
      } catch (error) {
        result.baseline = {
          ok: false,
          detail: `killer failed on unmutated source: ${firstLine(error.message)}`,
        };
      }
    }
  } finally {
    fs.rmSync(baselineDir, { recursive: true, force: true });
  }

  // Mutant: the same killer must now fail (the mutation is caught).
  const mutantDir = mutation.prepare();
  try {
    const target = path.join(mutantDir, mutation.file);
    // Normalize CRLF so the anchors below are line-ending independent.
    const original = readText(target).replace(/\r\n/g, "\n");
    const mutated = replaceOnce(original, mutation.find, mutation.replace, mutation.id);
    fs.writeFileSync(target, mutated, "utf8");
    result.mutatedSHA256 = sha256(mutated);

    if (mutation.python) {
      fs.writeFileSync(
        path.join(mutantDir, mutation.python.script),
        mutation.python.source,
        "utf8",
      );
      const run = runPython(mutantDir, mutation.python.script);
      result.mutant = {
        caught: !run.ok,
        detail: run.ok
          ? "SURVIVED: killer passed on the mutant"
          : `caught: ${pythonFailureLine(run.stderr || run.stdout)}`,
      };
    } else {
      try {
        await mutation.run(mutantDir);
        result.mutant = { caught: false, detail: "SURVIVED: killer passed on the mutant" };
      } catch (error) {
        result.mutant = {
          caught: true,
          detail: `caught: ${firstLine(error.message)}`,
        };
      }
    }
  } finally {
    fs.rmSync(mutantDir, { recursive: true, force: true });
  }

  return result;
}

async function main() {
  const startedAt = new Date().toISOString();
  const results = [];
  for (const mutation of MUTATIONS) {
    results.push(await runOne(mutation));
  }
  const caught = results.filter((row) => row.mutant.caught).length;
  const baselineOk = results.filter((row) => row.baseline.ok).length;
  const passed = caught === MUTATIONS.length && baselineOk === MUTATIONS.length;

  const report = {
    generated_at: new Date().toISOString(),
    started_at: startedAt,
    repo_root: REPO_ROOT,
    total: MUTATIONS.length,
    caught,
    survived: MUTATIONS.length - caught,
    baseline_ok: baselineOk,
    passed,
    mutations: results,
  };
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  for (const row of results) {
    console.log(
      `${row.mutant.caught ? "CAUGHT" : "SURVIVED"} ${row.id} ` +
        `(baseline ${row.baseline.ok ? "PASS" : "FAIL"})`,
    );
    if (!row.baseline.ok) console.log(`  baseline: ${row.baseline.detail}`);
    console.log(`  ${row.mutant.detail}`);
  }
  console.log(
    `\n${caught}/${MUTATIONS.length} mutations caught, ` +
      `${baselineOk}/${MUTATIONS.length} baselines passed. ` +
      `report: ${path.relative(REPO_ROOT, REPORT_PATH)}`,
  );

  if (!passed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`mutation harness failed: ${String(error && error.stack ? error.stack : error)}`);
  process.exitCode = 1;
});
