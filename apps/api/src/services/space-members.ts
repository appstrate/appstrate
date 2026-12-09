// SPDX-License-Identifier: Apache-2.0

/**
 * Explicit space membership (RBAC spec §6.4). Two rules shape every function:
 *
 *  - **Owners and admins are never rows** — their reach is implied by the org
 *    role, so a row would be a second source of truth the resolver ignores.
 *  - **A space member is an org member first.** `space_members.user_id` has no
 *    org column, so the org tier is enforced here, in the service.
 */

import { and, asc, eq, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  integrationConnectionShares,
  integrationConnections,
  organizationMembers,
  organizations,
  profiles,
  spaceMembers,
  spaceRoles,
  spaces,
  user as userTable,
} from "@appstrate/db/schema";
import type { SpaceRolePreset } from "@appstrate/core/permissions";
import { hasFullAccess } from "../lib/permissions.ts";
import type {
  OrganizationMemberSpace,
  SpaceMember,
  SpaceRoleAssignment,
} from "@appstrate/shared-types";
import { ApiError, conflict, notFound } from "../lib/errors.ts";
import {
  customRoleOn,
  loadSpaceMember,
  lockOrgSpaceRole,
  MEMBERSHIP_COLUMNS,
  memberFromJoin,
  PERSONAL_SPACE_DEFAULT_COLUMNS,
  personalSpaceDefaultOn,
  psr,
  resolveSpaceRole,
  toSpaceRoleReference,
  type SpaceAccessRow,
  type SpaceRoleRef,
} from "../lib/space-role.ts";
import type { SpaceRoleColumns } from "../lib/space-role-assignment.ts";
import { assertCanGrantSpaceRole, assertCanManageSpaceMember } from "../lib/space-role-policy.ts";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { actorFromIds } from "../lib/actor.ts";
import { disableForeignSchedules } from "./schedules-naming-connection.ts";
import { materializeTeamAxis, sharedInto } from "./connection-reach.ts";
import { reachesSpaceSql } from "./space-reach.ts";

/** Resolve a known email without exposing the organization's member directory. */
export async function resolveOrgMemberEmail(orgId: string, email: string): Promise<string> {
  const [member] = await db
    .select({ userId: organizationMembers.userId })
    .from(organizationMembers)
    .innerJoin(userTable, eq(userTable.id, organizationMembers.userId))
    .where(
      and(eq(organizationMembers.orgId, orgId), eq(userTable.email, email.trim().toLowerCase())),
    )
    .limit(1);
  if (!member) throw notFound("User is not a member of this organization");
  return member.userId;
}

/**
 * Which rows `GET /api/spaces/{id}/members` lists to a holder of `permissions` in that space
 * (RBAC spec §6.4): none without `space-members:read`, its explicit rows with it, and with
 * `members:read` on top its implicit rows too, the org directory seen through the space.
 */
export function memberRowsShown(
  permissions: ReadonlySet<string> | undefined,
): "none" | "explicit" | "all" {
  if (!permissions?.has("space-members:read")) return "none";
  return permissions.has("members:read") ? "all" : "explicit";
}

/**
 * Who reaches `spaceId`, not just who was added — otherwise "who has access"
 * reads as a much shorter list than it is.
 *
 * `includeImplicit` is the disclosure boundary: an implicit row names an org
 * member this space granted nothing to, so it is the ORG DIRECTORY seen through
 * a space and is gated on `members:read` by the route. Explicit rows are the
 * space's own data and always list.
 */
export async function listSpaceMembers(
  orgId: string,
  spaceId: string,
  includeImplicit: boolean,
): Promise<SpaceMember[]> {
  const rows = await listMembersOfSpaces(orgId, [{ spaceId, includeImplicit }]);
  return rows.map(({ space: _space, ...member }) => member);
}

/**
 * {@link listSpaceMembers} for several spaces at once, grouped by member: the
 * spaces each org member reaches among `spaces`, in the order given. Each entry
 * carries its own `includeImplicit`, decided by the caller per space exactly as
 * the per-space route decides it, so this answers no more than N reads of
 * `GET /api/spaces/{id}/members` would.
 */
