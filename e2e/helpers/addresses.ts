// SPDX-License-Identifier: Apache-2.0

/**
 * The dashboard's addresses, as the suite builds them (`docs/plans/frames-package-vs-activation.md`
 * §5). Every spec builds its paths here: a hand-written path is one the grammar below cannot check.
 * Kept apart from `apps/web/src/lib/addresses.ts` on purpose: the suite states the addresses it
 * expects instead of reading the ones the app emits.
 *
 * - Work: `/o/<org>/s/<space>/<rest>`, `<space>` a raw space id or `all` (« Tous les espaces »):
 *   the Studio's pages and the chat (`chat[/<id>]`), one scope for both.
 * - Organization: `/o/<org>/{catalogue,settings,me,packages}/…`, a package's sheet at
 *   `packages/@scope/name[/versions/<version>]`, its tab in the hash.
 * - Account: `/account/<section>`.
 * - Onboarding of an organization just created: `/o/<org>/onboarding/<step>`, an Organization page.
 */

import type { Locator, Page } from "@playwright/test";

/** The Studio's space segment that stands for every space. */
export const ALL_SPACES = "all";

/** What a context needs to name its organization (and, for a Studio address, its default space). */
export interface OrgAddressRef {
  orgSlug: string;
  defaultSpaceId: string;
}

export type PackageKind = "agent" | "skill" | "integration";

const SEGMENT: Record<PackageKind, string> = {
  agent: "agents",
  skill: "skills",
  integration: "integrations",
};

export type AccountSection = "general" | "appearance" | "security" | "connections" | "devices";
export type OrgMeSection = "access" | "apps" | "models";
export type OnboardingStep = "plan" | "model" | "members" | "done";

/** `/o/<org>/s/<space>/<rest>`: a Studio page. `rest` defaults to the dashboard. */
export const studioPath = (org: string, space: string, rest = "dashboard"): string =>
  `/o/${org}/s/${space}/${rest}`;

/** `/o/<org>/<rest>`: an Organization page (catalogue, settings, « Moi ici », a package sheet). */
export const orgPath = (org: string, rest: string): string => `/o/${org}/${rest}`;

/** `/o/<org>/settings[/<section>]`: an organization settings page. */
export const orgSettingsPath = (org: string, section?: string): string =>
  orgPath(org, section ? `settings/${section}` : "settings");

/** `/o/<org>/me[/<section>]`: « Moi ici ». */
const orgMePath = (org: string, section?: OrgMeSection): string =>
  orgPath(org, section ? `me/${section}` : "me");

/** `/o/<org>`: the organization's home, which sends the reader on. */
export const orgHomePath = (org: string): string => `/o/${org}`;

export const accountPath = (section?: AccountSection): string =>
  section ? `/account/${section}` : "/account";

export const onboardingPath = (org: string, step: OnboardingStep): string =>
  `/o/${org}/onboarding/${step}`;

/** The onboarding steps before any organization exists: Instance addresses, no organization. */
export const ONBOARDING_CREATE_PATH = "/onboarding/create";
export const ONBOARDING_WAITING_PATH = "/onboarding/waiting";

/** `/invite/<token>`: an invitation, an Instance address. */
export const invitePath = (token: string): string => `/invite/${encodeURIComponent(token)}`;

/** The Studio rest of a package's page: `agents/@scope/name`, both segments literal. */
export const packageRest = (kind: PackageKind, packageId: string): string =>
  `${SEGMENT[kind]}/${packageId}`;

/** The Studio rest of a package type's list. */
export const packageListRest = (kind: PackageKind): string => SEGMENT[kind];

export const runRest = (packageId: string, runId: string): string =>
  `agents/${packageId}/runs/${encodeURIComponent(runId)}`;

export const scheduleRest = (scheduleId: string): string =>
  `schedules/${encodeURIComponent(scheduleId)}`;

export const fileRest = (fileId: string): string => `files/${encodeURIComponent(fileId)}`;

/** The catalogue's two views of one set: Découvrir (no parameter) or where each package is placed. */
export type CatalogueView = "discover" | "spaces";

/** A tab of a package's sheet, in its hash. */
export type SheetTab = "overview" | "definition" | "files" | "versions" | "used-by";

/**
 * A rail section's address: `?section=` (and what opens inside it, `extra`) in the query, the tab
 * in the hash. The Studio's package pages hold theirs in « Configuration », a sheet in « Définition ».
 */
