// SPDX-License-Identifier: Apache-2.0

/**
 * OpenAPI paths for the MCP module's own endpoints. These document the
 * transport + discovery surface for human/API consumers; the platform's
 * ~250 operations are NOT re-listed here — they are discovered at runtime
 * through the `search` / `describe` MCP tools, with
 * `start_run` as the run-launch shortcut.
 */

import { SPACE_ID_RE } from "@appstrate/db/ids";
import {
  MCP_TRANSPORT_400_DESCRIPTION,
  MCP_UNTRUSTED_ORIGIN_DESCRIPTION,
  jsonRpcRequestBody,
  mcpTransport400Content,
  mcpTransportResponses,
  mcpUnknownMethod,
  mcpUntrustedOriginContent,
  problemContent,
} from "../../../openapi/responses.ts";

const orgPathParameter = {
  name: "org",
  in: "path",
  required: true,
  description: "Organization id (uuid). Identifies the organization this MCP endpoint is bound to.",
  schema: { type: "string" },
} as const;

const spacePathParameter = {
  name: "space",
  in: "path",
  required: true,
  description: "Space id (`spc_…`) of the organization, where the caller holds a role.",
  schema: { type: "string", pattern: SPACE_ID_RE.source },
} as const;

const rendersCardsParameter = {
  name: "renders_cards",
  in: "query",
  required: false,
  description:
    "`true` for a client that shows connection offers and run cards itself, as the web chat does: " +
    "the server's `instructions` are then worded for it. It changes no tool.",
  schema: { type: "boolean" },
} as const;

/** The tool surface, shared by the organization and space endpoints. */
const MCP_TOOLS_DESCRIPTION =
  "Accepts JSON-RPC 2.0 messages (`server/discover` or `initialize`, `tools/list`, `tools/call`). " +
  "The tools it declares follow the caller's permissions, so `tools/list` differs by role.\n\n" +
  "The read-only set (`search`, `describe`, `read` and `get_me`) is always present. An acting " +
  "tool is declared only to a caller whose grants make it usable:\n\n" +
  "- `invoke_operation`: `mcp:invoke`.\n" +
  "- `start_run`: `mcp:invoke`, `agents:run` and a run-read permission.\n" +
  "- `list_files`: whatever guards the `listFiles` operation's own route.\n" +
  "- `import_package_file`, and `get_runtime_capabilities` (the grants of an inline run).\n" +
  "- `validate_package_file`: the grants of `import_package_file` or of an inline run.\n" +
  "- `call_integration_tool`, with the `integration_tool` kind of `search` and `describe`: " +
  "`mcp:invoke` plus `credential-proxy:call-own` or `credential-proxy:call`, on a bearer " +
  "credential the credential proxy accepts, that of a run or of a chat message excepted. For " +
  "these the kind lists the integrations their agent could be given.\n\n" +
  "Together they let an MCP client discover and call platform API operations, " +
  "launch agent runs and follow them, and call third-party APIs through the caller's own " +
  "connections (and those shared into the space, for a caller holding " +
  "`credential-proxy:call`), with the caller's own credentials. `call_integration_tool` is the only " +
  "MCP path to the " +
  "credential proxy: `/api/credential-proxy/proxy` is not an operation `invoke_operation` serves. " +
  "Beside the tools, the server serves published skills (`skills/list`, `skills/get`, " +
  "`resources/read` of `skill://`), file bytes (`resources/read` of `appfile://`), and one " +
  "prompt per agent the caller may run (`prompts/list`, `prompts/get`).";

/** Runs as MCP tasks, shared by the organization and space endpoints. */
const MCP_TASKS_DESCRIPTION =
  "\n\nWhere `start_run` is declared, `server/discover` offers the Tasks extension " +
  "(`io.modelcontextprotocol/tasks`, MCP 2026-07-28 only). To a request that declares it, " +
  "`start_run` answers a task handle once the run is launched, unless `wait` is `0`. The task is " +
  "the run: `tasks/get` answers its state, then the result `start_run` would have returned " +
  "(its `warnings` those about integrations, with a title as `message`), and `tasks/cancel` is " +
  "`cancelRun`, acknowledged on a run that already ended. A task the caller may not read is a " +
  "JSON-RPC `-32602` `Task not found`, as an unknown one is. ";

