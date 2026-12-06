// SPDX-License-Identifier: Apache-2.0

/**
 * Where an integration OAuth client serves: its home space, and beyond it two axes, as an offer
 * and a connection have (#2569). A client reaches space X when X is its home, or X is a personal
 * space and `personal_spaces = 'all'`, or X is a team space and it reaches every team space
 * (`all_team_spaces`) or X is one of its chosen spaces (`integration_oauth_client_spaces`).
 *
 * Reach is computed, never materialized: {@link clientReachesSpaceSql} for the queries,
 * {@link clientReaches} for callers holding the rows. Who may change it is {@link clientActions}.
 */

import { and, asc, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "@appstrate/db/client";
import {
  integrationOauthClientSpaces,
  integrationOauthClients,
  spaces,
  type OAuthClientPersonalSpaces,
} from "@appstrate/db/schema";
import type { DbOrTx } from "../lib/db-helpers.ts";

/** A client's access: the two axes, and the team spaces chosen one by one. */
export interface ClientAccess {
  personalSpaces: OAuthClientPersonalSpaces;
  allTeamSpaces: boolean;
  /** Chosen team spaces, never the home nor a personal space; sorted. */
  spaceIds: string[];
}

/** A client as its reach reads it. */
export interface ClientReachRow extends ClientAccess {
  homeSpaceId: string;
}

/** A space as reach reads it: its id, and whether it is a personal space. */
export interface ReachSpace {
  id: string;
  personal: boolean;
}

export function clientReaches(client: ClientReachRow, space: ReachSpace): boolean {
  if (client.homeSpaceId === space.id) return true;
  if (space.personal) return client.personalSpaces === "all";
  return client.allTeamSpaces || client.spaceIds.includes(space.id);
}

/** Every space of the organization, present and future: the org default's and a machine client's reach. */
export function reachesEverySpace(access: Pick<ClientAccess, "personalSpaces" | "allTeamSpaces">) {
  return access.personalSpaces === "all" && access.allTeamSpaces;
}

/** An axis of the whole organization: governed at the organization level (`org-integrations:configure`). */
export function hasOrgAxis(access: Pick<ClientAccess, "personalSpaces" | "allTeamSpaces">) {
  return access.personalSpaces === "all" || access.allTeamSpaces;
}

/**
 * Does the client row `client` (by default the outer `integration_oauth_clients`) reach `spaceId`?
 * Either side may be a column of the outer query.
 */
export function clientReachesSpaceSql(
  spaceId: string | SQLWrapper,
  client: {
    id: AnyPgColumn;
    homeSpaceId: AnyPgColumn;
    personalSpaces: AnyPgColumn;
    allTeamSpaces: AnyPgColumn;
  } = integrationOauthClients,
): SQL {
  return sql`(${client.homeSpaceId} = ${spaceId} OR EXISTS (
    SELECT 1 FROM ${spaces} reach_space WHERE reach_space.id = ${spaceId} AND (
      (reach_space.owner_user_id IS NOT NULL AND ${client.personalSpaces} = 'all')
      OR (reach_space.owner_user_id IS NULL AND (${client.allTeamSpaces} OR EXISTS (
        SELECT 1 FROM ${integrationOauthClientSpaces} reach_chosen
        WHERE reach_chosen.client_id = ${client.id} AND reach_chosen.space_id = ${spaceId}))))))`;
}

/** The chosen team spaces of each client of `clientIds`, sorted. */
export async function loadChosenSpaces(
  clientIds: readonly string[],
  executor: DbOrTx = db,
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

/** The spaces of `orgId` with their kind, for in-memory reach. */
export async function loadReachSpaces(orgId: string, executor: DbOrTx = db): Promise<ReachSpace[]> {
  const rows = await executor
    .select({ id: spaces.id, ownerUserId: spaces.ownerUserId })
    .from(spaces)
    .where(eq(spaces.orgId, orgId))
    .orderBy(asc(spaces.id));
  return rows.map((row) => ({ id: row.id, personal: row.ownerUserId !== null }));
}

/** The spaces of `all` that `client` reaches. */
export function reachedSpaceIds(client: ClientReachRow, all: readonly ReachSpace[]): string[] {
  return all.filter((space) => clientReaches(client, space)).map((space) => space.id);
}

/** What the caller holds, as client governance reads it. */
export interface ClientGovernor {
  /** `org-integrations:configure`: an axis of the whole organization, the org default. */
  configuresOrg: boolean;
  /** `integrations:configure` in `spaceId`. */
  configuresSpace(spaceId: string): Promise<boolean> | boolean;
}

/** The write actions a caller holds on one client, as the lists offer them and the services enforce them. */
export interface ClientActions {
  edit: boolean;
  delete: boolean;
  manage_access: boolean;
}

/**
 * Who governs a client: with an axis of the organization, `org-integrations:configure`; otherwise
 * `integrations:configure` in its home. A machine client is never edited, its reach never changes,
 * and only an organization administrator deletes it.
 */
export async function clientActions(
  client: ClientReachRow & { autoProvisioned: boolean; systemClientRef: string | null },
  governor: ClientGovernor,
): Promise<ClientActions> {
  if (client.autoProvisioned) {
    return { edit: false, delete: governor.configuresOrg, manage_access: false };
  }
  const governs = hasOrgAxis(client)
    ? governor.configuresOrg
    : await governor.configuresSpace(client.homeSpaceId);
  return {
    edit: governs && client.systemClientRef === null,
    delete: governs,
    manage_access: governs,
  };
}

/** `integration_oauth_clients` columns a reach read selects. */
export const clientReachColumns = {
  id: integrationOauthClients.id,
  homeSpaceId: integrationOauthClients.homeSpaceId,
  personalSpaces: integrationOauthClients.personalSpaces,
  allTeamSpaces: integrationOauthClients.allTeamSpaces,
};

/** The org-scoped filter of a client by id. */
export function clientInOrg(orgId: string, clientId: string): SQL {
  return and(eq(integrationOauthClients.orgId, orgId), eq(integrationOauthClients.id, clientId))!;
}
