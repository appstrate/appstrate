// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  analyzeComposeDefaults,
  extractComposeDefaults,
  rewriteStaleComposeDefaults,
  CODE_DEFAULTS,
  ALLOWLIST,
} from "../src/lib/compose-defaults.ts";

/**
 * Unit coverage for the shared compose-default knowledge (#515). Pure
 * string-in/findings-out — no filesystem. Mirrors the contract the CI
 * guard (`scripts/verify-compose-defaults.ts`) and the runtime checks
 * (`appstrate doctor` / `--upgrade-compose`) both rely on.
 */

// MODULES is a tracked, NON-allowlisted code default — the canonical
// #513 drift var. Its code default is the literal CSV below.
const MODULES_DEFAULT = CODE_DEFAULTS.MODULES!;

describe("extractComposeDefaults", () => {
  it("captures var name, default, line, and raw text per occurrence", () => {
    const content = [
      "services:",
      "  api:",
      "    environment:",
      "      - MODULES=${MODULES:-a,b}",
    ].join("\n");
    const matches = extractComposeDefaults(content);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      line: 4,
      varName: "MODULES",
      yamlDefault: "a,b",
      raw: "      - MODULES=${MODULES:-a,b}",
    });
  });

  it("finds multiple occurrences on the same line", () => {
    const content =
      "      - DATABASE_URL=postgres://${POSTGRES_USER:-appstrate}:${POSTGRES_PASSWORD:-x}@db";
    const matches = extractComposeDefaults(content);
    expect(matches.map((m) => m.varName)).toEqual(["POSTGRES_USER", "POSTGRES_PASSWORD"]);
  });

  it("does not leak regex state across calls (lastIndex reset)", () => {
    const content = "      - MODULES=${MODULES:-x}";
    expect(extractComposeDefaults(content)).toHaveLength(1);
    expect(extractComposeDefaults(content)).toHaveLength(1);
  });

  it("tags an interpolated occurrence as the interpolation form", () => {
    const matches = extractComposeDefaults("      - MODULES=${MODULES:-a,b}");
    expect(matches[0]).toMatchObject({ form: "interpolation", yamlDefault: "a,b" });
  });

  it("captures a literal mapping assignment", () => {
    const matches = extractComposeDefaults(["    environment:", "      MODULES: a,b"].join("\n"));
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      line: 2,
      varName: "MODULES",
      yamlDefault: "a,b",
      form: "literal",
      raw: "      MODULES: a,b",
    });
  });

  it("captures a literal sequence assignment", () => {
    const matches = extractComposeDefaults("      - MODULES=a,b");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ varName: "MODULES", yamlDefault: "a,b", form: "literal" });
  });

  it("unquotes a literal value before reporting it", () => {
    // `"[]"` and `[]` are the same value to compose; only one of them
    // would ever compare equal to the code default if quotes survived.
    expect(extractComposeDefaults('      SYSTEM_PROVIDER_KEYS: "[]"')[0]).toMatchObject({
      yamlDefault: "[]",
    });
    expect(extractComposeDefaults("      SYSTEM_PROVIDER_KEYS: []")[0]).toMatchObject({
      yamlDefault: "[]",
    });
    expect(extractComposeDefaults("      SYSTEM_PROVIDER_KEYS: '[]'")[0]).toMatchObject({
      yamlDefault: "[]",
    });
  });

  it("drops a trailing YAML comment from an unquoted literal", () => {
    expect(extractComposeDefaults("      LOG_LEVEL: info # noisy in CI")[0]).toMatchObject({
      yamlDefault: "info",
    });
  });

  it("does not read a line that carries an interpolation as a literal too", () => {
    // Otherwise this one line reports twice, under two different values.
    const matches = extractComposeDefaults("      - MODULES=${MODULES:-a,b}");
    expect(matches).toHaveLength(1);
    expect(matches.map((m) => m.form)).toEqual(["interpolation"]);
  });

  it("ignores a bare passthrough, with or without an indirection", () => {
    // `MODULES:` is YAML null and `${OTHER}` has no `:-` — neither pins
    // a value, so neither is this gate's business.
    expect(extractComposeDefaults("      MODULES:")).toEqual([]);
    expect(extractComposeDefaults("      MODULES: ${OTHER}")).toEqual([]);
    expect(extractComposeDefaults("      - MODULES")).toEqual([]);
  });

  it("ignores a top-level document key", () => {
    // A compose env key is always nested; an unindented `NAME: value` is
    // something else entirely.
    expect(extractComposeDefaults("MODULES: a,b")).toEqual([]);
  });
});

