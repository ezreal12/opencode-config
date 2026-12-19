import { test } from "node:test";
import assert from "node:assert/strict";
import { createInServerRuntime } from "../runtime-inserver.mjs";

// ---- test doubles at the two seams: the plugin `client` and `fetch` ----

function makeClient(overrides = {}) {
  const calls = [];
  const rec = (name, result) => async (opts) => {
    calls.push({ name, opts });
    const r = typeof result === "function" ? result(opts) : result;
    if (r instanceof Error) throw r;
    return r;
  };
  const client = {
    session: {
      create: rec("session.create", (o) => ({ data: { id: "ses_child1", parentID: o.body.parentID } })),
      promptAsync: rec("session.promptAsync", { data: undefined }),
      abort: rec("session.abort", { data: true }),
      messages: rec("session.messages", { data: [] }),
    },
    app: { agents: rec("app.agents", { data: [{ name: "OpenCode-Builder" }, { name: "general" }] }) },
    tui: { showToast: rec("tui.showToast", { data: true }) },
  };
  for (const [path, result] of Object.entries(overrides)) {
    const [ns, fn] = path.split(".");
    client[ns][fn] = rec(path, result);
  }
  return { client, calls };
}

function makeFetch(responder) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body });
    const r = responder ? responder(String(url), init) : { status: 200, json: null };
    const text = r.json === undefined || r.json === null ? "" : JSON.stringify(r.json);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
  return { fetchImpl, calls };
}

const clock = { now: () => 1_000, setTimeout: () => 0, clearTimeout: () => {} };

function build({ client, fetchImpl, exec, env = {}, extra = {} } = {}) {
  const c = client ? { client } : makeClient();
  const f = fetchImpl ? { fetchImpl } : makeFetch();
  return {
    rt: createInServerRuntime({
      client: c.client,
      serverUrl: new URL("http://127.0.0.1:4096"),
      directory: "C:\\proj\\한글",
      fetchImpl: f.fetchImpl,
      exec,
      env,
      clock,
      ...extra,
    }),
    clientCalls: c.calls,
    fetchCalls: f.calls,
  };
}

// ---- createSession ----

test("createSession sends parentID, title, permission and the directory query, and returns the id", async () => {
  const c = makeClient();
  const { rt } = build({ client: c.client });
  const permission = [
    { permission: "*", pattern: "*", action: "deny" },
    { permission: "read", pattern: "*", action: "allow" },
  ];
  const out = await rt.createSession({ parentID: "ses_parent", title: "[PS 7f3a·w01·d1] 한글 제목", permission });
  assert.deepEqual(out, { id: "ses_child1" });
  assert.equal(c.calls.length, 1);
  assert.equal(c.calls[0].name, "session.create");
  assert.deepEqual(c.calls[0].opts, {
    body: { parentID: "ses_parent", title: "[PS 7f3a·w01·d1] 한글 제목", permission },
    query: { directory: "C:\\proj\\한글" },
  });
});

test("createSession sends the ps metadata mark next to parentID, title and permission", async () => {
  const c = makeClient();
  const { rt } = build({ client: c.client });
  const metadata = { ps: { run: "7f3a", task: "w01", attempt: 1 } };
  await rt.createSession({ parentID: "ses_parent", title: "t", metadata });
  assert.deepEqual(c.calls[0].opts.body, { parentID: "ses_parent", title: "t", metadata });
});

test("createSession uses a per-call directory over the default and omits undefined fields", async () => {
  const c = makeClient();
  const { rt } = build({ client: c.client });
  await rt.createSession({ parentID: "ses_p", directory: "D:\\other" });
  assert.deepEqual(c.calls[0].opts, { body: { parentID: "ses_p" }, query: { directory: "D:\\other" } });
});

test("createSession rejects when the server returns an error", async () => {
  const { client } = makeClient({ "session.create": { error: { name: "BadRequest" }, data: undefined } });
  const { rt } = build({ client });
  await assert.rejects(rt.createSession({ parentID: "ses_p", title: "t" }), /session\.create.*BadRequest/s);
});

test("createSession rejects when the client throws", async () => {
  const { client } = makeClient({ "session.create": new Error("ECONNREFUSED") });
  const { rt } = build({ client });
  await assert.rejects(rt.createSession({ parentID: "ses_p" }), /ECONNREFUSED/);
});

