// InServer adapter: implements the SessionRuntime port (CONTRACT + CONTRACT-v2 section 2) on top of the plugin `client`
// (SDK v1 style, results are { data, error }) plus plain fetch for the calls the SDK does not offer.
//
// Every method rejects on failure, except toast() and selectSession(), which swallow errors.
// All requests carry the `directory` query so they hit the same project instance as the plugin.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";

const REPLIES = new Set(["once", "always", "reject"]);
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const FETCH_TIMEOUT_MS = 30_000;

// Owner wake/event prompts from the Supervisor (core.mjs `wakeText`) always start with this exact header. Such
// prompts are synthetic machine input, not a human turn; ordinary child task prompts never start with it.
const OWNER_WAKE_PREFIX = "[Verifier-Engine] events from your runs:";
const OWNER_WAKE_ORIGIN = "verifier-engine:owner-wake";

function isOwnerWakePrompt(text) {
  return typeof text === "string" && text.startsWith(OWNER_WAKE_PREFIX);
}

// TextPartInput carries `synthetic`/`ignored` (excluded by the experience plugin) and an open `metadata` map,
// where the wake origin is recorded (a text part has no top-level `origin` field).
function buildTextPart(text, { synthetic, origin } = {}) {
  const part = { type: "text", text };
  if (synthetic) part.synthetic = true;
  if (typeof origin === "string" && origin.length > 0) part.metadata = { origin };
  return part;
}

function describeError(error) {
  try {
    const s = typeof error === "string" ? error : JSON.stringify(error);
    return String(s).slice(0, 300);
  } catch {
    return String(error).slice(0, 300);
  }
}

// SDK calls return { data, error }. Anything with `error` is a failure; a bare value is passed through.
function unwrap(res, what) {
  if (res && typeof res === "object" && res.error) {
    throw new Error(`${what} failed: ${describeError(res.error)}`);
  }
  if (res && typeof res === "object" && ("data" in res || "error" in res)) return res.data;
  return res;
}

function defaultExec(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { cwd: opts.cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (err, stdout, stderr) => {
        if (err) {
          err.stderr = err.stderr ?? stderr;
          reject(err);
        } else resolve({ stdout, stderr });
      },
    );
  });
}

// `git status --porcelain -z`: "XY path\0", and renames/copies add the old path as a following entry.
function parsePorcelainZ(stdout) {
  const out = new Set();
  const parts = String(stdout ?? "").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    out.add(entry.slice(3).replaceAll("\\", "/"));
    if (x === "R" || x === "C" || y === "R" || y === "C") i++; // skip the original path
  }
  return [...out].sort();
}

