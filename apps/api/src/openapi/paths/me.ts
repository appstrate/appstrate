// SPDX-License-Identifier: Apache-2.0

import { packageSourceValues } from "@appstrate/db/schema";
import {
  INTEGRATION_SOURCE_KINDS,
  MAX_CONNECTIONS_PER_INTEGRATION,
} from "@appstrate/core/integration";
import { ASSIGNABLE_ORG_ROLES } from "@appstrate/shared-types";
import { STD_RESPONSE_HEADERS } from "../headers.ts";
import { connectionPinnedContent, problemContent } from "../responses.ts";
import { APPEARANCE_PROPERTIES, INACTIVE_REQUIRED_INTEGRATIONS } from "../schemas.ts";
import { NEEDS_RECONNECTION_RECORD_PROPERTIES } from "../needs-reconnection-record.ts";
import { DEFAULT_PACKAGE_HINT_LIMIT } from "../../services/space-packages.ts";
import {
  agentPackageIdParam,
  connectionActionsSchema,
  connectionAccessOperation,
  connectionAudienceOperation,
  connectionIdSetJsonSchema,
  connectionScopeSchema,
  connectionAccessPropSchema,
  connectionLastUsedAtDescription,
  connectionReconnectedAtSchema,
  connectionSetRefusals,
  connectionShareDeleteConflicts,
  connectionShareEndpoints,
  connectionSharePutConflicts,
  connectionShareSpaceIdParam,
  connectionUpdateConflicts,
  connectionUpdateDescription,
  connectionUpdateRefusals400,
  connectionUpdateRequestBody,
  droppedPinEffect,
  integrationConnectionSchema,
  unidentifiedAccountDescription,
  integrationPackageIdParam,
  lockedBySchema,
  lockedByLevelSchema,
  namedSpaceSchema,
  namingLayerRemovalEffect,
  namingLayerRemovalSchema,
  shareableSpacesSchema,
} from "./integrations.ts";

/**
 * A capped list of `/api/me/context`, one envelope for every such list. Whole or withheld, never a
 * prefix: past the cap `data` is empty, `truncated` is true, and `total` still counts every
 * entry. `total` is always present and equals `data.length` when `truncated` is false.
 */
function cappedList(items: Record<string, unknown>, description: string) {
  return {
    type: "object",
    description,
    required: ["data", "truncated", "total"],
    properties: {
      data: {
        type: "array",
        description: "The entries, whole; empty when `truncated` is true.",
        items,
      },
      truncated: {
        type: "boolean",
        description: `True when more than ${DEFAULT_PACKAGE_HINT_LIMIT} entries exist and \`data\` was withheld.`,
      },
      total: {
        type: "integer",
        description: "How many entries there are, listed or withheld.",
      },
    },
  };
}

/** One connection on the account surface, as the list (`GET /api/me/connections`) returns it. */
const meConnectionEntrySchema = {
  type: "object",
  required: [
    "connection_id",
    "kind",
    "label",
    "scopes_granted",
    "requested_scopes",
    "connected_at",
    "reconnected_at",
    "lastUsedAt",
    "needs_reconnection",
    "needs_reconnection_cause",
    "needs_reconnection_at",
    "expiresAt",
    "identity",
    "auth_key",
    "scope",
    "access",
    "shared_spaces",
    "allowed_actions",
    "shareable_spaces",
    "reconnect_space_id",
    "reconnect_blocked_by",
    "replacement_space_id",
    "reused_by_agents",
    "locked_by",
    "locked_by_level",
    "org",
    "space",
    "origin_space",
  ],
  properties: {
    connection_id: { type: "string" },
    kind: { type: "string", enum: ["integration"] },
    label: { type: "string" },
    scopes_granted: { type: "array", items: { type: "string" } },
    requested_scopes: {
      type: "array",
      items: { type: "string" },
      description:
        "The scopes a server asked for (HTTP 403 `insufficient_scope`) that the connection does not hold; empty when none. Granted by reconnecting with them (`initiateIntegrationConnect` with `connection_id` and `scopes`).",
    },
    connected_at: {
      type: "string",
      format: "date-time",
      description:
        "When the connection was created: the same instant as `createdAt` of the connection on the space surfaces (`GET /api/integrations/{packageId}/connections`), named by this surface's own convention. A reconnect keeps it (`reconnected_at`).",
    },
    reconnected_at: connectionReconnectedAtSchema,
    lastUsedAt: {
      type: ["string", "null"],
      format: "date-time",
      description: `${connectionLastUsedAtDescription} Always present here: the caller owns every listed connection.`,
    },
    needs_reconnection: { type: "boolean" },
    ...NEEDS_RECONNECTION_RECORD_PROPERTIES,
    expiresAt: {
      oneOf: [{ type: "string", format: "date-time" }, { type: "null" }],
    },
    identity: {
      type: "string",
      description:
        "First identity claim (`account_email`, `email`, `sub`), else the account id, else the label.",
    },
    reused_by_agents: {
      type: "integer",
      description:
        "Distinct agents declaring this integration that are run in the spaces the connection serves: every space where its owner runs agents and may use it, plus the spaces it is shared into. A credential bound to a space counts no space but that one.",
    },
    auth_key: { type: "string" },
    scope: connectionScopeSchema,
    access: connectionAccessPropSchema,
    shared_spaces: {
      type: "array",
      items: namedSpaceSchema,
      description: "The spaces whose members may use it.",
    },
    allowed_actions: connectionActionsSchema,
    shareable_spaces: shareableSpacesSchema,
    reconnect_space_id: {
      type: ["string", "null"],
      description:
        "The space of `org` to start its renewal in (`X-Space-Id` of `POST /api/integrations/{packageId}/auths/{authKey}/connect/session` with `connection_id`): one where the caller holds `integrations:connect`, the integration is placed, and the connection serves. Its own or origin space is preferred. The current connect manifest must declare the auth method. An OAuth method needs a client usable at the connection's scope or support for automatic client provisioning. `null` exactly when `allowed_actions` lacks `reconnect`.",
    },
    reconnect_blocked_by: {
      type: ["string", "null"],
      enum: ["unidentified_account", "no_space", null],
      description: `Why \`allowed_actions\` lacks \`reconnect\`; \`null\` exactly when it holds it. ${unidentifiedAccountDescription} \`no_space\`: the caller can start the renewal in no space of \`org\` (\`reconnect_space_id\` states what a space needs).`,
    },
    replacement_space_id: {
      type: ["string", "null"],
      description:
        "Set only when `needs_reconnection` is true and `reconnect_space_id` is null: the space of `org` to connect a replacement in (`X-Space-Id` of `POST /api/integrations/{packageId}/auths/{authKey}/connect/session` without `connection_id`), its own or origin space preferred. The caller may create a personal connection there, the integration is placed there and still declares the auth, and its OAuth client there, if it needs one, is available. `null` when no space does. Shares, pins and schedules stay on the original connection.",
    },
    locked_by: lockedBySchema,
    locked_by_level: lockedByLevelSchema,
    org: {
      type: "object",
      required: ["id", "name"],
      properties: {
        id: { type: "string" },
        name: { type: "string" },
      },
    },
    space: {
      oneOf: [namedSpaceSchema, { type: "null" }],
      description:
        "The one space a space-scoped connection lives in; `null` for an org-scoped one.",
    },
    origin_space: {
      oneOf: [namedSpaceSchema, { type: "null" }],
      description:
        "The space an org-scoped connection was connected from; `null` for a space-scoped one, or once that space is deleted.",
    },
  },
};