const withSection = (
  path: string,
  tab: string,
  section?: string,
  extra: Record<string, string> = {},
): string => {
  const query = new URLSearchParams(section ? { section, ...extra } : extra).toString();
  return `${path}${query ? `?${query}` : ""}#${tab}`;
};

/** The Studio rest of a package page's « Configuration » tab, at `section`. */
export const configurationRest = (
  kind: PackageKind,
  packageId: string,
  section?: string,
  extra?: Record<string, string>,
): string => withSection(packageRest(kind, packageId), "configuration", section, extra);

/**
 * The addresses of one organization, bound to its slug; Studio addresses default to its default
 * space. `space` accepts a space id or {@link ALL_SPACES}.
 */
export function addressesOf(org: OrgAddressRef) {
  const slug = org.orgSlug;
  return {
    slug,
    home: () => orgHomePath(slug),
    /** A Studio page in `space` (the default space unless named). */
    studio: (rest = "dashboard", space: string = org.defaultSpaceId) =>
      studioPath(slug, space, rest),
    /** A Studio page under « Tous les espaces ». */
    all: (rest = "dashboard") => studioPath(slug, ALL_SPACES, rest),
    /** A space's settings page: one space only, never `all`. */
    spaceSettings: (section = "general", space: string = org.defaultSpaceId) =>
      studioPath(slug, space, `settings/${section}`),
    /** An organization settings page (`settings/<section>`). */
    settings: (section?: string) => orgSettingsPath(slug, section),
    /** « Moi ici »: `me/<section>`. */
    me: (section?: OrgMeSection) => orgMePath(slug, section),
    /** `catalogue` or `catalogue/<kind>`, with `?view=spaces` for the placement table. */
    catalogue: (kind?: PackageKind, view: CatalogueView = "discover") => {
      const base = orgPath(slug, kind ? `catalogue/${kind}` : "catalogue");
      return view === "spaces" ? `${base}?view=spaces` : base;
    },
    /** A package's sheet (`packages/@scope/name`), at `tab` (and its rail `section`) when named. */
    packageSheet: (
      packageId: string,
      tab?: SheetTab,
      section?: string,
      extra?: Record<string, string>,
    ) => {
      const path = orgPath(slug, `packages/${packageId}`);
      return tab ? withSection(path, tab, section, extra) : path;
    },
    /** A published version on the package's sheet. */
    packageVersion: (packageId: string, version: string) =>
      orgPath(slug, `packages/${packageId}/versions/${encodeURIComponent(version)}`),
    /**
     * The chat in `space` (a space id, or {@link ALL_SPACES} for every space): a new conversation,
     * or the conversation `conversationId`. The space is the list's filter, a new conversation's
     * origin and the requests' space, so every caller names it.
     */
    chat: (space: string, conversationId?: string) =>
      studioPath(
        slug,
        space,
        conversationId ? `chat/${encodeURIComponent(conversationId)}` : "chat",
      ),
    onboarding: (step: OnboardingStep) => onboardingPath(slug, step),
  };
}

export type Addresses = ReturnType<typeof addressesOf>;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A URL whose path is exactly `path`, whatever its query and hash: for `toHaveURL` /
 * `waitForURL`, where a bare string must match the query too.
 */
export const atPath = (path: string): RegExp =>
  new RegExp(`^https?://[^/]+${escapeRegExp(path)}(?:[?#].*)?$`);

/** A URL whose path starts with `prefix` at a segment boundary. */
export const underPath = (prefix: string): RegExp =>
  new RegExp(`^https?://[^/]+${escapeRegExp(prefix.replace(/\/$/, ""))}(?:[/?#].*)?$`);

/**
 * A Studio URL of `org`: in `space` when named (a space id or {@link ALL_SPACES}), else in any one
 * space (a raw id, never `all`).
 */
export const inStudioOf = (org: string, space?: string): RegExp =>
  new RegExp(
    `^https?://[^/]+/o/${escapeRegExp(org)}/s/${space ? escapeRegExp(space) : "spc_[^/?#]+"}(?:[/?#].*)?$`,
  );

/**
 * The not-found screen's title (`access.unavailable`). The page's trail names it too, in the
 * shell's header, so the screen is read by its own title, not by the text alone.
 */
export const notFoundTitle = (page: Page): Locator =>
  page.locator('[data-slot="empty-title"]', { hasText: "Cette page n'existe pas ici." });
