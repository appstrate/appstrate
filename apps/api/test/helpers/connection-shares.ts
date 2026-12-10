// SPDX-License-Identifier: Apache-2.0

import { eq } from "drizzle-orm";
import {
  integrationConnections,
  integrationConnectionShares,
  integrationOauthClientSpaces,
  spaces,
} from "@appstrate/db/schema";
import type { ConnectionCaller } from "../../src/services/connection-reach.ts";
import { boundSpacesOf, type ConnectionPrincipal } from "../../src/lib/connection-principal.ts";
import { db } from "./db.ts";

/**
 * A connection caller acting from no space, holding `integrations:connect`, permissions nowhere,
 * seeing no space and naming any space but outside the one its principal is bound to, unless
 * `overrides` say otherwise.
 */
export function testCaller(
  principal: ConnectionPrincipal,
  overrides: Partial<ConnectionCaller> = {},
): ConnectionCaller {
  const bound = boundSpacesOf(principal);
  return {
    principal,
    spaceId: null,
    canConnect: true,
    governs: false,
    liftsOrgBlock: () => false,
    // A stand-in for the door's `credentialAdmitsSpace`, which reads a request context.
    admitsSpace: (spaceId) => bound === null || bound.includes(spaceId),
    permissionsIn: async () => new Set(),
    spacesSeen: async () => [],
    ...overrides,
  };
}

/**
 * Shares a connection into each of `spaceIds` (one `integration_connection_shares` row per
 * space, in the connection's org). Fixtures call it after inserting the connection.
 */
export async function seedShares(connectionId: string, spaceIds: string[]): Promise<void> {
  if (spaceIds.length === 0) return;
  const [connection] = await db
    .select({ orgId: integrationConnections.orgId })
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connectionId));
  if (!connection) throw new Error(`seedShares: no connection '${connectionId}'`);
  await db
    .insert(integrationConnectionShares)
    .values(spaceIds.map((spaceId) => ({ connectionId, spaceId, orgId: connection.orgId })))
    .onConflictDoNothing();
}

/** The team spaces an OAuth client chose one by one (`integration_oauth_client_spaces`), sorted. */
export async function chosenSpaceIds(clientId: string): Promise<string[]> {
  const rows = await db
    .select({ spaceId: integrationOauthClientSpaces.spaceId })
    .from(integrationOauthClientSpaces)
    .where(eq(integrationOauthClientSpaces.clientId, clientId));
  return rows.map((r) => r.spaceId).sort();
}

/** The spaces a connection is explicitly shared into (`integration_connection_shares`), sorted. */
export async function sharedSpaceIds(connectionId: string): Promise<string[]> {
  const rows = await db
    .select({ spaceId: integrationConnectionShares.spaceId })
    .from(integrationConnectionShares)
    .where(eq(integrationConnectionShares.connectionId, connectionId));
  return rows.map((r) => r.spaceId).sort();
}

/** Every space of `orgId`: the `seen` of a caller who sees them all. */
export async function orgSpaceIds(orgId: string): Promise<Set<string>> {
  const rows = await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.orgId, orgId));
  return new Set(rows.map((r) => r.id));
}
