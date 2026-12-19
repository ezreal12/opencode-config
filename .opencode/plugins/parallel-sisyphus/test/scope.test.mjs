import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeRel, foldCase, patternContains, pathInScope, isSecretPath, globMatch, scopesOverlap, stripEnvPrefix } from "../scope.mjs";
import { omoRewrite, SHELLS, buildEnvPrefix, NON_INTERACTIVE_ENV } from "./fixtures/omo-prefix.mjs";

const ROOT_WIN = "C:\\Users\\tester\\proj";
const ROOT_POSIX = "/home/me/proj";

// ---- normalizeRel ---------------------------------------------------------------------------------------

test("normalizeRel turns backslashes into slashes and drops ./ and duplicate slashes", () => {
  assert.equal(normalizeRel("src\\foo\\a.js", ROOT_WIN, "win32"), "src/foo/a.js");
  assert.equal(normalizeRel("./src//foo/./a.js", ROOT_POSIX, "linux"), "src/foo/a.js");
  assert.equal(normalizeRel("src/foo/", ROOT_POSIX, "linux"), "src/foo");
});

test("normalizeRel keeps the original case (case folding is a separate step)", () => {
  assert.equal(normalizeRel("Src/Foo", ROOT_WIN, "win32"), "Src/Foo");
});

test("normalizeRel rejects .. anywhere, ~ and empty or non-string input", () => {
  for (const bad of ["../x", "src/../../x", "src/..", "..\\x", "~", "~/x", "~\\x", "", "   ", null, undefined, 5, "a\0b"]) {
    assert.equal(normalizeRel(bad, ROOT_POSIX, "linux"), null, JSON.stringify(bad));
  }
});

test("normalizeRel makes an absolute path inside the root relative, and rejects one outside", () => {
  assert.equal(normalizeRel("C:\\Users\\tester\\proj\\src\\a.js", ROOT_WIN, "win32"), "src/a.js");
  assert.equal(normalizeRel("c:/users/tester/PROJ/src/a.js", ROOT_WIN, "win32"), "src/a.js");
  assert.equal(normalizeRel("/home/me/proj/src/a.js", ROOT_POSIX, "linux"), "src/a.js");
  assert.equal(normalizeRel("C:\\Users\\tester\\proj", ROOT_WIN, "win32"), ".");
  assert.equal(normalizeRel("C:\\Users\\tester\\other\\a.js", ROOT_WIN, "win32"), null);
  assert.equal(normalizeRel("/etc/passwd", ROOT_POSIX, "linux"), null);
  assert.equal(normalizeRel("/home/me/proj-evil/a.js", ROOT_POSIX, "linux"), null); // segment compare, not string prefix
  assert.equal(normalizeRel("//server/share/x", ROOT_WIN, "win32"), null);
  assert.equal(normalizeRel("/home/me/proj/../x", ROOT_POSIX, "linux"), null);
});

test("on posix the root and absolute paths are case sensitive; on win32 they are not", () => {
  assert.equal(normalizeRel("/home/me/PROJ/a", ROOT_POSIX, "linux"), null);
  assert.equal(normalizeRel("c:/USERS/tester/proj/a", ROOT_WIN, "win32"), "a");
});

test("normalizeRel on win32 rejects names Windows would silently rewrite", () => {
  for (const bad of ["src/foo.", "src/foo ", "src/a:stream", "C:foo", "src/con:x"]) assert.equal(normalizeRel(bad, ROOT_WIN, "win32"), null, bad);
  assert.equal(normalizeRel("src/foo.", ROOT_POSIX, "linux"), "src/foo."); // legal on posix
});

test("normalizeRel without a project root accepts relative paths and rejects absolute ones", () => {
  assert.equal(normalizeRel("src/a", undefined, "linux"), "src/a");
  assert.equal(normalizeRel("/abs/a", undefined, "linux"), null);
});

test("normalizeRel keeps glob characters and Korean names", () => {
  assert.equal(normalizeRel("src/**/*.test.js", ROOT_POSIX, "linux"), "src/**/*.test.js");
  assert.equal(normalizeRel("문서\\개요.md", ROOT_WIN, "win32"), "문서/개요.md");
});

