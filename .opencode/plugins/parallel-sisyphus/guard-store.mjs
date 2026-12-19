// Parallel-Sisyphus v2 - guard store (5.24.16 / 5.24.17 follow-up).
//
// The orchestrator sometimes has to create guard code OUTSIDE the project workspace (a supervisor wrapper,
// a pre-commit gate, a policy file next to it). Those files are the thing that enforces the rules, so a child
// must never be able to rewrite them. This store is the single decision point:
//
//   - guardRoot lives outside projectRoot (enforced at construction);
//   - every path equal to or under guardRoot is refused for writing, and any absolute bash mention is refused;
//   - paths under projectRoot are writable; anything else is refused;
//   - guard files and the policy are pinned by SHA-256 in a manifest that `load()` verifies once.
//
// Manifest schema (`guard-manifest.json`, or the `manifestPath` option):
//
//   {
//     "version": 1,
//     "guardRoot": "<optional absolute path, must match the configured guardRoot>",
//     "policy": "policy.json",              // optional: path relative to guardRoot, MUST also be in `files`
//     "files": { "guard.mjs": "<sha256 hex>", "policy.json": "<sha256 hex>" }
//   }
//
// `policy` may also be an inline object; a file is preferred because it is hash-pinned like the guard code.
// A missing, unreadable, changed or deleted pinned file fails `load()` with `guard_hash_mismatch`, and the
// store stays unloaded. Assertions keep working on the path rules (they never depend on the manifest), so a
// caller that wants fail-closed behaviour must check `loaded()` / `error()` after `load()`.
//
// Known limits (same threat model as scope.mjs 5.24.16):
//   - junctions / symlinks / hard links are not resolved;
//   - Windows 8.3 short names and `\\?\UNC\...` shares are not expanded;
//   - assertBash is a heuristic over shell text: it catches a literal guardRoot mention and absolute paths in
//     tokens, not obfuscation through variables, base64 or command substitution.
//
// Pure Node built-ins only: no dependency, no state on disk besides the manifest the caller already wrote.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const GUARD_MANIFEST_NAME = "guard-manifest.json";

const SHA256_HEX = /^(?:sha256:)?([0-9a-fA-F]{64})$/;
const nonEmptyString = (v) => typeof v === "string" && v.trim() !== "";
const platformOf = (p) => p ?? process.platform;
const isWin = (p) => platformOf(p) === "win32";
const fold = (s, p) => (isWin(p) ? s.toLowerCase() : s);

/**
 * Absolute path -> { anchor, segs } with `.` / `..` resolved and case folded on win32.
 * anchor: "/" | "//" (UNC) | "c:" (drive). Returns null for a relative path, a drive-relative `C:foo`,
 * an embedded NUL, a Windows alternate-data-stream segment, or a `\\?\UNC\...` share.
 */
function canonicalPath(raw, platform) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("\0")) return null;
  let text = trimmed.replace(/\\/g, "/");
  if (isWin(platform) && /^\/\/[?.]\//.test(text)) text = text.slice(4); // \\?\C:\x -> C:\x

  let anchor = null;
  let rest = text;
  const drive = /^([A-Za-z]):(?:\/|$)/.exec(text);
  if (drive) {
    anchor = fold(`${drive[1]}:`, platform);
    rest = text.slice(2);
  } else if (text.startsWith("//")) {
    anchor = "//";
    rest = text.slice(2);
  } else if (text.startsWith("/")) {
    anchor = "/";
    rest = text.slice(1);
  } else {
    return null;
  }

  const segs = [];
  for (let seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      segs.pop();
      continue;
    }
    if (isWin(platform)) {
      if (seg.includes(":")) return null; // NTFS alternate data stream
      seg = seg.replace(/[. ]+$/, ""); // Windows ignores trailing dots and spaces
      if (seg === "") continue;
    }
    segs.push(fold(seg, platform));
  }
  return { anchor, segs };
}

const samePath = (a, b) =>
  Boolean(a && b) && a.anchor === b.anchor && a.segs.length === b.segs.length && a.segs.every((seg, i) => seg === b.segs[i]);

/** True when `child` is `parent` itself or lies below it. Both must already be folded to the same case. */
function isUnder(child, parent) {
  if (!child || !parent || child.anchor !== parent.anchor) return false;
  if (child.segs.length < parent.segs.length) return false;
  return parent.segs.every((seg, i) => seg === child.segs[i]);
}

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function storeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * @param {object} options
 * @param {string} options.projectRoot absolute workspace root (writable)
 * @param {string} options.guardRoot absolute guard root outside projectRoot (never writable)
 * @param {string} [options.manifestPath] defaults to `<guardRoot>/guard-manifest.json`
 * @param {string} [options.platform] defaults to process.platform (tests may pin "win32")
 */
