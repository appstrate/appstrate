// SPDX-License-Identifier: Apache-2.0

/**
 * Where an `integration_connections` row may be used. An org-scoped row (`space_id` NULL: a
 * member's session row) serves every space of its org; a space-scoped row, whoever owns it
 * (delegated, space-confined, end-user: docs/architecture/SPACES.md, "Connections"), serves its
 * space only. Each is bounded by the reach of the client that minted it (`client_ref`,
 * `services/oauth-client-reach.ts`): a row never serves a space its client does not reach. Within
 * that reach, an actor uses their own rows and the rows shared into the space;
 * `block_user_connections` (the space's or the organization's, `userConnectionsBlocked`, which
 * nothing lifts at binding) restricts their own rows to the shared ones and those made in the space
 * (`coalesce(space_id, origin_space_id)`: they passed its creation gate, or predate the block).
 *
 * Every predicate is over the unaliased `integration_connections` table.
 */

import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { ConnectionAction } from "@appstrate/shared-types";
import type { OrgRole } from "@appstrate/core/permissions";
import { displayAccountId } from "@appstrate/core/integration";
import { alias } from "drizzle-orm/pg-core";
import {
  integrationConnectionShares as shares,
  integrationConnections as c,
  integrationOauthClients,
  packages,
  spaces,
} from "@appstrate/db/schema";
import { db } from "@appstrate/db/client";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { inIds } from "../lib/sql-lists.ts";
import { actorFilter, actorOwns, type Actor } from "../lib/actor.ts";
import {
  boundSpacesOf,
  reconnectScopeAllows,
  writesDelegated,
  type ConnectionPrincipal,
} from "../lib/connection-principal.ts";
import { hasFullAccess, type Permission } from "../lib/permissions.ts";
import { clientReachesSpaceSql } from "./oauth-client-reach.ts";
import { reachesSpaceSql } from "./space-reach.ts";
import { userConnectionsBlocked, type BlockLifts } from "./package-settings.ts";
import { activeHereSql } from "./package-activation.ts";

/** The minting client, aliased: inside `sql` an alias renders as its name only, so `FROM` names both. */
const mint = alias(integrationOauthClients, "mint");

