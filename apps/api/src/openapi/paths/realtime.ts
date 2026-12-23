// SPDX-License-Identifier: Apache-2.0

import { MAX_STREAMS_PER_PRINCIPAL } from "../../lib/realtime-limits.ts";
import { REQUEST_ID_ONLY_HEADERS } from "../headers.ts";
import { problemContent } from "../responses.ts";
import { sseStreamSchema, transcriptStreamSchema, type SseEventName } from "../sse-events.ts";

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
  "The filter is applied server-side before serialization. Omit it to receive every channel the caller may receive.";

/**
 * Shared documentation snippet for the run-read scoping of the three run
 * channels. Same rule as the REST run routes (RBAC spec §3.4), applied frame
 * by frame instead of row by row.
 */
const SSE_RUN_VISIBILITY_DESCRIPTION =
  "\n\nRun visibility: `run_update` and `run_metric` carry only the runs the caller " +
  "may read — every run in the space with `runs:read-all`, otherwise the runs the caller launched. " +
  "The single-run stream refuses a run the caller may not read with 404, the same answer as " +
  "`GET /api/runs/{id}`.";

/** Each channel asks what the HTTP route reading its rows asks (RBAC spec §7.1). */
const SSE_CHANNEL_ACCESS_DESCRIPTION =
  "\n\nChannel access: `run_update` and `run_metric` need `runs:read` or `runs:read-all` " +
  "in the space (for an API key, among its scopes). `chat_session_update` needs `chat:read` in the space, " +
  "as every chat route does; an API key never holds it. `connection_update` carries only the " +
  "caller's own rows — those of the stream's space, and the org-scoped ones of its org (`spaceId: null`) — " +
  "a session always receives it, an API key needs `integrations:read`. A channel the " +
  "caller may not receive is dropped from the subscription; the stream is refused with 403 only when " +
  "none of the requested channels (every channel, when `channels` is omitted) remains.";

/** Every event a space stream can send, each to a caller who may receive its channel. */
const SPACE_STREAM_EVENTS = [
  "run_update",
  "run_metric",
  "connection_update",
  "chat_session_update",
] as const;

/** The refusal of a stream past the per-principal cap (`acquireStreamSlot`, `services/realtime.ts`). */
const TOO_MANY_STREAMS = {
  description: `\`too_many_streams\`: the user (their sessions together) or the API key already holds ${MAX_STREAMS_PER_PRINCIPAL} open realtime streams and followed responses on this server. Close one, or retry after \`Retry-After\`.`,
  headers: {
    ...REQUEST_ID_ONLY_HEADERS,
    "Retry-After": { $ref: "#/components/headers/RetryAfter" },
  },
  content: problemContent,
};

/** The `200` of a stream sending `events` (schemas: `x-sse-events`, Realtime tag). */
function sseStream(events: readonly SseEventName[]) {
  return {
    description: "SSE stream",
    content: { "text/event-stream": { schema: sseStreamSchema(events) } },
  };
}

