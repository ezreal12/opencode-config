// Parallel-Sisyphus v2 - path scope helpers (design 5.10, 5.24.7, 5.24.16, 5.24.17).
//
// Pure, dependency-free. The core, the guard and the plan inheritance all use THESE functions, so a path
// is judged the same way everywhere.
//
// Rules (5.24.17):
//   - patterns and paths become project-root-relative, `/` separated;
//   - `..`, `~` and absolute paths outside the project root are refused (normalizeRel -> null);
//   - Windows compares case-insensitively (platform === "win32" only), POSIX stays case sensitive;
//   - prefixes are compared by path SEGMENT, never by string (src/foobar/** is outside src/foo/**).
//
// Known limits (out of scope, same as the design's threat model 5.24.16):
//   - junctions / symlinks / hard links are not resolved (a link inside the root can point outside it);
//   - Windows 8.3 short names (PROGRA~1) and `\\?\UNC\...` shares are not expanded;
//   - NTFS alternate data streams (`file:stream`) and trailing dots or spaces are refused on win32.

const GLOB_CHARS = /[*?[]/;

const platformOf = (platform) => platform ?? process.platform;
const isWin = (platform) => platformOf(platform) === "win32";

/** Lower-case only on win32, so comparison keys are equal for names Windows treats as equal. */
export function foldCase(p, platform) {
  const s = String(p ?? "");
  return isWin(platform) ? s.toLowerCase() : s;
}

/**
 * Split a slash-converted path into { anchor, segments }.
 * anchor: null (relative) | "/" | "//" (UNC) | "c:" (drive; letter lower-cased).
 * Returns null for shapes we refuse (a drive-relative `C:foo`).
 */
function parseAnchor(raw, platform) {
  let s = String(raw).replace(/\\/g, "/");
  if (isWin(platform) && /^\/\/[?.]\/[A-Za-z]:/.test(s)) s = s.slice(4); // \\?\C:\x  ->  C:\x
  const drive = /^([A-Za-z]):(.*)$/.exec(s);
  if (drive) {
    if (drive[2] !== "" && !drive[2].startsWith("/")) return null;
    return { anchor: `${drive[1].toLowerCase()}:`, rest: drive[2] };
  }
  if (s.startsWith("//")) return { anchor: "//", rest: s.slice(2) };
  if (s.startsWith("/")) return { anchor: "/", rest: s.slice(1) };
  return { anchor: null, rest: s };
}

/** Segments of `rest` with "" and "." removed. Returns null when ".." is present (refused) . */
function cleanSegments(rest) {
  const out = [];
  for (const seg of rest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    out.push(seg);
  }
  return out;
}

function windowsSegmentOk(seg) {
  return !(/[. ]$/.test(seg) || seg.includes(":"));
}

/**
 * Project-root-relative form of a path or pattern, or null when it must be refused.
 * The original case is kept; compare with foldCase().
 * @param {string} p path or glob pattern, `\` or `/` separated
 * @param {string} [projectRoot] absolute project root (needed only to accept absolute `p`)
 * @param {string} [platform] defaults to process.platform
 * @returns {string|null} e.g. "src/foo/**", or "." for the project root itself
 */
export function normalizeRel(p, projectRoot, platform) {
  if (typeof p !== "string" || p.trim() === "" || p.includes("\0")) return null;
  const trimmed = p.trim();
  if (trimmed.startsWith("~")) return null;
  const parsed = parseAnchor(p, platform);
  if (parsed === null) return null;
  const segs = cleanSegments(parsed.rest);
  if (segs === null) return null;
  if (segs.includes("~")) return null;
  if (isWin(platform) && !segs.every(windowsSegmentOk)) return null;

  let rel = segs;
  if (parsed.anchor !== null) {
    if (typeof projectRoot !== "string" || projectRoot.trim() === "") return null;
    const rootParsed = parseAnchor(projectRoot, platform);
    if (rootParsed === null || rootParsed.anchor === null) return null;
    const rootSegs = cleanSegments(rootParsed.rest);
    if (rootSegs === null) return null;
    const fold = (s) => foldCase(s, platform);
    if (fold(rootParsed.anchor) !== fold(parsed.anchor)) return null;
    if (segs.length < rootSegs.length) return null;
    for (let i = 0; i < rootSegs.length; i += 1) if (fold(segs[i]) !== fold(rootSegs[i])) return null;
    rel = segs.slice(rootSegs.length);
  }
  return rel.length === 0 ? "." : rel.join("/");
}

/** Leading segments without glob characters, and whether any glob segment follows. "." has none. */
function fixedPrefix(key) {
  const segs = key === "." ? [] : key.split("/");
  const fixed = [];
  for (const seg of segs) {
    if (GLOB_CHARS.test(seg)) return { fixed, hasGlob: true };
    fixed.push(seg);
  }
  return { fixed, hasGlob: false };
}

const isSegmentPrefix = (a, b) => a.length <= b.length && a.every((seg, i) => seg === b[i]);

/**
 * Is every path matched by `childPattern` also matched by `parentPattern`? Conservative (5.24.7):
 *   - equal after normalization, or
 *   - parent is `**`, or
 *   - parent is `dir/**` (dir has no wildcard) and the child's fixed prefix lies under dir, segment by segment.
 * Anything unusable (null after normalization) is "not contained". The bare directory `src/foo` is NOT inside
 * `src/foo/**` (the glob does not match the directory entry itself).
 */
export function patternContains(parentPattern, childPattern, projectRoot, platform) {
  const np = normalizeRel(parentPattern, projectRoot, platform);
  const nc = normalizeRel(childPattern, projectRoot, platform);
  if (np === null || nc === null) return false;
  const kp = foldCase(np, platform);
  const kc = foldCase(nc, platform);
  if (kp === kc) return true;
  if (kp === "**") return true;
  if (!kp.endsWith("/**")) return false;
  const dir = kp.slice(0, -3).split("/");
  if (dir.some((seg) => GLOB_CHARS.test(seg))) return false;
  const { fixed, hasGlob } = fixedPrefix(kc);
  if (!isSegmentPrefix(dir, fixed)) return false;
  return hasGlob || fixed.length > dir.length;
}

function globRegex(glob) {
  const g = String(glob).replace(/\\/g, "/");
  let source = "";
  for (let i = 0; i < g.length;) {
    if (g.startsWith("**/", i)) { source += "(?:.*/)?"; i += 3; }
    else if (g.startsWith("**", i)) { source += ".*"; i += 2; }
    else if (g[i] === "*") { source += "[^/]*"; i += 1; }
    else { source += g[i].replace(/[.+^${}()|[\]\\?]/g, "\\$&"); i += 1; }
  }
  return new RegExp(`^${source}$`, "s");
}

/**
 * Glob match on already-normalized text: `**` crosses directories, `*` does not, `?` and `[` are literal
 * (as in the v1 core). `**` followed by `/` may also match zero directories (`src/**` + `/a.js` matches `src/a.js`).
 */
export function globMatch(glob, path) {
  return globRegex(glob).test(String(path).replace(/\\/g, "/"));
}

/** Guard helper: is the concrete `path` inside one of the `patterns`? Unusable path or pattern never matches. */
export function pathInScope(path, patterns, projectRoot, platform) {
  const np = normalizeRel(path, projectRoot, platform);
  if (np === null || !Array.isArray(patterns)) return false;
  const key = foldCase(np, platform);
  return patterns.some((pattern) => {
    const n = normalizeRel(pattern, projectRoot, platform);
    return n !== null && globMatch(foldCase(n, platform), key);
  });
}

/**
 * Conservative overlap test for two scope lists (5.4): true when one pattern's fixed directory prefix
 * contains the other's, compared by segment. An unusable pattern counts as overlapping everything.
 */
export function scopesOverlap(a, b, projectRoot, platform) {
  const prefixes = (list) => (list ?? []).map((pattern) => {
    const n = normalizeRel(pattern, projectRoot, platform);
    return n === null ? null : fixedPrefix(foldCase(n, platform)).fixed;
  });
  const pa = prefixes(a);
  const pb = prefixes(b);
  return pa.some((x) => pb.some((y) => x === null || y === null || isSegmentPrefix(x, y) || isSegmentPrefix(y, x)));
}

/** Resolve `.`/`..` and fold case; keeps "..": above-the-anchor attempts simply stay at the anchor. */
function resolveAbs(raw, platform) {
  const parsed = parseAnchor(raw, platform);
  if (parsed === null) return null;
  const segs = [];
  for (const seg of parsed.rest.split("/")) {
    const clean = isWin(platform) ? seg.replace(/[. ]+$/, "") : seg;
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { segs.pop(); continue; }
    if (clean === "") continue;
    segs.push(foldCase(clean, platform));
  }
  return { anchor: parsed.anchor === null ? null : foldCase(parsed.anchor, platform), segs };
}

const DB_FILE = /opencode[^/]*\.db/;

/**
 * Paths a PS child must never read (5.24.16): the journal dir, the OpenCode data dir (both resolved and
 * passed in by the caller) and any `*opencode.db*` file. Absolute paths; `.`/`..` are resolved first.
 * A relative path can only be caught by the database-file rule. A repo script such as
 * `scripts/parallel-sisyphus.ps1` is never secret.
 */
export function isSecretPath(absPath, { journalDir, dataDir, hiddenDirs } = {}, platform) {
  if (typeof absPath !== "string" || absPath === "") return false;
  if (absPath.includes("\0")) return true;
  const target = resolveAbs(absPath, platform);
  if (target === null) return true; // `C:foo` style: cannot be judged, refuse
  if (DB_FILE.test(target.segs.join("/"))) return true;
  // hiddenDirs: extra folders or single files a child must not read (the E2E harness lists the plugin copy that sits inside its seed project)
  for (const dir of [journalDir, dataDir, ...(Array.isArray(hiddenDirs) ? hiddenDirs : [])]) {
    if (typeof dir !== "string" || dir.trim() === "") continue;
    const base = resolveAbs(dir, platform);
    if (base === null || base.anchor === null || base.segs.length === 0) continue; // never treat a filesystem root as secret
    if (base.anchor === target.anchor && isSegmentPrefix(base.segs, target.segs)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------
// oh-my-openagent's environment prefix (F1-3)
// ---------------------------------------------------------------------------------------------------------------
//
// omO's `non-interactive-env` hook (dist/index.js NON_INTERACTIVE_ENV ~105693, buildEnvPrefix ~83802, hook ~105731)
// runs in tool.execute.before BEFORE this plugin and puts `<prefix> ` in front of every bash command that contains `git`:
//   powershell  $env:CI='true'; $env:DEBIAN_FRONTEND='noninteractive'; ... ;
//   unix        export CI=true DEBIAN_FRONTEND=noninteractive ... ;
//   csh         setenv CI true; setenv DEBIAN_FRONTEND noninteractive; ... ;
//   cmd         set CI="true" && set DEBIAN_FRONTEND="noninteractive" && ... &&
// The prefix contains `;` / `&&`, so every allow rule of a read/verify profile failed. This function removes it again.
// Strict on purpose: only assignments of the exact variables and values omO writes are removed, up to the first token
// that is anything else. `$env:GIT_SSH_COMMAND='x'; git push` keeps its assignment and stays refused.

export const OMO_NON_INTERACTIVE_ENV = Object.freeze({
  CI: "true",
  DEBIAN_FRONTEND: "noninteractive",
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  GIT_EDITOR: ":",
  EDITOR: ":",
  VISUAL: "",
  GIT_SEQUENCE_EDITOR: ":",
  GIT_MERGE_AUTOEDIT: "no",
  GIT_PAGER: "cat",
  PAGER: "cat",
  npm_config_yes: "true",
  PIP_NO_INPUT: "1",
  YARN_ENABLE_IMMUTABLE_INSTALLS: "false",
});

const isOmoAssignment = (name, value) => Object.hasOwn(OMO_NON_INTERACTIVE_ENV, name) && OMO_NON_INTERACTIVE_ENV[name] === value;
const NAME = "[A-Za-z_][A-Za-z0-9_]*";
// unix quoting: a bare word, or '...' where a quote inside is written '\''
const SH_VALUE = String.raw`(?:'(?:[^']|'\'')*'|[A-Za-z0-9_\-.:/]*)`;
const unixValue = (raw) => (raw.startsWith("'") ? raw.slice(1, -1).replaceAll("'\''", "'") : raw);

/** Repeats `re` at the start of `text` while it matches a known omO assignment; returns the characters consumed. */
function consume(text, re, valueOf, next) {
  let pos = 0;
  while (true) {
    const m = re.exec(text.slice(pos));
    if (!m || !isOmoAssignment(m[1], valueOf(m[2]))) break;
    pos += m[0].length;
    if (!text.slice(pos).startsWith(next)) break;
  }
  return pos;
}

/** One prefix group at the start of `text` (already left-trimmed). Returns the number of characters it covers, or 0. */
function omoGroupLength(text) {
  // powershell: $env:NAME='value'; $env:NAME='value';   ('' inside a value is a quote)
  const ps = consume(text, new RegExp(String.raw`^\$env:(${NAME})='((?:[^']|'')*)'[ \t]*;[ \t]*`), (v) => v.replaceAll("''", "'"), "$env:");
  if (ps > 0) return ps;
  // unix: export NAME=VALUE NAME=VALUE ... ;
  const unix = new RegExp(String.raw`^export((?: ${NAME}=${SH_VALUE})+);[ \t]*`).exec(text);
  if (unix) {
    const items = [...unix[1].matchAll(new RegExp(String.raw` (${NAME})=(${SH_VALUE})`, "g"))];
    return items.length > 0 && items.every((i) => isOmoAssignment(i[1], unixValue(i[2]))) ? unix[0].length : 0;
  }
  // csh: setenv NAME VALUE; setenv NAME VALUE;
  const cshValue = String.raw`(?:'(?:[^']|'\'')*'|[A-Za-z0-9_\-.:/]+)`;
  const csh = consume(text, new RegExp(String.raw`^setenv (${NAME}) (${cshValue});[ \t]*`), unixValue, "setenv ");
  if (csh > 0) return csh;
  // cmd: set NAME="value" && set NAME="value" &&
  return consume(text, new RegExp(String.raw`^set (${NAME})="((?:[^"]|"")*)"[ \t]*&&[ \t]*`), (v) => v.replaceAll('""', '"').replaceAll("%%", "%"), "set ");
}

/**
 * Removes a leading omO environment prefix from a shell command. Returns the command unchanged (same string) when it
 * has none. Stacked groups (a second pass of the same hook) are removed too, up to three.
 */
export function stripEnvPrefix(command) {
  if (typeof command !== "string") return command;
  let text = command.trimStart();
  let removed = false;
  for (let i = 0; i < 3; i++) {
    const n = omoGroupLength(text);
    if (n === 0) break;
    text = text.slice(n);
    removed = true;
  }
  return removed ? text.trimStart() : command;
}
