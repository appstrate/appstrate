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
  "This setting applies to every space, so writing it needs a user credential that is not limited to spaces. A token pinned to a space, a call through the space-pinned MCP endpoint and a chat token bound to spaces get 403.";

const packageParams = [
  { $ref: "#/components/parameters/XOrgId" },
  { $ref: "#/components/parameters/PackageScope" },
  { $ref: "#/components/parameters/PackageName" },
] as const;

/** Who decides the organization's tools of an integration. */
const TOOL_DECIDERS =
  "Requires `org-integrations:configure`, or `integrations:write` in the space that owns the integration. A delegated credential must be granted one of the two";
const TOOL_POLICY_READ_NOTE = `${TOOL_DECIDERS}.`;
const TOOL_POLICY_WRITE_NOTE = `${TOOL_DECIDERS}.\n\nOnly from a dashboard session (otherwise \`403 dashboard_session_required\`). Rate limited to 30 requests per minute.\n\n${ORG_WIDE_NOTE}`;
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
  description: `\`tool_snapshot_stale\` — the server no longer lists the named tools (\`tools\`) at that fingerprint: refresh the snapshot and review again; \`tool_definition_unavailable\` — the listed definition of the named tools (\`tools\`) was too large to keep, so it cannot be reviewed nor approved; \`tool_approvals_limit\` — the named tools (\`tools\`) would exceed ${MAX_APPROVED_FINGERPRINTS_PER_TOOL} approved definitions; \`tool_hidden\` — the named tools (\`tools\`) are ones the platform hides (\`hidden_tools\`, the connect tool), and cannot be approved.`,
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
  "It applies in every team space that has no admin pin of its own for the agent and integration, never in a personal space. A space goes back to it by deleting its own pin (`DELETE /api/integrations/{packageId}/pins/{agentPackageId}`) or with `POST …/pins/{agentPackageId}/reset`.";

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
  "It applies in every team space that has no default of its own for the integration, never in a personal space. A space goes back to it by deleting its own default (`DELETE /api/integrations/{packageId}/default`) or with `POST …/default/reset`.";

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
  "How many schedules the reset disabled, all named spaces together; 0 when none of them had a setting of its own.";

/** What the two resets share. */
const resetRule = (what: string, effects: string) =>
  `Deletes the own ${what} of each space in \`space_ids\`, which then follows the organization's again. ${effects}\n\n` +
  "A space with nothing of its own is left unchanged. All or nothing: a space that is not a team space where the caller sees the integration is a 404, and one where the caller lacks `integrations:configure` is a 403 (see `can_reset` in `overrides`). A credential limited to a space never holds that permission.";

