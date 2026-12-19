// C13 final runner: exp_learn tool surface and POST /learn request shape.
//
// Reuses the wave-1 module at
//   .opencode/plugins/exp_agent/learn/tool.js
// The Python checker (check_c13.py) covers validation and persistence; this
// runner covers the tool definition and the HTTP request the tool builds.
import * as mod from "../../../../.opencode/plugins/exp_agent/learn/tool.js";

const assertions = [];
function check(name, ok, detail) {
  assertions.push({ name, ok: ok === true, detail });
}

const FIELDS = [
  "trigger",
  "mistake",
  "action_id",
  "action_text",
  "evidence",
  "domain",
  "tags",
  "confidence",
];

check("name_is_exp_learn", mod.EXP_LEARN_NAME === "exp_learn", mod.EXP_LEARN_NAME);
check(
  "definition_name",
  mod.expLearnDefinition && mod.expLearnDefinition.name === "exp_learn",
  mod.expLearnDefinition && mod.expLearnDefinition.name
);

const properties =
  (mod.expLearnDefinition &&
    mod.expLearnDefinition.input &&
    mod.expLearnDefinition.input.properties) ||
  {};
for (const field of FIELDS) {
  check(`field_${field}`, Object.prototype.hasOwnProperty.call(properties, field), field);
}

const required =
  (mod.expLearnDefinition &&
    mod.expLearnDefinition.input &&
    mod.expLearnDefinition.input.required) ||
  [];
check("trigger_required", required.includes("trigger"), required);
check("action_id_optional", !required.includes("action_id"), required);

const samplePayload = {
  trigger: "tool call times out",
  mistake: "retried without a timeout",
  action_id: "retry_with_timeout",
  action_text: "pass an explicit timeout",
  evidence: "check fixture",
  domain: ["ops"],
  tags: ["timeout"],
  confidence: 0.7,
};

const request = mod.buildLearnRequest(samplePayload, "http://127.0.0.1:9999/");
check("url_is_learn", request.url === "http://127.0.0.1:9999/learn", request.url);
check("method_is_post", request.method === "POST", request.method);
check(
  "content_type_json",
  request.headers && request.headers["content-type"] === "application/json",
  request.headers
);

const body = JSON.parse(request.body);
check(
  "body_has_all_fields",
  FIELDS.every((field) => Object.prototype.hasOwnProperty.call(body, field)),
  Object.keys(body)
);
check("body_action_id", body.action_id === samplePayload.action_id, body.action_id);

function response(status, value) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return value;
    },
    async text() {
      return JSON.stringify(value);
    },
  };
}

let sent = null;
const fakeFetch = async (url, options) => {
  sent = { url, options };
  return response(201, { ok: true, id: 7, status: "candidate" });
};

const result = await mod.executeExpLearn(samplePayload, {
  baseUrl: "http://127.0.0.1:9999",
  fetchImpl: fakeFetch,
});
check(
  "execute_posts_to_learn",
  sent && sent.url === "http://127.0.0.1:9999/learn" && sent.options.method === "POST",
  sent && sent.url
);
check("execute_returns_body", result && result.ok === true && result.id === 7, result);

let rejected = false;
try {
  await mod.executeExpLearn(samplePayload, {
    baseUrl: "http://127.0.0.1:9999",
    fetchImpl: async () => response(400, { ok: false, reason: "invalid_action_id" }),
  });
} catch {
  rejected = true;
}
check("non_2xx_throws", rejected, "executeExpLearn did not throw on 400");

const previous = process.env.EXP_AGENT_URL;
delete process.env.EXP_AGENT_URL;
let missingBase = false;
try {
  mod.buildLearnRequest(samplePayload);
} catch {
  missingBase = true;
}
if (previous === undefined) delete process.env.EXP_AGENT_URL;
else process.env.EXP_AGENT_URL = previous;
check("missing_base_url_throws", missingBase, "buildLearnRequest accepted no base URL");

const failed = assertions.filter((entry) => !entry.ok);
const payload = {
  checker: "c13-learn-tool-final",
  tool: "exp_learn",
  assertions_total: assertions.length,
  assertions_passed: assertions.length - failed.length,
  failures: failed,
  pass: failed.length === 0,
};

process.stdout.write(`${JSON.stringify(payload)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
