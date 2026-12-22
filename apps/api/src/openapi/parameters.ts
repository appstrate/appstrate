// SPDX-License-Identifier: Apache-2.0

import { SPACE_ROLE_PRESETS } from "@appstrate/core/permissions";
import { runStatusValues } from "@appstrate/core/run-status";
import { scopedNameRegex } from "@appstrate/core/validation";
import { SPACE_ID_RE } from "@appstrate/db/ids";

/**
 * Reusable OpenAPI parameter definitions.
 */
/** The closing sentences of every list spanning the spaces of an organization (`/api/orgs/{orgId}/…`). */
export const ORG_READ_REACH =
  "A space the caller holds no role in (a `closed` space not joined, a `private` space they are not a member of) contributes nothing, and a credential pinned to a space (a space API key, a space-bound MCP token) reaches that space only. No `X-Space-Id`: the organization is the path's. An end-user is refused with `403`.";

/** How every door naming a file by id (reads, delete, keep, run inputs) reaches it. */
export const FILE_BY_ID_REACH =
  "The file resolves in its own space, which may differ from `X-Space-Id`, when the request reaches it: a session or an organization-audience token every space where it holds a role, an API key or a space-audience token its own space, a credential bound to a set of spaces (a chat turn's) the one space the request entered, plus its own conversation's uploads (the credential matrix is in `docs/architecture/SPACES.md`). Anything else is indistinguishable from a missing file (404).";

/** {@link FILE_BY_ID_REACH} for a door that reads the file: the grant it asks there. */
export const FILE_BY_ID_READ = `${FILE_BY_ID_REACH} Reading it needs \`files:read\` in the file's space.`;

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
      "Free-text filter, combined with every other filter. Matches the agent the run executed (scope and name, as stamped on the run) and the error it ended on, case-insensitively and anywhere in the value. A query of digits (optionally prefixed with `#`) also matches the run number. Longer than 200 characters is rejected with `400`.",
    schema: { type: "string", maxLength: 200 },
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
      "End-user ID (eu_ prefix) to execute the request on behalf of. API key auth only — rejected with 400 on cookie auth.",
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
      "Unique key for idempotent requests (max 255 chars). Prevents duplicate resource creation on retries. Scoped to the " +
      "organization, the space and the authenticated caller — the member or end-user, the API key or OAuth client, the auth " +
      "method — so the same key sent by another caller is a new request, never a replay. Only a request that executed — a " +
      "2xx — is stored, for 24 hours. A repeat by the same caller with the same method, URL and body re-serves that " +
      "response with " +
      "`Idempotent-Replayed: true`: current permissions are checked again, a run is re-read under current visibility, " +
      "and its `warnings` items carry no bearer connect link (`connect_url`, " +
      "`expiresAt`, `packageId`). A refusal (4xx) or failure (5xx) is never stored: the key is released and a retry is judged " +
      "again, so a `409 missing_integration_connection` retried after connecting launches the run. While a response is stored, " +
      "the same key with a different method, URL or body is `422 idempotency_conflict`; a concurrent duplicate is " +
      "`409 idempotency_in_progress`. This operation honours the header because it declares this parameter — operations that " +
      "do not declare it refuse the header with `400 idempotency_not_supported` rather than silently ignoring it (see the " +
      "“Idempotency” section of the API description).",
    schema: { type: "string", maxLength: 255 },
  },
  ConnectOffers: {
    name: "X-Appstrate-Connect-Offers",
    in: "header" as const,
    required: false,
    description:
      "Opt-in: when set to `1` and the actor holds `integrations:connect`, each actor-actionable " +
      "item of a 409 `missing_integration_connection`, each such item of a " +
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
      'Preview the API as a lesser role ("view as"). One value, `;`-separated `key=value` pairs; ' +
      "whitespace around the separators is tolerated and nothing else is:\n\n" +
      "- `org_role` (required) — `member` or `guest`. Previewing `owner`/`admin` is refused.\n" +
      "- `space` (optional) — a `spc_` space id. Must be paired with `role`.\n" +
      `- \`role\` (optional) — the textual form of a space-role reference: \`preset:<preset_role>\` (\`<${SPACE_ROLE_PRESETS.join("|")}>\`) or \`custom:<custom_role_id>\` (a \`srl_\` id). ` +
      "Must be paired with `space`.\n\n" +
      "Example: `org_role=member; space=spc_…; role=preset:viewer`.\n\n" +
      "The persona is enforced server-side: `permissions`, the space role and every listing are " +
      "the persona's, and a write the persona cannot make is refused exactly as it would be for a " +
      "real holder of that role. The authenticated identity and the audit actor stay the real " +
      "caller; audit rows carry the persona under `after.viewAs`.\n\n" +
      "Refusals — never a silent fall-back to the caller's real permissions: `400 invalid_view_as` " +
      "(header does not parse), `400 view_as_unsupported` (the credential is not one that can " +
      "carry a persona — only a cookie session and the CLI/instance token, which authenticate the " +
      "user themselves, can), `403 view_as_forbidden` " +
      "(the real org role is not owner/admin, or the role is not one the caller could grant in " +
      "that space), " +
      "`404 view_as_not_found` (the space is not in the org, the custom role does not exist, or " +
      "the organization named alongside the persona is not one the caller belongs to). A 404 " +
      "carrying `view_as_not_found` means the PREVIEW died and must be dropped; a plain " +
      "`404 not_found` under an active persona is the previewed role's own wall and leaves the " +
      "preview standing.\n\n" +
      "On `GET /api/orgs` and `GET /api/me/orgs` — the two listings exempt from `X-Org-Id` — the " +
      "`X-Org-Id` header names the organization the persona applies to; every other row in those " +
      "listings stays the caller's real role. Sending the persona without it is `400 " +
      "invalid_view_as`, and naming an organization the caller is not a member of is " +
      "`404 view_as_not_found`: a " +
      "listing that answered with real permissions while the client believed it was previewing " +
      "would be the failure this feature exists to prevent.\n\n" +
      "The Server-Sent-Events routes (`/api/realtime/*`, `/api/orgs/{orgId}/realtime`) take the same value as the `view_as` " +
      "QUERY parameter instead: `EventSource` cannot send headers.\n\n" +
      "Every response produced under a validated persona carries `X-View-As-Active: 1`.",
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
