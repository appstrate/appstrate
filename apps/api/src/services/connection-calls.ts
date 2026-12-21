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
  /** The JSON-RPC method of an MCP exchange; NULL for a plain HTTP call, or when not recorded. */
  mcp_method: string | null;
  /** The upstream tool of a `tools/call`. */
  tool_name: string | null;
  /** Whether the tool of a `tools/call` failed; NULL when its server gave no answer. */
  tool_error: boolean | null;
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
    mcp_method: row.mcpMethod,
    tool_name: row.toolName,
    tool_error: row.toolError,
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
 * The calls made in `scope`'s space. A space id names one space of one org; the org equality is
 * defence in depth.
 */
function inSpace(scope: SpaceScope): SQL | undefined {
  return and(eq(connectionCalls.orgId, scope.orgId), eq(connectionCalls.spaceId, scope.spaceId));
}

/** The calls made in `scope`'s space, whatever the connection and whoever owns it. */
export function listSpaceConnectionCalls(
  scope: SpaceScope,
  filters: ConnectionCallFilters,
  page: ConnectionCallPage,
): Promise<ListEnvelope<ConnectionCallView>> {
  return listCalls(inSpace(scope), filters, page);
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
 * Which calls a last-use read counts, as the journal's doors read them: the owner's, those
 * {@link listOwnConnectionCalls} lists (within its credential's binding); a space governor's,
 * those {@link listSpaceConnectionCalls} lists (the space's).
 */
export type LastUseReach = { owner: ConnectionPrincipal["binding"] } | { space: SpaceScope };

/**
 * When each connection's newest call within `reach` was made (`called_at`, else when it was
 * written); a connection with none is absent from the map. One statement for every id, no query
 * for none: a LATERAL probe per connection.
 *
 * The probe states its connection as a range (`>= id AND <= id`) and orders on
 * `(connection_id, id)`: an equality would make the connection constant, reduce the order to `id`
 * alone, and let the planner walk the primary key backward (or `idx_connection_calls_space_id`
 * under a space filter), filtering the whole journal for a connection with no call. Only
 * `idx_connection_calls_connection_id` serves this order, so each probe is a backward scan of
 * that connection's own rows (EXPLAIN on PGlite, 300k skewed rows, unbound, bound and space
 * filters alike); a reach filter is applied to those rows.
 */
export async function lastConnectionCallAt(
  connectionIds: readonly string[],
  reach: LastUseReach,
): Promise<Map<string, Date>> {
  if (connectionIds.length === 0) return new Map();
  const newest = db
    .select({
      usedAt: sql<Date>`coalesce(${connectionCalls.calledAt}, ${connectionCalls.createdAt})`
        .mapWith(connectionCalls.createdAt)
        .as("used_at"),
    })
    .from(connectionCalls)
    .where(
      and(
        gte(connectionCalls.connectionId, integrationConnections.id),
        lte(connectionCalls.connectionId, integrationConnections.id),
        "owner" in reach ? withinBinding(reach.owner) : inSpace(reach.space),
      ),
    )
    .orderBy(desc(connectionCalls.connectionId), desc(connectionCalls.id))
    .limit(1)
    .as("newest_call");
  const rows = await db
    .select({ id: integrationConnections.id, usedAt: newest.usedAt })
    .from(integrationConnections)
    .innerJoinLateral(newest, sql`true`)
    .where(inArray(integrationConnections.id, [...connectionIds]));
  return new Map(rows.map((row) => [row.id, row.usedAt]));
}
