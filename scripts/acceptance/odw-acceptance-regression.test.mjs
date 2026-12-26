// Stale-publish and rebuild-decision regression tests for the OpenDeepWiki
// installer (C2 FAIL follow-up, task w16).
//
// Scope: pure logic / in-memory fixtures only. This test reads the installer
// scripts as text and evaluates fixture data; it never runs the installer,
// never clones, never publishes, never touches the live install
// (~/.opendeepwiki-agent), the service, the DB, or any logs.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const PS_INSTALLER = path.join(REPO_ROOT, "scripts", "install-opendeepwiki-agent.ps1");
const SH_INSTALLER = path.join(REPO_ROOT, "scripts", "install-opendeepwiki-agent.sh");

const STALE_MARKER_REASON = "publish hash does not match marker (stale/corrupt)";
const STALE_SKIP_REASON = "publish hash does not match install marker (stale/corrupt)";
const MISSING_PUBLISH_SHA_REASON = "marker has no publishSha256";
const MISSING_PUBLISH_SHA_SKIP_REASON =
  "install marker has no publishSha256 to prove the publish output";

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

// Mirror of the installer source digest formula:
//   PowerShell: $sourceDigest = Get-Sha256Text -Text ("commit=$headSha`npatch=$currentPatchSha256")
//   Bash:       SOURCE_SHA256="$(sha256_string "commit=$HEAD_SHA\npatch=$PATCH_SHA256")"
function computeSourceDigest(commit, patchSha256) {
  return sha256(`commit=${commit}\npatch=${patchSha256}`);
}

function readInstaller(filePath) {
  assert.ok(fs.existsSync(filePath), `installer source missing: ${filePath}`);
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  return raw.replace(/\r\n/g, "\n");
}

function normalizeWhitespace(text) {
  return text.replace(/\s+/g, " ").trim();
}

// Asserts `needle` occurs within `windowSize` chars after `anchor` so that a
// condition expression and its emitted reason string are tied together.
function assertNear(text, anchor, needle, label, windowSize = 700) {
  const idx = text.indexOf(anchor);
  assert.notEqual(idx, -1, `${label}: anchor not found: ${anchor}`);
  const window = text.slice(idx, idx + windowSize);
  assert.ok(
    window.includes(needle),
    `${label}: expected ${JSON.stringify(needle)} near ${JSON.stringify(anchor)}; got: ${window.slice(0, 300)}`,
  );
}

// ---------------------------------------------------------------------------
// Fixture construction
// ---------------------------------------------------------------------------

function makeFixture(overrides = {}) {
  const headSha = overrides.headSha ?? "e4068d0fb3aff95c1ea81bcb0547af3fee040305";
  const patchSha256 = overrides.patchSha256 ?? sha256("fixture-patch-v1");
  const publishSha256 = overrides.publishSha256 ?? sha256("fixture-publish-v1");
  const sourceDigest = computeSourceDigest(headSha, patchSha256);
  const hasMarker = overrides.hasMarker ?? true;
  const marker = hasMarker
    ? {
        commit: headSha,
        builtCommit: headSha,
        patchSha256,
        builtPatchSha256: patchSha256,
        sourceDigest,
        publishSha256,
        ...(overrides.markerOverrides ?? {}),
      }
    : null;

  return {
    headSha,
    patchSha256,
    publishSha256,
    sourceDigest,
    forceBuild: overrides.forceBuild ?? false,
    skipBuild: overrides.skipBuild ?? false,
    publishExists: overrides.publishExists ?? true,
    // Actual bytes currently in publish/OpenDeepWiki.dll vs the marker record.
    publishShaActual: overrides.publishShaActual ?? publishSha256,
    // ProductVersion +commit suffix read from the current publish DLL (PS1).
    publishCommitActual: overrides.publishCommitActual ?? headSha,
    markerExists: hasMarker,
    marker,
  };
}

// ---------------------------------------------------------------------------
// Pure decision models mirroring the installer's rebuild decision.
// Kept side-effect free; only fixture data is evaluated.
// ---------------------------------------------------------------------------

