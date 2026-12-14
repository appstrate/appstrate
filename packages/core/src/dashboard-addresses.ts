// SPDX-License-Identifier: Apache-2.0

/**
 * The dashboard addresses a server writes where no browser builds them (a payment page's return
 * URL, an email's link, a link persisted in a chat transcript), root-relative. The web app's
 * grammar (`apps/web/src/lib/addresses.ts`) imports them, so both sides name the same pages.
 * `<org>` is the organization's slug; `<space>` a space id or `all`.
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

export type OrgSettingsSection = (typeof ORG_SETTINGS_SECTIONS)[number];

export function orgSettingsPath(orgSlug: string, section: OrgSettingsSection): string {
  return `/o/${orgSlug}/settings/${section}`;
}

/**
 * What follows `/o/<org>/s/<space>/` on a run's page. `packageId` keeps its `@scope/name` slash
 * literal, the two segments the route matches.
 */
export function runRest<P extends string>(
  packageId: P,
  runId: string,
): `agents/${P}/runs/${string}` {
  return `agents/${packageId}/runs/${encodeURIComponent(runId)}`;
}

/** A run's page in the Studio: `/o/<org>/s/<space>/agents/<package>/runs/<run>`. */
export function runPath(
  scope: { orgSlug: string; space: string },
  packageId: string,
  runId: string,
): string {
  return `/o/${scope.orgSlug}/s/${scope.space}/${runRest(packageId, runId)}`;
}
