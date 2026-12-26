// SPDX-License-Identifier: Apache-2.0

/**
 * The reads of the credential proxy's call journal, mounted by the routers that own their paths:
 * the connection's owner (`GET /api/me/connections/{connectionId}/calls`, `routes/me.ts`), and the
 * governor of one space (`/api/integrations/…`, `routes/integrations.ts`) or of every space where
 * they hold `integrations:configure` (`/api/orgs/{orgId}/integrations/…`,
 * `routes/cross-space-reads.ts`): the calls, an integration's usage, its unused access.
 */

import type { Context } from "hono";
import { z } from "zod";
import type { ListEnvelope } from "@appstrate/shared-types";
import type { AppEnv } from "../types/index.ts";
import { getActor } from "../lib/actor.ts";
import { CALL_ORIGINS } from "../lib/call-origin.ts";
import { connectionPrincipal } from "../lib/connection-principal.ts";
import { notFound } from "../lib/errors.ts";
import { messageReader } from "../lib/named-run.ts";
import type { SpaceGrant } from "../lib/permissions.ts";
import { parseListLimit, parseStrictQuery } from "@appstrate/core/list-query";
import { setCursorLinkHeader } from "../lib/pagination-link.ts";
import {
  closedSet,
  instant,
  packageIdFilter,
  parseEmptyQuery,
  parseSpaceIdFilter,
} from "../lib/list-query.ts";
import { ianaTimeZone } from "../lib/time-zone.ts";
import {
  listOwnConnectionCalls,
  listSpaceConnectionCalls,
  type CallReader,
  type ConnectionCallFilters,
  type ConnectionCallPage,
  type ConnectionCallView,
  type SpaceCallFilters,
} from "../services/connection-calls.ts";
import { readConnectionUsage, readUnusedAccess } from "../services/connection-usage.ts";
import { observedToolNameSchema } from "@appstrate/core/sidecar-types";

const PAGE = { defaultLimit: 50, maxLimit: 200 };

/** The longest period one usage answer covers: it carries an entry per day. */
const MAX_USAGE_DAYS = 366;

// Every query is strict: an unknown or misspelled filter is a 400, never a silently widened journal.
const callFilterShape = {
  actor_id: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  start_date: instant.optional(),
  end_date: instant.optional(),
};
const spaceCallFilterShape = {
  ...callFilterShape,
  connection_id: z.uuid().optional(),
  tool_name: observedToolNameSchema.optional(),
  agent_package_id: packageIdFilter,
  origin: closedSet(CALL_ORIGINS),
  failed: closedSet(["true"]),
  // Checked by `parseSpaceIdFilter`.
  spaceId: z.string().optional(),
};
const pageShape = {
  // A row id: a positive integer within the safe range.
  startingAfter: z
    .string()
    .regex(/^[1-9]\d{0,14}$/)
    .optional(),
  // Checked by `parseListLimit`.
  limit: z.string().optional(),
};
const ownCallsQuerySchema = z.object({ ...callFilterShape, ...pageShape }).strict();
const spaceCallsQuerySchema = z
  .object({
    ...spaceCallFilterShape,
    ...pageShape,
    integration_package_id: packageIdFilter,
    tool_call_id: z.string().min(1).optional(),
  })
  .strict();
const usageQuerySchema = z
  .object({
    ...spaceCallFilterShape,
    start_date: instant,
    end_date: instant.default(() => new Date().toISOString()),
    timezone: ianaTimeZone,
  })
  .strict()
  .superRefine(({ start_date, end_date }, ctx) => {
    const span = Date.parse(end_date) - Date.parse(start_date);
    if (span < 0) {
      ctx.addIssue({ code: "custom", path: ["start_date"], message: "must not follow end_date" });
    } else if (span > MAX_USAGE_DAYS * 86_400_000) {
      ctx.addIssue({
        code: "custom",
        path: ["start_date"],
        message: `must be within ${MAX_USAGE_DAYS} days of end_date`,
      });
    }
  });

function readFilters(query: z.infer<typeof ownCallsQuerySchema>): ConnectionCallFilters {
  return {
    actorId: query.actor_id,
    runId: query.runId,
    startDate: query.start_date ? new Date(query.start_date) : undefined,
    endDate: query.end_date ? new Date(query.end_date) : undefined,
  };
}

