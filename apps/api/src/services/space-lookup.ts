// SPDX-License-Identifier: Apache-2.0

/**
 * The reads of a space (and the one stamp of the offboarding window) that other services need
 * without depending on `spaces.ts`, which reaches into packages, offers, clients and connections to
 * delete or convert a space: a leaf, so the services `spaces.ts` calls can use them without a cycle.
 */

import { and, asc, desc, eq, isNotNull, isNull, or } from "drizzle-orm";
import type { InferSelectModel } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { organizations, spaceMembers, spaceRoles, spaces } from "@appstrate/db/schema";
import type { OrgRole, SpaceVisibility } from "@appstrate/core/permissions";
import { notFound } from "../lib/errors.ts";
import { scopedWhere, type DbOrTx } from "../lib/db-helpers.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { hasFullAccess } from "../lib/permissions.ts";
import {
  customRoleOn,
  MEMBERSHIP_COLUMNS,
  memberFromJoin,
  membershipOn,
  PERSONAL_SPACE_DEFAULT_COLUMNS,
  personalSpaceDefaultOn,
  psr,
  resolveSpaceRole,
  type SpaceMemberRow,
  type SpaceRoleRef,
} from "../lib/space-role.ts";

type SpaceRow = InferSelectModel<typeof spaces>;

/**
 * The order of a space listing: default, then personal, then team spaces, each
 * oldest first. Display order only — the SPA picks by kind (`enterableSpaceId`).
 * The package indexes name a package's spaces in it too (`activeSpaceIds`).
 */
export function spaceListingOrder() {
  return [
    desc(spaces.isDefault),
    asc(isNull(spaces.ownerUserId)),
    asc(spaces.createdAt),
    asc(spaces.id),
  ];
}

/** Verify a space id belongs to the current org-scoped request. */
export async function assertSpaceInScope(scope: SpaceScope): Promise<void> {
  const [space] = await db
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      scopedWhere(spaces, {
        orgId: scope.orgId,
        extra: [eq(spaces.id, scope.spaceId)],
      }),
    )
    .limit(1);

  if (!space) {
    throw notFound(`Space '${scope.spaceId}' not found in this organization`);
  }
}

/**
 * The personal space `userId` owns in `orgId`, or `null` — a pure READ: a path that WITHDRAWS
 * something must not provision a space to then find nothing in it (`ensurePersonalSpaceFor` is
 * the one that creates).
 *
 * `DELETE …/shares/{spaceId}` is the caller: revoking a share that was never
 * made must not be the act that brings the recipient's space into existence.
 */
export async function findPersonalSpace(orgId: string, userId: string): Promise<SpaceRow | null> {
  const [space] = await db
    .select()
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), eq(spaces.ownerUserId, userId)))
    .limit(1);
  return space ?? null;
}

/**
 * Every space of `orgId` the caller reaches, with their role in each (RBAC spec
 * §6.3): spaces and the caller's rows in one statement (§4.4), then
 * `isSpaceVisibleTo` filters. `overlay` replaces the caller's own rows (role
 * preview, `lib/view-as.ts`).
 */
export async function listSpacesForPrincipal(
  orgId: string,
  orgRole: OrgRole,
  userId: string,
  personalOwnerId: string | null,
  overlay?: ReadonlyMap<string, SpaceMemberRow>,
): Promise<Array<{ space: SpaceRow; role: SpaceRoleRef | null }>> {
  const administersOrg = hasFullAccess(orgRole);
  const rows = await listVisibleSpaces(
    orgId,
    personalOwnerId,
    administersOrg,
    overlay ? null : userId,
  );
  const out: Array<{ space: SpaceRow; role: SpaceRoleRef | null }> = [];
  for (const row of rows) {
    const { space } = row;
    const member = overlay ? (overlay.get(space.id) ?? null) : memberFromJoin(row);
    const role = resolveSpaceRole(orgRole, space, member, personalOwnerId, row);
    if (!isSpaceVisibleTo(orgRole, space, role)) continue;
    out.push({ space, role });
  }
  return out;
}

