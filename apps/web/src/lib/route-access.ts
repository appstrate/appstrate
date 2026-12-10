// SPDX-License-Identifier: Apache-2.0

/**
 * Who reaches each route of the signed-in app, read by `RouteGate` and the shell's
 * links; `anyOf` is pinned to the operations' guards by
 * `apps/api/test/unit/spa-route-access.test.ts`. Pure data: that API test imports it,
 * so nothing here may reach React.
 */

import {
  packageSightPermissions,
  RUNS_READ_PERMISSIONS,
  type CorePermission,
} from "@appstrate/core/permissions";

/** A permission as the API guard spells it; module strings ride the open arm. */
type Permission = CorePermission | (string & {});

type RouteAccess = {
  /** Module feature flag (`features.<key>`) without which the route does not exist. */
  readonly feature?: string;
  /** Absent in a personal space: the server refuses its writes there (409 `personal_space_*`). */
  readonly teamSpaceOnly?: true;
  /**
   * In « Tous les espaces » the route serves the organization, not one space (the chat: sessions
   * acting across spaces): rendering it keeps the mode, as a list spanning spaces does.
   */
  readonly spansSpaces?: true;
} & (
  | {
      readonly anyOf: readonly Permission[];
      /** OpenAPI operationIds the page is built on. */
      readonly operations: readonly string[];
    }
  | {
      /** Why no permission of the current space decides this route. */
      readonly open: string;
    }
);

const OWN_ACCOUNT: RouteAccess = { open: "the caller's own account; no org or space permission" };
// Graded inside: `/api/library` is organization-wide and the server grades it to the spaces where the caller holds `spaces:read` (the floor).
const CATALOGUE: RouteAccess = { anyOf: ["spaces:read"], operations: ["getLibrary"] };
const WEBHOOKS_READ = ["webhooks:read", "org-webhooks:read"] as const;
const AGENT_SIGHT = packageSightPermissions("agent");