/**
 * User-scoped identity routes (`/api/me/*`).
 *
 * `/api/me/orgs` is the prerequisite to picking an org and setting
 * `X-Org-Id` — every auth method that represents a single user (cookie
 * session, API key, OAuth2 instance/dashboard/end-user JWTs) is accepted,
 * and the route does NOT require `X-Org-Id` itself.
 *
 * The other routes in this namespace run inside org (or space) context.
 */

const invitationIdParam = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string", format: "uuid" },
} as const;

const problem = (description: string) => ({
  description,
  content: {
    "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
  },
});

export const mePaths = {
  "/api/me/orgs": {
    get: {
      operationId: "listMyOrgs",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "List orgs the authenticated caller belongs to",
      description:
        "Returns every org the caller can access. The user's own credential (cookie session, CLI " +
        "or instance token) sees every org they are a member of. A credential bound to one org " +
        "sees only that org: a delegated credential (an API key, a third-party OAuth client), an " +
        "MCP token (the org its audience names), the chat's bearer, a request on the space-pinned " +
        "MCP endpoint and an OIDC end-user JWT (the org owning its space). " +
        "**Does NOT require `X-Org-Id`** — this endpoint is the prerequisite to setting it.",
      parameters: [{ $ref: "#/components/parameters/XViewAs" }],
      responses: {
        "200": {
          description: "Orgs accessible to the caller",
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
                      required: ["id", "name", "slug", "icon", "color", "role", "createdAt"],
                      properties: {
                        id: { type: "string" },
                        name: { type: "string" },
                        slug: { type: "string" },
                        ...APPEARANCE_PROPERTIES,
                        role: {
                          type: "string",
                          enum: ["owner", "admin", "member", "guest", "end_user"],
                          description:
                            "Org role for member callers; `end_user` for OIDC end-user JWTs.",
                        },
                        permissions: {
                          type: "array",
                          items: { type: "string" },
                          description:
                            "The caller's ORG-LEVEL effective permissions in this org, ceiling-applied. Absent for OIDC end-user JWTs, which hold no org role.",
                        },
                        createdAt: { type: "string", format: "date-time" },
                      },
                    },
                  },
                  hasMore: { type: "boolean" },
                },
              },
              example: {
                object: "list",
                hasMore: false,
                data: [
                  {
                    id: "org_abc123",
                    name: "Acme Corp",
                    slug: "acme",
                    icon: null,
                    color: null,
                    role: "owner",
                    permissions: ["org:read", "org:update", "members:invite"],
                    createdAt: "2026-01-10T08:00:00Z",
                  },
                ],
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/me/invitations": {
    get: {
      operationId: "listMyInvitations",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Invitations"],
      summary: "List the pending invitations addressed to the caller",
      description:
        "The pending, unexpired organization invitations addressed to the caller's email, newest " +
        "first. Only a **verified** email lists any: without the invitation link, verification is " +
        "the proof that the caller reads the invited mailbox. Each item carries the `id` that " +
        "`POST /api/me/invitations/{id}/accept` and `…/decline` take, never its token. It answers a " +
        "dashboard session only (any other credential: `403 dashboard_session_required`). " +
        "**Does NOT require " +
        "`X-Org-Id`**: the list belongs to the account and crosses organizations.",
      responses: {
        "200": {
          description: "Pending invitations",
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
                      required: ["id", "expiresAt", "org", "role", "inviter_name"],
                      properties: {
                        id: { type: "string", format: "uuid" },
                        expiresAt: { type: "string", format: "date-time" },
                        org: {
                          type: "object",
                          description: "The inviting organization, as a client draws it.",
                          required: ["id", "name", "icon", "color"],
                          properties: {
                            id: { type: "string" },
                            name: { type: "string" },
                            ...APPEARANCE_PROPERTIES,
                          },
                        },
                        role: { type: "string", enum: [...ASSIGNABLE_ORG_ROLES] },
                        inviter_name: {
                          type: ["string", "null"],
                          description: "Null once the inviter's account no longer exists.",
                        },
                      },
                    },
                  },
                  hasMore: { type: "boolean" },
                },
              },
              example: {
                object: "list",
                hasMore: false,
                data: [
                  {
                    id: "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
                    expiresAt: "2026-12-18T10:00:00Z",
                    org: { id: "org_abc123", name: "Acme Corp", icon: null, color: null },
                    role: "member",
                    inviter_name: "Alice Martin",
                  },
                ],
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/me/invitations/{id}/accept": {
    post: {
      operationId: "acceptMyInvitation",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Invitations"],
      summary: "Accept a pending invitation addressed to the caller",
      description:
        "The join of `POST /invite/{token}/accept` for an invitation `GET /api/me/invitations` " +
        "lists, under the listing's rule: a dashboard session whose account holds the invited " +
        "address, verified. **Does NOT require `X-Org-Id`**.",
      parameters: [invitationIdParam],
      responses: {
        "200": {
          description: "The joined organization, as `POST /invite/{token}/accept` answers it.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { $ref: "#/components/schemas/Organization" },
                  {
                    type: "object",
                    required: ["created"],
                    properties: { created: { type: "boolean" } },
                  },
                ],
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": problem(
          "Not the dashboard's session (`dashboard_session_required`) or an unverified address (`email_not_verified`)",
        ),
        "404": problem("Unknown invitation, or one addressed to another account"),
        "410": problem("Invitation already accepted, cancelled, declined, or expired"),
      },
    },
  },
  "/api/me/invitations/{id}/decline": {
    post: {
      operationId: "declineMyInvitation",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Invitations"],
      summary: "Decline a pending invitation addressed to the caller",
      description:
        "Turns down one of the invitations `GET /api/me/invitations` lists, by its `id`. The " +
        "invitation becomes `declined`, a terminal state: its link no longer joins " +
        "(`410 invitation_declined`) and its inviter sees it declined in the organization's " +
        "invitations, from where the address can be invited again. Same rule as the listing: a " +
        "dashboard session only (any other credential: `403 dashboard_session_required`), whose " +
        "account holds the invited address, verified. **Does NOT require `X-Org-Id`**.",
      parameters: [invitationIdParam],
      responses: {
        "204": {
          description: "Declined",
          headers: STD_RESPONSE_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description:
            "Not the dashboard's session (`dashboard_session_required`) or an unverified address " +
            "(`email_not_verified`)",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Email not verified",
                status: 403,
                detail: "Verify this account's email address to answer the invitations sent to it",
                code: "email_not_verified",
                request_id: "req_stu901",
              },
            },
          },
        },
        "404": {
          description: "Unknown invitation, or one addressed to another account",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Not Found",
                status: 404,
                detail: "Invitation not found",
                code: "invitation_not_found",
                request_id: "req_mno345",
              },
            },
          },
        },
        "410": {
          description: "Invitation already accepted, cancelled, declined, or expired",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Gone",
                status: 410,
                detail: "Invitation already accepted",
                code: "invitation_accepted",
                request_id: "req_pqr678",
              },
            },
          },
        },
      },
    },
  },
  "/api/me/connections": {
    get: {
      operationId: "listMyConnections",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "List the caller's connections across every org/space",
      description:
        "Unified user-scope view of the caller's integration connections under a " +
        "single shape, grouped by source package. For the user's own credential " +
        "(cookie session, CLI or instance token) it crosses orgs/spaces by " +
        "design — does NOT require `X-Org-Id`. For a delegated or end-user credential " +
        "the list is scoped to its bound organization, and to its space when it pins one — where a " +
        "connection's shares, origin space and reuse count show that space only. A credential " +
        "confined to spaces (a space API key, a space-bound token, the space-pinned MCP endpoint) " +
        "lists an organization connection only for an integration one of those spaces runs.",
      responses: {
        "200": {
          description: "Connection groups",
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
                      required: [
                        "kind",
                        "source_id",
                        "display_name",
                        "logo",
                        "total_connections",
                        "connections",
                      ],
                      properties: {
                        kind: { type: "string", enum: ["integration"] },
                        source_id: { type: "string" },
                        display_name: { type: "string" },
                        logo: { type: "string" },
                        total_connections: { type: "integer" },
                        connections: {
                          type: "array",
                          items: meConnectionEntrySchema,
                        },
                      },
                    },
                  },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description: "The credential's scopes leave out `integrations:read` (`forbidden`).",
          content: problemContent,
        },
      },
    },
  },
  "/api/me/connections/{connectionId}/access": {
    put: {
      ...connectionAccessOperation,
      operationId: "setMyConnectionAccess",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "Replace the access of an owned connection",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XViewAs" },
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      responses: {
        ...connectionAccessOperation.responses,
        "400": {
          $ref: "#/components/responses/ViewAsRefused",
          description: "Invalid access request, or a refused persona switch.",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
      },
    },
  },
  "/api/me/connections/{connectionId}/audience": {
    get: {
      ...connectionAudienceOperation,
      operationId: "getMeConnectionAudience",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "Read who an owned connection reaches",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XViewAs" },
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      responses: {
        ...connectionAudienceOperation.responses,
        "400": {
          $ref: "#/components/responses/ViewAsRefused",
          description: "A refused persona switch.",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
      },
    },
  },
  "/api/me/connections/{connectionId}/shares/{spaceId}": {
    put: {
      operationId: "shareMyConnection",
      "x-appstrate-space": { kind: "target", parameter: "spaceId" },
      tags: ["Profile"],
      summary: "Share one of the caller's connections into a space",
      description:
        "The owner's door to the share `PUT /api/integrations/{packageId}/connections/{connectionId}/shares/{spaceId}` " +
        "makes, wherever the connection lives. With a delegated or end-user credential, only connections " +
        "inside its bound organization (and space, when it pins one) are reachable. " +
        connectionShareEndpoints.put.description,
      parameters: [
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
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
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scope ceiling lacks `integrations:connect`; `integrations:connect` missing in the target space; or user connections to the integration are blocked there at a level the caller does not lift: the target space's block without `integrations:configure` there, the organization's without `org-integrations:configure` on a user credential unconfined to spaces (`connection_blocked_by_admin`, whose `detail` names the level).",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No connection with this id that the caller owns inside its credential's binding.",
        },
        "409": connectionSharePutConflicts,
      },
    },
    delete: {
      operationId: "unshareMyConnection",
      "x-appstrate-space": { kind: "target", parameter: "spaceId" },
      tags: ["Profile"],
      summary: "Withdraw one of the caller's connections from a space",
      description:
        "The owner's door to the withdrawal `DELETE /api/integrations/{packageId}/connections/{connectionId}/shares/{spaceId}` " +
        "makes, wherever the connection lives. With a delegated or end-user credential, only connections " +
        "inside its bound organization (and space, when it pins one) are reachable. " +
        connectionShareEndpoints.delete.description,
      parameters: [
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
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
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scope ceiling lacks `integrations:connect`, or a credential bound to another space than the target.",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No connection with this id that the caller owns inside its credential's binding.",
        },
        "409": connectionShareDeleteConflicts,
      },
    },
  },
  "/api/me/integration-pins": {
    get: {
      operationId: "listMyIntegrationPins",
      tags: ["Profile"],
      summary: "List the caller's member-scope integration pins for an agent",
      description:
        "Returns the caller's own integration → connection-set pins for the " +
        "given agent. Used by the agent-page picker to render the collapsed default " +
        "row. Member-only; end-user callers receive an empty list. Requires " +
        "`X-Space-Id`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        {
          name: "agent_package_id",
          in: "query",
          required: false,
          schema: { type: "string" },
          description:
            "Agent package id whose pins to list. Omitted, the list is empty — " +
            "the picker renders before it has an agent to ask about.",
        },
      ],
      responses: {
        "200": {
          description: "Member pins for the agent, or an empty list when no agent was named",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: {
                    type: "array",
                    // `listMemberPinsForAgent` projects to exactly these two
                    // fields (NOT the IntegrationPin the PUT route emits) —
                    // keep the list item minimal.
                    items: {
                      type: "object",
                      required: ["integration_package_id", "connection_ids"],
                      properties: {
                        integration_package_id: { type: "string" },
                        connection_ids: connectionIdSetJsonSchema,
                      },
                    },
                  },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/me/integration-pins/{agentPackageId}/integrations/{integrationPackageId}": {
    put: {
      operationId: "upsertMyIntegrationPin",
      tags: ["Profile"],
      summary: "Pin connections for the caller's runs of an agent",
      description:
        "Persists the caller's preference for an integration on this agent. " +
        "It wins over a soft org default and the fallback, and loses to the launch override " +
        "(the run's or the schedule's `connection_overrides`); an admin pin or an enforced org " +
        "default governs instead. " +
        "Under an admin pin that allows additions the pin supplies the member's additions to the " +
        "imposed set, which it never removes (`[]` there means no addition); the set is stored as " +
        "named, imposed ids included — the dashboard writes the additions only. It is written only " +
        "where it binds: under an admin pin closed to additions, an enforced org default, or an " +
        "open admin pin the space's enforced default closes, it would bind nothing, so the write " +
        "is refused (409) and nothing is stored. " +
        "The body carries the WHOLE set and this write replaces it — `[]` pins none: the run " +
        "starts without the integration, or is refused when the agent requires it; `DELETE` " +
        "clears the pin. " +
        "Idempotent — repeated calls rewrite the same set. Path-addressed like the admin " +
        "pins; encode each id with `encodePackageIdPath`. " +
        "This is how to pick among several connections (`must_choose_connection`): pin a candidate whose " +
        "`missing_scopes` is empty, rather than upgrading one other agents use.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        agentPackageIdParam,
        integrationPackageIdParam,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["connection_ids"],
              properties: {
                connection_ids: connectionIdSetJsonSchema,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Member pin set",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/IntegrationPin" },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: `Refused: ${connectionSetRefusals}.`,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scope ceiling lacks `integrations:connect`, or the caller is an end-user — end-users have no member pins (`forbidden`).",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "A connection id that is unknown, of another integration or space, or neither owned by the caller nor shared — one answer for all, so an id cannot be probed — or the agent is not active in this space.",
        },
        "409": {
          description: `\`connection_additions_blocked\`: an admin pin closed to additions, an enforced org default, or an open admin pin under an enforced default imposes this agent's set for the integration, and nothing can be added to it — a member pin there would bind nothing. Ask an admin to open the pin to additions, or drop the member pin. \`connection_set_too_large\`: under an admin pin open to additions, its connections plus this set exceed ${MAX_CONNECTIONS_PER_INTEGRATION} distinct connections (compared case-insensitively) — pin fewer. Nothing is stored either way.`,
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
      operationId: "deleteMyIntegrationPin",
      tags: ["Profile"],
      summary: "Clear the caller's pin on a (agent, integration)",
      description:
        "Removes the caller's member pin. Ungoverned, the resolver falls back to the soft org " +
        "default, then the caller's own connection; under an admin pin that allows additions the " +
        "run binds the imposed set with no addition. Always allowed, whatever governs. " +
        namingLayerRemovalEffect,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        agentPackageIdParam,
        integrationPackageIdParam,
      ],
      responses: {
        "200": {
          description: "Pin cleared, or there was none",
          content: { "application/json": { schema: namingLayerRemovalSchema } },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scope ceiling lacks `integrations:connect`, or the caller is an end-user — end-users have no member pins (`forbidden`).",
        },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/me/connections/{connectionId}/delete-impact": {
    get: {
      operationId: "getMyConnectionDeleteImpact",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "The caller's pins and schedules a connection delete would rewrite",
      description:
        "Lists the caller's own member pins and schedules whose connection set names this connection — " +
        "the references `DELETE /api/me/connections/{connectionId}` rewrites — so a client can " +
        "say, before confirming, what each loses. Each set keeps `connection_count - 1` connections; a " +
        "pin left with none is removed (the agent falls back to the default resolution), and a schedule " +
        "override left with none drops that integration AND disables the schedule (`disables: true`) — " +
        "an unattended run never silently falls back to another account; its owner re-picks and " +
        "re-enables it. " +
        `${droppedPinEffect} Each pin counts them (\`schedules_disabled_count\`). ` +
        "One schedule entry per (schedule, integration). Other actors' enabled schedules " +
        "naming the connection are disabled by the delete with their overrides kept " +
        "(`disabled_reason: connection_deleted`); they are counted in `other_schedules_disabled_count`, " +
        "never listed. Other members' pins, admin pins and org defaults are not listed: the delete " +
        "leaves them untouched. The lists are " +
        "empty for an id that is not a UUID, unknown, or of a connection the caller does not own. A " +
        "delegated or end-user credential sees its bound organization (and space) only: a connection " +
        "outside it answers empty lists, and only the owner's pins and schedules inside it are listed, " +
        "though the delete also rewrites those outside it. A pinned connection is still " +
        "listed, though its delete answers 409 `connection_pinned`. An end user has no pins.",
      parameters: [
        { name: "connectionId", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "References naming the connection",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["pins", "schedules", "other_schedules_disabled_count"],
                properties: {
                  other_schedules_disabled_count: {
                    type: "integer",
                    minimum: 0,
                    description:
                      "How many enabled schedules of actors other than the caller name the connection: the delete disables them (`connection_deleted`) and keeps their overrides. A count only — their names and actors are not the caller's to read. A bound credential counts those of its organization (and space) only. 0 whenever the lists are empty for an unknown, unowned or out-of-scope connection.",
                  },
                  pins: {
                    type: "array",
                    items: {
                      type: "object",
                      required: [
                        "agent_package_id",
                        "agent_display_name",
                        "integration_package_id",
                        "connection_count",
                        "schedules_disabled_count",
                      ],
                      properties: {
                        agent_package_id: { type: "string" },
                        agent_display_name: { type: "string" },
                        integration_package_id: { type: "string" },
                        connection_count: {
                          type: "integer",
                          minimum: 1,
                          description: "Size of the pinned set before the delete.",
                        },
                        schedules_disabled_count: {
                          type: "integer",
                          minimum: 0,
                          description:
                            "How many of the caller's enabled schedules the delete disables by removing this pin; 0 when the pin only shrinks.",
                        },
                      },
                    },
                  },
                  schedules: {
                    type: "array",
                    items: {
                      type: "object",
                      required: [
                        "scheduleId",
                        "schedule_name",
                        "agent_package_id",
                        "agent_display_name",
                        "integration_package_id",
                        "connection_count",
                        "disables",
                      ],
                      properties: {
                        scheduleId: { type: "string" },
                        schedule_name: { type: ["string", "null"] },
                        agent_package_id: { type: "string" },
                        agent_display_name: { type: "string" },
                        integration_package_id: { type: "string" },
                        connection_count: {
                          type: "integer",
                          minimum: 1,
                          description:
                            "Size of the schedule's override set for this integration before the delete.",
                        },
                        disables: {
                          type: "boolean",
                          description:
                            "True when the delete disables this schedule: it is enabled and one of its sets empties.",
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/me/connections/{connectionId}": {
    patch: {
      operationId: "updateMyConnection",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "Rename one of the caller's own connections",
      description:
        "The owner's door to the rename `PATCH /api/integrations/{packageId}/connections/{connectionId}` " +
        "makes, wherever the connection lives: an org-scoped connection belongs to no space, so no " +
        "`X-Space-Id` addresses it. Owner only. With a delegated or end-user credential, only connections " +
        "inside its bound organization (and space, when it pins one) are reachable. " +
        connectionUpdateDescription,
      parameters: [
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      requestBody: connectionUpdateRequestBody,
      responses: {
        "200": {
          description: "Renamed — returns the bare connection resource, as the space door does",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationConnectionSchema } },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: connectionUpdateRefusals400,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scope ceiling lacks `integrations:connect`, or a credential bound to a space renames a connection not scoped to it.",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No connection with this id that the caller owns inside its credential's binding.",
        },
        "409": connectionUpdateConflicts,
      },
    },
    delete: {
      operationId: "deleteMyConnection",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "Delete one of the caller's own connections (destructive)",
      description:
        "Removes the `integration_connections` row globally. " +
        "Intent is destructive: 'I never want to use this credential anywhere again'. " +
        "Refused with 409 `connection_pinned` while an admin pin or an org default (enforced or soft) " +
        "names the connection: those sets carry no foreign key, so the dead id would fail every consuming " +
        "run. An admin removes it from the pin(s) or default first. A member pin does not block the " +
        "delete. The caller's own " +
        "member pins and schedule overrides drop the connection in the same transaction — a pin it " +
        "empties is removed (the cascade falls back), and a schedule override it empties drops that " +
        "integration and disables the schedule (its job is removed) rather than let it fall back " +
        "unattended; `GET /api/me/connections/{connectionId}/delete-impact` lists them beforehand. " +
        `${droppedPinEffect} ` +
        "Another member's pins keep the id, and their next run fails " +
        "(`pinned_connection_unavailable`) until they pick again — a set never shrinks behind its " +
        "owner. Another actor's enabled schedules naming the connection are disabled in the same " +
        "transaction (`disabled_reason: connection_deleted`, jobs removed), their overrides kept: " +
        "while the connection stays unreachable, re-enabling one requires a new choice. " +
        "Delete-impact counts them " +
        "(`other_schedules_disabled_count`). " +
        "Surfaced only from the /connections management page — agent-surface unlinks now " +
        "drop the member pin instead (see `DELETE /api/me/integration-pins/{agentPackageId}/integrations/{integrationPackageId}`). " +
        "With a delegated or end-user credential, only connections inside its bound " +
        "organization (and space, when it pins one) can be deleted (204 with no effect otherwise); " +
        "a credential bound to a space deletes only a connection scoped to it (403 for one serving the " +
        "whole organization).",
      parameters: [
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      responses: {
        "204": { description: "Connection deleted (or never existed)" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scope ceiling lacks `integrations:disconnect`, or the credential is bound to a space and the connection serves the whole organization.",
        },
        "409": {
          description:
            "Connection is named by an admin pin or an org default (`connection_pinned`)",
          headers: STD_RESPONSE_HEADERS,
          content: connectionPinnedContent,
        },
      },
    },
  },
  "/api/me/connections/{connectionId}/handoff": {
    get: {
      operationId: "getMyConnectionHandoff",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "What is due on the target when this connection is deleted",
      description:
        "For a connection whose credentials the platform minted, the steps to run on the " +
        "target when deleting it (e.g. removing the installed key) — deleting the connection " +
        "cannot reach the target. Creation-time steps come only from `submitIntegrationConnect`. " +
        "`deferred` is omitted: every step here is deletion-time. Empty for an auth that mints " +
        "nothing, and for an unknown, malformed or not-owned id.",
      parameters: [
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
      ],
      responses: {
        "200": {
          description: "Handoff steps due at deletion (possibly empty)",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  hasMore: { type: "boolean" },
                  data: {
                    type: "array",
                    items: { $ref: "#/components/schemas/HandoffCommandStep" },
                  },
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description: "The credential's scopes leave out `integrations:disconnect` (`forbidden`).",
          content: problemContent,
        },
      },
    },
  },
  "/api/me/context": {
    get: {
      operationId: "getMyContext",
      tags: ["Profile"],
      summary: "The caller's working context for an AI agent",
      description:
        "Returns the caller's identity, their role in the pinned org, and the integrations " +
        "they could attach when building an agent in the current space (their own, or " +
        "shared into it). One payload powering the MCP `get_me` tool and " +
        "direct API/MCP callers — so an agent can prefer already-connected integrations and " +
        "respect the caller's role (operations beyond it 403 at invoke time). The space is " +
        "the one the credential (API key, token) is bound to — an `X-Space-Id` naming another " +
        "is refused — else the one `X-Space-Id` names. With neither, the answer holds `user` " +
        "and `org` alone: every other field belongs to one space.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      responses: {
        "200": {
          description: "Caller context",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["user", "org"],
                // The space-level part comes whole or not at all.
                dependentRequired: {
                  space: [
                    "connections",
                    "connectable_integrations",
                    "unauthenticated_integrations",
                    "recent_runs",
                    "agents",
                    "skills",
                  ],
                },
                properties: {
                  user: {
                    type: "object",
                    required: ["id", "name", "email"],
                    properties: {
                      id: { type: "string" },
                      name: { type: ["string", "null"] },
                      email: { type: ["string", "null"] },
                    },
                  },
                  org: {
                    type: "object",
                    required: ["id", "role", "name", "slug"],
                    properties: {
                      id: { type: "string" },
                      role: {
                        type: "string",
                        enum: ["owner", "admin", "member", "guest", "end_user"],
                      },
                      name: { type: "string", description: "Human-readable organization name." },
                      slug: { type: "string", description: "Organization slug." },
                    },
                  },
                  space: {
                    type: "object",
                    description:
                      "The space this request resolved to, absent when it named none (as is " +
                      "every list). Every list in this payload is " +
                      "scoped to it. An empty list means nothing of that kind is available to " +
                      "this caller in this space, this is not the space you meant, or the " +
                      "caller's permissions do not cover that list.",
                    required: ["id", "name", "personal"],
                    properties: {
                      id: { type: "string" },
                      name: { type: "string", description: "Human-readable space name." },
                      personal: {
                        type: "boolean",
                        description:
                          "Whether this space is one member's personal space (always " +
                          "`private`, no other members) rather than a team space.",
                      },
                    },
                  },
                  connectable_integrations: cappedList(
                    { type: "string" },
                    "Ids of the integrations active in the current space that the caller has not " +
                      "connected and for which a connect flow can start (an `oauth2` auth needs a " +
                      "usable client), sorted by id. One whose only connection needs " +
                      "reconnection is not listed: it stays in `connections`, flagged " +
                      "`needs_reconnection`. Empty unless the caller holds `integrations:read` and " +
                      "`integrations:connect`; one whose member connections are blocked is listed " +
                      "only for a caller lifting the block: `integrations:configure` the space's, " +
                      "`org-integrations:configure` on a user credential unconfined to spaces the " +
                      "organization's.",
                  ),
                  unauthenticated_integrations: cappedList(
                    {
                      type: "object",
                      required: ["integration_package_id", "name", "source_kind", "published"],
                      properties: {
                        integration_package_id: { type: "string" },
                        name: { type: "string" },
                        source_kind: {
                          type: "string",
                          enum: [...INTEGRATION_SOURCE_KINDS],
                          description:
                            "How the integration's tools are reached, its manifest's `source.kind` (see `connections[].source_kind`). `remote`: an MCP server over HTTP, its tools callable from a run and outside one. `local`: an MCP server the platform runs in a sandbox, its tools callable from a run only. `none`: no MCP server; its `api_call` tools reach the service's HTTP API.",
                        },
                        published: {
                          type: "boolean",
                          description:
                            "False: the integration has no published version, so only a run of a " +
                            "draft reaches it and none of its tools is called outside a run.",
                        },
                        version: {
                          type: "string",
                          description:
                            "The version of the manifest that governs it: the published one, the " +
                            "draft's while none is published.",
                        },
                        default_tools: {
                          description:
                            "AFPS §4.4 `default_tools`: what an agent inherits without a `tools` selection.",
                          oneOf: [
                            { type: "array", items: { type: "string" } },
                            { type: "string", enum: ["*"] },
                          ],
                        },
                        tools: {
                          type: "object",
                          description:
                            "A remote integration only: its tools as the organization's approvals and the space's " +
                            "blocks judge the last stored listing of its server. Read from what " +
                            "is stored: its server is not contacted, so one that stopped " +
                            "answering since still shows its last counts.",
                          required: ["available", "pending_approval", "listed_at"],
                          properties: {
                            available: {
                              type: "integer",
                              description: "Tools offered in this space.",
                            },
                            pending_approval: {
                              type: "integer",
                              description:
                                "Tools its server lists that are not offered until someone who " +
                                "manages the organization's integrations approves them.",
                            },
                            listed_at: {
                              type: ["string", "null"],
                              format: "date-time",
                              description:
                                "When its server was last listed; null when it never was, the " +
                                "counts then covering the declared tools alone.",
                            },
                          },
                        },
                      },
                    },
                    "The integrations active in the current space that are used without a " +
                      "connection, sorted by id, the runtime-bound ones left out: those that " +
                      "declare no authentication (AFPS §7.2), which bind none, so `connections` " +
                      "and `connectable_integrations` never name them, and those whose connection " +
                      'is optional (`_meta["dev.appstrate/connection"].requirement` `optional`) while ' +
                      "`connections` names none of theirs: their server is called without a " +
                      "credential, and outside a run a tool it reserves to an account answers " +
                      "`upstream_connection_required`; such an integration is also in " +
                      "`connectable_integrations` when a connect flow can start. An integration " +
                      "with an optional connection is listed while nothing of the caller's is " +
                      "connected; a run whose layer chose no connection (`[]`) or registered via " +
                      "`POST /api/runs/remote` does not call it without a credential. Empty unless the " +
                      "caller holds `integrations:read`.",
                  ),
                  recent_runs: {
                    type: "array",
                    description:
                      "The caller's own most recent runs (actor-scoped), newest first — lets " +
                      "an agent reference a recent or failed run without a discovery round-trip.",
                    items: {
                      type: "object",
                      required: ["packageId", "status"],
                      properties: {
                        packageId: { type: "string" },
                        status: { type: "string" },
                        runNumber: { type: ["integer", "null"] },
                        started_at: { type: ["string", "null"], format: "date-time" },
                        error: {
                          type: ["string", "null"],
                          description: "Failure message for non-success runs, when available.",
                        },
                      },
                    },
                  },
                  connections: {
                    type: "array",
                    description:
                      "Integrations the caller holds a connection usable in this space for, active here or not (`active`). " +
                      "A credential confined to spaces (a space API key, a space-bound token, the space-pinned MCP " +
                      "endpoint) holds an organization connection here only for an integration one of its spaces runs.",
                    items: {
                      type: "object",
                      required: [
                        "integration_package_id",
                        "name",
                        "source",
                        "source_kind",
                        "active",
                        "via",
                        "connections",
                      ],
                      properties: {
                        integration_package_id: { type: "string" },
                        name: { type: "string" },
                        source: {
                          type: "string",
                          enum: ["own", "shared", "both"],
                          description:
                            "Whose connections these are: the caller's own, shared into the space by a colleague, or both. Not how the integration is reached: that is `source_kind`.",
                        },
                        source_kind: {
                          type: "string",
                          enum: [...INTEGRATION_SOURCE_KINDS],
                          description:
                            "How the integration's tools are reached, its manifest's `source.kind`. `remote`: an MCP server over HTTP; its tools are callable from a run and, outside a run, through `GET /api/credential-proxy/tools` and `POST /api/credential-proxy/tools/call` (never by sending JSON-RPC to its endpoint through `/api/credential-proxy/proxy`, which refuses it). `local`: an MCP server the platform runs in a sandbox for a run; its tools are callable from a run only. `none`: no MCP server; its `api_call` tools reach the service's HTTP API, from a run or through `/api/credential-proxy/proxy`. Whatever the kind, an auth that injects its credential over HTTP reaches the hosts its `authorized_uris` cover through `/api/credential-proxy/proxy`.",
                        },
                        active: {
                          type: "boolean",
                          description:
                            "Whether the integration is active in this space. False: the caller holds a connection usable here, but a run binds nothing of the integration until it is activated here (or an offer to the organization reaches this space); `version` and `default_tools` are then absent.",
                        },
                        via: {
                          type: ["string", "null"],
                          enum: ["home", "shared", "system", "organization", null],
                          description:
                            "Why the integration is placed in this space (`PackagePlacement.via`, one definition for the library, the integration sheet and this list); `null` when it is not placed here: the caller holds a connection usable here, but the integration itself does not reach this space.",
                        },
                        connections: {
                          type: "array",
                          description:
                            "The connections the caller may bind to this integration in the space, oldest first: resolve a connection the user names by `label` or `account_id`, then pass its `id` in `connection_overrides`.",
                          items: {
                            type: "object",
                            required: [
                              "id",
                              "label",
                              "account_id",
                              "owned_by_actor",
                              "needs_reconnection",
                            ],
                            properties: {
                              id: { type: "string" },
                              label: { type: "string" },
                              account_id: { type: "string" },
                              owned_by_actor: {
                                type: "boolean",
                                description:
                                  "False: a colleague's connection shared into the space. Use it only when the user named it.",
                              },
                              needs_reconnection: {
                                type: "boolean",
                                description:
                                  "True: the credentials died; a run naming it fails until its owner reconnects it.",
                              },
                            },
                          },
                        },
                        version: {
                          type: "string",
                          description:
                            "The version of the manifest that governs it (the published one, the draft's while none is published), when the integration is active. Use it to pin a satisfiable dependencies.integrations range.",
                        },
                        needs_reconnection: {
                          type: "boolean",
                          enum: [true],
                          description:
                            "Present (`true`) when none of the caller's usable connections of this integration is healthy: its owner must reconnect it before it can be used. Omitted otherwise.",
                        },
                        default_tools: {
                          description:
                            "AFPS §4.4 — tool(s) an agent inherits when it declares this integration without an `integrations_configuration.<id>.tools` selection. Absent or `[]` means an agent that declares this integration without its own selection ends up with nothing callable, which publish/import reject and the run aborts on — such an agent must select a tool explicitly. To use any other tool, inspect the full `tool_catalog` via GET /api/integrations/{packageId}.",
                          oneOf: [
                            { type: "array", items: { type: "string" } },
                            { type: "string", enum: ["*"] },
                          ],
                        },
                      },
                    },
                  },
                  agents: cappedList(
                    {
                      type: "object",
                      required: [
                        "packageId",
                        "display_name",
                        "description",
                        "takes_input",
                        "inactive_required_integrations",
                        "published",
                        "home_writable",
                        "source",
                      ],
                      properties: {
                        packageId: {
                          type: "string",
                          description: 'Invokable identifier, e.g. "@appstrate/triage".',
                        },
                        display_name: { type: "string" },
                        description: { type: "string" },
                        takes_input: {
                          type: "boolean",
                          description:
                            "Whether the agent declares an input schema with properties.",
                        },
                        inactive_required_integrations: INACTIVE_REQUIRED_INTEGRATIONS,
                        published: {
                          type: "boolean",
                          description:
                            "True when the agent has a published version (or is a system agent) — " +
                            "run it via `runAgent` with `version` omitted. False means draft-only: " +
                            "omitting `version` answers 404 `no_published_version`.",
                        },
                        home_writable: {
                          type: "boolean",
                          description:
                            "Whether THIS caller may write the agent, i.e. whether its draft is " +
                            "theirs to run with `version=draft` (403 `draft_not_writable` " +
                            "otherwise). Read with `published`: false/false is an agent this " +
                            "caller cannot execute at all until its author publishes one.",
                        },
                        source: { type: "string", enum: [...packageSourceValues] },
                      },
                    },
                    "Agents ACTIVE in the current space, ordered by id, each with the required " +
                      "integrations that keep it from launching here. Empty unless the " +
                      "caller holds the `agents:run` permission. The full list " +
                      "is the `listAgents` operation (the MCP `search` tool finds them by keyword).",
                  ),
                  skills: cappedList(
                    {
                      type: "object",
                      required: [
                        "packageId",
                        "display_name",
                        "description",
                        "version",
                        "published",
                        "home_writable",
                        "source",
                      ],
                      properties: {
                        packageId: {
                          type: "string",
                          description:
                            'Attachable identifier, e.g. "@appstrate/web-research". Declare under dependencies.skills.',
                        },
                        display_name: { type: "string" },
                        description: { type: "string" },
                        version: {
                          type: ["string", "null"],
                          description:
                            "The skill package's own manifest version, when known. Use it to pin a satisfiable dependencies.skills range.",
                        },
                        published: {
                          type: "boolean",
                          description:
                            "True when the skill has a published version (or is a system skill). " +
                            "False means draft-only: a manifest range can select nothing, and only " +
                            "`dependency_overrides` with `draft` reaches its working copy.",
                        },
                        home_writable: {
                          type: "boolean",
                          description:
                            "Whether THIS caller may write the skill, i.e. whether its draft is " +
                            "theirs to run — `dependency_overrides` with `draft` answers 403 " +
                            "`draft_not_writable` otherwise.",
                        },
                        source: { type: "string", enum: [...packageSourceValues] },
                      },
                    },
                    "Skills the caller could attach to an agent in the current space, ordered by " +
                      "id. A catalogue read, not a runnable hint: empty unless the caller " +
                      "holds the `skills:read` permission. Skills are not run " +
                      "directly: declare them under an agent manifest's `dependencies.skills`. The " +
                      "full list is the `listSkills` operation (the MCP `search` tool finds them " +
                      "by keyword).",
                  ),
                },
              },
              example: {
                user: { id: "user_abc", name: "Ada Lovelace", email: "ada@acme.com" },
                org: { id: "org_abc123", role: "member", name: "Acme", slug: "acme" },
                space: {
                  id: "spc_5b8c0e13-4f7a-4d92-b3c6-71e0a4d9f582",
                  name: "Sales",
                  personal: false,
                },
                connections: [
                  {
                    integration_package_id: "@appstrate/gmail",
                    name: "Gmail",
                    source: "own",
                    source_kind: "none",
                    active: true,
                    via: "system",
                    connections: [
                      {
                        id: "conn_1",
                        label: "ada@acme.com",
                        account_id: "ada@acme.com",
                        owned_by_actor: true,
                        needs_reconnection: false,
                      },
                    ],
                  },
                  {
                    integration_package_id: "@appstrate/clickup",
                    name: "ClickUp",
                    source: "shared",
                    source_kind: "none",
                    active: true,
                    via: "organization",
                    connections: [
                      {
                        id: "conn_2",
                        label: "Acme workspace",
                        account_id: "acme",
                        owned_by_actor: false,
                        needs_reconnection: false,
                      },
                    ],
                  },
                ],
                connectable_integrations: {
                  data: ["@appstrate/slack"],
                  truncated: false,
                  total: 1,
                },
                unauthenticated_integrations: {
                  data: [
                    {
                      integration_package_id: "@acme/public-docs",
                      name: "Public docs",
                      source_kind: "remote",
                      published: true,
                      version: "1.0.0",
                    },
                  ],
                  truncated: false,
                  total: 1,
                },
                recent_runs: [
                  {
                    packageId: "@appstrate/triage",
                    status: "failed",
                    runNumber: 7,
                    started_at: "2026-06-25T09:12:00.000Z",
                    error: "Gmail token expired",
                  },
                ],
                agents: {
                  data: [
                    {
                      packageId: "@appstrate/triage",
                      display_name: "Inbox Triage",
                      description: "Sorts and labels incoming email.",
                      takes_input: false,
                      inactive_required_integrations: [],
                      published: true,
                      home_writable: false,
                      source: "system",
                    },
                  ],
                  truncated: false,
                  total: 1,
                },
                skills: {
                  data: [
                    {
                      packageId: "@appstrate/web-research",
                      display_name: "Web Research",
                      description: "Multi-source web search and synthesis.",
                      version: "1.2.0",
                      published: true,
                      home_writable: false,
                      source: "system",
                    },
                  ],
                  truncated: false,
                  total: 1,
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
} as const;
