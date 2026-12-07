// SPDX-License-Identifier: Apache-2.0

/**
 * The edits of a connection: renaming it, sharing it into a space and withdrawing it (one
 * `integration_connection_shares` row per (connection, space)). Each edit authorizes on the locked
 * row by the actions {@link connectionActions} projects, so what a list offers is what an edit
 * accepts. Changing the access (the all-team-spaces flag and the shares, as one) first locks the org,
 * as every reach writer does.
 * Other lock order, as every connection write: the owner's membership and the target
 * space (`assertConnectionShareable`) or the label keys, the connection row, then schedules.
 */

import type { Context } from "hono";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  integrationConnectionShares as shares,
  integrationConnections as c,
  organizationMembers,
  spaces,
  type IntegrationConnectionRow as ConnectionRow,
} from "@appstrate/db/schema";
import type { OrgRole } from "@appstrate/core/permissions";
import type { AppEnv } from "../types/index.ts";
import { ApiError, conflict, forbidden, notFound } from "../lib/errors.ts";
import { isUniqueViolation, lockOrganizationRow, type Tx } from "../lib/db-helpers.ts";
import { actorFilter, actorFromIds } from "../lib/actor.ts";
import {
  allTeamSpaceIds,
  connectionActions,
  meConnectionAuthorityFilter,
  ownRowInSpace,
  scopedOrSharedIn,
  shareableIn,
  sharedInto,
  type ConnectionCaller,
} from "./connection-reach.ts";
import {
  assertConnectionShareable,
  invalidShareTarget,
  type ConnectionShare,
} from "./space-members.ts";
import {
  assertConnectionsUnpinned,
  lockLabelKeys,
  lockMintingClient,
} from "./integration-connections.ts";
import { disableForeignSchedules } from "./schedules-naming-connection.ts";
import { isUserConnectionCreationBlocked } from "./integration-connection-resolver.ts";
import { recordAudit, recordAuditFromContext } from "./audit.ts";

interface EditInput {
  connectionId: string;
  /** The integration the route names; `null` on the account surface, which names none. */
  integrationId: string | null;
  caller: ConnectionCaller;
}

interface ShareInput extends EditInput {
  spaceId: string;
}

/**
 * The row as the caller reaches it: from a space, the owner's row reaching it or any row a
 * governor there may edit; from the account surface, its own row inside the credential's binding.
 */
function visibleTo(input: EditInput): SQL {
  const { caller, connectionId, integrationId } = input;
  const here = caller.spaceId;
  const actor = caller.principal.actor;
  return and(
    eq(c.id, connectionId),
    integrationId === null ? undefined : eq(c.integrationId, integrationId),
    here === null
      ? and(actorFilter(actor, c), meConnectionAuthorityFilter(caller.principal))
      : or(
          ownRowInSpace(here, actor),
          and(sql`(${actorFilter(actor, c)}) IS NOT TRUE`, scopedOrSharedIn(here)),
        ),
  )!;
}

function connectionNotFound(connectionId: string): ApiError {
  return notFound(`Connection '${connectionId}' not found`);
}

/** The locked row the caller reaches: 404 when it reaches none. */
async function lockVisible(tx: Tx, input: EditInput): Promise<ConnectionRow> {
  const [row] = await tx.select().from(c).where(visibleTo(input)).for("update");
  if (!row) throw connectionNotFound(input.connectionId);
  return row;
}

/**
 * A share's target, shared into or withdrawn from, is a space the credential may name. Always a
 * 403 here: the caller only knows whether the credential admits the space, not which confinement
 * refused it, and a space-pinned key's 403 on this door is asserted (`me.test.ts`). The answer
 * depends on the credential alone, so it confirms nothing about the id.
 */
function assertAdmittedTarget(caller: ConnectionCaller, spaceId: string): void {
  if (!caller.admitsSpace(spaceId)) {
    throw forbidden(`Credential scope does not include space '${spaceId}'`);
  }
}

/**
 * Why the caller may not share into `spaceId` (`integrations:connect` there, and the space not
 * blocking personal connections of the integration unless the caller configures it), or `null`.
 * Read on `db`: the target's permissions and gate resolve outside the transaction.
 */
