// Experience system - service client (global service, one DB for all projects).
//
// The plugin never opens a database. The global service owns the single SQLite
// DB outside the repo and shares it across every project and session. This
// module only speaks HTTP to that service:
//   GET  /retrieve?query=...&top_k=0  -> legacy: every eligible active row
//   GET  /retrieve?query=...&policy=<name>&top_k=<n>
//                                     -> policy: ranked items + policy metadata
//   POST /learn                       -> store one durable lesson
//
// With no explicit policy the default request selects the measured
// latency-safe policy (baseline_budget). An explicit legacy-off flag keeps the
// original query + top_k=0 request and response byte-for-byte.

export const AGENT_NAME = "exp-system-agent";
export const LEARN_TOOL = "exp_learn";

export const DEFAULT_BASE_URL = "http://127.0.0.1:18791";
export const RETRIEVE_PATH = "/retrieve";
export const LEARN_PATH = "/learn";

// Retrieval-policy selection. Default: ON with SELECTED_POLICY.
// baseline_budget is the measured latency-safe choice: w18 actual HTTP p95
// 150.359 ms (limit 300 ms), max 3 rows / 772 chars, fresh-holdout critical
// miss 0. rerank_crossencoder failed the same limit at p95 379.503 ms, so it
// is never the default.
//
// EXPERIENCE_POLICY_ENABLED=0/false (alias EXP_POLICY_ENABLED) is the explicit
// legacy-off switch: it restores the original query + top_k=0 path exactly,
// even when a policy name is configured. A configured policy name
// (EXPERIENCE_POLICY / EXP_POLICY) still overrides SELECTED_POLICY. Unknown
// flag text fails closed to the legacy path.
export const POLICY_ENV = "EXPERIENCE_POLICY";
export const POLICY_ENV_ALIAS = "EXP_POLICY";
export const POLICY_FLAG_ENV = "EXPERIENCE_POLICY_ENABLED";
export const POLICY_FLAG_ENV_ALIAS = "EXP_POLICY_ENABLED";
export const SELECTED_POLICY = "baseline_budget";

// A stuck local service must not hold the agent turn. Every fetch below is
// bounded by EXP_FETCH_TIMEOUT_MS (milliseconds). An unset, non-numeric, or
// non-positive value falls back to DEFAULT_FETCH_TIMEOUT_MS so the bound can
// never be lost.
export const DEFAULT_FETCH_TIMEOUT_MS = 10000;
// Hard ceiling. A configured value may shorten the bound but never raise it
// above the 10 s fetch budget the plugin is allowed to spend per request.
export const MAX_FETCH_TIMEOUT_MS = 10000;

export const LEARN_FIELDS = Object.freeze([
  "trigger",
  "mistake",
  "action_id",
  "action_text",
  "evidence",
  "domain",
  "tags",
  "confidence",
]);

function nodeEnv(env) {
  if (env && typeof env === "object") return env;
  return typeof process !== "undefined" && process.env ? process.env : {};
}

// First non-empty value, so an explicit option beats env and "" is ignored.
function firstValue(...values) {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    if (String(value).trim() === "") continue;
    return value;
  }
  return undefined;
}

// Unknown flag text fails closed to the legacy path.
export function parsePolicyEnabled(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  return false;
}

