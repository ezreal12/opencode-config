// Roleless Parallel-Sisyphus - security suite.
//
// Contract under test: docs/2026-11-13-parallel-sisyphus-roleless-tree-design.md (approved).
//   3.3 guard root lives outside the workspace; 3.5 a pinned manifest is verified on load;
//   3.6 ancestor guard code is immutable for children; 3.7 verification runs on a frozen snapshot;
//   3.8 concurrent writes use base_hash and refuse a stale one; 5 the agent configs lose their roles.
//
// Two layers are covered:
//   - guard-store.mjs / verify-store.mjs: the primitives themselves, against real temp files.
//   - core.guard(): the guard root cannot be reached through the tool guard.
//   - the three agent config files: no role-restricting deny remains and ps_* is allowed.
//
// No external dependencies: node:test, node:assert/strict, node built-ins only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createGuardStore, GUARD_MANIFEST_NAME } from "../guard-store.mjs";
import { createSnapshot, verifySnapshot, createWriteLease, hashFile } from "../verify-store.mjs";
import { createHarness, T, startRun, sidOf } from "./fake-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.resolve(here, "../../../agents"); // .opencode/plugins/parallel-sisyphus/test -> .opencode

/** A fresh temp directory, removed when the test ends. */
function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sha256 = (filePath) => crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

/**
 * Write a guard directory that a clean `load()` accepts.
 * `files` maps a relative guard file to its content; `manifestFiles` overrides the pinned hashes.
 */
function makeGuardTree({ base, manifestFiles } = {}) {
  const projectRoot = path.join(base, "project");
  const guardRoot = path.join(base, "guard");
  const outside = path.join(base, "outside");
  for (const dir of [projectRoot, guardRoot, outside]) fs.mkdirSync(dir, { recursive: true });

  const supervisor = path.join(guardRoot, "supervisor.mjs");
  const policy = path.join(guardRoot, "policy.json");
  fs.writeFileSync(supervisor, "export const install = () => 'guard';\n");
  fs.writeFileSync(policy, JSON.stringify({ read_only: false, forbid_commands: [] }));

  const files = manifestFiles ?? { "supervisor.mjs": sha256(supervisor), "policy.json": sha256(policy) };
  fs.writeFileSync(
    path.join(guardRoot, GUARD_MANIFEST_NAME),
    JSON.stringify({ version: 1, guardRoot, policy: "policy.json", files }),
  );
  return { projectRoot, guardRoot, outside, supervisor, policy };
}

// ===========================================================================
// guard-store
// ===========================================================================

test("guard-store: a project file is writable; a guard file, an outside path and a guard bash command are not", (t) => {
  const base = tempDir(t, "ps-guard-");
  const { projectRoot, guardRoot, outside, supervisor, policy } = makeGuardTree({ base });

  const store = createGuardStore({ projectRoot, guardRoot });
  const loaded = store.load();
  assert.equal(loaded.ok, true, JSON.stringify(loaded));
  assert.equal(store.loaded(), true);
  assert.equal(store.error(), null);
  assert.equal(store.manifest().guardRoot, guardRoot);
  assert.deepEqual(store.policy(), { read_only: false, forbid_commands: [] });
  assert.equal(store.files().length, 2, "both pinned files were read");
  assert.equal(store.hash(), loaded.hash, "the manifest hash is recorded");
  assert.match(store.hash(), /^[0-9a-f]{64}$/);

  // Workspace files are writable, relative paths resolve against projectRoot.
  assert.deepEqual(store.assertWritable(path.join(projectRoot, "src", "a.js")), { ok: true });
  assert.deepEqual(store.assertWritable("src/a.js"), { ok: true });

  // Guard code is never writable.
  assert.deepEqual(store.assertWritable(supervisor), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertWritable(policy), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertWritable(path.join(guardRoot, "new-file.mjs")), { ok: false, error: "guard_path_denied" });

  // Anything else is refused too (the workspace is the only writable root).
  assert.deepEqual(store.assertWritable(path.join(outside, "x.txt")), { ok: false, error: "outside_workspace" });

  // bash cannot reach the guard root either.
  assert.deepEqual(store.assertBash(`cat ${supervisor}`), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertBash(`node ${policy}`), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertBash("cat src/a.js"), { ok: true });

  // The predicate the rest of the plugin can ask.
  assert.equal(store.isGuardPath(supervisor), true);
  assert.equal(store.isGuardPath(path.join(projectRoot, "src", "a.js")), false);
});