async function shareRefusal(
  caller: ConnectionCaller,
  orgId: string,
  integrationId: string,
  spaceId: string,
): Promise<ApiError | null> {
  const permissions = await caller.permissionsIn(spaceId, orgId);
  if (!permissions.has("integrations:connect")) {
    return forbidden(`Sharing into space '${spaceId}' requires integrations:connect there`);
  }
  if (
    !permissions.has("integrations:configure") &&
    (await isUserConnectionCreationBlocked(spaceId, integrationId))
  ) {
    return new ApiError({
      status: 403,
      code: "connection_blocked_by_admin",
      title: "Connection Blocked by Admin",
      detail: `Personal connections to '${integrationId}' are disabled in space '${spaceId}': only a principal with integrations:configure there may share one into it.`,
    });
  }
  return null;
}

function shareRow(connectionId: string, spaceId: string): SQL {
  return and(eq(shares.connectionId, connectionId), eq(shares.spaceId, spaceId))!;
}

async function touch(tx: Tx, connectionId: string): Promise<ConnectionRow> {
  const [row] = await tx
    .update(c)
    .set({ updatedAt: new Date() })
    .where(eq(c.id, connectionId))
    .returning();
  return row!;
}

/**
 * Rename a connection (`rename` action). The keys a row may hold are locked before the row, so
 * the row is read first for them.
 */
export async function renameConnection(
  input: EditInput & { label: string },
): Promise<ConnectionRow> {
  const [read] = await db
    .select({
      orgId: c.orgId,
      integrationId: c.integrationId,
      spaceId: c.spaceId,
      userId: c.userId,
      endUserId: c.endUserId,
    })
    .from(c)
    .where(visibleTo(input))
    .limit(1);
  if (!read) throw connectionNotFound(input.connectionId);
  return db
    .transaction(async (tx) => {
      // A row only widens (space → org): both keys it may hold.
      const key = {
        orgId: read.orgId,
        integrationId: read.integrationId,
        ownerId: (read.userId ?? read.endUserId)!,
      };
      await lockLabelKeys(tx, [
        { ...key, spaceId: read.spaceId },
        { ...key, spaceId: null },
      ]);
      const row = await lockVisible(tx, input);
      if (!connectionActions(row, input.caller, false).includes("rename")) {
        throw forbidden(
          "Only the connection owner or a principal with integrations:configure can rename this connection, the latter only one scoped to this space",
        );
      }
      const [connection] = await tx
        .update(c)
        .set({ label: input.label, updatedAt: new Date() })
        .where(eq(c.id, input.connectionId))
        .returning();
      return connection!;
    })
    .catch((err: unknown) => {
      if (!isUniqueViolation(err)) throw err;
      throw conflict(
        "connection_label_taken",
        `The owner already has a connection of this integration named '${input.label}'`,
      );
    });
}

/** Share the caller's own connection into `spaceId` (`share` action); `added: false` when it already was. */
export async function shareConnection(
  input: ShareInput,
): Promise<{ connection: ConnectionRow; added: boolean }> {
  const { connectionId, spaceId, caller } = input;
  // The target's permissions and gate resolve outside the transaction, on `db`.
  const [read] = await db
    .select({ orgId: c.orgId, integrationId: c.integrationId, clientRef: c.clientRef })
    .from(c)
    .where(visibleTo(input))
    .limit(1);
  if (!read) throw connectionNotFound(connectionId);
  assertAdmittedTarget(caller, spaceId);
  const refusal = await shareRefusal(caller, read.orgId, read.integrationId, spaceId);

  return db.transaction(async (tx) => {
    await assertConnectionShareable(tx, connectionId, spaceId);
    // The minting client bounds where the row serves, so it is never shared where the client does
    // not reach; locked before the row, the order a client delete takes.
    await lockMintingClient(tx, read.orgId, read.clientRef, [spaceId]);
    const row = await lockVisible(tx, input);
    if (!connectionActions(row, caller, false).includes("share")) {
      throw forbidden("Only the connection owner can share it");
    }
    const [existing] = await tx
      .select({ id: c.id })
      .from(c)
      .where(and(eq(c.id, connectionId), sharedInto(spaceId)));
    if (existing) return { connection: row, added: false };
    if (refusal) throw refusal;
    // The gate proved the space is of the row's org: the row serves it unless scoped elsewhere.
    if (row.spaceId !== null && row.spaceId !== spaceId) {
      throw invalidShareTarget(
        `This connection cannot serve space '${spaceId}': it is confined to its own space`,
      );
    }
    await tx.insert(shares).values({ connectionId, spaceId, orgId: row.orgId });
    return { connection: await touch(tx, connectionId), added: true };
  });
}

