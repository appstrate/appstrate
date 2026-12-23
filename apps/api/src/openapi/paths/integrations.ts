// SPDX-License-Identifier: Apache-2.0

import { packageSourceValues, TOOL_ADMISSIONS } from "@appstrate/db/schema";
import { SPACE_ID_RE } from "@appstrate/db/ids";
import { PROXY_STATUS_HEADER, STD_RESPONSE_HEADERS } from "../headers.ts";
import { connectionPinnedContent } from "../responses.ts";
import { MAX_CONNECTIONS_PER_INTEGRATION, SCOPE_TOKEN_RE } from "@appstrate/core/integration";
import { OBSERVED_TOOLS_MAX_COUNT, observedToolNameSchema } from "@appstrate/core/sidecar-types";
import { INTEGRATION_CALLBACK_TEMPLATES } from "../../lib/integration-callback-url.ts";
import { CONNECTION_LABEL_MAX } from "../../lib/connection-label.ts";
import { NEEDS_RECONNECTION_RECORD_PROPERTIES } from "../needs-reconnection-record.ts";
import { extensibleEnum } from "../extensible-enum.ts";
import {
  CONNECTION_ACTIONS,
  CONNECTION_SCOPES,
  OAUTH_CLIENT_ACTIONS,
} from "@appstrate/shared-types";

const ORG_WIDE_LIFT = "`org-integrations:configure` on a user credential unconfined to spaces";

/** A space's own block, as every integration resource answers it. */
const SPACE_BLOCK = {
  type: "boolean",
  description: `This space's own block of members' own connections, and only that (\`PATCH /api/integrations/{packageId}/settings\`): the organization's is \`organization.block_user_connections\`. It is not the block in force, which is \`user_connections_blocked\`.`,
} as const;

/** A space's own refusal, as every integration resource answers it. */
const SPACE_REFUSAL = {
  type: "boolean",
  description: `This space's own refusal of connections granting more scopes than an agent asks (\`409 excess_scopes\` at launch; off by default), set by \`PATCH /api/integrations/{packageId}/settings\`. In force when this or \`organization.refuse_broader_connections\` is true.`,
} as const;

/** The block in force for the caller, in both places an integration resource carries it. */
const BLOCK_IN_FORCE = {
  user_connections_blocked: {
    type: "boolean",
    description: `Whether creating a connection of one's own to this integration is refused to THIS caller in this space (\`403 connection_blocked_by_admin\`): a level blocks it and the caller does not lift that level. Holders of \`integrations:configure\` here lift the space's, holders of ${ORG_WIDE_LIFT} the organization's. Read this, not \`block_user_connections\`, to decide whether to offer "connect my account".`,
  },
} as const;

/** The organization's level of an integration's settings, which every space inherits. */
const ORGANIZATION_BLOCK = {
  type: "object",
  required: ["block_user_connections", "refuse_broader_connections"],
  description: `The organization's settings for this integration (\`PATCH /api/org-packages/{scope}/{name}/settings\`). Both hold in every space, which cannot lift them; holders of ${ORG_WIDE_LIFT} are exempt from the block, nobody from the refusal of broader connections.`,
  properties: {
    block_user_connections: { type: "boolean" },
    refuse_broader_connections: { type: "boolean" },
  },
} as const;

/**
 * OpenAPI paths for the AFPS integration marketplace.
 *
 * Endpoints are space-scoped — `X-Space-Id` is enforced by the
 * platform-level `requireSpaceContext()` middleware. The org-level OAuth
 * client routes (`paths/org-integrations.ts`) reuse the exported shapes.
 */

export const connectionAccessOperation = {
  description:
    "Owner only. Replaces the whole access of the connection in one transaction (RFC 9110 PUT: both fields are required, the body is the complete state): `all_team_spaces` or the team spaces shared one by one (`space_ids`, sorted and unique). The two never stand together: `space_ids` must be empty while `all_team_spaces` is true (400 `validation_failed` on `space_ids`), and turning the flag on withdraws every share, those the credential cannot name included. With the flag off, a share the credential cannot name, such as one in a space outside its binding, is outside what the body can say and stays. Turning `all_team_spaces` on requires an org-scoped member connection, a user principal, the organization owner/admin role and integrations:connect plus integrations:configure within the credential ceiling: it reaches every current team space and every future one (including personal spaces converted to teams). Turning it off narrows the owner's own consent and needs none of these: it leaves only `space_ids`; it is refused with 409 `connection_pinned` while an organization pin or the organization's default names the connection, whatever `space_ids` keeps. Each space added to `space_ids` needs what `PUT .../shares/{spaceId}` needs (a team space of the organization the owner reaches and the connection can serve, integrations:connect there, and integrations:configure where the integration blocks user connections). A space the change stops serving is refused with 409 `connection_pinned` while an admin pin or an org default of it names the connection; other actors' enabled schedules of that space naming it are disabled (`disabled_reason: connection_unshared`, jobs removed), and so are the owner's own, with the connection dropped from the owner's member pins there, when the owner's own use no longer reaches it there either. A connection never reaches a personal space through a team it is shared with: personal spaces stay isolated. A `space_ids` entry that names a space the organization does not hold or the credential cannot name is a 404, one that names a personal space is `400 validation_failed` with a `space_ids[i]` problem coded `personal_space` (the same answers as the package and OAuth client doors). Idempotent: an identical body writes and audits nothing. Audited as `integration.connection.access_changed` in the connection's own space, or in the organization for an org-scoped connection (`after.leftSpaceIds`, `after.enteredSpaceIds`, and `after.disabledScheduleIds` when schedules were disabled), plus one `integration.connection.space_entered` / `space_left` in each space it began or stopped serving. Policy changes serialize on the organization row. Answers the access as stored; `space_ids` names only the spaces the credential can see.",
  requestBody: {
    required: true,
    content: {
      "application/json": { schema: { $ref: "#/components/schemas/ReachAccess" } },
    },
  },
  responses: {
    "200": {
      description: "The access is set: the access as stored",
      headers: STD_RESPONSE_HEADERS,
      content: {
        "application/json": { schema: { $ref: "#/components/schemas/ReachAccess" } },
      },
    },
    "400": {
      $ref: "#/components/responses/ValidationError",
      description:
        "`validation_failed`: `space_ids` beside `all_team_spaces: true`, a repeated space, or a personal space (`space_ids[i]` coded `personal_space`); `invalid_share_target`: a connection confined to its own space cannot serve another.",
    },
    "403": {
      $ref: "#/components/responses/Forbidden",
      description:
        "The caller is not the connection's owner; `integrations:connect` is missing in a space added, or user connections are blocked there at a level the caller does not lift; turning `all_team_spaces` on without the organization owner/admin role.",
    },
    "404": {
      $ref: "#/components/responses/NotFound",
      description:
        "No connection with this id visible to the caller, or a `space_ids` entry that is not a space of the organization or that the credential cannot name.",
    },
    "409": {
      description:
        "`connection_pinned`: an admin pin or an org default of a space the change stops serving names the connection, or an organization pin or the organization's default names it while `all_team_spaces` turns off; `end_user_connection_not_shareable`; `connection_owner_without_access`: the owner no longer reaches a space added; `client_reach_too_narrow`: the OAuth client that minted the connection does not reach a space of `space_ids` (`space_ids` of the problem lists them); `connection_modified_concurrently`: a reconnect replaced the connection's OAuth client while the change was judged (nothing written: reload and retry)",
      headers: STD_RESPONSE_HEADERS,
      content: connectionPinnedContent,
    },
  },
} as const;

export const connectionAudienceOperation = {
  description:
    "Owner only. Who the connection reaches: the people of each team space it may be shared into or is shared into, so a share is judged by the people it hands the account to. Read-only; the dashboard unions the spaces an access reaches. The disclosure rule is on the `ConnectionAudience` schema.",
  responses: {
    "200": {
      description: "The connection's audience",
      headers: STD_RESPONSE_HEADERS,
      content: {
        "application/json": { schema: { $ref: "#/components/schemas/ConnectionAudience" } },
      },
    },
    "403": {
      $ref: "#/components/responses/Forbidden",
      description: "The caller reaches the connection without owning it.",
    },
    "404": { $ref: "#/components/responses/NotFound" },
  },
} as const;

/** `GET /connect/start` answers every refusal with a rendered HTML page (`popupHtmlError`). */
const htmlPage = { "text/html": { schema: { type: "string" } } } as const;

const oauthCallbackQueryParameters = [
  {
    name: "code",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Authorization code returned by the IdP",
  },
  {
    name: "state",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "OAuth state parameter (UUID)",
  },
  {
    name: "error",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "OAuth error code (if the IdP rejected the request)",
  },
  {
    name: "iss",
    in: "query",
    required: false,
    schema: { type: "string" },
    description:
      "RFC 9207 issuer identifier of the authorization server that issued the response. Compared with the issuer the request was sent to whenever present.",
  },
] as const;

const oauthCallbackResponses = {
  "200": {
    description:
      "HTML page that closes the popup window. Renders either a success page or an error page (missing params, IdP error, response from another authorization server, code exchange failure, identity mismatch, or persistence failure).",
    headers: STD_RESPONSE_HEADERS,
    content: htmlPage,
  },
} as const;

export const packageIdParam = {
  name: "packageId",
  in: "path",
  required: true,
  description: "Integration package id (e.g. `@official/gmail`).",
  schema: { type: "string", pattern: "^@[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$" },
} as const;

/** A tool name as the code bounds it (`observedToolNameSchema`). */
const TOOL_NAME_MAX_LENGTH = observedToolNameSchema.maxLength as number;
export const toolNameJsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: TOOL_NAME_MAX_LENGTH,
} as const;

export const toolFingerprintParam = {
  name: "fingerprint",
  in: "path",
  required: true,
  description: "The approved definition's fingerprint: 64 lowercase hexadecimal characters.",
  schema: { type: "string", pattern: "^[0-9a-f]{64}$" },
} as const;

export const toolNameParam = {
  name: "toolName",
  in: "path",
  required: true,
  description: `The tool's name as the server lists it, 1 to ${TOOL_NAME_MAX_LENGTH} characters (percent-encode a \`/\`).`,
  schema: toolNameJsonSchema,
} as const;

export const authKeyParam = {
  name: "authKey",
  in: "path",
  required: true,
  description: "Auth key as declared in the manifest's `auths` map.",
  schema: { type: "string", pattern: "^[a-z][a-z0-9_]*$" },
} as const;

const connectionIdParam = {
  name: "connectionId",
  in: "path",
  required: true,
  description: "Integration connection id (UUID).",
  schema: { type: "string", format: "uuid" },
} as const;

const clientIdParam = {
  name: "clientId",
  in: "path",
  required: true,
  description: "Custom OAuth client id (`integration_oauth_clients.id`, UUID).",
  schema: { type: "string", format: "uuid" },
} as const;

export const agentPackageIdParam = {
  name: "agentPackageId",
  in: "path",
  required: true,
  description: "Agent package id (e.g. `@acme/my-agent`).",
  schema: { type: "string", pattern: "^@[a-z0-9][a-z0-9-]*/[a-z0-9][a-z0-9-]*$" },
} as const;

/** The integration as the second package of a two-package path (member pins). */
export const integrationPackageIdParam = {
  ...packageIdParam,
  name: "integrationPackageId",
} as const;

/** A connection set as pins and launch overrides take and return it. */
export const connectionIdSetJsonSchema = {
  type: "array",
  items: { type: "string", format: "uuid" },
  minItems: 0,
  maxItems: MAX_CONNECTIONS_PER_INTEGRATION,
  uniqueItems: true,
  description:
    "A connection set. Absent (no pin, no key) defers to the next cascade layer; `[]` is explicit none: it wins its layer and the run starts without the integration. On an integration the agent marks `required`, `[]` is `required_integration_unbound` wherever nothing imposes a set: a 409 item on a launch or a schedule write (`source` `run_override` / `schedule_override`) and a 409 item on the runs a `[]` pin governs. Under an admin pin or an enforced org default a launch override of `[]` means no addition and is accepted.",
} as const;

/** The org default's set: never empty — none for every agent of the space is deactivation. */
export const orgDefaultConnectionIdSetJsonSchema = {
  ...connectionIdSetJsonSchema,
  minItems: 1,
  description:
    "A connection set of 1 or more ids. An org default spans every agent of the space, so it cannot bind none: deactivating the integration in the space does that.",
} as const;

/** How many schedules a governance write or removal disabled. */
export const schedulesDisabledCountSchema = {
  type: "integer",
  minimum: 0,
  description:
    "How many schedules the removal disabled (`disabled_reason: connection_set_unnamed`); 0 when there was nothing to remove.",
} as const;

/** What removing a pin or an org default answers. */
export const namingLayerRemovalSchema = {
  type: "object",
  required: ["schedules_disabled_count"],
  properties: { schedules_disabled_count: schedulesDisabledCountSchema },
} as const;

/** The schedules a pin or org default removal disables, closing each removal's description. */
export const namingLayerRemovalEffect =
  "The removal's transaction disables (`disabled_reason: connection_set_unnamed`) every enabled schedule it could name a set for — of its space; for a pin, on its agent; for a member pin, of that member — whose fired version uses this integration (declared, not inert) and whose set nothing names afterwards: no `connection_overrides` key, admin pin, pin of its actor or org default, however many connections its actor holds. Their jobs are removed once it commits.";

/** The schedules removing an imposed floor disables, beyond {@link namingLayerRemovalEffect}. */
export const floorRemovalEffect =
  "Removing a floor (an admin pin, an enforced default, or that enforcement) also disables (`disabled_reason: connection_set_unnamed`), in the same transaction, every enabled schedule it governed — for a pin, on its agent; for an enforced default, on every agent of the space no admin pin governs for this integration — that nothing governs afterwards and whose `connection_overrides` set for this integration strictly narrows the removed floor — names only connections of it, and fewer than it holds (`[]` included; ids compared case-insensitively, repeats counted once): under the floor it added nothing, ungoverned it would bind fewer connections, or none. A set naming the whole floor (in any order) binds the same either way; it, a set naming another connection, and a schedule with no key for this integration keep their meaning and are left alone.";

/** The body of an admin pin write, the space's or the organization's. */
export const setPinRequestBody = {
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["connection_ids"],
        properties: {
          connection_ids: {
            ...connectionIdSetJsonSchema,
            description:
              "The WHOLE pinned set, in the order the run binds it — this write replaces it; `[]` pins none (see the set schema). Each connection must belong to this integration and be shared, by the member who owns it, wherever the pin binds (see the operation).",
          },
          allow_additional_connections: {
            type: "boolean",
            default: false,
            description:
              "Whether the run's selection may add to the pinned set. The write replaces it too: absent is `false`, whatever was stored. Refused over `[]` (an empty floor imposes nothing to add to), and while a space where the pin binds enforces a default for this integration (an enforced default is always closed).",
          },
        },
        additionalProperties: false,
      },
    },
  },
} as const;

/** What deleting a team space's own admin pin does where the organization pins the agent. */
const inheritedPinReturn =
  "In a team space where the organization pins the agent for this integration, the space returns to that pin instead: it is a replacement of the floor, so the member pins are deleted when either pin is closed and kept when both are open, and the schedules it names stay enabled; refused with 409 `connection_additions_conflict` when the organization's pin is open and the space enforces a default and runs the agent.";

/** What deleting a team space's own default does where the organization sets one. */
const inheritedDefaultReturn =
  "In a team space where the organization sets a default for this integration, the space returns to it instead: the member pins are deleted when either default is enforced, the schedules it names stay enabled, only those strictly narrowing an enforced floor the organization's soft default does not keep are disabled, and it is refused with 409 `connection_additions_conflict` when the organization's default is enforced and an admin pin in force there, of an agent active there, is open to additions.";

/** The member pins a governance write or removal deletes — stated in full on `upsertSpaceIntegrationPin` only. */
export const memberPinPurgeRule =
  "A member pin never survives under a governance that admits no addition — a closed admin pin or an enforced default — where it would otherwise come back later as an addition or as a selection nobody chose again. So, in the same transaction: writing an admin pin closed, or over a closed one, deletes every member pin of its agent and integration in the space (writing an open pin where there was none, or rewriting an open one, keeps them); removing a closed pin, or an open one while the space enforces a default for the integration, deletes them too; removing an open pin otherwise deletes only those strictly narrowing its floor (only connections of it, fewer than it holds, `[]` included), which added nothing and would bind fewer connections as written; writing or removing a default that is, or was, enforced deletes every member pin of the integration in the space (a closed admin pin left none, and the enforced default closes an open one). The audit records each one (`memberPinsCleared`: `userId`, `agentPackageId`, `connectionIds`).";

/** The pointer the other governance operations carry to {@link memberPinPurgeRule}. */
const memberPinPurgeRef =
  "It deletes the member pins it masks, by the rule stated on `upsertSpaceIntegrationPin`; the audit records each one (`memberPinsCleared`).";

/** What a connection delete does to the schedules of a member pin it empties. */
export const droppedPinEffect =
  "A member pin the delete empties is removed in the delete's transaction, which disables (`disabled_reason: connection_deleted`) its owner's enabled schedules on that pin's agent, in its space, whose fired version uses the integration and whose set nothing else names; their jobs are removed once it commits.";

/** The refusals every connection-set write shares, beyond the per-connection checks. */
export const connectionSetRefusals = `more than ${MAX_CONNECTIONS_PER_INTEGRATION} ids, or a repeated id (compared case-insensitively)`;

/** {@link connectionSetRefusals} on an org-default write. */
export const orgDefaultSetRefusals = `an empty set, ${connectionSetRefusals}`;

export const lockedBySchema = {
  type: ["string", "null"],
  enum: ["admin_pin", "org_default", null],
  description:
    "What binds this connection for every member of the space: `admin_pin` when an admin pin names it (takes precedence), `org_default` when an org default does; null when unlocked. While locked, unsharing or deleting it is refused with 409 `connection_pinned` until an admin removes it from the pin or default.",
} as const;

export const lockedByLevelSchema = {
  type: ["string", "null"],
  enum: ["space", "organization", null],
  description:
    "Where the pin or default `locked_by` names is stored: `space`, a space's own; `organization`, the organization's, in force in every team space that sets none (removed through `/api/org-integrations`). Null when unlocked. Several naming it: a pin before a default, a space's own before the organization's.",
} as const;

// The default is keyed by (space, integration) ONLY — one set per
// integration, NOT one per (integration, auth_key): a set may mix auths, and
// PUT replaces it wholesale.
/** The body of a default write, the space's or the organization's. */
export const setDefaultRequestBody = {
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        // `enforce` carries a server-side default (`false`), so it is
        // optional on the wire — the `default` beside it said as much.
        required: ["connection_ids"],
        properties: {
          connection_ids: {
            ...orgDefaultConnectionIdSetJsonSchema,
            description: "The WHOLE default set (1 or more ids) — this write replaces it.",
          },
          enforce: { type: "boolean", default: false },
        },
        additionalProperties: false,
      },
    },
  },
} as const;