function readSpaceFilters(
  query: Omit<z.infer<typeof spaceCallsQuerySchema>, keyof typeof pageShape>,
): SpaceCallFilters {
  return {
    ...readFilters(query),
    connectionId: query.connection_id?.toLowerCase(),
    toolName: query.tool_name,
    agentId: query.agent_package_id,
    origin: query.origin,
    failed: query.failed && true,
  };
}

/** Who reads, over the spaces `?spaceId=` keeps: one outside its reach is no space, never a refusal. */
async function callReader(
  c: Context<AppEnv>,
  orgId: string,
  grants: readonly SpaceGrant[],
  spaceId: string | undefined,
): Promise<CallReader> {
  const picked = parseSpaceIdFilter(spaceId);
  return {
    orgId,
    grants: picked ? grants.filter((grant) => picked.includes(grant.spaceId)) : grants,
    actor: getActor(c),
    messages: await messageReader(c, orgId),
  };
}

function readPage(c: Context<AppEnv>, query: { startingAfter?: string }): ConnectionCallPage {
  return {
    limit: parseListLimit(c, PAGE),
    startingAfter: query.startingAfter ? Number(query.startingAfter) : undefined,
  };
}

function send(c: Context<AppEnv>, result: ListEnvelope<ConnectionCallView>) {
  const lastId = result.data.at(-1)?.id;
  setCursorLinkHeader({
    c,
    hasMore: result.hasMore,
    lastId: lastId === undefined ? undefined : String(lastId),
  });
  return c.json(result);
}

/**
 * `GET /api/me/connections/:connectionId/calls`: every call made with a connection the caller
 * owns. Authorized by ownership inside the credential's binding, as the sibling
 * `/api/me/connections/:connectionId/*` routes are; anything else is a 404.
 */
export async function serveOwnConnectionCalls(c: Context<AppEnv>): Promise<Response> {
  const connectionId = c.req.param("connectionId")!;
  const missing = () => notFound(`Connection '${connectionId}' not found`);
  // The id hits a `uuid` column: a non-UUID would raise PG `22P02` and surface as a 500.
  if (!z.uuid().safeParse(connectionId).success) throw missing();
  const query = parseStrictQuery(c, ownCallsQuerySchema);
  const result = await listOwnConnectionCalls(
    connectionPrincipal(c),
    connectionId.toLowerCase(),
    readFilters(query),
    readPage(c, query),
  );
  if (!result) throw missing();
  return send(c, result);
}

/** Every call made in the spaces of `grants`, whatever the connection. */
export async function respondSpaceConnectionCalls(
  c: Context<AppEnv>,
  orgId: string,
  grants: readonly SpaceGrant[],
): Promise<Response> {
  const query = parseStrictQuery(c, spaceCallsQuerySchema);
  const filters = {
    ...readSpaceFilters(query),
    integrationId: query.integration_package_id,
    toolCallId: query.tool_call_id,
  };
  const reader = await callReader(c, orgId, grants, query.spaceId);
  return send(c, await listSpaceConnectionCalls(reader, filters, readPage(c, query)));
}

/** What the calls of `integrationId` made in the spaces of `grants` add up to over a period. */
export async function respondConnectionUsage(
  c: Context<AppEnv>,
  orgId: string,
  grants: readonly SpaceGrant[],
  integrationId: string,
): Promise<Response> {
  const query = parseStrictQuery(c, usageQuerySchema);
  return c.json(
    await readConnectionUsage(
      await callReader(c, orgId, grants, query.spaceId),
      { ...readSpaceFilters(query), integrationId },
      {
        start: new Date(query.start_date),
        end: new Date(query.end_date),
        timezone: query.timezone,
      },
    ),
  );
}

/** The access to `integrationId` no kept call has used, in the spaces of `grants`. */
export async function respondUnusedAccess(
  c: Context<AppEnv>,
  orgId: string,
  grants: readonly SpaceGrant[],
  integrationId: string,
): Promise<Response> {
  parseEmptyQuery(c);
  const scope = { orgId, spaceIds: grants.map((g) => g.spaceId) };
  return c.json(await readUnusedAccess(scope, integrationId));
}