test("createSession rejects when the response has no session id", async () => {
  const { client } = makeClient({ "session.create": { data: {} } });
  const { rt } = build({ client });
  await assert.rejects(rt.createSession({ parentID: "ses_p" }), /no session id/);
});

// ---- prompt (v2: the caller's messageID goes to the server and comes back) ----

const MID = "msg_1b679837d001tjbqLakOzAPwDQ";

test("prompt sends agent, model, the caller messageID and the text as a single text part (Hangul round trip) and returns the messageID", async () => {
  const c = makeClient();
  const { rt } = build({ client: c.client });
  const out = await rt.prompt("ses_child1", "작업을 시작하세요: 파일 정리", {
    agent: "OpenCode-Builder",
    model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
    messageID: MID,
  });
  assert.deepEqual(out, { messageID: MID });
  assert.deepEqual(c.calls[0], {
    name: "session.promptAsync",
    opts: {
      path: { id: "ses_child1" },
      body: {
        agent: "OpenCode-Builder",
        model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
        messageID: MID,
        parts: [{ type: "text", text: "작업을 시작하세요: 파일 정리" }],
      },
      query: { directory: "C:\\proj\\한글" },
    },
  });
});

test("prompt with noReply sets body.noReply and omits agent/model when not given", async () => {
  const c = makeClient();
  const { rt } = build({ client: c.client });
  await rt.prompt("ses_child1", "참고: 메모", { noReply: true, messageID: MID });
  assert.deepEqual(c.calls[0].opts.body, { noReply: true, messageID: MID, parts: [{ type: "text", text: "참고: 메모" }] });
});