export async function listSpacesOfMembers(
  orgId: string,
  spaces: readonly { spaceId: string; includeImplicit: boolean }[],
): Promise<Map<string, OrganizationMemberSpace[]>> {
  const order = new Map(spaces.map(({ spaceId }, index) => [spaceId, index]));
  const rows = await listMembersOfSpaces(orgId, spaces);
  rows.sort((a, b) => order.get(a.space.id)! - order.get(b.space.id)!);
  const byUser = new Map<string, OrganizationMemberSpace[]>();
  for (const row of rows) {
    const entry = { id: row.space.id, name: row.space.name, source: row.source, role: row.role };
    byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), entry]);
  }
  return byUser;
}

export async function listMembersOfSpaces(
  orgId: string,
  targets: readonly { spaceId: string; includeImplicit: boolean }[],
): Promise<Array<SpaceMember & { space: { id: string; name: string } }>> {
  if (targets.length === 0) return [];
  const implicitIds = targets.filter((t) => t.includeImplicit).map((t) => t.spaceId);
  // The spaces, the org members and their explicit rows in ONE statement (RBAC
  // spec §4.4). A space read without `includeImplicit` is confined to explicit rows.
  const rows = await db
    .select({
      space: {
        id: spaces.id,
        name: spaces.name,
        visibility: spaces.visibility,
        defaultRole: spaces.defaultRole,
        ownerUserId: spaces.ownerUserId,
      },
      userId: organizationMembers.userId,
      orgRole: organizationMembers.role,
      ...PERSONAL_SPACE_DEFAULT_COLUMNS,
      name: userTable.name,
      email: userTable.email,
      displayName: profiles.displayName,
      createdAt: spaceMembers.createdAt,
      ...MEMBERSHIP_COLUMNS,
    })
    .from(spaces)
    .innerJoin(organizations, eq(organizations.id, spaces.orgId))
    .leftJoin(psr, personalSpaceDefaultOn)
    .innerJoin(organizationMembers, eq(organizationMembers.orgId, spaces.orgId))
    .innerJoin(userTable, eq(userTable.id, organizationMembers.userId))
    .leftJoin(profiles, eq(profiles.id, organizationMembers.userId))
    .leftJoin(
      spaceMembers,
      and(eq(spaceMembers.spaceId, spaces.id), eq(spaceMembers.userId, organizationMembers.userId)),
    )
    .leftJoin(spaceRoles, customRoleOn)
    .where(
      and(
        inArray(
          spaces.id,
          targets.map((t) => t.spaceId),
        ),
        eq(spaces.orgId, orgId),
        implicitIds.length === targets.length
          ? undefined
          : implicitIds.length === 0
            ? isNotNull(spaceMembers.userId)
            : or(inArray(spaces.id, implicitIds), isNotNull(spaceMembers.userId)),
      ),
    );

  const out: Array<SpaceMember & { space: { id: string; name: string } }> = [];
  for (const row of rows) {
    const member = memberFromJoin(row);
    // The fourth argument is the user THIS row is about, not the request's
    // caller: the question asked of the resolver is "what would this person
    // hold here". On a personal space that answers the owner's own role for
    // them and `null` for everyone else, so the list is the owner alone (decision 10).
    const effective = resolveSpaceRole(row.orgRole, row.space, member, row.userId, row);
    if (!effective) continue;
    out.push({
      space: { id: row.space.id, name: row.space.name },
      object: "space_member",
      userId: row.userId,
      name: row.displayName ?? row.name ?? null,
      email: row.email ?? null,
      org_role: row.orgRole,
      source: member ? "explicit" : row.orgRole === "member" ? "open_space" : "org_role",
      role: effective && toSpaceRoleReference(effective),
      createdAt: row.createdAt?.toISOString() ?? null,
    });
  }
  return out;
}

/**
 * Lock an org member's row until the caller's transaction commits — the lock
 * every org-role change, org removal and space grant takes, so the role read
 * here cannot move under the caller. `undefined` when they are not a member.
 */
