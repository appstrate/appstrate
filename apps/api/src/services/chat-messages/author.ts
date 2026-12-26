// SPDX-License-Identifier: Apache-2.0

/**
 * Who a message is written for, and what they may do now: read off their request, or afresh for a
 * message the platform opens, which no request carries.
 */

import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { user } from "@appstrate/db/schema";
import type { ReachableSpaceGrant } from "@appstrate/core/module";
import { VIEW_AS_HEADER } from "@appstrate/core/permissions";
import { personaFor, type ViewAsPersona } from "../../lib/view-as.ts";
import { personStanding } from "../../lib/person-standing.ts";
import { reachedSpaces, toReachableSpaceGrant } from "../../lib/reachable-spaces.ts";
import type { AppEnv } from "../../types/index.ts";
import { getOrgById } from "../organizations.ts";

export interface MessageAuthor {
  user: { id: string; email: string; name: string };
  org: { id: string; name: string; slug: string };
  /** The role they act with: the previewed one while a role preview is on. */
  orgRole: string;
  /** The role preview they write under, as their request sent it. */
  viewAs?: string;
  /** That preview, resolved. */
  persona?: ViewAsPersona;
  reachable: readonly ReachableSpaceGrant[];
  /** The org-level half of their grants (`ReachedSpaces.orgPermissions`). */
  orgHalf: ReadonlySet<string>;
}

export async function authorOfRequest(c: Context<AppEnv>): Promise<MessageAuthor> {
  // The routes admit people alone; a message acts as one, never as a key or an end user.
  if (c.get("principalKind") !== "user") {
    throw new Error(`a chat message was asked for by a ${c.get("principalKind")} principal`);
  }
  const orgId = c.get("orgId");
  const { id, email, name } = c.get("user");
  const { spaces, orgPermissions } = await reachedSpaces(c, orgId);
  const persona = personaFor(c, orgId);
  const viewAs = persona && c.req.header(VIEW_AS_HEADER);
  return {
    user: { id, email, name },
    org: { id: orgId, name: c.get("orgName"), slug: c.get("orgSlug") },
    orgRole: persona?.orgRole ?? c.get("orgRole"),
    ...(viewAs !== undefined ? { viewAs } : {}),
    ...(persona ? { persona } : {}),
    reachable: spaces,
    orgHalf: new Set(orgPermissions),
  };
}

/** `null`: no longer a member of the organization. A preview they lost the right to throws. */
export async function authorNow(
  orgId: string,
  userId: string,
  viewAs: string | undefined,
): Promise<MessageAuthor | null> {
  const [standing, org, [person]] = await Promise.all([
    personStanding(orgId, userId, viewAs === undefined ? {} : { viewAs }),
    getOrgById(orgId),
    db
      .select({ id: user.id, email: user.email, name: user.name })
      .from(user)
      .where(eq(user.id, userId))
      .limit(1),
  ]);
  if (!standing || !org || !person) return null;
  return {
    user: person,
    org: { id: org.id, name: org.name, slug: org.slug },
    orgRole: standing.orgRole,
    ...(viewAs !== undefined ? { viewAs } : {}),
    ...(standing.persona ? { persona: standing.persona } : {}),
    reachable: standing.spaces.map(({ space, ...held }) =>
      toReachableSpaceGrant({ ...space, ...held }),
    ),
    orgHalf: standing.orgPermissions,
  };
}
