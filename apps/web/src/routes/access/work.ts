// SPDX-License-Identifier: Apache-2.0

/** The Work shell's routes, under `/o/:org/s/:space`: the Studio's and the chat's. */

import { packageSightPermissions, RUNS_READ_PERMISSIONS } from "@appstrate/core/permissions";
import { ANY_SCOPE, SPACE_SCOPE, type RouteAccess, type StudioRouteAccess } from "./types";

const AGENT_SIGHT = packageSightPermissions("agent");
const WEBHOOKS_READ = ["webhooks:read", "org-webhooks:read"] as const;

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
    readsAcrossSpaces: true,
    anyOf: AGENT_SIGHT,
    operations: ["getAgentPackage"],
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
  "/o/:org/s/:space/runs/conversations/:conversationId": {
    scopes: ANY_SCOPE,
    switchTo: "runs",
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
  // Whether the skill is active here and which agents of the scope declare it; the rest is its sheet's.
  "/o/:org/s/:space/skills/:scope/:name": {
    scopes: ANY_SCOPE,
    readsAcrossSpaces: true,
    anyOf: ["skills:read"],
    operations: ["getSkill"],
  },

  "/o/:org/s/:space/integrations": {
    scopes: ANY_SCOPE,
    anyOf: ["integrations:read"],
    operations: ["listIntegrations"],
  },
  "/o/:org/s/:space/integrations/new/mcp": {
    scopes: SPACE_SCOPE,
    anyOf: ["integrations:write"],
    operations: ["discoverRemoteIntegration", "createIntegrationPackage"],
  },
  // The space's view of the integration (`getIntegration`) is read where it is placed and its
  // role reads it; its content opens the page from any space that reads it.
  "/o/:org/s/:space/integrations/:scope/:name": {
    scopes: ANY_SCOPE,
    readsAcrossSpaces: true,
    anyOf: ["integrations:read"],
    operations: ["getIntegration"],
  },

  // The space's settings: one space only.
  "/o/:org/s/:space/settings": {
    scopes: SPACE_SCOPE,
    open: "layout only: the index opens the first entry the caller reaches, every tab gates itself",
  },
  // A personal space has no field to write: drawn and named as its owner, always private.
  "/o/:org/s/:space/settings/general": {
    scopes: SPACE_SCOPE,
    teamSpaceOnly: true,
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

/** Not Studio routes: a role that hides the Studio keeps the chat and its assistant (`grantsRoute`). */
export const CHAT_ROUTES = {
  "/o/:org/s/:space/chat": {
    feature: "chat",
    spansSpaces: true,
    anyOf: ["chat:read"],
    operations: ["listChatSessions"],
  },
  "/o/:org/s/:space/chat/:conversationId": {
    feature: "chat",
    spansSpaces: true,
    anyOf: ["chat:read"],
    operations: ["getChatSession"],
  },
  // The reader's own, the same from every space.
  "/o/:org/s/:space/assistant": {
    feature: "chat",
    readsAcrossSpaces: true,
    anyOf: ["chat:write"],
    operations: ["getAssistant"],
  },
} as const satisfies Record<string, RouteAccess>;
