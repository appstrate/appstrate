// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS, REQUEST_ID_ONLY_HEADERS } from "../headers.ts";

export const proxiesPaths = {
  "/api/proxies": {
    get: {
      operationId: "listProxies",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Proxies"],
      summary: "List organization proxies",
      description: "Returns all proxies (built-in + custom) for the current organization.",
      parameters: [{ $ref: "#/components/parameters/XOrgId" }],
      responses: {
        "200": {
          description: "Proxy list",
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
                    items: { $ref: "#/components/schemas/OrgProxy" },
                  },
                  hasMore: { type: "boolean" },
                },
              },
              example: {
                object: "list",
                hasMore: false,
                data: [
                  {
                    id: "cm6pqr678",
                    label: "US Residential Proxy",
                    urlPrefix: "http://***:***@us-proxy.example.com:8080",
                    source: "custom",
                    enabled: true,
                    is_default: false,
                    created_by: "usr_k7x9m2p4q1",
                    createdAt: "2026-01-10T08:00:00Z",
                    updatedAt: "2026-01-10T08:00:00Z",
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
    post: {
      operationId: "createProxy",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Proxies"],
      summary: "Create a custom proxy",
      description: "Create a new custom proxy for the organization.",
      parameters: [{ $ref: "#/components/parameters/XOrgId" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["label", "url"],
              properties: {
                label: { type: "string", minLength: 1, description: "Display name for the proxy" },
                url: {
                  type: "string",
                  format: "uri",
                  description: "Proxy URL (http://user:pass@host:port)",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Proxy created",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/OrgProxy",
                description:
                  "The bare created proxy resource — same shape as the `GET /api/proxies` list items — so no follow-up GET is needed.",
              },
              example: {
                id: "cm6pqr679",
                label: "US Residential Proxy",
                urlPrefix: "http://***:***@us-proxy.example.com:8080",
                source: "custom",
                enabled: true,
                is_default: false,
                created_by: "usr_k7x9m2p4q1",
                createdAt: "2026-01-10T08:00:00Z",
                updatedAt: "2026-01-10T08:00:00Z",
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/proxies/default": {
    put: {
      operationId: "setDefaultProxy",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Proxies"],
      summary: "Set the organization default proxy",
      description:
        "Set or unset the default proxy for the organization. Pass null to remove the default. Requires a user credential unconfined to spaces (`403` for an API key, a token pinned to a space, any call through the space-pinned MCP endpoint and a chat bearer bound to spaces): the default governs every space.",
      parameters: [{ $ref: "#/components/parameters/XOrgId" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["proxyId"],
              properties: {
                proxyId: {
                  type: ["string", "null"],
                  description: "Proxy ID to set as default, or null to unset",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description:
            "Default proxy updated — the bare *effective* default proxy resource (same shape as the `GET /api/proxies` list items). When no DB row is flagged, the system-default fallback (if any) is surfaced.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OrgProxy" },
              example: {
                id: "cm6pqr679",
                label: "US Residential Proxy",
                urlPrefix: "http://***:***@us-proxy.example.com:8080",
                source: "custom",
                enabled: true,
                is_default: true,
                created_by: "usr_k7x9m2p4q1",
                createdAt: "2026-01-10T08:00:00Z",
                updatedAt: "2026-01-10T08:00:00Z",
              },
            },
          },
        },
        "204": {
          description:
            "Default unset and no proxy remains in effect (no system default configured) — no resource to return.",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        // Unknown custom `proxyId` (not a system id and no org-owned row) →
        // `setDefaultProxy` throws `notFound`.
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/proxies/{id}": {
    patch: {
      operationId: "updateProxy",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Proxies"],
      summary: "Update a custom proxy",
      description:
        "Update a custom proxy (label, url, enabled). Built-in proxies cannot be modified. Merge semantics (RFC 7396): an absent field is left unchanged, `null` clears a nullable one.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                label: { type: "string", minLength: 1 },
                url: { type: "string", format: "uri" },
                enabled: { type: "boolean" },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Proxy updated",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                $ref: "#/components/schemas/OrgProxy",
                description:
                  "The bare updated proxy resource — same shape as the `GET /api/proxies` list items — so no follow-up GET is needed.",
              },
              example: {
                id: "cm6pqr679",
                label: "US Residential Proxy",
                urlPrefix: "http://***:***@us-proxy.example.com:8080",
                source: "custom",
                enabled: true,
                is_default: false,
                created_by: "usr_k7x9m2p4q1",
                createdAt: "2026-01-10T08:00:00Z",
                updatedAt: "2026-01-12T09:00:00Z",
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
    delete: {
      operationId: "deleteProxy",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Proxies"],
      summary: "Delete a custom proxy",
      description: "Delete a custom proxy. Built-in proxies cannot be deleted.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": {
          description: "Proxy deleted",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/proxies/{id}/test": {
    post: {
      operationId: "testProxy",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Proxies"],
      summary: "Test proxy connection",
      description:
        "Test that the proxy is reachable by making a lightweight request through it. Rate limited to 5 requests per minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Test result",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/TestResult" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
      },
    },
  },
} as const;