/** The row's minting client satisfies `holds`; a ref naming no client of the org bounds nothing. */
function mintingClientHolds(holds: SQL | SQLWrapper): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM ${integrationOauthClients} AS "mint" WHERE ${mint.id}::text = ${c.clientRef}
    AND ${mint.orgId} = ${c.orgId} AND NOT ${holds})`;
}

/** The row's minting client reaches `spaceId`. */
function mintingClientReaches(spaceId: string | SQLWrapper): SQL {
  return mintingClientHolds(clientReachesSpaceSql(spaceId, mint));
}

/**
 * The row is shared into every team space of its organization, future ones included: the team
 * axis on, and its minting client's too ({@link sharedInto} for any team space).
 */
export function sharedIntoEveryTeamSpace(): SQL {
  return and(eq(c.allTeamSpaces, true), mintingClientHolds(mint.allTeamSpaces))!;
}

function orgOf(spaceId: string | SQLWrapper): SQL {
  return sql`(SELECT ${spaces.orgId} FROM ${spaces} WHERE ${spaces.id} = ${spaceId})`;
}

/** The rows that may serve space `spaceId`, whoever owns them. */
function connectionInSpace(spaceId: string | SQLWrapper): SQL {
  return and(
    eq(c.orgId, orgOf(spaceId)),
    or(eq(c.spaceId, spaceId), isNull(c.spaceId)),
    mintingClientReaches(spaceId),
  )!;
}

/**
 * The row is shared into `spaceId` (a value, or a column of an outer query): it holds a share row
 * for the space, or `all_team_spaces` is on and the space is a team space its minting client reaches.
 */
export function sharedInto(spaceId: string | SQLWrapper): SQL {
  return reachesSpaceSql(spaceId, {
    org: c.orgId,
    team: sql`(${c.allTeamSpaces} AND ${mintingClientReaches(spaceId)})`,
    chosen: (space) =>
      sql`EXISTS (SELECT 1 FROM ${shares} WHERE ${shares.connectionId} = ${c.id} AND ${shares.spaceId} = ${space})`,
  });
}

/** The team spaces `all_team_spaces` covers for connection `row`, in id order: `sharedInto` as a list. */
export async function allTeamSpaceIds(
  tx: DbOrTx,
  row: { id: string; orgId: string },
): Promise<string[]> {
  const found = await tx
    .select({ id: spaces.id })
    .from(spaces)
    .innerJoin(c, eq(c.id, row.id))
    .where(
      and(eq(spaces.orgId, row.orgId), isNull(spaces.ownerUserId), mintingClientReaches(spaces.id)),
    )
    .orderBy(asc(spaces.id));
  return found.map((space) => space.id);
}

/**
 * The system turns `all_team_spaces` off for rows (their owner lost the right to hold it): every
 * team space each reached stays as an explicit share, since no client states the access then.
 * The caller holds the rows `FOR UPDATE` and clears the flag.
 */
export async function materializeTeamAxis(
  tx: DbOrTx,
  rows: readonly { id: string; orgId: string }[],
): Promise<void> {
  if (rows.length === 0) return;
  await tx.execute(sql`INSERT INTO ${shares} (connection_id, org_id, space_id)
    SELECT ${c.id}, ${c.orgId}, ${spaces.id} FROM ${c}
    JOIN ${spaces} ON ${spaces.orgId} = ${c.orgId} AND ${spaces.ownerUserId} IS NULL
      AND ${mintingClientReaches(spaces.id)}
    WHERE ${inIds(
      c.id,
      rows.map((row) => row.id),
    )}
    ON CONFLICT DO NOTHING`);
}

/**
 * Of `spaceIds`, those where `predicate` holds for the row in scope, as a `text[]`. Every predicate
 * is nested in the array expression, so drizzle qualifies its columns in a select field too.
 */
function spacesWhere(
  spaceIds: readonly string[],
  predicate: (spaceId: string) => SQL,
): SQL<string[]> {
  if (spaceIds.length === 0) return sql<string[]>`ARRAY[]::text[]`;
  const cases = sql.join(
    spaceIds.map((spaceId) => sql`CASE WHEN ${predicate(spaceId)} THEN ${spaceId}::text END`),
    sql`, `,
  );
  return sql<string[]>`array_remove(ARRAY[${cases}], NULL)`;
}

/** An own row may be bound in `spaceId`: unblocked there, or made there. */
function ownRowBindableIn(spaceId: string | SQLWrapper): SQL {
  return or(
    not(userConnectionsBlocked(spaceId, c.integrationId)),
    sql`coalesce(${c.spaceId}, ${c.originSpaceId}) = ${spaceId}`,
  )!;
}

/** An own row the actor may bind in `spaceId`: unblocked there, or made there. */
function ownUsableIn(spaceId: string | SQLWrapper, actor: Actor): SQL {
  return and(actorFilter(actor, c), ownRowBindableIn(spaceId))!;
}

/** The actor's own rows reaching `spaceId`, blocked or not: what the owner manages. */
export function ownRowInSpace(spaceId: string | SQLWrapper, actor: Actor): SQL {
  return and(connectionInSpace(spaceId), actorFilter(actor, c))!;
}

/** Rows scoped to or shared into `spaceId`, reaching it or not: what its governor may withdraw. */
export function scopedOrSharedIn(spaceId: string): SQL {
  return and(eq(c.orgId, orgOf(spaceId)), or(eq(c.spaceId, spaceId), sharedInto(spaceId)))!;
}

export function sharedInSpace(spaceId: string): SQL {
  return and(connectionInSpace(spaceId), sharedInto(spaceId))!;
}

export function usableInSpace(spaceId: string | SQLWrapper, actor: Actor): SQL {
  return and(connectionInSpace(spaceId), or(sharedInto(spaceId), ownUsableIn(spaceId, actor)))!;
}

/** {@link usableInSpace} for the row's own owner, in `spaceId` (a value, or a column of an outer query). */
export function usableByItsOwnerIn(spaceId: string | SQLWrapper): SQL {
  return and(connectionInSpace(spaceId), or(sharedInto(spaceId), ownRowBindableIn(spaceId)))!;
}

/** {@link usableInSpace} for any of `userIds` (non-empty): a row one of them reaches there. */
export function usableByAnyUserInSpace(spaceId: string, userIds: readonly string[]): SQL {
  return and(
    connectionInSpace(spaceId),
    or(sharedInto(spaceId), and(inArray(c.userId, [...userIds]), ownRowBindableIn(spaceId))),
  )!;
}

/**
 * The rows of {@link usableInSpace} the actor owns: what a run of theirs could bind there, minus
 * the colleagues' shared rows. An own row a block keeps out is back in once shared into the space.
 */
export function ownUsableInSpace(spaceId: string | SQLWrapper, actor: Actor): SQL {
  return and(usableInSpace(spaceId, actor), actorFilter(actor, c))!;
}

/** The order candidates of equal standing keep, wherever the usable rows are listed. */
export const OLDEST_FIRST = [asc(c.createdAt), asc(c.id)] as const;

/**
 * In the SQL, so a bound credential only ever SELECTs rows inside its org and, when it names spaces,
 * rows serving one of them: scoped there, or org-level for an integration that space runs.
 */
export function meConnectionAuthorityFilter(principal: ConnectionPrincipal): SQL | undefined {
  const { binding } = principal;
  if (!binding) return undefined;
  return and(
    eq(c.orgId, binding.orgId),
    withinSpaces(binding.spaceIds, (spaceId) =>
      and(connectionInSpace(spaceId), or(isNotNull(c.spaceId), integrationRunsIn(spaceId)))!,
    ),
  );
}

/** The row's integration runs in `spaceId` ({@link activeHereSql}). */
function integrationRunsIn(spaceId: string): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(packages)
      .where(and(eq(packages.id, c.integrationId), activeHereSql(spaceId))),
  );
}

/**
 * `predicate` holds for one of `spaceIds`; `undefined` (no bound) when `spaceIds` is `null`, and
 * FALSE for an empty list, which names no space at all.
 */
export function withinSpaces(
  spaceIds: readonly string[] | null,
  predicate: (spaceId: string) => SQL,
): SQL | undefined {
  if (spaceIds === null) return undefined;
  if (spaceIds.length === 0) return sql`FALSE`;
  return or(...spaceIds.map(predicate));
}

/** A space of an org the caller sees, with the caller's permissions there. */
export interface SpaceSeen {
  id: string;
  name: string;
  permissions: ReadonlySet<string>;
}

/** Who acts on connections, from where, and what they hold: every connection surface's one caller. */
export interface ConnectionCaller {
  principal: ConnectionPrincipal;
  /** The request space; `null` on the account surface, which acts from none. */
  spaceId: string | null;
  /** Holds `integrations:connect` where the credential acts. */
  canConnect: boolean;
  /** The credential permits org-wide consent; role and ownership are checked per row. */
  canShareAllTeamSpaces?: (orgId: string) => boolean;
  /** Holds `integrations:configure` in `spaceId`. */
  governs: boolean;
  /**
   * Whether `permissions` (the request's by default; on the account surface, those the caller
   * holds in the target space) lift the organization's block (`configuresOrgIntegrations`).
   */
  liftsOrgBlock: (permissions?: ReadonlySet<string>) => boolean;
  /** The credential may name this space at all (its pin, its allowlist): a share's target must be one. */
  admitsSpace: (spaceId: string) => boolean;
  /** The caller's permissions in one space of `orgId` (empty outside it). */
  permissionsIn: (spaceId: string, orgId: string) => Promise<ReadonlySet<Permission>>;
  /** Every space of `orgId` the caller sees under its role `orgRole` there, in one read. */
  spacesSeen: (orgId: string, orgRole: OrgRole | undefined) => Promise<SpaceSeen[]>;
}

/**
 * Where the owner may share: `integrations:connect` there. `configures`: the spaces where it also
 * holds `integrations:configure`; `configuresOrg`: it lifts the organization's block (`configuresOrgIntegrations`: the
 * permission, on a credential acting org-wide).
 */
interface ShareTargets {
  spaceIds: string[];
  configures: ReadonlySet<string>;
  configuresOrg: boolean;
}

/**
 * A connection replacing the row may be made in `spaceId` (a column): the row is not scoped to
 * another space, and a new personal connection of its integration is blocked there at no level the
 * owner does not lift. The row's own client bounds nothing: the replacement has its own.
 */
export function replaceableIn(
  spaceId: SQLWrapper,
  t: Pick<ShareTargets, "configures" | "configuresOrg">,
): SQL {
  const blockedAt = (lifts: BlockLifts) => userConnectionsBlocked(spaceId, c.integrationId, lifts);
  return and(
    eq(c.orgId, orgOf(spaceId)),
    or(isNull(c.spaceId), eq(c.spaceId, spaceId)),
    or(inArray(spaceId, [...t.configures]), not(blockedAt({ space: false, organization: true }))),
    not(blockedAt({ space: true, organization: t.configuresOrg })),
  )!;
}

/**
 * Of `t.spaceIds`, those the row may be shared into: it reaches the space, and personal connections
 * of its integration are not blocked there at a level the owner does not lift.
 */
export function shareableIn(t: ShareTargets): SQL<string[]> {
  return spacesWhere(t.spaceIds, (spaceId) =>
    and(
      connectionInSpace(spaceId),
      sql`EXISTS (SELECT 1 FROM ${spaces} WHERE ${spaces.id} = ${spaceId} AND ${spaces.ownerUserId} IS NULL)`,
      not(
        userConnectionsBlocked(spaceId, c.integrationId, {
          space: t.configures.has(spaceId),
          organization: t.configuresOrg,
        }),
      ),
    )!,
  );
}

/** A row the actions below judge. */
interface ActionRow {
  orgId: string;
  userId: string | null;
  endUserId: string | null;
  spaceId: string | null;
  accountId: string;
}

/** The owner writes its row; a credential bound to spaces, only a row scoped to one of them. */
function writesOwnRow(row: ActionRow, caller: ConnectionCaller): boolean {
  const bound = boundSpacesOf(caller.principal);
  return bound === null || (row.spaceId !== null && bound.includes(row.spaceId));
}

/** The caller holds every right to renew `row`, whether or not the account behind it is identified. */
export function mayRenew(row: ActionRow, caller: ConnectionCaller): boolean {
  return (
    caller.canConnect &&
    actorOwns(caller.principal.actor, row) &&
    writesOwnRow(row, caller) &&
    reconnectScopeAllows(writesDelegated(caller.principal), row.spaceId, caller.spaceId)
  );
}

/**
 * Why the owner may not renew `row` where it is listed: the account behind it is not identified,
 * which no right lifts, else the surface's own reason. `null` when it may (`allowed`).
 */
export function reconnectBlockedBy<Reason extends string>(
  row: Pick<ActionRow, "accountId">,
  allowed: boolean,
  otherwise: Reason,
): "unidentified_account" | Reason | null {
  if (allowed) return null;
  return displayAccountId(row.accountId) === null ? "unidentified_account" : otherwise;
}

/**
 * The write actions `caller` holds on `row`: what the lists offer and the edit services enforce. The
 * owner renames (a credential bound to spaces: rows scoped to one of them only, never a row serving
 * the whole org) and shares a member's row;
 * a governor of the request space renames a colleague's row scoped to it and withdraws one shared
 * into it. Sharing is the owner's consent: a governor never shares.
 *
 * `reconnect` is the owner's too, whatever the row's health: renewing in place is refused unless
 * the stored account is identified (`persistCredentialBundle`), so an identity-less row never holds
 * it. The account surface acts from no space: it also needs one to start the renewal in
 * (`listMeConnections`).
 */
export function connectionActions(
  row: ActionRow,
  caller: ConnectionCaller,
  sharedHere: boolean,
  orgRole?: OrgRole | null,
): ConnectionAction[] {
  if (!caller.canConnect) return [];
  const actions: ConnectionAction[] = [];
  if (actorOwns(caller.principal.actor, row)) {
    if (writesOwnRow(row, caller)) actions.push("rename");
    if (displayAccountId(row.accountId) !== null && mayRenew(row, caller)) {
      actions.push("reconnect");
    }
    if (row.userId !== null) {
      actions.push("share");
      if (
        row.spaceId === null &&
        caller.canShareAllTeamSpaces?.(row.orgId) &&
        caller.principal.binding === null &&
        orgRole &&
        hasFullAccess(orgRole)
      )
        actions.push("share_all_team_spaces");
    }
    return actions;
  }
  if (!caller.governs || caller.spaceId === null) return actions;
  if (row.spaceId === caller.spaceId) actions.push("rename");
  if (sharedHere) actions.push("unshare_here");
  return actions;
}