export const ROUTE_ACCESS = {
  "/": { open: "the reader's home: sends to the chat, the Studio's dashboard or a refusal" },
  "/dashboard": {
    open: "the Studio's dashboard: renders where the Studio opens, its sections gate themselves",
  },

  "/agents": { anyOf: AGENT_SIGHT, operations: ["listAgents"] },
  "/agents/:scope/:name": { anyOf: AGENT_SIGHT, operations: ["getAgentPackage"] },
  // A version is the full manifest; `agents:run` reads only the summary (RBAC spec §3.4).
  "/agents/:scope/:name/:version": {
    anyOf: ["agents:read"],
    operations: ["getAgentVersionDetail"],
  },
  "/agents/:scope/:name/runs/:runId": { anyOf: RUNS_READ_PERMISSIONS, operations: ["getRun"] },
  "/runs": { anyOf: RUNS_READ_PERMISSIONS, operations: ["listRuns"] },
  "/files": { anyOf: ["files:read"], operations: ["listFiles"] },
  "/files/:fileId": { open: "rights checked per file, in the space the link names" },

  "/schedules": { anyOf: ["schedules:read"], operations: ["listSchedules"] },
  "/schedules/:id": { anyOf: ["schedules:read"], operations: ["getSchedule"] },
  "/notifications/:id": {
    open: "the caller's own notification: the feed asks no role grant, only a delegated credential's ceiling",
  },

  "/skills": { anyOf: ["skills:read"], operations: ["listSkills"] },
  "/skills/:scope/:name": { anyOf: ["skills:read"], operations: ["getSkill"] },
  "/skills/:scope/:name/:version": {
    anyOf: ["skills:read"],
    operations: ["getSkillVersionDetail"],
  },

  "/integrations": { anyOf: ["integrations:read"], operations: ["listIntegrations"] },
  "/integrations/new/mcp": {
    anyOf: ["integrations:write"],
    operations: ["discoverRemoteIntegration", "createIntegrationPackage"],
  },
  "/integrations/:scope/:name": { anyOf: ["integrations:read"], operations: ["getIntegration"] },

  "/catalogue": CATALOGUE,
  "/catalogue/:type": CATALOGUE,

  "/preferences": OWN_ACCOUNT,
  "/preferences/general": OWN_ACCOUNT,
  "/preferences/appearance": OWN_ACCOUNT,
  "/preferences/security": OWN_ACCOUNT,
  "/preferences/devices": { ...OWN_ACCOUNT, feature: "oidc" },
  "/preferences/connections": OWN_ACCOUNT,
  "/preferences/mcp-access": OWN_ACCOUNT,
  // Its one read is the list, guarded read|connect; a personal credential's actions need `connect`.
  "/preferences/models": {
    anyOf: ["model-provider-credentials:read", "model-provider-credentials:connect"],
    operations: ["listModelProviderCredentials"],
  },

  "/chat": {
    feature: "chat",
    spansSpaces: true,
    anyOf: ["chat:read"],
    operations: ["listChatSessions"],
  },
  "/chat/:conversationId": {
    feature: "chat",
    spansSpaces: true,
    anyOf: ["chat:read"],
    operations: ["getChatSession"],
  },

  "/org-settings": {
    open: "layout only: the index opens the rail's first entry, every tab gates itself",
  },
  // The org read asks membership only; its handler filters the member list on `members:read`.
  "/org-settings/general": { anyOf: ["org:read"], operations: ["getOrganization"] },
  "/org-settings/members": { anyOf: ["members:read"], operations: ["getOrganization"] },
  "/org-settings/roles": { anyOf: ["roles:read"], operations: ["listRoles"] },
  "/org-settings/spaces": { anyOf: ["spaces:read"], operations: ["listSpaces"] },
  "/org-settings/models": { anyOf: ["models:read"], operations: ["listModels"] },
  "/org-settings/proxies": { anyOf: ["proxies:read"], operations: ["listProxies"] },
  "/org-settings/oauth": {
    feature: "oidc",
    anyOf: ["oauth-clients:read"],
    operations: ["listOAuthClients"],
  },
  "/org-settings/access-grants": {
    feature: "oidc",
    anyOf: ["access-grants:read"],
    operations: ["listOrgAccessGrants"],
  },
  "/org-settings/billing": {
    feature: "billing",
    anyOf: ["billing:read"],
    operations: ["getBillingAccount"],
  },
  // Read off the org and space listings every member already holds, guest included.
  "/org-settings/my-access": {
    open: "the caller's own role in the organization and in each space they can enter; no org or space permission",
  },

  "/workspace-settings": {
    open: "layout only: the index opens the rail's first entry, every tab gates itself",
  },
  "/workspace-settings/general": { anyOf: ["space-settings:write"], operations: ["updateSpace"] },
  // An inviter who may not list members still reaches the add-member form.
  "/workspace-settings/members": {
    teamSpaceOnly: true,
    anyOf: ["space-members:read", "space-members:invite"],
    operations: ["listSpaceMembers", "addSpaceMember"],
  },
  "/workspace-settings/api-keys": {
    teamSpaceOnly: true,
    anyOf: ["api-keys:read"],
    operations: ["listApiKeys"],
  },
  // The end users' entry, one tab per route: its accounts, its OAuth clients, its sign-in methods.
  "/workspace-settings/end-users": {
    teamSpaceOnly: true,
    anyOf: ["end-users:read"],
    operations: ["listEndUsers"],
  },
  "/workspace-settings/end-users/sso": {
    feature: "oidc",
    teamSpaceOnly: true,
    anyOf: ["oauth-clients:read"],
    operations: ["listOAuthClients"],
  },
  // Its deletes stay open in a personal space, so a row the space holds can always be removed.
  "/workspace-settings/end-users/sign-in-methods": {
    feature: "oidc",
    anyOf: ["space-settings:write"],
    operations: ["getSpaceSmtpConfig"],
  },
  // Both levels; the detail's guard is the row's level, resolved in its handler.
  "/workspace-settings/webhooks": {
    feature: "webhooks",
    anyOf: WEBHOOKS_READ,
    operations: ["listWebhooks"],
  },
  "/workspace-settings/webhooks/:id": {
    feature: "webhooks",
    anyOf: WEBHOOKS_READ,
    operations: ["getWebhook"],
  },
} satisfies Record<string, RouteAccess>;

