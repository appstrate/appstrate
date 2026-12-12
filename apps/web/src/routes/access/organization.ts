// SPDX-License-Identifier: Apache-2.0

/**
 * The Organization frame's routes, under `/o/:org`: the catalogue, the package sheets, the
 * organization's settings and « Moi ici » (what concerns the reader in this organization). None names
 * a space. Pure data (see `./types.ts`).
 */

import type { RouteAccess } from "./types";

// Graded inside: `/api/library` is organization-wide and the server grades it to the spaces where
// the caller holds `spaces:read` (the floor).
const CATALOGUE: RouteAccess = { anyOf: ["spaces:read"], operations: ["getLibrary"] };

export const ORGANIZATION_ROUTES = {
  "/o/:org/catalogue": CATALOGUE,
  "/o/:org/catalogue/:type": CATALOGUE,
  // The sheet finds its package in the library and reads it in a space derived from it; each tab
  // and each deed is graded inside by that space's grants and the home's verdicts.
  "/o/:org/packages/:scope/:name": CATALOGUE,
  "/o/:org/packages/:scope/:name/versions/:version": CATALOGUE,

  "/o/:org/settings": {
    open: "layout only: the index opens the rail's first entry, every tab gates itself",
  },
  // The org read asks membership only; its handler filters the member list on `members:read`.
  "/o/:org/settings/general": { anyOf: ["org:read"], operations: ["getOrganization"] },
  "/o/:org/settings/members": { anyOf: ["members:read"], operations: ["getOrganization"] },
  "/o/:org/settings/roles": { anyOf: ["roles:read"], operations: ["listRoles"] },
  "/o/:org/settings/spaces": { anyOf: ["spaces:read"], operations: ["listSpaces"] },
  "/o/:org/settings/models": { anyOf: ["models:read"], operations: ["listModels"] },
  "/o/:org/settings/proxies": { anyOf: ["proxies:read"], operations: ["listProxies"] },
  "/o/:org/settings/oauth": {
    feature: "oidc",
    anyOf: ["oauth-clients:read"],
    operations: ["listOAuthClients"],
  },
  "/o/:org/settings/billing": {
    feature: "billing",
    anyOf: ["billing:read"],
    operations: ["getBillingAccount"],
  },

  "/o/:org/me": {
    open: "layout only: the index opens the rail's first entry, every tab gates itself",
  },
  // Read off the org and space listings every member already holds, guest included.
  "/o/:org/me/access": {
    open: "the caller's own role in the organization and in each space they can enter; no org or space permission",
  },
  // Its grant lists are the oidc module's, its connection instructions the mcp module's: with
  // neither loaded the page has nothing to show. The org-wide list is mounted for
  // `access-grants:read` only, inside.
  "/o/:org/me/apps": {
    anyFeature: ["oidc", "mcp"],
    open: "the caller's own account in this organization; no org or space permission",
  },
  // Its one read is the list, guarded read|connect; a personal credential's actions need `connect`.
  "/o/:org/me/models": {
    anyOf: ["model-provider-credentials:read", "model-provider-credentials:connect"],
    operations: ["listModelProviderCredentials"],
  },
} as const satisfies Record<string, RouteAccess>;