test("guard-store: a tampered manifest fails load with guard_hash_mismatch and stays unloaded", (t) => {
  const base = tempDir(t, "ps-guard-tamper-");
  const { projectRoot, guardRoot } = makeGuardTree({
    base,
    manifestFiles: { "supervisor.mjs": "0".repeat(64), "policy.json": "0".repeat(64) },
  });

  const store = createGuardStore({ projectRoot, guardRoot });
  const result = store.load();
  assert.equal(result.ok, false, "a manifest whose pinned hash does not match the file must not load");
  assert.equal(result.error, "guard_hash_mismatch");
  assert.equal(store.loaded(), false);
  assert.equal(store.error(), "guard_hash_mismatch");
  assert.match(store.detail(), /supervisor\.mjs/, "the refusal names the file that failed");
  assert.equal(store.policy(), null, "no policy is trusted before the hashes match");
});

test("guard-store: a guard file changed after a clean load fails the next load", (t) => {
  const base = tempDir(t, "ps-guard-reload-");
  const { projectRoot, guardRoot, policy } = makeGuardTree({ base });

  const store = createGuardStore({ projectRoot, guardRoot });
  assert.equal(store.load().ok, true);
  assert.equal(store.loaded(), true);

  fs.appendFileSync(policy, "\n// tampered\n");
  const again = store.load();
  assert.equal(again.ok, false);
  assert.equal(again.error, "guard_hash_mismatch");
  assert.equal(store.loaded(), false, "a failed load drops the trusted policy");
});

test("guard-store: a guardRoot inside the project is refused at construction", (t) => {
  const base = tempDir(t, "ps-guard-inside-");
  const projectRoot = path.join(base, "project");
  fs.mkdirSync(projectRoot, { recursive: true });

  assert.throws(
    () => createGuardStore({ projectRoot, guardRoot: path.join(projectRoot, "guard") }),
    (error) => error.code === "guard_root_inside_project",
  );
});

// ===========================================================================
// verify-store: snapshot
// ===========================================================================

function makeSourceTree(t) {
  const base = tempDir(t, "ps-verify-");
  const sourceRoot = path.join(base, "src-tree");
  const snapshotRoot = path.join(base, "snapshots");
  fs.mkdirSync(path.join(sourceRoot, "src"), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, "test"), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, "src", "a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(sourceRoot, "src", "b.js"), "export const b = 2;\n");
  fs.writeFileSync(path.join(sourceRoot, "test", "a.test.mjs"), "test('a', () => {});\n");
  return { base, sourceRoot, snapshotRoot };
}

const takeSnapshot = ({ sourceRoot, snapshotRoot }) =>
  createSnapshot({
    sourceRoot,
    snapshotRoot,
    paths: ["src/a.js", "test/a.test.mjs"],
    now: () => 1_700_000_000_000,
  });

test("verify-store: a clean snapshot verifies and records code and test hashes", (t) => {
  const tree = makeSourceTree(t);
  const snapshot = takeSnapshot(tree);

  assert.match(snapshot.id, /^snap_[0-9a-f]{40}$/);
  assert.ok(Object.isFrozen(snapshot), "a snapshot is immutable");
  assert.deepEqual(Object.keys(snapshot.files).sort(), ["src/a.js", "test/a.test.mjs"]);
  assert.equal(snapshot.files["src/a.js"], hashFile(path.join(tree.sourceRoot, "src", "a.js")));
  assert.equal(snapshot.files["test/a.test.mjs"], hashFile(path.join(tree.sourceRoot, "test", "a.test.mjs")));
  assert.equal(snapshot.createdAt, new Date(1_700_000_000_000).toISOString());

  // Only the declared files are copied.
  assert.equal(fs.existsSync(path.join(tree.snapshotRoot, snapshot.id, "src", "a.js")), true);
  assert.equal(fs.existsSync(path.join(tree.snapshotRoot, snapshot.id, "src", "b.js")), false);

  const result = verifySnapshot(snapshot);
  assert.equal(result.ok, true);
  assert.equal(result.tampered, null);
  assert.equal(result.tamperedKind, null);
  assert.deepEqual(result.changed, []);
  assert.deepEqual(result.snapshotHashes, snapshot.files, "the frozen copies still match");

  // The id is content-addressed: same content, same snapshot.
  assert.equal(takeSnapshot(tree).id, snapshot.id);
});

