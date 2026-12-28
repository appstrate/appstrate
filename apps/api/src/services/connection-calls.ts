// SPDX-License-Identifier: Apache-2.0

/**
 * Reads of the credential proxy's call journal (`connection_calls`, written by
 * `services/credential-proxy/call-journal.ts`). Two doors, one query: a connection's owner reads
 * every call made with it, whoever made it; a space's governor reads every call made in the space,
 * whatever the connection. Newest first, keyset-paginated on the row id. A connection list reads
 * when each connection was last used from the same journal ({@link lastConnectionCallAt}).
 *
 * What counts as a call ({@link isCall}), as a failed one ({@link callFailed}) and as its origin
 * ({@link callOrigin}) is stated here once, with the one filter ({@link spaceCallFilter}) the
 * governor's list and the usage reads (`connection-usage.ts`) share: their totals agree.
 */

import { and, desc, eq, gte, inArray, isNull, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  connectionCalls,
  endUsers,
  integrationConnections,
  profiles,
  runs,
  type ConnectionCallRow,
} from "@appstrate/db/schema";
import { INLINE_SHADOW_SCOPE } from "@appstrate/core/naming";
import type { ListEnvelope } from "@appstrate/shared-types";
import { actorFilter, type Actor } from "../lib/actor.ts";
import type { CallOrigin } from "../lib/call-origin.ts";
import type { ConnectionPrincipal } from "../lib/connection-principal.ts";
import type { SpaceGrant } from "../lib/permissions.ts";
import { canReadEveryRun, ofReadMessage, type MessageReader } from "../lib/run-visibility.ts";
import { listResponse } from "@appstrate/core/list-query";
import type { SpaceScope } from "../lib/scope.ts";
import { meConnectionAuthorityFilter, sharedInto, withinSpaces } from "./connection-reach.ts";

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
  /** NULL for a call of a chat message the reader does not read: `chat_session_id` names it. */
  runId: string | null;
  chat_session_id: string | null;
  method: string;
  /** NULL: an operation of a local MCP server, whose upstream requests are not seen. */
  host: string | null;
  outcome: string;
  duration_ms: number;
  mcp_method: string | null;
  tool_name: string | null;
  tool_error: boolean | null;
  tool_call_id: string | null;
  /** The platform request that made the call; NULL for a call a run's sidecar reported. */
  request_id: string | null;
  /** When the call started; NULL when not recorded. */
  called_at: string | null;
  /** The call's identity; NULL when not recorded. */
  call_id: string | null;
}

/**
 * A row as a space's governor reads it. The owner's door never carries these: its reader sees calls
 * made by others, from spaces they may hold no role in.
 */
export interface SpaceConnectionCallView extends ConnectionCallView {
  origin: CallOrigin;
  failed: boolean;
  /** The run's package, its agent and the actor, NULL where the reader does not read every run of the space. */
  agent_package_id: string | null;
  agent_name: string | null;
  actor_name: string | null;
  /** NULL for a connection neither the reader's nor shared into the call's space. */
  connection_label: string | null;
}

export interface ConnectionCallFilters {
  connectionId?: string;
  actorId?: string;
  runId?: string;
  /** Inclusive bounds on when the row was written (`created_at`). */
  startDate?: Date;
  endDate?: Date;
}

/** The filters of the governor's list and of the usage aggregate. */
export interface SpaceCallFilters extends ConnectionCallFilters {
  /** Lists {@link isCall} rows only: an integration's calls, as its usage counts them. */
  integrationId?: string;
  /** Names one action within its run only: read with `runId`. */
  toolCallId?: string;
  toolName?: string;
  /** Matches nothing where the reader may not be told the agent ({@link namesAgent}). */
  agentId?: string;
  origin?: CallOrigin;
  failed?: true;
}

/** Who reads the calls made in which spaces, with what each space's role lets them see. */
export interface CallReader {
  orgId: string;
  grants: readonly SpaceGrant[];
  actor: Actor;
  /** Whose messages are named by their run; the calls of any other count as their conversation's. */
  messages: MessageReader | null;
}

export interface ConnectionCallPage {
  limit: number;
  /** The id of the last row of the previous page. */
  startingAfter?: number;
}

