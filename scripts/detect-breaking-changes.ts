// SPDX-License-Identifier: Apache-2.0

/**
 * Detect breaking changes in the OpenAPI spec by comparing it against a baseline, with
 * oasdiff (`scripts/lib/oasdiff.ts`). A change oasdiff rates `ERR` exits 1; every change
 * is printed.
 *
 * Against the committed baseline (the default, run by `bun run check`) it also exits 1 when
 * that baseline differs in any way from the spec the code generates, a change oasdiff rates
 * `INFO` or does not report at all (an added endpoint, an `example`) included: the baseline
 * is then regenerated in the same PR (`bun run openapi:baseline`), so a comparison against a
 * release tag's baseline sees everything that release changed.
 *
 * A deliberate break is acknowledged by regenerating the baseline in the same PR and
 * declaring it in the CHANGELOG.
 *
 * Usage:
 *   bun scripts/detect-breaking-changes.ts                  # Compare against baseline
 *   bun scripts/detect-breaking-changes.ts --update-baseline # Save current spec as baseline
 *   bun scripts/detect-breaking-changes.ts --against <ref>  # Compare against the baseline at a git ref
 *                                                            # (e.g. the last release tag); writes nothing
 *   bun scripts/detect-breaking-changes.ts --against-latest-release
 *                                                            # --against the newest `v*` tag
 *   ... --report-only                                        # Print the verdict, always exit 0
 *                                                            # (`bun run release:breaking`, CI)
 */
import { resolve } from "node:path";
import { buildOpenApiSpec } from "../apps/api/src/openapi/index.ts";
import { collectModuleOpenApi, stripModuleContributions } from "./lib/module-openapi.ts";
import { baselineDrift, compareWithOasdiff } from "./lib/oasdiff.ts";
import { gitTags, newestTag } from "./verify-release-version.ts";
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

const reportOnly = process.argv.includes("--report-only");

const againstIndex = process.argv.indexOf("--against");
let againstRef = againstIndex === -1 ? null : (process.argv[againstIndex + 1] ?? null);
if (againstIndex !== -1 && (againstRef === null || againstRef.startsWith("--"))) {
  console.error("\n  --against needs a git ref (e.g. a release tag).\n");
  process.exit(1);
}
if (process.argv.includes("--against-latest-release")) {
  againstRef = newestTag(gitTags());
  if (againstRef === null) {
    console.error(
      "\n  --against-latest-release: no `v*` tag in this checkout. Fetch the tags " +
        "(`git fetch --tags`) and run it again.\n",
    );
    process.exit(1);
  }
}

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

const committedBaseline = JSON.parse(baselineText);
const drift = againstRef == null ? baselineDrift(committedBaseline, currentSpec) : [];

// Also strip from the baseline in case an older baseline still contains
// module-owned contributions — the comparison must be symmetric.
const baseline = stripModuleContributions(committedBaseline, ownedContributions);
const { breaking, report } = await compareWithOasdiff(baseline, currentSpec);

console.log(`\n  OpenAPI Breaking Change Detection${againstRef ? ` (against ${againstRef})` : ""}`);
console.log(`  ${"=".repeat(40)}\n`);
console.log(report);
if (drift.length > 0) {
  console.log(
    `\n  The committed baseline (apps/api/src/openapi/baseline.json) differs from the generated ` +
      `spec at ${drift.length} member(s):`,
  );
  for (const pointer of drift) console.log(`    ${pointer}`);
  console.log("  Regenerate it with `bun run openapi:baseline` and commit it.");
}
const verdict = breaking
  ? "FAILED — breaking changes (error) above"
  : drift.length > 0
    ? "FAILED — the committed baseline is stale"
    : "PASSED";
console.log(`\n  ${"=".repeat(40)}`);
console.log(`  ${reportOnly ? `REPORT ONLY — ${verdict}` : verdict}`);
console.log(`  ${"=".repeat(40)}\n`);

process.exit(!reportOnly && (breaking || drift.length > 0) ? 1 : 0);
