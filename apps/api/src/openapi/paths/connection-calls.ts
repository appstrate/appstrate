// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS } from "../headers.ts";

/**
 * OpenAPI paths for the credential proxy's call journal: its owner door
 * (`/api/me/connections/{connectionId}/calls`) and its space door (`/api/integrations/calls`).
 */

const connectionCallSchema = {
  type: "object",
  description:
    "One call or MCP operation the credential proxy dispatched (so it may have reached its " +
    "upstream) outside a run or for a remote run, with or without a " +
    "connection's credential. The journal outlives what it describes: every id is a plain value " +
    "and may name a connection, space, run, key or principal that no longer exists.",
  required: [
    "id",
    "createdAt",
    "spaceId",
    "connection_id",
    "integration_package_id",
    "owner_type",
    "owner_id",
    "actor_type",
    "actor_id",
    "apiKeyId",
    "auth_method",
    "runId",
    "chat_session_id",
    "method",
    "host",
    "outcome",
    "duration_ms",
    "mcp_method",
    "tool_name",
    "tool_error",
    "request_id",
    "called_at",
    "call_id",
  ],
  properties: {
    id: { type: "integer", description: "Monotonic row id; the pagination cursor." },
    createdAt: {
      type: "string",
      format: "date-time",
      description:
        "When the row was written. For a call a run's sidecar reported this is later than the call: read `called_at`.",
    },
    spaceId: { type: "string", description: "The space the call was made in." },
    connection_id: {
      type: ["string", "null"],
      format: "uuid",
      description:
        "The connection the call used; null when the integration binds none (unauthenticated, " +
        "AFPS §7.2), and then `owner_type` and `owner_id` are null too.",
    },
    integration_package_id: { type: "string", description: "The integration (`@scope/name`)." },
    owner_type: {
      type: ["string", "null"],
      enum: ["user", "end_user", null],
      description:
        "The connection's owner when the call was made; null when it was gone by then, or when " +
        "the call used no connection.",
    },
    owner_id: { type: ["string", "null"] },
    actor_type: {
      type: "string",
      enum: ["user", "end_user"],
      description: "Who acted. Under an API key, the principal acting through it.",
    },
    actor_id: { type: "string" },
    apiKeyId: {
      type: ["string", "null"],
      description: "The API key the actor acted through, if any.",
    },
    auth_method: {
      type: "string",
      description:
        "How the caller authenticated, as the platform's authentication strategies name it: `api_key`, " +
        "`session`, an OAuth token kind (`oauth2-instance`, `oauth2-dashboard`, `oauth2-end-user`), " +
        "`chat-loopback` for the chat's own calls; `run_token` for a call a platform run's sidecar made. " +
        "An open set: a module may add strategies, so a client treats an unknown value as opaque.",
    },
    runId: {
      type: ["string", "null"],
      description:
        "The run whose sidecar made the call, or the run the call declared (`X-Run-Id`), if any.",
    },
    chat_session_id: {
      type: ["string", "null"],
      description:
        "The chat conversation that issued the call, if any. Null when the call declared a run " +
        "(at most one of `runId` and `chat_session_id` is set), and on calls recorded before " +
        "the conversation was journaled.",
    },
    method: { type: "string", description: "The call's HTTP method." },
    host: {
      type: ["string", "null"],
      description:
        "The target's host as the caller wrote it, before substitution: a `{{field}}` placeholder " +
        "is kept as written, never its value. `<templated>` or `<unparseable>` when the target " +
        "names no readable host. Null for a `tools/call` of a local MCP server a run's sidecar " +
        "answered without seeing its upstream requests (an env- or files-delivery integration, " +
        "or one with no credential).",
    },
    outcome: {
      type: "string",
      description:
        "The upstream's HTTP status (`200`, `404`, …), or the proxy's own problem code when the " +
        "proxy answered itself (`unauthorized_target`, `upstream_timeout`, …). It is the exchange's: " +
        "a tool that failed answers `200`, and `tool_error` says so.",
    },
    duration_ms: { type: "integer", minimum: 0 },
    mcp_method: {
      type: ["string", "null"],
      description:
        "The JSON-RPC method of an MCP exchange (`tools/call`, `tools/list`, `initialize`, …). " +
        "Null for a plain HTTP call, and on calls recorded before the method was journaled.",
    },
    tool_name: {
      type: ["string", "null"],
      description:
        "The tool a `tools/call` named, as its server names it. Null on any other call, and when " +
        "the name is out of bounds.",
    },
    tool_error: {
      type: ["boolean", "null"],
      description:
        "Whether the tool of a `tools/call` failed: true when its server answered with an " +
        "`isError` result or a JSON-RPC error, false for a clean result. Null on any other call, " +
        "when no answer was read (`outcome` says why), and on an exchange the client sent again, " +
        "whose later row carries the answer.",
    },
    request_id: {
      type: ["string", "null"],
      description:
        "The `Request-Id` of the platform request that made the call; null for a call reported by a run's sidecar.",
    },
    called_at: {
      type: ["string", "null"],
      format: "date-time",
      description: "When the call started. Null when not recorded.",
    },
    call_id: {
      type: ["string", "null"],
      format: "uuid",
      description: "The call's identity (UUID). Null when not recorded.",
    },
  },
} as const;

