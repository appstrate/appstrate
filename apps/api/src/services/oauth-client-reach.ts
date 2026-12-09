// SPDX-License-Identifier: Apache-2.0

/**
 * Where an integration OAuth client serves (#2569): its integration's home space, the team axis and
 * its chosen team spaces (`integration_oauth_client_spaces`), by the one rule of `space-reach.ts` (a personal space is served through a team space it
 * reaches).
 * A client has no home of its own. Who may change it is `clientActions` (`oauth-clients.ts`).
 */

import { and, asc, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  integrationOauthClientSpaces,
  integrationOauthClients,
  packages,
  spaces,
} from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";
import { reachesSpaceSql, type ReachAxes } from "./space-reach.ts";

/** Every team space of the organization (and so every personal space it feeds): the org default's and a machine client's reach. */
export function reachesEverySpace(access: ReachAxes) {
  return access.allTeamSpaces;
}

/** The home space of the integration `integrationId` names (`NULL`: a system integration). */
export function integrationHomeSql(integrationId: AnyPgColumn): SQL<string | null> {
  return sql<string | null>`(SELECT reach_home.home_space_id FROM ${packages} reach_home
    WHERE reach_home.id = ${integrationId})`;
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
    integrationId: AnyPgColumn;
    allTeamSpaces: AnyPgColumn;
  } = integrationOauthClients,
): SQL {
  const subject = {
    org: client.orgId,
    home: integrationHomeSql(client.integrationId),
    team: client.allTeamSpaces,
    chosen: (space: SQL) => sql`EXISTS (
      SELECT 1 FROM ${integrationOauthClientSpaces} reach_chosen
      WHERE reach_chosen.client_id = ${client.id} AND reach_chosen.space_id = ${space})`,
  };
  return reachesSpaceSql(spaceId, {
    ...subject,
    personalVia: (teamSpace) => reachesSpaceSql(teamSpace, subject),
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
 * Of `among` (non-empty), the spaces each client of `clientIds` reaches, in id order, as stored now
 * (a transaction sees its own writes); a client reaching none of them is absent.
 */
export async function spacesClientsReach(
  executor: DbOrTx,
  clientIds: readonly string[],
  among: readonly string[],
): Promise<Map<string, string[]>> {
  const rows = await executor
    .select({ clientId: integrationOauthClients.id, spaceId: spaces.id })
    .from(spaces)
    .innerJoin(integrationOauthClients, inArray(integrationOauthClients.id, [...clientIds]))
    .where(and(inArray(spaces.id, [...among]), clientReachesSpaceSql(spaces.id)))
    .orderBy(asc(spaces.id));
  const reached = new Map<string, string[]>();
  for (const row of rows)
    reached.set(row.clientId, [...(reached.get(row.clientId) ?? []), row.spaceId]);
  return reached;
}

/** The org-scoped filter of a client by id. */
export function clientInOrg(orgId: string, clientId: string): SQL {
  return and(eq(integrationOauthClients.orgId, orgId), eq(integrationOauthClients.id, clientId))!;
}
