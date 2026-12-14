// SPDX-License-Identifier: Apache-2.0

/**
 * The default connection set in force for (space, integration), the one rule every reader of "the
 * space's default" goes through: in a team space, the space's own default, else the
 * organization's (`org_integration_defaults`); in a personal space, only its own. The cascade reads
 * the result as it reads a space default (`source: org_default`), whatever its level.
 */

import {
  and,
  eq,
  exists,
  inArray,
  notExists,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { spaceIntegrationDefaults, orgIntegrationDefaults, spaces } from "@appstrate/db/schema";
import type { GovernanceLevel } from "@appstrate/shared-types";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { codeUnitOrder } from "../lib/code-unit-order.ts";
import { teamSpaceOf } from "./governance-levels.ts";

export interface DefaultInForce {
  integrationId: string;
  connectionIds: string[];
  enforce: boolean;
  level: GovernanceLevel;
  createdAt: Date;
  updatedAt: Date;
}

/** A default's set and strength: what a transition goes from and to. */
export type DefaultState = { connectionIds: string[]; enforce: boolean };

/** `space` (a value, or a column of an outer query) is a team space of the org default's organization. */
export function orgDefaultCovers(space: string | SQLWrapper): SQL {
  return teamSpaceOf(orgIntegrationDefaults.orgId, space);
}

/** `space` holds no default of its own for `integrationId`, values or columns. */
export function noOwnDefault(space: string | SQLWrapper, integrationId: string | SQLWrapper): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(spaceIntegrationDefaults)
      .where(
        and(
          sql`${spaceIntegrationDefaults.spaceId} = ${space}`,
          sql`${spaceIntegrationDefaults.integrationId} = ${integrationId}`,
        ),
      ),
  );
}

/** The org default row is in force in `space`: it covers it and the space holds no default of its own. */
export function orgDefaultInForceIn(space: string | SQLWrapper): SQL {
  return and(orgDefaultCovers(space), noOwnDefault(space, orgIntegrationDefaults.integrationId))!;
}

/** An org default for `integrationId` covers `space`, shadowed by its own or not. */
export function orgDefaultCoveringSql(
  space: string | SQLWrapper,
  integrationId: string | SQLWrapper,
): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(orgIntegrationDefaults)
      .where(
        and(
          sql`${orgIntegrationDefaults.integrationId} = ${integrationId}`,
          orgDefaultCovers(space),
        ),
      ),
  );
}

/** The default in force in `space` for `integrationId` (values or columns) is enforced. */
export function enforcedDefaultInForce(
  space: string | SQLWrapper,
  integrationId: string | SQLWrapper,
): SQL {
  const own = db
    .select({ one: sql`1` })
    .from(spaceIntegrationDefaults)
    .where(
      and(
        sql`${spaceIntegrationDefaults.spaceId} = ${space}`,
        sql`${spaceIntegrationDefaults.integrationId} = ${integrationId}`,
        eq(spaceIntegrationDefaults.enforce, true),
      ),
    );
  const inherited = db
    .select({ one: sql`1` })
    .from(orgIntegrationDefaults)
    .where(
      and(
        sql`${orgIntegrationDefaults.integrationId} = ${integrationId}`,
        eq(orgIntegrationDefaults.enforce, true),
        orgDefaultInForceIn(space),
      ),
    );
  return or(exists(own), exists(inherited))!;
}

/** The defaults in force in `spaceId`, of `integrationIds` when given, by integration. */
export async function defaultsInForce(
  executor: DbOrTx,
  spaceId: string,
  filter: { integrationIds?: readonly string[] } = {},
): Promise<DefaultInForce[]> {
  if (filter.integrationIds?.length === 0) return [];
  const columns = (table: typeof spaceIntegrationDefaults | typeof orgIntegrationDefaults) => ({
    integrationId: table.integrationId,
    connectionIds: table.connectionIds,
    enforce: table.enforce,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
  });
  const matching = (table: typeof spaceIntegrationDefaults | typeof orgIntegrationDefaults) =>
    filter.integrationIds ? inArray(table.integrationId, [...filter.integrationIds]) : undefined;
  const [own, inherited] = await Promise.all([
    executor
      .select(columns(spaceIntegrationDefaults))
      .from(spaceIntegrationDefaults)
      .where(
        and(eq(spaceIntegrationDefaults.spaceId, spaceId), matching(spaceIntegrationDefaults)),
      ),
    executor
      .select(columns(orgIntegrationDefaults))
      .from(orgIntegrationDefaults)
      .where(and(orgDefaultInForceIn(spaceId), matching(orgIntegrationDefaults))),
  ]);
  return [
    ...own.map((row) => ({ ...row, level: "space" as const })),
    ...inherited.map((row) => ({ ...row, level: "organization" as const })),
  ].sort((a, b) => codeUnitOrder(a.integrationId, b.integrationId));
}

/** The default in force for one (space, integration), `null` when none governs it. */
export async function defaultInForce(
  executor: DbOrTx,
  spaceId: string,
  integrationId: string,
): Promise<DefaultInForce | null> {
  const [found] = await defaultsInForce(executor, spaceId, { integrationIds: [integrationId] });
  return found ?? null;
}

/** Of `spaceIds`, those where the default in force for `integrationId` is enforced: one statement. */
export async function spacesEnforcingDefault(
  executor: DbOrTx,
  spaceIds: readonly string[],
  integrationId: string,
): Promise<Set<string>> {
  if (spaceIds.length === 0) return new Set();
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .where(
      and(inArray(spaces.id, [...spaceIds]), enforcedDefaultInForce(spaces.id, integrationId)),
    );
  return new Set(rows.map((row) => row.id));
}
