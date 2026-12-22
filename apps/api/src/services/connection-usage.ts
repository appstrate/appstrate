// SPDX-License-Identifier: Apache-2.0

/**
 * What an integration's calls add up to, over the journal `connection-calls.ts` lists and with its
 * definitions: the usage of a period, and the access no recorded call has used.
 */

import { and, asc, eq, gte, inArray, isNotNull, lt, sql, type SQL } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import { connectionCalls, runs, spaces } from "@appstrate/db/schema";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import { isRuntimeBoundIntegration } from "@appstrate/core/integration";
import { observedToolNameSchema } from "@appstrate/core/sidecar-types";
import { getEnv } from "@appstrate/env";
import type { CallOrigin } from "../lib/call-origin.ts";
import { isUnknownTimeZone } from "../lib/db-helpers.ts";
import { invalidRequest } from "../lib/errors.ts";
import { getPackageDisplayName } from "../lib/package-helpers.ts";
import type { SpacesScope } from "../lib/scope.ts";
import { selectorlessLaunchManifests } from "./agent-version-resolver.ts";
import {
  callFailed,
  callOrigin,
  callRun,
  callsKeptSince,
  isCall,
  namesCallers,
  spaceCallFilter,
  type CallReader,
  type SpaceCallFilters,
} from "./connection-calls.ts";
import { isReservedBody } from "./credential-proxy/integration-tools.ts";
import { listActivePackages } from "./space-packages.ts";
import { getSystemPackages } from "./system-packages.ts";

/** Callers and tools one answer names, the most called first; the answer counts the others. */
const MAX_ROWS = 100;

/**
 * The tools of an integration bound to the runtime run inside the platform and leave no journal row:
 * no call there means nothing. Every other one's calls are recorded, the sandbox's included.
 */
function recordsCalls(integrationId: string): boolean {
  return !isRuntimeBoundIntegration(getSystemPackages().get(integrationId)?.manifest);
}

export interface UsageTotals {
  calls: number;
  failed: number;
  /** NULL without a call. */
  median_duration_ms: number | null;
  /** The agents still existing that made a call. */
  active_agents: number;
}

export interface UsageDay {
  /** Calendar day in the requested time zone (`YYYY-MM-DD`). */
  date: string;
  calls: number;
  failed: number;
}

export interface UsageCaller {
  spaceId: string;
  origin: CallOrigin;
  /** Set for `agent` only, and only where the reader reads every run of the space. */
  agent_package_id: string | null;
  name: string | null;
  calls: number;
  failed: number;
  last_call_at: string;
}

export interface UsageTool {
  /** NULL for the calls that name no tool, told apart by `method` and `host`. */
  tool_name: string | null;
  method: string | null;
  host: string | null;
  calls: number;
  failed: number;
  median_duration_ms: number;
}

export interface ConnectionUsage {
  /** {@link recordsCalls}: when false, the figures are empty and say nothing. */
  calls_recorded: boolean;
  /** How long the journal keeps a call. */
  retention_days: number;
  /** The oldest row kept for the spaces read, any integration; NULL when none is. */
  calls_recorded_since: string | null;
  totals: UsageTotals;
  /** NULL when the journal does not cover the whole preceding period, recorded as this one is. */
  previous: UsageTotals | null;
  days: UsageDay[];
  callers: UsageCaller[];
  callers_omitted: number;
  tools: UsageTool[];
  tools_omitted: number;
}

export interface UsagePeriod {
  start: Date;
  end: Date;
  /** An IANA name both `Intl` and Postgres read. */
  timeZone: string;
}

type UsageFilters = Omit<SpaceCallFilters, "startDate" | "endDate" | "integrationId"> & {
  integrationId: string;
};

const TOTALS = sql`SELECT json_build_object(
  'calls', count(*),
  'failed', count(*) FILTER (WHERE failed),
  'median_duration_ms', percentile_disc(0.5) WITHIN GROUP (ORDER BY duration_ms),
  'active_agents', count(DISTINCT package_id) FILTER (WHERE origin = 'agent')) FROM calls`;