test("verify-store: a tampered test file is detected and labeled test", (t) => {
  const tree = makeSourceTree(t);
  const snapshot = takeSnapshot(tree);

  // The verifier (or anyone else) weakens the test after the snapshot was taken.
  fs.writeFileSync(path.join(tree.sourceRoot, "test", "a.test.mjs"), "test('a', () => { /* nothing */ });\n");

  const result = verifySnapshot(snapshot);
  assert.equal(result.ok, false, "the snapshot no longer describes the tree");
  assert.equal(result.tampered, "test/a.test.mjs");
  assert.equal(result.tamperedKind, "test");
  assert.deepEqual(result.changed, [{ path: "test/a.test.mjs", kind: "test" }]);
  assert.notEqual(result.hashes["test/a.test.mjs"], snapshot.files["test/a.test.mjs"]);
});

test("verify-store: a changed source file is detected and labeled source", (t) => {
  const tree = makeSourceTree(t);
  const snapshot = takeSnapshot(tree);

  fs.writeFileSync(path.join(tree.sourceRoot, "src", "a.js"), "export const a = 99;\n");

  const result = verifySnapshot(snapshot);
  assert.equal(result.ok, false);
  assert.equal(result.tampered, "src/a.js");
  assert.equal(result.tamperedKind, "source");
  assert.deepEqual(result.changed, [{ path: "src/a.js", kind: "source" }]);
});

// ===========================================================================
// verify-store: base_hash write lease
// ===========================================================================

function makeWritableFile(t) {
  const base = tempDir(t, "ps-lease-");
  const file = path.join(base, "notes.md");
  fs.writeFileSync(file, "one");
  return { base, file, baseHash: hashFile(file) };
}

test("verify-store: a stale base hash is refused as write_conflict, and the rebase succeeds", (t) => {
  const { file, baseHash } = makeWritableFile(t);
  const lease = createWriteLease({ ttlMs: 60_000, now: () => 1_000 });

  const held = lease.acquire(file, baseHash);
  assert.equal(held.ok, true, JSON.stringify(held));
  assert.equal(typeof held.leaseId, "string");

  const first = lease.write(file, baseHash, "two");
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(fs.readFileSync(file, "utf8"), "two");
  assert.equal(first.hash, hashFile(file));

  // A second writer that still holds the old hash must not clobber the first write.
  const stale = lease.write(file, baseHash, "three");
  assert.equal(stale.ok, false);
  assert.equal(stale.error, "write_conflict");
  assert.equal(stale.currentHash, first.hash, "the refusal hands back the current hash");
  assert.equal(fs.readFileSync(file, "utf8"), "two", "the refused write left the file alone");

  // Rebase: retry against the hash the refusal returned.
  const rebased = lease.write(file, stale.currentHash, "three");
  assert.equal(rebased.ok, true, JSON.stringify(rebased));
  assert.equal(fs.readFileSync(file, "utf8"), "three");
  assert.equal(rebased.hash, hashFile(file));
});