const filterParameters = [
  {
    name: "actor_id",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Only the calls this principal made.",
  },
  {
    name: "runId",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Only the calls that declared this run.",
  },
  {
    name: "start_date",
    in: "query",
    required: false,
    schema: { type: "string", format: "date-time" },
    description:
      "Only the calls recorded at or after this instant (`createdAt`; ISO 8601 with an offset).",
  },
  {
    name: "end_date",
    in: "query",
    required: false,
    schema: { type: "string", format: "date-time" },
    description:
      "Only the calls recorded at or before this instant (`createdAt`; ISO 8601 with an offset).",
  },
  {
    name: "limit",
    in: "query",
    required: false,
    schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
  },
  {
    name: "startingAfter",
    in: "query",
    required: false,
    schema: { type: "string", pattern: "^[1-9][0-9]{0,14}$" },
    description:
      "Cursor: the `id` of the last call of the previous page. Follow the RFC 5988 " +
      '`Link: <…>; rel="next"` response header instead of building it by hand.',
  },
] as const;

const PAGINATION =
  "Newest first by `id`, the order rows were recorded in (a run's sidecar reports its calls in batches, so " +
  "it can differ slightly from `called_at`), keyset-paginated on `id`: the `Link` header names the next page. An unknown " +
  "query parameter is a 400, never an ignored filter. Rate-limited to 60/min.";

/** A call of one connection: the owner door lists no call without a connection. */
const ownConnectionCallSchema = {
  allOf: [
    connectionCallSchema,
    {
      type: "object",
      properties: {
        connection_id: {
          type: "string",
          format: "uuid",
          description: "The connection the call used: never null here, the caller owns it.",
        },
      },
    },
  ],
} as const;

const callsPage = <Item>(item: Item) =>
  ({
    description: "A page of calls, newest first.",
    headers: { ...STD_RESPONSE_HEADERS, Link: { $ref: "#/components/headers/Link" } },
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["object", "data", "hasMore"],
          properties: {
            object: { type: "string", enum: ["list"] },
            data: { type: "array", items: item },
            hasMore: { type: "boolean" },
          },
        },
      },
    },
  }) as const;

export const connectionCallsPaths = {
  "/api/me/connections/{connectionId}/calls": {
    get: {
      operationId: "listMyConnectionCalls",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "The credential proxy's calls made with one of the caller's connections",
      description:
        "Every call the credential proxy (`/api/credential-proxy/proxy`, `/api/credential-proxy/tools` " +
        "and `/tools/call`, and the MCP exchanges of `POST /api/integrations/{packageId}/discover`) " +
        "made with a connection the caller owns, whoever made it and from whichever space: a " +
        "colleague using a connection shared into a space, a run, an API key. One row per call " +
        "or MCP operation dispatched to the upstream, and so may have sent the credential, " +
        "successful or not; `connection_id` is never null here. Authorized by ownership, capped by a delegated " +
        "credential's `integrations:read` ceiling. A delegated or end-user credential reads " +
        "inside its bound organization (and space, when it pins one) only. Ownership is read on " +
        "the connection itself: once it is deleted this route answers 404, and its calls remain " +
        "listed by `GET /api/integrations/calls` in the spaces they were made in. " +
        PAGINATION,
      parameters: [
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        ...filterParameters,
      ],
      responses: {
        "200": callsPage(ownConnectionCallSchema),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description: "The credential's scope ceiling lacks `integrations:read`.",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "The id is not a UUID, names no connection (a deleted one included), names one the " +
            "caller does not own, or names one outside a bound credential's organization (and space).",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/integrations/calls": {
    get: {
      operationId: "listConnectionCalls",
      tags: ["Integrations"],
      summary: "The credential proxy's calls made in the current space",
      description:
        "Every call the credential proxy (`/api/credential-proxy/proxy`, `/api/credential-proxy/tools` and " +
        "`/tools/call`, and the MCP exchanges of `POST /api/integrations/{packageId}/discover`), and " +
        "every direct MCP operation toward an unauthenticated integration's server, made in the current " +
        "space, whatever the connection and whoever owns it: who used which connection, against " +
        "which host, with what outcome. One row per call or MCP operation dispatched to an " +
        "upstream (and so may have reached it), with or without a credential " +
        "(`connection_id` null when the integration binds no connection), successful or not. Requires `integrations:configure`, the permission that " +
        "governs which credential the space resolves to; it is session-only, so no API key " +
        "reads this journal. Calls made in another space are never listed, including those made " +
        "with a connection shared into both. " +
        PAGINATION,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        {
          name: "connection_id",
          in: "query",
          required: false,
          schema: { type: "string", format: "uuid" },
          description: "Only the calls made with this connection.",
        },
        ...filterParameters,
      ],
      responses: {
        "200": callsPage(connectionCallSchema),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
} as const;