// Mirrors scripts/install-opendeepwiki-agent.ps1:895-943.
function evaluatePsDecision(state) {
  const marker = state.marker;
  const hasMarker = Boolean(marker);
  const previousHead = marker?.commit ?? "";
  const previousPatchSha = marker?.patchSha256 ?? "";
  const previousPublishSha = marker?.publishSha256 ?? "";
  const previousBuiltCommit = marker?.builtCommit ?? (hasMarker ? previousHead : "");
  const publishExists = state.publishExists;
  const publishInfoBeforeSha = publishExists ? state.publishShaActual : "";
  const publishInfoBeforeCommit = publishExists ? state.publishCommitActual : "";
  const headSha = state.headSha.toLowerCase();

  if (state.skipBuild) {
    const skipIssues = [];
    if (!publishExists) {
      skipIssues.push("publish output is missing");
    }
    if (publishExists && publishInfoBeforeCommit !== headSha) {
      skipIssues.push("publish ProductVersion commit does not match HEAD");
    }
    if (state.patchSha256 && !previousPatchSha) {
      skipIssues.push("install marker has no patchSha256 to prove the current patch is built");
    }
    if (previousPatchSha !== state.patchSha256) {
      skipIssues.push("patch hash changed");
    }
    if (previousHead && previousHead !== state.headSha) {
      skipIssues.push("commit changed");
    }
    if (!hasMarker && state.patchSha256) {
      skipIssues.push("no install marker exists for a patched -SkipBuild install");
    }
    if (previousPublishSha && publishExists && publishInfoBeforeSha !== previousPublishSha) {
      skipIssues.push("publish hash does not match install marker (stale/corrupt)");
    }
    if (!previousPublishSha && hasMarker && state.patchSha256) {
      skipIssues.push("install marker has no publishSha256 to prove the publish output");
    }
    return {
      rejected: skipIssues.length > 0,
      skipIssues,
      needsBuild: false,
      buildReasons: [],
    };
  }

  const buildReasons = [];
  if (state.forceBuild) buildReasons.push("ForceBuild");
  if (!publishExists) buildReasons.push("publish output missing");
  if (previousHead !== state.headSha) buildReasons.push("commit changed");
  if (previousPatchSha !== state.patchSha256) buildReasons.push("patch hash changed");
  if (!previousPublishSha) {
    buildReasons.push("marker has no publishSha256");
  } else if (publishExists && publishInfoBeforeSha !== previousPublishSha) {
    buildReasons.push("publish hash does not match marker (stale/corrupt)");
  }
  if (hasMarker && previousBuiltCommit && previousBuiltCommit !== state.headSha) {
    buildReasons.push("builtCommit mismatch");
  }
  return {
    rejected: false,
    skipIssues: [],
    needsBuild: buildReasons.length > 0,
    buildReasons,
  };
}

// Mirrors scripts/install-opendeepwiki-agent.sh:623-707.
function evaluateShDecision(state) {
  const marker = state.marker;
  const previousCommit = marker?.commit ?? "";
  const previousPatchSha = marker?.patchSha256 ?? "";
  const previousSourceSha = marker?.sourceDigest ?? "";
  const previousPublishSha = marker?.publishSha256 ?? "";
  const previousBuiltCommit = marker?.builtCommit ?? "";
  const previousBuiltPatchSha = marker?.builtPatchSha256 ?? "";
  const currentPublishSha = state.publishExists ? state.publishShaActual : "";

  if (state.skipBuild) {
    const skipIssues = [];
    if (!state.publishExists) {
      skipIssues.push("publish output is missing");
    }
    if (state.patchSha256 && !previousPatchSha) {
      skipIssues.push("install marker has no patchSha256 to prove the current patch is built");
    }
    if (previousPatchSha !== state.patchSha256) {
      skipIssues.push("patch hash changed");
    }
    if (previousCommit && previousCommit !== state.headSha) {
      skipIssues.push("commit changed");
    }
    if (!previousCommit && state.patchSha256) {
      skipIssues.push("no install marker exists for a patched --skip-build install");
    }
    if (previousCommit && !previousBuiltCommit) {
      skipIssues.push("install marker has no builtCommit");
    }
    if (previousBuiltCommit && previousBuiltCommit !== state.headSha) {
      skipIssues.push("builtCommit mismatch");
    }
    if (previousBuiltPatchSha && previousBuiltPatchSha !== state.patchSha256) {
      skipIssues.push("builtPatchSha256 mismatch");
    }
    if (previousPublishSha && currentPublishSha && previousPublishSha !== currentPublishSha) {
      skipIssues.push("publish hash does not match install marker (stale/corrupt)");
    }
    if (!previousPublishSha && previousCommit && state.patchSha256) {
      skipIssues.push("install marker has no publishSha256 to prove the publish output");
    }
    return {
      rejected: skipIssues.length > 0,
      skipIssues,
      needsBuild: false,
      buildReasons: [],
    };
  }

  const buildReasons = [];
  if (state.forceBuild) buildReasons.push("ForceBuild");
  if (!state.publishExists) buildReasons.push("publish output missing");
  if (!previousCommit) buildReasons.push("install marker missing commit");
  if (previousCommit && previousCommit !== state.headSha) buildReasons.push("commit changed");
  if (previousPatchSha !== state.patchSha256) buildReasons.push("patch hash changed");
  if (previousSourceSha !== state.sourceDigest) buildReasons.push("source digest changed");
  if (previousCommit && !previousBuiltCommit) buildReasons.push("marker has no builtCommit");
  if (previousCommit && !previousPublishSha) buildReasons.push("marker has no publishSha256");
  if (
    currentPublishSha &&
    previousPublishSha &&
    previousPublishSha !== currentPublishSha
  ) {
    buildReasons.push("publish hash does not match marker (stale/corrupt)");
  }
  if (previousBuiltCommit && previousBuiltCommit !== state.headSha) {
    buildReasons.push("builtCommit mismatch");
  }
  if (previousBuiltPatchSha && previousBuiltPatchSha !== state.patchSha256) {
    buildReasons.push("builtPatchSha256 mismatch");
  }
  return {
    rejected: false,
    skipIssues: [],
    needsBuild: buildReasons.length > 0,
    buildReasons,
  };
}

