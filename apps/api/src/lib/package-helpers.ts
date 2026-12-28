// SPDX-License-Identifier: Apache-2.0

import { eq, or, isNull, ne } from "drizzle-orm";
import { packages } from "@appstrate/db/schema";
import { parseScopedName } from "@appstrate/core/naming";
import { asRecord } from "@appstrate/core/safe-json";
import { readAgentMessageField } from "@appstrate/core/validation";

/** Drizzle filter: packages owned by org OR system packages (orgId: null). */
export function orgOrSystemFilter(orgId: string) {
  return or(eq(packages.orgId, orgId), isNull(packages.orgId))!;
}

/**
 * Drizzle filter: exclude ephemeral shadow packages (inline-run scaffolding).
 * Apply to every user-facing list/detail/search endpoint — the shadow rows
 * MUST NOT surface in the packages catalog, agent list, or search results.
 * Internal code that deliberately operates on shadow rows (inline run
 * pipeline, compaction worker) bypasses this filter.
 */
export function notEphemeralFilter() {
  return ne(packages.ephemeral, true);
}

/** Extract display_name from a package's draftManifest JSONB, falling back to the package ID. */
export function getPackageDisplayName(pkg: { id: string; draftManifest: unknown }): string {
  const m = asRecord(pkg.draftManifest);
  return typeof m.display_name === "string" ? m.display_name : pkg.id;
}

/**
 * A package's `icon`, read off the same draft manifest as {@link getPackageDisplayName}; `null`
 * when it declares none. The two are a package's IDENTITY: every listing and every detail names a
 * package by its draft, for every reader, whichever definition the rest of the response is
 * projected from. A label gates nothing a version pins, so it follows the edit, not the publish.
 */
export function getPackageIcon(pkg: { draftManifest: unknown }): string | null {
  const m = asRecord(pkg.draftManifest);
  return typeof m.icon === "string" ? m.icon : null;
}

/**
 * What a run records of the manifest it executes, so that it survives rename,
 * delete, and inline-run compaction (after which the manifest is NULLed): its
 * @scope and display name (`runs.agent_scope` / `runs.agent_name`), and the
 * input field that holds what the person says (`runs.message_field`).
 */
export function extractRunAgentDenorm(pkg: {
  id: string;
  manifest: { display_name?: unknown; name?: unknown };
}): {
  scope: string | null;
  name: string | null;
  messageField: string | null;
} {
  const parsed = parseScopedName(pkg.id);
  const manifestName =
    typeof pkg.manifest.display_name === "string"
      ? pkg.manifest.display_name
      : typeof pkg.manifest.name === "string"
        ? pkg.manifest.name
        : null;
  return {
    scope: parsed?.scope ?? null,
    name: manifestName,
    messageField: readAgentMessageField(pkg.manifest),
  };
}
