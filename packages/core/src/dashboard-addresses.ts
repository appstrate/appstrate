// SPDX-License-Identifier: Apache-2.0

/**
 * The dashboard addresses a server writes where no browser builds them: a redirect it hands
 * to a payment page, a link in an email, a link persisted in a chat transcript. Root-relative;
 * a caller that needs an absolute URL prefixes its public base URL.
 *
 * The web app's own grammar (`apps/web/src/lib/addresses.ts`) imports the pieces both sides
 * write from here, so a server-written link and an in-app one cannot name different pages:
 *
 * - Organization: `/o/<org>/…`, `<org>` being the organization's slug.
 * - Studio: `/o/<org>/s/<space>/…`, `<space>` being `all` (every space) or a raw space id.
 *
 * Pure: no platform state, no I/O.
 */

/** The pages of an organization's settings, under `/o/<org>/settings/`. */
export const ORG_SETTINGS_SECTIONS = [
  "general",
  "members",
  "roles",
  "spaces",
  "models",
  "proxies",
  "oauth",
  "billing",
] as const;

/** A page of the organization's settings, under `/o/<org>/settings/`. */
export type OrgSettingsSection = (typeof ORG_SETTINGS_SECTIONS)[number];

/** `section` of an organization's settings: `/o/<org>/settings/<section>`. */
export function orgSettingsPath(orgSlug: string, section: OrgSettingsSection): string {
  return `/o/${orgSlug}/settings/${section}`;
}

/**
 * What follows `/o/<org>/s/<space>/` on a run's page: `agents/<package>/runs/<run>`.
 * `packageId` keeps its `@scope/name` slash literal, the two segments the route matches; the
 * run id is encoded.
 */
export function runRest<P extends string>(
  packageId: P,
  runId: string,
): `agents/${P}/runs/${string}` {
  return `agents/${packageId}/runs/${encodeURIComponent(runId)}`;
}

/**
 * A run's page in the Studio: `/o/<org>/s/<space>/agents/<package>/runs/<run>`, `space` being
 * the run's space id or `all`.
 */
export function runPath(
  scope: { orgSlug: string; space: string },
  packageId: string,
  runId: string,
): string {
  return `/o/${scope.orgSlug}/s/${scope.space}/${runRest(packageId, runId)}`;
}
