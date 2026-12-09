// SPDX-License-Identifier: Apache-2.0

import {
  MAX_APPROVED_FINGERPRINTS_PER_TOOL,
  OBSERVED_TOOLS_MAX_COUNT,
} from "@appstrate/core/sidecar-types";
import { STD_RESPONSE_HEADERS } from "../headers.ts";
import {
  approveTools409,
  approveToolsRequestBody,
  authKeyParam,
  blockTools409,
  blockToolsRequestBody,
  integrationClientsListSchema,
  listSchemaOf,
  scopeSetCreateBodySchema,
  scopeSetIdParam,
  scopeSetUpdateBodySchema,
  setOrgDefaultClientBodySchema,
  toolFingerprintParam,
  toolNameParam,
  toolPolicyViewSchema,
  toolPolicyWrite403,
  toolPolicyWriteNote,
} from "./integrations.ts";

/**
 * The organization's view of the integration OAuth clients (org context, no
 * `X-Space-Id`): every client of the organization and its default. A client is
 * registered, edited, given its access and deleted on `/api/integrations/...`.
 */

const PERMISSION_NOTE =
  "Requires `org-integrations:configure`, which is never granted to an API key.";

const ORG_WIDE_NOTE =
  "Writes a level that governs every space: a user credential unconfined to spaces is required (403 for a token pinned to a space and for any call through the space-pinned MCP endpoint).";

const packageParams = [
  { $ref: "#/components/parameters/XOrgId" },
  { $ref: "#/components/parameters/PackageScope" },
  { $ref: "#/components/parameters/PackageName" },
] as const;

const TOOL_POLICY_WRITE_NOTE = toolPolicyWriteNote("org-integrations:configure");
const orgToolPolicyWrite403 = toolPolicyWrite403("org-integrations:configure");

const scopeSetConflict = {
  description: "`scope_set_name_taken`, or `scope_sets_limit` on a create",
  headers: STD_RESPONSE_HEADERS,
  content: {
    "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
  },
} as const;

const jsonBody = (schema: object) => ({
  required: true,
  content: { "application/json": { schema } },
});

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
        "`default_in_space_ids` names, per client, the spaces " +
        "the caller can see that explicitly chose it. Secrets are never returned. Only oauth2 auths " +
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
        "Flags a manual client reaching every space (`access.all_personal_spaces` and `access.all_team_spaces` true) " +
        "the organization default, which every space that has not chosen its own default inherits. The " +
        "default cannot be cleared. Any other `client_ref` is a 400. " +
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
        "What the organization can review about a remote integration's tools: `listed`, every distinct (name, fingerprint) any snapshot of the organization recorded (`definition` is null for a tool past the snapshot's size cap), and the organization's own `approvals` and `blocks` (`level: organization`), which hold in every space. " +
        PERMISSION_NOTE,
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
  "/api/org-integrations/{scope}/{name}/tool-policy/approvals": {
    post: {
      operationId: "approveOrgIntegrationTools",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Approve (pin) the current definition of tools for the whole organization",
      description:
        "Approves each `{ name, fingerprint }` as a snapshot of the organization last listed it, for any listed tool the platform does not hide, declared or not, on a closed or an open catalog: the approval holds in every space, where the tool then runs only at a definition the organization approved: from then on only the organization's approvals count for that tool, a space's approvals of it count for nothing, and no space approves it or withdraws the organization's. Another fingerprint already approved for the same tool stays approved; at most " +
        MAX_APPROVED_FINGERPRINTS_PER_TOOL +
        " definitions of one tool are approved at this level (`409 tool_approvals_limit`). Audited as `integration.tool.approved` (`level: organization`), one event per tool newly approved. " +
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
        "Removes all fingerprints of the tool the organization approved; a space's own approvals of it, which counted for nothing while the organization held one, count again. Answers 204 whether or not there was one. Audited as `integration.tool.approval_revoked` (`level: organization`), one event per approval removed. " +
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
        "Removes the one fingerprint of the tool the organization approved; its other approved definitions stay. Answers 204 whether or not there was one. Audited as `integration.tool.approval_revoked` (`level: organization`) with the fingerprint, when a definition was removed. " +
        TOOL_POLICY_WRITE_NOTE,
      parameters: [...packageParams, toolNameParam, toolFingerprintParam],
      responses: {
        "204": { description: "Definition no longer approved", headers: STD_RESPONSE_HEADERS },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": orgToolPolicyWrite403,
        "404": { $ref: "#/components/responses/NotFound" },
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
} as const;
