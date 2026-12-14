// SPDX-License-Identifier: Apache-2.0

/**
 * Reads of the credential proxy's call journal (`connection_calls`, written by
 * `services/credential-proxy/call-journal.ts`). Two doors, one query: a connection's owner reads
 * every call made with it, whoever made it; a space's governor reads every call made in the space,
 * whatever the connection. Newest first, keyset-paginated on the row id. A connection list reads
 * when each connection was last used from the same journal ({@link lastConnectionCallAt}).
 */

import { and, desc, eq, gte, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  connectionCalls,
  integrationConnections,
  type ConnectionCallRow,
} from "@appstrate/db/schema";
import type { ListEnvelope } from "@appstrate/shared-types";
import { actorFilter } from "../lib/actor.ts";
import type { ConnectionPrincipal } from "../lib/connection-principal.ts";
import { listResponse } from "@appstrate/core/list-query";
import type { SpaceScope } from "../lib/scope.ts";
import { meConnectionAuthorityFilter, withinSpaces } from "./connection-reach.ts";

/** One journal row on the wire. */
export interface ConnectionCallView {
  id: number;
  createdAt: string;
  spaceId: string;
  connection_id: string | null;
  integration_package_id: string;
  owner_type: string | null;
  owner_id: string | null;
  actor_type: string;
  actor_id: string;
  apiKeyId: string | null;
  auth_method: string;
  runId: string | null;
  chat_session_id: string | null;
  method: string;
  /** NULL: an operation of a local MCP server, whose upstream requests are not seen. */
  host: string | null;
  outcome: string;
  duration_ms: number;
  /** The platform request that made the call; NULL for a call a run's sidecar reported. */
  request_id: string | null;
  /** When the call started; NULL when not recorded. */
  called_at: string | null;
  /** The call's identity; NULL when not recorded. */
  call_id: string | null;
}

export interface ConnectionCallFilters {
  connectionId?: string;
  actorId?: string;
  runId?: string;
  /** Inclusive bounds on when the row was written (`created_at`). */
  startDate?: Date;
  endDate?: Date;
}

export interface ConnectionCallPage {
  limit: number;
  /** The id of the last row of the previous page. */
  startingAfter?: number;
}

function toView(row: ConnectionCallRow): ConnectionCallView {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    spaceId: row.spaceId,
    connection_id: row.connectionId,
    integration_package_id: row.integrationId,
    owner_type: row.ownerType,
    owner_id: row.ownerId,
    actor_type: row.actorType,
    actor_id: row.actorId,
    apiKeyId: row.apiKeyId,
    auth_method: row.authMethod,
    runId: row.runId,
    chat_session_id: row.chatSessionId,
    method: row.method,
    host: row.host,
    outcome: row.outcome,
    duration_ms: row.durationMs,
    request_id: row.requestId,
    called_at: row.calledAt?.toISOString() ?? null,
    call_id: row.callId,
  };
}

async function listCalls(
  reach: SQL | undefined,
  filters: ConnectionCallFilters,
  page: ConnectionCallPage,
): Promise<ListEnvelope<ConnectionCallView>> {
  const rows = await db
    .select()
    .from(connectionCalls)
    .where(
      and(
        reach,
        filters.connectionId ? eq(connectionCalls.connectionId, filters.connectionId) : undefined,
        filters.actorId ? eq(connectionCalls.actorId, filters.actorId) : undefined,
        filters.runId ? eq(connectionCalls.runId, filters.runId) : undefined,
        filters.startDate ? gte(connectionCalls.createdAt, filters.startDate) : undefined,
        filters.endDate ? lte(connectionCalls.createdAt, filters.endDate) : undefined,
        page.startingAfter !== undefined ? lt(connectionCalls.id, page.startingAfter) : undefined,
      ),
    )
    .orderBy(desc(connectionCalls.id))
    .limit(page.limit + 1);
  const hasMore = rows.length > page.limit;
  return listResponse((hasMore ? rows.slice(0, page.limit) : rows).map(toView), { hasMore });
}

/**
 * The calls made in `scope`'s space, whatever the connection and whoever owns it. A space id names
 * one space of one org; the org equality is defence in depth.
 */
export function listSpaceConnectionCalls(
  scope: SpaceScope,
  filters: ConnectionCallFilters,
  page: ConnectionCallPage,
): Promise<ListEnvelope<ConnectionCallView>> {
  return listCalls(
    and(eq(connectionCalls.orgId, scope.orgId), eq(connectionCalls.spaceId, scope.spaceId)),
    filters,
    page,
  );
}

/** The calls a bound credential may read: its org's (and spaces'); no filter when unbound. */
function withinBinding(binding: ConnectionPrincipal["binding"]): SQL | undefined {
  if (!binding) return undefined;
  return and(
    eq(connectionCalls.orgId, binding.orgId),
    withinSpaces(binding.spaceIds, (spaceId) => eq(connectionCalls.spaceId, spaceId)),
  );
}

/**
 * The calls made with a connection `principal` owns, whoever made them and from whichever space.
 * `null` for an unknown connection, one the caller does not own, or one outside a bound
 * credential's org (and spaces); a bound credential reads the calls of its org (and spaces) only.
 */
export async function listOwnConnectionCalls(
  principal: ConnectionPrincipal,
  connectionId: string,
  filters: Omit<ConnectionCallFilters, "connectionId">,
  page: ConnectionCallPage,
): Promise<ListEnvelope<ConnectionCallView> | null> {
  const [owned] = await db
    .select({ id: integrationConnections.id })
    .from(integrationConnections)
    .where(
      and(
        eq(integrationConnections.id, connectionId),
        actorFilter(principal.actor, integrationConnections),
        meConnectionAuthorityFilter(principal),
      ),
    )
    .limit(1);
  if (!owned) return null;
  return listCalls(
    and(eq(connectionCalls.connectionId, owned.id), withinBinding(principal.binding)),
    filters,
    page,
  );
}

/**
 * When each connection's newest journaled call was made (`called_at`, else when it was written):
 * wherever it was made for an unbound caller, within a bound credential's org (and spaces)
 * otherwise, as {@link listOwnConnectionCalls} reads. One statement for every id: a LATERAL probe
 * per connection, served by `idx_connection_calls_connection_id`. A connection with no call is
 * absent from the map.
 */
export async function lastConnectionCallAt(
  connectionIds: readonly string[],
  binding: ConnectionPrincipal["binding"],
): Promise<Map<string, Date>> {
  if (connectionIds.length === 0) return new Map();
  const newest = db
    .select({
      usedAt: sql<Date>`coalesce(${connectionCalls.calledAt}, ${connectionCalls.createdAt})`
        .mapWith(connectionCalls.createdAt)
        .as("used_at"),
    })
    .from(connectionCalls)
    .where(and(eq(connectionCalls.connectionId, integrationConnections.id), withinBinding(binding)))
    .orderBy(desc(connectionCalls.id))
    .limit(1)
    .as("newest_call");
  const rows = await db
    .select({ id: integrationConnections.id, usedAt: newest.usedAt })
    .from(integrationConnections)
    .innerJoinLateral(newest, sql`true`)
    .where(inArray(integrationConnections.id, [...connectionIds]));
  return new Map(rows.map((row) => [row.id, row.usedAt]));
}
