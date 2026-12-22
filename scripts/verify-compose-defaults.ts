// SPDX-License-Identifier: Apache-2.0

/**
 * Verify that compose files don't re-declare env defaults that are
 * already defined in `packages/env/src/index.ts` (the Zod schema).
 *
 * The duplication risk is real: a `MODULES` default that drifts in compose
 * from the schema ships a self-host install with zero model providers.
 * This guard catches the same class of bug
 * at PR time.
 *
 * The table + extraction + analysis live in `apps/cli/src/lib/compose-defaults.ts`; the schema
 * population is unioned with every discovered module schema.
 *
 * It also holds the shape every compose file an operator runs relies on: the platform service
 * takes the whole `.env` through `env_file`, so no list of variables has to follow the schema.
 *
 * Usage: bun scripts/verify-compose-defaults.ts
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { envSchema } from "../packages/env/src/index.ts";
import {
  analyzeComposeDefaults,
  CODE_DEFAULTS,
  extractComposeDefaults,
  SCHEMA_SOURCE,
  type ComposeDefaultForm,
  type ComposeFinding,
} from "../apps/cli/src/lib/compose-defaults.ts";
import { moduleEnvSchemas } from "./lib/module-env-schemas.ts";
import { COMPOSE_GLOBS, trackedFiles } from "./lib/tracked-files.ts";

const REPO_ROOT = join(import.meta.dir, "..");

/**
 * Does this field's schema supply a value the environment did not?
 *
 * Three Zod nodes do: `.default()`, `.prefault()` and `.catch()`. From
 * compose's point of view they are indistinguishable — the schema produces the
 * value, so a YAML line pinning the same one is that duplication. `.catch`
 * and `.prefault` appear zero times in the schema today; they are here so that
 * the day one does, the gate does not silently stop seeing that variable.
 *
 * The recursion exists for ONE node: `.transform()` wraps its subject in a
 * pipe, so the helper-wrapped fields (`boolEnv("false")`, `jsonEnv<T>("[]")` —
 * `z.string().default(d).transform(…)`) present as `pipe`, with the default on
 * the `in` side. Measured 2026-08-26: 47 of the 67 defaults sit on the top
 * node and 20 sit under a pipe, so reading only the top node would under-report
 * by 20. Two further pipes carry no default at all (`PLATFORM_API_URL`,
 * whose transform maps `""` to `undefined`), which is why the recursion asks
 * the `in` side rather than assuming a pipe implies a default.
 *
 * What this deliberately does NOT see: a value materialised inside the
 * transform body itself (`.transform((v) => v ?? "512")`). Recognising that
 * needs the function evaluated. A variable defaulted only that way is not
 * reported as defaulted, and a compose file pinning its value passes this gate.
 * A known hole, not a covered case.
 */
export function suppliesValue(schema: unknown): boolean {
  const def = (schema as { _def?: { type?: string; in?: unknown } } | null)?._def;
  if (!def) return false;
  if (def.type === "default" || def.type === "prefault" || def.type === "catch") return true;
  if (def.type === "pipe") return suppliesValue(def.in);
  return false;
}

/**
 * The env vars `packages/env/src/index.ts` declares, and which of them the
 * schema gives a value to — read off the schema OBJECT, not its source text.
 *
 * This used to parse the file as text, anchoring key names on exactly four
 * spaces of indent. That anchor was fail-OPEN — reformatting `z.object({ … })`
 * emptied both sets, and an empty set produces no findings and a green tick —
 * so three vacuity floors and a self-check grew around it to notice the
 * degradation, and that machinery became most of this file.
 *
 * Importing the schema removes the failure mode instead of instrumenting it: a
 * rename is a TypeScript error, a broken import throws at load, and there is no
 * formatting of the source that changes what `envSchema.shape` contains. The
 * two functions agreed exactly on today's schema when the swap was made
 * (99 keys, 67 defaulted, identical member-for-member), so this is a
 * simplification and not a change of verdict.
 *
 * Importing `@appstrate/env` has no import-time side effect: `createEnvGetter`
 * is lazy, so nothing reads `process.env` or throws at module scope.
 */
export function readSchemaDefaults(): { keys: Set<string>; defaulted: Set<string> } {
  const keys = new Set<string>();
  const defaulted = new Set<string>();
  for (const [name, field] of Object.entries(envSchema.shape)) {
    keys.add(name);
    if (suppliesValue(field)) defaulted.add(name);
  }
  return { keys, defaulted };
}

