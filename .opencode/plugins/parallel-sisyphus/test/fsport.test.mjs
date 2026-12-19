// Round 6, P2: the REAL file-system port - does a move / copy / entry add make `touched()` newer than the attempt start on this host?
// (Probed on Windows 11 / NTFS: Move-Item and fs.renameSync raise ctime, CopyFile sets birthtime, utimes raises ctime.)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { touched } from "../fsport.mjs";

const OLD = new Date("2020-01-01T00:00:00Z");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ps-fsport-"));

test("touched(): a file with an old mtime that nobody touched is older than the attempt start; a missing path is undefined", async () => {
  const dir = tmp();
  try {
    const f = path.join(dir, "a.txt");
    fs.writeFileSync(f, "x");
    fs.utimesSync(f, OLD, OLD);
    await sleep(50);
    const start = Date.now();
    // birthtime/ctime of a file made just before is also before the start; mtime is forged to 2020
    assert.ok(touched(f) < start, "untouched: not fresh");
    assert.equal(touched(path.join(dir, "none")), undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("touched(): fs.renameSync of an old-mtime file makes it fresh (ctime moves)", async () => {
  const dir = tmp();
  try {
    const a = path.join(dir, "a.txt");
    fs.writeFileSync(a, "x");
    fs.utimesSync(a, OLD, OLD);
    await sleep(1100);
    const start = Date.now();
    await sleep(20);
    fs.mkdirSync(path.join(dir, "sub"));
    const b = path.join(dir, "sub", "a.txt");
    fs.renameSync(a, b);
    assert.ok(fs.statSync(b).mtimeMs < start, "mtime stays old after the move (this is what the old check saw)");
    assert.ok(touched(b) >= start, `touched ${touched(b)} should be >= start ${start}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("touched(): PowerShell Move-Item of an old-mtime file makes it fresh (verified on this host, the M3 round-6 case)", { skip: process.platform !== "win32" ? "Windows only" : false }, async () => {
  const dir = tmp();
  try {
    const a = path.join(dir, "a.txt");
    fs.writeFileSync(a, "x");
    fs.utimesSync(a, OLD, OLD);
    await sleep(1100);
    const start = Date.now();
    await sleep(20);
    fs.mkdirSync(path.join(dir, "sub"));
    const b = path.join(dir, "sub", "a.txt");
    execFileSync("powershell", ["-NoProfile", "-Command", `Move-Item -LiteralPath '${a}' -Destination '${b}'`]);
    assert.ok(fs.statSync(b).mtimeMs < start, "Move-Item keeps the old mtime");
    assert.ok(touched(b) >= start, `touched ${touched(b)} should be >= start ${start}: ctime must move on Move-Item`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("touched(): a copy of an old file is fresh (birthtime or ctime of the new file)", async () => {
  const dir = tmp();
  try {
    const a = path.join(dir, "a.txt");
    fs.writeFileSync(a, "x");
    fs.utimesSync(a, OLD, OLD);
    await sleep(1100);
    const start = Date.now();
    await sleep(20);
    const c = path.join(dir, "c.txt");
    fs.copyFileSync(a, c);
    assert.ok(touched(c) >= start);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("touched(): a directory counts its direct entries - adding a file makes it fresh, an unchanged directory is not", async () => {
  const dir = tmp();
  try {
    const d = path.join(dir, "archive");
    fs.mkdirSync(d);
    const old = path.join(d, "old.txt");
    fs.writeFileSync(old, "x");
    fs.utimesSync(old, OLD, OLD);
    fs.utimesSync(d, OLD, OLD);
    await sleep(1100);
    const start = Date.now();
    await sleep(20);
    assert.ok(touched(d) < start, "unchanged directory: not fresh");
    fs.writeFileSync(path.join(d, "new.txt"), "y");
    assert.ok(touched(d) >= start, "an entry was added");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