export function createGuardStore(options = {}) {
  const platform = platformOf(options.platform);
  const { projectRoot, guardRoot } = options;

  if (!nonEmptyString(projectRoot)) throw storeError("project_root_required", "createGuardStore needs an absolute projectRoot");
  if (!nonEmptyString(guardRoot)) throw storeError("guard_root_required", "createGuardStore needs an absolute guardRoot");

  const project = canonicalPath(projectRoot, platform);
  const guard = canonicalPath(guardRoot, platform);
  if (project === null) throw storeError("project_root_must_be_absolute", `projectRoot must be absolute: ${projectRoot}`);
  if (guard === null) throw storeError("guard_root_must_be_absolute", `guardRoot must be absolute: ${guardRoot}`);
  if (project.segs.length === 0) throw storeError("project_root_must_not_be_filesystem_root", "projectRoot must not be a filesystem root");
  if (guard.segs.length === 0) throw storeError("guard_root_must_not_be_filesystem_root", "guardRoot must not be a filesystem root");
  // Requirement: the guard must live outside the workspace. Equal paths count as "inside".
  if (isUnder(guard, project)) throw storeError("guard_root_inside_project", `guardRoot must be outside projectRoot: ${guardRoot}`);
  // An ancestor guardRoot would put every project file under guard protection; that is a broken setup, not a policy.
  if (isUnder(project, guard)) throw storeError("guard_root_contains_project", `guardRoot must not contain projectRoot: ${guardRoot}`);

  const manifestPath = nonEmptyString(options.manifestPath) ? path.resolve(options.manifestPath) : path.join(guardRoot, GUARD_MANIFEST_NAME);

  /** Manifest + policy, loaded once. Empty until a successful `load()`. */
  let state = Object.freeze({
    loaded: false,
    error: null,
    detail: null,
    manifestHash: null,
    files: Object.freeze([]),
    policy: null,
    manifest: null,
  });

  const toCanonical = (raw) => {
    const direct = canonicalPath(raw, platform);
    if (direct !== null) return direct;
    if (typeof raw !== "string") return null;
    const text = raw.trim();
    if (text === "" || text.includes("\0") || text.startsWith("~")) return null;
    return canonicalPath(path.resolve(projectRoot, text), platform);
  };

  const fail = (code, detail, extras = {}) => {
    state = Object.freeze({
      loaded: false,
      error: code,
      detail: detail ?? null,
      manifestHash: null, // a failed verification never yields a trusted hash; the raw value stays in the result only
      files: Object.freeze([]),
      policy: null,
      manifest: null,
    });
    return {
      ok: false,
      error: code,
      ...(detail ? { detail } : {}),
      ...(extras.manifestHash ? { hash: extras.manifestHash } : {}),
    };
  };

  /**
   * Read the manifest, verify every pinned SHA-256, parse the policy into memory and freeze it.
   * Never throws: a bad manifest or a changed file is reported as `{ ok: false, error }`.
   */
  const load = () => {
    let raw;
    try {
      raw = fs.readFileSync(manifestPath);
    } catch (err) {
      return fail("manifest_missing", `${manifestPath}: ${err.code ?? err.message}`);
    }
    const manifestHash = sha256(raw);
    let manifest;
    try {
      manifest = JSON.parse(raw.toString("utf8"));
    } catch {
      return fail("manifest_invalid", `${manifestPath} is not valid JSON`, { manifestHash });
    }
    if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
      return fail("manifest_invalid", "manifest must be a JSON object", { manifestHash });
    }
    if (manifest.version !== undefined && manifest.version !== 1) {
      return fail("manifest_invalid", `unsupported manifest version: ${String(manifest.version)}`, { manifestHash });
    }
    if (manifest.guardRoot !== undefined) {
      const declared = canonicalPath(manifest.guardRoot, platform);
      if (declared === null || !samePath(declared, guard)) {
        return fail("guard_root_mismatch", `manifest guardRoot does not match ${guardRoot}`, { manifestHash });
      }
    }

    const files = manifest.files;
    if (files === null || typeof files !== "object" || Array.isArray(files) || Object.keys(files).length === 0) {
      return fail("manifest_invalid", "files must be a non-empty object of relative path -> sha256", { manifestHash });
    }

    const entries = [];
    for (const [rawRel, expectedRaw] of Object.entries(files)) {
      const hashMatch = typeof expectedRaw === "string" ? SHA256_HEX.exec(expectedRaw.trim()) : null;
      if (hashMatch === null) {
        return fail("manifest_invalid", `bad sha256 for manifest entry: ${rawRel}`, { manifestHash });
      }
      const rel = String(rawRel).replace(/\\/g, "/").replace(/^\.\//, "");
      if (rel === "" || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) {
        return fail("manifest_invalid", `manifest entry must be relative to guardRoot: ${rawRel}`, { manifestHash });
      }
      const abs = path.resolve(guardRoot, rel);
      const canon = canonicalPath(abs, platform);
      if (canon === null || !isUnder(canon, guard)) {
        return fail("manifest_invalid", `manifest entry escapes guardRoot: ${rawRel}`, { manifestHash });
      }
      entries.push({ rel, abs, expected: hashMatch[1].toLowerCase(), bytes: null });
    }

    for (const entry of entries) {
      let bytes;
      try {
        bytes = fs.readFileSync(entry.abs);
      } catch (err) {
        return fail("guard_hash_mismatch", `pinned file is missing: ${entry.rel}`, { manifestHash });
      }
      if (sha256(bytes) !== entry.expected) {
        return fail("guard_hash_mismatch", `pinned file changed: ${entry.rel}`, { manifestHash });
      }
      entry.bytes = bytes;
    }

    let policy = null;
    if (manifest.policy !== undefined) {
      if (typeof manifest.policy === "string") {
        const policyRel = manifest.policy.replace(/\\/g, "/").replace(/^\.\//, "");
        const entry = entries.find((candidate) => candidate.rel === policyRel);
        if (entry === undefined) {
          return fail("manifest_invalid", `policy file is not hash-pinned in files: ${manifest.policy}`, { manifestHash });
        }
        try {
          policy = JSON.parse(entry.bytes.toString("utf8"));
        } catch {
          return fail("manifest_invalid", `policy is not valid JSON: ${policyRel}`, { manifestHash });
        }
      } else if (manifest.policy !== null && typeof manifest.policy === "object" && !Array.isArray(manifest.policy)) {
        policy = manifest.policy;
      } else {
        return fail("manifest_invalid", "policy must be a relative path or an object", { manifestHash });
      }
    }

    const filesView = Object.freeze(entries.map((entry) => Object.freeze({ rel: entry.rel, path: entry.abs, hash: entry.expected })));
    state = Object.freeze({
      loaded: true,
      error: null,
      detail: null,
      manifestHash,
      files: filesView,
      policy: deepFreeze(policy),
      manifest: deepFreeze(manifest),
    });
    return { ok: true, hash: manifestHash, files: filesView, policy: state.policy };
  };

  /** Is this path the guard root or inside it? Relative paths resolve against projectRoot. */
  const isGuardPath = (absPath) => {
    const canon = toCanonical(absPath);
    return canon !== null && isUnder(canon, guard);
  };

  /**
   * May a task write this path?
   * @returns {{ ok: true } | { ok: false, error: "guard_path_denied" | "outside_workspace" }}
   */
  const assertWritable = (absPath) => {
    const canon = toCanonical(absPath);
    if (canon === null) return { ok: false, error: "outside_workspace" }; // unresolvable: never writable
    if (isUnder(canon, guard)) return { ok: false, error: "guard_path_denied" };
    if (!isUnder(canon, project)) return { ok: false, error: "outside_workspace" };
    return { ok: true };
  };

  /**
   * May a task run this shell command? Conservative text check: a literal guardRoot mention, an absolute path
   * token that resolves under guardRoot, or any absolute path outside projectRoot is refused.
   * @returns {{ ok: true } | { ok: false, error: "guard_path_denied" | "outside_workspace" }}
   */
  const assertBash = (command) => {
    if (typeof command !== "string" || command.trim() === "") return { ok: true };
    if (command.includes("\0")) return { ok: false, error: "guard_path_denied" };

    const haystack = fold(command, platform);
    const rootWithoutTrailing = guardRoot.replace(/[\\/]+$/, "");
    for (const base of [guardRoot, rootWithoutTrailing]) {
      if (!nonEmptyString(base)) continue;
      for (const form of [base, base.replace(/\\/g, "/"), base.replace(/\//g, "\\")]) {
        const needle = fold(form, platform);
        if (needle !== "" && haystack.includes(needle)) return { ok: false, error: "guard_path_denied" };
      }
    }

    for (const token of command.split(/[\s;|&<>()"'`=,]+/)) {
      if (token === "") continue;
      // `../guard/x`: relative escape that lands in (or outside) the workspace, resolved against projectRoot.
      const relativeEscape = /^\.\.[\\/]/.test(token);
      const canon = relativeEscape
        ? canonicalPath(path.resolve(projectRoot, token), platform)
        : canonicalPath(token, platform);
      if (canon === null) continue;
      if (isUnder(canon, guard)) return { ok: false, error: "guard_path_denied" };
      if (!isUnder(canon, project)) return { ok: false, error: "outside_workspace" };
    }
    return { ok: true };
  };

  return {
    projectRoot,
    guardRoot,
    manifestPath,
    load,
    isGuardPath,
    assertWritable,
    assertBash,
    /** SHA-256 of the manifest bytes read by the last successful `load()`, else null. */
    hash: () => state.manifestHash,
    /** Pinned guard files: [{ rel, path, hash }] (empty until loaded). */
    files: () => state.files,
    /** Policy parsed once by `load()` and frozen; asserts never re-read it. */
    policy: () => state.policy,
    manifest: () => state.manifest,
    loaded: () => state.loaded,
    error: () => state.error,
    detail: () => state.detail,
  };
}