/**
 * May this caller know that this space exists? (RBAC spec §6.3.) ONE function
 * for the listing and `GET /api/spaces/:id`, so a by-id read can never be more
 * permissive than the listing. Own role: visible. Otherwise only a `closed`
 * space to a `member` (so they can ask); `private` is invisible and a `guest`
 * sees only what it was explicitly added to.
 *
 * One exception, and it is the whole administrative surface of §3.6: an
 * ORPHANED personal space — its owner left the organization — is listed to
 * owners and admins with `access: "none"`, because somebody has to decide
 * whether to convert it or sweep it before the 30-day window closes. A LIVE
 * personal space stays invisible to them.
 */
export function isSpaceVisibleTo(
  orgRole: OrgRole,
  space: { visibility: SpaceVisibility; ownerUserId: string | null; orphanedAt: Date | null },
  role: SpaceRoleRef | null,
): boolean {
  if (role) return true;
  if (space.ownerUserId !== null) {
    return space.orphanedAt !== null && hasFullAccess(orgRole);
  }
  return orgRole === "member" && space.visibility === "closed";
}

/**
 * The spaces of `orgId` this principal may be SHOWN, narrowed in SQL.
 *
 * The personal-space half of §6.3 is a `WHERE` clause rather than a TS filter
 * because there is one personal space per member: filtering afterwards would
 * make every listing grow with the organization's headcount. Three disjuncts,
 * exactly the three ways a space can be shown (§3.6):
 *
 *   - a team space (`owner_user_id IS NULL`) — the ordinary case, still filtered
 *     by {@link isSpaceVisibleTo} for `closed` / `private`;
 *   - the caller's OWN personal space;
 *   - an ORPHANED personal space, to an organization owner or admin, who has to
 *     decide whether to convert or sweep it.
 *
 * NOT exported, and there is deliberately no unfiltered variant: a request path
 * that wanted "all spaces of the org" would be reading somebody's private
 * drafts. The sweeper reads its own narrower query
 * ({@link listSweepablePersonalSpaces}) and org deletion goes through the FK
 * cascade.
 */
async function listVisibleSpaces(
  orgId: string,
  personalOwnerId: string | null,
  administersOrg: boolean,
  /** `null` joins no row: a preview's overlay replaces them. */
  userId: string | null,
) {
  return db
    .select({
      space: spaces,
      ...MEMBERSHIP_COLUMNS,
      ...PERSONAL_SPACE_DEFAULT_COLUMNS,
    })
    .from(spaces)
    .innerJoin(organizations, eq(organizations.id, spaces.orgId))
    .leftJoin(psr, personalSpaceDefaultOn)
    .leftJoin(spaceMembers, membershipOn(userId))
    .leftJoin(spaceRoles, customRoleOn)
    .where(
      and(
        eq(spaces.orgId, orgId),
        or(
          isNull(spaces.ownerUserId),
          personalOwnerId === null ? undefined : eq(spaces.ownerUserId, personalOwnerId),
          administersOrg ? isNotNull(spaces.orphanedAt) : undefined,
        ),
      ),
    )
    .orderBy(...spaceListingOrder());
}

/**
 * Stamp the offboarding window on the personal space(s) `userId` owns in
 * `orgId`. Called inside `removeMember`'s transaction, so leaving the
 * organization and starting the clock commit together.
 *
 * @returns the space ids stamped — the audit trail of the removal.
 */
export async function orphanPersonalSpaces(
  tx: DbOrTx,
  orgId: string,
  userId: string,
): Promise<string[]> {
  const stamped = await tx
    .update(spaces)
    .set({ orphanedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(spaces.orgId, orgId),
        eq(spaces.ownerUserId, userId),
        // Already stamped means an earlier removal started the clock and a
        // re-join never cleared it; restarting it would extend the window.
        isNull(spaces.orphanedAt),
      ),
    )
    .returning({ id: spaces.id });
  return stamped.map((row) => row.id);
}
