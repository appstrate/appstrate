// SPDX-License-Identifier: Apache-2.0

import type { Context, Next } from "hono";
import { orgSettingsReadSchema } from "@appstrate/core/permissions";
import type { AppEnv } from "../types/index.ts";
import { invalidRequest, forbidden } from "../lib/errors.ts";
import { getOrgMembership } from "../services/organizations.ts";

/**
 * Middleware: resolve the organization for the request, verify membership, and
 * inject orgId + orgRole + orgSlug.
 *
 * Precedence: a strategy-pinned org, then the `X-Org-Id` header. If an auth
 * strategy already pinned an org (e.g. a per-org MCP Bearer token or an OIDC
 * dashboard token scoped to a specific org), the `X-Org-Id` header MUST match
 * the pinned value — otherwise a holder of a token scoped to org A who is also
 * a member of org B by session could spoof `X-Org-Id: B` and bypass the token's
 * consent scope. Symmetric with `requireSpaceContext`.
 *
 * A caller that neither pins an org nor sends the header gets a 400. A token
 * that pins an org reaches this middleware with `pinned` set, so it is only
 * membership-checked here.
 */
export function requireOrgContext() {
  return async (c: Context<AppEnv>, next: Next) => {
    const headerOrg = c.req.header("X-Org-Id");
    const pinned = c.get("orgId");

    if (pinned && headerOrg && headerOrg !== pinned) {
      throw forbidden("X-Org-Id does not match authenticated organization");
    }

    const user = c.get("user");
    const orgId = pinned ?? headerOrg;

    if (!orgId) {
      throw invalidRequest("X-Org-Id header is required", "X-Org-Id");
    }

    const membership = await getOrgMembership(orgId, user.id);
    if (!membership) {
      throw forbidden("You are not a member of this organization");
    }

    c.set("orgId", orgId);
    c.set("orgRole", membership.role);
    c.set("orgSlug", membership.slug);
    c.set("orgName", membership.name);
    c.set("orgSettings", orgSettingsReadSchema.parse(membership.orgSettings ?? {}));
    return next();
  };
}
