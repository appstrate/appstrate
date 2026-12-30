// SPDX-License-Identifier: Apache-2.0

/**
 * The address grammar of the signed-in app: Account `/account/…`, Organization `/o/<org>/…`, Work
 * `/o/<org>/s/<all|spc_…>/…` (the Studio and the chat). Pure: the API's tests import it.
 */

import {
  ALL_SPACES,
  chatConversationRest,
  orgPrefix,
  parseStudioSpace,
  runRest as runRestOf,
  spacePrefix,
  type OrgSettingsSection,
  type StudioSpace,
} from "@appstrate/core/dashboard-addresses";
import type { PackageType } from "@appstrate/core/validation";

export {
  ALL_SPACES,
  isSpaceId,
  parseStudioSpace,
  type SpaceId,
  type StudioSpace,
} from "@appstrate/core/dashboard-addresses";

export interface StudioScope {
  org: string;
  space: StudioSpace;
}

export type AccountSection = "general" | "appearance" | "security" | "connections" | "devices";

/**
 * An arm of `OrgRest`, built by inference (`knip.config.ts`).
 * @typeContract
 */
export type OrgMeSection = "access" | "apps" | "models" | "notifications";

/**
 * An arm of `StudioRest`, built by inference (`knip.config.ts`).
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

/** Both segments literal: they match `:scope/:name`. */
type PackageRef = `@${string}`;

export type OrgRest =
  | "catalogue"
  | `catalogue/${PackageType}`
  | `packages/${PackageRef}`
  | `packages/${PackageRef}/versions/${string}`
  | "settings"
  | `settings/${OrgSettingsSection}`
  | "me"
  | `me/${OrgMeSection}`;

export type StudioRest =
  | "dashboard"
  | "chat"
  | `chat/${string}`
  | `chat?${string}`
  | "assistant"
  | "runs"
  | "files"
  | `files/${string}`
  | "schedules"
  | `schedules/${string}`
  | `notifications/${string}`
  | "agents"
  | `agents/${PackageRef}`
  | "skills"
  | `skills/${PackageRef}`
  | "integrations"
  | "integrations/new/mcp"
  | `integrations/${PackageRef}`
  | "settings"
  | `settings/${SpaceSettingsSection}`;

export const accountPath = (section?: AccountSection): string =>
  section ? `/account/${section}` : "/account";

export const orgHomePath = (org: string): string => orgPrefix(org);

export const orgPath = (org: string, rest: OrgRest): string => `${orgPrefix(org)}/${rest}`;

/** The steps configuring the organization just created: they name it. */
export const ONBOARDING_STEPS = ["plan", "model", "members", "done"] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export const onboardingPath = (org: string, step: OnboardingStep): string =>
  `${orgPrefix(org)}/onboarding/${step}`;

export const studioPath = (scope: StudioScope, rest: StudioRest = "dashboard"): string =>
  `${spacePrefix(scope.org, scope.space)}/${rest}`;

/** The same Work page in another space segment, `suffix` (query and hash) appended. */
export const withSpaceSegment = (
  address: Extract<Address, { level: "work" }>,
  space: StudioSpace,
  suffix = "",
): string => `${spacePrefix(address.org, space)}/${address.rest}${suffix}`;

const PACKAGE_SEGMENT = { agent: "agents", skill: "skills", integration: "integrations" } as const;

export function packageRest(type: PackageType, packageId: string): StudioRest {
  return `${PACKAGE_SEGMENT[type]}/${packageId as PackageRef}`;
}

export const SHEET_TABS = [
  "overview",
  "definition",
  "tools",
  "files",
  "versions",
  "access",
  "used-by",
] as const;

export type SheetTab = (typeof SHEET_TABS)[number];

export function sheetRest(packageId: string, version?: string): OrgRest {
  const base = `packages/${packageId as PackageRef}` as const;
  return version ? `${base}/versions/${encodeURIComponent(version)}` : base;
}

export function packageListRest(type: PackageType): StudioRest {
  return PACKAGE_SEGMENT[type];
}

export const runRest = (packageId: string, runId: string): StudioRest =>
  runRestOf(packageId as PackageRef, runId);