describe("analyzeComposeDefaults", () => {
  it("flags a duplicated code default", () => {
    const content = `      - MODULES=\${MODULES:-${MODULES_DEFAULT}}`;
    const findings = analyzeComposeDefaults(content);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: "duplicate",
      varName: "MODULES",
      yamlDefault: MODULES_DEFAULT,
      codeDefault: MODULES_DEFAULT,
      line: 1,
    });
  });

  it("ignores a YAML default that differs from the code default", () => {
    // An operator who genuinely wants a different default is not the
    // #513 bug — only an EXACT mirror is flagged.
    const content = "      - MODULES=${MODULES:-only,webhooks}";
    expect(analyzeComposeDefaults(content)).toEqual([]);
  });

  it("ignores untracked variables entirely", () => {
    const content = "      - SOME_RANDOM_VAR=${SOME_RANDOM_VAR:-whatever}";
    expect(analyzeComposeDefaults(content)).toEqual([]);
  });

  it("does not flag an allowlisted var at its sanctioned default", () => {
    // MIGRATIONS_ON_BOOT is allowlisted with yamlDefault "verify".
    const content = "      - MIGRATIONS_ON_BOOT=${MIGRATIONS_ON_BOOT:-verify}";
    expect(analyzeComposeDefaults(content)).toEqual([]);
  });

  it("flags allowlist drift when an override's default changed", () => {
    const content = "      - MIGRATIONS_ON_BOOT=${MIGRATIONS_ON_BOOT:-apply}";
    const findings = analyzeComposeDefaults(content);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: "allowlist-drift",
      varName: "MIGRATIONS_ON_BOOT",
      yamlDefault: "apply",
      expectedYamlDefault: ALLOWLIST.MIGRATIONS_ON_BOOT!.yamlDefault,
    });
  });

  it("flags a literal that mirrors the code default (mapping form)", () => {
    // The health-e2e regression: pinned as a plain scalar, invisible to
    // the interpolation-only extractor for a whole release.
    const content = ["    environment:", `      MODULES: ${MODULES_DEFAULT}`].join("\n");
    const findings = analyzeComposeDefaults(content);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: "duplicate",
      varName: "MODULES",
      yamlDefault: MODULES_DEFAULT,
      codeDefault: MODULES_DEFAULT,
      form: "literal",
      line: 2,
    });
  });

  it("flags a literal that mirrors the code default (sequence form)", () => {
    const findings = analyzeComposeDefaults(`      - MODULES=${MODULES_DEFAULT}`);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: "duplicate", form: "literal" });
  });

  it("flags a quoted literal that mirrors an unquoted code default", () => {
    // SYSTEM_PROVIDER_KEYS' code default is the string "[]"; YAML lets it be
    // written three ways and all three are the same duplication.
    for (const written of ['"[]"', "'[]'", "[]"]) {
      const findings = analyzeComposeDefaults(`      SYSTEM_PROVIDER_KEYS: ${written}`);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ varName: "SYSTEM_PROVIDER_KEYS", kind: "duplicate" });
    }
  });

  it("ignores a literal that deliberately differs from the code default", () => {
    // A test compose pinning `LOG_LEVEL: warn` against an `info` default
    // is an intentional override, not the #513 bug. The gate says
    // "this equals the code default, delete it" — never "this exists".
    expect(CODE_DEFAULTS.LOG_LEVEL).toBe("info");
    expect(analyzeComposeDefaults("      LOG_LEVEL: warn")).toEqual([]);
    expect(analyzeComposeDefaults("      - LOG_LEVEL=debug")).toEqual([]);
  });

  it("does not flag an allowlisted var pinned at its sanctioned literal", () => {
    // PORT is allowlisted at "3000" because it mirrors the `ports:` mapping.
    expect(ALLOWLIST.PORT!.yamlDefault).toBe("3000");
    expect(analyzeComposeDefaults("      - PORT=3000")).toEqual([]);
    expect(analyzeComposeDefaults("      PORT: 3000")).toEqual([]);
  });

  it("reports allowlist drift on a literal too, tagged as such", () => {
    const findings = analyzeComposeDefaults("      MIGRATIONS_ON_BOOT: apply");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      kind: "allowlist-drift",
      varName: "MIGRATIONS_ON_BOOT",
      yamlDefault: "apply",
      form: "literal",
    });
  });

  it("returns findings in line order for a mixed file", () => {
    const content = [
      "      - SOME_RANDOM_VAR=${SOME_RANDOM_VAR:-x}", // ignored
      `      - MODULES=\${MODULES:-${MODULES_DEFAULT}}`, // duplicate
      "      - MIGRATIONS_ON_BOOT=${MIGRATIONS_ON_BOOT:-apply}", // allowlist-drift
    ].join("\n");
    const findings = analyzeComposeDefaults(content);
    expect(findings.map((f) => [f.line, f.kind])).toEqual([
      [2, "duplicate"],
      [3, "allowlist-drift"],
    ]);
  });
});