/** The default in force in a space, and where it is stored. */
const integrationDefaultSchema = {
  type: "object",
  required: [
    "integration_package_id",
    "connection_ids",
    "enforce",
    "level",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    integration_package_id: { type: "string" },
    connection_ids: orgDefaultConnectionIdSetJsonSchema,
    enforce: { type: "boolean" },
    level: {
      type: "string",
      enum: ["space", "organization"],
      description:
        "Where the default in force is stored: the space's own, or the organization's a team space holding none inherits.",
    },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
} as const;

/** What writing a default answers: the stored default, and the schedules un-enforcing it disabled. */
const integrationDefaultWriteSchema = {
  type: "object",
  required: [...integrationDefaultSchema.required, "schedules_disabled_count"],
  properties: {
    ...integrationDefaultSchema.properties,
    schedules_disabled_count: {
      ...schedulesDisabledCountSchema,
      description:
        "How many schedules the write disabled (`disabled_reason: connection_set_unnamed`): only writing an enforced default back with `enforce: false` disables any; 0 otherwise.",
    },
  },
} as const;

const integrationSummarySchema = {
  type: "object",
  // Only `id` is guaranteed: this list supports the `?fields=` projection
  // (projectFields forces `id`, drops every other key on request).
  required: ["id"],
  properties: {
    id: { type: "string" },
    manifest: { type: "object", additionalProperties: true },
    orgId: { type: ["string", "null"] },
    source: { type: "string", enum: [...packageSourceValues] },
    active: { type: "boolean" },
    block_user_connections: SPACE_BLOCK,
    refuse_broader_connections: SPACE_REFUSAL,
    organization: ORGANIZATION_BLOCK,
    ...BLOCK_IN_FORCE,
  },
} as const;

/** Connection variables (AFPS §7.12): variable name → submitted string value. */
const connectionVariablesSchema = {
  type: "object",
  propertyNames: { type: "string", maxLength: 64 },
  additionalProperties: { type: "string", maxLength: 2048 },
  description:
    "Connection variables (AFPS §7.12): the non-secret values choosing this connection's upstream (e.g. a self-hosted instance URL), one per variable the integration declares in `variables.schema`. Required when the integration declares variables — also on a reconnect, which re-acquires the credential for the values submitted — and refused when it declares none. Each value is validated against the schema, must leave every URL template the auth uses renderable, and every rendered URL must pass the platform's egress controls; a refusal is a 400 `validation_failed` whose entries name `variables.<name>`.",
} as const;

// CASING: this connection wire shape mixes camelCase and snake_case by policy,
// not by oversight. `id`, `spaceId`, `expiresAt`, `createdAt`, `updatedAt` are the
// universal DB-convention carve-outs (camelCase everywhere per
// docs/CASING_CONVENTIONS.md); every other field (`integration_package_id`, `auth_key`, `account_id`,
// `identity_claims`, `scopes_granted`, `needs_reconnection`, `owner_type`,
// `owner_id`, `shared_here`, `client_ref`) is snake_case wire. Matches the
// serializer output (spec==runtime) — do NOT normalize either way.
export const connectionScopeSchema = {
  type: "string",
  enum: [...CONNECTION_SCOPES],
  description:
    "Whether the row belongs to the organization or to one space, fixed when it is created. `org`: a member's own connection; it serves its owner in each space its minting OAuth client reaches, and other members where it is shared (`all_team_spaces` or one share per space), always within that reach. `space`: owned by an end user or created by a delegated credential (API key, third-party token): it lives in `spaceId` alone.",
} as const;

export const connectionActionsSchema = {
  type: "array",
  items: { type: "string", enum: [...CONNECTION_ACTIONS] },
  description:
    "What the caller may do with this connection: `rename`, `reconnect` (its owner renews it in place, whether or not it is flagged `needs_reconnection`; absent when the stored upstream account is not identified, since a renewal could not be verified against it), `share` (into a space it reaches), `share_all_team_spaces` (all current and future team spaces, organization owners and admins only) or `unshare_here` (withdraw it from the current space).",
} as const;

/** The `reconnect_blocked_by` value no change of rights lifts, on every list carrying the field. */
export const unidentifiedAccountDescription =
  "`unidentified_account`: the service gave no account id when it was connected, so a renewal could not be checked against the same account; no change of rights lifts it.";

export const spaceIdSchema = {
  type: ["string", "null"],
  description: "The one space a space-scoped connection lives in; `null` for an org-scoped one.",
} as const;

export const sharedHereSchema = {
  type: "boolean",
  description:
    "Whether the connection is shared into the space the request is made from. `false` where the request names no space (the account surface, connect responses).",
} as const;

/** The owner only, when the credential is not bound to one space. */
export const connectionAccessPropSchema = {
  $ref: "#/components/schemas/ReachAccess",
  description:
    "Owner only: the connection's whole access, as `PUT …/connections/{connectionId}/access` takes it. `space_ids` is empty while `all_team_spaces` is true, and names only the spaces the credential can see. Absent for anyone else.",
} as const;

/** The owner only (absent otherwise): the spaces the connection is shared into. */
export const sharedSpaceIdsSchema = {
  type: "array",
  items: { type: "string" },
  description:
    "Owner only: every space whose members may use the connection by an explicit pick, the team axis included — every one, or to a credential bound to a space, that space at most. Absent for anyone else.",
} as const;

/** The owner only (absent otherwise). */
export const originSpaceIdSchema = {
  type: ["string", "null"],
  description:
    "Owner only: the space an org-scoped connection was connected from — a space blocking member connections still accepts it. `null` for a space-scoped connection, once that space is deleted, or to a credential bound to another space. Absent for anyone else.",
} as const;

/** A space by id and name. */
export const namedSpaceSchema = {
  type: "object",
  required: ["id", "name"],
  properties: {
    id: { type: "string" },
    name: { type: "string" },
  },
} as const;

export const shareableSpacesSchema = {
  type: "array",
  items: namedSpaceSchema,
  description:
    "The team spaces this caller may share the connection into now — a credential bound to a space, that space at most. The owner's only.",
} as const;

/** When a connection was last reconnected; shared by the connection summary and the account list. */
export const connectionReconnectedAtSchema = {
  type: ["string", "null"],
  format: "date-time",
  description:
    "When the owner last reconnected the connection: a user-initiated re-acquisition of its credential on the same row (a reconnect, including a scope step-up). A token refresh, a rename, a share or a default change does not move it. `null` when no reconnect is recorded; `createdAt` (`connected_at` on the account list) then says when it was connected.",
} as const;

/** When a connection was last used, read from the call journal. */
export const connectionLastUsedAtDescription =
  "When the newest call journaled with the connection was made (its `called_at`, else when it was recorded): a request dispatched with the connection by a run, a chat or the credential proxy, whatever the upstream answered; token refreshes are not journaled. For a user whose credential is confined to nothing (a dashboard session), the newest call made in any space. For a credential confined to an organization or to spaces (an API key, a space-pinned token), the newest call made within that organization and those spaces, as `GET /api/me/connections/{connectionId}/calls` lists them to it. `null` when no call is recorded, which does not prove the connection was never used: a call made before the journal recorded its context (runs, chat) has no row.";

export const integrationConnectionSchema = {
  type: "object",
  required: [
    "id",
    "integration_package_id",
    "auth_key",
    "account_id",
    "identity_claims",
    "scopes_granted",
    "needs_reconnection",
    "needs_reconnection_cause",
    "needs_reconnection_at",
    "expiresAt",
    "owner_type",
    "owner_id",
    "label",
    "scope",
    "spaceId",
    "shared_here",
    "client_ref",
    "variables",
    "reconnected_at",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    integration_package_id: { type: "string" },
    auth_key: { type: "string" },
    account_id: { type: "string" },
    identity_claims: { type: ["object", "null"], additionalProperties: true },
    scopes_granted: { type: "array", items: { type: "string" } },
    requested_scopes: {
      type: "array",
      items: { type: "string" },
      description:
        "The scopes a server asked for (HTTP 403 `insufficient_scope`) that the connection does not hold: the step-up the owner can grant by reconnecting with them (`initiateIntegrationConnect` with `connection_id` and `scopes`). Empty when none; cleared once a reconnect grants them. The owner's only.",
    },
    needs_reconnection: { type: "boolean" },
    ...NEEDS_RECONNECTION_RECORD_PROPERTIES,
    expiresAt: { type: ["string", "null"], format: "date-time" },
    owner_type: { type: "string", enum: ["user", "end_user"] },
    owner_id: { type: "string" },
    owner_name: {
      type: ["string", "null"],
      description:
        "Display name of the connection's owner (member name, or end-user name falling back to its external id); null when the owner row was deleted. Returned by the list surfaces, which include connections other members share into the space; absent from the single-connection write responses, where the row is the caller's own.",
    },
    locked_by: {
      ...lockedBySchema,
      description: `${lockedBySchema.description} Returned by the list surfaces only, like \`owner_name\`: for the caller's own connection, a lock in any space (what its delete checks); for another's, a lock of the current space.`,
    },
    locked_by_level: {
      ...lockedByLevelSchema,
      description: `${lockedByLevelSchema.description} Returned with \`locked_by\`.`,
    },
    label: {
      type: "string",
      description:
        "User-given name. Always present — the column is NOT NULL, because a run binding several connections of one integration addresses each by its label.",
    },
    scope: connectionScopeSchema,
    spaceId: spaceIdSchema,
    shared_here: sharedHereSchema,
    shared_space_ids: sharedSpaceIdsSchema,
    access: connectionAccessPropSchema,
    origin_space_id: originSpaceIdSchema,
    allowed_actions: {
      ...connectionActionsSchema,
      description: `${connectionActionsSchema.description} List surfaces only.`,
    },
    shareable_spaces: {
      ...shareableSpacesSchema,
      description: `${shareableSpacesSchema.description} List surfaces only.`,
    },
    client_ref: {
      type: ["string", "null"],
      description:
        "The OAuth client that minted this connection: an `integration_oauth_clients.id` (own credentials or an adopted platform client), or the URL of this instance's client metadata document (its `client_id`, under `/oauth/client-metadata`). Null for non-oauth2 auths. The connection is bound to it — changing it requires reconnecting.",
    },
    variables: {
      type: ["object", "null"],
      additionalProperties: { type: "string" },
      description:
        "The connection variables (AFPS §7.12) the connection's upstream was chosen with — non-secret and displayable (e.g. an instance URL). Null when the integration declares none. Changing them is a reconnect.",
    },
    reconnected_at: connectionReconnectedAtSchema,
    createdAt: {
      type: "string",
      format: "date-time",
      description:
        "When the connection was created: the same instant the account list (`GET /api/me/connections`) names `connected_at`. A reconnect keeps it (`reconnected_at`).",
    },
    updatedAt: { type: "string", format: "date-time" },
  },
} as const;

/**
 * A connection as the list surfaces return it (`GET /api/integrations/{packageId}/connections`,
 * `auths[].connections` of `GET /api/integrations/{packageId}`): the summary plus its last use.
 */
const listedIntegrationConnectionSchema = {
  ...integrationConnectionSchema,
  properties: {
    ...integrationConnectionSchema.properties,
    reconnect_blocked_by: {
      type: ["string", "null"],
      enum: ["unidentified_account", "this_space", null],
      description: `Why \`allowed_actions\` lacks \`reconnect\`; \`null\` when it holds it. ${unidentifiedAccountDescription} \`this_space\`: the renewal cannot start from the request space: the caller lacks \`integrations:connect\` there, the integration no longer declares the connection's auth, or no OAuth client available there serves it (another space may, see \`reconnect_space_id\` of \`GET /api/me/connections\`). Present only on a row the caller owns.`,
    },
    lastUsedAt: {
      type: ["string", "null"],
      format: "date-time",
      description: `${connectionLastUsedAtDescription} Present only on a row the caller owns, or on every row when the caller holds \`integrations:configure\` in the request space (the permission that reads the space's call journal, \`GET /api/integrations/calls\`); absent otherwise. On a row the caller owns, the rules above apply. On a row the caller does not own, it covers only the calls made in the request space, the ones \`GET /api/integrations/calls\` lists.`,
    },
  },
} as const;

const clientFingerprintAndRefreshErrorProps = {
  client_id_fingerprint: {
    type: ["string", "null"],
    description:
      "For a client that adopts a platform client, an opaque `sys_`-prefixed fingerprint of its client_id; `null` otherwise, or when the platform no longer provides that client.",
  },
  last_refresh_error: {
    type: ["string", "null"],
    description:
      "The RFC 6749 `error` code of the last token-refresh failure the authorization server blamed on this client, cleared by the next refresh through it that succeeds. `null` when none.",
  },
  last_refresh_error_at: { type: ["string", "null"], format: "date-time" },
} as const;

/** Where a client serves beyond its integration's home, and what the caller may do with it. */
const clientAccessProps = {
  access: {
    $ref: "#/components/schemas/ReachAccess",
    description:
      "Where the client serves beyond its integration's home space (always reached; a platform integration has none), as PUT .../oauth-clients/{clientId}/access takes it. `space_ids` names only the spaces the caller can see (an organization administrator sees them all).",
  },
  allowed_actions: {
    type: "array",
    items: { type: "string", enum: [...OAUTH_CLIENT_ACTIONS] },
    description:
      "What the caller may do with this client: `edit` (PATCH), `delete` (DELETE), `manage_access` (PUT .../access). Judged with `org-integrations:configure` when the client has an axis of the organization, otherwise by its integration's governance: `integrations:configure` in the integration's home space, `org-integrations:configure` for a platform integration. An adopted platform client has nothing to edit; an auto-provisioned one is never edited, its access never changes, and only `org-integrations:configure` deletes it. `delete` is absent while `default_in_use` is true.",
  },
  default_in_use: {
    type: "boolean",
    description:
      "True for the organization default while another manual client reaches every space: deleting it or narrowing its access is refused (409 `default_client_in_use`) until that client is made the default. False otherwise.",
  },
} as const;

/** The optional `access` of a creation (register or adopt). */
const clientCreateAccessProp = {
  $ref: "#/components/schemas/ReachAccess",
  description:
    "Optional: where the client serves beyond its integration's home space (see PUT .../oauth-clients/{clientId}/access for the rules). Omitted, it serves the integration's home alone, or every team space (the team axis) for a platform integration, which has no home.",
} as const;

// Shared by GET .../clients and PUT .../default-client (space and organization
// levels) — both return the available-clients list so the UI re-badges the
// default in one round-trip.
export const integrationClientsListSchema = {
  type: "object",
  required: [
    "object",
    "data",
    "hasMore",
    "default",
    "automatic",
    "org_default_ref",
    "default_enforced",
  ],
  properties: {
    object: { type: "string", enum: ["list"] },
    hasMore: { type: "boolean" },
    org_default_ref: {
      type: ["string", "null"],
      format: "uuid",
      description:
        "The organization default for this auth, or `null` when the organization has none: what a space that inherits connects through, named even when the space chose its own.",
    },
    default_enforced: {
      type: "boolean",
      description:
        "Whether the organization enforces its default (`PUT /api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/enforcement`). While `true`, a connect in any space uses the organization default, whatever the space chose: `default` and `automatic` name it on a space list, and a space's choice of a default, a `client_ref` naming another client on a connect, and the registration of a client short of every team space are each refused with 409 `oauth_client_enforced`. The choices the spaces already hold are kept and apply again once released.",
    },
    overrides: {
      type: "array",
      description:
        "Organization lists only: the spaces the caller can see that hold a choice of their own (another member's personal space is never named), by name, as every organization setting lists its overriding spaces. A space inheriting the organization default is not listed. While the organization enforces its default (`default_enforced`), these stored choices are kept and apply nowhere. `POST /api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/reset` drops them.",
      items: {
        ...namedSpaceSchema,
        required: [...namedSpaceSchema.required, "value", "can_reset"],
        properties: {
          ...namedSpaceSchema.properties,
          value: {
            type: "string",
            format: "uuid",
            description: "The `client_ref` of the client the space chose.",
          },
          can_reset: {
            type: "boolean",
            description:
              "The caller holds `integrations:configure` in the space: the reset takes it.",
          },
        },
      },
    },
    default: {
      type: ["object", "null"],
      description:
        "The client a connect uses by default at the listed level, or `null` when there is none. On a space list it is resolved at read time, nothing stored: the space's own choice (`inherited: false`); otherwise the organization default when it reaches the space, else the one client reaching it (`inherited: true`); `null` when several reach it and none is chosen, where a connect without `client_ref` is a 409 `oauth_client_default_missing`. On an organization list: the organization default (`inherited: false`). Every listed client but an `auto_provisioned` one is a valid `client_ref` for PUT .../default-client: an auto-provisioned (DCR) client is listed for display and deletion, never a default.",
      required: ["client_ref", "inherited"],
      properties: {
        client_ref: { type: "string", format: "uuid" },
        inherited: { type: "boolean" },
      },
      additionalProperties: false,
    },
    automatic: {
      type: ["object", "null"],
      description:
        "What « Automatique » resolves to on a space list, the space's own choice aside: the organization default when it reaches the space, else the one client reaching it; `null` when several reach it and none is the organization default, and always `null` on an organization list. Resolved at read time, like `default`.",
      required: ["client_ref"],
      properties: { client_ref: { type: "string", format: "uuid" } },
      additionalProperties: false,
    },
    data: {
      type: "array",
      items: {
        type: "object",
        required: [
          "client_ref",
          "access",
          "allowed_actions",
          "default_in_use",
          "system_client_ref",
          "available",
          "server_changed",
          "client_id",
          "client_id_fingerprint",
          "last_refresh_error",
          "last_refresh_error_at",
          "auto_provisioned",
          "has_client_secret",
          "token_endpoint_auth_method",
          "redirect_uri",
          "connection_count",
          "createdAt",
        ],
        properties: {
          client_ref: { type: "string", format: "uuid" },
          ...clientAccessProps,
          system_client_ref: {
            type: ["string", "null"],
            description:
              "The id of the platform client this client adopts (one of the auth's `system_clients`), or `null` for a client registered with its own credentials.",
          },
          available: {
            type: "boolean",
            description:
              "False when the client adopts a platform client the deployment no longer provides: it mints and refreshes nothing, and can only be deleted. True otherwise.",
          },
          server_changed: {
            type: "boolean",
            description:
              "True when the client's credentials were saved for another authorization server than the one the integration declares now (another `issuer`, or a token endpoint on another origin): they are not sent there, and connecting through the client is refused with 409 `oauth_client_server_changed` until they are saved again. Judged on the integration's declaration alone, its `issuer` metadata not read: a token endpoint that only this metadata names does not show here, but the connect is refused all the same. Always false for an adopted or auto-provisioned client, and for one whose server was not recorded.",
          },
          client_id: {
            type: ["string", "null"],
            description:
              "The registered OAuth client_id; `null` for a client that adopts a platform client (the real client_id is a deployment secret, see `client_id_fingerprint`). Display-only; the connect/refresh keyspace is `client_ref`.",
          },
          ...clientFingerprintAndRefreshErrorProps,
          auto_provisioned: { type: "boolean" },
          has_client_secret: { type: "boolean" },
          token_endpoint_auth_method: {
            type: ["string", "null"],
            enum: ["client_secret_post", "client_secret_basic", "none", null],
            description:
              "Method declared for this client, overriding the manifest's. `none` = PUBLIC client (no secret at the provider). `null` = undeclared.",
          },
          redirect_uri: { type: ["string", "null"] },
          connection_count: {
            type: "integer",
            minimum: 0,
            description:
              "The connections of the organization this client minted. Deleting the client deletes exactly these, so zero means it can be deleted without losing a connection.",
          },
          createdAt: {
            type: "string",
            format: "date-time",
            description: "When the client was registered; client lists are ordered by it.",
          },
        },
      },
    },
  },
} as const;

const oauthClientSchema = {
  type: "object",
  required: [
    "id",
    "access",
    "allowed_actions",
    "default_in_use",
    "integration_package_id",
    "auth_key",
    "system_client_ref",
    "client_id",
    "client_id_fingerprint",
    "last_refresh_error",
    "last_refresh_error_at",
    "has_client_secret",
    "token_endpoint_auth_method",
    "redirect_uri",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    id: {
      type: "string",
      format: "uuid",
      description:
        "Row UUID — the `client_ref` handle passed to the update / delete / default-client routes.",
    },
    ...clientAccessProps,
    integration_package_id: { type: "string" },
    auth_key: { type: "string" },
    system_client_ref: {
      type: ["string", "null"],
      description:
        "The id of the platform client this client adopts, or `null` for a client registered with its own credentials.",
    },
    client_id: {
      type: ["string", "null"],
      description:
        "The registered OAuth client_id; `null` for a client that adopts a platform client (a deployment secret, see `client_id_fingerprint`).",
    },
    ...clientFingerprintAndRefreshErrorProps,
    has_client_secret: { type: "boolean" },
    token_endpoint_auth_method: {
      type: ["string", "null"],
      enum: ["client_secret_post", "client_secret_basic", "none", null],
      description:
        "Client-authentication method declared for THIS client, overriding the integration manifest's. `none` means a PUBLIC client: the app is registered at the provider without a secret and authenticates by `client_id` alone. `null` means undeclared — the manifest's value applies.",
    },
    redirect_uri: { type: ["string", "null"] },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
} as const;

/** The list envelope of `listResponse`, its `data` items the component schema `item`. */
export const listSchemaOf = (item: string) =>
  ({
    type: "object",
    required: ["object", "data", "hasMore"],
    properties: {
      object: { type: "string", enum: ["list"] },
      hasMore: { type: "boolean" },
      data: { type: "array", items: { $ref: `#/components/schemas/${item}` } },
    },
  }) as const;

export const scopeSetIdParam = {
  name: "scopeSetId",
  in: "path",
  required: true,
  description: "Scope set id (`integration_scope_sets.id`, UUID).",
  schema: { type: "string", format: "uuid" },
} as const;

export const scopeSetCreateBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "scopes"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 80, description: "Trimmed; unique per auth." },
    description: { type: "string", maxLength: 300, description: "Trimmed; empty means none." },
    scopes: {
      type: "array",
      minItems: 1,
      uniqueItems: true,
      items: { type: "string" },
      description:
        "OAuth scope tokens, every one a value of the auth's `scope_catalog` (a 400 otherwise).",
    },
  },
} as const;

export const scopeSetUpdateBodySchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    name: scopeSetCreateBodySchema.properties.name,
    description: {
      type: ["string", "null"],
      maxLength: 300,
      description: "`null` clears it.",
    },
    scopes: scopeSetCreateBodySchema.properties.scopes,
  },
} as const;

const oauthClientAdoptBodySchema = {
  type: "object",
  description:
    "Adopt a client the platform provides: the registered client holds no credential of its own and uses the platform's.",
  required: ["system_client_ref"],
  properties: {
    system_client_ref: {
      type: "string",
      pattern: "^[\\w.-]+$",
      description:
        "One of the `system_client_ref` listed in the auth's `system_clients` (`GET /api/integrations/{packageId}`). Any other value is a 400; one this organization already adopted for this auth is a 409 `system_client_already_adopted`.",
    },
    access: clientCreateAccessProp,
  },
  additionalProperties: false,
} as const;

const oauthClientOwnBodySchema = {
  type: "object",
  description: "Register a client with its own credentials (BYO-app).",
  required: ["client_id"],
  properties: {
    client_id: { type: "string", minLength: 1 },
    client_secret: {
      type: "string",
      minLength: 1,
      description:
        "REQUIRED unless `token_endpoint_auth_method` is `none`. A public client is declared, never inferred: omitting the secret under any other method is rejected with 400 rather than silently registering a public client.",
    },
    token_endpoint_auth_method: {
      type: "string",
      enum: ["client_secret_post", "client_secret_basic", "none"],
      description:
        "Explicit client-authentication method for this client, overriding the manifest's. Send `none` to register a PUBLIC client (no secret at the provider), and then send no `client_secret`. Omit to leave it undeclared, in which case the manifest's value applies — and a `client_secret` is then mandatory.",
    },
    redirect_uri: { type: "string", format: "uri" },
    access: clientCreateAccessProp,
  },
  additionalProperties: false,
} as const;

const oauthClientCreateBodySchema = {
  oneOf: [oauthClientAdoptBodySchema, oauthClientOwnBodySchema],
} as const;

const oauthClientUpdateBodySchema = {
  type: "object",
  description:
    "Merge semantics (RFC 7396): an absent field is left unchanged. `client_secret` and `token_endpoint_auth_method` are written together: sending neither keeps both. Sending a `client_secret`, or `token_endpoint_auth_method: none`, saves the credentials for the authorization server the integration declares now; no other edit does. There is no `client_id`: the connections a client minted refresh only with the `client_id` their tokens were issued to, so a new `client_id` is a new client — register it, make it the default, then delete this one.",
  properties: {
    client_secret: {
      type: "string",
      description:
        "OMIT to preserve the stored secret. An empty string CLEARS it and is accepted only together with `token_endpoint_auth_method: none`; alone it is rejected with 400.",
    },
    token_endpoint_auth_method: {
      type: "string",
      enum: ["client_secret_post", "client_secret_basic", "none"],
      description:
        "Explicit client-authentication method for this client, overriding the manifest's. Send `none` to declare a PUBLIC client (no secret at the provider). Omitted beside a new `client_secret`, the stored method is kept — except a public client's `none`, which gives way to the manifest's value; sent alone, it changes the method of the stored secret.",
    },
    redirect_uri: {
      type: ["string", "null"],
      format: "uri",
      description:
        "Omit to keep the stored value; `null` clears it (the platform callback applies).",
    },
  },
  additionalProperties: false,
} as const;

const setDefaultClientBodySchema = {
  type: "object",
  required: ["client_ref"],
  properties: {
    client_ref: {
      type: ["string", "null"],
      format: "uuid",
      description:
        "The space's default client — a `client_ref` listed by GET .../clients, any client reaching the space but an auto-provisioned one. `null` drops the space's choice: its default is then resolved when read (see the client list's `default`).",
    },
  },
  additionalProperties: false,
} as const;

export const defaultClientEnforcementBodySchema = {
  type: "object",
  required: ["enforced"],
  properties: {
    enforced: {
      type: "boolean",
      description:
        "`true` enforces the organization default on every space; `false` releases it, and each space's stored choice applies again.",
    },
  },
  additionalProperties: false,
} as const;

export const setOrgDefaultClientBodySchema = {
  type: "object",
  required: ["client_ref"],
  properties: {
    client_ref: {
      type: "string",
      format: "uuid",
      description: "The organization default — a `client_ref` from GET .../clients.",
    },
  },
  additionalProperties: false,
} as const;

const authStatusSchema = {
  type: "object",
  required: [
    "auth_key",
    "type",
    "required",
    "scopes",
    "resource",
    "connections",
    "ready",
    "has_oauth_client",
    "system_clients",
    "client_auto_provisioned",
  ],
  properties: {
    auth_key: { type: "string" },
    type: {
      type: "string",
      enum: ["oauth2", "api_key", "basic", "mtls", "custom"],
      description:
        "Auth method type (AFPS §7.2). For `mtls`, client cert + key are supplied via `credentials.schema` and injected at runtime through `delivery.files`.",
    },
    required: {
      type: "boolean",
      description:
        'Whether the integration cannot serve a run without a connection: true on every auth when its `_meta["dev.appstrate/connection"].requirement` is `required`, and on an auth carrying the per-auth form `_meta["dev.appstrate/auth"].required: true`; false otherwise. Unrelated to an agent\'s `integrations_configuration.<id>.required`.',
    },
    scopes: {
      type: "array",
      items: { type: "string" },
      description:
        "What a new connection of this auth requests when its kickoff sends no `scopes`: the auth's manifest `required_scopes` and the scopes of the integration's `default_tools`, those of the tools blocked here left out.",
    },
    resource: {
      type: ["string", "null"],
      description:
        "RFC 8707 resource indicator declared by the manifest (`auths.{key}.resource`). AFPS §7.3 name — matches the RFC.",
    },
    connections: { type: "array", items: listedIntegrationConnectionSchema },
    ready: {
      type: "boolean",
      description:
        "Server-authoritative usability: true when ≥1 connection here is not flagged for reconnection. Single source so clients never re-derive connection state. Agent-agnostic — a run's authoritative readiness still comes from validateInlineRun.",
    },
    has_oauth_client: {
      type: "boolean",
      description:
        "True when an OAuth client is registered for this auth, in this space or at the org level (inherited) — with its own credentials or by adopting a platform client.",
    },
    system_clients: {
      type: "array",
      description:
        "The shared OAuth clients the platform provides for this auth (`SYSTEM_INTEGRATIONS`), which an administrator may adopt by registering a client with `system_client_ref` (`POST .../auths/{authKey}/oauth-clients`). They are offered, never used on their own: an auth with one and no registered client is not connectable. Empty for a non-oauth2 or auto-provisioned auth.",
      items: {
        type: "object",
        required: ["system_client_ref", "has_client_secret", "token_endpoint_auth_method"],
        properties: {
          system_client_ref: { type: "string" },
          has_client_secret: {
            type: "boolean",
            description: "False for a public client (PKCE alone).",
          },
          token_endpoint_auth_method: {
            type: ["string", "null"],
            enum: ["client_secret_post", "client_secret_basic", "none", null],
            description: "The method the platform declares for it; `null`: the manifest's.",
          },
        },
      },
    },
    client_auto_provisioned: {
      type: "boolean",
      description:
        'True for an oauth2 auth declaring `token_endpoint_auth_method: "none"` on a remote MCP integration (`source.kind: "remote"`) or with an authorization server chosen per connection. Its OAuth client is provisioned automatically at connect time — discovery of the authorization server (RFC 9728 → RFC 8414), then this instance\'s Client ID Metadata Document of that server as a public client (`GET /oauth/client-metadata/{document}`) when the server accepts one and the instance can serve it (see `INTEGRATION_OAUTH_CIMD` in docs/ENV.md), else RFC 7591 dynamic registration of a public client — so no pre-registered client is required.',
    },
  },
} as const;

const toolCatalogEntrySchema = {
  type: "object",
  required: ["name", "status", "organization_status", "unblocked_status", "origin", "modified"],
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    status: {
      type: "string",
      enum: ["available", "missing", "pending", "blocked"],
      description:
        "What this space can do with the tool. `available`: usable. `missing`: the manifest or an approval names it and the server no longer lists it. `pending`: the server lists a tool the organization approved, declared or not, only at definitions it did not approve; or an undeclared tool of a closed catalog the organization did not approve. A declared tool's first listed definition is approved automatically, and the integration's `tool_admission` rule may approve the others when they are listed (`GET /api/org-integrations/{scope}/{name}/tool-policy`). `blocked`: the space or the organization refuses it, whatever its definition (`block_level`).",
    },
    organization_status: {
      type: "string",
      enum: ["available", "missing", "pending", "blocked"],
      description:
        "What the organization's decisions alone make of the tool, judged against the same listings, a block of this space aside. `pending`: a listed definition waits for the organization's decision. When two connections list the tool at two definitions and the organization approved one, it is `pending` while `status` stays `available`: a call through the connection listing the approved definition passes, one through the other is refused. `blocked`: the organization blocks it.",
    },
    unblocked_status: {
      type: "string",
      enum: ["available", "missing", "pending"],
      description:
        "What `status` is with every block lifted; `status` when nothing blocks it. `pending` on a blocked tool: lifting its block only sends it to review.",
    },
    block_level: {
      type: "string",
      enum: ["space", "organization"],
      description:
        "A `blocked` tool only: who blocked it. `organization`: an organization block, which holds in every space and which no space can lift (it wins when both levels block). `space`: this space's own block.",
    },
    origin: {
      type: "string",
      enum: ["declared", "approved", "listed"],
      description:
        "`declared`: in the manifest's catalog. `approved`: undeclared, approved by the organization. `listed`: only the server lists it.",
    },
    modified: {
      type: "boolean",
      description:
        "A tool holding an approval, declared or not: a listed definition is not one the organization approved. A declared tool holding none: a listing carries a definition that changed since first seen (a signal only: it stays `available`, and nothing acknowledges it).",
    },
    policy: {
      type: "object",
      properties: {
        required_scopes: {
          type: "object",
          additionalProperties: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
} as const;

/**
 * The verdict of a credential-proxy call outside a run naming no connection
 * (`proxyConnectionVerdict`): the integration detail's `proxy_connection`, and each
 * `not_ready` entry of `GET /api/credential-proxy/tools`.
 */
export const PROXY_CONNECTION_STATUSES = [
  "ready",
  "must_choose",
  "needs_reconnection",
  "none",
  "optional",
  "not_permitted",
  "default_unavailable",
  "unusable",
  "proxy_closed",
  "not_required",
  "not_published",
] as const;

export const proxyConnectionVerdictProperties = {
  status: {
    ...extensibleEnum(PROXY_CONNECTION_STATUSES),
    description:
      "`not_required` — the integration declares no auths (AFPS §7.2): it binds no connection, the proxy has nothing to inject, the server sync reaches its server directly, and outside a run its tools are listed and called without a connection (`/api/credential-proxy/tools`, `/tools/call`). `ready` — one connection is bound and passes its health checks. `must_choose` — several connections apply, or only connections other members shared (`must_choose_connection`): a call names one. `needs_reconnection` — the bound connection must be reconnected. `none` — no connection in reach (`not_connected`): no call goes out, but the server's listing and identity reads (`POST …/tool-snapshot/refresh`, `POST …/discover`) still read it without a credential, unless its URL renders only from a connection's variables. `optional` — no connection in reach of an integration whose connection is optional (`_meta[\"dev.appstrate/connection\"].requirement` `optional`): a call outside a run goes out without a credential, and its tools are listed and called without a connection (Streamable HTTP only: an SSE server is neither listed nor called outside a run); connecting stays available (the `not_connected` item says how). `not_permitted` — the caller holds neither `credential-proxy:call` nor `credential-proxy:call-own`, which the proxy route requires, or an enforced org default governs the integration and the caller holds only `credential-proxy:call-own` (`call_permission_required`). `default_unavailable` — the org default cannot bind: a member is gone or on another auth (`pinned_connection_unavailable`), the set is empty (`required_integration_unbound`) or past the cap (`connection_set_too_large`). `unusable` — the bound connection cannot serve the call (`insufficient_scopes`, `auth_serves_no_selected_tool`, or another selection refusal). `proxy_closed` — the space closes the credential proxy outside a run (`credential_proxy_open: false`): whatever the caller's role and connections, a call outside a run answers `403 credential_proxy_closed`, and only a run reaches the integration's connections. `not_published` — the integration has no published version, so the proxy answers `404` to any call outside a run whatever the connections (publish one); it outranks every other status.",
  },
  imposed: {
    type: "boolean",
    description:
      "An ENFORCED org default governs the integration in this space: its connection is the space admins' to set, never the caller's.",
  },
} as const;

const integrationDetailSchema = {
  type: "object",
  required: [
    "display_name",
    "icon",
    "manifest",
    "auths",
    "tool_catalog",
    "tool_snapshot",
    "allow_undeclared_tools",
    "active",
    "block_user_connections",
    "refuse_broader_connections",
    "organization",
    "user_connections_blocked",
    "platform_redirect_uri",
    "proxy_connection",
    "availability",
  ],
  properties: {
    display_name: {
      type: "string",
      description:
        "The integration's name: its DRAFT manifest's `display_name`, else its id — the name the integration list shows. `manifest` is the one connecting reads (the latest published version), so its own `display_name` may be an earlier one.",
    },
    icon: {
      type: ["string", "null"],
      description:
        "The integration's icon: its DRAFT manifest's `icon` (an Iconify id or an image URL), `null` when it declares none. Read with `display_name`.",
    },
    manifest: { type: "object", additionalProperties: true },
    // The library's projection for the current space (`packageAvailabilityIn`).
    availability: { $ref: "#/components/schemas/PackageAvailability" },
    auths: { type: "array", items: authStatusSchema },
    // Effective agent-facing tool catalog. Resolved server-side from the
    // `source.server.tools` (local source) minus `hidden_tools` and
    // auto-hidden connect.tool primitives. Falls back to
    // `manifest.tools_policy` keys when a local server declares no catalog.
    tool_catalog: { type: "array", items: toolCatalogEntrySchema },
    tool_snapshot: {
      oneOf: [
        {
          type: "object",
          required: ["connection_id", "listed_at", "truncated", "added", "missing", "modified"],
          properties: {
            connection_id: { type: ["string", "null"], format: "uuid" },
            listed_at: { type: "string", format: "date-time" },
            truncated: { type: "boolean" },
            added: {
              type: "integer",
              description:
                "Tools the server lists that the manifest does not declare, the organization has not approved, and neither it nor the space blocked.",
            },
            missing: {
              type: "integer",
              description: "Tools the manifest or an approval names that no listing returns.",
            },
            modified: {
              type: "integer",
              description:
                "Entries of `tool_catalog` flagged `modified`: for a tool holding an approval, a listed definition the organization did not approve; for a declared tool holding none, a listed definition that changed since first seen.",
            },
          },
        },
        { type: "null" },
      ],
      description:
        "The latest stored listing of the server behind `tool_catalog`, summarised; `null` when none was recorded yet.",
    },
    // AFPS §4.4 — the tool(s) an agent inherits when it declares this
    // integration without an `integrations_configuration.<id>.tools`
    // selection. Pairs with `tool_catalog` so a builder sees what is on by
    // default vs what must be selected explicitly. Absent when the
    // integration declares no default. Resolution: omitted → inherits this;
    // `[]` → none; `[..]` → exactly those; `"*"` → all upstream tools.
    default_tools: {
      oneOf: [
        { type: "array", items: { type: "string" } },
        { type: "string", enum: ["*"] },
      ],
    },
    // AFPS §7.8 — opt-in surfaced verbatim from the manifest. When `true`,
    // the agent editor MAY offer the "all upstream tools" toggle that sets
    // `integrations_configuration.<id>.tools = "*"`. Default `false`.
    allow_undeclared_tools: { type: "boolean" },
    // Activation state in the current space — resource state shared
    // with the list endpoint, returned by every detail-shaped response
    // (GET detail, PATCH settings).
    active: { type: "boolean" },
    block_user_connections: SPACE_BLOCK,
    refuse_broader_connections: SPACE_REFUSAL,
    organization: ORGANIZATION_BLOCK,
    ...BLOCK_IN_FORCE,
    // The platform's own OAuth callback — what connect sends when the resolved
    // client declares no `redirect_uri` override of its own. Same helper the
    // connect strategy uses, so this value cannot drift from the sent one; a
    // consumer showing "the URI to register at the provider" must still prefer
    // the default client's override when it has one.
    platform_redirect_uri: { type: "string", format: "uri" },
    proxy_connection: {
      type: "object",
      required: ["status", "imposed"],
      additionalProperties: false,
      description:
        "The connection an unnamed credential-proxy call outside a run (`/api/credential-proxy/proxy` with no `X-Run-Id` and no `X-Connection-Id`) gets for THIS caller in the current space: the same selection, under the caller's reach (`credential-proxy:call` reaches the connections usable in the space, `credential-proxy:call-own` alone the caller's own), with the space's org default applied. It is judged against this response's `manifest` — the latest published version, else the draft while nothing is published — which is what the proxy authorizes a call against once a version exists, and what the server sync of a never-published draft (`POST /api/integrations/{packageId}/discover`) authorizes against. A published integration whose draft changed its auths is judged on the published auths, so a sync of that draft may still answer otherwise. Unlike `auths[].ready`, it is the governed answer. A ready verdict identifies the selected account when it is listed in this response. The proxy also requires the integration to be active here (`active`), which this verdict does not repeat.",
      properties: {
        ...proxyConnectionVerdictProperties,
        connection_id: {
          type: "string",
          description:
            "Selected connection from auths[].connections when the unnamed call is ready.",
        },
      },
    },
  },
} as const;

/**
 * The `503`/`504` pair every connect-run-backed connect operation answers with
 * (the programmatic `connectIntegrationFields` and the hosted form's
 * `submitConnectPage`). Spread at both sites so the two cannot drift: they
 * describe the SAME two failures of the SAME machinery — an execution backend
 * that cannot run a sidecar-only workload, and a login that never completed —
 * down to the `example` bodies a client codegens against.
 *
 * Module-local const, NOT a `#/components/responses/*` $ref: the spread is
 * inlined at serialization time, so the emitted spec stays byte-identical to
 * the hand-written pair it replaces. Same technique as `paths/files.ts`'s
 * `pipelineResponses`.
 */
/**
 * The two fields a caller relays verbatim from a readiness `integrations.<id>`
 * error onto either connect kickoff (`connect/oauth2`, `connect/session`).
 * Declared once so both surfaces document the relay identically.
 */
const connectKickoffRelayProperties = {
  scopes: {
    type: "array",
    items: { type: "string", pattern: SCOPE_TOKEN_RE.source },
    description:
      "OAuth scopes to request, each one RFC 6749 §3.3 scope token (no space, quote or backslash). The auth's manifest `required_scopes` is always requested and `scopes` widens it: an empty list requests the required ones alone. Omitted, a new connection also gets the scopes of the integration's `default_tools`, except those only a tool blocked in the space needs. A reconnect also keeps what the target connection already holds. Forward `required_scopes` from a readiness `integrations.<id>` error verbatim. Each value must belong to the auth's `scope_catalog` when one is declared (400 `scope_not_in_catalog` otherwise).",
  },
  connection_id: {
    type: "string",
    format: "uuid",
    description:
      "Reconnect this existing connection in place only when both credentials identify the same upstream account and instance. An unidentified account (account_id default) requires another connection. Its shares, pins and schedules keep the original ID until explicitly changed. A space's gate on new member connections (`block_user_connections`) never refuses a renewal. Added scopes then apply to every agent that uses it: to give one agent more rights without widening the others, omit it and pass the required `scopes`. Do not duplicate an integration to change its scopes; create another connection.",
  },
  client_ref: {
    type: "string",
    format: "uuid",
    description:
      "The OAuth client to connect through, a `client_ref` of `GET .../auths/{authKey}/clients`, instead of the effective default (the space's choice, else the organization's default). Only a caller who manages the OAuth clients of the space may send it: `integrations:configure` there; any other caller, an API key included, gets 403 `oauth_client_choice_forbidden`. The client must be one the space could make its default (a manual client reaching it): 400 `invalid_request` on `client_ref` when it is unknown or out of reach, 409 `system_client_unavailable` for an adopted platform client the deployment no longer provides, 409 `oauth_client_enforced` for a client other than the organization default while the organization enforces it. An auth whose client the platform registers itself, and an auth acquired by `connect.login`, refuse it with 400. The client bounds where the connection serves: a reconnect through a client that does not reach every space the connection is used in is refused with 409 `client_reach_too_narrow`. While an organization pin or the organization's default names the connection, so is one through a client of the organization off the team axis (`all_team_spaces` false), with an empty `space_ids`: what it misses are the team spaces to come. Omitted, the effective default is used and every member connects through it; a reconnect the default cannot serve (none resolves, or it would be refused) keeps the connection's current client when that one serves it, and otherwise answers the default's refusal.",
  },
} as const;

const connectRunResponses = {
  "503": {
    description:
      "`run_capacity_starting` — the platform is still starting its run capacity (orphan cleanup, runtime initialisation); retry after the `Retry-After` delay.",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/run-capacity-starting",
          title: "Service Unavailable",
          status: 503,
          detail:
            "Run execution is still starting up (orphan cleanup and runtime initialisation); retry in a few seconds.",
          code: "run_capacity_starting",
          request_id: "req_abc123",
        },
      },
    },
  },
  "504": {
    description:
      "The login did not complete within its timeout (`timeout`): a connect-run, or the request of a declarative `connect.login`.",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "https://docs.appstrate.dev/errors/timeout",
          title: "Gateway Timeout",
          status: 504,
          detail:
            "The connection attempt timed out after 60000ms — the login did not complete in time. Please try again.",
          code: "timeout",
          request_id: "req_def456",
        },
      },
    },
  },
} as const;

