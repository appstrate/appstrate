// SPDX-License-Identifier: Apache-2.0

import {
  MAX_APPROVED_FINGERPRINTS_PER_TOOL,
  OBSERVED_TOOLS_MAX_COUNT,
} from "@appstrate/core/sidecar-types";
import { STD_RESPONSE_HEADERS } from "../headers.ts";
import { problemContent } from "../responses.ts";
import {
  agentPackageIdParam,
  orgDefaultConnectionIdSetJsonSchema,
  orgDefaultSetRefusals,
  schedulesDisabledCountSchema,
  setDefaultRequestBody,
  authKeyParam,
  connectionIdSetJsonSchema,
  connectionSetRefusals,
  floorRemovalEffect,
  memberPinPurgeRule,
  namingLayerRemovalEffect,
  setPinRequestBody,
  blockTools409,
  blockToolsRequestBody,
  defaultClientEnforcementBodySchema,
  integrationClientsListSchema,
  listSchemaOf,
  scopeSetCreateBodySchema,
  scopeSetIdParam,
  scopeSetUpdateBodySchema,
  setOrgDefaultClientBodySchema,
  toolFingerprintParam,
  toolNameJsonSchema,
  toolNameParam,
  toolAdmissionSchema,
  toolPolicyViewSchema,
} from "./integrations.ts";

/**
 * The organization's view of the integration OAuth clients (org context, no
 * `X-Space-Id`): every client of the organization and its default. A client is
 * registered, edited, given its access and deleted on `/api/integrations/...`.
 */

const PERMISSION_NOTE =
  "Requires `org-integrations:configure`, which is never granted to an API key.";

const ORG_WIDE_NOTE =
  "Writes a level that governs every space: a user credential unconfined to spaces is required (403 for a token pinned to a space, any call through the space-pinned MCP endpoint and a chat bearer bound to spaces).";

const packageParams = [
  { $ref: "#/components/parameters/XOrgId" },
  { $ref: "#/components/parameters/PackageScope" },
  { $ref: "#/components/parameters/PackageName" },
] as const;

/** Who decides the organization's tools of an integration. */
const TOOL_DECIDERS =
  "Requires `org-integrations:configure`, or `integrations:write` in the integration's home space (its author, who already makes a tool available by declaring it; a delegated credential's ceiling must include one of the two)";
const TOOL_POLICY_READ_NOTE = `${TOOL_DECIDERS}.`;
const TOOL_POLICY_WRITE_NOTE = `${TOOL_DECIDERS}, and a dashboard session (any other credential: \`403 dashboard_session_required\`). ${ORG_WIDE_NOTE} Rate limited to 30 requests per minute.`;
const orgToolPolicyWrite403 = {
  description:
    "`dashboard_session_required` — the credential is not a dashboard session; otherwise the caller holds neither `org-integrations:configure` nor `integrations:write` in the integration's home space, or the credential is confined to spaces.",
  headers: STD_RESPONSE_HEADERS,
  content: problemContent,
} as const;

