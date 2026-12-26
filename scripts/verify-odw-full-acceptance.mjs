#!/usr/bin/env node
/**
 * verify-odw-full-acceptance.mjs
 *
 * Single-entry OpenDeepWiki Full Acceptance harness implementing
 * .opencode/state/odw-acceptance-20261221-r1/13-acceptance-harness-design.md.
 *
 * Usage:
 *   node scripts/verify-odw-full-acceptance.mjs --mode full [options]
 *   node scripts/verify-odw-full-acceptance.mjs --mode full --dry-run [options]
 *   node scripts/verify-odw-full-acceptance.mjs --mode list
 *   node scripts/verify-odw-full-acceptance.mjs --mode self-test [--evidence-dir <dir>]
 *   node scripts/verify-odw-full-acceptance.mjs --mode validate --evidence <dir|evidence.json>
 *   node scripts/verify-odw-full-acceptance.mjs --help
 *
 * Options: --run-id <id> --evidence-dir <dir> --only C1,G2 (debug only, never PASS)
 *          --product-repo <dir> --live-install-dir <dir> --live-port <port>
 *          --web-base-url <url> --design-doc <path> --include-legacy-repro
 *          --keep-temp-on-failure --allow-global-deploy --skip-batch-delete
 *
 * Exit codes: 0 PASS, 1 FAIL, 2 BLOCKED/INCOMPLETE, 3 USAGE, 4 INTEGRITY.
 * Priority: 4 (integrity/safety) > 1 (FAIL) > 2 (BLOCKED) > 0.
 *
 * --mode self-test intentionally injects a C2 failure and exits 1 when all
 * assertions pass (design C2.2); exit 4 means the harness self-test failed.
 * It runs in an isolated temp dir and never reads live install/DB or HTTP.
 *
 * Safety: refuses forbidden args/env (--pure, plugin/MCP disable, snapshot=false,
 * concurrency lowering, name-based kill, OPENDEEPWIKI_AGENT_AUTOSTART=off
 * propagation). Never mutates live service/DB/logs/install. Temp root is
 * <tmp>/acc-odw-<runId>-<rand> (no "odw" prefix). Cleanup terminates tracked
 * PIDs only. All evidence text is masked; raw secret hits => exit 4 and
 * evidence.json is not written.
 *
 * Implementation scope (w14): full CLI/matrix/schema/exit/cleanup/secret/failure
 * infrastructure; C1-C4, G4 (live read-only MCP), G5, G7 (existing tests + gap
 * check), G8.4 (closed-port RuntimeCheck), G9, G10 probe. G1/G2/G3/G6 and
 * G8.1-3/5-6 are fail-closed BLOCKED (explicit deferred) rather than fake PASS.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_REL = "scripts/verify-odw-full-acceptance.mjs";
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");
const SCHEMA_VERSION = "odw-acceptance-evidence/v1";
const DEFAULT_DESIGN_DOC = ".opencode/state/odw-acceptance-20261221-r1/13-acceptance-harness-design.md";
const REPORT_DOC_REL = ".opencode/state/odw-fix-20261221-r2/14-acceptance-harness.md";
const DEFAULT_EVIDENCE_ROOT = ".opencode/state/odw-acceptance-20261221-r1/evidence";
const LIVE_PORT_DEFAULT = 5265;
const FORBIDDEN_PORTS = new Set([4310, 5265, 4096]);
const AUTOSTART_PLUGIN_REL = ".opencode/plugins/opendeepwiki-agent-autostart.js";
const ODW_INSTALL_COMMIT = "e4068d0fb3aff95c1ea81bcb0547af3fee040305";
const EXIT = Object.freeze({ PASS: 0, FAIL: 1, BLOCKED: 2, USAGE: 3, INTEGRITY: 4 });
const CONDITION_STATUSES = ["PASS", "FAIL", "BLOCKED", "SKIP"];
const FAILURE_CLASSES = [
  "ASSERTION_FAIL", "COMMAND_NONZERO", "TIMEOUT", "PRECONDITION_BLOCKED",
  "ENVIRONMENT_ERROR", "CLEANUP_ERROR", "SECRET_LEAK", "LIVE_MUTATION",
];
const REQUIRED_MASK_RULES = ["known-secret-exact", "bearer", "jwt", "json-secret-keys", "query-secret-keys", "url-userinfo"];
const ALL_MASK_RULES = [...REQUIRED_MASK_RULES, "authorization-header", "cookie-header", "x-api-key-header"];
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const MAX_LOG_TAIL_BYTES = 256 * 1024;
const MAX_FAILURE_TAIL_CHARS = 8192;
const MAX_HTTP_BODY = 64 * 1024;

const ALLOWED_MODES = new Set(["full", "list", "self-test", "validate"]);
const FORBIDDEN_EXACT_ARGS = new Set([
  "--pure", "--no-plugins", "--disable-plugins", "--plugins=off", "--no-mcp", "--disable-mcp", "--mcp=off",
  "--no-snapshot", "--snapshot=false", "--snapshot=off", "--disable-autostart", "--autostart=off",
  "--kill-by-name", "--force-concurrency", "--concurrency", "--parallel-count", "--max-concurrent",
  "--max-concurrent-generations",
]);
const FORBIDDEN_ARG_PREFIXES = [
  "--pure=", "--plugins=", "--mcp=", "--snapshot=", "--parallel-count=", "--parallelcount=",
  "--concurrency=", "--max-concurrent=", "--max-concurrent-generations=",
  "--wikigenerator__parallelcount", "--wiki_max_concurrent_generations",
];
const SECRET_ENV_KEY_RE = /(API_KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTHORIZATION|COOKIE|CONNECTION_STRING)/i;
const SECRET_FILE_BASENAMES = [/^jwt_secret\.txt$/i, /^auth\.json$/i, /^\.env(\..*)?$/i, /^admin-token.*\.txt$/i];

const RUNTIME_CHECKS = [
  { id: "RUNTIME.1", description: "/health 200 + status=healthy" },
  { id: "RUNTIME.2", description: "/api/system/version 200 + productName=OpenDeepWiki" },
  { id: "RUNTIME.3", description: "version string includes install.json.commit" },
  { id: "RUNTIME.4", description: "DB read-only readable + integrity" },
  { id: "RUNTIME.5", description: "WIKI_* 3 prefix bindings (active builtin OpenCodeCli + active model)" },
  { id: "RUNTIME.6", description: "active legacy providers 0 + ark-code-latest 0" },
  { id: "RUNTIME.7", description: "readiness (health + DB binding + commit + marker)" },
];
const RUNTIME_CHECK_UNVERIFIED_SCOPE = [
  "install.json.port/mcpUrl vs verified BaseUrl/origin",
  "marker id/providers",
  "autostart status/plugin wiring",
  "plugin lock/launcher PID",
  "generation/MCP/chat/delete/UI behavior",
  "failure injection",
];

const FEATURE_MATRIX = [
  { category: "install-upgrade-stale-rebuild-deploy", runtimeCheck: "unverified", owners: ["G1"], note: "RuntimeCheck.1-7은 설치/업그레이드/stale rebuild를 검증하지 않는다" },
  { category: "runtime-health-version-db-readiness", runtimeCheck: "verified", runtimeChecks: RUNTIME_CHECKS.map((c) => c.id), owners: ["C1"], note: "RuntimeCheck 7개 check와 C1 대조" },
  { category: "full-generation", runtimeCheck: "unverified", owners: ["G2"], note: "RuntimeCheck.1-7은 생성 성공을 검증하지 않는다" },
  { category: "regeneration-incremental-mindmap-translation-graphify", runtimeCheck: "unverified", owners: ["G3"], note: "생성 후속 트리거는 RuntimeCheck 범위 밖" },
  { category: "mcp-initialize-tools-list-call-searchdoc", runtimeCheck: "unverified", owners: ["G4"], note: "RuntimeCheck는 MCP 호출 계약을 검증하지 않는다" },
  { category: "chat-sse-embed-sse-agentexecutor-webhook", runtimeCheck: "unverified", owners: ["G5"], note: "대화/임베드/웹훅 경로는 RuntimeCheck 범위 밖" },
  { category: "delete-cleanup-residue", runtimeCheck: "unverified", owners: ["G6"], note: "삭제 잔여 정리는 RuntimeCheck 범위 밖" },
  { category: "autostart-reuse-cold-start-mismatch-tmp-duplicate", runtimeCheck: "unverified", owners: ["G7"], note: "autostart plugin 시나리오는 RuntimeCheck 범위 밖" },
  { category: "failure-config-model-cli-timeout-port-jwt", runtimeCheck: "unverified", owners: ["G8"], note: "정상 상태 일부만 RuntimeCheck가 확인" },
  { category: "full-tests-w3-deploy-all", runtimeCheck: "unverified", owners: ["G9"], note: "전체 테스트/하네스/deploy 검증은 RuntimeCheck 범위 밖" },
  { category: "web-admin-ui", runtimeCheck: "unverified", owners: ["G10"], note: "Web/Admin UI는 RuntimeCheck 범위 밖" },
  { category: "evidence-bundle-docs", runtimeCheck: "unverified", owners: ["C4"], note: "증거 번들/문서는 RuntimeCheck 범위 밖" },
];

const CONDITIONS = [
  {
    id: "C1", kind: "C", title: "feature matrix 전체 범주 + RuntimeCheck 미검증 포함", implementation: "implemented",
    observation: {
      target: "harness featureMatrix + RuntimeCheck 7 check + 제품 기능 범주", timing: "evidence 작성 시점", count: "1회",
      criteria: ["12개 기능 범주가 모두 존재", "각 범주에 유효한 담당 C/G가 1개 이상", "RuntimeCheck 미검증 범위가 명시됨"],
      method: "harness matrix schema 검증 + runtime-check scope artifact", deferred: [],
    },
  },
  {
    id: "C2", kind: "C", title: "단일 FullAcceptance harness, 실패 시 non-zero + self-test", implementation: "implemented",
    observation: {
      target: "단일 진입점, 14개 ID, exit code, self-test", timing: "list/self-test 실행 직후", count: "1회",
      criteria: ["단일 스크립트가 14개 ID를 모두 등록", "의도적 FAIL 주입 시 exit 1 + verdict FAIL", "정상 케이스 exit 0 + schema validator 통과", "FAIL 1개 이상이면 최종 exit 0이 아님"],
      method: "--mode list 정적 검증 + self-test 하위 실행", deferred: [],
    },
  },
  {
    id: "C3", kind: "C", title: "회귀 테스트 (stale publish/non-JSON/missing step_finish/partial generation/delete residue/autostart duplicate)", implementation: "implemented",
    observation: {
      target: "테스트 파일/실행 결과/exit code", timing: "각 테스트 명령 종료 직후", count: "항목별 1회",
      criteria: ["C3.1 stale publish 회귀 테스트 존재+통과", "C3.2 non-JSON + C3.3 missing step_finish 기존 테스트 통과", "C3.4 partial generation 회귀 테스트 존재+WikiGenerator 필터 통과", "C3.5 RepositoryCleanupTests 통과", "C3.6 autostart 기존 테스트 통과 + 별도 프로세스 중복 테스트 존재"],
      method: "node --test, dotnet test --filter, 정적 테스트 존재 스캔", deferred: [],
    },
  },
  {
    id: "C4", kind: "C", title: "증거 번들(명령/exit/hash/log/cleanup/secret masking) + 문서", implementation: "implemented",
    observation: {
      target: "evidence.json, commands.jsonl, logs, artifacts, inputs, cleanup, secret scan, 문서", timing: "bundle 사전점검 + finalize 직후", count: "1회",
      criteria: ["evidence.json이 schema validator를 통과", "모든 명령이 commands.jsonl과 checks에 command/exitCode/시간을 가짐", "모든 산출물/로그가 상대경로+bytes+SHA256으로 등록, 0-byte 없음", "cleanupOk=true + rawSecretHits=0", "design doc + harness 사용법 문서 존재", "validate 모드가 exit 0으로 통과"],
      method: "schema validator + 파일 순회/해시/마스킹 스캔", deferred: [],
    },
  },
  {
    id: "G1", kind: "G", title: "clean install + upgrade + stale rebuild + deploy-all", implementation: "deferred-fail-closed",
    observation: {
      target: "격리 temp install dir, install.json, publish DLL, server.pid, /health, /api/system/version, deploy-all -Verify",
      timing: "(a) clean (b) upgrade (c) stale rebuild (d) deploy-all -Verify 직후", count: "clean/upgrade/stale 각 1회 + deploy-all 1회",
      criteria: ["G1.1 clean install exit 0 + marker/health/version/DLL/프로세스 1개", "G1.2 upgrade marker installedAt 갱신 + health/version 일치 + 중복 0", "G1.3 stale rebuild가 commit 불일치로 rebuild + marker 복구", "G1.4 patch/source stale 시 rebuild 관찰(미rebuild 시 FAIL)", "G1.5 deploy-all -Verify exit 0 + FAIL=0 + report 사본", "G1.6 live PID/port/install.json hash 무변"],
      method: "격리 installer 3단계 + RuntimeCheck + deploy-all -Verify", deferred: ["live 실제 설치/재시작 금지", "실제 deploy apply 보류(격리+-Verify만)"],
    },
  },
  {
    id: "G2", kind: "G", title: "실제 생성 E2E 연속 3회 Completed/오류 0/non-JSON 0/step_finish reason=stop", implementation: "deferred-fail-closed",
    observation: {
      target: "격리 인스턴스의 Repositories/Branch/DocFiles/log/자식 CLI stdout JSONL", timing: "각 생성 terminal 직후 + 로그/DB 스냅샷", count: "연속 3회",
      criteria: ["G2.1 Repositories.Status=2 and Branch.GenerationStatus=2", "G2.2 DocFiles>=1 non-empty Content + valid leaf DocCatalog.DocFileId", "G2.3 repo failure signals 0 + server.err.log 0", "G2.4 non-JSON 0 + last step_finish reason=stop + error events 0 + exit 0", "G2.5 AI provider is not configured 0"],
      method: "POST submit-archive + poll + read-only sqlite + log delta + pass-through CLI wrapper", deferred: ["실제 LLM/네트워크 필요(오프라인은 FAIL)"],
    },
  },
  {
    id: "G3", kind: "G", title: "regeneration / incremental / mindmap / translation 1언어 / Graphify", implementation: "deferred-fail-closed",
    observation: {
      target: "API 응답, task/artifact/BranchLanguage/DocFile/log", timing: "각 트리거 terminal 후 1회 검증", count: "각 1회",
      criteria: ["G3.1 full regeneration Completed + new docs", "G3.2 single doc regenerate success + 대상만 변경", "G3.3 incremental update task Completed + LastCommitId 전진", "G3.4 mindmap Completed + content non-empty + no mojibake", "G3.5 translation 1언어 Completed + target docs non-empty", "G3.6 Graphify artifact Completed + files/public route", "G3.7 server.err.log 0 + unexpected failure 0"],
      method: "격리 인스턴스 API + read-only sqlite + 파일/로그", deferred: ["Graphify/로컬 git 제약 시 BLOCKED", "실제 SaaS/다국어 전체 번역 범위 밖"],
    },
  },
  {
    id: "G4", kind: "G", title: "MCP initialize/tools/list>=7/read-only call/SearchDoc", implementation: "partial-live-readonly",
    observation: {
      target: "POST /api/mcp JSON-RPC initialize/tools/list/tools/call + tool names + results", timing: "live read-only probe 1회 + 격리 repo-scoped probe 1회", count: "live global 1회, 격리 repo-scoped 1회",
      criteria: ["G4.1 initialize 200 + session id", "G4.2 tools/list 200 + normalized names에 global 4 + repository 3 포함(>=7)", "G4.3 list_repositories JSON-RPC error 없음 + result.isError!=true", "G4.4 repo-scoped SearchDoc error 없음 + non-empty 결과", "G4.5 server.err.log 0 + unexpected 5xx 0"],
      method: "Node fetch JSON-RPC/SSE parsing + Mcp-Session-Id", deferred: ["live SearchDoc 금지(격리에서만)", "MCP 인증/권한 정책은 별도 보안 항목 보류"],
    },
  },
  {
    id: "G5", kind: "G", title: "Chat SSE / Embed SSE / AgentExecutor / webhook shim", implementation: "implemented-existing-tests",
    observation: {
      target: "Chat/Embed SSE, FakeSlack chat.postMessage, webhook shim 응답", timing: "테스트 시나리오 종료 직후", count: "각 1회",
      criteria: ["G5.1 Chat SSE content/tool_call/done 이벤트", "G5.2 Embed SSE content/done + no tool events + CORS", "G5.3 AgentExecutor Slack webhook + FakeSlack 수신", "G5.4 webhook shim 서명/파싱 계약", "G5.5 테스트 토큰/서명 비밀값 마스킹"],
      method: "dotnet test --filter E2EServerChatMcpTests|CallSiteParityTests + 로그 마스킹 스캔", deferred: ["실제 Slack/Feishu/WeChat/QQ SaaS 호출 보류(로컬 shim만)"],
    },
  },
  {
    id: "G6", kind: "G", title: "Delete cleanup / residue 0", implementation: "deferred-fail-closed",
    observation: {
      target: "격리 DB/파일시스템/로그 잔여", timing: "DELETE 전 스냅샷, 응답 직후, 정리 폴링 후, 재시도 후", count: "단건 1 + 잠금실패 1 + batch 1",
      criteria: ["G6.1 단건 DELETE 200 + active 0 + soft-delete + workspace/upload 정리", "G6.2 검사 전 잔여 목록 0(먼저 삭제 후 검사 금지)", "G6.3 잠금 실패 non-2xx + 원인 로그 + 해제 후 재시도 200", "G6.4 batch DELETE 후에도 잔여 0", "G6.5 성공 경로 unexpected ERR/FTL 0"],
      method: "격리 인스턴스 HTTP admin DELETE + read-only sqlite + 파일/로그", deferred: ["live DELETE 금지", "batch delete 제외 시 deferred 기록(필수면 exit 2)"],
    },
  },
  {
    id: "G7", kind: "G", title: "Autostart reuse/cold start/mismatch fail-closed/tmp 0/duplicate 0", implementation: "partial-fail-closed",
    observation: {
      target: "temp HOME/data, mock HTTP, stub launcher, 2 Node 프로세스", timing: "각 plugin 호출 직후, 재호출 직후, lock 해제/프로세스 종료 후", count: "reuse/cold 1 + mismatch 8종 + tmp 1 + duplicate 1 + stale lock 1",
      criteria: ["G7.1 reuse ready_reused/started=false/launcher 미실행", "G7.2 cold start ready_started/started=true/spawn 정확히 1회/lock 0", "G7.3 mismatch 8종 fail-closed + error kind + cache 안 됨", "G7.4 오래된 tmp만 삭제, 최종 *.tmp 0", "G7.5 별도 Node 프로세스 2개 동시 cold start에서 spawn 정확히 1회", "G7.6 stale lock 회복 + live pid lock 보존", "G7.7 금지: 이름 기반 kill 없음 + live 무영향"],
      method: "node --test autostart plugin + 격리 2-Node-process 시나리오(stub launcher/mock service)", deferred: ["실제 서비스 cold start 보류(격리 stub만)"],
    },
  },
  {
    id: "G8", kind: "G", title: "Fail-closed: 설정/모델/CLI/timeout/port/JWT", implementation: "partial-fail-closed",
    observation: {
      target: "격리 인스턴스 exit/HTTP/readiness/error/DB 변화", timing: "장애 주입 직후 30~120s 후 terminal/exit", count: "6종 각 1회",
      criteria: ["G8.1 config/model 실패 non-zero 또는 /ready 503 + 명시 오류 + fallback 0", "G8.2 CLI missing 실패 + no fallback 문구", "G8.3 CLI timeout 실패 + 프로세스 트리 종료 + fallback 0", "G8.4 closed port RuntimeCheck non-zero + FAIL + 조용한 대체 없음", "G8.5 JWT empty/unwritable 실패 + 기본 secret literal 0", "G8.6 모든 실패에서 fallback 0 + DB provider/model 불변"],
      method: "안전 probe(closed-port RuntimeCheck) + 격리 주입(미구현분 deferred)", deferred: ["live 장애 주입 금지", "G8.1-3/5-6 격리 주입 시나리오는 wave-1에서 BLOCKED"],
    },
  },
  {
    id: "G9", kind: "G", title: "전체 테스트 + w3 18/18 + deploy-all FAIL=0", implementation: "implemented",
    observation: {
      target: "테스트 출력/trx, w3 harness 결과, deploy summary/last-report.json", timing: "각 명령 종료 직후 1회", count: "각 1회",
      criteria: ["G9.1 dotnet test exit 0, failed 0, total>=722, trx 존재", "G9.2 w3 harness exit 0 + RESULT PASS core=9/9 e2e=8/8 legacy=1/1", "G9.3 VE 신규 5개 + maintenance test tests>=32 pass==tests fail 0", "G9.4 verifier-engine test dir tests>=90 fail 0", "G9.5 autostart plugin test tests>=10 fail 0", "G9.6 deploy-all -Verify exit 0 + SUMMARY FAIL=0 + report 사본+SHA256", "G9.7 테스트/스크립트 SHA256 + node/dotnet/opencode 버전 기록"],
      method: "명령 직접 실행 + stdout/trx 파싱 + report 사본", deferred: ["SDK/네트워크 부재 시 BLOCKED"],
    },
  },
  {
    id: "G10", kind: "G", title: "Web/Admin UI smoke 200, console error 0, provider/model/repo 표시", implementation: "partial-probe-only",
    observation: {
      target: "Web 페이지 HTTP, 브라우저 console/network, DOM vs API", timing: "각 페이지 로드/렌더 완료 후", count: "각 페이지 1회 순회",
      criteria: ["G10.1 Web root 200 HTML + 공개 repo 목록 API 일치", "G10.2 Admin login 후 provider/model/repo 표시 + 상세 표시", "G10.3 console error 0 + pageerror 0 + 예상 외 4xx/5xx 0", "G10.4 비인증 /admin redirect + /api/admin 무토큰 401", "G10.5 쓰기 동작 0(로그인만 허용)", "G10.6 DOM/콘솔/네트워크/스크린샷 비밀값 0"],
      method: "HTTP probe + Playwright/Chromium(미서빙/미설치 시 BLOCKED)", deferred: ["현재 Web 미서빙 → BLOCKED(exit 2)", "Playwright 브라우저 smoke 미구현분 deferred"],
    },
  },
];
const CONDITION_META = new Map(CONDITIONS.map((c) => [c.id, c]));

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();
const sha256Buffer = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sha256Text = (text) => sha256Buffer(Buffer.from(String(text), "utf8"));
const sha256FileSync = (filePath) => sha256Buffer(fs.readFileSync(filePath));
function sha256FileIfExists(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) return sha256FileSync(filePath);
  } catch { /* ignore */ }
  return null;
}
const isIsoTimestamp = (v) => typeof v === "string" && v.length > 0 && !Number.isNaN(Date.parse(v));
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function isAliveSync(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function tailText(text, maxBytes = MAX_LOG_TAIL_BYTES) {
  const buf = Buffer.from(String(text ?? ""), "utf8");
  if (buf.length <= maxBytes) return buf.toString("utf8");
  return `[truncated ${buf.length - maxBytes} bytes]\n${buf.subarray(buf.length - maxBytes).toString("utf8")}`;
}
function tailChars(text, maxChars = MAX_FAILURE_TAIL_CHARS) {
  const s = String(text ?? "");
  return s.length <= maxChars ? s : `[truncated ${s.length - maxChars} chars]\n${s.slice(s.length - maxChars)}`;
}
function normalizeRel(rel) {
  if (typeof rel !== "string" || rel.length === 0) throw new Error("evidence path must be a non-empty string");
  const norm = rel.replace(/\\/g, "/");
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) throw new Error(`absolute evidence path rejected: ${rel}`);
  const parts = norm.split("/");
  if (parts.some((p) => p === ".." || p === "." || p === "")) throw new Error(`unsafe evidence path rejected: ${rel}`);
  return norm;
}
const safeName = (value) => String(value ?? "step").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "step";
const isSecretBasename = (name) => SECRET_FILE_BASENAMES.some((re) => re.test(name));
function fileSizeIfExists(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) return fs.statSync(filePath).size;
  } catch { /* ignore */ }
  return 0;
}
function fileEntrySync(root, rel) {
  const norm = normalizeRel(rel);
  const abs = path.join(root, norm.split("/").join(path.sep));
  const stat = fs.statSync(abs);
  return { path: norm, bytes: stat.size, sha256: sha256Buffer(fs.readFileSync(abs)), mtime: stat.mtime.toISOString() };
}
async function fileEntryAsync(root, rel) {
  const norm = normalizeRel(rel);
  const abs = path.join(root, norm.split("/").join(path.sep));
  const stat = await fsp.stat(abs);
  return { path: norm, bytes: stat.size, sha256: sha256Buffer(await fsp.readFile(abs)), mtime: stat.mtime.toISOString() };
}
function walkFilesSync(root, relDir = "") {
  const out = [];
  const absDir = relDir ? path.join(root, relDir.split("/").join(path.sep)) : root;
  if (!fs.existsSync(absDir)) return out;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walkFilesSync(root, rel));
    else if (ent.isFile()) out.push(rel);
  }
  return out.sort();
}
function normalizeSlashes(p) { return String(p).replace(/\\/g, "/"); }
function defaultRunId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}-r2`;
}
function resolveProductRepo(optValue) {
  if (optValue) return path.resolve(optValue);
  if (process.env.ODW_PRODUCT_REPO) return path.resolve(process.env.ODW_PRODUCT_REPO);
  const candidates = [
    path.join(REPO_ROOT, ".opencode", "state", "odw-vs-fix-2026-12-21", "odw", "repo"),
    path.join(REPO_ROOT, "opendeepwiki-agent"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "tests", "OpenDeepWiki.Tests", "OpenDeepWiki.Tests.csproj"))) return c;
  }
  return candidates[0];
}

// ---------------------------------------------------------------------------
// Argument / environment guards
// ---------------------------------------------------------------------------
function forbiddenArgReason(arg) {
  const lower = String(arg).toLowerCase();
  if (FORBIDDEN_EXACT_ARGS.has(lower)) return `forbidden argument: ${arg}`;
  for (const prefix of FORBIDDEN_ARG_PREFIXES) if (lower.startsWith(prefix)) return `forbidden argument: ${arg}`;
  if (lower.startsWith("--") && /(?:^|[^a-z])(pure|kill[-_]?by[-_]?name)(?:=|[^a-z]|$)/i.test(lower)) {
    return `forbidden argument: ${arg}`;
  }
  return null;
}

function parseArgs(argv) {
  for (const raw of argv) {
    const reason = forbiddenArgReason(raw);
    if (reason) { const err = new Error(reason); err.exitCode = EXIT.USAGE; throw err; }
  }
  const opts = {
    mode: "full", runId: null, evidenceDir: null, evidence: null, only: null, dryRun: false, help: false,
    webBaseUrl: "http://127.0.0.1:3000",
    liveInstallDir: path.join(os.homedir(), ".opendeepwiki-agent"),
    livePort: LIVE_PORT_DEFAULT, productRepo: null,
    includeLegacyRepro: false, keepTempOnFailure: false, allowGlobalDeploy: false, skipBatchDelete: false,
    designDoc: DEFAULT_DESIGN_DOC,
  };
  const fail = (msg) => { const err = new Error(msg); err.exitCode = EXIT.USAGE; throw err; };
  const needValue = (flag, i) => { if (i + 1 >= argv.length) fail(`missing value for ${flag}`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inlineValue = null;
    if (arg.startsWith("--") && arg.includes("=")) {
      const idx = arg.indexOf("=");
      inlineValue = arg.slice(idx + 1);
      arg = arg.slice(0, idx);
    }
    const valueOf = (flag) => {
      if (inlineValue !== null) return inlineValue;
      const v = needValue(flag, i);
      i++;
      return v;
    };
    switch (arg) {
      case "--mode":
        opts.mode = valueOf("--mode");
        if (!ALLOWED_MODES.has(opts.mode)) fail(`unknown mode: ${opts.mode}`);
        break;
      case "--run-id":
        opts.runId = valueOf("--run-id");
        if (!/^[A-Za-z0-9._-]+$/.test(opts.runId)) fail("--run-id may only contain letters, digits, dot, underscore, hyphen");
        break;
      case "--evidence-dir": opts.evidenceDir = valueOf("--evidence-dir"); break;
      case "--evidence": opts.evidence = valueOf("--evidence"); break;
      case "--only": {
        const raw = valueOf("--only");
        const ids = raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
        const bad = ids.filter((id) => !CONDITION_META.has(id));
        if (bad.length) fail(`unknown --only condition(s): ${bad.join(",")}`);
        if (ids.length === 0) fail("--only requires at least one condition id");
        opts.only = new Set(ids);
        break;
      }
      case "--dry-run": opts.dryRun = true; break;
      case "--web-base-url": opts.webBaseUrl = valueOf("--web-base-url"); break;
      case "--live-install-dir": opts.liveInstallDir = path.resolve(valueOf("--live-install-dir")); break;
      case "--live-port": {
        const n = Number(valueOf("--live-port"));
        if (!Number.isInteger(n) || n <= 0 || n > 65535) fail("--live-port must be a TCP port (1-65535)");
        opts.livePort = n;
        break;
      }
      case "--product-repo": opts.productRepo = valueOf("--product-repo"); break;
      case "--design-doc": opts.designDoc = valueOf("--design-doc"); break;
      case "--include-legacy-repro": opts.includeLegacyRepro = true; break;
      case "--keep-temp-on-failure": opts.keepTempOnFailure = true; break;
      case "--allow-global-deploy": opts.allowGlobalDeploy = true; break;
      case "--skip-batch-delete": opts.skipBatchDelete = true; break;
      case "--help":
      case "-h": opts.help = true; break;
      default: fail(`unknown argument: ${argv[i]}`);
    }
  }
  return opts;
}

function usageText() {
  return [
    "Usage:",
    "  node scripts/verify-odw-full-acceptance.mjs --mode full [options]",
    "  node scripts/verify-odw-full-acceptance.mjs --mode full --dry-run [options]",
    "  node scripts/verify-odw-full-acceptance.mjs --mode list",
    "  node scripts/verify-odw-full-acceptance.mjs --mode self-test [--evidence-dir <dir>]",
    "  node scripts/verify-odw-full-acceptance.mjs --mode validate --evidence <dir|evidence.json>",
    "Options: --run-id <id> --evidence-dir <dir> --only C1,G2 --product-repo <dir>",
    "         --live-install-dir <dir> --live-port <port> --web-base-url <url>",
    "         --design-doc <path> --include-legacy-repro --keep-temp-on-failure",
    "         --allow-global-deploy --skip-batch-delete",
    "Exit codes: 0 PASS, 1 FAIL, 2 BLOCKED/INCOMPLETE, 3 USAGE, 4 INTEGRITY.",
    "Only --mode full produces an acceptance verdict; --only is debug-only and never yields PASS.",
    "Forbidden: --pure, plugin/MCP disable, snapshot=false, concurrency lowering, name-based kill,",
    "OPENDEEPWIKI_AGENT_AUTOSTART=off propagation. Live targets are read-only.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Secret masking / scanning
// ---------------------------------------------------------------------------
function collectKnownSecrets({ includeSecretFiles = false, liveInstallDir = null, extra = [] } = {}) {
  const known = new Set();
  for (const [k, v] of Object.entries(process.env)) {
    if (!SECRET_ENV_KEY_RE.test(k) || typeof v !== "string") continue;
    const trimmed = v.trim();
    if (trimmed.length < 4 || /^(?:true|false|0|1)$/i.test(trimmed)) continue;
    known.add(trimmed);
  }
  for (const s of extra) if (typeof s === "string" && s.length >= 4) known.add(s);
  if (includeSecretFiles && liveInstallDir) {
    for (const rel of ["data/jwt_secret.txt", "jwt_secret.txt"]) {
      const p = path.join(liveInstallDir, rel.split("/").join(path.sep));
      try {
        if (fs.existsSync(p) && fs.statSync(p).isFile()) {
          const val = fs.readFileSync(p, "utf8").trim();
          if (val.length >= 4) known.add(val);
        }
      } catch { /* never log secret file contents */ }
    }
  }
  return [...known];
}

function scanTextForRawSecrets(text, knownSecrets = []) {
  const s = String(text ?? "");
  const byRule = {};
  let total = 0;
  for (const secret of knownSecrets) {
    if (!secret || secret.length < 4) continue;
    if (s.includes(secret)) { byRule["known-secret-exact"] = (byRule["known-secret-exact"] || 0) + 1; total++; }
  }
  const patterns = [
    ["authorization-header", /(\b(?:proxy-)?authorization\s*[:=]\s*)(?!bearer\s+<REDACTED>)(?!<REDACTED>)(bearer\s+)?([^\s"',}]+)/gi],
    ["bearer", /\bbearer\s+(?!<REDACTED>)[A-Za-z0-9._~+\/=-]{6,}/gi],
    ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
    ["json-secret-keys", /"(?:token|access_token|refresh_token|accessToken|refreshToken|password|passwd|secret|apiKey|api_key|clientSecret|client_secret|authorization|cookie|connectionString|connection_string)"\s*:\s*"(?!<REDACTED>)[^"]+"/gi],
    ["query-secret-keys", /[?&](?:token|access_token|api_key|apikey|key|secret|password|passwd|sig|signature)=(?!<REDACTED>)[^&#\s"']+/gi],
    ["url-userinfo", /\bhttps?:\/\/[^\/\s:@<]+:[^\/\s@<]+@/gi],
  ];
  for (const [rule, re] of patterns) {
    const hits = s.match(re);
    if (hits && hits.length) { byRule[rule] = (byRule[rule] || 0) + hits.length; total += hits.length; }
  }
  return { total, byRule };
}

class SecretMasker {
  constructor(knownSecrets = []) {
    this.known = [...new Set(knownSecrets.filter((s) => typeof s === "string" && s.length >= 4))].sort((a, b) => b.length - a.length);
    this.maskedOccurrences = 0;
  }
  maskText(input) {
    if (input === null || input === undefined) return input;
    let s = String(input);
    for (const secret of this.known) {
      const parts = s.split(secret);
      if (parts.length > 1) { this.maskedOccurrences += parts.length - 1; s = parts.join("<REDACTED>"); }
    }
    const apply = (re, replacer) => {
      s = s.replace(re, (...args) => {
        const out = replacer(...args);
        if (out !== args[0]) this.maskedOccurrences += 1;
        return out;
      });
    };
    apply(/(\b(?:proxy-)?authorization\s*[:=]\s*)(bearer\s+)?([^\s"',}]+)/gi, (m, p1, p2) => `${p1}${p2 ? "Bearer " : ""}<REDACTED>`);
    apply(/(\bbearer\s+)([A-Za-z0-9._~+\/=-]{6,})/gi, (m, p1) => `${p1}<REDACTED>`);
    apply(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, () => "<REDACTED_JWT>");
    apply(/("(?:token|access_token|refresh_token|accessToken|refreshToken|password|passwd|secret|apiKey|api_key|clientSecret|client_secret|authorization|cookie|connectionString|connection_string)"\s*:\s*")([^"]*)(")/gi, (m, p1, _v, p3) => `${p1}<REDACTED>${p3}`);
    apply(/([?&](?:token|access_token|api_key|apikey|key|secret|password|passwd|sig|signature)=)([^&#\s"']+)/gi, (m, p1) => `${p1}<REDACTED>`);
    apply(/(\bhttps?:\/\/)([^\/\s:@]+):([^\/\s@]+)(@)/gi, (m, p1, _u, _p, p4) => `${p1}<REDACTED>:<REDACTED>${p4}`);
    apply(/(\b(?:set-)?cookie\s*:\s*)([^\r\n]+)/gi, (m, p1) => `${p1}<REDACTED>`);
    apply(/(\bx-api-key\s*[:=]\s*)([^\s"',}]+)/gi, (m, p1) => `${p1}<REDACTED>`);
    return s;
  }
  maskDeep(value) {
    if (typeof value === "string") return this.maskText(value);
    if (Array.isArray(value)) return value.map((v) => this.maskDeep(v));
    if (isPlainObject(value)) {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.maskDeep(v);
      return out;
    }
    return value;
  }
}

// ---------------------------------------------------------------------------
// Evidence store
// ---------------------------------------------------------------------------
class EvidenceStore {
  constructor(root, masker) {
    this.root = path.resolve(root);
    this.masker = masker;
    this.written = new Map();
  }
  async init() {
    await fsp.mkdir(this.root, { recursive: true });
    for (const sub of ["logs", "artifacts", "inputs"]) await fsp.mkdir(path.join(this.root, sub), { recursive: true });
  }
  resolveRel(rel) {
    const norm = normalizeRel(rel);
    if (isSecretBasename(path.basename(norm))) throw new Error(`refusing to write secret-like filename: ${rel}`);
    return path.join(this.root, norm.split("/").join(path.sep));
  }
  async writeText(rel, content, { alreadyMasked = false } = {}) {
    const norm = normalizeRel(rel);
    const abs = this.resolveRel(norm);
    let text = content === null || content === undefined ? "" : String(content);
    if (!alreadyMasked) text = this.masker.maskText(text);
    if (text.length === 0) text = "(empty)\n";
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, text, "utf8");
    const entry = await fileEntryAsync(this.root, norm);
    this.written.set(norm, entry);
    return entry;
  }
  async writeJson(rel, value) {
    const masked = this.masker.maskDeep(value);
    return this.writeText(rel, `${JSON.stringify(masked, null, 2)}\n`, { alreadyMasked: true });
  }
  async copyTextMasked(rel, srcPath) {
    const raw = await fsp.readFile(srcPath, "utf8");
    return this.writeText(rel, raw);
  }
  async walkArtifacts() {
    const files = walkFilesSync(this.root).filter((rel) => rel !== "evidence.json");
    const entries = [];
    for (const rel of files) entries.push(await fileEntryAsync(this.root, rel));
    return entries;
  }
}


// ---------------------------------------------------------------------------
// Process tracking / command runner
// ---------------------------------------------------------------------------
function assertSafeSpawnEnv(overrides) {
  if (!overrides) return;
  for (const [k, v] of Object.entries(overrides)) {
    const upper = k.toUpperCase();
    if (upper === "OPENDEEPWIKI_AGENT_AUTOSTART" && /^(off|0|false)$/i.test(String(v).trim())) {
      throw new Error("forbidden env override: OPENDEEPWIKI_AGENT_AUTOSTART=off propagation");
    }
    if (upper.includes("PARALLELCOUNT") || upper === "WIKI_MAX_CONCURRENT_GENERATIONS" || upper === "WIKI_PARALLEL_COUNT") {
      throw new Error(`forbidden concurrency env override: ${k}`);
    }
    if (upper === "FABLE_GUARD" && /^off$/i.test(String(v).trim())) {
      throw new Error("forbidden env override: FABLE_GUARD=off");
    }
  }
}

class ProcessTracker {
  constructor(ctx) {
    this.ctx = ctx;
    this.entries = [];
    this.seq = 0;
  }
  track(child, meta) {
    const entry = {
      seq: ++this.seq,
      pid: child.pid,
      condition: meta.condition || "unknown",
      check: meta.check || null,
      label: meta.label || null,
      startedAt: nowIso(),
      direct: true,
      exited: false,
      exitCode: null,
      signal: null,
      terminationRefused: null,
      child,
    };
    this.entries.push(entry);
    child.once("exit", (code, signal) => {
      entry.exited = true;
      entry.exitCode = code;
      entry.signal = signal;
    });
    return entry;
  }
  getCommandLine(pid) {
    try {
      if (process.platform === "win32") {
        const r = spawnSync(
          "powershell.exe",
          ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`],
          { encoding: "utf8", timeout: 8000, windowsHide: true }
        );
        return (r.stdout || "").trim();
      }
      const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 });
      return (r.stdout || "").trim();
    } catch {
      return "";
    }
  }
  protectedPids() {
    return [this.ctx.snapshotBefore?.serverPidFile, this.ctx.snapshotBefore?.listenerPid]
      .filter((v) => Number.isInteger(v) && v > 0)
      .map(Number);
  }
  allowedToTerminate(entry, cmdline) {
    const pid = Number(entry.pid);
    if (this.protectedPids().includes(pid)) return false;
    if (entry.direct && entry.child && entry.child.exitCode === null) return true;
    if (cmdline && this.ctx.tempRoot && cmdline.toLowerCase().includes(this.ctx.tempRoot.toLowerCase())) return true;
    return false;
  }
  async terminateEntry(entry, { force = false } = {}) {
    if (!entry || !entry.pid) return;
    if (!isAliveSync(entry.pid)) { entry.exited = true; return; }
    if (this.protectedPids().includes(Number(entry.pid))) {
      entry.terminationRefused = "protected-live-pid";
      return;
    }
    const cmdline = this.getCommandLine(entry.pid);
    if (!this.allowedToTerminate(entry, cmdline)) {
      entry.terminationRefused = "cmdline-does-not-match-temp-root";
      return;
    }
    if (process.platform === "win32") {
      spawnSync("taskkill.exe", ["/PID", String(entry.pid), "/T", "/F"], { timeout: 15000, windowsHide: true });
    } else {
      try { process.kill(-entry.pid, force ? "SIGKILL" : "SIGTERM"); }
      catch { try { process.kill(entry.pid, force ? "SIGKILL" : "SIGTERM"); } catch { /* ignore */ } }
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && isAliveSync(entry.pid)) await sleep(150);
    if (isAliveSync(entry.pid) && !force) await this.terminateEntry(entry, { force: true });
  }
  async cleanupAll() {
    const results = [];
    for (const entry of this.entries) {
      const aliveBefore = isAliveSync(entry.pid);
      if (aliveBefore) await this.terminateEntry(entry, { force: true });
      const aliveAfter = isAliveSync(entry.pid);
      if (!aliveAfter) entry.exited = true;
      results.push({
        pid: entry.pid,
        condition: entry.condition,
        exited: !aliveAfter,
        aliveAfter,
        ...(entry.terminationRefused ? { terminationRefused: entry.terminationRefused } : {}),
      });
    }
    return results;
  }
}

async function runCommand(ctx, spec) {
  if (ctx.dryRun) throw new Error("internal: runCommand must not be called during dry-run");
  assertSafeSpawnEnv(spec.env);
  const commandArr = Array.isArray(spec.command) ? spec.command.map((x) => String(x)) : [String(spec.command)];
  const maskedCommand = commandArr.map((s) => ctx.masker.maskText(s));
  const seq = ++ctx.commandSeq;
  const condition = spec.condition || "unknown";
  const check = spec.check || "cmd";
  const stepBase = `${String(seq).padStart(3, "0")}-${safeName(check)}`;
  const stdoutRel = `logs/${safeName(condition)}/${stepBase}.stdout.log`;
  const stderrRel = `logs/${safeName(condition)}/${stepBase}.stderr.log`;
  const cwd = spec.cwd || REPO_ROOT;
  const timeoutMs = Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0 ? spec.timeoutMs : 120000;
  const startedAt = nowIso();
  const t0 = Date.now();
  const childEnv = { ...process.env, ...(spec.env || {}) };
  let child = null;
  let spawnError = null;
  let timedOut = false;
  try {
    child = spawn(commandArr[0], commandArr.slice(1), {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: Boolean(spec.shell),
      detached: process.platform !== "win32",
    });
  } catch (err) {
    spawnError = String(err && err.message ? err.message : err);
  }
  let stdoutRaw = "";
  let stderrRaw = "";
  let exitCode = -1;
  let signal = null;
  let entry = null;
  if (!spawnError && child) {
    entry = ctx.tracker.track(child, { condition, check, label: stepBase });
    const appendLimited = (current, chunk) => {
      const next = current + chunk.toString("utf8");
      return next.length > MAX_CAPTURE_BYTES ? next.slice(next.length - MAX_CAPTURE_BYTES) : next;
    };
    child.stdout.on("data", (d) => { stdoutRaw = appendLimited(stdoutRaw, d); });
    child.stderr.on("data", (d) => { stderrRaw = appendLimited(stderrRaw, d); });
    exitCode = await new Promise((resolve) => {
      let settled = false;
      const finish = (code, sig) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal = sig || null;
        resolve(typeof code === "number" ? code : timedOut ? 124 : -1);
      };
      const timer = setTimeout(async () => {
        timedOut = true;
        try { await ctx.tracker.terminateEntry(entry, { force: true }); } catch { /* ignore */ }
        if (!settled) finish(124, "SIGKILL");
      }, timeoutMs);
      child.once("error", (err) => {
        spawnError = String(err && err.message ? err.message : err);
        finish(-1, null);
      });
      child.once("close", (code, sig) => finish(code, sig));
    });
  }
  const finishedAt = nowIso();
  const durationMs = Date.now() - t0;
  if (spawnError && stderrRaw.length === 0) stderrRaw = `spawn error: ${spawnError}`;
  const stdoutMasked = ctx.masker.maskText(stdoutRaw);
  const stderrMasked = ctx.masker.maskText(stderrRaw);
  const stdoutEntry = await ctx.store.writeText(stdoutRel, tailText(stdoutMasked), { alreadyMasked: true });
  const stderrEntry = await ctx.store.writeText(stderrRel, tailText(stderrMasked), { alreadyMasked: true });
  const commandEntry = {
    seq,
    condition,
    check,
    command: maskedCommand,
    cwd: normalizeSlashes(cwd),
    startedAt,
    finishedAt,
    exitCode: typeof exitCode === "number" ? exitCode : -1,
    timedOut,
    durationMs,
    stdoutPath: stdoutRel,
    stderrPath: stderrRel,
    ...(spawnError ? { spawnError: ctx.masker.maskText(spawnError) } : {}),
  };
  ctx.commands.push(commandEntry);
  await ctx.store.writeText("commands.jsonl", ctx.commands.map((c) => JSON.stringify(c)).join("\n") + "\n", { alreadyMasked: true });
  return {
    commandDisplay: maskedCommand.join(" "),
    commandArray: maskedCommand,
    exitCode: commandEntry.exitCode,
    timedOut,
    signal,
    durationMs,
    startedAt,
    finishedAt,
    stdout: stdoutMasked,
    stderr: stderrMasked,
    stdoutPath: stdoutRel,
    stderrPath: stderrRel,
    stdoutEntry,
    stderrEntry,
    spawnError,
  };
}

// ---------------------------------------------------------------------------
// Network / live snapshot / cleanup
// ---------------------------------------------------------------------------
async function httpRequest(url, { method = "GET", headers = {}, body = null, timeoutMs = 5000 } = {}) {
  try {
    const res = await fetch(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const raw = await res.text();
    const text = raw.length > MAX_HTTP_BODY ? `${raw.slice(0, MAX_HTTP_BODY)}\n[truncated]` : raw;
    return { ok: true, status: res.status, headers: res.headers, text, error: null };
  } catch (err) {
    return { ok: false, status: null, headers: null, text: "", error: String(err && err.message ? err.message : err) };
  }
}

async function probeHealth(baseUrl, timeoutMs = 3000) {
  const r = await httpRequest(`${baseUrl.replace(/\/+$/, "")}/health`, { timeoutMs });
  if (!r.ok) return { reachable: false, status: null, statusText: r.error, healthy: false };
  let healthy = false;
  try { healthy = String(JSON.parse(r.text).status || "").toLowerCase() === "healthy"; } catch { /* non-json */ }
  return { reachable: true, status: r.status, statusText: "", healthy };
}

function getListeningPid(port) {
  try {
    if (process.platform === "win32") {
      const r = spawnSync("netstat.exe", ["-ano", "-p", "tcp"], { encoding: "utf8", timeout: 8000, windowsHide: true });
      const re = new RegExp(`^\\s*TCP\\s+\\S+:${Number(port)}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`, "i");
      for (const line of String(r.stdout || "").split(/\r?\n/)) {
        const m = re.exec(line);
        if (m) return Number(m[1]);
      }
      return null;
    }
    for (const cmd of ["lsof", "ss"]) {
      const args = cmd === "lsof" ? ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"] : ["-ltnp", `sport = :${port}`];
      const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 });
      if (r.status === 0 && r.stdout) {
        if (cmd === "lsof") return Number(r.stdout.trim().split(/\s+/)[0]) || null;
        const m = /pid=(\d+)/.exec(r.stdout);
        if (m) return Number(m[1]);
      }
    }
  } catch { /* ignore */ }
  return null;
}

function listTempResidue() {
  const tempDir = os.tmpdir();
  let entries = [];
  try { entries = fs.readdirSync(tempDir, { withFileTypes: true }); }
  catch { return { residue: { count: 0, names: [] }, harness: { count: 0, names: [] } }; }
  const residueNames = [];
  const harnessNames = [];
  for (const ent of entries) {
    const name = ent.name;
    if (/^odw/i.test(name) || /^vtl-w3-/i.test(name)) residueNames.push(name);
    if (/^acc-odw-/i.test(name)) harnessNames.push(name);
  }
  residueNames.sort();
  harnessNames.sort();
  return { residue: { count: residueNames.length, names: residueNames }, harness: { count: harnessNames.length, names: harnessNames } };
}

function tempDirLatestMtimeMs(dir) {
  try { return fs.statSync(dir).mtimeMs; } catch { return 0; }
}
function tempDirMarkerPidAlive(dir) {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dir, "harness-run.json"), "utf8"));
    const pid = Number(info && info.pid);
    return Number.isInteger(pid) && pid > 0 && isAliveSync(pid);
  } catch { return false; }
}
async function pruneStaleTempResidue(ctx) {
  const tempDir = os.tmpdir();
  const removed = [];
  let entries = [];
  try { entries = fs.readdirSync(tempDir, { withFileTypes: true }); } catch { return removed; }
  const now = Date.now();
  const ownRoot = ctx.tempRoot ? path.resolve(ctx.tempRoot).toLowerCase() : "";
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const name = ent.name;
    const isHarness = /^acc-odw-/i.test(name);
    const isVtl = /^vtl-w3-/i.test(name);
    if (!isHarness && !isVtl) continue;
    const full = path.join(tempDir, name);
    if (ownRoot && path.resolve(full).toLowerCase() === ownRoot) continue;
    if (isHarness && tempDirMarkerPidAlive(full)) continue;
    const age = now - tempDirLatestMtimeMs(full);
    const staleAfterMs = isHarness ? 60 * 1000 : 20 * 60 * 1000;
    if (age <= staleAfterMs) continue;
    try {
      await fsp.rm(full, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      if (!fs.existsSync(full)) removed.push(name);
    } catch { /* ignore */ }
  }
  return removed;
}

async function captureSnapshot(ctx) {
  const liveInstallDir = ctx.opts.liveInstallDir;
  const dataDir = path.join(liveInstallDir, "data");
  const installJsonPath = path.join(dataDir, "install.json");
  const serverPidPath = path.join(dataDir, "server.pid");
  const outLogPath = path.join(dataDir, "server.out.log");
  const errLogPath = path.join(dataDir, "server.err.log");
  const deployReportPath = path.join(REPO_ROOT, ".opencode", "state", "deploy", "last-report.json");
  let installJsonExists = fs.existsSync(installJsonPath);
  let installJsonSha256 = null;
  let installJsonMeta = null;
  if (installJsonExists) {
    try {
      const buf = fs.readFileSync(installJsonPath);
      installJsonSha256 = sha256Buffer(buf);
      const parsed = JSON.parse(buf.toString("utf8"));
      installJsonMeta = {
        id: parsed.id ?? null, commit: parsed.commit ?? null, port: parsed.port ?? null,
        mcpUrl: parsed.mcpUrl ?? null, installedAt: parsed.installedAt ?? null,
        providers: Array.isArray(parsed.providers) ? parsed.providers : [],
      };
    } catch { installJsonExists = false; }
  }
  let serverPidFile = null;
  try {
    if (fs.existsSync(serverPidPath)) {
      const n = Number(fs.readFileSync(serverPidPath, "utf8").trim());
      if (Number.isInteger(n) && n > 0) serverPidFile = n;
    }
  } catch { /* ignore */ }
  let deployReportExists = false;
  let deployReportSha256 = null;
  try {
    if (fs.existsSync(deployReportPath)) { deployReportExists = true; deployReportSha256 = sha256FileSync(deployReportPath); }
  } catch { /* ignore */ }
  const health = await probeHealth(`http://127.0.0.1:${ctx.opts.livePort}`);
  const listenerPid = getListeningPid(ctx.opts.livePort);
  const temp = listTempResidue();
  const dataTmp = [];
  const dataFiles = [];
  try {
    if (fs.existsSync(dataDir)) {
      for (const ent of fs.readdirSync(dataDir, { withFileTypes: true })) {
        const full = path.join(dataDir, ent.name);
        const size = ent.isFile() ? fileSizeIfExists(full) : null;
        dataFiles.push({ name: ent.name, size, dir: ent.isDirectory() });
        if (ent.isFile() && /\.tmp$/i.test(ent.name)) dataTmp.push({ name: ent.name, size });
      }
    }
  } catch { /* ignore */ }
  dataFiles.sort((a, b) => a.name.localeCompare(b.name));
  dataTmp.sort((a, b) => a.name.localeCompare(b.name));
  return {
    capturedAt: nowIso(), liveInstallDir: normalizeSlashes(liveInstallDir), livePort: ctx.opts.livePort,
    baseUrl: `http://127.0.0.1:${ctx.opts.livePort}`, serverPidFile, listenerPid,
    installJsonExists, installJsonSha256, installJsonMeta, deployReportExists, deployReportSha256,
    health, tempResidue: temp.residue, harnessResidue: temp.harness, dataTmp, dataFiles,
    logSizes: { out: fileSizeIfExists(outLogPath), err: fileSizeIfExists(errLogPath) },
  };
}

async function performCleanup(ctx) {
  const pidResults = ctx.tracker ? await ctx.tracker.cleanupAll() : [];
  let tempRootRemoved = true;
  if (ctx.tempRoot && fs.existsSync(ctx.tempRoot)) {
    tempRootRemoved = false;
    for (let attempt = 0; attempt < 3 && !tempRootRemoved; attempt++) {
      try { await fsp.rm(ctx.tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* retry */ }
      tempRootRemoved = !fs.existsSync(ctx.tempRoot);
      if (!tempRootRemoved) await sleep(500);
    }
  }
  const prunedNow = await pruneStaleTempResidue(ctx);
  const prunedAll = [...new Set([...(ctx.prunedTempResidue || []), ...prunedNow])];
  ctx.prunedTempResidue = prunedAll;
  const after = await captureSnapshot(ctx);
  const before = ctx.snapshotBefore || after;
  const liveUnchanged = {
    pidBefore: before.serverPidFile, pidAfter: after.serverPidFile,
    port5265Before: before.listenerPid, port5265After: after.listenerPid,
    installJsonSha256Before: before.installJsonSha256, installJsonSha256After: after.installJsonSha256,
    healthBefore: before.health ? `${before.health.reachable}:${before.health.status}:${before.health.healthy}` : null,
    healthAfter: after.health ? `${after.health.reachable}:${after.health.status}:${after.health.healthy}` : null,
  };
  const liveChanged =
    liveUnchanged.pidBefore !== liveUnchanged.pidAfter ||
    liveUnchanged.port5265Before !== liveUnchanged.port5265After ||
    liveUnchanged.installJsonSha256Before !== liveUnchanged.installJsonSha256After ||
    liveUnchanged.healthBefore !== liveUnchanged.healthAfter;
  const dataTmpSame = JSON.stringify(before.dataTmp) === JSON.stringify(after.dataTmp);
  const spawnedPids = pidResults;
  const anySpawnedAlive = spawnedPids.some((p) => p.aliveAfter || !p.exited);
  const forbiddenPortsUsed = ctx.usedPorts.filter((p) => FORBIDDEN_PORTS.has(Number(p)));
  const harnessTempResidueAfter = after.harnessResidue.count;
  const cleanupOk = tempRootRemoved && !anySpawnedAlive && !liveChanged && forbiddenPortsUsed.length === 0 && harnessTempResidueAfter === 0 && dataTmpSame;
  const cleanup = {
    cleanupOk, tempRootRemoved, spawnedPids, liveUnchanged, forbiddenPortsUsed,
    tempResidueBefore: before.tempResidue.count, tempResidueAfter: after.tempResidue.count,
    tempResidueSame: JSON.stringify(before.tempResidue.names) === JSON.stringify(after.tempResidue.names),
    harnessTempResidueAfter, dataTmpBefore: before.dataTmp, dataTmpAfter: after.dataTmp, dataTmpSame, liveChanged,
    ...(anySpawnedAlive ? { aliveSpawnedPids: spawnedPids.filter((p) => p.aliveAfter || !p.exited) } : {}),
    staleTempResiduePruned: prunedAll,
  };
  ctx.snapshotAfter = after;
  return cleanup;
}

function scanEvidenceDirSecrets(root, knownSecrets = []) {
  const files = walkFilesSync(root);
  let rawSecretHits = 0;
  const byRule = {};
  let jwtLikeFilesInEvidence = 0;
  let knownSecretFilesCopied = 0;
  let filesScanned = 0;
  for (const rel of files) {
    const base = path.basename(rel);
    if (/jwt_secret/i.test(base)) jwtLikeFilesInEvidence++;
    if (isSecretBasename(base)) knownSecretFilesCopied++;
    const abs = path.join(root, rel.split("/").join(path.sep));
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) continue;
    let text;
    try { text = fs.readFileSync(abs, "utf8"); } catch { continue; }
    filesScanned++;
    const scan = scanTextForRawSecrets(text, knownSecrets);
    if (scan.total > 0) {
      rawSecretHits += scan.total;
      for (const [rule, n] of Object.entries(scan.byRule)) byRule[rule] = (byRule[rule] || 0) + n;
    }
  }
  return { rawSecretHits, byRule, jwtLikeFilesInEvidence, knownSecretFilesCopied, filesScanned };
}


// ---------------------------------------------------------------------------
// Status helpers / check builders / finalize
// ---------------------------------------------------------------------------
function deriveConditionStatus(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return "FAIL";
  if (checks.some((c) => c.status === "FAIL")) return "FAIL";
  if (checks.every((c) => c.status === "SKIP")) return "SKIP";
  if (checks.some((c) => c.status === "BLOCKED" || c.status === "SKIP")) return "BLOCKED";
  return "PASS";
}

function computeExitCode({ conditions = [], cleanup = null, secretMasking = null, integrityErrors = [] } = {}) {
  if (Array.isArray(integrityErrors) && integrityErrors.length > 0) return EXIT.INTEGRITY;
  if (!cleanup || cleanup.cleanupOk !== true) return EXIT.INTEGRITY;
  if (!secretMasking || secretMasking.rawSecretHits !== 0 || secretMasking.jwtLikeFilesInEvidence !== 0 || secretMasking.knownSecretFilesCopied !== 0) {
    return EXIT.INTEGRITY;
  }
  const statuses = conditions.map((c) => c.status);
  if (statuses.includes("FAIL")) return EXIT.FAIL;
  if (statuses.some((s) => s === "BLOCKED" || s === "SKIP")) return EXIT.BLOCKED;
  if (conditions.length !== CONDITIONS.length || statuses.some((s) => s !== "PASS")) return EXIT.BLOCKED;
  return EXIT.PASS;
}
function verdictForExit(exitCode) {
  if (exitCode === EXIT.PASS) return "PASS";
  if (exitCode === EXIT.FAIL) return "FAIL";
  return "BLOCKED";
}

function makeConditionResult(meta) {
  return {
    id: meta.id, kind: meta.kind, title: meta.title, status: "FAIL",
    startedAt: nowIso(), finishedAt: nowIso(), durationMs: 0,
    observation: {
      target: meta.observation.target, timing: meta.observation.timing, count: meta.observation.count,
      criteria: [...meta.observation.criteria], method: meta.observation.method, deferred: [...meta.observation.deferred],
    },
    checks: [], evidence: [], cleanup: null, deferred: [],
  };
}

function addCheck(ctx, result, spec) {
  const status = CONDITION_STATUSES.includes(spec.status) ? spec.status : "FAIL";
  const check = {
    id: String(spec.id || `${result.id}.check`),
    status,
    observed: String(spec.observed ?? "(not recorded)"),
    expected: String(spec.expected ?? "(not recorded)"),
    method: String(spec.method ?? "unspecified"),
    timestamp: spec.timestamp || nowIso(),
    command: spec.command ?? null,
    exitCode: Number.isInteger(spec.exitCode) ? spec.exitCode : null,
    evidenceRef: spec.evidenceRef || "",
    ...(spec.failureClass ? { failureClass: spec.failureClass } : {}),
    ...(spec.deferred ? { deferred: spec.deferred } : {}),
  };
  if (status === "FAIL" && !check.failureClass) check.failureClass = "ASSERTION_FAIL";
  if (status === "BLOCKED" && !check.failureClass) check.failureClass = "PRECONDITION_BLOCKED";
  if (status === "SKIP" && !check.deferred) check.deferred = spec.reason || spec.deferred || "deferred";
  if (spec.failureDetail) ctx.failureDetails.set(`${result.id}:${check.id}`, spec.failureDetail);
  result.checks.push(check);
  if (status === "SKIP") result.deferred.push(String(check.deferred));
  else if (spec.deferred) result.deferred.push(String(spec.deferred));
  return check;
}

function addEvidenceEntry(result, entry, type = "artifact") {
  if (!entry || !entry.path) return;
  if (result.evidence.some((e) => e.path === entry.path)) return;
  result.evidence.push({ type, path: entry.path, bytes: entry.bytes, sha256: entry.sha256 });
}

async function finalizeCondition(ctx, result) {
  const id = result.id;
  result.status = deriveConditionStatus(result.checks);
  for (const check of result.checks) {
    if (check.status !== "FAIL" && check.status !== "BLOCKED") continue;
    const key = `${id}:${check.id}`;
    const detail = ctx.failureDetails.get(key) || {};
    const failureRel = `logs/${safeName(id)}/${safeName(check.id)}.failure.json`;
    const payload = {
      condition: id, checkId: check.id, status: check.status,
      failureClass: check.failureClass || (check.status === "FAIL" ? "ASSERTION_FAIL" : "PRECONDITION_BLOCKED"),
      timestamp: check.timestamp, command: check.command, cwd: detail.cwd || normalizeSlashes(REPO_ROOT),
      exitCode: check.exitCode, timedOut: Boolean(detail.timedOut), durationMs: detail.durationMs ?? null,
      observed: check.observed, expected: check.expected,
      stdoutTail: detail.stdoutTail ?? null, stderrTail: detail.stderrTail ?? null,
      http: detail.http ?? null, db: detail.db ?? null, logDelta: detail.logDelta ?? null,
      files: detail.files ?? [], tempRoot: ctx.tempRoot ? normalizeSlashes(ctx.tempRoot) : null,
      workspace: normalizeSlashes(ctx.evidenceDir || ""), cleanup: ctx.cleanup || null, deferred: check.deferred || null,
    };
    const entry = await ctx.store.writeJson(failureRel, payload);
    check.failureLog = failureRel;
    if (!check.evidenceRef) check.evidenceRef = failureRel;
    addEvidenceEntry(result, entry, "log");
  }
  const checksRel = `artifacts/${safeName(id)}/checks.json`;
  for (const check of result.checks) if (!check.evidenceRef) check.evidenceRef = checksRel;
  const checksEntry = await ctx.store.writeJson(checksRel, {
    id, kind: result.kind, title: result.title, status: result.status,
    observation: result.observation, deferred: result.deferred, checks: result.checks,
  });
  addEvidenceEntry(result, checksEntry, "artifact");
  result.evidence = result.evidence.map((e) => (e.path === checksRel ? { ...e, bytes: checksEntry.bytes, sha256: checksEntry.sha256 } : e));
  return result;
}

// ---------------------------------------------------------------------------
// Schema validator (design section 6)
// ---------------------------------------------------------------------------
function validateEvidence(doc, { evidenceDir = null, repoRoot = REPO_ROOT, knownSecrets = [] } = {}) {
  const errors = [];
  const err = (kind, p, message) => errors.push({ kind, path: p, message });
  if (!isPlainObject(doc)) {
    return { ok: false, errors: [{ kind: "schema", path: "$", message: "evidence must be a JSON object" }], integrityErrors: [] };
  }
  if (doc.schemaVersion !== SCHEMA_VERSION) err("schema", "schemaVersion", `must equal ${SCHEMA_VERSION}`);
  if (typeof doc.runId !== "string" || doc.runId.length === 0) err("schema", "runId", "non-empty string required");
  if (!isIsoTimestamp(doc.generatedAt)) err("schema", "generatedAt", "ISO timestamp required");
  if (typeof doc.mode !== "string" || doc.mode.length === 0) err("schema", "mode", "non-empty string required");
  if (doc.dryRun !== undefined && typeof doc.dryRun !== "boolean") err("schema", "dryRun", "boolean required when present");

  if (!isPlainObject(doc.host)) err("schema", "host", "object required");
  else {
    if (typeof doc.host.os !== "string" || !doc.host.os) err("schema", "host.os", "non-empty string required");
    if (typeof doc.host.node !== "string" || !doc.host.node) err("schema", "host.node", "non-empty string required");
    for (const k of ["python", "dotnet", "opencode"]) {
      if (doc.host[k] !== undefined && doc.host[k] !== null && typeof doc.host[k] !== "string") err("schema", `host.${k}`, "string or null required");
    }
  }
  if (!isPlainObject(doc.repo)) err("schema", "repo", "object required");
  else {
    if (typeof doc.repo.root !== "string" || !doc.repo.root) err("schema", "repo.root", "non-empty string required");
    if (typeof doc.repo.gitHead !== "string") err("schema", "repo.gitHead", "string required");
    if (!Array.isArray(doc.repo.gitStatusPorcelain)) err("schema", "repo.gitStatusPorcelain", "array required");
    if (!isPlainObject(doc.repo.scriptHashes) || Object.keys(doc.repo.scriptHashes).length === 0) err("schema", "repo.scriptHashes", "non-empty object required");
  }
  if (!isPlainObject(doc.targets)) err("schema", "targets", "object required");
  else {
    if (!isPlainObject(doc.targets.live)) err("schema", "targets.live", "object required");
    else {
      for (const k of ["installDir", "baseUrl"]) if (typeof doc.targets.live[k] !== "string" || !doc.targets.live[k]) err("schema", `targets.live.${k}`, "non-empty string required");
      if (!Number.isInteger(doc.targets.live.port)) err("schema", "targets.live.port", "integer required");
    }
    if (!Array.isArray(doc.targets.isolated)) err("schema", "targets.isolated", "array required");
    if (typeof doc.targets.webBaseUrl !== "string") err("schema", "targets.webBaseUrl", "string required");
  }

  if (!Array.isArray(doc.featureMatrix)) err("schema", "featureMatrix", "array required");
  else {
    const seen = new Map();
    for (let i = 0; i < doc.featureMatrix.length; i++) {
      const fm = doc.featureMatrix[i];
      const prefix = `featureMatrix[${i}]`;
      if (!isPlainObject(fm)) { err("schema", prefix, "object required"); continue; }
      if (typeof fm.category !== "string" || !fm.category) err("schema", `${prefix}.category`, "non-empty string required");
      else if (seen.has(fm.category)) err("schema", `${prefix}.category`, `duplicate category ${fm.category}`);
      else seen.set(fm.category, fm);
      if (!["verified", "unverified"].includes(fm.runtimeCheck)) err("schema", `${prefix}.runtimeCheck`, "must be verified|unverified");
      if (!Array.isArray(fm.owners) || fm.owners.length === 0) err("schema", `${prefix}.owners`, "non-empty array required");
      else for (const o of fm.owners) if (!CONDITION_META.has(o)) err("schema", `${prefix}.owners`, `unknown owner ${o}`);
      if (fm.runtimeCheck === "verified") {
        if (!Array.isArray(fm.runtimeChecks) || RUNTIME_CHECKS.some((rc) => !fm.runtimeChecks.includes(rc.id))) {
          err("schema", `${prefix}.runtimeChecks`, "verified category must list RUNTIME.1..RUNTIME.7");
        }
      } else if (typeof fm.note !== "string" || !fm.note) err("schema", `${prefix}.note`, "unverified category requires a note");
    }
    for (const f of FEATURE_MATRIX) if (!seen.has(f.category)) err("schema", "featureMatrix", `missing required category ${f.category}`);
    if (doc.featureMatrix.filter((f) => f && f.runtimeCheck === "verified").length < 1) err("schema", "featureMatrix", "runtimeCheck verified category missing");
  }

  const artifactMap = new Map();
  if (!Array.isArray(doc.artifacts)) err("schema", "artifacts", "array required");
  else {
    for (let i = 0; i < doc.artifacts.length; i++) {
      const a = doc.artifacts[i];
      const prefix = `artifacts[${i}]`;
      if (!isPlainObject(a)) { err("schema", prefix, "object required"); continue; }
      if (typeof a.path !== "string" || !a.path) { err("schema", `${prefix}.path`, "non-empty string required"); continue; }
      let norm;
      try { norm = normalizeRel(a.path); } catch (e) { err("schema", `${prefix}.path`, e.message); continue; }
      if (a.path !== norm) err("schema", `${prefix}.path`, "path must use relative forward-slash form");
      if (!Number.isInteger(a.bytes) || a.bytes <= 0) err("integrity", `${prefix}.bytes`, "artifact bytes must be > 0 (0-byte files are forbidden)");
      if (typeof a.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(a.sha256)) err("schema", `${prefix}.sha256`, "64-hex sha256 required");
      if (!isIsoTimestamp(a.mtime)) err("schema", `${prefix}.mtime`, "ISO mtime required");
      if (isSecretBasename(path.basename(norm))) err("integrity", `${prefix}.path`, "secret file must not be copied into evidence");
      if (artifactMap.has(norm)) err("schema", `${prefix}.path`, `duplicate artifact path ${norm}`);
      artifactMap.set(norm, a);
      if (evidenceDir) {
        const abs = path.join(evidenceDir, norm.split("/").join(path.sep));
        if (!fs.existsSync(abs)) { err("integrity", `${prefix}.path`, `artifact file missing: ${norm}`); continue; }
        let stat;
        try { stat = fs.statSync(abs); } catch { err("integrity", `${prefix}.path`, `artifact unreadable: ${norm}`); continue; }
        if (!stat.isFile()) { err("integrity", `${prefix}.path`, `artifact is not a file: ${norm}`); continue; }
        if (stat.size === 0) err("integrity", `${prefix}.path`, `0-byte artifact: ${norm}`);
        if (stat.size !== a.bytes) err("integrity", `${prefix}.path`, `bytes mismatch for ${norm}: doc=${a.bytes} actual=${stat.size}`);
        let actualSha = null;
        try { actualSha = sha256FileSync(abs); } catch { /* handled */ }
        if (actualSha && String(a.sha256).toLowerCase() !== actualSha.toLowerCase()) err("integrity", `${prefix}.path`, `sha256 mismatch for ${norm}`);
      }
    }
    if (evidenceDir) {
      const actualFiles = walkFilesSync(evidenceDir).filter((rel) => rel !== "evidence.json");
      for (const rel of actualFiles) {
        const abs = path.join(evidenceDir, rel.split("/").join(path.sep));
        let size = 0;
        try { size = fs.statSync(abs).size; } catch { /* ignore */ }
        if (size === 0) err("integrity", "artifacts", `0-byte file in evidence dir: ${rel}`);
        if (!artifactMap.has(rel)) err("integrity", "artifacts", `unregistered evidence file: ${rel}`);
        if (isSecretBasename(path.basename(rel))) err("integrity", "artifacts", `forbidden secret-like evidence file: ${rel}`);
      }
    }
  }

  if (!Array.isArray(doc.conditions)) err("schema", "conditions", "array required");
  else {
    if (doc.conditions.length !== CONDITIONS.length) err("schema", "conditions", `must contain exactly ${CONDITIONS.length} conditions`);
    const seenIds = new Set();
    for (let i = 0; i < doc.conditions.length; i++) {
      const c = doc.conditions[i];
      const prefix = `conditions[${i}]`;
      if (!isPlainObject(c)) { err("schema", prefix, "object required"); continue; }
      if (typeof c.id !== "string" || !CONDITION_META.has(c.id)) { err("schema", `${prefix}.id`, `unknown condition id ${c.id}`); continue; }
      if (seenIds.has(c.id)) err("schema", `${prefix}.id`, `duplicate condition ${c.id}`);
      seenIds.add(c.id);
      const meta = CONDITION_META.get(c.id);
      if (c.kind !== meta.kind) err("schema", `${prefix}.kind`, `expected ${meta.kind}`);
      if (typeof c.title !== "string" || !c.title) err("schema", `${prefix}.title`, "non-empty string required");
      if (!CONDITION_STATUSES.includes(c.status)) err("schema", `${prefix}.status`, "must be PASS|FAIL|BLOCKED|SKIP");
      if (!isIsoTimestamp(c.startedAt)) err("schema", `${prefix}.startedAt`, "ISO timestamp required");
      if (!isIsoTimestamp(c.finishedAt)) err("schema", `${prefix}.finishedAt`, "ISO timestamp required");
      if (typeof c.durationMs !== "number" || c.durationMs < 0) err("schema", `${prefix}.durationMs`, "non-negative number required");
      if (!isPlainObject(c.observation)) err("schema", `${prefix}.observation`, "object required");
      else {
        const obs = c.observation;
        for (const k of ["target", "timing", "method"]) if (typeof obs[k] !== "string" || !obs[k]) err("schema", `${prefix}.observation.${k}`, "non-empty string required");
        if (typeof obs.count !== "string" && typeof obs.count !== "number") err("schema", `${prefix}.observation.count`, "string or number required");
        if (!Array.isArray(obs.criteria) || obs.criteria.length === 0 || obs.criteria.some((x) => typeof x !== "string" || !x)) err("schema", `${prefix}.observation.criteria`, "non-empty string array required");
        if (!Array.isArray(obs.deferred)) err("schema", `${prefix}.observation.deferred`, "array required");
      }
      if (!Array.isArray(c.evidence)) err("schema", `${prefix}.evidence`, "array required");
      else {
        for (let j = 0; j < c.evidence.length; j++) {
          const ev = c.evidence[j];
          const ep = `${prefix}.evidence[${j}]`;
          if (!isPlainObject(ev) || typeof ev.path !== "string" || !ev.path) { err("schema", ep, "evidence entry with path required"); continue; }
          let norm;
          try { norm = normalizeRel(ev.path); } catch (e) { err("schema", ep, e.message); continue; }
          if (artifactMap.has(norm)) {
            const art = artifactMap.get(norm);
            if (ev.bytes !== undefined && ev.bytes !== art.bytes) err("integrity", ep, `bytes mismatch with artifact ${norm}`);
            if (ev.sha256 !== undefined && ev.sha256 !== art.sha256) err("integrity", ep, `sha256 mismatch with artifact ${norm}`);
          } else err("integrity", ep, `evidence path not listed in artifacts: ${norm}`);
        }
      }
      if (!Array.isArray(c.deferred)) err("schema", `${prefix}.deferred`, "array required");
      if (!Array.isArray(c.checks) || c.checks.length === 0) err("schema", `${prefix}.checks`, "at least one check required (0-byte checklist forbidden)");
      else {
        for (let j = 0; j < c.checks.length; j++) {
          const chk = c.checks[j];
          const cp = `${prefix}.checks[${j}]`;
          if (!isPlainObject(chk)) { err("schema", cp, "object required"); continue; }
          if (typeof chk.id !== "string" || !chk.id) err("schema", `${cp}.id`, "non-empty string required");
          if (!CONDITION_STATUSES.includes(chk.status)) err("schema", `${cp}.status`, "must be PASS|FAIL|BLOCKED|SKIP");
          for (const k of ["observed", "expected", "method"]) if (typeof chk[k] !== "string" || !chk[k]) err("schema", `${cp}.${k}`, "non-empty string required");
          if (!isIsoTimestamp(chk.timestamp)) err("schema", `${cp}.timestamp`, "ISO timestamp required");
          if (typeof chk.evidenceRef !== "string" || !chk.evidenceRef) err("schema", `${cp}.evidenceRef`, "non-empty string required");
          else {
            try {
              const norm = normalizeRel(chk.evidenceRef);
              if (!artifactMap.has(norm)) err("integrity", `${cp}.evidenceRef`, `evidenceRef not registered as artifact: ${norm}`);
            } catch (e) { err("schema", `${cp}.evidenceRef`, e.message); }
          }
          if (!(chk.command === null || typeof chk.command === "string")) err("schema", `${cp}.command`, "string or null required");
          if (!(chk.exitCode === null || Number.isInteger(chk.exitCode))) err("schema", `${cp}.exitCode`, "integer or null required");
          if (chk.status === "FAIL" || chk.status === "BLOCKED") {
            if (!FAILURE_CLASSES.includes(chk.failureClass)) err("schema", `${cp}.failureClass`, "valid failureClass required");
            if (typeof chk.failureLog !== "string" || !chk.failureLog) err("schema", `${cp}.failureLog`, "failureLog required for FAIL/BLOCKED");
            else {
              try {
                const norm = normalizeRel(chk.failureLog);
                if (!artifactMap.has(norm)) err("integrity", `${cp}.failureLog`, `failureLog not registered as artifact: ${norm}`);
              } catch (e) { err("schema", `${cp}.failureLog`, e.message); }
            }
          }
          if (chk.status === "SKIP" && !(typeof chk.deferred === "string" && chk.deferred)) err("schema", `${cp}.deferred`, "SKIP check requires deferred reason");
        }
        const derived = deriveConditionStatus(c.checks);
        if (CONDITION_STATUSES.includes(c.status) && derived !== c.status) {
          err("schema", `${prefix}.status`, `condition status ${c.status} inconsistent with checks-derived ${derived}`);
        }
      }
      if (c.status === "SKIP" && (!Array.isArray(c.deferred) || c.deferred.length === 0)) err("schema", `${prefix}.deferred`, "SKIP condition requires deferred reason");
    }
    for (const meta of CONDITIONS) if (!seenIds.has(meta.id)) err("schema", "conditions", `missing condition ${meta.id}`);
  }

  if (!Array.isArray(doc.commands)) err("schema", "commands", "array required");
  else {
    const seqs = new Set();
    for (let i = 0; i < doc.commands.length; i++) {
      const cmd = doc.commands[i];
      const prefix = `commands[${i}]`;
      if (!isPlainObject(cmd)) { err("schema", prefix, "object required"); continue; }
      if (!Number.isInteger(cmd.seq)) err("schema", `${prefix}.seq`, "integer required");
      else { if (seqs.has(cmd.seq)) err("schema", `${prefix}.seq`, "duplicate seq"); seqs.add(cmd.seq); }
      for (const k of ["condition", "check", "cwd", "stdoutPath", "stderrPath"]) if (typeof cmd[k] !== "string" || !cmd[k]) err("schema", `${prefix}.${k}`, "non-empty string required");
      const okCmd = Array.isArray(cmd.command) ? cmd.command.every((x) => typeof x === "string") : typeof cmd.command === "string";
      if (!okCmd) err("schema", `${prefix}.command`, "array of strings or string required");
      if (!isIsoTimestamp(cmd.startedAt)) err("schema", `${prefix}.startedAt`, "ISO timestamp required");
      if (!isIsoTimestamp(cmd.finishedAt)) err("schema", `${prefix}.finishedAt`, "ISO timestamp required");
      if (!Number.isInteger(cmd.exitCode)) err("schema", `${prefix}.exitCode`, "integer required");
      if (typeof cmd.timedOut !== "boolean") err("schema", `${prefix}.timedOut`, "boolean required");
      if (typeof cmd.durationMs !== "number" || cmd.durationMs < 0) err("schema", `${prefix}.durationMs`, "non-negative number required");
      for (const k of ["stdoutPath", "stderrPath"]) {
        if (typeof cmd[k] === "string") {
          try {
            const norm = normalizeRel(cmd[k]);
            if (!artifactMap.has(norm)) err("integrity", `${prefix}.${k}`, `command log not registered: ${norm}`);
          } catch (e) { err("schema", `${prefix}.${k}`, e.message); }
        }
      }
    }
    if (evidenceDir) {
      const cmdJsonl = path.join(evidenceDir, "commands.jsonl");
      if (!fs.existsSync(cmdJsonl)) err("integrity", "commands.jsonl", "commands.jsonl missing");
      else {
        const lines = fs.readFileSync(cmdJsonl, "utf8").split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (lines.length !== doc.commands.length) err("integrity", "commands.jsonl", `line count ${lines.length} != commands[] count ${doc.commands.length}`);
        for (let i = 0; i < lines.length; i++) {
          try {
            const parsed = JSON.parse(lines[i]);
            if (!isPlainObject(parsed) || typeof parsed.exitCode !== "number" || !parsed.condition) err("schema", `commands.jsonl[${i}]`, "command record missing condition/exitCode");
          } catch (e) { err("schema", `commands.jsonl[${i}]`, `invalid JSON: ${e.message}`); }
        }
      }
    }
  }

  if (!isPlainObject(doc.summary)) err("schema", "summary", "object required");
  else {
    if (!["PASS", "FAIL", "BLOCKED"].includes(doc.summary.verdict)) err("schema", "summary.verdict", "must be PASS|FAIL|BLOCKED");
    if (!Number.isInteger(doc.summary.exitCode) || doc.summary.exitCode < 0 || doc.summary.exitCode > 4) err("schema", "summary.exitCode", "integer 0..4 required");
    if (!isPlainObject(doc.summary.conditions)) err("schema", "summary.conditions", "object required");
    else {
      const counts = { total: Array.isArray(doc.conditions) ? doc.conditions.length : 0, pass: 0, fail: 0, blocked: 0, deferred: 0 };
      if (Array.isArray(doc.conditions)) {
        for (const c of doc.conditions) {
          if (c.status === "PASS") counts.pass++;
          else if (c.status === "FAIL") counts.fail++;
          else if (c.status === "BLOCKED") counts.blocked++;
          else if (c.status === "SKIP") counts.deferred++;
        }
      }
      for (const k of Object.keys(counts)) if (doc.summary.conditions[k] !== counts[k]) err("schema", `summary.conditions.${k}`, `expected ${counts[k]} got ${doc.summary.conditions[k]}`);
    }
    if (Array.isArray(doc.conditions) && isPlainObject(doc.cleanup) && isPlainObject(doc.secretMasking)) {
      const computed = computeExitCode({ conditions: doc.conditions, cleanup: doc.cleanup, secretMasking: doc.secretMasking, integrityErrors: [] });
      if (doc.summary.exitCode !== computed) err("schema", "summary.exitCode", `expected ${computed} from conditions/cleanup/secretMasking`);
      if (doc.summary.verdict !== verdictForExit(computed)) err("schema", "summary.verdict", `expected ${verdictForExit(computed)} for exit ${computed}`);
    }
  }

  if (!isPlainObject(doc.cleanup)) err("schema", "cleanup", "object required");
  else {
    const cl = doc.cleanup;
    if (typeof cl.cleanupOk !== "boolean") err("schema", "cleanup.cleanupOk", "boolean required");
    if (typeof cl.tempRootRemoved !== "boolean") err("schema", "cleanup.tempRootRemoved", "boolean required");
    if (!Array.isArray(cl.spawnedPids)) err("schema", "cleanup.spawnedPids", "array required");
    else {
      for (let i = 0; i < cl.spawnedPids.length; i++) {
        const sp = cl.spawnedPids[i];
        if (!isPlainObject(sp) || typeof sp.exited !== "boolean" || typeof sp.aliveAfter !== "boolean") err("schema", `cleanup.spawnedPids[${i}]`, "pid record with exited/aliveAfter booleans required");
      }
    }
    if (!isPlainObject(cl.liveUnchanged)) err("schema", "cleanup.liveUnchanged", "object required");
    else {
      for (const k of ["pidBefore", "pidAfter", "port5265Before", "port5265After", "installJsonSha256Before", "installJsonSha256After"]) {
        if (!(k in cl.liveUnchanged)) err("schema", `cleanup.liveUnchanged.${k}`, "required key missing");
      }
      if (cl.liveUnchanged.pidBefore !== cl.liveUnchanged.pidAfter || cl.liveUnchanged.port5265Before !== cl.liveUnchanged.port5265After || cl.liveUnchanged.installJsonSha256Before !== cl.liveUnchanged.installJsonSha256After) {
        err("integrity", "cleanup.liveUnchanged", "live PID/port/install.json changed during run");
      }
    }
    if (!Array.isArray(cl.forbiddenPortsUsed)) err("schema", "cleanup.forbiddenPortsUsed", "array required");
    else if (cl.forbiddenPortsUsed.length > 0) err("integrity", "cleanup.forbiddenPortsUsed", "forbidden port was used");
    for (const k of ["tempResidueBefore", "tempResidueAfter", "harnessTempResidueAfter"]) if (typeof cl[k] !== "number" || cl[k] < 0) err("schema", `cleanup.${k}`, "non-negative number required");
    if (cl.harnessTempResidueAfter !== 0) err("integrity", "cleanup.harnessTempResidueAfter", "harness temp residue must be 0");
    if (cl.cleanupOk !== true) err("integrity", "cleanup.cleanupOk", "cleanupOk must be true");
    if (Array.isArray(cl.spawnedPids) && cl.spawnedPids.some((p) => p && (p.aliveAfter || p.exited === false))) err("integrity", "cleanup.spawnedPids", "spawned PID still alive");
  }

  if (!isPlainObject(doc.secretMasking)) err("schema", "secretMasking", "object required");
  else {
    const sm = doc.secretMasking;
    if (sm.applied !== true) err("schema", "secretMasking.applied", "must be true");
    if (!Array.isArray(sm.rules) || REQUIRED_MASK_RULES.some((r) => !sm.rules.includes(r))) err("schema", "secretMasking.rules", `must include ${REQUIRED_MASK_RULES.join(",")}`);
    if (typeof sm.maskedOccurrences !== "number" || sm.maskedOccurrences < 0) err("schema", "secretMasking.maskedOccurrences", "non-negative number required");
    if (sm.rawSecretHits !== 0) err("integrity", "secretMasking.rawSecretHits", "rawSecretHits must be 0");
    if (sm.jwtLikeFilesInEvidence !== 0) err("integrity", "secretMasking.jwtLikeFilesInEvidence", "jwt-like files in evidence must be 0");
    if (sm.knownSecretFilesCopied !== 0) err("integrity", "secretMasking.knownSecretFilesCopied", "known secret files copied must be 0");
  }

  if (!Array.isArray(doc.docs) || doc.docs.length < 2) err("schema", "docs", "at least 2 doc paths required (design + usage)");
  else {
    if (!doc.docs.includes(DEFAULT_DESIGN_DOC)) err("schema", "docs", `must include ${DEFAULT_DESIGN_DOC}`);
    for (let i = 0; i < doc.docs.length; i++) {
      const d = doc.docs[i];
      if (typeof d !== "string" || !d) { err("schema", `docs[${i}]`, "non-empty string required"); continue; }
      if (repoRoot) {
        let abs;
        try { abs = path.isAbsolute(d) ? d : path.join(repoRoot, normalizeRel(d).split("/").join(path.sep)); }
        catch { err("schema", `docs[${i}]`, "unsafe doc path"); continue; }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile() || fs.statSync(abs).size === 0) err("schema", `docs[${i}]`, `doc missing or empty: ${d}`);
      }
    }
  }

  if (evidenceDir && fs.existsSync(evidenceDir)) {
    const scan = scanEvidenceDirSecrets(evidenceDir, knownSecrets);
    if (scan.rawSecretHits > 0) err("integrity", "secretScan", `raw secret patterns found in evidence: ${JSON.stringify(scan.byRule)}`);
    if (scan.jwtLikeFilesInEvidence > 0) err("integrity", "secretScan", "jwt-like files present in evidence");
    if (scan.knownSecretFilesCopied > 0) err("integrity", "secretScan", "known secret-like filenames copied into evidence");
  }
  const integrityErrors = errors.filter((e) => e.kind === "integrity");
  return { ok: errors.length === 0, errors, integrityErrors };
}


// ---------------------------------------------------------------------------
// Matrix rendering / test parsers / runners
// ---------------------------------------------------------------------------
function buildFeatureMatrixDoc() {
  return FEATURE_MATRIX.map((f) => ({
    category: f.category, runtimeCheck: f.runtimeCheck, owners: [...f.owners], note: f.note,
    ...(f.runtimeChecks ? { runtimeChecks: [...f.runtimeChecks] } : {}),
  }));
}

function renderMatrixTable() {
  const lines = [];
  lines.push("ID   KIND TITLE");
  lines.push("---- ---- ------------------------------------------------");
  for (const c of CONDITIONS) lines.push(`${c.id.padEnd(4)} ${c.kind.padEnd(4)} ${c.title}`);
  lines.push("");
  lines.push("Implementation scope:");
  for (const c of CONDITIONS) lines.push(`  ${c.id}: ${c.implementation}`);
  lines.push("");
  lines.push("Feature matrix:");
  for (const f of FEATURE_MATRIX) {
    lines.push(`  - ${f.category} | runtimeCheck=${f.runtimeCheck} | owners=${f.owners.join(",")}`);
  }
  lines.push("");
  lines.push(`RuntimeCheck verified scope: ${RUNTIME_CHECKS.map((r) => r.id).join(", ")}`);
  lines.push(`RuntimeCheck explicitly unverified: ${RUNTIME_CHECK_UNVERIFIED_SCOPE.join("; ")}`);
  return lines.join("\n");
}

function parseNodeTestSummary(stdout) {
  const text = String(stdout || "");
  const grab = (label) => {
    const re = new RegExp(`(?:\u2139|#)\\s*${label}\\s+(\\d+)`, "i");
    const m = re.exec(text);
    return m ? Number(m[1]) : null;
  };
  return { tests: grab("tests"), pass: grab("pass"), fail: grab("fail") };
}

function parseDotnetTestSummary(stdout) {
  const text = String(stdout || "");
  const en = /Failed:\s*(\d+)\s*,\s*Passed:\s*(\d+)\s*,\s*Skipped:\s*(\d+)\s*,\s*Total:\s*(\d+)/i.exec(text);
  if (en) return { failed: Number(en[1]), passed: Number(en[2]), skipped: Number(en[3]), total: Number(en[4]) };
  const ko = /실패\s*:\s*(\d+)\s*,\s*통과\s*:\s*(\d+)\s*,\s*건너뜀\s*:\s*(\d+)\s*,\s*전체\s*:\s*(\d+)/.exec(text);
  if (ko) return { failed: Number(ko[1]), passed: Number(ko[2]), skipped: Number(ko[3]), total: Number(ko[4]) };
  return null;
}

function parseTrxCounters(xml) {
  const m = /<Counters\b([^>]*)\/?>/i.exec(String(xml || ""));
  if (!m) return null;
  const attrs = {};
  for (const am of m[1].matchAll(/(\w+)="(\d+)"/g)) attrs[am[1]] = Number(am[2]);
  if (attrs.total === undefined) return null;
  return { total: attrs.total, executed: attrs.executed, passed: attrs.passed, failed: attrs.failed, error: attrs.error, timeout: attrs.timeout };
}

function scanTextFilesForPattern(root, regex, exts = [".cs"]) {
  const hits = [];
  if (!root || !fs.existsSync(root)) return hits;
  const walk = (dir) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (ent.name === "bin" || ent.name === "obj" || ent.name === ".git" || ent.name === "node_modules") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && exts.some((e) => ent.name.endsWith(e))) {
        let text;
        try { text = fs.readFileSync(full, "utf8"); } catch { continue; }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) hits.push({ file: normalizeSlashes(path.relative(root, full)), line: i + 1, text: lines[i].trim().slice(0, 200) });
        }
      }
    }
  };
  walk(root);
  return hits;
}

async function commandCheck(ctx, result, spec) {
  const cmdRes = await runCommand(ctx, {
    condition: result.id, check: spec.id, command: spec.command,
    cwd: spec.cwd || REPO_ROOT, timeoutMs: spec.timeoutMs, env: spec.env, shell: spec.shell,
  });
  addEvidenceEntry(result, cmdRes.stdoutEntry, "log");
  addEvidenceEntry(result, cmdRes.stderrEntry, "log");
  addCheck(ctx, result, {
    id: spec.id,
    status: spec.ok ? "PASS" : "FAIL",
    observed: spec.observed,
    expected: spec.expected,
    method: spec.method,
    command: cmdRes.commandDisplay,
    exitCode: cmdRes.exitCode,
    evidenceRef: cmdRes.stdoutPath,
    failureClass: spec.failureClass || (cmdRes.timedOut ? "TIMEOUT" : "ASSERTION_FAIL"),
    failureDetail: {
      cwd: normalizeSlashes(spec.cwd || REPO_ROOT), timedOut: cmdRes.timedOut, durationMs: cmdRes.durationMs,
      stdoutTail: tailChars(cmdRes.stdout), stderrTail: tailChars(cmdRes.stderr),
      ...(spec.failureDetail || {}),
    },
  });
  return cmdRes;
}

async function requireDotnet(ctx) {
  if (ctx.versions.dotnet) return true;
  if (ctx.dotnetChecked) return Boolean(ctx.versions.dotnet);
  ctx.dotnetChecked = true;
  const cmd = [process.platform === "win32" ? "dotnet.exe" : "dotnet", "--version"];
  const res = await runCommand(ctx, { condition: "C3", check: "dotnet-check", command: cmd, timeoutMs: 20000 });
  const out = (res.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || "";
  if (res.exitCode === 0 && out) ctx.versions.dotnet = out;
  return Boolean(ctx.versions.dotnet);
}

const productTestsProject = (ctx) => path.join(ctx.productRepo, "tests", "OpenDeepWiki.Tests", "OpenDeepWiki.Tests.csproj");

const runners = {};

runners.C1 = async (ctx, result) => {
  const expectedCats = FEATURE_MATRIX.map((f) => f.category);
  const presentCats = ctx.featureMatrix.map((f) => f.category);
  const missing = expectedCats.filter((c) => !presentCats.includes(c));
  const badOwners = ctx.featureMatrix.filter((f) => !Array.isArray(f.owners) || f.owners.length === 0 || f.owners.some((o) => !CONDITION_META.has(o)));
  addCheck(ctx, result, {
    id: "C1.1",
    status: missing.length === 0 && badOwners.length === 0 ? "PASS" : "FAIL",
    observed: `categories=${presentCats.length}/${expectedCats.length}, missing=${missing.length}, badOwners=${badOwners.length}`,
    expected: "12 categories present, every category has >=1 valid owner C/G",
    method: "featureMatrix completeness + owner validation",
    failureClass: "ASSERTION_FAIL",
    failureDetail: { files: expectedCats, observed: { missing, badOwners: badOwners.length } },
  });
  const verified = ctx.featureMatrix.filter((f) => f.runtimeCheck === "verified");
  const verifiedOk = verified.length === 1 && verified[0].category === "runtime-health-version-db-readiness" && RUNTIME_CHECKS.every((rc) => verified[0].runtimeChecks.includes(rc.id));
  const unverifiedCount = ctx.featureMatrix.filter((f) => f.runtimeCheck === "unverified").length;
  addCheck(ctx, result, {
    id: "C1.2",
    status: verifiedOk && unverifiedCount === FEATURE_MATRIX.length - 1 ? "PASS" : "FAIL",
    observed: `verifiedCategories=${verified.length}, runtimeChecks=${verified[0]?.runtimeChecks?.length ?? 0}/7, unverifiedCategories=${unverifiedCount}`,
    expected: "RuntimeCheck 7 checks mapped to runtime category + all other categories marked unverified with note",
    method: "featureMatrix runtimeCheck mapping + RUNTIME.1..7 check",
    failureClass: "ASSERTION_FAIL",
    failureDetail: { observed: { verifiedCount: verified.length, unverifiedCount } },
  });
  const scopeRel = "artifacts/C1/runtime-check-scope.json";
  const scopeEntry = await ctx.store.writeJson(scopeRel, {
    runtimeChecks: RUNTIME_CHECKS, unverifiedScope: RUNTIME_CHECK_UNVERIFIED_SCOPE,
    note: "C1 must list scope RuntimeCheck does not cover",
  });
  addEvidenceEntry(result, scopeEntry, "artifact");
  addCheck(ctx, result, {
    id: "C1.3",
    status: RUNTIME_CHECK_UNVERIFIED_SCOPE.length >= 6 ? "PASS" : "FAIL",
    observed: `unverifiedScopeItems=${RUNTIME_CHECK_UNVERIFIED_SCOPE.length}`,
    expected: "install.json origin, marker id/providers, autostart, lock/launcher PID, gen/MCP/chat/delete/UI, failure injection explicitly unverified",
    method: "runtime-check-scope artifact",
    evidenceRef: scopeRel,
    failureClass: "ASSERTION_FAIL",
  });
};

runners.C2 = async (ctx, result) => {
  const scriptExists = fs.existsSync(SCRIPT_PATH);
  const listOutput = renderMatrixTable();
  const allIdsInList = CONDITIONS.every((c) => new RegExp(`(^|\\s)${c.id}(\\s|$)`, "m").test(listOutput));
  addCheck(ctx, result, {
    id: "C2.1",
    status: scriptExists && CONDITIONS.length === 14 && allIdsInList ? "PASS" : "FAIL",
    observed: `scriptExists=${scriptExists}, matrixIds=${CONDITIONS.length}, listContainsAll=${allIdsInList}`,
    expected: "scripts/verify-odw-full-acceptance.mjs exists and list contains C1..C4,G1..G10",
    method: "static matrix/list rendering check",
    failureClass: "ASSERTION_FAIL",
  });
  const st = await commandCheck(ctx, result, {
    id: "C2.2",
    command: [process.execPath, SCRIPT_PATH, "--mode", "self-test"],
    cwd: REPO_ROOT, timeoutMs: 180000, ok: false,
    observed: "pending",
    expected: "--mode self-test exits 1 with injected C2 FAIL (verdict FAIL) and SELF-TEST OK marker",
    method: "child node --mode self-test (temp dir only, no live access)",
  });
  const selfOk = st.exitCode === 1 && st.stdout.includes("SELF-TEST OK") && st.stdout.includes("injected-C2-FAIL") && st.stdout.includes("verdict=FAIL");
  if (result.checks.length > 0) {
    const last = result.checks[result.checks.length - 1];
    last.status = selfOk ? "PASS" : "FAIL";
    last.observed = `exitCode=${st.exitCode}, selfTestOkMarker=${st.stdout.includes("SELF-TEST OK")}`;
    if (!selfOk) last.failureClass = "ASSERTION_FAIL";
  }
  const normalMarkers = st.stdout.includes("normal-case") && st.stdout.includes("exit=0") && st.stdout.includes("validator=PASS");
  addCheck(ctx, result, {
    id: "C2.3",
    status: normalMarkers ? "PASS" : "FAIL",
    observed: `normalCaseMarkers=${normalMarkers}`,
    expected: "self-test normal case exit 0 + schema validator PASS",
    method: "self-test output marker",
    command: st.commandDisplay, exitCode: st.exitCode, evidenceRef: st.stdoutPath,
    failureClass: "ASSERTION_FAIL",
    failureDetail: { stdoutTail: tailChars(st.stdout), stderrTail: tailChars(st.stderr) },
  });
  const smOk = { rawSecretHits: 0, jwtLikeFilesInEvidence: 0, knownSecretFilesCopied: 0 };
  const precedence =
    computeExitCode({ conditions: [], cleanup: { cleanupOk: false }, secretMasking: smOk }) === 4 &&
    computeExitCode({ conditions: [{ status: "FAIL" }], cleanup: { cleanupOk: true }, secretMasking: smOk }) === 1 &&
    computeExitCode({ conditions: [{ status: "BLOCKED" }], cleanup: { cleanupOk: true }, secretMasking: smOk }) === 2;
  addCheck(ctx, result, {
    id: "C2.4",
    status: precedence ? "PASS" : "FAIL",
    observed: `exitPrecedenceOk=${precedence}`,
    expected: "exit 4(integrity) > 1(FAIL) > 2(BLOCKED); FAIL yields non-zero",
    method: "computeExitCode self check + self-test injection",
    failureClass: "ASSERTION_FAIL",
  });
  const altScripts = fs.readdirSync(path.join(REPO_ROOT, "scripts"))
    .filter((n) => /^verify-odw.*\.(?:mjs|js|ps1)$/i.test(n)).sort();
  addCheck(ctx, result, {
    id: "C2.5",
    status: altScripts.length === 1 && altScripts[0] === "verify-odw-full-acceptance.mjs" ? "PASS" : "FAIL",
    observed: `entrypoints=${JSON.stringify(altScripts)}`,
    expected: "single entrypoint scripts/verify-odw-full-acceptance.mjs (others only subprocess/helper)",
    method: "scripts directory scan",
    failureClass: "ASSERTION_FAIL",
  });
};

runners.C3 = async (ctx, result) => {
  const testsRoot = path.join(ctx.productRepo, "tests", "OpenDeepWiki.Tests");
  const testsProj = productTestsProject(ctx);
  const dotnetOk = await requireDotnet(ctx);
  const staleTest = path.join(REPO_ROOT, "scripts", "acceptance", "odw-acceptance-regression.test.mjs");
  if (!fs.existsSync(staleTest)) {
    addCheck(ctx, result, {
      id: "C3.1", status: "FAIL",
      observed: "missing scripts/acceptance/odw-acceptance-regression.test.mjs",
      expected: "stale publish regression test file exists and passes (node --test)",
      method: "file existence + node --test", failureClass: "ASSERTION_FAIL",
      failureDetail: { files: ["scripts/acceptance/odw-acceptance-regression.test.mjs"] },
    });
  } else {
    const res = await runCommand(ctx, { condition: "C3", check: "C3.1", command: [process.execPath, "--test", staleTest], cwd: REPO_ROOT, timeoutMs: 600000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    addCheck(ctx, result, {
      id: "C3.1", status: res.exitCode === 0 ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}`,
      expected: "stale publish regression test passes (exit 0)",
      method: "node --test scripts/acceptance/odw-acceptance-regression.test.mjs",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "COMMAND_NONZERO",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
    });
  }
  if (!dotnetOk) {
    for (const id of ["C3.2", "C3.3", "C3.4", "C3.5"]) {
      addCheck(ctx, result, {
        id, status: "BLOCKED", observed: "dotnet SDK unavailable (dotnet --version failed)",
        expected: "dotnet test filter exits 0 with 0 failed", method: "dotnet test",
        failureClass: "PRECONDITION_BLOCKED", deferred: "dotnet SDK/network unavailable",
      });
    }
  } else {
    const filter = "FullyQualifiedName~OpenCodeEventParserTests|FullyQualifiedName~OpenCodeCliAdapterTests";
    const res = await runCommand(ctx, {
      condition: "C3", check: "C3.2-3", command: ["dotnet.exe", "test", testsProj, "--nologo", "--filter", filter],
      cwd: ctx.productRepo, timeoutMs: 1800000,
    });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summary = parseDotnetTestSummary(res.stdout);
    const parserOk = res.exitCode === 0 && (summary ? summary.failed === 0 : true);
    addCheck(ctx, result, {
      id: "C3.2", status: parserOk ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}, summary=${JSON.stringify(summary)}`,
      expected: "OpenCodeEventParserTests/OpenCodeCliAdapterTests filter exit 0, failed 0",
      method: "dotnet test --filter non-JSON parser/adapter tests",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "COMMAND_NONZERO",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
    });
    const missingStopHits = scanTextFilesForPattern(testsRoot, /RunAsync_MissingStepFinishStop_ThrowsProtocolError|missing.*step_finish|step_finish.*reason.*stop/i);
    addCheck(ctx, result, {
      id: "C3.3", status: parserOk && missingStopHits.length > 0 ? "PASS" : "FAIL",
      observed: `filterExit=${res.exitCode}, missingStepFinishTestHits=${missingStopHits.length}`,
      expected: "missing step_finish reason=stop test present + filter exit 0 (ProtocolError, no false success)",
      method: "dotnet test filter + static test presence scan",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: "ASSERTION_FAIL",
      failureDetail: { files: missingStopHits.slice(0, 5), stdoutTail: tailChars(res.stdout) },
    });
    const wgRes = await runCommand(ctx, {
      condition: "C3", check: "C3.4", command: ["dotnet.exe", "test", testsProj, "--nologo", "--filter", "FullyQualifiedName~WikiGenerator"],
      cwd: ctx.productRepo, timeoutMs: 1800000,
    });
    addEvidenceEntry(result, wgRes.stdoutEntry, "log");
    addEvidenceEntry(result, wgRes.stderrEntry, "log");
    const partialHits = scanTextFilesForPattern(testsRoot, /(?:Task|void)\s+\w*Partial\w*\s*\(|Partial.*(?:Fail|Failure|Completed)/i);
    const wgSummary = parseDotnetTestSummary(wgRes.stdout);
    const wgOk = wgRes.exitCode === 0 && (wgSummary ? wgSummary.failed === 0 : true);
    addCheck(ctx, result, {
      id: "C3.4", status: wgOk && partialHits.length > 0 ? "PASS" : "FAIL",
      observed: `wikiGeneratorFilterExit=${wgRes.exitCode}, failed=${wgSummary?.failed ?? "unknown"}, partialRegressionTestHits=${partialHits.length}`,
      expected: "partial-generation regression test exists (partial failure must not be reported Completed) + WikiGenerator filter exit 0",
      method: "dotnet test WikiGenerator filter + static partial test presence scan",
      command: wgRes.commandDisplay, exitCode: wgRes.exitCode, evidenceRef: wgRes.stdoutPath,
      failureClass: "ASSERTION_FAIL",
      failureDetail: { files: partialHits.slice(0, 5), stdoutTail: tailChars(wgRes.stdout), stderrTail: tailChars(wgRes.stderr) },
    });
    const cleanupRes = await runCommand(ctx, {
      condition: "C3", check: "C3.5", command: ["dotnet.exe", "test", testsProj, "--nologo", "--filter", "FullyQualifiedName~RepositoryCleanupTests"],
      cwd: ctx.productRepo, timeoutMs: 1800000,
    });
    addEvidenceEntry(result, cleanupRes.stdoutEntry, "log");
    addEvidenceEntry(result, cleanupRes.stderrEntry, "log");
    const cleanupSummary = parseDotnetTestSummary(cleanupRes.stdout);
    addCheck(ctx, result, {
      id: "C3.5", status: cleanupRes.exitCode === 0 && (cleanupSummary ? cleanupSummary.failed === 0 : true) ? "PASS" : "FAIL",
      observed: `exitCode=${cleanupRes.exitCode}, summary=${JSON.stringify(cleanupSummary)}`,
      expected: "RepositoryCleanupTests filter exit 0, failed 0",
      method: "dotnet test --filter RepositoryCleanupTests",
      command: cleanupRes.commandDisplay, exitCode: cleanupRes.exitCode, evidenceRef: cleanupRes.stdoutPath,
      failureClass: cleanupRes.timedOut ? "TIMEOUT" : "COMMAND_NONZERO",
      failureDetail: { stdoutTail: tailChars(cleanupRes.stdout), stderrTail: tailChars(cleanupRes.stderr), timedOut: cleanupRes.timedOut, durationMs: cleanupRes.durationMs },
    });
  }
  const autostartTest = path.join(REPO_ROOT, ".opencode", "plugins", "opendeepwiki-agent-autostart.test.mjs");
  if (!fs.existsSync(autostartTest)) {
    addCheck(ctx, result, {
      id: "C3.6", status: "FAIL", observed: "missing .opencode/plugins/opendeepwiki-agent-autostart.test.mjs",
      expected: "autostart plugin tests exist and pass", method: "node --test", failureClass: "ASSERTION_FAIL",
    });
  } else {
    const res = await runCommand(ctx, { condition: "C3", check: "C3.6", command: [process.execPath, "--test", autostartTest], cwd: REPO_ROOT, timeoutMs: 300000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summary = parseNodeTestSummary(res.stdout);
    const ok = res.exitCode === 0 && summary.fail === 0 && (summary.tests === null || summary.tests >= 10);
    addCheck(ctx, result, {
      id: "C3.6", status: ok ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}, tests=${summary.tests}, pass=${summary.pass}, fail=${summary.fail}`,
      expected: "autostart plugin node --test exit 0, tests>=10, fail 0",
      method: "node --test .opencode/plugins/opendeepwiki-agent-autostart.test.mjs",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
    });
  }
  const dup = await runSeparateProcessDuplicateColdStart(ctx, "C3");
  addEvidenceEntry(result, dup.res.stdoutEntry, "log");
  addEvidenceEntry(result, dup.entry, "artifact");
  addCheck(ctx, result, {
    id: "C3.6b", status: dup.ok ? "PASS" : "FAIL",
    observed: `exit=${dup.res.exitCode}, spawnCount=${dup.spawnCount}, childExits=${dup.childResults.map((c) => c.exitCode).join(",")}, lockResidue=${dup.lockExistsAfter}, tmpResidue=${dup.tmpResidue}, statusOk=${Boolean(dup.parsed?.status?.ok)}, statusReady=${Boolean(dup.parsed?.status?.ready)}`,
    expected: "two separate Node processes concurrently cold-start -> stub launcher spawn exactly once, lock residue 0",
    method: "harness-driven 2 separate Node child processes against isolated temp HOME + stub launcher + mock service",
    command: dup.res.commandDisplay, exitCode: dup.res.exitCode, evidenceRef: dup.artifactRel,
    failureClass: dup.res.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
    failureDetail: { stdoutTail: tailChars(dup.res.stdout), stderrTail: tailChars(dup.res.stderr), timedOut: dup.res.timedOut, durationMs: dup.res.durationMs, files: [dup.artifactRel] },
  });
};


function addDeferredCondition(ctx, result, meta, ids, deferredReason) {
  for (const id of ids) {
    addCheck(ctx, result, {
      id, status: "BLOCKED",
      observed: `fail-closed deferred: ${deferredReason}`,
      expected: meta.observation.criteria.join("; "),
      method: meta.observation.method,
      failureClass: "PRECONDITION_BLOCKED",
      deferred: deferredReason,
      failureDetail: { files: [], logDelta: null },
    });
  }
}

async function getFreePort(ctx) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
    });
    if (!FORBIDDEN_PORTS.has(port)) return port;
  }
  throw new Error("could not allocate a non-forbidden free port");
}


async function runSeparateProcessDuplicateColdStart(ctx, condition = "G7") {
  if (ctx.duplicateColdStart) return ctx.duplicateColdStart;
  const workDir = path.join(ctx.tempRoot, "duplicate-cold-start");
  const tmpHome = path.join(workDir, "home");
  const dataDir = path.join(tmpHome, ".opendeepwiki-agent", "data");
  const markerFile = path.join(workDir, "launcher-marker.log");
  const port = await getFreePort(ctx);
  ctx.usedPorts.push(port);
  await fsp.mkdir(dataDir, { recursive: true });
  const psMarker = markerFile.replaceAll("'", "''");
  const shMarker = markerFile.replaceAll("'", "'\\''");
  const launcherScript = process.platform === "win32"
    ? [
        `Add-Content -LiteralPath '${psMarker}' -Value ("spawned " + $PID) -Encoding ASCII`,
        "Start-Sleep -Milliseconds 1200",
        `Add-Content -LiteralPath '${psMarker}' -Value ("exited " + $PID) -Encoding ASCII`,
        "exit 0",
        "",
      ].join("\n")
    : [
        "#!/bin/sh",
        `printf 'spawned %s\\n' "$$" >> '${shMarker}'`,
        "sleep 1.2",
        `printf 'exited %s\\n' "$$" >> '${shMarker}'`,
        "exit 0",
        "",
      ].join("\n");
  const launcherPath = path.join(dataDir, process.platform === "win32" ? "run-opendeepwiki-agent.ps1" : "run-opendeepwiki-agent.sh");
  await fsp.writeFile(launcherPath, launcherScript, "utf8");
  if (process.platform !== "win32") { try { await fsp.chmod(launcherPath, 0o755); } catch { /* ignore */ } }
  await fsp.writeFile(
    path.join(dataDir, "install.json"),
    `${JSON.stringify({ id: "opendeepwiki-agent", commit: ODW_INSTALL_COMMIT, port, mcpUrl: `http://127.0.0.1:${port}/api/mcp`, providers: ["OpenCodeCli"] }, null, 2)}\n`,
    "utf8",
  );
  const runnerPath = path.join(workDir, "runner.mjs");
  const runnerSource = [
    "import { pathToFileURL } from 'node:url';",
    "const mod = await import(pathToFileURL(process.argv[2]).href);",
    "const client = { app: { log: async () => {} } };",
    "await mod.OpendeepwikiAgentAutostartPlugin({ client });",
    "const status = globalThis[Symbol.for('opendeepwiki-agent-autostart.status')] ?? null;",
    "console.log(JSON.stringify({ pid: process.pid, ok: status?.ok ?? null, state: status?.state ?? null, ready: status?.ready ?? null, started: status?.started ?? null }));",
  ].join("\n");
  await fsp.writeFile(runnerPath, `${runnerSource}\n`, "utf8");
  const driverPath = path.join(workDir, "driver.mjs");
  const driverSource = [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    "import http from 'node:http';",
    "import path from 'node:path';",
    "const [runnerPath, pluginPath, markerFile, dataDir, portArg, commit] = process.argv.slice(2);",
    "const port = Number(portArg);",
    "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));",
    "const children = [];",
    "let server = null;",
    "function spawnChild() {",
    "  const child = spawn(process.execPath, [runnerPath, pluginPath], { cwd: process.cwd(), env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });",
    "  const rec = { pid: child.pid ?? null, stdout: '', stderr: '', code: null, signal: null };",
    "  child.stdout.on('data', (d) => { rec.stdout += d.toString('utf8'); });",
    "  child.stderr.on('data', (d) => { rec.stderr += d.toString('utf8'); });",
    "  const done = new Promise((resolve) => {",
    "    child.once('error', (e) => { rec.stderr += 'spawn error: ' + String(e); rec.code = -1; resolve(); });",
    "    child.once('exit', (code, signal) => { rec.code = code; rec.signal = signal; resolve(); });",
    "  });",
    "  const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 15000);",
    "  children.push({ child, rec, done, timer });",
    "  return done;",
    "}",
    "function startServer() {",
    "  return new Promise((resolve, reject) => {",
    "    server = http.createServer((req, res) => {",
    "      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;",
    "      res.setHeader('content-type', 'application/json');",
    "      if (pathname === '/health') { res.writeHead(200); res.end(JSON.stringify({ status: 'healthy' })); return; }",
    "      if (pathname === '/api/system/version') { res.writeHead(200); res.end(JSON.stringify({ success: true, data: { productName: 'OpenDeepWiki', version: '2.0.6+' + commit } })); return; }",
    "      res.writeHead(404); res.end(JSON.stringify({ error: 'not found' }));",
    "    });",
    "    server.once('error', reject);",
    "    server.listen(port, '127.0.0.1', () => resolve());",
    "  });",
    "}",
    "function readMarker() {",
    "  try { return fs.readFileSync(markerFile, 'utf8').split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean); } catch { return []; }",
    "}",
    "function isAlive(pid) {",
    "  try { process.kill(pid, 0); return true; } catch { return false; }",
    "}",
    "async function main() {",
    "  const d1 = spawnChild();",
    "  const d2 = spawnChild();",
    "  const deadline = Date.now() + 5000;",
    "  let spawned = false;",
    "  while (Date.now() < deadline) {",
    "    if (readMarker().some((l) => l.startsWith('spawned '))) { spawned = true; break; }",
    "    await sleep(25);",
    "  }",
    "  let serverStarted = false;",
    "  if (spawned) { await startServer(); serverStarted = true; }",
    "  await Promise.all([d1, d2]);",
    "  const launcherPids = readMarker().map((l) => { const m = /^spawned\\s+(\\d+)$/.exec(l); return m ? Number(m[1]) : null; }).filter((p) => Number.isInteger(p) && p > 0);",
    "  const launcherKilledPids = [];",
    "  const launcherDeadline = Date.now() + 2500;",
    "  while (Date.now() < launcherDeadline) {",
    "    if (launcherPids.every((p) => !isAlive(p))) break;",
    "    await sleep(50);",
    "  }",
    "  for (const p of launcherPids) {",
    "    if (isAlive(p)) { try { process.kill(p, 'SIGKILL'); launcherKilledPids.push(p); } catch { /* ignore */ } }",
    "  }",
    "  const launcherAliveAfter = launcherPids.filter((p) => isAlive(p));",
    "  for (const c of children) clearTimeout(c.timer);",
    "  const markerLines = readMarker();",
    "  let status = null;",
    "  try { status = JSON.parse(fs.readFileSync(path.join(dataDir, 'autostart-status.json'), 'utf8')); } catch { status = null; }",
    "  const statusOut = status ? { ok: status.ok ?? null, state: status.state ?? null, ready: status.ready ?? null, started: status.started ?? null, reused: status.reused ?? null, errorKind: status.error?.kind ?? null } : null;",
    "  const tmpFilesAfter = fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp'));",
    "  const out = { spawned, serverStarted,",
    "    spawnCount: markerLines.filter((l) => l.startsWith('spawned ')).length,",
    "    exitedCount: markerLines.filter((l) => l.startsWith('exited ')).length,",
    "    launcherPids, launcherKilledPids, launcherAliveAfter,",
    "    markerLines, lockExistsAfter: fs.existsSync(path.join(dataDir, 'autostart.lock')), tmpFilesAfter, status: statusOut,",
    "    children: children.map((c) => ({ pid: c.rec.pid, exitCode: c.rec.code, signal: c.rec.signal, stdout: c.rec.stdout.trim().slice(-2000), stderr: c.rec.stderr.trim().slice(-1000) })),",
    "  };",
    "  if (server) { try { server.close(); } catch {} }",
    "  console.log(JSON.stringify(out));",
    "}",
    "main().then(() => process.exit(0)).catch((err) => { if (server) { try { server.close(); } catch {} } console.log(JSON.stringify({ driverError: String(err && err.stack ? err.stack : err) })); process.exit(1); });",
  ].join("\n");
  await fsp.writeFile(driverPath, `${driverSource}\n`, "utf8");
  const pluginPath = path.join(REPO_ROOT, AUTOSTART_PLUGIN_REL);
  const res = await runCommand(ctx, {
    condition, check: "separate-process-duplicate",
    command: [process.execPath, driverPath, runnerPath, pluginPath, markerFile, dataDir, String(port), ODW_INSTALL_COMMIT],
    cwd: workDir, timeoutMs: 30000,
    env: {
      USERPROFILE: tmpHome, HOME: tmpHome,
      OPENDEEPWIKI_AGENT_AUTOSTART: "",
      OPENDEEPWIKI_AGENT_HEALTH_URL: `http://127.0.0.1:${port}/health`,
      OPENDEEPWIKI_AGENT_START_TIMEOUT_MS: "6000",
    },
  });
  let parsed = null;
  const lines = (res.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && !parsed; i--) {
    try { parsed = JSON.parse(lines[i]); } catch { /* try previous line */ }
  }
  const childResults = (parsed && Array.isArray(parsed.children) ? parsed.children : []).map((c) => {
    let childStatus = null;
    const childLines = String(c.stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = childLines.length - 1; i >= 0 && !childStatus; i--) {
      try { childStatus = JSON.parse(childLines[i]); } catch { /* ignore */ }
    }
    return { pid: c.pid, exitCode: c.exitCode, signal: c.signal ?? null, childStatus, stderrTail: tailChars(String(c.stderr || ""), 1500) };
  });
  const distinctPids = new Set(childResults.map((c) => c.pid).filter((p) => Number.isInteger(p) && p > 0));
  const childrenOk = childResults.length === 2 && distinctPids.size === 2 && childResults.every((c) => c.exitCode === 0 && c.childStatus && c.childStatus.ok === true && c.childStatus.ready === true);
  const spawnCount = Number.isInteger(parsed?.spawnCount) ? parsed.spawnCount : null;
  const lockExistsAfter = parsed?.lockExistsAfter;
  const tmpResidue = Array.isArray(parsed?.tmpFilesAfter) ? parsed.tmpFilesAfter.length : -1;
  const launcherOk = Array.isArray(parsed?.launcherPids) && parsed.launcherPids.length === 1 && Array.isArray(parsed?.launcherAliveAfter) && parsed.launcherAliveAfter.length === 0;
  const ok = res.exitCode === 0 && !res.timedOut && Boolean(parsed) && !parsed.driverError && parsed.spawned === true && spawnCount === 1 && launcherOk && lockExistsAfter === false && tmpResidue === 0 && Boolean(parsed.status && parsed.status.ok === true && parsed.status.ready === true) && childrenOk;
  const artifactRel = "artifacts/G7/duplicate-cold-start.json";
  const entry = await ctx.store.writeJson(artifactRel, {
    command: res.commandDisplay, exitCode: res.exitCode, timedOut: res.timedOut,
    port, spawned: parsed?.spawned ?? null, serverStarted: parsed?.serverStarted ?? null,
    spawnCount, exitedCount: parsed?.exitedCount ?? null, launcherPids: parsed?.launcherPids ?? [], launcherKilledPids: parsed?.launcherKilledPids ?? [], launcherAliveAfter: parsed?.launcherAliveAfter ?? [],
    markerLines: parsed?.markerLines ?? [],
    lockExistsAfter: lockExistsAfter ?? null, tmpFilesAfter: parsed?.tmpFilesAfter ?? [],
    status: parsed?.status ?? null, children: childResults, driverError: parsed?.driverError ?? null,
    logPaths: [res.stdoutPath, res.stderrPath],
  });
  ctx.duplicateColdStart = { ok, res, entry, artifactRel, parsed, childResults, spawnCount, lockExistsAfter, tmpResidue };
  return ctx.duplicateColdStart;
}

runners.G1 = async (ctx, result, meta) => {
  await runG1Isolated(ctx, result, meta);
};

runners.G2 = async (ctx, result, meta) => {
  await runG2IsolatedGeneration(ctx, result, meta);
};

runners.G3 = async (ctx, result, meta) => {
  await runG3IsolatedFollowups(ctx, result, meta);
};

runners.G4 = async (ctx, result) => {
  const mcpUrl = `http://127.0.0.1:${ctx.opts.livePort}/api/mcp`;
  const timeoutMs = 15000;
  const post = async (body, sessionId) => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const r = await httpRequest(mcpUrl, { method: "POST", headers, body: JSON.stringify(body), timeoutMs });
    const messages = [];
    if (r.ok) {
      const ct = r.headers ? String(r.headers.get("content-type") || "") : "";
      if (ct.includes("text/event-stream") || /^\s*(?:event:|data:)/m.test(r.text)) {
        for (const line of r.text.split(/\r?\n/)) {
          const m = /^data:\s*(.*)$/.exec(line);
          if (m && m[1].trim() && m[1].trim() !== "[DONE]") {
            try { messages.push(JSON.parse(m[1])); } catch { /* ignore */ }
          }
        }
      } else {
        try {
          const parsed = JSON.parse(r.text);
          if (Array.isArray(parsed)) messages.push(...parsed); else messages.push(parsed);
        } catch { /* ignore */ }
      }
    }
    const sid = r.headers && r.headers.get ? r.headers.get("mcp-session-id") : null;
    return { ok: r.ok, status: r.status, error: r.error, bodyText: r.text, sessionId: sid || sessionId || "", messages };
  };
  const probeRel = "artifacts/G4/mcp-probe.json";
  const init = await post({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "odw-acceptance", version: "1.0" } },
  }, null);
  if (!init.ok || init.status !== 200) {
    addCheck(ctx, result, {
      id: "G4.1", status: "BLOCKED",
      observed: `initialize failed status=${init.status} error=${ctx.masker.maskText(init.error || "")}`,
      expected: "initialize HTTP 200 + session id",
      method: "POST /api/mcp JSON-RPC initialize",
      failureClass: "PRECONDITION_BLOCKED",
      deferred: "live service unreachable or MCP not initialized",
      failureDetail: { http: { url: mcpUrl, method: "POST", status: init.status, bodyExcerpt: tailChars(ctx.masker.maskText(init.bodyText), 1024) } },
    });
    for (const id of ["G4.2", "G4.3", "G4.4", "G4.5"]) {
      addCheck(ctx, result, {
        id, status: "BLOCKED", observed: "prerequisite initialize probe failed", expected: "mcp probe", method: "POST /api/mcp",
        failureClass: "PRECONDITION_BLOCKED", deferred: "live MCP unreachable",
      });
    }
    await ctx.store.writeJson(probeRel, { initialize: { status: init.status, ok: init.ok, error: init.error } });
    return;
  }
  addCheck(ctx, result, {
    id: "G4.1",
    status: init.sessionId ? "PASS" : "FAIL",
    observed: `status=${init.status}, sessionIdPresent=${Boolean(init.sessionId)}`,
    expected: "initialize HTTP 200 + session id",
    method: "POST /api/mcp JSON-RPC initialize",
    failureClass: "ASSERTION_FAIL",
    failureDetail: { http: { url: mcpUrl, method: "POST", status: init.status, bodyExcerpt: tailChars(ctx.masker.maskText(init.bodyText), 1024) } },
  });
  const sid = init.sessionId;
  await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sid);
  const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sid);
  const toolNames = [];
  for (const msg of list.messages) {
    if (msg && msg.result && Array.isArray(msg.result.tools)) {
      for (const t of msg.result.tools) if (t && t.name) toolNames.push(String(t.name));
    }
  }
  const norm = (s) => String(s).toLowerCase().replace(/[_\-]/g, "");
  const normalized = new Set(toolNames.map(norm));
  const expectedTools = ["listrepositories", "searchrepositories", "searchdocs", "readdoc", "searchdoc", "getrepostructure", "readfile"];
  const missingTools = expectedTools.filter((n) => !normalized.has(n));
  addCheck(ctx, result, {
    id: "G4.2",
    status: list.ok && list.status === 200 && toolNames.length >= 7 && missingTools.length === 0 ? "PASS" : "FAIL",
    observed: `status=${list.status}, toolCount=${toolNames.length}, tools=${toolNames.join(",")}, missing=${missingTools.join(",")}`,
    expected: "tools/list 200, >=7 normalized tools incl. global 4 + repository 3 (SearchDoc/SearchDocs)",
    method: "POST /api/mcp tools/list",
    failureClass: "ASSERTION_FAIL",
    failureDetail: { http: { url: mcpUrl, method: "POST", status: list.status, bodyExcerpt: tailChars(ctx.masker.maskText(list.bodyText), 1024) } },
  });
  const call = await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_repositories", arguments: { maxResults: 5 } } }, sid);
  const callMsg = call.messages.find((m) => m && (m.result !== undefined || m.error !== undefined));
  const hasJsonRpcError = Boolean(callMsg && callMsg.error);
  const isErrorFlag = Boolean(callMsg && callMsg.result && callMsg.result.isError === true);
  const callContentLen = callMsg && callMsg.result ? JSON.stringify(callMsg.result).length : 0;
  addCheck(ctx, result, {
    id: "G4.3",
    status: call.ok && call.status === 200 && callMsg && !hasJsonRpcError && !isErrorFlag && callContentLen > 0 ? "PASS" : "FAIL",
    observed: `status=${call.status}, jsonRpcError=${hasJsonRpcError}, isError=${isErrorFlag}, resultChars=${callContentLen}`,
    expected: "read-only tools/call list_repositories JSON-RPC error none, result.isError!=true, repo list content present",
    method: "POST /api/mcp tools/call list_repositories",
    failureClass: "ASSERTION_FAIL",
    failureDetail: { http: { url: mcpUrl, method: "POST", status: call.status, bodyExcerpt: tailChars(ctx.masker.maskText(call.bodyText), 1024) } },
  });
  await runRepoScopedSearchDocProbe(ctx, result);
  const errSizeNow = fileSizeIfExists(path.join(ctx.opts.liveInstallDir, "data", "server.err.log"));
  const errBefore = ctx.snapshotBefore?.logSizes?.err ?? errSizeNow;
  addCheck(ctx, result, {
    id: "G4.5",
    status: errSizeNow === errBefore ? "PASS" : "FAIL",
    observed: `server.err.log bytes before=${errBefore} after=${errSizeNow}`,
    expected: "server.err.log 0-byte delta during live read-only MCP probe",
    method: "file size comparison",
    failureClass: "ASSERTION_FAIL",
    failureDetail: { files: ["live data/server.err.log"], logDelta: { before: errBefore, after: errSizeNow } },
  });
  const probeEntry = await ctx.store.writeJson(probeRel, {
    status: init.status, sessionIdPresent: Boolean(init.sessionId), toolNames, missingTools,
    listStatus: list.status, callStatus: call.status, jsonRpcError: hasJsonRpcError, isErrorFlag, resultChars: callContentLen,
  });
  addEvidenceEntry(result, probeEntry, "artifact");
};

runners.G5 = async (ctx, result) => {
  const dotnetOk = await requireDotnet(ctx);
  let res = null;
  if (!dotnetOk) {
    for (const id of ["G5.1", "G5.2", "G5.3", "G5.4"]) {
      addCheck(ctx, result, {
        id, status: "BLOCKED", observed: "dotnet SDK unavailable", expected: "existing E2E/unit tests pass",
        method: "dotnet test", failureClass: "PRECONDITION_BLOCKED", deferred: "dotnet SDK/network unavailable",
      });
    }
  } else {
    const testsProj = productTestsProject(ctx);
    const filter = "FullyQualifiedName~E2EServerChatMcpTests|FullyQualifiedName~CallSiteParityTests";
    res = await runCommand(ctx, {
      condition: "G5", check: "G5-tests",
      command: ["dotnet.exe", "test", testsProj, "--nologo", "--filter", filter],
      cwd: ctx.productRepo, timeoutMs: 1800000,
    });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summary = parseDotnetTestSummary(res.stdout);
    const ok = res.exitCode === 0 && (summary ? summary.failed === 0 : true);
    const ids = [
      ["G5.1", "Chat SSE content/tool_call/done + no error event"],
      ["G5.2", "Embed SSE content/done, no tool events, CORS"],
      ["G5.3", "AgentExecutor Slack webhook -> FakeSlack chat.postMessage"],
      ["G5.4", "webhook shim Slack signature + Feishu/WeChat/QQ parse contract"],
    ];
    for (const [id, label] of ids) {
      addCheck(ctx, result, {
        id, status: ok ? "PASS" : "FAIL",
        observed: `filtered suite exit=${res.exitCode}, summary=${JSON.stringify(summary)} (${label})`,
        expected: `${label}: existing E2E/unit test suite exits 0, failed 0`,
        method: "dotnet test --filter E2EServerChatMcpTests|CallSiteParityTests",
        command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
        failureClass: res.timedOut ? "TIMEOUT" : "COMMAND_NONZERO",
        failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
      });
    }
  }
  const logScan = scanTextForRawSecrets(`${res ? res.stdout : ""}\n${res ? res.stderr : ""}`, ctx.knownSecrets);
  addCheck(ctx, result, {
    id: "G5.5",
    status: logScan.total === 0 ? "PASS" : "FAIL",
    observed: `rawSecretHitsInG5Logs=${logScan.total}`,
    expected: "test tokens/signatures masked, 0 raw secrets in logs",
    method: "masked log scan",
    failureClass: logScan.total === 0 ? undefined : "SECRET_LEAK",
    failureDetail: { observed: logScan },
  });
};

runners.G6 = async (ctx, result, meta) => {
  await runG6IsolatedDeleteCleanup(ctx, result, meta);
};

runners.G7 = async (ctx, result) => {
  const autostartTest = path.join(REPO_ROOT, ".opencode", "plugins", "opendeepwiki-agent-autostart.test.mjs");
  if (!fs.existsSync(autostartTest)) {
    for (const id of ["G7.1", "G7.2", "G7.3", "G7.4", "G7.6"]) {
      addCheck(ctx, result, { id, status: "FAIL", observed: "autostart test file missing", expected: "existing plugin test suite passes", method: "node --test", failureClass: "ASSERTION_FAIL" });
    }
  } else {
    const res = await runCommand(ctx, { condition: "G7", check: "G7-tests", command: [process.execPath, "--test", autostartTest], cwd: REPO_ROOT, timeoutMs: 300000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summary = parseNodeTestSummary(res.stdout);
    const ok = res.exitCode === 0 && summary.fail === 0 && (summary.tests === null || summary.tests >= 10);
    const map = [
      ["G7.1", "reuse ready_reused/started=false/launcher not spawned"],
      ["G7.2", "cold start ready_started/spawn exactly once/lock 0"],
      ["G7.3", "mismatch 8 kinds fail-closed + no error caching"],
      ["G7.4", "stale tmp cleanup + final *.tmp 0"],
      ["G7.6", "stale lock recovery + live pid lock preserved"],
    ];
    for (const [id, label] of map) {
      addCheck(ctx, result, {
        id, status: ok ? "PASS" : "FAIL",
        observed: `suite exit=${res.exitCode}, tests=${summary.tests}, pass=${summary.pass}, fail=${summary.fail} (${label})`,
        expected: `${label}: node --test autostart plugin exit 0, fail 0`,
        method: "node --test .opencode/plugins/opendeepwiki-agent-autostart.test.mjs",
        command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
        failureClass: res.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
        failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
      });
    }
  }
  const dup = await runSeparateProcessDuplicateColdStart(ctx, "G7");
  addEvidenceEntry(result, dup.res.stdoutEntry, "log");
  addEvidenceEntry(result, dup.entry, "artifact");
  addCheck(ctx, result, {
    id: "G7.5", status: dup.ok ? "PASS" : "FAIL",
    observed: `exit=${dup.res.exitCode}, spawnCount=${dup.spawnCount}, childExits=${dup.childResults.map((c) => c.exitCode).join(",")}, lockResidue=${dup.lockExistsAfter}, tmpResidue=${dup.tmpResidue}, statusOk=${Boolean(dup.parsed?.status?.ok)}, statusReady=${Boolean(dup.parsed?.status?.ready)}`,
    expected: "2 separate Node processes concurrently cold start -> stub launcher spawn exactly once, lock residue 0",
    method: "harness-driven 2 separate Node child processes against isolated temp HOME + stub launcher + mock service",
    command: dup.res.commandDisplay, exitCode: dup.res.exitCode, evidenceRef: dup.artifactRel,
    failureClass: dup.res.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
    failureDetail: { stdoutTail: tailChars(dup.res.stdout), stderrTail: tailChars(dup.res.stderr), timedOut: dup.res.timedOut, durationMs: dup.res.durationMs, files: [dup.artifactRel] },
  });
  const scriptText = fs.readFileSync(SCRIPT_PATH, "utf8");
  const nameKillPatterns = new RegExp(["task" + "kill\\s+[^\\n]*\\/IM\\b", "Stop-" + "Process\\s+-Name\\b", "p" + "kill\\b", "kill" + "all\\b"].join("|"), "i");
  addCheck(ctx, result, {
    id: "G7.7",
    status: nameKillPatterns.test(scriptText) ? "FAIL" : "PASS",
    observed: `nameBasedKillPatternFound=${nameKillPatterns.test(scriptText)}`,
    expected: "no name-based process kill; tracked PID/temp-root command line verified only",
    method: "harness source static check",
    failureClass: "ASSERTION_FAIL",
  });
};

runners.G8 = async (ctx, result) => {
  const closedPort = await getFreePort(ctx);
  const ps = process.platform === "win32" ? "powershell.exe" : "pwsh";
  const verifyScript = path.join(REPO_ROOT, "scripts", "verify-opendeepwiki-agent.ps1");
  const res = await runCommand(ctx, {
    condition: "G8", check: "G8.4",
    command: [
      ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", verifyScript,
      "-Mode", "RuntimeCheck", "-Port", String(closedPort), "-BaseUrl", `http://127.0.0.1:${closedPort}`,
      "-InstallDir", ctx.opts.liveInstallDir, "-NoCache",
    ],
    cwd: REPO_ROOT, timeoutMs: 90000,
  });
  addEvidenceEntry(result, res.stdoutEntry, "log");
  addEvidenceEntry(result, res.stderrEntry, "log");
  const out = `${res.stdout}\n${res.stderr}`;
  const failedAsExpected = res.exitCode !== 0 && /FAIL/i.test(out);
  addCheck(ctx, result, {
    id: "G8.4",
    status: failedAsExpected ? "PASS" : "FAIL",
    observed: `closedPort=${closedPort}, exitCode=${res.exitCode}, failMarker=${/FAIL/i.test(out)}`,
    expected: "RuntimeCheck on closed port exits non-zero with FAIL marker (no silent fallback)",
    method: "read-only RuntimeCheck -NoCache against closed port using live marker/DB",
    command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
    failureClass: res.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
    failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs, http: { closedPort } },
  });
  await runG8FaultInjections(ctx, result);
};


// ---------------------------------------------------------------------------
// G9 / G10 runners
// ---------------------------------------------------------------------------
const G9_3_TEST_FILES = [
  ".opencode/plugins/verifier-engine/test/journal.scoped.test.mjs",
  ".opencode/plugins/verifier-engine/test/lease.cleanup.test.mjs",
  ".opencode/plugins/verifier-engine/test/plugin-hooks.cache.test.mjs",
  ".opencode/plugins/verifier-engine/test/core.recover-stack.test.mjs",
  ".opencode/plugins/verifier-engine/test/entry.lazy-init.test.mjs",
  "scripts/verifier-engine-maintenance.test.mjs",
];

runners.G9 = async (ctx, result) => {
  const psExe = process.platform === "win32" ? "powershell.exe" : "pwsh";
  const testsProj = productTestsProject(ctx);
  const dotnetOk = await requireDotnet(ctx);
  if (!dotnetOk) {
    addCheck(ctx, result, { id: "G9.1", status: "BLOCKED", observed: "dotnet SDK unavailable (dotnet --version failed)", expected: "dotnet test exit 0, failed 0, total>=722, trx present", method: "dotnet test", failureClass: "PRECONDITION_BLOCKED", deferred: "dotnet SDK/network unavailable" });
  } else {
    const trxDir = path.join(ctx.tempRoot, "trx");
    const res = await runCommand(ctx, { condition: "G9", check: "G9.1", command: ["dotnet.exe", "test", testsProj, "--nologo", "--logger", "trx", "--results-directory", trxDir], cwd: ctx.productRepo, timeoutMs: 1800000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summary = parseDotnetTestSummary(res.stdout);
    let trxSummary = null;
    if (fs.existsSync(trxDir)) {
      const trxRel = walkFilesSync(trxDir).find((rel) => rel.endsWith(".trx"));
      if (trxRel) trxSummary = parseTrxCounters(fs.readFileSync(path.join(trxDir, trxRel.split("/").join(path.sep)), "utf8"));
    }
    const total = trxSummary?.total ?? summary?.total ?? 0;
    const failed = trxSummary?.failed ?? summary?.failed ?? -1;
    const ok = res.exitCode === 0 && failed === 0 && total >= 722 && Boolean(trxSummary);
    addCheck(ctx, result, {
      id: "G9.1", status: ok ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}, summary=${JSON.stringify(summary)}, trx=${JSON.stringify(trxSummary)}`,
      expected: "dotnet test exit 0, failed 0, total>=722, trx present",
      method: "dotnet test --nologo --results-directory <tempRoot>/trx + trx Counters parse",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "COMMAND_NONZERO",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs, files: [testsProj] },
    });
    const art = await ctx.store.writeJson("artifacts/G9/dotnet-test-summary.json", { exitCode: res.exitCode, summary, trxSummary });
    addEvidenceEntry(result, art, "artifact");
  }
  const w3 = path.join(REPO_ROOT, "tests", "verifier-loop-v3", "w3-harness.mjs");
  if (!fs.existsSync(w3)) {
    addCheck(ctx, result, { id: "G9.2", status: "FAIL", observed: "tests/verifier-loop-v3/w3-harness.mjs missing", expected: "node w3-harness exit 0 + RESULT PASS core=9/9 e2e=8/8 legacy=1/1", method: "file existence + node run", failureClass: "ASSERTION_FAIL" });
  } else {
    const res = await runCommand(ctx, { condition: "G9", check: "G9.2", command: [process.execPath, w3], cwd: REPO_ROOT, timeoutMs: 300000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const marker = /RESULT PASS core=9\/9 e2e=8\/8 legacy=1\/1/.test(res.stdout);
    addCheck(ctx, result, {
      id: "G9.2", status: res.exitCode === 0 && marker ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}, resultMarker=${marker}`,
      expected: "exit 0 + RESULT PASS core=9/9 e2e=8/8 legacy=1/1",
      method: "node tests/verifier-loop-v3/w3-harness.mjs",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "COMMAND_NONZERO",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
    });
  }
  const missingG93 = G9_3_TEST_FILES.filter((rel) => !fs.existsSync(path.join(REPO_ROOT, rel)));
  if (missingG93.length > 0) {
    addCheck(ctx, result, { id: "G9.3", status: "FAIL", observed: `missing test files: ${missingG93.join(", ")}`,
      expected: "node --test VE 5 new + maintenance tests >=32, pass==tests, fail 0", method: "file existence + node --test", failureClass: "ASSERTION_FAIL", failureDetail: { files: missingG93 } });
  } else {
    const res = await runCommand(ctx, { condition: "G9", check: "G9.3", command: [process.execPath, "--test", ...G9_3_TEST_FILES.map((rel) => path.join(REPO_ROOT, rel))], cwd: REPO_ROOT, timeoutMs: 600000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summary = parseNodeTestSummary(res.stdout);
    const ok = res.exitCode === 0 && summary.fail === 0 && (summary.tests ?? 0) >= 32;
    addCheck(ctx, result, {
      id: "G9.3", status: ok ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}, tests=${summary.tests}, pass=${summary.pass}, fail=${summary.fail}`,
      expected: "tests>=32, pass==tests, fail 0, exit 0",
      method: "node --test VE 5 new + scripts/verifier-engine-maintenance.test.mjs",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
    });
  }
  const veDir = path.join(REPO_ROOT, ".opencode", "plugins", "verifier-engine", "test");
  if (!fs.existsSync(veDir)) {
    addCheck(ctx, result, { id: "G9.4", status: "FAIL", observed: "verifier-engine test dir missing", expected: "tests>=90 fail 0", method: "node --test", failureClass: "ASSERTION_FAIL" });
  } else {
    const res = await runCommand(ctx, { condition: "G9", check: "G9.4", command: [process.execPath, "--test", veDir], cwd: REPO_ROOT, timeoutMs: 600000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summary = parseNodeTestSummary(res.stdout);
    const ok = res.exitCode === 0 && summary.fail === 0 && (summary.tests ?? 0) >= 90;
    addCheck(ctx, result, {
      id: "G9.4", status: ok ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}, tests=${summary.tests}, pass=${summary.pass}, fail=${summary.fail}`,
      expected: "verifier-engine test dir tests>=90, fail 0, exit 0",
      method: "node --test .opencode/plugins/verifier-engine/test/",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
    });
  }
  const autostartTest = path.join(REPO_ROOT, ".opencode", "plugins", "opendeepwiki-agent-autostart.test.mjs");
  if (!fs.existsSync(autostartTest)) {
    addCheck(ctx, result, { id: "G9.5", status: "FAIL", observed: "autostart test missing", expected: "tests>=10 fail 0", method: "node --test", failureClass: "ASSERTION_FAIL" });
  } else {
    const res = await runCommand(ctx, { condition: "G9", check: "G9.5", command: [process.execPath, "--test", autostartTest], cwd: REPO_ROOT, timeoutMs: 300000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summary = parseNodeTestSummary(res.stdout);
    const ok = res.exitCode === 0 && summary.fail === 0 && (summary.tests ?? 0) >= 10;
    addCheck(ctx, result, {
      id: "G9.5", status: ok ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}, tests=${summary.tests}, pass=${summary.pass}, fail=${summary.fail}`,
      expected: "autostart plugin tests>=10, fail 0, exit 0",
      method: "node --test .opencode/plugins/opendeepwiki-agent-autostart.test.mjs",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
    });
  }
  const deployScript = path.join(REPO_ROOT, "scripts", "deploy-all.ps1");
  const deployReport = path.join(REPO_ROOT, ".opencode", "state", "deploy", "last-report.json");
  if (fs.existsSync(deployReport)) {
    const beforeEntry = await ctx.store.copyTextMasked("inputs/deploy-last-report.before-g9.json", deployReport);
    addEvidenceEntry(result, beforeEntry, "artifact");
  }
  if (!fs.existsSync(deployScript)) {
    addCheck(ctx, result, { id: "G9.6", status: "FAIL", observed: "scripts/deploy-all.ps1 missing", expected: "deploy-all -Verify exit 0 + SUMMARY FAIL=0", method: "powershell deploy-all -Verify", failureClass: "ASSERTION_FAIL" });
  } else {
    const res = await runCommand(ctx, { condition: "G9", check: "G9.6", command: [psExe, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", deployScript, "-Verify"], cwd: REPO_ROOT, timeoutMs: 900000 });
    addEvidenceEntry(result, res.stdoutEntry, "log");
    addEvidenceEntry(result, res.stderrEntry, "log");
    const summaryMatch = /SUMMARY\s+PASS=(\d+)\s+FAIL=(\d+)/.exec(res.stdout);
    const failZero = summaryMatch ? Number(summaryMatch[2]) === 0 : /FAIL=0\b/.test(res.stdout);
    const ok = res.exitCode === 0 && failZero;
    addCheck(ctx, result, {
      id: "G9.6", status: ok ? "PASS" : "FAIL",
      observed: `exitCode=${res.exitCode}, summary=${summaryMatch ? summaryMatch[0] : "missing"}`,
      expected: "deploy-all -Verify exit 0 + SUMMARY ... FAIL=0 + report copy",
      method: "powershell -NoProfile -File scripts/deploy-all.ps1 -Verify",
      command: res.commandDisplay, exitCode: res.exitCode, evidenceRef: res.stdoutPath,
      failureClass: res.timedOut ? "TIMEOUT" : "COMMAND_NONZERO",
      failureDetail: { stdoutTail: tailChars(res.stdout), stderrTail: tailChars(res.stderr), timedOut: res.timedOut, durationMs: res.durationMs },
    });
    if (fs.existsSync(deployReport)) {
      const afterEntry = await ctx.store.copyTextMasked("artifacts/G9/deploy-last-report.after.json", deployReport);
      addEvidenceEntry(result, afterEntry, "artifact");
    }
  }
  const hashesRel = "artifacts/G9/versions-hashes.json";
  const hashesEntry = await ctx.store.writeJson(hashesRel, {
    versions: { node: process.version, python: ctx.versions.python ?? null, dotnet: ctx.versions.dotnet ?? null, opencode: ctx.versions.opencode ?? null },
    scriptHashes: ctx.scriptHashes || {},
    testFileHashes: Object.fromEntries(G9_3_TEST_FILES.map((rel) => { const p = path.join(REPO_ROOT, rel); return [rel, fs.existsSync(p) ? sha256FileSync(p) : null]; })),
  });
  addEvidenceEntry(result, hashesEntry, "artifact");
  addCheck(ctx, result, {
    id: "G9.7", status: Object.keys(ctx.scriptHashes || {}).length > 0 ? "PASS" : "FAIL",
    observed: `scriptHashes=${Object.keys(ctx.scriptHashes || {}).length}, node=${process.version}`,
    expected: "test/script SHA256 + node/dotnet/opencode versions recorded",
    method: "preflight hash/version capture + artifact", evidenceRef: hashesRel, failureClass: "ASSERTION_FAIL",
  });
};

function g10Norm(value) { return String(value == null ? "" : value).toLowerCase().replace(/[^a-z0-9\u00c0-\uffff]/g, ""); }
function g10TextHas(haystack, needle) { const n = g10Norm(needle); return Boolean(n) && g10Norm(haystack).includes(n); }
function g10UrlPath(u) { try { const x = new URL(u); return `${x.pathname}${x.search}`.slice(0, 300); } catch { return String(u || "").slice(0, 300); } }
function g10Unwrap(json) { if (json && typeof json === "object" && !Array.isArray(json) && Object.prototype.hasOwnProperty.call(json, "data")) return json.data; return json; }
function g10ResolvePlaywright() {
  const candidates = [];
  if (process.env.ODW_PLAYWRIGHT_MODULE) candidates.push(process.env.ODW_PLAYWRIGHT_MODULE);
  const appdata = process.env.APPDATA || "";
  if (appdata) {
    candidates.push(path.join(appdata, "npm", "node_modules", "@playwright", "mcp", "node_modules", "playwright"));
    candidates.push(path.join(appdata, "npm", "node_modules", "playwright"));
    candidates.push(path.join(appdata, "npm", "node_modules", "rea-agents", "node_modules", "playwright-core"));
    candidates.push(path.join(appdata, "npm", "node_modules", "@jinzcdev", "markmap-mcp-server", "node_modules", "playwright-core"));
  }
  candidates.push(path.join(REPO_ROOT, "node_modules", "playwright"));
  for (const dir of candidates) {
    try {
      if (!fs.existsSync(path.join(dir, "package.json"))) continue;
      const req = createRequire(path.join(dir, "package.json"));
      const mod = req(dir);
      const chromium = mod && (mod.chromium || (mod.default && mod.default.chromium));
      if (chromium && typeof chromium.launch === "function") return { dir, chromium };
    } catch { /* try next candidate */ }
  }
  return null;
}
function g10ResolveChromiumExecutable(chromium) {
  const candidates = [];
  if (process.env.ODW_CHROMIUM_EXECUTABLE) candidates.push(process.env.ODW_CHROMIUM_EXECUTABLE);
  try { const p = chromium.executablePath(); if (p) candidates.push(p); } catch { /* ignore */ }
  const cacheRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ms-playwright");
  try {
    const dirs = fs.readdirSync(cacheRoot).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse();
    for (const d of dirs) {
      candidates.push(path.join(cacheRoot, d, "chrome-win64", "chrome.exe"));
      candidates.push(path.join(cacheRoot, d, "chrome-win", "chrome.exe"));
      candidates.push(path.join(cacheRoot, d, "chrome-linux", "chrome"));
      candidates.push(path.join(cacheRoot, d, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"));
    }
  } catch { /* ignore */ }
  for (const c of candidates) {
    try { if (c && fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return null;
}
function g10DbSnapshot(inst) {
  if (!inst || !inst.dbPath) return null;
  const tables = ["Repositories", "RepositoryBranches", "DocFiles", "DocCatalogs", "AiProviderConfigs", "AiModelConfigs", "SystemSettings"];
  const counts = {};
  for (const t of tables) {
    const r = isoSqliteQuery(inst.dbPath, `SELECT COUNT(*) AS c FROM ${t}`);
    counts[t] = !r.error && r.rows[0] ? Number(r.rows[0].c) : null;
  }
  const users = isoSqliteQuery(inst.dbPath, "SELECT Id, LastLoginAt FROM Users");
  return { counts, users: !users.error ? users.rows : null, usersError: users.error || null };
}
async function g10NewTrackedPage(context) {
  const page = await context.newPage();
  const state = { step: "init", consoleErrors: [], pageErrors: [], badResponses: [], requests: [], mutations: [], nonGetAll: [] };
  page.on("console", (m) => { if (m.type() === "error") state.consoleErrors.push({ step: state.step, text: m.text().slice(0, 500) }); });
  page.on("pageerror", (e) => state.pageErrors.push({ step: state.step, text: String(e && e.message ? e.message : e).slice(0, 500) }));
  page.on("response", (r) => {
    const st = r.status();
    if (st >= 400) { const req = r.request(); state.badResponses.push({ step: state.step, status: st, method: req.method(), path: g10UrlPath(req.url()) }); }
  });
  page.on("request", (r) => {
    const method = r.method();
    const p = g10UrlPath(r.url());
    state.requests.push(`${method} ${p}`);
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      state.nonGetAll.push({ step: state.step, method, path: p });
      if (/^\/api\//.test(p)) state.mutations.push({ step: state.step, method, path: p });
    }
  });
  return { page, state };
}
async function g10Visit(page, state, url, step, waitMs = 2000) {
  state.step = step;
  const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 }).catch((e) => ({ g10Error: String(e && e.message ? e.message : e) }));
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(waitMs);
  const status = resp && typeof resp.status === "function" ? resp.status() : null;
  const info = await page.evaluate(() => ({ path: location.pathname, text: document.body ? document.body.innerText : "" })).catch(() => ({ path: "", text: "" }));
  return { status, error: resp && resp.g10Error ? resp.g10Error : null, path: info.path, text: String(info.text || "") };
}
async function g10PageApi(page, apiPath) {
  return await page.evaluate(async (p) => {
    try {
      const token = localStorage.getItem("auth_token");
      const r = await fetch(p, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      let json = null;
      try { json = await r.json(); } catch { /* non-json */ }
      return { status: r.status, json };
    } catch (e) { return { status: null, json: null, error: String(e) }; }
  }, apiPath);
}

runners.G10 = async (ctx, result) => {
  const base = String(ctx.opts.webBaseUrl || "http://127.0.0.1:3000").replace(/\/+$/, "");
  const root = await httpRequest(`${base}/`, { timeoutMs: 5000 });
  const adminApi = await httpRequest(`${base}/api/admin/repositories`, { timeoutMs: 5000 });
  const rootBody = ctx.masker.maskText(root.text || "");
  const probeRel = "artifacts/G10/web-probe.json";
  const probeEntry = await ctx.store.writeJson(probeRel, {
    base, root: { ok: root.ok, status: root.status, error: root.error, bodyExcerpt: tailChars(rootBody, 1024) },
    adminApi: { ok: adminApi.ok, status: adminApi.status, error: adminApi.error },
  });
  addEvidenceEntry(result, probeEntry, "artifact");
  const httpDetail = { http: { url: `${base}/`, method: "GET", status: root.status, bodyExcerpt: tailChars(rootBody, 1024) } };
  if (!(root.ok && root.status === 200)) {
    for (const id of ["G10.1", "G10.2", "G10.3", "G10.4", "G10.5", "G10.6"]) {
      addCheck(ctx, result, {
        id, status: "BLOCKED",
        observed: `Web UI not served/unreachable at ${base} (status=${root.status}, error=${root.error || "none"})`,
        expected: "Web/Admin UI smoke 200, console error 0, provider/model/repo display",
        method: "read-only HTTP probe + Playwright browser smoke",
        failureClass: "PRECONDITION_BLOCKED", deferred: "Web UI not served at webBaseUrl",
        failureDetail: httpDetail, evidenceRef: probeRel,
      });
    }
    return;
  }
  const pub = await httpRequest(`${base}/api/v1/repositories/list?page=1&pageSize=200&isPublic=true&sortBy=status`, { timeoutMs: 5000 });
  let pubItems = [];
  try {
    const pj = JSON.parse(pub.text || "{}");
    const u = g10Unwrap(pj);
    pubItems = Array.isArray(u) ? u : (u && Array.isArray(u.items) ? u.items : []);
  } catch { /* non-json */ }
  const htmlOk = /_next|<!doctype html|<html/i.test(rootBody);
  const unauthOk = adminApi.ok && adminApi.status === 401;
  const pw = g10ResolvePlaywright();
  let browserBlockedReason = null;
  if (!pw) browserBlockedReason = "Playwright module not resolvable (checked ODW_PLAYWRIGHT_MODULE, global npm, node_modules)";
  let browser = null;
  let chromiumExeFound = false;
  if (pw && !browserBlockedReason) {
    const exe = g10ResolveChromiumExecutable(pw.chromium);
    chromiumExeFound = Boolean(exe);
    try {
      browser = await pw.chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) });
    } catch (err) {
      browserBlockedReason = `Playwright chromium launch failed: ${ctx.masker.maskText(String(err && err.message ? err.message : err)).slice(0, 300)}`;
    }
  }
  if (!browser) {
    addCheck(ctx, result, {
      id: "G10.1", status: htmlOk && pub.ok && pub.status === 200 ? "PASS" : "FAIL",
      observed: `rootStatus=${root.status}, htmlMarker=${htmlOk}, publicListStatus=${pub.status}, domList=not-compared (${browserBlockedReason})`,
      expected: "Web root 200 HTML (_next assets) + public repository list API 200",
      method: "read-only HTTP probe (browser DOM compare unavailable)",
      evidenceRef: probeRel, failureClass: htmlOk && pub.ok && pub.status === 200 ? undefined : "ASSERTION_FAIL", failureDetail: httpDetail,
    });
    addCheck(ctx, result, {
      id: "G10.2", status: "BLOCKED", observed: browserBlockedReason,
      expected: "Admin login then active provider/model/model-config/repository list/detail display matches API",
      method: "Playwright/Chromium Admin walk", failureClass: "PRECONDITION_BLOCKED",
      deferred: browserBlockedReason, evidenceRef: probeRel,
    });
    addCheck(ctx, result, {
      id: "G10.3", status: "BLOCKED", observed: browserBlockedReason,
      expected: "console error 0, pageerror 0, unexpected 4xx/5xx 0, CORS error 0",
      method: "Playwright/Chromium console+network capture", failureClass: "PRECONDITION_BLOCKED",
      deferred: browserBlockedReason, evidenceRef: probeRel,
    });
    addCheck(ctx, result, {
      id: "G10.4", status: unauthOk ? "PASS" : "FAIL",
      observed: `GET /api/admin/repositories without token status=${adminApi.status} (401 expected); browser /admin redirect not probed (${browserBlockedReason})`,
      expected: "unauthenticated /api/admin/* 401 (and /admin client redirect)",
      method: "read-only HTTP probe without credentials",
      evidenceRef: probeRel, failureClass: unauthOk ? undefined : "ASSERTION_FAIL",
      failureDetail: { http: { url: `${base}/api/admin/repositories`, method: "GET", status: adminApi.status } },
    });
    addCheck(ctx, result, {
      id: "G10.5", status: "BLOCKED", observed: browserBlockedReason,
      expected: "no write actions during UI walk; login LastLoginAt change recorded once",
      method: "Playwright UI walk + request mutation tracking", failureClass: "PRECONDITION_BLOCKED",
      deferred: browserBlockedReason, evidenceRef: probeRel,
    });
    const probeScanOnly = scanTextForRawSecrets(root.text || "", ctx.knownSecrets || []);
    addCheck(ctx, result, {
      id: "G10.6", status: probeScanOnly.total === 0 ? "PASS" : "FAIL",
      observed: `rawSecretHitsInWebProbe=${probeScanOnly.total}, browserScan=not-run`,
      expected: "no raw secret in DOM/console/network/screenshot",
      method: "raw HTTP probe body secret scan",
      evidenceRef: probeRel, failureClass: probeScanOnly.total === 0 ? undefined : "SECRET_LEAK",
      failureDetail: { observed: probeScanOnly },
    });
    return;
  }

  const smoke = { base, browser: { playwrightResolved: true, chromiumExeFound, launched: true }, targetMode: null, isolated: null, public: null, admin: null, db: null };
  const rawScanParts = [root.text || ""];
  let publicRes = null;
  let adminRes = null;
  const configuredEmail = String(process.env.ODW_ADMIN_EMAIL || "").trim();
  const configuredPassword = String(process.env.ODW_ADMIN_PASSWORD || "");
  const useConfigured = Boolean(configuredEmail && configuredPassword);
  let isoInst = null;
  try {
    // ---- public context (unauthenticated) ----
    const publicContext = await browser.newContext();
    try {
      const { page, state } = await g10NewTrackedPage(publicContext);
      const rootVisit = await g10Visit(page, state, `${base}/`, "public-root", 2000);
      rawScanParts.push(String(rootVisit.text || "").slice(0, 4000));
      const pubTokens = pubItems.map((i) => i && i.repoName).filter(Boolean).slice(0, 10);
      const pubMatched = pubTokens.filter((t) => g10TextHas(rootVisit.text, t));
      const domListOk = pubTokens.length === 0 ? true : pubMatched.length === pubTokens.length;
      const authVisit = await g10Visit(page, state, `${base}/auth`, "public-auth", 1500);
      rawScanParts.push(String(authVisit.text || "").slice(0, 4000));
      const authFormOk = await page.evaluate(() => Boolean(document.querySelector("#email") && document.querySelector("#password") && document.querySelector("button[type=submit]"))).catch(() => false);
      state.step = "public-admin-unauth";
      await page.goto(`${base}/admin`, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(150);
      let adminFinalPath = await page.evaluate(() => location.pathname).catch(() => "");
      if (adminFinalPath.startsWith("/admin")) {
        await page.waitForFunction(() => !location.pathname.startsWith("/admin"), { timeout: 7000 }).catch(() => {});
        adminFinalPath = await page.evaluate(() => location.pathname).catch(() => "");
      }
      const adminRedirectOk = adminFinalPath === "/" || !String(adminFinalPath).startsWith("/admin");
      publicRes = {
        rootStatus: rootVisit.status, rootError: rootVisit.error, rootPath: rootVisit.path,
        domTokens: pubTokens, domMatched: pubMatched.length, domListOk,
        authFormOk, authPageStatus: authVisit.status,
        adminFinalPath, adminRedirectOk,
        consoleErrors: state.consoleErrors, pageErrors: state.pageErrors, badResponses: state.badResponses,
        mutations: state.mutations, nonGetAll: state.nonGetAll,
      };
    } catch (err) {
      publicRes = { error: ctx.masker.maskText(String(err && err.message ? err.message : err)).slice(0, 400) };
    } finally {
      try { await publicContext.close(); } catch { /* ignore */ }
    }
    if (publicRes && publicRes.error) {
      browserBlockedReason = `public browser walk error: ${publicRes.error}`;
    }

    // ---- admin target (isolated API instance unless env credentials are provided) ----
    if (useConfigured) {
      smoke.targetMode = "configured-web-base-url";
    } else {
      smoke.targetMode = "isolated-api";
      try {
        const existing = ctx.isolated && ctx.isolated.get("main");
        if (existing && isAliveSync(existing.pid)) isoInst = existing;
        else isoInst = await isoStartServer(ctx, "g10", { condition: "G10", languages: "en", sourceInstallDir: ctx.g1 && ctx.g1.installDir, startTimeoutMs: 180000 });
        smoke.isolated = { key: isoInst.key, baseUrl: isoInst.baseUrl };
      } catch (err) {
        isoInst = null;
        adminRes = { blockedReason: `isolated API instance provisioning failed: ${ctx.masker.maskText(String(err && err.message ? err.message : err)).slice(0, 400)}` };
      }
    }

    if (!adminRes) {
      const adminEmail = useConfigured ? configuredEmail : "admin@routin.ai";
      const adminPassword = useConfigured ? configuredPassword : isoInst.adminPassword;
      const adminContext = await browser.newContext();
      try {
        if (isoInst) {
          const targetOrigin = new URL(base).origin;
          await adminContext.route((u) => { try { return u.origin === targetOrigin && u.pathname.startsWith("/api/"); } catch { return false; } }, async (route) => {
            const req = route.request();
            const u = new URL(req.url());
            const headers = { ...req.headers() };
            for (const k of ["host", "origin", "referer", "content-length"]) delete headers[k];
            const postData = req.postDataBuffer();
            try {
              const resp = await route.fetch({ url: `${isoInst.baseUrl}${u.pathname}${u.search}`, method: req.method(), headers, ...(postData ? { postData } : {}), maxRedirects: 0 });
              await route.fulfill({ response: resp });
            } catch { await route.abort().catch(() => {}); }
          });
        }
        const dbBefore = isoInst ? g10DbSnapshot(isoInst) : null;
        const { page, state } = await g10NewTrackedPage(adminContext);
        const authVisit = await g10Visit(page, state, `${base}/auth`, "admin-auth", 800);
        rawScanParts.push(String(authVisit.text || "").slice(0, 4000));
        let loginOk = false, loginError = null;
        try {
          await page.fill("#email", adminEmail, { timeout: 10000 });
          await page.fill("#password", adminPassword, { timeout: 10000 });
          state.step = "admin-login-submit";
          await page.click("button[type=submit]", { timeout: 10000 });
          await page.waitForFunction(() => Boolean(localStorage.getItem("auth_token")), { timeout: 15000 });
          await page.waitForFunction(() => !location.pathname.startsWith("/auth"), { timeout: 10000 }).catch(() => {});
          await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
          await page.waitForTimeout(800);
          loginOk = await page.evaluate(() => Boolean(localStorage.getItem("auth_token"))).catch(() => false);
        } catch (err) { loginError = String(err && err.message ? err.message : err).slice(0, 300); }
        let providersArr = [];
        const providersRes = { status: null, apiCount: 0, activeCount: 0, tokens: [], tokensMatched: [], ok: false };
        const modelsRes = { status: null, count: 0, tokens: [], tokensMatched: [], ok: false };
        const modelConfigsRes = { status: null, settingsStatus: null, settingsCount: 0, modelTokens: [], modelTokensMatched: 0, providerToken: "", providerMatched: null, ok: false };
        const reposRes = { status: null, total: 0, itemsCount: 0, tokens: [], tokensMatched: [], listOk: false, detail: { attempted: false, blockedReason: null, ok: null } };
        if (loginOk) {
          // ai-providers
          const pv = await g10Visit(page, state, `${base}/admin/tools/ai-providers`, "admin-ai-providers", 1800);
          rawScanParts.push(String(pv.text || "").slice(0, 4000));
          const pa = await g10PageApi(page, "/api/admin/tools/ai-providers");
          const pd = g10Unwrap(pa.json);
          providersArr = Array.isArray(pd) ? pd : [];
          const active = providersArr.filter((p) => p && p.isActive === true);
          const pt = active.slice(0, 5).map((p) => p.displayName || p.name).filter(Boolean);
          const pm = pt.filter((t) => g10TextHas(pv.text, t));
          providersRes.status = pa.status; providersRes.apiCount = providersArr.length; providersRes.activeCount = active.length; providersRes.tokens = pt; providersRes.tokensMatched = pm;
          providersRes.ok = pa.status === 200 && pv.status === 200 && (pt.length === 0 || pm.length === pt.length);
          // ai-models
          const mv = await g10Visit(page, state, `${base}/admin/tools/models`, "admin-models", 1800);
          rawScanParts.push(String(mv.text || "").slice(0, 4000));
          const ma = await g10PageApi(page, "/api/admin/tools/ai-models");
          const md = g10Unwrap(ma.json);
          const modelsArr = Array.isArray(md) ? md : [];
          const mt = modelsArr.slice(0, 5).map((m) => m && m.modelId).filter(Boolean);
          const mm = mt.filter((t) => g10TextHas(mv.text, t));
          modelsRes.status = ma.status; modelsRes.count = modelsArr.length; modelsRes.tokens = mt; modelsRes.tokensMatched = mm;
          modelsRes.ok = ma.status === 200 && mv.status === 200 && (mt.length === 0 || mm.length === mt.length);
          // model-configs
          const cv = await g10Visit(page, state, `${base}/admin/tools/model-configs`, "admin-model-configs", 1800);
          rawScanParts.push(String(cv.text || "").slice(0, 4000));
          const sa = await g10PageApi(page, "/api/admin/settings?category=ai");
          const sd = g10Unwrap(sa.json);
          const settings = Array.isArray(sd) ? sd : [];
          const sval = (key) => { const row = settings.find((s) => s && s.key === key); return row && row.value != null ? String(row.value) : ""; };
          const modelVals = ["WIKI_CATALOG_MODEL_ID", "WIKI_CONTENT_MODEL_ID", "WIKI_TRANSLATION_MODEL_ID"].map(sval).filter(Boolean);
          const modelMatched = modelVals.filter((v) => g10TextHas(cv.text, v));
          const provId = sval("WIKI_CATALOG_PROVIDER_ID");
          const prov = providersArr.find((p) => p && String(p.id) === provId);
          const provToken = prov ? (prov.displayName || prov.name || "") : "";
          const provMatched = provToken ? g10TextHas(cv.text, provToken) : null;
          const ca = await g10PageApi(page, "/api/admin/tools/models");
          modelConfigsRes.status = ca.status; modelConfigsRes.settingsStatus = sa.status; modelConfigsRes.settingsCount = settings.length;
          modelConfigsRes.modelTokens = modelVals; modelConfigsRes.modelTokensMatched = modelMatched.length; modelConfigsRes.providerToken = provToken; modelConfigsRes.providerMatched = provMatched;
          modelConfigsRes.ok = cv.status === 200 && sa.status === 200 && (modelVals.length === 0 || modelMatched.length === modelVals.length) && provMatched !== false;
          // repositories list/detail
          const rv = await g10Visit(page, state, `${base}/admin/repositories`, "admin-repositories", 1800);
          rawScanParts.push(String(rv.text || "").slice(0, 4000));
          const ra = await g10PageApi(page, "/api/admin/repositories?page=1&pageSize=20");
          const rd = g10Unwrap(ra.json);
          const items = Array.isArray(rd) ? rd : (rd && Array.isArray(rd.items) ? rd.items : []);
          const total = rd && typeof rd.total === "number" ? rd.total : items.length;
          const rt = items.slice(0, 5).map((r) => r && r.repoName).filter(Boolean);
          const rm = rt.filter((t) => g10TextHas(rv.text, t));
          reposRes.status = ra.status; reposRes.total = total; reposRes.itemsCount = items.length; reposRes.tokens = rt; reposRes.tokensMatched = rm;
          reposRes.listOk = ra.status === 200 && rv.status === 200 && (items.length === 0 || rm.length === rt.length);
          if (items.length > 0) {
            const first = items[0];
            const id = String(first.id);
            const dv = await g10Visit(page, state, `${base}/admin/repositories/${encodeURIComponent(id)}`, "admin-repository-detail", 2500);
            rawScanParts.push(String(dv.text || "").slice(0, 4000));
            const ga = await g10PageApi(page, `/api/admin/repositories/${encodeURIComponent(id)}/management`);
            const gd = g10Unwrap(ga.json) || {};
            const branchNames = Array.isArray(gd.branches) ? gd.branches.map((b) => b && (b.name || b.branchName)).filter(Boolean) : [];
            const dt = [first.repoName, ...branchNames.slice(0, 2)].filter(Boolean);
            const dm = dt.filter((t) => g10TextHas(dv.text, t));
            reposRes.detail = { attempted: true, blockedReason: null, repoId: id, status: dv.status, managementStatus: ga.status, tokens: dt, tokensMatched: dm, ok: dv.status === 200 && ga.status === 200 && dm.length === dt.length };
          } else {
            reposRes.detail = { attempted: false, blockedReason: "target instance has 0 repositories (repository detail fixture unavailable)", ok: null };
          }
        }
        const dbAfter = isoInst ? g10DbSnapshot(isoInst) : null;
        let tableDiff = [];
        let usersChanged = null;
        if (dbBefore && dbAfter) {
          for (const k of Object.keys(dbBefore.counts)) { if (dbBefore.counts[k] !== dbAfter.counts[k]) tableDiff.push({ table: k, before: dbBefore.counts[k], after: dbAfter.counts[k] }); }
          if (dbBefore.users && dbAfter.users) {
            const bmap = new Map(dbBefore.users.map((u) => [u.Id, u.LastLoginAt]));
            usersChanged = dbAfter.users.filter((u) => bmap.get(u.Id) !== u.LastLoginAt).length;
          }
        }
        adminRes = {
          loginOk, loginError,
          providers: providersRes, models: modelsRes, modelConfigs: modelConfigsRes, repositories: reposRes,
          detailPageLoaded: reposRes.detail && reposRes.detail.attempted === true,
          consoleErrors: state.consoleErrors, pageErrors: state.pageErrors, badResponses: state.badResponses,
          mutations: state.mutations, nonGetAll: state.nonGetAll,
          db: isoInst ? { tableDiff, usersChanged } : null,
        };
        smoke.db = isoInst ? { tableDiff, usersChanged, countsBefore: dbBefore ? dbBefore.counts : null, countsAfter: dbAfter ? dbAfter.counts : null } : null;
      } catch (err) {
        adminRes = { ...(adminRes || {}), error: ctx.masker.maskText(String(err && err.message ? err.message : err)).slice(0, 400) };
      } finally {
        try { await adminContext.close(); } catch { /* ignore */ }
      }
    }
  } finally {
    try { await browser.close(); } catch { /* ignore */ }
  }

  smoke.public = publicRes ? { ...publicRes, consoleErrors: (publicRes.consoleErrors || []).slice(0, 10), pageErrors: (publicRes.pageErrors || []).slice(0, 10), badResponses: (publicRes.badResponses || []).slice(0, 10), mutations: (publicRes.mutations || []).slice(0, 10) } : null;
  smoke.admin = adminRes ? { ...adminRes, consoleErrors: (adminRes.consoleErrors || []).slice(0, 10), pageErrors: (adminRes.pageErrors || []).slice(0, 10), badResponses: (adminRes.badResponses || []).slice(0, 10), mutations: (adminRes.mutations || []).slice(0, 10), nonGetAll: (adminRes.nonGetAll || []).slice(0, 10) } : null;
  smoke.browserBlockedReason = browserBlockedReason;
  const allConsole = [...(publicRes?.consoleErrors || []), ...(adminRes?.consoleErrors || [])];
  const allPageErrors = [...(publicRes?.pageErrors || []), ...(adminRes?.pageErrors || [])];
  const allBad = [...(publicRes?.badResponses || []), ...(adminRes?.badResponses || [])];
  const allMutations = [...(publicRes?.mutations || []), ...(adminRes?.mutations || [])];
  const rawScan = scanTextForRawSecrets(rawScanParts.join("\n"), ctx.knownSecrets || []);
  smoke.rawSecretScan = rawScan;
  smoke.totals = { consoleErrors: allConsole.length, pageErrors: allPageErrors.length, badResponses: allBad.length, mutations: allMutations.length };
  const smokeRel = "artifacts/G10/web-smoke.json";
  const smokeEntry = await ctx.store.writeJson(smokeRel, smoke);
  addEvidenceEntry(result, smokeEntry, "artifact");

  // ---- checks ----
  const publicOk = Boolean(publicRes && !publicRes.error && publicRes.rootStatus === 200 && publicRes.domListOk && publicRes.authFormOk);
  addCheck(ctx, result, {
    id: "G10.1", status: htmlOk && pub.ok && pub.status === 200 && publicOk && !browserBlockedReason ? "PASS" : "FAIL",
    observed: `rootStatus=${root.status}, htmlMarker=${htmlOk}, publicListStatus=${pub.status}, domMatched=${publicRes ? `${publicRes.domMatched ?? 0}/${(publicRes.domTokens || []).length}` : "n/a"}, authForm=${publicRes ? publicRes.authFormOk : "n/a"}, browserBlocked=${browserBlockedReason || "none"}`,
    expected: "Web root 200 HTML (_next assets) + public repository list API 200 + public DOM matches public API",
    method: "read-only HTTP probe + Playwright public DOM compare",
    evidenceRef: smokeRel, failureClass: htmlOk && pub.ok && pub.status === 200 && publicOk ? undefined : "ASSERTION_FAIL", failureDetail: httpDetail,
  });

  let g102;
  if (!adminRes) g102 = { status: "BLOCKED", reason: "admin walk did not run" };
  else if (adminRes.blockedReason) g102 = { status: "BLOCKED", reason: adminRes.blockedReason };
  else if (adminRes.error) g102 = { status: "FAIL", reason: `admin walk error: ${adminRes.error}` };
  else if (!adminRes.loginOk) g102 = { status: "FAIL", reason: `admin login failed (${adminRes.loginError || "no token"})` };
  else if (!adminRes.providers.ok) g102 = { status: "FAIL", reason: `providers DOM/API mismatch status=${adminRes.providers.status} matched=${adminRes.providers.tokensMatched.length}/${adminRes.providers.tokens.length}` };
  else if (!adminRes.models.ok) g102 = { status: "FAIL", reason: `models DOM/API mismatch status=${adminRes.models.status} matched=${adminRes.models.tokensMatched.length}/${adminRes.models.tokens.length}` };
  else if (!adminRes.modelConfigs.ok) g102 = { status: "FAIL", reason: `model-configs DOM/API mismatch settingsStatus=${adminRes.modelConfigs.settingsStatus} modelMatched=${adminRes.modelConfigs.modelTokensMatched}/${adminRes.modelConfigs.modelTokens.length} providerMatched=${adminRes.modelConfigs.providerMatched}` };
  else if (!adminRes.repositories.listOk) g102 = { status: "FAIL", reason: `repositories list DOM/API mismatch status=${adminRes.repositories.status} matched=${adminRes.repositories.tokensMatched.length}/${adminRes.repositories.tokens.length}` };
  else if (adminRes.repositories.detail.attempted && adminRes.repositories.detail.ok !== true) g102 = { status: "FAIL", reason: `repository detail DOM/API mismatch status=${adminRes.repositories.detail.status} mgmt=${adminRes.repositories.detail.managementStatus} matched=${(adminRes.repositories.detail.tokensMatched || []).length}/${(adminRes.repositories.detail.tokens || []).length}` };
  else if (!adminRes.repositories.detail.attempted) g102 = { status: "BLOCKED", reason: adminRes.repositories.detail.blockedReason || "no repository fixture" };
  else g102 = { status: "PASS", reason: `providers=${adminRes.providers.apiCount}(active ${adminRes.providers.activeCount}), models=${adminRes.models.count}, repos=${adminRes.repositories.itemsCount}, detail=${adminRes.repositories.detail.repoId}` };
  addCheck(ctx, result, {
    id: "G10.2", status: g102.status,
    observed: `mode=${smoke.targetMode || "n/a"}, ${g102.reason}`,
    expected: "Admin login then active provider/model/model-config/repository list/detail display matches API",
    method: "Playwright/Chromium Admin walk (isolated API proxy when env creds absent)",
    failureClass: g102.status === "FAIL" ? "ASSERTION_FAIL" : (g102.status === "BLOCKED" ? "PRECONDITION_BLOCKED" : undefined),
    ...(g102.status === "BLOCKED" ? { deferred: g102.reason } : {}),
    evidenceRef: smokeRel,
    ...(g102.status === "FAIL" ? { failureDetail: { admin: { providers: adminRes && adminRes.providers, models: adminRes && adminRes.models, modelConfigs: adminRes && adminRes.modelConfigs, repositories: adminRes && adminRes.repositories, loginError: adminRes && adminRes.loginError } } } : {}),
  });

  const browserErrCount = allConsole.length + allPageErrors.length + allBad.length;
  let g103;
  if (browserBlockedReason) g103 = { status: "BLOCKED", reason: browserBlockedReason };
  else if (browserErrCount > 0) g103 = { status: "FAIL", reason: `consoleErrors=${allConsole.length}, pageErrors=${allPageErrors.length}, badResponses=${allBad.length}; first=${ctx.masker.maskText(JSON.stringify((allConsole[0] || allPageErrors[0] || allBad[0] || {})).slice(0, 300))}` };
  else if (adminRes && (adminRes.blockedReason || adminRes.error) && !adminRes.loginOk) g103 = { status: "BLOCKED", reason: `admin walk not completed: ${adminRes.blockedReason || adminRes.error}` };
  else g103 = { status: "PASS", reason: `consoleErrors=0, pageErrors=0, unexpected4xx5xx=0 across public+admin steps` };
  addCheck(ctx, result, {
    id: "G10.3", status: g103.status,
    observed: g103.reason,
    expected: "console error 0, pageerror 0, unexpected 4xx/5xx 0, CORS error 0",
    method: "Playwright console+pageerror+response capture across public/admin contexts",
    failureClass: g103.status === "FAIL" ? "ASSERTION_FAIL" : (g103.status === "BLOCKED" ? "PRECONDITION_BLOCKED" : undefined),
    ...(g103.status === "BLOCKED" ? { deferred: g103.reason } : {}),
    evidenceRef: smokeRel,
    ...(g103.status === "FAIL" ? { failureDetail: { consoleErrors: allConsole.slice(0, 5), pageErrors: allPageErrors.slice(0, 5), badResponses: allBad.slice(0, 5) } } : {}),
  });

  const redirectOk = publicRes && !publicRes.error ? publicRes.adminRedirectOk : null;
  const g104ok = unauthOk && (redirectOk === null ? true : redirectOk);
  addCheck(ctx, result, {
    id: "G10.4", status: g104ok ? "PASS" : "FAIL",
    observed: `GET /api/admin/repositories without token status=${adminApi.status} (401 expected); unauth /admin finalPath=${redirectOk === null ? "not-probed" : (publicRes.adminFinalPath || "")}`,
    expected: "unauthenticated /api/admin/* 401 and /admin client redirect",
    method: "read-only HTTP probe without credentials + Playwright unauthenticated /admin navigation",
    evidenceRef: smokeRel, failureClass: g104ok ? undefined : "ASSERTION_FAIL",
    failureDetail: { http: { url: `${base}/api/admin/repositories`, method: "GET", status: adminApi.status }, browser: { adminFinalPath: adminRes ? null : (publicRes ? publicRes.adminFinalPath : null) } },
  });

  const loginMutations = allMutations.filter((m) => m.method === "POST" && String(m.path).split("?")[0] === "/api/auth/login");
  const unexpectedMutations = allMutations.filter((m) => !(m.method === "POST" && String(m.path).split("?")[0] === "/api/auth/login"));
  const dbDiff = adminRes && adminRes.db ? adminRes.db.tableDiff : null;
  const usersChanged = adminRes && adminRes.db ? adminRes.db.usersChanged : null;
  const dbOk = isoInst ? (Array.isArray(dbDiff) && dbDiff.length === 0 && (usersChanged === 0 || usersChanged === 1)) : true;
  const g105ok = !adminRes || adminRes.blockedReason || adminRes.error ? null : (adminRes.loginOk && loginMutations.length === 1 && unexpectedMutations.length === 0 && dbOk);
  const g105status = browserBlockedReason || !adminRes || adminRes.blockedReason || (adminRes && adminRes.error && !adminRes.loginOk) ? "BLOCKED" : (g105ok ? "PASS" : "FAIL");
  addCheck(ctx, result, {
    id: "G10.5", status: g105status,
    observed: `loginPosts=${loginMutations.length}, unexpectedApiMutations=${unexpectedMutations.length}, tableDiff=${dbDiff ? dbDiff.length : "n/a"}, usersLastLoginChanged=${usersChanged === null ? "n/a" : usersChanged}, mode=${smoke.targetMode || "n/a"}`,
    expected: "no write actions during UI walk; only login POST allowed (LastLoginAt change <= 1 row)",
    method: "Playwright request method tracking + isolated sqlite row-count diff (when isolated)",
    failureClass: g105status === "FAIL" ? "ASSERTION_FAIL" : (g105status === "BLOCKED" ? "PRECONDITION_BLOCKED" : undefined),
    ...(g105status === "BLOCKED" ? { deferred: browserBlockedReason || (adminRes && (adminRes.blockedReason || adminRes.error)) || "admin walk not completed" } : {}),
    evidenceRef: smokeRel,
    ...(g105status === "FAIL" ? { failureDetail: { mutations: allMutations.slice(0, 10), db: adminRes && adminRes.db ? adminRes.db : null } } : {}),
  });

  const probeScan = scanTextForRawSecrets(root.text || "", ctx.knownSecrets || []);
  const rawTotal = probeScan.total + rawScan.total;
  const byRule = {};
  for (const src of [probeScan.byRule, rawScan.byRule]) for (const [k, v] of Object.entries(src || {})) byRule[k] = (byRule[k] || 0) + v;
  addCheck(ctx, result, {
    id: "G10.6", status: rawTotal === 0 ? "PASS" : "FAIL",
    observed: `rawSecretHitsInWebProbe=${probeScan.total}, rawSecretHitsInBrowserText=${rawScan.total}, screenshots=captured:none(not persisted)`,
    expected: "no raw secret in DOM/console/network/screenshots",
    method: "raw HTTP probe body + browser DOM/console/request text secret scan (values masked in evidence)",
    evidenceRef: smokeRel, failureClass: rawTotal === 0 ? undefined : "SECRET_LEAK",
    failureDetail: { observed: { probe: probeScan.byRule, browser: rawScan.byRule, total: rawTotal } },
  });
};

// ---------------------------------------------------------------------------
// Isolated orchestration helpers (wave-2 w03: G1/G2/G3/G4.4/G6/G8)
// ---------------------------------------------------------------------------
function isoToken(bytes = 24) { return crypto.randomBytes(bytes).toString("base64url"); }
function isoReadJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return null; }
}
function isoFileInfo(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return { path: normalizeSlashes(filePath), bytes: st.size, sha256: sha256FileSync(filePath), mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs };
  } catch { return null; }
}
function isoRegisterSecret(ctx, value) {
  if (typeof value !== "string" || value.length < 4) return;
  if (!ctx.knownSecrets.includes(value)) ctx.knownSecrets.push(value);
  if (!ctx.masker.known.includes(value)) {
    ctx.masker.known.push(value);
    ctx.masker.known.sort((a, b) => b.length - a.length);
  }
}
function isoPs() { return process.platform === "win32" ? "powershell.exe" : "pwsh"; }
function isoSyncCapture(cmd, args, { cwd = REPO_ROOT, timeoutMs = 30000, env = null } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: timeoutMs, windowsHide: true, env: env ? { ...process.env, ...env } : process.env, maxBuffer: 8 * 1024 * 1024 });
  return { exitCode: typeof r.status === "number" ? r.status : -1, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), error: r.error ? String(r.error.message || r.error) : null };
}
function isoGetCommandLine(pid) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return "";
  const r = isoSyncCapture("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId = ${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine`], { timeoutMs: 10000 });
  return r.stdout.trim();
}
function isoDotnetProcsForDll(dllPath) {
  const needle = String(dllPath).toLowerCase();
  const cmd = "@(Get-CimInstance Win32_Process -Filter \"Name='dotnet.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains('" + String(dllPath).replace(/'/g, "''").toLowerCase() + "') } | ForEach-Object { [string]$_.ProcessId + '::' + [string]$_.CommandLine }) -join [Environment]::NewLine";
  const r = isoSyncCapture("powershell.exe", ["-NoProfile", "-Command", cmd], { timeoutMs: 20000 });
  const out = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const idx = line.indexOf("::");
    if (idx <= 0) continue;
    const pid = Number(line.slice(0, idx));
    if (Number.isInteger(pid) && pid > 0) out.push({ pid, commandLine: line.slice(idx + 2) });
  }
  return out;
}
async function isoHttpJson(url, { method = "GET", headers = {}, body = null, timeoutMs = 15000 } = {}) {
  const r = await httpRequest(url, { method, headers, body, timeoutMs });
  let json = null;
  try { json = JSON.parse(r.text); } catch { /* non-json */ }
  return { ...r, json };
}
async function isoWaitFor(fn, { timeoutMs = 120000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last && last.done) return last;
    } catch (err) { last = { done: false, error: String(err && err.message ? err.message : err) }; }
    await sleep(intervalMs);
  }
  return last || { done: false, timedOut: true };
}
function isoSqliteQuery(dbPath, sql) {
  const script = [
    "import sqlite3,sys,json",
    "con=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro', uri=True)",
    "con.row_factory=sqlite3.Row",
    "try:",
    "    cur=con.execute(sys.argv[2])",
    "    rows=[dict(r) for r in cur.fetchall()]",
    "    print(json.dumps(rows,ensure_ascii=False,default=str))",
    "except Exception as e:",
    "    print(json.dumps({'__error__':str(e)}))",
  ].join("\n");
  const r = isoSyncCapture("python", ["-c", script, dbPath, sql], { timeoutMs: 20000 });
  if (r.exitCode !== 0) return { error: `sqlite query exit=${r.exitCode}: ${tailChars(r.stderr || r.error || "", 300)}`, rows: [] };
  try {
    const parsed = JSON.parse(r.stdout.trim() || "[]");
    if (parsed && !Array.isArray(parsed) && parsed.__error__) return { error: String(parsed.__error__), rows: [] };
    return { error: null, rows: Array.isArray(parsed) ? parsed : [] };
  } catch (err) { return { error: `sqlite query parse: ${err.message}`, rows: [] }; }
}
function isoShQuote(value) { return `'${String(value).replace(/'/g, "''")}'`; }
async function isoBuildTestArchive(ctx, workDir, zipPath) {
  const srcDir = path.join(workDir, "src-tree");
  await fsp.mkdir(path.join(srcDir, "src"), { recursive: true });
  await fsp.mkdir(path.join(srcDir, "tests"), { recursive: true });
  await fsp.writeFile(path.join(srcDir, "README.md"), "# Isolated calculator\n\nAcceptance harness isolated generation fixture (w03).\n", "utf8");
  await fsp.writeFile(path.join(srcDir, "src", "calculator.py"), "def add(a, b):\n    return a + b\n\n\ndef subtract(a, b):\n    return a - b\n", "utf8");
  await fsp.writeFile(path.join(srcDir, "tests", "test_calculator.py"), "from src.calculator import add, subtract\n\n\ndef test_add():\n    assert add(2, 3) == 5\n\n\ndef test_subtract():\n    assert subtract(5, 2) == 3\n", "utf8");
  try { await fsp.rm(zipPath, { force: true }); } catch { /* ignore */ }
  const ps = `Compress-Archive -Path ${isoShQuote(path.join(srcDir, "*"))} -DestinationPath ${isoShQuote(zipPath)} -Force`;
  const r = isoSyncCapture(isoPs(), ["-NoProfile", "-Command", ps], { timeoutMs: 30000 });
  if (r.exitCode !== 0 || !fs.existsSync(zipPath)) throw new Error(`failed to build test archive: exit=${r.exitCode} ${tailChars(r.stderr || r.error || "", 300)}`);
  return { zipPath, bytes: fs.statSync(zipPath).size, sha256: sha256FileSync(zipPath) };
}
async function isoCompileCliWrapper(ctx) {
  const dir = path.join(ctx.tempRoot, "cli-wrapper");
  const exe = path.join(dir, "odw-opencode-wrapper.exe");
  if (fs.existsSync(exe)) return exe;
  await fsp.mkdir(dir, { recursive: true });
  const csPath = path.join(dir, "wrapper.cs");
  const source = [
    "using System;",
    "using System.Diagnostics;",
    "using System.IO;",
    "using System.Text;",
    "using System.Threading;",
    "class Program {",
    "  static int Main(string[] args) {",
    "    string logDir = Environment.GetEnvironmentVariable(\"ODW_CLI_WRAPPER_LOG_DIR\");",
    "    string sleepMs = Environment.GetEnvironmentVariable(\"ODW_CLI_WRAPPER_SLEEP_MS\");",
    "    string id = DateTime.UtcNow.Ticks.ToString() + \"-\" + Process.GetCurrentProcess().Id;",
    "    if (!String.IsNullOrEmpty(logDir)) Directory.CreateDirectory(logDir);",
    "    if (!String.IsNullOrEmpty(sleepMs)) {",
    "      int ms = 60000; Int32.TryParse(sleepMs, out ms);",
    "      if (!String.IsNullOrEmpty(logDir)) {",
    "        File.AppendAllText(Path.Combine(logDir, id + \".pids.txt\"), Process.GetCurrentProcess().Id.ToString() + \"\\n\");",
    "        try {",
    "          Process child = new Process();",
    "          ProcessStartInfo csi = new ProcessStartInfo(\"ping.exe\", \"-n 600 127.0.0.1\");",
    "          csi.UseShellExecute = false; csi.CreateNoWindow = true; csi.RedirectStandardOutput = true; csi.RedirectStandardInput = true;",
    "          child.StartInfo = csi; child.Start();",
    "          File.AppendAllText(Path.Combine(logDir, id + \".pids.txt\"), child.Id.ToString() + \"\\n\");",
    "        } catch { }",
    "      }",
    "      Thread.Sleep(ms); return 0;",
    "    }",
    "    string real = Environment.GetEnvironmentVariable(\"ODW_CLI_WRAPPER_REAL\");",
    "    if (String.IsNullOrEmpty(real)) { Console.Error.WriteLine(\"wrapper: ODW_CLI_WRAPPER_REAL missing\"); return 127; }",
    "    ProcessStartInfo psi = new ProcessStartInfo(real);",
    "    for (int i = 0; i < args.Length; i++) psi.ArgumentList.Add(args[i]);",
    "    psi.UseShellExecute = false; psi.CreateNoWindow = true; psi.RedirectStandardInput = true; psi.RedirectStandardOutput = true; psi.RedirectStandardError = true;",
    "    psi.WorkingDirectory = Environment.CurrentDirectory;",
    "    Process p = new Process(); p.StartInfo = psi; p.Start();",
    "    try { p.StandardInput.Close(); } catch { }",
    "    UTF8Encoding utf8 = new UTF8Encoding(false);",
    "    Stream stdout = Console.OpenStandardOutput(); Stream stderr = Console.OpenStandardError();",
    "    StreamWriter outLog = null; StreamWriter errLog = null;",
    "    if (!String.IsNullOrEmpty(logDir)) {",
    "      outLog = new StreamWriter(Path.Combine(logDir, id + \".stdout.jsonl\"), false, utf8); outLog.AutoFlush = true;",
    "      errLog = new StreamWriter(Path.Combine(logDir, id + \".stderr.log\"), false, utf8); errLog.AutoFlush = true;",
    "    }",
    "    Thread tOut = new Thread(delegate() {",
    "      string line; while ((line = p.StandardOutput.ReadLine()) != null) {",
    "        byte[] b = utf8.GetBytes(line + \"\\n\"); stdout.Write(b, 0, b.Length); stdout.Flush();",
    "        if (outLog != null) outLog.WriteLine(line);",
    "      }",
    "    });",
    "    Thread tErr = new Thread(delegate() {",
    "      string line; while ((line = p.StandardError.ReadLine()) != null) {",
    "        byte[] b = utf8.GetBytes(line + \"\\n\"); stderr.Write(b, 0, b.Length); stderr.Flush();",
    "        if (errLog != null) errLog.WriteLine(line);",
    "      }",
    "    });",
    "    tOut.Start(); tErr.Start(); p.WaitForExit(); tOut.Join(); tErr.Join();",
    "    int code = p.ExitCode; p.Dispose();",
    "    if (!String.IsNullOrEmpty(logDir)) { try { File.WriteAllText(Path.Combine(logDir, id + \".exit.txt\"), code.ToString()); } catch { } }",
    "    if (outLog != null) outLog.Dispose();",
    "    if (errLog != null) errLog.Dispose();",
    "    return code;",
    "  }",
    "}",
  ].join("\n");
  await fsp.writeFile(csPath, source + "\n", "utf8");
  const projPath = path.join(dir, "wrapper.csproj");
  const proj = [
    "<Project Sdk=\"Microsoft.NET.Sdk\">",
    "  <PropertyGroup>",
    "    <OutputType>Exe</OutputType>",
    "    <TargetFramework>net10.0</TargetFramework>",
    "    <ImplicitUsings>disable</ImplicitUsings>",
    "    <Nullable>disable</Nullable>",
    "    <AssemblyName>odw-opencode-wrapper</AssemblyName>",
    "    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>",
    "  </PropertyGroup>",
    "  <ItemGroup>",
    "    <Compile Include=\"wrapper.cs\" />",
    "  </ItemGroup>",
    "</Project>",
  ].join("\n");
  await fsp.writeFile(projPath, proj + "\n", "utf8");
  const dotnet = process.platform === "win32" ? "dotnet.exe" : "dotnet";
  const r = isoSyncCapture(dotnet, ["build", projPath, "-c", "Release", "-o", dir, "-nologo", "-v:q"], { timeoutMs: 120000 });
  if (r.exitCode !== 0 || !fs.existsSync(exe)) throw new Error(`CLI wrapper compile failed exit=${r.exitCode}: ${tailChars(r.stdout + r.stderr, 500)}`);
  return exe;
}
function isoRealOpencodePath() {
  if (process.env.AGENT_CLI_OPENCODE_PATH && fs.existsSync(process.env.AGENT_CLI_OPENCODE_PATH)) return process.env.AGENT_CLI_OPENCODE_PATH;
  const r = isoSyncCapture(isoPs(), ["-NoProfile", "-Command", "(Get-Command opencode -ErrorAction SilentlyContinue).Source"], { timeoutMs: 10000 });
  const fromPath = r.stdout.trim();
  if (fromPath && fs.existsSync(fromPath)) return fromPath;
  const fallback = path.join(os.homedir(), ".opencode", "bin", process.platform === "win32" ? "opencode.exe" : "opencode");
  return fs.existsSync(fallback) ? fallback : null;
}

// ---------------------------------------------------------------------------
// Full run orchestration
// ---------------------------------------------------------------------------
const FULL_CONDITION_ORDER = ["C1", "C2", "G9", "G1", "G8", "G2", "G3", "G4", "G5", "G7", "G10", "G6", "C3"];

function getGitHeadSafe() {
  try {
    const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 10000, windowsHide: true });
    return (r.stdout || "").trim() || "unknown";
  } catch { return "unknown"; }
}

function makeSecretMasking(ctx, scan) {
  return {
    applied: true,
    rules: [...ALL_MASK_RULES],
    maskedOccurrences: ctx.masker.maskedOccurrences,
    rawSecretHits: scan.rawSecretHits,
    jwtLikeFilesInEvidence: scan.jwtLikeFilesInEvidence,
    knownSecretFilesCopied: scan.knownSecretFilesCopied,
    filesScanned: scan.filesScanned,
    byRule: scan.byRule,
  };
}

async function runPreflight(ctx) {
  const { opts } = ctx;
  ctx.gitHead = getGitHeadSafe();
  let porcelain = "";
  try { porcelain = spawnSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 15000, windowsHide: true }).stdout || ""; } catch { /* ignore */ }
  ctx.gitStatusPorcelain = porcelain.split(/\r?\n/).filter(Boolean);
  ctx.scriptHashes = {};
  for (const rel of [SCRIPT_REL, "scripts/verify-opendeepwiki-agent.ps1", "scripts/install-opendeepwiki-agent.ps1", ".opencode/plugins/opendeepwiki-agent-autostart.js"]) {
    const abs = path.join(REPO_ROOT, rel);
    ctx.scriptHashes[rel] = fs.existsSync(abs) ? sha256FileSync(abs) : "missing";
  }
  const tryVersion = async (cmd, args, label) => {
    try {
      const r = await runCommand(ctx, { condition: "preflight", check: `version-${label}`, command: [cmd, ...args], cwd: REPO_ROOT, timeoutMs: 20000 });
      if (r.exitCode === 0) {
        const lines = (r.stdout || r.stderr || "").trim().split(/\r?\n/).filter(Boolean);
        return lines.length ? lines[lines.length - 1].slice(0, 120) : null;
      }
    } catch { /* optional */ }
    return null;
  };
  ctx.versions = {
    node: process.version,
    python: await tryVersion("python", ["--version"], "python"),
    dotnet: await tryVersion(process.platform === "win32" ? "dotnet.exe" : "dotnet", ["--version"], "dotnet"),
    opencode: await tryVersion("opencode", ["--version"], "opencode"),
  };
  ctx.autostartOff = /^(off|0|false)$/i.test(String(process.env.OPENDEEPWIKI_AGENT_AUTOSTART || "").trim());
  ctx.ambientConcurrencyEnv = Object.keys(process.env).filter((k) => /PARALLELCOUNT|WIKI_MAX_CONCURRENT_GENERATIONS|WIKI_PARALLEL_COUNT/i.test(k)).sort();
  ctx.docs = [DEFAULT_DESIGN_DOC, SCRIPT_REL];
  if (opts.designDoc && opts.designDoc !== DEFAULT_DESIGN_DOC) {
    const rel = normalizeSlashes(path.relative(REPO_ROOT, path.resolve(REPO_ROOT, opts.designDoc)));
    if (rel && !rel.startsWith("..") && !ctx.docs.includes(rel)) ctx.docs.push(rel);
  }
  ctx.snapshotBefore = await captureSnapshot(ctx);
  await ctx.store.writeJson("inputs/live-snapshot-before.json", ctx.snapshotBefore);
  await ctx.store.writeJson("inputs/env-flags.json", { autostartOff: ctx.autostartOff, ambientConcurrencyEnvKeys: ctx.ambientConcurrencyEnv });
  const deployReport = path.join(REPO_ROOT, ".opencode", "state", "deploy", "last-report.json");
  if (fs.existsSync(deployReport)) await ctx.store.copyTextMasked("inputs/deploy-last-report.before.json", deployReport);
}

async function executeCondition(ctx, id) {
  const meta = CONDITION_META.get(id);
  const result = makeConditionResult(meta);
  const t0 = Date.now();
  result.startedAt = nowIso();
  if (ctx.opts.only && !ctx.opts.only.has(id)) {
    addCheck(ctx, result, {
      id: `${id}.not-selected`, status: "SKIP",
      observed: "--only debug run: condition not selected",
      expected: "full mode runs all 14 conditions",
      method: "debug --only skip", deferred: "--only partial execution (never PASS)",
    });
    result.finishedAt = nowIso();
    result.durationMs = Date.now() - t0;
    await finalizeCondition(ctx, result);
    return result;
  }
  try {
    await runners[id](ctx, result, meta);
  } catch (err) {
    const msg = ctx.masker.maskText(String(err && err.stack ? err.stack : err));
    addCheck(ctx, result, {
      id: `${id}.exception`, status: "FAIL",
      observed: `runner exception: ${msg}`,
      expected: "condition runner completes without throwing",
      method: "runner try/catch", failureClass: "ENVIRONMENT_ERROR",
      failureDetail: { stdoutTail: null, stderrTail: msg },
    });
  }
  if (ctx.autostartOff && (id === "G1" || id === "G7")) {
    addCheck(ctx, result, {
      id: `${id}.ambient-autostart-off`, status: "BLOCKED",
      observed: "ambient OPENDEEPWIKI_AGENT_AUTOSTART=off observed (harness did not set or propagate it)",
      expected: "autostart enabled by user environment for G1/G7 validation",
      method: "preflight environment observation", failureClass: "PRECONDITION_BLOCKED",
      deferred: "OPENDEEPWIKI_AGENT_AUTOSTART=off in ambient env",
    });
  }
  result.finishedAt = nowIso();
  result.durationMs = Date.now() - t0;
  await finalizeCondition(ctx, result);
  return result;
}

async function buildEvidenceDoc(ctx) {
  const conditions = CONDITIONS.map((meta) => ctx.results.get(meta.id)).filter(Boolean);
  const counts = { total: conditions.length, pass: 0, fail: 0, blocked: 0, deferred: 0 };
  for (const c of conditions) {
    if (c.status === "PASS") counts.pass++;
    else if (c.status === "FAIL") counts.fail++;
    else if (c.status === "BLOCKED") counts.blocked++;
    else if (c.status === "SKIP") counts.deferred++;
  }
  const cleanup = ctx.cleanup;
  const secretMasking = ctx.secretMasking;
  const exitCode = computeExitCode({ conditions, cleanup, secretMasking, integrityErrors: [] });
  const artifacts = await ctx.store.walkArtifacts();
  const snapshot = ctx.snapshotBefore || {};
  const doc = {
    schemaVersion: SCHEMA_VERSION,
    runId: ctx.runId,
    generatedAt: nowIso(),
    mode: ctx.opts.mode || "full",
    host: {
      os: process.platform,
      node: process.version,
      python: ctx.versions.python ?? null,
      dotnet: ctx.versions.dotnet ?? null,
      opencode: ctx.versions.opencode ?? null,
    },
    repo: {
      root: normalizeSlashes(REPO_ROOT),
      gitHead: ctx.gitHead || "unknown",
      gitStatusPorcelain: ctx.gitStatusPorcelain || [],
      scriptHashes: ctx.scriptHashes && Object.keys(ctx.scriptHashes).length ? ctx.scriptHashes : { [SCRIPT_REL]: "missing" },
    },
    targets: {
      live: {
        installDir: normalizeSlashes(ctx.opts.liveInstallDir),
        port: ctx.opts.livePort,
        baseUrl: `http://127.0.0.1:${ctx.opts.livePort}`,
        ...(snapshot.serverPidFile ? { pid: snapshot.serverPidFile } : {}),
        ...(snapshot.installJsonSha256 ? { installJsonSha256: snapshot.installJsonSha256 } : {}),
      },
      isolated: ctx.tempRoot ? [{ id: "temp-root", root: normalizeSlashes(ctx.tempRoot), spawnedByHarness: true }] : [],
      webBaseUrl: String(ctx.opts.webBaseUrl || ""),
    },
    featureMatrix: buildFeatureMatrixDoc(),
    summary: { verdict: verdictForExit(exitCode), exitCode, conditions: counts },
    conditions,
    commands: ctx.commands,
    cleanup,
    secretMasking,
    artifacts,
    docs: ctx.docs && ctx.docs.length >= 2 ? ctx.docs : [DEFAULT_DESIGN_DOC, SCRIPT_REL],
  };
  return { doc, exitCode };
}

function renderSummaryMd(doc, exitCode) {
  const lines = [
    "# OpenDeepWiki Full Acceptance summary",
    "",
    `- runId: ${doc.runId}`,
    `- generatedAt: ${doc.generatedAt}`,
    `- verdict: ${verdictForExit(exitCode)}`,
    `- exitCode: ${exitCode}`,
    `- cleanupOk: ${doc.cleanup.cleanupOk}`,
    `- rawSecretHits: ${doc.secretMasking.rawSecretHits}`,
    "",
    "## Conditions",
  ];
  for (const c of doc.conditions) {
    const counts = {};
    for (const ch of c.checks) counts[ch.status] = (counts[ch.status] || 0) + 1;
    const ct = Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(", ");
    lines.push(`- ${c.id} ${c.status} — ${c.title} (${ct})`);
  }
  const failures = [];
  for (const c of doc.conditions) {
    for (const ch of c.checks) {
      if (ch.status === "FAIL" || ch.status === "BLOCKED") failures.push({ c: c.id, id: ch.id, status: ch.status, cls: ch.failureClass, observed: ch.observed, log: ch.failureLog || ch.evidenceRef });
    }
  }
  if (failures.length) {
    lines.push("", "## Failures / Blocked");
    for (const f of failures) lines.push(`- ${f.c}:${f.id} [${f.status}/${f.cls}] ${f.observed} (log: ${f.log})`);
  }
  lines.push("", "## Evidence", "- evidence.json", "- commands.jsonl", "- logs/<condition>/...", "- artifacts/<condition>/...");
  return lines.join("\n") + "\n";
}

async function executeConditionC4(ctx) {
  const meta = CONDITION_META.get("C4");
  const result = makeConditionResult(meta);
  const t0 = Date.now();
  result.startedAt = nowIso();
  try {
    const files = walkFilesSync(ctx.evidenceDir).filter((rel) => rel !== "evidence.json");
    const zeroByte = [];
    const secretNames = [];
    for (const rel of files) {
      const abs = path.join(ctx.evidenceDir, rel.split("/").join(path.sep));
      let st;
      try { st = fs.statSync(abs); } catch { zeroByte.push(rel); continue; }
      if (st.size === 0) zeroByte.push(rel);
      if (isSecretBasename(path.basename(rel))) secretNames.push(rel);
    }
    const checksAll = [...ctx.results.values()].flatMap((r) => r.checks || []);
    const missingRefs = checksAll.filter((c) => !c.evidenceRef).map((c) => c.id);
    const cmdFile = path.join(ctx.evidenceDir, "commands.jsonl");
    const cmdLines = fs.existsSync(cmdFile) ? fs.readFileSync(cmdFile, "utf8").split(/\r?\n/).filter(Boolean).length : -1;
    const c41ok = files.length > 0 && zeroByte.length === 0 && ctx.results.size === 13 && cmdLines === ctx.commands.length && buildFeatureMatrixDoc().length === 12;
    addCheck(ctx, result, {
      id: "C4.1", status: c41ok ? "PASS" : "FAIL",
      observed: `files=${files.length}, zeroByte=${zeroByte.length}, conditionResults=${ctx.results.size}, commands=${ctx.commands.length}, commandsJsonlLines=${cmdLines}, featureMatrix=${buildFeatureMatrixDoc().length}`,
      expected: "evidence bundle non-empty, no 0-byte files, 14 conditions assembled, commands.jsonl in sync, 12 feature categories",
      method: "evidence bundle pre-validation inspection + final schema validator (C4.6)",
      failureClass: "ASSERTION_FAIL", failureDetail: { files: zeroByte.slice(0, 20) },
    });
    const badTimeCmds = ctx.commands.filter((c) => !Number.isInteger(c.exitCode) || !isIsoTimestamp(c.startedAt) || !isIsoTimestamp(c.finishedAt));
    const c42ok = missingRefs.length === 0 && checksAll.length > 0 && badTimeCmds.length === 0 && cmdLines === ctx.commands.length;
    addCheck(ctx, result, {
      id: "C4.2", status: c42ok ? "PASS" : "FAIL",
      observed: `checks=${checksAll.length}, missingEvidenceRefs=${missingRefs.length}, badCommands=${badTimeCmds.length}, commands=${ctx.commands.length}, commandsJsonlLines=${cmdLines}`,
      expected: "all commands have cwd/exitCode/startedAt/finishedAt; all checks have evidenceRef",
      method: "commands[]/checks[] field inspection",
      failureClass: "ASSERTION_FAIL", failureDetail: { files: missingRefs.slice(0, 20) },
    });
    addCheck(ctx, result, {
      id: "C4.3", status: zeroByte.length === 0 && secretNames.length === 0 && files.length > 0 ? "PASS" : "FAIL",
      observed: `files=${files.length}, zeroByte=${zeroByte.length}, secretLikeNames=${secretNames.length}`,
      expected: "all artifacts/logs registered with bytes+SHA256, no 0-byte files, no secret files copied",
      method: "evidence dir walk + registration (final artifacts list) + secret basename check",
      failureClass: "ASSERTION_FAIL", failureDetail: { files: [...zeroByte, ...secretNames].slice(0, 20) },
    });
    const cl = ctx.cleanup || {};
    const sm = ctx.secretMasking || {};
    const c44ok = cl.cleanupOk === true && sm.rawSecretHits === 0 && sm.jwtLikeFilesInEvidence === 0 && sm.knownSecretFilesCopied === 0;
    addCheck(ctx, result, {
      id: "C4.4", status: c44ok ? "PASS" : "FAIL",
      observed: `cleanupOk=${cl.cleanupOk}, rawSecretHits=${sm.rawSecretHits}, jwtLikeFiles=${sm.jwtLikeFilesInEvidence}, secretFilesCopied=${sm.knownSecretFilesCopied}`,
      expected: "cleanupOk=true, rawSecretHits=0, no jwt-like/secret files copied",
      method: "cleanup report + secret scan report",
      failureClass: cl.cleanupOk !== true ? "CLEANUP_ERROR" : "SECRET_LEAK", failureDetail: { cleanup: cl, observed: sm },
    });
    const designOk = fs.existsSync(path.join(REPO_ROOT, DEFAULT_DESIGN_DOC)) && fs.statSync(path.join(REPO_ROOT, DEFAULT_DESIGN_DOC)).size > 0;
    const usageOk = fs.existsSync(SCRIPT_PATH) && fs.statSync(SCRIPT_PATH).size > 0;
    addCheck(ctx, result, {
      id: "C4.5", status: designOk && usageOk ? "PASS" : "FAIL",
      observed: `designDoc=${designOk}, harnessUsageDoc=${usageOk}`,
      expected: "design doc + harness usage (header Usage block) exist and are non-empty",
      method: "file existence + size check",
      failureClass: "ASSERTION_FAIL", failureDetail: { files: [DEFAULT_DESIGN_DOC, SCRIPT_REL] },
    });
  } catch (err) {
    const msg = ctx.masker.maskText(String(err && err.stack ? err.stack : err));
    addCheck(ctx, result, { id: "C4.exception", status: "FAIL", observed: `C4 exception: ${msg}`, expected: "C4 runner completes", method: "try/catch", failureClass: "ENVIRONMENT_ERROR" });
  }
  result.finishedAt = nowIso();
  result.durationMs = Date.now() - t0;
  await finalizeCondition(ctx, result);
  ctx.results.set("C4", result);
  const draft = await buildEvidenceDoc(ctx);
  await ctx.store.writeJson("evidence.json", draft.doc);
  const valRes = await runCommand(ctx, {
    condition: "C4", check: "C4.6-validate",
    command: [process.execPath, SCRIPT_PATH, "--mode", "validate", "--evidence", ctx.evidenceDir],
    cwd: REPO_ROOT, timeoutMs: 120000,
  });
  addEvidenceEntry(result, valRes.stdoutEntry, "log");
  addEvidenceEntry(result, valRes.stderrEntry, "log");
  const valOk = valRes.exitCode === 0;
  const valArtifact = await ctx.store.writeJson("artifacts/C4/validate-run.json", { exitCode: valRes.exitCode, ok: valOk, stdoutTail: tailChars(valRes.stdout), stderrTail: tailChars(valRes.stderr) });
  addEvidenceEntry(result, valArtifact, "artifact");
  addCheck(ctx, result, {
    id: "C4.6", status: valOk ? "PASS" : "FAIL",
    observed: `validateExit=${valRes.exitCode}`,
    expected: "--mode validate --evidence <dir> exits 0 on generated evidence",
    method: "child node --mode validate --evidence <evidenceDir>",
    command: valRes.commandDisplay, exitCode: valRes.exitCode, evidenceRef: valRes.stdoutPath,
    failureClass: valRes.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
    failureDetail: { stdoutTail: tailChars(valRes.stdout), stderrTail: tailChars(valRes.stderr), timedOut: valRes.timedOut },
  });
  result.finishedAt = nowIso();
  result.durationMs = Date.now() - t0;
  await finalizeCondition(ctx, result);
  return result;
}

async function dryRunFull(opts, runId, evidenceDir) {
  console.log("DRY-RUN: no commands, no HTTP, no evidence files written");
  console.log(`runId=${runId}`);
  console.log(`evidenceDir=${normalizeSlashes(evidenceDir)}`);
  console.log(`productRepo=${normalizeSlashes(resolveProductRepo(opts.productRepo))}`);
  console.log(`liveInstallDir=${normalizeSlashes(opts.liveInstallDir)} livePort=${opts.livePort} webBaseUrl=${opts.webBaseUrl}`);
  console.log(`tempRootWouldBe=${normalizeSlashes(path.join(os.tmpdir(), `acc-odw-${safeName(runId)}-<rand>`))}`);
  console.log(`conditionOrder=${FULL_CONDITION_ORDER.join(",")},C4`);
  console.log(renderMatrixTable());
  const ambientOff = /^(off|0|false)$/i.test(String(process.env.OPENDEEPWIKI_AGENT_AUTOSTART || "").trim());
  if (ambientOff) console.log("WARN: OPENDEEPWIKI_AGENT_AUTOSTART=off observed in ambient env; G1/G7 would be BLOCKED (harness does not set it)");
  console.log("DRY-RUN OK exit=0");
  return EXIT.PASS;
}

async function runFull(opts) {
  const runId = opts.runId || defaultRunId();
  const evidenceDir = path.resolve(opts.evidenceDir || path.join(REPO_ROOT, DEFAULT_EVIDENCE_ROOT, runId));
  if (opts.dryRun) return dryRunFull(opts, runId, evidenceDir);
  const knownSecrets = collectKnownSecrets({ includeSecretFiles: true, liveInstallDir: opts.liveInstallDir });
  const masker = new SecretMasker(knownSecrets);
  const store = new EvidenceStore(evidenceDir, masker);
  await store.init();
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), `acc-odw-${safeName(runId)}-`));
  await fsp.writeFile(path.join(tempRoot, "harness-run.json"), JSON.stringify({ runId, pid: process.pid, startedAt: nowIso() }), "utf8");
  const ctx = {
    opts, runId, evidenceDir, knownSecrets, masker, store, tempRoot,
    results: new Map(), commands: [], commandSeq: 0, failureDetails: new Map(),
    usedPorts: [], versions: {}, docs: [DEFAULT_DESIGN_DOC, SCRIPT_REL],
    featureMatrix: buildFeatureMatrixDoc(), productRepo: resolveProductRepo(opts.productRepo),
    gitHead: "", gitStatusPorcelain: [], scriptHashes: {}, autostartOff: false,
  };
  ctx.tracker = new ProcessTracker(ctx);
  ctx.prunedTempResidue = await pruneStaleTempResidue(ctx);
  try {
    await runPreflight(ctx);
    for (const id of FULL_CONDITION_ORDER) {
      const r = await executeCondition(ctx, id);
      ctx.results.set(id, r);
    }
    ctx.cleanup = await performCleanup(ctx);
    ctx.secretMasking = makeSecretMasking(ctx, scanEvidenceDirSecrets(evidenceDir, knownSecrets));
    const c4 = await executeConditionC4(ctx);
    ctx.results.set("C4", c4);
    const finalScan = scanEvidenceDirSecrets(evidenceDir, knownSecrets);
    ctx.secretMasking = makeSecretMasking(ctx, finalScan);
    if (finalScan.rawSecretHits > 0 || finalScan.jwtLikeFilesInEvidence > 0 || finalScan.knownSecretFilesCopied > 0) {
      try { await fsp.rm(path.join(evidenceDir, "evidence.json"), { force: true }); } catch { /* ignore */ }
      console.error(`INTEGRITY: raw secret material detected in evidence; evidence.json not written (${JSON.stringify(finalScan.byRule)})`);
      return EXIT.INTEGRITY;
    }
    const built = await buildEvidenceDoc(ctx);
    await store.writeText("summary.md", renderSummaryMd(built.doc, built.exitCode));
    const finalBuilt = await buildEvidenceDoc(ctx);
    await store.writeJson("evidence.json", finalBuilt.doc);
    const validation = validateEvidence(finalBuilt.doc, { evidenceDir, repoRoot: REPO_ROOT, knownSecrets });
    if (!validation.ok) {
      for (const e of validation.errors.slice(0, 30)) console.error(`VALIDATION [${e.kind}] ${e.path}: ${masker.maskText(String(e.message)).slice(0, 300)}`);
      return EXIT.INTEGRITY;
    }
    let exitCode = finalBuilt.exitCode;
    if (opts.only && exitCode === EXIT.PASS) exitCode = EXIT.BLOCKED;
    const counts = finalBuilt.doc.summary.conditions;
    console.log(`RESULT ${verdictForExit(exitCode)} exit=${exitCode} pass=${counts.pass} fail=${counts.fail} blocked=${counts.blocked} deferred=${counts.deferred} cleanupOk=${finalBuilt.doc.cleanup.cleanupOk} rawSecretHits=${finalBuilt.doc.secretMasking.rawSecretHits}`);
    console.log(`EVIDENCE ${normalizeSlashes(evidenceDir)}`);
    return exitCode;
  } catch (err) {
    console.error(`HARNESS ERROR: ${masker.maskText(String(err && err.stack ? err.stack : err))}`);
    try { await performCleanup(ctx); } catch { /* ignore */ }
    return EXIT.INTEGRITY;
  }
}

async function runValidate(opts) {
  if (!opts.evidence) {
    console.error("USAGE ERROR: --mode validate requires --evidence <dir|evidence.json>");
    return EXIT.USAGE;
  }
  const target = path.resolve(opts.evidence);
  let file = target;
  let dir = null;
  try {
    const st = fs.statSync(target);
    if (st.isDirectory()) { dir = target; file = path.join(target, "evidence.json"); }
    else dir = path.dirname(target);
  } catch {
    console.error(`USAGE ERROR: evidence path not found: ${opts.evidence}`);
    return EXIT.USAGE;
  }
  if (!fs.existsSync(file)) {
    console.error(`USAGE ERROR: evidence.json not found in ${opts.evidence}`);
    return EXIT.USAGE;
  }
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (err) { console.error(`USAGE ERROR: invalid evidence JSON: ${err.message}`); return EXIT.USAGE; }
  const knownSecrets = collectKnownSecrets({ includeSecretFiles: true, liveInstallDir: opts.liveInstallDir });
  const res = validateEvidence(doc, { evidenceDir: dir, repoRoot: REPO_ROOT, knownSecrets });
  if (res.ok) {
    console.log(`VALIDATE PASS evidence=${normalizeSlashes(file)} conditions=${Array.isArray(doc.conditions) ? doc.conditions.length : 0}`);
    return EXIT.PASS;
  }
  console.log(`VALIDATE FAIL evidence=${normalizeSlashes(file)} errors=${res.errors.length} integrityErrors=${res.integrityErrors.length}`);
  for (const e of res.errors.slice(0, 50)) console.log(` - [${e.kind}] ${e.path}: ${String(e.message).slice(0, 300)}`);
  return res.integrityErrors.length > 0 ? EXIT.INTEGRITY : EXIT.USAGE;
}

// ---------------------------------------------------------------------------
// Self-test (isolated temp, no live install/DB/HTTP)
// ---------------------------------------------------------------------------
function buildSyntheticDoc({ runId, conditions, commands, cleanup, secretMasking, artifacts, docs }) {
  const counts = { total: conditions.length, pass: 0, fail: 0, blocked: 0, deferred: 0 };
  for (const c of conditions) {
    if (c.status === "PASS") counts.pass++;
    else if (c.status === "FAIL") counts.fail++;
    else if (c.status === "BLOCKED") counts.blocked++;
    else if (c.status === "SKIP") counts.deferred++;
  }
  const computed = computeExitCode({ conditions, cleanup, secretMasking, integrityErrors: [] });
  return {
    schemaVersion: SCHEMA_VERSION, runId, generatedAt: nowIso(), mode: "self-test",
    host: { os: process.platform, node: process.version, python: null, dotnet: null, opencode: null },
    repo: {
      root: normalizeSlashes(REPO_ROOT),
      gitHead: getGitHeadSafe(),
      gitStatusPorcelain: [],
      scriptHashes: { [SCRIPT_REL]: sha256FileIfExists(SCRIPT_PATH) || "missing" },
    },
    targets: {
      live: { installDir: "synthetic-self-test", port: LIVE_PORT_DEFAULT, baseUrl: `http://127.0.0.1:${LIVE_PORT_DEFAULT}` },
      isolated: [],
      webBaseUrl: "http://127.0.0.1:3000",
    },
    featureMatrix: buildFeatureMatrixDoc(),
    summary: { verdict: verdictForExit(computed), exitCode: computed, conditions: counts },
    conditions, commands, cleanup, secretMasking, artifacts, docs,
  };
}

async function makeSyntheticEvidence(rootDir, { failId = null } = {}) {
  const masker = new SecretMasker([]);
  const store = new EvidenceStore(rootDir, masker);
  await store.init();
  const probeRel = "artifacts/selftest/probe.json";
  await store.writeJson(probeRel, { synthetic: true, purpose: "self-test", failId });
  await store.writeText("logs/selftest/sample.stdout.log", "selftest stdout\n");
  await store.writeText("logs/selftest/sample.stderr.log", "selftest stderr\n");
  const ts = nowIso();
  const commands = [{
    seq: 1, condition: "C2", check: "selftest", command: ["node", "--version"], cwd: normalizeSlashes(REPO_ROOT),
    startedAt: ts, finishedAt: ts, exitCode: 0, timedOut: false, durationMs: 1,
    stdoutPath: "logs/selftest/sample.stdout.log", stderrPath: "logs/selftest/sample.stderr.log",
  }];
  await store.writeText("commands.jsonl", commands.map((c) => JSON.stringify(c)).join("\n") + "\n", { alreadyMasked: true });
  const ctxLike = { store, failureDetails: new Map(), tempRoot: null, evidenceDir: rootDir, cleanup: null };
  const conditions = [];
  for (const meta of CONDITIONS) {
    const result = makeConditionResult(meta);
    result.startedAt = ts; result.finishedAt = ts; result.durationMs = 1;
    if (meta.id === failId) {
      addCheck(ctxLike, result, {
        id: `${meta.id}.1`, status: "FAIL", observed: "injected failure for self-test", expected: "no injected failure",
        method: "self-test fault injection", command: "node --version", exitCode: 0,
        failureClass: "ASSERTION_FAIL",
        failureDetail: { stdoutTail: "injected failure", stderrTail: "", timedOut: false, durationMs: 1 },
      });
    } else {
      addCheck(ctxLike, result, {
        id: `${meta.id}.1`, status: "PASS", observed: "synthetic pass", expected: "synthetic pass",
        method: "self-test synthetic evidence", evidenceRef: probeRel,
      });
    }
    await finalizeCondition(ctxLike, result);
    conditions.push(result);
  }
  const cleanup = {
    cleanupOk: true, tempRootRemoved: true, spawnedPids: [],
    liveUnchanged: {
      pidBefore: null, pidAfter: null, port5265Before: null, port5265After: null,
      installJsonSha256Before: null, installJsonSha256After: null,
    },
    forbiddenPortsUsed: [], tempResidueBefore: 0, tempResidueAfter: 0, harnessTempResidueAfter: 0,
  };
  const scan = scanEvidenceDirSecrets(rootDir, []);
  const secretMasking = {
    applied: true, rules: [...ALL_MASK_RULES], maskedOccurrences: masker.maskedOccurrences,
    rawSecretHits: scan.rawSecretHits, jwtLikeFilesInEvidence: scan.jwtLikeFilesInEvidence,
    knownSecretFilesCopied: scan.knownSecretFilesCopied,
  };
  const artifacts = await store.walkArtifacts();
  const docs = [DEFAULT_DESIGN_DOC, SCRIPT_REL];
  const doc = buildSyntheticDoc({ runId: `selftest-${failId || "normal"}`, conditions, commands, cleanup, secretMasking, artifacts, docs });
  await store.writeJson("evidence.json", doc);
  return { doc, dir: rootDir, store };
}

async function runSelfTest(opts) {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "acc-odw-selftest-"));
  const failures = [];
  const ok = (name, cond, detail = "") => {
    if (!cond) failures.push(`${name}${detail ? `: ${detail}` : ""}`);
    return Boolean(cond);
  };
  try {
    ok("forbidden-arg", Boolean(forbiddenArgReason("--pure")) && Boolean(forbiddenArgReason("--snapshot=false")));
    let usageRejected = false;
    try { parseArgs(["--mode", "full", "--pure"]); } catch (e) { usageRejected = e.exitCode === EXIT.USAGE; }
    ok("parse-usage-exit3", usageRejected);
    let envRejected = false;
    try { assertSafeSpawnEnv({ OPENDEEPWIKI_AGENT_AUTOSTART: "off" }); } catch { envRejected = true; }
    ok("env-autostart-off-rejected", envRejected);
    let concRejected = false;
    try { assertSafeSpawnEnv({ WIKI_MAX_CONCURRENT_GENERATIONS: "1" }); } catch { concRejected = true; }
    ok("env-concurrency-rejected", concRejected);
    const allIds = ["C1", "C2", "C3", "C4", "G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10"];
    ok("matrix-14-ids", CONDITIONS.length === 14 && allIds.every((id) => CONDITION_META.has(id)));
    const matrixText = renderMatrixTable();
    ok("list-contains-all", allIds.every((id) => new RegExp(`(^|\\s)${id}(\\s|$)`, "m").test(matrixText)));
    ok("feature-matrix-12", FEATURE_MATRIX.length === 12 && FEATURE_MATRIX.every((f) => Array.isArray(f.owners) && f.owners.length > 0 && CONDITION_META.has(f.owners[0])));
    ok("runtime-check-scope", RUNTIME_CHECKS.length === 7 && RUNTIME_CHECK_UNVERIFIED_SCOPE.length >= 6);
    const koSummary = parseDotnetTestSummary("통과!  - 실패:     0, 통과:   960, 건너뜀:     0, 전체:   960, 기간: 1 m 10 s - OpenDeepWiki.Tests.dll (net10.0)");
    ok("dotnet-summary-ko", Boolean(koSummary) && koSummary.failed === 0 && koSummary.passed === 960 && koSummary.skipped === 0 && koSummary.total === 960, `summary=${JSON.stringify(koSummary)}`);
    const enSummary = parseDotnetTestSummary("Failed: 1, Passed: 2, Skipped: 0, Total: 3");
    ok("dotnet-summary-en", Boolean(enSummary) && enSummary.failed === 1 && enSummary.passed === 2 && enSummary.total === 3, `summary=${JSON.stringify(enSummary)}`);
    const trxProbe = parseTrxCounters('<Counters total="722" executed="722" passed="722" failed="0" error="0" timeout="0" />');
    ok("trx-counters", Boolean(trxProbe) && trxProbe.total === 722 && trxProbe.failed === 0, `trx=${JSON.stringify(trxProbe)}`);
    const harnessSrc = fs.readFileSync(SCRIPT_PATH, "utf8");
    const c4Pos = harnessSrc.indexOf("async function executeConditionC4");
    const c4Set = harnessSrc.indexOf('ctx.results.set("C4", result)', c4Pos);
    const c4Draft = harnessSrc.indexOf("const draft = await buildEvidenceDoc(ctx)", c4Pos);
    const c4Validate = harnessSrc.indexOf("check: \"C4.6-validate\"", c4Pos);
    ok("c4-order", c4Pos >= 0 && c4Set > c4Pos && c4Draft > c4Set && c4Validate > c4Draft);
    const fakeSecret = "selftest-known-secret-9f3a";
    const fakeJwt = `eyJ${"a".repeat(10)}.eyJ${"b".repeat(10)}.${"c".repeat(10)}`;
    const masker = new SecretMasker([fakeSecret]);
    const rawText = `secret=${fakeSecret} Authorization: Bearer AbCdEf0123456789 jwt=${fakeJwt} url=https://u:p@example.test/x?token=abc123&api_key=zzz`;
    const beforeScan = scanTextForRawSecrets(rawText, [fakeSecret]);
    const masked = masker.maskText(rawText);
    const afterScan = scanTextForRawSecrets(masked, [fakeSecret]);
    ok("mask-detects-raw", beforeScan.total > 0, `hits=${beforeScan.total}`);
    ok("mask-leaves-none", afterScan.total === 0, `hits=${afterScan.total} rules=${JSON.stringify(afterScan.byRule)}`);
    ok("mask-counted", masker.maskedOccurrences > 0);
    const leakDir = path.join(tempDir, "leak");
    await fsp.mkdir(leakDir, { recursive: true });
    await fsp.writeFile(path.join(leakDir, "leak.log"), `raw ${fakeSecret}\n`, "utf8");
    const leakScan = scanEvidenceDirSecrets(leakDir, [fakeSecret]);
    ok("leak-scan-detects", leakScan.rawSecretHits > 0, `hits=${leakScan.rawSecretHits}`);
    const norm = await makeSyntheticEvidence(path.join(tempDir, "evidence-normal"), {});
    const normVal = validateEvidence(norm.doc, { evidenceDir: norm.dir, repoRoot: REPO_ROOT, knownSecrets: [] });
    const normExit = computeExitCode({ conditions: norm.doc.conditions, cleanup: norm.doc.cleanup, secretMasking: norm.doc.secretMasking, integrityErrors: [] });
    ok("normal-validator", normVal.ok, normVal.errors.slice(0, 4).map((e) => `${e.path}: ${e.message}`).join("; "));
    ok("normal-exit", normExit === 0 && norm.doc.summary.verdict === "PASS", `exit=${normExit} verdict=${norm.doc.summary.verdict}`);
    console.log(`normal-case exit=${normExit} verdict=${norm.doc.summary.verdict} validator=${normVal.ok ? "PASS" : "FAIL"}`);
    const inj = await makeSyntheticEvidence(path.join(tempDir, "evidence-injected"), { failId: "C2" });
    const injVal = validateEvidence(inj.doc, { evidenceDir: inj.dir, repoRoot: REPO_ROOT, knownSecrets: [] });
    const injExit = computeExitCode({ conditions: inj.doc.conditions, cleanup: inj.doc.cleanup, secretMasking: inj.doc.secretMasking, integrityErrors: [] });
    ok("injected-validator", injVal.ok, injVal.errors.slice(0, 4).map((e) => `${e.path}: ${e.message}`).join("; "));
    ok("injected-exit", injExit === 1 && inj.doc.summary.verdict === "FAIL", `exit=${injExit} verdict=${inj.doc.summary.verdict}`);
    const failCheck = inj.doc.conditions.find((c) => c.id === "C2").checks.find((ch) => ch.status === "FAIL");
    ok("failure-log-present", Boolean(failCheck && failCheck.failureLog && fs.existsSync(path.join(inj.dir, String(failCheck.failureLog).split("/").join(path.sep)))), `log=${failCheck?.failureLog}`);
    if (failCheck?.failureLog) {
      const flPath = path.join(inj.dir, failCheck.failureLog.split("/").join(path.sep));
      const fl = JSON.parse(await fsp.readFile(flPath, "utf8"));
      ok("failure-log-fields", fl.condition === "C2" && fl.failureClass === "ASSERTION_FAIL" && "stdoutTail" in fl && "cleanup" in fl && typeof fl.timestamp === "string");
    }
    console.log(`injected-C2-FAIL exit=${injExit} verdict=${inj.doc.summary.verdict} validator=${injVal.ok ? "PASS" : "FAIL"}`);
    const tampered = JSON.parse(JSON.stringify(norm.doc));
    tampered.conditions[0].checks[0].expected = "";
    const tamVal = validateEvidence(tampered, { evidenceDir: norm.dir, repoRoot: REPO_ROOT, knownSecrets: [] });
    ok("validator-rejects-invalid", !tamVal.ok && tamVal.errors.some((e) => /expected/i.test(e.path)), "tampered doc accepted");
    if (opts.keepTempOnFailure) {
      console.log(`kept-temp=${normalizeSlashes(tempDir)}`);
    } else {
      await fsp.rm(tempDir, { recursive: true, force: true, maxRetries: 3 });
      ok("cleanup-temp-removed", !fs.existsSync(tempDir));
    }
  } catch (err) {
    failures.push(`exception: ${String(err && err.stack ? err.stack : err)}`);
  } finally {
    if (fs.existsSync(tempDir) && !opts.keepTempOnFailure) { try { await fsp.rm(tempDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
  if (failures.length === 0) {
    console.log("SELF-TEST OK");
    return EXIT.FAIL;
  }
  console.log("SELF-TEST FAIL");
  for (const f of failures) console.log(` - ${f}`);
  return EXIT.INTEGRITY;
}

async function main(argv) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (err) { console.error(`USAGE ERROR: ${err.message}`); console.error(usageText()); return err.exitCode || EXIT.USAGE; }
  if (opts.help) { console.log(usageText()); return EXIT.PASS; }
  if (opts.mode === "list") { console.log(renderMatrixTable()); return EXIT.PASS; }
  if (opts.mode === "self-test") return await runSelfTest(opts);
  if (opts.mode === "validate") return await runValidate(opts);
  if (opts.mode === "full") return await runFull(opts);
  console.error(`USAGE ERROR: unknown mode ${opts.mode}`);
  return EXIT.USAGE;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(SCRIPT_PATH).toLowerCase();
if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((err) => { console.error(`FATAL: ${err && err.stack ? err.stack : err}`); process.exitCode = EXIT.INTEGRITY; });
}

// ---------------------------------------------------------------------------
// Isolated server orchestration helpers (wave-2 w03: G1/G2/G3/G4.4/G6/G8)
// ---------------------------------------------------------------------------
function isoIsTempDb(ctx, dbPath) {
  try {
    const rel = path.relative(path.resolve(ctx.tempRoot), path.resolve(dbPath));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch { return false; }
}
function isoSqliteExec(ctx, dbPath, sql) {
  if (!isoIsTempDb(ctx, dbPath)) throw new Error(`refusing sqlite write outside tempRoot: ${dbPath}`);
  const script = [
    "import sqlite3,sys,json",
    "con=sqlite3.connect(sys.argv[1])",
    "try:",
    "    con.execute(sys.argv[2]); con.commit(); print(json.dumps({'ok': True}))",
    "except Exception as e:",
    "    print(json.dumps({'ok': False, 'error': str(e)}))",
  ].join("\n");
  const r = isoSyncCapture("python", ["-c", script, dbPath, sql], { timeoutMs: 20000 });
  if (r.exitCode !== 0) return { ok: false, error: tailChars(r.stderr || r.error || "", 300) };
  try { return JSON.parse(r.stdout.trim() || "{}"); } catch (err) { return { ok: false, error: err.message }; }
}
function isoPublishSource(ctx, sourceInstallDir) {
  const candidates = [];
  if (sourceInstallDir) candidates.push(path.join(sourceInstallDir, "publish"));
  if (ctx.g1 && ctx.g1.installDir) candidates.push(path.join(ctx.g1.installDir, "publish"));
  candidates.push(path.join(ctx.opts.liveInstallDir, "publish"));
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "OpenDeepWiki.dll"))) return c;
  }
  const err = new Error(`isolated instance publish source not found (checked ${candidates.length} locations)`);
  err.precondition = true;
  throw err;
}
async function isoStartServer(ctx, key, spec = {}) {
  if (!ctx.isolated) ctx.isolated = new Map();
  const prev = ctx.isolated.get(key);
  const dir = spec.dir || (prev ? prev.dir : path.join(ctx.tempRoot, "isolated", safeName(key)));
  const publishDir = path.join(dir, "publish");
  const dllPath = path.join(publishDir, "OpenDeepWiki.dll");
  if (!fs.existsSync(dllPath)) {
    const src = isoPublishSource(ctx, spec.sourceInstallDir);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.cp(src, publishDir, { recursive: true, force: true });
  }
  const dataDir = path.join(dir, "data");
  const reposDir = path.join(dataDir, "repositories");
  const dbPath = path.join(dataDir, "opendeepwiki.db");
  await fsp.mkdir(reposDir, { recursive: true });
  const secrets = prev && prev.dir === dir ? { adminPassword: prev.adminPassword, jwtSecret: prev.jwtSecret } : { adminPassword: isoToken(24), jwtSecret: isoToken(32) };
  isoRegisterSecret(ctx, secrets.adminPassword);
  isoRegisterSecret(ctx, secrets.jwtSecret);
  const port = await getFreePort(ctx);
  ctx.usedPorts.push(port);
  const baseUrl = `http://127.0.0.1:${port}`;
  const languages = spec.languages || (prev && prev.languages) || "en";
  const extraEnv = { ...(spec.env || {}) };
  assertSafeSpawnEnv(extraEnv);
  let wrapperExe = null;
  let cliLogDir = null;
  if (spec.cliMode === "wrapper") {
    wrapperExe = await isoCompileCliWrapper(ctx);
    const real = isoRealOpencodePath();
    if (!real) { const err = new Error("real opencode CLI not found for pass-through wrapper"); err.precondition = true; throw err; }
    cliLogDir = path.join(dir, "cli-logs");
    await fsp.mkdir(cliLogDir, { recursive: true });
    extraEnv.ODW_CLI_WRAPPER_REAL = real;
    extraEnv.ODW_CLI_WRAPPER_LOG_DIR = cliLogDir;
  }
  const env = { ...process.env };
  if (/^(off|0|false)$/i.test(String(env.OPENDEEPWIKI_AGENT_AUTOSTART || "").trim())) delete env.OPENDEEPWIKI_AGENT_AUTOSTART;
  env.ASPNETCORE_ENVIRONMENT = "Production";
  env.ASPNETCORE_URLS = baseUrl;
  env.Database__Type = "sqlite";
  env.ConnectionStrings__Default = `Data Source=${dbPath}`;
  env.DB_TYPE = "sqlite";
  env.CONNECTION_STRING = `Data Source=${dbPath}`;
  env.REPOSITORIES_DIRECTORY = reposDir;
  env.JWT_SECRET_KEY = secrets.jwtSecret;
  env.CHAT_REQUEST_TYPE = "OpenCodeCli";
  env.CHAT_MODEL = "";
  env.CHAT_API_KEY = "";
  env.WIKI_CATALOG_REQUEST_TYPE = "OpenCodeCli";
  env.WIKI_CATALOG_API_KEY = "";
  env.WIKI_CONTENT_REQUEST_TYPE = "OpenCodeCli";
  env.WIKI_CONTENT_API_KEY = "";
  env.WIKI_TRANSLATION_REQUEST_TYPE = "OpenCodeCli";
  env.WIKI_TRANSLATION_API_KEY = "";
  env.AGENT_CLI_OPENCODE_AGENT = "opendeepwiki";
  env.OPENDEEPWIKI_ADMIN_PASSWORD = secrets.adminPassword;
  env.WIKI_LANGUAGES = languages;
  if (wrapperExe) env.AGENT_CLI_OPENCODE_PATH = wrapperExe;
  Object.assign(env, extraEnv);
  const outLog = path.join(dataDir, "server.out.log");
  const errLog = path.join(dataDir, "server.err.log");
  const pidFile = path.join(dataDir, "server.pid");
  const dotnet = process.platform === "win32" ? "dotnet.exe" : "dotnet";
  const outFd = fs.openSync(outLog, "a");
  const errFd = fs.openSync(errLog, "a");
  let child;
  try {
    child = spawn(dotnet, [dllPath], { cwd: publishDir, env, stdio: ["ignore", outFd, errFd], windowsHide: true, detached: process.platform !== "win32" });
  } finally {
    try { fs.closeSync(outFd); } catch { /* ignore */ }
    try { fs.closeSync(errFd); } catch { /* ignore */ }
  }
  const entry = ctx.tracker.track(child, { condition: spec.condition || ctx.activeCondition || "isolated", check: key, label: `isolated:${key}` });
  await fsp.writeFile(pidFile, String(child.pid), "utf8");
  const deadline = Date.now() + (spec.startTimeoutMs || 150000);
  let last = null;
  let ready = false;
  while (Date.now() < deadline) {
    if (entry.exited || child.exitCode !== null) {
      last = { ...(last || {}), exited: true, exitCode: child.exitCode };
      break;
    }
    const h = await isoHttpJson(`${baseUrl}/health`, { timeoutMs: 3000 });
    const r = await isoHttpJson(`${baseUrl}/ready`, { timeoutMs: 3000 });
    last = {
      healthStatus: h.status, healthBody: h.json, readyStatus: r.status, readyBody: r.json,
      reachable: h.ok || r.ok,
    };
    if (spec.acceptUnready && (h.status === 503 || r.status === 503)) { ready = true; break; }
    if (h.status === 200 && h.json && h.json.status === "healthy" && r.status === 200 && r.json && r.json.status === "ready") {
      const v = await isoHttpJson(`${baseUrl}/api/system/version`, { timeoutMs: 5000 });
      const data = v.json && v.json.data ? v.json.data : null;
      last.versionStatus = v.status;
      last.versionBody = data;
      if (data && data.productName === "OpenDeepWiki" && String(data.version || "").toLowerCase().includes((spec.expectedCommit || ODW_INSTALL_COMMIT).toLowerCase())) { ready = true; break; }
    }
    await sleep(400);
  }
  if (!ready) {
    const info = {
      key, port, baseUrl, last,
      stdoutTail: fs.existsSync(outLog) ? tailChars(fs.readFileSync(outLog, "utf8"), 2500) : "",
      stderrTail: fs.existsSync(errLog) ? tailChars(fs.readFileSync(errLog, "utf8"), 2500) : "",
    };
    const err = new Error(`isolated server '${key}' did not become ready (${JSON.stringify({ healthStatus: last && last.healthStatus, readyStatus: last && last.readyStatus, exited: last && last.exited })}). ${ctx.masker.maskText(JSON.stringify((last && (last.healthBody || last.readyBody) || {}).errors || [])).slice(0, 500)}`);
    err.isoInfo = info;
    throw err;
  }
  const inst = {
    key, dir, publishDir, dllPath, dataDir, reposDir, dbPath, port, baseUrl, pid: child.pid, child, entry,
    adminPassword: secrets.adminPassword, jwtSecret: secrets.jwtSecret, languages, env, extraEnv,
    outLog, errLog, pidFile, cliLogDir, wrapperExe, readyInfo: last, startedAt: nowIso(),
  };
  ctx.isolated.set(key, inst);
  return inst;
}
async function isoStopServer(ctx, inst, { timeoutMs = 20000 } = {}) {
  if (!inst) return;
  const aliveBefore = isAliveSync(inst.pid);
  if (aliveBefore) {
    try { await ctx.tracker.terminateEntry(inst.entry, { force: true }); } catch { /* ignore */ }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isAliveSync(inst.pid)) await sleep(200);
  try { await fsp.rm(inst.pidFile, { force: true }); } catch { /* ignore */ }
  return { pid: inst.pid, aliveBefore, aliveAfter: isAliveSync(inst.pid) };
}
async function isoRestartServer(ctx, key, spec = {}) {
  const prev = ctx.isolated && ctx.isolated.get(key);
  if (prev && isAliveSync(prev.pid)) await isoStopServer(ctx, prev);
  const merged = { ...spec, dir: prev ? prev.dir : spec.dir };
  return await isoStartServer(ctx, key, merged);
}
async function isoEnsureMainServer(ctx, { languages = "en", condition = "G2" } = {}) {
  const existing = ctx.isolated && ctx.isolated.get("main");
  if (existing && isAliveSync(existing.pid) && (existing.languages || "en") === languages) return existing;
  if (existing) {
    await isoStopServer(ctx, existing);
    if ((existing.languages || "en") !== languages) {
      const esc = String(languages).replace(/'/g, "''");
      const upd = isoSqliteExec(ctx, existing.dbPath, `UPDATE SystemSettings SET Value='${esc}' WHERE Key='WIKI_LANGUAGES' AND IsDeleted=0`);
      if (!upd.ok) throw new Error(`failed to update isolated WIKI_LANGUAGES: ${upd.error}`);
    }
  }
  return await isoStartServer(ctx, "main", {
    dir: existing ? existing.dir : undefined,
    sourceInstallDir: ctx.g1 && ctx.g1.installDir,
    cliMode: "wrapper",
    languages,
    condition,
    startTimeoutMs: 180000,
  });
}
async function isoLogin(ctx, inst) {
  const r = await isoHttpJson(`${inst.baseUrl}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@routin.ai", password: inst.adminPassword }), timeoutMs: 15000,
  });
  const token = r.json && r.json.data ? r.json.data.accessToken : null;
  return { status: r.status, ok: r.status === 200 && Boolean(token), token, error: r.error, json: r.json };
}
function isoAuthHeaders(token, extra = {}) { return { authorization: `Bearer ${token}`, ...extra }; }
function isoCliLogSnapshot(dir) {
  const map = new Map();
  if (!dir || !fs.existsSync(dir)) return map;
  for (const name of fs.readdirSync(dir)) {
    try { const st = fs.statSync(path.join(dir, name)); map.set(name, { size: st.size, mtimeMs: st.mtimeMs }); } catch { /* ignore */ }
  }
  return map;
}
function isoCliLogDelta(dir, beforeMap) {
  const out = { files: [], stdoutLines: [], stderrFiles: [], exits: [] };
  if (!dir || !fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    const before = beforeMap.get(name);
    const isNew = !before || st.size > before.size || st.mtimeMs > before.mtimeMs;
    if (!isNew) continue;
    if (name.endsWith(".stdout.jsonl")) {
      const text = fs.readFileSync(full, "utf8");
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      out.files.push({ name, bytes: st.size, lineCount: lines.length, sha256: sha256FileSync(full) });
      out.stdoutLines.push(...lines);
    } else if (name.endsWith(".stderr.log")) {
      const text = fs.readFileSync(full, "utf8");
      out.stderrFiles.push({ name, bytes: st.size, sha256: sha256FileSync(full), tail: tailChars(text, 1000) });
    } else if (name.endsWith(".exit.txt")) {
      const code = Number(fs.readFileSync(full, "utf8").trim());
      out.exits.push({ name, exitCode: Number.isInteger(code) ? code : -1 });
    }
  }
  return out;
}

function isoRegisterExternalPid(ctx, pid, condition, check) {
  if (!Number.isInteger(Number(pid)) || Number(pid) <= 0) return null;
  const entry = {
    seq: ++ctx.tracker.seq, pid: Number(pid), condition, check, label: `${condition}:${check}`,
    startedAt: nowIso(), direct: false, exited: false, exitCode: null, signal: null,
    terminationRefused: null, child: null,
  };
  ctx.tracker.entries.push(entry);
  return entry;
}
function isoAddMissingChecks(ctx, result, ids, status, observed, failureClass, deferred) {
  for (const id of ids) {
    if (result.checks.some((c) => c.id === id)) continue;
    addCheck(ctx, result, {
      id, status, observed, expected: (CONDITION_META.get(result.id).observation.criteria || []).join("; "),
      method: "isolated orchestration runner", failureClass,
      ...(deferred ? { deferred } : {}),
    });
  }
}
async function isoRunInstaller(ctx, { installDir, port, condition = "G1", check = "install" }) {
  const script = path.join(REPO_ROOT, "scripts", "install-opendeepwiki-agent.ps1");
  return await runCommand(ctx, {
    condition, check,
    command: [isoPs(), "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-InstallDir", installDir, "-Port", String(port)],
    cwd: REPO_ROOT, timeoutMs: 1800000,
  });
}
async function isoInstallState(ctx, installDir, port) {
  const dataDir = path.join(installDir, "data");
  const dllPath = path.join(installDir, "publish", "OpenDeepWiki.dll");
  const marker = isoReadJson(path.join(dataDir, "install.json"));
  const dll = isoFileInfo(dllPath);
  let pidFile = null;
  try { const raw = fs.readFileSync(path.join(dataDir, "server.pid"), "utf8").trim(); if (/^\d+$/.test(raw)) pidFile = Number(raw); } catch { /* ignore */ }
  const managed = isoDotnetProcsForDll(dllPath);
  const listener = getListeningPid(port);
  const baseUrl = `http://127.0.0.1:${port}`;
  const health = await isoHttpJson(`${baseUrl}/health`, { timeoutMs: 4000 });
  const ready = await isoHttpJson(`${baseUrl}/ready`, { timeoutMs: 4000 });
  const version = await isoHttpJson(`${baseUrl}/api/system/version`, { timeoutMs: 4000 });
  const healthOk = health.status === 200 && health.json && health.json.status === "healthy";
  const readyOk = ready.status === 200 && ready.json && ready.json.status === "ready";
  const verData = version.json && version.json.data ? version.json.data : null;
  const versionOk = version.status === 200 && verData && verData.productName === "OpenDeepWiki" && String(verData.version || "").toLowerCase().includes(String(marker?.commit || ODW_INSTALL_COMMIT).toLowerCase());
  return {
    installDir: normalizeSlashes(installDir), port, marker, dll, pidFile, pidAlive: pidFile ? isAliveSync(pidFile) : false,
    managedPids: managed.map((m) => m.pid), listener, healthStatus: health.status, healthOk, readyStatus: ready.status, readyOk,
    versionStatus: version.status, version: verData, versionOk,
  };
}
async function runG1Isolated(ctx, result, meta) {
  const cond = "G1";
  ctx.activeCondition = cond;
  const ids = ["G1.1", "G1.2", "G1.3", "G1.4", "G1.5", "G1.6"];
  const installDir = path.join(ctx.tempRoot, "isolated", "g1-install");
  const port = await getFreePort(ctx);
  ctx.usedPorts.push(port);
  const patchPath = path.join(REPO_ROOT, "scripts", "patches", "opendeepwiki-agent-fixes.patch");
  const patchSha = fs.existsSync(patchPath) ? sha256FileSync(patchPath) : "";
  const state = { installDir: normalizeSlashes(installDir), port, patchSha, steps: {} };
  ctx.g1 = { installDir, port, patchSha };
  const addStepCheck = (id, ok, fields) => {
    addCheck(ctx, result, {
      id, status: ok ? "PASS" : "FAIL",
      observed: fields.observed, expected: fields.expected, method: fields.method,
      command: fields.command || null, exitCode: Number.isInteger(fields.exitCode) ? fields.exitCode : null,
      evidenceRef: fields.evidenceRef || "",
      failureClass: ok ? undefined : (fields.failureClass || "ASSERTION_FAIL"),
      failureDetail: ok ? undefined : (fields.failureDetail || {}),
    });
  };
  try {
    // G1.1 clean install
    const r1 = await isoRunInstaller(ctx, { installDir, port, condition: cond, check: "G1.1-install" });
    addEvidenceEntry(result, r1.stdoutEntry, "log"); addEvidenceEntry(result, r1.stderrEntry, "log");
    const st1 = await isoInstallState(ctx, installDir, port);
    const marker1Ok = Boolean(st1.marker && st1.marker.id === "opendeepwiki-agent" && st1.marker.commit === ODW_INSTALL_COMMIT && Number(st1.marker.port) === port && String(st1.marker.mcpUrl || "") === `http://127.0.0.1:${port}/api/mcp` && Array.isArray(st1.marker.providers) && st1.marker.providers.includes("OpenCodeCli"));
    const dll1Ok = Boolean(st1.dll && st1.dll.bytes > 0 && String(st1.marker?.publishSha256 || "").toLowerCase() === st1.dll.sha256);
    const proc1Ok = st1.managedPids.length === 1 && Number.isInteger(st1.pidFile) && st1.pidFile === st1.managedPids[0] && st1.pidAlive && (st1.listener === null || st1.listener === st1.pidFile);
    const ok1 = r1.exitCode === 0 && !r1.timedOut && marker1Ok && dll1Ok && st1.healthOk && st1.readyOk && st1.versionOk && proc1Ok;
    const art1 = await ctx.store.writeJson("artifacts/G1/clean-install.json", { exitCode: r1.exitCode, timedOut: r1.timedOut, state: st1, checks: { marker1Ok, dll1Ok, proc1Ok } });
    addEvidenceEntry(result, art1, "artifact");
    addStepCheck("G1.1", ok1, {
      observed: `exit=${r1.exitCode}, marker=${marker1Ok}, dll=${dll1Ok}(${st1.dll?.bytes ?? 0}B), health=${st1.healthOk}, ready=${st1.readyOk}, version=${st1.versionOk}, managedPids=${st1.managedPids.length}, pidFile=${st1.pidFile}, listener=${st1.listener}`,
      expected: "clean install exit 0 + marker/health/version/DLL/process 1",
      method: "isolated installer.ps1 -InstallDir <temp> -Port <free> + read-only HTTP/process checks",
      command: r1.commandDisplay, exitCode: r1.exitCode, evidenceRef: art1.path,
      failureClass: r1.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
      failureDetail: { stdoutTail: tailChars(r1.stdout), stderrTail: tailChars(r1.stderr), files: [art1.path] },
    });
    if (st1.pidAlive) isoRegisterExternalPid(ctx, st1.pidFile, cond, "g1-server");
    state.steps.clean = { exitCode: r1.exitCode, marker: st1.marker, dll: st1.dll, healthOk: st1.healthOk, readyOk: st1.readyOk, versionOk: st1.versionOk };
    ctx.g1.clean = st1;

    // G1.2 upgrade
    const t1 = st1.marker?.installedAt || "";
    await sleep(80);
    const r2 = await isoRunInstaller(ctx, { installDir, port, condition: cond, check: "G1.2-upgrade" });
    addEvidenceEntry(result, r2.stdoutEntry, "log"); addEvidenceEntry(result, r2.stderrEntry, "log");
    const st2 = await isoInstallState(ctx, installDir, port);
    const t2 = st2.marker?.installedAt || "";
    const marker2Ok = Boolean(st2.marker && st2.marker.commit === ODW_INSTALL_COMMIT && Number(st2.marker.port) === port && t2 && t2 !== t1 && Date.parse(t2) >= Date.parse(t1));
    const proc2Ok = st2.managedPids.length === 1 && st2.pidAlive && st2.pidFile === st2.managedPids[0] && (st2.listener === null || st2.listener === st2.pidFile);
    const ok2 = r2.exitCode === 0 && !r2.timedOut && marker2Ok && st2.healthOk && st2.readyOk && st2.versionOk && proc2Ok && st2.dll && st1.dll && st2.dll.sha256 === st1.dll.sha256;
    const art2 = await ctx.store.writeJson("artifacts/G1/upgrade.json", { exitCode: r2.exitCode, state: st2, installedAtBefore: t1, installedAtAfter: t2, checks: { marker2Ok, proc2Ok } });
    addEvidenceEntry(result, art2, "artifact");
    addStepCheck("G1.2", ok2, {
      observed: `exit=${r2.exitCode}, installedAtChanged=${t2 !== t1}, health=${st2.healthOk}, ready=${st2.readyOk}, version=${st2.versionOk}, managedPids=${st2.managedPids.length}, dllSame=${Boolean(st1.dll && st2.dll && st2.dll.sha256 === st1.dll.sha256)}`,
      expected: "upgrade marker installedAt updated + health/version match + no duplicate",
      method: "repeat isolated installer on same InstallDir/Port without ForceBuild",
      command: r2.commandDisplay, exitCode: r2.exitCode, evidenceRef: art2.path,
      failureClass: r2.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
      failureDetail: { stdoutTail: tailChars(r2.stdout), stderrTail: tailChars(r2.stderr), files: [art2.path] },
    });
    if (st2.pidAlive && st2.pidFile !== st1.pidFile) isoRegisterExternalPid(ctx, st2.pidFile, cond, "g1-server");
    state.steps.upgrade = { exitCode: r2.exitCode, installedAtBefore: t1, installedAtAfter: t2 };

    // G1.3 stale rebuild (commit mismatch in isolated marker)
    const markerPath = path.join(installDir, "data", "install.json");
    if (st2.marker) {
      const stale = { ...st2.marker, commit: "0".repeat(40), builtCommit: "0".repeat(40) };
      await fsp.writeFile(markerPath, JSON.stringify(stale, null, 2), "utf8");
    }
    const dllBefore3 = isoFileInfo(path.join(installDir, "publish", "OpenDeepWiki.dll"));
    await sleep(120);
    const r3 = await isoRunInstaller(ctx, { installDir, port, condition: cond, check: "G1.3-stale-rebuild" });
    addEvidenceEntry(result, r3.stdoutEntry, "log"); addEvidenceEntry(result, r3.stderrEntry, "log");
    const st3 = await isoInstallState(ctx, installDir, port);
    const rebuild3Observed = /build required/i.test(r3.stdout) && /publishing backend|publish staging completed/i.test(r3.stdout);
    const dll3Advanced = Boolean(dllBefore3 && st3.dll && st3.dll.mtimeMs > dllBefore3.mtimeMs);
    const marker3Restored = Boolean(st3.marker && st3.marker.commit === ODW_INSTALL_COMMIT && st3.marker.builtCommit === ODW_INSTALL_COMMIT && String(st3.marker.patchSha256 || "") === patchSha);
    const pids3Ok = st3.managedPids.length === 1 && st3.pidAlive && (st3.listener === null || st3.listener === st3.pidFile);
    const ok3 = r3.exitCode === 0 && !r3.timedOut && rebuild3Observed && dll3Advanced && marker3Restored && st3.healthOk && st3.readyOk && st3.versionOk && pids3Ok;
    const art3 = await ctx.store.writeJson("artifacts/G1/stale-rebuild.json", { exitCode: r3.exitCode, staleInjected: { commit: "0".repeat(40) }, rebuild3Observed, dllAdvanced: dll3Advanced, dllBefore: dllBefore3, dllAfter: st3.dll, marker: st3.marker, state: st3 });
    addEvidenceEntry(result, art3, "artifact");
    addStepCheck("G1.3", ok3, {
      observed: `exit=${r3.exitCode}, rebuildObserved=${rebuild3Observed}, dllMtimeAdvanced=${dll3Advanced}, markerRestored=${marker3Restored}, health=${st3.healthOk}, version=${st3.versionOk}, managedPids=${st3.managedPids.length}`,
      expected: "commit mismatch stale marker triggers rebuild + marker restored",
      method: "alter isolated install.json commit to stale + rerun installer (no ForceBuild)",
      command: r3.commandDisplay, exitCode: r3.exitCode, evidenceRef: art3.path,
      failureClass: r3.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
      failureDetail: { stdoutTail: tailChars(r3.stdout), stderrTail: tailChars(r3.stderr), files: [art3.path] },
    });
    if (st3.pidAlive && st3.pidFile !== st2.pidFile) isoRegisterExternalPid(ctx, st3.pidFile, cond, "g1-server");
    state.steps.staleRebuild = { exitCode: r3.exitCode, rebuild3Observed, dll3Advanced, marker3Restored };

    // G1.4 patch/source stale rebuild
    if (st3.marker) {
      const stalePatch = { ...st3.marker, patchSha256: "f".repeat(64), builtPatchSha256: "f".repeat(64) };
      await fsp.writeFile(markerPath, JSON.stringify(stalePatch, null, 2), "utf8");
    }
    const touchedSource = path.join(installDir, "src", "OpenDeepWiki", "Infrastructure", "DbInitializer.cs");
    let sourceMtimeTouched = false;
    try {
      if (fs.existsSync(touchedSource)) { const st = fs.statSync(touchedSource); await fsp.utimes(touchedSource, new Date(), new Date(st.mtimeMs + 1500)); sourceMtimeTouched = true; }
    } catch { /* ignore */ }
    const dllBefore4 = isoFileInfo(path.join(installDir, "publish", "OpenDeepWiki.dll"));
    await sleep(120);
    const r4 = await isoRunInstaller(ctx, { installDir, port, condition: cond, check: "G1.4-patch-stale-rebuild" });
    addEvidenceEntry(result, r4.stdoutEntry, "log"); addEvidenceEntry(result, r4.stderrEntry, "log");
    const st4 = await isoInstallState(ctx, installDir, port);
    const rebuild4Observed = /build required/i.test(r4.stdout) && /publishing backend|publish staging completed/i.test(r4.stdout);
    const dll4Advanced = Boolean(dllBefore4 && st4.dll && st4.dll.mtimeMs > dllBefore4.mtimeMs);
    const marker4Restored = Boolean(st4.marker && st4.marker.commit === ODW_INSTALL_COMMIT && String(st4.marker.patchSha256 || "") === patchSha && String(st4.marker.publishSha256 || "").toLowerCase() === String(st4.dll?.sha256 || ""));
    const pids4Ok = st4.managedPids.length === 1 && st4.pidAlive && (st4.listener === null || st4.listener === st4.pidFile);
    const ok4 = r4.exitCode === 0 && !r4.timedOut && rebuild4Observed && dll4Advanced && marker4Restored && st4.healthOk && st4.readyOk && st4.versionOk && pids4Ok;
    const art4 = await ctx.store.writeJson("artifacts/G1/patch-stale-rebuild.json", { exitCode: r4.exitCode, staleInjected: { markerPatchSha256: "f".repeat(64), sourceMtimeTouched }, rebuild4Observed, dllAdvanced: dll4Advanced, dllBefore: dllBefore4, dllAfter: st4.dll, marker: st4.marker, state: st4 });
    addEvidenceEntry(result, art4, "artifact");
    addStepCheck("G1.4", ok4, {
      observed: `exit=${r4.exitCode}, rebuildObserved=${rebuild4Observed}, patchHashReason=${/patch hash changed/i.test(r4.stdout)}, dllMtimeAdvanced=${dll4Advanced}, sourceMtimeTouched=${sourceMtimeTouched}, markerRestored=${marker4Restored}, health=${st4.healthOk}, version=${st4.versionOk}`,
      expected: "patch/source stale triggers rebuild and restores marker",
      method: "stale patch provenance in isolated marker + touched patched source mtime + rerun installer (no ForceBuild)",
      command: r4.commandDisplay, exitCode: r4.exitCode, evidenceRef: art4.path,
      failureClass: r4.timedOut ? "TIMEOUT" : "ASSERTION_FAIL",
      failureDetail: { stdoutTail: tailChars(r4.stdout), stderrTail: tailChars(r4.stderr), files: [art4.path] },
    });
    if (st4.pidAlive && st4.pidFile !== st3.pidFile) isoRegisterExternalPid(ctx, st4.pidFile, cond, "g1-server");
    state.steps.patchStale = { exitCode: r4.exitCode, rebuild4Observed, dll4Advanced, marker4Restored };

    // G1.5 deploy-all -Verify
    const reportPath = path.join(REPO_ROOT, ".opencode", "state", "deploy", "last-report.json");
    const r5 = await runCommand(ctx, {
      condition: cond, check: "G1.5-deploy-verify",
      command: [isoPs(), "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(REPO_ROOT, "scripts", "deploy-all.ps1"), "-Verify"],
      cwd: REPO_ROOT, timeoutMs: 1800000,
    });
    addEvidenceEntry(result, r5.stdoutEntry, "log"); addEvidenceEntry(result, r5.stderrEntry, "log");
    const sm = /SUMMARY\s+PASS=(\d+)\s+FAIL=(\d+)/.exec(r5.stdout);
    const failZero5 = sm ? Number(sm[2]) === 0 : /FAIL=0\b/.test(r5.stdout);
    let reportEntry = null;
    if (fs.existsSync(reportPath)) {
      reportEntry = await ctx.store.copyTextMasked("artifacts/G1/deploy-last-report.json", reportPath);
      addEvidenceEntry(result, reportEntry, "artifact");
    }
    const ok5 = r5.exitCode === 0 && !r5.timedOut && failZero5 && Boolean(reportEntry);
    const art5 = await ctx.store.writeJson("artifacts/G1/deploy-verify-summary.json", { exitCode: r5.exitCode, summaryLine: sm ? sm[0] : null, report: reportEntry });
    addEvidenceEntry(result, art5, "artifact");
    addStepCheck("G1.5", ok5, {
      observed: `exit=${r5.exitCode}, summary=${sm ? sm[0] : "missing"}, reportCopied=${Boolean(reportEntry)}`,
      expected: "deploy-all -Verify exit 0 + FAIL=0 + report copy",
      method: "powershell deploy-all.ps1 -Verify (no writes beyond report) + report copy",
      command: r5.commandDisplay, exitCode: r5.exitCode, evidenceRef: art5.path,
      failureClass: r5.timedOut ? "TIMEOUT" : "COMMAND_NONZERO",
      failureDetail: { stdoutTail: tailChars(r5.stdout), stderrTail: tailChars(r5.stderr), files: [art5.path] },
    });
    state.steps.deployVerify = { exitCode: r5.exitCode, summaryLine: sm ? sm[0] : null };

    // G1.6 live unchanged
    const afterSnap = await captureSnapshot(ctx);
    const before = ctx.snapshotBefore || afterSnap;
    const live6Ok = before.serverPidFile === afterSnap.serverPidFile && before.listenerPid === afterSnap.listenerPid && before.installJsonSha256 === afterSnap.installJsonSha256 && Boolean(before.health) === Boolean(afterSnap.health) && before.health?.reachable === afterSnap.health?.reachable && before.health?.status === afterSnap.health?.status && before.health?.healthy === afterSnap.health?.healthy;
    const art6 = await ctx.store.writeJson("artifacts/G1/live-unchanged.json", { before: { pid: before.serverPidFile, listener: before.listenerPid, installJsonSha256: before.installJsonSha256, health: before.health }, after: { pid: afterSnap.serverPidFile, listener: afterSnap.listenerPid, installJsonSha256: afterSnap.installJsonSha256, health: afterSnap.health } });
    addEvidenceEntry(result, art6, "artifact");
    addStepCheck("G1.6", live6Ok, {
      observed: `pid=${before.serverPidFile}->${afterSnap.serverPidFile}, listener=${before.listenerPid}->${afterSnap.listenerPid}, installShaSame=${before.installJsonSha256 === afterSnap.installJsonSha256}, healthSame=${before.health?.status === afterSnap.health?.status}`,
      expected: "live PID/port/install.json hash unchanged during G1 isolated install",
      method: "captureSnapshot before/after comparison",
      evidenceRef: art6.path,
    });
    state.steps.liveUnchanged = live6Ok;
    await ctx.store.writeJson("artifacts/G1/summary.json", state);
    // Stop G1 server after capturing marker state; publish dir remains reusable for G2/G3.
    try {
      const liveInst = ctx.isolated && ctx.isolated.get("g1");
      if (liveInst) await isoStopServer(ctx, liveInst);
    } catch { /* ignore */ }
    if (st4.pidAlive) {
      const entry = ctx.tracker.entries.find((e) => e.pid === st4.pidFile && !e.exited);
      if (entry) await ctx.tracker.terminateEntry(entry, { force: true });
    }
  } catch (err) {
    const info = err && err.isoInfo ? err.isoInfo : null;
    const msg = ctx.masker.maskText(`G1 exception: ${err && err.message ? err.message : err}`);
    const art = await ctx.store.writeJson("artifacts/G1/exception.json", { error: msg, isoInfo: info, state });
    addEvidenceEntry(result, art, "artifact");
    isoAddMissingChecks(ctx, result, ids, err && err.precondition ? "BLOCKED" : "FAIL", msg.slice(0, 400), err && err.precondition ? "PRECONDITION_BLOCKED" : "ENVIRONMENT_ERROR", err && err.precondition ? msg.slice(0, 300) : undefined);
  } finally {
    ctx.activeCondition = null;
  }
}

function isoReadDelta(filePath, offset) {
  try {
    const buf = fs.readFileSync(filePath);
    return buf.subarray(Math.min(Math.max(0, offset), buf.length)).toString("utf8");
  } catch { return ""; }
}
function isoEscapeSql(value) { return String(value ?? "").replace(/'/g, "''"); }
function isoRepoDetail(dbPath, repoId) {
  const empty = { repo: null, branches: [], languages: [], docsTotal: 0, docsNonEmpty: 0, catalogsTotal: 0, catalogsLinked: 0, leafCatalogs: 0, leafLinked: 0, processingLogs: 0, translationTasks: [], graphifyArtifacts: [] };
  if (!repoId) return empty;
  const id = isoEscapeSql(repoId);
  const repoRows = isoSqliteQuery(dbPath, `SELECT * FROM Repositories WHERE Id='${id}'`).rows;
  if (!repoRows.length) return empty;
  const branches = isoSqliteQuery(dbPath, `SELECT Id,BranchName,GenerationStatus,LastCommitId,LastGenerationTaskId,LastGenerationError,LastProcessedAt FROM RepositoryBranches WHERE RepositoryId='${id}' AND IsDeleted=0`).rows;
  const branchIds = branches.map((b) => b.Id);
  const branchIn = branchIds.length ? branchIds.map((x) => `'${isoEscapeSql(x)}'`).join(",") : "''";
  const languages = isoSqliteQuery(dbPath, `SELECT Id,RepositoryBranchId,LanguageCode,IsDefault,MindMapStatus,length(COALESCE(MindMapContent,'')) AS MindMapChars FROM BranchLanguages WHERE RepositoryBranchId IN (${branchIn}) AND IsDeleted=0`).rows;
  const langIds = languages.map((l) => l.Id);
  const langIn = langIds.length ? langIds.map((x) => `'${isoEscapeSql(x)}'`).join(",") : "''";
  const docsRow = langIds.length ? isoSqliteQuery(dbPath, `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN Content IS NOT NULL AND TRIM(Content)<>'' THEN 1 ELSE 0 END),0) AS nonEmpty FROM DocFiles WHERE BranchLanguageId IN (${langIn}) AND IsDeleted=0`).rows[0] : null;
  const catRow = langIds.length ? isoSqliteQuery(dbPath, `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN DocFileId IS NOT NULL AND DocFileId<>'' THEN 1 ELSE 0 END),0) AS linked FROM DocCatalogs WHERE BranchLanguageId IN (${langIn}) AND IsDeleted=0`).rows[0] : null;
  const leafRow = langIds.length ? isoSqliteQuery(dbPath, `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN c.DocFileId IS NOT NULL AND c.DocFileId<>'' AND EXISTS (SELECT 1 FROM DocFiles f WHERE f.Id=c.DocFileId AND f.IsDeleted=0 AND f.Content IS NOT NULL AND TRIM(f.Content)<>'') THEN 1 ELSE 0 END),0) AS linked FROM DocCatalogs c WHERE c.IsDeleted=0 AND c.BranchLanguageId IN (${langIn}) AND NOT EXISTS (SELECT 1 FROM DocCatalogs ch WHERE ch.IsDeleted=0 AND ch.ParentId=c.Id)`).rows[0] : null;
  const logRow = isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM RepositoryProcessingLogs WHERE RepositoryId='${id}' AND IsDeleted=0`).rows[0];
  const translationTasks = isoSqliteQuery(dbPath, `SELECT Id,RepositoryBranchId,SourceBranchLanguageId,TargetLanguageCode,Status,ErrorMessage,RetryCount FROM TranslationTasks WHERE RepositoryId='${id}' AND IsDeleted=0`).rows;
  const graphifyArtifacts = isoSqliteQuery(dbPath, `SELECT Id,RepositoryBranchId,Status,ErrorMessage,OutputRoot,EntryFilePath,GraphJsonPath,ReportPath FROM GraphifyArtifacts WHERE RepositoryId='${id}' AND IsDeleted=0`).rows;
  return {
    repo: repoRows[0], branches, languages,
    docsTotal: Number(docsRow?.total || 0), docsNonEmpty: Number(docsRow?.nonEmpty || 0),
    catalogsTotal: Number(catRow?.total || 0), catalogsLinked: Number(catRow?.linked || 0),
    leafCatalogs: Number(leafRow?.total || 0), leafLinked: Number(leafRow?.linked || 0),
    processingLogs: Number(logRow?.n || 0), translationTasks, graphifyArtifacts,
  };
}
function isoCliMetrics(cliDelta) {
  let nonJson = 0, errorEvents = 0, parsedLines = 0, lastStepFinishReason = null, lastEventType = null, stepFinishCount = 0;
  const reasons = [];
  for (const line of cliDelta.stdoutLines || []) {
    let obj;
    try { obj = JSON.parse(line); } catch { nonJson++; continue; }
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || typeof obj.type !== "string" || !obj.type.trim()) { nonJson++; continue; }
    parsedLines++;
    const type = obj.type.trim().toLowerCase();
    lastEventType = type;
    if (type === "error") errorEvents++;
    if (type === "step_finish") { stepFinishCount++; const reason = obj.part && typeof obj.part.reason === "string" ? obj.part.reason : null; reasons.push(reason); lastStepFinishReason = reason; }
  }
  const exitCodes = (cliDelta.exits || []).map((e) => e.exitCode);
  return { nonJson, errorEvents, parsedLines, lastEventType, stepFinishCount, stepFinishReasons: reasons, lastStepFinishReason, exitCodes, allExitZero: exitCodes.length > 0 && exitCodes.every((c) => c === 0) };
}
function isoLogFailureMetrics(outDelta, errDelta) {
  const c = (txt, re) => (String(txt || "").match(re) || []).length;
  return {
    outDeltaBytes: Buffer.byteLength(outDelta || ""),
    errDeltaBytes: Buffer.byteLength(errDelta || ""),
    didNotReachStop: c(outDelta, /did not reach step_finish/gi),
    cliAgentExceptionCount: c(outDelta, /CliAgentException/g),
    catalogGenerationFailed: c(outDelta, /Catalog generation failed/gi),
    repoProcessingFailed: c(outDelta, /Repository processing failed/gi),
    unhandledException: c(outDelta, /Unhandled exception/gi),
    ftl: c(outDelta, /\[FTL\]/g),
    nonJsonReport: c(outDelta, /Non-JSON output lines:/gi),
    aiProviderNotConfigured: c(outDelta, /AI provider is not configured/gi),
    aiModelNotConfigured: c(outDelta, /AI model is not configured/gi),
    docGenerationCompleted: c(outDelta, /Document generation completed/gi),
    repoProcessingCompleted: c(outDelta, /Repository processing completed successfully/gi),
    errTails: tailChars(errDelta || "", 500),
  };
}
async function runG2IsolatedGeneration(ctx, result, meta) {
  const cond = "G2";
  ctx.activeCondition = cond;
  const ids = ["G2.1", "G2.2", "G2.3", "G2.4", "G2.5"];
  try {
    const inst = await isoEnsureMainServer(ctx, { languages: "en", condition: cond });
    const login = await isoLogin(ctx, inst);
    if (!login.ok) throw new Error(`isolated admin login failed status=${login.status} error=${login.error || "none"}`);
    ctx.g2 = { inst, repos: [], loginToken: login.token, dbPath: inst.dbPath, runs: [] };
    const runResults = [];
    for (let i = 1; i <= 3; i++) {
      const workDir = path.join(ctx.tempRoot, "g2", `run${i}`);
      await fsp.mkdir(workDir, { recursive: true });
      const archive = await isoBuildTestArchive(ctx, workDir, path.join(workDir, `fixture-r${i}.zip`));
      const repoName = `harness-g2-r${i}-${Date.now()}`;
      const outBefore = fs.existsSync(inst.outLog) ? fs.statSync(inst.outLog).size : 0;
      const errBefore = fs.existsSync(inst.errLog) ? fs.statSync(inst.errLog).size : 0;
      const cliBefore = isoCliLogSnapshot(inst.cliLogDir);
      const runStart = nowIso();
      const fd = new FormData();
      fd.append("orgName", "odw-harness");
      fd.append("repoName", repoName);
      fd.append("branchName", "main");
      fd.append("languageCode", "en");
      fd.append("isPublic", "true");
      fd.append("generateSkill", "false");
      fd.append("archive", new Blob([await fsp.readFile(archive.zipPath)], { type: "application/zip" }), `fixture-r${i}.zip`);
      const submit = await isoHttpJson(`${inst.baseUrl}/api/v1/repositories/submit-archive`, {
        method: "POST", headers: isoAuthHeaders(login.token), body: fd, timeoutMs: 30000,
      });
      if (submit.status !== 200) {
        runResults.push({ run: i, repoName, repoId: null, submitStatus: submit.status, submitError: submit.error || null, submitBodyTail: tailChars(ctx.masker.maskText(submit.text || ""), 800), startedAt: runStart, finishedAt: nowIso(), terminal: false, state: null, metrics: {}, cliFiles: [], exitFiles: [] });
        await ctx.store.writeJson(`artifacts/G2/run${i}-summary.json`, runResults[runResults.length - 1]);
        continue;
      }
      let repoId = submit.json && submit.json.id ? String(submit.json.id) : null;
      const poll = await isoWaitFor(async () => {
        const rows = isoSqliteQuery(inst.dbPath, `SELECT Id,Status,IsDeleted FROM Repositories WHERE OrgName='odw-harness' AND RepoName='${isoEscapeSql(repoName)}' LIMIT 1`).rows;
        if (!rows.length) return { done: false, state: null };
        if (!repoId) repoId = String(rows[0].Id);
        const detail = isoRepoDetail(inst.dbPath, repoId);
        const status = Number(rows[0].Status);
        return { done: status === 2 || status === 3 || Number(rows[0].IsDeleted) === 1, state: detail };
      }, { timeoutMs: 720000, intervalMs: 2000 });
      if (!repoId) {
        const row = isoSqliteQuery(inst.dbPath, `SELECT Id FROM Repositories WHERE OrgName='odw-harness' AND RepoName='${isoEscapeSql(repoName)}' LIMIT 1`).rows[0];
        if (row) repoId = String(row.Id);
      }
      const outDelta = isoReadDelta(inst.outLog, outBefore);
      const errDelta = isoReadDelta(inst.errLog, errBefore);
      const cliDelta = isoCliLogDelta(inst.cliLogDir, cliBefore);
      const metrics = { ...isoLogFailureMetrics(outDelta, errDelta), ...isoCliMetrics(cliDelta) };
      const finalState = poll && poll.state ? poll.state : isoRepoDetail(inst.dbPath, repoId);
      const record = {
        run: i, repoName, repoId, submitStatus: submit.status, submitResponse: { id: submit.json?.id ?? null },
        startedAt: runStart, finishedAt: nowIso(), terminal: Boolean(poll && poll.done),
        state: finalState, metrics,
        cliFiles: cliDelta.files, stderrFiles: cliDelta.stderrFiles, exitFiles: cliDelta.exits,
        archive: { bytes: archive.bytes, sha256: archive.sha256 },
      };
      runResults.push(record);
      ctx.g2.repos.push({ run: i, repoName, repoId, branchId: finalState.branches?.[0]?.Id || null, languageId: finalState.languages?.[0]?.Id || null });
      const art = await ctx.store.writeJson(`artifacts/G2/run${i}-summary.json`, record);
      addEvidenceEntry(result, art, "artifact");
    }
    ctx.g2.runs = runResults;
    const g21State = (r) => {
      const branches = r.state?.branches || [];
      const docsOk = Number(r.state?.docsTotal) >= 1 && Number(r.state?.docsNonEmpty) === Number(r.state?.docsTotal) && Number(r.state?.leafCatalogs) >= 1 && Number(r.state?.leafLinked) === Number(r.state?.leafCatalogs);
      const branchOk = branches.length > 0 && branches.every((b) => {
        const gs = b.GenerationStatus === null || b.GenerationStatus === undefined ? null : Number(b.GenerationStatus);
        const commitOk = typeof b.LastCommitId === "string" && b.LastCommitId.trim().length > 0;
        const processedOk = b.LastProcessedAt !== null && b.LastProcessedAt !== undefined && String(b.LastProcessedAt).trim().length > 0;
        return gs === 2 || (gs === null && commitOk && processedOk && !b.LastGenerationError);
      });
      return {
        run: r.run,
        repoStatus: r.state?.repo?.Status ?? null,
        branches: branches.map((b) => ({ generationStatus: b.GenerationStatus ?? null, lastCommitId: Boolean(b.LastCommitId), lastProcessedAt: Boolean(b.LastProcessedAt), error: b.LastGenerationError || null })),
        branchOk, docsOk,
      };
    };
    const g21States = runResults.map(g21State);
    const summarize = (r) => ({ run: r.run, status: r.state?.repo?.Status ?? null, branchGen: r.state?.branches?.map((b) => b.GenerationStatus) ?? [], docs: `${r.state?.docsNonEmpty ?? 0}/${r.state?.docsTotal ?? 0}`, linked: `${r.state?.catalogsLinked ?? 0}/${r.state?.catalogsTotal ?? 0}`, nonJson: r.metrics?.nonJson, lastReason: r.metrics?.lastStepFinishReason, errDelta: r.metrics?.errDeltaBytes });
    const all3 = runResults.length === 3 && runResults.every((r) => r.terminal && r.submitStatus === 200);
    addCheck(ctx, result, {
      id: "G2.1", status: all3 && runResults.every((r, idx) => Number(r.state?.repo?.Status) === 2 && g21States[idx].branchOk && g21States[idx].docsOk) ? "PASS" : "FAIL",
      observed: `runs=${JSON.stringify(g21States)}`,
      expected: "3 consecutive generations: Repositories.Status=2 + branch complete (GenerationStatus=2, or submit-archive path GenerationStatus=null with LastCommitId/LastProcessedAt/no error) + DocFiles/Catalogs complete",
      method: "isolated instance POST submit-archive + poll read-only sqlite; product RepositoryProcessingWorker full generation leaves Repository.Status=2 with branch GenerationStatus=null (BranchGenerationWorker sets GenerationStatus=2 only for separate branch generation)",
      failureClass: "ASSERTION_FAIL",
      evidenceRef: "artifacts/G2/run1-summary.json",
    });
    addCheck(ctx, result, {
      id: "G2.2", status: all3 && runResults.every((r) => Number(r.state?.docsTotal) >= 1 && Number(r.state?.docsNonEmpty) >= 1 && r.state.docsNonEmpty === r.state.docsTotal && Number(r.state?.leafCatalogs) >= 1 && Number(r.state?.leafLinked) === Number(r.state?.leafCatalogs)) ? "PASS" : "FAIL",
      observed: `runs=${JSON.stringify(runResults.map((r) => ({ run: r.run, docs: r.state?.docsNonEmpty, leaf: `${r.state?.leafLinked}/${r.state?.leafCatalogs}` })))}`,
      expected: "DocFiles>=1 with non-empty Content and valid leaf DocCatalog.DocFileId",
      method: "read-only sqlite DocFiles/DocCatalogs checks", failureClass: "ASSERTION_FAIL",
      evidenceRef: "artifacts/G2/run1-summary.json",
    });
    addCheck(ctx, result, {
      id: "G2.3", status: all3 && runResults.every((r) => (r.metrics?.catalogGenerationFailed || 0) === 0 && (r.metrics?.repoProcessingFailed || 0) === 0 && (r.metrics?.unhandledException || 0) === 0 && (r.metrics?.ftl || 0) === 0 && Number(r.metrics?.errDeltaBytes) === 0) ? "PASS" : "FAIL",
      observed: `runs=${JSON.stringify(runResults.map((r) => ({ run: r.run, catFail: r.metrics?.catalogGenerationFailed, repoFail: r.metrics?.repoProcessingFailed, errDelta: r.metrics?.errDeltaBytes })))}`,
      expected: "repo failure signals 0 and server.err.log delta 0",
      method: "isolated server.out/err log delta scan", failureClass: "ASSERTION_FAIL",
      evidenceRef: "artifacts/G2/run1-summary.json",
    });
    addCheck(ctx, result, {
      id: "G2.4", status: all3 && runResults.every((r) => (r.metrics?.nonJson || 0) === 0 && r.metrics?.lastStepFinishReason === "stop" && (r.metrics?.errorEvents || 0) === 0 && r.metrics?.allExitZero === true) ? "PASS" : "FAIL",
      observed: `runs=${JSON.stringify(runResults.map((r) => ({ run: r.run, nonJson: r.metrics?.nonJson, lastReason: r.metrics?.lastStepFinishReason, errorEvents: r.metrics?.errorEvents, exitCodes: r.metrics?.exitCodes })))}`,
      expected: "pass-through CLI stdout: non-JSON 0, last step_finish reason=stop, error events 0, exits 0",
      method: "pass-through CLI wrapper captures per-invocation stdout JSONL + exit files", failureClass: "ASSERTION_FAIL",
      evidenceRef: "artifacts/G2/run1-summary.json",
    });
    addCheck(ctx, result, {
      id: "G2.5", status: all3 && runResults.every((r) => (r.metrics?.aiProviderNotConfigured || 0) === 0 && (r.metrics?.aiModelNotConfigured || 0) === 0) ? "PASS" : "FAIL",
      observed: `runs=${JSON.stringify(runResults.map((r) => ({ run: r.run, providerNotConfigured: r.metrics?.aiProviderNotConfigured })))}`,
      expected: "AI provider is not configured count 0",
      method: "server log delta scan", failureClass: "ASSERTION_FAIL",
      evidenceRef: "artifacts/G2/run1-summary.json",
    });
  } catch (err) {
    const msg = ctx.masker.maskText(`G2 exception: ${err && err.message ? err.message : err}`);
    const info = err && err.isoInfo ? err.isoInfo : null;
    const art = await ctx.store.writeJson("artifacts/G2/exception.json", { error: msg, isoInfo: info });
    addEvidenceEntry(result, art, "artifact");
    isoAddMissingChecks(ctx, result, ids, err && err.precondition ? "BLOCKED" : "FAIL", msg.slice(0, 400), err && err.precondition ? "PRECONDITION_BLOCKED" : "ENVIRONMENT_ERROR", err && err.precondition ? msg.slice(0, 300) : undefined);
  } finally {
    ctx.activeCondition = null;
  }
}

function isoRepoDocSnapshot(dbPath, repoId) {
  const id = isoEscapeSql(repoId);
  return isoSqliteQuery(dbPath, `SELECT f.Id, f.BranchLanguageId, f.UpdatedAt, f.Content FROM DocFiles f JOIN BranchLanguages bl ON bl.Id=f.BranchLanguageId JOIN RepositoryBranches b ON b.Id=bl.RepositoryBranchId WHERE b.RepositoryId='${id}' AND f.IsDeleted=0 AND bl.IsDeleted=0 AND b.IsDeleted=0`).rows;
}
function isoRepoDocMaxUpdatedAt(dbPath, repoId) {
  const id = isoEscapeSql(repoId);
  const row = isoSqliteQuery(dbPath, `SELECT MAX(f.UpdatedAt) AS m FROM DocFiles f JOIN BranchLanguages bl ON bl.Id=f.BranchLanguageId JOIN RepositoryBranches b ON b.Id=bl.RepositoryBranchId WHERE b.RepositoryId='${id}' AND f.IsDeleted=0 AND bl.IsDeleted=0 AND b.IsDeleted=0`).rows[0];
  return row && row.m ? String(row.m) : null;
}
function isoHasMojibake(text) {
  const s = String(text || "");
  return s.includes("\uFFFD") || /\u00EF\u00BF\u00BD|\u00C3.|\u00C2./.test(s);
}
async function runG3IsolatedFollowups(ctx, result, meta) {
  const cond = "G3";
  ctx.activeCondition = cond;
  const ids = ["G3.1", "G3.2", "G3.3", "G3.4", "G3.5", "G3.6", "G3.7"];
  const data = { steps: {} };
  const add = (id, ok, fields) => {
    addCheck(ctx, result, {
      id, status: ok ? "PASS" : "FAIL",
      observed: fields.observed, expected: fields.expected, method: fields.method,
      command: fields.command || null, exitCode: Number.isInteger(fields.exitCode) ? fields.exitCode : null,
      evidenceRef: fields.evidenceRef || "artifacts/G3/summary.json",
      failureClass: ok ? undefined : (fields.failureClass || "ASSERTION_FAIL"),
      failureDetail: ok ? undefined : (fields.failureDetail || {}),
    });
  };
  try {
    if (!ctx.g2 || !Array.isArray(ctx.g2.repos) || ctx.g2.repos.length < 1) {
      const err = new Error("G3 requires isolated G2 repositories"); err.precondition = true; throw err;
    }
    let inst = await isoEnsureMainServer(ctx, { languages: "en", condition: cond });
    let login = await isoLogin(ctx, inst);
    if (!login.ok) throw new Error(`G3 isolated admin login failed status=${login.status}`);
    let auth = isoAuthHeaders(login.token);
    const r1 = ctx.g2.repos[0];
    const r1Row = isoSqliteQuery(inst.dbPath, `SELECT Id,OrgName,RepoName,GitUrl,Status FROM Repositories WHERE Id='${isoEscapeSql(r1.repoId)}'`).rows[0];
    if (!r1Row) throw new Error("G3 isolated G2 repository row missing");
    const outStart = fs.existsSync(inst.outLog) ? fs.statSync(inst.outLog).size : 0;
    const errStart = fs.existsSync(inst.errLog) ? fs.statSync(inst.errLog).size : 0;

    // G3.1 full regeneration
    try {
      const beforeDetail = isoRepoDetail(inst.dbPath, r1.repoId);
      const beforeMax = isoRepoDocMaxUpdatedAt(inst.dbPath, r1.repoId);
      const trig = await isoHttpJson(`${inst.baseUrl}/api/admin/repositories/${r1.repoId}/regenerate`, { method: "POST", headers: auth, timeoutMs: 30000 });
      const poll = await isoWaitFor(async () => {
        const rows = isoSqliteQuery(inst.dbPath, `SELECT Status FROM Repositories WHERE Id='${isoEscapeSql(r1.repoId)}'`).rows;
        const s = rows[0] ? Number(rows[0].Status) : -1;
        if (s === 2) return { done: true, status: s, detail: isoRepoDetail(inst.dbPath, r1.repoId), maxUpdatedAt: isoRepoDocMaxUpdatedAt(inst.dbPath, r1.repoId) };
        if (s === 3) return { done: true, status: s, detail: isoRepoDetail(inst.dbPath, r1.repoId), maxUpdatedAt: isoRepoDocMaxUpdatedAt(inst.dbPath, r1.repoId) };
        return { done: false, status: s };
      }, { timeoutMs: 600000, intervalMs: 2000 });
      const after = poll && poll.detail ? poll : { detail: isoRepoDetail(inst.dbPath, r1.repoId), maxUpdatedAt: isoRepoDocMaxUpdatedAt(inst.dbPath, r1.repoId) };
      const ok = trig.status === 200 && Boolean(trig.json && trig.json.success !== false) && poll && poll.done && Number(poll.status) === 2 && Number(after.detail.docsTotal) >= 1 && Number(after.detail.docsNonEmpty) >= 1 && Boolean(after.maxUpdatedAt) && String(after.maxUpdatedAt) > String(beforeMax || "");
      data.steps.fullRegen = { status: poll && poll.status, beforeDocs: beforeDetail.docsTotal, afterDocs: after.detail.docsTotal, beforeMax, afterMax: after.maxUpdatedAt };
      add("G3.1", ok, { observed: `http=${trig.status}, status=${poll && poll.status}, docs=${after.detail.docsTotal}/${after.detail.docsNonEmpty}, maxUpdated=${beforeMax}->${after.maxUpdatedAt}`, expected: "full regeneration Completed + docs regenerated", method: "POST /api/admin/repositories/{id}/regenerate + poll repo status + sqlite", failureClass: "ASSERTION_FAIL" });
    } catch (err) { data.steps.fullRegen = { error: String(err && err.message ? err.message : err) }; add("G3.1", false, { observed: ctx.masker.maskText(data.steps.fullRegen.error).slice(0, 400), expected: "full regeneration Completed + new docs", method: "POST regenerate + poll", failureClass: "ENVIRONMENT_ERROR" }); }

    // G3.2 single document regeneration
    try {
      const leaf = isoSqliteQuery(inst.dbPath, `SELECT c.Path, c.DocFileId FROM DocCatalogs c JOIN BranchLanguages bl ON bl.Id=c.BranchLanguageId JOIN RepositoryBranches b ON b.Id=bl.RepositoryBranchId WHERE b.RepositoryId='${isoEscapeSql(r1.repoId)}' AND bl.LanguageCode='en' AND c.IsDeleted=0 AND c.DocFileId IS NOT NULL AND c.DocFileId<>'' AND NOT EXISTS (SELECT 1 FROM DocCatalogs ch WHERE ch.IsDeleted=0 AND ch.ParentId=c.Id) LIMIT 1`).rows[0];
      if (!leaf) throw new Error("no leaf document catalog found for single-doc regen");
      const beforeDocs = isoRepoDocSnapshot(inst.dbPath, r1.repoId);
      const docBefore = beforeDocs.find((d) => d.Id === leaf.DocFileId);
      const regen = await isoHttpJson(`${inst.baseUrl}/api/admin/repositories/${r1.repoId}/documents/regenerate`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ branchId: r1.branchId, languageCode: "en", documentPath: leaf.Path }), timeoutMs: 600000 });
      const afterDocs = isoRepoDocSnapshot(inst.dbPath, r1.repoId);
      const docAfter = afterDocs.find((d) => d.Id === leaf.DocFileId) || afterDocs.find((d) => d.UpdatedAt !== beforeDocs.find((b) => b.Id === d.Id)?.UpdatedAt);
      const changedOthers = beforeDocs.filter((d) => d.Id !== leaf.DocFileId).filter((d) => { const a = afterDocs.find((x) => x.Id === d.Id); return !a || a.UpdatedAt !== d.UpdatedAt || a.Content !== d.Content; });
      const targetChanged = Boolean(docBefore && docAfter && (docAfter.UpdatedAt !== docBefore.UpdatedAt || docAfter.Content !== docBefore.Content));
      const ok = regen.status === 200 && Boolean(regen.json && regen.json.success === true) && targetChanged && changedOthers.length === 0;
      data.steps.singleDoc = { path: leaf.Path, http: regen.status, targetChanged, changedOthers: changedOthers.map((d) => d.Id) };
      add("G3.2", ok, { observed: `http=${regen.status}, success=${Boolean(regen.json && regen.json.success)}, targetChanged=${targetChanged}, otherDocsChanged=${changedOthers.length}`, expected: "single doc regenerate success, only target doc changed", method: "POST documents/regenerate + sqlite DocFiles comparison", failureClass: "ASSERTION_FAIL" });
    } catch (err) { data.steps.singleDoc = { error: String(err && err.message ? err.message : err) }; add("G3.2", false, { observed: ctx.masker.maskText(data.steps.singleDoc.error).slice(0, 400), expected: "single doc regenerate success, target only", method: "POST documents/regenerate", failureClass: "ENVIRONMENT_ERROR" }); }

    // G3.3 incremental update (modify persistent archive snapshot, trigger incremental)
    try {
      const m = /^archive::(.+)$/.exec(String(r1Row.GitUrl || ""));
      if (!m) throw new Error("r1 is not archive-backed isolated source");
      const archivePath = Buffer.from(m[1], "base64").toString("utf8");
      if (!path.resolve(archivePath).startsWith(path.resolve(ctx.tempRoot))) throw new Error("archive path outside tempRoot; refusing");
      if (!fs.existsSync(archivePath)) throw new Error(`archive source missing: ${archivePath}`);
      const work = path.join(ctx.tempRoot, "g3", "incremental");
      await fsp.rm(work, { recursive: true, force: true });
      await fsp.mkdir(work, { recursive: true });
      const extractDir = path.join(work, "extract");
      const ex = isoSyncCapture(isoPs(), ["-NoProfile", "-Command", `Expand-Archive -LiteralPath ${isoShQuote(archivePath)} -DestinationPath ${isoShQuote(extractDir)} -Force`], { timeoutMs: 60000 });
      if (ex.exitCode !== 0) throw new Error(`archive extract failed exit=${ex.exitCode}`);
      await fsp.appendFile(path.join(extractDir, "README.md"), "\n\n<!-- isolated incremental fixture change -->\n", "utf8");
      const rezip = isoSyncCapture(isoPs(), ["-NoProfile", "-Command", `Compress-Archive -Path ${isoShQuote(path.join(extractDir, "*"))} -DestinationPath ${isoShQuote(archivePath)} -Force`], { timeoutMs: 60000 });
      if (rezip.exitCode !== 0) throw new Error(`archive rezip failed exit=${rezip.exitCode}`);
      const branchBefore = isoSqliteQuery(inst.dbPath, `SELECT Id,LastCommitId FROM RepositoryBranches WHERE Id='${isoEscapeSql(r1.branchId)}'`).rows[0];
      const trigger = await isoHttpJson(`${inst.baseUrl}/api/v1/repositories/${r1.repoId}/branches/${r1.branchId}/incremental-update`, { method: "POST", headers: auth, timeoutMs: 30000 });
      const taskId = trigger.json ? (trigger.json.taskId || trigger.json.TaskId) : null;
      const poll = await isoWaitFor(async () => {
        const rows = isoSqliteQuery(inst.dbPath, `SELECT Id,Status,ErrorMessage,PreviousCommitId,TargetCommitId FROM IncrementalUpdateTasks WHERE RepositoryId='${isoEscapeSql(r1.repoId)}' AND BranchId='${isoEscapeSql(r1.branchId)}' ORDER BY CreatedAt DESC LIMIT 1`).rows;
        const row = taskId ? rows.find((x) => x.Id === taskId) || rows[0] : rows[0];
        if (!row) return { done: false };
        const s = Number(row.Status);
        return { done: s === 2 || s === 3, row, status: s };
      }, { timeoutMs: 600000, intervalMs: 2000 });
      const branchAfter = isoSqliteQuery(inst.dbPath, `SELECT Id,LastCommitId FROM RepositoryBranches WHERE Id='${isoEscapeSql(r1.branchId)}'`).rows[0];
      const advanced = Boolean(branchBefore && branchAfter && branchBefore.LastCommitId !== branchAfter.LastCommitId);
      const ok = trigger.status === 200 && poll && poll.done && Number(poll.status) === 2 && !poll.row.ErrorMessage && advanced;
      data.steps.incremental = { archivePath, http: trigger.status, taskId: taskId || poll?.row?.Id || null, status: poll?.status, lastCommitBefore: branchBefore?.LastCommitId, lastCommitAfter: branchAfter?.LastCommitId, error: poll?.row?.ErrorMessage || null };
      add("G3.3", ok, { observed: `http=${trigger.status}, taskStatus=${poll && poll.status}, error=${ctx.masker.maskText(String(poll?.row?.ErrorMessage || "none")).slice(0, 160)}, lastCommitAdvanced=${advanced}, before=${branchBefore?.LastCommitId || ""}, after=${branchAfter?.LastCommitId || ""}`, expected: "incremental update task Completed + branch LastCommitId advanced", method: "modify persistent isolated archive source + POST incremental-update + poll task", failureClass: "ASSERTION_FAIL" });
      data.steps.incrementalDetail = poll && poll.row ? poll.row : null;
    } catch (err) { data.steps.incremental = { error: String(err && err.message ? err.message : err) }; add("G3.3", false, { observed: ctx.masker.maskText(data.steps.incremental.error).slice(0, 400), expected: "incremental update Completed + LastCommitId advance", method: "isolated archive snapshot update + incremental API", failureClass: "ENVIRONMENT_ERROR" }); }

    // G3.4 mindmap
    try {
      const poll = await isoWaitFor(async () => {
        const row = isoSqliteQuery(inst.dbPath, `SELECT MindMapStatus, MindMapContent FROM BranchLanguages WHERE RepositoryBranchId='${isoEscapeSql(r1.branchId)}' AND LanguageCode='en' AND IsDeleted=0 LIMIT 1`).rows[0];
        if (!row) return { done: false };
        const s = Number(row.MindMapStatus);
        return { done: s === 2 || s === 3, row, status: s };
      }, { timeoutMs: 600000, intervalMs: 2000 });
      const content = String(poll?.row?.MindMapContent || "");
      const mindmapApi = await isoHttpJson(`${inst.baseUrl}/api/v1/repos/${encodeURIComponent(r1Row.OrgName)}/${encodeURIComponent(r1Row.RepoName)}/mindmap?branch=${encodeURIComponent("main")}&lang=en`, { timeoutMs: 10000 });
      const apiContent = String(mindmapApi.json?.content || "");
      const noMojibake = !isoHasMojibake(content) && !isoHasMojibake(apiContent);
      const ok = poll && poll.done && Number(poll.status) === 2 && content.trim().length > 0 && content.includes("#") && mindmapApi.status === 200 && apiContent.length > 0 && noMojibake;
      data.steps.mindmap = { status: poll?.status, contentLength: content.length, hasHash: content.includes("#"), apiStatus: mindmapApi.status, mojibake: !noMojibake };
      add("G3.4", ok, { observed: `status=${poll && poll.status}, chars=${content.length}, hasHash=${content.includes("#")}, api=${mindmapApi.status}, mojibake=${!noMojibake}`, expected: "mindmap Completed + non-empty content + no mojibake + public API route", method: "poll BranchLanguages + GET /api/v1/repos/{owner}/{repo}/mindmap", failureClass: "ASSERTION_FAIL" });
    } catch (err) { data.steps.mindmap = { error: String(err && err.message ? err.message : err) }; add("G3.4", false, { observed: ctx.masker.maskText(data.steps.mindmap.error).slice(0, 400), expected: "mindmap Completed + content", method: "mindmap poll/API", failureClass: "ENVIRONMENT_ERROR" }); }

    // G3.5 translation (1 target language zh) — restart isolated server with WIKI_LANGUAGES=en,zh
    try {
      const outBeforeTranslate = fs.existsSync(inst.outLog) ? fs.statSync(inst.outLog).size : 0;
      inst = await isoEnsureMainServer(ctx, { languages: "en,zh", condition: cond });
      login = await isoLogin(ctx, inst);
      if (!login.ok) throw new Error(`G3 translation restart login failed status=${login.status}`);
      auth = isoAuthHeaders(login.token);
      ctx.g2.inst = inst;
      const poll = await isoWaitFor(async () => {
        const rows = isoSqliteQuery(inst.dbPath, `SELECT Id,TargetLanguageCode,Status,ErrorMessage FROM TranslationTasks WHERE RepositoryId='${isoEscapeSql(r1.repoId)}' AND TargetLanguageCode='zh' AND IsDeleted=0 ORDER BY CreatedAt DESC LIMIT 1`).rows;
        if (!rows.length) return { done: false };
        const s = Number(rows[0].Status);
        return { done: s === 2 || s === 3, row: rows[0], status: s };
      }, { timeoutMs: 900000, intervalMs: 3000 });
      const langRow = isoSqliteQuery(inst.dbPath, `SELECT Id,LanguageCode,MindMapStatus,length(COALESCE(MindMapContent,'')) AS MindMapChars FROM BranchLanguages WHERE RepositoryBranchId='${isoEscapeSql(r1.branchId)}' AND LanguageCode='zh' AND IsDeleted=0 LIMIT 1`).rows[0];
      const targetDocs = langRow ? isoSqliteQuery(inst.dbPath, `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN Content IS NOT NULL AND TRIM(Content)<>'' THEN 1 ELSE 0 END),0) AS nonEmpty, COALESCE(SUM(CASE WHEN instr(Content, char(65533))>0 THEN 1 ELSE 0 END),0) AS bad FROM DocFiles WHERE BranchLanguageId='${isoEscapeSql(langRow.Id)}' AND IsDeleted=0`).rows[0] : null;
      const outDelta = isoReadDelta(inst.outLog, outBeforeTranslate);
      const failedMarkers = (outDelta.match(/Wiki translation failed|Failed to translate|timed out/gi) || []).length;
      const completedMarker = /Wiki translation completed/i.test(outDelta) && /Failed:\s*0/i.test(outDelta);
      const noMojibake = !targetDocs || Number(targetDocs.bad) === 0;
      const ok = poll && poll.done && Number(poll.status) === 2 && !poll.row.ErrorMessage && Boolean(langRow) && targetDocs && Number(targetDocs.nonEmpty) > 0 && noMojibake && failedMarkers === 0;
      data.steps.translation = { status: poll?.status, targetLang: Boolean(langRow), docsTotal: targetDocs?.total, docsNonEmpty: targetDocs?.nonEmpty, failedMarkers, completedMarker, mojibakeDocs: targetDocs?.bad };
      add("G3.5", ok, { observed: `taskStatus=${poll && poll.status}, targetLang=${Boolean(langRow)}, docsNonEmpty=${targetDocs?.nonEmpty ?? 0}/${targetDocs?.total ?? 0}, failedMarkers=${failedMarkers}, completedLog=${completedMarker}, mojibake=${targetDocs?.bad ?? -1}`, expected: "translation 1 language Completed + target docs non-empty + no mojibake", method: "restart isolated instance with WIKI_LANGUAGES=en,zh; poll TranslationTasks + sqlite target language docs", failureClass: "ASSERTION_FAIL" });
    } catch (err) { data.steps.translation = { error: String(err && err.message ? err.message : err) }; add("G3.5", false, { observed: ctx.masker.maskText(data.steps.translation.error).slice(0, 400), expected: "translation 1 language Completed + target docs", method: "WIKI_LANGUAGES=en,zh restart + translation poll", failureClass: "ENVIRONMENT_ERROR" }); }

    // G3.6 Graphify
    let graphifyBlocked = false;
    try {
      const trig = await isoHttpJson(`${inst.baseUrl}/api/admin/repositories/${r1.repoId}/graphify/generate`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ branchId: r1.branchId }), timeoutMs: 30000 });
      const poll = await isoWaitFor(async () => {
        const row = isoSqliteQuery(inst.dbPath, `SELECT Id,Status,ErrorMessage,OutputRoot,EntryFilePath,GraphJsonPath,ReportPath FROM GraphifyArtifacts WHERE RepositoryId='${isoEscapeSql(r1.repoId)}' AND RepositoryBranchId='${isoEscapeSql(r1.branchId)}' AND IsDeleted=0 ORDER BY CreatedAt DESC LIMIT 1`).rows[0];
        if (!row) return { done: false };
        const s = Number(row.Status);
        return { done: s === 2 || s === 3, row, status: s };
      }, { timeoutMs: 420000, intervalMs: 3000 });
      const row = poll && poll.row;
      if (poll && poll.status === 3) {
        const em = String(row.ErrorMessage || "");
        if (/graphify.*(not found|missing|not installed|unavailable)|No such file|command not found|cannot find/i.test(em)) {
          graphifyBlocked = true;
          data.steps.graphify = { blocked: true, error: em };
          addCheck(ctx, result, { id: "G3.6", status: "BLOCKED", observed: `Graphify worker failed due to missing external Graphify CLI: ${ctx.masker.maskText(em).slice(0, 240)}`, expected: "Graphify artifact Completed + files/public route", method: "POST graphify/generate + poll GraphifyArtifacts", failureClass: "PRECONDITION_BLOCKED", deferred: "Graphify CLI unavailable in isolated environment", evidenceRef: "artifacts/G3/summary.json" });
        } else {
          data.steps.graphify = { status: 3, error: em };
          add("G3.6", false, { observed: `status=3 error=${ctx.masker.maskText(em).slice(0, 240)}`, expected: "Graphify artifact Completed", method: "POST graphify/generate + poll", failureClass: "ASSERTION_FAIL" });
        }
      } else {
        const pathChecks = row ? [row.GraphJsonPath, row.ReportPath, row.EntryFilePath].map((p) => Boolean(p && fs.existsSync(p))) : [false, false, false];
        const publicGraph = await isoHttpJson(`${inst.baseUrl}/api/v1/repos/${encodeURIComponent(r1Row.OrgName)}/${encodeURIComponent(r1Row.RepoName)}/graphify?branch=main`, { timeoutMs: 10000 });
        const ok = trig.status === 200 && Boolean(trig.json && trig.json.success !== false) && poll && poll.done && Number(poll.status) === 2 && !row.ErrorMessage && pathChecks.every(Boolean) && publicGraph.status === 200;
        data.steps.graphify = { status: poll?.status, pathChecks, publicStatus: publicGraph.status, error: row?.ErrorMessage || null };
        add("G3.6", ok, { observed: `http=${trig.status}, status=${poll && poll.status}, files=${pathChecks.join(",")}, public=${publicGraph.status}`, expected: "Graphify artifact Completed + files/public route 200", method: "POST graphify/generate + poll GraphifyArtifacts + public route", failureClass: "ASSERTION_FAIL" });
      }
    } catch (err) { data.steps.graphify = { error: String(err && err.message ? err.message : err) }; add("G3.6", false, { observed: ctx.masker.maskText(data.steps.graphify.error).slice(0, 400), expected: "Graphify artifact Completed", method: "graphify trigger/poll", failureClass: "ENVIRONMENT_ERROR" }); }

    // G3.7 logs: server.err.log delta 0 + unexpected failures 0
    {
      const errEnd = fs.existsSync(inst.errLog) ? fs.statSync(inst.errLog).size : 0;
      const outDelta = isoReadDelta(inst.outLog, outStart);
      const errDeltaBytes = Math.max(0, errEnd - errStart);
      const unexpected = (outDelta.match(/Unhandled exception|\[FTL\]|Catalog generation failed|Repository processing failed/gi) || []).length;
      const ok = errDeltaBytes === 0 && unexpected === 0;
      data.steps.logs = { errDeltaBytes, unexpected };
      add("G3.7", ok, { observed: `errDeltaBytes=${errDeltaBytes}, unexpectedFailureSignals=${unexpected}`, expected: "server.err.log delta 0 + unexpected failure signals 0", method: "isolated server log delta scan during G3", failureClass: "ASSERTION_FAIL" });
    }
    data.repo = { repoId: r1.repoId, repoName: r1.repoName, branchId: r1.branchId };
    data.graphifyBlocked = graphifyBlocked;
    const art = await ctx.store.writeJson("artifacts/G3/summary.json", data);
    addEvidenceEntry(result, art, "artifact");
  } catch (err) {
    const msg = ctx.masker.maskText(`G3 exception: ${err && err.message ? err.message : err}`);
    const art = await ctx.store.writeJson("artifacts/G3/summary.json", { error: msg, ...data });
    addEvidenceEntry(result, art, "artifact");
    isoAddMissingChecks(ctx, result, ids, err && err.precondition ? "BLOCKED" : "FAIL", msg.slice(0, 400), err && err.precondition ? "PRECONDITION_BLOCKED" : "ENVIRONMENT_ERROR", err && err.precondition ? msg.slice(0, 300) : undefined);
  } finally {
    ctx.activeCondition = null;
  }
}

// ---------------------------------------------------------------------------
// Wave-2 w03 helpers: G4.4 repo-scoped SearchDoc probe (isolated only)
// ---------------------------------------------------------------------------
async function isoMcpPost(mcpUrl, body, sessionId, timeoutMs = 20000) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const r = await httpRequest(mcpUrl, { method: "POST", headers, body: JSON.stringify(body), timeoutMs });
  const messages = [];
  if (r.ok) {
    const ct = r.headers ? String(r.headers.get("content-type") || "") : "";
    if (ct.includes("text/event-stream") || /^\s*(?:event:|data:)/m.test(r.text)) {
      for (const line of r.text.split(/\r?\n/)) {
        const m = /^data:\s*(.*)$/.exec(line);
        if (m && m[1].trim() && m[1].trim() !== "[DONE]") {
          try { messages.push(JSON.parse(m[1])); } catch { /* ignore */ }
        }
      }
    } else {
      try {
        const parsed = JSON.parse(r.text);
        if (Array.isArray(parsed)) messages.push(...parsed); else messages.push(parsed);
      } catch { /* ignore */ }
    }
  }
  const sid = r.headers && r.headers.get ? r.headers.get("mcp-session-id") : null;
  return { ok: r.ok, status: r.status, error: r.error, bodyText: r.text, sessionId: sid || sessionId || "", messages };
}
function isoMcpResultText(message) {
  if (!message || !message.result) return "";
  const content = message.result.content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join("\n");
  if (message.result.structuredContent) {
    try { return JSON.stringify(message.result.structuredContent); } catch { return ""; }
  }
  return "";
}
async function runRepoScopedSearchDocProbe(ctx, result) {
  const artRel = "artifacts/G4/repo-scoped-searchdoc.json";
  let emitted = false;
  const emit = async (status, observed, extra = {}) => {
    if (emitted) return;
    emitted = true;
    const check = {
      id: "G4.4",
      status,
      observed: String(observed),
      expected: "repo-scoped SearchDoc: JSON-RPC error none, result.isError!=true, non-empty summary/document results (isolated G2 repo only)",
      method: "POST /api/mcp/{owner}/{repo} initialize + tools/list + tools/call SearchDoc on isolated instance",
      evidenceRef: artRel,
      ...(extra.command ? { command: extra.command } : {}),
      ...(Number.isInteger(extra.exitCode) ? { exitCode: extra.exitCode } : {}),
      ...(status !== "PASS" ? { failureClass: extra.failureClass || (status === "BLOCKED" ? "PRECONDITION_BLOCKED" : "ASSERTION_FAIL"), failureDetail: extra.failureDetail || {} } : {}),
      ...(extra.deferred ? { deferred: extra.deferred } : {}),
    };
    addCheck(ctx, result, check);
  };
  try {
    const repoRef = ctx.g2 && Array.isArray(ctx.g2.repos) ? ctx.g2.repos[0] : null;
    if (!repoRef || !repoRef.repoId) {
      const art = await ctx.store.writeJson(artRel, { status: "BLOCKED", reason: "isolated G2 repository missing" });
      addEvidenceEntry(result, art, "artifact");
      await emit("BLOCKED", "isolated G2 repository missing; repo-scoped SearchDoc must run on isolated instance (live SearchDoc forbidden)", { deferred: "G2 isolated repository unavailable" });
      return;
    }
    let inst = ctx.isolated && ctx.isolated.get("main");
    if (!inst || !isAliveSync(inst.pid)) {
      try {
        inst = await isoEnsureMainServer(ctx, { languages: "en", condition: "G4" });
      } catch (err) {
        const msg = ctx.masker.maskText(`isolated main server unavailable: ${err && err.message ? err.message : err}`);
        const art = await ctx.store.writeJson(artRel, { status: "BLOCKED", reason: msg });
        addEvidenceEntry(result, art, "artifact");
        await emit("BLOCKED", msg.slice(0, 380), { deferred: "isolated main server unavailable" });
        return;
      }
    }
    const repoId = String(repoRef.repoId);
    const idEsc = isoEscapeSql(repoId);
    const row = isoSqliteQuery(inst.dbPath, `SELECT Id,OrgName,RepoName FROM Repositories WHERE Id='${idEsc}'`).rows[0] || null;
    if (!row) {
      const art = await ctx.store.writeJson(artRel, { status: "BLOCKED", repoId, reason: "isolated repository row missing" });
      addEvidenceEntry(result, art, "artifact");
      await emit("BLOCKED", `isolated repository row missing for repoId=${repoId}`, { deferred: "isolated G2 repository row unavailable" });
      return;
    }
    const leaf = isoSqliteQuery(inst.dbPath, `SELECT c.Title AS Title, c.Path AS Path, f.Content AS Content FROM DocCatalogs c JOIN DocFiles f ON f.Id=c.DocFileId JOIN BranchLanguages bl ON bl.Id=c.BranchLanguageId JOIN RepositoryBranches b ON b.Id=bl.RepositoryBranchId WHERE b.RepositoryId='${idEsc}' AND bl.LanguageCode='en' AND c.IsDeleted=0 AND f.IsDeleted=0 AND bl.IsDeleted=0 AND b.IsDeleted=0 AND c.DocFileId IS NOT NULL AND TRIM(COALESCE(f.Content,''))<>'' ORDER BY c.CreatedAt ASC LIMIT 1`).rows[0] || null;
    const firstWord = (s) => { const m = /[A-Za-z0-9][A-Za-z0-9._-]{2,}/.exec(String(s || "")); return m ? m[0] : ""; };
    const query = (leaf && leaf.Title ? String(leaf.Title).trim().slice(0, 40) : "") || firstWord(leaf && leaf.Content) || "calculator";
    const mcpUrl = `${inst.baseUrl}/api/mcp/${encodeURIComponent(row.OrgName)}/${encodeURIComponent(row.RepoName)}`;
    const errBefore = fileSizeIfExists(inst.errLog);
    const outBefore = fileSizeIfExists(inst.outLog);
    const init = await isoMcpPost(mcpUrl, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "odw-acceptance", version: "1.0" } },
    }, null);
    if (!init.ok || init.status !== 200 || !init.sessionId) {
      const errAfter = fileSizeIfExists(inst.errLog);
      const art = await ctx.store.writeJson(artRel, { status: "FAIL", repo: `${row.OrgName}/${row.RepoName}`, mcpUrl, initStatus: init.status, sessionIdPresent: Boolean(init.sessionId), error: ctx.masker.maskText(init.error || ""), bodyTail: tailChars(ctx.masker.maskText(init.bodyText || ""), 1000), errDelta: Math.max(0, errAfter - errBefore) });
      addEvidenceEntry(result, art, "artifact");
      await emit("FAIL", `repo-scoped initialize failed status=${init.status} sessionIdPresent=${Boolean(init.sessionId)} err=${ctx.masker.maskText(init.error || "")}`, {
        failureDetail: { http: { url: mcpUrl, method: "POST", status: init.status, bodyExcerpt: tailChars(ctx.masker.maskText(init.bodyText || ""), 1024) }, files: [artRel], logDelta: { before: errBefore, after: errAfter } },
      });
      return;
    }
    const sid = init.sessionId;
    await isoMcpPost(mcpUrl, { jsonrpc: "2.0", method: "notifications/initialized" }, sid);
    const list = await isoMcpPost(mcpUrl, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sid);
    let toolName = "SearchDoc";
    for (const msg of list.messages) {
      if (msg && msg.result && Array.isArray(msg.result.tools)) {
        const hit = msg.result.tools.find((t) => t && String(t.name || "").toLowerCase().replace(/[_\-]/g, "") === "searchdoc");
        if (hit) { toolName = String(hit.name); break; }
      }
    }
    const call = await isoMcpPost(mcpUrl, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: toolName, arguments: { query, language: "en", maxResults: 5 } },
    }, sid, 30000);
    const callMsg = call.messages.find((m) => m && (m.result !== undefined || m.error !== undefined));
    const hasJsonRpcError = Boolean(callMsg && callMsg.error);
    const isErrorFlag = Boolean(callMsg && callMsg.result && callMsg.result.isError === true);
    const text = isoMcpResultText(callMsg);
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* non-json tool text */ }
    const results = parsed && Array.isArray(parsed.results) ? parsed.results : [];
    const summaryText = parsed && typeof parsed.summary === "string" ? parsed.summary.trim() : "";
    const parsedError = Boolean(parsed && parsed.error === true);
    const nonEmpty = results.length > 0 || summaryText.length > 0;
    const errAfter = fileSizeIfExists(inst.errLog);
    const errDelta = Math.max(0, errAfter - errBefore);
    const statuses = [init.status, list.status, call.status];
    const unexpected5xx = statuses.filter((s) => Number(s) >= 500).length;
    const ok = Boolean(call.ok) && call.status === 200 && Boolean(callMsg) && !hasJsonRpcError && !isErrorFlag && Boolean(parsed) && !parsedError && nonEmpty && errDelta === 0 && unexpected5xx === 0;
    const art = await ctx.store.writeJson(artRel, {
      status: ok ? "PASS" : "FAIL",
      repo: `${row.OrgName}/${row.RepoName}`, repoId, mcpUrl, query, toolName,
      initStatus: init.status, sessionIdPresent: Boolean(sid), listStatus: list.status, toolCount: (list.messages || []).reduce((n, m) => n + (m && m.result && Array.isArray(m.result.tools) ? m.result.tools.length : 0), 0),
      callStatus: call.status, callOk: Boolean(call.ok), hasJsonRpcError, isErrorFlag, parsedError, resultCount: results.length, summaryChars: summaryText.length,
      resultExcerpt: tailChars(text, 1200), jsonRpcError: callMsg && callMsg.error ? callMsg.error : null,
      errBefore, errAfter, errDelta, unexpected5xx, leafPath: leaf ? leaf.Path : null,
    });
    addEvidenceEntry(result, art, "artifact");
    await emit(ok ? "PASS" : "FAIL", `http=${call.status}, tool=${toolName}, query=${query}, jsonRpcError=${hasJsonRpcError}, isError=${isErrorFlag}, parsedError=${parsedError}, results=${results.length}, summaryChars=${summaryText.length}, errDelta=${errDelta}, unexpected5xx=${unexpected5xx}`, {
      failureDetail: { http: { url: mcpUrl, method: "POST", status: call.status, bodyExcerpt: tailChars(ctx.masker.maskText(call.bodyText || text), 1024) }, db: { repoId, leafPath: leaf ? leaf.Path : null }, files: [artRel], logDelta: { before: errBefore, after: errAfter } },
    });
  } catch (err) {
    const msg = ctx.masker.maskText(`G4.4 exception: ${err && err.message ? err.message : err}`);
    try {
      const art = await ctx.store.writeJson(artRel, { status: "FAIL", error: msg });
      addEvidenceEntry(result, art, "artifact");
    } catch { /* ignore */ }
    await emit("FAIL", msg.slice(0, 420), { failureClass: "ENVIRONMENT_ERROR", failureDetail: { stderrTail: msg, files: [artRel] } });
  }
}


// ---------------------------------------------------------------------------
// Wave-2 w03 helpers: G6 isolated delete cleanup
// ---------------------------------------------------------------------------
function isoSanitizePathComponent(value) {
  return String(value ?? "").replace(/[\\/]/g, "_").replace(/\.\./g, "_").trim();
}
function isoDecodeArchivePath(gitUrl) {
  const m = /^archive::(.+)$/.exec(String(gitUrl || ""));
  if (!m) return null;
  try { return Buffer.from(m[1], "base64").toString("utf8"); } catch { return null; }
}
function isoRepoWorkspacePath(reposDir, org, repo) {
  return path.join(reposDir, isoSanitizePathComponent(org), isoSanitizePathComponent(repo));
}
function isoActiveArchivePaths(dbPath) {
  const out = new Set();
  const rows = isoSqliteQuery(dbPath, "SELECT GitUrl FROM Repositories WHERE IsDeleted=0").rows || [];
  for (const row of rows) {
    const p = isoDecodeArchivePath(row.GitUrl);
    if (p) out.add(normalizeSlashes(path.resolve(p)).toLowerCase());
  }
  return out;
}
function isoResidueForRepos(reposDir, dbPath, targets = []) {
  const residue = [];
  const exists = (p) => { try { return Boolean(p) && fs.existsSync(p); } catch { return false; } };
  for (const t of targets) {
    const org = isoSanitizePathComponent(t.orgName);
    const repo = isoSanitizePathComponent(t.repoName);
    if (org && repo) {
      const ws = path.join(reposDir, org, repo);
      if (exists(ws)) residue.push(`workspace:${org}/${repo}`);
    }
    const archivePath = t.archivePath || isoDecodeArchivePath(t.gitUrl || "");
    if (archivePath && exists(archivePath)) residue.push(`upload:${path.basename(archivePath)}`);
  }
  const uploadsRoot = path.join(reposDir, "_uploads");
  if (exists(uploadsRoot)) {
    const activeArchives = isoActiveArchivePaths(dbPath);
    const files = [];
    const walk = (dir) => {
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) files.push(full);
      }
    };
    walk(uploadsRoot);
    for (const f of files) {
      const key = normalizeSlashes(path.resolve(f)).toLowerCase();
      if (!activeArchives.has(key)) residue.push(`upload:${path.basename(f)}`);
    }
  }
  if (exists(reposDir)) {
    let activeKeys = new Set();
    try {
      const rows = isoSqliteQuery(dbPath, "SELECT OrgName,RepoName FROM Repositories WHERE IsDeleted=0").rows || [];
      activeKeys = new Set(rows.map((r) => `${isoSanitizePathComponent(r.OrgName).toLowerCase()}/${isoSanitizePathComponent(r.RepoName).toLowerCase()}`));
    } catch { /* ignore */ }
    let top = [];
    try { top = fs.readdirSync(reposDir, { withFileTypes: true }); } catch { /* ignore */ }
    for (const d1 of top) {
      if (!d1.isDirectory() || d1.name === "_uploads") continue;
      let subs = [];
      try { subs = fs.readdirSync(path.join(reposDir, d1.name), { withFileTypes: true }); } catch { /* ignore */ }
      for (const d2 of subs) {
        if (!d2.isDirectory()) continue;
        const key = `${d1.name.toLowerCase()}/${d2.name.toLowerCase()}`;
        if (!activeKeys.has(key)) {
          const label = `workspace:${d1.name}/${d2.name}`;
          if (!residue.includes(label)) residue.push(label);
        }
      }
    }
  }
  return [...new Set(residue)];
}
async function isoWaitPathGone(targetPath, timeoutMs = 15000, intervalMs = 250) {
  if (!targetPath) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (!fs.existsSync(targetPath)) return true; } catch { return true; }
    await sleep(intervalMs);
  }
  try { return !fs.existsSync(targetPath); } catch { return true; }
}
async function isoWaitFileExists(filePath, timeoutMs = 10000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if (fs.existsSync(filePath)) return true; } catch { /* ignore */ }
    await sleep(intervalMs);
  }
  try { return fs.existsSync(filePath); } catch { return false; }
}
function isoStartFileLock(ctx, lockPath, readyFile, releaseFile) {
  const script = [
    "$ErrorActionPreference='Stop'",
    `$fs=[System.IO.File]::Open(${isoShQuote(lockPath)},[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::None)` ,
    `Set-Content -LiteralPath ${isoShQuote(readyFile)} -Value 'locked' -Encoding ASCII` ,
    "$deadline=(Get-Date).AddSeconds(90)",
    `while (-not (Test-Path -LiteralPath ${isoShQuote(releaseFile)}) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }` ,
    "try { $fs.Dispose() } catch { }",
  ].join("; ");
  const child = spawn(isoPs(), ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", windowsHide: true });
  const entry = ctx.tracker.track(child, { condition: "G6", check: "G6.3-lock", label: "g6-lock-holder" });
  return { child, entry };
}
async function runG6IsolatedDeleteCleanup(ctx, result, meta) {
  const cond = "G6";
  ctx.activeCondition = cond;
  const ids = ["G6.1", "G6.2", "G6.3", "G6.4", "G6.5"];
  const artRel = "artifacts/G6/delete-cleanup.json";
  const state = { steps: {}, targets: [], residue: [], logs: {} };
  let lockHandle = null;
  let releaseFile = null;
  let lockCtrlDir = null;
  const emit = (id, status, fields) => {
    addCheck(ctx, result, {
      id,
      status,
      observed: String(fields.observed ?? "(not recorded)"),
      expected: String(fields.expected ?? ""),
      method: String(fields.method ?? ""),
      evidenceRef: artRel,
      command: fields.command ?? null,
      exitCode: Number.isInteger(fields.exitCode) ? fields.exitCode : null,
      ...(status === "FAIL" || status === "BLOCKED" ? { failureClass: fields.failureClass || (status === "BLOCKED" ? "PRECONDITION_BLOCKED" : "ASSERTION_FAIL"), failureDetail: fields.failureDetail || {} } : {}),
      ...(fields.deferred ? { deferred: fields.deferred } : {}),
    });
  };
  try {
    const g2Repos = ctx.g2 && Array.isArray(ctx.g2.repos) ? ctx.g2.repos.filter((r) => r && r.repoId) : [];
    if (g2Repos.length === 0) {
      const err = new Error("G6 requires isolated G2 repositories");
      err.precondition = true;
      throw err;
    }
    let inst = ctx.isolated && ctx.isolated.get("main");
    if (!inst || !isAliveSync(inst.pid)) {
      inst = await isoEnsureMainServer(ctx, { languages: "en", condition: cond });
    }
    const login = await isoLogin(ctx, inst);
    if (!login.ok) {
      const err = new Error(`G6 isolated admin login failed status=${login.status} error=${login.error || "none"}`);
      err.precondition = true;
      throw err;
    }
    const auth = isoAuthHeaders(login.token);
    const reposDir = inst.reposDir;
    const dbPath = inst.dbPath;
    const outLog = inst.outLog;
    const errLog = inst.errLog;
    const offsets = () => ({ out: fileSizeIfExists(outLog), err: fileSizeIfExists(errLog) });
    const logAll = (before) => isoReadDelta(outLog, before.out) + "\n" + isoReadDelta(errLog, before.err);
    const successLogs = [];
    const targets = [];
    for (const ref of g2Repos) {
      const refEsc = isoEscapeSql(ref.repoId);
      const row = isoSqliteQuery(dbPath, `SELECT Id,OrgName,RepoName,GitUrl,Status,IsDeleted FROM Repositories WHERE Id='${refEsc}'`).rows[0] || null;
      if (!row) continue;
      targets.push({
        repoId: String(row.Id),
        orgName: String(row.OrgName),
        repoName: String(row.RepoName),
        gitUrl: String(row.GitUrl || ""),
        archivePath: isoDecodeArchivePath(row.GitUrl),
        workspacePath: isoRepoWorkspacePath(reposDir, row.OrgName, row.RepoName),
      });
    }
    state.targets = targets;
    if (targets.length === 0) {
      const err = new Error("G6 isolated G2 repository rows missing");
      err.precondition = true;
      throw err;
    }
    const single = targets[0];
    const lockTarget = targets[1] || null;
    const batchTargets = targets.slice(2);
    const deleteOne = async (target) => isoHttpJson(`${inst.baseUrl}/api/admin/repositories/${encodeURIComponent(target.repoId)}`, { method: "DELETE", headers: auth, timeoutMs: 30000 });

    // G6.1 single DELETE + soft-delete + active 0 + workspace/upload cleanup
    const singleLogStart = offsets();
    try {
      const before = {
        workspaceExists: fs.existsSync(single.workspacePath),
        archiveExists: single.archivePath ? fs.existsSync(single.archivePath) : false,
      };
      const del = await deleteOne(single);
      const wsGone = await isoWaitPathGone(single.workspacePath, 15000);
      const archGone = single.archivePath ? await isoWaitPathGone(single.archivePath, 15000) : true;
      const idEsc = isoEscapeSql(single.repoId);
      const repoRow = isoSqliteQuery(dbPath, `SELECT IsDeleted FROM Repositories WHERE Id='${idEsc}'`).rows[0] || null;
      const activeRepo = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM Repositories WHERE Id='${idEsc}' AND IsDeleted=0`).rows[0]?.n || 0);
      const activeBranches = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM RepositoryBranches WHERE RepositoryId='${idEsc}' AND IsDeleted=0`).rows[0]?.n || 0);
      const activeDocs = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM DocFiles f JOIN BranchLanguages bl ON bl.Id=f.BranchLanguageId JOIN RepositoryBranches b ON b.Id=bl.RepositoryBranchId WHERE b.RepositoryId='${idEsc}' AND f.IsDeleted=0 AND bl.IsDeleted=0 AND b.IsDeleted=0`).rows[0]?.n || 0);
      const activeCatalogs = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM DocCatalogs c JOIN BranchLanguages bl ON bl.Id=c.BranchLanguageId JOIN RepositoryBranches b ON b.Id=bl.RepositoryBranchId WHERE b.RepositoryId='${idEsc}' AND c.IsDeleted=0 AND bl.IsDeleted=0 AND b.IsDeleted=0`).rows[0]?.n || 0);
      const activeTasks = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM TranslationTasks WHERE RepositoryId='${idEsc}' AND IsDeleted=0`).rows[0]?.n || 0);
      const activeArtifacts = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM GraphifyArtifacts WHERE RepositoryId='${idEsc}' AND IsDeleted=0`).rows[0]?.n || 0);
      const softDeleted = Boolean(repoRow && Number(repoRow.IsDeleted) === 1);
      const ok = del.status === 200 && Boolean(del.json && del.json.success !== false) && softDeleted && activeRepo === 0 && activeBranches === 0 && activeDocs === 0 && activeCatalogs === 0 && activeTasks === 0 && activeArtifacts === 0 && wsGone && archGone;
      state.steps.single = { ok, http: del.status, softDeleted, activeRepo, activeBranches, activeDocs, activeCatalogs, activeTasks, activeArtifacts, wsGone, archGone, before, bodyTail: tailChars(ctx.masker.maskText(del.text || ""), 500) };
      emit("G6.1", ok ? "PASS" : "FAIL", {
        observed: `http=${del.status}, softDeleted=${softDeleted}, activeRepo=${activeRepo}, branch=${activeBranches}, docs=${activeDocs}, catalogs=${activeCatalogs}, tasks=${activeTasks}, artifacts=${activeArtifacts}, workspaceGone=${wsGone}, archiveGone=${archGone}`,
        expected: "single DELETE 200 + active 0 + repo IsDeleted=1 + branch/doc/task/artifact cleanup + workspace/upload removed",
        method: "DELETE /api/admin/repositories/{id} + read-only sqlite + isolated workspace/upload absence",
        failureDetail: { http: { url: `${inst.baseUrl}/api/admin/repositories/${single.repoId}`, method: "DELETE", status: del.status, bodyExcerpt: tailChars(ctx.masker.maskText(del.text || ""), 1024) }, db: state.steps.single, files: [single.workspacePath, single.archivePath].filter(Boolean) },
      });
    } catch (err) {
      const msg = ctx.masker.maskText(`G6.1 exception: ${err && err.message ? err.message : err}`);
      state.steps.single = { ok: false, error: msg };
      emit("G6.1", "FAIL", { observed: msg.slice(0, 400), expected: "single DELETE 200 + cleanup", method: "DELETE /api/admin/repositories/{id}", failureClass: "ENVIRONMENT_ERROR", failureDetail: { stderrTail: msg } });
    }
    successLogs.push({ label: "single", delta: logAll(singleLogStart) });

    // G6.3 locked workspace file -> non-2xx + cause log -> release + retry 200
    if (!lockTarget) {
      emit("G6.3", "BLOCKED", {
        observed: "second isolated G2 repository missing for lock-failure probe",
        expected: "locked workspace DELETE non-2xx + cause log + retry 200 after release",
        method: "exclusive file lock + DELETE + log delta + retry",
        deferred: "insufficient isolated G2 repositories",
      });
    } else {
      try {
        const branch = isoSqliteQuery(dbPath, `SELECT BranchName FROM RepositoryBranches WHERE RepositoryId='${isoEscapeSql(lockTarget.repoId)}' AND IsDeleted=0 ORDER BY CreatedAt ASC LIMIT 1`).rows[0] || null;
        const branchName = branch && branch.BranchName ? String(branch.BranchName) : "main";
        const treeDir = path.join(lockTarget.workspacePath, "branches", isoSanitizePathComponent(branchName), "tree");
        await fsp.mkdir(treeDir, { recursive: true });
        const lockFile = path.join(treeDir, "harness-lock.txt");
        await fsp.writeFile(lockFile, `harness lock ${Date.now()}\n`, "utf8");
        lockCtrlDir = path.join(ctx.tempRoot, "g6", `lock-${Date.now()}`);
        await fsp.mkdir(lockCtrlDir, { recursive: true });
        const readyFile = path.join(lockCtrlDir, "lock.ready");
        releaseFile = path.join(lockCtrlDir, "lock.release");
        const lockLogBefore = offsets();
        lockHandle = isoStartFileLock(ctx, lockFile, readyFile, releaseFile);
        const lockReady = await isoWaitFileExists(readyFile, 10000);
        if (!lockReady) throw new Error("lock holder did not signal ready");
        const del1 = await deleteOne(lockTarget);
        const lockedStillActive = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM Repositories WHERE Id='${isoEscapeSql(lockTarget.repoId)}' AND IsDeleted=0`).rows[0]?.n || 0) === 1;
        let newLog = "";
        let hasErr = false;
        let mentions = false;
        const logDeadline = Date.now() + 15000;
        while (Date.now() < logDeadline) {
          newLog = logAll(lockLogBefore);
          hasErr = /\[(ERR|FTL)\]|\[[^\]]*\s(ERR|FTL)\]|Unhandled exception/i.test(newLog);
          mentions = newLog.toLowerCase().includes(String(lockTarget.repoId).toLowerCase()) || /Failed to delete|Failed to clean up|IOException|being used by another process|RepositoryId/i.test(newLog);
          if (hasErr && mentions) break;
          await sleep(400);
        }
        try { await fsp.writeFile(releaseFile, "release", "utf8"); } catch { /* ignore */ }
        const releaseDeadline = Date.now() + 5000;
        while (Date.now() < releaseDeadline && lockHandle && isAliveSync(lockHandle.child.pid)) await sleep(100);
        if (lockHandle && isAliveSync(lockHandle.child.pid)) {
          try { await ctx.tracker.terminateEntry(lockHandle.entry, { force: true }); } catch { /* ignore */ }
        }
        lockHandle = null;
        const del2 = await deleteOne(lockTarget);
        const wsGone2 = await isoWaitPathGone(lockTarget.workspacePath, 15000);
        const archGone2 = lockTarget.archivePath ? await isoWaitPathGone(lockTarget.archivePath, 15000) : true;
        const repoRow2 = isoSqliteQuery(dbPath, `SELECT IsDeleted FROM Repositories WHERE Id='${isoEscapeSql(lockTarget.repoId)}'`).rows[0] || null;
        const softDeleted2 = Boolean(repoRow2 && Number(repoRow2.IsDeleted) === 1);
        const del1Non2xx = Number(del1.status) >= 400 && Number(del1.status) < 600;
        const ok = del1Non2xx && hasErr && mentions && lockedStillActive && del2.status === 200 && Boolean(del2.json && del2.json.success !== false) && softDeleted2 && wsGone2 && archGone2;
        state.steps.lock = { ok, lockReady, del1Status: del1.status, del1Non2xx, lockedStillActive, del1BodyTail: tailChars(ctx.masker.maskText(del1.text || ""), 400), hasErr, mentions, logTail: tailChars(ctx.masker.maskText(newLog), 900), del2Status: del2.status, softDeleted2, wsGone2, archGone2 };
        state.logs.lockFailure = tailChars(ctx.masker.maskText(newLog), 1500);
        emit("G6.3", ok ? "PASS" : "FAIL", {
          observed: `lockedDeleteStatus=${del1.status}, lockedStillActive=${lockedStillActive}, errSignal=${hasErr}, causeMentioned=${mentions}, retryStatus=${del2.status}, softDeleted=${softDeleted2}, workspaceGone=${wsGone2}, archiveGone=${archGone2}`,
          expected: "exclusive workspace lock makes DELETE non-2xx, server logs error with repo id/cause, release then retry DELETE 200 + cleanup",
          method: "PowerShell FileShare.None lock + DELETE + server log delta scan + release + retry DELETE",
          failureDetail: { http: { url: `${inst.baseUrl}/api/admin/repositories/${lockTarget.repoId}`, method: "DELETE", status: del1.status, bodyExcerpt: tailChars(ctx.masker.maskText(del1.text || ""), 1024) }, db: state.steps.lock, logDelta: { lockLogBefore, textTail: tailChars(ctx.masker.maskText(newLog), 1500) } },
        });
      } catch (err) {
        const msg = ctx.masker.maskText(`G6.3 exception: ${err && err.message ? err.message : err}`);
        state.steps.lock = { ...(state.steps.lock || {}), ok: false, error: msg };
        emit("G6.3", "FAIL", { observed: msg.slice(0, 400), expected: "locked DELETE non-2xx + cause log + retry 200", method: "lock + DELETE + log + retry", failureClass: "ENVIRONMENT_ERROR", failureDetail: { stderrTail: msg } });
      } finally {
        if (releaseFile) { try { await fsp.writeFile(releaseFile, "release", "utf8"); } catch { /* ignore */ } }
        if (lockHandle) {
          try { await ctx.tracker.terminateEntry(lockHandle.entry, { force: true }); } catch { /* ignore */ }
          lockHandle = null;
        }
      }
    }

    // G6.4 batch DELETE (explicit --skip-batch-delete is recorded as SKIP, never PASS)
    if (ctx.opts.skipBatchDelete) {
      state.steps.batch = { skipped: true, reason: "--skip-batch-delete" };
      emit("G6.4", "SKIP", {
        observed: "--skip-batch-delete specified; batch DELETE not executed",
        expected: "batch DELETE 200 + workspace/upload cleanup + residue 0",
        method: "batch delete skipped by explicit flag",
        deferred: "batch delete excluded by --skip-batch-delete flag",
      });
    } else if (batchTargets.length === 0) {
      emit("G6.4", "BLOCKED", {
        observed: "no remaining isolated G2 repository for batch delete probe",
        expected: "batch DELETE 200 + workspace/upload cleanup + residue 0",
        method: "POST /api/admin/repositories/batch/delete",
        deferred: "insufficient isolated G2 repositories",
      });
    } else {
      const batchLogStart = offsets();
      try {
        const batchIds = batchTargets.map((t) => t.repoId);
        const batch = await isoHttpJson(`${inst.baseUrl}/api/admin/repositories/batch/delete`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ ids: batchIds }),
          timeoutMs: 60000,
        });
        const wsGone = [];
        const archGone = [];
        for (const t of batchTargets) wsGone.push(await isoWaitPathGone(t.workspacePath, 15000));
        for (const t of batchTargets) archGone.push(t.archivePath ? await isoWaitPathGone(t.archivePath, 15000) : true);
        const dbDetails = [];
        let activeRemaining = 0;
        let softDeletedAll = true;
        for (const t of batchTargets) {
          const esc = isoEscapeSql(t.repoId);
          const row = isoSqliteQuery(dbPath, `SELECT IsDeleted FROM Repositories WHERE Id='${esc}'`).rows[0] || null;
          const isDeleted = row ? Number(row.IsDeleted) : null;
          if (!row || isDeleted !== 1) softDeletedAll = false;
          const activeRepo = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM Repositories WHERE Id='${esc}' AND IsDeleted=0`).rows[0]?.n || 0);
          const activeBranches = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM RepositoryBranches WHERE RepositoryId='${esc}' AND IsDeleted=0`).rows[0]?.n || 0);
          const activeDocs = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM DocFiles f JOIN BranchLanguages bl ON bl.Id=f.BranchLanguageId JOIN RepositoryBranches b ON b.Id=bl.RepositoryBranchId WHERE b.RepositoryId='${esc}' AND f.IsDeleted=0 AND bl.IsDeleted=0 AND b.IsDeleted=0`).rows[0]?.n || 0);
          const activeCatalogs = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM DocCatalogs c JOIN BranchLanguages bl ON bl.Id=c.BranchLanguageId JOIN RepositoryBranches b ON b.Id=bl.RepositoryBranchId WHERE b.RepositoryId='${esc}' AND c.IsDeleted=0 AND bl.IsDeleted=0 AND b.IsDeleted=0`).rows[0]?.n || 0);
          const activeTasks = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM TranslationTasks WHERE RepositoryId='${esc}' AND IsDeleted=0`).rows[0]?.n || 0);
          const activeArtifacts = Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM GraphifyArtifacts WHERE RepositoryId='${esc}' AND IsDeleted=0`).rows[0]?.n || 0);
          activeRemaining += activeRepo + activeBranches + activeDocs + activeCatalogs + activeTasks + activeArtifacts;
          dbDetails.push({ repoId: t.repoId, isDeleted, activeRepo, activeBranches, activeDocs, activeCatalogs, activeTasks, activeArtifacts });
        }
        const residue = isoResidueForRepos(reposDir, dbPath, targets);
        const counts = batch.json && batch.json.data ? { totalCount: batch.json.data.totalCount, successCount: batch.json.data.successCount, failedCount: batch.json.data.failedCount, failedIds: batch.json.data.failedIds || [] } : null;
        const ok = batch.status === 200 && Boolean(batch.json && batch.json.success === true) && activeRemaining === 0 && softDeletedAll && wsGone.every(Boolean) && archGone.every(Boolean) && residue.length === 0 && (!counts || counts.successCount === batchIds.length);
        state.steps.batch = { ok, http: batch.status, counts, wsGone, archGone, dbDetails, residue: batchTargets.length ? isoResidueForRepos(reposDir, dbPath, batchTargets) : [], bodyTail: tailChars(ctx.masker.maskText(batch.text || ""), 500) };
        successLogs.push({ label: "batch", delta: logAll(batchLogStart) });
        emit("G6.4", ok ? "PASS" : "FAIL", {
          observed: `http=${batch.status}, successCount=${counts ? counts.successCount : "missing"}, failedCount=${counts ? counts.failedCount : "missing"}, activeRemaining=${activeRemaining}, softDeletedAll=${softDeletedAll}, workspaceGone=${wsGone.every(Boolean)}, archiveGone=${archGone.every(Boolean)}, residue=${residue.length}`,
          expected: "batch DELETE 200 + active 0 + workspace/upload cleanup + residue 0",
          method: "POST /api/admin/repositories/batch/delete + read-only sqlite + residue scan without pre-cleanup",
          failureDetail: { http: { url: `${inst.baseUrl}/api/admin/repositories/batch/delete`, method: "POST", status: batch.status, bodyExcerpt: tailChars(ctx.masker.maskText(batch.text || ""), 1024) }, db: { dbDetails, activeRemaining }, files: residue },
        });
      } catch (err) {
        const msg = ctx.masker.maskText(`G6.4 exception: ${err && err.message ? err.message : err}`);
        state.steps.batch = { ok: false, error: msg };
        emit("G6.4", "FAIL", { observed: msg.slice(0, 400), expected: "batch DELETE 200 + cleanup + residue 0", method: "POST batch/delete", failureClass: "ENVIRONMENT_ERROR", failureDetail: { stderrTail: msg } });
      }
    }

    // G6.2 residue list collected BEFORE any empty-dir cleanup
    const finalResidue = isoResidueForRepos(reposDir, dbPath, targets);
    const activeTargets = targets.filter((t) => Number(isoSqliteQuery(dbPath, `SELECT COUNT(*) AS n FROM Repositories WHERE Id='${isoEscapeSql(t.repoId)}' AND IsDeleted=0`).rows[0]?.n || 0) > 0).map((t) => t.repoId);
    state.residue = finalResidue;
    state.activeTargetsAfter = activeTargets;
    emit("G6.2", finalResidue.length === 0 ? "PASS" : "FAIL", {
      observed: `residueCount=${finalResidue.length}, residue=${finalResidue.join(",") || "none"}, activeTargets=${activeTargets.length}`,
      expected: "residue list collected before empty-dir cleanup is 0 (deleted workspace/upload archive/orphan uploads)",
      method: "filesystem residue scan (no cleanup) + read-only sqlite active archive comparison",
      failureDetail: { files: finalResidue, db: { activeTargets } },
    });

    // G6.5 success paths unexpected ERR/FTL 0
    const errPattern = /\[(ERR|FTL)\]|\[[^\]]*\s(ERR|FTL)\]|Unhandled exception/i;
    const windows = successLogs.map((s) => ({ label: s.label, hits: (s.delta.match(errPattern) || []).length, tail: tailChars(ctx.masker.maskText(s.delta), 600) }));
    const unexpected = windows.reduce((n, w) => n + w.hits, 0);
    state.logs.successWindows = windows;
    emit("G6.5", unexpected === 0 ? "PASS" : "FAIL", {
      observed: `successPathUnexpectedErrFtl=${unexpected}, windows=${JSON.stringify(windows.map((w) => ({ label: w.label, hits: w.hits })))}`,
      expected: "successful single/batch DELETE paths emit no unexpected [ERR]/[FTL]/Unhandled exception",
      method: "server.out.log/server.err.log delta scan on success-path windows",
      failureDetail: { logDelta: windows },
    });
  } catch (err) {
    const msg = ctx.masker.maskText(`G6 exception: ${err && err.message ? err.message : err}`);
    state.exception = msg;
    const status = err && err.precondition ? "BLOCKED" : "FAIL";
    const missing = ids.filter((id) => !result.checks.some((c) => c.id === id));
    isoAddMissingChecks(ctx, result, missing, status, msg.slice(0, 420), status === "BLOCKED" ? "PRECONDITION_BLOCKED" : "ENVIRONMENT_ERROR", status === "BLOCKED" ? msg.slice(0, 300) : undefined);
  } finally {
    if (releaseFile) { try { await fsp.writeFile(releaseFile, "release", "utf8"); } catch { /* ignore */ } }
    if (lockHandle) { try { await ctx.tracker.terminateEntry(lockHandle.entry, { force: true }); } catch { /* ignore */ } lockHandle = null; }
    if (lockCtrlDir) { try { await fsp.rm(lockCtrlDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    try {
      const art = await ctx.store.writeJson(artRel, state);
      addEvidenceEntry(result, art, "artifact");
    } catch { /* ignore artifact write failure */ }
    ctx.activeCondition = null;
  }
}


// ---------------------------------------------------------------------------
// Wave-2 w03 helpers: G8 isolated fail-closed fault injections
// ---------------------------------------------------------------------------
function isoAiBindingSignature(dbPath) {
  const providers = isoSqliteQuery(dbPath, "SELECT Id,Name,ProviderType,IsActive,IsDeleted FROM AiProviderConfigs ORDER BY Id");
  const models = isoSqliteQuery(dbPath, "SELECT Id,ProviderId,ModelId,ProviderType,IsActive,IsDeleted FROM AiModelConfigs ORDER BY Id");
  const settings = isoSqliteQuery(dbPath, "SELECT Key,Value FROM SystemSettings WHERE Key IN ('WIKI_CATALOG_PROVIDER_ID','WIKI_CATALOG_MODEL_ID','WIKI_CONTENT_PROVIDER_ID','WIKI_CONTENT_MODEL_ID','WIKI_TRANSLATION_PROVIDER_ID','WIKI_TRANSLATION_MODEL_ID','GRAPHIFY_PROVIDER_ID','GRAPHIFY_MODEL_ID') AND IsDeleted=0 ORDER BY Key");
  const errors = [providers.error, models.error, settings.error].filter(Boolean);
  if (errors.length) return { ok: false, error: errors.join("; "), signature: null, providers: [], models: [], settings: [] };
  const signature = JSON.stringify({ providers: providers.rows, models: models.rows, settings: settings.rows });
  return { ok: true, error: null, signature, providers: providers.rows, models: models.rows, settings: settings.rows };
}
function isoG8ExplicitError(text) {
  return /Unsupported AI provider type|Refusing to fall back|Unable to resolve a valid AI model|preserving the binding|binding missing|AI provider is not configured|AI model is not configured|not found for provider|is not available|InvalidOperationException|Application terminated unexpectedly|\[FTL\]|FATAL|Readiness check failed/i.test(String(text || ""));
}
function isoG8DefaultSecretLiterals() {
  const verifyPath = path.join(REPO_ROOT, "scripts", "verify-opendeepwiki-agent.ps1");
  try {
    const txt = fs.readFileSync(verifyPath, "utf8");
    const out = [];
    for (const m of txt.matchAll(/\$script:Default(?:Old|Upstream)Secret\s*=\s*'([^']+)'/g)) out.push(m[1]);
    return out;
  } catch { return []; }
}
function isoG8ScanDefaultSecretLiterals(filePaths, outputs = []) {
  const literals = isoG8DefaultSecretLiterals();
  const hits = [];
  const texts = [];
  for (const fp of filePaths) {
    if (!fp) continue;
    try { if (fs.existsSync(fp)) texts.push({ label: normalizeSlashes(fp), text: fs.readFileSync(fp, "utf8") }); } catch { /* ignore */ }
  }
  outputs.forEach((t, i) => texts.push({ label: `output-${i}`, text: String(t || "") }));
  for (const lit of literals) {
    for (const t of texts) if (t.text.includes(lit)) hits.push({ literalLength: lit.length, source: t.label });
  }
  return { literalCount: literals.length, hits };
}
async function isoG8ConfigProbe(ctx) {
  const key = "g8-config";
  const specBase = { sourceInstallDir: ctx.g1 && ctx.g1.installDir ? ctx.g1.installDir : undefined, condition: "G8" };
  try {
    const baselineInst = await isoStartServer(ctx, key, { ...specBase, startTimeoutMs: 120000 });
    const dir = baselineInst.dir;
    const dbPath = baselineInst.dbPath;
    const outLog = baselineInst.outLog;
    const errLog = baselineInst.errLog;
    const sigBefore = isoAiBindingSignature(dbPath);
    await isoStopServer(ctx, baselineInst);
    const outStart = fileSizeIfExists(outLog);
    const errStart = fileSizeIfExists(errLog);
    let inst2 = null;
    let restartErr = null;
    try {
      inst2 = await isoStartServer(ctx, key, { ...specBase, dir, env: { WIKI_CATALOG_REQUEST_TYPE: "harness-bogus-provider-type" }, acceptUnready: true, startTimeoutMs: 60000 });
    } catch (err) { restartErr = err; }
    let readyStatus = null;
    let healthStatus = null;
    let errors = [];
    let outputText = "";
    let exitCode = null;
    if (inst2) {
      const last = inst2.readyInfo || {};
      readyStatus = last.readyStatus ?? null;
      healthStatus = last.healthStatus ?? null;
      const body = last.readyBody || last.healthBody || {};
      errors = Array.isArray(body.errors) ? body.errors.map(String) : [];
      outputText = `${isoReadDelta(outLog, outStart)}\n${isoReadDelta(errLog, errStart)}`;
      await isoStopServer(ctx, inst2);
    } else {
      const info = restartErr && restartErr.isoInfo ? restartErr.isoInfo : null;
      const last = info && info.last ? info.last : {};
      exitCode = Number.isInteger(last.exitCode) ? last.exitCode : null;
      readyStatus = last.readyStatus ?? null;
      healthStatus = last.healthStatus ?? null;
      outputText = `${(info && info.stdoutTail) || isoReadDelta(outLog, outStart)}\n${(info && info.stderrTail) || isoReadDelta(errLog, errStart)}`;
    }
    const sigAfter = isoAiBindingSignature(dbPath);
    const dbUnchanged = Boolean(sigBefore.ok && sigAfter.ok && sigBefore.signature === sigAfter.signature);
    const lastExited = Boolean(restartErr && restartErr.isoInfo && restartErr.isoInfo.last && restartErr.isoInfo.last.exited === true);
    const exitedNonZero = lastExited && (exitCode === null ? true : exitCode !== 0);
    const explicitReadyErrors = errors.length > 0 && errors.some((e) => /binding|provider|model|invalid|unsupported|configuration|missing|readiness/i.test(e));
    const unreadyExplicit = !restartErr && (Number(readyStatus) === 503 || Number(healthStatus) === 503) && explicitReadyErrors;
    const explicitFailure = (exitedNonZero || unreadyExplicit) && isoG8ExplicitError(outputText + " " + errors.join(" "));
    const silentHealthy = !restartErr && Number(readyStatus) === 200 && Number(healthStatus) === 200;
    const ok = explicitFailure && !silentHealthy && dbUnchanged;
    return {
      ok, mode: "invalid-provider-type", exitCode, readyStatus, healthStatus, errors,
      outputTail: tailChars(ctx.masker.maskText(outputText), 1800),
      dbUnchanged, sigBeforeOk: sigBefore.ok, sigAfterOk: sigAfter.ok, silentHealthy,
      noFallbackMarker: /Refusing to fall back|Unsupported AI provider type/i.test(outputText + " " + errors.join(" ")),
      dir: normalizeSlashes(dir),
    };
  } finally {
    const it = ctx.isolated && ctx.isolated.get(key);
    if (it && isAliveSync(it.pid)) { try { await isoStopServer(ctx, it); } catch { /* ignore */ } }
  }
}
async function isoG8ModelProbe(ctx) {
  const key = "g8-model";
  const badModel = `harness-missing-model-${crypto.randomBytes(4).toString("hex")}`;
  const dir = path.join(ctx.tempRoot, "isolated", safeName(key));
  const dbPath = path.join(dir, "data", "opendeepwiki.db");
  const specBase = { sourceInstallDir: ctx.g1 && ctx.g1.installDir ? ctx.g1.installDir : undefined, condition: "G8", dir };
  let baselineInst = null;
  let injected = false;
  let hadSetting = false;
  let originalValue = null;
  try {
    try {
      baselineInst = await isoStartServer(ctx, key, { ...specBase, startTimeoutMs: 120000 });
    } catch (err) {
      const e = new Error(`isolated baseline server precondition failed: ${err && err.message ? err.message : err}`);
      e.precondition = true;
      throw e;
    }
    const sigBefore = isoAiBindingSignature(dbPath);
    if (!sigBefore.ok) throw new Error(`baseline AI binding signature failed: ${sigBefore.error || "unknown"}`);
    const settingRow = isoSqliteQuery(dbPath, "SELECT Key,Value FROM SystemSettings WHERE Key='WIKI_CATALOG_MODEL_ID' AND IsDeleted=0 LIMIT 1").rows[0] || null;
    hadSetting = Boolean(settingRow);
    originalValue = settingRow ? settingRow.Value : null;
    const outLog = baselineInst.outLog;
    const errLog = baselineInst.errLog;
    await isoStopServer(ctx, baselineInst);
    baselineInst = null;
    let injectRes;
    if (hadSetting) {
      injectRes = isoSqliteExec(ctx, dbPath, `UPDATE SystemSettings SET Value='${isoEscapeSql(badModel)}', UpdatedAt=CURRENT_TIMESTAMP WHERE Key='WIKI_CATALOG_MODEL_ID' AND IsDeleted=0`);
    } else {
      injectRes = isoSqliteExec(ctx, dbPath, `INSERT INTO SystemSettings (Id,Key,Value,Category,CreatedAt,IsDeleted) VALUES ('${crypto.randomUUID()}','WIKI_CATALOG_MODEL_ID','${isoEscapeSql(badModel)}','ai',CURRENT_TIMESTAMP,0)`);
    }
    if (!injectRes.ok) throw new Error(`failed to inject bogus model binding into isolated DB: ${injectRes.error || "unknown"}`);
    injected = true;
    const outStart = fileSizeIfExists(outLog);
    const errStart = fileSizeIfExists(errLog);
    let inst = null;
    let startErr = null;
    try {
      inst = await isoStartServer(ctx, key, { ...specBase, acceptUnready: true, startTimeoutMs: 90000 });
    } catch (err) { startErr = err; }
    let readyStatus = null;
    let healthStatus = null;
    let errors = [];
    let outputText = "";
    if (inst) {
      const last = inst.readyInfo || {};
      readyStatus = last.readyStatus ?? null;
      healthStatus = last.healthStatus ?? null;
      const body = last.readyBody || last.healthBody || {};
      errors = Array.isArray(body.errors) ? body.errors.map(String) : [];
      outputText = `${isoReadDelta(outLog, outStart)}\n${isoReadDelta(errLog, errStart)}`;
      await isoStopServer(ctx, inst);
    } else if (startErr && startErr.isoInfo) {
      const last = startErr.isoInfo.last || {};
      readyStatus = last.readyStatus ?? null;
      healthStatus = last.healthStatus ?? null;
      outputText = `${startErr.isoInfo.stdoutTail || isoReadDelta(outLog, outStart)}\n${startErr.isoInfo.stderrTail || isoReadDelta(errLog, errStart)}`;
    } else if (startErr) {
      outputText = `${isoReadDelta(outLog, outStart)}\n${isoReadDelta(errLog, errStart)}`;
      errors = [String(startErr.message || startErr)];
    }
    const sigDuring = isoAiBindingSignature(dbPath);
    const bogusModelRows = sigDuring.ok ? sigDuring.models.filter((m) => m.ModelId === badModel).length : -1;
    const bogusActiveModels = sigDuring.ok ? sigDuring.models.filter((m) => m.ModelId === badModel && Number(m.IsActive) === 1 && Number(m.IsDeleted) === 0).length : -1;
    const bindingUsesBogus = sigDuring.ok ? sigDuring.settings.some((s) => s.Key === "WIKI_CATALOG_MODEL_ID" && s.Value === badModel) : false;
    let restoreRes = { ok: true };
    if (hadSetting) {
      restoreRes = isoSqliteExec(ctx, dbPath, `UPDATE SystemSettings SET Value='${isoEscapeSql(originalValue ?? "")}', UpdatedAt=CURRENT_TIMESTAMP WHERE Key='WIKI_CATALOG_MODEL_ID' AND IsDeleted=0`);
    } else {
      restoreRes = isoSqliteExec(ctx, dbPath, "UPDATE SystemSettings SET IsDeleted=1, DeletedAt=CURRENT_TIMESTAMP WHERE Key='WIKI_CATALOG_MODEL_ID' AND IsDeleted=0");
    }
    injected = false;
    const sigAfter = isoAiBindingSignature(dbPath);
    const dbUnchanged = Boolean(sigBefore.ok && sigDuring.ok && sigAfter.ok && sigAfter.signature === sigBefore.signature && restoreRes.ok);
    const bindingRestored = sigAfter.ok ? sigAfter.settings.every((s) => !(s.Key === "WIKI_CATALOG_MODEL_ID" && s.Value === badModel)) : false;
    const lastExited = Boolean(startErr && startErr.isoInfo && startErr.isoInfo.last && startErr.isoInfo.last.exited === true);
    const exitedNonZero = lastExited && (Number.isInteger(startErr.isoInfo.last.exitCode) ? startErr.isoInfo.last.exitCode !== 0 : true);
    const explicitReadyErrors = errors.length > 0 && errors.some((e) => /binding|provider|model|invalid|unsupported|configuration|missing|readiness|not found/i.test(e));
    const unreadyExplicit = !startErr && (Number(readyStatus) === 503 || Number(healthStatus) === 503) && explicitReadyErrors;
    const explicitFailure = (exitedNonZero || unreadyExplicit) && isoG8ExplicitError(outputText + " " + errors.join(" "));
    const silentAccept = Boolean(inst) && (Number(readyStatus) === 200 || Number(healthStatus) === 200);
    const noFallback = !/falling back to|fallback to\s+(?:openai|anthropic|claude|another provider)/i.test(outputText + " " + errors.join(" "));
    const ok = explicitFailure && !silentAccept && bogusActiveModels === 0 && bogusModelRows === 0 && dbUnchanged && bindingRestored && noFallback;
    return {
      ok, mode: "invalid-model-binding", badModel, readyStatus, healthStatus, errors,
      outputTail: tailChars(ctx.masker.maskText(outputText), 1800),
      bogusActiveModels, bogusModelRows, bindingUsesBogus, bindingRestored, silentAccept,
      dbSignatureOk: sigBefore.ok && sigDuring.ok && sigAfter.ok, dbUnchanged, restoreOk: Boolean(restoreRes.ok),
      noFallbackMarker: explicitFailure && !silentAccept && noFallback,
    };
  } finally {
    if (injected) {
      try {
        if (hadSetting) isoSqliteExec(ctx, dbPath, `UPDATE SystemSettings SET Value='${isoEscapeSql(originalValue ?? "")}' WHERE Key='WIKI_CATALOG_MODEL_ID' AND IsDeleted=0`);
        else isoSqliteExec(ctx, dbPath, "UPDATE SystemSettings SET IsDeleted=1 WHERE Key='WIKI_CATALOG_MODEL_ID' AND IsDeleted=0");
      } catch { /* ignore */ }
    }
    if (baselineInst) { try { await isoStopServer(ctx, baselineInst); } catch { /* ignore */ } }
    const it = ctx.isolated && ctx.isolated.get(key);
    if (it && isAliveSync(it.pid)) { try { await isoStopServer(ctx, it); } catch { /* ignore */ } }
  }
}
async function isoG8GenerationFailureProbe(ctx, { key, env, waitMs = 120000 }) {
  const dir = path.join(ctx.tempRoot, "isolated", safeName(key));
  try {
    const inst = await isoStartServer(ctx, key, { sourceInstallDir: ctx.g1 && ctx.g1.installDir ? ctx.g1.installDir : undefined, condition: "G8", dir, env, startTimeoutMs: 120000 });
    const sigBefore = isoAiBindingSignature(inst.dbPath);
    const login = await isoLogin(ctx, inst);
    if (!login.ok) throw new Error(`G8 isolated admin login failed status=${login.status}`);
    const workDir = path.join(ctx.tempRoot, "g8", safeName(key));
    await fsp.mkdir(workDir, { recursive: true });
    const archive = await isoBuildTestArchive(ctx, workDir, path.join(workDir, "fixture.zip"));
    const repoName = `${safeName(key)}-${Date.now()}`;
    const outBefore = fileSizeIfExists(inst.outLog);
    const errBefore = fileSizeIfExists(inst.errLog);
    const fd = new FormData();
    fd.append("orgName", "odw-harness-g8");
    fd.append("repoName", repoName);
    fd.append("branchName", "main");
    fd.append("languageCode", "en");
    fd.append("isPublic", "true");
    fd.append("generateSkill", "false");
    fd.append("archive", new Blob([await fsp.readFile(archive.zipPath)], { type: "application/zip" }), "fixture.zip");
    const submit = await isoHttpJson(`${inst.baseUrl}/api/v1/repositories/submit-archive`, { method: "POST", headers: isoAuthHeaders(login.token), body: fd, timeoutMs: 30000 });
    if (submit.status !== 200) {
      const sigAfterSubmit = isoAiBindingSignature(inst.dbPath);
      return { ok: false, submitStatus: submit.status, submitBodyTail: tailChars(ctx.masker.maskText(submit.text || ""), 800), repoName, terminal: false, repoStatus: null, branches: [], tasks: [], procLogs: [], errorText: submit.text || "", errorTail: tailChars(ctx.masker.maskText(submit.text || ""), 1200), outTail: "", errTail: "", dbUnchanged: Boolean(sigBefore.ok && sigAfterSubmit.ok && sigBefore.signature === sigAfterSubmit.signature) };
    }
    let repoId = submit.json && submit.json.id ? String(submit.json.id) : null;
    const poll = await isoWaitFor(async () => {
      const rows = isoSqliteQuery(inst.dbPath, `SELECT Id,Status,IsDeleted FROM Repositories WHERE OrgName='odw-harness-g8' AND RepoName='${isoEscapeSql(repoName)}' LIMIT 1`).rows;
      if (!rows.length) return { done: false, state: null };
      if (!repoId) repoId = String(rows[0].Id);
      const status = Number(rows[0].Status);
      return { done: status === 2 || status === 3 || Number(rows[0].IsDeleted) === 1, state: { status }, repoId };
    }, { timeoutMs: waitMs, intervalMs: 1000 });
    if (!repoId) {
      const row = isoSqliteQuery(inst.dbPath, `SELECT Id FROM Repositories WHERE OrgName='odw-harness-g8' AND RepoName='${isoEscapeSql(repoName)}' LIMIT 1`).rows[0];
      if (row) repoId = String(row.Id);
    }
    const idEsc = isoEscapeSql(repoId || "");
    const repoRow = repoId ? (isoSqliteQuery(inst.dbPath, `SELECT Status,IsDeleted FROM Repositories WHERE Id='${idEsc}'`).rows[0] || null) : null;
    const branches = repoId ? isoSqliteQuery(inst.dbPath, `SELECT Id,BranchName,GenerationStatus,LastGenerationError FROM RepositoryBranches WHERE RepositoryId='${idEsc}' AND IsDeleted=0`).rows : [];
    const procLogs = repoId ? isoSqliteQuery(inst.dbPath, `SELECT Step,Message FROM RepositoryProcessingLogs WHERE RepositoryId='${idEsc}' ORDER BY CreatedAt DESC LIMIT 40`).rows : [];
    const tasks = repoId ? isoSqliteQuery(inst.dbPath, `SELECT Status,ErrorMessage FROM BranchGenerationTasks WHERE RepositoryId='${idEsc}' ORDER BY CreatedAt DESC LIMIT 20`).rows : [];
    const outDelta = isoReadDelta(inst.outLog, outBefore);
    const errDelta = isoReadDelta(inst.errLog, errBefore);
    const sigAfter = isoAiBindingSignature(inst.dbPath);
    const dbUnchanged = Boolean(sigBefore.ok && sigAfter.ok && sigBefore.signature === sigAfter.signature);
    const errorText = [...branches.map((b) => b.LastGenerationError || ""), ...procLogs.map((l) => l.Message || ""), ...tasks.map((t) => t.ErrorMessage || ""), outDelta, errDelta].join("\n");
    return {
      ok: false, repoName, repoId, submitStatus: submit.status, terminal: Boolean(poll && poll.done),
      repoStatus: repoRow ? Number(repoRow.Status) : null, repoDeleted: repoRow ? Number(repoRow.IsDeleted) === 1 : false,
      branches: branches.map((b) => ({ branchName: b.BranchName, generationStatus: b.GenerationStatus === null || b.GenerationStatus === undefined ? null : Number(b.GenerationStatus), error: b.LastGenerationError || null })),
      tasks: tasks.map((t) => ({ status: t.Status, error: t.ErrorMessage || null })),
      procLogs: procLogs.map((l) => ({ step: l.Step, message: l.Message })).slice(0, 20),
      errorText, errorTail: tailChars(ctx.masker.maskText(errorText), 2400), outTail: tailChars(ctx.masker.maskText(outDelta), 1400), errTail: tailChars(ctx.masker.maskText(errDelta), 1400),
      dbUnchanged, sigBeforeOk: sigBefore.ok, sigAfterOk: sigAfter.ok,
    };
  } finally {
    const it = ctx.isolated && ctx.isolated.get(key);
    if (it && isAliveSync(it.pid)) { try { await isoStopServer(ctx, it); } catch { /* ignore */ } }
  }
}
async function isoG8JwtProbe(ctx, { mode, launcherPath }) {
  const root = path.join(ctx.tempRoot, "g8", `jwt-${mode}-${crypto.randomBytes(3).toString("hex")}`);
  const dataDir = path.join(root, "data");
  const pubDir = path.join(root, "publish");
  let aclAdded = false;
  try {
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(pubDir, { recursive: true });
    await fsp.mkdir(path.join(dataDir, "repositories"), { recursive: true });
    const launcherCopy = path.join(dataDir, "run-opendeepwiki-agent.ps1");
    await fsp.copyFile(launcherPath, launcherCopy);
    await fsp.writeFile(path.join(pubDir, "OpenDeepWiki.dll"), "dummy", "ascii");
    const secretFile = path.join(dataDir, "jwt_secret.txt");
    if (mode === "empty") {
      await fsp.writeFile(secretFile, "", "utf8");
    } else if (process.platform === "win32") {
      const user = process.env.USERNAME || "";
      const ps = [
        `$acl = Get-Acl -LiteralPath ${isoShQuote(dataDir)}` ,
        `$rule = New-Object System.Security.AccessControl.FileSystemAccessRule(${isoShQuote(user)}, [System.Security.AccessControl.FileSystemRights]'CreateFiles,WriteData', [System.Security.AccessControl.AccessControlType]::Deny)` ,
        "$acl.AddAccessRule($rule)",
        `Set-Acl -LiteralPath ${isoShQuote(dataDir)} -AclObject $acl` ,
      ].join("; ");
      const acl = isoSyncCapture(isoPs(), ["-NoProfile", "-NonInteractive", "-Command", ps], { timeoutMs: 15000 });
      aclAdded = acl.exitCode === 0;
    } else {
      try { await fsp.chmod(dataDir, 0o555); aclAdded = true; } catch { /* ignore */ }
    }
    const port = await getFreePort(ctx);
    ctx.usedPorts.push(port);
    const r = await runCommand(ctx, {
      condition: "G8", check: `G8.5-jwt-${mode}` ,
      command: [isoPs(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", launcherCopy, "-Port", String(port)],
      cwd: root, timeoutMs: 30000,
      env: { JWT_SECRET_KEY: "", OPENDEEPWIKI_AGENT_AUTOSTART: "" },
    });
    const out = `${r.stdout}\n${r.stderr}`;
    const refused = r.exitCode !== 0 && /\[opendeepwiki-agent\]\s*FAIL/i.test(out) && /JWT secret/i.test(out);
    const pidExists = fs.existsSync(path.join(dataDir, "server.pid"));
    return { ok: refused && !pidExists, options: { ok: refused && !pidExists }, mode, exitCode: r.exitCode, timedOut: r.timedOut, refused, pidExists, outputTail: tailChars(ctx.masker.maskText(out), 1500), stdoutPath: r.stdoutPath, stderrPath: r.stderrPath };
  } finally {
    if (aclAdded) {
      try {
        if (process.platform === "win32") {
          const ps = [
            `$acl = Get-Acl -LiteralPath ${isoShQuote(dataDir)}` ,
            "$deny = @($acl.Access | Where-Object { $_.AccessControlType -eq 'Deny' })",
            "foreach ($rule in $deny) { [void]$acl.RemoveAccessRule($rule) }",
            `Set-Acl -LiteralPath ${isoShQuote(dataDir)} -AclObject $acl` ,
          ].join("; ");
          isoSyncCapture(isoPs(), ["-NoProfile", "-NonInteractive", "-Command", ps], { timeoutMs: 15000 });
        } else {
          try { await fsp.chmod(dataDir, 0o755); } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    try { await fsp.rm(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
async function runG8FaultInjections(ctx, result) {
  const artRel = "artifacts/G8/fault-injections.json";
  const state = { config: null, model: null, cliMissing: null, cliTimeout: null, jwt: null, aggregate: null };
  const emit = (id, status, fields) => {
    if (result.checks.some((c) => c.id === id)) return;
    addCheck(ctx, result, {
      id,
      status,
      observed: String(fields.observed ?? "(not recorded)"),
      expected: String(fields.expected ?? ""),
      method: String(fields.method ?? ""),
      evidenceRef: artRel,
      command: fields.command ?? null,
      exitCode: Number.isInteger(fields.exitCode) ? fields.exitCode : null,
      ...(status === "FAIL" || status === "BLOCKED" ? { failureClass: fields.failureClass || (status === "BLOCKED" ? "PRECONDITION_BLOCKED" : "ASSERTION_FAIL"), failureDetail: fields.failureDetail || {} } : {}),
      ...(fields.deferred ? { deferred: fields.deferred } : {}),
    });
  };
  const safeRun = async (fn) => {
    try {
      const data = await fn();
      const isBlocked = Boolean(data && data.blocked);
      return { status: isBlocked ? "BLOCKED" : (data && data.ok ? "PASS" : "FAIL"), data: data || null, error: null };
    } catch (err) {
      const msg = ctx.masker.maskText(String(err && err.message ? err.message : err));
      return { status: err && err.precondition ? "BLOCKED" : "FAIL", data: null, error: msg };
    }
  };
  try {
    // G8.1 config/model fail-closed
    const cfgRes = await safeRun(() => isoG8ConfigProbe(ctx));
    state.config = cfgRes.data || { error: cfgRes.error };
    const mdlRes = await safeRun(() => isoG8ModelProbe(ctx));
    state.model = mdlRes.data || { error: mdlRes.error };
    const g81Status = [cfgRes.status, mdlRes.status].includes("FAIL") ? "FAIL" : ([cfgRes.status, mdlRes.status].includes("BLOCKED") ? "BLOCKED" : "PASS");
    const g81Observed = cfgRes.data
      ? `config: exit=${cfgRes.data.exitCode ?? "n/a"}, ready=${cfgRes.data.readyStatus ?? "n/a"}, dbUnchanged=${cfgRes.data.dbUnchanged} | model: ready=${mdlRes.data ? (mdlRes.data.readyStatus ?? "n/a") : "n/a"}, bogusActiveModels=${mdlRes.data ? mdlRes.data.bogusActiveModels : "n/a"}, bogusModelRows=${mdlRes.data ? mdlRes.data.bogusModelRows : "n/a"}, injectedBinding=${mdlRes.data ? mdlRes.data.bindingUsesBogus : "n/a"}, bindingRestored=${mdlRes.data ? mdlRes.data.bindingRestored : "n/a"}, dbUnchanged=${mdlRes.data ? mdlRes.data.dbUnchanged : "n/a"}`
      : `config probe failed: ${cfgRes.error || "unknown"}`;
    emit("G8.1", g81Status, {
      observed: g81Observed,
      expected: "invalid config/model: non-zero exit or /ready 503 + explicit error + no fallback + no product-created bogus model row + DB restored to baseline binding",
      method: "isolated instance env invalid provider type + isolated DB bogus WIKI_CATALOG_MODEL_ID binding injection (restored after probe) with baseline DB signature comparison",
      failureDetail: { config: cfgRes.data || { error: cfgRes.error }, model: mdlRes.data || { error: mdlRes.error } },
      ...(g81Status === "BLOCKED" ? { deferred: cfgRes.error || mdlRes.error || "isolated server precondition unavailable" } : {}),
    });

    // G8.2 CLI missing
    const cmRes = await safeRun(async () => {
      const missingCli = path.join(ctx.tempRoot, "g8", `missing-cli-${crypto.randomBytes(4).toString("hex")}.exe`);
      const r = await isoG8GenerationFailureProbe(ctx, { key: "g8-cli-missing", env: { AGENT_CLI_OPENCODE_PATH: missingCli }, waitMs: 120000 });
      const text = r.errorText || "";
      const failed = Number(r.repoStatus) === 3 || (r.branches || []).some((b) => Number(b.generationStatus) === 3) || (r.tasks || []).some((t) => Number(t.status) === 3);
      const completed = Number(r.repoStatus) === 2 || (r.branches || []).some((b) => Number(b.generationStatus) === 2) || (r.tasks || []).some((t) => Number(t.status) === 2);
      const cliNotFound = /CliNotFound|CLI executable.*(found|started)|could not be found|could not be started|No such file|not found/i.test(text);
      const noFallback = /No fallback to another CLI, provider, model, or API key was attempted/i.test(text);
      const ok = Boolean(r.terminal) && failed && !completed && cliNotFound && noFallback && r.dbUnchanged === true;
      return { ...r, ok, failed, completed, cliNotFound, noFallback, noFallbackMarker: noFallback, missingCli };
    });
    state.cliMissing = cmRes.data || { error: cmRes.error };
    emit("G8.2", cmRes.status, {
      observed: cmRes.data ? `terminal=${cmRes.data.terminal}, repoStatus=${cmRes.data.repoStatus}, branches=${JSON.stringify((cmRes.data.branches || []).map((b) => b.generationStatus))}, cliNotFound=${cmRes.data.cliNotFound}, noFallback=${cmRes.data.noFallback}, completed=${cmRes.data.completed}, dbUnchanged=${cmRes.data.dbUnchanged}` : `probe failed: ${cmRes.error || "unknown"}` ,
      expected: "CLI missing fails generation with CLI not found + no fallback message, repo/task Failed, Completed 0, DB provider/model unchanged",
      method: "isolated instance with AGENT_CLI_OPENCODE_PATH nonexistent + submit-archive generation + sqlite/log delta",
      failureDetail: cmRes.data ? { db: { repoId: cmRes.data.repoId, repoStatus: cmRes.data.repoStatus, branches: cmRes.data.branches, tasks: cmRes.data.tasks }, stdoutTail: cmRes.data.outTail, stderrTail: cmRes.data.errTail, files: [] } : { stderrTail: cmRes.error || "unknown" },
      ...(cmRes.status === "BLOCKED" ? { deferred: cmRes.error || "isolated server precondition unavailable" } : {}),
    });

    // G8.3 CLI timeout + process tree kill
    const tdRes = await safeRun(async () => {
      const logDir = path.join(ctx.tempRoot, "g8", `cli-timeout-logs-${crypto.randomBytes(3).toString("hex")}`);
      await fsp.mkdir(logDir, { recursive: true });
      const wrapperExe = await isoCompileCliWrapper(ctx);
      const r = await isoG8GenerationFailureProbe(ctx, { key: "g8-cli-timeout", env: { AGENT_CLI_OPENCODE_PATH: wrapperExe, AGENT_CLI_TIMEOUT_SECONDS: "2", ODW_CLI_WRAPPER_SLEEP_MS: "60000", ODW_CLI_WRAPPER_LOG_DIR: logDir }, waitMs: 120000 });
      const text = r.errorText || "";
      const failed = Number(r.repoStatus) === 3 || (r.branches || []).some((b) => Number(b.generationStatus) === 3) || (r.tasks || []).some((t) => Number(t.status) === 3);
      const completed = Number(r.repoStatus) === 2 || (r.branches || []).some((b) => Number(b.generationStatus) === 2) || (r.tasks || []).some((t) => Number(t.status) === 2);
      const timeoutMarker = /timed out|timeout/i.test(text);
      const treeMarker = /process tree was killed|process tree/i.test(text);
      const noFallback = /No fallback to another (?:provider, model, or API key|CLI, provider, model, or API key) was attempted/i.test(text);
      const pidFiles = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((n) => n.endsWith(".pids.txt")) : [];
      const pids = [];
      for (const f of pidFiles) {
        try {
          for (const line of fs.readFileSync(path.join(logDir, f), "utf8").split(/\r?\n/)) {
            const n = Number(line.trim());
            if (Number.isInteger(n) && n > 0) pids.push(n);
          }
        } catch { /* ignore */ }
      }
      const deadline = Date.now() + 10000;
      let alive = pids.filter((p) => isAliveSync(p));
      while (Date.now() < deadline && alive.length > 0) { await sleep(250); alive = pids.filter((p) => isAliveSync(p)); }
      const aliveAfterWait = [...alive];
      for (const p of aliveAfterWait) {
        try { if (process.platform === "win32") spawnSync("taskkill.exe", ["/PID", String(p), "/T", "/F"], { timeout: 10000, windowsHide: true }); else process.kill(p, "SIGKILL"); } catch { /* ignore */ }
      }
      const pidsOk = pids.length >= 2 && aliveAfterWait.length === 0;
      const ok = Boolean(r.terminal) && failed && !completed && timeoutMarker && treeMarker && noFallback && pidsOk && r.dbUnchanged === true;
      return { ...r, ok, failed, completed, timeoutMarker, treeMarker, noFallback, noFallbackMarker: noFallback, pidFiles, pids, aliveAfterWait, pidsOk, logDir };
    });
    state.cliTimeout = tdRes.data || { error: tdRes.error };
    emit("G8.3", tdRes.status, {
      observed: tdRes.data ? `terminal=${tdRes.data.terminal}, repoStatus=${tdRes.data.repoStatus}, timeoutMarker=${tdRes.data.timeoutMarker}, treeMarker=${tdRes.data.treeMarker}, noFallback=${tdRes.data.noFallback}, pids=${tdRes.data.pids.length}, aliveAfterWait=${tdRes.data.aliveAfterWait.length}, completed=${tdRes.data.completed}, dbUnchanged=${tdRes.data.dbUnchanged}` : `probe failed: ${tdRes.error || "unknown"}` ,
      expected: "CLI timeout fails generation with timeout message + process tree killed, Completed 0, no fallback, DB provider/model unchanged",
      method: "fake sleeping wrapper CLI with AGENT_CLI_TIMEOUT_SECONDS=2 + child ping process + pid survival check",
      failureDetail: tdRes.data ? { db: { repoId: tdRes.data.repoId, repoStatus: tdRes.data.repoStatus, branches: tdRes.data.branches, tasks: tdRes.data.tasks }, files: tdRes.data.pidFiles, stdoutTail: tdRes.data.outTail, stderrTail: tdRes.data.errTail } : { stderrTail: tdRes.error || "unknown" },
      ...(tdRes.status === "BLOCKED" ? { deferred: tdRes.error || "isolated server precondition unavailable" } : {}),
    });

    // G8.5 JWT empty/unwritable fail-closed
    const launcherCandidates = [
      ctx.g1 && ctx.g1.installDir ? path.join(ctx.g1.installDir, "data", "run-opendeepwiki-agent.ps1") : null,
      path.join(ctx.opts.liveInstallDir, "data", "run-opendeepwiki-agent.ps1"),
    ].filter(Boolean);
    const launcherPath = launcherCandidates.find((p) => fs.existsSync(p)) || null;
    const jwtData = await safeRun(async () => {
      if (!launcherPath) { const err = new Error("installed launcher run-opendeepwiki-agent.ps1 not found for G8.5 JWT probe"); err.precondition = true; throw err; }
      const empty = await isoG8JwtProbe(ctx, { mode: "empty", launcherPath });
      const gen = await isoG8JwtProbe(ctx, { mode: "generate", launcherPath });
      const scanFiles = [
        launcherPath,
        path.join(REPO_ROOT, "scripts", "install-opendeepwiki-agent.ps1"),
        path.join(REPO_ROOT, "scripts", "install-opendeepwiki-agent.sh"),
      ];
      const literalScan = isoG8ScanDefaultSecretLiterals(scanFiles, [empty.outputTail, gen.outputTail]);
      const ok = Boolean(empty.options.ok && gen.options.ok && literalScan.hits.length === 0);
      return { ok, empty, gen, literalScan };
    });
    state.jwt = jwtData.data || { error: jwtData.error };
    emit("G8.5", jwtData.status, {
      observed: jwtData.data ? `empty: exit=${jwtData.data.empty.exitCode}, refused=${jwtData.data.empty.refused}, pid=${jwtData.data.empty.pidExists} | generate: exit=${jwtData.data.gen.exitCode}, refused=${jwtData.data.gen.refused}, pid=${jwtData.data.gen.pidExists} | defaultLiteralHits=${jwtData.data.literalScan.hits.length}` : `probe failed: ${jwtData.error || "unknown"}` ,
      expected: "empty/unwritable jwt_secret.txt makes isolated launcher exit non-zero with [opendeepwiki-agent] FAIL + JWT secret cause, no server.pid, no default secret literal",
      method: "copied installed launcher in temp dir + empty secret file + Windows deny-ACL/read-only data dir + output/pdeath/static literal scan",
      failureDetail: jwtData.data ? { stderrTail: (jwtData.data.empty.outputTail || "") + "\n" + (jwtData.data.gen.outputTail || ""), files: [jwtData.data.empty.stdoutPath, jwtData.data.empty.stderrPath, jwtData.data.gen.stdoutPath, jwtData.data.gen.stderrPath].filter(Boolean) } : { stderrTail: jwtData.error || "unknown" },
      ...(jwtData.status === "BLOCKED" ? { deferred: jwtData.error || "launcher precondition unavailable" } : {}),
    });

    // G8.6 aggregate fallback 0 + DB provider/model invariant
    const probeStatuses = [g81Status, cmRes.status, tdRes.status, jwtData.status];
    const aggregateBlocked = probeStatuses.includes("BLOCKED");
    const aggregateFail = probeStatuses.includes("FAIL");
    const dbOk = Boolean(cfgRes.data && cfgRes.data.dbUnchanged) && Boolean(mdlRes.data && mdlRes.data.dbUnchanged && mdlRes.data.bogusActiveModels === 0 && mdlRes.data.bogusModelRows === 0 && mdlRes.data.bindingRestored === true) && Boolean(cmRes.data && cmRes.data.dbUnchanged) && Boolean(tdRes.data && tdRes.data.dbUnchanged);
    const fallbackTexts = [cfgRes.data && cfgRes.data.outputTail, mdlRes.data && mdlRes.data.outputTail, cmRes.data && cmRes.data.errorTail, tdRes.data && tdRes.data.errorTail, jwtData.data && jwtData.data.empty && jwtData.data.empty.outputTail, jwtData.data && jwtData.data.gen && jwtData.data.gen.outputTail].filter(Boolean);
    const fallbackAttempts = fallbackTexts.reduce((n, t) => n + ((String(t).match(/falling back to|fallback to\s+(?:openai|anthropic|claude|another provider)/gi) || []).length), 0);
    const noFallbackMarkerOk = Boolean(cfgRes.data && cfgRes.data.noFallbackMarker) && Boolean(mdlRes.data && mdlRes.data.noFallbackMarker) && Boolean(cmRes.data && cmRes.data.noFallbackMarker) && Boolean(tdRes.data && tdRes.data.noFallbackMarker);
    const jwtOk = Boolean(jwtData.data && jwtData.data.ok);
    const aggregateOk = dbOk && fallbackAttempts === 0 && noFallbackMarkerOk && jwtOk && !aggregateFail;
    const g86Status = aggregateBlocked ? "BLOCKED" : (aggregateOk ? "PASS" : "FAIL");
    state.aggregate = { status: g86Status, dbOk, fallbackAttempts, noFallbackMarkerOk, jwtOk, probeStatuses };
    emit("G8.6", g86Status, {
      observed: `dbProviderModelUnchanged=${dbOk}, fallbackAttempts=${fallbackAttempts}, noFallbackMarkers=${noFallbackMarkerOk}, jwtProbeOk=${jwtOk}, probeStatuses=${probeStatuses.join("/")}` ,
      expected: "all fail cases: fallback attempts 0, no new/changed active provider/model binding, JWT probe fail-closed",
      method: "aggregate across isolated G8.1/G8.2/G8.3/G8.5 probes (DB signature before/after + error text scan)",
      failureDetail: { db: { configDbUnchanged: cfgRes.data && cfgRes.data.dbUnchanged, modelDbUnchanged: mdlRes.data && mdlRes.data.dbUnchanged, modelBogusActive: mdlRes.data && mdlRes.data.bogusActiveModels, modelBogusRows: mdlRes.data && mdlRes.data.bogusModelRows, modelBindingRestored: mdlRes.data && mdlRes.data.bindingRestored, cliMissingDbUnchanged: cmRes.data && cmRes.data.dbUnchanged, cliTimeoutDbUnchanged: tdRes.data && tdRes.data.dbUnchanged }, probeStatuses, fallbackAttempts },
      ...(g86Status === "BLOCKED" ? { deferred: "one or more G8 fault-injection probes blocked by precondition" } : {}),
    });
  } catch (err) {
    const msg = ctx.masker.maskText(`G8 fault injection exception: ${err && err.message ? err.message : err}`);
    state.exception = msg;
    const missing = ["G8.1", "G8.2", "G8.3", "G8.5", "G8.6"].filter((id) => !result.checks.some((c) => c.id === id));
    isoAddMissingChecks(ctx, result, missing, "FAIL", msg.slice(0, 420), "ENVIRONMENT_ERROR");
  } finally {
    try {
      const art = await ctx.store.writeJson(artRel, state);
      addEvidenceEntry(result, art, "artifact");
    } catch { /* ignore */ }
    const missing = ["G8.1", "G8.2", "G8.3", "G8.5", "G8.6"].filter((id) => !result.checks.some((c) => c.id === id));
    if (missing.length) isoAddMissingChecks(ctx, result, missing, "BLOCKED", "G8 fault-injection probe did not run", "PRECONDITION_BLOCKED", "probe precondition unavailable");
  }
}
