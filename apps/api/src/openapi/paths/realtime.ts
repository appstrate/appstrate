// SPDX-License-Identifier: Apache-2.0

import { MAX_STREAMS_PER_PRINCIPAL } from "../../lib/realtime-limits.ts";
import { REQUEST_ID_ONLY_HEADERS } from "../headers.ts";
import { problemContent } from "../responses.ts";
import { sseStreamSchema, transcriptStreamSchema, type SseEventName } from "../sse-events.ts";

const HEARTBEAT =
  "An `event: ping` frame with empty data is sent on connect, then every 30 seconds.";

const SPACE_STREAM_AUTH =
  "**Authentication.** The session cookie, or an API key in the `token` query parameter (`?token=apst_...`), since `EventSource` cannot send headers.\n\n";

/** What the frames of the three space streams are (schemas: `x-sse-events`, Realtime tag). */
const SPACE_STREAM_EVENT_LIST =
  "**Events.** The `data` of each is described in `x-sse-events` of the `200` response.\n\n" +
  "- `run_update`: a run's status changed.\n" +
  "- `run_metric`: a run's cost and token usage so far.\n" +
  "- `connection_update`: one of the caller's own connections was created, changed or deleted.\n" +
  "- `chat_session_update`: one of the caller's own conversations changed (with the chat module).\n\n" +
  HEARTBEAT +
  "\n\n";

/** A run stream asks for the run read; the other two channels follow the space stream's rules. */
const RUN_STREAM_ACCESS =
  "**Access.** `runs:read` or `runs:read-all` in the space, or the stream is refused with `403`. " +
  "`connection_update` and `chat_session_update` follow the channel rules of `GET /api/realtime/runs`.\n\n";

/**
 * The SSE `id:` of a space stream: `${subId}:${monotonic}`, where `subId` is new on each
 * connection. `Last-Event-ID` is logged and nothing is replayed.
 */
const SSE_ID_FIELD_DESCRIPTION =
  "**Reconnecting.** Every frame has an `id:` that is never used twice, across connections too, so a client can drop duplicates by it. " +
  "`Last-Event-ID` is ignored: what was missed while disconnected is not sent again.";

/** The `channels` filter, applied before a frame is serialized. */
const SSE_CHANNELS_DESCRIPTION =
  "\n\n**Choosing channels.** `channels` takes a comma-separated list of event names " +
  "(`channels=run_update,connection_update`). Without it, the caller gets every channel they may receive.";

/** The read rule of the REST run routes (RBAC spec §3.4), applied frame by frame. */
const SSE_RUN_VISIBILITY_DESCRIPTION =
  "\n\n**Which runs.** `run_update` and `run_metric` carry only the runs the caller may read: " +
  "every run of the space with `runs:read-all`, otherwise the runs they launched.";

/** Each channel asks what the HTTP route reading its rows asks (RBAC spec §7.1). */
const SSE_CHANNEL_ACCESS_DESCRIPTION =
  "\n\n**Channel access:**\n\n" +
  "- `run_update` and `run_metric` need `runs:read` or `runs:read-all` in the space.\n" +
  "- `chat_session_update` needs `chat:read` in the space. An API key never holds it.\n" +
  "- `connection_update` carries the caller's connections of this space and those of the organization (`spaceId: null`). A session always receives it; an API key needs `integrations:read`.\n\n" +
  "A channel the caller may not receive is left out. The stream is refused with `403` only when none of the requested channels is left.";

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

/**
 * A stream's `400`: what every stream refuses, before `also` (a stream's own refusals). The role
 * preview's codes are those of `ViewAsRefused`.
 */