/** How credentials the auth's `credentials.schema` refuses are refused, on both connect surfaces. */
const CREDENTIALS_SCHEMA_400 =
  "Credentials the auth's `credentials.schema` refuses are `validation_failed`, with one `errors[]` entry per `credentials.<field>`: `required` for a value left empty, `invalid_credential` otherwise, the validator's own wording in its `message`.";
/** How a declarative `connect.login` (AFPS §7.7) refuses, on both connect surfaces. */
const CONNECT_LOGIN_400 =
  "A login the service refused is `login_rejected` on `credentials`; on an oauth2 auth, that is a token endpoint answering `invalid_grant`. A malformed OAuth request, unsupported grant type or invalid scope is a configuration refusal (`connection_not_ready`); a transient provider failure asks for a retry. A `login_rejected` says what was refused in the extension member `login_refusal`: `grant` for an oauth2 token request, `integration` for an integration's login tool (a connect-run), whose own untranslated text, if any, is `integration_diagnostic`; it is absent when the service refused the submitted credentials. A credential value the declarative login request cannot carry where it is placed, a `null` included, is `login_input_unencodable` on `credentials.<field>`, and a submitted base URL it may not reach `login_url_refused`, with one `errors[]` entry per `credentials.<field>` the address comes from. A connection that lacks a claim the auth lists in `required_identity_claims` is `identity_claims_missing`, whatever the auth's type; its `detail` names the claims, and nothing is stored. None echoes a credential value nor the service's answer. oauth2 declaring `connect.login` and an `issuer`: a `token_endpoint` the issuer's metadata contradicts is `invalid_request`, before anything is sent.";
const CONNECT_LOGIN_502 =
  "A declarative login (`connect.login`) could not complete: the service could not be reached, or answered 429 or 5xx (`login_upstream_unavailable`). A `Retry-After` the service sent is relayed, as the header and as `retry_after`, except on an oauth2 auth, whose token request relays none. On an oauth2 auth, `login_upstream_unavailable` also covers any other 4xx (a 403 is often a firewall refusing the client), an unusable 2xx (no `access_token`, or a `token_type` absent or other than `Bearer`, compared case-insensitively), and an `issuer` whose metadata cannot be read, refused before anything is sent. On an oauth2 auth, an OAuth client its token endpoint refuses is `oauth_client_rejected`. Once an oauth2 token request may have redeemed the grant — a timeout, a 5xx, an unusable 2xx, or any refusal after a successful token request, whatever its status (400, 404, 500 or 502) — the problem carries the extension member `grant_may_be_redeemed: true` and its detail says so; it is absent when the answer was a 4xx or the request was never sent.";
const UNUSABLE_OAUTH_CLIENT_403 =
  "the auth's OAuth client cannot be used: one whose secret cannot be decrypted is `forbidden` (403).";
const NO_USABLE_OAUTH_CLIENT_409 =
  "None registered is `oauth_client_not_registered`, whose extension member `system_client_refs` lists the platform clients an administrator can adopt (empty when the deployment offers none); several clients reaching the space and none its default (no choice of its own, no organization default reaching it) is `oauth_client_default_missing`. A client whose credentials were saved for another authorization server than the one the integration declares now (another `issuer`, or a token endpoint on another origin) is `oauth_client_server_changed`, before anything is sent there: an administrator checks the new server, then saves the credentials again (`PATCH .../oauth-clients/{clientId}`) or, when that server issued another `client_id`, which cannot be edited, registers a new client and makes it the default. A reconnect through a client that does not reach every space the connection is used in is `client_reach_too_narrow`; its extension member `space_ids` names those spaces. While an organization pin or the organization's default names the connection, a client of the organization off the team axis (`all_team_spaces` false) is refused the same way, with `space_ids` empty. Without a `client_ref`, a reconnect the default cannot serve keeps the connection's current client when that one serves it, and otherwise answers the default's refusal.";
const PKCE_UNSUPPORTED_403 =
  "The authorization server of a remote MCP integration does not list PKCE S256 in its metadata: `authorization_server_pkce_unsupported`. If it supports S256 without listing it, an integration whose OAuth client an administrator registers connects once its auth declares `code_challenge_methods_supported` with `S256`.";
const CONNECT_LOGIN_403 = `oauth2 declaring \`connect.login\`: ${UNUSABLE_OAUTH_CLIENT_403}`;
/** An oauth2 `connect.login` whose chosen OAuth client is gone by the token request, on both connect surfaces. */
const CONNECT_LOGIN_409 = {
  description:
    "`identity_mismatch`: the original and submitted credentials do not identify the same upstream account and instance and the stored connection is preserved. With oauth2 declaring `connect.login` (`connection_not_ready`), nothing sent: the OAuth client chosen for the auth no longer resolves when the token request is built, removed in between; or the client authenticates with a `token_endpoint_auth_method` the platform does not implement (only `client_secret_basic`, `client_secret_post` and `none` are). No usable OAuth client at connect time: " +
    NO_USABLE_OAUTH_CLIENT_409 +
    " `sandbox_backend_missing`: the auth's login tool runs in a sandbox (a connect-run) and this instance has no sandbox backend; nothing is started. Its `detail` names no deployment setting, the hosted form being reachable from outside the organization: the platform's log carries the remedy.",
  content: {
    "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
  },
} as const;
const connectLogin502Headers = {
  ...STD_RESPONSE_HEADERS,
  "Retry-After": { $ref: "#/components/headers/RetryAfter" },
} as const;
const problemJson = {
  "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
} as const;
const SAVE_CREDENTIALS_503 = {
  description:
    "`authorization_server_unreachable`: the integration declares its authorization server by `issuer` alone, and that server's metadata (RFC 8414) did not answer within 5 seconds, so the server the credentials belong to is not known. Nothing was saved, and the same call may succeed later.",
  headers: STD_RESPONSE_HEADERS,
  content: problemJson,
} as const;
/** Where a block applies. */
const toolPolicyLevelSchema = {
  type: "string",
  enum: ["space", "organization"],
  description:
    "`space`: set for this space. `organization`: set for the whole organization, holding in every space; a space cannot lift it.",
} as const;

/** The organization's rule for the tools nobody decided on yet. */
export const toolAdmissionSchema = {
  type: "string",
  enum: [...TOOL_ADMISSIONS],
  description:
    "What a listing of the integration's server approves on its own, for the organization, among the tools of a closed catalog that are not blocked by the organization and hold no approval at the definition listed. A declared tool's first definition is always approved (trust on first use). For an undeclared tool, or a tool listed at a definition nobody approved: `review` (the default) approves nothing, the tool stays `pending` until someone decides; `auto` approves every one. An automatic approval has no author (`approved_by: null`); when a tool's definition changes, its automatic approvals at definitions no stored listing still offers are replaced, a person's are never withdrawn. A definition too large to keep is never approved. Changing the rule applies it at once to the listings already stored, then to every listing recorded from then on; a stricter rule withdraws no approval.",
} as const;

/** One tool of a tool policy view: its catalog entry as the level judges it, with who decided it. */
const toolPolicyToolSchema = {
  ...toolCatalogEntrySchema,
  required: [...toolCatalogEntrySchema.required, "admitted_by_auto", "approval", "block"],
  properties: {
    ...toolCatalogEntrySchema.properties,
    admitted_by_auto: {
      type: "boolean",
      description:
        "Setting the `tool_admission` rule to `auto` would approve a listed definition of the tool at once. Judged on this view's `listed`; `false` for a tool the organization blocks.",
    },
    approval: {
      type: ["object", "null"],
      description: "The tool's newest approval, at any definition; `null`: none.",
      required: ["approved_by", "approved_at"],
      properties: {
        approved_by: {
          type: ["string", "null"],
          description:
            "Who approved it; `null` for an approval a listing made on its own (`tool_admission`) or whose author was deleted.",
        },
        approved_at: { type: "string", format: "date-time" },
      },
      additionalProperties: false,
    },
    block: {
      type: ["object", "null"],
      description: "A `blocked` tool only: the block that decides it (`block_level`); else `null`.",
      required: ["blocked_by", "blocked_at", "level"],
      properties: {
        blocked_by: { type: ["string", "null"] },
        blocked_at: { type: "string", format: "date-time" },
        level: toolPolicyLevelSchema,
      },
      additionalProperties: false,
    },
  },
} as const;

/** The tool policy of one level: what was listed, the organization's approvals and rule, the blocks holding there. */
export const toolPolicyViewSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tool_admission", "listed", "approvals", "blocks", "tools"],
  properties: {
    tool_admission: toolAdmissionSchema,
    listed: {
      type: "array",
      items: {
        type: "object",
        required: ["name", "fingerprint", "definition"],
        properties: {
          name: { type: "string" },
          fingerprint: { type: "string" },
          definition: { type: ["object", "null"], additionalProperties: true },
        },
        additionalProperties: false,
      },
    },
    approvals: {
      type: "array",
      items: {
        type: "object",
        required: ["tool_name", "fingerprint", "definition", "approved_by", "approved_at"],
        properties: {
          tool_name: { type: "string" },
          fingerprint: { type: "string" },
          definition: {
            type: "object",
            additionalProperties: true,
            description: "The definition reviewed when it was approved.",
          },
          approved_by: {
            type: ["string", "null"],
            description:
              "Who approved it; `null` for an approval a listing made on its own (`tool_admission`) or whose author was deleted.",
          },
          approved_at: { type: "string", format: "date-time" },
        },
        additionalProperties: false,
      },
    },
    blocks: {
      type: "array",
      items: {
        type: "object",
        required: ["tool_name", "blocked_by", "blocked_at", "level"],
        properties: {
          tool_name: { type: "string" },
          blocked_by: { type: ["string", "null"] },
          blocked_at: { type: "string", format: "date-time" },
          level: toolPolicyLevelSchema,
        },
        additionalProperties: false,
      },
    },
    tools: {
      type: "array",
      description:
        "Each tool of the catalog `listed` makes, judged by the level's decisions as `GET /api/integrations/{packageId}` judges its `tool_catalog`: for the organization, its approvals and its own blocks, against every connection's listing (`organization_status` says whether the tool waits for a decision); for a space, those and the space's blocks. Declared tools first.",
      items: toolPolicyToolSchema,
    },
  },
} as const;

/** The body of a tool-policy block, at either level. */
export const blockToolsRequestBody = {
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["tools"],
        properties: {
          tools: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: toolNameJsonSchema,
          },
        },
        additionalProperties: false,
      },
    },
  },
} as const;

/** The refusal of a tool-policy block, at either level. */
export const blockTools409 = {
  description: `\`tool_blocks_limit\` — a space would have more than ${OBSERVED_TOOLS_MAX_COUNT} tools of this integration blocked, its own and the organization's together (\`tools\` names the ones the request would add): lift a block first.`,
  headers: STD_RESPONSE_HEADERS,
  content: problemJson,
} as const;

const spaceToolPolicyWrite403 = {
  description:
    "`dashboard_session_required` — the credential is not a dashboard session; otherwise `integrations:configure` is missing.",
  headers: STD_RESPONSE_HEADERS,
  content: problemJson,
} as const;
const SPACE_TOOL_POLICY_WRITE_NOTE =
  "Requires `integrations:configure` and a dashboard session (any other credential: `403 dashboard_session_required`). Rate limited to 30 requests per minute.";
const grantMayBeRedeemedProperty = {
  grant_may_be_redeemed: {
    type: "boolean",
    const: true,
    description:
      "oauth2 declaring `connect.login`: the token request may have redeemed the submitted grant (a rotating refresh token, say), so a retry may be refused and a new grant needed. Present on any refusal after the token request may have reached the service, whatever its status; absent otherwise.",
  },
} as const;
/** A `connect.login` 502, with the RFC 9457 extension member an oauth2 token request may add. */
const connectLogin502Json = {
  "application/problem+json": {
    schema: {
      allOf: [
        { $ref: "#/components/schemas/ProblemDetail" },
        { type: "object", properties: grantMayBeRedeemedProperty },
      ],
    },
  },
} as const;
/** A hosted-form refusal: a `connect.login` 502's members, and whether it ended the page session. */
const hostedSubmitProblemJson = {
  "application/problem+json": {
    schema: {
      allOf: [
        { $ref: "#/components/schemas/ProblemDetail" },
        {
          type: "object",
          properties: {
            ...grantMayBeRedeemedProperty,
            connect_session_ended: {
              type: "boolean",
              const: true,
              description:
                "The refusal ended the page session: a resubmission is a 404 and reaches no service, so the connection must be restarted from the application (a new connection link). Present on every refusal that ends it, whatever its status; absent when the form can be submitted again.",
            },
          },
        },
      ],
    },
  },
} as const;

/** Shared by both connection-edit doors: this one and `PATCH /api/me/connections/{connectionId}`. */
export const connectionUpdateDescription =
  "Renames the connection. The owner may rename any of their connections; a governor (`integrations:configure` " +
  "in the space the request is made from) may rename a space-scoped connection of that space, and nothing else. " +
  "A credential bound to a space renames only a connection scoped to it. A label is unique per owner among the " +
  "connections of the integration sharing its scope, compared verbatim: renaming to one another holds is refused " +
  "with 409 `connection_label_taken`. Sharing a connection into a space is a separate door: " +
  "`PUT` and `DELETE` on `.../connections/{connectionId}/shares/{spaceId}`. Scopes are not edited here: for an " +
  "agent that needs more scopes, create a new connection with them rather than reconnecting a shared one, which " +
  "widens every agent that uses it.";