export const orgIntegrationsPaths = {
  "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients": {
    get: {
      operationId: "listOrgIntegrationClients",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "List every OAuth client of an integration auth in the organization",
      description:
        "Lists every OAuth client the organization registered for this auth, oldest first, with its access and the caller's `allowed_actions`. Secrets are never returned.\n\n" +
        "- `default` names the organization's default client.\n" +
        "- `overrides` names the spaces the caller can see that chose a client of their own, with that client.\n" +
        "- `automatic` is always `null` here: a space without a choice of its own gets its default when read.\n\n" +
        "Only for oauth2 auths whose clients an administrator registers. An auth whose client the platform registers itself (client metadata document or dynamic client registration), or any other auth, is a 400.\n\n" +
        `${PERMISSION_NOTE}`,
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
        "Sets the organization's default OAuth client for this auth, used by every space that has not chosen its own.\n\n" +
        "The client must be a manual one (registered by an administrator) shared with every team space (`access.all_team_spaces`); any other `client_ref` is a 400. The default cannot be cleared. If it is enforced, the enforcement moves to the new default.\n\n" +
        `Returns the refreshed client list. ${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
        "Enforces or releases the organization's default OAuth client. While enforced, every connection of this auth, in any space, is made through it.\n\n" +
        "**Refused with `409 oauth_client_enforced` while enforced:**\n\n" +
        "- a space choosing its own default;\n" +
        "- a connect naming another `client_ref`;\n" +
        "- registering a client that is not shared with every team space.\n\n" +
        "A connection started through another client before the enforcement is not saved. Existing connections of other clients stay and keep refreshing (`connection_count` counts them).\n\n" +
        "The enforcement moves to a new default, and ends if the default is deleted or no longer shared with every team space. The spaces' own choices are kept and apply again after release.\n\n" +
        `Returns the refreshed client list. ${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
        "Drops the OAuth client choice of each space in `space_ids`, which then uses the default again. Allowed while the organization enforces its default. A space with no choice of its own is left unchanged.\n\n" +
        "All or nothing: a space the caller does not see is a 404, and one where the caller lacks `integrations:configure` is a 403 (see `can_reset` in `overrides`).\n\n" +
        `Returns the refreshed client list. ${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
      description: `Lists the organization's scope sets for this auth (named lists of OAuth scopes), by name. \`unknown_scopes\` holds the scopes that the auth's current catalog no longer offers. ${PERMISSION_NOTE}`,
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
        "Creates a named list of OAuth scopes for this auth.\n\n" +
        "**Refusals.**\n\n" +
        "- 400: the auth is not `oauth2` with a `scope_catalog`, or a scope is not in the catalog.\n" +
        "- `409 scope_set_name_taken`: the name is taken.\n" +
        "- `409 scope_sets_limit`: the auth already has 50 sets.\n\n" +
        `${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
      description:
        "Updates the fields sent; an absent field is unchanged and `description: null` clears it. Only a change of `scopes` is checked against the catalog. It also notifies again the recipients of open connection requests that no longer get every scope of the set.\n\n" +
        `${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
      description:
        "Deletes a scope set, with its closed connection requests. Refused with `409 scope_set_in_use` while an open request uses it (a recipient has neither declined nor connected): the body lists them in `requests` (`id`, `spaceId`).\n\n" +
        `${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
        "Returns what the organization can review about a remote integration's tools.\n\n" +
        "- `listed`: every distinct tool definition (name and fingerprint) that the server listed for the organization. `definition` is null when it was too large to keep.\n" +
        "- `approvals`: the tools the organization approved. Only the organization approves.\n" +
        "- `blocks`: the tools the organization blocks in every space.\n" +
        "- `tool_admission`: its rule for tools nobody decided on.\n\n" +
        `${TOOL_POLICY_READ_NOTE}`,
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
        "Sets the integration's `tool_admission` rule (see the schema).\n\n" +
        "A changed rule applies at once to the tools already listed: those it now admits are approved automatically (`approved_by: null`), the others stay pending. Audited as `integration.tool_admission.updated`, and `integration.tool.approved` for each approval.\n\n" +
        `${TOOL_POLICY_WRITE_NOTE}`,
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
        "Approves tool definitions for the whole organization. Each `{ name, fingerprint }` must be what the server last listed. A tool can be approved whether or not the integration declares it, unless the platform hides it.\n\n" +
        "An approved tool then runs only at an approved definition, in every space; a space may still block it. The approval also lets an undeclared tool run when the integration otherwise allows only declared ones (a closed catalog).\n\n" +
        `Definitions approved earlier stay approved, up to ${MAX_APPROVED_FINGERPRINTS_PER_TOOL} per tool (\`409 tool_approvals_limit\`). Audited as \`integration.tool.approved\` (\`level: organization\`), once per tool.\n\n` +
        `${TOOL_POLICY_WRITE_NOTE}`,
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
        "Withdraws every approval of a tool, manual and automatic. Answers 204 whether or not there was one.\n\n" +
        `${REVOKE_DECLARED_NOTE}\n\n` +
        "Audited as `integration.tool.approval_revoked` (`level: organization`), once per approval removed.\n\n" +
        `${TOOL_POLICY_WRITE_NOTE}`,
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
        "Withdraws the approval of one definition of a tool; its other approved definitions stay. Answers 204 whether or not there was one.\n\n" +
        `${REVOKE_DECLARED_NOTE}\n\n` +
        "Audited as `integration.tool.approval_revoked` (`level: organization`), when a definition was removed.\n\n" +
        `${TOOL_POLICY_WRITE_NOTE}`,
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
        "Blocks tools in every space, whether or not the integration declares them. No space can lift this block. A name already blocked is ignored.\n\n" +
        `A space has at most ${OBSERVED_TOOLS_MAX_COUNT} blocked tools per integration, its own and the organization's together (\`409 tool_blocks_limit\`). Audited as \`integration.tool.blocked\` (\`level: organization\`), once per tool.\n\n` +
        `${TOOL_POLICY_WRITE_NOTE}`,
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
        "Lifts the organization's block on a tool. A space's own block stays. Answers 204 whether or not the organization blocked it. Audited as `integration.tool.unblocked` (`level: organization`) when a block was lifted.\n\n" +
        `${TOOL_POLICY_WRITE_NOTE}`,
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
        "Lists the tools that team spaces block on their own (`POST /api/integrations/{packageId}/tool-policy/blocks`), with those spaces.\n\n" +
        "Needs `integrations:read` in a team space where the integration is readable; 404 for an integration the caller cannot read.",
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
        "Lifts the space's own block of the tool in each space of `space_ids`. The organization's block, if any, stays. A space that blocks nothing of its own is left unchanged.\n\n" +
        "All or nothing: a space that is not a team space where the caller sees the integration is a 404, and one where the caller lacks `integrations:configure` is a 403 (see `can_reset` in `GET …/tool-policy/space-blocks`).\n\n" +
        "Audited per space as `integration.tool.unblocked` (`level: space`).\n\n" +
        "Only from a dashboard session (`403 dashboard_session_required`). Rate limited to 30 requests per minute.",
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
        "Returns the organization's pin: the connections it imposes on one agent for one integration.\n\n" +
        `${ORG_PIN_SCOPE}\n\n` +
        "Answers 200 even with no pin (`connection_ids: null`), because these two lists are always given:\n\n" +
        "- `overrides`: the team spaces the caller sees (with `integrations:read`) that hold an admin pin of their own. `can_reset` is true where the caller may configure integrations.\n" +
        "- `connections`: the connections the pin may name (see `upsertOrgIntegrationPin`).\n\n" +
        "Needs `integrations:read` in a team space where the integration is readable; 404 for an agent the caller cannot read.",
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
        "Imposes a set of connections on one agent for one integration, in every team space.\n\n" +
        `${ORG_PIN_SCOPE}\n\n` +
        "**Which connections.** Connections of this organization and integration, shared with every team space (`all_team_spaces`). If one was made through a registered OAuth client, that client must reach every team space too.\n\n" +
        "**While the pin or the organization's default names a connection,** it cannot be deleted or stop being shared with every team space (409 `connection_pinned`). One exception is never refused: its owner leaving the organization or losing the administrator role. It then stops serving spaces the owner no longer reaches and new spaces, where runs fail with `pinned_connection_unavailable`.\n\n" +
        `${memberPinPurgeRule}\n\n` +
        "This happens in each space where the organization pin applies, as when the space writes the pin itself.\n\n" +
        `Audited as \`integration.organization_pin.upserted\`. ${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
        "Removes the organization's pin for one agent and integration. In each team space where it applied, this has the effect of removing that space's own pin.\n\n" +
        "Member pins it overrode are deleted by the rule stated on `upsertSpaceIntegrationPin`.\n\n" +
        `${namingLayerRemovalEffect}\n\n` +
        `${floorRemovalEffect}\n\n` +
        `Audited as \`integration.organization_pin.deleted\` when there was a pin. ${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
          "admin pin for this agent and integration",
          "Member pins and schedules are affected as by `DELETE /api/integrations/{packageId}/pins/{agentPackageId}` there. Audited per space as `integration.pin.deleted`.",
        ) + "\n\n404 also for an agent the caller cannot read.",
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
        "Returns the organization's default connections for this integration.\n\n" +
        `${ORG_DEFAULT_SCOPE}\n\n` +
        "Answers 200 even with no default (`connection_ids: null`), because these two lists are always given:\n\n" +
        "- `overrides`: the team spaces the caller sees (with `integrations:read`) that hold a default of their own. `can_reset` is true where the caller may configure integrations.\n" +
        "- `connections`: the connections the default may name (see `upsertOrgIntegrationPin`).\n\n" +
        "Needs `integrations:read` in a team space where the integration is readable.",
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
        "Sets the organization's default connections for this integration, replacing the previous set.\n\n" +
        `${ORG_DEFAULT_SCOPE}\n\n` +
        "Each connection must be one an organization pin may name, and is protected in the same way (see `upsertOrgIntegrationPin`).\n\n" +
        "In each space where the default applies, the effects are those of the space writing its own default (`upsertSpaceIntegrationDefault`): member pins it overrides are deleted, and turning an enforced default into a non-enforced one can disable schedules.\n\n" +
        `Audited as \`integration.organization_default.upserted\`. ${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
        "Removes the organization's default for this integration. In each team space where it applied, this has the effect of removing that space's own default (`deleteSpaceIntegrationDefault`).\n\n" +
        `${namingLayerRemovalEffect}\n\n` +
        `${floorRemovalEffect}\n\n` +
        `Audited as \`integration.organization_default.deleted\` when there was a default. ${PERMISSION_NOTE}\n\n` +
        `${ORG_WIDE_NOTE}`,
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
        "default connections for this integration",
        "The effects are those of `DELETE /api/integrations/{packageId}/default` there. Audited per space as `integration.org_default.deleted`.",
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
