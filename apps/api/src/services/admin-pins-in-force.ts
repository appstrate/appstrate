// SPDX-License-Identifier: Apache-2.0

/**
 * The admin pin in force for (space, agent, integration), the one rule every reader of "the
 * space's admin pin" goes through: in a team space, the space's own admin pin, else the
 * organization's (`org_integration_pins`); in a personal space, only its own. The cascade reads
 * the result as it reads an admin pin (`source: admin_pin`), whatever its level.
 */

import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  notExists,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import { integrationPins, orgIntegrationPins, spaces } from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";

/** Where a governance row in force (an admin pin, a default) is stored: the space's own, or the organization's. */
export type GovernanceLevel = "space" | "organization";

export interface AdminPinInForce {
  packageId: string;
  integrationId: string;
  connectionIds: string[];
  allowAdditionalConnections: boolean;
  level: GovernanceLevel;
  createdAt: Date;
  updatedAt: Date;
}

/** The covered space, aliased so an outer query may pass a column of `spaces`. */
const covered = alias(spaces, "covered");

/** `space` (a value, or a column of an outer query) is a team space of the organization `orgId`. */
export function teamSpaceOf(orgId: SQLWrapper, space: string | SQLWrapper): SQL {
  return sql`EXISTS (SELECT 1 FROM ${spaces} AS "covered" WHERE ${covered.id} = ${space}
    AND ${covered.orgId} = ${orgId} AND ${covered.ownerUserId} IS NULL)`;
}

/** `space` (a value, or a column of an outer query) is a team space of the org pin's organization. */
export function orgPinCovers(space: string | SQLWrapper): SQL {
  return teamSpaceOf(orgIntegrationPins.orgId, space);
}

/** `space` holds no admin pin of its own for (`packageId`, `integrationId`), values or columns. */
export function noOwnAdminPin(
  space: string | SQLWrapper,
  packageId: string | SQLWrapper,
  integrationId: string | SQLWrapper,
): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(integrationPins)
      .where(
        and(
          sql`${integrationPins.spaceId} = ${space}`,
          sql`${integrationPins.packageId} = ${packageId}`,
          sql`${integrationPins.integrationId} = ${integrationId}`,
          isNull(integrationPins.userId),
        ),
      ),
  );
}

/** The org pin row is in force in `space`: it covers it and the space holds no admin pin of its own. */
export function orgPinInForceIn(space: string | SQLWrapper): SQL {
  return and(
    orgPinCovers(space),
    noOwnAdminPin(space, orgIntegrationPins.packageId, orgIntegrationPins.integrationId),
  )!;
}

/** The admin pins in force in `spaceId`, of `packageIds` / `integrationIds` when given, by agent. */
export async function adminPinsInForce(
  executor: DbOrTx,
  spaceId: string,
  filter: { packageIds?: readonly string[]; integrationIds?: readonly string[] } = {},
): Promise<AdminPinInForce[]> {
  if (filter.packageIds?.length === 0 || filter.integrationIds?.length === 0) return [];
  const columns = (table: typeof integrationPins | typeof orgIntegrationPins) => ({
    packageId: table.packageId,
    integrationId: table.integrationId,
    connectionIds: table.connectionIds,
    allowAdditionalConnections: table.allowAdditionalConnections,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
  });
  const matching = (table: typeof integrationPins | typeof orgIntegrationPins) =>
    and(
      filter.packageIds ? inArray(table.packageId, [...filter.packageIds]) : undefined,
      filter.integrationIds ? inArray(table.integrationId, [...filter.integrationIds]) : undefined,
    );
  const [own, inherited] = await Promise.all([
    executor
      .select(columns(integrationPins))
      .from(integrationPins)
      .where(
        and(
          eq(integrationPins.spaceId, spaceId),
          isNull(integrationPins.userId),
          matching(integrationPins),
        ),
      ),
    executor
      .select(columns(orgIntegrationPins))
      .from(orgIntegrationPins)
      .where(and(orgPinInForceIn(spaceId), matching(orgIntegrationPins))),
  ]);
  return [
    ...own.map((row) => ({ ...row, level: "space" as const })),
    ...inherited.map((row) => ({ ...row, level: "organization" as const })),
  ].sort((a, b) => codeUnitOrder(a.packageId, b.packageId));
}

/** The (space, agent) pairs of `spaceIds` whose admin pin in force for `integrationId` is open to additions: one statement. */
export async function openAdminPinsInForce(
  executor: DbOrTx,
  spaceIds: readonly string[],
  integrationId: string,
): Promise<{ spaceId: string; agentPackageId: string }[]> {
  if (spaceIds.length === 0) return [];
  const own = executor
    .select({ spaceId: integrationPins.spaceId, agentPackageId: integrationPins.packageId })
    .from(integrationPins)
    .where(
      and(
        inArray(integrationPins.spaceId, [...spaceIds]),
        eq(integrationPins.integrationId, integrationId),
        isNull(integrationPins.userId),
        eq(integrationPins.allowAdditionalConnections, true),
      ),
    );
  const inherited = executor
    .select({ spaceId: spaces.id, agentPackageId: orgIntegrationPins.packageId })
    .from(orgIntegrationPins)
    .innerJoin(spaces, inArray(spaces.id, [...spaceIds]))
    .where(
      and(
        eq(orgIntegrationPins.integrationId, integrationId),
        eq(orgIntegrationPins.allowAdditionalConnections, true),
        orgPinInForceIn(spaces.id),
      ),
    );
  return own.unionAll(inherited);
}

/** The admin pin in force for one (space, agent, integration), `null` when none governs it. */
export async function adminPinInForce(
  executor: DbOrTx,
  spaceId: string,
  agentPackageId: string,
  integrationId: string,
): Promise<AdminPinInForce | null> {
  const [pin] = await adminPinsInForce(executor, spaceId, {
    packageIds: [agentPackageId],
    integrationIds: [integrationId],
  });
  return pin ?? null;
}

/** The team spaces of `orgId`, by id: those an org pin covers. */
export async function teamSpaceIds(executor: DbOrTx, orgId: string): Promise<string[]> {
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(and(eq(spaces.orgId, orgId), isNull(spaces.ownerUserId)))
    .orderBy(asc(spaces.id));
  return rows.map((row) => row.id);
}

/** The team spaces of `orgId` holding no admin pin of their own for (agent, integration). */
export async function spacesInheritingOrgPin(
  executor: DbOrTx,
  orgId: string,
  agentPackageId: string,
  integrationId: string,
): Promise<string[]> {
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      and(
        eq(spaces.orgId, orgId),
        isNull(spaces.ownerUserId),
        noOwnAdminPin(spaces.id, agentPackageId, integrationId),
      ),
    )
    .orderBy(asc(spaces.id));
  return rows.map((row) => row.id);
}
