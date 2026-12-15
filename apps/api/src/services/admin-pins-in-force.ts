// SPDX-License-Identifier: Apache-2.0

/**
 * The admin pin in force for (space, agent, integration), the one rule every reader of "the
 * space's admin pin" goes through: in a team space, the space's own admin pin, else the
 * organization's (`org_integration_pins`); in a personal space, only its own. The cascade reads
 * the result as it reads an admin pin (`source: admin_pin`), whatever its level.
 */

import {
  and,
  eq,
  exists,
  inArray,
  isNull,
  notExists,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationPins, orgIntegrationPins, spaces } from "@appstrate/db/schema";
import type { GovernanceLevel } from "@appstrate/shared-types";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";
import { teamSpaceOf } from "./governance-levels.ts";

export interface AdminPinInForce {
  packageId: string;
  integrationId: string;
  connectionIds: string[];
  allowAdditionalConnections: boolean;
  level: GovernanceLevel;
  createdAt: Date;
  updatedAt: Date;
}

/** `space` (a value, or a column of an outer query) is a team space of the org pin's organization. */
export function orgPinCovers(space: string | SQLWrapper): SQL {
  return teamSpaceOf(orgIntegrationPins.orgId, space);
}

/** `space`'s own admin pin rows for (`packageId`, `integrationId`), values or columns. */
function ownAdminPin(
  space: string | SQLWrapper,
  packageId: string | SQLWrapper,
  integrationId: string | SQLWrapper,
) {
  return db
    .select({ one: sql`1` })
    .from(integrationPins)
    .where(
      and(
        sql`${integrationPins.spaceId} = ${space}`,
        sql`${integrationPins.packageId} = ${packageId}`,
        sql`${integrationPins.integrationId} = ${integrationId}`,
        isNull(integrationPins.userId),
      ),
    );
}

/** `space` holds no admin pin of its own for (`packageId`, `integrationId`), values or columns. */
export function noOwnAdminPin(
  space: string | SQLWrapper,
  packageId: string | SQLWrapper,
  integrationId: string | SQLWrapper,
): SQL {
  return notExists(ownAdminPin(space, packageId, integrationId));
}

/** The org pin row is in force in `space`: it covers it and the space holds no admin pin of its own. */
export function orgPinInForceIn(space: string | SQLWrapper): SQL {
  return and(
    orgPinCovers(space),
    noOwnAdminPin(space, orgIntegrationPins.packageId, orgIntegrationPins.integrationId),
  )!;
}

/** An org pin of (`packageId`, `integrationId`) covers `space`, shadowed by its own or not. */
export function orgPinCoveringSql(
  space: string | SQLWrapper,
  packageId: string | SQLWrapper,
  integrationId: string | SQLWrapper,
): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(orgIntegrationPins)
      .where(
        and(
          sql`${orgIntegrationPins.packageId} = ${packageId}`,
          sql`${orgIntegrationPins.integrationId} = ${integrationId}`,
          orgPinCovers(space),
        ),
      ),
  );
}

/**
 * An admin pin is in force for (`space`, `packageId`, `integrationId`), values or columns: the
 * space's own, else a covering org pin: the two reduce to `own OR covering`.
 */
export function adminPinInForceSql(
  space: string | SQLWrapper,
  packageId: string | SQLWrapper,
  integrationId: string | SQLWrapper,
): SQL {
  return or(
    exists(ownAdminPin(space, packageId, integrationId)),
    orgPinCoveringSql(space, packageId, integrationId),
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

/**
 * The pins binding an agent's run for an actor in `spaceId`: the admin pins in force (`userId`
 * null) and the actor's own member pins (none for an end user: pin choices are private per actor).
 */
export async function pinsBindingActor(
  executor: DbOrTx,
  spaceId: string,
  agentPackageId: string,
  actorUserId: string | null,
  integrationIds?: readonly string[],
) {
  const only = integrationIds
    ? inArray(integrationPins.integrationId, [...integrationIds])
    : undefined;
  const [adminPins, memberPins] = await Promise.all([
    adminPinsInForce(executor, spaceId, { packageIds: [agentPackageId], integrationIds }),
    actorUserId === null || integrationIds?.length === 0
      ? []
      : executor
          .select({
            integrationId: integrationPins.integrationId,
            userId: integrationPins.userId,
            connectionIds: integrationPins.connectionIds,
            allowAdditionalConnections: integrationPins.allowAdditionalConnections,
          })
          .from(integrationPins)
          .where(
            and(
              eq(integrationPins.spaceId, spaceId),
              eq(integrationPins.packageId, agentPackageId),
              eq(integrationPins.userId, actorUserId),
              only,
            ),
          ),
  ]);
  return [
    ...adminPins.map(({ integrationId, connectionIds, allowAdditionalConnections, level }) => ({
      integrationId,
      userId: null as string | null,
      connectionIds,
      allowAdditionalConnections,
      level,
    })),
    ...memberPins,
  ];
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
