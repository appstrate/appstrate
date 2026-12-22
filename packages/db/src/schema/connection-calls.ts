// SPDX-License-Identifier: Apache-2.0

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  bigserial,
  integer,
  boolean,
  uuid,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";

/**
 * Journal of the upstream calls made for an integration: one row per call or MCP operation that
 * was dispatched to an upstream (and so may have reached it), with or without a credential,
 * whatever its outcome, from the credential proxy or a platform run's sidecar
 * (`POST /internal/integration-calls`). Written by `recordConnectionCalls`
 * (`apps/api/src/services/credential-proxy/call-journal.ts`), best-effort like `recordAudit`.
 *
 * No foreign keys, on any column, for the reason `audit_events` states: the journal outlives the
 * organization, space, connection, run, key and principal it names, so every id here is a plain
 * value that may name a row that no longer exists.
 *
 * `connection_id` is NULL when the integration binds no connection (unauthenticated, AFPS §7.2),
 * and `owner_*` with it (`connection_calls_no_connection_no_owner`). `owner_type` / `owner_id`
 * are the connection's owner when the call was made (`user` / `end_user`), NULL when the
 * connection was gone by then. `actor_type` / `actor_id` are who acted, `api_key_id` the key
 * they acted through, if any.
 *
 * `called_at` is when the call started and `call_id` its identity (a UUID minted where the call was
 * dispatched: the sidecar for a run's call, the platform otherwise); `(run_id, call_id)` is unique,
 * so a batch the sidecar sends twice is stored once. Both are NULL on a row recorded before
 * migration 0118 (never backfilled); `created_at` is when the row was written, which for a
 * sidecar-reported call is later than the call. `request_id` is the `Request-Id` of the platform
 * request that made the call, NULL for a call a run's sidecar reported (the batch's own request
 * is not the call's).
 *
 * `run_id` is the run the call belongs to, `chat_session_id` the conversation whose loopback
 * bearer issued it: at most one of the two (`connection_calls_one_context`).
 *
 * `host` comes from the target as the caller wrote it, before substitution: a `{{field}}`
 * placeholder is stored as written, so the row never holds a decrypted credential value; NULL for
 * an operation of a local MCP server. `outcome` is the upstream's HTTP status as a string, the
 * proxy's (or sidecar's) own failure code when it answered itself after dispatch, or `cancelled`
 * when the caller stopped the call, which is no failure.
 *
 * `mcp_method` is the JSON-RPC method an MCP exchange carried (`tools/call`, `tools/list`,
 * `initialize`…), NULL when the row records none: a plain HTTP call. A `tools/call`, one row however
 * many times its client sends it, also carries `tool_name`, the tool as its server names it (NULL
 * when none in bounds was recorded), and `tool_error`: whether the answer was an `isError` result or
 * a JSON-RPC error, beside the status it came in (a `200`), NULL when no answer was read, `outcome`
 * then saying why.
 *
 * `tool_call_id` is the action of the run (`run_id`) the call was made for: the model's tool call id,
 * as its transcript names it (`transcript_entries`, which alone holds the arguments and the
 * response). NULL when not known: a call outside a run (`connection_calls_tool_call_in_run`), a call
 * reported by a sidecar, a remote runner's call through the HTTP proxy, a row recorded before
 * migration 0141.
 */
export const connectionCalls = pgTable(
  "connection_calls",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    orgId: uuid("org_id").notNull(),
    spaceId: text("space_id").notNull(),
    connectionId: uuid("connection_id"),
    integrationId: text("integration_id").notNull(),
    ownerType: text("owner_type"),
    ownerId: text("owner_id"),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    apiKeyId: text("api_key_id"),
    authMethod: text("auth_method").notNull(),
    runId: text("run_id"),
    chatSessionId: text("chat_session_id"),
    method: text("method").notNull(),
    host: text("host"),
    outcome: text("outcome").notNull(),
    durationMs: integer("duration_ms").notNull(),
    mcpMethod: text("mcp_method"),
    toolName: text("tool_name"),
    toolError: boolean("tool_error"),
    toolCallId: text("tool_call_id"),
    requestId: text("request_id"),
    calledAt: timestamp("called_at", { withTimezone: true }),
    callId: uuid("call_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The reads page on `id DESC`: a space's calls, one connection's, conversation's or run's.
    index("idx_connection_calls_space_id").on(table.spaceId, table.id),
    // The reads of one integration span a period instead, for its totals.
    index("idx_connection_calls_integration").on(
      table.spaceId,
      table.integrationId,
      table.createdAt,
    ),
    index("idx_connection_calls_connection_id").on(table.connectionId, table.id),
    index("idx_connection_calls_chat_session_id")
      .on(table.chatSessionId, table.id)
      .where(sql`${table.chatSessionId} IS NOT NULL`),
    index("idx_connection_calls_run_id")
      .on(table.runId, table.id)
      .where(sql`${table.runId} IS NOT NULL`),
    // A run's call recorded once, whatever the sidecar retries. Partial: a row recorded before
    // migration 0118 carries no `call_id` and stays out of it.
    uniqueIndex("uq_connection_calls_run_call")
      .on(table.runId, table.callId)
      .where(sql`${table.callId} IS NOT NULL`),
    check("connection_calls_one_context", sql`run_id IS NULL OR chat_session_id IS NULL`),
    check("connection_calls_actor_type_valid", sql`actor_type IN ('user', 'end_user')`),
    check(
      "connection_calls_no_connection_no_owner",
      sql`connection_id IS NOT NULL OR (owner_type IS NULL AND owner_id IS NULL)`,
    ),
    check(
      "connection_calls_owner_type_valid",
      sql`owner_type IS NULL OR owner_type IN ('user', 'end_user')`,
    ),
    // `IS NOT DISTINCT FROM`: with a NULL `mcp_method`, `=` is NULL, which a CHECK lets through.
    check(
      "connection_calls_tool_on_tools_call",
      sql`(tool_name IS NULL AND tool_error IS NULL) OR mcp_method IS NOT DISTINCT FROM 'tools/call'`,
    ),
    check("connection_calls_tool_call_in_run", sql`tool_call_id IS NULL OR run_id IS NOT NULL`),
  ],
);
