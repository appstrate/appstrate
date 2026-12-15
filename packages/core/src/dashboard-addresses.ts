// SPDX-License-Identifier: Apache-2.0

/**
 * The dashboard's address prefixes, and the addresses a server writes where no browser builds them
 * (a payment page's return URL, an email's link, a link persisted in a chat transcript),
 * root-relative. The web app's grammar (`apps/web/src/lib/addresses.ts`) builds every prefix here,
 * so both sides name the same pages.
 *
 * `<org>` is the organization's slug or its id: the dashboard opens either and shows the slug. A
 * link the server stores or sends names the id, which a rename of the slug does not break.
 * `<space>` is a space id or `all`.
 */

/** « Tous les espaces »: the reserved value of the space segment. */
export const ALL_SPACES = "all";

export type SpaceId = `spc_${string}`;

/** The space segment of a Work address: one space, or every space. */
export type SpaceSegment = typeof ALL_SPACES | SpaceId;

export function isSpaceId(value: string | null | undefined): value is SpaceId {
  return typeof value === "string" && value.startsWith("spc_") && value.length > 4;
}

export function parseSpaceSegment(raw: string | null | undefined): SpaceSegment | null {
  if (raw === ALL_SPACES) return ALL_SPACES;
  return isSpaceId(raw) ? raw : null;
}

/** `/o/<org>`: every Organization and Work address starts here. */
export function orgPrefix(org: string): string {
  return `/o/${org}`;
}

/** `/o/<org>/s/<space>`: every Work address starts here. */
export function spacePrefix(org: string, space: SpaceSegment): string {
  return `${orgPrefix(org)}/s/${space}`;
}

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

export function orgSettingsPath(org: string, section: OrgSettingsSection): string {
  return `${orgPrefix(org)}/settings/${section}`;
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
  scope: { org: string; space: SpaceSegment },
  packageId: string,
  runId: string,
): string {
  return `${spacePrefix(scope.org, scope.space)}/${runRest(packageId, runId)}`;
}
