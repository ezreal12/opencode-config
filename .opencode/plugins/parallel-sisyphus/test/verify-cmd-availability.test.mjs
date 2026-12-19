// Item C: plan-time availability of the executables named by plan.verify.commands.
// Seam: verifyCommandWarnings() directly (exists injected, no real PATH lookup needed) plus
// createSupervisor().plan() for the wiring into plan.warnings.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHarness, T, P } from "./fake-runtime.mjs";
import { verifyCommandWarnings } from "../core.mjs";

const planWith = (...commands) => ({ verify: { commands, done_when: "x" } });
const codes = (warnings) => warnings.map((w) => w.code);
const nothingExists = () => false;
const only = (...names) => (bin) => names.includes(bin);

test("a verify command whose executable is missing produces exactly one verify_command_unavailable warning", () => {
  const warnings = verifyCommandWarnings(planWith("rg --files"), { exists: nothingExists });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, "verify_command_unavailable");
  assert.deepEqual(Object.keys(warnings[0]).sort(), ["code", "detail"], "a warning: no task, no severity field");
  assert.match(warnings[0].detail, /rg --files/);
  assert.match(warnings[0].detail, /"rg"/);
  assert.match(warnings[0].detail, /install-ripgrep|PATH/);
});

test("commands whose executables exist produce no warning", () => {
  const warnings = verifyCommandWarnings(planWith("node --test x", "git status", "npm test"), { exists: only("node", "git", "npm") });
  assert.deepEqual(warnings, []);
});

test("the omO environment prefix is removed before the executable is judged", () => {
  const psPrefix = verifyCommandWarnings(planWith("$env:CI='true'; node --test x"), { exists: only("node") });
  assert.deepEqual(psPrefix, []);
  const shPrefix = verifyCommandWarnings(planWith("export CI=true DEBIAN_FRONTEND=noninteractive; nosuchtool --go"), { exists: only("node") });
  assert.equal(shPrefix.length, 1);
  assert.match(shPrefix[0].detail, /nosuchtool/);
  assert.match(shPrefix[0].detail, /"nosuchtool"/);
});

test("shell builtins and aliases are never probed", () => {
  const seen = [];
  const commands = ["cd .", "echo ok", "set -e", "export A=1", "source ./x.sh", ". ./env.sh", "type node", "ls -la", "cat f", "dir"];
  const warnings = verifyCommandWarnings(planWith(...commands), {
    exists: (bin) => { seen.push(bin); return false; },
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(seen, [], "the injected probe is not called for a builtin");
});

test("PowerShell Verb-Noun cmdlets are skipped", () => {
  const seen = [];
  const warnings = verifyCommandWarnings(planWith("Write-Output hi", "Get-ChildItem -Recurse", "Test-Path x"), {
    exists: (bin) => { seen.push(bin); return false; },
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(seen, []);
});

test("no plan.verify, no commands list, or only blank commands produce no warnings", () => {
  assert.deepEqual(verifyCommandWarnings({}, { exists: nothingExists }), []);
  assert.deepEqual(verifyCommandWarnings({ verify: {} }, { exists: nothingExists }), []);
  assert.deepEqual(verifyCommandWarnings({ verify: { commands: ["", "   "] } }, { exists: nothingExists }), []);
  assert.deepEqual(verifyCommandWarnings(undefined, { exists: nothingExists }), []);
});

test("an absolute path is judged with the filesystem, not with a PATH lookup", () => {
  const missing = verifyCommandWarnings(planWith("C:\\tools\\nope.exe --check"), { exists: nothingExists });
  assert.equal(missing.length, 1);
  assert.match(missing[0].detail, /nope\.exe/);
  const present = verifyCommandWarnings(planWith("C:\\tools\\yes.exe --check"), { exists: (bin) => bin === "C:\\tools\\yes.exe" });
  assert.deepEqual(present, []);
  const quoted = verifyCommandWarnings(planWith("\"C:\\Program Files\\Tool\\x.exe\" --check"), { exists: nothingExists });
  assert.equal(quoted.length, 1);
  assert.match(quoted[0].detail, /x\.exe/);
  const posix = verifyCommandWarnings(planWith("/opt/none/bin/tool -x"), { exists: nothingExists });
  assert.equal(posix.length, 1);
  // no injected probe: a path that cannot exist is refused by fs.existsSync on every platform
  const real = verifyCommandWarnings(planWith("C:\\parallel-sisyphus-definitely-missing\\x.exe --check"));
  assert.equal(real.length, 1);
});

test("a relative path with a separator is not a PATH lookup", () => {
  const warnings = verifyCommandWarnings(planWith(".\\scripts\\x.ps1", "scripts/x.sh", "./scripts/run.sh"), { exists: nothingExists });
  assert.deepEqual(warnings, []);
});

test("an assignment prefix that omO does not own never becomes the executable", () => {
  const seen = [];
  const warnings = verifyCommandWarnings(planWith("FOO=bar node --test x"), {
    exists: (bin) => { seen.push(bin); return false; },
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(seen, []);
});

test("one warning per unavailable command, in plan order; present commands stay quiet", () => {
  const warnings = verifyCommandWarnings(planWith("missalpha x", "node -v", "missbeta y"), { exists: only("node") });
  assert.equal(warnings.length, 2);
  assert.deepEqual(codes(warnings), ["verify_command_unavailable", "verify_command_unavailable"]);
  assert.match(warnings[0].detail, /missalpha/);
  assert.match(warnings[1].detail, /missbeta/);
});

test("a receive-only/odd plan never throws and never returns errors", () => {
  for (const plan of [null, 0, "plan", [], { verify: null }, { verify: { commands: "rg" } }]) {
    const warnings = verifyCommandWarnings(plan, { exists: nothingExists });
    assert.ok(Array.isArray(warnings));
    assert.ok(warnings.every((w) => w.code === "verify_command_unavailable"));
  }
});

const prober = process.platform === "win32" ? "where.exe" : "which";
const proberWorks = spawnSync(prober, ["node"], { stdio: "ignore", windowsHide: true, timeout: 10000 }).status === 0;

test("ps_plan carries the warning into plan.warnings and still accepts the plan", { skip: proberWorks ? false : `no ${prober} on this host` }, async () => {
  const h = createHarness();
  const win = h.make({ platform: "win32", env: {} });
  const result = await win.plan("root", P([T("a"), T("b")], { verify: { commands: ["parallelsisyphusmissing --check"], done_when: "x" } }));
  assert.equal(result.ok, true, "a missing executable is a warning, never a plan error");
  const warn = result.warnings.find((w) => w.code === "verify_command_unavailable");
  assert.ok(warn, "warned");
  assert.match(warn.detail, /parallelsisyphusmissing/);
  const okPlan = await win.plan("root", P([T("a"), T("b")], { verify: { commands: ["node --version"], done_when: "x" } }));
  assert.equal(okPlan.warnings, undefined, "an executable on PATH adds no warning");
});
