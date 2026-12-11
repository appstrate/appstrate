// SPDX-License-Identifier: Apache-2.0

/**
 * The address grammar of the signed-in app (`docs/plans/frames-package-vs-activation.md` §5):
 *
 * - Account: `/account/<section>`, no organization.
 * - Organization: `/o/<org>/…` (catalogue, package sheets, settings, « Moi ici »), `<org>` being its
 *   slug.
 * - Work: `/o/<org>/s/<space>/…`, `<space>` being `all` or a raw space id: the Studio's pages and
 *   the chat (`…/chat[/<conversationId>]`), one scope for both products.
 * - Onboarding: `/onboarding/create` and `/onboarding/waiting` name no organization (Instance frame);
 *   every step that configures the organization just created names it, `/o/<org>/onboarding/<step>`
 *   (Instance frame too: scope and frame are two axes, so `readAddress` reads these as
 *   `organization` addresses, which sends the scope, while the router draws no Organization frame).
 *
 * Pure: the API's route-access test and the request middleware read it, so nothing here reaches
 * React. Every in-app link is built here; a hand-written path is a link the grammar cannot check.
 */

import type { PackageType } from "@appstrate/core/validation";

/** « Tous les espaces »: the reserved value of the Studio's space segment. */
export const ALL_SPACES = "all";

/** A raw space id, the only other value of the segment (`all` cannot collide: ids start with `spc_`). */
export type SpaceId = `spc_${string}`;

/** The Studio's space segment. */
export type StudioSpace = typeof ALL_SPACES | SpaceId;

export function isSpaceId(value: string | null | undefined): value is SpaceId {
  return typeof value === "string" && value.startsWith("spc_") && value.length > 4;
}

/** The segment `raw` names, or `null` for anything the grammar does not accept. */
export function parseStudioSpace(raw: string | null | undefined): StudioSpace | null {
  if (raw === ALL_SPACES) return ALL_SPACES;
  return isSpaceId(raw) ? raw : null;
}

/** The Studio's address of one organization: its slug and its space segment. */
export interface StudioScope {
  org: string;
  space: StudioSpace;
}

export type AccountSection = "general" | "appearance" | "security" | "connections" | "devices";

/**
 * The organization's settings pages; the server's own builder (`@appstrate/core/dashboard-addresses`)
 * names the same (`lib/test/dashboard-addresses-parity.test.ts`).
 */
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

/**
 * « Moi ici »: what concerns the reader in one organization.
 *
 * Named only as an arm of `OrgRest`, which callers build by inference (`knip.config.ts` on `@typeContract`).
 * @typeContract
 */
export type OrgMeSection = "access" | "apps" | "models";

/**
 * Named only as an arm of `StudioRest`, which callers build by inference (`knip.config.ts` on `@typeContract`).
 * @typeContract
 */
export type SpaceSettingsSection =
  | "general"
  | "members"
  | "api-keys"
  | "end-users"
  | "end-users/sso"
  | "end-users/sign-in-methods"
  | "webhooks"
  | `webhooks/${string}`;

/** A package id's path form: `@scope/name`, both segments literal (they match `:scope/:name`). */
type PackageRef = `@${string}`;

/** What follows `/o/<org>/` in an Organization-frame address. */
export type OrgRest =
  | "catalogue"
  | `catalogue/${PackageType}`
  | `packages/${PackageRef}`
  | `packages/${PackageRef}/versions/${string}`
  | "settings"
  | `settings/${OrgSettingsSection}`
  | "me"
  | `me/${OrgMeSection}`;

/** What follows `/o/<org>/s/<space>/` in a Work address. */
export type StudioRest =
  | "dashboard"
  | "chat"
  | `chat/${string}`
  | "runs"
  | "files"
  | `files/${string}`
  | "schedules"
  | `schedules/${string}`
  | `notifications/${string}`
  | "agents"
  | `agents/${PackageRef}`
  | "skills"
  | "integrations"
  | "integrations/new/mcp"
  | `integrations/${PackageRef}`
  | "settings"
  | `settings/${SpaceSettingsSection}`;

export const accountPath = (section?: AccountSection): string =>
  section ? `/account/${section}` : "/account";

/** `/o/<org>`: the organization's home, which sends the reader on (`OrgHomeRedirect`). */
export const orgHomePath = (org: string): string => `/o/${org}`;

export const orgPath = (org: string, rest: OrgRest): string => `/o/${org}/${rest}`;

/** The onboarding steps that configure the organization just created: they run once it exists, so they name it. */
export const ONBOARDING_STEPS = ["plan", "model", "members", "done"] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/** `/o/<org>/onboarding/<step>`: a step of the onboarding of `<org>`, drawn in the Instance frame. */
export const onboardingPath = (org: string, step: OnboardingStep): string =>
  `/o/${org}/onboarding/${step}`;

