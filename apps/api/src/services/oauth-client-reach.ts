// SPDX-License-Identifier: Apache-2.0

/**
 * Where an integration OAuth client serves (#2569): its home space, the two axes and its chosen
 * team spaces (`integration_oauth_client_spaces`), by the one rule of `space-reach.ts`. Who may
 * change it is `clientActions` (`oauth-clients.ts`).
 */

import { and, asc, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  integrationOauthClientSpaces,
  integrationOauthClients,
  spaces,
} from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { reachesSpaceSql, type ReachAxes } from "./space-reach.ts";

/** A client's access: the two axes, and the team spaces chosen one by one. */
export interface ClientAccess extends ReachAxes {
  /** Chosen team spaces, never the home nor a personal space; sorted. */
  spaceIds: string[];
}

/** Every space of the organization, present and future: the org default's and a machine client's reach. */
export function reachesEverySpace(access: ReachAxes) {
  return access.allPersonalSpaces && access.allTeamSpaces;
}

/** An axis of the whole organization: governed at the organization level (`org-integrations:configure`). */
export function hasOrgAxis(access: ReachAxes) {
  return access.allPersonalSpaces || access.allTeamSpaces;
}

/**
 * Does the client row `client` (by default the outer `integration_oauth_clients`) reach `spaceId`?
 * Either side may be a column of the outer query.
 */
export function clientReachesSpaceSql(
  spaceId: string | SQLWrapper,
  client: {
    id: AnyPgColumn;
    orgId: AnyPgColumn;
    homeSpaceId: AnyPgColumn;
    allPersonalSpaces: AnyPgColumn;
    allTeamSpaces: AnyPgColumn;
  } = integrationOauthClients,
): SQL {
  return reachesSpaceSql(spaceId, {
    org: client.orgId,
    home: client.homeSpaceId,
    personal: client.allPersonalSpaces,
    team: client.allTeamSpaces,
    chosen: (space) => sql`EXISTS (
      SELECT 1 FROM ${integrationOauthClientSpaces} reach_chosen
      WHERE reach_chosen.client_id = ${client.id} AND reach_chosen.space_id = ${space})`,
  });
}

/** The chosen team spaces of each client of `clientIds`, sorted. */
export async function loadChosenSpaces(
  clientIds: readonly string[],
  executor: DbOrTx,
): Promise<Map<string, string[]>> {
  if (clientIds.length === 0) return new Map();
  const rows = await executor
    .select({
      clientId: integrationOauthClientSpaces.clientId,
      spaceId: integrationOauthClientSpaces.spaceId,
    })
    .from(integrationOauthClientSpaces)
    .where(inArray(integrationOauthClientSpaces.clientId, [...clientIds]))
    .orderBy(asc(integrationOauthClientSpaces.spaceId));
  const chosen = new Map<string, string[]>();
  for (const row of rows)
    chosen.set(row.clientId, [...(chosen.get(row.clientId) ?? []), row.spaceId]);
  return chosen;
}

/**
 * The spaces client `clientId` reaches, in id order, as stored now (a transaction sees its own
 * writes): of `among` when given, else every space of its organization.
 */
export async function spacesClientReaches(
  executor: DbOrTx,
  clientId: string,
  among?: readonly string[],
): Promise<string[]> {
  if (among?.length === 0) return [];
  const rows = await executor
    .select({ id: spaces.id })
    .from(spaces)
    .innerJoin(integrationOauthClients, eq(integrationOauthClients.id, clientId))
    .where(
      and(
        among ? inArray(spaces.id, [...among]) : eq(spaces.orgId, integrationOauthClients.orgId),
        clientReachesSpaceSql(spaces.id),
      ),
    )
    .orderBy(asc(spaces.id));
  return rows.map((row) => row.id);
}

/** The org-scoped filter of a client by id. */
export function clientInOrg(orgId: string, clientId: string): SQL {
  return and(eq(integrationOauthClients.orgId, orgId), eq(integrationOauthClients.id, clientId))!;
}