/**
 * Every tracked compose file, discovered — not enumerated.
 *
 * A hardcoded list only covers the files someone remembered to add, and this
 * one twice did not: it scanned the four `examples/self-hosting/` files while
 * skipping both root ones, then both root ones while skipping the two under
 * `test/setup/`. Discovery removes the remembering step — a NEW compose file
 * is covered the day it is committed, which is the property the list could
 * never have.
 *
 * The discovery itself (and the reason it reads the git index rather than the
 * filesystem — the untracked, local-only `docker-compose.override.yml` is a
 * developer's own machine and not this gate's business) lives in
 * `scripts/lib/tracked-files.ts`, shared with the two sibling gates.
 *
 * `"fail"`, not `"skip"`, and that is the whole point of the argument being
 * required. This gate's file list IS its coverage: every file it does not read
 * is a compose file whose defaults nothing compared. Measured with the silent
 * skip in place, `rm docker-compose.yml` — the root file this gate exists for —
 * gave `✓ … across 8 compose files` and exit 0, the drop from 9 to 8 being the
 * only evidence anywhere that the gate had stopped looking. Under `"fail"` the
 * same deletion names the file and exits non-zero. `lint.ts` and
 * `lint-manifest-casing.ts` take the other answer, for their own stated reason.
 */
const COMPOSE_FILES = trackedFiles(COMPOSE_GLOBS, "compose file", "fail");

/**
 * The repair differs by shape, and printing one instruction for both would
 * send half the readers to the wrong edit: an interpolation still lets the
 * host environment win, while a literal pins the value outright and has to go
 * away entirely.
 */
const REPAIR: Record<ComposeDefaultForm, string> = {
  interpolation:
    "fix: delete the line where `env_file` delivers the operator's `.env`; elsewhere keep the name alone.",
  literal: "fix: delete the line — the value is PINNED, so the schema default never applies.",
};

/** A finding tagged with the file it came from (the lib is per-content). */
type FileFinding = ComposeFinding & { file: string };

/**
 * A compose file pins a default for a variable the schema gives a default to,
 * and `CODE_DEFAULTS` does not name it — so nothing compared the two values.
 *
 * This is a finding ABOUT THE GATE, not about the compose file: the YAML value
 * may well be correct. What is wrong is that it was never checked. Reporting it
 * as an error is the point — silence here is exactly how a gate ends up
 * measuring 3 of the 17 variables in front of it and printing a tick.
 */
interface TableGapFinding {
  file: string;
  line: number;
  varName: string;
  yamlDefault: string;
}

/**
 * The gap findings in one compose file's text. Pure — content in, findings out,
 * so `scripts/test/verify-compose-defaults.test.ts` can hold a synthetic
 * compose against it without a tracked file or a git write.
 */
export function findTableGaps(
  content: string,
  schemaDefaulted: ReadonlySet<string>,
): Omit<TableGapFinding, "file">[] {
  const gaps: Omit<TableGapFinding, "file">[] = [];
  for (const match of extractComposeDefaults(content)) {
    if (match.varName in CODE_DEFAULTS) continue;
    if (!schemaDefaulted.has(match.varName)) continue;
    gaps.push({ line: match.line, varName: match.varName, yamlDefault: match.yamlDefault });
  }
  return gaps;
}

/**
 * The compose files that run the platform for an operator. Each one must take the operator's
 * `.env` whole (Class 4) and name no variable without a value (Class 5).
 *
 * A LIST, not a heuristic. "Uses `env_file`" would select the same files today and would stop
 * selecting one the moment someone removed the line — which is the edit this rule exists to
 * refuse. A path here is wrong only in the direction that fails loudly: `main` refuses an entry
 * with no file behind it.
 */
export const PLATFORM_COMPOSE_FILES = [
  "docker-compose.yml",
  "deploy/docker-compose.yml",
  "examples/self-hosting/docker-compose.yml",
  "examples/self-hosting/docker-compose.tier1.yml",
  "examples/self-hosting/docker-compose.tier2.yml",
  "examples/self-hosting/docker-compose.tier3.yml",
] as const;

