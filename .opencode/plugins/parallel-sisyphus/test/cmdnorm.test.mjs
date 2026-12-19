// Round 6, P-1: shell command normalization for forbid_commands (cmdnorm.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { normalizedCommands, deriveForbidPatterns } from "../cmdnorm.mjs";

const has = (command, form) => assert.ok(normalizedCommands(command).includes(form), `${JSON.stringify(command)} -> ${JSON.stringify(normalizedCommands(command))} lacks ${JSON.stringify(form)}`);

test("P-1 git global options, git.exe, paths, whitespace and quotes all normalize to `git push ...`", () => {
  for (const command of [
    "git push", "git  push", "git\tpush", "  git push  ", "git.exe push", "GIT.EXE push", "/usr/bin/git push",
    '"C:\\Program Files\\Git\\cmd\\git.exe" push', "git -C blog push", "git -C 'my dir' push", "git -c x=y push", "git -c user.name=a -C b push",
    "git --git-dir=.git push", "git --git-dir .git push", "git --work-tree=. push", "git --no-pager push", "git -P push", "git -p push",
    "git --no-pager -C blog -c a=b push", "git 'push'", 'git "push"', '"git" push', 'g"i"t push', "git -Cblog push",
  ]) has(command, "git push");
  has("git -C blog push origin main --force", "git push origin main --force");
});

test("P-1 chains, subshells, command substitution and newlines are split into sub-commands", () => {
  for (const command of ["echo a; git push", "cd x && git push", "false || git push", "echo a | git push", "echo a\ngit push", "echo a\r\ngit push", "(git push)", "echo $(git push)", "echo `git push`", "cd x & git push", "{ git push; }", "! git push", "cd x&&git -C y push"]) has(command, "git push");
});

test("P-1 wrappers: shells with -c, cmd /c, powershell -Command, env, sudo, nohup, timeout, nice, eval, call operator", () => {
  for (const command of [
    'bash -c "git push"', "sh -c 'git -C x push'", 'bash -lc "cd x && git push"', 'cmd /c git push', 'cmd.exe /c "git.exe push"', 'powershell -NoProfile -Command "git -C x push"',
    "pwsh -c 'git push'", "env FOO=1 git push", "FOO=1 git push", "sudo git push", "nohup git push", "timeout 5 git push", "nice -n 10 git push",
    'eval "git push"', "& git push", "& 'git' push", "command git push", "exec git push", "time git push",
    'bash -c "bash -c \'git push\'"',
  ]) has(command, "git push");
});

test("P-1 a git alias given on the command line is resolved", () => {
  has("git -c alias.p=push p origin", "git push origin");
});

test("P-1 other programs normalize too (rm -rf, npm publish)", () => {
  has("/bin/rm  -rf  x", "rm -rf x");
  has("npm.cmd publish", "npm publish");
  has('"npm" "publish"', "npm publish");
});

test("P-1 normalization does not invent a push: reading about push is not pushing", () => {
  assert.ok(!normalizedCommands("git log --oneline").some((f) => /git push/.test(f)));
  assert.ok(!normalizedCommands("git -C x status").some((f) => /git push/.test(f)));
  assert.ok(!normalizedCommands('git commit -m "x; git push"').some((f) => f === "git push"), "a separator inside quotes does not split");
  assert.deepEqual(normalizedCommands(""), []);
  assert.deepEqual(normalizedCommands(undefined), []);
});

test("P-1 derived permission patterns cover git.exe and git global options", () => {
  const d = deriveForbidPatterns("*git push*");
  assert.ok(d.includes("*git.exe push*") && d.includes("*git -* push*") && d.includes("*git.exe -* push*"));
  assert.deepEqual(deriveForbidPatterns("*rm -rf*").sort(), ["*rm.cmd -rf*", "*rm.exe -rf*"].sort());
  assert.deepEqual(deriveForbidPatterns("*rollback*"), [], "a single word has nothing to derive");
});
