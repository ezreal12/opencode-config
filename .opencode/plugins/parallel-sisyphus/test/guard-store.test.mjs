// Guard store: the guard code lives outside the workspace and is pinned by SHA-256.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createGuardStore, GUARD_MANIFEST_NAME } from "../guard-store.mjs";

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

/** A throwaway workspace + a sibling guard root that holds one guard file, one policy and the manifest. */
function fixture(t, { manifest = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ps-guard-"));
  const projectRoot = path.join(root, "project");
  const guardRoot = path.join(root, "guard");
  fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
  fs.mkdirSync(guardRoot, { recursive: true });

  const projectFile = path.join(projectRoot, "src", "app.js");
  fs.writeFileSync(projectFile, "export const answer = 42;\n");

  const guardBytes = "export const guard = true;\n";
  const guardFile = path.join(guardRoot, "guard.mjs");
  fs.writeFileSync(guardFile, guardBytes);

  const policy = { version: 1, rules: ["guard-code-is-read-only"] };
  const policyFile = path.join(guardRoot, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify(policy));

  const manifestPath = path.join(guardRoot, GUARD_MANIFEST_NAME);
  if (manifest) {
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          version: 1,
          policy: "policy.json",
          files: {
            "guard.mjs": sha256(Buffer.from(guardBytes)),
            "policy.json": sha256(fs.readFileSync(policyFile)),
          },
        },
        null,
        2,
      ),
    );
  }

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createGuardStore({ projectRoot, guardRoot });
  return { root, projectRoot, guardRoot, projectFile, guardFile, guardBytes, policyFile, policy, manifestPath, store };
}

// ---------------------------------------------------------------- path rules

test("a project file is writable", (t) => {
  const { store, projectFile } = fixture(t);
  assert.deepEqual(store.assertWritable(projectFile), { ok: true });
  assert.deepEqual(store.assertWritable("src/app.js"), { ok: true }, "a relative path resolves against projectRoot");
  assert.equal(store.isGuardPath(projectFile), false);
});

test("a guard file is denied, and so is the guard root itself", (t) => {
  const { store, guardFile, guardRoot } = fixture(t);
  assert.deepEqual(store.assertWritable(guardFile), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertWritable(guardRoot), { ok: false, error: "guard_path_denied" });
  assert.equal(store.isGuardPath(guardFile), true);
  assert.equal(store.isGuardPath(guardRoot), true);
  assert.equal(store.isGuardPath(path.join(guardRoot, "not-created-yet.mjs")), true, "containment, not existence");
});

test("a file outside the project is denied", (t) => {
  const { store, root } = fixture(t);
  const outside = path.join(root, "elsewhere.txt");
  fs.writeFileSync(outside, "x");
  assert.deepEqual(store.assertWritable(outside), { ok: false, error: "outside_workspace" });
  assert.deepEqual(store.assertWritable(os.tmpdir()), { ok: false, error: "outside_workspace" });
  assert.equal(store.isGuardPath(outside), false);
});

test("separators are normalized and win32 compares case-insensitively", (t) => {
  const { store, guardFile } = fixture(t);
  const forward = guardFile.replace(/\\/g, "/");
  assert.deepEqual(store.assertWritable(forward), { ok: false, error: "guard_path_denied" }, "slash form");
  if (process.platform === "win32") {
    assert.deepEqual(store.assertWritable(guardFile.toUpperCase()), { ok: false, error: "guard_path_denied" }, "case form");
  }
});

test("a guardRoot inside (or equal to) the projectRoot is refused at construction", (t) => {
  const { projectRoot } = fixture(t);
  const inside = path.join(projectRoot, ".guard");
  assert.throws(
    () => createGuardStore({ projectRoot, guardRoot: inside }),
    (err) => err.code === "guard_root_inside_project",
  );
  assert.throws(
    () => createGuardStore({ projectRoot, guardRoot: projectRoot }),
    (err) => err.code === "guard_root_inside_project",
  );
});

// ---------------------------------------------------------------- bash rules

