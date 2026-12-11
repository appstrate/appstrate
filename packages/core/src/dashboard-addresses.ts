// SPDX-License-Identifier: Apache-2.0

/**
 * The dashboard addresses a server writes where no browser builds them: a redirect it hands
 * to a payment page, a link in an email, a link persisted in a chat transcript. Root-relative;
 * a caller that needs an absolute URL prefixes its public base URL.
 *
 * The same grammar as the web app's own builders (`apps/web/src/lib/addresses.ts`):
 *
 * - Organization: `/o/<org>/…`, `<org>` being the organization's slug.
 * - Studio: `/o/<org>/s/<space>/…`, `<space>` being `all` (every space) or a raw space id.
 *
 * Pure: no platform state, no I/O.
 */

/** A page of the organization's settings, under `/o/<org>/settings/`. */
export type OrgSettingsSection =
  | "general"
  | "members"
  | "roles"
  | "spaces"
  | "models"
  | "proxies"
  | "oauth"
  | "access-grants"
  | "billing";

/** `section` of an organization's settings: `/o/<org>/settings/<section>`. */
export function orgSettingsPath(orgSlug: string, section: OrgSettingsSection): string {
  return `/o/${orgSlug}/settings/${section}`;
}

/**
 * A run's page in the Studio: `/o/<org>/s/<space>/agents/<package>/runs/<run>`, `space` being
 * the run's space id or `all`. `packageId` keeps its `@scope/name` slash literal, the two
 * segments the route matches; the run id is encoded.
 */
export function runPath(
  scope: { orgSlug: string; space: string },
  packageId: string,
  runId: string,
): string {
  return `/o/${scope.orgSlug}/s/${scope.space}/agents/${packageId}/runs/${encodeURIComponent(runId)}`;
}