export function createInServerRuntime({
  client,
  serverUrl,
  directory,
  fetchImpl,
  exec,
  env = process.env,
  serverPassword,
  serverUsername,
  clock,
} = {}) {
  const base = String(serverUrl ?? "");
  const doFetch = fetchImpl ?? ((...a) => globalThis.fetch(...a));
  const run = exec ?? defaultExec;
  const password = serverPassword ?? env.OPENCODE_SERVER_PASSWORD;
  const username = serverUsername ?? env.OPENCODE_SERVER_USERNAME ?? "opencode";
  const authorization = password ? "Basic " + Buffer.from(`${username}:${password}`, "utf8").toString("base64") : null;
  const now = () => (clock ? clock.now() : Date.now());

  // ---- message ids in the server format (G24): "msg_" + 12 hex (time) + 14 base62 ----
  let idCounter = 0;
  function newMessageID() {
    idCounter = (idCounter + 1) & 0xfff;
    const v = (BigInt(Math.trunc(now())) * 0x1000n + BigInt(idCounter)) & 0xffffffffffffn;
    let tail = "";
    for (const byte of randomBytes(14)) tail += BASE62[byte % 62];
    return "msg_" + v.toString(16).padStart(12, "0") + tail;
  }

  // ---- plain HTTP for what the SDK lacks ----
  function urlFor(path, dir = directory) {
    const u = new URL(path, base.endsWith("/") ? base : base + "/");
    if (dir) u.searchParams.set("directory", dir);
    return u.toString();
  }
  async function http(method, path, body) {
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (authorization) headers.authorization = authorization;
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = clock && ctl ? clock.setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS) : null;
    try {
      const res = await doFetch(urlFor(path), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctl?.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`${method} ${path} -> HTTP ${res.status} ${text.slice(0, 200)}`);
        err.status = res.status;
        throw err;
      }
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } finally {
      if (timer !== null && clock) clock.clearTimeout(timer);
    }
  }

  const q = (dir = directory) => (dir ? { directory: dir } : {});

  const api = {
    async createSession({ parentID, title, permission, directory: dir, metadata } = {}) {
      const body = {};
      if (parentID !== undefined) body.parentID = parentID;
      if (title !== undefined) body.title = title;
      if (permission !== undefined) body.permission = permission;
      if (metadata !== undefined) body.metadata = metadata; // {ve:{run,task,attempt}}: the fork mark (5.24.9, G22)
      const data = unwrap(await client.session.create({ body, query: q(dir) }), "session.create");
      if (!data || !data.id) throw new Error("session.create returned no session id");
      return { id: data.id };
    },

    /**
     * Sends a prompt without waiting for the model. The caller's messageID is stored by the server as the id of the
     * user message (G24); an assistant reply then carries it as parentID. A 204 only means "queued", not "stored".
     * The id is returned so the core can journal it before it learns anything else about the message.
     *
     * Owner wake/event messages the Supervisor sends to the top-level session are machine-generated. They are
     * marked `synthetic` (TextPartInput.synthetic) with an `origin` in `metadata` so the experience plugin's
     * human-turn detector (experience-system/core.mjs `hasHumanText`) skips them. Ordinary child task prompts stay
     * untagged: the experience layer excludes them by the child session's parentID, not by this marker. The
     * `synthetic`/`origin` options let a caller set the marker explicitly; owner-wake text (detected by the
     * Supervisor's fixed header) is marked automatically.
     */
    async prompt(sid, text, { agent, model, noReply, messageID, synthetic, origin } = {}) {
      const id = messageID || newMessageID();
      const body = {};
      if (agent !== undefined) body.agent = agent;
      if (model !== undefined) body.model = model;
      if (noReply) body.noReply = true;
      body.messageID = id;
      const wake = isOwnerWakePrompt(text);
      const partOrigin = origin ?? (wake ? OWNER_WAKE_ORIGIN : undefined);
      body.parts = [buildTextPart(text, { synthetic: synthetic === true || wake, origin: partOrigin })];
      unwrap(await client.session.promptAsync({ path: { id: sid }, body, query: q() }), "session.promptAsync");
      return { messageID: id };
    },

    async abort(sid) {
      unwrap(await client.session.abort({ path: { id: sid }, query: q() }), "session.abort");
    },

    async listAgents() {
      let data;
      if (typeof client?.app?.agents === "function") {
        data = unwrap(await client.app.agents({ query: q() }), "app.agents");
      } else {
        data = await http("GET", "/agent");
      }
      if (!Array.isArray(data)) throw new Error("agent list is not an array");
      return data.map((a) => a.name).filter((n) => typeof n === "string");
    },

    async parentModel(sid) {
      const data = unwrap(await client.session.messages({ path: { id: sid }, query: q() }), "session.messages");
      const list = Array.isArray(data) ? data : [];
      for (let i = list.length - 1; i >= 0; i--) {
        const info = list[i]?.info;
        if (info?.role === "user" && info.model?.providerID && info.model?.modelID) {
          return { providerID: info.model.providerID, modelID: info.model.modelID };
        }
      }
      return null;
    },

    /** The agent the session runs as: the agent of its latest user message. A bare prompt would run as the server default. */
    async sessionAgent(sid) {
      const data = unwrap(await client.session.messages({ path: { id: sid }, query: q() }), "session.messages");
      const list = Array.isArray(data) ? data : [];
      for (let i = list.length - 1; i >= 0; i--) {
        const info = list[i]?.info;
        if (info?.role === "user" && typeof info.agent === "string" && info.agent) return info.agent;
      }
      return null;
    },

    async pendingPermissions() {
      const data = await http("GET", "/permission");
      if (!Array.isArray(data)) return [];
      return data.map((r) => {
        const raw = r.patterns ?? r.pattern ?? [];
        return {
          id: r.id,
          sessionID: r.sessionID,
          permission: r.permission ?? r.type,
          patterns: Array.isArray(raw) ? raw : [raw],
        };
      });
    },

    async replyPermission(requestId, reply, message) {
      if (!REPLIES.has(reply)) throw new Error(`invalid permission reply: ${String(reply)} (use once|always|reject)`);
      const body = { reply };
      if (message !== undefined) body.message = message;
      await http("POST", `/permission/${encodeURIComponent(requestId)}/reply`, body);
    },

    async toast(message, variant = "info") {
      try {
        const res = await client.tui.showToast({ body: { title: "Verifier-Engine", message, variant }, query: q() });
        void res; // an { error } result is also ignored on purpose
      } catch {
        // toast must never break the supervisor
      }
    },

    async selectSession(sid) {
      try {
        await http("POST", "/tui/select-session", { sessionID: sid });
      } catch {
        // no TUI attached or old server: ignore
      }
    },

    /** GET /session/:id (hook-safe: plain fetch). null when the server does not know the session. */
    async sessionInfo(sid) {
      let data;
      try {
        data = await http("GET", `/session/${encodeURIComponent(sid)}`);
      } catch (e) {
        if (e?.status === 404) return null;
        throw e;
      }
      if (!data || typeof data !== "object" || !data.id) return null;
      return {
        id: data.id,
        parentID: data.parentID ?? null,
        metadata: data.metadata && typeof data.metadata === "object" ? data.metadata : null,
        time: data.time ?? null,
      };
    },

    /**
     * Merges `metadata` into the stored metadata. PATCH /session replaces the whole object (G22), so this reads first
     * and writes the merge back. The `ve` mark survives unless the caller passes a new ps OBJECT.
     */
    async setMetadata(sid, metadata) {
      const cur = await http("GET", `/session/${encodeURIComponent(sid)}`); // throws on 404: an unknown session is a caller error
      const base = cur?.metadata && typeof cur.metadata === "object" ? cur.metadata : {};
      const merged = { ...base, ...(metadata ?? {}) };
      const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
      if (isObj(base.ve) && !isObj(merged.ve)) merged.ve = base.ve;
      await http("PATCH", `/session/${encodeURIComponent(sid)}`, { metadata: merged });
    },

    /** Pause step 2/3 (5.24.12): reject every pending permission request of the given session(s). Never approves. */
    async rejectAllPermissions(sidOrList) {
      const want = new Set(Array.isArray(sidOrList) ? sidOrList : [sidOrList]);
      const pending = await api.pendingPermissions();
      const mine = pending.filter((r) => want.has(r.sessionID));
      let rejected = 0;
      let failure = null;
      await Promise.all(
        mine.map(async (r) => {
          try {
            await api.replyPermission(r.id, "reject");
            rejected++;
          } catch (e) {
            if (e?.status === 404 || e?.status === 410) return; // answered or expired meanwhile: nothing left to reject
            failure ??= e;
          }
        }),
      );
      if (failure) {
        failure.rejected = rejected;
        throw failure;
      }
      return { rejected };
    },

    /** Completed tool parts of one tool in a session's history, oldest first (fork prover, 5.24.9). */
    async completedToolParts(sid, toolName) {
      const data = unwrap(await client.session.messages({ path: { id: sid }, query: q() }), "session.messages");
      const out = [];
      for (const m of Array.isArray(data) ? data : []) {
        for (const p of m?.parts ?? []) {
          if (p?.type !== "tool" || p.tool !== toolName || p.state?.status !== "completed") continue;
          out.push({ callID: p.callID, messageID: m.info?.id ?? p.messageID, output: String(p.state?.output ?? "") });
        }
      }
      return out;
    },

    async changedFiles() {
      try {
        const { stdout } = await run("git", ["status", "--porcelain", "-z", "-uall"], { cwd: directory });
        return parsePorcelainZ(stdout);
      } catch (e) {
        const notRepo = e?.code === 128 || /not a git repository/i.test(String(e?.stderr ?? "") + String(e?.message ?? ""));
        if (notRepo) return [];
        throw e;
      }
    },
  };
  return api;
}