// ---- foldCase ---------------------------------------------------------------------------------------------

test("foldCase lower-cases only on win32", () => {
  assert.equal(foldCase("Src/Foo", "win32"), "src/foo");
  assert.equal(foldCase("Src/Foo", "linux"), "Src/Foo");
  assert.equal(foldCase("Src/Foo", "darwin"), "Src/Foo");
});

test("foldCase defaults to process.platform", () => {
  assert.equal(foldCase("AbC"), process.platform === "win32" ? "abc" : "AbC");
});

// ---- patternContains ------------------------------------------------------------------------------------------

const contains = (p, c, platform = "linux") => patternContains(p, c, ROOT_POSIX, platform);

test("containment works on path segments: src/foobar/** is NOT inside src/foo/**", () => {
  assert.equal(contains("src/foo/**", "src/foobar/**"), false);
  assert.equal(contains("src/foo/**", "src/foo/**"), true);
  assert.equal(contains("src/foo/**", "src/foo/bar/**"), true);
  assert.equal(contains("src/foo/**", "src/foo/a.js"), true);
  assert.equal(contains("src/foo/**", "src/foo/*.js"), true);
  assert.equal(contains("src/foo/**", "src/foobar.js"), false);
  assert.equal(contains("src/foo/**", "src/**"), false);
  assert.equal(contains("src/foo/**", "src/*/x"), false);
  assert.equal(contains("src/foo/**", "src/foo*/x"), false);
  assert.equal(contains("src/foo/**", "docs/**"), false);
});

test("a pattern equal to the parent is inside it, even without ** (same normalized text)", () => {
  assert.equal(contains("docs/readme.md", "docs/readme.md"), true);
  assert.equal(contains("docs/readme.md", "docs/other.md"), false);
  assert.equal(contains("src/**/*.js", "src/**/*.js"), true);
  assert.equal(contains("src/**/*.js", "src/a/b.js"), false); // conservative: only dir/** parents widen
});

test("the directory itself, written without wildcards, is not inside dir/** (conservative)", () => {
  assert.equal(contains("src/foo/**", "src/foo"), false);
});

test("a root-wide parent contains everything inside the project", () => {
  assert.equal(contains("**", "src/foo/**"), true);
  assert.equal(contains("**", "a.js"), true);
});

test("containment normalizes slashes, ./ and absolute paths inside the root", () => {
  assert.equal(contains("src\\foo\\**", "./src/foo/x/**"), true);
  assert.equal(contains("src/foo/**", "/home/me/proj/src/foo/x"), true);
  assert.equal(contains("/home/me/proj/src/foo/**", "src/foo/x"), true);
});

test("containment is false whenever either side cannot be normalized", () => {
  assert.equal(contains("src/foo/**", "src/foo/../bar/**"), false);
  assert.equal(contains("src/foo/**", "../src/foo/x"), false);
  assert.equal(contains("src/foo/**", "~/x"), false);
  assert.equal(contains("src/foo/**", "/etc/**"), false);
  assert.equal(contains("../x/**", "x/a"), false);
  assert.equal(contains("src/foo/**", ""), false);
});

test("containment folds case only on win32", () => {
  assert.equal(contains("Src/Foo/**", "src/foo/x", "win32"), true);
  assert.equal(contains("Src/Foo/**", "src/foo/x", "linux"), false);
});

test("a parent with wildcards in the directory part only contains itself", () => {
  assert.equal(contains("src/f*/**", "src/f*/**"), true);
  assert.equal(contains("src/f*/**", "src/foo/x"), false);
});

// ---- globMatch / pathInScope ------------------------------------------------------------------------------------

test("globMatch: ** crosses directories, * does not (same as the v1 core)", () => {
  assert.equal(globMatch("src/**", "src/a/b/c.js"), true);
  assert.equal(globMatch("src/*", "src/a/b.js"), false);
  assert.equal(globMatch("src/*", "src/a.js"), true);
  assert.equal(globMatch("src/*.js", "src/a.js"), true);
  assert.equal(globMatch("src/*.js", "src/a.ts"), false);
  assert.equal(globMatch("src/a.js", "src/a.js"), true);
  assert.equal(globMatch("src/a.js", "src/aXjs"), false); // dot is literal
});