export const connectionUpdateRequestBody = {
  required: true,
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["label"],
        properties: {
          label: {
            type: "string",
            minLength: 1,
            maxLength: CONNECTION_LABEL_MAX,
            description:
              "A rename; the label cannot be cleared. It reaches the agent's model verbatim, so a whitespace-only label, one starting or ending with whitespace, or one holding a control character (line breaks and tabs included), a zero-width/invisible character or a bidirectional-override character is refused with 400, and one another connection of the same owner holds with 409 `connection_label_taken`.",
          },
        },
        additionalProperties: false,
      },
    },
  },
} as const;

export const connectionUpdateRefusals400 =
  "Refused: a missing or malformed label (`validation_failed`).";

export const connectionUpdateConflicts = {
  description:
    "Renaming the connection to a label another connection of the same owner holds (`connection_label_taken`)",
  headers: STD_RESPONSE_HEADERS,
  content: {
    "application/problem+json": {
      schema: { $ref: "#/components/schemas/ProblemDetail" },
    },
  },
} as const;

const connectionSharePutDescription =
  "Shares the connection into `spaceId`. Owner only. The target must be a team space of the connection's org that the owning member reaches, and one the connection can serve: an org-scoped connection into any team space of its org, a space-scoped one only into its own team space. Personal spaces are refused. An end user's connection is never shared. The sharer must hold `integrations:connect` in the target space, and a space blocking user connections for the integration also needs `integrations:configure` there. Refused with 409 `space_covered_by_axis` while `all_team_spaces` is true: the axis reaches every team space, so none is added alone (turn it off with `PUT .../access` to choose spaces one by one). Idempotent: a connection already shared into the space answers 204 again. The share is audited as `integration.connection.access_changed` in the connection's space (the organization for an org-scoped one) and `integration.connection.space_entered` in the target space.";

const connectionShareDeleteDescription =
  "Withdraws the connection from `spaceId`. The owner may withdraw it from any space it is shared into; a principal holding `integrations:configure` may withdraw it from the space the request is made from only. Refused with 409 `connection_pinned` while an admin pin or an org default of that space names the connection. In the same transaction, every enabled schedule of that space of another actor than the owner whose `connection_overrides` name the connection is disabled (`disabled_reason: connection_unshared`, jobs removed), its overrides kept; when the owner's own use no longer reaches the space either, the owner's schedules there are disabled too and the connection leaves the owner's member pins there. Refused with 409 `space_covered_by_axis` while `all_team_spaces` reaches the space: turn the axis off with `PUT .../access` to choose spaces one by one. Idempotent: 204 whether the share existed or not. The withdrawal is audited as `integration.connection.access_changed` in the connection's space and `integration.connection.space_left` in the target space.";

export const connectionSharePutConflicts = {
  description:
    "Sharing an end user's connection (`end_user_connection_not_shareable`), sharing it into a space its owning member no longer reaches (`connection_owner_without_access`), into a space the OAuth client that minted it does not reach (`client_reach_too_narrow`), or into a team space while `all_team_spaces` reaches them all (`space_covered_by_axis`); `connection_modified_concurrently`: a reconnect replaced the connection's OAuth client while the change was judged (nothing written: reload and retry)",
  headers: STD_RESPONSE_HEADERS,
  content: problemJson,
} as const;

export const connectionShareDeleteConflicts = {
  description:
    "Withdrawing it from a space whose admin pin or org default names the connection (`connection_pinned`), or from a team space `all_team_spaces` reaches (`space_covered_by_axis`)",
  headers: STD_RESPONSE_HEADERS,
  content: connectionPinnedContent,
} as const;

export const connectionShareSpaceIdParam = {
  name: "spaceId",
  in: "path",
  required: true,
  description: "Space the connection is shared into (`spc_…`).",
  schema: { type: "string", pattern: SPACE_ID_RE.source },
} as const;

export const connectionShareEndpoints = {
  put: {
    description: connectionSharePutDescription,
    refusals400:
      "A malformed `spaceId` (`invalid_request`), or a personal-space target, a target that is not (or no longer) a space of the connection's org, or one the connection cannot serve — another space than its own for a space-scoped connection (`invalid_share_target`).",
  },
  delete: {
    description: connectionShareDeleteDescription,
    refusals400: "A malformed `spaceId` (`invalid_request`).",
  },
} as const;

/** The refusals of `PUT …/oauth-clients/{clientId}/access`. */
const clientAccessErrors = {
  "400": {
    $ref: "#/components/responses/ValidationError",
    description:
      "`validation_failed`: `space_ids` beside `all_team_spaces: true`, a repeated space, or a space chosen that is the integration's home (`space_ids[i]` coded `home_space`) or a personal space (`personal_space`); an access reaching no space for a platform integration (`access`, `reaches_no_space`); an auto-provisioned client.",
  },
  "403": {
    $ref: "#/components/responses/Forbidden",
    description:
      "The caller does not govern the client: an organization axis on either side needs `org-integrations:configure` and the integration's governor; otherwise `integrations:configure` in the integration's home.",
  },
  "404": {
    $ref: "#/components/responses/NotFound",
    description:
      "No client with this id that the caller sees: one reaching no space the caller sees (except for an organization administrator), one of an integration homed in another member's personal space (to an organization administrator too), or a `space_ids` entry that is not a space of the organization or that the caller cannot see.",
  },
  "409": {
    description:
      "`default_client_in_use`: the client is the organization default and another client reaches every space. `connection_pinned`: a connection it minted is named by an admin pin or an org default of a space it would stop reaching, or by an organization pin or the organization's default while `all_team_spaces` goes off.",
    headers: STD_RESPONSE_HEADERS,
    content: connectionPinnedContent,
  },
} as const;