test("verify-store: a stale base hash refuses delete with write_conflict", (t) => {
  const { file, baseHash } = makeWritableFile(t);
  const lease = createWriteLease({ ttlMs: 60_000, now: () => 1_000 });

  assert.equal(lease.acquire(file, baseHash).ok, true);
  const written = lease.write(file, baseHash, "two");
  assert.equal(written.ok, true);

  const staleDelete = lease.remove(file, baseHash);
  assert.equal(staleDelete.ok, false);
  assert.equal(staleDelete.error, "write_conflict");
  assert.equal(staleDelete.currentHash, written.hash);
  assert.equal(fs.existsSync(file), true, "a refused delete removes nothing");

  const deleted = lease.remove(file, written.hash);
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.deleted, true);
  assert.equal(fs.existsSync(file), false);
});

test("verify-store: one live writer per path", (t) => {
  const { file, baseHash } = makeWritableFile(t);
  const lease = createWriteLease({ ttlMs: 60_000, now: () => 1_000 });

  const first = lease.acquire(file, baseHash);
  assert.equal(first.ok, true);

  const second = lease.acquire(file, baseHash);
  assert.equal(second.ok, false, "a second writer may not take the same path");
  assert.equal(second.error, "write_conflict");
  assert.equal(second.currentHash, baseHash);

  assert.equal(lease.release(first.leaseId).ok, true);
  const third = lease.acquire(file, baseHash);
  assert.equal(third.ok, true, "the path is free after release");
});

// ===========================================================================
// core guard: a configured guard root cannot be written through the tools
// ===========================================================================

/** A roleless Task: the minimal Task builder T() with `profile` removed (design 4.1). */
const RT = (id, over = {}) => {
  const { profile: _noProfile, ...task } = T(id, over);
  return task;
};

test("the core guard refuses a guard root configured as a protected location", async () => {
  const projectRoot = path.resolve(os.tmpdir(), "ps-roleless-project");
  const guardRoot = path.resolve(os.tmpdir(), "ps-roleless-guard");
  const hiddenInProject = path.join(projectRoot, ".ps-guard");

  const h = createHarness({
    directory: projectRoot,
    projectRoot,
    dataDirs: { hiddenDirs: [guardRoot, hiddenInProject], guardRoot },
  });
  const runId = await startRun(h, [RT("w"), RT("b")]);
  const w = sidOf(h, runId, "w");

  // An ordinary workspace file is writable.
  assert.equal(
    h.core.guard(w, "write", { filePath: path.join(projectRoot, "src", "a.js") }).allow,
    true,
    "a project file is writable",
  );

  // The guard root is not, for any mutating tool.
  for (const tool of ["write", "edit", "delete"]) {
    const verdict = h.core.guard(w, tool, { filePath: path.join(guardRoot, "supervisor.mjs") });
    assert.equal(verdict.allow, false, `${tool} of a guard file must be refused`);
  }
  assert.match(
    h.core.guard(w, "write", { filePath: path.join(guardRoot, "supervisor.mjs") }).reason,
    /protected location/,
    "the refusal says why",
  );

  // A protected directory inside the project is refused too (the guard, not the workspace, decides).
  assert.equal(
    h.core.guard(w, "write", { filePath: path.join(hiddenInProject, "policy.json") }).allow,
    false,
    "a hidden directory is not writable",
  );

  // bash cannot reach the guard root.
  assert.equal(
    h.core.guard(w, "bash", { command: `cat ${path.join(guardRoot, "supervisor.mjs")}` }).allow,
    false,
    "a bash command naming the guard root is refused",
  );
});

test("a guardRoot passed only as dataDirs.guardRoot is protected by the core guard", async () => {
  const projectRoot = path.resolve(os.tmpdir(), "ps-roleless-project-2");
  const guardRoot = path.resolve(os.tmpdir(), "ps-roleless-guard-2");

  const h = createHarness({ directory: projectRoot, projectRoot, dataDirs: { guardRoot } });
  const runId = await startRun(h, [RT("w"), RT("b")]);
  const w = sidOf(h, runId, "w");

  assert.equal(
    h.core.guard(w, "write", { filePath: path.join(guardRoot, "supervisor.mjs") }).allow,
    false,
    "dataDirs.guardRoot must be honored without listing it in hiddenDirs",
  );
  assert.equal(
    h.core.guard(w, "bash", { command: `cat ${path.join(guardRoot, "supervisor.mjs")}` }).allow,
    false,
    "dataDirs.guardRoot must be honored by the bash check too",
  );
});