export async function lockOrgMember(tx: DbOrTx, orgId: string, userId: string) {
  const [member] = await tx
    .select({ role: organizationMembers.role })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, userId)))
    .for("update");
  return member;
}

/**
 * Add an explicit member, or update an existing row when requested. Creating
 * never replaces a row: invite authority cannot bypass change-role authority.
 * A role change keeps the original `addedBy` attribution.
 *
 * @throws 404 when the target is not an org member, or the custom role is not
 *   this org's; 409 when the target is an owner/admin or already explicit on
 *   create; 403 when the role exceeds the actor's permissions.
 */
export async function saveSpaceMember(params: {
  orgId: string;
  spaceId: string;
  userId: string;
  assignment: SpaceRoleAssignment;
  actorPermissions: ReadonlySet<string> | undefined;
  addedBy: string;
  requireExisting?: boolean;
}): Promise<void> {
  const { orgId, spaceId, userId, assignment, addedBy } = params;
  // Serialize with org promotion/removal, which lock this row before cleaning
  // up space memberships. A transaction alone would still allow stale grants.
  return db.transaction(async (tx) => {
    await assertSpaceTakesMembers(tx, spaceId);
    const target = await lockOrgMember(tx, orgId, userId);
    const targetRole = target?.role;
    if (!targetRole) throw notFound("User is not a member of this organization");
    if (hasFullAccess(targetRole)) {
      throw conflict(
        "redundant_space_role",
        `${targetRole}s already run every space in the organization; an explicit role would grant nothing`,
      );
    }
    const memberFilter = and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId));
    // Read in the SAME transaction as the write: a role change is authority
    // over the standing the target holds NOW, not only over the one handed out.
    const existing = await loadSpaceMember(spaceId, userId, tx);
    if (params.requireExisting) {
      if (!existing) throw notFound("Space member not found");
      assertCanManageSpaceMember(params.actorPermissions, existing.ref);
    } else if (existing) {
      throw existingSpaceMember();
    }
    const values = await assignmentColumns(orgId, assignment, params.actorPermissions, tx);

    if (params.requireExisting) {
      const updated = await tx
        .update(spaceMembers)
        .set(values)
        .where(memberFilter)
        .returning({ userId: spaceMembers.userId });
      if (updated.length === 0) throw notFound("Space member not found");
      return;
    }

    const inserted = await tx
      .insert(spaceMembers)
      .values({ spaceId, userId, addedBy, ...values })
      .onConflictDoNothing({ target: [spaceMembers.spaceId, spaceMembers.userId] })
      .returning({ userId: spaceMembers.userId });
    if (inserted.length === 0) throw existingSpaceMember();
  });
}

/**
 * A personal space has exactly one member — its owner — and no row for them here
 * (RBAC spec §3.6, decision 10). "Personal" has to mean one thing: collaboration
 * goes through a team space, distribution through sharing. Converting the space
 * (`POST /api/spaces/{id}/convert-to-team`) is what makes it grantable. The owner's
 * override of the org default has its own door on the org members API.
 */