/** The body of the organization's tool approval. */
const approveToolsRequestBody = {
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
            items: {
              type: "object",
              required: ["name", "fingerprint"],
              properties: {
                name: toolNameJsonSchema,
                fingerprint: {
                  type: "string",
                  pattern: "^[0-9a-f]{64}$",
                  description:
                    "A SHA-256 tool definition fingerprint, as the tool policy lists it.",
                },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
  },
} as const;

/** The refusals of the organization's tool approval. */
const approveTools409 = {
  description: `\`tool_snapshot_stale\` — the server no longer lists the named tools (\`tools\`) at that fingerprint: refresh the snapshot and review again; \`tool_definition_unavailable\` — the listed definition of the named tools (\`tools\`) was too large to keep, so it cannot be reviewed nor approved; \`tool_approvals_limit\` — the named tools (\`tools\`) would exceed ${MAX_APPROVED_FINGERPRINTS_PER_TOOL} approved definitions ; \`tool_hidden\` — the named tools (\`tools\`) are ones the platform hides (\`hidden_tools\`, the connect tool), and cannot be approved.`,
  headers: STD_RESPONSE_HEADERS,
  content: problemContent,
} as const;

const REVOKE_DECLARED_NOTE =
  "A tool the integration declares is refused (`409 tool_declared_by_integration`): its next listing would pin it again, so it is blocked instead.";
const revokeDeclared409 = {
  description:
    "`tool_declared_by_integration` — the integration declares the tool (`tools`): block it instead.",
  headers: STD_RESPONSE_HEADERS,
  content: problemContent,
} as const;

const scopeSetConflict = {
  description: "`scope_set_name_taken`, or `scope_sets_limit` on a create",
  headers: STD_RESPONSE_HEADERS,
  content: {
    "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
  },
} as const;

const problem = (description: string) => ({
  description,
  headers: STD_RESPONSE_HEADERS,
  content: problemContent,
});

const ORG_PIN_SCOPE =
  "The organization's pin is in force in every team space holding no admin pin of its own for the agent and integration, and never in a personal space; a space returns to it by deleting its own (`DELETE /api/integrations/{packageId}/pins/{agentPackageId}`) or by `POST …/pins/{agentPackageId}/reset`.";

const jsonBody = (schema: object) => ({
  required: true,
  content: { "application/json": { schema } },
});

/** A connection an organization pin or default may name. */
const orgPinnableConnectionsSchema = {
  type: "array",
  items: {
    type: "object",
    required: ["id", "label", "owner_name"],
    properties: {
      id: { type: "string", format: "uuid" },
      label: { type: "string" },
      owner_name: { type: ["string", "null"] },
    },
  },
} as const;

/**
 * The organization's level of a setting (`connection_ids` and `flag`), the team spaces the caller
 * sees overriding it with their own `value`, and the connections it may name.
 */
const orgLevelViewOf = (
  connectionIdSet: object,
  flag: "allow_additional_connections" | "enforce",
) => {
  const value = {
    type: "object",
    required: ["connection_ids", flag],
    properties: { connection_ids: connectionIdSet, [flag]: { type: "boolean" } },
  };
  return {
    type: "object",
    required: ["connection_ids", flag, "overrides", "connections"],
    properties: {
      connection_ids: { anyOf: [connectionIdSet, { type: "null" }] },
      [flag]: { type: "boolean" },
      overrides: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "name", "value", "can_reset"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            value,
            can_reset: { type: "boolean" },
          },
        },
      },
      connections: orgPinnableConnectionsSchema,
    },
  } as const;
};

const orgPinViewSchema = orgLevelViewOf(connectionIdSetJsonSchema, "allow_additional_connections");
const orgDefaultViewSchema = orgLevelViewOf(orgDefaultConnectionIdSetJsonSchema, "enforce");

const ORG_DEFAULT_SCOPE =
  "The organization's default is in force in every team space holding no default of its own for the integration, and never in a personal space; a space returns to it by deleting its own (`DELETE /api/integrations/{packageId}/default`) or by `POST …/default/reset`.";

/** The team spaces blocking a tool on their own, by tool, as « Tous les espaces » shows them. */
const spaceToolBlocksSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tools"],
  properties: {
    tools: {
      type: "array",
      description:
        "Each tool a team space the caller sees (with `integrations:read`) blocks on its own, whether or not the organization blocks it too, by tool name; `spaces` by name, each with who blocked it and when, and `can_reset` when the caller configures integrations there.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["tool_name", "spaces"],
        properties: {
          tool_name: { type: "string" },
          spaces: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "name", "value", "can_reset"],
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                value: {
                  type: "object",
                  additionalProperties: false,
                  required: ["blocked_by", "blocked_at"],
                  properties: {
                    blocked_by: { type: ["string", "null"] },
                    blocked_at: { type: "string", format: "date-time" },
                  },
                },
                can_reset: { type: "boolean" },
              },
            },
          },
        },
      },
    },
  },
} as const;