// ---------------------------------------------------------------------------
// 1. Installer source contract checks (actual files, read-only)
// ---------------------------------------------------------------------------

test("PS1 installer computes source digest from commit+patch and persists it", () => {
  const ps = readInstaller(PS_INSTALLER);
  assert.ok(
    ps.includes(
      '$sourceDigest = Get-Sha256Text -Text ("commit=$headSha`npatch=$currentPatchSha256")',
    ),
    "PS1 must compute sourceDigest from commit+patch",
  );
  for (const field of [
    "patchSha256 = $currentPatchSha256",
    "builtPatchSha256 = $currentPatchSha256",
    "publishSha256 = $finalPublishInfo.Sha256",
    "sourceDigest = $sourceDigest",
  ]) {
    assert.ok(ps.includes(field), `PS1 install marker must persist ${field}`);
  }
});

test("PS1 rebuild decision compares patch and publish hashes and detects stale publish", () => {
  const ps = readInstaller(PS_INSTALLER);

  assertNear(
    ps,
    "if ($previousPatchSha -ne $currentPatchSha256) { $buildReasons += 'patch hash changed' }",
    "patch hash changed",
    "PS1 rebuild patch hash comparison",
    700,
  );

  assertNear(
    ps,
    "if (-not $previousPublishSha) {",
    "'marker has no publishSha256'",
    "PS1 rebuild missing publishSha256 check",
    700,
  );

  // Stale publish: marker publishSha256 != actual publish DLL sha256.
  assertNear(
    ps,
    "} elseif ($publishExists -and ($publishInfoBefore.Sha256 -ne $previousPublishSha)) {",
    "'publish hash does not match marker (stale/corrupt)'",
    "PS1 rebuild stale publish detection",
    700,
  );

  assertNear(
    ps,
    "if ($previous -and $previousBuiltCommit -and ($previousBuiltCommit -ne $headSha)) {",
    "builtCommit mismatch",
    "PS1 rebuild builtCommit check",
    700,
  );

  assert.ok(
    ps.includes("$needsBuild = (-not $SkipBuild) -and ($buildReasons.Count -gt 0)"),
    "PS1 needsBuild must be driven by buildReasons",
  );
});

test("PS1 -SkipBuild rejects stale publish and missing publishSha256 instead of silently skipping", () => {
  const ps = readInstaller(PS_INSTALLER);

  assertNear(
    ps,
    "if ($previousPublishSha -and $publishExists -and ($publishInfoBefore.Sha256 -ne $previousPublishSha)) {",
    "'publish hash does not match install marker (stale/corrupt)'",
    "PS1 SkipBuild stale publish rejection",
    700,
  );

  assertNear(
    ps,
    "if (($previousPublishSha -eq '') -and $previous -and $currentPatchSha256) {",
    "'install marker has no publishSha256 to prove the publish output'",
    "PS1 SkipBuild missing publishSha256 rejection",
    700,
  );

  assertNear(
    ps,
    "if ($skipIssues.Count -gt 0) {",
    'Fail ("-SkipBuild rejected: "',
    "PS1 SkipBuild fail-closed gate",
    700,
  );
});

