// SPDX-License-Identifier: Apache-2.0

/**
 * The refusal codes the platform emits, read from its source: what
 * `apps/web/src/lib/test/api-error-codes.test.ts` holds the locale files to and
 * `scripts/verify-docs.ts` the errors page. That test states what the scan can and cannot see.
 */
import { join } from "node:path";
import type { CompanionViolationReason } from "@appstrate/afps-shared/companion-files";
import type { FieldErrorCode } from "@appstrate/core/api-errors";
import type { ModelGenerationErrorCode } from "@appstrate/core/model-generation";
import type { PackageFileWriteErrorCode } from "@appstrate/core/package-file-operations";

const REPO_ROOT = join(import.meta.dir, "..", "..");

/** Where a problem `code` can be written. Tests, OpenAPI prose and React code emit none. */
const SOURCES = [
  "apps/api/src/**/*.ts",
  "packages/core/src/**/*.ts",
  "packages/db/src/**/*.ts",
  "packages/connect/src/**/*.ts",
  "packages/module-*/src/**/*.ts",
];
// The MCP module's `code` literals, and `core`'s MCP tool-result helpers (`mcp-result.ts`,
// `mcp-spaces.ts`: `missing_argument`, `unknown_space`), are tool-result refusals read by the
// model, or the `insufficient_scope` an MCP client's access token gets: never the dashboard's.
// The Firecracker runner daemon answers the platform's sandbox backend, never a browser.
const NOT_A_SOURCE =
  /\/test\/|\.test\.ts$|\/openapi\/|\/openapi\.ts$|\/ui\/|^apps\/api\/src\/modules\/mcp\/|^apps\/api\/src\/modules\/firecracker\/runner\/|^packages\/core\/src\/mcp-(?:result|spaces)\.ts$/;

/** Literal codes, wherever a problem can be raised. */
const CODE_PATTERNS = [
  /\bcode:\s*"([a-z][a-z0-9_]*)"/g,
  /\b(?:conflict|gone)\(\s*"([a-z][a-z0-9_]*)"/g,
  // The import routes forward these classes' codes as the problem code.
  /\bnew (?:GithubImportError|PackageZipError)\(\s*"([A-Z][A-Z_]*)"/g,
];

/**
 * `TestResult.error`: the UPPER_SNAKE outcome of a connection test. Read only where a
 * `TestResult` is built — the same `error: "X"` shape elsewhere is an internal result tag
 * (`VERSION_NOT_HIGHER`, …) that never reaches the wire as a code.
 */
const TEST_RESULT_PATTERN = /\berror:\s*"([A-Z][A-Z_]*)"/g;
const BUILDS_TEST_RESULTS =
  /^apps\/api\/src\/(lib\/network-error|services\/(org-models|model-providers\/)|routes\/(models|model-provider-credentials))/;

/** Every member of a closed union: a missing or a stale one is a type error. */
const membersOf = <T extends string>(members: Record<T, true>): string[] => Object.keys(members);

/** Codes a validator or an error class forwards as the problem (or item) code. */
export const FORWARDED = [
  ...membersOf<FieldErrorCode>({
    required: true,
    invalid_type: true,
    invalid_format: true,
    out_of_range: true,
    unknown_field: true,
    invalid_value: true,
    invalid_union: true,
    invalid_key: true,
    invalid_element: true,
    invalid_request: true,
  }),
  ...membersOf<PackageFileWriteErrorCode>({
    invalid_bundle: true,
    invalid_path: true,
    reserved_entry: true,
    content_entry_immovable: true,
    not_found: true,
    path_conflict: true,
    file_too_large: true,
    tree_too_large: true,
  }),
  ...membersOf<ModelGenerationErrorCode>({
    temperature_unsupported: true,
    reasoning_unsupported: true,
    reasoning_level_unsupported: true,
    temperature_with_reasoning_unsupported: true,
  }),
  ...membersOf<CompanionViolationReason>({
    AGENT_MISSING_PROMPT: true,
    AGENT_EMPTY_PROMPT: true,
    SKILL_MISSING_SKILL_MD: true,
    SKILL_INVALID_FRONTMATTER: true,
    SKILL_MISSING_FRONTMATTER_NAME: true,
    SKILL_INVALID_FRONTMATTER_NAME: true,
    SKILL_MISSING_FRONTMATTER_DESCRIPTION: true,
    SKILL_INVALID_FRONTMATTER_DESCRIPTION: true,
    LOCAL_SERVER_MISSING_ENTRY_POINT: true,
  }),
];

/** Codes no literal and no union can show: each is picked by a ternary. */
export const EMITTED_OUT_OF_SIGHT = [
  // The two `beforeUsage` refusals of `@appstrate/module-billing`.
  "quota_exceeded",
  "subscription_blocked",
  // `parsePackageZip`'s companion-file refusal (`@appstrate/core/zip`).
  "missing_content",
  "invalid_content",
  // The per-connection authorization server's refusals (`refuse(code, …)` in
  // `services/integration-oauth-provisioning.ts`), on a `variables.<name>` field.
  "authorization_server_unavailable",
  "authorization_server_mismatch",
  // The refusal of `assertAdvertisesPkceS256`
  // (`services/integration-oauth-provisioning.ts`).
  "authorization_server_pkce_unsupported",
  // The agent's `api_call` limit (`limitRefusal` in `services/credential-proxy/core.ts`).
  "api_access_refused",
  // An `authorized_uris` entry a credential field leaves unrenderable (`services/connect/fields-strategy.ts`).
  "unrenderable_authorized_uri",
  // Thrown as `CREDENTIAL_CHANGE_REVOCATION_FAILED` (`@appstrate/db/auth`).
  "credential_change_revocation_failed",
];

/** The codes written as literals where a problem is raised, in lower case. */
export async function literalCodes(): Promise<Set<string>> {
  const codes = new Set<string>();
  for (const pattern of SOURCES) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: REPO_ROOT })) {
      if (NOT_A_SOURCE.test(file)) continue;
      const source = await Bun.file(join(REPO_ROOT, file)).text();
      const patterns = BUILDS_TEST_RESULTS.test(file)
        ? [...CODE_PATTERNS, TEST_RESULT_PATTERN]
        : CODE_PATTERNS;
      for (const re of patterns) {
        for (const match of source.matchAll(re)) codes.add(match[1]!.toLowerCase());
      }
    }
  }
  return codes;
}