/**
 * Withdraw a connection from `spaceId` — the owner (`share` action) from any space, a governor
 * (`unshare_here`) from the request space — disabling other actors' schedules there naming it
 * (the caller removes their jobs); `removed: false` when it was not shared there.
 */
export async function unshareConnection(input: ShareInput): Promise<{
  connection: ConnectionRow;
  removed: boolean;
  disabledScheduleIds: string[];
}> {
  const { connectionId, spaceId, caller } = input;
  return db.transaction(async (tx) => {
    const row = await lockVisible(tx, input);
    // Computed: an explicit share, or `all_team_spaces` covering the space.
    const [existing] = await tx
      .select({ id: c.id })
      .from(c)
      .where(and(eq(c.id, connectionId), sharedInto(spaceId)));
    // The owner (`share`) withdraws from anywhere, a governor (`unshare_here`) from here only.
    const here = spaceId === caller.spaceId;
    // Judged as if shared here, so a withdrawal already done stays an idempotent no-op.
    const actions = connectionActions(row, caller, here);
    if (!actions.includes("share") && !(here && actions.includes("unshare_here"))) {
      throw forbidden(
        "Only the connection owner, or a governor of this space withdrawing it from here, can withdraw it",
      );
    }
    assertAdmittedTarget(caller, spaceId);
    if (!existing) return { connection: row, removed: false, disabledScheduleIds: [] };
    // The axis reaches the space: it is withdrawn by turning the axis off (`PUT …/access`).
    if (row.allTeamSpaces && (await allTeamSpaceIds(tx, row)).includes(spaceId)) {
      throw conflict(
        "space_covered_by_axis",
        `Space '${spaceId}' is reached by all_team_spaces: turn the axis off with PUT …/access to choose spaces one by one`,
      );
    }
    await assertConnectionsUnpinned(
      tx,
      [connectionId],
      `Connection cannot be unshared from space '${spaceId}'`,
      spaceId,
    );
    await tx.delete(shares).where(shareRow(connectionId, spaceId));
    const [connection] = await tx
      .update(c)
      .set({ updatedAt: new Date() })
      .where(eq(c.id, connectionId))
      .returning();
    const owner = actorFromIds(connection!.userId, connection!.endUserId)!;
    const disabledScheduleIds = await disableForeignSchedules(
      tx,
      [{ id: connectionId, owner, inSpaceId: spaceId }],
      "connection_unshared",
    );
    return { connection: connection!, removed: true, disabledScheduleIds };
  });
}

/** A connection's access: every team space its client reaches, and the team spaces chosen one by one. */
export interface ConnectionAccess {
  allTeamSpaces: boolean;
  /** Sorted, unique; kept whatever `allTeamSpaces` says. */
  spaceIds: string[];
}

/** The outcome of {@link setConnectionAccess}. */
export interface ConnectionAccessChange {
  orgId: string;
  before: ConnectionAccess;
  after: ConnectionAccess;
  /** False when the access was already as asked: nothing was written. */
  changed: boolean;
  /** Spaces the connection stopped serving, and those it began to serve. */
  leftSpaceIds: string[];
  enteredSpaceIds: string[];
  /** Other actors' schedules disabled in the spaces left (the caller removes their jobs). */
  disabledScheduleIds: string[];
}

function difference(a: readonly string[], b: readonly string[]): string[] {
  return a.filter((id) => !b.includes(id));
}

/**
 * Replace the whole access of a connection (the owner's `share` action): the all-team-spaces flag
 * and the team spaces shared one by one, in one transaction. The flag needs the connection owner
 * to administer the organization (`share_all_team_spaces`); each space added needs the item door's
 * gates; a space the change stops serving is refused (409 `connection_pinned`) while an admin pin
 * names the row there, and the schedules of other actors there are disabled. The shares are stored
 * as given, whatever the flag says; a share the credential cannot name stays.
 */