/**
 * Whether one file hands the operator's `.env` to its `appstrate` service. Without it a variable
 * reaches the container only when `environment:` names it, and one set in `.env` but not listed
 * is ignored with nothing pointing at the compose file.
 */
export function deliversOperatorEnv(content: string): boolean {
  const { services } = Bun.YAML.parse(content) as {
    services: Record<string, { env_file?: string[] } | undefined>;
  };
  return services.appstrate?.env_file?.includes(".env") ?? false;
}

/** A variable named with no value in a file that already takes the whole `.env`. */
export interface BareNameFinding {
  file: string;
  line: number;
  varName: string;
}

/** `- FOO` with nothing after it: a name, no `=`, no value. */
const BARE_ENV_ENTRY = /^\s+- ([A-Z_][A-Z0-9_]*)\s*$/;

/**
 * Every bare name in one file. Pure, so the test can drive both verdicts on synthetic content.
 *
 * In a raw run a bare name is redundant with `env_file`. Under Coolify it is harmful: every key
 * an `environment:` block names is MATERIALISED, a bare `- FOO` becoming `FOO: ''`, so "unset"
 * cannot be expressed. Measured 2026-09-18 on `deploy/`, after it took production down: a
 * `BILLING_RECONCILIATION_BATCH_SIZE` that arrived as `''` was coerced to 0 and refused at boot.
 *
 * The repair is never "give it a value here" — that re-pins a default the schema already owns,
 * which is Class 1.
 */
export function findBareNames(content: string): Omit<BareNameFinding, "file">[] {
  return content
    .split("\n")
    .map((line, index) => ({ line: index + 1, match: BARE_ENV_ENTRY.exec(line) }))
    .filter((entry): entry is { line: number; match: RegExpExecArray } => entry.match !== null)
    .map((entry) => ({ line: entry.line, varName: entry.match[1]! }));
}

/** A `SANDBOX_ADAPTER` interpolation that supplies a value when the operator set none. */
export interface SandboxFallbackFinding {
  file: string;
  line: number;
  fallback: string;
}

/**
 * `${SANDBOX_ADAPTER:-x}` (unset or empty) and `${SANDBOX_ADAPTER-x}` (unset): both forms compose
 * substitutes when the operator named nothing. An empty `x` supplies no backend and is not one.
 */
const SANDBOX_ADAPTER_FALLBACK = /\$\{SANDBOX_ADAPTER:?-([^}]*)\}/g;

/**
 * Every line of one compose file that gives `SANDBOX_ADAPTER` a fallback value. Pure, so the test
 * drives both verdicts on synthetic content.
 *
 * Not a schema default (the variable has none, so Class 1 never sees it): a sandbox backend is
 * named by the operator or absent, and an instance must never fall back to one its operator did
 * not name.
 */
export function findSandboxAdapterFallbacks(
  content: string,
): Omit<SandboxFallbackFinding, "file">[] {
  return content.split("\n").flatMap((line, index) =>
    [...line.matchAll(SANDBOX_ADAPTER_FALLBACK)]
      .map((match) => match[1]!.trim())
      .filter((fallback) => fallback !== "")
      .map((fallback) => ({ line: index + 1, fallback })),
  );
}