/** A row and whether its run is named to the reader: {@link namedRun}. */
interface ReadCall {
  call: ConnectionCallRow;
  runNamed: boolean;
}

/** Every run is, but a message only to its own reader. */
function namedRun(messages: MessageReader | null): SQL<boolean> {
  const { chatSessionId, runId } = connectionCalls;
  return messages
    ? sql<boolean>`(${chatSessionId} IS NULL OR ${ofReadMessage(runId, messages)})`
    : sql<boolean>`(${chatSessionId} IS NULL)`;
}

function toView({ call: row, runNamed }: ReadCall): ConnectionCallView {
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
    runId: runNamed ? row.runId : null,
    chat_session_id: row.chatSessionId,
    method: row.method,
    host: row.host,
    outcome: row.outcome,
    duration_ms: row.durationMs,
    mcp_method: row.mcpMethod,
    tool_name: row.toolName,
    tool_error: row.toolError,
    tool_call_id: runNamed ? row.toolCallId : null,
    request_id: row.requestId,
    called_at: row.calledAt?.toISOString() ?? null,
    call_id: row.callId,
  };
}

/** A plain HTTP call (no MCP method) or a `tools/call`: never a tool listing nor a session opening. */
export function isCall(): SQL {
  return sql`(${connectionCalls.mcpMethod} IS NULL OR ${connectionCalls.mcpMethod} = 'tools/call')`;
}

/**
 * The tool failed, or the exchange ended on neither a 1xx-3xx status (`outcome` also holds codes)
 * nor its caller's own decision to stop it.
 */
export function callFailed(): SQL<boolean> {
  return sql<boolean>`(${connectionCalls.toolError} IS TRUE OR ${connectionCalls.outcome} !~ '^([1-3][0-9]{2}|cancelled)$')`;
}

/**
 * The run a call belongs to: joined by every query that reads {@link callOrigin}. One holding
 * Appstrate's tools runs in its person's own space and calls in any space of theirs.
 */
export function callRun(): SQL {
  return and(eq(runs.id, connectionCalls.runId), eq(runs.orgId, connectionCalls.orgId))!;
}

/** Over {@link callRun}. An inline run outlives its shadow package: its stamped scope still says so. */
export function callOrigin(): SQL<CallOrigin> {
  return sql<CallOrigin>`CASE
    WHEN ${connectionCalls.chatSessionId} IS NOT NULL THEN 'chat'
    WHEN ${connectionCalls.runId} IS NULL THEN 'api'
    WHEN coalesce(${runs.packageId}, '@' || ${runs.agentScope} || '/') LIKE ${`@${INLINE_SHADOW_SCOPE}/%`} THEN 'inline_run'
    WHEN ${runs.packageId} IS NULL THEN 'deleted_agent'
    ELSE 'agent' END`;
}

/** The spaces where the reader reads every run, and so already sees who ran which agent. */
function namedSpaces(reader: CallReader): string[] {
  return reader.grants.filter((g) => canReadEveryRun(g.permissions)).map((g) => g.spaceId);
}

/** `reader` may be told which agent made the call: they read its run, one of the call's own space. */
export function namesAgent(reader: CallReader): SQL<boolean> {
  return sql<boolean>`(${runs.spaceId} = ${connectionCalls.spaceId} AND ${inArray(connectionCalls.spaceId, namedSpaces(reader))})`;
}

function callFilter(
  filters: ConnectionCallFilters,
  messages: MessageReader | null,
): SQL | undefined {
  return and(
    filters.connectionId ? eq(connectionCalls.connectionId, filters.connectionId) : undefined,
    filters.actorId ? eq(connectionCalls.actorId, filters.actorId) : undefined,
    filters.runId ? and(eq(connectionCalls.runId, filters.runId), namedRun(messages)) : undefined,
    filters.startDate ? gte(connectionCalls.createdAt, filters.startDate) : undefined,
    filters.endDate ? lte(connectionCalls.createdAt, filters.endDate) : undefined,
  );
}