export async function setConnectionAccess(
  input: EditInput & { access: ConnectionAccess },
): Promise<ConnectionAccessChange> {
  const { caller, connectionId } = input;
  const requested = [...new Set(input.access.spaceIds)].sort();
  const [read] = await db
    .select({ orgId: c.orgId, integrationId: c.integrationId, clientRef: c.clientRef })
    .from(c)
    .where(visibleTo(input))
    .limit(1);
  if (!read) throw connectionNotFound(connectionId);
  // Resolved outside the transaction, on `db`: for each space the request would add.
  const current = await db
    .select({ spaceId: shares.spaceId })
    .from(shares)
    .where(eq(shares.connectionId, connectionId));
  const refusals = new Map<string, ApiError | null>();
  for (const spaceId of difference(
    requested,
    current.map((share) => share.spaceId),
  )) {
    assertAdmittedTarget(caller, spaceId);
    refusals.set(spaceId, await shareRefusal(caller, read.orgId, read.integrationId, spaceId));
  }

  return db.transaction(async (tx) => {
    await lockOrganizationRow(tx, read.orgId);
    // Role writers take the org lock first, so this read is stable without a member lock.
    const actor = caller.principal.actor;
    const [member] =
      actor.type === "user"
        ? await tx
            .select({ role: organizationMembers.role })
            .from(organizationMembers)
            .where(
              and(
                eq(organizationMembers.orgId, read.orgId),
                eq(organizationMembers.userId, actor.id),
              ),
            )
        : [];
    // Every space named is a team space of the connection's organization.
    if (requested.length > 0) {
      const found = await tx
        .select({ id: spaces.id })
        .from(spaces)
        .where(
          and(
            inArray(spaces.id, requested),
            eq(spaces.orgId, read.orgId),
            sql`${spaces.ownerUserId} IS NULL`,
          ),
        );
      const missing = requested.find((id) => !found.some((space) => space.id === id));
      if (missing !== undefined) {
        throw invalidShareTarget(`'${missing}' is not a team space of this organization`);
      }
    }
    // The gates of an added share, in the item door's lock order, before the row.
    const gated = new Set<string>();
    const gate = async (spaceId: string) => {
      if (gated.has(spaceId)) return;
      gated.add(spaceId);
      await assertConnectionShareable(tx, connectionId, spaceId);
      await lockMintingClient(tx, read.orgId, read.clientRef, [spaceId]);
    };
    for (const spaceId of refusals.keys()) await gate(spaceId);
    const row = await lockVisible(tx, input);
    const actions = connectionActions(row, caller, false, member?.role);
    if (!actions.includes("share")) {
      throw forbidden("Only the connection owner can set its access");
    }

    const sharedBefore = (
      await tx
        .select({ spaceId: shares.spaceId })
        .from(shares)
        .where(eq(shares.connectionId, connectionId))
    )
      .map((share) => share.spaceId)
      .sort();
    const covered = await allTeamSpaceIds(tx, row);
    const before: ConnectionAccess = { allTeamSpaces: row.allTeamSpaces, spaceIds: sharedBefore };
    const after: ConnectionAccess = {
      allTeamSpaces: input.access.allTeamSpaces,
      // A share the credential cannot name (`admitsSpace`) is outside what the body can say: it stays.
      spaceIds: [
        ...new Set([...sharedBefore.filter((id) => !caller.admitsSpace(id)), ...requested]),
      ].sort(),
    };
    const reached = (access: ConnectionAccess) =>
      [...new Set([...(access.allTeamSpaces ? covered : []), ...access.spaceIds])].sort();
    const unchanged =
      before.allTeamSpaces === after.allTeamSpaces &&
      before.spaceIds.join() === after.spaceIds.join();
    if (unchanged) {
      return {
        orgId: row.orgId,
        before,
        after,
        changed: false,
        leftSpaceIds: [],
        enteredSpaceIds: [],
        disabledScheduleIds: [],
      };
    }

    if (
      before.allTeamSpaces !== after.allTeamSpaces &&
      !actions.includes("share_all_team_spaces")
    ) {
      throw forbidden(
        "Sharing with current and future team spaces requires the connection owner to administer the organization with integrations:configure",
      );
    }
    const added = difference(after.spaceIds, before.spaceIds);
    const removed = difference(before.spaceIds, after.spaceIds);
    for (const spaceId of added) {
      // A concurrent withdrawal may have turned a kept share into an added one.
      if (!refusals.has(spaceId)) {
        assertAdmittedTarget(caller, spaceId);
        refusals.set(spaceId, await shareRefusal(caller, read.orgId, read.integrationId, spaceId));
        await gate(spaceId);
      }
      const refusal = refusals.get(spaceId);
      if (refusal) throw refusal;
      if (row.spaceId !== null && row.spaceId !== spaceId) {
        throw invalidShareTarget(
          `This connection cannot serve space '${spaceId}': it is confined to its own space`,
        );
      }
    }
    for (const spaceId of removed) assertAdmittedTarget(caller, spaceId);

    const reachedBefore = reached(before);
    const reachedAfter = reached(after);
    const leftSpaceIds = difference(reachedBefore, reachedAfter);
    const enteredSpaceIds = difference(reachedAfter, reachedBefore);
    for (const spaceId of leftSpaceIds) {
      await assertConnectionsUnpinned(
        tx,
        [connectionId],
        `Connection cannot be unshared from space '${spaceId}'`,
        spaceId,
      );
    }
    if (removed.length > 0) {
      await tx
        .delete(shares)
        .where(and(eq(shares.connectionId, connectionId), inArray(shares.spaceId, removed)));
    }
    if (added.length > 0) {
      await tx
        .insert(shares)
        .values(added.map((spaceId) => ({ connectionId, spaceId, orgId: row.orgId })));
    }
    const [connection] = await tx
      .update(c)
      .set({ allTeamSpaces: after.allTeamSpaces, updatedAt: new Date() })
      .where(eq(c.id, connectionId))
      .returning();
    const owner = actorFromIds(connection!.userId, connection!.endUserId)!;
    const disabledScheduleIds = await disableForeignSchedules(
      tx,
      leftSpaceIds.map((inSpaceId) => ({ id: connectionId, owner, inSpaceId })),
      "connection_unshared",
    );
    return {
      orgId: row.orgId,
      before,
      after,
      changed: true,
      leftSpaceIds,
      enteredSpaceIds,
      disabledScheduleIds,
    };
  });
}