test("Bash installer computes source digest from commit+patch and persists it", () => {
  const sh = readInstaller(SH_INSTALLER);
  assert.match(
    sh,
    /SOURCE_SHA256="\$\(sha256_string "commit=\$HEAD_SHA\npatch=\$PATCH_SHA256"\)"/,
    "SH installer must compute SOURCE_SHA256 from commit+patch",
  );
  for (const field of [
    '"patchSha256": "$PATCH_SHA256"',
    '"builtPatchSha256": "$BUILT_PATCH_SHA256"',
    '"sourceDigest": "$SOURCE_SHA256"',
    '"publishSha256": "$PUBLISH_SHA256"',
  ]) {
    assert.ok(sh.includes(field), `SH install marker must persist ${field}`);
  }
});

test("Bash rebuild decision compares patch, source digest, and publish hashes and detects stale publish", () => {
  const sh = readInstaller(SH_INSTALLER);

  assertNear(
    sh,
    'if [ "$PREVIOUS_PATCH_SHA256" != "$PATCH_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; patch hash changed"; fi',
    "patch hash changed",
    "SH rebuild patch hash comparison",
    700,
  );

  assertNear(
    sh,
    'if [ "$PREVIOUS_SOURCE_SHA256" != "$SOURCE_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; source digest changed"; fi',
    "source digest changed",
    "SH rebuild source digest comparison",
    700,
  );

  assertNear(
    sh,
    'if [ -n "$CURRENT_PUBLISH_SHA256" ] && [ -n "$PREVIOUS_PUBLISH_SHA256" ] && [ "$PREVIOUS_PUBLISH_SHA256" != "$CURRENT_PUBLISH_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; publish hash does not match marker (stale/corrupt)"; fi',
    "publish hash does not match marker (stale/corrupt)",
    "SH rebuild stale publish detection",
    700,
  );

  assertNear(
    sh,
    'if [ -n "$PREVIOUS_COMMIT" ] && [ -z "$PREVIOUS_PUBLISH_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; marker has no publishSha256"; fi',
    "marker has no publishSha256",
    "SH rebuild missing publishSha256 check",
    700,
  );

  assertNear(
    sh,
    'if [ -n "$PREVIOUS_BUILT_PATCH_SHA256" ] && [ "$PREVIOUS_BUILT_PATCH_SHA256" != "$PATCH_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; builtPatchSha256 mismatch"; fi',
    "builtPatchSha256 mismatch",
    "SH rebuild builtPatch check",
    700,
  );
});

test("Bash --skip-build rejects stale publish and missing publishSha256", () => {
  const sh = readInstaller(SH_INSTALLER);

  assertNear(
    sh,
    'if [ -n "$PREVIOUS_PUBLISH_SHA256" ] && [ -n "$CURRENT_PUBLISH_SHA256" ] && [ "$PREVIOUS_PUBLISH_SHA256" != "$CURRENT_PUBLISH_SHA256" ]; then',
    "publish hash does not match install marker (stale/corrupt)",
    "SH skip-build stale publish rejection",
    700,
  );

  assertNear(
    sh,
    'if [ -z "$PREVIOUS_PUBLISH_SHA256" ] && [ -n "$PREVIOUS_COMMIT" ] && [ -n "$PATCH_SHA256" ]; then',
    "install marker has no publishSha256 to prove the publish output",
    "SH skip-build missing publishSha256 rejection",
    700,
  );

  assertNear(
    sh,
    'if [ -n "$SKIP_ISSUES" ]; then',
    'die "--skip-build rejected:',
    "SH skip-build fail-closed gate",
    700,
  );
});

// ---------------------------------------------------------------------------
// 2. Pure decision fixture tests (stale publish + patch/source/publish hashes)
// ---------------------------------------------------------------------------

test("source digest formula changes when commit or patch changes", () => {
  const base = computeSourceDigest("a".repeat(40), sha256("patch-v1"));
  const patchChanged = computeSourceDigest("a".repeat(40), sha256("patch-v2"));
  const commitChanged = computeSourceDigest("b".repeat(40), sha256("patch-v1"));

  assert.notEqual(base, patchChanged);
  assert.notEqual(base, commitChanged);
  assert.match(base, /^[0-9a-f]{64}$/);
});