async function assertSpaceTakesMembers(tx: DbOrTx, spaceId: string): Promise<void> {
  const [space] = await tx
    .select({ ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .limit(1);
  if (space?.ownerUserId) throw personalSpaceHasNoMembers();
}

function personalSpaceHasNoMembers(): ApiError {
  return conflict(
    "personal_space_has_no_members",
    "A personal space belongs to one member and takes no others. " +
      "Convert it to a team space first.",
  );
}

function existingSpaceMember() {
  return conflict(
    "space_member_exists",
    "This user already has an explicit space role; use PATCH to change it",
  );
}

/** What a removal did, and the standing the target is left with. */
export interface SpaceMemberRemoval {
  /** False when there was no explicit row — the caller renders that as 404. */
  removed: boolean;
  /**
   * The standing the target holds with NO explicit row, resolved under the
   * removal's lock. It is what the deleted row was hiding — and, when
   * `removed` is false, what they already held. `null` means they reach the
   * space no longer.
   */
  accessAfter: SpaceRoleRef | null;
  /** The shares the removal withdrew, for the caller's audit. */
  unsharedShares: ConnectionShare[];
  /** Other actors' schedules the unshare disabled, whose jobs the caller removes. */
  disabledScheduleIds: string[];
}

/**
 * Remove an explicit row, and report the implicit standing it leaves behind.
 *
 * Both bounds live here, not at the route: the rows they rest on and the DELETE
 * that acts on them must be one statement's worth of truth.
 *
 *  - the **grant** bound, on `accessAfter`: dropping an explicit restriction can
 *    hand out the open space's default role, so the caller must have been able
 *    to grant it. At the route this rested on an org role a concurrent
 *    promotion could move before the DELETE ran.
 *  - the **manage** bound, on the row being dropped: without it,
 *    `space-members:remove` alone ejects a space admin, because a removal in a
 *    `closed` or `private` space exposes no implicit role for the grant bound
 *    to refuse.
 *
 * Grant first, so a caller who may not touch this target learns nothing about
 * whether the row exists.
 *
 * What the lock covers, precisely: `lockOrgMember` is the lock org promotion,
 * demotion and removal take before touching space memberships, so the ORG ROLE
 * and the MEMBER ROW cannot move under the delete. The SPACE row is the request
 * pipeline's (`c.get("space")`), pinned for the request like everywhere else —
 * `applySpacePermissions` resolved the caller's own ceiling from that same row,
 * so re-reading it here would judge the bound against a space the permission
 * that admitted the request was never checked against. The row is share-locked
 * ({@link lockSpaceRow}), so a concurrent `PATCH /api/spaces/{id}` cannot commit
 * while this removal runs; one that committed before the lock is not re-read —
 * the request-scoped window RBAC spec §4.4 states and §13.8 declines to close.
 *
 * @throws 403 when the caller could not have granted the standing left behind,
 *   or the one being dropped.
 */
export async function removeSpaceMember(params: {
  orgId: string;
  space: SpaceAccessRow;
  userId: string;
  actorPermissions: ReadonlySet<string> | undefined;
}): Promise<SpaceMemberRemoval> {
  const { orgId, space, userId } = params;
  return db.transaction(async (tx) => {
    // Its owner's override: only `/api/orgs/{orgId}/members/{userId}/personal-space-role`.
    if (space.ownerUserId !== null) throw personalSpaceHasNoMembers();
    const target = await lockOrgMember(tx, orgId, userId);
    await lockSpaceRow(tx, space.id);
    // The standing is the TARGET's, in a team space, without the row about to be deleted.
    const accessAfter = target ? resolveSpaceRole(target.role, space, null, userId, null) : null;
    assertCanGrantSpaceRole(params.actorPermissions, accessAfter);
    const existing = await loadSpaceMember(space.id, userId, tx);
    if (!existing) return removal(false, accessAfter, nothingUnshared());
    assertCanManageSpaceMember(params.actorPermissions, existing.ref);
    const deleted = await tx
      .delete(spaceMembers)
      .where(and(eq(spaceMembers.spaceId, space.id), eq(spaceMembers.userId, userId)))
      .returning({ userId: spaceMembers.userId });
    if (deleted.length === 0) return removal(false, accessAfter, nothingUnshared());
    const unshared = await unshareConnectionsOfOwnersWithoutAccess(tx, {
      orgId,
      userId,
      spaceId: space.id,
    });
    return removal(true, accessAfter, unshared);
  });
}

function removal(
  removed: boolean,
  accessAfter: SpaceRoleRef | null,
  unshared: ConnectionsUnshared,
): SpaceMemberRemoval {
  return {
    removed,
    accessAfter,
    unsharedShares: unshared.shares,
    disabledScheduleIds: unshared.disabledScheduleIds,
  };
}

/** A grant that was dropped, as the audit trail records it. */
export interface RevokedSpaceAssignment {
  spaceId: string;
  presetRole: SpaceRolePreset | null;
  customRoleId: string | null;
}

/**
 * Called on promotion to admin/owner, in the same transaction as the role
 * change: the rows become dead weight, and a later demotion must not silently
 * restore a role nobody re-granted. The deleted rows are returned because they
 * are the only trace left of what the promotion revoked.
 */
export async function deleteSpaceMembershipsInOrg(
  tx: Pick<typeof db, "select" | "delete">,
  orgId: string,
  userId: string,
): Promise<RevokedSpaceAssignment[]> {
  // Every space of the org, personal ones included: an exit must not leave the
  // personal-space override to revive on a re-invite.
  const orgSpaces = await tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.orgId, orgId));
  if (orgSpaces.length === 0) return [];
  return tx
    .delete(spaceMembers)
    .where(
      and(
        eq(spaceMembers.userId, userId),
        inArray(
          spaceMembers.spaceId,
          orgSpaces.map((s) => s.id),
        ),
      ),
    )
    .returning({
      spaceId: spaceMembers.spaceId,
      presetRole: spaceMembers.presetRole,
      customRoleId: spaceMembers.customRoleId,
    });
}

