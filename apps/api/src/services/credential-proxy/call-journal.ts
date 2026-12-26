// SPDX-License-Identifier: Apache-2.0

/**
 * The writers of the call journal (`connection_calls`, described on the table).
 * {@link recordConnectionCalls} is best-effort like `recordAudit`: a fault is logged and swallowed,
 * so a proxied call never depends on the journal; its callers hand the promise to `trackAudit`
 * (`services/audit.ts`), off their response path, and graceful shutdown drains it.
 * {@link insertConnectionCalls} throws: the sidecar's journal route answers a fault with a 500, so
 * the sidecar retries the batch.
 */

import type { Context } from "hono";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { connectionCalls, integrationConnections } from "@appstrate/db/schema";
import { toPgSafe } from "@appstrate/db/pg-safe";
import { getErrorMessage } from "@appstrate/core/errors";
import { actorFromIds, type Actor } from "../../lib/actor.ts";
import { dispatchOrigin } from "../../lib/internal-dispatch.ts";
import { issuingRun } from "../../lib/run-bearer.ts";
import { logger } from "../../lib/logger.ts";
import type { AppEnv } from "../../types/index.ts";
import { messageSessionOf } from "../chat-messages/is-chat-message.ts";

// Caps on the text a caller writes.
const MAX_METHOD_LENGTH = 16;
const MAX_HOST_LENGTH = 255;

/** The JSON-RPC message an MCP exchange carried, as the journal records it. */
export interface JournaledMcpMessage {
  method: string;
  /** Set on a `tools/call`, and only on it (`connection_calls_tool_on_tools_call`). */
  tool?: {
    /** The tool as its server names it; NULL when `observedToolNameSchema` refuses the name. */
    name: string | null;
    /** Whether the tool failed; NULL when no answer was read. */
    error: boolean | null;
  };
}

export interface ConnectionCall {
  orgId: string;
  spaceId: string;
  /** NULL when the integration binds no connection (unauthenticated, AFPS §7.2): no owner either. */
  connectionId: string | null;
  integrationId: string;
  /** Who acted; under an API key, the principal acting through it. */
  actor: Actor;
  apiKeyId: string | null;
  authMethod: string;
  /** The run the call belongs to: named with `X-Run-Id`, its issuer, or whose sidecar reported it. */
  runId: string | null;
  /** The conversation whose message issued the call; with a `runId`, the run settles it. */
  chatSessionId: string | null;
  method: string;
  /**
   * The target's host as its template names it (`templateHost`): a `{{field}}` as written, never
   * a decrypted value. NULL for an operation of a local MCP server, whose upstream is not seen.
   */
  host: string | null;
  /** The upstream's HTTP status as a string, or the proxy's own problem code. */
  outcome: string;
  durationMs: number;
  /** Absent for a plain HTTP call. */
  mcp?: JournaledMcpMessage;
  /** The model's tool call the call was made for, set only with a `runId`; absent when not known. */
  toolCallId?: string | null;
  /** The platform request that made the call; NULL for a call a run's sidecar reported. */
  requestId: string | null;
  /** When the call started. */
  calledAt: Date;
  /** The call's identity: minted by the sidecar for a run's call, else by the writer. */
  callId?: string;
}

/** Who called, as the journal records it: read from the request by {@link proxyCaller} alone. */
export type ProxyCaller = Pick<
  ConnectionCall,
  "apiKeyId" | "authMethod" | "runId" | "chatSessionId" | "toolCallId"
> & {
  /** A platform request always has its Request-Id: only a sidecar-reported row has none. */
  requestId: string;
};

/**
 * The caller of a proxied call or MCP operation, from its request. A call naming a run
 * (`namedRunId`), or issued by one, names the run alone: {@link insertConnectionCalls} adds the
 * conversation the run is a message of.
 */