test("both installer decision models accept a fully matching install without rebuild", () => {
  const fixture = makeFixture();

  const ps = evaluatePsDecision(fixture);
  assert.equal(ps.rejected, false);
  assert.equal(ps.needsBuild, false, `PS unexpected reasons: ${ps.buildReasons.join(", ")}`);
  assert.deepEqual(ps.buildReasons, []);

  const sh = evaluateShDecision(fixture);
  assert.equal(sh.rejected, false);
  assert.equal(sh.needsBuild, false, `SH unexpected reasons: ${sh.buildReasons.join(", ")}`);
  assert.deepEqual(sh.buildReasons, []);

  const psSkip = evaluatePsDecision({ ...fixture, skipBuild: true });
  assert.equal(psSkip.rejected, false);
  assert.deepEqual(psSkip.skipIssues, []);
  const shSkip = evaluateShDecision({ ...fixture, skipBuild: true });
  assert.equal(shSkip.rejected, false);
  assert.deepEqual(shSkip.skipIssues, []);
});

test("stale publish (marker hash != actual publish DLL hash) triggers rebuild in both models", () => {
  const fixture = makeFixture({
    markerOverrides: { publishSha256: sha256("fixture-publish-previous") },
    publishShaActual: sha256("fixture-publish-stale"),
  });

  const ps = evaluatePsDecision(fixture);
  assert.equal(ps.needsBuild, true);
  assert.ok(
    ps.buildReasons.includes(STALE_MARKER_REASON),
    `PS reasons: ${ps.buildReasons.join(", ")}`,
  );

  const sh = evaluateShDecision(fixture);
  assert.equal(sh.needsBuild, true);
  assert.ok(
    sh.buildReasons.includes(STALE_MARKER_REASON),
    `SH reasons: ${sh.buildReasons.join(", ")}`,
  );
});

test("stale publish is rejected under -SkipBuild/--skip-build in both models", () => {
  const fixture = makeFixture({
    skipBuild: true,
    markerOverrides: { publishSha256: sha256("fixture-publish-previous") },
    publishShaActual: sha256("fixture-publish-stale"),
  });

  const ps = evaluatePsDecision(fixture);
  assert.equal(ps.rejected, true);
  assert.ok(
    ps.skipIssues.includes(STALE_SKIP_REASON),
    `PS skip issues: ${ps.skipIssues.join("; ")}`,
  );

  const sh = evaluateShDecision(fixture);
  assert.equal(sh.rejected, true);
  assert.ok(
    sh.skipIssues.includes(STALE_SKIP_REASON),
    `SH skip issues: ${sh.skipIssues.join("; ")}`,
  );
});

test("patch hash change triggers rebuild and changes source digest in both models", () => {
  const base = makeFixture();
  const fixture = makeFixture({
    patchSha256: sha256("fixture-patch-v2"),
    markerOverrides: {
      patchSha256: base.patchSha256,
      builtPatchSha256: base.patchSha256,
      sourceDigest: base.sourceDigest,
      publishSha256: base.publishSha256,
    },
    publishShaActual: base.publishSha256,
  });

  assert.notEqual(fixture.sourceDigest, base.sourceDigest);

  const ps = evaluatePsDecision(fixture);
  assert.equal(ps.needsBuild, true);
  assert.ok(
    ps.buildReasons.some((reason) => reason.includes("patch hash changed")),
    `PS reasons: ${ps.buildReasons.join(", ")}`,
  );

  const sh = evaluateShDecision(fixture);
  assert.equal(sh.needsBuild, true);
  assert.ok(
    sh.buildReasons.some((reason) => reason.includes("patch hash changed")),
    `SH reasons: ${sh.buildReasons.join(", ")}`,
  );
  assert.ok(
    sh.buildReasons.some((reason) => reason.includes("source digest changed")),
    `SH reasons: ${sh.buildReasons.join(", ")}`,
  );
});

test("source digest drift in marker triggers rebuild in Bash model", () => {
  const base = makeFixture();
  const fixture = makeFixture({
    markerOverrides: {
      sourceDigest: sha256("fixture-old-source-digest"),
      publishSha256: base.publishSha256,
    },
    publishShaActual: base.publishSha256,
  });

  const sh = evaluateShDecision(fixture);
  assert.equal(sh.needsBuild, true);
  assert.ok(
    sh.buildReasons.includes("source digest changed"),
    `SH reasons: ${sh.buildReasons.join(", ")}`,
  );
  assert.equal(
    sh.buildReasons.includes(STALE_MARKER_REASON),
    false,
    "source digest drift alone must not be misreported as stale publish",
  );
});