/**
 * Withdraw, in the access loss's transaction, every share in `scope` (`spaceId`: the target) whose
 * owner no longer reaches the target, disabling other actors' schedules of it naming the row. Rows
 * locked in id order, so two access losses wait instead of deadlocking; no pin check (a pin fails
 * loudly at resolution). `alsoLockSchedules`: schedules the caller writes next, locked with them.
 */
export async function unshareConnectionsOfOwnersWithoutAccess(
  tx: Tx,
  scope: { orgId: string; userId?: string; spaceId?: string; stopSharingAllTeamSpaces?: boolean },
  alsoLockSchedules?: SQL,
): Promise<ConnectionsUnshared> {
  const c = integrationConnections;
  const s = integrationConnectionShares;
  const lost = await sharesLostIn(tx, scope);
  const stopAllTeamSpaces = scope.stopSharingAllTeamSpaces
    ? and(
        eq(c.orgId, scope.orgId),
        scope.userId ? eq(c.userId, scope.userId) : undefined,
        eq(c.allTeamSpaces, true),
      )
    : undefined;
  const locked =
    lost.length === 0 && !stopAllTeamSpaces
      ? []
      : await tx
          .select({
            id: c.id,
            userId: c.userId,
            endUserId: c.endUserId,
            allTeamSpaces: c.allTeamSpaces,
          })
          .from(c)
          .where(
            or(
              inArray(c.id, [...new Set(lost.map((share) => share.connectionId))]),
              stopAllTeamSpaces,
            ),
          )
          .orderBy(asc(c.id))
          .for("update");
  // No client states the access here: the team spaces the axis reached stay as shares, the lost
  // ones are then withdrawn below like any other.
  await materializeTeamAxis(
    tx,
    locked.filter((row) => row.allTeamSpaces).map((row) => ({ id: row.id, orgId: scope.orgId })),
  );
  const withdrawn: ConnectionShare[] = [];
  for (const row of locked) {
    const targets = lost
      .filter((share) => share.connectionId === row.id)
      .map((share) => share.spaceId);
    // The DELETE is the re-read under the lock: a concurrent unshare may have withdrawn some already.
    const gone = await tx
      .delete(s)
      .where(and(eq(s.connectionId, row.id), inArray(s.spaceId, targets)))
      .returning({ spaceId: s.spaceId });
    if (gone.length === 0 && !(scope.stopSharingAllTeamSpaces && row.allTeamSpaces)) continue;
    await tx.update(c).set({ updatedAt: new Date(), allTeamSpaces: false }).where(eq(c.id, row.id));
    for (const { spaceId } of gone) withdrawn.push({ connectionId: row.id, spaceId });
  }
  const ownerOf = new Map(locked.map((row) => [row.id, actorFromIds(row.userId, row.endUserId)!]));
  const disabledScheduleIds = await disableForeignSchedules(
    tx,
    withdrawn.map((share) => ({
      id: share.connectionId,
      owner: ownerOf.get(share.connectionId)!,
      inSpaceId: share.spaceId,
    })),
    "connection_unshared",
    alsoLockSchedules,
  );
  return { shares: withdrawn, disabledScheduleIds };
}

