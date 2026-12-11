// SPDX-License-Identifier: Apache-2.0

/**
 * What the two levels of connection governance share, the admin pins and the defaults alike: the
 * team spaces an organization row covers, the locks their writers take, and the return of spaces
 * to the organization's level.
 */

import { and, asc, eq, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgIntegrationDefaults, orgIntegrationPins, spaces } from "@appstrate/db/schema";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";
import type { PurgedMemberPin } from "./integration-pins-service.ts";

/** The covered space, aliased so an outer query may pass a column of `spaces`. */
const covered = alias(spaces, "covered");

/** `space` (a value, or a column of an outer query) is a team space of the organization `orgId`. */
export function teamSpaceOf(orgId: SQLWrapper, space: string | SQLWrapper): SQL {
  return sql`EXISTS (SELECT 1 FROM ${spaces} AS "covered" WHERE ${covered.id} = ${space}
    AND ${covered.orgId} = ${orgId} AND ${covered.ownerUserId} IS NULL)`;
}

/** The team spaces of `orgId` by id, those matching `where` (a condition on `spaces.id`) when given. */
export async function teamSpaceIds(
  executor: DbOrTx,
  orgId: string,
  where?: SQL,
): Promise<string[]> {
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), isNull(spaces.ownerUserId), where))
    .orderBy(asc(spaces.id));
  return rows.map((row) => row.id);
}

/**
 * Serialize the writers of a (space, integration)'s governance — the admin and member pin upsert
 * and delete, the default upsert and delete, and an armed schedule write's re-check
 * (`assertScheduleGovernanceUnchanged`) — for the rest of the transaction. Each writer checks the
 * OTHER side, or purges the member pins it masks, and then writes its own, and under READ
 * COMMITTED two concurrent writers can both pass the check before either commits; with the lock the
 * second one reads the first's committed rows: refused, or purging the member pin written in
 * between. Taken FIRST, before any read.
 */
export async function lockIntegrationGovernance(
  tx: Tx,
  spaceId: string,
  integrationId: string,
): Promise<void> {
  await lockIntegrationGovernances(tx, [{ spaceId, integrationId }]);
}

/**
 * {@link lockIntegrationGovernance} for every pair of `pairs`, deduplicated, in one statement and
 * in (space, integration) code-unit order, the order every multi-pair writer takes them in.
 */
export async function lockIntegrationGovernances(
  tx: Tx,
  pairs: readonly { spaceId: string; integrationId: string }[],
): Promise<void> {
  const unique = new Map(pairs.map((pair) => [`${pair.spaceId}\0${pair.integrationId}`, pair]));
  const keys = [...unique.values()]
    .sort(
      (a, b) =>
        codeUnitOrder(a.spaceId, b.spaceId) || codeUnitOrder(a.integrationId, b.integrationId),
    )
    .map((pair) => `integration-governance:${pair.spaceId}:${pair.integrationId}`);
  if (keys.length === 0) return;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(k.key)::bigint)
    FROM (SELECT key FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb)
      WITH ORDINALITY AS t(key, n) ORDER BY n) AS k`);
}

/**
 * The organization's governance key: shared by its writers, exclusive while a team space appears
 * (created, or a personal one converted), so an organization write reads it as there or not.
 */
export function lockOrgGovernanceKey(tx: Tx, orgId: string, mode: "shared" | "exclusive") {
  const key = `org-governance:${orgId}`;
  return tx.execute(
    mode === "shared"
      ? sql`SELECT pg_advisory_xact_lock_shared(hashtext(${key})::bigint)`
      : sql`SELECT pg_advisory_xact_lock(hashtext(${key})::bigint)`,
  );
}

/**
 * The lock an organization-level governance write takes, first: the organization's key, shared,
 * then {@link lockIntegrationGovernances} of every team space of `orgId` for `integrationId`.
 */
export async function lockOrgGovernance(
  tx: Tx,
  orgId: string,
  integrationId: string,
): Promise<void> {
  await lockOrgGovernanceKey(tx, orgId, "shared");
  const teams = await teamSpaceIds(tx, orgId);
  await lockIntegrationGovernances(
    tx,
    teams.map((spaceId) => ({ spaceId, integrationId })),
  );
}

/**
 * A personal space turning team, first: the organization's key, exclusive, then the governance of
 * `spaceId` for every integration the organization governs.
 */
export async function lockGovernanceEnteringTeam(
  tx: Tx,
  orgId: string,
  spaceId: string,
): Promise<void> {
  await lockOrgGovernanceKey(tx, orgId, "exclusive");
  const rows = await tx
    .select({ integrationId: orgIntegrationPins.integrationId })
    .from(orgIntegrationPins)
    .where(eq(orgIntegrationPins.orgId, orgId))
    .union(
      tx
        .select({ integrationId: orgIntegrationDefaults.integrationId })
        .from(orgIntegrationDefaults)
        .where(eq(orgIntegrationDefaults.orgId, orgId)),
    );
  await lockIntegrationGovernances(
    tx,
    rows.map(({ integrationId }) => ({ spaceId, integrationId })),
  );
}

/**
 * A governance row written or removed: the one it replaced (`previous`, `null`: none), and the
 * member pins and schedules the change cleared.
 */
export type GovernanceChange<P> = {
  previous: P | null;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
};

/** What a reset did in one space where it removed something: the space door's removal there. */
type SpaceReset<P> = GovernanceChange<P> & { spaceId: string; previous: P };

/**
 * `remove` each of `spaceIds`'s own row, as its delete door does, in one transaction behind the
 * governance of every named space; a space holding none is absent from the answer.
 */
export async function resetSpaces<P>(
  spaceIds: readonly string[],
  integrationId: string,
  remove: (tx: Tx, spaceId: string) => Promise<GovernanceChange<P>>,
): Promise<SpaceReset<P>[]> {
  return db.transaction(async (tx) => {
    await lockIntegrationGovernances(
      tx,
      spaceIds.map((spaceId) => ({ spaceId, integrationId })),
    );
    const written: SpaceReset<P>[] = [];
    for (const spaceId of [...spaceIds].sort(codeUnitOrder)) {
      const { previous, ...removed } = await remove(tx, spaceId);
      if (previous !== null) written.push({ spaceId, previous, ...removed });
    }
    return written;
  });
}