export const realtimePaths = {
  "/api/realtime/runs": {
    get: {
      // Released as `streamAllRuns` (v1.0.0-beta.75): MCP `invoke_operation` and generated SDKs
      // address it by this id, so it keeps it although the stream is one space's.
      operationId: "streamAllRuns",
      "x-appstrate-space": { kind: "target", source: "query", parameter: "spaceId" },
      tags: ["Realtime"],
      summary: "SSE: every change in one space",
      description:
        'Server-Sent Events stream of every channel of one space (`spaceId`): run status and metrics, connection changes and chat session signals. For the runs of every space of an organization, see `GET /api/orgs/{orgId}/realtime`. Supports cookie auth and API key auth via ?token=apst_... query parameter. Each channel reaches only a caller who may receive it; see Channel access below.\n\nEvent format: `event: run_update\\ndata: {"id":"run_...","status":"running","packageId":"@scope/name",...}\\n\\n`\n\nEvent types: `run_update` (status change), `run_metric` (running cumulative cost + token usage), `connection_update` (INSERT/UPDATE/DELETE on integration_connections, actor-scoped to the caller\'s own rows), `chat_session_update` (a change signal on one of the caller\'s own chat sessions, emitted when the chat module is enabled). The `data` of each: `x-sse-events` of the `200` response. Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n' +
        SSE_ID_FIELD_DESCRIPTION +
        SSE_CHANNELS_DESCRIPTION +
        SSE_CHANNEL_ACCESS_DESCRIPTION +
        SSE_RUN_VISIBILITY_DESCRIPTION,
      parameters: [
        { $ref: "#/components/parameters/SseOrgId" },
        { $ref: "#/components/parameters/SseViewAs" },
        { $ref: "#/components/parameters/SseSpaceId" },
        { $ref: "#/components/parameters/SseToken" },
        { $ref: "#/components/parameters/SseChannels" },
      ],
      responses: {
        "200": sseStream(SPACE_STREAM_EVENTS),
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": TOO_MANY_STREAMS,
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
        "Server-Sent Events stream for one run's status and metrics (its progress is its transcript: `GET /api/realtime/transcript`). Supports cookie auth and API key auth via ?token=apst_... query parameter. The caller must hold `runs:read` or `runs:read-all` in the space (for an API key, among its scopes); without either the stream is refused with 403.\n\nEvent types: `run_update` (status change), `run_metric` (running cumulative cost + token usage), `connection_update` (INSERT/UPDATE/DELETE on integration_connections, actor-scoped to the caller's own rows), `chat_session_update` (a change signal on one of the caller's own chat sessions, emitted when the chat module is enabled). The `data` of each: `x-sse-events` of the `200` response. Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n" +
        SSE_ID_FIELD_DESCRIPTION +
        SSE_CHANNELS_DESCRIPTION +
        SSE_RUN_VISIBILITY_DESCRIPTION,
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/SseOrgId" },
        { $ref: "#/components/parameters/SseViewAs" },
        { $ref: "#/components/parameters/SseSpaceId" },
        { $ref: "#/components/parameters/SseToken" },
        { $ref: "#/components/parameters/SseChannels" },
      ],
      responses: {
        "200": sseStream(SPACE_STREAM_EVENTS),
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": TOO_MANY_STREAMS,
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
        "Server-Sent Events stream for run changes for a specific agent. Supports cookie auth and API key auth via ?token=apst_... query parameter. The caller must hold `runs:read` or `runs:read-all` in the space (for an API key, among its scopes); without either the stream is refused with 403.\n\nEvent types: `run_update` (status change), `run_metric` (running cumulative cost + token usage), `connection_update` (INSERT/UPDATE/DELETE on integration_connections, actor-scoped to the caller's own rows), `chat_session_update` (a change signal on one of the caller's own chat sessions, emitted when the chat module is enabled). The `data` of each: `x-sse-events` of the `200` response. Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n" +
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
        { $ref: "#/components/parameters/SseChannels" },
      ],
      responses: {
        "200": sseStream(SPACE_STREAM_EVENTS),
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": TOO_MANY_STREAMS,
      },
    },
  },
  "/api/orgs/{orgId}/realtime": {
    get: {
      operationId: "streamOrgRuns",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Realtime"],
      summary: "SSE: run and chat changes across the organization",
      description:
        "Server-Sent Events stream of the `run_update` and `chat_session_update` frames of every space of one organization the caller reads, for the dashboard's lists spanning spaces. Each frame is the same event, with the same `data`, as on `GET /api/realtime/runs` (`x-sse-events` of the `200` response).\n\n" +
        "Frame access, judged frame by frame against the grant of the frame's OWN space, never a union of grants: a `run_update` reaches the caller when it holds `runs:read` or `runs:read-all` in the run's space, and, without `runs:read-all` there, only for a run the caller launched (a run launched by an end-user reaches `runs:read-all` alone). The grants are those `GET /api/orgs/{orgId}/runs` reads, so the stream never carries a run that list would not show the caller. Another member's personal space is never read; under a role preview the persona's grants apply and the previewer's own personal space is not read either. A `chat_session_update` reaches the session's owner alone, when they hold `chat:read` in a space of the organization.\n\n" +
        "Authorization changes end the stream: a change that can move the caller's grants in the organization (their organization role or membership, a space membership or role, a space created, deleted or whose visibility, default role or owner changed, a custom role's permissions, the personal-space default role) closes it. So does the sign-out or revocation of the session it was opened with. Reconnect: the grants are read again; frames missed meanwhile are not replayed, re-read the lists.\n\n" +
        "Authentication: the dashboard session cookie only. An API key (`?token=` or a bearer), any `Authorization` header or a request the MCP endpoint dispatches internally is refused with 401, as is a missing session. A signed-in user who is not a member of `orgId` is refused with 403, as on every `/api/orgs/{orgId}/*` route. A role preview travels as `view_as` (same grammar and refusals as on the space streams); the `X-View-As` header is refused with `400 invalid_view_as`. Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n" +
        SSE_ID_FIELD_DESCRIPTION,
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        { $ref: "#/components/parameters/SseViewAs" },
        {
          name: "channels",
          in: "query" as const,
          required: false,
          description:
            "Comma-separated subset of `run_update` and `chat_session_update`. Omit to receive both the caller may receive; unknown names are ignored, and when none is recognised the default applies. A channel this stream never carries (`run_metric`, `connection_update`) is never sent: requested alone, the stream is refused with 403.",
          schema: { type: "string", example: "run_update,chat_session_update" },
        },
      ],
      responses: {
        "200": sseStream(["run_update", "chat_session_update"]),
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "429": TOO_MANY_STREAMS,
      },
    },
  },
  "/api/realtime/transcript": {
    get: {
      operationId: "streamTranscript",
      "x-appstrate-space": { kind: "target", source: "query", parameter: "spaceId" },
      tags: ["Realtime"],
      summary: "SSE: one run's or one conversation's transcript",
      description:
        "Server-Sent Events stream of one transcript: a run's (`runId`) or a conversation's (`chat_session_id`), exactly one of the two. " +
        "The stream sends the stored entries after the client's position, then the message the model is writing, then what comes, in order, with no entry missing or repeated.\n\n" +
        "Events (data schemas: `x-sse-events` of the `200` response):\n" +
        "- `entry` — one stored entry, as `GET /api/runs/{id}/transcript` or `GET /api/orgs/{orgId}/chat/sessions/{id}/transcript` serves it, long values cut except what the assistant wrote (no part carries its provider's signature; `turn_id` names its turn). An assistant entry of a message that streamed carries that message's `message` key: sending it retires the message in progress, so a client drops the pieces keyed by it. Its SSE `id:` is the entry's `id`, and only an `entry` carries one, so a reconnecting `EventSource` sends the last entry it received as `Last-Event-ID` and resumes after it.\n" +
        "- `partial` — the assistant message being streamed, every piece up to `seq`, sent when the stream joins it midway, or when its first pieces were held until the message before it was stored. `message` keys it; `turn_id` is the run id for a run, and the turn id (`trn_` and 32 hex characters) of a chat turn.\n" +
        "- `delta` — one more piece of that message (`seq` counts from 1; a piece at or below a `partial`'s `seq` is already in it).\n" +
        "- `settled` — the message `message` is over: either stored (its `entry`, which carries the key, was sent before this frame) or abandoned (it will have no entry: its write failed, or the turn ended with it in progress). The entry is what retires a message in progress; `settled` matters for a message that gets no entry, which the client then drops.\n" +
        "- `end` — a run's transcript only, with empty data: the run is over and every entry was sent. The stream then closes; do not reconnect (an `EventSource` reconnects on its own: close it on this frame). A conversation's stream never ends.\n" +
        "- `ping` — keep-alive with empty data, on connect and every 30s.\n\n" +
        "Once the run reaches a terminal status, the stream sends the entries stored since the last one sent, then `end`; for a run already over, the stored entries after the position, then `end`.\n\n" +
        "Only a run hosted by this platform streams `partial` and `delta`; a run executed elsewhere (`POST /api/runs/remote`) streams its entries only.\n\n" +
        "Position: the `Last-Event-ID` header wins; else `after`; neither starts at the first entry. A position that is not a non-negative integer is a 400.\n\n" +
        "Access, for a run: the space streams' authentication (`?token=apst_…`, or the session cookie with `orgId` and `spaceId`), `runs:read` or `runs:read-all` in the space (else 403), and the read rule of `GET /api/runs/{id}`: a run the caller may not read answers 404. A caller without `agents:read` in the run's space is not sent the run's `system` and `user` messages (the agent's prompt, the task and its resolved input), on a registered agent's run, as `input` is `null` for them (an inline run's caller keeps both); on a system agent's run nobody is sent the `system` or `user` message, a reader of its content included, whereas `input` stays served to one. A reader not given the `user` message is not given the run's `compaction` steps either: their summary restates the task. " +
        "For a conversation: the dashboard session cookie only (anything else is 401), with `orgId`; the conversation is served exactly when the chat module would open it to the caller, and 404 otherwise.",
      parameters: [
        {
          name: "runId",
          in: "query" as const,
          required: false,
          description:
            "The run whose transcript to stream. Exactly one of `runId` and `chat_session_id`.",
          schema: { type: "string" },
        },
        {
          name: "chat_session_id",
          in: "query" as const,
          required: false,
          description:
            "The conversation whose transcript to stream (session cookie only). Exactly one of `runId` and `chat_session_id`.",
          schema: { type: "string" },
        },
        {
          name: "after",
          in: "query" as const,
          required: false,
          description:
            "The id of the last entry the client holds: the stream starts after it. `Last-Event-ID` wins when both are sent.",
          schema: { type: "string", pattern: "^(0|[1-9][0-9]{0,15})$" },
        },
        {
          name: "Last-Event-ID",
          in: "header" as const,
          required: false,
          description: "Sent by a reconnecting `EventSource`: the id of the last `entry` received.",
          schema: { type: "string", pattern: "^(0|[1-9][0-9]{0,15})$" },
        },
        { $ref: "#/components/parameters/SseOrgId" },
        { $ref: "#/components/parameters/SseViewAs" },
        { $ref: "#/components/parameters/SseSpaceId" },
        { $ref: "#/components/parameters/SseToken" },
      ],
      responses: {
        "200": {
          description: "SSE stream",
          content: { "text/event-stream": { schema: transcriptStreamSchema() } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": TOO_MANY_STREAMS,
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
        "Server-Sent Events stream of change HINTS for the signed-in dashboard user, across every organization they belong to (memberships are followed live: an organization joined or left while the stream is open starts or stops contributing frames, no reconnect needed). Takes no `orgId`, `spaceId` or `channels`: the stream carries exactly two event types. The stream ends when the session it was opened with signs out or is revoked; reconnect and resynchronize.\n\n" +
        "- `resource_change` (data schema: `x-sse-events.resource_change`) — a committed statement wrote resources of `type` in one of the caller's organizations: `operation` `INSERT`, `UPDATE` or `DELETE` (the vocabulary of `connection_update` and `run_update`), with the ids it touched (`null` past 100). A hint, never the resource's state: re-read through the API, whose permissions decide what the caller sees. A frame about a resource addressed to one user reaches that user alone: a `notification` its recipient, a `connection` its owner (an end-user's connection reaches nobody); a token refresh that leaves a connection as it was emits nothing.\n" +
        "- `request_done` (data schema: `x-sse-events.request_done`) — one of the caller's own mutating requests (a `POST`, `PUT`, `PATCH` or `DELETE` under this session, answered below 400) has answered; `requestId` is its `Request-Id`. Every `resource_change` frame its writes caused was delivered before it. Sent exactly for the responses carrying `Appstrate-Echo: request_done`, to every change feed of that user.\n\n" +
        "Authentication: the dashboard session cookie only. An API key (`?token=` or a bearer) or any `Authorization` header is refused with 401, as is a missing session. A role preview (`view_as` or `X-View-As`) is refused with 400 `view_as_unsupported`: the feed resolves no organization to preview a role in. Heartbeat: a named SSE `event: ping` frame (empty data) sent immediately on connect and every 30s thereafter.\n\n" +
        SSE_ID_FIELD_DESCRIPTION,
      responses: {
        "200": sseStream(["resource_change", "request_done"]),
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "429": TOO_MANY_STREAMS,
      },
    },
  },
} as const;
