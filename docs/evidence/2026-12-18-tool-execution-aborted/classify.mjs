#!/usr/bin/env node
// Reproduce cause-label counts from 08-causes.jsonl (w9) as a single JSON line.
// Run from repo root: node docs/evidence/2026-12-18-tool-execution-aborted/classify.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(dir, '08-causes.jsonl');
const labels = [
  'subagent-cancel',
  'session-abort',
  'process-exit',
  'reload-dispose',
  'stream-error',
  '미확정',
];

const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim() !== '');
const counts = Object.fromEntries(labels.map((l) => [l, 0]));
let total = 0;

for (const line of lines) {
  const row = JSON.parse(line);
  total += 1;
  counts[row.cause] = (counts[row.cause] ?? 0) + 1;
}

process.stdout.write(JSON.stringify({ counts, total }) + '\n');
