// SPDX-License-Identifier: Apache-2.0

import { RESOURCE_TYPES } from "@appstrate/shared-types";

/**
 * Shared documentation snippet for the SSE `id:` field. Each frame
 * carries an `id` of the form `${subId}:${monotonic}` where `subId` is
 * a fresh UUID-suffixed identifier per connection. Ids are GLOBALLY
 * unique across reconnects (the prefix changes), so client-side
 * deduplication on `id` is safe. Server-side replay on reconnect is
 * NOT implemented — `Last-Event-ID` is logged for observability and
 * the client lands on the live tail of events. The id format is stable
 * but opaque; clients should treat it as a deduplication key, not parse it.
 */
const SSE_ID_FIELD_DESCRIPTION =
  "Each SSE frame carries an `id:` field of the form `${subscriberId}:${monotonic}`. " +
  "Ids are globally unique across reconnects (each new EventSource gets a fresh subscriberId). " +
  "Client-side dedup on `id` is safe. Server-side replay via `Last-Event-ID` is NOT implemented — " +
  "reconnect lands on the live tail; missed events are not replayed.";

/**
 * Shared documentation snippet for the optional `channels` subscription
 * filter. Server-side filtering: a stream that does not declare a channel
 * never has those frames serialized for it. Omitting the parameter keeps the
 * historical "everything" behaviour so existing clients are unaffected.
 */
const SSE_CHANNELS_DESCRIPTION =
  "\n\nChannel selection: pass `channels=` with a comma-separated subset " +
  "(e.g. `channels=run_update,connection_update`) to receive only those frames. " +
  "The filter is applied server-side before serialization. Omit it to receive every channel the caller may receive. " +
  "Note that dropping `run_log` is what keeps a dashboard-wide stream off the per-log firehose.";

/**
 * Shared documentation snippet for the run-read scoping of the three run
 * channels. Same rule as the REST run routes (RBAC spec §3.4), applied frame
 * by frame instead of row by row.
 */
const SSE_RUN_VISIBILITY_DESCRIPTION =
  "\n\nRun visibility: `run_update`, `run_log` and `run_metric` carry only the runs the caller " +
  "may read — every run in the space with `runs:read-all`, otherwise the runs the caller launched. " +
  "The single-run stream refuses a run the caller may not read with 404, the same answer as " +
  "`GET /api/runs/{id}`.";

/** Each channel asks what the HTTP route reading its rows asks (RBAC spec §7.1). */
const SSE_CHANNEL_ACCESS_DESCRIPTION =
  "\n\nChannel access: `run_update`, `run_log` and `run_metric` need `runs:read` or `runs:read-all` " +
  "in the space (for an API key, among its scopes). `chat_session_update` needs `chat:read` in the space, " +
  "as every chat route does; an API key never holds it. `connection_update` carries only the " +
  "caller's own rows — those of the stream's space, and the org-scoped ones of its org (`spaceId: null`) — " +
  "a session always receives it, an API key needs `integrations:read`. A channel the " +
  "caller may not receive is dropped from the subscription; the stream is refused with 403 only when " +
  "none of the requested channels (every channel, when `channels` is omitted) remains.";

/** `data` of a `resource_change` frame — `resourceChangeEventSchema` of `@appstrate/shared-types`. */
const RESOURCE_CHANGE_EVENT_SCHEMA = {
  type: "object",
  description:
    "`data` of a `resource_change` frame on `GET /api/realtime/changes`: a change HINT, not the resource's state. One committed statement wrote resources of `type`; every read of that type may have moved, and the client re-reads it through the API, whose permissions decide what it sees. A statement on a table describing an aspect of a resource (a connection's shares) is an `update` of that resource whatever its own operation. Carries the `orgId` of the organization the resources belong to, and no space or user id.",
  required: ["type", "orgId", "op", "ids"],
  additionalProperties: false,
  properties: {
    type: { type: "string", enum: Object.keys(RESOURCE_TYPES) },
    orgId: {
      type: "string",
      description:
        "The organization the resources belong to: a read scoped to another organization (its `X-Org-Id`) cannot have moved.",
    },
    op: { type: "string", enum: ["insert", "update", "delete"] },
    ids: {
      type: ["array", "null"],
      items: { type: "string" },
      description:
        "The resources the statement touched. `null` when there were too many to list (more than 100): re-read the type, drop nothing. A `delete` means they are gone.",
    },
  },
} as const;

