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
  clientIdParam,
  droppedPinEffect,
  defaultClientEnforcementBodySchema,
  integrationClientsListSchema,
  listSchemaOf,
  oauthClientCreateBodySchema,
  oauthClientSchema,
  oauthClientUpdateBodySchema,
  scopeSetCreateBodySchema,
  scopeSetIdParam,
  scopeSetUpdateBodySchema,
  setOrgDefaultClientBodySchema,
  toolNameParam,
  toolPolicyViewSchema,
  toolPolicyWrite403,
  toolPolicyWriteNote,
} from "./integrations.ts";

/**
 * Org-level integration OAuth clients (org context, no `X-Space-Id`). An org
 * client is inherited by every space of the org; a space's own client
 * (`/api/integrations/...`) overrides it.
 */

const PERMISSION_NOTE =
  "Requires `org-integrations:configure`, which is never granted to an API key.";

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
      summary: "List the org-level OAuth clients of an integration auth",
      description:
        "Returns the org's own clients (`org`, oldest first): an org inherits none. " +
        "`default` names the org default; `default_in_space_ids` names, per client, the spaces " +
        "the caller can see that explicitly chose it. Secrets are never returned. Only oauth2 auths " +
        "whose client is not auto-provisioned (client metadata document or DCR) are listed here — the org's machine " +
        "client of an auto-provisioned auth is not chosen by an admin; " +
        `any other auth is a 400. ${PERMISSION_NOTE}`,
      parameters: [...packageParams, authKeyParam],
      responses: {
        "200": {
          description: "Org-level OAuth clients",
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
      summary: "Set the org-level default OAuth client of an integration auth",
      description:
        "Selecting an org client flags it the org default, which every space that has not " +
        "chosen its own default inherits. The default cannot be cleared, and an enforcement of it follows the new default. Any other `client_ref` is a 400. " +
        "Returns the refreshed org clients list. " +
        PERMISSION_NOTE,
      parameters: [...packageParams, authKeyParam],
      requestBody: jsonBody(setOrgDefaultClientBodySchema),
      responses: {
        "200": {
          description: "Default set; org-level OAuth clients (re-badged)",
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
      summary: "Enforce or release the org-level default OAuth client of an integration auth",
      description:
        "Enforced, every connect of this auth in any space of the organization goes through the " +
        "organization default, whatever the space chose: a space registers no client and chooses no " +
        "default, and a `client_ref` naming another client is refused on the connect doors, each with " +
        "409 `oauth_client_enforced`. The enforcement follows the default when another organization " +
        "client becomes it. The clients and choices the spaces hold are kept and apply again once " +
        "released. Connections other clients minted are left as they are and keep refreshing: " +
        "`off_default` on the clients list counts them. Returns the refreshed org clients list. " +
        PERMISSION_NOTE,
      parameters: [...packageParams, authKeyParam],
      requestBody: jsonBody(defaultClientEnforcementBodySchema),
      responses: {
        "200": {
          description: "Enforcement set; org-level OAuth clients",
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
  "/api/org-integrations/{scope}/{name}/auths/{authKey}/oauth-clients": {
    post: {
      operationId: "createOrgIntegrationOAuthClient",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Register an org-level OAuth client for an integration auth",
      description:
        "Registers a client at the org level (`spaceId: null`), with its own " +
        "credentials (BYO-app) or by adopting a client the platform provides " +
        "(`system_client_ref`), inherited by every space of the org. The first one becomes the org " +
        "default. Rejected (400) for auto-provisioned auths, whose client the platform " +
        "provisions itself at connect time (its client metadata document, else an org-level " +
        "client registered by DCR at the first connect from any space). " +
        PERMISSION_NOTE,
      parameters: [...packageParams, authKeyParam],
      requestBody: jsonBody(oauthClientCreateBodySchema),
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
            "This tier already adopted that platform client (`system_client_already_adopted`).",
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
  "/api/org-integrations/{scope}/{name}/oauth-clients/{clientId}": {
    patch: {
      operationId: "updateOrgIntegrationOAuthClient",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary:
        "Update an org-level OAuth client (rotate its secret, change its redirect URI or method)",
      description: `Updates one org-level client in place, by its id (a space client id is a 404 here). Its \`client_id\` cannot change. ${PERMISSION_NOTE}`,
      parameters: [...packageParams, clientIdParam],
      requestBody: jsonBody(oauthClientUpdateBodySchema),
      responses: {
        "200": {
          description: "Updated",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: oauthClientSchema } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    delete: {
      operationId: "deleteOrgIntegrationOAuthClient",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Delete an org-level OAuth client",
      description:
        "Deletes one org-level client by id (a space client id is a 404 here), " +
        "with every connection it minted in any space of the org; a space that chose it as its " +
        "default inherits the org default again; when it was the last org client, every space holding " +
        "usable clients of its own and no choice gets its oldest one as its default. Refused with 409 `default_client_in_use` while it is " +
        "the org default and other org clients exist (deleting the last one is allowed), and with 409 " +
        "`connection_pinned` while an admin pin or an org default (enforced or soft) names one of them. " +
        `${droppedPinEffect} ` +
        PERMISSION_NOTE,
      parameters: [...packageParams, clientIdParam],
      responses: {
        "204": { description: "OAuth client deleted", headers: STD_RESPONSE_HEADERS },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`default_client_in_use`: the client is the org default and other org clients exist. `connection_pinned`: a connection the client minted is named by an admin pin or an org default",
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
        `past 50 sets per auth. ${PERMISSION_NOTE}`,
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
      description: `Merges the fields sent; absent is unchanged, \`description: null\` clears it. Only a change of \`scopes\` is checked against the catalog; it also notifies again the recipients of the set's connection requests it leaves uncovered. ${PERMISSION_NOTE}`,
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
      description: PERMISSION_NOTE,
      parameters: [...packageParams, scopeSetIdParam],
      responses: {
        "204": { description: "Scope set deleted", headers: STD_RESPONSE_HEADERS },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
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
