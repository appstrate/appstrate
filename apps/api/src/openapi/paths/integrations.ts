// SPDX-License-Identifier: Apache-2.0

import { packageSourceValues, TOOL_ADMISSIONS } from "@appstrate/db/schema";
import { SPACE_ID_RE } from "@appstrate/db/ids";
import { PROXY_STATUS_HEADER, STD_RESPONSE_HEADERS } from "../headers.ts";
import { connectionPinnedContent } from "../responses.ts";
import { MAX_CONNECTIONS_PER_INTEGRATION, SCOPE_TOKEN_RE } from "@appstrate/core/integration";
import { OBSERVED_TOOLS_MAX_COUNT, observedToolNameSchema } from "@appstrate/core/sidecar-types";
import { INTEGRATION_CALLBACK_TEMPLATES } from "../../lib/integration-callback-url.ts";
import { CONNECTION_LABEL_MAX } from "../../lib/connection-label.ts";
import { INTEGRATION_LIST_FIELDS } from "../../lib/projection-fields.ts";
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
    "Replaces the whole access of a connection: every team space (`all_team_spaces`), or team spaces chosen one by one (`space_ids`). Owner only. Both fields are required; an identical body changes nothing.\n\n" +
    "**Rules.**\n\n" +
    "- `space_ids` must be empty while `all_team_spaces` is true. Turning it on withdraws every individual share.\n" +
    "- With it off, a share in a space the credential cannot name stays, and the answer does not list it.\n" +
    "- Each space added needs what `PUT .../shares/{spaceId}` needs.\n" +
    "- Sharing with a team never reaches its members' personal spaces.\n\n" +
    "**Turning `all_team_spaces` on** reaches every current and future team space. It needs an org-scoped connection of a member, a user credential, the organization owner or admin role, and `integrations:connect` and `integrations:configure` within the credential's limits. Turning it off needs none of these.\n\n" +
    "**In each space the connection stops serving,** other people's enabled schedules naming it are disabled (`disabled_reason: connection_unshared`). If its owner no longer reaches it there either, the owner's schedules are disabled too and it leaves the owner's member pins.\n\n" +
    "Audited as `integration.connection.access_changed`, plus `integration.connection.space_entered` / `space_left` for each space concerned.",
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
    "Owner only. Lists who the connection reaches: the people of each team space it is, or may be, shared into, so you can see who would get the account. Read-only. The `ConnectionAudience` schema says what is disclosed.",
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
    "A list of connections. Absent (no pin, no `connection_overrides` key) leaves the choice to the next rule; `[]` means none, and the run starts without the integration.\n\n" +
    "For an integration the agent marks `required`, `[]` is refused with 409 `required_integration_unbound` unless an admin pin or enforced default imposes a set: at launch, on a schedule write (`source`: `run_override` or `schedule_override`), and on runs a `[]` pin applies to. Under such an imposed set, a launch `[]` adds nothing and is accepted.",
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
  "**Schedules left without connections.** The removal disables (`disabled_reason: connection_set_unnamed`) each enabled schedule for which nothing names a connection of this integration any more: no `connection_overrides` entry, admin pin, pin of its actor or org default.\n\n" +
  "This concerns schedules of the space (for a pin, of its agent; for a member pin, of that member) whose version uses the integration, however many connections the actor holds.";

/** The schedules removing an imposed floor disables, beyond {@link namingLayerRemovalEffect}. */
export const floorRemovalEffect =
  "**Removing an imposed set** (an admin pin, an enforced default, or that enforcement) also disables (`connection_set_unnamed`) each enabled schedule it covered that no pin or default covers afterwards, when its `connection_overrides` name only some of the imposed connections (`[]` included).\n\n" +
  "Such a schedule would now run with fewer connections. One naming all of them, or another connection, or nothing for this integration is left alone. A pin covers its agent; an enforced default, every agent without an admin pin for this integration.";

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
  "**Team space with an organization pin.** The space returns to that pin. Member pins are deleted when either pin is closed to additions, and kept when both are open. The schedules it covers stay enabled.";

/** What deleting a team space's own default does where the organization sets one. */
const inheritedDefaultReturn =
  "**Team space with an organization default.** The space returns to that default. Member pins are deleted when either default is enforced. Schedules stay enabled, except those naming only some of a removed enforced set when the organization's default is not enforced.";

/** The member pins a governance write or removal deletes — stated in full on `upsertSpaceIntegrationPin` only. */
export const memberPinPurgeRule =
  "**Member pins deleted.** No member pin is kept where nothing may be added (a closed admin pin or an enforced default), so that it cannot come back later:\n\n" +
  "- writing a closed pin, or writing over a closed one, deletes every member pin of the agent and integration in the space (writing an open pin where there was none or over an open one keeps them);\n" +
  "- removing a closed pin, or an open one while the space enforces a default, deletes them too;\n" +
  "- removing an open pin otherwise deletes only those naming some of its connections and nothing else (`[]` included);\n" +
  "- writing or removing a default that is or was enforced deletes every member pin of the integration in the space.\n\n" +
  "The audit records each one (`memberPinsCleared`: `userId`, `agentPackageId`, `connectionIds`).";

