// SPDX-License-Identifier: Apache-2.0

/**
 * The dashboard's address prefixes and space segment, and the addresses a server writes where no
 * browser builds them (a payment page's return URL, an email's link, a link persisted in a chat
 * transcript), root-relative. The web app's grammar (`apps/web/src/lib/addresses.ts`) builds on
 * them, so both sides name the same pages. `<org>` is the organization's slug or its id (the
 * dashboard opens either and shows the slug; a stored link names the id, which a rename keeps
 * working); `<space>` a space id or `all`.
 */

/** « Tous les espaces »: the reserved value of the space segment. */
export const ALL_SPACES = "all";

export type SpaceId = `spc_${string}`;

export type StudioSpace = typeof ALL_SPACES | SpaceId;

export function isSpaceId(value: string | null | undefined): value is SpaceId {
  return typeof value === "string" && value.startsWith("spc_") && value.length > 4;
}

export function parseStudioSpace(raw: string | null | undefined): StudioSpace | null {
  if (raw === ALL_SPACES) return ALL_SPACES;
  return isSpaceId(raw) ? raw : null;
}

export const orgPrefix = (org: string): string => `/o/${org}`;

export const spacePrefix = (org: string, space: string): string => `${orgPrefix(org)}/s/${space}`;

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
  scope: { org: string; space: string },
  packageId: string,
  runId: string,
): string {
  return `${spacePrefix(scope.org, scope.space)}/${runRest(packageId, runId)}`;
}

/** What follows `/o/<org>/s/<space>/` on a conversation's page in the chat. */
export function chatConversationRest(conversationId: string): `chat/${string}` {
  return `chat/${encodeURIComponent(conversationId)}`;
}

/** A conversation's page in the chat: `/o/<org>/s/<space>/chat/<conversation>`. */
export function chatConversationPath(
  scope: { org: string; space: string },
  conversationId: string,
): string {
  return `${spacePrefix(scope.org, scope.space)}/${chatConversationRest(conversationId)}`;
}