/** The body of a reset of team spaces to the organization's level. */
const resetRequestBody = jsonBody({
  type: "object",
  required: ["space_ids"],
  properties: {
    space_ids: {
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: 1,
      uniqueItems: true,
    },
  },
  additionalProperties: false,
});

/** What a write, delete or reset of the organization's level answers: its read, and `count`. */
const levelAnswerOf = <S extends { required: readonly string[]; properties: object }>(
  view: S,
  count: string,
) =>
  ({
    ...view,
    required: [...view.required, "schedules_disabled_count"],
    properties: {
      ...view.properties,
      schedules_disabled_count: { ...schedulesDisabledCountSchema, description: count },
    },
  }) as const;

const REMOVAL_COUNT =
  "How many schedules the removal disabled (`disabled_reason: connection_set_unnamed`); 0 when there was nothing to remove.";
const RESET_COUNT =
  "How many schedules the reset disabled, every named space summed, as the space's delete door counts them there; 0 when no named space held one of its own.";

/** What the two resets share, refused as `resetOrgPackageSpaceSettings` is. */
const resetRule = (removal: string) =>
  `In each space of \`space_ids\`, one transaction for all, behind the governance of every named space: ${removal} A named space holding none of its own is left as is, and audits nothing. ` +
  "Refused whole, nothing written, as `resetOrgPackageSpaceSettings` is: a space that is not a team space where the caller sees the integration is a 404, one where the caller lacks `integrations:configure` a 403 (the `can_reset` of `overrides`). A credential confined to a space never holds `integrations:configure` (403).";

