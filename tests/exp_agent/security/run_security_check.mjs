import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);

const sanitizePath = process.argv[2];
if (!sanitizePath) {
  process.stderr.write("usage: node run_security_check.mjs <sanitize.js>\n");
  process.exit(2);
}

const sanitizer = require(sanitizePath);
if (!sanitizer || typeof sanitizer.sanitize !== "function") {
  process.stderr.write("sanitize.js must export sanitize()\n");
  process.exit(2);
}

const input = JSON.parse(readFileSync(0, "utf8"));
const items = Array.isArray(input.items) ? input.items : [];
const results = items.map((item) => {
  const output = sanitizer.sanitize(String(item.text));
  return {
    id: item.id,
    category: item.category,
    text: output.text,
    changes: output.changes,
  };
});

process.stdout.write(JSON.stringify({ ok: true, results }));
