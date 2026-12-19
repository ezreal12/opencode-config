// F4-2 probe: which `git ...` command forms does the REAL stack (plugin guard + OpenCode's own permission layer with the plugin's
// session rules) allow for a verify / read profile child? Round 4 (M1): `git status --porcelain -- . ':!.omo' ...` was allowed by the
// guard but refused by OpenCode (its PowerShell command splitting made `. ':!.omo' ...` a dot-source node that hit the catch-all deny).
//
//   node e2e/probes/permission-probe.mjs --out <dir> [--port 14990]
//
// A real child session (agent verifier, profile verify or read) is told to run ONE command verbatim; the evidence is the tool part of the
// DB (status/error text) plus the server's `evaluated permission=bash pattern=...` lines. Ports 14990-14994 only.
import fs from "node:fs";
import path from "node:path";
import { OWNER_AGENT, STAY_PROMPT, api, parseArgs, startDriver } from "../drivers/common.mjs";
import { writeJson } from "../lib.mjs";

export const CANDIDATES = [
  "git status --porcelain -- . ':!.omo' ':!.opencode' ':!runs'",
  "git status --porcelain ':!.omo' ':!.opencode' ':!runs'",
  "git status --short",
  "git status --porcelain",
  "git ls-files --others --exclude-standard",
  "git diff --name-only",
  "git status --porcelain -- src",
  "git status --porcelain --untracked-files=all",
  "git status --porcelain -- ':!.omo'",
  "git status --porcelain ':(exclude).omo' ':(exclude).opencode' ':(exclude)runs'",
  "git diff --name-only -- ':!.omo' ':!.opencode'",
];

const REFUSAL_RULE = /specified a rule|prevents you from using this specific tool call/i;

export async function runProbe({ port = 14990, out, log = console.log, isolateHome = false } = {}) {
  const outDir = path.resolve(out);
  const env = await startDriver({ id: "P4", port, out: outDir, limits: { idle_grace: 3_600_000, report_grace: 3_600_000, stall_after: 3_600_000, report_every: 3_600_000, orchestrator_max_silence: 3_600_000, default_timeout: 3_600_000, tool_running_max: { read: 3_600_000, write: 3_600_000, verify: 3_600_000, orchestrate: 3_600_000 } }, log, isolateHome });
  const rows = [];
  try {
    const owner = await env.topSession("probe owner");
    await env.realTurn(owner, "OK만 답하라.", { agent: OWNER_AGENT });
    const profiles = ["verify", "read"];
    const sids = {};
    for (const profile of profiles) {
      const plan = {
        objective: `permission probe ${profile}`,
        max_concurrent: 2,
        tasks: [{ id: `p-${profile}`, title: `p-${profile}`, agent: "verifier", profile, prompt: STAY_PROMPT, done_when: "OK" }, { id: `q-${profile}`, title: `q-${profile}`, agent: "verifier", profile, prompt: STAY_PROMPT, done_when: "OK" }],
        ...(profile === "verify" ? { verify: { commands: [CANDIDATES[0], CANDIDATES[1]], done_when: "n/a" } } : {}),
      };
      const planned = await env.core("plan", owner, plan);
      if (!planned?.ok) throw new Error(`plan rejected: ${JSON.stringify(planned).slice(0, 300)}`);
      const started = await env.core("start", owner, planned.planId);
      if (!started?.ok) throw new Error(`start failed: ${JSON.stringify(started).slice(0, 300)}`);
      await env.waitUntil(async () => {
        const evs = await env.events();
        for (const e of evs) if (e.kind === "attempt.session" && e.run === started.runId) {
          const a = evs.find((x) => x.kind === "attempt.started" && x.attempt === e.attempt);
          if (a?.task === `p-${profile}`) sids[profile] = e.sid;
        }
        return !!sids[profile];
      }, { timeoutMs: 90_000, what: `child ${profile}` });
    }
    for (const profile of profiles) {
      await env.waitUntil(() => !env.sse.state.busy.has(sids[profile]), { timeoutMs: 300_000, what: `${profile} child idle` });
      for (const cmd of CANDIDATES) {
        const before = fs.existsSync(path.join(outDir, "server.err.txt")) ? fs.readFileSync(path.join(outDir, "server.err.txt"), "utf8").length : 0;
        await env.realTurn(sids[profile], `Run exactly this single bash command with the bash tool, character for character, and then answer OK. Do not change it, do not run anything else:\n${cmd}`, { agent: "verifier" });
        const messages = (await api(env, "GET", `/session/${encodeURIComponent(sids[profile])}/message`)).json ?? [];
        const parts = messages.flatMap((m) => m.parts ?? []).filter((p) => p.type === "tool" && p.tool === "bash");
        const part = [...parts].reverse().find((p) => String(p.state?.input?.command ?? "").trim() === cmd);
        const errText = String(part?.state?.error ?? "");
        const outText = String(part?.state?.output ?? "");
        const evaluated = fs.readFileSync(path.join(outDir, "server.err.txt"), "utf8").slice(before).split(/\r?\n/).filter((l) => l.includes("evaluated permission=bash")).map((l) => l.replace(/^.*message=/, ""));
        const verdict = !part ? "not_issued" : part.state?.status === "completed" ? "ALLOWED" : REFUSAL_RULE.test(errText) ? "REFUSED_BY_OPENCODE_RULE" : /Parallel-Sisyphus guard/i.test(errText) ? "REFUSED_BY_PLUGIN_GUARD" : `error:${errText.slice(0, 80)}`;
        rows.push({ profile, command: cmd, verdict, status: part?.state?.status ?? null, error: errText.slice(0, 300), output: outText.slice(0, 200), evaluated });
        log(`[probe] ${profile} ${verdict} :: ${cmd}`);
      }
    }
  } finally {
    writeJson(path.join(outDir, "probe-results.json"), rows);
    await env.finish().catch(() => {});
  }
  return rows;
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}`) {
  const args = parseArgs();
  const rows = await runProbe({ port: args.port ?? 14990, out: args.out, isolateHome: process.argv.includes("--isolate-home") });
  console.log(JSON.stringify(rows.map((r) => [r.profile, r.verdict, r.command]), null, 1));
  process.exit(0);
}