/** The pointer the other governance operations carry to {@link memberPinPurgeRule}. */
const memberPinPurgeRef =
  "It also deletes the member pins it overrides, by the rule stated on `upsertSpaceIntegrationPin` (audited as `memberPinsCleared`).";

/** What a connection delete does to the schedules of a member pin it empties. */
export const droppedPinEffect =
  "A member pin left empty by the delete is removed. This disables (`disabled_reason: connection_deleted`) its owner's enabled schedules that relied on it: same agent and space, version using the integration, no other connection named.";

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
    "Owner only, absent for anyone else: the spaces whose members can choose this connection, those reached through `all_team_spaces` included. A credential bound to a space sees that space at most.",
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
  "When the connection was last used: the time of the newest journaled call that a run, a chat or the credential proxy sent with it, whatever the service answered. Token refreshes are not journaled.\n\n" +
  "A dashboard session sees the newest call of any space. A credential bound to an organization or to spaces (an API key, a space-pinned token) sees the newest call made within them.\n\n" +
  "`null` when no call is recorded, which does not prove the connection was never used.";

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
      description:
        `${connectionLastUsedAtDescription}\n\n` +
        "Present on the caller's own connections. A caller holding `integrations:configure` in the request space also gets it on other people's, where it counts only the calls made in that space. Absent otherwise.",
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
      "What the caller may do with this client: `edit` (PATCH), `delete` (DELETE), `manage_access` (PUT .../access).\n\n" +
      "These need `integrations:configure` in the integration's home space (`org-integrations:configure` for a platform integration). A client with `all_team_spaces` also needs `org-integrations:configure`.\n\n" +
      "An adopted platform client has nothing to edit. An auto-provisioned client can only be deleted, by `org-integrations:configure`. `delete` is absent while `default_in_use` is true.",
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
    "Optional: where the client serves beyond its integration's home space (rules on PUT .../oauth-clients/{clientId}/access). Omitted, it serves the home space alone, or every team space for a platform integration, which has no home.",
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
        "The client a space uses when it has made no choice of its own: the organization default when it reaches the space, else the only client reaching it. `null` when several reach it and none is the organization default, and always `null` on an organization list. Computed when read, like `default`.",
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
        "Resource indicator (RFC 8707) declared by the manifest (`auths.{key}.resource`).",
    },
    connections: { type: "array", items: listedIntegrationConnectionSchema },
    ready: {
      type: "boolean",
      description:
        "True when at least one connection here does not need reconnection. It does not tell whether a run of a given agent can start.",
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
      "What a credential-proxy call outside a run would meet for this caller.\n\n" +
      "- `not_published`: no published version, so every call outside a run answers 404. It outranks every other status.\n" +
      "- `proxy_closed`: the space closes the proxy outside a run (`credential_proxy_open: false`). Calls answer `403 credential_proxy_closed`, whatever the role; only runs reach the connections.\n" +
      "- `not_permitted`: the caller holds neither `credential-proxy:call` nor `credential-proxy:call-own`, or holds only `call-own` while an enforced org default governs the integration (`call_permission_required`).\n" +
      "- `not_required`: no auth declared. Its tools are listed and called without a connection.\n" +
      "- `ready`: one connection, which passes its checks.\n" +
      "- `must_choose`: several apply, or only connections shared by others (`must_choose_connection`). The call must name one.\n" +
      "- `needs_reconnection`: the connection must be reconnected.\n" +
      "- `none`: no connection in reach (`not_connected`), so calls are refused. `…/tool-snapshot/refresh` and `…/discover` still read the server, unless its URL needs connection variables.\n" +
      "- `optional`: no connection in reach, but the connection is optional: calls go out without a credential (Streamable HTTP only). Connecting remains possible.\n" +
      "- `default_unavailable`: the org default cannot be used: a member is gone or on another auth (`pinned_connection_unavailable`), it is empty (`required_integration_unbound`) or too large (`connection_set_too_large`).\n" +
      "- `unusable`: the connection cannot serve the call (for example `insufficient_scopes` or `auth_serves_no_selected_tool`).",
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
        "The connection a credential-proxy call would use for this caller in the current space when it names none (`/api/credential-proxy/proxy` without `X-Run-Id` or `X-Connection-Id`). It applies the caller's reach and the space's org default.\n\n" +
        "`credential-proxy:call` reaches every connection usable in the space; `credential-proxy:call-own` alone reaches only the caller's own. Unlike `auths[].ready`, this verdict applies that default.\n\n" +
        "It is judged against this response's `manifest`: the latest published version, or the draft when none is published. A server sync of a draft whose auths differ from the published ones may answer differently. A `ready` verdict identifies the account when it is listed in this response. The proxy also requires `active`, which this verdict does not check.",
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
      "The OAuth client to connect through (a `client_ref` of `GET .../auths/{authKey}/clients`) instead of the default: the space's choice, else the organization's.\n\n" +
      "Sending it needs `integrations:configure` in the space; otherwise 403 `oauth_client_choice_forbidden`, as for every API key.\n\n" +
      "**Refusals.**\n\n" +
      "- `400 invalid_request`: the client is unknown or out of reach, or the auth takes none here (client registered automatically, or `connect.login`).\n" +
      "- `409 system_client_unavailable`: an adopted platform client the deployment no longer provides.\n" +
      "- `409 oauth_client_enforced`: the organization enforces its default and this is another client.\n" +
      "- `409 client_reach_too_narrow`: a reconnect through a client that does not reach every space the connection is used in. While an organization pin or default names the connection, also a client without `all_team_spaces` (`space_ids` empty).\n\n" +
      "Omitted, the default applies to every member. A reconnect that cannot use the default keeps the connection's current client when that one still serves it.",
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
  "Credentials that the auth's `credentials.schema` refuses are `validation_failed`, with one `errors[]` entry per `credentials.<field>`: `required` for an empty value, `invalid_credential` otherwise, with the validator's message.";
/** How a declarative `connect.login` (AFPS §7.7) refuses, on both connect surfaces. */
const CONNECT_LOGIN_400 =
  "**Login refusals** (`connect.login`).\n\n" +
  "- `login_rejected`, on `credentials`: the service refused the login; for oauth2, the token endpoint answered `invalid_grant`. `login_refusal` is `grant` for an oauth2 token request and `integration` for an integration's login tool, whose own untranslated text is `integration_diagnostic`. It is absent when the service refused the submitted credentials.\n" +
  "- `connection_not_ready`: a configuration fault (malformed OAuth request, unsupported grant type, invalid scope). A temporary provider failure asks for a retry.\n" +
  "- `login_input_unencodable`, on `credentials.<field>`: a value (`null` included) cannot be sent where the login request places it.\n" +
  "- `login_url_refused`: a submitted base URL may not be reached; one `errors[]` entry per field it comes from.\n" +
  "- `identity_claims_missing`, whatever the auth type: a claim in `required_identity_claims` is missing. `detail` names it and nothing is stored.\n" +
  "- `invalid_request`: for oauth2 with an `issuer`, the issuer's metadata contradicts `token_endpoint`; nothing is sent.\n\n" +
  "No error repeats a credential value or the service's answer.";
const CONNECT_LOGIN_502 =
  "A declarative login (`connect.login`) could not complete.\n\n" +
  "- `login_upstream_unavailable`: the service could not be reached, or answered 429 or 5xx. Its `Retry-After` is relayed (header and `retry_after`), except for oauth2.\n" +
  "- For oauth2, the same code covers any other 4xx (a 403 is often a firewall), an unusable 2xx (no `access_token`, or `token_type` other than `Bearer`, in any case) and an `issuer` whose metadata cannot be read (nothing sent).\n" +
  "- `oauth_client_rejected` (oauth2): the token endpoint refused the OAuth client.\n\n" +
  "On oauth2, `grant_may_be_redeemed: true` warns that the grant may be used up: after a timeout, a 5xx, an unusable 2xx, or any refusal that follows a successful token request, whatever its status. It is absent when the token endpoint answered 4xx or nothing was sent.";
const UNUSABLE_OAUTH_CLIENT_403 =
  "the auth's OAuth client cannot be used: one whose secret cannot be decrypted is `forbidden` (403).";
const NO_USABLE_OAUTH_CLIENT_409 =
  "- `oauth_client_not_registered`: no client is registered. `system_client_refs` lists the platform clients an administrator can adopt (empty when none).\n" +
  "- `oauth_client_default_missing`: several clients reach the space and none is its default.\n" +
  "- `oauth_client_server_changed`: the client's credentials were saved for another authorization server than the integration now declares; nothing is sent. An administrator saves them again (`PATCH .../oauth-clients/{clientId}`), or registers a new default client if the `client_id` changed.\n" +
  "- `client_reach_too_narrow`: a reconnect through a client that does not reach every space the connection is used in (`space_ids` lists them). Also returned, with empty `space_ids`, for a client without `all_team_spaces` while an organization pin or default names the connection.\n\n" +
  "Without a `client_ref`, a reconnect that the default cannot serve keeps the connection's current client when that one can.";
/** Why an oauth2 flow has nowhere to send the browser. */
const OAUTH_ENDPOINT_409 =
  "an endpoint is missing, or the authorization endpoint is not an http(s) URL";
const PKCE_UNSUPPORTED_403 =
  "The authorization server of a remote MCP integration does not list PKCE S256 in its metadata: `authorization_server_pkce_unsupported`. If it supports S256 without listing it, an integration whose OAuth client an administrator registers connects once its auth declares `code_challenge_methods_supported` with `S256`.";
const CONNECT_LOGIN_403 = `oauth2 declaring \`connect.login\`: ${UNUSABLE_OAUTH_CLIENT_403}`;
/** An oauth2 `connect.login` whose chosen OAuth client is gone by the token request, on both connect surfaces. */
const CONNECT_LOGIN_409 = {
  description:
    "- `identity_mismatch`: the submitted credentials identify another account or instance than the stored connection, which is kept.\n\n" +
    "For oauth2 with `connect.login`, nothing is sent when no OAuth client can be used:\n\n" +
    "- `connection_not_ready`: the chosen client was removed meanwhile, or uses an unsupported `token_endpoint_auth_method` (supported: `client_secret_basic`, `client_secret_post`, `none`).\n" +
    `${NO_USABLE_OAUTH_CLIENT_409}\n\n` +
    "`sandbox_backend_missing`: the auth's login tool runs in a sandbox and this instance has none; nothing is started. The platform log says how to fix it.",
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
    "Whether tools listed by the server are approved for the organization without a person deciding. It concerns the tools of a closed catalog that the organization has not blocked and that are not approved at their current definition.\n\n" +
    "The first definition of a declared tool is always approved. For an undeclared tool, or a changed definition: `review` (default) leaves the tool `pending` until someone decides; `auto` approves it, with `approved_by: null`. A definition too large to store is never approved.\n\n" +
    "A change of rule applies at once to the stored lists, then to each new one. A stricter rule withdraws no approval. When a definition changes, automatic approvals of definitions no stored list still offers are replaced; approvals given by a person are never withdrawn.",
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

const connectionUpdateDescription =
  "Renames a connection.\n\n" +
  "The owner may rename any of their connections. A holder of `integrations:configure` in the request space may also rename a space-scoped connection of that space. A credential bound to a space renames only connections scoped to it.\n\n" +
  "A label is unique among the owner's connections of this integration with the same scope (exact comparison).\n\n" +
  "Scopes are not changed here. For an agent that needs more, create a new connection with them rather than reconnecting a shared one, which widens every agent using it. Sharing is done with `PUT` and `DELETE` on `.../shares/{spaceId}`.";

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
  "Shares the connection into `spaceId`. Owner only. A connection already shared there answers 204.\n\n" +
  "**Target.** A team space the owner reaches: any one of the organization for an org-scoped connection, only its own space for a space-scoped one. Never a personal space. An end user's connection cannot be shared.\n\n" +
  "**Permission.** `integrations:connect` in the target space. Where user connections to the integration are blocked, also the permission that lifts the block: `integrations:configure` there for the space's block, `org-integrations:configure` for the organization's.\n\n" +
  "While `all_team_spaces` is true, no space is added alone: turn it off with `PUT .../access`.\n\n" +
  "Audited as `integration.connection.access_changed` and `integration.connection.space_entered`.";

const connectionShareDeleteDescription =
  "Withdraws the connection from `spaceId`. Answers 204 whether or not it was shared there. The owner may withdraw it from any space; a holder of `integrations:configure`, only from the space of the request.\n\n" +
  "Other people's enabled schedules of that space naming it in `connection_overrides` are disabled (`disabled_reason: connection_unshared`). If the owner no longer reaches the space either, the owner's schedules there are disabled too, and the connection leaves the owner's member pins there.\n\n" +
  "Audited as `integration.connection.access_changed` and `integration.connection.space_left`.";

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
      "The caller may not manage this client. It needs `integrations:configure` in the integration's home space (`org-integrations:configure` for a platform integration). If `all_team_spaces` is true before or after the change, it also needs `org-integrations:configure`.",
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
        "Lists the integrations placed in the current space, each with `active` and the connection switches of that space (`block_user_connections`, `refuse_broader_connections`, `organization`, `user_connections_blocked`).\n\n" +
        "An integration is placed in a space when the space is its home, when it is offered or added to it, or when it ships with the deployment. Placed does not mean active: one that is switched off is listed with `active: false`. One homed in another space and placed nowhere else is not listed, whatever the caller's organization role.\n\n" +
        "Rows are sorted by `id`, so `limit`/`offset` pagination walks a stable order. `fields` selects the properties returned: `?fields=id,source` leaves out the large `manifest`.",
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
          description: `Comma-separated allowlist of fields to return per item (\`id\` is always included). Allowed: ${INTEGRATION_LIST_FIELDS.join(", ")}. An unknown field is a 400.`,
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
        "Probes a remote MCP server from its URL and returns a proposed integration manifest for the editor to merge. Nothing is saved.\n\n" +
        "The proposal is read from the server itself: an MCP connection without credentials (Streamable HTTP; a server that speaks only SSE is refused), its OAuth metadata (RFC 9728 and RFC 8414) and its site icon. A 401 or 403 counts as an MCP server only when its `WWW-Authenticate` offers the Bearer scheme.\n\n" +
        "**Proposed authentication, when the server asks for a credential.**\n\n" +
        "- `oauth2` as a public client (`token_endpoint_auth_method: none`), when this instance can register one by itself: Client ID Metadata Document (see `INTEGRATION_OAUTH_CIMD` in docs/ENV.md) or dynamic client registration.\n" +
        "- Otherwise `oauth2` with `client_secret_post` and a `manual_client_required` warning: an administrator registers the client. The auth carries `resource`, the audience its connect requests.\n" +
        "- An authorization server on a private or reserved address is not read: the warning is `authorization_server_blocked`.\n" +
        "- With no OAuth metadata: `oauth2` if the server's origin can register a client by itself, else an API key sent as a Bearer token (auth `primary`, field `api_key`).\n\n" +
        "`authorization_server_pkce_unsupported` warns that the server does not advertise PKCE S256, so connect refuses it. With a pre-registered client, declaring `code_challenge_methods_supported` with `S256` on the auth lifts the refusal. `authorization_server_iss_unsupported` warns that a public client cannot verify the server's responses as its own (RFC 9207).\n\n" +
        "**Server that answers without a credential.** It may still require one to call tools. If its OAuth metadata names this exact URL, the same `oauth2` auth is proposed, with an `authentication_from_metadata` warning. Otherwise the proposal has no `auths` and carries `authentication_not_detected`.\n\n" +
        '**Connection requirement.** A proposal with auths sets `_meta["dev.appstrate/connection"].requirement` to `required`. Under `authentication_from_metadata`, change it to `optional` only if the user asks to call the server without a connection.\n\n' +
        "**URL.** `source.remote.url` is the normalized `url`, or the address a redirect within the same origin led to. Each proposed auth has that URL as its only `authorized_uris`, or its origin (`https://host/**`) when the URL holds a `*`. No auth lists `offline_access`: connect requests it when the server offers it.\n\n" +
        "**Limits.** The discovery takes at most 25 seconds; past that, the icon is left out. Private and reserved addresses are refused, and `https` is required unless the operator allowlisted the host. Requires `integrations:write`. Rate limited to 10 requests per minute.",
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
        "Connects to the remote MCP server declared by the integration's draft (its working copy, published or not) and returns what the server says about itself. Nothing is saved, and no tool is listed (for tools, use `…/tool-snapshot/refresh`).\n\n" +
        "**Returned.** `display_name` (the server's `title`, else `name`), `description` and `homepage`; `icon` and `icon_source`, from the server or its site; `instructions` and warnings. `instructions` is cut at 32 KiB (warning `instructions_truncated`) and left out when the package already has an `INTEGRATION.md`.\n\n" +
        "**Connection.** The call goes through the credential proxy, with the same connection choice, `authorized_uris` check and egress guard as a proxy call outside a run. It is journaled as one call of the connection. An integration that declares no auth is reached directly.\n\n" +
        "If the draft declares auths and the caller has no connection in reach (with `credential-proxy:call-own` alone, only their own count), the server is read without a credential. This does not apply when its URL is built from connection variables (`{$variable.…}`). Tool calls always need the connection.\n\n" +
        "Only Streamable HTTP servers are supported, and the call takes at most 20 seconds. Requires write access to the package in its home space, plus `credential-proxy:call-own` in the current space when the draft declares auths. Rate limited to 10 requests per minute.",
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
            "The server could not be read.\n\n" +
            "- `bad_gateway`: it could not be reached, or did not answer as an MCP server.\n" +
            "- `upstream_authentication_required`: an integration without auths was asked for a credential. Declare the authentication its provider documents.\n" +
            "- `upstream_connection_required`: an integration with auths was asked for a credential and the caller has no connection in reach. `errors[0]` (`not_connected`) names the auth to connect.\n" +
            "- `upstream_credential_rejected`: it refused the connection's credential. `credential: { status, cause, detail }` is added when a forced token refresh judged it; `needs_reconnection` means the connection is now flagged.\n" +
            "- `upstream_mcp_error`: it answered a JSON-RPC error (`mcp_error: { code, message }`).\n" +
            "- `upstream_response_too_large`: an answer is over 2 MiB, or over the proxy's `max_response_bytes` if that is lower.\n" +
            "- `upstream_unresolvable`, `upstream_unreachable`, `credential_unusable`: relayed from the credential proxy.\n\n" +
            "`upstream_status` is the status the server answered: 401, or 403 (`insufficient_scope` for the two `…_required` codes).\n\n" +
            "**`Proxy-Status`.** `received-status=<status>` on `upstream_credential_rejected`. `error=http_protocol_error` on `upstream_mcp_error`, the two `…_required` codes and `bad_gateway`, with `received-status=<status>` when the server answered. `error=http_response_body_size` on `upstream_response_too_large`. A relayed code carries the proxy's own error type.",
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
        "Asks the remote MCP server of the integration's latest published version for its tools, ignoring the cached list, and records the answer as a tool snapshot. Tool review (approve or block) and the editor's tool declarations read that snapshot.\n\n" +
        "**Connection.** The call goes through the credential proxy with `connection_id`, else the connection a proxy call outside a run would pick, under the same `authorized_uris` check and egress guard. It is journaled as one call of the connection.\n\n" +
        "If the integration declares auths and the caller has no connection in reach (with `credential-proxy:call-own` alone, only their own count), the list is read without a credential and journaled on no connection. This does not apply when the server URL is built from connection variables. Calling a tool always needs a connection.\n\n" +
        "**Which snapshot applies.** A snapshot is stored per connection, or for the integration alone (`connection_id` null). The one without a connection applies only to a caller none of whose connections has a snapshot. `tool_snapshot` on the integration detail summarizes the latest one that applies.\n\n" +
        "Requires `integrations:read` and `credential-proxy:call-own`. Rate limited to 10 requests per minute.",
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
        "Returns one integration as the current space sees it: its connections, its auth status, `active`, and `availability` (why it is placed here, whether the space runs it, and whether the caller may offer it).\n\n" +
        "The integration must be placed in the space: the space is its home, it is offered or added to it, or it ships with the deployment. Otherwise the answer is 404, whatever the caller's organization role. Placed does not mean active.\n\n" +
        "For the package content, whatever the space of the request, use `GET /api/packages/integrations/{scope}/{name}`. It needs `integrations:read` in a space where the integration is placed.",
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
        "Registers an OAuth client for this auth: either with your own credentials, or by adopting a client the platform provides (`system_client_ref`, from the auth's `system_clients`). An organization adopts a platform client once per auth. An auth can have several clients.\n\n" +
        "**Where it reaches.** A client always reaches its integration's home space, and only that one without `access`. A platform integration has no home: its client reaches every space by default, and an `access` reaching no space is refused (`validation_failed` on `access`).\n\n" +
        "A space in `access.space_ids` must be one the caller sees (404 otherwise). It cannot be the home space or a personal space (`validation_failed` on `space_ids[i]`, coded `home_space` or `personal_space`).\n\n" +
        "A client reaching every space becomes the organization default when there is none. Spaces make no choice here: each resolves its default when read. Auths whose client is created automatically (client metadata document or dynamic registration) refuse this call.\n\n" +
        "**Permission.** `integrations:configure` in the integration's home space, whatever space the request names. `org-integrations:configure` instead for a platform integration, and in addition for any organization-wide setting in `access`. API keys never hold them. Audited as `integration.oauth_client.created`.",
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
        "Updates a custom OAuth client, whatever space the request names. Its `client_id` cannot change. A client the platform registered itself (dynamic client registration) is refused.\n\n" +
        "**Permission** (the client's `allowed_actions` holds `edit`): `integrations:configure` in the integration's home space, or `org-integrations:configure` for a platform integration. A client with `all_team_spaces` also needs `org-integrations:configure`. No API key can do this.\n\n" +
        "Audited in the integration's home (the organization for a platform integration). A client that reaches no space you can see answers 404, except for an organization administrator.",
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
        "Deletes an OAuth client, and every connection created through it, whatever space the request names. Spaces that had chosen it go back to their default. Make another client the organization default before deleting the current one, when another client reaches every space.\n\n" +
        "**Effect on the deleted connections.** A connection named by an admin pin or an organization default blocks the delete; a member pin does not.\n\n" +
        "- Each connection leaves its owner's member pins (an empty pin is removed) and schedules (a schedule left with none for an integration is disabled).\n" +
        "- Another member's pin keeps the id, and their next run fails with `pinned_connection_unavailable`.\n" +
        "- Other people's enabled schedules naming it are disabled (`disabled_reason: connection_deleted`).\n\n" +
        `${droppedPinEffect}\n\n` +
        "**Permission** (`delete` in the client's `allowed_actions`). `org-integrations:configure` for an organization-wide client, an automatically created one or one of a platform integration; otherwise `integrations:configure` in the integration's home space. API keys never hold them. Audited in the home space, or in the organization for a platform integration.\n\n" +
        "A client reaching no space the caller sees answers 404, except to a caller with `org-integrations:configure`.",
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
        "Replaces where a client may be used: every team space (`all_team_spaces`), or team spaces chosen one by one (`space_ids`). Both fields are required. An identical body changes nothing.\n\n" +
        "**Chosen spaces.**\n\n" +
        "- `space_ids` must be empty while `all_team_spaces` is true. Turning the flag on clears every chosen space, unseen ones included.\n" +
        "- A space the caller cannot see answers 404 when added. Already chosen ones stay, and are not listed in the answer.\n" +
        "- The integration's home is always reached and a personal space is never listed: naming either is `validation_failed` (`home_space`, `personal_space`). Personal spaces are reached through their owner's team spaces.\n" +
        "- A client of a platform integration must reach at least one space.\n\n" +
        "**Permission.** `integrations:configure` in the integration's home space (`org-integrations:configure` for a platform integration). Setting or removing `all_team_spaces` also needs `org-integrations:configure`. No permission is needed in a space added. API keys never hold these.\n\n" +
        "**Narrowing access** affects each space the client stops reaching. Its connections stop working there, their shares are withdrawn, and they leave member pins. Schedules naming one are disabled (`disabled_reason: connection_out_of_client_reach`). That space's choice of this client is deleted. Widening access again restores none of this.\n\n" +
        "**Organization default.** A client set to reach every space becomes the default when there is none. Narrowing the default is refused while another client reaches every space; otherwise it stops being the default.\n\n" +
        "Automatically created clients reach every space and are refused (400). A client reaching no space the caller sees answers 404, except to a caller with `org-integrations:configure`. One homed in another member's personal space answers 404 to everyone but its owner. Audited as `integration.oauth_client.access_changed`, plus `space_entered` / `space_left` in each space concerned.",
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
            "A connection of yours that you are about to reconnect (`connection_id` of `POST .../connect/session`). Only the clients that reach this space and every space the connection is used in are listed; others would get 409 `client_reach_too_narrow`.\n\n" +
            "While an organization pin or the organization's default names it, only clients with `all_team_spaces` are listed. 404 for a connection you cannot reconnect here.",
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
        "Creates a connection from a credential the caller already holds, without the hosted connect page. Use it for API key, basic and custom auths.\n\n" +
        "It also covers an `oauth2` auth that declares `connect.login`: the grant built from the submitted values (for example a refresh token) is exchanged at the token endpoint first. A refused grant is `400 login_rejected`, a refused OAuth client `502 oauth_client_rejected`.\n\n" +
        "The token answer must have `token_type` `Bearer`. Without `scope`, the requested scope is assumed. The account identity comes from the token answer and `userinfo_endpoint`, never from an `id_token`.\n\n" +
        "Other `oauth2` auths use `initiateIntegrationOAuth`. To keep the secret away from the caller, use the hosted connect page (`initiateIntegrationConnect`). A credential the platform generates itself (the `private_key` of `@appstrate/ssh`) is refused (400): connect it through the hosted page.",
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
          description: `Invalid body or credentials.\n\n${CREDENTIALS_SCHEMA_400}\n\n${CONNECT_LOGIN_400}`,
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
          description: `\`system_client_unavailable\`, \`oauth_client_enforced\` or \`client_reach_too_narrow\` for a \`client_ref\` (see its description).\n\nWithout a \`client_ref\`, the auth has no usable OAuth client:\n\n${NO_USABLE_OAUTH_CLIENT_409}\n\n\`connection_not_ready\`: ${OAUTH_ENDPOINT_409}. The integration, or its server's metadata, has to be corrected.`,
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
        "Creates a hosted **Connect** link, the main way to connect interactively. Returns a `connect_url` for the caller to open: it leads to the provider's OAuth screen or to the platform's credential form, depending on the auth type.\n\n" +
        "A secret typed on that form never passes through the caller, the model or the chat. To connect from a server that already holds the credential, use `importIntegrationConnection` or `initiateIntegrationOAuth` instead.",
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
            `The auth cannot be connected yet: ${OAUTH_ENDPOINT_409}, or the space has no usable OAuth client for it, \`oauth_client_not_registered\` or \`oauth_client_default_missing\` (several clients, no default). ` +
            "The answer is an HTML page that asks to contact an administrator; the exact remedy is in the server log.\n\n" +
            "- Pre-registered client: the link stays usable. Open it again once an administrator has registered a client or corrected the integration.\n" +
            "- Client registered automatically (dynamic registration): the link is spent. Request a new one.\n" +
            "- `oauth_client_server_changed`: the page says so. The same link works once an administrator has saved the credentials again.",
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
        "Submits the form of the hosted connect page.\n\n" +
        "- Credential auths, and oauth2 with `connect.login`: saves the connection. For `connect.login`, the grant is first exchanged at the token endpoint.\n" +
        "- Other oauth2 auths (only when the integration declares connection variables): starts the OAuth flow with `variables` and returns the URL to navigate to; the connection is then created by the callback.\n\n" +
        "Context + actor come from the page cookie; the request carries only the credentials and/or the variables and echoes the CSRF nonce in the `x-connect-csrf` header.\n\n" +
        "**Retrying.** A refusal with `connect_session_ended: true` ends the session: a resubmission is a 404 and a new link is needed.\n\n" +
        "A `connect.login` submission is single-use, so a grant is presented once. A refusal before the token request (invalid input, unusable OAuth client, `issuer` mismatch, blocked token endpoint) lets you submit again; afterwards you cannot.\n\n" +
        "For the OAuth flow, a variable to fix (`400 validation_failed`) can be resubmitted. Another refusal keeps its status with a generic detail, and keeps the session only if nothing reached the authorization server. Any other failure is a 502 that ends the session.",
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
          description: `Invalid body, CSRF token, credentials or variables.\n\n${CREDENTIALS_SCHEMA_400}\n\nFor the OAuth flow, any other 400 refusal is \`connection_not_ready\`, with a generic detail.\n\n${CONNECT_LOGIN_400}\n\nThe page session survives, unless a \`connect.login\` token request was sent.`,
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
        "409": {
          ...CONNECT_LOGIN_409,
          description: `For the OAuth flow, \`connection_not_ready\`, with a generic detail: no OAuth client can be used (\`oauth_client_server_changed\` keeps its code), ${OAUTH_ENDPOINT_409}.\n\n${CONNECT_LOGIN_409.description}`,
        },
        "502": {
          description: `OAuth flow: it could not be started (\`connect_start_failed\`). The page session ends: request a new connection link.\n\n${CONNECT_LOGIN_502}\n\nThe page session survives, unless a \`connect.login\` token request may have been sent.`,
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
        "Lists the connections the caller can use from this space, oldest first: the set a run chooses from. A connection belongs to one space (space-scoped) or to the organization (org-scoped).\n\n" +
        "- The caller's own that reach the space: this space's and every org-scoped one. If the space or organization blocks member connections (`block_user_connections`), only those shared into the space, whatever the caller's permissions.\n" +
        "- Every connection another member shares into the space.\n\n" +
        "Other members' rows carry `owner_name`, with `identity_claims` set to `null`. Only the owner's rows carry `shared_space_ids`, `origin_space_id` and `shareable_spaces`. A credential confined to spaces (a space API key, a space-bound token, the space-pinned MCP endpoint) sees an org-scoped connection only if one of its spaces runs that integration.",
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
        "Lists the agents of the space that use this integration, to choose which one to pin.",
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
        "Imposes a set of connections on an agent: every run binds all of it, whoever runs it. No launch override (`connection_overrides`), member pin or org default narrows or replaces it. Only shared connections can be pinned.\n\n" +
        "`allow_additional_connections` says what may be added:\n\n" +
        "- `false` (default): nothing. A launch override naming another connection is `override_outranked`.\n" +
        `- \`true\`: the launch override, else the member's pin, is added, from connections the actor can reach. At most ${MAX_CONNECTIONS_PER_INTEGRATION} in all (\`connection_set_too_large\`).\n\n` +
        "Enlarging an open pin does not check stored member pins: a member whose total then exceeds the limit gets `connection_set_too_large` at run time.\n\n" +
        `${memberPinPurgeRule}\n\n` +
        "Pin connections whose `scopes_granted` cover what the agent needs. If none does, create and share a new one rather than upgrading one that other agents use.",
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
      description:
        "Removes the agent's admin pin for this integration.\n\n" +
        `${memberPinPurgeRef}\n\n` +
        `${namingLayerRemovalEffect}\n\n` +
        "A schedule that relied on a deleted member pin is disabled with it.\n\n" +
        `${floorRemovalEffect}\n\n` +
        `${inheritedPinReturn}`,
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
        "Returns the default connections in force for this integration in the space, used by every agent. With `enforce: true` they are imposed; with `false` a member pin overrides them. The whole set is used: if one connection is unreachable the run fails with `pinned_connection_unavailable`.\n\n" +
        "In a team space this is the space's own default, else the organization's (`level` says which); a personal space has only its own. 204 when none is in force. The organization's own read (`getOrgIntegrationDefault`) answers 200 with `connection_ids: null` instead.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        packageIdParam,
      ],
      responses: {
        "200": {
          description:
            "The default in force: the fields PUT returns, without `schedules_disabled_count`.",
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
        "Sets the default connections of an integration in the space, for every agent that uses it. The body is the whole set, `enforce` included, and replaces the previous one, whatever its auth type.\n\n" +
        "With `enforce: true` the set is imposed and only an admin pin overrides it. With `false` (default) a member pin also overrides it. In a team space, this default replaces the organization's.\n\n" +
        "Every agent gets the default's scopes. For an agent that needs more, bind its own connection rather than upgrading a default one.\n\n" +
        `${memberPinPurgeRef}\n\n` +
        "Turning an enforced default in force (the space's, else the organization's) into `enforce: false` removes the set it imposed.\n\n" +
        `${floorRemovalEffect}\n\n` +
        "The response counts the disabled schedules (`schedules_disabled_count`); the audit record lists them (`disabledScheduleIds`).",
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
      description:
        "Removes the space's default connections for this integration, enforced or not.\n\n" +
        `${memberPinPurgeRef}\n\n` +
        `${namingLayerRemovalEffect}\n\n` +
        "A schedule that relied on a deleted member pin is disabled with it.\n\n" +
        `${floorRemovalEffect}\n\n` +
        `${inheritedDefaultReturn}`,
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