/** The calls made in the reader's spaces that `filters` keep, over {@link callRun}. */
export function spaceCallFilter(reader: CallReader, filters: SpaceCallFilters): SQL {
  return and(
    eq(connectionCalls.orgId, reader.orgId),
    inArray(
      connectionCalls.spaceId,
      reader.grants.map((g) => g.spaceId),
    ),
    callFilter(filters, reader.messages),
    filters.integrationId
      ? and(eq(connectionCalls.integrationId, filters.integrationId), isCall())
      : undefined,
    filters.toolCallId ? eq(connectionCalls.toolCallId, filters.toolCallId) : undefined,
    filters.toolName ? eq(connectionCalls.toolName, filters.toolName) : undefined,
    filters.agentId
      ? and(
          eq(runs.packageId, filters.agentId),
          isNull(connectionCalls.chatSessionId),
          namesAgent(reader),
        )
      : undefined,
    filters.origin ? eq(callOrigin(), filters.origin) : undefined,
    filters.failed ? callFailed() : undefined,
  )!;
}

function after(page: ConnectionCallPage): SQL | undefined {
  return page.startingAfter === undefined ? undefined : lt(connectionCalls.id, page.startingAfter);
}

/** The page of `rows`, read one past its limit. */
function pageOf<T>(rows: T[], { limit }: ConnectionCallPage): ListEnvelope<T> {
  return listResponse(rows.slice(0, limit), { hasMore: rows.length > limit });
}

/** The calls made in the reader's spaces, whatever the connection and whoever owns it. */
export async function listSpaceConnectionCalls(
  reader: CallReader,
  filters: SpaceCallFilters,
  page: ConnectionCallPage,
): Promise<ListEnvelope<SpaceConnectionCallView>> {
  const rows = await db
    .select({
      call: connectionCalls,
      runNamed: namedRun(reader.messages),
      origin: callOrigin(),
      failed: callFailed(),
      agentNamed: namesAgent(reader),
      agentId: runs.packageId,
      agentName: runs.agentName,
      userName: profiles.displayName,
      endUserName: sql<string | null>`coalesce(${endUsers.name}, ${endUsers.externalId})`,
      connectionLabel: integrationConnections.label,
    })
    .from(connectionCalls)
    .leftJoin(runs, callRun())
    .leftJoin(
      profiles,
      and(eq(connectionCalls.actorType, "user"), eq(profiles.id, connectionCalls.actorId)),
    )
    .leftJoin(
      endUsers,
      and(eq(connectionCalls.actorType, "end_user"), eq(endUsers.id, connectionCalls.actorId)),
    )
    .leftJoin(
      integrationConnections,
      and(
        eq(integrationConnections.id, connectionCalls.connectionId),
        eq(integrationConnections.orgId, connectionCalls.orgId),
        or(actorFilter(reader.actor, integrationConnections), sharedInto(connectionCalls.spaceId)),
      ),
    )
    .where(and(spaceCallFilter(reader, filters), after(page)))
    .orderBy(desc(connectionCalls.id))
    .limit(page.limit + 1);
  const named = new Set(namedSpaces(reader));
  return pageOf(
    rows.map((row) => {
      const ofAgent = row.origin === "agent" || row.origin === "deleted_agent";
      return {
        ...toView(row),
        origin: row.origin,
        failed: row.failed,
        agent_package_id: row.agentNamed && row.origin !== "chat" ? row.agentId : null,
        agent_name: row.agentNamed && ofAgent ? row.agentName : null,
        actor_name: named.has(row.call.spaceId) ? (row.userName ?? row.endUserName) : null,
        connection_label: row.connectionLabel,
      };
    }),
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
 * A message's calls name its conversation alone, to its author too: this door spans organizations.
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
  const rows = await db
    .select({ call: connectionCalls, runNamed: namedRun(null) })
    .from(connectionCalls)
    .where(
      and(
        eq(connectionCalls.connectionId, owned.id),
        withinBinding(principal.binding),
        callFilter(filters, null),
        after(page),
      ),
    )
    .orderBy(desc(connectionCalls.id))
    .limit(page.limit + 1);
  return pageOf(rows.map(toView), page);
}

/**
 * The calls made in `scope`'s space. A space id names one space of one org; the org equality is
 * defence in depth.
 */
function inSpace(scope: SpaceScope): SQL | undefined {
  return and(eq(connectionCalls.orgId, scope.orgId), eq(connectionCalls.spaceId, scope.spaceId));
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