export const studioPath = (scope: StudioScope, rest: StudioRest = "dashboard"): string =>
  `/o/${scope.org}/s/${scope.space}/${rest}`;

/** The plural segment each package type's Studio lists sit under (`PACKAGE_TYPE_ROUTE_SEGMENT`'s values). */
const PACKAGE_SEGMENT = { agent: "agents", skill: "skills", integration: "integrations" } as const;

/** The package types with a Studio page of their own; a skill has none, its rows open its sheet. */
export type StudioPackageType = Exclude<PackageType, "skill">;

/** A package's Studio page rest: what it does in a space (an agent's runs, an integration's connections). */
export function packageRest(type: StudioPackageType, packageId: string): StudioRest {
  return `${PACKAGE_SEGMENT[type]}/${packageId as PackageRef}`;
}

/** The tabs of a package sheet, named in its address's hash. */
export const SHEET_TABS = ["overview", "definition", "files", "versions", "used-by"] as const;

export type SheetTab = (typeof SHEET_TABS)[number];

/**
 * A package's sheet, the one place its definition, files and versions are edited (spec §6.1); with
 * `version`, that published version read there.
 */
export function sheetRest(packageId: string, version?: string): OrgRest {
  const base = `packages/${packageId as PackageRef}` as const;
  return version ? `${base}/versions/${encodeURIComponent(version)}` : base;
}

export function packageListRest(type: PackageType | string): StudioRest {
  return PACKAGE_SEGMENT[type as PackageType] ?? "agents";
}

export const runRest = (packageId: string, runId: string): StudioRest =>
  `agents/${packageId as PackageRef}/runs/${encodeURIComponent(runId)}`;

export const scheduleRest = (scheduleId: string): StudioRest =>
  `schedules/${encodeURIComponent(scheduleId)}`;

export const fileRest = (fileId: string): StudioRest => `files/${encodeURIComponent(fileId)}`;

export const notificationRest = (notificationId: string): StudioRest =>
  `notifications/${encodeURIComponent(notificationId)}`;

/** The chat in a Work scope: a new conversation, or the conversation `conversationId`. */
export const chatRest = (conversationId?: string): StudioRest =>
  conversationId ? `chat/${encodeURIComponent(conversationId)}` : "chat";

/**
 * Where an address sits: which frame draws it, and the scope it names. `studio` is the Work scope,
 * the chat's included (its rest says which product draws it, `isChatAddress`).
 */
export type Address =
  | { frame: "studio"; org: string; space: StudioSpace; rest: string }
  | { frame: "organization"; org: string; rest: string }
  | { frame: "account"; rest: string }
  | { frame: "other" };

const OTHER: Address = { frame: "other" };

/** Whether `address` is a package sheet (`/o/<org>/packages/…`), the Organization page that reads in a space of its package. */
export function isSheetAddress(address: Address): boolean {
  return address.frame === "organization" && address.rest.startsWith("packages/");
}

/** Whether `address` is the chat, a new conversation or an open one. */
export function isChatAddress(address: Address): address is Extract<Address, { frame: "studio" }> {
  return (
    address.frame === "studio" && (address.rest === "chat" || address.rest.startsWith("chat/"))
  );
}

/** The conversation a chat address opens, `null` for a new one and outside the chat. */
export function chatConversationOf(address: Address): string | null {
  if (!isChatAddress(address)) return null;
  const id = address.rest.slice("chat/".length);
  return id ? decodeURIComponent(id) : null;
}

/**
 * The scope a pathname names, for what reads it (the request scope, the switcher, the links): the
 * grammar says which scope, the router which layout draws it. A Work address needs a space
 * segment the grammar accepts; one it refuses names no space, so it reads as the organization's
 * address (`rest` from `s/` on) and its requests carry no space. The router matches
 * `/o/:org/s/:space` whatever the segment, so that address renders in the Work frame, where
 * `SpaceScopeGate` answers not-found. `/o/<org>` alone reads as the organization's (`rest` empty)
 * and opens its home from the Work frame.
 */
export function readAddress(pathname: string): Address {
  const segments = pathname.split("/").filter(Boolean);
  if (segments[0] === "account") return { frame: "account", rest: segments.slice(1).join("/") };
  if (segments[0] !== "o" || !segments[1]) return OTHER;
  const org = segments[1];
  if (segments[2] === "s") {
    const space = parseStudioSpace(segments[3]);
    if (space) return { frame: "studio", org, space, rest: segments.slice(4).join("/") };
  }
  return { frame: "organization", org, rest: segments.slice(2).join("/") };
}