async function main(): Promise<number> {
  const findings: FileFinding[] = [];
  const gaps: TableGapFinding[] = [];
  const undelivered: string[] = [];
  const bare: BareNameFinding[] = [];
  const sandboxFallbacks: SandboxFallbackFinding[] = [];

  const { keys: platformKeys, defaulted: platformDefaulted } = readSchemaDefaults();
  const moduleEnv = await moduleEnvSchemas(REPO_ROOT);
  const schemaKeys = new Set(platformKeys);
  const schemaDefaulted = new Set(platformDefaulted);
  for (const module of moduleEnv.schemas) {
    for (const [name, field] of Object.entries(module.shape)) {
      schemaKeys.add(name);
      if (suppliesValue(field)) schemaDefaulted.add(name);
    }
  }

  const unmatched = PLATFORM_COMPOSE_FILES.filter((file) => !COMPOSE_FILES.includes(file));
  if (unmatched.length > 0) {
    console.error(
      `\x1b[31m✗\x1b[0m verify-compose-defaults: PLATFORM_COMPOSE_FILES names ` +
        `${unmatched.length} file(s) this gate does not read: ${unmatched.join(", ")}. The checks ` +
        `over them would pass vacuously. Update the constant, or restore the file.`,
    );
    return 1;
  }

  for (const file of COMPOSE_FILES) {
    const content = readFileSync(join(REPO_ROOT, file), "utf-8");
    for (const finding of analyzeComposeDefaults(content)) {
      findings.push({ ...finding, file });
    }
    for (const gap of findTableGaps(content, schemaDefaulted)) {
      gaps.push({ ...gap, file });
    }
    for (const finding of findSandboxAdapterFallbacks(content)) {
      sandboxFallbacks.push({ ...finding, file });
    }
    if (PLATFORM_COMPOSE_FILES.includes(file as (typeof PLATFORM_COMPOSE_FILES)[number])) {
      if (!deliversOperatorEnv(content)) undelivered.push(file);
      for (const finding of findBareNames(content)) {
        bare.push({ ...finding, file });
      }
    }
  }

  if (
    findings.length === 0 &&
    gaps.length === 0 &&
    undelivered.length === 0 &&
    bare.length === 0 &&
    sandboxFallbacks.length === 0
  ) {
    // What was compared, so a reader can tell at a glance which two populations
    // met: the compose files scanned, and the schema vars they were checked
    // against. Not a diagnostic — nothing here is load-bearing for correctness.
    const moduleKeyCount = moduleEnv.schemas.reduce((n, m) => n + Object.keys(m.shape).length, 0);
    console.log(
      `\x1b[32m✓\x1b[0m verify-compose-defaults: no duplicated env defaults across ${COMPOSE_FILES.length} compose files ` +
        `(${schemaDefaulted.size} of ${schemaKeys.size} env vars carry a schema default — ` +
        `${SCHEMA_SOURCE} plus ${moduleKeyCount} var(s) from ${moduleEnv.schemas.length} module schema(s); ` +
        `all compose-pinned vars covered by the table; ` +
        `${PLATFORM_COMPOSE_FILES.length} platform file(s) take the whole .env and name no bare variable; ` +
        `no SANDBOX_ADAPTER fallback).`,
    );
    return 0;
  }

  const duplicates = findings.filter((f) => f.kind === "duplicate");
  const drifts = findings.filter((f) => f.kind === "allowlist-drift");

  console.error(
    `\x1b[31m✗\x1b[0m verify-compose-defaults: ` +
      `${findings.length + gaps.length + undelivered.length + bare.length + sandboxFallbacks.length} ` +
      `issue(s) found (${duplicates.length} duplicates, ${drifts.length} ALLOWLIST drift, ` +
      `${gaps.length} table gap, ${undelivered.length} file without env_file, ` +
      `${bare.length} bare name, ` +
      `${sandboxFallbacks.length} SANDBOX_ADAPTER fallback).\n`,
  );

  if (sandboxFallbacks.length > 0) {
    console.error(`\x1b[1m── Class 6: SANDBOX_ADAPTER falls back to a backend ──\x1b[0m`);
    console.error(
      `SANDBOX_ADAPTER names the backend that starts a run's sandbox, and it has no default: an\n` +
        `instance must never fall back to a backend its operator did not name. Unset, the instance\n` +
        `has no sandbox and refuses at launch the runs that need one, naming the variable; a\n` +
        `fallback here would instead start sandboxes on a backend nobody chose.\n` +
        `Fix: delete the line. The operator's choice, which the installer writes to .env, arrives\n` +
        `through \`env_file\`.\n`,
    );
    for (const f of sandboxFallbacks) {
      console.error(
        `  \x1b[1m${f.file}:${f.line}\x1b[0m  SANDBOX_ADAPTER falls back to ${JSON.stringify(f.fallback)}`,
      );
    }
    console.error("");
  }

  if (bare.length > 0) {
    console.error(`\x1b[1m── Class 5: variable named without a value ──\x1b[0m`);
    console.error(
      `These files already hand the platform the operator's whole \`.env\` through \`env_file:\`, so\n` +
        `a bare entry adds nothing in a raw run. An orchestrator that rewrites every key an\n` +
        `\`environment:\` block NAMES into \`KEY: ''\` (Coolify does) turns it into "set to the empty\n` +
        `string" instead of "unset, let the schema default apply".\n` +
        `Fix: delete the entry. Keep in \`environment:\` only what the compose file itself computes or\n` +
        `must force: a service hostname, an image ref, a remap of one variable onto another.\n`,
    );
    for (const b of bare) {
      console.error(`  \x1b[1m${b.file}:${b.line}\x1b[0m  ${b.varName}`);
    }
    console.error("");
  }

  if (undelivered.length > 0) {
    console.error(`\x1b[1m── Class 4: the operator's .env does not reach the platform ──\x1b[0m`);
    console.error(
      `The \`appstrate\` service of these files has no \`env_file: [.env]\`. A variable the operator\n` +
        `sets in .env then reaches the container only when \`environment:\` names it, and is ignored\n` +
        `otherwise, with nothing pointing at the compose file.\n` +
        `Fix: add it, and to no service that does not run the platform image.\n`,
    );
    for (const file of undelivered) console.error(`  \x1b[1m${file}\x1b[0m`);
    console.error("");
  }

  if (gaps.length > 0) {
    console.error(`\x1b[1m── Class 3: variable not covered by CODE_DEFAULTS ──\x1b[0m`);
    console.error(
      `These compose lines pin a default for a variable that ${SCHEMA_SOURCE} ALSO gives a\n` +
        `default to — but CODE_DEFAULTS in apps/cli/src/lib/compose-defaults.ts does not name it,\n` +
        `so the two values were never compared. The YAML may be fine; the gate simply was not\n` +
        `looking, which is the #513 failure mode one level up.\n` +
        `Fix: add the variable to CODE_DEFAULTS with the schema's default value (and, if the\n` +
        `compose value deliberately differs, an ALLOWLIST entry with the reason).\n`,
    );
    for (const g of gaps) {
      console.error(
        `  \x1b[1m${g.file}:${g.line}\x1b[0m  ${g.varName}=${JSON.stringify(g.yamlDefault)}`,
      );
      console.error(
        `    \x1b[33m[not in CODE_DEFAULTS]\x1b[0m ${SCHEMA_SOURCE} declares a default for ${g.varName}`,
      );
    }
    console.error("");
  }

  if (duplicates.length > 0) {
    console.error(`\x1b[1m── Class 1: duplicates code default ──\x1b[0m`);
    console.error(
      `Compose files should not mirror defaults already defined in ${SCHEMA_SOURCE}.\n` +
        `Drop the YAML default and rely on the Zod schema's single source of truth — or, if the\n` +
        `override is deliberate, add the variable to the ALLOWLIST in\n` +
        `apps/cli/src/lib/compose-defaults.ts with a documented reason.\n` +
        `This was the root cause of #513 (MODULES drift → no model providers).\n`,
    );
    for (const f of duplicates) {
      console.error(
        `  \x1b[1m${f.file}:${f.line}\x1b[0m  ${f.varName}=${JSON.stringify(f.yamlDefault)}`,
      );
      console.error(
        `    \x1b[33m[duplicates code default]\x1b[0m in ${SCHEMA_SOURCE} (${f.varName}: ${JSON.stringify(f.codeDefault)})`,
      );
      console.error(`    ${REPAIR[f.form]}`);
    }
    console.error("");
  }

  if (drifts.length > 0) {
    console.error(`\x1b[1m── Class 2: ALLOWLIST drift ──\x1b[0m`);
    console.error(
      `The ALLOWLIST entry's recorded yamlDefault no longer matches the compose file.\n` +
        `Either update the ALLOWLIST entry in apps/cli/src/lib/compose-defaults.ts (when the\n` +
        `change is intentional — also revise the documented reason) or revert the compose\n` +
        `change. Silent drift would let an intentional override quietly change semantics.\n`,
    );
    for (const f of drifts) {
      console.error(
        `  \x1b[1m${f.file}:${f.line}\x1b[0m  ${f.varName}=${JSON.stringify(f.yamlDefault)}`,
      );
      console.error(
        `    \x1b[33m[ALLOWLIST drift]\x1b[0m expected yamlDefault=${JSON.stringify(f.expectedYamlDefault)} ` +
          `but compose file has ${JSON.stringify(f.yamlDefault)}`,
      );
    }
    console.error("");
  }

  return 1;
}

// Guarded so the test file can import the pure helpers above without the gate
// exiting the test process on import — same pattern as check-index-drift.ts.
if (import.meta.main) {
  process.exit(await main());
}