export const integrationsPaths = {
  "/api/integrations": {
    get: {
      operationId: "listIntegrations",
      tags: ["Integrations"],
      summary: "List available integrations",
      description:
        "List every AFPS integration PLACED in the current space — homed there, holding a row there, or shipped with the deployment — enriched with `active` + `block_user_connections` flags for that same space. Placement, not activation: an integration placed here and switched off is listed, with `active: false`. An integration homed in another space of the organization and placed nowhere else is NOT listed, whatever the caller's organization role: the home is the only authority there is, and a personal space is read by nobody else (RBAC spec §3.6). Rows are sorted by `id`, so offset pagination (`limit`/`offset`) walks a stable order. Supports a `fields` projection selector — request `?fields=id,source` to drop the heavy per-row `manifest` and fetch only what you need.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 100, default: 100 },
        },
        { $ref: "#/components/parameters/Offset" },
        {
          name: "fields",
          in: "query",
          description:
            "Comma-separated allowlist of fields to return per item (`id` is always included). Allowed: id, manifest, orgId, source, active, block_user_connections, organization. An unknown field is a 400.",
          schema: { type: "string" },
        },
        {
          name: "q",
          in: "query",
          required: false,
          description:
            "Free-text filter, combined with every other filter: a case-insensitive substring of the package id, the manifest's `display_name` or its `description`, `%` and `_` taken as typed. Longer than 200 characters is rejected with `400`.",
          schema: { type: "string", maxLength: 200 },
        },
        {
          name: "id",
          in: "query",
          required: false,
          description:
            "Only these integrations, by package id, comma-separated on the wire (`id=@acme/gmail,@acme/slack`). An id not placed in this space is absent from the answer, never an error. At most 100 ids. Omit (or send an empty value) for every integration.",
          style: "form" as const,
          explode: false,
          schema: {
            type: "array",
            maxItems: 100,
            items: { type: "string" },
            example: ["@acme/gmail", "@acme/slack"],
          },
        },
      ],
      responses: {
        "200": {
          description: "Integration list",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "total", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: integrationSummarySchema },
                  total: { type: "integer" },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "A `limit`, or an `offset` where the list takes one, outside its declared range (`param` names it), or an unknown `fields` entry.",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/integrations/callback": {
    get: {
      operationId: "integrationsOAuthCallback",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Integration OAuth2 callback (popup)",
      description:
        "Browser-side OAuth callback of a client a system integration or an administrator registered on it (`platform_redirect_uri`). Exchanges code + state for tokens, persists the connection, and returns an HTML page that closes the popup window. A response for a flow started with a per-server redirect URI is refused here: one with an auto-provisioned (DCR) client must arrive at its authorization server's own `/callback/{tag}`, one with a client metadata document at `/callback/cimd/{tag}`. When the response carries `iss` (RFC 9207) it must name the authorization server the request was sent to, and a response without it is refused from a server that advertises `authorization_response_iss_parameter_supported`.",
      parameters: oauthCallbackQueryParameters,
      responses: oauthCallbackResponses,
    },
  },
  [INTEGRATION_CALLBACK_TEMPLATES.dcr]: {
    get: {
      operationId: "integrationsOAuthCallbackForServer",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary:
        "Integration OAuth2 callback of an auto-provisioned (DCR) client's authorization server (popup)",
      description:
        "The redirect URI a dynamically registered (RFC 7591) client is registered with and sends, one per authorization server (`{tag}` derives from its validated issuer): the server a remote MCP manifest fixes, or one chosen per connection (AFPS §7.3: an `issuer` or `source.remote.url` templated over connection variables). One per server is the RFC 9700 §4.4 mix-up defence, so the response must arrive at the tag of the server the request was sent to: a mismatch is refused, as is a response for a flow on the shared `/callback` or for a client metadata document (`/callback/cimd/{tag}`). Otherwise identical to `integrationsOAuthCallback`, including the RFC 9207 `iss` check.",
      parameters: [
        {
          name: "tag",
          in: "path",
          required: true,
          schema: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
          description:
            "The authorization server's tag: the first 22 characters of base64url(SHA-256(issuer)), the issuer of its validated RFC 8414 metadata.",
        },
        ...oauthCallbackQueryParameters,
      ],
      responses: oauthCallbackResponses,
    },
  },
  [INTEGRATION_CALLBACK_TEMPLATES.metadata]: {
    get: {
      operationId: "integrationsOAuthCallbackForMetadataDocument",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Integration OAuth2 callback of a client metadata document (popup)",
      description:
        "The redirect URI a Client ID Metadata Document of this instance lists (`GET /oauth/client-metadata/{document}`), one per authorization server, in a namespace dynamic registration never uses: a response here only completes a flow started with a metadata-document client of the server whose tag it carries — never one started with a DCR or administrator client, and never at `/callback` or `/callback/{tag}`. Any server can fetch any document, so such a flow also requires RFC 9207 `iss` naming the server the request was sent to; a response without it, or naming another server, is refused (RFC 9700 §4.4 mix-up defence). Otherwise identical to `integrationsOAuthCallback`.",
      parameters: [
        {
          name: "tag",
          in: "path",
          required: true,
          schema: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
          description:
            "The authorization server's tag: the first 22 characters of base64url(SHA-256(issuer)), the issuer of its validated RFC 8414 metadata.",
        },
        ...oauthCallbackQueryParameters,
      ],
      responses: oauthCallbackResponses,
    },
  },
  "/api/integrations/discover": {
    post: {
      operationId: "discoverRemoteIntegration",
      tags: ["Integrations"],
      summary: "Propose an integration manifest from a remote MCP server URL",
      description:
        'Probes a remote MCP server before any integration exists and returns a manifest proposal for the editor to merge: an unauthenticated MCP connect (Streamable HTTP, `server/discover` first, the legacy `initialize` when the server gives no modern answer; a server speaking only the SSE transport is refused), then its OAuth protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414), plus the site\'s raster icon. An oauth2 auth is proposed as a public client (`token_endpoint_auth_method: none`) when the authorization server accepts a client this instance provisions itself — a Client ID Metadata Document (`client_id_metadata_document_supported` with RFC 9207 `authorization_response_iss_parameter_supported`, when the instance can serve one: see `INTEGRATION_OAUTH_CIMD` in docs/ENV.md) or dynamic client registration (RFC 7591) — else as `client_secret_post` with its `issuer` and a `manual_client_required` warning (`authorization_server_blocked` instead when the advertised authorization server is on a refused address, which is never read); an oauth2 auth built from RFC 9728 metadata for a pre-registered client carries its `resource` (the RFC 8707 audience its connect requests); a server whose metadata lacks PKCE S256 in `code_challenge_methods_supported` carries `authorization_server_pkce_unsupported` (connect refuses it; with a pre-registered client, unless the auth declares `code_challenge_methods_supported` with `S256`, for a server that supports S256 without listing it), and, for a public client, one without RFC 9207 `authorization_response_iss_parameter_supported` carries `authorization_server_iss_unsupported` (connect accepts it by dynamic registration; its responses are not verifiable as its own); without metadata, a server at the URL\'s origin offering either is guessed as oauth2, anything else as an API key sent as a Bearer token (auth `primary`, credential field `api_key`). A server answering the connect and its first `tools/list` without a Bearer challenge serves MCP openly, but may still require a token for its tool calls: its RFC 9728 metadata is still looked up (the URL\'s GET, then the well-known locations, path-suffixed first), bounded to 8 seconds, and a document whose `resource` identifies the URL itself (not merely its origin) yields the same detected oauth2 auth as a challenge does, required (`_meta["dev.appstrate/auth"].required: true`), with an `authentication_from_metadata` warning: the server lists its tools without a credential, so its connection MAY be made optional (with none in reach, its server is then called without a credential and decides which tools need an account). The proposal never does so: only when the user asks, set `_meta["dev.appstrate/connection"].requirement` from `required`, as proposed, to `optional` (refused beside an auth marked `_meta["dev.appstrate/auth"].required`); once such a document is found, its authorization server\'s metadata unreadable, in time or at all, answers 502 as for a protected server; with no such document found, or none read in time, the proposal is an unauthenticated integration (AFPS §7.2), without `auths`, and carries an `authentication_not_detected` warning (some servers list tools anonymously and require a credential only for `tools/call`). `source.remote.url` is the request\'s `url` as WHATWG serializes it (lower-case host, default port, userinfo and fragment dropped), or, for a Streamable HTTP server, the endpoint the probe reached when the server redirected it within its origin (a redirect to another origin, and an SSE server, keep the `url`); RFC 9728 metadata is judged against that endpoint, not the `url`. Every auth proposed for a Streamable HTTP server has that URL alone as its `authorized_uris`, query included, unless it holds a `*`, which `authorized_uris` reads as a wildcard: such an endpoint, like an SSE server (which names the endpoint its messages go to), gets its origin (`https://host/**`). No auth lists `offline_access` among its scopes: connect requests it whenever the authorization server lists it. A 401/403 counts as an MCP server only when its `WWW-Authenticate` offers the Bearer scheme. The whole discovery is bounded to 25 seconds, the icon lookup included (best-effort: past the bound it finds none). Persists nothing. Every URL reached is egress-guarded (private and reserved addresses refused, `https` required for a host the operator has not allowlisted). Requires `integrations:write`. Rate limited to 10 requests per minute.',
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["url"],
              properties: {
                url: {
                  type: "string",
                  format: "uri",
                  description:
                    "The MCP server URL, as it would be `source.remote.url`. A URL carrying a username or password is refused.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The manifest proposal.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["manifest", "icon_source", "provenance", "warnings", "existing"],
                properties: {
                  manifest: {
                    type: "object",
                    required: ["display_name", "name", "source"],
                    description:
                      "A partial AFPS integration manifest: `display_name`, `name` (`@<org slug>/<slug>`), `source` (`kind: remote`), `auths` (one auth, `oauth` or `api_key`; absent for a server answering without a challenge and publishing no metadata identifying its URL) with `_meta` marking the connection required, and when published `description` and `homepage` (from the identity the server gives without a credential, in `server/discover` or `initialize`), `documentation`, `privacy_policies` and `icon` (only an icon image the manifest accepts as is: the server's own icon, else its site's).",
                    properties: {
                      display_name: { type: "string" },
                      name: { type: "string" },
                      description: { type: "string" },
                      homepage: { type: "string", format: "uri" },
                      documentation: { type: "string", format: "uri" },
                      privacy_policies: { type: "array", items: { type: "string", format: "uri" } },
                      icon: { type: "string" },
                      source: {
                        type: "object",
                        required: ["kind", "remote"],
                        properties: {
                          kind: { type: "string", enum: ["remote"] },
                          remote: {
                            type: "object",
                            required: ["url", "transport"],
                            properties: {
                              url: { type: "string", format: "uri" },
                              transport: { type: "string", enum: ["streamable-http"] },
                            },
                          },
                        },
                      },
                      auths: { type: "object", additionalProperties: { type: "object" } },
                      _meta: {
                        type: "object",
                        description:
                          'With `auths`: `{ "dev.appstrate/connection": { "requirement": "required" } }`, the integration needing a connection to serve a run.',
                        additionalProperties: true,
                      },
                    },
                  },
                  icon_source: {
                    type: ["string", "null"],
                    description:
                      "The server's own raster icon (its `icons`, read without a credential), else its site's (PNG, JPEG, WebP, GIF or ICO, at most 256 KiB) as a base64 data URI, for the editor to re-encode; null when none was found. Never an SVG, never a URL.",
                  },
                  provenance: {
                    type: "object",
                    description:
                      "Per proposed field, keyed by JSON pointer into `manifest` (`/display_name`, `/auths/oauth`, …): `detected` when the server published it, `guessed` when inferred.",
                    additionalProperties: { type: "string", enum: ["detected", "guessed"] },
                  },
                  warnings: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["code", "message"],
                      properties: {
                        code: extensibleEnum([
                          "manual_client_required",
                          "authorization_server_blocked",
                          "authorization_server_iss_unsupported",
                          "authorization_server_pkce_unsupported",
                          "authentication_not_detected",
                          "authentication_from_metadata",
                        ]),
                        message: { type: "string" },
                      },
                    },
                  },
                  existing: {
                    type: "array",
                    description:
                      "The integrations already backed by this server: those `GET /api/integrations` lists to the caller in the current space (the organization's and the system's, placed in this space, never an ephemeral one) whose `source` is remote and whose `source.remote.url` equals the request's `url` or the proposal's `source.remote.url` once canonicalized (WHATWG serialization, userinfo and fragment dropped) — nothing looser, no match on name or domain. Never names a package the caller cannot list. Ordered by `integration_package_id`; empty when none.",
                    items: {
                      type: "object",
                      required: ["integration_package_id", "display_name"],
                      properties: {
                        integration_package_id: { type: "string" },
                        display_name: {
                          type: "string",
                          description: "The manifest's `display_name`, else the package id.",
                        },
                      },
                      additionalProperties: false,
                    },
                  },
                },
              },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "422": {
          description:
            "`not_an_mcp_server` — the URL answered, but not as a Streamable HTTP MCP server of either protocol era (a 401/403 without a Bearer challenge included, and a server speaking only the SSE transport, which the platform does not support).",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "502": {
          description:
            "`bad_gateway` — the server could not be reached or read (network failure, timeout, a body cut short, the 25-second bound passed before the auth metadata was read, or a redirect to a refused address).",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
      },
    },
  },
  "/api/integrations/{packageId}/discover": {
    post: {
      operationId: "syncIntegrationFromServer",
      tags: ["Integrations"],
      summary: "Propose identity fields from the integration's connected MCP server",
      description:
        "Opens a session on the remote MCP server of the integration's draft (the working copy being edited, published or not) and returns the identity it reports: manifest fields (`display_name`, `description`, `homepage`, `icon`), an icon source, the server's instructions and warnings. Lists no tool and persists nothing (tools: `…/tool-snapshot/refresh`). The session is the same as the snapshot's: through the credential proxy, authorized against the draft (the same connection selection outside a run, `authorized_uris` allowlist, egress guard and 401 refresh as `/api/credential-proxy/proxy`, journaled as one call of the connection, `GET /api/integrations/calls`); an integration declaring no auths (AFPS §7.2) is reached directly, egress-guarded on every hop, without a connection. When the draft declares auths, no connection of it is in the caller's reach (under `credential-proxy:call-own` alone, their own connections) and no `connection_id` is named, the server is read the same way, without any credential, as an MCP client does: an answer is the proposal, a request for a credential is `502 upstream_connection_required`. Not when the server URL renders only from a connection's variables (`{$variable.…}`, AFPS §7.12): that read stays refused (`409 integration_not_connected`). Tool calls never go without a connection this way. The proposal holds `serverInfo.title` (else `name`) as `display_name`, `description`, `websiteUrl` as `homepage`, a raster of `serverInfo.icons` (else the site's icon) as `icon_source`, and `instructions` (at most 32 KiB, cut at a line boundary with an `instructions_truncated` warning; omitted when the package already has its own `INTEGRATION.md`). Bounded to 20 seconds, the icon lookup included (best-effort). Only a Streamable HTTP server is supported. Requires write authority on the package in its home space and, when the draft declares auths, `credential-proxy:call-own` in the current space. Rate limited to 10 requests per minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                connection_id: {
                  type: "string",
                  format: "uuid",
                  description:
                    "The connection to call the server with, whose variables render a templated server URL; omitted, the proxy's selection (`X-Connection-Id` semantics). Refused for an integration declaring no auths, whose server is reached without a connection.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The manifest proposal.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["manifest", "icon_source", "instructions", "warnings"],
                properties: {
                  manifest: {
                    type: "object",
                    description:
                      "A partial AFPS integration manifest: only the identity fields the server reported.",
                    properties: {
                      display_name: { type: "string" },
                      description: { type: "string" },
                      homepage: { type: "string", format: "uri" },
                      icon: { type: "string" },
                    },
                  },
                  icon_source: {
                    type: ["string", "null"],
                    description:
                      "The server's raster icon (PNG, JPEG, WebP, GIF or ICO, at most 256 KiB) as a base64 data URI, for the editor to re-encode; null when none was found. Never an SVG, never a URL. A `serverInfo.icons` entry is taken only as a `data:` URI or an https URL of the MCP server's own origin, fetched without credentials and with every redirect kept on that origin; else the site's own icon, over https only.",
                  },
                  instructions: {
                    type: ["string", "null"],
                    description:
                      "The server's `initialize` instructions, for the editor to propose as `INTEGRATION.md`; null when it sent none, or when the package's draft already holds an `INTEGRATION.md` (whatever its content, empty included).",
                  },
                  warnings: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["code", "message"],
                      properties: {
                        code: extensibleEnum(["instructions_truncated"]),
                        message: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "400": {
          description:
            "`validation_failed` — the request body is invalid; `invalid_draft_manifest` — the package's draft manifest does not validate.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "403": {
          description:
            "No write authority on the package, `credential-proxy:call-own` missing for a draft declaring auths, `credential_proxy_closed` — the draft declares auths and the space's `credential_proxy_open` is `false`, whatever the caller's role —, or the proxy refused the call (`unauthorized_target`: the server URL is outside the auth's `authorized_uris`; `blocked_target`: egress guard). For a draft declaring no auths, `blocked_target` (`Proxy-Status` error `destination_ip_prohibited`) is the egress guard refusing its server URL or a redirect hop, `https` required for a host the operator has not allowlisted.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`integration_not_connected` — no connection of the integration usable by the caller in this space, and the server URL renders only from a connection's variables (with none in reach and a fixed URL, the server is read without a credential); the proxy's own connection-selection conflicts are relayed (`needs_reconnection`; `must_choose_connection` when the caller holds several usable connections and the body names none: retry with one of its `candidate_connections` as `connection_id`).",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "422": {
          description:
            "`integration_not_remote` — the integration is not backed by a remote MCP server; `sync_transport_unsupported` — its server uses the SSE transport; `remote_url_unrenderable` — the server URL is built from connection variables (`{$variable.…}`) and the selected connection's do not render it.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "502": {
          description:
            "`bad_gateway` — the server could not be reached or did not answer as an MCP server; `upstream_authentication_required` — it asked for a credential (`upstream_status`: 401, or 403 `insufficient_scope`) of an integration declaring no auths: declare the authentication its provider documents on the integration; `upstream_connection_required` — it asked for a credential (`upstream_status`: 401, or 403 `insufficient_scope`) of an integration declaring auths, reached without one since no connection is in reach (`errors[0]` is the `not_connected` item naming the auth to connect): connect an account on the integration; `upstream_credential_rejected` — it refused the connection's credential (`upstream_status`: 401 or 403; `credential: { status, cause, detail }` when the proxy's forced refresh judged it, `needs_reconnection` meaning the connection is now flagged); `upstream_mcp_error` — it answered a JSON-RPC error, whatever its code: the sync sends no arguments (`mcp_error: { code, message }`); `upstream_response_too_large` — an answer exceeds 2 MiB, or the credential proxy's `max_response_bytes` when lower; the proxy's `upstream_unresolvable`, `upstream_unreachable` and `credential_unusable` codes are relayed. `Proxy-Status`: `received-status=<status>` on `upstream_credential_rejected`; `error=http_protocol_error` with `received-status=<status>` on `upstream_mcp_error` (the HTTP status the error came in), on `upstream_authentication_required` and `upstream_connection_required` and on a `bad_gateway` that received an answer, `error=http_protocol_error` alone on any other `bad_gateway`; `error=http_response_body_size` on `upstream_response_too_large`, and the proxy's own error type on a relayed code.",
          headers: { ...STD_RESPONSE_HEADERS, ...PROXY_STATUS_HEADER },
          content: problemJson,
        },
        "504": {
          description:
            "`upstream_timeout` — the server did not answer within the sync's 20 s (`Proxy-Status` error `http_response_timeout`).",
          headers: { ...STD_RESPONSE_HEADERS, ...PROXY_STATUS_HEADER },
          content: problemJson,
        },
      },
    },
  },
  "/api/integrations/{packageId}/tool-snapshot/refresh": {
    post: {
      operationId: "refreshIntegrationToolSnapshot",
      tags: ["Integrations"],
      summary: "List the remote server's tools again into the integration's snapshot",
      description:
        "Lists the tools of the integration's published remote MCP server now, bypassing the cached listing, through the credential proxy with the connection the caller's selection picks (or `connection_id`): the same selection, `authorized_uris` allowlist and egress guard as a credential-proxy call outside a run, journaled as one call of the connection. It reads the latest published version, not the draft. When the integration declares auths, no connection of it is in the caller's reach (under `credential-proxy:call-own` alone, their own connections) and no `connection_id` is named, the server is listed without any credential, egress-guarded on every hop and journaled on no connection, as an MCP client lists a server before signing in: its tools are recorded, or its request for a credential answers `502 upstream_connection_required`. Not when the server URL renders only from a connection's variables (`{$variable.…}`, AFPS §7.12): that listing stays refused (`404 credential_not_found`). Only the listing goes without a connection: calling a tool still requires one. The listing is recorded as the snapshot of that connection, or of the integration alone when listed without one (`connection_id` null: it declares no auths, its connection is optional, or none was in reach); a later listing through a connection is recorded beside it. The listing without a connection judges the catalog (`tool_catalog`, `tool_snapshot` on the integration detail, the space's tool policy) of a caller none of whose connections has a listing; once one has, the caller's connections' listings alone judge it, the latest summarising `tool_snapshot`. It feeds the per-space tool review (approve or block a tool) and the author's action to declare a listed tool in the integration. Requires `integrations:read` and `credential-proxy:call-own`. Rate limited to 10 requests per minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                connection_id: {
                  type: "string",
                  format: "uuid",
                  description:
                    "The connection to list with; omitted, the proxy's selection. Refused for an integration declaring no auths.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The snapshot as it now stands.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["tool_snapshot"],
                properties: {
                  tool_snapshot: {
                    type: "object",
                    required: ["connection_id", "listed_at", "truncated", "tool_count"],
                    properties: {
                      connection_id: {
                        type: ["string", "null"],
                        format: "uuid",
                        description:
                          "The connection listed with; null when listed without one (no auths declared, an optional connection, or none in reach).",
                      },
                      listed_at: { type: "string", format: "date-time" },
                      truncated: {
                        type: "boolean",
                        description: "The server lists more tools than are read.",
                      },
                      tool_count: { type: "integer", minimum: 0 },
                    },
                    additionalProperties: false,
                  },
                },
                additionalProperties: false,
              },
            },
          },
        },
        "400": {
          description: "`validation_failed` — the request body is invalid.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "403": {
          description:
            "`integrations:read` or `credential-proxy:call-own` missing, `credential_proxy_closed` — the space's `credential_proxy_open` is `false`, whatever the caller's role —, or the proxy refused the call (`unauthorized_target`, `blocked_target`).",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "404": {
          description:
            "The integration is unknown, has no published version, or is not active in the space; `credential_not_found` — the connection named by `connection_id` is not the caller's to list with, or the caller has none and the server URL renders only from a connection's variables (with none in reach and a fixed URL, the server is listed without a credential).",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "409": {
          description:
            "The proxy's connection-selection conflicts: `must_choose_connection` when the caller holds several usable connections and the body names none, `needs_reconnection`.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "422": {
          description:
            "`integration_not_remote` — the integration is not backed by a remote MCP server; `sync_transport_unsupported` — its server uses the SSE transport (only Streamable HTTP is listed); `remote_url_unrenderable` — the connection's variables do not render the server URL.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "500": {
          description:
            "`internal_error` — the server was listed but the snapshot could not be recorded.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
        "502": {
          description:
            "`bad_gateway` — the server could not be listed (no `Proxy-Status`); `upstream_authentication_required` — it asked for a credential (`upstream_status`: 401, or 403 `insufficient_scope`) of an integration declaring no auths; `upstream_connection_required` — it asked for one (401, or 403 `insufficient_scope`) of an integration declaring auths, listed without one since no connection is in reach (`errors[0]` is the `not_connected` item naming the auth to connect, with its `connect_url` under `X-Appstrate-Connect-Offers: 1`); `upstream_credential_rejected` — it refused the connection's credential; `credential_unusable` — the stored credential cannot be sent as the integration declares; the proxy's other relayed codes carry their `Proxy-Status`.",
          headers: { ...STD_RESPONSE_HEADERS, ...PROXY_STATUS_HEADER },
          content: problemJson,
        },
        "504": {
          description:
            "`timeout` — the server did not answer the listing in time (no `Proxy-Status`).",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
      },
    },
  },
  "/api/integrations/{packageId}/tool-policy": {
    get: {
      operationId: "getIntegrationToolPolicy",
      tags: ["Integrations"],
      summary: "Read what the space decided about the integration's tools",
      description:
        "What a space can review about a remote integration's tools: `listed`, every distinct (name, fingerprint) the caller's connections last listed, else (none of them listed the server) the listing read without a credential (`definition` is null for a tool past the snapshot's size cap), the organization's `approvals` (pinned definitions, several fingerprints per tool may coexist; only the organization approves, `POST /api/org-integrations/{scope}/{name}/tool-policy/approvals`) and its `tool_admission` rule, and the `blocks` holding in the space: its own and the organization's, each row's `level` saying which. A space only restricts: it blocks, it never approves. Requires `integrations:read`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      responses: {
        "200": {
          description: "The tool policy view.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: toolPolicyViewSchema,
            },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": { $ref: "#/components/responses/NotAnIntegration" },
      },
    },
  },
  "/api/integrations/{packageId}/tool-policy/blocks": {
    post: {
      operationId: "blockIntegrationTools",
      tags: ["Integrations"],
      summary: "Block tools of the integration in the space",
      description:
        "Blocks the named tools, declared or not: a blocked tool is neither offered nor callable in this space. Already blocked names are ignored. Blocking an `api_call` tool also removes its `api_upload` companion; blocking an `api_upload` tool alone leaves the `api_call` and refuses an upload (a streamed request) through the credential proxy as it does in runs. A space has at most " +
        OBSERVED_TOOLS_MAX_COUNT +
        " tools per integration blocked, its own and the organization's together (`409 tool_blocks_limit`). Audited as `integration.tool.blocked`, one event per tool newly blocked. " +
        SPACE_TOOL_POLICY_WRITE_NOTE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      requestBody: blockToolsRequestBody,
      responses: {
        "204": { description: "Blocked", headers: STD_RESPONSE_HEADERS },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": spaceToolPolicyWrite403,
        "429": { $ref: "#/components/responses/RateLimited" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": blockTools409,
      },
    },
  },
  "/api/integrations/{packageId}/tool-policy/blocks/{toolName}": {
    delete: {
      operationId: "unblockIntegrationTool",
      tags: ["Integrations"],
      summary: "Lift the block on a tool in the space",
      description:
        "Lifts this space's own block. Answers 204 when the tool is no longer blocked here, whether or not it was (the audit event `integration.tool.unblocked` is recorded only when a block was lifted). A tool only the organization blocks is refused (`409 tool_governed_by_organization`): no space lifts an organization block. A tool both levels block stays blocked once the space's own block is lifted, its catalog entry `block_level: organization`. " +
        SPACE_TOOL_POLICY_WRITE_NOTE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        toolNameParam,
      ],
      responses: {
        "204": {
          description: "The space holds no block of the tool",
          headers: STD_RESPONSE_HEADERS,
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": spaceToolPolicyWrite403,
        "429": { $ref: "#/components/responses/RateLimited" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`tool_governed_by_organization` — only the organization blocks the tool (`tools`), and no space lifts an organization block.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
      },
    },
  },
  "/api/integrations/{packageId}": {
    get: {
      operationId: "getIntegration",
      "x-appstrate-space": { kind: "request", default: { personal: "fallback" } },
      tags: ["Integrations"],
      summary: "Get integration detail + per-auth status",
      description:
        "Detail of one integration, read FROM the current space: the integration must be PLACED there — homed there, holding a row there, or shipped with the deployment. An integration homed elsewhere and placed nowhere else answers 404, whatever the caller's organization role (RBAC spec §3.6). This is the space's view of the integration (its connections, its auth status, its `availability`), a door of the placement; its content is `GET /api/packages/integrations/{scope}/{name}`, which answers whatever the request's space to a caller holding `integrations:read` in a space where the integration is placed (RBAC spec §6.8). Being placed is not being active: the response carries `active` for the current space, and `availability`, the library's projection for it (why it is placed here, whether the space runs it, and whether this caller may offer it).",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      responses: {
        "200": {
          description: "Integration detail",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationDetailSchema } },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description: "Wrong package type",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/integrations/{packageId}/auths/{authKey}/oauth-clients": {
    post: {
      operationId: "createIntegrationOAuthClient",
      tags: ["Integrations"],
      summary: "Register a custom OAuth client for an integration auth",
      description:
        "Registers a NEW client for this auth — with its own credentials (BYO-app), or by " +
        "adopting a client the platform provides (`system_client_ref`, from the auth's " +
        "`system_clients`), in which case it holds none; the organization adopts a platform client " +
        "once per auth. A client has no home of its own: it always reaches its integration's home " +
        "space, and without `access` serves it alone; a platform integration has no home, so its " +
        "client reaches every space by default, and an `access` reaching no space is refused (400 " +
        "`validation_failed` on `access`). A chosen space (`access.space_ids`) must be one the " +
        "caller sees (404 otherwise, as one that does not exist), and is neither the integration's " +
        "home nor a personal space (400 `validation_failed` on `space_ids[i]`, coded `home_space` or `personal_space`). Repeatable — N clients per auth (model-provider " +
        "pattern). Reaching every space with no organization default, it becomes the organization " +
        "default. No space choice is written: a space it reaches resolves its default when read " +
        "(see the client list's `default`). Rejected for auto-provisioned (client metadata " +
        "document or DCR) auths. Governed by the integration's governance, whatever space the " +
        "request names: `integrations:configure` in the integration's home space, or " +
        "`org-integrations:configure` for a platform integration and for any axis of the " +
        "organization in `access` (neither is ever granted to an API key). Audited as " +
        "`integration.oauth_client.created` in the integration's home (the organization for a " +
        "platform integration).",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        authKeyParam,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: oauthClientCreateBodySchema,
          },
        },
      },
      responses: {
        "201": {
          description: "Created",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: oauthClientSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`system_client_already_adopted`: this organization already adopted that platform client for this auth. `oauth_client_enforced`: the organization enforces its default client, and the new one would not reach every team space.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "503": SAVE_CREDENTIALS_503,
      },
    },
  },
  "/api/integrations/{packageId}/oauth-clients/{clientId}": {
    patch: {
      operationId: "updateIntegrationOAuthClient",
      tags: ["Integrations"],
      summary:
        "Update a custom OAuth client (rotate its secret, change its redirect URI or method)",
      description:
        "Updates a custom client in place, by its id, whatever space the request names. Its " +
        "`client_id` cannot change. Auto-provisioned (DCR) clients are machine-managed and " +
        "rejected. Requires, as the client's `allowed_actions` says (`edit`), " +
        "`org-integrations:configure` for a client with an axis of the organization or of a " +
        "platform integration, otherwise `integrations:configure` in its integration's home space; " +
        "neither is ever granted to an API key. Audited in the integration's home (the " +
        "organization for a platform integration). A client reaching no space the caller sees answers 404, as one that does not exist, except to an organization administrator (`org-integrations:configure`), who sees every client of the organization.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        clientIdParam,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: oauthClientUpdateBodySchema,
          },
        },
      },
      responses: {
        "200": {
          description: "Updated",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: oauthClientSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "503": SAVE_CREDENTIALS_503,
      },
    },
    delete: {
      operationId: "deleteIntegrationOAuthClient",
      tags: ["Integrations"],
      summary: "Delete a custom OAuth client",
      description:
        "Deletes a client by id, whatever space the request names, with the connections it " +
        "minted. The space choices naming it are cleared: those spaces resolve their default when " +
        "read (see the client list's `default`). The organization default is refused with 409 `default_client_in_use` " +
        "while another client reaches every space (make that one the default first). Requires, as the " +
        "client's `allowed_actions` says (`delete`), `org-integrations:configure` for a client with an axis of the " +
        "organization, an auto-provisioned one or one of a platform integration, otherwise " +
        "`integrations:configure` in its integration's home space; audited there (the organization " +
        "for a platform integration). " +
        "Refused with 409 `connection_pinned` while an admin pin or an org default " +
        "(enforced or soft) names one of the connections it minted; a member pin does not block it. " +
        "Each deleted connection is dropped from its owner's member pins (a pin left empty is removed) " +
        "and from its owner's schedules' `connection_overrides` (a schedule whose set for an integration " +
        "is left empty is disabled); another member's pin keeps the id, and that member's next run fails " +
        "with `pinned_connection_unavailable`. Another actor's enabled schedules naming a deleted " +
        "connection are disabled (`disabled_reason: connection_deleted`), their overrides kept. " +
        `${droppedPinEffect} ` +
        "Neither permission is ever granted to an API key. A client reaching no space the caller sees answers 404, as one that does not exist, except to an organization administrator (`org-integrations:configure`), who sees every client of the organization.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        clientIdParam,
      ],
      responses: {
        "204": {
          description: "OAuth client deleted",
          headers: STD_RESPONSE_HEADERS,
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`default_client_in_use`: the client is the organization default and another client reaches every space. `connection_pinned`: a connection the client minted is named by an admin pin or an org default",
          headers: STD_RESPONSE_HEADERS,
          content: connectionPinnedContent,
        },
      },
    },
  },
  "/api/integrations/{packageId}/oauth-clients/{clientId}/access": {
    put: {
      operationId: "setIntegrationOAuthClientAccess",
      tags: ["Integrations"],
      summary: "Replace an OAuth client's access",
      description:
        "Replaces the whole access of a client, by id, in one transaction (RFC 9110 " +
        "PUT: every field is required, the body is the complete state): whether it reaches every team space " +
        "(`all_team_spaces`) and the team " +
        "spaces chosen one by one (`space_ids`, sorted and unique). A space added there must be one the " +
        "caller sees: any other answers 404, as one that does not exist, before anything else is said " +
        "of it, as a package's `space_ids` does; a seen space is neither the integration's home, always " +
        "reached (400 `validation_failed`, `space_ids[i]` coded `home_space`), nor a personal space (the same, coded `personal_space`), as on the package and connection access doors. A client of a platform integration has " +
        "no home: an access reaching no space is refused (400 `validation_failed` on `access`). The team axis and the chosen spaces never stand " +
        "together: `space_ids` must be empty while `all_team_spaces` is true (400 `validation_failed` " +
        "on `space_ids`), and turning the flag on clears every chosen space, those the caller cannot " +
        "see included. With the flag off, chosen spaces the caller cannot see are outside what the " +
        "body can say: they stay. " +
        "A personal space is never listed: it is derived, reached when a team space where its owner may run agents is " +
        "reached. " +
        "Permissions: the team axis of the organization on either side (`all_team_spaces`, set or removed) requires `org-integrations:configure` AND the integration's governance " +
        "below (`integrations:configure` in its home; `org-integrations:configure` alone for a platform integration); otherwise " +
        "the integration's governance alone, chosen spaces included (no permission is asked in a " +
        "space added, only that the caller sees it): `integrations:configure` in the integration's home space, " +
        "`org-integrations:configure` for a platform integration. Narrowing withdraws: in each space " +
        "the client stops reaching, the connections it minted stop serving, their shares there are " +
        "withdrawn, every enabled schedule there naming one of them is disabled, its owner's " +
        "included (`disabled_reason: connection_out_of_client_reach`, overrides kept), and they leave their " +
        "owner's member pins there (an emptied pin is dropped); refused with 409 " +
        "`connection_pinned` while an admin pin or an org default of such a space names one of " +
        "them, or while an organization pin or the organization's default names one and `all_team_spaces` goes off, whatever spaces stay chosen, and a space's choice naming the client is deleted there: widening it back restores none. Reaching every " +
        "space with no organization default makes it the default; the organization default narrowed " +
        "is refused with 409 `default_client_in_use` while another client reaches every space, and " +
        "otherwise stops being the default. No space choice is written: a space's default is " +
        "resolved when read (see the client list's `default`). Its connections serve only where it " +
        "reaches. Auto-provisioned (DCR) clients reach every space and are " +
        "rejected with 400. Idempotent: an identical body writes and audits nothing. Audited as " +
        "`integration.oauth_client.access_changed` in the integration's home, the organization for a platform integration (`after.leftSpaceIds`, " +
        "`after.enteredSpaceIds`, `after.disabledScheduleIds` when schedules were disabled), and as " +
        "`integration.oauth_client.space_entered` / `space_left` in each space it enters or leaves. " +
        "Answers the access as stored; `space_ids` names only the spaces the caller can see. A client " +
        "reaching no space the caller sees answers 404, as one that does not exist, except to an " +
        "organization administrator (`org-integrations:configure`), who sees every client of the " +
        "organization: a client of a platform integration left reaching no space stays theirs to " +
        "fix or delete. A client of an integration homed in another member's personal space answers 404 " +
        "to everyone but its owner, an organization administrator included.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        clientIdParam,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": { schema: { $ref: "#/components/schemas/ReachAccess" } },
        },
      },
      responses: {
        ...clientAccessErrors,
        "200": {
          description: "The access is set: the access as stored",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ReachAccess" } },
          },
        },
      },
    },
  },
  "/api/integrations/{packageId}/auths/{authKey}/scope-sets": {
    get: {
      operationId: "listIntegrationScopeSets",
      tags: ["Integrations"],
      summary: "List the organization's scope sets of an integration auth",
      description:
        "The named scope lists the organization defined for this auth (by name), offered by the " +
        "connect dialog as suggestions. Each set reports in `unknown_scopes` the scopes the " +
        "auth's current catalog no longer lists. Managed on `/api/org-integrations`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        authKeyParam,
      ],
      responses: {
        "200": {
          description: "Scope sets of the auth",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: listSchemaOf("IntegrationScopeSet") } },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/integrations/{packageId}/auths/{authKey}/clients": {
    get: {
      operationId: "listIntegrationClients",
      tags: ["Integrations"],
      summary: "List the OAuth clients registered for an integration auth",
      description:
        "Returns every client reaching this space, oldest first, with its access and the " +
        "caller's `allowed_actions` on it. `default` names the space's default, resolved when " +
        "read: its own choice or, with none, the organization default reaching it, else its one " +
        "reaching client, and whether it is inherited (`null` when several reach it and none is " +
        "chosen). With `connection_id`, `data` keeps only the clients a reconnect of that " +
        "connection from this space may go through, and `default` and `automatic` are `null` when " +
        "the client they name is not among them. " +
        "Secrets are never returned.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        authKeyParam,
        {
          name: "connection_id",
          in: "query",
          required: false,
          schema: { type: "string", format: "uuid" },
          description:
            "A connection of the caller's to reconnect from this space (`connection_id` of `POST .../connect/session`): only the clients reaching this space and every space the connection is used in are listed — its own space, the team spaces it is shared into (the team axis included), and those where its owner's schedules or member pins name it, of those the ones it still reaches. While an organization pin or the organization's default names the connection, only the clients reaching every team space (`all_team_spaces`) are listed. Any other client would be refused with 409 `client_reach_too_narrow`. 404 for a connection the caller cannot reconnect here.",
        },
      ],
      responses: {
        "200": {
          description: "Available OAuth clients",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationClientsListSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/integrations/{packageId}/auths/{authKey}/default-client": {
    put: {
      operationId: "setDefaultIntegrationClient",
      tags: ["Integrations"],
      summary: "Set the default OAuth client for an integration auth",
      description:
        "Choose which client mints NEW connections in this space (the model-provider " +
        "`setDefaultModel` analogue): any manual client reaching the space. " +
        "`client_ref: null` drops the choice: the space's default is then resolved when read " +
        "(the organization default reaching it, else its one reaching client; with several and " +
        "none chosen, a connect without `client_ref` is a 409 `oauth_client_default_missing`). " +
        "A choice is refused with 409 `oauth_client_enforced` while the organization enforces its " +
        "default; `client_ref: null` is not. " +
        "Any `client_ref` not usable in the space is a 400. Existing connections are bound " +
        "to the client that minted them and are unaffected. Returns the refreshed " +
        "clients list. Requires `integrations:configure`, which is never granted to an API key.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        authKeyParam,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: setDefaultClientBodySchema,
          },
        },
      },
      responses: {
        "200": {
          description: "Default set; available OAuth clients (re-badged)",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationClientsListSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`system_client_unavailable`: the client adopts a platform client this deployment no longer provides. `oauth_client_enforced`: the organization enforces its default client.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/integrations/{packageId}/auths/{authKey}/connect/fields": {
    post: {
      operationId: "importIntegrationConnection",
      "x-appstrate-space": {
        kind: "request",
        default: { personal: "fallback", when: { field: "connection_id", absent: true } },
      },
      tags: ["Integrations"],
      summary: "Import a connection by submitting credentials directly (programmatic)",
      description:
        "Porte B (programmatic/headless): the backend already holds the credential and submits it directly to create the connection — the server-to-server analogue of the hosted Connect portal. Use for api_key / basic / custom auths, and for an oauth2 auth declaring `connect.login` (AFPS §7.7): the grant its login renders from the submitted credentials (for example a refresh token) is sent to the token endpoint before the connection is stored, and a grant the server refuses is a 400 `login_rejected`, an OAuth client it refuses a 502 `oauth_client_rejected`. The answer must carry `token_type` `Bearer`; a response without `scope` is granted the `scope` the grant requested, if any; identity comes from the token response and `userinfo_endpoint`, never from an `id_token`, which is not validated. For other OAuth2 auths use the headless OAuth start (`initiateIntegrationOAuth`); for interactive/human flows where the secret should never transit the caller, use the hosted Connect portal (`initiateIntegrationConnect`).\n\nA credential the platform mints (the `private_key` of `@appstrate/ssh`) is refused with a 400 naming the field; such an auth connects through the Connect portal (`initiateIntegrationConnect`).",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        authKeyParam,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["credentials"],
              properties: {
                credentials: {
                  type: "object",
                  additionalProperties: true,
                },
                connection_id: {
                  type: "string",
                  format: "uuid",
                  description:
                    "Existing connection to renew in place only if the credentials identify the same upstream account and instance (409 identity_mismatch otherwise). A key or password without an account identity requires another connection. Shares, pins and schedules keep the original ID until explicitly changed. When an administrator restricts creation (`block_user_connections`), a renewal is still accepted; for another connection, choose a shared one or ask the administrator to provide one. Omit on a fresh connect — the write then INSERTs a new row; to give one agent a different credential, create a new connection rather than duplicating the integration.",
                },
                variables: connectionVariablesSchema,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Connection stored",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationConnectionSchema } },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: `Invalid body or credentials. ${CREDENTIALS_SCHEMA_400} ${CONNECT_LOGIN_400}`,
        },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description: `Insufficient permissions. ${CONNECT_LOGIN_403}`,
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": CONNECT_LOGIN_409,
        "502": {
          description: CONNECT_LOGIN_502,
          headers: connectLogin502Headers,
          content: connectLogin502Json,
        },
        ...connectRunResponses,
      },
    },
  },
  "/api/integrations/{packageId}/auths/{authKey}/connect/oauth2": {
    post: {
      operationId: "initiateIntegrationOAuth",
      "x-appstrate-space": {
        kind: "request",
        default: { personal: "fallback", when: { field: "connection_id", absent: true } },
      },
      tags: ["Integrations"],
      summary: "Headless OAuth2 PKCE start — returns an authorize URL (programmatic)",
      description:
        "Porte B (programmatic/headless): returns an `auth_url` the caller redirects the user to itself, then handles completion via the platform callback: the shared `/callback` for a system or administrator client, the authorization server's `/callback/{tag}` for an auto-provisioned (DCR) client, `/callback/cimd/{tag}` for a client metadata document. An oauth2 auth declaring `connect.login` has no authorization flow and is refused with a 400: submit its credentials through `importIntegrationConnection`. For an interactive, platform-hosted flow that also covers non-OAuth auths and keeps the secret off the caller, mint a hosted Connect portal session (`initiateIntegrationConnect`) instead.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        authKeyParam,
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                scopes: connectKickoffRelayProperties.scopes,
                connection_id: connectKickoffRelayProperties.connection_id,
                variables: connectionVariablesSchema,
                client_ref: connectKickoffRelayProperties.client_ref,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Authorize URL",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["auth_url", "state"],
                properties: {
                  auth_url: { type: "string", format: "uri" },
                  state: { type: "string" },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": {
          description: `Insufficient permissions; \`oauth_client_choice_forbidden\` for a \`client_ref\` from a caller who does not manage the OAuth clients of the target; or ${UNUSABLE_OAUTH_CLIENT_403} ${PKCE_UNSUPPORTED_403}`,
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description: `\`system_client_unavailable\`, \`oauth_client_enforced\` or \`client_reach_too_narrow\` for a \`client_ref\` (see its description). Without a \`client_ref\`, the auth has no usable OAuth client. ${NO_USABLE_OAUTH_CLIENT_409}`,
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "503": {
          description:
            "`authorization_server_unreachable` — the authorization server's metadata (RFC 8414) or, for an auto-provisioned client, the remote MCP server that names it, did not answer (network failure, timeout, 5xx): nothing was registered, and the same request may succeed shortly. With a registered client, only when the integration leaves out an endpoint that this metadata would name. `encryption_key_unavailable` — a stored credential this operation needs is encrypted under a key id missing from the platform's keyring.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/integrations/{packageId}/auths/{authKey}/connect/session": {
    post: {
      operationId: "initiateIntegrationConnect",
      "x-appstrate-space": {
        kind: "request",
        default: { personal: "fallback", when: { field: "connection_id", absent: true } },
      },
      tags: ["Integrations"],
      summary: "Mint a hosted Connect portal session (interactive, auth-type-agnostic)",
      description:
        "Porte A — the hosted **Connect** portal, the primary interactive surface. Returns a single `connect_url` the caller opens; the server dispatches to the provider's OAuth screen or the platform-hosted credential form by auth type. The end-user enters the secret on the hosted form — it never transits the caller, the model, or the chat bundle. For server-to-server provisioning where the backend already holds the credential, use the programmatic surface instead (`importIntegrationConnection` / `initiateIntegrationOAuth`).",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        authKeyParam,
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                scopes: connectKickoffRelayProperties.scopes,
                connection_id: connectKickoffRelayProperties.connection_id,
                client_ref: connectKickoffRelayProperties.client_ref,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Connect URL",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["connect_url", "expiresAt"],
                properties: {
                  connect_url: { type: "string", format: "uri" },
                  expiresAt: {
                    type: "string",
                    format: "date-time",
                    description: "Absolute expiry of the connect session (RFC 3339).",
                  },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": {
          description:
            "Insufficient permissions, or `oauth_client_choice_forbidden`: `client_ref` sent by a caller who does not manage the OAuth clients of the target.",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`system_client_unavailable`, `oauth_client_enforced` or `client_reach_too_narrow` for a `client_ref` (see its description).",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
      },
    },
  },
  "/api/integrations/connect/start": {
    get: {
      operationId: "startIntegrationConnect",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Hosted connect dispatch (token)",
      description:
        "Public entry the connect URL points at. Verifies the single-use session token, pins a page cookie, then 302-redirects to the provider OAuth screen (oauth2) or the hosted form (non-oauth, oauth2 declaring `connect.login`, and oauth2 of an integration declaring connection variables, which the form collects before `submitIntegrationConnect` starts the OAuth flow). On failure returns an HTML error page. Authenticated by the signed token, not a session.",
      parameters: [
        {
          name: "token",
          in: "query",
          required: true,
          schema: { type: "string" },
          description: "Connect-session capability token.",
        },
      ],
      responses: {
        // No 2xx: the handler either 302-redirects on success (valid token →
        // provider OAuth screen or hosted form) or renders an HTML error page
        // with the matching 4xx status. It never returns 200 — the previous
        // `200 "HTML error page (token missing/invalid/used)"` entry duplicated
        // the 400/410 error conditions (routes/integrations.ts:/connect/start
        // returns c.html(popupHtmlError(...), 400|410)), so each condition now
        // maps to exactly one status.
        "302": {
          description:
            "Redirect to the provider OAuth screen, or to the hosted form (non-oauth, oauth2 declaring `connect.login`, or oauth2 with connection variables).",
        },
        "400": {
          description:
            "Missing token, or the oauth2 auth declares neither an issuer nor explicit endpoints (HTML error page). The link stays reusable — except on an auth that auto-provisions its client (DCR), where every refusal burns it.",
          content: htmlPage,
        },
        "403": {
          description:
            "The auth's OAuth client cannot be used (its secret cannot be decrypted) or its authorization server's client could not be provisioned (HTML error page); the operator-facing detail stays on the server log. One refusal is named on the page. " +
            PKCE_UNSUPPORTED_403,
          content: htmlPage,
        },
        "404": {
          description:
            "The connection this link was to renew no longer exists, or the caller can no longer reach it (HTML error page).",
          content: htmlPage,
        },
        "409": {
          description:
            "The space has no OAuth client usable for this auth: none registered (`oauth_client_not_registered`) or several reaching it and none its default (`oauth_client_default_missing`) (HTML error page). The page says the failure is permanent and to ask an administrator, while the operator-facing detail naming the exact remedy stays on the server log — this route carries no session. For an auth whose client is pre-registered the link stays reusable, so a retry after the administrator registers one needs no re-mint and the page says to open the link again. For an auth that auto-provisions its client at the authorization server (DCR) the link is burned — reaching this refusal means a registration was already attempted upstream, and a reusable link would replay it on every click — so the page says to request a new connection link instead. A client whose credentials were saved for another authorization server than the integration's current one (`oauth_client_server_changed`) is named on the page: once an administrator has saved them again, the same link works.",
          content: htmlPage,
        },
        "410": {
          description: "Invalid, expired, or already-used token (HTML error page).",
          content: htmlPage,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "500": {
          description:
            "Integration cannot be connected / unexpected failure (HTML error page). Nothing was sent upstream, so the link stays reusable.",
          content: htmlPage,
        },
        "502": {
          description:
            "Upstream provider failed to start the connection (HTML error page). The link is burned: the page says so and asks for a new connection link, never to try again.",
          content: htmlPage,
        },
        "503": {
          description:
            "The authorization server did not answer (`authorization_server_unreachable`), named on the HTML error page. With an auto-provisioned client, the remote MCP server that names it counts too, and the link is used up. With a registered client, only when the integration leaves out an endpoint that the server's metadata would name, and the link can be opened again. The page says which.",
          content: htmlPage,
        },
      },
    },
  },
  "/api/integrations/connect/context": {
    get: {
      operationId: "getIntegrationConnectContext",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Hosted form render context (page cookie)",
      description:
        "Returns the auth manifest + display metadata for the hosted credential form. Authenticated by the page cookie set during dispatch. Never returns a secret.",
      responses: {
        "200": {
          description: "Hosted connect context",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["packageId", "auth_key", "display_name", "auth"],
                properties: {
                  packageId: { type: "string" },
                  auth_key: { type: "string" },
                  display_name: { type: "string" },
                  icon: { type: ["string", "null"] },
                  auth: {
                    type: "object",
                    additionalProperties: true,
                    description:
                      "The auth declaration the form renders. Credentials the platform mints (the `private_key` of `@appstrate/ssh`) are removed from `credentials.schema` — display only; submissions are validated against the full schema.",
                  },
                  connection_id: { type: ["string", "null"] },
                  reconnecting: {
                    type: ["object", "null"],
                    required: ["label", "account_id"],
                    properties: {
                      label: { type: "string" },
                      account_id: {
                        type: ["string", "null"],
                        description:
                          "The upstream account the connection identifies; null when it identifies none.",
                      },
                    },
                    description:
                      "The connection this session renews in place, so the form can name the account the new credentials must belong to; null on a fresh connect.",
                  },
                  csrf: { type: ["string", "null"] },
                  variables: {
                    type: ["object", "null"],
                    required: ["schema", "values"],
                    properties: {
                      schema: {
                        type: "object",
                        additionalProperties: true,
                        description: "The integration's `variables.schema` (AFPS §7.12).",
                      },
                      values: {
                        type: "object",
                        additionalProperties: { type: "string" },
                        description:
                          "The values of the connection being reconnected, to prefill the form; `{}` on a fresh connect.",
                      },
                    },
                    description:
                      "The connection variables the form collects (AFPS §7.12); null when the integration declares none.",
                  },
                },
              },
            },
          },
        },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/integrations/connect/submit": {
    post: {
      operationId: "submitIntegrationConnect",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Hosted form credential submit (page cookie + CSRF)",
      description:
        "Persists credentials entered on the hosted form (for an oauth2 auth declaring `connect.login`, the grant they render is sent to the token endpoint first) — or, for another oauth2 auth (reached only when the integration declares connection variables), starts its OAuth flow with the submitted `variables` and returns the provider URL to navigate to; the connection is then created by the callback. Context + actor come from the page cookie; the request carries only the credentials and/or the variables and echoes the CSRF nonce in the `x-connect-csrf` header. An oauth2 refusal mirrors `startIntegrationConnect`: a variable to fix is a 400 `validation_failed` and the form can be resubmitted; another refusal keeps its status with a generic detail, and keeps the page session only when it preceded any request to the authorization server; anything else is a 502 that ends the session. An oauth2 `connect.login` submission is single-use: the page session is spent before the token request, so a concurrent or repeated submission is a 404 and a grant is presented once. A refusal before the grant leaves the platform (an invalid submission, no usable or an unsupported OAuth client, an `issuer` binding refusal, a token endpoint the egress guard refuses) hands the session back and the form can be submitted again; once the token request may have been sent, any outcome ends it. A refusal that ends the page session carries the RFC 9457 extension member `connect_session_ended: true`, whatever its status: the form must not be offered again, since a resubmission is a 404 that reaches no service.",
      parameters: [
        {
          name: "x-connect-csrf",
          in: "header",
          required: true,
          schema: { type: "string" },
          description: "Double-submit CSRF nonce (from GET /connect/context).",
        },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                credentials: {
                  type: "object",
                  additionalProperties: true,
                  description:
                    "The credential fields. Required for a non-oauth auth and for an oauth2 auth declaring `connect.login`, refused for other oauth2 auths.",
                },
                variables: connectionVariablesSchema,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Connection stored",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ok"],
                properties: {
                  ok: { type: "boolean" },
                  connection: {
                    ...integrationConnectionSchema,
                    description: "The connection stored (non-oauth auth).",
                  },
                  redirect_url: {
                    type: "string",
                    format: "uri",
                    description:
                      "oauth2 auth: the authorization server's URL to navigate to; the callback creates the connection.",
                  },
                  handoff_steps: {
                    type: "array",
                    description:
                      "Present when the platform minted credentials for this auth (`@appstrate/ssh`): what the user must do with the material the platform minted, in order. Never contains a secret. Steps flagged `deferred` are due at deletion and are served again by `getMyConnectionHandoff`.",
                    items: { $ref: "#/components/schemas/HandoffStep" },
                  },
                },
              },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: `Invalid body, CSRF token, credentials or variables. ${CREDENTIALS_SCHEMA_400} oauth2: any other 400 refusal of the flow is \`connection_not_ready\`, with a generic detail. ${CONNECT_LOGIN_400} The page session survives and the form can be submitted again, unless an oauth2 \`connect.login\` token request was sent (a \`login_rejected\` from the token endpoint, a refusal after it).`,
        },
        "403": {
          description:
            "oauth2: the authorization server's client could not be provisioned or is refused (`connection_not_ready`); the detail is generic, the operator-facing reason stays on the server log. One refusal keeps its own code. " +
            `${PKCE_UNSUPPORTED_403} ${CONNECT_LOGIN_403}`,
          content: hostedSubmitProblemJson,
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No active connect session (an oauth2 `connect.login` form already submitted included), or the integration or auth is gone. oauth2: a 404 refusal of the flow is `connection_not_ready`, with a generic detail.",
        },
        "409": CONNECT_LOGIN_409,
        "502": {
          description: `oauth2: the OAuth flow could not be started (\`connect_start_failed\`); the page session ends — request a new connection link. ${CONNECT_LOGIN_502} The page session survives, unless an oauth2 \`connect.login\` token request may have been sent. A refusal that ends the page session carries \`connect_session_ended: true\`.`,
          headers: connectLogin502Headers,
          content: hostedSubmitProblemJson,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        ...connectRunResponses,
        "503": {
          ...connectRunResponses["503"],
          content: hostedSubmitProblemJson,
          description: `oauth2: the authorization server did not answer (\`authorization_server_unreachable\`). With an auto-provisioned client, the remote MCP server that names it counts too, and the page session ends, with \`connect_session_ended: true\`. With a registered client, only when the integration leaves out an endpoint that the server's metadata would name, and the form can be submitted again. ${connectRunResponses["503"].description}`,
        },
      },
    },
  },
  "/api/integrations/{packageId}/connections": {
    get: {
      operationId: "listIntegrationConnections",
      tags: ["Integrations"],
      summary: "List the connections the caller can use for an integration",
      description:
        "Returns the connections the caller can use from this space — the same set the runtime resolver picks from: the caller's own that reach the space (space-scoped ones of this space, and every org-scoped one), unless the space or its organization blocks member connections for this integration (`block_user_connections` at either level, which no permission lifts here), in which case only those shared into it; **plus** every connection another member shares into the space. Oldest first. Rows the caller does not own carry `owner_name` and have `identity_claims` redacted to `null`. Every row carries `spaceId` and `shared_here`, and the owner's own rows also carry `shared_space_ids`, `origin_space_id` and `shareable_spaces`. Rows on this list carry `allowed_actions`. A credential confined to spaces (a space API key, a space-bound token, the space-pinned MCP endpoint) is listed an org-scoped connection only for an integration one of its spaces runs.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      responses: {
        "200": {
          description: "Connection list",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: listedIntegrationConnectionSchema },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/integrations/{packageId}/connections/{connectionId}": {
    patch: {
      operationId: "updateIntegrationConnectionMetadata",
      tags: ["Integrations"],
      summary: "Rename an integration connection",
      description: connectionUpdateDescription,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        connectionIdParam,
      ],
      requestBody: connectionUpdateRequestBody,
      responses: {
        "200": {
          description: "Updated — returns the bare connection resource",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              // Bare connection resource — same serializer as the
              // connections list / connect flows, not a hand-built
              // subset.
              schema: integrationConnectionSchema,
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: connectionUpdateRefusals400,
        },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The caller neither owns the connection nor holds `integrations:configure` in this space, or holds it but renames an org-scoped connection (a governor renames only a space-scoped connection of this space). Also a delegated credential renaming a connection not scoped to its bound space.",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No connection with this id: of the caller and reaching this space, or scoped to or shared into it.",
        },
        "409": connectionUpdateConflicts,
      },
    },
  },
  "/api/integrations/{packageId}/connections/{connectionId}/access": {
    put: {
      ...connectionAccessOperation,
      operationId: "setIntegrationConnectionAccess",
      tags: ["Integrations"],
      summary: "Replace a connection's access",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        connectionIdParam,
      ],
    },
  },
  "/api/integrations/{packageId}/connections/{connectionId}/audience": {
    get: {
      ...connectionAudienceOperation,
      operationId: "getIntegrationConnectionAudience",
      tags: ["Integrations"],
      summary: "Read who a connection reaches",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        connectionIdParam,
      ],
    },
  },
  "/api/integrations/{packageId}/connections/{connectionId}/shares/{spaceId}": {
    put: {
      operationId: "shareIntegrationConnection",
      tags: ["Integrations"],
      summary: "Share one of the caller's connections into a space",
      description: connectionShareEndpoints.put.description,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        connectionIdParam,
        connectionShareSpaceIdParam,
      ],
      responses: {
        "204": {
          description: "Shared into the space (or already shared there)",
          headers: STD_RESPONSE_HEADERS,
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: connectionShareEndpoints.put.refusals400,
        },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description: `The caller is not the owner of the connection; a credential bound to another space than the target; \`integrations:connect\` missing in the target space; or user connections to the integration are blocked there at a level the caller does not lift: the target space's block without \`integrations:configure\` there, the organization's without ${ORG_WIDE_LIFT} (\`connection_blocked_by_admin\`, whose \`detail\` names the level).`,
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No connection with this id visible from this space: unknown, another integration's, or not reaching this space.",
        },
        "409": connectionSharePutConflicts,
      },
    },
    delete: {
      operationId: "unshareIntegrationConnection",
      tags: ["Integrations"],
      summary: "Withdraw one of the caller's connections from a space",
      description: connectionShareEndpoints.delete.description,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        connectionIdParam,
        connectionShareSpaceIdParam,
      ],
      responses: {
        "204": {
          description: "Withdrawn from the space (or not shared there)",
          headers: STD_RESPONSE_HEADERS,
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: connectionShareEndpoints.delete.refusals400,
        },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The caller is neither the owner nor a principal holding `integrations:configure` in the space the request is made from; a governor naming another space than the request's; or a credential bound to another space than the target.",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No connection with this id visible from this space: unknown, another integration's, or not reaching this space.",
        },
        "409": connectionShareDeleteConflicts,
      },
    },
  },
  "/api/integrations/{packageId}/settings": {
    patch: {
      operationId: "updateIntegrationSettings",
      tags: ["Integrations"],
      summary: "Set the per-(space, integration) connection switches (admin)",
      description:
        "Sets this space's own block of members' own connections to the integration (`block_user_connections`) and its refusal of connections granting more than an agent asks (`refuse_broader_connections`). Send at least one; a switch not sent is unchanged. The response carries the values stored for this space; the organization's (`organization.*`) are not changed here and still hold.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              minProperties: 1,
              properties: {
                block_user_connections: { type: "boolean" },
                refuse_broader_connections: { type: "boolean" },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Updated — returns the bare integration detail resource",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              // Bare integration resource — same serializer as
              // GET /integrations/:packageId.
              schema: integrationDetailSchema,
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": { $ref: "#/components/responses/NotAnIntegration" },
      },
    },
  },
  "/api/integrations/{packageId}/pins": {
    get: {
      operationId: "listSpaceIntegrationPins",
      tags: ["Integrations"],
      summary: "List admin pins for this integration in this space",
      description:
        "The admin pin in force for each agent: the space's own (`level: space`), else, in a team space, the organization's it inherits (`level: organization`, set on `PUT /api/org-integrations/{scope}/{name}/pins/{agentPackageId}`), listed only for an agent placed in this space. A personal space inherits none. A space's own pin carries in `organization` the organization's pin it replaces.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      responses: {
        "200": {
          description: "Pin list",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: {
                    type: "array",
                    items: {
                      allOf: [
                        { $ref: "#/components/schemas/IntegrationPin" },
                        {
                          type: "object",
                          required: ["organization"],
                          properties: {
                            organization: {
                              anyOf: [
                                {
                                  type: "object",
                                  required: ["connection_ids", "allow_additional_connections"],
                                  properties: {
                                    connection_ids: connectionIdSetJsonSchema,
                                    allow_additional_connections: { type: "boolean" },
                                  },
                                },
                                { type: "null" },
                              ],
                              description:
                                "The organization's pin of the agent this space's own pin replaces (`level: space` in a team space the organization pins it for); `null` when none does, in a personal space, and on the organization's own pin (`level: organization`).",
                            },
                          },
                        },
                      ],
                    },
                  },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/integrations/{packageId}/consuming-agents": {
    get: {
      operationId: "listAgentsConsumingIntegration",
      tags: ["Integrations"],
      summary: "List the space's agents whose deps declare this integration",
      description:
        "Drives the centralised pin management table on the integration detail page " +
        "(R2): admins pick an agent target without leaving the integration view.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      responses: {
        "200": {
          description: "Consuming agents",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["agent_package_id", "display_name"],
                      properties: {
                        agent_package_id: { type: "string" },
                        display_name: { type: "string" },
                      },
                    },
                  },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/integrations/{packageId}/pins/{agentPackageId}": {
    put: {
      operationId: "upsertSpaceIntegrationPin",
      tags: ["Integrations"],
      summary: "Pin a set of shared connections to an agent for all members of the space (admin)",
      description:
        "Impose a floor: every run of the agent binds the pinned set, whoever runs it, and no launch override, member pin, org default or fallback narrows or replaces it. `allow_additional_connections` decides what may add to it. Closed (the default), nothing does: a launch override naming a connection outside the set is `override_outranked`. Open, the run's selection — its launch override, else the member's pin — is bound after the floor (deduplicated, at most " +
        `${MAX_CONNECTIONS_PER_INTEGRATION} in all, else \`connection_set_too_large\`), from the connections the actor can reach. ` +
        "Growing an open floor does not judge the member pins already stored: where the floor plus one of them exceeds " +
        `${MAX_CONNECTIONS_PER_INTEGRATION} connections, that member's runs fail with \`connection_set_too_large\`. ` +
        memberPinPurgeRule +
        " Pin connections whose `scopes_granted` cover what the agent needs; when none does, create and share a new connection with those scopes rather than upgrading one other agents use. Only shared connections can be pinned.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        agentPackageIdParam,
      ],
      requestBody: setPinRequestBody,
      responses: {
        "200": {
          description: "Pinned",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/IntegrationPin" } },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: `Refused: ${connectionSetRefusals}, or \`allow_additional_connections: true\` with \`connection_ids: []\` (an error on \`allow_additional_connections\`).`,
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "A connection id that is unknown, not shared into this space by a member (an end user's connection never is), of another integration, or that does not reach this space — one answer for all, so an id cannot be probed — or the agent is not active in this space.",
        },
        "409": {
          description:
            "`connection_additions_conflict`: `allow_additional_connections: true` while the space enforces a default connection set for this integration. Stop enforcing the default, or keep the pin closed.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
    delete: {
      operationId: "deleteSpaceIntegrationPin",
      tags: ["Integrations"],
      summary: "Remove an admin pin (admin)",
      description: `Removes the agent's admin pin for this integration. ${memberPinPurgeRef} ${namingLayerRemovalEffect} A schedule that relied on a deleted member pin is disabled with them. ${floorRemovalEffect} ${inheritedPinReturn}`,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
        agentPackageIdParam,
      ],
      responses: {
        "200": {
          description: "Pin removed, or there was none",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: namingLayerRemovalSchema } },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "409": {
          description:
            "`connection_additions_conflict`: the organization's pin that would come in force is open while the space enforces a default connection set for this integration and runs the agent.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
      },
    },
  },
  "/api/integrations/{packageId}/default": {
    get: {
      operationId: "getSpaceIntegrationDefault",
      tags: ["Integrations"],
      summary: "Get the space-wide default connection for this integration",
      description:
        "The cross-agent governance baseline: one default connection set per (space, " +
        "integration) used by every consuming agent. `enforce: true` locks every member; " +
        "`enforce: false` is overridable by a member pin. Either way the set binds whole: a " +
        "member that is no longer reachable fails the run with `pinned_connection_unavailable` " +
        "rather than falling through. Answers the default IN FORCE: in a team space, the space's " +
        "own, else the organization's (`GET /api/org-integrations/{scope}/{name}/default`), `level` " +
        "saying which; in a personal space, only its own. Returns 204 when none is in force. The " +
        "organization's own read (`getOrgIntegrationDefault`) answers 200 with `connection_ids: " +
        "null` instead: its body lists the overriding spaces and the connections it may name, " +
        "set or not.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      responses: {
        "200": {
          description:
            "The default in force (bare resource — the shape PUT answers, without its `schedules_disabled_count`)",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: integrationDefaultSchema,
            },
          },
        },
        "204": {
          description: "No default is in force for this integration in this space",
          headers: STD_RESPONSE_HEADERS,
        },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
    put: {
      operationId: "upsertSpaceIntegrationDefault",
      tags: ["Integrations"],
      summary: "Set the space-wide default connection for this integration (admin)",
      description:
        "Replace the (space, integration) default connection SET. Keyed per-integration, " +
        "NOT per-auth: the body carries the WHOLE set and this write replaces it, " +
        "`enforce` included. Selecting connections of a different auth type replaces " +
        "the current default rather than adding a second one. Every consuming agent gets the " +
        "default's scopes: bind an agent that needs more to its own connection rather than " +
        "upgrading a default one — a member pin overrides a soft default, and only an admin pin " +
        "overrides an enforced one. In a team space it replaces the organization's default " +
        "there, and the write is judged against the default in force before it: the space's own, " +
        "else the organization's. " +
        memberPinPurgeRef +
        " Writing an enforced default back with `enforce: false` removes the floor it imposed. " +
        floorRemovalEffect +
        " Their jobs are removed once it commits; the response counts them (`schedules_disabled_count`) and the audit record lists them (`disabledScheduleIds`).",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      requestBody: setDefaultRequestBody,
      responses: {
        "200": {
          description: "Default set: the stored default, and how many schedules the write disabled",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationDefaultWriteSchema } },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: `Refused: ${orgDefaultSetRefusals}.`,
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "A connection id that is unknown, not shared into this space by a member (an end user's connection never is), of another integration, or that does not reach this space — one answer for all, so an id cannot be probed.",
        },
        "409": {
          description:
            "`connection_additions_conflict`: `enforce: true` while an admin pin in force here (the space's or the organization's) of an agent active here lets members add connections; `detail` names the agents. An enforced default is always closed: close those pins to additions, or keep the default soft.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
    delete: {
      operationId: "deleteSpaceIntegrationDefault",
      tags: ["Integrations"],
      summary: "Remove the space-wide default connection (admin)",
      description: `Removes the space's default set for this integration, soft or enforced. ${memberPinPurgeRef} ${namingLayerRemovalEffect} A schedule that relied on a deleted member pin is disabled with them. ${floorRemovalEffect} ${inheritedDefaultReturn}`,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      responses: {
        "200": {
          description: "Default removed, or none was set",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: namingLayerRemovalSchema } },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "409": {
          description:
            "`connection_additions_conflict`: the space would return to the organization's enforced default while an admin pin in force there lets members add connections.",
          headers: STD_RESPONSE_HEADERS,
          content: problemJson,
        },
      },
    },
  },
} as const;