/** The calls of `filter`, as the CTE every figure of one answer is read from. */
function callsWhere(reader: CallReader, filter: SQL, timeZone: string): SQL {
  return sql`WITH calls AS (
    SELECT ${connectionCalls.id} AS id,
      ${connectionCalls.spaceId} AS space_id,
      ${callOrigin()} AS origin,
      ${runs.packageId} AS package_id,
      ${namesCallers(reader)} AS named,
      (${connectionCalls.createdAt} AT TIME ZONE ${timeZone}::text)::date AS day,
      ${connectionCalls.toolName} AS tool_name,
      CASE WHEN ${connectionCalls.toolName} IS NULL THEN ${connectionCalls.method} END AS method,
      CASE WHEN ${connectionCalls.toolName} IS NULL THEN ${connectionCalls.host} END AS host,
      ${callFailed()} AS failed,
      ${connectionCalls.durationMs} AS duration_ms,
      ${connectionCalls.createdAt} AS created_at
    FROM ${connectionCalls} LEFT JOIN ${runs} ON ${callRun()}
    WHERE ${filter})`;
}

/**
 * One scan of the period feeds the totals, the days, the callers and the tools. An agent goes by the
 * name stamped on the run of its last call, as the run list shows it.
 */
export async function readConnectionUsage(
  reader: CallReader,
  filters: UsageFilters,
  { start, end, timeZone }: UsagePeriod,
): Promise<ConnectionUsage> {
  const localDay = (at: Date) =>
    sql`(${at.toISOString()}::timestamptz AT TIME ZONE ${timeZone}::text)::date::timestamp`;
  const recording = recordedSince({
    orgId: reader.orgId,
    spaceIds: reader.grants.map((g) => g.spaceId),
  });
  const [result, since, previous] = await Promise.all([
    db.execute(sql`${callsWhere(
      reader,
      spaceCallFilter(reader, { ...filters, startDate: start, endDate: end }),
      timeZone,
    )}
    SELECT (${TOTALS}) AS totals,
      (SELECT json_agg(d) FROM (
        SELECT period.day::date::text AS date, count(calls.day) AS calls,
          count(*) FILTER (WHERE failed) AS failed
        FROM generate_series(${localDay(start)}, ${localDay(end)}, interval '1 day') AS period(day)
        LEFT JOIN calls ON calls.day = period.day::date
        GROUP BY 1 ORDER BY 1) d) AS days,
      (SELECT json_agg(c) FROM (
        SELECT busiest.*, CASE WHEN agent_package_id IS NOT NULL THEN ${runs.agentName} END AS name
        FROM (
          SELECT space_id AS "spaceId", origin,
            CASE WHEN named AND origin = 'agent' THEN package_id END AS agent_package_id,
            count(*) AS calls, count(*) FILTER (WHERE failed) AS failed,
            max(created_at) AS last_call_at, max(id) AS last_id, count(*) OVER () AS found
          FROM calls GROUP BY 1, 2, 3 ORDER BY calls DESC, last_call_at DESC, 1, 2, 3
          LIMIT ${MAX_ROWS}) busiest
        JOIN ${connectionCalls} ON ${connectionCalls.id} = busiest.last_id
        LEFT JOIN ${runs} ON ${callRun()}
        ORDER BY calls DESC, last_call_at DESC, 1, 2, 3) c) AS callers,
      (SELECT json_agg(t) FROM (
        SELECT tool_name, method, host, count(*) AS calls,
          count(*) FILTER (WHERE failed) AS failed,
          percentile_disc(0.5) WITHIN GROUP (ORDER BY duration_ms) AS median_duration_ms,
          count(*) OVER () AS found
        FROM calls GROUP BY 1, 2, 3 ORDER BY calls DESC, 1, 2, 3
        LIMIT ${MAX_ROWS}) t) AS tools`),
    recording,
    recording.then((since) => readPreviousTotals(reader, filters, start, end, since)),
  ]).catch((err: unknown) => {
    if (isUnknownTimeZone(err))
      throw invalidRequest(`Unknown time zone '${timeZone}'.`, "time_zone");
    throw err;
  });
  const [row] = toRows<{
    totals: UsageTotals;
    days: UsageDay[];
    callers: (UsageCaller & { found: number; last_id: number })[] | null;
    tools: (UsageTool & { found: number })[] | null;
  }>(result);
  const { totals, days, callers, tools } = row!;
  return {
    calls_recorded: recordsCalls(filters.integrationId),
    retention_days: getEnv().CONNECTION_CALLS_RETENTION_DAYS,
    calls_recorded_since: since?.toISOString() ?? null,
    totals,
    previous,
    days,
    callers: (callers ?? []).map(({ found: _found, last_id: _lastId, ...caller }) => ({
      ...caller,
      last_call_at: new Date(caller.last_call_at).toISOString(),
    })),
    callers_omitted: omitted(callers),
    tools: (tools ?? []).map(({ found: _found, ...tool }) => tool),
    tools_omitted: omitted(tools),
  };
}

