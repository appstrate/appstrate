// SPDX-License-Identifier: Apache-2.0

import { REQUEST_ID_ONLY_HEADERS } from "../headers.ts";

const documentSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "client_id",
    "client_name",
    "client_uri",
    "redirect_uris",
    "grant_types",
    "response_types",
    "token_endpoint_auth_method",
  ],
  properties: {
    client_id: {
      type: "string",
      format: "uri",
      description: "The URL this document is served at, exactly (the draft requires equality).",
    },
    client_name: { type: "string", description: "`Appstrate (<APP_URL host>)`." },
    client_uri: { type: "string", format: "uri", description: "This instance's `APP_URL`." },
    redirect_uris: {
      type: "array",
      minItems: 1,
      maxItems: 1,
      items: { type: "string", format: "uri" },
      description:
        "The one redirect URI the connect flow sends with this `client_id`: the server's own `<APP_URL>/api/integrations/callback/cimd/<tag>` — never the shared callback, nor the `/callback/<tag>` a DCR client of the same server registers (mix-up, RFC 9700 §4.4).",
    },
    grant_types: {
      type: "array",
      items: { type: "string", enum: ["authorization_code", "refresh_token"] },
    },
    response_types: { type: "array", items: { type: "string", enum: ["code"] } },
    token_endpoint_auth_method: {
      type: "string",
      enum: ["none"],
      description: "A public client (PKCE): no secret, no key.",
    },
  },
} as const;

const documentResponse = (description: string) => ({
  description,
  headers: {
    ...REQUEST_ID_ONLY_HEADERS,
    "Cache-Control": {
      description: "`public, max-age=300` — an authorization server may cache the document.",
      schema: { type: "string" },
    },
  },
  content: {
    "application/json": {
      schema: documentSchema,
      example: {
        client_id:
          "https://app.example.com/oauth/client-metadata/aHR0cHM6Ly9tY3Aubm90aW9uLmNvbQ.json",
        client_name: "Appstrate (app.example.com)",
        client_uri: "https://app.example.com",
        redirect_uris: [
          "https://app.example.com/api/integrations/callback/cimd/ZUGRhbwa83_JyNgKjMOax-",
        ],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    },
  },
});

export const oauthClientMetadataPaths = {
  "/oauth/client-metadata/{document}": {
    get: {
      operationId: "getOAuthClientMetadataDocument",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "OAuth client metadata document",
      description:
        "Serves the document by which this instance presents itself to one authorization server (OAuth Client ID Metadata Document, `draft-ietf-oauth-client-id-metadata-document`). It is public: the authorization server fetches it. The URL of the document is the instance's `client_id` on that server.\n\n" +
        "**When it is used.** A connection to a remote MCP server, or to a server chosen for each connection, registers this way when both conditions hold:\n\n" +
        "- the instance can serve the document: a public `https` `APP_URL`, and `INTEGRATION_OAUTH_CIMD` not `off`;\n" +
        "- the server's metadata advertises `client_id_metadata_document_supported` and `authorization_response_iss_parameter_supported` (RFC 9207), which lets the platform refuse a response sent by another server.\n\n" +
        "Otherwise the connection registers dynamically (RFC 7591).\n\n" +
        "**One client per server.** `document` is `<base64url(issuer)>.json`, and the document names a redirect URI kept for that server (`/api/integrations/callback/cimd/<tag>`), as RFC 9700 §4.4 recommends.\n\n" +
        "The URL stays available after the setting is turned off, for the connections already made with it. The document is computed from `APP_URL` and the issuer; nothing is stored.",
      security: [],
      parameters: [
        {
          name: "document",
          in: "path",
          required: true,
          description:
            "`<base64url(issuer)>.json`, the issuer in its canonical encoding: an `https` URL, or `http` for a host listed in `EGRESS_ALLOW_INTERNAL_HOSTS`.",
          schema: { type: "string", maxLength: 2048, pattern: "^[A-Za-z0-9_-]+\\.json$" },
        },
      ],
      responses: {
        "200": documentResponse("The client metadata document"),
        "404": {
          description:
            "`document` encodes no admissible issuer (not an `https` URL — or `http` on an allowlisted host —, not in its canonical encoding, or longer than 2048 characters)",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
} as const;
