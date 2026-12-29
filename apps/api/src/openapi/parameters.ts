// SPDX-License-Identifier: Apache-2.0

import { SPACE_ROLE_PRESETS } from "@appstrate/core/permissions";
import { runStatusValues } from "@appstrate/core/run-status";
import { scopedNameRegex } from "@appstrate/core/validation";
import { SPACE_ID_RE } from "@appstrate/db/ids";
import { END_USER_ALLOWED_SCOPES } from "../lib/permissions.ts";

/**
 * Reusable OpenAPI parameter definitions.
 */
/** The closing sentences of every list spanning the spaces of an organization (`/api/orgs/{orgId}/…`). */
export const ORG_READ_REACH =
  "**Which spaces.** A space where the caller holds no role contributes nothing: a `closed` space they have not joined, a `private` space they are not a member of. A credential bound to one space reaches that space only. Send no `X-Space-Id`: the path names the organization. An end user is refused with `403`.";

/** How every door naming a file by id (reads, delete, keep, run inputs) reaches it. */
export const FILE_BY_ID_REACH =
  "**Which files.** The file is looked up in its own space, which may differ from the one in `X-Space-Id`:\n\n" +
  "- A session or an organization-wide token reaches every space where it holds a role.\n" +
  "- An API key or a token bound to one space reaches that space.\n" +
  "- A credential limited to a set of spaces, as the chat's is, reaches the space the request entered and, to read them, the files uploaded in its own conversation.\n\n" +
  "Any other file answers the same `404` as an unknown id.";

/** {@link FILE_BY_ID_REACH} for a door that reads the file: the grant it asks there. */
export const FILE_BY_ID_READ = `${FILE_BY_ID_REACH}\n\nReading a file needs \`files:read\` in the file's space, and access to what holds it: its run (the launcher, or \`runs:read-all\`) or its chat (the owner). A file that nothing holds is its creator's; \`runs:read-all\` also opens the outputs of deleted runs.`;

/** A list filter taking one package id (`packageIdFilter`, `lib/list-query.ts`). */
export function packageIdQueryParameter(name: string, description: string) {
  return {
    name,
    in: "query" as const,
    required: false,
    schema: { type: "string", pattern: scopedNameRegex.source },
    description: `${description} A value that is not a package id is rejected with \`400\`; an empty value reads as absent.`,
  };
}

/** The `packageId` filter of a list (runs, schedules): `rows` names what it returns, `empty` its empty answer. */
export function packageIdFilterParameter(rows: string, empty: "page" | "list") {
  return packageIdQueryParameter(
    "packageId",
    `Return only the ${rows} of this agent (\`@scope/name\`). A package the caller cannot read yields an empty ${empty}, not a refusal.`,
  );
}

/** The `spaceId` filter of a list spanning spaces: `rows` names what it returns, `empty` its answer when no picked space is reached. */
export function spaceIdFilterParameter(rows: string, empty: string) {
  return {
    name: "spaceId",
    in: "query" as const,
    required: false,
    style: "form" as const,
    explode: false,
    schema: {
      type: "array",
      maxItems: 100,
      items: { type: "string", pattern: SPACE_ID_RE.source },
      example: ["spc_0b5c7e1a-3f2d-4c6b-9a18-7d4e2f1c5b30"],
    },
    description: `Narrow the ${rows} to those of these spaces, comma-separated on the wire (\`spaceId=spc_a,spc_b\`). It only narrows, never widens: a space the caller does not reach matches nothing, so when none is reached ${empty}. A value that is not a space id, or more than 100 ids, is rejected with \`400\`. Omit (or send an empty value) for every reached space.`,
  };
}

/** `Appstrate-Runner-Protocol`: required on a remote run's launch, read on its sink calls. */
const runnerProtocolHeader = {
  name: "Appstrate-Runner-Protocol",
  in: "header" as const,
  schema: { type: "string" },
};