function omitted(rows: { found: number }[] | null): number {
  return rows?.length ? rows[0]!.found - rows.length : 0;
}

/**
 * The totals of the period of equal length that ends where this one starts. NULL when it is not
 * wholly inside the retention window and the recorded history, where fewer calls would only mean
 * fewer rows kept, or when it starts before the integration's first exchange recorded with its
 * method: until then a listing counts as a call and a failed tool as a success. An integration
 * called over HTTP alone has no such exchange, and always was recorded the same way.
 */
async function readPreviousTotals(
  reader: CallReader,
  filters: UsageFilters,
  start: Date,
  end: Date,
  since: Date | null,
): Promise<UsageTotals | null> {
  const previousStart = new Date(2 * start.getTime() - end.getTime());
  if (previousStart < callsKeptSince() || !since || previousStart < since) return null;
  const namedSince = await recordedSince(
    { orgId: reader.orgId, spaceIds: reader.grants.map((g) => g.spaceId) },
    filters.integrationId,
  );
  if (namedSince && previousStart < namedSince) return null;
  const filter = and(
    spaceCallFilter(reader, { ...filters, startDate: previousStart }),
    lt(connectionCalls.createdAt, start),
  )!;
  const [row] = toRows<{ totals: UsageTotals }>(
    await db.execute(sql`${callsWhere(reader, filter, "UTC")} SELECT (${TOTALS}) AS totals`),
  );
  return row!.totals;
}

/**
 * When the oldest row still kept for these spaces was written, or, with `exchangesOf`, the oldest of
 * that integration recorded with its MCP method; NULL when none is. One probe per space, each
 * stating its space as a range for the reason `lastConnectionCallAt` gives.
 */
async function recordedSince(
  { orgId, spaceIds }: SpacesScope,
  exchangesOf?: string,
): Promise<Date | null> {
  const oldest = db
    .select({ createdAt: connectionCalls.createdAt })
    .from(connectionCalls)
    .where(
      and(
        sql`${connectionCalls.spaceId} BETWEEN ${spaces.id} AND ${spaces.id}`,
        eq(connectionCalls.orgId, orgId),
        exchangesOf
          ? and(
              eq(connectionCalls.integrationId, exchangesOf),
              isNotNull(connectionCalls.mcpMethod),
            )
          : undefined,
      ),
    )
    .orderBy(
      asc(connectionCalls.spaceId),
      asc(exchangesOf ? connectionCalls.createdAt : connectionCalls.id),
    )
    .limit(1)
    .as("oldest_call");
  const [row] = await db
    .select({
      since: sql<Date | null>`min(${oldest.createdAt})`.mapWith(connectionCalls.createdAt),
    })
    .from(spaces)
    .innerJoinLateral(oldest, sql`true`)
    .where(and(eq(spaces.orgId, orgId), inArray(spaces.id, [...spaceIds])));
  return row?.since ?? null;
}

export interface UnusedAccess {
  /** {@link recordsCalls}: when false, the two lists are empty and say nothing. */
  calls_recorded: boolean;
  /** The window the answer covers: how long the journal keeps a call. */
  retention_days: number;
  /** The oldest row kept for the spaces read; NULL when no call was ever recorded there. */
  calls_recorded_since: string | null;
  /**
   * The integration's oldest MCP exchange recorded with its method: from then on a tool call carries
   * its tool. NULL when none is.
   */
  tools_recorded_since: string | null;
  /** The distinct agents judged: active in the spaces read, not by derivation alone, declaring it. */
  declaring_agents: number;
  /** The kept calls of runs since deleted: an agent of either list may have made them. */
  unattributed_calls: number;
  agents_without_call: { spaceId: string; agent_package_id: string; name: string }[];
  /**
   * Agents that did call it, with the tools they select and no recorded call named. One whose calls
   * do not all name their tool is left out: recorded before tools were, or request by request
   * (a local server behind the MITM listener, `api_call`), it may have used any of them.
   */
  agents_with_unused_tools: {
    spaceId: string;
    agent_package_id: string;
    name: string;
    tools: string[];
  }[];
}