describe("rewriteStaleComposeDefaults", () => {
  it("returns unchanged for a clean file", () => {
    const content = ["      - MODULES", "      - APP_URL"].join("\n");
    const result = rewriteStaleComposeDefaults(content);
    expect(result.changed).toBe(false);
    expect(result.newContent).toBe(content);
    expect(result.applied).toEqual([]);
    expect(result.refused).toEqual([]);
  });

  it("strips a stale sequence-entry default to a bare passthrough", () => {
    const content = [
      "    environment:",
      `      - MODULES=\${MODULES:-${MODULES_DEFAULT}}`,
      "      - APP_URL",
    ].join("\n");
    const result = rewriteStaleComposeDefaults(content);
    expect(result.changed).toBe(true);
    expect(result.applied).toHaveLength(1);
    expect(result.applied[0]).toMatchObject({
      line: 2,
      varName: "MODULES",
      after: "      - MODULES",
    });
    expect(result.newContent.split("\n")[1]).toBe("      - MODULES");
    expect(result.refused).toEqual([]);
  });

  it("preserves operator-added lines verbatim", () => {
    const content = [
      "    environment:",
      `      - MODULES=\${MODULES:-${MODULES_DEFAULT}}`,
      "      - MY_CUSTOM_OPERATOR_VAR=hello",
      "    volumes:",
      "      - ./my-extra-mount:/data",
    ].join("\n");
    const result = rewriteStaleComposeDefaults(content);
    const lines = result.newContent.split("\n");
    expect(lines[1]).toBe("      - MODULES");
    expect(lines[2]).toBe("      - MY_CUSTOM_OPERATOR_VAR=hello");
    expect(lines[4]).toBe("      - ./my-extra-mount:/data");
  });

  it("is idempotent — a second pass changes nothing", () => {
    const content = `      - MODULES=\${MODULES:-${MODULES_DEFAULT}}`;
    const once = rewriteStaleComposeDefaults(content);
    const twice = rewriteStaleComposeDefaults(once.newContent);
    expect(twice.changed).toBe(false);
    expect(twice.newContent).toBe(once.newContent);
  });

  it("refuses (does not guess) a duplicated default in mapping form", () => {
    // Hand-written `VAR: ${VAR:-default}` cannot become a bare
    // passthrough without changing YAML structure → reported, not edited.
    const content = `      MODULES: \${MODULES:-${MODULES_DEFAULT}}`;
    const result = rewriteStaleComposeDefaults(content);
    expect(result.changed).toBe(false);
    expect(result.newContent).toBe(content);
    expect(result.refused).toHaveLength(1);
    expect(result.refused[0]).toMatchObject({ line: 1, varName: "MODULES" });
  });

  it("refuses a pinned literal, and says the repair is a deletion", () => {
    // A literal has no `=${VAR:-default}` tail to shorten away: the fix
    // is to remove the line entirely, and deleting an operator's line is
    // not something this rewriter guesses at.
    const content = `      MODULES: ${MODULES_DEFAULT}`;
    const result = rewriteStaleComposeDefaults(content);
    expect(result.changed).toBe(false);
    expect(result.newContent).toBe(content);
    expect(result.applied).toEqual([]);
    expect(result.refused).toHaveLength(1);
    expect(result.refused[0]).toMatchObject({ line: 1, varName: "MODULES" });
    expect(result.refused[0]!.reason).toContain("DELETE");
  });

  it("leaves allowlist-drift lines untouched (not the #513 class)", () => {
    const content = "      - MIGRATIONS_ON_BOOT=${MIGRATIONS_ON_BOOT:-apply}";
    const result = rewriteStaleComposeDefaults(content);
    expect(result.changed).toBe(false);
    expect(result.applied).toEqual([]);
    expect(result.refused).toEqual([]);
  });

  it("preserves indentation of the rewritten entry", () => {
    const content = `        - MODULES=\${MODULES:-${MODULES_DEFAULT}}`;
    const result = rewriteStaleComposeDefaults(content);
    expect(result.newContent).toBe("        - MODULES");
  });
});
