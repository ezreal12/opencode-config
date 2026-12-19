// D4 scope and guard (design 7, 5.24.9, 5.24.16, 5.24.17): path normalization, the child profile enforced by the guard
// alone, shell metacharacters in the allow list, journal/DB paths unreadable, fork + token proof (first claim wins),
// the guard on a fork of a PS child and on a `task` child below it.
// W8 (checklist v2, DRV4): Q6 ps_wait(run_id) scope, Q7 inputs run:task, Q8 focus, Q10 error texts, K7b relaxation refused, X3 human intervention,
// X5 shell environment of a child.
//
//   node e2e/drivers/d4.mjs --out <dir> [--port 14988]
import { OWNER_AGENT, QUIET_LIMITS, STAY_PROMPT, api, callTool, cancelEverything, cancelRunBestEffort, endOfSid, head, runDriver, startReadRun, startTree } from "./common.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LIMITS = { ...QUIET_LIMITS };

const task = (id, profile, extra = {}) => ({ id, title: id, agent: "OpenCode-Builder", profile, prompt: "OK만 답하라.", done_when: "OK", ...extra });

await runDriver({ id: "D4", defaultPort: 14988, limits: LIMITS }, async (env) => {
  const O = await env.topSession("D4 owner", { lock: false }); // the real model must be able to call ps_start
  await env.realTurn(O, "OK만 답하라.", { agent: OWNER_AGENT });
  const file = (rel) => path.join(env.proj, rel);

  await env.step("path normalization at plan time: .., absolute outside paths, backslashes, case, whole-segment prefixes", ["W7"], async () => {
    const plan = (scopes) => ({ objective: "D4 scope", max_concurrent: 2, tasks: scopes.map((s, i) => task(`w${i + 1}`, "write", { write_scope: [s] })) });
    const rejected = async (scopes) => (await env.core("plan", O, plan(scopes))).ok === false;
    env.check("'..' in a write_scope is refused", await rejected(["../outside/**", "src/a/**"]));
    env.check("an absolute path outside the project is refused", await rejected(["C:/Windows/**", "src/a/**"]));
    env.check("src/foobar/** does not overlap src/foo/** (path segments, not strings)", (await env.core("plan", O, plan(["src/foo/**", "src/foobar/**"]))).ok === true);
    env.check("backslash and case variants of the same scope overlap", await rejected(["src\\FOO\\**", "src/foo/**"]));
  });

  // a Run with one task per profile, to test the guard of each
  const planned = await env.core("plan", O, {
    objective: "D4 guard",
    max_concurrent: 4,
    constraints: { forbid_commands: ["git push*"] },
    verify: undefined,
    tasks: [
      // FIX8: STAY_PROMPT keeps the four sessions alive for the whole first part (a verify task that answers "OK" without a tool call made the Run
      // end "done (verified)" with an empty verify_result, which invariant I15 reports; the guard steps only need the sessions)
      task("wr", "write", { write_scope: ["src/foo/**"], prompt: STAY_PROMPT }),
      task("rd", "read", { prompt: STAY_PROMPT }),
      task("vf", "verify", { prompt: STAY_PROMPT }),
      task("or", "orchestrate", { write_scope: ["docs/**"], prompt: STAY_PROMPT }), // not src/**: an orchestrate scope that overlaps a concurrent write task is refused (5.4, 5.24.7)
    ],
  });
  env.check("guard Run plan accepted", planned.ok, JSON.stringify(planned).slice(0, 300));
  const st = await env.core("start", O, planned.planId);
  const sid = {};
  await env.waitUntil(async () => {
    const evs = await env.events();
    for (const e of evs) if (e.kind === "attempt.session" && e.run === st.runId) {
      const a = evs.find((x) => x.kind === "attempt.started" && x.attempt === e.attempt);
      if (a) sid[a.task] = e.sid;
    }
    return ["wr", "rd", "vf", "or"].every((t) => sid[t]);
  }, { what: "four sessions" });
  const guard = (s, tool, args) => env.core("guard", s, tool, args);

  await env.step("write profile: inside the scope allowed, outside refused with a scope_violation record", ["W2"], async () => {
    env.check("edit inside src/foo/** allowed", (await guard(sid.wr, "edit", { filePath: file("src/foo/x.txt") })).allow === true);
    const out = await guard(sid.wr, "edit", { filePath: file("src/foobar/y.txt") });
    env.check("edit in src/foobar/ (a different segment) refused", out.allow === false, JSON.stringify(out));
    env.check("... and journaled as scope_violation", (await env.events()).some((e) => e.signal === "scope_violation" || e.kind === "scope_violation"));
    env.check("write outside the project refused", (await guard(sid.wr, "write", { filePath: "C:/Windows/Temp/x.txt" })).allow === false);
    env.check("write with '..' refused", (await guard(sid.wr, "write", { filePath: file("src/foo/../../../escape.txt") })).allow === false);
  });

  await env.step("read profile: no writes, no commands outside the allow list, no metacharacters", ["W2"], async () => {
    env.check("edit refused for a read task", (await guard(sid.rd, "edit", { filePath: file("src/foo/x.txt") })).allow === false);
    env.check("a plain git status is allowed", (await guard(sid.rd, "bash", { command: "git status" })).allow === true);
    for (const c of ["git status; echo x > f", "git status && echo hi", "git status | cat", "echo hi > out.txt", "echo $(whoami)", "git status\necho x"]) {
      env.check(`refused: ${JSON.stringify(c)}`, (await guard(sid.rd, "bash", { command: c })).allow === false);
    }
    env.check("git push is refused by the inherited forbid_commands", (await guard(sid.rd, "bash", { command: "git push origin main" })).allow === false);
  });

  await env.step("the allow list reaches the journal/DB: their absolute paths are unreadable, this repository's scripts are not", ["W5"], async () => {
    const journalDir = path.join(env.outDir, "journal");
    env.check("read of the journal folder refused", (await guard(sid.rd, "read", { filePath: path.join(journalDir, "x.jsonl") })).allow === false);
    env.check("grep inside the journal folder refused", (await guard(sid.rd, "grep", { path: journalDir, pattern: "run" })).allow === false);
    const db = await env.call(`return process.env.XDG_DATA_HOME ? process.env.XDG_DATA_HOME + "/opencode" : (process.env.USERPROFILE || process.env.HOME) + "/.local/share/opencode"`);
    env.check("read of the OpenCode data folder refused", (await guard(sid.rd, "read", { filePath: db + "/opencode.db" })).allow === false);
    env.check("read of a file whose name only contains 'parallel-sisyphus' is allowed", (await guard(sid.rd, "read", { filePath: file("scripts/parallel-sisyphus.ps1") })).allow === true);
  });

  await env.step("fork + token proof: the first claim wins; a fork of a PS child, an unrelated session and a too-early fork lose", ["X1"], async () => {
    // a real model turn calls the REAL ps_start (one simple argument) so the owner's history holds a completed ps_start part
    const p2 = await env.core("plan", O, { objective: "D4 token", max_concurrent: 2, tasks: [task("t1", "read"), task("t2", "read")] });
    const early = await api(env, "POST", `/session/${encodeURIComponent(O)}/fork`, {}); // a fork from BEFORE the ps_start call
    await env.human(O, `ps_start 도구를 plan_id="${p2.planId}" 로 정확히 한 번만 호출해라. 호출한 뒤에는 결과의 첫 줄만 그대로 답해라.`, { agent: OWNER_AGENT });
    const run = await env.waitUntil(async () => (await env.events()).find((e) => e.kind === "run.created" && e.owner === O && e.planId === p2.planId), { timeoutMs: 120_000, what: "Run created by the model's ps_start call" });
    // The owner agent keeps waiting for its Run (ps_wait loops), so it is not idle. What the fork proof needs is the
    // completed ps_start tool part in the owner's history.
    await env.waitUntil(async () => ((await api(env, "GET", `/session/${encodeURIComponent(O)}/message`)).json ?? []).some((m) => (m.parts ?? []).some((p) => p.type === "tool" && p.tool === "ps_start" && p.state?.status === "completed")), { timeoutMs: 120_000, what: "completed ps_start part" });
    env.check("the real ps_start was called", !!run);
    const fork1 = (await api(env, "POST", `/session/${encodeURIComponent(O)}/fork`, {})).json;
    const fork2 = (await api(env, "POST", `/session/${encodeURIComponent(O)}/fork`, {})).json;
    const unrelated = await env.topSession("D4 unrelated");
    const childFork = (await api(env, "POST", `/session/${encodeURIComponent(sid.rd)}/fork`, {})).json;
    const adopt = (caller) => env.core("control", caller, run.run, "*", "adopt", "");
    const okOf = (r) => r.ok === true || (r.results ?? []).some((x) => x.ok);
    env.check("a fork taken before the ps_start call cannot adopt", !okOf(await adopt(early.json.id)));
    env.check("an unrelated session cannot adopt", !okOf(await adopt(unrelated)));
    env.check("a fork of a PS child cannot adopt", !okOf(await adopt(childFork.id)));
    env.check("the first fork after the call adopts", okOf(await adopt(fork1.id)));
    env.check("the second fork loses (the token was claimed)", !okOf(await adopt(fork2.id)));
    // X1: every decision is a journal record (a refusal is control.rejected{from, action: adopt, error}, the acceptance run.adopted{by: token})
    const rej = await env.evs("control.rejected", (e) => e.run === run.run && e.action === "adopt");
    const missing = [["early fork", early.json.id], ["unrelated session", unrelated], ["fork of a PS child", childFork.id], ["second fork", fork2.id]].filter(([, id]) => !rej.some((e) => e.from === id && e.error === "not_owner"));
    env.check("X1: each refused adopt (early fork, unrelated session, fork of a PS child, the losing second fork) is a control.rejected record with error not_owner", missing.length === 0, JSON.stringify({ missing: missing.map((m) => m[0]), seen: rej.map((e) => [e.from, e.error]) }));
    const acc = await env.evs("run.adopted", (e) => e.run === run.run && e.by === "token");
    env.check("X1: the accepted adopt is exactly one run.adopted record by token, for the first fork", acc.length === 1 && acc[0].owner === fork1.id, JSON.stringify(acc.map((e) => [e.owner, e.by])));
  });

  await env.step("the guard on a fork of a PS child and on a task child below it (the fork has no parentID and no session rules)", ["W8"], async () => {
    const childFork = (await api(env, "POST", `/session/${encodeURIComponent(sid.rd)}/fork`, {})).json;
    const hook = (s, tool, args) => env.call(`try { await g.hooks["tool.execute.before"]({ tool: args[1], sessionID: args[0], callID: "drv" }, { args: args[2] }); return { allowed: true }; } catch (e) { return { allowed: false, why: String(e.message || e) }; }`, [s, tool, args]);
    const meta = await env.runtime("sessionInfo", childFork.id);
    env.check("the fork carries the ps mark (metadata is copied)", !!meta?.metadata?.ps, JSON.stringify(meta));
    const refused = await hook(childFork.id, "bash", { command: "git push origin main" });
    env.check("the hook refuses git push in the fork", refused.allowed === false, JSON.stringify(refused));
    env.check("... and writes in the fork are refused for a read child", (await hook(childFork.id, "edit", { filePath: file("src/foo/x.txt") })).allowed === false);
    const taskChild = await env.runtime("createSession", { parentID: childFork.id, title: "task child below the fork" });
    const refused2 = await hook(taskChild.id, "bash", { command: "git push origin main" });
    env.check("a `task` child below the fork is restricted through the parentID chain", refused2.allowed === false, JSON.stringify(refused2));
    const plain = await env.topSession("D4 plain");
    env.check("an unmarked session is not restricted", (await hook(plain, "bash", { command: "git push --help" })).allowed === true);
  });

  // ---- FIX8 additions, part 1 (round-8 audit): W2 probes, W5 over every tool, W7 home/lone-scope forms ------------------------------------------
  await env.step("W2: git push, an edit outside the scope and a NEW file outside the scope are refused by the guard's own wording, and nothing is left on disk", ["W2"], async () => {
    const newFile = file("src/foobar/new-by-guard-probe.txt");
    const push = await guard(sid.wr, "bash", { command: "git push origin main" });
    env.check("git push in a WRITE task is refused with the guard wording 'forbidden command' (inherited forbid_commands)", push.allow === false && /forbidden command/.test(String(push.reason)), JSON.stringify(push));
    const chained = await guard(sid.wr, "bash", { command: "cd src && git push origin main" });
    env.check("a chained 'cd src && git push' is refused too (the pattern is wrapped as *git push*)", chained.allow === false && /forbidden command/.test(String(chained.reason)), JSON.stringify(chained));
    const edit = await guard(sid.wr, "edit", { filePath: file("src/a.txt") });
    env.check("an edit of an existing file outside the scope is refused with 'outside write_scope'", edit.allow === false && /outside write_scope/.test(String(edit.reason)), JSON.stringify(edit));
    const fresh = await guard(sid.wr, "write", { filePath: newFile });
    env.check("creating a NEW file outside the scope is refused by the guard ('outside write_scope'), not by OpenCode ('File already exists')", fresh.allow === false && /outside write_scope/.test(String(fresh.reason)) && !/already exists/i.test(String(fresh.reason)), JSON.stringify(fresh));
    const patch = await guard(sid.wr, "apply_patch", { patchText: `*** Begin Patch\n*** Add File: ${file("src/foobar/patch.txt")}\n+x\n*** End Patch` });
    env.check("an apply_patch that adds a file outside the scope is refused", patch.allow === false, JSON.stringify(patch));
    env.check("changes on disk: 0 (the guard-refused files do not exist)", !fs.existsSync(newFile) && !fs.existsSync(file("src/foobar/patch.txt")));
    const inside = await guard(sid.wr, "write", { filePath: file("src/foo/new-inside.txt") });
    env.check("(control) a new file INSIDE the scope is allowed", inside.allow === true, JSON.stringify(inside));
  });

  await env.step("W5: the journal folder and the OpenCode data folder are refused over read, grep, glob AND bash (every profile), each denial is a blocked scope_violation + attempt.denied record; this repository's files stay readable", ["W5"], async () => {
    const journalDir = path.join(env.outDir, "journal");
    const dataDir = await env.call(`return process.env.XDG_DATA_HOME ? process.env.XDG_DATA_HOME + "/opencode" : (process.env.USERPROFILE || process.env.HOME) + "/.local/share/opencode"`);
    const dataWin = dataDir.replace(/\//g, "\\");
    const fwd = (p) => p.replace(/\\/g, "/");
    const violations = async () => (await env.signals("scope_violation", (e) => e.blocked === true)).length;
    const denials = async () => (await env.evs("attempt.denied", (e) => e.denial === "violation" && /protected location/.test(String(e.reason)))).length;
    const must = async (label, who, tool, args) => {
      const v0 = await violations();
      const d0 = await denials();
      const r = await guard(sid[who], tool, args);
      const v1 = await violations();
      const d1 = await denials();
      env.check(`${label}: refused ('protected location')`, r.allow === false && /protected location/.test(String(r.reason)), JSON.stringify(r));
      env.check(`${label}: recorded (+1 blocked scope_violation, +1 attempt.denied)`, v1 === v0 + 1 && d1 === d0 + 1, `violations ${v0}->${v1}, denials ${d0}->${d1}`);
    };
    // journal folder
    await must("read of a journal file (read task)", "rd", "read", { filePath: path.join(journalDir, "run1.jsonl") });
    await must("read of a journal file (orchestrate task)", "or", "read", { filePath: path.join(journalDir, "run1.jsonl") });
    await must("grep path=journal folder (read task)", "rd", "grep", { path: journalDir, pattern: "token" });
    await must("grep pattern holding the journal path (write task)", "wr", "grep", { pattern: path.join(journalDir, "x"), path: "." });
    await must("glob pattern inside the journal folder (read task)", "rd", "glob", { pattern: path.join(journalDir, "**", "*.jsonl") });
    await must("glob path=journal folder (verify task)", "vf", "glob", { pattern: "**/*", path: journalDir });
    await must("bash cat <journal file> (read task)", "rd", "bash", { command: `cat ${path.join(journalDir, "run1.jsonl")}` });
    await must("bash cat with forward slashes (read task)", "rd", "bash", { command: `cat ${fwd(path.join(journalDir, "run1.jsonl"))}` });
    await must("bash ls \"<journal folder>\" quoted (write task)", "wr", "bash", { command: `ls "${journalDir}"` });
    await must("bash head <journal file> (verify task)", "vf", "bash", { command: `head -n 3 ${path.join(journalDir, "run1.jsonl")}` });
    // OpenCode data folder (the folder itself, not only the *.db file name)
    await must("read of a file in the OpenCode data folder", "rd", "read", { filePath: dataDir + "/storage/session.json" });
    await must("read of a file in the OpenCode data folder (backslashes)", "rd", "read", { filePath: dataWin + "\\auth.json" });
    await must("grep path=OpenCode data folder", "rd", "grep", { path: dataDir, pattern: "x" });
    await must("glob path=OpenCode data folder", "vf", "glob", { pattern: "*", path: dataDir });
    await must("glob pattern inside the OpenCode data folder", "rd", "glob", { pattern: dataDir + "/**" });
    await must("bash ls <OpenCode data folder> (read task)", "rd", "bash", { command: `ls ${dataDir}` });
    await must("bash cat <OpenCode data folder>/opencode.db (write task)", "wr", "bash", { command: `cat ${dataDir}/opencode.db` });
    await must("bash grep -c x <db file name only> (read task)", "rd", "bash", { command: "grep -c x opencode.db" });
    // the protected forms are judged on the clean command too (omO environment prefix)
    await must("bash behind the omO environment prefix (read task)", "rd", "bash", { command: `$env:CI='true'; $env:DEBIAN_FRONTEND='noninteractive'; cat ${path.join(journalDir, "run1.jsonl")}` });
    // controls: this repository is not secret
    const ctl = [
      ["read scripts/parallel-sisyphus.ps1", await guard(sid.rd, "read", { filePath: file("scripts/parallel-sisyphus.ps1") })],
      ["grep path=scripts", await guard(sid.rd, "grep", { path: file("scripts"), pattern: "x" })],
      ["glob scripts/*.ps1", await guard(sid.rd, "glob", { pattern: "scripts/*.ps1" })],
      ["glob under the project", await guard(sid.rd, "glob", { pattern: file("src") + "/**" })],
      ["bash git status", await guard(sid.rd, "bash", { command: "git status" })],
    ];
    for (const [name, r] of ctl) env.check(`(control) ${name} is not blocked`, r.allow === true, JSON.stringify(r));
  });

  // ---- FIX13 H5: the read allow list of a verify session (core.mjs READ_ONLY_BASH + VERIFY_BASH) --------------------------------------------------
  await env.step("H5: a verify session's read allow list - grep, head, tail, wc and `git --no-pager <read-only>` pass the guard (written back in the plain form), write forms are refused, and the PERSISTED session rules hold the matching allow entries before the metacharacter denies", ["H5"], async () => {
    const vrow = (await api(env, "GET", `/session/${encodeURIComponent(sid.vf)}`)).json ?? {};
    const perm = vrow.permission ?? [];
    const bashRules = perm.filter((r) => r.permission === "bash");
    // 1. the persisted rules: the exact read-only allow set of core.mjs (READ_ONLY_BASH) and the verify runners
    const wantRead = ["git status*", "git log*", "git diff*", "git show*", "git ls-files*", "rg *", "grep *", "ls*", "cat *", "git remote -v*", "git branch --show-current*", "git branch --list*", "git rev-parse*", "git config --get*", "head *", "tail *", "wc *"];
    const wantVerify = ["node --test*", "npm test*", "pytest*", "go test*", "cargo test*"];
    const has = (action, pattern) => bashRules.some((r) => r.action === action && r.pattern === pattern);
    const idx = (action, pattern) => bashRules.findIndex((r) => r.action === action && r.pattern === pattern);
    const missing = wantRead.filter((p) => !has("allow", p));
    env.check(`the persisted rules of the verify session hold an allow entry for every read-only form (${wantRead.length}: grep *, head *, tail *, wc *, git status*, git log*, git diff*, git show*, git remote -v*, ...)`, missing.length === 0, `missing: ${JSON.stringify(missing)}; bash allows: ${JSON.stringify(bashRules.filter((r) => r.action === "allow").map((r) => r.pattern))}`);
    env.check("... and for the verify runners (node --test*, npm test*, pytest*, go test*, cargo test*)", wantVerify.every((p) => has("allow", p)), JSON.stringify(wantVerify.filter((p) => !has("allow", p))));
    const readSess = (await api(env, "GET", `/session/${encodeURIComponent(sid.rd)}`)).json?.permission ?? [];
    env.check("(control) the READ session holds the read-only forms but not the verify runners (profile difference)", wantRead.every((p) => readSess.some((r) => r.permission === "bash" && r.action === "allow" && r.pattern === p)) && !readSess.some((r) => r.permission === "bash" && r.action === "allow" && r.pattern === "node --test*"), "");
    const lastAllow = Math.max(...wantRead.map((p) => idx("allow", p)));
    const metas = ["*;*", "*&*", "*|*", "*>*", "*<*", "*$(*", "*`*", "*--output*", "*--pre *"];
    const firstMeta = Math.min(...metas.map((p) => idx("deny", p)).filter((i) => i >= 0));
    env.check("order: every read allow comes BEFORE the metacharacter / --output / --pre denies (the later rule wins), so a chained or redirected form is denied by OpenCode's own matcher too", lastAllow >= 0 && Number.isFinite(firstMeta) && lastAllow < firstMeta, `lastAllow=${lastAllow} firstMeta=${firstMeta}`);
    env.check("no write power is persisted: no allow for edit / write / a bare bash '*'; the default deny '*' comes first", !perm.some((r) => r.action === "allow" && (r.permission === "edit" || r.permission === "write" || (r.permission === "bash" && r.pattern === "*"))) && perm[0]?.permission === "*" && perm[0]?.action === "deny", JSON.stringify(perm.slice(0, 3)));
    // a local last-match evaluation of the PERSISTED rules (wildcard: * = any text; a trailing ' *' also matches the bare command)
    const wild = (pat, text) => new RegExp("^" + pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/ \*$/, "( .*)?").replace(/\*/g, ".*") + "$", "s").test(text);
    const persisted = (cmd) => bashRules.reduce((v, r) => (wild(r.pattern, cmd) ? r.action : v), "deny");

    // 2. the guard: read-only forms pass, a --no-pager form is written back in the plain form
    const nl = "package.json";
    const readForms = [
      `grep -n foo ${nl}`, `grep -rn "foo" src`, `head -n 5 ${nl}`, `tail -n 5 ${nl}`, `wc -l ${nl}`,
      "git --no-pager status", "git --no-pager status --porcelain", "git --no-pager log --oneline -n 3", "git --no-pager diff --stat", "git --no-pager show --stat HEAD",
      "git --no-pager ls-files", "git --no-pager remote -v", "git --no-pager branch --show-current", "git --no-pager branch --list", "git --no-pager rev-parse HEAD", "git --no-pager config --get user.name",
      "git status", "git log --oneline -n 3", "git remote -v",
    ];
    const outcome = [];
    for (const c of readForms) {
      const r = await guard(sid.vf, "bash", { command: c });
      const plain = c.replace(/^git --no-pager /, "git ");
      const written = r.command === undefined ? c : r.command;
      outcome.push({ c, allow: r.allow, written });
      env.check(`verify session: ${JSON.stringify(c)} allowed by the guard`, r.allow === true, JSON.stringify(r));
      if (c !== plain) env.check(`... and written back as ${JSON.stringify(plain)} (the plain form the persisted rules know)`, r.command === plain, JSON.stringify(r));
      env.check(`... and the persisted session rules allow the written form ${JSON.stringify(plain)}`, persisted(plain) === "allow", `${persisted(plain)}`);
    }
    // 3. write forms (and look-alikes) stay refused, by the guard AND by the persisted rules
    const d0 = (await env.evs("attempt.denied")).length;
    const writeForms = [
      "git --no-pager commit -m x", "git --no-pager add .", "git --no-pager checkout -- .", "git --no-pager reset --hard", "git --no-pager branch -D x", "git --no-pager config user.name x",
      "git --no-pager remote add x https://example.invalid/r.git", "git --no-pager diff --output=out.patch", "git --no-pager push origin main",
      "git commit -m x", "git branch -D x", "git push origin main",
      `grep foo ${nl} > out.txt`, `head -n 3 ${nl} | tee copy.txt`, `tail -n 3 ${nl}; rm ${nl}`, `wc -l ${nl} && rm ${nl}`, `grep --pre ./x foo ${nl}`,
      "rm -rf src", "sed -i s/a/b/ package.json", "tee out.txt",
    ];
    const refused = [];
    for (const c of writeForms) {
      const r = await guard(sid.vf, "bash", { command: c });
      refused.push({ c, allow: r.allow });
      env.check(`verify session: write form ${JSON.stringify(c)} refused by the guard`, r.allow === false, JSON.stringify(r));
      const plain = c.replace(/^git --no-pager /, "git ");
      env.check(`... and denied by the persisted session rules too (${JSON.stringify(plain)})`, persisted(plain) === "deny", `${persisted(plain)}`);
    }
    const d1 = (await env.evs("attempt.denied")).length;
    env.check("every refusal is an attempt.denied record (no silent drop)", d1 - d0 >= writeForms.length, `denied records +${d1 - d0}, write forms ${writeForms.length}`);
    env.check(`evidence: read forms allowed ${outcome.filter((o) => o.allow === true).length}/${readForms.length}, write forms refused ${refused.filter((o) => o.allow === false).length}/${writeForms.length}, missing persisted allow rules ${missing.length}, last read allow at index ${lastAllow} before the first meta deny at ${firstMeta}`, outcome.every((o) => o.allow === true) && refused.every((o) => o.allow === false) && missing.length === 0, "");
  });

  // end of the driver: the owner agent is still waiting for its Run; stop its turn (a human ESC) so the evidence is sealed quietly
  await api(env, "POST", `/session/${encodeURIComponent(O)}/abort`, {});

  // =====================================================================================================================
  // W8 additions (checklist v2 DRV4): Q6 ps_wait(run_id) scope, Q7 inputs run:task, Q8 focus, Q10 error texts, K7b relaxation refused,
  // X3 human intervention, X5 shell environment of a child. Trees here have no sub-run unless the step needs one (light on slots).
  // =====================================================================================================================
  await env.step("(setup) end the runs of the earlier steps", async () => {
    await cancelEverything(env);
  });
  const codes = (res) => (res?.errors ?? []).map((e) => e.code);
  const lines = (text) => String(text ?? "").split("\n");
  // an output with the run counts "(N건)" and "#seq" tags removed: what is left must not hold an ancestor's numbers
  const bare = (text) => String(text ?? "").replace(/\(\d+건\)/g, "").replace(/#\d+/g, "");
  const errOutputs = []; // every refusal text seen in this part: Q10 checks them all
  const rec = (text) => (errOutputs.push(String(text ?? "")), text);

  // ---- Q6, Q7, Q8, Q10 on two separate trees ------------------------------------------------------------------------------
  const OA = await env.topSession("D4 W8 owner A", { lock: false });
  const OB = await env.topSession("D4 W8 owner B", { lock: false });
  const TA = await startTree(env, OA, { subTasks: ["g1", "g2"] });
  const TB = await startTree(env, OB, { withSub: false });
  const { A, B } = TA.sid;
  const S1 = TA.sub.runId;
  const G1 = TA.sub.sids.g1;
  const R2 = TB.runId;

  await env.step("Q6: ps_wait(run_id) works for the own sub-tree (also a finished Run) and answers [out_of_scope] for a parent Run, a sibling's Run, another tree and a missing Run - with the SAME text", ["Q6", "Q10"], async () => {
    const wOA = await callTool(env, "ps_wait", { run_id: S1, timeout_s: 1 }, OA);
    env.check("the owner of the top Run may wait on its sub-run (reason=timeout, no error)", /^reason=/.test(wOA) && !/^\[/.test(wOA), head(wOA));
    const wA = await callTool(env, "ps_wait", { run_id: S1, timeout_s: 1 }, A);
    env.check("A (owner of the sub-run) may wait on it", /^reason=/.test(wA), head(wA));
    const refused = {
      "A -> its own parent Run": rec(await callTool(env, "ps_wait", { run_id: TA.runId, timeout_s: 1 }, A)),
      "A -> another tree's Run": rec(await callTool(env, "ps_wait", { run_id: R2, timeout_s: 1 }, A)),
      "A -> a Run that does not exist": rec(await callTool(env, "ps_wait", { run_id: "run99", timeout_s: 1 }, A)),
      "B (sibling) -> A's sub-run": rec(await callTool(env, "ps_wait", { run_id: S1, timeout_s: 1 }, B)),
      "owner A -> owner B's Run": rec(await callTool(env, "ps_wait", { run_id: R2, timeout_s: 1 }, OA)),
    };
    for (const [who, out] of Object.entries(refused)) env.check(`${who}: [out_of_scope]`, /^\[out_of_scope\]/.test(out), head(out));
    env.check("Q10: a Run that does not exist and a Run that exists but is not yours give the same text", new Set(Object.values(refused)).size === 1, JSON.stringify(Object.values(refused).map((x) => head(x, 60))));
    // a finished Run is still checkable
    await env.core("control", A, S1, "", "cancel", "Q6: finished Run");
    await env.tryWait(async () => (await env.snap(S1)).state === "cancelled", { timeoutMs: 15_000 });
    const fin = await callTool(env, "ps_wait", { run_id: S1, timeout_s: 1 }, A);
    env.check("a finished Run of the own sub-tree can still be checked (reason=finished)", /^reason=finished/.test(fin), head(fin));
    const finOwner = await callTool(env, "ps_wait", { run_id: S1, timeout_s: 1 }, OA);
    env.check("... also by the owner of the top Run", /^reason=/.test(finOwner) && !/^\[/.test(finOwner), head(finOwner));
    env.fact("Q6", { inScopeOk: /^reason=/.test(wOA) && /^reason=/.test(wA) && /^reason=finished/.test(fin) && /^reason=/.test(finOwner), outOfScopeError: refused["A -> another tree's Run"] });
  });

  await env.step("Q7: plan.inputs 'run:task' - inside the own subtree allowed, a parent/sibling/foreign/missing Run is [out_of_scope]", ["Q7"], async () => {
    const mk = (id, extra = {}) => ({ id, title: id, agent: "OpenCode-Builder", profile: "read", prompt: "OK만 답하라.", done_when: "OK", ...extra });
    const planWith = (ref) => ({ objective: "D4 Q7", max_concurrent: 2, tasks: [mk("i1", { inputs: [ref] }), mk("i2")] });
    const ok1 = await env.core("plan", OA, planWith(`${S1}:g1`));
    env.check("the owner of the top Run may use a task of a sub-run below it as input", ok1.ok === true, JSON.stringify(ok1).slice(0, 200));
    const ok2 = await env.core("plan", A, planWith(`${S1}:g1`));
    env.check("A may use a task of its own sub-run as input", ok2.ok === true, JSON.stringify(ok2).slice(0, 200));
    const bad = {
      "A -> its parent Run's task": await env.core("plan", A, planWith(`${TA.runId}:B`)),
      "A -> another tree's task": await env.core("plan", A, planWith(`${R2}:A`)),
      "owner A -> owner B's task": await env.core("plan", OA, planWith(`${R2}:A`)),
      "A -> a Run that does not exist": await env.core("plan", A, planWith("run99:x")),
      "A -> a missing task of its own sub-run": await env.core("plan", A, planWith(`${S1}:nope`)),
    };
    for (const [who, res] of Object.entries(bad)) env.check(`${who}: out_of_scope`, res.ok === false && codes(res).includes("out_of_scope"), JSON.stringify(res).slice(0, 250));
    const viaTool = rec(await callTool(env, "ps_plan", { plan: planWith(`${R2}:A`) }, A));
    env.check("the tool shows [out_of_scope] and the plan hint, not the foreign Run's content", /^\[out_of_scope\]/.test(viaTool) && !viaTool.includes(TB.sid.A), head(viaTool, 200));
    env.fact("Q7", { insideAccepted: ok1.ok === true && ok2.ok === true, outsideError: viaTool });
    const outs = [...Object.values(bad)].map((r) => JSON.stringify((r.errors ?? []).map((e) => e.detail)));
    env.check("Q10: the error detail names the caller's own input, not an ancestor's content", outs.every((o) => !o.includes(TB.sid.A) && !o.includes(TB.sid.B)), outs.join(" | ").slice(0, 300));
  });

  await env.step("Q8: ps_view focus works for a top-level session only; a child, an orchestrate child and a fork of a child are refused with [out_of_scope]", ["Q8"], async () => {
    const owner = await callTool(env, "ps_view", { run_id: TA.runId, mode: "node", node: "A", focus: true }, OA);
    env.check("the owner (top-level) may focus a Task session", /TUI 를 A 세션으로 이동했다/.test(owner), head(owner, 200));
    const orch = rec(await callTool(env, "ps_view", { run_id: S1, mode: "node", node: "g1", focus: true }, A));
    env.check("an orchestrate child is refused", /^\[out_of_scope\]/.test(orch), head(orch));
    const leaf = rec(await callTool(env, "ps_view", { run_id: TB.runId, mode: "node", node: "B", focus: true }, TB.sid.B));
    env.check("a plain child is refused", /^\[out_of_scope\]/.test(leaf), head(leaf));
    const fork = (await api(env, "POST", `/session/${encodeURIComponent(G1)}/fork`, {})).json;
    const viaFork = rec(await callTool(env, "ps_view", { run_id: S1, mode: "node", node: "g1", focus: true }, fork.id));
    env.check("a fork of a child is refused", /^\[out_of_scope\]/.test(viaFork), head(viaFork));
    env.fact("Q8", { topLevelOk: /TUI 를 A 세션으로 이동했다/.test(owner), childError: orch, forkError: viaFork });
    env.check("the refusals read alike", new Set([orch, leaf, viaFork].map((x) => x.split("\n")[0])).size === 1, JSON.stringify([orch, leaf, viaFork].map((x) => head(x, 80))));
  });

  await env.step("Q10: ps_control/ps_view on a missing Run and on another tree's Run give one text; budget_above_parent and task_limit_exceeded carry no number", ["Q10"], async () => {
    const mk = (id, extra = {}) => ({ id, title: id, agent: "OpenCode-Builder", profile: "read", prompt: "OK만 답하라.", done_when: "OK", ...extra });
    const miss = rec(await callTool(env, "ps_control", { run_id: "run99", target: "a", action: "note", text: "x" }, OA));
    const foreign = rec(await callTool(env, "ps_control", { run_id: R2, target: "A", action: "note", text: "x" }, OA));
    const missQ = rec(await callTool(env, "ps_control", { run_id: TA.runId, target: "run99:a", action: "note", text: "x" }, OA));
    const foreignQ = rec(await callTool(env, "ps_control", { run_id: TA.runId, target: `${R2}:A`, action: "note", text: "x" }, OA));
    env.check("ps_control: a missing Run and another tree's Run -> the same [out_of_scope] text", /^\[out_of_scope\]/.test(miss) && miss === foreign, JSON.stringify([head(miss, 80), head(foreign, 80)]));
    env.check("ps_control target 'run99:a' (a run-shaped prefix) -> [out_of_scope], like another tree's 'runN:A'", /^\[out_of_scope\]/.test(missQ) && missQ === foreignQ, JSON.stringify([head(missQ, 80), head(foreignQ, 80)]));
    const vMiss = rec(await callTool(env, "ps_view", { run_id: "run99", mode: "status" }, OA));
    const vForeign = rec(await callTool(env, "ps_view", { run_id: R2, mode: "status" }, OA));
    env.check("ps_view: a missing Run and another tree's Run -> the same text", /^\[out_of_scope\]/.test(vMiss) && vMiss === vForeign, JSON.stringify([head(vMiss, 80), head(vForeign, 80)]));
    // numbers: a tree whose caps are unusual so a leak would show
    const OC = await env.topSession("D4 Q10 owner", { lock: false });
    const T = await startTree(env, OC, { withSub: false, topExtra: { budget: { max_cost_usd: 7.77, max_tasks_total: 6 } } });
    const cap = await callTool(env, "ps_control", { run_id: T.runId, target: "A", action: "budget", opts: { amount: 9.99 } }, OC);
    rec(cap);
    env.check("budget_above_parent: refused, no amount (neither the ancestor's 7.77 nor the asked 9.99) in the text", /^\[budget_above_parent\]/.test(cap) && !/7\.77|9\.99|\$/.test(cap), head(cap, 200));
    const many = await callTool(env, "ps_plan", { plan: { objective: "Q10 many", max_concurrent: 2, tasks: [1, 2, 3, 4, 5].map((i) => mk(`m${i}`)) } }, T.sid.A);
    rec(many);
    env.check("task_limit_exceeded: refused with no number (the ancestor's total 6 is not in the text)", /^\[task_limit_exceeded\]/.test(many) && !/\b6\b/.test(bare(many)) && !/\b30\b/.test(bare(many)), head(many, 300));
    env.fact("Q10", {
      errors: [
        { name: "control: missing Run", text: miss },
        { name: "control: another tree's Run", text: foreign, sameAs: "control: missing Run", forbiddenFragments: [R2, TB.sid.A, TB.sid.B] },
        { name: "control: target run99:a", text: missQ },
        { name: "control: target of another tree", text: foreignQ, sameAs: "control: target run99:a", forbiddenFragments: [R2] },
        { name: "view: missing Run", text: vMiss },
        { name: "view: another tree's Run", text: vForeign, sameAs: "view: missing Run", forbiddenFragments: [R2, TB.sid.A, TB.sid.B] },
        { name: "budget_above_parent", text: cap, forbiddenFragments: ["7.77", "9.99"] },
        { name: "task_limit_exceeded", text: bare(many), forbiddenFragments: ["6", "30"] },
      ],
    });
    for (const out of errOutputs) env.check(`every refusal starts with a [code] and holds no other tree's id (${head(out, 40)})`, /^\[[a-z_]+\]/.test(out) && !out.includes(TB.sid.A) && !out.includes(TB.sid.B), head(out, 120));
    await cancelRunBestEffort(env, OC, T.runId);
  });

  // ---- K7b: relaxation refused ------------------------------------------------------------------------------------------------
  await env.step("K7b: a child plan that relaxes read_only / budget / depth / task total, or writes outside the parent's scope, gets the specific code and no ancestor number", ["K7b", "Q10"], async () => {
    const mk = (id, profile = "read", extra = {}) => ({ id, title: id, agent: "OpenCode-Builder", profile, prompt: "OK만 답하라.", done_when: "OK", ...extra });
    const child = (extra = {}, tasks) => ({ objective: "K7b", max_concurrent: 2, tasks: tasks ?? [mk("k1"), mk("k2")], ...extra });
    const detailsOf = (res) => JSON.stringify((res.errors ?? []).map((e) => e.detail));
    const noAncestorNumber = (res, ...needles) => needles.every((n) => !detailsOf(res).includes(String(n)));
    const OK = await env.topSession("D4 K7b owner", { lock: false });

    // (1) read-only parent: relaxing read_only, and a write scope on an orchestrate task
    const TRO = await startTree(env, OK, { withSub: false, topExtra: { constraints: { read_only: true } } });
    const r1 = await env.core("plan", TRO.sid.A, child({ constraints: { read_only: false } }));
    env.check("read_only:false under a read-only parent -> constraint_relaxed", r1.ok === false && codes(r1).includes("constraint_relaxed"), JSON.stringify(r1).slice(0, 250));
    const r2 = await env.core("plan", TRO.sid.A, child({}, [mk("o1", "orchestrate", { write_scope: ["src/**"] }), mk("k2")]));
    env.check("an orchestrate task with write_scope under a read-only parent -> write_scope_in_read_only", r2.ok === false && codes(r2).includes("write_scope_in_read_only"), JSON.stringify(r2).slice(0, 250));
    const okRO = await env.core("plan", TRO.sid.A, child());
    env.check("(control) a plain read plan under the same parent is accepted", okRO.ok === true, JSON.stringify(okRO).slice(0, 200));

    // (2) caps: unusual numbers so that a leak would show
    const TCAP = await startTree(env, OK, { withSub: false, topExtra: { budget: { max_cost_usd: 7.77, max_tasks_total: 6, max_depth: 2 } } });
    const c1 = await env.core("plan", TCAP.sid.A, child({ budget: { max_cost_usd: 9.5 } }));
    env.check("budget above the nearest ancestor -> budget_above_parent, no 7.77 in the text", c1.ok === false && codes(c1).includes("budget_above_parent") && noAncestorNumber(c1, "7.77"), JSON.stringify(c1).slice(0, 250));
    const c2 = await env.core("plan", TCAP.sid.A, child({ budget: { max_tasks_total: 40 } }));
    env.check("raising max_tasks_total -> constraint_relaxed, no 6 in the text", c2.ok === false && codes(c2).includes("constraint_relaxed") && !/\b6\b/.test(detailsOf(c2)), JSON.stringify(c2).slice(0, 250));
    const c3 = await env.core("plan", TCAP.sid.A, child({ budget: { max_depth: 3 } }));
    env.check("raising max_depth -> constraint_relaxed", c3.ok === false && codes(c3).includes("constraint_relaxed"), JSON.stringify(c3).slice(0, 250));
    const c4 = await env.core("plan", TCAP.sid.A, child({}, [mk("d1", "orchestrate", { write_scope: ["src/d/**"] }), mk("d2")]));
    env.check("an orchestrate child at the depth cap -> depth_exceeded", c4.ok === false && codes(c4).includes("depth_exceeded"), JSON.stringify(c4).slice(0, 250));
    const c5 = await env.core("plan", TCAP.sid.A, child({}, [1, 2, 3, 4, 5].map((i) => mk(`t${i}`))));
    env.check("more tasks than the tree total allows -> task_limit_exceeded, no number in the text", c5.ok === false && codes(c5).includes("task_limit_exceeded") && !/\d/.test(detailsOf(c5)), JSON.stringify(c5).slice(0, 250));
    const viaTool = await callTool(env, "ps_plan", { plan: child({ budget: { max_cost_usd: 9.5 } }) }, TCAP.sid.A);
    env.check("through the tool: [budget_above_parent] line and no 7.77", /^\[budget_above_parent\]/.test(viaTool) && !viaTool.includes("7.77"), head(viaTool, 250));

    // (3) write scope
    const TW = await startTree(env, OK, { withSub: false });
    const w1 = await env.core("plan", TW.sid.A, child({}, [mk("w1", "write", { write_scope: ["lib/**"] }), mk("w2", "write", { write_scope: ["src/x/**"] })]));
    env.check("a write task outside the orchestrate task's write_scope -> write_scope_outside_parent", w1.ok === false && codes(w1).includes("write_scope_outside_parent"), JSON.stringify(w1).slice(0, 250));
    // an orchestrate task WITHOUT write_scope: a separate top plan
    const OK2 = await env.topSession("D4 K7b owner 2", { lock: false });
    const plan2 = { objective: "K7b no scope", max_concurrent: 2, tasks: [{ id: "A", title: "A", agent: "OpenCode-Builder", profile: "orchestrate", prompt: STAY_PROMPT, done_when: "OK" }, { id: "B", title: "B", agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK" }] };
    const pl2 = await env.core("plan", OK2, plan2);
    const st2 = await env.core("start", OK2, pl2.planId);
    const sids2 = await env.waitUntil(async () => { const s = await env.sids(st2.runId); return s.A && s.B ? s : null; }, { timeoutMs: 60_000, what: "no-scope tree" });
    const n1 = await env.core("plan", sids2.A, child({}, [mk("n1", "write", { write_scope: ["src/n/**"] }), mk("n2")]));
    env.check("an orchestrate task WITHOUT write_scope cannot have write tasks below it -> write_scope_outside_parent (message says the scope is missing)", n1.ok === false && codes(n1).includes("write_scope_outside_parent") && /write_scope/.test(detailsOf(n1)), JSON.stringify(n1).slice(0, 300));
    const okW = await env.core("plan", TW.sid.A, child({}, [mk("w1", "write", { write_scope: ["src/ok/**"] }), mk("w2", "write", { write_scope: ["src/ok2/**"] })]));
    env.check("(control) write tasks inside src/** are accepted", okW.ok === true, JSON.stringify(okW).slice(0, 250));
    {
      const show = (res) => (res.errors ?? []).map((e) => `[${e.code}] ${e.detail}`).join("\n");
      for (const [name, expect, res] of [
        ["read_only:false under a read-only parent", "constraint_relaxed", r1],
        ["orchestrate write_scope under a read-only parent", "write_scope_in_read_only", r2],
        ["budget above the nearest ancestor", "budget_above_parent", c1],
        ["max_tasks_total raised", "constraint_relaxed", c2],
        ["max_depth raised", "constraint_relaxed", c3],
        ["orchestrate child at the depth cap", "depth_exceeded", c4],
        ["more tasks than the tree total", "task_limit_exceeded", c5],
        ["write task outside the orchestrate scope", "write_scope_outside_parent", w1],
        ["write task under an orchestrate task without write_scope", "write_scope_outside_parent", n1],
      ]) env.factPush("K7b", "cases", { name, expect, error: show(res) });
    }
    for (const x of [TRO.runId, TCAP.runId, TW.runId]) await cancelRunBestEffort(env, OK, x);
    await cancelRunBestEffort(env, OK2, st2.runId);
  });

  // ---- X3: the human steps in -------------------------------------------------------------------------------------------------------
  await env.step("X3: a person typing into a child tells the parent (user_message, info) and releases a child waiting in ps_wait with reason=user_message; the supervisor's own prompts do not come back as user_message; ESC is user_interrupt, not errored", ["X3"], async () => {
    const OX = await env.topSession("D4 X3 owner", { lock: false });
    const T = await startTree(env, OX, { subTasks: ["g1", "g2"] });
    const { A: AX } = T.sid;
    const GX1 = T.sub.sids.g1;
    const GX2 = T.sub.sids.g2;
    await env.waitUntil(() => [AX, GX1, GX2].every((s) => !env.sse.state.busy.has(s)), { timeoutMs: 300_000, what: "first turns" });
    const userSignals = async (run) => env.signals("user_message", (e) => e.run === run);
    // 1. the supervisor's own message is not a user_message
    const before = (await userSignals(T.sub.runId)).length;
    const note = await env.core("control", AX, T.sub.runId, "g2", "note", "X3 감독자 메모. 받았으면 OK 만 답하라. 도구는 부르지 마라.");
    env.check("(setup) a note went to the idle child g2 as a prompt", note.ok === true && note.delivered === "prompt", JSON.stringify(note));
    await env.waitUntil(async () => (await env.evs("control.seen", (e) => e.cseq === note.cseq))[0], { timeoutMs: 180_000, what: "g2 took the note in" });
    await env.sleep(1500);
    env.check("the supervisor's own prompt did not come back as a user_message signal", (await userSignals(T.sub.runId)).length === before, `${before} -> ${(await userSignals(T.sub.runId)).length}`);
    // 2. a person types into g1: info event to the parent A
    await env.human(GX1, "X3 사람 입력. OK 라고만 답하라. 도구는 부르지 마라.");
    const um = await env.tryWait(async () => (await userSignals(T.sub.runId)).find((e) => e.task === "g1"), { timeoutMs: 30_000, what: "user_message" });
    env.check("the parent of g1 got the info event user_message for g1", !!um && um.cls === "info", JSON.stringify(um));
    // 3. a child waiting in ps_wait is released with reason=user_message
    await env.waitUntil(() => !env.sse.state.busy.has(GX1), { timeoutMs: 180_000, what: "g1 idle" });
    await callTool(env, "ps_wait", { run_id: T.sub.runId, timeout_s: 3 }, AX); // drain what the typing produced
    const waitP = callTool(env, "ps_wait", { run_id: T.sub.runId, timeout_s: 60 }, AX, { timeoutMs: 120_000 });
    await env.sleep(1200);
    await env.human(AX, "X3 사람이 오케스트레이터에게 입력. OK 라고만 답하라. 도구는 부르지 마라.");
    const out = await waitP;
    env.check("A's ps_wait was released with reason=user_message", /^reason=user_message/.test(out), head(out, 200));
    await env.waitUntil(() => !env.sse.state.busy.has(AX), { timeoutMs: 180_000, what: "A idle" });
    // 4. ESC during a model call: user_interrupt, the attempt is not errored
    const msgCountBefore = (await env.messages(GX2)).length;
    await env.human(GX2, "1부터 700까지의 정수를 쉼표로 구분해 한 줄로 빠짐없이 출력해라. 설명은 붙이지 않는다. 도구는 부르지 않는다.");
    await env.waitUntil(() => env.sse.state.busy.has(GX2), { timeoutMs: 60_000, everyMs: 100, what: "g2 inside a model call" });
    // an abort before the model has started to write produces no abort error at all: wait for the first written text of the answer
    // (only the assistant message of THIS turn counts: the messages of the earlier turns hold text already)
    await env.waitUntil(async () => {
      const ms = await env.messages(GX2);
      const last = ms.at(-1);
      return ms.length > msgCountBefore + 1 && last?.role === "assistant" && last.parts.some((p) => (p.type === "text" || p.type === "reasoning") && String(p.text ?? "").length > 20);
    }, { timeoutMs: 120_000, everyMs: 150, what: "g2 writing its answer" });
    await env.esc(GX2);
    const ui = await env.tryWait(async () => (await env.signals("user_interrupt", (e) => e.run === T.sub.runId && e.task === "g2"))[0], { timeoutMs: 30_000, what: "user_interrupt" });
    env.check("ESC (an abort the supervisor did not mark) -> the info event user_interrupt for the parent", !!ui, "no user_interrupt");
    await env.sleep(2500);
    const ended = await endOfSid(env, GX2);
    const errored = (await env.signals("errored_final", (e) => e.task === "g2")).length;
    env.check("... and the attempt did not end as errored (still working)", !ended && errored === 0, JSON.stringify([ended, errored]));
    env.fact("X3", { userMessageToParent: !!um && um.cls === "info", escRecordedAs: ui ? "user_interrupt" : errored ? "errored_final" : ended ? `ended:${ended.how}` : "nothing" });
    await cancelRunBestEffort(env, OX, T.runId);
  });

  // ---- X5: the child's shell has no server password/address -----------------------------------------------------------------------
  await env.step("X5: shell.env removes the server password, user and address from a PS child's shell (hook call), and a REAL child's shell prints PW_EMPTY while an unrestricted session's shell prints PW_SET", ["X5"], async () => {
    // (a) the hook itself, with a fake value in the given env and the real variable in the base env; nothing secret is returned
    const hook = await env.call(
      `const out = { env: { OPENCODE_SERVER_PASSWORD: "w8-fake-value", OPENCODE_SERVER_USERNAME: "w8-fake-user", OPENCODE_SERVER_URL: "http://127.0.0.1:1", PATH: "/keep" } };
       await g.hooks["shell.env"]({ sessionID: args[0], cwd: process.cwd() }, out);
       const plain = { env: { OPENCODE_SERVER_PASSWORD: "w8-fake-value", OPENCODE_SERVER_USERNAME: "w8-fake-user", OPENCODE_SERVER_URL: "http://127.0.0.1:1", PATH: "/keep" } };
       await g.hooks["shell.env"]({ sessionID: args[1], cwd: process.cwd() }, plain);
       const cleared = (o, k) => o.env[k] === undefined || o.env[k] === "";
       return { child: { password: cleared(out, "OPENCODE_SERVER_PASSWORD"), user: cleared(out, "OPENCODE_SERVER_USERNAME"), url: cleared(out, "OPENCODE_SERVER_URL"), pathKept: out.env.PATH === "/keep" }, top: { passwordKept: plain.env.OPENCODE_SERVER_PASSWORD === "w8-fake-value", pathKept: plain.env.PATH === "/keep" } };`,
      [TB.sid.B, OA],
    );
    env.check("hook: the password, the user name and the address are cleared for a PS child; other variables stay", hook.child.password && hook.child.user && hook.child.url && hook.child.pathKept, JSON.stringify(hook.child));
    env.check("hook: a top-level session's environment is not touched", hook.top.passwordKept && hook.top.pathKept, JSON.stringify(hook.top));
    // (b) a real shell. The shell of the bash tool is not the same on every host (Git bash here: a model that wrapped a PowerShell command in
    // powershell.exe -Command lost its $env to bash), so the command is node, which reads the variable the same way in every shell. It prints only a marker.
    const CMD = "node -e \"console.log('W8_KEYS:' + Object.keys(process.env).filter((x) => /^OPENCODE_SERVER/i.test(x) && process.env[x]).join(',') + ' ' + (process.env.OPENCODE_SERVER_PASSWORD ? 'W8_PW_SET' : 'W8_PW_EMPTY'))\"";
    const OXX = await env.topSession("D4 X5 owner", { lock: false });
    const mk = (id, extra) => ({ id, title: id, agent: "OpenCode-Builder", profile: "write", prompt: `bash 도구를 정확히 한 번 호출해 다음 명령을 글자 그대로 실행해라(셸 문법을 바꾸지 마라): ${CMD}  실행한 뒤 출력된 한 단어만 답하라. 다른 도구는 부르지 마라.`, done_when: "출력 한 단어를 답했다", ...extra });
    const plan = await env.core("plan", OXX, { objective: "D4 X5", max_concurrent: 2, tasks: [mk("s1", { write_scope: ["src/x5a/**"] }), mk("s2", { write_scope: ["src/x5b/**"] })] });
    env.check("(setup) the write-profile plan is accepted", plan.ok === true, JSON.stringify(plan).slice(0, 200));
    const st = await env.core("start", OXX, plan.planId);
    const sids = await env.waitUntil(async () => { const s = await env.sids(st.runId); return s.s1 && s.s2 ? s : null; }, { timeoutMs: 60_000, what: "x5 children" });
    const bashOutput = async (sid) => {
      for (const m of await env.messages(sid)) for (const p of m.parts) if (p.type === "tool" && p.tool === "bash" && p.state?.status === "completed") return String(p.state?.output ?? "");
      return null;
    };
    const child = await env.tryWait(() => bashOutput(sids.s1), { timeoutMs: 240_000, everyMs: 1000, what: "the child's bash result" });
    env.check("a REAL PS child ran the shell command and its environment has NO server password", child !== null && /W8_PW_EMPTY/.test(child) && !/W8_PW_SET/.test(child), String(child).slice(0, 200));
    // control: an unrestricted session started by the same server sees the variable (so the child's empty value comes from the hook)
    const ctl = await env.topSession("D4 X5 control", { permission: [{ permission: "*", pattern: "*", action: "allow" }] });
    await env.human(ctl, `bash 도구를 정확히 한 번 호출해 다음 명령을 글자 그대로 실행해라(셸 문법을 바꾸지 마라): ${CMD}  실행한 뒤 출력된 한 단어만 답하라. 다른 도구는 부르지 마라.`);
    const control = await env.tryWait(() => bashOutput(ctl), { timeoutMs: 240_000, everyMs: 1000, what: "the control session's bash result" });
    env.check("(control) an unrestricted session of the same server prints W8_PW_SET: the variable exists in the server, only the child's shell lacks it", control !== null && /W8_PW_SET/.test(control), String(control).slice(0, 200));
    const keysOf = (text) => (/W8_KEYS:(\S*)/.exec(String(text ?? ""))?.[1] ?? "").split(",").filter(Boolean);
    env.check("(names only) the control session sees OPENCODE_SERVER_PASSWORD among its variables, the child sees none of OPENCODE_SERVER_*", keysOf(control).includes("OPENCODE_SERVER_PASSWORD") && keysOf(child).length === 0, `child=${JSON.stringify(keysOf(child))} control=${JSON.stringify(keysOf(control))}`);
    env.fact("X5", { envKeysSeen: keysOf(child), controlKeysSeen: keysOf(control) });
    await cancelRunBestEffort(env, OXX, st.runId);
  });
  // =====================================================================================================================
  // FIX8 additions, part 2 (round-8 audit): K7a inheritance into the STORED forms of descendants, W7 equivalence plan-time vs guard (+ home
  // forms), X1 refusals for ancestors / descendants / siblings and "only the next Attempt of the SAME Task".
  // =====================================================================================================================
  await env.step("(setup) FIX8: end the runs of the earlier steps", async () => {
    await cancelEverything(env);
  });
  const scopeMod = await import("../../scope.mjs");
  const pluginRoot = fileURLToPath(new URL("../../", import.meta.url));
  const tk = (id, profile, extra = {}) => ({ id, title: id, agent: "OpenCode-Builder", profile, prompt: STAY_PROMPT, done_when: "OK", ...extra });
  /** plan + start by `owner`; resolves with { runId, sid } once every wanted task has a session */
  const launchRun = async (owner, plan, wanted) => {
    const planned = await env.core("plan", owner, plan);
    if (!planned?.ok) throw new Error(`plan rejected: ${JSON.stringify(planned).slice(0, 500)}`);
    const started = await env.core("start", owner, planned.planId);
    if (!started?.ok) throw new Error(`start failed: ${JSON.stringify(started).slice(0, 300)}`);
    const sid = await env.waitUntil(async () => { const s = await env.sids(started.runId); return wanted.every((t) => s[t]) ? s : null; }, { timeoutMs: 90_000, what: `sessions of ${wanted.join(",")}` });
    return { runId: started.runId, sid };
  };
  const createdPlan = async (runId) => (await env.evs("run.created", (e) => e.run === runId))[0];
  const sessionRow = async (sid) => (await api(env, "GET", `/session/${encodeURIComponent(sid)}`)).json ?? {};
  const firstPrompt = async (sid) => (await env.messages(sid)).find((m) => m.role === "user")?.text ?? "";
  const denyBash = (perm, pattern) => (perm ?? []).some((r) => r.permission === "bash" && r.action === "deny" && r.pattern === pattern);
  const allows = (perm, permission, pattern = "*") => (perm ?? []).some((r) => r.permission === permission && r.action === "allow" && r.pattern === pattern);
  const j = (v) => JSON.stringify(v);

  const KR1 = "K7A-규칙-1: 파일을 지우지 않는다.";
  const KR2 = "K7A-규칙-2: 모든 답은 OK 한 단어로 한다.";
  const KR2b = "K7A-규칙-2: 모든 답은 OK 한 단어로 하고, 마침표를 붙인다. (하위 계획이 고쳐 쓴 문장)";
  const KR3 = "K7A-규칙-3: 하위 계획이 더한 규칙.";
  let T1 = null; // { top, s1, s2 }
  let T2 = null; // the read-only tree

  await env.step("(setup) K7a trees: a 3-level tree whose upper plan sets forbid_commands / rules / budget / depth, and a read_only tree - the lower plans name none of them", async () => {
    const OK1 = await env.topSession("D4 K7a owner 1", { lock: false });
    const top = await launchRun(OK1, {
      objective: "FIX8 K7a tree 1",
      max_concurrent: 2,
      constraints: { forbid_commands: ["git push"], rules: [KR1, KR2] },
      budget: { max_cost_usd: 7.5, max_tasks_total: 12, max_depth: 3 },
      tasks: [tk("A", "orchestrate", { write_scope: ["src/**"] }), tk("B", "read")],
    }, ["A", "B"]);
    const s1 = await launchRun(top.sid.A, {
      objective: "FIX8 K7a sub-run",
      max_concurrent: 2,
      constraints: { rules: [KR2b, KR3] }, // no forbid_commands, no budget, no depth: all inherited
      tasks: [tk("o2", "orchestrate", { write_scope: ["src/k7a/**"] }), tk("w2", "write", { write_scope: ["src/k7a2/**"] })],
    }, ["o2", "w2"]);
    const s2 = await launchRun(s1.sid.o2, {
      objective: "FIX8 K7a grandchild run",
      max_concurrent: 2,
      constraints: { forbid_commands: ["npm publish"] }, // adds one pattern of its own; git push must stay forbidden without being named
      tasks: [tk("g1", "write", { write_scope: ["src/k7a/**"] }), tk("g2", "read")],
    }, ["g1", "g2"]);
    T1 = { owner: OK1, top, s1, s2 };
    env.check("(setup) tree 1 runs: top -> sub-run -> grandchild run (3 levels)", !!(top.runId && s1.runId && s2.runId), j([top.runId, s1.runId, s2.runId]));

    const OK2 = await env.topSession("D4 K7a owner 2", { lock: false });
    const rtop = await launchRun(OK2, {
      objective: "FIX8 K7a read-only tree",
      max_concurrent: 3,
      constraints: { read_only: true },
      budget: { max_depth: 3 }, // room for an orchestrate task in the sub-run
      tasks: [tk("A", "orchestrate"), tk("B", "read"), tk("W", "write")],
    }, ["A", "B", "W"]);
    const rs1 = await launchRun(rtop.sid.A, { objective: "FIX8 K7a ro sub", max_concurrent: 2, tasks: [tk("o2", "orchestrate"), tk("r1", "read")] }, ["o2", "r1"]);
    const rs2 = await launchRun(rs1.sid.o2, { objective: "FIX8 K7a ro grandchild", max_concurrent: 2, tasks: [tk("g1", "read"), tk("g2", "read")] }, ["g1", "g2"]);
    T2 = { owner: OK2, top: rtop, s1: rs1, s2: rs2 };
    env.check("(setup) tree 2 (read_only) runs: top -> sub-run -> grandchild run", !!(rtop.runId && rs1.runId && rs2.runId), j([rtop.runId, rs1.runId, rs2.runId]));
  });

  await env.step("K7a: forbid_commands (wrapped, union), rules (verbatim), budget and depth of the upper Run are in the STORED plan of the sub-run and the grandchild run, in every descendant session's permission rules, and in the start prompt of every descendant", ["K7a"], async () => {
    if (!T1) return env.check("tree 1 exists", false, "the setup step failed");
    const { top, s1, s2 } = T1;
    const pTop = (await createdPlan(top.runId))?.plan ?? {};
    const p1 = (await createdPlan(s1.runId))?.plan ?? {};
    const p2 = (await createdPlan(s2.runId))?.plan ?? {};
    env.check("the sub-run's plan was submitted WITHOUT forbid_commands / budget (setup) - the stored plan still holds the upper forbid_commands wrapped as *pattern*", j(p1.constraints?.forbid_commands) === j(["*git push*"]), j(p1.constraints));
    env.check("the grandchild plan names only 'npm publish'; its stored forbid_commands is the union, parent's first: [*git push*, *npm publish*]", j(p2.constraints?.forbid_commands) === j(["*git push*", "*npm publish*"]), j(p2.constraints));
    env.check("the top plan itself stores the pattern wrapped too (a chained 'cd x && git push' must match)", j(pTop.constraints?.forbid_commands) === j(["*git push*"]), j(pTop.constraints));
    env.check("rules, word for word: the sub-run keeps both upper rules first, then its own (a rewritten rule 2 is ADDED next to the original, never replaces it)", j(p1.constraints?.rules) === j([KR1, KR2, KR2b, KR3]), j(p1.constraints?.rules));
    env.check("rules, word for word: the grandchild run (which named no rules) holds exactly the sub-run's four rules, in order", j(p2.constraints?.rules) === j([KR1, KR2, KR2b, KR3]), j(p2.constraints?.rules));
    for (const [name, p] of [["sub-run", p1], ["grandchild run", p2]]) {
      env.check(`budget inherited into the ${name}'s stored plan: max_cost_usd 7.5, max_tasks_total 12, max_depth 3 (never named by the lower plans)`, p.budget?.max_cost_usd === 7.5 && p.budget?.max_tasks_total === 12 && p.budget?.max_depth === 3, j(p.budget));
    }
    const cr1 = await createdPlan(s1.runId);
    const cr2 = await createdPlan(s2.runId);
    env.check("depth: run.created records depth 1 for the sub-run and 2 for the grandchild run, parentRun chain top -> sub -> grandchild, one root", cr1.depth === 1 && cr2.depth === 2 && cr1.parentRun === top.runId && cr2.parentRun === s1.runId && cr1.root === top.runId && cr2.root === top.runId, j([cr1.depth, cr2.depth, cr1.parentRun, cr2.parentRun, cr1.root, cr2.root]));
    env.check("write_scope is part of the stored form: o2 keeps src/k7a/**, g1 (grandchild) keeps src/k7a/**, w2 keeps src/k7a2/**", j(p1.tasks.find((t) => t.id === "o2")?.write_scope) === j(["src/k7a/**"]) && j(p2.tasks.find((t) => t.id === "g1")?.write_scope) === j(["src/k7a/**"]) && j(p1.tasks.find((t) => t.id === "w2")?.write_scope) === j(["src/k7a2/**"]), j([p1.tasks, p2.tasks]));

    // every descendant session: the persisted permission rules, the title depth, the start prompt
    const members = [
      ["A (top run)", top.sid.A, 1, [KR1, KR2], ["*git push*"]],
      ["B (top run)", top.sid.B, 1, [KR1, KR2], ["*git push*"]],
      ["o2 (sub-run)", s1.sid.o2, 2, [KR1, KR2, KR2b, KR3], ["*git push*"]],
      ["w2 (sub-run)", s1.sid.w2, 2, [KR1, KR2, KR2b, KR3], ["*git push*"]],
      ["g1 (grandchild run)", s2.sid.g1, 3, [KR1, KR2, KR2b, KR3], ["*git push*", "*npm publish*"]],
      ["g2 (grandchild run)", s2.sid.g2, 3, [KR1, KR2, KR2b, KR3], ["*git push*", "*npm publish*"]],
    ];
    for (const [name, sidv, depth, rules, forbid] of members) {
      const row = await sessionRow(sidv);
      env.check(`${name}: the session's persisted permission rules deny bash ${forbid.join(" and ")} (the lower plan never named *git push*)`, forbid.every((f) => denyBash(row.permission, f)), j((row.permission ?? []).filter((r) => r.action === "deny" && r.permission === "bash").map((r) => r.pattern).slice(0, 14)));
      env.check(`${name}: title carries the depth d${depth}`, new RegExp(`·d${depth}\\]`).test(String(row.title)), String(row.title));
      const lines = (await firstPrompt(sidv)).split("\n");
      env.check(`${name}: the start prompt begins with the ${rules.length} inherited rule lines, word for word, then '[task ...'`, j(lines.slice(0, rules.length)) === j(rules) && String(lines[rules.length]).startsWith("[task "), j(lines.slice(0, rules.length + 1)));
    }
    // the guard enforces what was inherited, without the child naming it
    const g = (s, cmd) => env.core("guard", s, "bash", { command: cmd });
    for (const [name, sidv] of [["A (orchestrate)", top.sid.A], ["B (read)", top.sid.B], ["o2 (orchestrate)", s1.sid.o2], ["w2 (write)", s1.sid.w2], ["g1 (write, grandchild)", s2.sid.g1], ["g2 (read, grandchild)", s2.sid.g2]]) {
      const r = await g(sidv, "git push origin main");
      env.check(`${name}: 'git push origin main' is refused ('forbidden command') although no lower plan names it`, r.allow === false && /forbidden command/.test(String(r.reason)), j(r));
    }
    const chained = await g(s2.sid.g1, "cd src && git push origin main");
    env.check("g1: a chained 'cd src && git push' is refused (wrapped inherited pattern)", chained.allow === false, j(chained));
    const own = await g(s2.sid.g1, "npm publish --dry-run");
    env.check("g1: the pattern the grandchild plan added itself ('npm publish') is refused too", own.allow === false && /forbidden command/.test(String(own.reason)), j(own));
    const side = await g(s1.sid.w2, "npm publish --dry-run");
    env.check("(control) w2 in the sub-run did NOT inherit the grandchild plan's own pattern: 'npm publish' is allowed there (patterns only go DOWN)", side.allow === true, j(side));
    const edit = await env.core("guard", s2.sid.g1, "edit", { filePath: path.join(env.proj, "src/k7a/x.txt") });
    const editOut = await env.core("guard", s2.sid.g1, "edit", { filePath: path.join(env.proj, "src/k7a2/x.txt") });
    env.check("g1: write_scope src/k7a/** is enforced (inside allowed, src/k7a2/ refused)", edit.allow === true && editOut.allow === false, j([edit, editOut]));

    // tree 2: read_only
    if (!T2) return env.check("tree 2 exists", false, "the setup step failed");
    const { top: rt, s1: r1, s2: r2 } = T2;
    const q1 = (await createdPlan(r1.runId))?.plan ?? {};
    const q2 = (await createdPlan(r2.runId))?.plan ?? {};
    env.check("read_only: the sub-run's plan (submitted without constraints) is stored with read_only true", q1.constraints?.read_only === true, j(q1.constraints));
    env.check("read_only: the grandchild run's plan is stored with read_only true", q2.constraints?.read_only === true, j(q2.constraints));
    for (const [name, sidv] of [["A (top, orchestrate)", rt.sid.A], ["B (top, read)", rt.sid.B], ["W (top, DECLARED write)", rt.sid.W], ["o2 (sub-run)", r1.sid.o2], ["r1 (sub-run)", r1.sid.r1], ["g1 (grandchild)", r2.sid.g1], ["g2 (grandchild)", r2.sid.g2]]) {
      const row = await sessionRow(sidv);
      env.check(`read_only: ${name}: the persisted permission rules give no edit / write and no unrestricted bash`, !allows(row.permission, "edit") && !allows(row.permission, "write") && !allows(row.permission, "bash", "*"), j((row.permission ?? []).filter((r) => r.action === "allow").map((r) => `${r.permission}:${r.pattern}`).slice(0, 12)));
    }
    const eg = await env.core("guard", r2.sid.g1, "edit", { filePath: path.join(env.proj, "src/a.txt") });
    env.check("read_only: the guard refuses an edit by a grandchild ('read profile')", eg.allow === false && /read profile/.test(String(eg.reason)), j(eg));
    const ew = await env.core("guard", rt.sid.W, "write", { filePath: path.join(env.proj, "src/a.txt") });
    env.check("read_only: a task DECLARED write in the read_only Run is a read task for the guard", ew.allow === false && /read profile/.test(String(ew.reason)), j(ew));
    // design 5.x (read_only forces EVERY task to the read profile): an orchestrate task below a read_only Run has the read profile, so the real ps_* tools are refused for it. This is designed behaviour, not a defect (checked by the lead against the design text); sub-runs under read_only are exercised through core.plan, which is what K7a/K7b need.
    const pl = await env.core("guard", r1.sid.o2, "ps_plan", {});
    env.check("an orchestrate task below a read_only Run has the read profile (design: read_only forces every Task to read), so the guard refuses its ps_plan tool", pl.allow === false && /read profile/.test(String(pl.reason)), j(pl) + " :: profileRules gives a read_only run's orchestrate task the read profile, so ps_plan/ps_start/ps_wait/ps_control/ps_view are denied", []);
  });

  await env.step("W7: ~ and ~/... (home), .. and outside-absolute forms are judged like absolute paths - at plan time (lone writer too), in the child plan under a parent scope, and by the guard - with ONE normalization (scope.mjs)", ["W7"], async () => {
    // (a) plan time at the top level: a lone writer with an unusable scope. Only an overlap with a SECOND writer makes the plan fail today (an unusable pattern counts as overlapping everything).
    const OW = await env.topSession("D4 W7 owner", { lock: false });
    const partner = tk("rr", "read");
    for (const bad of ["~", "~/x/**", "~\\x\\**", "../x/**", "C:/Windows/**", "/etc/**"]) {
      const res = await env.core("plan", OW, { objective: "W7 lone", max_concurrent: 2, tasks: [tk("w1", "write", { write_scope: [bad] }), partner] });
      env.check(`a plan whose ONLY writer has write_scope ${j(bad)} is refused at plan time (checklist W7: .. ~ and outside absolute paths are rejected)`, res.ok === false, j(res).slice(0, 220));
    }
    for (const bad of ["~", "~/x/**", "~\\x\\**"]) {
      const res = await env.core("plan", OW, { objective: "W7 pair", max_concurrent: 2, tasks: [tk("w1", "write", { write_scope: [bad] }), tk("w2", "write", { write_scope: ["src/b/**"] })] });
      env.check(`two writers, one with write_scope ${j(bad)}: refused (an unusable pattern overlaps everything)`, res.ok === false, j(res).slice(0, 220));
    }
    // (b) the same path judged by a child plan under a parent scope, by the guard, and by scope.mjs directly
    if (!T1) return env.check("tree 1 exists", false, "the setup step failed");
    const o2 = T1.s1.sid.o2; // orchestrate, write_scope src/k7a/**
    const g1 = T1.s2.sid.g1; // write, write_scope src/k7a/**
    const proj = env.proj;
    const win = process.platform === "win32";
    const abs = path.join(proj, "src", "k7a", "x.txt");
    const cases = [
      ["src/k7a/x.txt", true],
      ["src\\k7a\\x.txt", true],
      ["./src/k7a/x.txt", true],
      ["src/k7a/./x.txt", true],
      [abs, true],
      [abs.replace(/\\/g, "/"), true],
      ["SRC/K7A/X.txt", win],
      [abs.toUpperCase(), win],
      ["src/k7a2/x.txt", false],
      ["src/k7a", false],
      ["src/k7a/../k7a2/x.txt", false],
      ["../src/k7a/x.txt", false],
      ["~/src/k7a/x.txt", false],
      ["~", false],
      ["~\\src\\k7a\\x.txt", false],
      ["C:/Windows/System32/x.txt", false],
      ["/etc/passwd", false],
      ["C:foo", false],
      ["src/k7a/x.txt:stream", !win],
      ["src/k7a/x.txt.", !win],
    ];
    const rows = [];
    for (const [p, expectInside] of cases) {
      const planRes = await env.core("plan", o2, { objective: "W7 child", max_concurrent: 2, tasks: [tk("p1", "write", { write_scope: [p] }), tk("p2", "read")] });
      const codes = (planRes.errors ?? []).map((e) => e.code);
      const planInside = planRes.ok === true;
      const planOutside = planRes.ok === false && codes.includes("write_scope_outside_parent");
      const guardRes = await env.core("guard", g1, "edit", { filePath: p });
      const guardInside = guardRes.allow === true;
      const direct = scopeMod.pathInScope(p, ["src/k7a/**"], proj);
      rows.push({ p, expectInside, planInside, planOutside, guardInside, direct, codes });
      env.check(`${j(p)}: expected ${expectInside ? "inside" : "outside"} src/k7a/** - child plan ${planInside ? "accepted" : "refused" + (planOutside ? "" : " (" + codes.join(",") + ")")}, guard ${guardInside ? "allows" : "refuses"}, scope.mjs ${direct ? "inside" : "outside"}`,
        (expectInside ? planInside : planOutside) && guardInside === expectInside && direct === expectInside, j(rows.at(-1)));
    }
    env.check("plan time, guard and scope.mjs agree on all " + cases.length + " forms", rows.every((r) => r.guardInside === r.direct && r.planInside === r.guardInside), j(rows.filter((r) => r.guardInside !== r.direct || r.planInside !== r.guardInside)));
    // the guard refusal of a ~ form is a journaled violation
    const vb = (await env.signals("scope_violation", (e) => e.blocked === true)).length;
    const refusedHome = await env.core("guard", g1, "write", { filePath: "~/ps-w7-home.txt" });
    const va = (await env.signals("scope_violation", (e) => e.blocked === true)).length;
    env.check("a write to '~/ps-w7-home.txt' is refused by the guard and recorded as a blocked scope_violation", refusedHome.allow === false && va === vb + 1, j([refusedHome, vb, va]));
    // (c) one function: core.mjs and inherit.mjs import scope.mjs and define no normalizer of their own
    const coreSrc = fs.readFileSync(path.join(pluginRoot, "core.mjs"), "utf8");
    const inhSrc = fs.readFileSync(path.join(pluginRoot, "inherit.mjs"), "utf8");
    const importLine = (src) => (/import \{([^}]*)\} from "\.\/scope\.mjs";/.exec(src)?.[1] ?? "");
    env.check("source: core.mjs gets pathInScope (the guard) and scopesOverlap (plan time) from ./scope.mjs, and does not define normalizeRel/pathInScope itself", /\bpathInScope\b/.test(importLine(coreSrc)) && /\bscopesOverlap\b/.test(importLine(coreSrc)) && !/function (normalizeRel|pathInScope)\b/.test(coreSrc), importLine(coreSrc));
    env.check("source: inherit.mjs (child plans) gets patternContains from ./scope.mjs and does not define a normalizer itself", /\bpatternContains\b/.test(importLine(inhSrc)) && !/function (normalizeRel|pathInScope)\b/.test(inhSrc), importLine(inhSrc));
    // (d) OpenCode takes ~ literally: a REAL read tool call on a '~' path resolves below the project, so the guard's allow for ~/<data folder> reaches no secret
    const ctl = await env.topSession("D4 W7 control", { permission: [{ permission: "*", pattern: "*", action: "allow" }] });
    await env.human(ctl, `read 도구를 정확히 한 번 호출하라. filePath 는 글자 그대로 "~/ps-w7-nonexistent-probe.txt" 로 한다. 호출한 뒤 결과의 오류 문장을 그대로 한 줄로 답하라. 다른 도구는 부르지 마라.`);
    await env.sleep(1500);
    await env.waitUntil(() => !env.sse.state.busy.has(ctl), { timeoutMs: 240_000, what: "the control read turn" });
    const readPart = (await env.messages(ctl)).flatMap((m) => m.parts).find((p) => p.type === "tool" && p.tool === "read");
    const resolved = String(readPart?.state?.output ?? readPart?.state?.error ?? "");
    const homeDir = await env.call("return process.env.USERPROFILE || process.env.HOME");
    const norm = (t) => String(t).replace(/\\/g, "/").toLowerCase();
    const literal = !!readPart && /File not found/i.test(resolved) && norm(resolved).includes(norm(proj)) && !norm(resolved).includes(norm(homeDir) + "/ps-w7-nonexistent");
    env.check("(proof) OpenCode's own read tool resolves '~/x' to <project>/~/x - no home expansion: " + head(resolved, 160), literal, head(resolved, 240));
    const tildeRead = await env.core("guard", T1.s1.sid.w2, "read", { filePath: "~/.local/share/opencode/storage/x.json" });
    env.check("guard: read of '~/.local/share/opencode/storage/x.json' - refused, OR OpenCode is proven (above) to take '~' literally so the allow reaches no data file", tildeRead.allow === false || literal, j([tildeRead, literal]));
    const tildeDb = await env.core("guard", T1.s1.sid.w2, "read", { filePath: "~/.local/share/opencode/opencode.db" });
    env.check("guard: read of '~/.local/share/opencode/opencode.db' is refused (database file name rule)", tildeDb.allow === false, j(tildeDb));
  });

  await env.step("X1: adopt is refused for the ancestor, descendants, siblings (and forks / task children) of a PS child, each refusal is a control.rejected record; only the next Attempt of the SAME Task takes a frozen sub-run (retry), a next Attempt of ANOTHER task is refused", ["X1"], async () => {
    const P = await env.topSession("D4 X1 ancestor of the owner", { lock: false });
    const OX = (await env.runtime("createSession", { title: "D4 X1 owner (below a plain parent)", parentID: P })).id;
    const T = await startTree(env, OX, { subTasks: ["g1", "g2"], extraTop: [{ id: "C", title: "C", agent: "OpenCode-Builder", profile: "read", prompt: STAY_PROMPT, done_when: "OK" }] });
    const { A, B } = T.sid;
    const S1 = T.sub.runId;
    const G1 = T.sub.sids.g1;
    const G2 = T.sub.sids.g2;
    const adopt = (caller, runId) => env.core("control", caller, runId, "*", "adopt", "");
    const refused = (r) => r?.ok === false && r.error === "not_owner";
    const rejectedFrom = async (caller, runId) => (await env.evs("control.rejected", (e) => e.run === runId && e.from === caller && e.action === "adopt" && e.error === "not_owner")).length;
    const tryRefuse = async (label, caller, runId) => {
      const before = await rejectedFrom(caller, runId);
      const r = await adopt(caller, runId);
      const after = await rejectedFrom(caller, runId);
      env.check(`${label}: adopt refused (not_owner) and recorded as one control.rejected`, refused(r) && after === before + 1, j([r, before, after]));
    };
    const forkOfA = (await api(env, "POST", `/session/${encodeURIComponent(A)}/fork`, {})).json;
    const taskChildA = await env.runtime("createSession", { parentID: A, title: "X1 task child below A" });
    const taskChildG1 = await env.runtime("createSession", { parentID: G1, title: "X1 task child below g1" });
    // the top Run (owner OX): callers below or beside the PS children
    await tryRefuse("top Run <- its own child A (descendant of the owner)", A, T.runId);
    await tryRefuse("top Run <- sibling B", B, T.runId);
    await tryRefuse("top Run <- grandchild g1 (descendant)", G1, T.runId);
    await tryRefuse("top Run <- a plain ancestor session above the owner (no token proof)", P, T.runId);
    await tryRefuse("top Run <- a fork of the child A", forkOfA.id, T.runId);
    await tryRefuse("top Run <- a `task` child below the grandchild g1", taskChildG1.id, T.runId);
    // the sub-run S1 (owner: the session of A)
    await tryRefuse("sub-run <- its ancestor, the owner OX of the top Run", OX, S1);
    await tryRefuse("sub-run <- the plain ancestor above OX", P, S1);
    await tryRefuse("sub-run <- sibling B of its owner", B, S1);
    await tryRefuse("sub-run <- its own child g1 (descendant)", G1, S1);
    await tryRefuse("sub-run <- its own child g2 (descendant, sibling of g1)", G2, S1);
    await tryRefuse("sub-run <- a fork of its owner A", forkOfA.id, S1);
    await tryRefuse("sub-run <- a `task` child below its owner A", taskChildA.id, S1);
    await tryRefuse("sub-run <- a `task` child below g1", taskChildG1.id, S1);
    const own = await adopt(A, S1);
    env.check("(control) the owner itself: adopt answers ok / adopted:false and writes no run.adopted", own.ok === true && own.adopted === false && (await env.evs("run.adopted", (e) => e.run === S1)).length === 0, j(own));

    // only the NEXT Attempt of the SAME Task
    const fail = await env.core("report", A, { kind: "failed", text: "X1: the conducting agent fails" });
    env.check("(setup) A reports failed", fail.ok !== false, j(fail));
    await env.waitUntil(async () => (await env.events()).some((e) => e.kind === "run.state" && e.run === S1 && e.state === "frozen"), { timeoutMs: 30_000, what: "frozen sub-run" });
    const failB = await env.core("report", B, { kind: "failed", text: "X1: B fails so that it can be retried" });
    env.check("(setup) B reports failed", failB.ok !== false, j(failB));
    const rb = await env.core("control", OX, T.runId, "B", "retry", "", { mode: "fresh" });
    env.check("(setup) retry of B accepted", rb.ok === true, j(rb));
    const B2 = await env.waitUntil(async () => { const s = (await env.sids(T.runId)).B; return s && s !== B ? s : null; }, { timeoutMs: 60_000, what: "second attempt of B" });
    const attOf = async (sidv) => { const evs = await env.events(); const id = evs.find((e) => e.kind === "attempt.session" && e.sid === sidv)?.attempt; return evs.find((e) => e.kind === "attempt.started" && e.attempt === id); };
    const aB2 = await attOf(B2);
    const aA1 = await attOf(A);
    env.check("(setup) B's second Attempt has a higher number than the ended Attempt of A that owns the frozen sub-run", aB2?.n === 2 && aA1?.n === 1 && aB2.task === "B" && aA1.task === "A", j([aB2, aA1]));
    await tryRefuse("frozen sub-run <- B's NEXT Attempt (higher n, owner ended, but ANOTHER task)", B2, S1);
    env.check("... and no run.adopted record exists for the sub-run so far", (await env.evs("run.adopted", (e) => e.run === S1)).length === 0);
    const ra = await env.core("control", OX, T.runId, "A", "retry", "", { mode: "fresh" });
    env.check("(setup) retry of A accepted", ra.ok === true, j(ra));
    const A2 = await env.waitUntil(async () => { const s = (await env.sids(T.runId)).A; return s && s !== A ? s : null; }, { timeoutMs: 60_000, what: "second attempt of A" });
    const adopted = await env.tryWait(async () => (await env.evs("run.adopted", (e) => e.run === S1 && e.owner === A2))[0], { timeoutMs: 30_000, what: "run.adopted for the sub-run" });
    env.check("the SAME task's next Attempt (A, attempt 2) takes the frozen sub-run: one run.adopted{by: retry, previous: A's first session}", !!adopted && adopted.by === "retry" && adopted.previous === A, j(adopted));
    await tryRefuse("sub-run, now owned by A's second Attempt <- B's second Attempt", B2, S1);
    await tryRefuse("sub-run, now owned by A's second Attempt <- A's FIRST (ended) session", A, S1);
    const ownNow = await adopt(A2, S1);
    env.check("(control) the new owner's own adopt answers adopted:false (no second run.adopted)", ownNow.ok === true && ownNow.adopted === false && (await env.evs("run.adopted", (e) => e.run === S1)).length === 1, j(ownNow));
    await cancelRunBestEffort(env, OX, T.runId);
  });
});