/** Permissions and the refusal shapes, shared by the organization and space endpoints. */
const MCP_REFUSALS_DESCRIPTION =
  "\n\nRequires the `mcp:read` permission (and `mcp:invoke` to call operations). An OAuth access " +
  "token bound to an MCP resource also needs the scope of the same name: with `mcp:read` alone it " +
  "discovers and reads, and a `tools/call` naming a tool that acts, or a `tasks/*` request, is an " +
  "HTTP 403 `insufficient_scope`; with `mcp:invoke` the caller's own role decides, not the token. " +
  "\n\nA refused tool " +
  "call (missing, unknown or invalid argument, unknown operation or space, missing grant) is " +
  "a `tools/call` result with `isError: true` whose text is `{ code, error, … }`; an " +
  "operation the route answered with an HTTP error is returned as `{ status, body }` with " +
  "`isError: true`, except a 403 the caller's permissions explain, which is a `not_granted` " +
  "refusal. For `tools/call`, only an unknown tool name is a JSON-RPC `-32602`.";

const MCP_FORBIDDEN_DESCRIPTION =
  "`application/problem+json`: `insufficient_scope` — an access token bound to an MCP resource " +
  "lacks a scope the request needs; `WWW-Authenticate` names the scopes to ask for. `forbidden` " +
  "— any other refusal (no role in the organization or the space, a token bound to another " +
  "organization or space): no scope would lift it, and no challenge is sent. " +
  `\`application/json\`: ${MCP_UNTRUSTED_ORIGIN_DESCRIPTION}.`;

const MCP_FORBIDDEN_HEADERS = {
  "WWW-Authenticate": {
    description:
      'On `insufficient_scope` only: `Bearer error="insufficient_scope"` with every MCP `scope`, ' +
      "whichever the token lacks, and the `resource_metadata` of the endpoint.",
    schema: {
      type: "string",
      example:
        'Bearer error="insufficient_scope", scope="mcp:read mcp:invoke", ' +
        'resource_metadata="https://app.example/.well-known/oauth-protected-resource/api/mcp/o/{org}"',
    },
  },
} as const;

const rateLimitHeaders = {
  RateLimit: { $ref: "#/components/headers/RateLimit" },
  "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
} as const;

/** One count per caller, over every verb of an MCP endpoint: 120 requests a minute. */
const mcpRateLimited = { $ref: "#/components/responses/RateLimited" } as const;

const mcpForbidden = {
  description: MCP_FORBIDDEN_DESCRIPTION,
  headers: MCP_FORBIDDEN_HEADERS,
  content: { ...mcpUntrustedOriginContent, ...problemContent },
} as const;