// ===========================================================================
// static agent config audit
// ===========================================================================

/**
 * Minimal frontmatter reader: top-level `key:` scalars and one level of `key:` children
 * (exactly two spaces). Nested blocks such as `permission.bash:` are ignored, which is what
 * this audit needs. No YAML dependency.
 */
function parseFrontmatter(text, name) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(match, `${name} must start with YAML frontmatter`);
  const sections = new Map();
  const scalars = new Map();
  let current = null;
  const unquote = (value) => value.replace(/^["'](.*)["']$/, "$1").trim();

  for (const line of match[1].split(/\r?\n/)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const top = /^([^:\s][^:]*):\s*(.*)$/.exec(line);
    if (top) {
      const key = unquote(top[1]);
      const rest = top[2].trim();
      if (rest === "") {
        current = new Map();
        sections.set(key, current);
      } else {
        current = null;
        scalars.set(key, unquote(rest));
      }
      continue;
    }
    const child = /^ {2}([^:\s][^:]*):\s*(.*)$/.exec(line);
    if (child && current) current.set(unquote(child[1]), unquote(child[2]));
  }
  return { sections, scalars, raw: match[1] };
}

const PS_TOOLS = ["ps_plan", "ps_start", "ps_wait", "ps_control", "ps_view", "ps_report", "ps_ask"];

/** True when the frontmatter allows `tool` through either the tools map or the permission map. */
function allowsTool(frontmatter, tool) {
  const tools = frontmatter.sections.get("tools") ?? new Map();
  const permission = frontmatter.sections.get("permission") ?? new Map();
  return (
    tools.get("ps_*") === "true" ||
    permission.get("ps_*") === "allow" ||
    tools.get(tool) === "true" ||
    permission.get(tool) === "allow"
  );
}

test("agent config audit: no role-restricting deny remains and every agent keeps the ps_* tools", () => {
  const verifier = parseFrontmatter(fs.readFileSync(path.join(AGENTS_DIR, "verifier.md"), "utf8"), "verifier.md");
  const worker = parseFrontmatter(
    fs.readFileSync(path.join(AGENTS_DIR, "Parallel-Worker.md"), "utf8"),
    "Parallel-Worker.md",
  );
  const sisyphus = parseFrontmatter(
    fs.readFileSync(path.join(AGENTS_DIR, "Parallel-Sisyphus.md"), "utf8"),
    "Parallel-Sisyphus.md",
  );

  // verifier: edit is no longer disabled (independence comes from the snapshot, design 5).
  assert.notEqual(verifier.sections.get("tools")?.get("edit"), "false", "verifier.md must not disable edit");
  assert.notEqual(verifier.sections.get("permission")?.get("edit"), "deny", "verifier.md must not deny edit");

  // Parallel-Worker: the task deny is gone (design 5).
  assert.notEqual(worker.sections.get("permission")?.get("task"), "deny", "Parallel-Worker.md must not deny task");
  assert.notEqual(worker.sections.get("tools")?.get("task"), "false", "Parallel-Worker.md must not disable task");

  // Parallel-Sisyphus: edit / write / task are all allowed (design 5).
  for (const key of ["edit", "write", "task"]) {
    assert.notEqual(
      sisyphus.sections.get("permission")?.get(key),
      "deny",
      `Parallel-Sisyphus.md must not deny ${key}`,
    );
    assert.notEqual(
      sisyphus.sections.get("tools")?.get(key),
      "false",
      `Parallel-Sisyphus.md must not disable ${key}`,
    );
  }

  // All three keep the whole ps_* surface (design 3.2).
  for (const [name, frontmatter] of [
    ["verifier.md", verifier],
    ["Parallel-Worker.md", worker],
    ["Parallel-Sisyphus.md", sisyphus],
  ]) {
    for (const tool of PS_TOOLS) {
      assert.ok(allowsTool(frontmatter, tool), `${name} must allow ${tool}`);
    }
  }
});
