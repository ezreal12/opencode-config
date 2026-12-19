import assert from "node:assert/strict";
import test from "node:test";

import {
  SELECTED_POLICY,
  MAX_FETCH_TIMEOUT_MS,
  buildRetrieveUrl,
  resolveFetchTimeoutMs,
  retrieveActive,
  retrieveDetailed,
  selectActiveRows,
} from "../../.opencode/plugins/experience-system/service.mjs";

function fakeFetch(payload, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      async json() {
        return payload;
      },
      async text() {
        return JSON.stringify(payload);
      },
    };
  };
}

test("default URL selects the measured latency-safe policy: baseline_budget", () => {
  const url = buildRetrieveUrl({ query: "do the task" });
  const parsed = new URL(url);
  assert.equal(
    url,
    "http://127.0.0.1:18791/retrieve?query=do+the+task&policy=baseline_budget&top_k=0",
  );
  assert.equal(parsed.searchParams.get("policy"), SELECTED_POLICY);
  assert.equal(parsed.searchParams.get("policy"), "baseline_budget");
  assert.equal(parsed.searchParams.get("top_k"), "0");
  assert.ok(!url.includes("rerank"), "rerank is never the default");
});

test("explicit legacy-off keeps the exact legacy query + top_k=0 URL", () => {
  const expected = "http://127.0.0.1:18791/retrieve?query=do+the+task&top_k=0";
  for (const flag of ["0", "false", "no", "off", false, 0]) {
    const url = buildRetrieveUrl({
      query: "do the task",
      policyEnabled: flag,
      policy: "rerank_crossencoder",
      maxRows: 9,
      maxChars: 9000,
    });
    assert.equal(url, expected, `policyEnabled=${String(flag)} must force legacy`);
    assert.ok(!url.includes("policy="));
    assert.ok(!url.includes("max_rows="));
  }
});

test("unknown flag text fails closed to the legacy path", () => {
  const url = buildRetrieveUrl({
    query: "do the task",
    env: { EXPERIENCE_POLICY_ENABLED: "maybe" },
  });
  assert.equal(url, "http://127.0.0.1:18791/retrieve?query=do+the+task&top_k=0");
});