export const parameters = {
  Offset: {
    name: "offset",
    in: "query" as const,
    required: false,
    description:
      "Number of items to skip before the first returned item. A value that is not a non-negative integer is refused with 400 (`param: offset`).",
    schema: { type: "integer", minimum: 0, default: 0 },
  },
  RunStatusFilter: {
    name: "status",
    in: "query" as const,
    required: false,
    description: `Filter runs by lifecycle status: one or several of ${runStatusValues.map((s) => `\`${s}\``).join(", ")}, comma-separated on the wire (\`status=failed,timeout\` returns both). Omit (or send an empty value) for every status. Any value outside the set is rejected with \`400\` — for the whole list, never by dropping the offending member, so a filtered response is never silently widened.`,
    style: "form" as const,
    explode: false,
    schema: {
      type: "array",
      items: { type: "string", enum: [...runStatusValues] },
      example: ["failed", "timeout"],
    },
  },
  RunSearch: {
    name: "q",
    in: "query" as const,
    required: false,
    description:
      "Free-text filter, combined with every other filter. Matches the agent the run executed (scope and name, as stamped on the run), the error it ended on, and the name of its conversation (`conversation.title`) where the caller is served that name, case-insensitively and anywhere in the value. A name matches every run of its conversation. A query of digits (optionally prefixed with `#`) also matches the run number. Longer than 200 characters is rejected with `400`.",
    schema: { type: "string", maxLength: 200 },
  },
  RunInConversation: {
    name: "in_conversation",
    in: "query" as const,
    required: false,
    description:
      "`true`: only the runs that are messages of a run conversation (`conversation` is not null on the row): the run continues another, or a run the caller may read continues it; the messages `include_messages` adds are too. `false`: only the others, a run that no other continues included. Not about the runs a chat session launched (`chat_session_id`). Omit (or send an empty value) for every run. Any other value is rejected with `400`.",
    schema: { type: "boolean" },
  },
  RunConversationId: {
    name: "conversation_id",
    in: "query" as const,
    required: false,
    description:
      "Return only the runs of this run conversation: the one that opened it, whose id is the conversation's, and every run that continues it, on any branch. The id of a later run names no conversation. Not a chat session (`chat_session_id`). Only runs the caller may read are returned; an unknown id matches nothing.",
    schema: { type: "string" },
  },
  RunAwaitingAnswer: {
    name: "awaiting_answer",
    in: "query" as const,
    required: false,
    description:
      "`me`: only the runs that wait for the caller's answer (`awaiting` is `user` or `end_user` in their `question`): the caller launched them, they ended `input_required`, and no run answers them yet. A run launched by another run, by a chat conversation, or for somebody else is never among them, whatever the caller reads. Combined with every other filter. Omit (or send an empty value) for every run. Any other value is rejected with `400`.",
    schema: { type: "string", enum: ["me"] },
  },
  RunFold: {
    name: "fold",
    in: "query" as const,
    required: false,
    description:
      "`conversation`: one row per run conversation, its most recent run among those the other filters keep and the caller may read. A run in no conversation keeps its row. `total`, `hasMore` and the cursor then count these rows; `conversation` on a row describes the whole conversation, whatever the filters. Omit (or send an empty value) for one row per run. Any other value is rejected with `400`.\n\n" +
      "A conversation that receives a message between two pages moves to the head of the list, so the pages that follow do not return it. To export every run, list without `fold`.",
    schema: { type: "string", enum: ["conversation"] },
  },
  RunFields: {
    name: "fields",
    in: "query" as const,
    required: false,
    description:
      "Comma-separated allowlist of fields to return per run (`id` is always included); omit for the full row. A row carries only what is selected, so `result` and `input` — the unbounded payloads — are not read from the database unless listed (`input` is also read for `file_counts`). An unknown field is rejected with `400`.",
    schema: { type: "string", example: "id,status,started_at,duration" },
  },
  IfMatch: {
    name: "If-Match",
    in: "header" as const,
    required: false,
    description:
      "Optional optimistic-concurrency precondition (RFC 9110 §13.1.1): the `ETag` of the representation the write is based on. When it no longer matches the current version the write is refused with `412 precondition_failed` and nothing changes. Omitted: last write wins.",
    schema: { type: "string", example: '"42"' },
  },
  IfMatchRequired: {
    name: "If-Match",
    in: "header" as const,
    required: true,
    description:
      "The `ETag` of the draft the write is based on (read it from the package GET, or from the previous write's response). Mandatory: absent is `428 precondition_required`; stale is `412 precondition_failed` and nothing is written. `*` writes over whatever is current.",
    schema: { type: "string", example: '"42"' },
  },
  XOrgId: {
    name: "X-Org-Id",
    in: "header" as const,
    description:
      "Organization ID. Required for cookie auth. Not needed for API key auth (org resolved from key).",
    schema: { type: "string", format: "uuid" },
  },
  OrgIdPath: {
    name: "orgId",
    in: "path" as const,
    required: true,
    description: "Organization ID.",
    schema: { type: "string" },
  },
  SseOrgId: {
    name: "orgId",
    in: "query" as const,
    required: false,
    description:
      "Organization ID. Required for cookie auth (EventSource cannot send X-Org-Id header). Not needed for API key auth (org resolved from key).",
    schema: { type: "string", format: "uuid" },
  },
  SseChannels: {
    name: "channels",
    in: "query" as const,
    required: false,
    description:
      "Comma-separated list of SSE channels to subscribe to (`run_update`, `run_metric`, `connection_update`, `chat_session_update`). " +
      "Omit to receive every channel the caller may receive (default). Unknown names are ignored; if nothing is recognised the stream falls back to that same default.",
    schema: { type: "string", example: "run_update,connection_update" },
  },
  AppstrateUser: {
    name: "Appstrate-User",
    in: "header" as const,
    required: false,
    description:
      "End-user ID (eu_ prefix) to execute the request on behalf of. API key auth only — rejected with 400 on cookie auth. " +
      "The request then holds only the permissions of the key that an end-user can hold: " +
      `${[...END_USER_ALLOWED_SCOPES].map((scope) => `\`${scope}\``).join(", ")}, and those of a module that allows it (\`mcp:*\`).`,
    schema: { type: "string" },
  },
  AppstrateVersion: {
    name: "Appstrate-Version",
    in: "header" as const,
    required: false,
    description:
      "API version override (format: YYYY-MM-DD). Defaults to the org's pinned version or the current platform version.",
    schema: { type: "string" },
  },
  RunnerProtocol: {
    ...runnerProtocolHeader,
    required: true,
    description:
      "The run event protocol the runner speaks (`RUNNER_PROTOCOL_VERSION`, `@appstrate/afps-runtime/events`). Any " +
      "value but this platform's, or none, is refused with `400 runner_protocol_mismatch` before anything is written: " +
      "update the CLI with `appstrate self-update`.",
  },
  RunnerProtocolSink: {
    ...runnerProtocolHeader,
    required: false,
    description:
      "The run event protocol the runner speaks. Required for a remote run (`run_origin: remote`): any value but this " +
      "platform's, or none, is refused with `400 runner_protocol_mismatch`. Not read for a run the platform executes.",
  },
  IdempotencyKey: {
    name: "Idempotency-Key",
    in: "header" as const,
    required: false,
    description:
      "A unique key for this request, 255 characters at most, so that a retry does not create the resource twice.\n\n" +
      "**Scope.** The key belongs to the organization, the space and the authenticated caller: the member or end user, the API key or OAuth client, and the authentication method. The same key sent by another caller is a new request, never a replay.\n\n" +
      "**Replay.** Only a 2xx response is stored, for 24 hours. A repeat by the same caller with the same method, URL and body receives that response with `Idempotent-Replayed: true`. Current permissions are checked again, a run is read again under current visibility, and its `warnings` items carry no bearer connect link (`connect_url`, `expiresAt`, `packageId`).\n\n" +
      "**After a refusal.** A 4xx or a 5xx is never stored: the key is released and a retry is judged again, so a `409 missing_integration_connection` retried after connecting launches the run.\n\n" +
      "**Refusals of the key itself:**\n\n" +
      "- `422 idempotency_conflict`: a response is stored under this key for a different method, URL or body.\n" +
      "- `409 idempotency_in_progress`: the first request is still running.\n" +
      "- `400 idempotency_not_supported`: the operation does not declare this header (see “Idempotency” in the API description).",
    schema: { type: "string", maxLength: 255 },
  },
  ConnectOffers: {
    name: "X-Appstrate-Connect-Offers",
    in: "header" as const,
    required: false,
    description:
      "Opt-in: when set to `1` and the actor holds `integrations:connect`, each actor-actionable " +
      "item of a 409 `missing_integration_connection` (a run's or a chat message's), each such item of a " +
      "launch response's `warnings`, each such item of a `/api/credential-proxy/tools/call` " +
      "connection-selection 409, and each such `refusal` of a `not_ready` entry of " +
      "`GET /api/credential-proxy/tools` also carries a ready-to-open `connect_url` " +
      "(a single-use bearer link that connects AS the actor). Set only by clients that render the " +
      "connect card or hand the link to that human. An `Idempotency-Key` replay returns the " +
      "`warnings` without it.",
    schema: { type: "string", enum: ["1"] },
  },
  SseSpaceId: {
    name: "spaceId",
    in: "query" as const,
    required: false,
    description:
      "Space ID. Required for cookie auth (SSE cannot send X-Space-Id header). Not needed for API key auth (space resolved from key).",
    schema: { type: "string" },
  },
  SseViewAs: {
    name: "view_as",
    in: "query" as const,
    required: false,
    description:
      "Role preview for this stream — the same value, grammar and refusals as the `X-View-As` " +
      "header (see that parameter). It is a query parameter here because `EventSource` cannot " +
      "send headers — presenting it as the `X-View-As` header on these routes is " +
      "`400 invalid_view_as`. Sessions only: with `?token=apst_…` it is " +
      "`400 view_as_unsupported`. A stream opened under a persona sees what that role would see " +
      "and stops where that role would stop (`403 not_a_space_member`, or `404` for a private " +
      "space), and carries `X-View-As-Active: 1`.",
    schema: { type: "string", example: "org_role=member; space=spc_…; role=preset:viewer" },
  },
  SseToken: {
    name: "token",
    in: "query" as const,
    required: false,
    description:
      "API key (`apst_` prefix) for SSE authentication. EventSource cannot send Authorization headers, so API key auth uses this query parameter instead.",
    schema: { type: "string" },
  },
  XViewAs: {
    name: "X-View-As",
    in: "header" as const,
    required: false,
    description:
      'Preview the API as a lesser role ("view as"). One value of `key=value` pairs separated by `;`. Spaces around the separators are accepted, nothing else is.\n\n' +
      "- `org_role` (required): `member` or `guest`. Previewing `owner` or `admin` is refused.\n" +
      "- `space` (optional, with `role`): a `spc_` space id.\n" +
      `- \`role\` (optional, with \`space\`): a space role, as \`preset:<preset_role>\` (\`<${SPACE_ROLE_PRESETS.join("|")}>\`) or \`custom:<custom_role_id>\` (a \`srl_\` id).\n\n` +
      "Example: `org_role=member; space=spc_…; role=preset:viewer`.\n\n" +
      "**Effect.** `permissions`, the space role and every list are those of the previewed role, and a write that role cannot make is refused as it would be for somebody who holds it. The authenticated identity and the author in the audit log stay the real caller; audit entries carry the preview under `after.viewAs`. Every response of a valid preview carries `X-View-As-Active: 1`.\n\n" +
      "**Refusals.** A refused preview is never answered with the caller's real permissions.\n\n" +
      "- `400 invalid_view_as`: the header does not parse.\n" +
      "- `400 view_as_unsupported`: the credential cannot carry a preview. Only a cookie session and the CLI or instance token can.\n" +
      "- `403 view_as_forbidden`: the caller is not an owner or admin, or could not grant that role in that space.\n" +
      "- `404 view_as_not_found`: the space is not in the organization, the custom role does not exist, or the caller does not belong to the named organization.\n\n" +
      "These codes mean that the preview must be dropped. A plain `404 not_found` during a preview is an answer to the previewed role, and the preview stands.\n\n" +
      "**Without an organization in the route.** On `GET /api/orgs` and `GET /api/me/orgs`, `X-Org-Id` names the organization the preview applies to, and the other rows keep the caller's real role. A preview sent without it is `400 invalid_view_as`.\n\n" +
      "**Event streams.** `/api/realtime/*` and `/api/orgs/{orgId}/realtime` take the same value in the `view_as` query parameter, because `EventSource` cannot send headers.",
    schema: { type: "string", example: "org_role=member; space=spc_…; role=preset:viewer" },
  },
  XSpaceId: {
    name: "X-Space-Id",
    in: "header" as const,
    description:
      "Space ID. Required for space-scoped routes (agents, runs, schedules, and space-scoped module routes). Not needed for API key auth (space resolved from key).",
    schema: { type: "string" },
  },
  PackageScope: {
    name: "scope",
    in: "path" as const,
    required: true,
    description: "Package scope (e.g. @myorg)",
    schema: { type: "string", pattern: "^@[a-z0-9][a-z0-9-]*$" },
  },
  PackageName: {
    name: "name",
    in: "path" as const,
    required: true,
    description: "Package name",
    schema: { type: "string" },
  },
} as const;