export function proxyCaller(c: Context<AppEnv>, namedRunId: string | null): ProxyCaller {
  const issuer = namedRunId === null ? issuingRun(c) : null;
  const runId = namedRunId ?? issuer?.id ?? null;
  return {
    apiKeyId: c.get("apiKeyId") || null,
    authMethod: c.get("authMethod"),
    requestId: c.get("requestId"),
    runId,
    chatSessionId: null,
    toolCallId: issuer ? (dispatchOrigin(c)?.toolCallId ?? null) : null,
  };
}

/** The owner of each connection the rows name, by id; a batch is one organization's. */
async function connectionOwners(rows: readonly ConnectionCall[]): Promise<Map<string, Actor>> {
  const named = rows.filter((row) => row.connectionId !== null);
  const owners = new Map<string, Actor>();
  if (named.length === 0) return owners;
  const found = await db
    .select({
      id: integrationConnections.id,
      userId: integrationConnections.userId,
      endUserId: integrationConnections.endUserId,
    })
    .from(integrationConnections)
    .where(
      and(
        inArray(integrationConnections.id, [...new Set(named.map((row) => row.connectionId!))]),
        eq(integrationConnections.orgId, named[0]!.orgId),
      ),
    );
  for (const connection of found) {
    const owner = actorFromIds(connection.userId, connection.endUserId);
    if (owner) owners.set(connection.id, owner);
  }
  return owners;
}

/**
 * Writes the rows in one statement, in their order (the `id` sequence follows it). Throws on a
 * database fault.
 */
export async function insertConnectionCalls(rows: readonly ConnectionCall[]): Promise<void> {
  const owners = await connectionOwners(rows);
  await db
    .insert(connectionCalls)
    .values(
      rows.map((row) => {
        const owner = row.connectionId ? owners.get(row.connectionId) : null;
        return {
          orgId: row.orgId,
          spaceId: row.spaceId,
          connectionId: row.connectionId,
          integrationId: row.integrationId,
          ownerType: owner?.type ?? null,
          ownerId: owner?.id ?? null,
          actorType: row.actor.type,
          actorId: row.actor.id,
          apiKeyId: row.apiKeyId,
          authMethod: row.authMethod,
          runId: row.runId,
          chatSessionId: row.runId ? messageSessionOf(row.runId, row.orgId) : row.chatSessionId,
          method: row.method.slice(0, MAX_METHOD_LENGTH),
          host: row.host?.slice(0, MAX_HOST_LENGTH) ?? null,
          outcome: row.outcome,
          // A wall-clock difference: a clock stepped back mid-call reads negative.
          durationMs: Math.max(row.durationMs, 0),
          mcpMethod: row.mcp?.method ?? null,
          toolName: row.mcp?.tool?.name ?? null,
          toolError: row.mcp?.tool?.error ?? null,
          // As the transcript stores it, so the two ids match.
          toolCallId: toPgSafe(row.toolCallId ?? null),
          requestId: row.requestId,
          calledAt: row.calledAt,
          callId: row.callId ?? Bun.randomUUIDv7(),
        };
      }),
    )
    // A sidecar batch sent twice (its retry) is stored once: `(run_id, call_id)` is unique. The
    // index is partial, so the conflict target repeats its predicate or Postgres matches none.
    .onConflictDoNothing({
      target: [connectionCalls.runId, connectionCalls.callId],
      where: sql`${connectionCalls.callId} IS NOT NULL`,
    });
}

/** {@link insertConnectionCalls} that never throws: a database fault is logged and the rows are lost. */
export async function recordConnectionCalls(rows: readonly ConnectionCall[]): Promise<void> {
  try {
    await insertConnectionCalls(rows);
  } catch (err) {
    logger.error("recordConnectionCalls failed (the calls are unaffected)", {
      records: rows.length,
      integrationIds: [...new Set(rows.map((row) => row.integrationId))],
      requestIds: [...new Set(rows.map((row) => row.requestId).filter((id) => id !== null))],
      error: getErrorMessage(err),
    });
  }
}

/** A run with no actor journals no connection call: the row would name nobody. */
export function warnRunCallsNotJournaled(runId: string, records: number): void {
  logger.warn("integration calls not journaled — the run has no actor", { runId, records });
}