test("globMatch: **/ may match zero directories", () => {
  assert.equal(globMatch("**/a.js", "a.js"), true);
  assert.equal(globMatch("src/**/a.js", "src/a.js"), true);
  assert.equal(globMatch("src/**/a.js", "src/x/y/a.js"), true);
  assert.equal(globMatch("src/**/a.js", "src/xa.js"), false);
});

test("pathInScope matches concrete paths against scope patterns", () => {
  const r = (p, pats, platform = "linux") => pathInScope(p, pats, ROOT_POSIX, platform);
  assert.equal(r("src/foo/a.js", ["src/foo/**"]), true);
  assert.equal(r("src/foobar/a.js", ["src/foo/**"]), false);
  assert.equal(r("/home/me/proj/src/foo/a.js", ["src/foo/**"]), true);
  assert.equal(r("src\\foo\\a.js", ["src/foo/**"]), true);
  assert.equal(r("src/foo/a.js", ["docs/**", "src/foo/*.js"]), true);
  assert.equal(r("src/foo/a.js", []), false);
  assert.equal(r("src/foo/a.js", undefined), false);
  assert.equal(r("../src/foo/a.js", ["src/foo/**"]), false);
  assert.equal(r("/etc/src/foo/a.js", ["src/foo/**"]), false);
  assert.equal(r("src/foo/a.js", ["../**"]), false); // an unusable pattern grants nothing
  assert.equal(r("Src/Foo/a.js", ["src/foo/**"], "win32"), true);
  assert.equal(r("Src/Foo/a.js", ["src/foo/**"], "linux"), false);
});

// ---- scopesOverlap -----------------------------------------------------------------------------------------------

test("scopesOverlap compares fixed prefixes by segment and stays conservative", () => {
  const o = (a, b) => scopesOverlap(a, b, ROOT_POSIX, "linux");
  assert.equal(o(["src/foo/**"], ["src/foo/bar/**"]), true);
  assert.equal(o(["src/foo/**"], ["src/foobar/**"]), false);
  assert.equal(o(["src/**"], ["src/foo/**"]), true);
  assert.equal(o(["a.js"], ["b.js"]), false);
  assert.equal(o(["a.js"], ["a.js"]), true);
  assert.equal(o(["src/foo*"], ["src/foobar/x"]), true);
  assert.equal(o(["**"], ["docs/x"]), true);
  assert.equal(o(["../x"], ["docs/x"]), true); // unusable pattern: assume overlap
  assert.equal(o([], ["docs/x"]), false);
});

// ---- isSecretPath ------------------------------------------------------------------------------------------------------

const DIRS_WIN = { journalDir: "C:\\Users\\tester\\.local\\share\\opencode\\parallel-sisyphus", dataDir: "C:\\Users\\tester\\.local\\share\\opencode" };
const DIRS_POSIX = { journalDir: "/home/me/.local/share/opencode/parallel-sisyphus", dataDir: "/home/me/.local/share/opencode" };

test("isSecretPath denies the journal dir, the data dir and any opencode.db file", () => {
  const s = (p, dirs = DIRS_POSIX, platform = "linux") => isSecretPath(p, dirs, platform);
  assert.equal(s("/home/me/.local/share/opencode/parallel-sisyphus/run_1.jsonl"), true);
  assert.equal(s("/home/me/.local/share/opencode/parallel-sisyphus"), true);
  assert.equal(s("/home/me/.local/share/opencode/auth.json"), true);
  assert.equal(s("/home/me/.local/share/opencode/opencode.db"), true);
  assert.equal(s("/home/me/.local/share/opencode/opencode.db-wal"), true);
  assert.equal(s("/anywhere/else/opencode.db"), true);
  assert.equal(s("/anywhere/else/opencode.db-shm"), true);
  assert.equal(s("/anywhere/else/opencode-minimax.db"), true);
});