test("policy URL carries policy and tuning flags", () => {
  const url = buildRetrieveUrl({
    query: "do the task",
    policy: "rerank_crossencoder",
    topK: 2,
    maxRows: 2,
    maxChars: 500,
    rerank: "off",
    rerankPool: 5,
    threshold: 0.4,
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("policy"), "rerank_crossencoder");
  assert.equal(parsed.searchParams.get("top_k"), "2");
  assert.equal(parsed.searchParams.get("max_rows"), "2");
  assert.equal(parsed.searchParams.get("max_chars"), "500");
  assert.equal(parsed.searchParams.get("rerank"), "off");
  assert.equal(parsed.searchParams.get("rerank_pool"), "5");
  assert.equal(parsed.searchParams.get("threshold"), "0.4");
});

test("policy env var overrides the default policy name", () => {
  const url = buildRetrieveUrl({
    query: "q",
    env: { EXPERIENCE_POLICY: "hybrid_rrf" },
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("policy"), "hybrid_rrf");
  assert.equal(parsed.searchParams.get("top_k"), "0");
});

test("retrieveDetailed returns rows plus policy metadata", async () => {
  const calls = [];
  const fetchImpl = fakeFetch(
    {
      ok: true,
      model: "paraphrase-multilingual-MiniLM-L12-v2",
      threshold: 0.3,
      policy: "rerank_crossencoder",
      ranker: "rerank",
      reranker: "cross-encoder/ms-marco-MiniLM-L-6-v2",
      degraded: false,
      score_kind: "cross-encoder",
      top_k: null,
      max_rows: 3,
      max_chars: 1200,
      count: 2,
      items: [
        { id: 1, status: "active", score: 0.9, trigger: "a" },
        { id: 2, status: "active", score: 0.8, trigger: "b" },
        { id: 3, status: "retired", score: 0.7, trigger: "c" },
      ],
    },
    calls,
  );

  const { rows, meta } = await retrieveDetailed({
    query: "q",
    policy: "rerank_crossencoder",
    fetchImpl,
  });

  assert.equal(calls.length, 1);
  assert.equal(rows.length, 2, "non-active rows are filtered client-side too");
  assert.deepEqual(
    rows.map((row) => row.id),
    [1, 2],
  );
  assert.equal(meta.policy, "rerank_crossencoder");
  assert.equal(meta.ranker, "rerank");
  assert.equal(meta.reranker, "cross-encoder/ms-marco-MiniLM-L-6-v2");
  assert.equal(meta.degraded, false);
  assert.equal(meta.model, "paraphrase-multilingual-MiniLM-L12-v2");
  assert.equal(meta.threshold, 0.3);
  assert.equal(meta.scoreKind, "cross-encoder");
  assert.equal(meta.maxRows, 3);
  assert.equal(meta.maxChars, 1200);
  assert.equal(meta.count, 2);
});

test("retrieveActive keeps the array contract and attaches non-enumerable meta", async () => {
  const fetchImpl = fakeFetch({
    ok: true,
    policy: "hybrid_rrf",
    ranker: "rrf",
    degraded: true,
    threshold: 0.3,
    count: 1,
    items: [{ id: 7, status: "active", score: 0.5 }],
  });

  const rows = await retrieveActive({ query: "q", policy: "hybrid_rrf", fetchImpl });
  assert.ok(Array.isArray(rows));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 7);
  assert.equal(rows.meta.policy, "hybrid_rrf");
  assert.equal(rows.meta.degraded, true);
  assert.ok(!Object.keys(rows).includes("meta"), "meta must not change array shape");
});

test("legacy response metadata defaults to null", async () => {
  const { meta } = await retrieveDetailed({
    query: "q",
    policyEnabled: false,
    fetchImpl: fakeFetch({
      ok: true,
      model: "m",
      threshold: 0.3,
      count: 0,
      items: [],
    }),
  });
  assert.equal(meta.policy, null);
  assert.equal(meta.ranker, null);
  assert.equal(meta.reranker, null);
  assert.equal(meta.degraded, false);
  assert.equal(meta.topK, null);
});

test("selectActiveRows ignores malformed and inactive entries", () => {
  const rows = selectActiveRows([
    { id: 1, status: "active" },
    { id: 2, status: "candidate" },
    { id: null, status: "active" },
    null,
    { item: { id: 3, status: "active" } },
  ]);
  assert.deepEqual(
    rows.map((row) => row.id),
    [1, 3],
  );
});

test("feature flag off forces the legacy path even when a policy name is set", () => {
  const url = buildRetrieveUrl({
    query: "do the task",
    env: {
      EXPERIENCE_POLICY_ENABLED: "0",
      EXPERIENCE_POLICY: "rerank_crossencoder",
      EXP_TOP_K: "2",
      EXP_MAX_ROWS: "2",
      EXP_MAX_CHARS: "500",
      EXP_RERANK: "off",
      EXP_RETRIEVE_THRESHOLD: "0.4",
    },
  });
  assert.equal(url, "http://127.0.0.1:18791/retrieve?query=do+the+task&top_k=0");
  assert.ok(!url.includes("policy="));
});

test("feature flag on uses the selected policy when no name is configured", () => {
  const url = buildRetrieveUrl({
    query: "q",
    env: { EXPERIENCE_POLICY_ENABLED: "1" },
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("policy"), SELECTED_POLICY);
  assert.equal(parsed.searchParams.get("policy"), "baseline_budget");
  assert.notEqual(parsed.searchParams.get("policy"), "rerank_crossencoder");
  assert.equal(parsed.searchParams.get("top_k"), "0");
});

test("feature flag on forwards every tuning env knob", () => {
  const url = buildRetrieveUrl({
    query: "q",
    env: {
      EXP_POLICY_ENABLED: "true",
      EXPERIENCE_POLICY: "hybrid_rrf",
      EXP_TOP_K: "2",
      EXP_MAX_ROWS: "2",
      EXP_MAX_CHARS: "500",
      EXP_RERANK: "off",
      EXP_RERANK_POOL: "5",
      EXP_RETRIEVE_THRESHOLD: "0.4",
    },
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("policy"), "hybrid_rrf");
  assert.equal(parsed.searchParams.get("top_k"), "2");
  assert.equal(parsed.searchParams.get("max_rows"), "2");
  assert.equal(parsed.searchParams.get("max_chars"), "500");
  assert.equal(parsed.searchParams.get("rerank"), "off");
  assert.equal(parsed.searchParams.get("rerank_pool"), "5");
  assert.equal(parsed.searchParams.get("threshold"), "0.4");
});

test("audit meta includes the default policy/ranker/budget/degraded", async () => {
  const calls = [];
  const { meta } = await retrieveDetailed({
    query: "q",
    fetchImpl: fakeFetch({
        ok: true,
        policy: "baseline_budget",
        ranker: "vector",
        reranker: null,
        degraded: false,
        top_k: null,
        max_rows: 3,
        max_chars: 1200,
        count: 0,
        items: [],
      },
      calls,
    ),
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes("policy=baseline_budget"), calls[0].url);
  assert.equal(meta.policy, "baseline_budget");
  assert.equal(meta.ranker, "vector");
  assert.equal(meta.reranker, null);
  assert.equal(meta.degraded, false);
  assert.equal(meta.maxRows, 3);
  assert.equal(meta.maxChars, 1200);
});

test("fetch timeout never exceeds the 10 s bound", () => {
  assert.equal(MAX_FETCH_TIMEOUT_MS, 10000);
  // A configured value may shorten the bound.
  assert.equal(resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "5000" } }), 5000);
  // It may not raise it above 10 s.
  assert.equal(resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "60000" } }), 10000);
  assert.equal(resolveFetchTimeoutMs({ fetchTimeoutMs: 30000 }), 10000);
  // Missing or invalid values fall back to the 10 s default.
  assert.equal(resolveFetchTimeoutMs({ env: {} }), 10000);
  assert.equal(resolveFetchTimeoutMs({ env: { EXP_FETCH_TIMEOUT_MS: "nope" } }), 10000);
});