export const orgIntegrationsPaths = {
  "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients": {
    get: {
      operationId: "listOrgIntegrationClients",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "List every OAuth client of an integration auth in the organization",
      description:
        "Returns every client of the organization, oldest first, with its access " +
        "and the caller's `allowed_actions` on it, judged as on the space list (its integration's governance). `default` names the organization default; a space's " +
        "own default is never stored for it: it is resolved when read (the space's choice, else the " +
        "organization default reaching it, else the one client reaching it; see the space list's " +
        "`default` and `automatic`), and `automatic` is always `null` here. " +
        "`overrides` names the spaces the caller can see that hold a choice of their own, each " +
        "with the client it chose. Secrets are never returned. Only oauth2 auths " +
        "whose client is not auto-provisioned (client metadata document or DCR) are listed here — the org's machine " +
        "client of an auto-provisioned auth is not chosen by an admin; " +
        `any other auth is a 400. ${PERMISSION_NOTE}`,
      parameters: [...packageParams, authKeyParam],
      responses: {
        "200": {
          description: "The organization's OAuth clients",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationClientsListSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/auths/{authKey}/default-client": {
    put: {
      operationId: "setOrgDefaultIntegrationClient",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Set the organization default OAuth client of an integration auth",
      description:
        "Flags a manual client reaching every space (`access.all_team_spaces` true) " +
        "the organization default, which every space that has not chosen its own default inherits. The " +
        "default cannot be cleared, and an enforcement of it follows the new default. Any other " +
        "`client_ref` is a 400. " +
        "Returns the refreshed client list. " +
        `${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams, authKeyParam],
      requestBody: jsonBody(setOrgDefaultClientBodySchema),
      responses: {
        "200": {
          description: "Default set; the organization's OAuth clients (re-badged)",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationClientsListSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`system_client_unavailable`: the client adopts a platform client this deployment no longer provides",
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
  "/api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/enforcement": {
    put: {
      operationId: "setOrgDefaultIntegrationClientEnforcement",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Enforce or release the organization default OAuth client of an integration auth",
      description:
        "Enforced, every connect of this auth in any space of the organization goes through the " +
        "organization default, whatever the space chose: a space chooses no default, a `client_ref` " +
        "naming another client is refused on the connect doors, and no client short of every team " +
        "space is registered, each with 409 `oauth_client_enforced`. A connect started before the " +
        "enforcement through another client stores nothing when it completes. The enforcement " +
        "follows the default when another client becomes it, and leaves with it when the default " +
        "is deleted or narrowed. The choices the spaces hold are kept and apply again once " +
        "released (`overrides` on the client list names them). Connections other clients minted " +
        "are left as they are and keep refreshing: each client's `connection_count` counts its " +
        "own. Returns the refreshed client list. " +
        `${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams, authKeyParam],
      requestBody: jsonBody(defaultClientEnforcementBodySchema),
      responses: {
        "200": {
          description: "Enforcement set; the organization's OAuth clients",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationClientsListSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`oauth_client_default_missing`: the organization has no default client to enforce.",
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
  "/api/org-integrations/{scope}/{name}/auths/{authKey}/default-client/reset": {
    post: {
      operationId: "resetOrgIntegrationDefaultClientSpaces",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Return spaces to the organization default OAuth client of an integration auth",
      description:
        "In each space of `space_ids`, one transaction for all: the space's own choice of a default " +
        "client for this auth is dropped, as `PUT /api/integrations/{packageId}/auths/{authKey}/default-client` " +
        "with `client_ref: null` drops it there, and audited as that door audits it. The space then " +
        "resolves its default when read. A named space holding no choice is left as is, and audits " +
        "nothing. Allowed while the organization enforces its default. Refused whole, nothing " +
        "written, as `resetOrgPackageSpaceSettings` is: a space the caller does not see is a 404, " +
        "one where the caller lacks `integrations:configure` a 403 (the `can_reset` of `overrides`). " +
        `Returns the refreshed client list. ${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams, authKeyParam],
      requestBody: resetRequestBody,
      responses: {
        "200": {
          description: "The organization's OAuth clients, with the overrides left",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: integrationClientsListSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/auths/{authKey}/scope-sets": {
    get: {
      operationId: "listOrgIntegrationScopeSets",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "List the scope sets of an integration auth",
      description: `The organization's named scope lists for this auth, by name. \`unknown_scopes\` lists the scopes the auth's current catalog no longer lists. ${PERMISSION_NOTE}`,
      parameters: [...packageParams, authKeyParam],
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
    post: {
      operationId: "createOrgIntegrationScopeSet",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Create a scope set for an integration auth",
      description:
        "Refused with 400 unless the auth is `oauth2` with a `scope_catalog` and every scope is a " +
        "catalog value; 409 `scope_set_name_taken` for a duplicate name, 409 `scope_sets_limit` " +
        `past 50 sets per auth. ${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams, authKeyParam],
      requestBody: jsonBody(scopeSetCreateBodySchema),
      responses: {
        "201": {
          description: "Created",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/IntegrationScopeSet" } },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": scopeSetConflict,
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/scope-sets/{scopeSetId}": {
    patch: {
      operationId: "updateOrgIntegrationScopeSet",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Update a scope set",
      description: `Merges the fields sent; absent is unchanged, \`description: null\` clears it. Only a change of \`scopes\` is checked against the catalog; it also notifies again the recipients of the set's connection requests it leaves uncovered. ${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams, scopeSetIdParam],
      requestBody: jsonBody(scopeSetUpdateBodySchema),
      responses: {
        "200": {
          description: "Updated",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/IntegrationScopeSet" } },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": scopeSetConflict,
      },
    },
    delete: {
      operationId: "deleteOrgIntegrationScopeSet",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Delete a scope set",
      description: `Refused with a 409 \`scope_set_in_use\` while an open connection request (a recipient has neither declined nor been fulfilled) uses the set: the body lists them in \`requests\` (\`id\`, \`spaceId\`). Closed requests are deleted with the set. ${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams, scopeSetIdParam],
      responses: {
        "204": { description: "Scope set deleted", headers: STD_RESPONSE_HEADERS },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description: "`scope_set_in_use`: open connection requests use the set",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy": {
    get: {
      operationId: "getOrgIntegrationToolPolicy",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Read what the organization decided about the integration's tools",
      description:
        "What the organization can review about a remote integration's tools: `listed`, every distinct (name, fingerprint) any snapshot of the organization recorded (`definition` is null for a tool past the snapshot's size cap), the organization's `approvals` (the only ones: a space never approves) and its own `blocks` (`level: organization`), which hold in every space, and its `tool_admission` rule. " +
        TOOL_POLICY_READ_NOTE,
      parameters: [...packageParams],
      responses: {
        "200": {
          description: "The organization's tool policy.",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: toolPolicyViewSchema } },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy/admission": {
    put: {
      operationId: "setOrgIntegrationToolAdmission",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Set the organization's rule for the tools nobody decided on yet",
      description:
        "Replaces the integration's `tool_admission` rule (see the schema). When the rule changed, it is applied at once to the listings the organization already holds, as a new listing would be: what it now admits among the tools waiting is approved automatically (`approved_by: null`, audited as `integration.tool.approved`), the rest stays pending. Audited as `integration.tool_admission.updated`, when the rule changed. " +
        TOOL_POLICY_WRITE_NOTE,
      parameters: [...packageParams],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["tool_admission"],
              properties: { tool_admission: toolAdmissionSchema },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The rule in force.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["tool_admission"],
                properties: { tool_admission: toolAdmissionSchema },
                additionalProperties: false,
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": orgToolPolicyWrite403,
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy/approvals": {
    post: {
      operationId: "approveOrgIntegrationTools",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Approve (pin) the current definition of tools for the whole organization",
      description:
        "Approves each `{ name, fingerprint }` as a snapshot of the organization last listed it, for any listed tool the platform does not hide, declared or not, on a closed or an open catalog: the approval holds in every space, where the tool then runs only at a definition the organization approved, and an undeclared tool of a closed catalog runs at all; a space may still block it. Another fingerprint already approved for the same tool stays approved; at most " +
        MAX_APPROVED_FINGERPRINTS_PER_TOOL +
        " definitions of one tool are approved (`409 tool_approvals_limit`). Audited as `integration.tool.approved` (`level: organization`), one event per tool newly approved. " +
        TOOL_POLICY_WRITE_NOTE,
      parameters: [...packageParams],
      requestBody: approveToolsRequestBody,
      responses: {
        "204": { description: "Approved", headers: STD_RESPONSE_HEADERS },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": orgToolPolicyWrite403,
        "404": { $ref: "#/components/responses/NotFound" },
        "409": approveTools409,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy/approvals/{toolName}": {
    delete: {
      operationId: "revokeOrgIntegrationToolApproval",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Withdraw every organization approval of a tool",
      description:
        "Removes all fingerprints of the tool the organization approved, a person's and automatic ones alike. Answers 204 whether or not there was one. " +
        REVOKE_DECLARED_NOTE +
        " Audited as `integration.tool.approval_revoked` (`level: organization`), one event per approval removed. " +
        TOOL_POLICY_WRITE_NOTE,
      parameters: [...packageParams, toolNameParam],
      responses: {
        "204": {
          description: "No organization approval of the tool remains",
          headers: STD_RESPONSE_HEADERS,
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": orgToolPolicyWrite403,
        "404": { $ref: "#/components/responses/NotFound" },
        "409": revokeDeclared409,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy/approvals/{toolName}/{fingerprint}": {
    delete: {
      operationId: "revokeOrgIntegrationToolDefinitionApproval",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Withdraw the organization's approval of one definition of a tool",
      description:
        "Removes the one fingerprint of the tool the organization approved; its other approved definitions stay. Answers 204 whether or not there was one. " +
        REVOKE_DECLARED_NOTE +
        " Audited as `integration.tool.approval_revoked` (`level: organization`) with the fingerprint, when a definition was removed. " +
        TOOL_POLICY_WRITE_NOTE,
      parameters: [...packageParams, toolNameParam, toolFingerprintParam],
      responses: {
        "204": { description: "Definition no longer approved", headers: STD_RESPONSE_HEADERS },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": orgToolPolicyWrite403,
        "404": { $ref: "#/components/responses/NotFound" },
        "409": revokeDeclared409,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy/blocks": {
    post: {
      operationId: "blockOrgIntegrationTools",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Block tools of the integration in every space of the organization",
      description:
        "Blocks the named tools, declared or not, in every space: no space can lift an organization block. Already blocked names are ignored. Each space has at most " +
        OBSERVED_TOOLS_MAX_COUNT +
        " tools per integration blocked, its own and the organization's together (`409 tool_blocks_limit`, judged against the space blocking the most). Audited as `integration.tool.blocked` (`level: organization`), one event per tool newly blocked. " +
        TOOL_POLICY_WRITE_NOTE,
      parameters: [...packageParams],
      requestBody: blockToolsRequestBody,
      responses: {
        "204": { description: "Blocked", headers: STD_RESPONSE_HEADERS },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": orgToolPolicyWrite403,
        "404": { $ref: "#/components/responses/NotFound" },
        "409": blockTools409,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy/blocks/{toolName}": {
    delete: {
      operationId: "unblockOrgIntegrationTool",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Lift the organization's block on a tool",
      description:
        "Lifts the organization's block; a space's own block of the tool stays. Answers 204 whether or not the organization blocked it (the audit event `integration.tool.unblocked`, `level: organization`, is recorded only when a block was lifted). " +
        TOOL_POLICY_WRITE_NOTE,
      parameters: [...packageParams, toolNameParam],
      responses: {
        "204": {
          description: "The organization does not block the tool",
          headers: STD_RESPONSE_HEADERS,
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": orgToolPolicyWrite403,
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy/space-blocks": {
    get: {
      operationId: "listOrgIntegrationToolSpaceBlocks",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "List the tools team spaces block on their own",
      description:
        "Each tool of the integration that a team space blocks on its own (a space block, `POST /api/integrations/{packageId}/tool-policy/blocks`), with those spaces, beside the organization's status of each tool. " +
        "Readable with `integrations:read` in a team space where the integration is readable, as the organization's settings of a package are from team spaces; 404 for an integration the caller does not read, as for an unknown one.",
      parameters: [...packageParams],
      responses: {
        "200": {
          description: "The tools team spaces block on their own.",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: spaceToolBlocksSchema } },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/tool-policy/space-blocks/{toolName}/reset": {
    post: {
      operationId: "resetOrgIntegrationToolSpaceBlocks",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Lift team spaces' own block on a tool",
      description:
        "In each space of `space_ids`, the space's own block of the tool is lifted, as `DELETE /api/integrations/{packageId}/tool-policy/blocks/{toolName}` lifts it there, in one statement, and audited as that door audits it (`integration.tool.unblocked`, `level: space`), with that space's id; the organization's block, if any, stays. A named space blocking nothing of its own is left as is, and audits nothing. " +
        "Refused whole, nothing written, as `resetOrgPackageSpaceSettings` is: a space that is not a team space where the caller sees the integration is a 404, one where the caller lacks `integrations:configure` a 403 (its `can_reset` in `GET …/tool-policy/space-blocks`). Requires a dashboard session (`403 dashboard_session_required`); rate limited to 30 requests per minute.",
      parameters: [...packageParams, toolNameParam],
      requestBody: resetRequestBody,
      responses: {
        "200": {
          description:
            "The tools team spaces block on their own, as `GET …/tool-policy/space-blocks` lists them after the reset.",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: spaceToolBlocksSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}": {
    get: {
      operationId: "getOrgIntegrationPin",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Read the organization's admin pin of an agent for an integration",
      description:
        `${ORG_PIN_SCOPE} \`connection_ids\` is \`null\` when the organization pins none. Unlike a space's read of its own setting (\`GET /api/integrations/{packageId}/default\` answers 204 when none is in force), an unset organization setting still answers 200: \`overrides\` and \`connections\` stand whether or not it is set. \`overrides\` lists the team spaces the caller sees (with \`integrations:read\`) holding an admin pin of their own for the agent, whether or not the organization pins it, by name, with \`can_reset\` when the caller configures integrations there. \`connections\` lists the connections it may name, by the rule \`upsertOrgIntegrationPin\` states. ` +
        "Readable with `integrations:read` in a team space where the integration is readable, as the organization's settings of a package are from team spaces; 404 for an agent the caller does not read, as for an unknown one.",
      parameters: [...packageParams, agentPackageIdParam],
      responses: {
        "200": {
          description:
            "The organization's pin, the spaces overriding it, and the connections it may name",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: orgPinViewSchema,
            },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    put: {
      operationId: "upsertOrgIntegrationPin",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Pin a set of connections to an agent for every team space",
      description:
        `${ORG_PIN_SCOPE} Each connection must be of the organization, of this integration, shared with every team space (\`all_team_spaces\`) and, when minted through a registered OAuth client, minted by one reaching every team space (its team axis). ` +
        "While the organization's pin or default names a connection, it cannot be deleted nor stop being shared with every team space (409 `connection_pinned`), with one exception: its owner leaving the organization or demoted below organization admin, which nothing refuses. The connection then stops serving the team spaces its owner no longer reaches (all of them on a departure) and those created later, and runs there fail with `pinned_connection_unavailable` until an administrator edits the organization's setting. " +
        `In each space where it is in force, the write has the effect of the space's own pin write there: ${memberPinPurgeRule} ` +
        "Audited as `integration.organization_pin.upserted` (resource `integration_organization_pin`), with no space id. " +
        `${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams, agentPackageIdParam],
      requestBody: setPinRequestBody,
      responses: {
        "200": {
          description: "Pinned: the organization's pin as `getOrgIntegrationPin` reads it",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: orgPinViewSchema } },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: `Refused: ${connectionSetRefusals}, or \`allow_additional_connections: true\` with \`connection_ids: []\`.`,
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "The integration is not of the organization or not read by the caller in a team space, the agent is unknown or not read by the caller, or a connection id is not one `getOrgIntegrationPin` lists — one answer for all.",
        },
        "409": problem(
          "`connection_additions_conflict`: `allow_additional_connections: true` while a team space where the pin comes in force, and where the agent is active, enforces a default connection set for this integration.",
        ),
      },
    },
    delete: {
      operationId: "deleteOrgIntegrationPin",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Remove the organization's admin pin of an agent",
      description:
        `In each team space where it was in force, the removal has the effect of removing the space's own admin pin there: the member pins it masked are deleted by the rule stated on \`upsertSpaceIntegrationPin\`, and ${namingLayerRemovalEffect} ${floorRemovalEffect} ` +
        "Audited as `integration.organization_pin.deleted`, with no space id, when there was one. " +
        `${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams, agentPackageIdParam],
      responses: {
        "200": {
          description:
            "Pin removed, or there was none: the organization's pin as `getOrgIntegrationPin` reads it",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": { schema: levelAnswerOf(orgPinViewSchema, REMOVAL_COUNT) },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "The integration is not of the organization or not read by the caller in a team space, or the agent is unknown or not read by the caller.",
        },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}/reset": {
    post: {
      operationId: "resetOrgIntegrationPinSpaces",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Return team spaces to the organization's admin pin of an agent",
      description:
        resetRule(
          "the space's own admin pin of the agent for this integration is deleted, as `DELETE /api/integrations/{packageId}/pins/{agentPackageId}` deletes it there (the member pins and schedules it governs follow that door's rule, the organization's pin in force after it), and audited as that door audits it (`integration.pin.deleted`), with that space's id.",
        ) + " 404 for an agent the caller does not read, as for an unknown one.",
      parameters: [...packageParams, agentPackageIdParam],
      requestBody: resetRequestBody,
      responses: {
        "200": {
          description: "The organization's pin, with the overrides left",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: levelAnswerOf(orgPinViewSchema, RESET_COUNT) } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": problem(
          "`connection_additions_conflict`: a space would return to the organization's open pin while it enforces a default for this integration and runs the agent. Nothing is written.",
        ),
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/default": {
    get: {
      operationId: "getOrgIntegrationDefault",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Read the organization's default connection set of an integration",
      description:
        `${ORG_DEFAULT_SCOPE} \`connection_ids\` is \`null\` when the organization sets none. Unlike a space's read of its own setting (\`GET /api/integrations/{packageId}/default\` answers 204 when none is in force), an unset organization setting still answers 200: \`overrides\` and \`connections\` stand whether or not it is set. \`overrides\` lists the team spaces the caller sees (with \`integrations:read\`) holding a default of their own, whether or not the organization sets one, by name, with \`can_reset\` when the caller configures integrations there. \`connections\` lists the connections it may name, by the rule \`upsertOrgIntegrationPin\` states. ` +
        "Readable with `integrations:read` in a team space where the integration is readable.",
      parameters: [...packageParams],
      responses: {
        "200": {
          description:
            "The organization's default, the spaces overriding it, and the connections it may name",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: orgDefaultViewSchema } },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    put: {
      operationId: "upsertOrgIntegrationDefault",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Set the default connection set of an integration for every team space",
      description:
        `${ORG_DEFAULT_SCOPE} Each connection must be one an organization pin may name, and is held as one (\`upsertOrgIntegrationPin\`). ` +
        "In each space where it is in force, the write has the effect of the space's own default write there (`upsertSpaceIntegrationDefault`): the member pins it masks are deleted, and writing an enforced default back soft disables the schedules strictly narrowing its floor. " +
        "Audited as `integration.organization_default.upserted` (resource `integration_organization_default`), with no space id. " +
        `${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams],
      requestBody: setDefaultRequestBody,
      responses: {
        "200": {
          description:
            "Default set: the organization's default as `getOrgIntegrationDefault` reads it",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: levelAnswerOf(
                orgDefaultViewSchema,
                "How many schedules the write disabled (`disabled_reason: connection_set_unnamed`): only writing an enforced default back with `enforce: false` disables any; 0 otherwise.",
              ),
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: `Refused: ${orgDefaultSetRefusals}.`,
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "The integration is not of the organization or not read by the caller in a team space, or a connection id is not one `getOrgIntegrationDefault` lists — one answer for all.",
        },
        "409": problem(
          "`connection_additions_conflict`: `enforce: true` while, in a team space where it comes in force, an admin pin in force of an agent active there lets members add connections.",
        ),
      },
    },
    delete: {
      operationId: "deleteOrgIntegrationDefault",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Remove the organization's default connection set of an integration",
      description:
        `In each team space where it was in force, the removal has the effect of removing the space's own default there (\`deleteSpaceIntegrationDefault\`): ${namingLayerRemovalEffect} ${floorRemovalEffect} ` +
        "Audited as `integration.organization_default.deleted`, with no space id, when there was one. " +
        `${PERMISSION_NOTE} ${ORG_WIDE_NOTE}`,
      parameters: [...packageParams],
      responses: {
        "200": {
          description:
            "Default removed, or there was none: the organization's default as `getOrgIntegrationDefault` reads it",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": { schema: levelAnswerOf(orgDefaultViewSchema, REMOVAL_COUNT) },
          },
        },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "The integration is not of the organization or not read by the caller in a team space.",
        },
      },
    },
  },
  "/api/org-integrations/{scope}/{name}/default/reset": {
    post: {
      operationId: "resetOrgIntegrationDefaultSpaces",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Return team spaces to the organization's default connection set",
      description: resetRule(
        "the space's own default for this integration is deleted, as `DELETE /api/integrations/{packageId}/default` deletes it there (the organization's default in force after it), and audited as that door audits it (`integration.org_default.deleted`), with that space's id.",
      ),
      parameters: [...packageParams],
      requestBody: resetRequestBody,
      responses: {
        "200": {
          description: "The organization's default, with the overrides left",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": { schema: levelAnswerOf(orgDefaultViewSchema, RESET_COUNT) },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": problem(
          "`connection_additions_conflict`: a space would return to the organization's enforced default while an admin pin in force there, of an agent active there, lets members add connections. Nothing is written.",
        ),
      },
    },
  },
} as const;