test("isSecretPath allows repo scripts and look-alike siblings", () => {
  const s = (p) => isSecretPath(p, DIRS_POSIX, "linux");
  assert.equal(s("/home/me/proj/scripts/parallel-sisyphus.ps1"), false);
  assert.equal(s("/home/me/proj/.opencode/plugins/parallel-sisyphus/core.mjs"), false);
  assert.equal(s("/home/me/proj/opencode-config/README.md"), false);
  assert.equal(s("/home/me/.local/share/opencode-other/x"), false); // sibling, not inside the data dir
  assert.equal(s("/home/me/.local/share/opencodeX"), false);
  assert.equal(s("/home/me/.local/share"), false); // parent of the data dir is not secret
});

test("isSecretPath is normalized: backslashes, drive letter case, . and .. segments, trailing slash", () => {
  const s = (p) => isSecretPath(p, DIRS_WIN, "win32");
  assert.equal(s("C:\\Users\\tester\\.local\\share\\opencode\\parallel-sisyphus\\run_1.jsonl"), true);
  assert.equal(s("c:/users/tester/.local/share/OpenCode/Parallel-Sisyphus/x"), true);
  assert.equal(s("C:\\Users\\tester\\proj\\..\\.local\\share\\opencode\\auth.json"), true);
  assert.equal(s("C:/Users/tester/.local/share/opencode/./x"), true);
  assert.equal(s("C:\\Users\\tester\\.local\\share\\opencode\\"), true);
  assert.equal(s("C:\\Users\\tester\\.local\\share\\opencode.\\x"), true); // trailing dot is dropped by Windows
  assert.equal(s("C:\\Users\\tester\\Desktop\\work\\opencode-config\\scripts\\parallel-sisyphus.ps1"), false);
});

test("isSecretPath is case sensitive on posix", () => {
  assert.equal(isSecretPath("/home/me/.local/share/OPENCODE/x", DIRS_POSIX, "linux"), false);
});

test("isSecretPath works with only one directory given, or none", () => {
  assert.equal(isSecretPath("/j/run.jsonl", { journalDir: "/j" }, "linux"), true);
  assert.equal(isSecretPath("/d/x", { dataDir: "/d" }, "linux"), true);
  assert.equal(isSecretPath("/d/x", {}, "linux"), false);
  assert.equal(isSecretPath("/d/x", undefined, "linux"), false);
  assert.equal(isSecretPath("/x/opencode.db", undefined, "linux"), true);
});

test("isSecretPath treats NUL bytes as secret and non-strings as not a path", () => {
  assert.equal(isSecretPath("/ok\0/x", DIRS_POSIX, "linux"), true);
  assert.equal(isSecretPath(null, DIRS_POSIX, "linux"), false);
  assert.equal(isSecretPath("", DIRS_POSIX, "linux"), false);
});

// ---- hardening ---------------------------------------------------------------------------------------------------------

test("a ~ segment anywhere in a path is refused, not only at the start", () => {
  assert.equal(normalizeRel("src/~/x", ROOT_POSIX, "linux"), null);
  assert.equal(normalizeRel("src/~bak/x", ROOT_POSIX, "linux"), "src/~bak/x"); // a name that merely contains ~ is fine
});

test("a filesystem root given as journalDir or dataDir never turns every path secret", () => {
  assert.equal(isSecretPath("/home/me/proj/a.js", { dataDir: "/" }, "linux"), false);
  assert.equal(isSecretPath("C:\\proj\\a.js", { dataDir: "C:\\" }, "win32"), false);
  assert.equal(isSecretPath("/home/me/proj/a.js", { journalDir: "", dataDir: "   " }, "linux"), false);
});

test("the Windows long-path prefix is understood", () => {
  assert.equal(normalizeRel("\\\\?\\C:\\Users\\tester\\proj\\src\\a.js", ROOT_WIN, "win32"), "src/a.js");
  assert.equal(isSecretPath("\\\\?\\C:\\Users\\tester\\.local\\share\\opencode\\auth.json", DIRS_WIN, "win32"), true);
});