/** The tab where all a run did is read, line by line. */
export const RUN_TRACE_HASH = "#trace";

export const scheduleRest = (scheduleId: string): StudioRest =>
  `schedules/${encodeURIComponent(scheduleId)}`;

export const fileRest = (fileId: string): StudioRest => `files/${encodeURIComponent(fileId)}`;

export const notificationRest = (notificationId: string): StudioRest =>
  `notifications/${encodeURIComponent(notificationId)}`;

export const chatRest = (conversationId?: string): StudioRest =>
  conversationId ? chatConversationRest(conversationId) : "chat";

export const START_RUN_PARAM = "run";

/** A new conversation that starts from the run `runId`. */
export const chatStartRest = (runId: string): StudioRest =>
  `chat?${START_RUN_PARAM}=${encodeURIComponent(runId)}`;

/** The run {@link chatStartRest} names. */
export const startRunOf = (search: string): string | null =>
  new URLSearchParams(search).get(START_RUN_PARAM);

const START_AGENT_PARAM = "agent";
const START_SPACE_PARAM = "space";

/**
 * A new conversation with the agent `packageId` in `spaceId`, under the scope `space`: its address
 * names the space only where the scope does not.
 */
export const chatAgentRest = (
  packageId: string,
  spaceId: string,
  space: StudioSpace,
): StudioRest => {
  const named = new URLSearchParams({ [START_AGENT_PARAM]: packageId });
  if (space === ALL_SPACES) named.set(START_SPACE_PARAM, spaceId);
  return `chat?${named}`;
};

/** The agent {@link chatAgentRest} names under the scope `space`; `spaceId` is `null` when nothing names it. */
export function startAgentOf(
  search: string,
  space: StudioSpace,
): { packageId: string; spaceId: string | null } | null {
  const named = new URLSearchParams(search);
  const packageId = named.get(START_AGENT_PARAM);
  if (!packageId) return null;
  return { packageId, spaceId: space === ALL_SPACES ? named.get(START_SPACE_PARAM) : space };
}

export type Address =
  | { level: "work"; org: string; space: StudioSpace; rest: string }
  | { level: "organization"; org: string; rest: string }
  | { level: "account"; rest: string }
  | { level: "instance" };

const INSTANCE: Address = { level: "instance" };

export function isSheetAddress(address: Address): boolean {
  return address.level === "organization" && address.rest.startsWith("packages/");
}

export function isChatAddress(address: Address): address is Extract<Address, { level: "work" }> {
  return address.level === "work" && (address.rest === "chat" || address.rest.startsWith("chat/"));
}

/** `null` for a new conversation; a segment that does not decode is kept as `useParams` hands it. */
export function chatConversationOf(address: Address): string | null {
  if (!isChatAddress(address)) return null;
  const id = address.rest.slice("chat/".length);
  if (!id) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/**
 * A space segment the grammar refuses names no space: the address reads as the organization's, so
 * its requests carry no space, while the Work shell's `SpaceScopeGate` answers not-found.
 */
export function readAddress(pathname: string): Address {
  const segments = pathname.split("/").filter(Boolean);
  if (segments[0] === "account") return { level: "account", rest: segments.slice(1).join("/") };
  if (segments[0] !== "o" || !segments[1]) return INSTANCE;
  const org = segments[1];
  if (segments[2] === "s") {
    const space = parseStudioSpace(segments[3]);
    if (space) return { level: "work", org, space, rest: segments.slice(4).join("/") };
  }
  return { level: "organization", org, rest: segments.slice(2).join("/") };
}

/**
 * `pathname` with its `<org>` segment, an id of `slugIds` (slug → id), replaced by that slug;
 * `null` when the segment is no such id.
 */
export function slugFormOf(
  pathname: string,
  slugIds: Readonly<Record<string, string>>,
): string | null {
  const segments = pathname.split("/");
  const slug =
    segments[1] === "o" ? Object.keys(slugIds).find((s) => slugIds[s] === segments[2]) : undefined;
  if (slug === undefined) return null;
  segments[2] = slug;
  return segments.join("/");
}