// Resolve the policy request from explicit options first, then the same env
// variables the Python service reads. The service response, not this config,
// supplies the audit meta (policy/ranker/reranker/degraded).
export function resolveRetrieveConfig(options = {}) {
  const env = nodeEnv(options.env);
  const explicitPolicy = firstValue(options.policy);
  const envPolicy = firstValue(env[POLICY_ENV], env[POLICY_ENV_ALIAS]);
  const policyName =
    explicitPolicy !== undefined
      ? String(explicitPolicy).trim()
      : envPolicy !== undefined
        ? String(envPolicy).trim()
        : "";
  const rawFlag = firstValue(
    options.policyEnabled,
    env[POLICY_FLAG_ENV],
    env[POLICY_FLAG_ENV_ALIAS],
  );
  // Default: policy ON. Only an explicit off flag, or unknown flag text,
  // falls back to the legacy path; an explicit configured name still wins.
  const enabled = rawFlag === undefined ? true : parsePolicyEnabled(rawFlag);
  if (!enabled) return { enabled: false };
  return {
    enabled: true,
    policy: policyName || SELECTED_POLICY,
    topK: firstValue(options.topK, options.top_k, env.EXP_TOP_K),
    maxRows: firstValue(options.maxRows, options.max_rows, env.EXP_MAX_ROWS),
    maxChars: firstValue(options.maxChars, options.max_chars, env.EXP_MAX_CHARS),
    rerank: firstValue(options.rerank, env.EXP_RERANK),
    rerankPool: firstValue(
      options.rerankPool,
      options.rerank_pool,
      env.EXP_RERANK_POOL,
    ),
    threshold: firstValue(options.threshold, env.EXP_RETRIEVE_THRESHOLD),
  };
}

export function resolveFetchTimeoutMs(options = {}) {
  const env = nodeEnv(options.env);
  const explicit = options.fetchTimeoutMs ?? options.timeoutMs ?? options.timeout_ms;
  const raw = explicit != null ? explicit : env.EXP_FETCH_TIMEOUT_MS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.min(Math.floor(parsed), MAX_FETCH_TIMEOUT_MS);
  }
  return DEFAULT_FETCH_TIMEOUT_MS;
}