/**
 * The tools of an explicit selection whose use the journal would name: `api_call` / `api_upload`
 * are recorded as plain HTTP, a name out of bounds as none. "All tools" lists none.
 */
function namedSelection(tools: readonly string[] | string | undefined): string[] {
  if (!Array.isArray(tools)) return [];
  return [...new Set(tools)].filter(
    (name) => !isReservedBody(name) && observedToolNameSchema.safeParse(name).success,
  );
}

/**
 * Per space of `scope`, the agents active there whose definition a launch without a version runs
 * declares the integration, and what of that access no call kept in the journal has used. An agent a
 * personal space only derives from a team is judged in the team space, where the access is given.
 */
export async function readUnusedAccess(
  scope: SpacesScope,
  integrationId: string,
): Promise<UnusedAccess> {
  const { orgId, spaceIds } = scope;
  const [agents, since, used] = await Promise.all([
    listActivePackages(orgId, spaceIds, "agent", { derived: false }),
    recordedSince(scope),
    db
      .select({
        spaceId: connectionCalls.spaceId,
        agentId: runs.packageId,
        toolName: connectionCalls.toolName,
        calls: sql<number>`count(*) FILTER (WHERE ${isCall()})`.mapWith(Number),
        unattributed:
          sql<number>`count(*) FILTER (WHERE ${isCall()} AND ${connectionCalls.runId} IS NOT NULL AND ${runs.id} IS NULL)`.mapWith(
            Number,
          ),
        namedSince:
          sql<Date | null>`min(${connectionCalls.createdAt}) FILTER (WHERE ${connectionCalls.mcpMethod} IS NOT NULL)`.mapWith(
            connectionCalls.createdAt,
          ),
      })
      .from(connectionCalls)
      .leftJoin(runs, callRun())
      .where(
        and(
          eq(connectionCalls.orgId, orgId),
          inArray(connectionCalls.spaceId, [...spaceIds]),
          eq(connectionCalls.integrationId, integrationId),
          gte(connectionCalls.createdAt, callsKeptSince()),
        ),
      )
      .groupBy(connectionCalls.spaceId, runs.packageId, connectionCalls.toolName),
  ]);
  const manifests = await selectorlessLaunchManifests(agents);
  const recorded = recordsCalls(integrationId);

  let toolsSince: Date | null = null;
  let unattributed = 0;
  const toolsUsed = new Map<string, Set<string | null>>();
  const keyOf = (spaceId: string, agentId: string) => `${spaceId} ${agentId}`;
  for (const row of used) {
    if (row.namedSince && (!toolsSince || row.namedSince < toolsSince)) toolsSince = row.namedSince;
    unattributed += row.unattributed;
    if (!row.agentId || !row.calls) continue;
    const key = keyOf(row.spaceId, row.agentId);
    toolsUsed.set(key, (toolsUsed.get(key) ?? new Set()).add(row.toolName));
  }

  const withoutCall: UnusedAccess["agents_without_call"] = [];
  const withUnusedTools: UnusedAccess["agents_with_unused_tools"] = [];
  let declaring = 0;
  for (const [i, agent] of agents.entries()) {
    const entry = parseManifestIntegrations(manifests[i]!).find((e) => e.id === integrationId);
    if (!entry) continue;
    declaring += 1;
    if (!recorded) continue;
    const selected = namedSelection(entry.tools);
    for (const spaceId of agent.spaceIds) {
      const row = { spaceId, agent_package_id: agent.id, name: getPackageDisplayName(agent) };
      const called = toolsUsed.get(keyOf(spaceId, agent.id));
      if (!called) {
        withoutCall.push(row);
        continue;
      }
      if (called.has(null)) continue;
      const tools = selected.filter((name) => !called.has(name));
      if (tools.length) withUnusedTools.push({ ...row, tools });
    }
  }
  return {
    calls_recorded: recorded,
    retention_days: getEnv().CONNECTION_CALLS_RETENTION_DAYS,
    calls_recorded_since: since?.toISOString() ?? null,
    tools_recorded_since: toolsSince?.toISOString() ?? null,
    declaring_agents: declaring,
    unattributed_calls: unattributed,
    agents_without_call: withoutCall,
    agents_with_unused_tools: withUnusedTools,
  };
}