/** `data` of a `request_done` frame — `requestDoneEventSchema` of `@appstrate/shared-types`. */
const REQUEST_DONE_EVENT_SCHEMA = {
  type: "object",
  description:
    "`data` of a `request_done` frame on `GET /api/realtime/changes`: the caller's mutating request `requestId` has answered. Sent after the request's writes committed, so every `resource_change` frame they caused reached the stream before it. Announced exactly for the responses carrying `Appstrate-Echo: request_done`.",
  required: ["requestId"],
  additionalProperties: false,
  properties: {
    requestId: {
      type: "string",
      description: "The request's `Request-Id` response header (`req_` prefix).",
    },
  },
} as const;

export const realtimePaths = {
  "/api/realtime/runs": {
    get: {
      operationId: "streamAllRuns",
      "x-appstrate-space": { kind: "target", source: "query", parameter: "spaceId" },
      tags: ["Realtime"],
      summary: "SSE: all run status changes",
      description:
        'Server-Sent Events stream for all run status changes in the org. Supports cookie auth and API key auth via ?token=apst_... query parameter. Each channel reaches only a caller who may receive it; see Channel access below.\n\nEvent format: `event: run_update\\ndata: {"id":"run_...","status":"running","packageId":"@scope/name",...}\\n\\n`\n\nEvent types: `run_update` (status change), `run_log` (log entry), `run_metric` (running cumulative cost + token usage), `connection_update` (INSERT/UPDATE/DELETE on integration_connections, actor-scoped to the caller\'s own rows), `chat_session_update` (a change signal on one of the caller\'s own chat sessions, emitted when the chat module is enabled). Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n' +
        SSE_ID_FIELD_DESCRIPTION +
        SSE_CHANNELS_DESCRIPTION +
        SSE_CHANNEL_ACCESS_DESCRIPTION +
        SSE_RUN_VISIBILITY_DESCRIPTION,
      parameters: [
        { $ref: "#/components/parameters/SseOrgId" },
        { $ref: "#/components/parameters/SseViewAs" },
        { $ref: "#/components/parameters/SseSpaceId" },
        { $ref: "#/components/parameters/SseToken" },
        { $ref: "#/components/parameters/Verbose" },
        { $ref: "#/components/parameters/SseChannels" },
      ],
      responses: {
        "200": {
          description: "SSE stream",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/realtime/runs/{id}": {
    get: {
      operationId: "streamRun",
      "x-appstrate-space": { kind: "target", source: "query", parameter: "spaceId" },
      tags: ["Realtime"],
      summary: "SSE: single run events",
      description:
        "Server-Sent Events stream for run status + log events. Supports cookie auth and API key auth via ?token=apst_... query parameter. The caller must hold `runs:read` or `runs:read-all` in the space (for an API key, among its scopes); without either the stream is refused with 403.\n\nEvent types: `run_update` (status change), `run_log` (log entry), `run_metric` (running cumulative cost + token usage), `connection_update` (INSERT/UPDATE/DELETE on integration_connections, actor-scoped to the caller's own rows). Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n" +
        SSE_ID_FIELD_DESCRIPTION +
        SSE_CHANNELS_DESCRIPTION +
        SSE_RUN_VISIBILITY_DESCRIPTION,
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/SseOrgId" },
        { $ref: "#/components/parameters/SseViewAs" },
        { $ref: "#/components/parameters/SseSpaceId" },
        { $ref: "#/components/parameters/SseToken" },
        { $ref: "#/components/parameters/Verbose" },
        { $ref: "#/components/parameters/SseChannels" },
      ],
      responses: {
        "200": {
          description: "SSE stream",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/realtime/agents/{packageId}/runs": {
    get: {
      operationId: "streamAgentRuns",
      "x-appstrate-space": { kind: "target", source: "query", parameter: "spaceId" },
      tags: ["Realtime"],
      summary: "SSE: agent run changes",
      description:
        "Server-Sent Events stream for run changes for a specific agent. Supports cookie auth and API key auth via ?token=apst_... query parameter. The caller must hold `runs:read` or `runs:read-all` in the space (for an API key, among its scopes); without either the stream is refused with 403.\n\nEvent types: `run_update` (status change), `run_log` (log entry), `run_metric` (running cumulative cost + token usage), `connection_update` (INSERT/UPDATE/DELETE on integration_connections, actor-scoped to the caller's own rows). Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n" +
        SSE_ID_FIELD_DESCRIPTION +
        SSE_CHANNELS_DESCRIPTION +
        SSE_RUN_VISIBILITY_DESCRIPTION,
      parameters: [
        {
          name: "packageId",
          in: "path",
          required: true,
          schema: { type: "string" },
          description: "Agent package ID",
        },
        { $ref: "#/components/parameters/SseOrgId" },
        { $ref: "#/components/parameters/SseViewAs" },
        { $ref: "#/components/parameters/SseSpaceId" },
        { $ref: "#/components/parameters/SseToken" },
        { $ref: "#/components/parameters/Verbose" },
        { $ref: "#/components/parameters/SseChannels" },
      ],
      responses: {
        "200": {
          description: "SSE stream",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/realtime/org": {
    get: {
      operationId: "streamOrgRuns",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Realtime"],
      summary: "SSE: run and chat changes across the organization",
      description:
        "Server-Sent Events stream of the `run_update` and `chat_session_update` frames of every space of one organization the caller reads, for the dashboard's lists spanning spaces. Each frame is the same event, with the same `data`, as on `GET /api/realtime/runs`.\n\n" +
        "Frame access, judged frame by frame against the grant of the frame's OWN space, never a union of grants: a `run_update` reaches the caller when it holds `runs:read` or `runs:read-all` in the run's space, and, without `runs:read-all` there, only for a run the caller launched (a run launched by an end-user reaches `runs:read-all` alone). The grants are those `GET /api/orgs/{orgId}/runs` reads, so the stream never carries a run that list would not show the caller. Another member's personal space is never read; under a role preview the persona's grants apply and the previewer's own personal space is not read either. A `chat_session_update` reaches the session's owner alone, when they hold `chat:read` in a space of the organization.\n\n" +
        "Authorization changes end the stream: a change that can move the caller's grants in the organization (their organization role or membership, a space membership or role, a space created, deleted or whose visibility, default role or owner changed, a custom role's permissions, the personal-space default role) closes it. Reconnect: the grants are read again; frames missed meanwhile are not replayed, re-read the lists.\n\n" +
        "Authentication: the dashboard session cookie only, a member of `orgId`. An API key (`?token=` or a bearer), any `Authorization` header or a request the MCP endpoint dispatches internally is refused with 401, as is a missing session or a non-member. A role preview travels as `view_as` (same grammar and refusals as on the space streams); the `X-View-As` header is refused with `400 invalid_view_as`. Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n" +
        SSE_ID_FIELD_DESCRIPTION,
      parameters: [
        {
          name: "orgId",
          in: "query" as const,
          required: true,
          description: "The organization streamed (EventSource cannot send `X-Org-Id`).",
          schema: { type: "string", format: "uuid" },
        },
        { $ref: "#/components/parameters/SseViewAs" },
        {
          name: "channels",
          in: "query" as const,
          required: false,
          description:
            "Comma-separated subset of `run_update` and `chat_session_update`. Omit to receive both the caller may receive; unknown names are ignored, and when none is recognised the default applies. A channel this stream never carries (`run_log`, `run_metric`, `connection_update`) is never sent: requested alone, the stream is refused with 403.",
          schema: { type: "string", example: "run_update,chat_session_update" },
        },
      ],
      responses: {
        "200": {
          description: "SSE stream",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/realtime/changes": {
    get: {
      operationId: "streamChanges",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Realtime"],
      summary: "SSE: the caller's change feed",
      description:
        "Server-Sent Events stream of change HINTS for the signed-in dashboard user, across every organization they belong to (memberships are followed live: an organization joined or left while the stream is open starts or stops contributing frames, no reconnect needed). Takes no `orgId`, `spaceId` or `channels`: the stream carries exactly two event types.\n\n" +
        "- `resource_change` (data schema: `x-sse-events.resource_change`) — a committed statement wrote resources of `type` in one of the caller's organizations: `insert`, `update` or `delete`, with the ids it touched (`null` past 100). A hint, never the resource's state: re-read through the API, whose permissions decide what the caller sees, A frame about a resource addressed to one user reaches that user alone: a `notification` its recipient, a `connection` its owner (an end-user's connection reaches nobody); a token refresh that leaves a connection as it was emits nothing.\n" +
        "- `request_done` (data schema: `x-sse-events.request_done`) — one of the caller's own mutating requests (a `POST`, `PUT`, `PATCH` or `DELETE` under this session, answered below 400) has answered; `requestId` is its `Request-Id`. Every `resource_change` frame its writes caused was delivered before it. Sent exactly for the responses carrying `Appstrate-Echo: request_done`, to every change feed of that user.\n\n" +
        "Authentication: the dashboard session cookie only. An API key (`?token=` or a bearer) or any `Authorization` header is refused with 401, as is a missing session. A role preview (`view_as` or `X-View-As`) is refused with 400 `view_as_unsupported`: the feed resolves no organization to preview a role in. Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n" +
        SSE_ID_FIELD_DESCRIPTION,
      responses: {
        "200": {
          description: "SSE stream",
          content: {
            "text/event-stream": {
              schema: {
                type: "string",
                // The `data` of each named event, as JSON (one frame per event).
                "x-sse-events": {
                  resource_change: RESOURCE_CHANGE_EVENT_SCHEMA,
                  request_done: REQUEST_DONE_EVENT_SCHEMA,
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
      },
    },
  },
} as const;
