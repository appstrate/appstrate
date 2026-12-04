// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS } from "../headers.ts";
import { packageIdFilterParameter } from "../parameters.ts";
import { listSchemaOf } from "./integrations.ts";

/**
 * Connection requests (space context): a governor asks members to connect an integration auth with
 * a scope set. Never granted to an API key: a request notifies people. Creating and cancelling
 * take the dashboard's own session, and stay out of the MCP catalog.
 */

const spaceParams = [
  { $ref: "#/components/parameters/XOrgId" },
  { $ref: "#/components/parameters/XSpaceId" },
] as const;

const requestIdParam = {
  name: "id",
  in: "path",
  required: true,
  description: "Connection request id (UUID).",
  schema: { type: "string", format: "uuid" },
} as const;

const PERMISSION_NOTE =
  "Requires `connection-requests:read` (space presets `admin` and `builder`), never granted to an API key.";
const WRITE_NOTE =
  "Requires `connection-requests:write` (space presets `admin` and `builder`), never granted to an API key.";
const SESSION_NOTE =
  "Made from the dashboard, signed in as a person: any other credential is a 403 `dashboard_session_required`.";
const RECIPIENT_NOTE =
  "Requires `integrations:connect`; only the caller's own requests are served, and any other id is a 404. An API key acts as the member who created it; an end-user is nobody's recipient.";

const listOf = (description: string, item = "ConnectionRequest") => ({
  description,
  headers: STD_RESPONSE_HEADERS,
  content: { "application/json": { schema: listSchemaOf(item) } },
});

export const connectionRequestsPaths = {
  "/api/connection-requests": {
    get: {
      operationId: "listConnectionRequests",
      tags: ["Integrations"],
      summary: "List the connection requests of the space",
      description: `Newest first, paginated with \`limit\` (default 50, at most 200) and \`offset\`. Each recipient's \`status\` is stored: declined, or fulfilled with the covering connection. ${PERMISSION_NOTE}`,
      parameters: [
        ...spaceParams,
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        },
        { $ref: "#/components/parameters/Offset" },
        packageIdFilterParameter("requests", "page"),
      ],
      responses: {
        "200": listOf("Connection requests"),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
    post: {
      operationId: "createConnectionRequest",
      tags: ["Integrations"],
      summary: "Ask members to connect an integration",
      description:
        "Notifies every recipient that has not already connected. The integration must be placed " +
        "in the space and the scope set must belong to this integration auth (404 otherwise). " +
        "Each recipient must be a member holding `integrations:connect` in the space: a 400 on " +
        `\`recipient_user_ids\` otherwise (\`GET /api/connection-requests/recipients\` lists them). ${WRITE_NOTE} ${SESSION_NOTE}`,
      parameters: [...spaceParams],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: [
                "integration_package_id",
                "auth_key",
                "scope_set_id",
                "recipient_user_ids",
              ],
              properties: {
                integration_package_id: { type: "string", description: "`@scope/name`." },
                auth_key: { type: "string", minLength: 1 },
                scope_set_id: { type: "string", format: "uuid" },
                recipient_user_ids: {
                  type: "array",
                  minItems: 1,
                  maxItems: 50,
                  uniqueItems: true,
                  items: { type: "string", minLength: 1 },
                },
                message: {
                  type: "string",
                  maxLength: 500,
                  description: "Trimmed; empty means none.",
                },
              },
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Created",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ConnectionRequest" } },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/connection-requests/recipients": {
    get: {
      operationId: "listConnectionRequestRecipients",
      tags: ["Integrations"],
      summary: "List the members a connection request can be addressed to",
      description: `The members holding \`integrations:connect\` in the space, ordered by name then email: exactly the recipients \`createConnectionRequest\` accepts. ${WRITE_NOTE}`,
      parameters: [...spaceParams],
      responses: {
        "200": listOf("Members who can be asked", "ConnectionRequestCandidate"),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/connection-requests/received": {
    get: {
      operationId: "listReceivedConnectionRequests",
      tags: ["Integrations"],
      summary: "List the requests waiting for the caller in this space",
      description: `The caller's own pending requests: \`recipients\` holds the caller alone. A declined or fulfilled request is not listed. Newest first, paginated with \`limit\` (default and maximum 200) and \`offset\`; \`hasMore\` says whether more follow. ${RECIPIENT_NOTE}`,
      parameters: [
        ...spaceParams,
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 200, default: 200 },
        },
        { $ref: "#/components/parameters/Offset" },
      ],
      responses: {
        "200": listOf("Pending requests addressed to the caller"),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/connection-requests/{id}": {
    delete: {
      operationId: "cancelConnectionRequest",
      tags: ["Integrations"],
      summary: "Cancel a connection request",
      description: `Deletes the request and its notifications. ${WRITE_NOTE} ${SESSION_NOTE}`,
      parameters: [...spaceParams, requestIdParam],
      responses: {
        "204": { description: "Request cancelled", headers: STD_RESPONSE_HEADERS },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/connection-requests/{id}/decline": {
    post: {
      operationId: "declineConnectionRequest",
      tags: ["Integrations"],
      summary: "Decline a connection request",
      description: `Marks the caller's part declined and reads their notification. ${RECIPIENT_NOTE}`,
      parameters: [...spaceParams, requestIdParam],
      responses: {
        "204": { description: "Request declined", headers: STD_RESPONSE_HEADERS },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
} as const;
