// SPDX-License-Identifier: Apache-2.0

/** What both governance levels share, pins and defaults alike: coverage, writer locks, resets. */

import { and, asc, eq, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { orgIntegrationDefaults, orgIntegrationPins, spaces } from "@appstrate/db/schema";
import type { DbOrTx, Tx } from "../lib/db-helpers.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";
import type { PurgedMemberPin } from "./integration-pins-service.ts";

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
 * Serialize a (space, integration)'s governance writers (pins, defaults, an armed schedule's
 * re-check) to the end of the transaction, so under READ COMMITTED the second reads the first's
 * commit. Taken FIRST, before any read.
 */
export async function lockIntegrationGovernance(
  tx: Tx,
  spaceId: string,
  integrationId: string,
): Promise<void> {
  await lockIntegrationGovernances(tx, [{ spaceId, integrationId }]);
}

/** {@link lockIntegrationGovernance} per distinct pair, in one statement, in code-unit order. */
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

/** The organization's key: shared by its writers, exclusive while a team space appears. */
export function lockOrgGovernanceKey(tx: Tx, orgId: string, mode: "shared" | "exclusive") {
  const key = `org-governance:${orgId}`;
  return tx.execute(
    mode === "shared"
      ? sql`SELECT pg_advisory_xact_lock_shared(hashtext(${key})::bigint)`
      : sql`SELECT pg_advisory_xact_lock(hashtext(${key})::bigint)`,
  );
}

/** An org-level write's first lock: the org key shared, then each team space's lock. */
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

/** A space turning team: the org key exclusive, then its lock per org-governed integration. */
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

/** A row written or removed: the row it replaced, the member pins and schedules cleared. */
export type GovernanceChange<P> = {
  previous: P | null;
  memberPinsCleared: PurgedMemberPin[];
  disabledScheduleIds: string[];
};

/** What a reset did in one space where it removed something: the space door's removal there. */
type SpaceReset<P> = GovernanceChange<P> & { spaceId: string; previous: P };

/** `remove` each space's own row in one transaction behind their locks; none held: omitted. */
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