test("drive and anchor mismatches are never inside the project", () => {
  assert.equal(normalizeRel("D:\Users\tester\proj\a", ROOT_WIN, "win32"), null);
  assert.equal(normalizeRel("src/a", "relative/root", "linux"), "src/a");
  assert.equal(normalizeRel("/abs/a", "relative/root", "linux"), null);
});

test("globMatch escapes regex characters in the pattern", () => {
  assert.equal(globMatch("src/(a)+[b].js", "src/(a)+[b].js"), true);
  assert.equal(globMatch("src/a?.js", "src/ab.js"), false); // ? is literal, as in the v1 core
  assert.equal(globMatch("src/a?.js", "src/a?.js"), true);
  assert.equal(globMatch("문서/*.md", "문서/개요.md"), true);
});

test("pathInScope: the project root itself is only matched by a root-wide pattern", () => {
  assert.equal(pathInScope(".", ["**"], ROOT_POSIX, "linux"), true);
  assert.equal(pathInScope(".", ["src/**"], ROOT_POSIX, "linux"), false);
});

// ---- stripEnvPrefix (F1-3) ---------------------------------------------------------------------------------------

test("stripEnvPrefix removes the exact prefix omO writes, in every shell style", () => {
  for (const shell of SHELLS) {
    assert.equal(stripEnvPrefix(omoRewrite("git status --porcelain", shell)), "git status --porcelain", shell);
    assert.equal(stripEnvPrefix(`  ${omoRewrite("git diff -- a b", shell)}`), "git diff -- a b", `${shell}: leading blanks`);
  }
});

test("stripEnvPrefix leaves commands without the prefix alone (same string)", () => {
  for (const c of ["git status", "", "echo $env:CI", "cd x && git status", "export CI=true"]) assert.equal(stripEnvPrefix(c), c, c);
  assert.equal(stripEnvPrefix(undefined), undefined);
  assert.equal(stripEnvPrefix(5), 5);
});

test("stripEnvPrefix is strict: unknown variables, other values and anything after the first real command stay", () => {
  const ps = buildEnvPrefix(NON_INTERACTIVE_ENV, "powershell");
  assert.equal(stripEnvPrefix("$env:GIT_SSH_COMMAND='evil'; git status"), "$env:GIT_SSH_COMMAND='evil'; git status");
  assert.equal(stripEnvPrefix("$env:CI='false'; git status"), "$env:CI='false'; git status");
  assert.equal(stripEnvPrefix("export CI=false; git status"), "export CI=false; git status");
  assert.equal(stripEnvPrefix("export CI=true EVIL=1; git status"), "export CI=true EVIL=1; git status", "one unknown variable keeps the whole group");
  assert.equal(stripEnvPrefix(`$env:CI='true'; $env:EVIL='1'; git status`), "$env:EVIL='1'; git status", "stops at the first unknown assignment");
  assert.equal(stripEnvPrefix(`${ps} git status; git push`), "git status; git push", "what follows is judged by the caller as usual");
  assert.equal(stripEnvPrefix(`git status ${ps} git push`), `git status ${ps} git push`, "only a LEADING prefix");
});

test("stripEnvPrefix removes stacked prefixes (a second pass of the same omO hook) and a prefix with no command", () => {
  const ps = buildEnvPrefix(NON_INTERACTIVE_ENV, "powershell");
  assert.equal(stripEnvPrefix(`${ps} ${ps} git status`), "git status");
  assert.equal(stripEnvPrefix(ps), "");
});

test("R-6: isSecretPath hiddenDirs: folders and single files, segment-wise", () => {
  const dirs = { hiddenDirs: ["/p/.opencode/plugins/parallel-sisyphus", "/p/.opencode/plugins/parallel-sisyphus.js"] };
  assert.equal(isSecretPath("/p/.opencode/plugins/parallel-sisyphus/core.mjs", dirs, "linux"), true);
  assert.equal(isSecretPath("/p/.opencode/plugins/parallel-sisyphus.js", dirs, "linux"), true);
  assert.equal(isSecretPath("/p/.opencode/plugins/parallel-sisyphus-x/core.mjs", dirs, "linux"), false);
  assert.equal(isSecretPath("/p/.opencode/plugins", dirs, "linux"), false);
});