test("bash: a guard path, a guardRoot mention and an outside absolute path are denied", (t) => {
  const { store, root, projectRoot, guardFile, guardRoot } = fixture(t);
  assert.deepEqual(store.assertBash(`cat ${guardFile}`), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertBash(`cd ${guardRoot} && ls`), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertBash(`cat ${guardFile.replace(/\\/g, "/")}`), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertBash("cat ../guard/guard.mjs"), { ok: false, error: "guard_path_denied" });
  assert.deepEqual(store.assertBash(`cp x ${path.join(root, "elsewhere.txt")}`), { ok: false, error: "outside_workspace" });
  assert.deepEqual(store.assertBash(`node ${path.join(projectRoot, "src", "app.js")}`), { ok: true });
  assert.deepEqual(store.assertBash("npm test"), { ok: true });
  assert.deepEqual(store.assertBash(""), { ok: true });
});

// ---------------------------------------------------------------- manifest load

test("a clean manifest loads, pins the files and holds the policy in memory", (t) => {
  const { store, manifestPath, guardFile, policyFile, policy } = fixture(t);
  assert.equal(store.hash(), null, "nothing loaded yet");
  const result = store.load();
  assert.equal(result.ok, true);
  assert.equal(store.loaded(), true);
  assert.equal(store.error(), null);
  assert.equal(store.manifestPath, manifestPath);
  assert.match(store.hash(), /^[0-9a-f]{64}$/);
  assert.equal(store.hash(), sha256(fs.readFileSync(manifestPath)), "manifest hash is the raw manifest SHA-256");
  assert.deepEqual(store.policy(), policy);
  assert.equal(store.files().length, 2);
  assert.ok(store.files().some((entry) => entry.rel === "guard.mjs" && entry.path === guardFile));
  assert.ok(store.files().some((entry) => entry.rel === "policy.json" && entry.path === policyFile));
  assert.equal(store.manifest().version, 1);
  assert.throws(() => {
    store.policy().rules.push("tampered");
  }, "the loaded policy is frozen");
});

test("a changed guard file fails load with guard_hash_mismatch", (t) => {
  const { store, guardFile } = fixture(t);
  assert.equal(store.load().ok, true, "precondition: clean load");
  fs.appendFileSync(guardFile, "// rewritten by a child\n");
  const result = store.load();
  assert.equal(result.ok, false);
  assert.equal(result.error, "guard_hash_mismatch");
  assert.equal(store.loaded(), false);
  assert.equal(store.error(), "guard_hash_mismatch");
  assert.match(store.detail(), /guard\.mjs/);
  assert.equal(store.hash(), null, "a failed load exposes no trusted hash");
});

test("a changed policy file fails load with guard_hash_mismatch", (t) => {
  const { store, policyFile } = fixture(t);
  assert.equal(store.load().ok, true);
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, rules: [] }));
  const result = store.load();
  assert.equal(result.ok, false);
  assert.equal(result.error, "guard_hash_mismatch");
  assert.match(store.detail(), /policy\.json/);
});

test("a deleted pinned file fails load with guard_hash_mismatch", (t) => {
  const { store, guardFile } = fixture(t);
  fs.rmSync(guardFile);
  const result = store.load();
  assert.equal(result.ok, false);
  assert.equal(result.error, "guard_hash_mismatch");
  assert.match(store.detail(), /missing/);
});

test("the policy is not re-read after load", (t) => {
  const { store, policyFile, policy } = fixture(t);
  assert.equal(store.load().ok, true);
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, rules: ["changed-after-load"] }));
  assert.deepEqual(store.policy(), policy, "the in-memory policy is the loaded one");
  assert.deepEqual(store.assertWritable("src/app.js"), { ok: true }, "asserts still use memory only");
});

test("a missing manifest reports manifest_missing", (t) => {
  const { store } = fixture(t, { manifest: false });
  const result = store.load();
  assert.equal(result.ok, false);
  assert.equal(result.error, "manifest_missing");
  assert.equal(store.loaded(), false);
});