function sseBadRequest(also = "") {
  return {
    description:
      "`header_not_allowed` (`param: Appstrate-User`): a stream takes no `Appstrate-User` header, " +
      "with any credential it accepts. `invalid_view_as` or `view_as_unsupported`: the role preview was " +
      `refused, as the \`ViewAsRefused\` response describes.${also}`,
    content: problemContent,
  };
}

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
        "Server-Sent Events stream of what changes in one space (`spaceId`): runs, connections and conversations. For the runs of every space of an organization, see `GET /api/orgs/{orgId}/realtime`.\n\n" +
        SPACE_STREAM_AUTH +
        SPACE_STREAM_EVENT_LIST +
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
        "400": sseBadRequest(),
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
        "Server-Sent Events stream of one run's status and metrics. What the run does is its transcript: `GET /api/realtime/transcript`.\n\n" +
        "The first frame is a `run_update` with the run's current state. An id that names no run yet is accepted, and the frames come once it exists. A run the caller may not read is a `404`, as on `GET /api/runs/{id}`.\n\n" +
        SPACE_STREAM_AUTH +
        RUN_STREAM_ACCESS +
        SPACE_STREAM_EVENT_LIST +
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
        "400": sseBadRequest(),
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
        "Server-Sent Events stream of the changes of one agent's runs in one space.\n\n" +
        SPACE_STREAM_AUTH +
        RUN_STREAM_ACCESS +
        SPACE_STREAM_EVENT_LIST +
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
        "400": sseBadRequest(),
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
        "Authentication: the dashboard session cookie only. An API key (`?token=` or a bearer), any `Authorization` header or a request the MCP endpoint dispatches internally is refused with 401, as is a missing session. A signed-in user who is not a member of `orgId` is refused with 403, as on every `/api/orgs/{orgId}/*` route. A role preview travels as `view_as` (same grammar and refusals as on the space streams); the `X-View-As` header is refused with `400 invalid_view_as`.\n\n" +
        HEARTBEAT +
        "\n\n" +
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
        "400": sseBadRequest(),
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
        "- `partial` — the assistant message being streamed, every piece up to `seq`, sent when the stream joins it midway, or when its first pieces were held until the message before it was stored. `message` keys it; `turn_id` is the run id, a chat message being a run.\n" +
        "- `delta` — one more piece of that message (`seq` counts from 1; a piece at or below a `partial`'s `seq` is already in it).\n" +
        "- `settled` — the message `message` is over: either stored (its `entry`, which carries the key, was sent before this frame) or abandoned (it will have no entry: its write failed, or the turn ended with it in progress). The entry is what retires a message in progress; `settled` matters for a message that gets no entry, which the client then drops.\n" +
        "- `end` — a run's transcript only, with empty data: the run is over and every entry was sent. The stream then closes; do not reconnect (an `EventSource` reconnects on its own: close it on this frame).\n" +
        "- `path_changed` — a conversation's transcript only, with empty data: it goes on from another version of a message, and what the client holds is no longer its current path. The stream then closes: read the transcript again from its start, then reconnect.\n" +
        "- `ping` — keep-alive with empty data, on connect and every 30s.\n\n" +
        "Once the run reaches a terminal status, the stream sends the entries stored since the last one sent, then `end`; for a run already over, the stored entries after the position, then `end`.\n\n" +
        "Only a run hosted by this platform streams `partial` and `delta`; a run executed elsewhere (`POST /api/runs/remote`) streams its entries only.\n\n" +
        "Position: the `Last-Event-ID` header wins; else `after`; neither starts at the first entry. A position that is not a non-negative integer is a 400.\n\n" +
        "Access, for a run: the space streams' authentication (`?token=apst_…`, or the session cookie with `orgId` and `spaceId`), `runs:read` or `runs:read-all` in the space (else 403), and the read rule of `GET /api/runs/{id}`: a run the caller may not read answers 404.\n\n" +
        "Withheld messages: a caller without `agents:read` in the run's space is not sent the run's `system` and `user` messages (the agent's prompt, the task and its resolved input), on a registered agent's run, as `input` is `null` for them (an inline run's caller keeps both); on a system agent's run nobody is sent the `system` or `user` message, a reader of its content included, whereas `input` stays served to one.\n\n" +
        "A reader not given the `user` message is not given the run's `compaction` steps either: their summary restates the task.\n\n" +
        "Access, for a conversation: the dashboard session cookie only (anything else is 401), with `orgId`; the conversation is served exactly when the chat module would open it to the caller, and 404 otherwise.",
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
        "400": sseBadRequest(
          " `invalid_request`: the query names neither or both of `runId` and `chat_session_id`, or a malformed resume position (`after` or `Last-Event-ID`).",
        ),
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
        "Authentication: the dashboard session cookie only. An API key (`?token=` or a bearer) or any `Authorization` header is refused with 401, as is a missing session. A role preview (`view_as` or `X-View-As`) is refused with 400 `view_as_unsupported`: the feed resolves no organization to preview a role in.\n\n" +
        HEARTBEAT +
        "\n\n" +
        SSE_ID_FIELD_DESCRIPTION,
      responses: {
        "200": sseStream(["resource_change", "request_done"]),
        "400": sseBadRequest(),
        "401": { $ref: "#/components/responses/Unauthorized" },
        "429": TOO_MANY_STREAMS,
      },
    },
  },
} as const;
