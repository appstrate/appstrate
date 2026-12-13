// SPDX-License-Identifier: Apache-2.0

/**
 * Detect breaking changes in the OpenAPI spec by comparing against a baseline.
 *
 * Breaking changes (exit code 1):
 *   - Removed endpoints (path+method gone)
 *   - Removed response fields (property removed from response schema)
 *   - Added required fields to request bodies (every media type, not only JSON)
 *   - A required request body added to an operation that had none, or a
 *     request body changed from optional to required (`requestBody.required`)
 *   - Changed field types (string → number, etc.)
 *   - Removed enum values
 *   - Changed response status codes (removed status code)
 *
 * Non-breaking changes (info only):
 *   - New endpoints
 *   - New optional request/response fields
 *   - An optional request body added, a request body removed or made optional
 *   - New enum values
 *   - New response status codes
 *
 * Usage:
 *   bun scripts/detect-breaking-changes.ts                  # Compare against baseline
 *   bun scripts/detect-breaking-changes.ts --update-baseline # Save current spec as baseline
 *   bun scripts/detect-breaking-changes.ts --against <ref>  # Compare against the baseline at a git ref
 *                                                            # (e.g. the last release tag); writes nothing
 *
 * The comparison rules live in `scripts/lib/openapi-breaking-changes.ts`, where
 * `scripts/test/openapi-breaking-changes.test.ts` exercises each of them.
 */
import { resolve } from "node:path";
import { buildOpenApiSpec } from "../apps/api/src/openapi/index.ts";
import { collectModuleOpenApi, stripModuleContributions } from "./lib/module-openapi.ts";
import { compareSpecs } from "./lib/openapi-breaking-changes.ts";
import { format, resolveConfig } from "prettier";

const BASELINE_PATH = resolve(import.meta.dir, "../apps/api/src/openapi/baseline.json");

// ═══════════════════════════════════════════════════
// Auto-discover built-in modules and collect their OpenAPI contributions
// ═══════════════════════════════════════════════════
// Uses the shared helper in scripts/lib/module-openapi.ts so discovery logic
// stays in one place (also consumed by verify-openapi.ts). We cannot boot the
// module loader here since it requires a full init context — the helper
// imports each module's default export statically.
//
// NOTE: module-owned contributions (paths, component schemas, tags) are
// stripped from BOTH the baseline and the current spec before comparison.
// This keeps the breaking-change detector agnostic of modules — disabling a
// module should not register as a breaking change, and older baselines that
// still contain module artefacts should not produce a false diff either.

const {
  paths: modulePaths,
  componentSchemas: moduleComponentSchemas,
  tags: moduleTags,
  ownedPathKeys,
  ownedSchemaNames,
  ownedTagNames,
} = await collectModuleOpenApi();

const openApiSpec = buildOpenApiSpec(modulePaths, moduleComponentSchemas, moduleTags);

const ownedContributions = {
  paths: ownedPathKeys,
  schemaNames: ownedSchemaNames,
  tagNames: ownedTagNames,
};

// ═══════════════════════════════════════════════════
// Main
// ═══════════════════════════════════════════════════

const updateBaseline = process.argv.includes("--update-baseline");

const againstIndex = process.argv.indexOf("--against");
const againstRef = againstIndex === -1 ? null : process.argv[againstIndex + 1];

// Strip module-owned contributions (paths, schemas, tags) from the current spec —
// the baseline tracks core API surface only, so disabling or removing a module is
// never a breaking change.
const fullCurrentSpec = JSON.parse(JSON.stringify(openApiSpec));
const currentSpec = stripModuleContributions(fullCurrentSpec, ownedContributions);

if (updateBaseline) {
  // Formatted through Prettier, not just `JSON.stringify(…, null, 2)`.
  // The two disagree on this file by ~4950 lines while the SPEC is
  // byte-identical, so a raw write buries every real change in formatting
  // churn AND leaves `bun run check` red on `format:check` until somebody
  // runs Prettier by hand. Formatting here makes a no-op regeneration
  // produce a no-op diff, which is what lets the diff be read at all.
  const formatted = await format(JSON.stringify(currentSpec, null, 2), {
    ...(await resolveConfig(BASELINE_PATH)),
    filepath: BASELINE_PATH,
  });
  await Bun.write(BASELINE_PATH, formatted);
  console.log(`\n  Baseline updated: ${BASELINE_PATH}`);
  console.log(
    `  Endpoints: ${Object.entries(currentSpec.paths || {}).reduce((n: number, [, m]) => n + Object.keys(m as object).length, 0)} (core only; module paths excluded)`,
  );
  console.log();
  process.exit(0);
}

// Read baseline: the file, or the one a git ref holds
let baselineText: string;
if (againstRef != null) {
  const show = Bun.spawnSync(["git", "show", `${againstRef}:apps/api/src/openapi/baseline.json`], {
    cwd: resolve(import.meta.dir, ".."),
    maxBuffer: 256 * 1024 * 1024,
  });
  if (show.exitCode !== 0) {
    console.error(`\n  --against ${againstRef}: ${show.stderr.toString().trim()}\n`);
    process.exit(1);
  }
  baselineText = show.stdout.toString();
} else {
  const baselineFile = Bun.file(BASELINE_PATH);
  if (!(await baselineFile.exists())) {
    console.error(`\n  No baseline found at ${BASELINE_PATH}`);
    console.error(`  Run with --update-baseline to create one.\n`);
    process.exit(1);
  }
  baselineText = await baselineFile.text();
}

// Also strip from the baseline in case an older baseline still contains
// module-owned contributions — the comparison must be symmetric.
const baseline = stripModuleContributions(JSON.parse(baselineText), ownedContributions);
const changes = compareSpecs(baseline, currentSpec);

const breaking = changes.filter((c) => c.level === "breaking");
const info = changes.filter((c) => c.level === "info");

console.log(`\n  OpenAPI Breaking Change Detection${againstRef ? ` (against ${againstRef})` : ""}`);
console.log(`  ${"=".repeat(40)}`);

if (breaking.length > 0) {
  console.log(`\n  BREAKING CHANGES (${breaking.length}):\n`);
  for (const c of breaking) {
    console.log(`  ERROR  ${c.message}`);
  }
}

if (info.length > 0) {
  console.log(`\n  Non-breaking changes (${info.length}):\n`);
  for (const c of info) {
    console.log(`  INFO   ${c.message}`);
  }
}

if (breaking.length === 0 && info.length === 0) {
  console.log(`\n  No changes detected against baseline.`);
}

console.log(`\n  ${"=".repeat(40)}`);
console.log(
  `  ${breaking.length === 0 ? "PASSED" : "FAILED"} — ${breaking.length} breaking, ${info.length} non-breaking`,
);
console.log(`  ${"=".repeat(40)}\n`);

process.exit(breaking.length > 0 ? 1 : 0);