// Race the fetch against a timer and abort the request on timeout. The race is
// what makes a hung socket fail: a real fetch rejects when the signal aborts,
// and a fetch that ignores the signal still loses the race. The rejection is an
// AbortError, which the core treats like any other service outage.
async function fetchWithTimeout(doFetch, url, init = {}, timeoutMs) {
  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  const callerSignal = init && init.signal;
  if (controller && callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else if (typeof callerSignal.addEventListener === "function") {
      callerSignal.addEventListener("abort", () => controller.abort(callerSignal.reason), {
        once: true,
      });
    }
  }
  const requestInit = controller ? { ...init, signal: controller.signal } : { ...init };

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (controller) controller.abort();
      const error = new Error(`experience-system: fetch timed out after ${timeoutMs} ms`);
      error.name = "AbortError";
      error.code = "EXP_FETCH_TIMEOUT";
      reject(error);
    }, timeoutMs);
  });

  let request;
  try {
    request = Promise.resolve(doFetch(url, requestInit));
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function resolveBaseUrl(explicit, env) {
  const e = nodeEnv(env);
  const raw = explicit || e.EXPERIENCE_SERVICE_URL || e.EXP_AGENT_URL || DEFAULT_BASE_URL;
  const value = String(raw == null ? "" : raw).trim().replace(/\/+$/, "");
  if (!value) {
    throw new Error("experience-system: service base URL is empty");
  }
  return value;
}

export function buildRetrieveUrl(options = {}) {
  const base = resolveBaseUrl(options.baseUrl, options.env);
  const params = new URLSearchParams();
  params.set("query", String(options.query == null ? "" : options.query));

  const config = resolveRetrieveConfig(options);
  if (!config.enabled) {
    // Legacy path: exactly query + top_k=0, with no policy or tuning fields.
    params.set("top_k", "0");
    return `${base}${RETRIEVE_PATH}?${params.toString()}`;
  }

  params.set("policy", config.policy);
  // 0 = no top-k override; the policy's own row budget applies.
  const topK = config.topK;
  params.set(
    "top_k",
    topK == null || String(topK).trim() === "" ? "0" : String(topK),
  );
  const tuning = [
    ["max_rows", config.maxRows],
    ["max_chars", config.maxChars],
    ["rerank", config.rerank],
    ["rerank_pool", config.rerankPool],
    ["threshold", config.threshold],
  ];
  for (const [name, value] of tuning) {
    if (value == null || String(value).trim() === "") continue;
    params.set(name, String(value));
  }
  return `${base}${RETRIEVE_PATH}?${params.toString()}`;
}

export function buildLearnRequest(payload, options = {}) {
  const base = resolveBaseUrl(options.baseUrl, options.env);
  const body = {};
  for (const field of LEARN_FIELDS) {
    if (payload && payload[field] !== undefined) body[field] = payload[field];
  }
  return {
    url: `${base}${LEARN_PATH}`,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

// Keep only active rows. The service should already do this, but the plugin
// re-checks so a stale or buggy response cannot inject a candidate,
// quarantined, incomplete, or retired row.
export function selectActiveRows(items) {
  const rows = [];
  for (const entry of Array.isArray(items) ? items : []) {
    const row =
      entry && typeof entry === "object" && entry.item && typeof entry.item === "object"
        ? entry.item
        : entry;
    if (!row || typeof row !== "object") continue;
    if (row.id === null || row.id === undefined) continue;
    if (String(row.status) !== "active") continue;
    rows.push(row);
  }
  return rows;
}

function pickFetch(fetchImpl) {
  const implementation = fetchImpl || (typeof fetch === "function" ? fetch : null);
  if (typeof implementation !== "function") {
    throw new Error("experience-system: no fetch implementation available");
  }
  return implementation;
}

export async function retrieveDetailed(options = {}) {
  const doFetch = pickFetch(options.fetchImpl);
  const url = buildRetrieveUrl(options);
  const timeoutMs = resolveFetchTimeoutMs(options);
  const response = await fetchWithTimeout(doFetch, url, {}, timeoutMs);
  if (!response || response.ok !== true) {
    const status = response && response.status !== undefined ? response.status : "no_response";
    throw new Error(`experience-system: GET ${RETRIEVE_PATH} failed with ${status}`);
  }
  const payload = await response.json();
  if (!payload || typeof payload !== "object") {
    throw new Error(`experience-system: GET ${RETRIEVE_PATH} returned non-object JSON`);
  }
  const rows = selectActiveRows(payload.items);
  const meta = {
    policy: payload.policy ?? null,
    ranker: payload.ranker ?? null,
    reranker: payload.reranker ?? null,
    degraded: payload.degraded === true,
    model: payload.model ?? null,
    threshold: payload.threshold ?? null,
    scoreKind: payload.score_kind ?? null,
    bm25: payload.bm25 ?? null,
    topK: payload.top_k ?? null,
    maxRows: payload.max_rows ?? null,
    maxChars: payload.max_chars ?? null,
    count: typeof payload.count === "number" ? payload.count : rows.length,
  };
  return { rows, meta };
}

// Keep the original return shape (an array of active rows) for core.mjs. The
// policy metadata rides along as a non-enumerable `meta` property so existing
// audit fields (ids, scores, model, threshold) stay untouched.
export async function retrieveActive(options = {}) {
  const { rows, meta } = await retrieveDetailed(options);
  Object.defineProperty(rows, "meta", {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return rows;
}

export async function postLearn(payload, options = {}) {
  const doFetch = pickFetch(options.fetchImpl);
  const request = buildLearnRequest(payload, options);
  const timeoutMs = resolveFetchTimeoutMs(options);
  const response = await fetchWithTimeout(
    doFetch,
    request.url,
    {
      method: request.method,
      headers: request.headers,
      body: request.body,
    },
    timeoutMs,
  );
  if (!response || response.ok !== true) {
    let detail = "";
    try {
      detail = typeof response?.text === "function" ? await response.text() : "";
    } catch {
      detail = "";
    }
    const status = response && response.status !== undefined ? response.status : "no_response";
    throw new Error(
      `experience-system: POST ${LEARN_PATH} failed with ${status}: ${String(detail).slice(0, 300)}`,
    );
  }
  const parsed = await response.json();
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`experience-system: POST ${LEARN_PATH} returned non-object JSON`);
  }
  return parsed;
}
