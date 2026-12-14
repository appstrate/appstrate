// SPDX-License-Identifier: Apache-2.0

/** The chat's MCP loopback bearer, as a test sends it. */

import type { OrgRole } from "@appstrate/core/permissions";
import { mintMcpLoopbackToken } from "../../../../packages/module-chat/src/loopback-auth.ts";
import type { ViewAsPersona } from "../../src/lib/view-as.ts";
import type { TestContext } from "./auth.ts";

/**
 * `member`'s loopback headers in `orgId`, capped at `permissions`. `spaceIds` is the space
 * allowlist the bearer carries (`AuthResolution.spaceIds`, `credentialSpaceIds`); absent, it is
 * unbound. `chatSessionId` is the conversation the turn's bearer names as issuing it, and
 * `originSpaceId` the space it was opened in (absent: opened from « Tous les espaces »).
 */
export function loopbackHeaders(
  member: Pick<TestContext, "user">,
  orgId: string,
  options: {
    orgRole: OrgRole;
    permissions: string[];
    spaceIds?: string[];
    /** Whether `spaceIds` is a limit the person chose (a limited conversation); default `true`. */
    restricted?: boolean;
    chatSessionId?: string;
    originSpaceId?: string;
    /** The role preview the turn runs under, as the chat signs it. */
    viewAs?: ViewAsPersona;
  },
): Record<string, string> {
  const token = mintMcpLoopbackToken({
    userId: member.user.id,
    email: member.user.email,
    name: member.user.name,
    orgId,
    orgRole: options.orgRole,
    permissions: options.permissions,
    spaceIds: options.spaceIds,
    restricted: options.restricted ?? true,
    chatSessionId: options.chatSessionId,
    originSpaceId: options.originSpaceId,
    viewAs: options.viewAs,
  });
  return { Authorization: `Bearer ${token}`, "X-Org-Id": orgId };
}

/** `member`'s loopback headers in `orgId` (org role `member`), capped at `permissions`. */
export function memberLoopbackHeaders(
  member: Pick<TestContext, "user">,
  orgId: string,
  permissions: string[],
): Record<string, string> {
  return loopbackHeaders(member, orgId, { orgRole: "member", permissions });
}