export type RoutePath = keyof typeof ROUTE_ACCESS;

/** `path` is `prefix` or lies below it, segment by segment (`/catalogueX` is not under `/catalogue`). */
export const isUnder = (path: string, prefix: string) =>
  path === prefix || path.startsWith(`${prefix}/`);

export type SettingsScope = "organization" | "workspace" | "account";

export const SETTINGS_INDEX = {
  organization: "/org-settings",
  workspace: "/workspace-settings",
  account: "/preferences",
} as const satisfies Record<SettingsScope, RoutePath>;

const SETTINGS_PREFIXES = Object.values(SETTINGS_INDEX);

/** A scope's index itself, not one of its pages: on a phone, the list of sections. */
export const isSettingsIndex = (path: string) => SETTINGS_PREFIXES.some((index) => index === path);

export const isSettingsPath = (path: string) =>
  SETTINGS_PREFIXES.some((prefix) => isUnder(path, prefix));

/** The scope a settings URL lies under; `organization` for any other URL. */
export function settingsScopeFromPath(pathname: string): SettingsScope {
  const scopes = Object.keys(SETTINGS_INDEX) as SettingsScope[];
  return scopes.find((scope) => isUnder(pathname, SETTINGS_INDEX[scope])) ?? "organization";
}

/** The routed modals: mounted over the screen they were opened from, never in the main tree. */
export const OVERLAY_PREFIXES = [...SETTINGS_PREFIXES, "/catalogue"];

export const isOverlayPath = (path: string) =>
  OVERLAY_PREFIXES.some((prefix) => isUnder(path, prefix));

/** The overlay tree's not-found routes: an unmatched address under an overlay is answered there, not by the dashboard. */
export const OVERLAY_NOT_FOUND_PATHS = OVERLAY_PREFIXES.map((prefix) => `${prefix}/*`);

/** The Studio's screens: every gated route outside the chat and the overlays. */
function requiresStudio(path: RoutePath): boolean {
  return "anyOf" in ROUTE_ACCESS[path] && !isUnder(path, "/chat") && !isOverlayPath(path);
}

/**
 * Whether a set of grants opens a gated route: its own permissions, and for the Studio's screens
 * a role that shows the Studio (`showsStudio`, a display attribute of the role in that space; a
 * role that hides it keeps the chat and every other product).
 */
export function grantsRoute(
  path: RoutePath,
  can: (permission: Permission) => boolean,
  showsStudio: boolean,
): boolean {
  const access: RouteAccess = ROUTE_ACCESS[path];
  if (!("anyOf" in access)) return false;
  return access.anyOf.some(can) && (!requiresStudio(path) || showsStudio);
}

/** `absent`: the route does not exist here (module not loaded, or team-space route in a personal space). */
type RouteVerdict = "absent" | "granted" | "denied";

export function routeVerdict(
  path: RoutePath,
  can: (permission: Permission) => boolean,
  showsStudio: boolean,
  features: Readonly<Record<string, boolean | undefined>>,
  inPersonalSpace: boolean,
): RouteVerdict {
  const access: RouteAccess = ROUTE_ACCESS[path];
  if (access.feature && !features[access.feature]) return "absent";
  if (access.teamSpaceOnly && inPersonalSpace) return "absent";
  if ("open" in access) return "granted";
  return grantsRoute(path, can, showsStudio) ? "granted" : "denied";
}