/**
 * The shares in `scope` (`spaceId`: the target) whose owner no longer reaches the target — what
 * {@link unshareConnectionsOfOwnersWithoutAccess} withdraws. `departedUserId` is judged without
 * access everywhere, as the org exit sees it once the membership row is deleted: how a preview of
 * that exit reads the same set before anything is written.
 */
export function sharesLostIn(
  executor: DbOrTx,
  scope: { orgId: string; userId?: string; spaceId?: string },
  departedUserId?: string,
): Promise<ConnectionShare[]> {
  const c = integrationConnections;
  return sharesOfOwnersWithoutAccess(
    executor,
    and(
      sharedInto(spaces.id),
      scope.spaceId === undefined ? undefined : eq(spaces.id, scope.spaceId),
    )!,
    and(
      eq(c.orgId, scope.orgId),
      scope.userId === undefined ? undefined : eq(c.userId, scope.userId),
      scope.spaceId === undefined ? undefined : sharedInto(scope.spaceId),
    ),
    departedUserId,
  );
}

/** One share of a connection into a space. */
export interface ConnectionShare {
  connectionId: string;
  spaceId: string;
}

/** The shares an access loss withdrew, and the other actors' schedules that disabled. */
export interface ConnectionsUnshared {
  shares: ConnectionShare[];
  disabledScheduleIds: string[];
}

/** {@link unshareConnectionsOfOwnersWithoutAccess} when nothing loses access, fresh each call. */
export function nothingUnshared(): ConnectionsUnshared {
  return { shares: [], disabledScheduleIds: [] };
}

export function invalidShareTarget(detail: string): ApiError {
  return new ApiError({
    status: 400,
    code: "invalid_share_target",
    title: "Invalid Share Target",
    detail,
    param: "spaceId",
  });
}

/**
 * The gate of a share into `spaceId`, in the sharing transaction: 409 for an end user's row or an
 * owner not reaching it ({@link unshareConnectionsOfOwnersWithoutAccess}'s twin), 400 for a space
 * outside the row's org. Locks the owner's membership, then the space.
 */
export async function assertConnectionShareable(
  tx: Tx,
  connectionId: string,
  spaceId: string,
): Promise<void> {
  const [conn] = await tx
    .select({ userId: integrationConnections.userId, orgId: integrationConnections.orgId })
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connectionId))
    .limit(1);
  if (!conn) return;
  if (!conn.userId) {
    throw conflict(
      "end_user_connection_not_shareable",
      "An end user's connection cannot be shared with the space.",
    );
  }
  await lockOrgMember(tx, conn.orgId, conn.userId);
  const target = eq(spaces.id, spaceId);
  const [locked] = await tx
    .select({ id: spaces.id, ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(and(target, eq(spaces.orgId, conn.orgId)))
    .for("share");
  if (!locked) throw invalidShareTarget(`'${spaceId}' is not a space of this organization`);
  if (locked.ownerUserId !== null)
    throw invalidShareTarget("Connections can only be shared with team spaces");
  const [lost] = await sharesOfOwnersWithoutAccess(
    tx,
    target,
    eq(integrationConnections.id, connectionId),
  );
  if (lost) {
    throw conflict(
      "connection_owner_without_access",
      `The connection's owner has no access to space '${spaceId}', so it cannot be shared there.`,
      { space_id: spaceId },
    );
  }
}

/**
 * Share-lock, in id order, every space of `orgId` `userId` shares a connection into — the org
 * role change's side of {@link lockSpaceRow}; the caller's member lock keeps that set fixed. The
 * reach rule without the minting client's narrowing (`sharedInto`): a superset, which is enough.
 */
export async function lockSpacesOfSharedConnections(
  tx: Tx,
  orgId: string,
  userId: string,
): Promise<void> {
  const c = integrationConnections;
  const s = integrationConnectionShares;
  const reached = reachesSpaceSql(spaces.id, {
    org: c.orgId,
    personal: sql`FALSE`,
    team: c.allTeamSpaces,
    chosen: (space) =>
      sql`EXISTS (SELECT 1 FROM ${s} WHERE ${s.connectionId} = ${c.id} AND ${s.spaceId} = ${space})`,
  });
  await tx
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      and(
        eq(spaces.orgId, orgId),
        sql`EXISTS (SELECT 1 FROM ${c} WHERE ${c.userId} = ${userId} AND ${reached})`,
      ),
    )
    .orderBy(asc(spaces.id))
    .for("share");
}