/** A space by id and name, as the share targets name it. */
interface ShareTargetSpace {
  id: string;
  name: string;
}

/**
 * Per row the caller may share (`share` action), the spaces it may be shared into: those the
 * caller sees holding `integrations:connect` (within what its credential may name) that
 * the row reaches and that do not block its integration's personal connections, unless the caller
 * also configures them there. One listing and one query per org, never one per row or space.
 */
export async function shareableSpaces(
  caller: ConnectionCaller,
  rows: readonly Pick<
    ConnectionRow,
    "id" | "orgId" | "userId" | "endUserId" | "spaceId" | "accountId"
  >[],
  orgRoles: ReadonlyMap<string, OrgRole>,
): Promise<Map<string, ShareTargetSpace[]>> {
  const out = new Map<string, ShareTargetSpace[]>();
  const byOrg = new Map<string, string[]>();
  for (const row of rows) {
    if (!connectionActions(row, caller, false).includes("share")) continue;
    byOrg.set(row.orgId, [...(byOrg.get(row.orgId) ?? []), row.id]);
  }
  await Promise.all(
    [...byOrg].map(async ([orgId, ids]) => {
      const orgRole = orgRoles.get(orgId);
      if (!orgRole) return;
      const targets = (await caller.spacesSeen(orgId, orgRole)).filter(
        (space) => caller.admitsSpace(space.id) && space.permissions.has("integrations:connect"),
      );
      if (targets.length === 0) return;
      const names = new Map(targets.map((space) => [space.id, space.name]));
      const found = await db
        .select({
          id: c.id,
          spaceIds: shareableIn({
            spaceIds: targets.map((space) => space.id),
            configures: new Set(
              targets
                .filter((space) => space.permissions.has("integrations:configure"))
                .map((space) => space.id),
            ),
          }),
        })
        .from(c)
        .where(inArray(c.id, ids));
      for (const row of found) {
        out.set(
          row.id,
          row.spaceIds.map((id) => ({ id, name: names.get(id)! })),
        );
      }
    }),
  );
  return out;
}

/**
 * One `integration.connection.share_removed` per withdrawn share, recorded in its space; with no
 * request (`ctx` null, the background sweeper) the actor is `system`.
 */
export async function recordSharesRemoved(
  ctx: Context<AppEnv> | null,
  orgId: string,
  removed: readonly ConnectionShare[],
  reason: "access_lost" | "space_deleted",
): Promise<void> {
  for (const share of removed) {
    const event = {
      action: "integration.connection.share_removed",
      resourceType: "integration_connection",
      resourceId: share.connectionId,
      after: { spaceId: share.spaceId, reason },
    };
    if (ctx) {
      await recordAuditFromContext(ctx, {
        ...event,
        orgIdOverride: orgId,
        spaceIdOverride: share.spaceId,
      });
    } else {
      await recordAudit({ ...event, orgId, spaceId: share.spaceId, actorType: "system" });
    }
  }
}
