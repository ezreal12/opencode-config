// Golden evidence builder (reconciler, 5.24 shape guard).
//
// Runs the REAL core (plus the real tools and the real plugin hooks) on the fake runtime and records what a real server would have
// stored: sessions, user and assistant messages, tool parts. `writeEvidence()` writes that in the layout the E2E harness writes
// (meta.json, journal/<run>.jsonl, db/{session,message,part}.jsonl), so the REAL checker (e2e/checks.mjs) can judge it.
// If the core changes a journal record shape, or the checker guesses a shape the core does not write, a unit test built on this
// file fails - before anything runs on a real server.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tool } from "@opencode-ai/plugin";
import * as render from "../render.mjs";
import { createTools } from "../tools.mjs";
import { createHooks } from "../plugin-hooks.mjs";
import { createHarness } from "./fake-runtime.mjs";
import { TMP_PREFIX } from "../e2e/lib.mjs";

export const GOLDEN_PROJ = "C:/tmp/golden-proj";
export const GOLDEN_ROOT = "ses_root";

export function createGolden({ limits = {}, proj = GOLDEN_PROJ, humanText = "병렬로 처리해줘" } = {}) {
  const h = createHarness({ limits, sessionPrefix: "ses_g", directory: proj, projectRoot: proj });
  const { clock, fake, core } = h;
  const tools = createTools({ core, runtime: fake, render, tool, clock });
  const { hooks } = createHooks({ core, runtime: fake, tools, clock, env: {}, serverUrl: "http://127.0.0.1:1" });
  const db = { messages: [], parts: [], humanInputs: [{ kind: "human", t: clock.now(), text: humanText }] };
  const asst = new Map(); // sid -> id of the latest assistant message (tool parts hang on it)
  let n = 0;
  const uid = (p) => `${p}_${String(++n).padStart(4, "0")}`;
  const userId = () => `msg_${(clock.now() + n++).toString(16).padStart(12, "0")}GoLdEnAbCdEfGh`;

  db.messages.push({ id: "msg_root_user", session_id: GOLDEN_ROOT, time_created: clock.now(), data: { role: "user", agent: "Parallel-Sisyphus" } });
  db.parts.push({ id: uid("pt"), message_id: "msg_root_user", session_id: GOLDEN_ROOT, time_created: clock.now(), data: { type: "text", text: humanText } });
  db.messages.push({ id: "msg_root_asst", session_id: GOLDEN_ROOT, time_created: clock.now(), data: { role: "assistant", agent: "Parallel-Sisyphus", cost: 0, time: { created: clock.now() } } });
  asst.set(GOLDEN_ROOT, "msg_root_asst");

  // every supervisor prompt is a user message of the receiving session (what the server stores)
  const origPrompt = fake.prompt;
  fake.prompt = async (sid, text, options = {}) => {
    const res = await origPrompt(sid, text, options);
    const id = res.messageID;
    db.messages.push({ id, session_id: sid, time_created: clock.now(), data: { role: "user", agent: options.agent ?? "Parallel-Worker", time: { created: clock.now() } } });
    db.parts.push({ id: uid("pt"), message_id: id, session_id: sid, time_created: clock.now(), data: { type: "text", text } });
    return res;
  };
  // an assistant step the child took (answers `parentID`)
  const origStep = fake.assistantStep;
  fake.assistantStep = (sid, opts = {}) => {
    const id = opts.id ?? `msg_asst_${uid("a")}`;
    const parentID = opts.parentID ?? [...db.messages].reverse().find((m) => m.session_id === sid && m.data.role === "user")?.id;
    db.messages.push({ id, session_id: sid, time_created: clock.now(), data: { role: "assistant", agent: opts.agent ?? "Parallel-Worker", parentID, cost: opts.costDelta ?? 0, time: { created: clock.now(), completed: opts.completed ?? clock.now() + 1 } } });
    asst.set(sid, id);
    return origStep(sid, { ...opts, id, parentID });
  };

  /** A tool call as OpenCode makes it: guard hook before, the tool, after hook; the result is stored as a tool part. */
  async function call(sid, name, args = {}, { run = null, output: forced } = {}) {
    const callID = uid("call");
    const t0 = clock.now();
    let status = "completed";
    let output = "";
    let finalArgs = args;
    const box = { args: { ...args } };
    try {
      await hooks["tool.execute.before"]({ tool: name, sessionID: sid, callID }, box);
      finalArgs = box.args;
      if (forced !== undefined) output = forced;
      else if (tools[name]) {
        output = await tools[name].execute(finalArgs, { sessionID: sid, abort: new AbortController().signal, directory: proj, callID });
      } else output = "ok";
      await hooks["tool.execute.after"]({ tool: name, sessionID: sid, callID, args: finalArgs }, { output });
    } catch (e) {
      status = "error";
      output = String(e?.message ?? e);
    }
    const mid = asst.get(sid) ?? (() => {
      const id = `msg_asst_${uid("a")}`;
      db.messages.push({ id, session_id: sid, time_created: clock.now(), data: { role: "assistant", agent: "Parallel-Worker", cost: 0, time: { created: clock.now() } } });
      asst.set(sid, id);
      return id;
    })();
    const state = { status, input: finalArgs, output: String(output), time: { start: t0, end: clock.now() } };
    db.parts.push({ id: uid("pt"), message_id: mid, session_id: sid, time_created: t0, data: { type: "tool", tool: name, callID, state } });
    return { status, output: String(output), callID };
  }

  /** The child's next assistant step answers the latest supervisor message that was sent to it (control or prompt). */
  async function acked(sid, opts = {}) {
    const last = fake.promptsTo(sid).at(-1);
    await fake.stored(sid, last.messageID);
    if (!last.noReply) await fake.assistantStep(sid, { parentID: last.messageID, ...opts });
    else await fake.assistantStep(sid, { ...opts });
    return last.messageID;
  }

  function sessionRows() {
    const rows = [{ id: GOLDEN_ROOT, parent_id: null, title: "root", directory: proj, permission: "[]", cost: 0 }];
    for (const s of fake.sessions) {
      const cost = db.messages.filter((m) => m.session_id === s.id && m.data.role === "assistant").reduce((a, m) => a + (m.data.cost ?? 0), 0);
      rows.push({ id: s.id, parent_id: s.parentID ?? GOLDEN_ROOT, title: s.title ?? "", directory: proj, permission: JSON.stringify(s.permission ?? []), cost });
    }
    return rows;
  }

  function writeEvidence({ scenario = "G", seedFiles = {}, files = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}golden-`));
    const jl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const meta = { scenario, round: "golden", proj, rootSessionId: GOLDEN_ROOT, humanInputs: db.humanInputs, limits, pluginContract: 2, startedAt: 1, endedAt: clock.now() };
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
    fs.mkdirSync(path.join(dir, "journal"));
    for (const [runId, events] of h.journal.loadAll()) fs.writeFileSync(path.join(dir, "journal", `${runId}.jsonl`), jl(events));
    fs.mkdirSync(path.join(dir, "db"));
    fs.writeFileSync(path.join(dir, "db", "session.jsonl"), jl(sessionRows()));
    fs.writeFileSync(path.join(dir, "db", "message.jsonl"), jl(db.messages.map((m) => ({ ...m, time_updated: m.time_created }))));
    fs.writeFileSync(path.join(dir, "db", "part.jsonl"), jl(db.parts.map((p) => ({ ...p, time_updated: p.time_created }))));
    fs.writeFileSync(path.join(dir, "sse.jsonl"), "");
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, "project", rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, "project", rel), content, "utf8");
    }
    void seedFiles;
    return dir;
  }

  return { h, core, fake, clock, tools, hooks, db, call, acked, sessionRows, writeEvidence, root: GOLDEN_ROOT, proj };
}