/**
 * Share-lock a space row (conflicts with the UPDATE closing it). A share, a member removal, an org
 * role change and a close each lock the owner's `org_members` row and/or this row, so whichever
 * commits second sees the others: no connection stays shared by an owner without access.
 */
async function lockSpaceRow(tx: Tx, spaceId: string): Promise<void> {
  await tx.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, spaceId)).for("share");
}

/**
 * (user-owned row matching `filter`, same-org target joined `on`) pairs whose owner lost the
 * target; `departedUserId`, when set, counts as having lost every target.
 */
async function sharesOfOwnersWithoutAccess(
  executor: DbOrTx,
  on: SQL,
  filter: SQL | undefined,
  departedUserId?: string,
): Promise<ConnectionShare[]> {
  const rows = await executor
    .select({
      id: integrationConnections.id,
      userId: integrationConnections.userId,
      orgRole: organizationMembers.role,
      space: {
        id: spaces.id,
        visibility: spaces.visibility,
        defaultRole: spaces.defaultRole,
        ownerUserId: spaces.ownerUserId,
      },
      ...MEMBERSHIP_COLUMNS,
      ...PERSONAL_SPACE_DEFAULT_COLUMNS,
    })
    .from(integrationConnections)
    .innerJoin(spaces, and(on, eq(spaces.orgId, integrationConnections.orgId)))
    .innerJoin(organizations, eq(organizations.id, spaces.orgId))
    .leftJoin(psr, personalSpaceDefaultOn)
    .leftJoin(
      organizationMembers,
      and(
        eq(organizationMembers.orgId, spaces.orgId),
        eq(organizationMembers.userId, integrationConnections.userId),
      ),
    )
    .leftJoin(
      spaceMembers,
      and(
        eq(spaceMembers.spaceId, spaces.id),
        eq(spaceMembers.userId, integrationConnections.userId),
      ),
    )
    .leftJoin(spaceRoles, customRoleOn)
    .where(and(isNotNull(integrationConnections.userId), filter));

  return rows
    .filter(
      (row) =>
        row.orgRole === null ||
        row.userId === departedUserId ||
        // The owner may be judged in their own personal space: its default, same statement.
        resolveSpaceRole(row.orgRole, row.space, memberFromJoin(row), row.userId, row) === null,
    )
    .map((row) => ({ connectionId: row.id, spaceId: row.space.id }));
}

/**
 * The FK alone would accept another org's bundle, so the org is checked here —
 * a bundle from a neighbouring organization reads as "not found", never as a
 * grantable role.
 *
 * Both branches end on the same question, `assertCanGrantSpaceRole`: a caller
 * may only hand out permissions they hold in this space. That bound is what
 * keeps a bundle from being a privilege ladder, and it applies to a preset and
 * a custom role identically.
 */
async function assignmentColumns(
  orgId: string,
  assignment: SpaceRoleAssignment,
  actorPermissions: ReadonlySet<string> | undefined,
  tx: DbOrTx,
): Promise<SpaceRoleColumns> {
  if ("preset_role" in assignment) {
    assertCanGrantSpaceRole(actorPermissions, { kind: "preset", preset: assignment.preset_role });
    return { presetRole: assignment.preset_role, customRoleId: null };
  }
  // Share-locked: a concurrent `deleteSpaceRole` answers 409 or this 404, never an FK violation.
  const role = await lockOrgSpaceRole(tx, orgId, assignment.custom_role_id);
  assertCanGrantSpaceRole(actorPermissions, { kind: "custom", role });
  return { presetRole: null, customRoleId: role.id };
}