const orgEndpoint = {
  post: {
    operationId: "mcpStreamableHttpPost",
    "x-appstrate-space": { kind: "organization" },
    tags: ["MCP"],
    summary: "Per-organization MCP Streamable HTTP endpoint",
    description:
      "Model Context Protocol server (Streamable HTTP, stateless) for a single organization. " +
      MCP_TOOLS_DESCRIPTION +
      "\n\nEach organization has its own endpoint: a token obtained for this endpoint is " +
      "audience-bound (RFC 8707) to the per-org resource URI `<APP_URL>/api/mcp/o/{org}` and " +
      "cannot drive any other organization. To use several organizations, configure one MCP " +
      "server entry per organization.\n\nWithout a pinned space (no space-bound credential, no " +
      "`/s/{space}` in the URL) the connection reaches every space where the caller holds a " +
      "role. Describe an operation before choosing its destination. Organization-level operations " +
      "need no space. A space-dependent call can name its destination in its operation arguments. " +
      "When the destination is still open, pass one of the reachable ids as `space_id`. " +
      MCP_TASKS_DESCRIPTION +
      MCP_REFUSALS_DESCRIPTION,
    security: [{ bearerJwt: [] }, { bearerApiKey: [] }, { cookieAuth: [] }],
    parameters: [orgPathParameter, rendersCardsParameter],
    requestBody: jsonRpcRequestBody,
    responses: {
      "200": {
        description:
          "JSON-RPC response. Served as `text/event-stream` when a request carries " +
          "`params._meta.progressToken`: its progress notifications, then its result, as SSE " +
          "events; as `application/json` otherwise.",
        headers: rateLimitHeaders,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: true,
              properties: {
                result: {
                  type: "object",
                  additionalProperties: true,
                  properties: {
                    structuredContent: {
                      type: "object",
                      description:
                        "A `tools/call` result's structured payload, matching the tool's " +
                        "`outputSchema` when it declares one. For `start_run` this includes StartRunResult on success and structured route or tool refusals on error.",
                    },
                  },
                },
              },
            },
          },
          "text/event-stream": { schema: { type: "string" } },
        },
      },
      "202": { description: "The body held only notifications or responses: nothing to answer." },
      "400": {
        description:
          `\`application/json\`: ${MCP_TRANSPORT_400_DESCRIPTION}. \`application/problem+json\`: ` +
          "`invalid_request` with `param: X-Space-Id` — the endpoint reads no `X-Space-Id`; " +
          "pin a space with `/api/mcp/o/{org}/s/{space}` instead.",
        content: { ...mcpTransport400Content, ...problemContent },
      },
      "401": { $ref: "#/components/responses/Unauthorized" },
      "403": mcpForbidden,
      ...mcpTransportResponses,
      "404": {
        description:
          `\`application/json\`: ${mcpUnknownMethod.description} \`application/problem+json\`: ` +
          "`not_found` — the URL names no organization or no space the caller can reach.",
        content: { ...mcpUnknownMethod.content, ...problemContent },
      },
      "429": mcpRateLimited,
    },
  },
  get: {
    operationId: "mcpStreamableHttpGet",
    "x-appstrate-space": { kind: "organization" },
    tags: ["MCP"],
    summary: "Per-organization MCP Streamable HTTP (GET)",
    description:
      "The GET channel of the per-organization MCP Streamable HTTP transport. This server runs " +
      "in stateless mode (no standalone server-initiated SSE stream), so GET returns 405; " +
      "clients POST JSON-RPC messages instead. Requires the `mcp:read` permission.",
    security: [{ bearerJwt: [] }, { bearerApiKey: [] }, { cookieAuth: [] }],
    parameters: [orgPathParameter],
    responses: {
      "400": {
        description:
          "`invalid_request` with `param: X-Space-Id` — the endpoint reads no `X-Space-Id`; " +
          "pin a space with `/api/mcp/o/{org}/s/{space}` instead.",
        content: {
          "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
        },
      },
      "401": { $ref: "#/components/responses/Unauthorized" },
      "403": mcpForbidden,
      "405": {
        description:
          "`method_not_allowed` — the stateless server has no GET stream; `Allow: POST`.",
        headers: { Allow: { schema: { type: "string", example: "POST" } } },
        content: {
          "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
        },
      },
      "429": mcpRateLimited,
    },
  },
};