test("missing publishSha256 in marker triggers rebuild and SkipBuild rejection", () => {
  const fixture = makeFixture({
    markerOverrides: { publishSha256: "" },
  });

  const ps = evaluatePsDecision(fixture);
  assert.equal(ps.needsBuild, true);
  assert.ok(
    ps.buildReasons.includes(MISSING_PUBLISH_SHA_REASON),
    `PS reasons: ${ps.buildReasons.join(", ")}`,
  );

  const sh = evaluateShDecision(fixture);
  assert.equal(sh.needsBuild, true);
  assert.ok(
    sh.buildReasons.includes(MISSING_PUBLISH_SHA_REASON),
    `SH reasons: ${sh.buildReasons.join(", ")}`,
  );

  const psSkip = evaluatePsDecision({ ...fixture, skipBuild: true });
  assert.equal(psSkip.rejected, true);
  assert.ok(
    psSkip.skipIssues.includes(MISSING_PUBLISH_SHA_SKIP_REASON),
    `PS skip issues: ${psSkip.skipIssues.join("; ")}`,
  );

  const shSkip = evaluateShDecision({ ...fixture, skipBuild: true });
  assert.equal(shSkip.rejected, true);
  assert.ok(
    shSkip.skipIssues.includes(MISSING_PUBLISH_SHA_SKIP_REASON),
    `SH skip issues: ${shSkip.skipIssues.join("; ")}`,
  );
});

test("ForceBuild triggers rebuild even when commit/patch/source/publish hashes match", () => {
  const fixture = makeFixture({ forceBuild: true });

  const ps = evaluatePsDecision(fixture);
  assert.equal(ps.needsBuild, true);
  assert.ok(ps.buildReasons.includes("ForceBuild"));

  const sh = evaluateShDecision(fixture);
  assert.equal(sh.needsBuild, true);
  assert.ok(sh.buildReasons.includes("ForceBuild"));
});

test("fresh install without marker or publish triggers rebuild in both models", () => {
  const fixture = makeFixture({ hasMarker: false, publishExists: false });

  const ps = evaluatePsDecision(fixture);
  assert.equal(ps.needsBuild, true);
  assert.ok(ps.buildReasons.includes("publish output missing"), ps.buildReasons.join(", "));

  const sh = evaluateShDecision(fixture);
  assert.equal(sh.needsBuild, true);
  assert.ok(sh.buildReasons.includes("publish output missing"), sh.buildReasons.join(", "));
});

test("builtCommit and builtPatchSha256 mismatches trigger rebuild", () => {
  const headFixture = makeFixture({
    markerOverrides: {
      builtCommit: "c".repeat(40),
    },
  });

  const ps = evaluatePsDecision(headFixture);
  assert.equal(ps.needsBuild, true);
  assert.ok(
    ps.buildReasons.some((reason) => reason.includes("builtCommit mismatch")),
    `PS reasons: ${ps.buildReasons.join(", ")}`,
  );

  const shHead = evaluateShDecision(headFixture);
  assert.equal(shHead.needsBuild, true);
  assert.ok(
    shHead.buildReasons.some((reason) => reason.includes("builtCommit mismatch")),
    `SH reasons: ${shHead.buildReasons.join(", ")}`,
  );

  const base = makeFixture();
  const builtPatchFixture = makeFixture({
    markerOverrides: {
      builtPatchSha256: sha256("fixture-old-built-patch"),
      publishSha256: base.publishSha256,
    },
    publishShaActual: base.publishSha256,
  });

  const sh = evaluateShDecision(builtPatchFixture);
  assert.equal(sh.needsBuild, true);
  assert.ok(
    sh.buildReasons.some((reason) => reason.includes("builtPatchSha256 mismatch")),
    `SH reasons: ${sh.buildReasons.join(", ")}`,
  );
});

test("PS1 SkipBuild rejects publish ProductVersion commit mismatch with HEAD", () => {
  const fixture = makeFixture({
    skipBuild: true,
    publishCommitActual: "d".repeat(40),
  });

  const ps = evaluatePsDecision(fixture);
  assert.equal(ps.rejected, true);
  assert.ok(
    ps.skipIssues.some((issue) => issue.includes("ProductVersion commit")),
    `PS skip issues: ${ps.skipIssues.join("; ")}`,
  );
  // Sanity: the same mismatch is not a normal-build reason once hashes match.
  const normal = evaluatePsDecision({ ...fixture, skipBuild: false });
  assert.equal(normal.needsBuild, false);
});
