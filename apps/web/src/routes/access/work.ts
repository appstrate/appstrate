// SPDX-License-Identifier: Apache-2.0

/**
 * The Work frame's routes: the Studio, under `/o/:org/s/:space`, and the chat, an organization
 * address drawn in the same frame. Each Studio route declares the scopes its `:space` segment
 * accepts (`all`, a space, or both). Pure data (see `./types.ts`).
 */

import { packageSightPermissions, RUNS_READ_PERMISSIONS } from "@appstrate/core/permissions";
import { ANY_SCOPE, SPACE_SCOPE, type RouteAccess, type StudioRouteAccess } from "./types";

const AGENT_SIGHT = packageSightPermissions("agent");
const WEBHOOKS_READ = ["webhooks:read", "org-webhooks:read"] as const;

/** The Studio's parent route: its children are declared below it. */
export const STUDIO_ROOT = "/o/:org/s/:space";

export const STUDIO_ROUTES = {
  "/o/:org/s/:space/dashboard": {
    scopes: ANY_SCOPE,
    open: "the Studio's dashboard: renders where the Studio opens, its sections gate themselves",
  },

  "/o/:org/s/:space/agents": {
    scopes: ANY_SCOPE,
    anyOf: AGENT_SIGHT,
    operations: ["listAgents"],
  },
  "/o/:org/s/:space/agents/:scope/:name": {
    scopes: ANY_SCOPE,
    anyOf: AGENT_SIGHT,
    operations: ["getAgentPackage"],
  },
  // A version is the full manifest; `agents:run` reads only the summary (RBAC spec §3.4).
  "/o/:org/s/:space/agents/:scope/:name/:version": {
    scopes: ANY_SCOPE,
    anyOf: ["agents:read"],
    operations: ["getAgentVersionDetail"],
  },
  "/o/:org/s/:space/agents/:scope/:name/runs/:runId": {
    scopes: ANY_SCOPE,
    switchTo: "runs",
    anyOf: RUNS_READ_PERMISSIONS,
    operations: ["getRun"],
  },
  "/o/:org/s/:space/runs": {
    scopes: ANY_SCOPE,
    anyOf: RUNS_READ_PERMISSIONS,
    operations: ["listRuns"],
  },
  "/o/:org/s/:space/files": {
    scopes: ANY_SCOPE,
    anyOf: ["files:read"],
    operations: ["listFiles"],
  },
  "/o/:org/s/:space/files/:fileId": {
    scopes: ANY_SCOPE,
    switchTo: "files",
    open: "rights checked per file, in the space the address names or, under `all`, the file's own",
  },

  "/o/:org/s/:space/schedules": {
    scopes: ANY_SCOPE,
    anyOf: ["schedules:read"],
    operations: ["listSchedules"],
  },
  "/o/:org/s/:space/schedules/:id": {
    scopes: ANY_SCOPE,
    switchTo: "schedules",
    anyOf: ["schedules:read"],
    operations: ["getSchedule"],
  },
  "/o/:org/s/:space/notifications/:id": {
    scopes: ANY_SCOPE,
    switchTo: "dashboard",
    open: "the caller's own notification: the feed asks no role grant, only a delegated credential's ceiling",
  },

  "/o/:org/s/:space/skills": {
    scopes: ANY_SCOPE,
    anyOf: ["skills:read"],
    operations: ["listSkills"],
  },
  "/o/:org/s/:space/skills/:scope/:name": {
    scopes: ANY_SCOPE,
    anyOf: ["skills:read"],
    operations: ["getSkill"],
  },
  "/o/:org/s/:space/skills/:scope/:name/:version": {
    scopes: ANY_SCOPE,
    anyOf: ["skills:read"],
    operations: ["getSkillVersionDetail"],
  },

  "/o/:org/s/:space/integrations": {
    scopes: ANY_SCOPE,
    anyOf: ["integrations:read"],
    operations: ["listIntegrations"],
  },
  // It creates in the space it names.
  "/o/:org/s/:space/integrations/new/mcp": {
    scopes: SPACE_SCOPE,
    anyOf: ["integrations:write"],
    operations: ["discoverRemoteIntegration", "createIntegrationPackage"],
  },
  "/o/:org/s/:space/integrations/:scope/:name": {
    scopes: ANY_SCOPE,
    anyOf: ["integrations:read"],
    operations: ["getIntegration"],
  },

  // The space's settings: one space only, a secondary rail inside the page.
  "/o/:org/s/:space/settings": {
    scopes: SPACE_SCOPE,
    open: "layout only: the index opens the rail's first entry, every tab gates itself",
  },
  "/o/:org/s/:space/settings/general": {
    scopes: SPACE_SCOPE,
    anyOf: ["space-settings:write"],
    operations: ["updateSpace"],
  },
  // An inviter who may not list members still reaches the add-member form.
  "/o/:org/s/:space/settings/members": {
    scopes: SPACE_SCOPE,
    teamSpaceOnly: true,
    anyOf: ["space-members:read", "space-members:invite"],
    operations: ["listSpaceMembers", "addSpaceMember"],
  },
  "/o/:org/s/:space/settings/api-keys": {
    scopes: SPACE_SCOPE,
    teamSpaceOnly: true,
    anyOf: ["api-keys:read"],
    operations: ["listApiKeys"],
  },
  // The end users' entry, one tab per route: its accounts, its OAuth clients, its sign-in methods.
  "/o/:org/s/:space/settings/end-users": {
    scopes: SPACE_SCOPE,
    teamSpaceOnly: true,
    anyOf: ["end-users:read"],
    operations: ["listEndUsers"],
  },
  "/o/:org/s/:space/settings/end-users/sso": {
    scopes: SPACE_SCOPE,
    feature: "oidc",
    teamSpaceOnly: true,
    anyOf: ["oauth-clients:read"],
    operations: ["listOAuthClients"],
  },
  // Its deletes stay open in a personal space, so a row the space holds can always be removed.
  "/o/:org/s/:space/settings/end-users/sign-in-methods": {
    scopes: SPACE_SCOPE,
    feature: "oidc",
    anyOf: ["space-settings:write"],
    operations: ["getSpaceSmtpConfig"],
  },
  // Both levels; the detail's guard is the row's level, resolved in its handler.
  "/o/:org/s/:space/settings/webhooks": {
    scopes: SPACE_SCOPE,
    feature: "webhooks",
    anyOf: WEBHOOKS_READ,
    operations: ["listWebhooks"],
  },
  "/o/:org/s/:space/settings/webhooks/:id": {
    scopes: SPACE_SCOPE,
    feature: "webhooks",
    anyOf: WEBHOOKS_READ,
    operations: ["getWebhook"],
  },
} as const satisfies Record<string, StudioRouteAccess>;

/** The chat: an organization address, drawn in the Work frame beside the Studio. */
export const CHAT_ROUTES = {
  "/o/:org/chat": {
    feature: "chat",
    spansSpaces: true,
    anyOf: ["chat:read"],
    operations: ["listChatSessions"],
  },
  "/o/:org/chat/:conversationId": {
    feature: "chat",
    spansSpaces: true,
    anyOf: ["chat:read"],
    operations: ["getChatSession"],
  },
} as const satisfies Record<string, RouteAccess>;
