// SPDX-License-Identifier: Apache-2.0

/** The manifest gate of a package write, whichever door it comes through. */

import type { Context } from "hono";
import { findUnknownInteractionMembers } from "@appstrate/core/agent-message";
import { validateManifest, type ManifestIssue, type PackageType } from "@appstrate/core/validation";
import type { AppEnv } from "../types/index.ts";
import { validationFailed, type ValidationFieldError } from "../lib/errors.ts";
import { parsePathMessages } from "../lib/field-errors.ts";
import { assertPackageDependenciesAccessible } from "../lib/package-access.ts";
import { assertManifestConforms, assertNoManifestViolations } from "./package-items/config.ts";
import { validateAgentIntegrationSelections } from "./integration-scope-validation.ts";

/**
 * The 400 items of an invalid manifest, each coded `invalid_manifest`: one per structured
 * issue. A dispatcher-level failure comes as strings only.
 */
function manifestErrorsToFieldErrors(result: {
  errors: string[];
  issues?: ManifestIssue[];
}): ValidationFieldError[] {
  if (!result.issues) {
    return parsePathMessages(result.errors, {
      code: "invalid_manifest",
      title: "Invalid Manifest",
      fieldPrefix: "manifest.",
    });
  }
  return result.issues.map((issue) => ({
    field: issue.path ? `manifest.${issue.path}` : "manifest",
    code: "invalid_manifest",
    title: "Invalid Manifest",
    message: issue.message,
  }));
}

/**
 * After `validateManifest` accepts an agent manifest,
 * cross-check that any `integrations_configuration[id]` selection (§4.4)
 * is a subset of the referenced integration's catalog. Skips silently for
 * non-agent types, integrations with no configuration entry, and
 * integrations not visible to the org (the latter handled by run-time dep
 * validation).
 *
 * `requireCallableTools` adds the freeze-point gates on top. It belongs
 * to the paths that FREEZE an artifact (publish, import), never to a draft
 * write: the editor's own add-integration → tick-a-tool flow autosaves
 * through the empty state.
 */
export async function assertAgentIntegrationScopesValid(
  manifest: Record<string, unknown>,
  c: Context<AppEnv>,
  requireCallableTools = false,
): Promise<void> {
  const scopeErrors = await validateAgentIntegrationSelections({
    manifest,
    orgId: c.get("orgId"),
    requireCallableTools,
  });
  if (scopeErrors.length > 0) {
    throw validationFailed(scopeErrors);
  }
}

/**
 * The members of an agent's interaction extension that this write brings and Appstrate does not
 * know. One `previous` already held, with the same value, is nobody's mistake to correct here.
 */
function findIntroducedInteractionMembers(manifest: unknown, previous: unknown) {
  const held = findUnknownInteractionMembers(previous);
  return findUnknownInteractionMembers(manifest).filter(
    (member) => !held.some((kept) => Bun.deepEquals(kept, member)),
  );
}

/**
 * The manifest gate every package write goes through — schema validation, the
 * route/manifest `type` agreement check, then the integration-scope subset
 * check — returning the VALIDATED (normalized) manifest callers persist.
 *
 * `direction` says where the manifest came from, and both policies key off it:
 *
 * - `"author"` — the manifest is in THIS request (create; a PATCH supplying
 *   `manifest`). The `type` gate applies: the route family fixes the package
 *   type while `validateManifest` dispatches purely on the manifest's own root
 *   `type`, so without it a wrong-type manifest validates against ITS OWN
 *   schema and then has `type` rewritten to the route's downstream —
 *   persisting a manifest no schema ever accepted. A retired `dependencies`
 *   key rejects.
 * - `"stored"` — the manifest is already persisted (PATCH content-only
 *   carry-forward; publishing an existing draft). NO `type` gate: stored
 *   artifacts are tolerated on read, and gating here would make a
 *   drifted draft permanently un-publishable. A retired `dependencies`
 *   key is tolerated so such a draft stays editable and publishable.
 *
 * `direction` is orthogonal to `opts.requireCallableTools`: it says where the
 * bytes came from, not whether they are being frozen. Publishing a draft is
 * `"stored"` yet must run the declared-but-empty gate; a PATCH carrying a
 * manifest is `"author"` yet must not.
 */
export async function validateManifestForRoute(
  manifest: unknown,
  expectedType: PackageType,
  c: Context<AppEnv>,
  direction: "author" | "stored",
  opts: {
    requireCallableTools?: boolean;
    previous?: Record<string, unknown>;
  } = {},
): Promise<Record<string, unknown> & { name: string }> {
  const result = validateManifest(
    manifest,
    direction === "stored" ? { retiredDependencyKeys: "tolerate" } : undefined,
  );
  if (!result.valid) {
    throw validationFailed(manifestErrorsToFieldErrors(result));
  }
  // Every AFPS manifest schema requires `name` as a string, so the validated
  // shape always carries it — callers use it as the package id.
  const validated = result.manifest as Record<string, unknown> & { name: string };

  // Checked AFTER validation so a missing/unknown `type` keeps producing the
  // validator's own typed `type:` error rather than a mismatch message.
  if (direction === "author" && validated.type !== expectedType) {
    throw validationFailed([
      {
        field: "manifest.type",
        code: "invalid_manifest",
        title: "Invalid Manifest",
        message: `expected "${expectedType}", received "${String(validated.type)}"`,
      },
    ]);
  }

  if (direction === "author") {
    // A `"stored"` manifest meets the same policy at its write, via `assertArchiveContentConforms`.
    assertManifestConforms(expectedType, validated);
    if (expectedType === "agent") {
      assertNoManifestViolations(findIntroducedInteractionMembers(validated, opts.previous));
    }
    await assertPackageDependenciesAccessible(c, validated, opts.previous);
  }
  await assertAgentIntegrationScopesValid(validated, c, opts.requireCallableTools);
  return validated;
}