test("prompt invents a server-format messageID when the caller gave none (the core always gives one, so this is a safety net)", async () => {
  const c = makeClient();
  const { rt } = build({ client: c.client });
  const out = await rt.prompt("ses_child1", "hi");
  assert.match(out.messageID, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.equal(c.calls[0].opts.body.messageID, out.messageID);
});

test("prompt rejects on a server error and on a thrown client error", async () => {
  const a = makeClient({ "session.promptAsync": { error: { name: "NotFoundError" } } });
  await assert.rejects(build({ client: a.client }).rt.prompt("ses_x", "t", { messageID: MID }), /promptAsync.*NotFoundError/s);
  const b = makeClient({ "session.promptAsync": new Error("socket hang up") });
  await assert.rejects(build({ client: b.client }).rt.prompt("ses_x", "t", { messageID: MID }), /socket hang up/);
});

test("the port no longer exposes wasSent: who sent a message is decided from the messageIDs in the journal", () => {
  assert.equal("wasSent" in build().rt, false);
});

// ---- abort ----

test("abort calls session.abort with the id and directory, and rejects on error", async () => {
  const c = makeClient();
  await build({ client: c.client }).rt.abort("ses_child1");
  assert.deepEqual(c.calls[0], {
    name: "session.abort",
    opts: { path: { id: "ses_child1" }, query: { directory: "C:\\proj\\한글" } },
  });
  const bad = makeClient({ "session.abort": { error: { name: "NotFoundError" } } });
  await assert.rejects(build({ client: bad.client }).rt.abort("ses_x"), /abort.*NotFoundError/s);
});

// ---- listAgents ----

test("listAgents returns the agent names from the client", async () => {
  const c = makeClient();
  const names = await build({ client: c.client }).rt.listAgents();
  assert.deepEqual(names, ["OpenCode-Builder", "general"]);
  assert.deepEqual(c.calls[0].opts, { query: { directory: "C:\\proj\\한글" } });
});

test("listAgents falls back to GET /agent when the client has no app.agents", async () => {
  const c = makeClient();
  delete c.client.app;
  const f = makeFetch(() => ({ status: 200, json: [{ name: "build", mode: "primary" }, { name: "explore", mode: "subagent" }] }));
  const { rt } = build({ client: c.client, fetchImpl: f.fetchImpl });
  assert.deepEqual(await rt.listAgents(), ["build", "explore"]);
  assert.equal(f.calls[0].method, "GET");
  assert.equal(f.calls[0].url, "http://127.0.0.1:4096/agent?directory=C%3A%5Cproj%5C%ED%95%9C%EA%B8%80");
});

test("listAgents rejects when the lookup fails (so the core can mark unverified_agent)", async () => {
  const { client } = makeClient({ "app.agents": { error: { name: "x" } } });
  await assert.rejects(build({ client }).rt.listAgents(), /agents/);
  const thrown = makeClient({ "app.agents": new Error("boom") });
  await assert.rejects(build({ client: thrown.client }).rt.listAgents(), /boom/);
});

// ---- parentModel ----

test("parentModel returns the model of the latest user message", async () => {
  const messages = [
    { info: { role: "user", model: { providerID: "a", modelID: "old" } }, parts: [] },
    { info: { role: "assistant", providerID: "a", modelID: "old" }, parts: [] },
    { info: { role: "user", model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" } }, parts: [] },
    { info: { role: "assistant", providerID: "opencode-go", modelID: "deepseek-v4.1-flash" }, parts: [] },
  ];
  const c = makeClient({ "session.messages": { data: messages } });
  const model = await build({ client: c.client }).rt.parentModel("ses_parent");
  assert.deepEqual(model, { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" });
  assert.deepEqual(c.calls[0].opts, { path: { id: "ses_parent" }, query: { directory: "C:\\proj\\한글" } });
});

test("parentModel is null when no user message carries a model", async () => {
  const c = makeClient({ "session.messages": { data: [{ info: { role: "assistant" }, parts: [] }] } });
  assert.equal(await build({ client: c.client }).rt.parentModel("ses_p"), null);
  const empty = makeClient({ "session.messages": { data: [] } });
  assert.equal(await build({ client: empty.client }).rt.parentModel("ses_p"), null);
});

test("parentModel rejects on a server error", async () => {
  const { client } = makeClient({ "session.messages": { error: { name: "NotFoundError" } } });
  await assert.rejects(build({ client }).rt.parentModel("ses_p"), /messages.*NotFoundError/s);
});

// ---- sessionAgent ----

test("sessionAgent returns the agent of the latest user message (the agent the session runs as)", async () => {
  const messages = [
    { info: { role: "user", agent: "OpenCode-Builder" }, parts: [] },
    { info: { role: "assistant" }, parts: [] },
    { info: { role: "user", agent: "Parallel-Sisyphus" }, parts: [] },
    { info: { role: "assistant" }, parts: [] },
  ];
  const c = makeClient({ "session.messages": { data: messages } });
  assert.equal(await build({ client: c.client }).rt.sessionAgent("ses_parent"), "Parallel-Sisyphus");
});

test("sessionAgent is null when no user message names an agent, and rejects on a server error", async () => {
  const c = makeClient({ "session.messages": { data: [{ info: { role: "user" }, parts: [] }] } });
  assert.equal(await build({ client: c.client }).rt.sessionAgent("ses_p"), null);
  const { client } = makeClient({ "session.messages": { error: { name: "NotFoundError" } } });
  await assert.rejects(build({ client }).rt.sessionAgent("ses_p"), /messages.*NotFoundError/s);
});

// ---- permissions (plain fetch) ----

test("pendingPermissions lists GET /permission and keeps id, sessionID, permission, patterns", async () => {
  const f = makeFetch(() => ({
    status: 200,
    json: [
      { id: "per_1", sessionID: "ses_a", permission: "bash", patterns: ["echo x > f"], metadata: {}, always: [] },
      { id: "per_2", sessionID: "ses_b", type: "edit", pattern: "src/a.js" },
    ],
  }));
  const { rt } = build({ fetchImpl: f.fetchImpl });
  const list = await rt.pendingPermissions();
  assert.deepEqual(list, [
    { id: "per_1", sessionID: "ses_a", permission: "bash", patterns: ["echo x > f"] },
    { id: "per_2", sessionID: "ses_b", permission: "edit", patterns: ["src/a.js"] },
  ]);
  assert.equal(f.calls[0].method, "GET");
  assert.equal(f.calls[0].url.startsWith("http://127.0.0.1:4096/permission?directory="), true);
});

test("pendingPermissions rejects on a non-2xx response", async () => {
  const f = makeFetch(() => ({ status: 500, json: { error: "boom" } }));
  await assert.rejects(build({ fetchImpl: f.fetchImpl }).rt.pendingPermissions(), /500/);
});

test("replyPermission POSTs {reply} to /permission/{id}/reply as UTF-8 JSON", async () => {
  const f = makeFetch(() => ({ status: 200, json: true }));
  const { rt } = build({ fetchImpl: f.fetchImpl });
  await rt.replyPermission("per_1", "once");
  assert.equal(f.calls[0].method, "POST");
  assert.equal(f.calls[0].url.startsWith("http://127.0.0.1:4096/permission/per_1/reply?directory="), true);
  assert.equal(f.calls[0].headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(f.calls[0].body), { reply: "once" });
});

test("replyPermission accepts always/reject, an optional message, and refuses other replies", async () => {
  const f = makeFetch(() => ({ status: 200, json: true }));
  const { rt } = build({ fetchImpl: f.fetchImpl });
  await rt.replyPermission("per_2", "reject", "거부합니다");
  assert.deepEqual(JSON.parse(f.calls[0].body), { reply: "reject", message: "거부합니다" });
  await assert.rejects(rt.replyPermission("per_2", "maybe"), /reply/);
  assert.equal(f.calls.length, 1, "no request for an invalid reply");
});

test("replyPermission rejects when the server answers an error", async () => {
  const f = makeFetch(() => ({ status: 404, json: { name: "PermissionNotFoundError" } }));
  await assert.rejects(build({ fetchImpl: f.fetchImpl }).rt.replyPermission("per_x", "once"), /404/);
});

test("the request id is URL-encoded in the path", async () => {
  const f = makeFetch(() => ({ status: 200, json: true }));
  await build({ fetchImpl: f.fetchImpl }).rt.replyPermission("per/1 x", "once");
  assert.equal(f.calls[0].url.includes("/permission/per%2F1%20x/reply"), true);
});

// ---- sessionInfo / setMetadata / rejectAllPermissions (v2 port, CONTRACT-v2 section 2) ----

const PS = { run: "7f3a", task: "w01", attempt: 2 };
// shape of GET /session/:id recorded in G22 (metadata, parentID, time)
const SESSION_JSON = { id: "ses_c1", parentID: "ses_p", title: "t", directory: "x", metadata: { ps: PS, other: 1 }, time: { created: 10, updated: 20 } };

test("sessionInfo GETs /session/:id with the directory query and returns id, parentID, metadata and time", async () => {
  const f = makeFetch(() => ({ status: 200, json: SESSION_JSON }));
  const { rt } = build({ fetchImpl: f.fetchImpl });
  const info = await rt.sessionInfo("ses_c1");
  assert.deepEqual(info, { id: "ses_c1", parentID: "ses_p", metadata: { ps: PS, other: 1 }, time: { created: 10, updated: 20 } });
  assert.equal(f.calls[0].method, "GET");
  const u = new URL(f.calls[0].url);
  assert.equal(u.pathname, "/session/ses_c1");
  assert.equal(u.searchParams.get("directory"), "C:\\proj\\한글");
});

test("sessionInfo of a top-level session without metadata gives parentID null and metadata null", async () => {
  const f = makeFetch(() => ({ status: 200, json: { id: "ses_top", time: { created: 1, updated: 2 } } }));
  const info = await build({ fetchImpl: f.fetchImpl }).rt.sessionInfo("ses_top");
  assert.deepEqual(info, { id: "ses_top", parentID: null, metadata: null, time: { created: 1, updated: 2 } });
});

test("sessionInfo is null for a session the server does not know (404) and rejects on other errors", async () => {
  const gone = makeFetch(() => ({ status: 404, json: { name: "NotFoundError" } }));
  assert.equal(await build({ fetchImpl: gone.fetchImpl }).rt.sessionInfo("ses_gone"), null);
  const bad = makeFetch(() => ({ status: 500, json: { name: "boom" } }));
  await assert.rejects(build({ fetchImpl: bad.fetchImpl }).rt.sessionInfo("ses_x"), /500/);
});

test("sessionInfo carries Basic auth when a server password is set (fetch does not go through the SDK client)", async () => {
  const f = makeFetch(() => ({ status: 200, json: SESSION_JSON }));
  const { rt } = build({ fetchImpl: f.fetchImpl, env: { OPENCODE_SERVER_PASSWORD: "pw" } });
  await rt.sessionInfo("ses_c1");
  assert.equal(f.calls[0].headers.authorization, "Basic " + Buffer.from("opencode:pw").toString("base64"));
});

test("setMetadata MERGES into the stored metadata and keeps the ps mark (PATCH replaces the whole object, G22)", async () => {
  const f = makeFetch((url, init) => (init.method === "GET" ? { status: 200, json: SESSION_JSON } : { status: 200, json: SESSION_JSON }));
  const { rt } = build({ fetchImpl: f.fetchImpl });
  await rt.setMetadata("ses_c1", { note: "새 값", other: 2 });
  assert.deepEqual(f.calls.map((c) => c.method), ["GET", "PATCH"]);
  assert.equal(new URL(f.calls[1].url).pathname, "/session/ses_c1");
  assert.deepEqual(JSON.parse(f.calls[1].body), { metadata: { ps: PS, other: 2, note: "새 값" } });
});

test("setMetadata cannot drop the ps mark: a patch that carries ps:null or another client's wipe is repaired", async () => {
  const f = makeFetch(() => ({ status: 200, json: SESSION_JSON }));
  await build({ fetchImpl: f.fetchImpl }).rt.setMetadata("ses_c1", { ps: null, x: 1 });
  assert.deepEqual(JSON.parse(f.calls[1].body).metadata.ps, PS);
});

test("setMetadata may change ps itself when the caller passes a ps object (the supervisor bumps the attempt)", async () => {
  const f = makeFetch(() => ({ status: 200, json: SESSION_JSON }));
  await build({ fetchImpl: f.fetchImpl }).rt.setMetadata("ses_c1", { ps: { run: "7f3a", task: "w01", attempt: 3 } });
  assert.deepEqual(JSON.parse(f.calls[1].body).metadata.ps, { run: "7f3a", task: "w01", attempt: 3 });
});

test("setMetadata on a session without metadata just sets the given keys, and rejects when the session is unknown", async () => {
  const f = makeFetch(() => ({ status: 200, json: { id: "ses_top" } }));
  await build({ fetchImpl: f.fetchImpl }).rt.setMetadata("ses_top", { ps: PS });
  assert.deepEqual(JSON.parse(f.calls[1].body), { metadata: { ps: PS } });
  const gone = makeFetch(() => ({ status: 404, json: {} }));
  await assert.rejects(build({ fetchImpl: gone.fetchImpl }).rt.setMetadata("ses_gone", { a: 1 }), /ses_gone|404/);
});

test("rejectAllPermissions rejects exactly the pending requests of that session and reports the count", async () => {
  const f = makeFetch((url, init) => {
    if (init.method === "GET") {
      return { status: 200, json: [
        { id: "per_1", sessionID: "ses_c1", permission: "bash", patterns: ["rm x"] },
        { id: "per_2", sessionID: "ses_other", permission: "edit", patterns: ["a"] },
        { id: "per_3", sessionID: "ses_c1", permission: "edit", patterns: ["b"] },
      ] };
    }
    return { status: 200, json: true };
  });
  const { rt } = build({ fetchImpl: f.fetchImpl });
  const out = await rt.rejectAllPermissions("ses_c1");
  assert.deepEqual(out, { rejected: 2 });
  const posts = f.calls.filter((c) => c.method === "POST");
  assert.deepEqual(posts.map((c) => new URL(c.url).pathname), ["/permission/per_1/reply", "/permission/per_3/reply"]);
  assert.deepEqual(posts.map((c) => JSON.parse(c.body)), [{ reply: "reject" }, { reply: "reject" }]);
});

test("rejectAllPermissions with a list of sessions covers all of them, and with nothing pending returns 0", async () => {
  const f = makeFetch((url, init) => (init.method === "GET"
    ? { status: 200, json: [{ id: "per_a", sessionID: "s1" }, { id: "per_b", sessionID: "s2" }, { id: "per_c", sessionID: "s3" }] }
    : { status: 200, json: true }));
  const { rt } = build({ fetchImpl: f.fetchImpl });
  assert.deepEqual(await rt.rejectAllPermissions(["s1", "s3"]), { rejected: 2 });
  const none = makeFetch(() => ({ status: 200, json: [] }));
  assert.deepEqual(await build({ fetchImpl: none.fetchImpl }).rt.rejectAllPermissions("s1"), { rejected: 0 });
});

test("rejectAllPermissions keeps going when one request is already gone (a late race) and counts only the ones it rejected", async () => {
  const f = makeFetch((url, init) => {
    if (init.method === "GET") return { status: 200, json: [{ id: "per_1", sessionID: "s" }, { id: "per_2", sessionID: "s" }] };
    return url.includes("per_1") ? { status: 404, json: {} } : { status: 200, json: true };
  });
  assert.deepEqual(await build({ fetchImpl: f.fetchImpl }).rt.rejectAllPermissions("s"), { rejected: 1 });
});

test("completedToolParts lists finished parts of one tool with callID and output, newest last (used by the fork prover)", async () => {
  const msgs = [
    { info: { id: "m1", role: "assistant" }, parts: [
      { type: "tool", tool: "ps_start", callID: "call_a", state: { status: "completed", output: "RUN-TOKEN=abc run=7f3a" } },
      { type: "tool", tool: "ps_start", callID: "call_b", state: { status: "running" } },
      { type: "tool", tool: "bash", callID: "call_c", state: { status: "completed", output: "x" } },
      { type: "text", text: "RUN-TOKEN=abc" },
    ] },
  ];
  const { client } = makeClient({ "session.messages": { data: msgs } });
  const { rt } = build({ client });
  const parts = await rt.completedToolParts("ses_x", "ps_start");
  assert.deepEqual(parts, [{ callID: "call_a", messageID: "m1", output: "RUN-TOKEN=abc run=7f3a" }]);
});

// ---- Basic auth (gate G6) ----

test("plain fetch calls carry a Basic auth header when OPENCODE_SERVER_PASSWORD is set", async () => {
  const f = makeFetch(() => ({ status: 200, json: [] }));
  const { rt } = build({ fetchImpl: f.fetchImpl, env: { OPENCODE_SERVER_PASSWORD: "p@ss:wörd" } });
  await rt.pendingPermissions();
  const expected = "Basic " + Buffer.from("opencode:p@ss:wörd", "utf8").toString("base64");
  assert.equal(f.calls[0].headers.authorization, expected);
});

test("OPENCODE_SERVER_USERNAME overrides the default user; options override env", async () => {
  const f = makeFetch(() => ({ status: 200, json: [] }));
  const a = build({ fetchImpl: f.fetchImpl, env: { OPENCODE_SERVER_PASSWORD: "pw", OPENCODE_SERVER_USERNAME: "admin" } });
  await a.rt.pendingPermissions();
  assert.equal(f.calls[0].headers.authorization, "Basic " + Buffer.from("admin:pw").toString("base64"));
  const b = build({
    fetchImpl: f.fetchImpl,
    env: { OPENCODE_SERVER_PASSWORD: "pw" },
    extra: { serverPassword: "other", serverUsername: "bob" },
  });
  await b.rt.pendingPermissions();
  assert.equal(f.calls[1].headers.authorization, "Basic " + Buffer.from("bob:other").toString("base64"));
});

test("no authorization header when no password is configured", async () => {
  const f = makeFetch(() => ({ status: 200, json: [] }));
  await build({ fetchImpl: f.fetchImpl, env: {} }).rt.pendingPermissions();
  assert.equal("authorization" in f.calls[0].headers, false);
});

// ---- toast / selectSession swallow errors ----

test("toast sends a message with variant through tui.showToast", async () => {
  const c = makeClient();
  await build({ client: c.client }).rt.toast("w03 blocked: 확인 필요", "warning");
  assert.equal(c.calls[0].name, "tui.showToast");
  assert.deepEqual(c.calls[0].opts.body, { title: "Parallel-Sisyphus", message: "w03 blocked: 확인 필요", variant: "warning" });
  assert.deepEqual(c.calls[0].opts.query, { directory: "C:\\proj\\한글" });
});

test("toast defaults the variant to info and never throws or rejects", async () => {
  const c = makeClient();
  await build({ client: c.client }).rt.toast("hi");
  assert.equal(c.calls[0].opts.body.variant, "info");
  const thrown = makeClient({ "tui.showToast": new Error("no tui") });
  await assert.doesNotReject(build({ client: thrown.client }).rt.toast("x", "error"));
  const errored = makeClient({ "tui.showToast": { error: { name: "x" } } });
  await assert.doesNotReject(build({ client: errored.client }).rt.toast("x", "error"));
  const noTui = makeClient();
  delete noTui.client.tui;
  await assert.doesNotReject(build({ client: noTui.client }).rt.toast("x", "error"));
});

test("selectSession POSTs /tui/select-session with the session id", async () => {
  const f = makeFetch(() => ({ status: 200, json: true }));
  await build({ fetchImpl: f.fetchImpl }).rt.selectSession("ses_child1");
  assert.equal(f.calls[0].method, "POST");
  assert.equal(f.calls[0].url.startsWith("http://127.0.0.1:4096/tui/select-session?directory="), true);
  assert.deepEqual(JSON.parse(f.calls[0].body), { sessionID: "ses_child1" });
});

test("selectSession swallows HTTP errors and network failures", async () => {
  const bad = makeFetch(() => ({ status: 500, json: null }));
  await assert.doesNotReject(build({ fetchImpl: bad.fetchImpl }).rt.selectSession("ses_x"));
  const down = async () => {
    throw new Error("ECONNREFUSED");
  };
  await assert.doesNotReject(build({ fetchImpl: down }).rt.selectSession("ses_x"));
});

// ---- changedFiles ----

const nul = (...parts) => parts.join("\0") + "\0";

test("changedFiles runs git status --porcelain in the directory and lists changed paths", async () => {
  const calls = [];
  const exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    return { stdout: nul(" M src/a.js", "?? 새 파일/보고서.md", "A  docs\\b.md", "R  new/name.js", "old/name.js", "D  gone.txt") };
  };
  const { rt } = build({ exec });
  const files = await rt.changedFiles();
  assert.deepEqual(files, ["docs/b.md", "gone.txt", "new/name.js", "src/a.js", "새 파일/보고서.md"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "git");
  assert.equal(calls[0].args[0], "status");
  assert.equal(calls[0].args.includes("--porcelain"), true);
  assert.equal(calls[0].args.includes("-z"), true, "NUL separated so Hangul paths are not quoted");
  assert.equal(calls[0].cwd, "C:\\proj\\한글");
});

test("changedFiles is empty for a clean tree and for a directory that is not a git repository", async () => {
  assert.deepEqual(await build({ exec: async () => ({ stdout: "" }) }).rt.changedFiles(), []);
  const notRepo = async () => {
    const e = new Error("Command failed: git status");
    e.code = 128;
    e.stderr = "fatal: not a git repository (or any of the parent directories): .git";
    throw e;
  };
  assert.deepEqual(await build({ exec: notRepo }).rt.changedFiles(), []);
});

test("changedFiles rejects on other failures such as git missing", async () => {
  const missing = async () => {
    const e = new Error("spawn git ENOENT");
    e.code = "ENOENT";
    throw e;
  };
  await assert.rejects(build({ exec: missing }).rt.changedFiles(), /ENOENT/);
});

// ---- changedFiles against a real git (no network, temp dir) ----

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const gitOk = spawnSync("git", ["--version"]).status === 0;

test("changedFiles with the default exec lists new Hangul paths from a real repository", { skip: !gitOk }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ps-v2-git-"));
  try {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: dir }).status, 0);
    mkdirSync(join(dir, "문서"));
    writeFileSync(join(dir, "문서", "보고서 1.md"), "x", "utf8");
    writeFileSync(join(dir, "a.js"), "x", "utf8");
    const rt = createInServerRuntime({ client: makeClient().client, serverUrl: "http://x", directory: dir, env: {}, clock });
    assert.deepEqual(await rt.changedFiles(), ["a.js", "문서/보고서 1.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("changedFiles with the default exec returns [] outside a git repository", { skip: !gitOk }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ps-v2-nogit-"));
  try {
    const rt = createInServerRuntime({
      client: makeClient().client,
      serverUrl: "http://x",
      directory: dir,
      env: { GIT_CEILING_DIRECTORIES: tmpdir() },
      clock,
    });
    // GIT_CEILING_DIRECTORIES is read by the child through process.env, so set it for this call as well.
    const prev = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = tmpdir();
    try {
      assert.deepEqual(await rt.changedFiles(), []);
    } finally {
      if (prev === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prev;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