const orgMetadata = {
  get: {
    operationId: "mcpProtectedResourceMetadata",
    "x-appstrate-space": { kind: "organization" },
    tags: ["MCP"],
    security: [],
    summary: "OAuth 2.0 Protected Resource Metadata (RFC 9728)",
    description:
      "Public discovery document advertising the authorization server that protects the " +
      "per-organization MCP endpoint, so spec-compliant MCP clients can complete an OAuth flow " +
      "without manual configuration. The advertised `resource` is the per-org URI " +
      "`<APP_URL>/api/mcp/o/{org}`, which tokens are audience-bound to (RFC 8707).",
    parameters: [orgPathParameter],
    responses: {
      "200": {
        description: "Protected resource metadata.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                resource: { type: "string", format: "uri" },
                authorization_servers: {
                  type: "array",
                  items: { type: "string", format: "uri" },
                },
                scopes_supported: { type: "array", items: { type: "string" } },
                bearer_methods_supported: { type: "array", items: { type: "string" } },
                resource_documentation: { type: "string", format: "uri" },
              },
              required: ["resource", "authorization_servers"],
            },
          },
        },
      },
      "404": {
        description: "`not_found` — `{org}` is not shaped like an organization id (a GUID).",
        content: problemContent,
      },
    },
  },
} as const;

/** An operation of the space-pinned URL: the org's, with `{space}`, its own id and description. */
function pinnedToSpace(
  op: { operationId: string; description: string; parameters: readonly unknown[] },
  description: string,
) {
  return {
    ...op,
    operationId: `${op.operationId}InSpace`,
    "x-appstrate-space": { kind: "target", parameter: "space" },
    description,
    parameters: [...op.parameters, spacePathParameter],
  };
}

const SPACE_ENDPOINT_DESCRIPTION =
  "Model Context Protocol server (Streamable HTTP, stateless) for one space of an " +
  "organization: the organization's endpoint pinned to `{space}` by its URL, usable by any " +
  "client. Every call acts in `{space}`, and tools take no `space_id`. " +
  MCP_TOOLS_DESCRIPTION +
  "\n\nThe endpoint is its own OAuth protected resource, `<APP_URL>/api/mcp/o/{org}/s/{space}` " +
  "(RFC 8707, RFC 9728).\n\nIt accepts a token bound to that URI or to the organization's " +
  "resource `<APP_URL>/api/mcp/o/{org}`. A token bound to the space reaches neither another " +
  "space nor the organization's endpoint.\n\nWhatever credential reaches it (a space-bound or " +
  "organization-bound token, a session), the endpoint confines the request to `{space}` and " +
  "caps it like a space API key: no organization-level permission (member management, " +
  "organization settings) is in its reach, another space cannot be named (a 403), and neither " +
  "the user's other spaces nor their other organizations are listed. " +
  MCP_TASKS_DESCRIPTION +
  MCP_REFUSALS_DESCRIPTION;

const SPACE_ENDPOINT_GET_DESCRIPTION =
  "The GET channel of the space-pinned MCP Streamable HTTP transport. This server runs in " +
  "stateless mode (no standalone server-initiated SSE stream), so GET returns 405; clients " +
  "POST JSON-RPC messages instead. Requires the `mcp:read` permission in `{space}`.";

export const mcpPaths = {
  "/api/mcp/o/{org}": orgEndpoint,
  "/api/mcp/o/{org}/s/{space}": {
    post: {
      ...pinnedToSpace(orgEndpoint.post, SPACE_ENDPOINT_DESCRIPTION),
      summary: "Space-pinned MCP Streamable HTTP endpoint",
    },
    get: {
      ...pinnedToSpace(orgEndpoint.get, SPACE_ENDPOINT_GET_DESCRIPTION),
      summary: "Space-pinned MCP Streamable HTTP (GET)",
    },
  },
  "/.well-known/oauth-protected-resource/api/mcp/o/{org}": orgMetadata,
  "/.well-known/oauth-protected-resource/api/mcp/o/{org}/s/{space}": {
    get: {
      ...pinnedToSpace(
        orgMetadata.get,
        "Metadata of the space-pinned endpoint (RFC 9728 §3.3): `resource` is the endpoint URL " +
          "itself, `<APP_URL>/api/mcp/o/{org}/s/{space}`.",
      ),
      responses: {
        ...orgMetadata.get.responses,
        "404": {
          description: "`not_found` — `{org}` or `{space}` is not shaped like an id.",
          content: problemContent,
        },
      },
    },
  },
} as const;
