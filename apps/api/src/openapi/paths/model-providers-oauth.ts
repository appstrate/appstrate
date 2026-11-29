// SPDX-License-Identifier: Apache-2.0

import { MODEL_CREDENTIAL_OWNERS } from "@appstrate/core/model-payer";
import { CONNECT_HELPER_PACKAGE } from "../../lib/connect-helper.ts";

export const modelProvidersOAuthPaths = {
  "/api/model-providers-oauth/pairing": {
    post: {
      operationId: "createOAuthModelProviderPairing",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Model Provider Credentials"],
      summary: "Mint a one-shot pairing token for the connect helper",
      description: `Creates a single-use pairing token surfaced in the dashboard as a \`npx ${CONNECT_HELPER_PACKAGE} <token>\` command, pinned to the helper range this platform speaks. The user runs the command on their machine; the helper completes the loopback OAuth dance against the provider's authorization server, then POSTs the resulting credentials back to \`/api/model-providers-oauth/pair/redeem\` using this token as Bearer credentials. Two body shapes. A new connection sends \`owner_type\`, as on \`POST /api/model-provider-credentials\`: \`org\` (default) pairs an organization credential, which serves every caller of its configuration's models; \`user\` pairs the caller's personal credential, serving only their own calls. A reconnect sends \`credentialId\` and no \`owner_type\` (the credential names its own owner, and the two together are a \`400\`): it updates that exact credential in place, and is accepted exactly when the credential lists the \`reconnect\` action for the caller. The plaintext token is returned exactly once — only its SHA-256 hash is persisted. **Permission:** a new connection needs \`model-provider-credentials:write\` for \`owner_type: org\`, \`model-provider-credentials:connect\` for \`owner_type: user\` (\`403\` otherwise). A connection of the side its model configuration is not provided by is \`409 model_config_provided_by_organization\` (\`user\`) or \`409 model_config_provided_by_members\` (\`org\`). A reconnect the caller may not make answers \`404\`, and a reconnect of a credential of the side its configuration is not provided by answers the same \`409\`. Org-scoped: only \`X-Org-Id\` is required (no \`X-Space-Id\` — the resulting credential lives in \`model_provider_credentials\`, which has no space affinity).`,
      parameters: [{ $ref: "#/components/parameters/XOrgId" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["providerId"],
              properties: {
                providerId: {
                  type: "string",
                  pattern: "^[a-z0-9-]+$",
                  description:
                    "Canonical provider id. Must resolve to an OAuth provider registered by a loaded module (discoverable via `GET /api/model-provider-credentials/registry`). Unknown/unregistered ids → 400 (validation error). The enum is intentionally open: OAuth providers ship as modules, so the platform spec stays model-agnostic.",
                },
                credentialId: {
                  type: "string",
                  format: "uuid",
                  description:
                    "Reconnect: an existing OAuth credential of provider `providerId` to update in place, one that lists the `reconnect` action for the caller. Omit it for a new connection. Never sent with `owner_type`.",
                },
                owner_type: {
                  type: "string",
                  enum: [...MODEL_CREDENTIAL_OWNERS],
                  default: "org",
                  description:
                    "New connection: `org` (default) pairs an organization credential; `user` pairs a personal credential owned by the caller. Never sent with `credentialId`: a reconnect takes its owner from the credential.",
                },
                config_id: {
                  type: "string",
                  format: "uuid",
                  description:
                    "New connection: the model configuration it joins, kept on the pairing and used at redeem. Absent: the family's only configuration, or its only one of the connection's side (`409 model_config_ambiguous` when several remain); with none, one is created at redeem, and only for a minter who holds `models:write` (`409 model_config_required` at mint and at redeem otherwise). Never sent with `credentialId`: a reconnect keeps its configuration.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Pairing token created. The plaintext is included exactly once.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "token", "command", "expiresAt"],
                properties: {
                  id: {
                    type: "string",
                    pattern: "^pair_[A-Za-z0-9_-]+$",
                    description: "Opaque pairing id, used by GET/DELETE /pairing/:id.",
                  },
                  token: {
                    type: "string",
                    description:
                      "Plaintext pairing token (`appp_<header>.<secret>`). Returned ONCE — never exposed by GET /pairing/:id. Carry as `Authorization: Bearer <token>` on POST /pair/redeem.",
                  },
                  command: {
                    type: "string",
                    description: `Ready-to-paste shell command (\`npx ${CONNECT_HELPER_PACKAGE} <token>\`).`,
                  },
                  expiresAt: {
                    type: "string",
                    format: "date-time",
                  },
                },
              },
            },
          },
        },
        "400": {
          description:
            "Validation error (`validation_failed`, the offending fields in `errors[]`): an unknown or unregistered `providerId`, an unknown field, or `owner_type` / `config_id` sent with `credentialId` (reported on that field). `connection_provider_mismatch` — the provider does not fit `config_id`'s configuration.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description:
            "Forbidden — a new connection whose caller lacks `model-provider-credentials:write` (`owner_type: org`) or `model-provider-credentials:connect` (`owner_type: user`).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`model_config_required` — no `config_id` was given, the organization has no configuration for the provider's family, and the caller does not hold `models:write`, the only grant that creates one. Ask a member who manages models to create the configuration, or pass its `config_id`. `model_config_ambiguous` — no `config_id` was given and the organization has several configurations of the provider's family that could take the connection, even counting only those of its side; pass `config_id`. The problem body carries `config_count`. `model_config_provided_by_organization` / `model_config_provided_by_members` — the connection, or the credential to reconnect, is of the side its configuration is not provided by.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/model-providers-oauth/pairing/{id}": {
    get: {
      operationId: "getOAuthModelProviderPairing",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Model Provider Credentials"],
      summary: "Read pairing status (for dashboard polling)",
      description:
        "Polled by the dashboard while the user runs the helper. `status` is the outcome of the redeem, read in this order: `connected` — the redeem created or reconnected a credential, and `credentialId` names it; `failed` — a redeem spent the token and ended without a credential (a refusal or a server error), so a new pairing must be minted; `expired` — no credential, no failure recorded, and the TTL has elapsed; `pending` otherwise. A redeem in flight reads `pending`, and one still running when the TTL elapses reads `expired` until it records its outcome. The plaintext token is never re-served — only status + timestamps. **Permission:** `model-provider-credentials:write` or `model-provider-credentials:connect`; only the member who minted the pairing can read it — another member's answers `404`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        {
          name: "id",
          in: "path",
          required: true,
          schema: { type: "string", pattern: "^pair_[A-Za-z0-9_-]+$" },
        },
      ],
      responses: {
        "200": {
          description: "Pairing status",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "status", "consumed_at", "expiresAt", "credentialId"],
                properties: {
                  id: { type: "string", pattern: "^pair_[A-Za-z0-9_-]+$" },
                  status: {
                    type: "string",
                    enum: ["pending", "connected", "failed", "expired"],
                  },
                  consumed_at: {
                    type: ["string", "null"],
                    format: "date-time",
                    description:
                      "When the token was redeemed, whatever the outcome. Null until a redeem presents it.",
                  },
                  expiresAt: { type: "string", format: "date-time" },
                  credentialId: {
                    type: ["string", "null"],
                    format: "uuid",
                    description:
                      "ID of the model_provider_credentials row the redeem created or reconnected: always set when `status` is `connected`, null on every other status.",
                  },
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
    delete: {
      operationId: "cancelOAuthModelProviderPairing",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Model Provider Credentials"],
      summary: "Cancel a pending pairing",
      description:
        "Idempotent — returns 204 even when the row is already gone (consumed, expired-and-purged, or belongs to another org). Wrong-org cancellations are silent for the same reason GET returns 404 rather than 403. **Permission:** `model-provider-credentials:write` or `model-provider-credentials:connect`; a pairing another member minted answers `404`, as on GET.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        {
          name: "id",
          in: "path",
          required: true,
          schema: { type: "string", pattern: "^pair_[A-Za-z0-9_-]+$" },
        },
      ],
      responses: {
        "204": { description: "Pairing cancelled (or no-op if absent)." },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/model-providers-oauth/pair/redeem": {
    post: {
      operationId: "redeemOAuthModelProviderPairing",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Model Provider Credentials"],
      summary: "Redeem a pairing token: post the OAuth credential bundle back to the platform",
      description:
        "Canonical pairing-redeem route used by `@appstrate/connect-helper`. Bearer-only — authenticated by the pairing token previously minted via `POST /api/model-providers-oauth/pairing` (carry as `Authorization: Bearer appp_<token>`). The pairing's `userId` / `orgId` / provider / owner and optional reconnect target are pinned at mint time, so a tampered helper cannot redirect the redeem to a different org, provider, owner or credential. The request carries no principal, so the member who minted the pairing is judged again on what the organization grants them at this moment, by the rules of the mint: a new connection needs `model-provider-credentials:write` (organization) or `model-provider-credentials:connect` (personal) and answers `403` without it, or once the member left; a reconnect needs the credential to still list `reconnect` for them and answers `404` otherwise. A credential of the side its model configuration is not provided by answers `409 model_config_provided_by_organization` or `409 model_config_provided_by_members`, the configuration having changed side since the mint. The token is single-use and consumed before anything is judged, the request body included: a refused redeem spends it (a retry answers `410`) and is recorded on the pairing, which `GET /pairing/{id}` then reads as `failed`; a new pairing must be minted. Cookie/API-key requests 401. Server-side this re-derives identity slots defensively via the provider's `extractTokenIdentity` hook before creating or updating `model_provider_credentials`.",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["providerId", "access_token", "refresh_token"],
              properties: {
                providerId: {
                  type: "string",
                  minLength: 1,
                  pattern: "^[a-z0-9-]+$",
                  description:
                    "Must match the pairing's pinned provider id. Mismatched → 400; provider deregistered after mint → 404.",
                },
                label: {
                  type: "string",
                  minLength: 1,
                  maxLength: 120,
                  description:
                    "Display name for the credential. When omitted, the platform derives it from the provider's `displayName`.",
                },
                access_token: { type: "string", minLength: 1 },
                refresh_token: { type: "string", minLength: 1 },
                expiresAt: {
                  type: ["integer", "null"],
                  description: "Unix milliseconds since epoch — when the access token expires.",
                },
                email: {
                  type: "string",
                  format: "email",
                  maxLength: 320,
                  description:
                    "Account email — either forwarded from the OAuth response body or re-derived server-side by the provider's `extractTokenIdentity` hook.",
                },
                account_id: {
                  type: "string",
                  minLength: 1,
                  maxLength: 120,
                  description:
                    "Abstract account/tenant identifier — the well-known `accountId` slot from the provider's identity surface. When the CLI forwards it, the platform persists this value verbatim; otherwise the provider's `extractTokenIdentity` hook fills it in server-side.",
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
            "Credential created or reconnected in model_provider_credentials. Deliberate operation-result shape (NOT the credential resource — flow-completion exception to the bare-resource rule): the helper's bearer is single-use and consumed by this very request, so it cannot fetch anything afterwards, so the models the helper prints in its terminal summary have to travel back in this response. `available_model_ids` is the provider's offer (Pi's model registry), derived with no upstream call: every OAuth provider is a subscription provider (`codex`, `claude-code`) whose models are never enumerated. The dashboard obtains the resulting credential via `GET /pairing/{id}` polling (`credentialId`) + the credentials list.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["credentialId", "providerId", "available_model_ids"],
                properties: {
                  credentialId: { type: "string", format: "uuid" },
                  providerId: { type: "string" },
                  email: { type: "string", format: "email" },
                  available_model_ids: { type: "array", items: { type: "string" } },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`model_config_required` — the pairing names no configuration, the organization has none for the provider's family, and the member who minted it no longer holds `models:write`, the only grant that creates one. `model_config_ambiguous` — no `config_id` was given and the organization has several configurations of the provider's family that could take the connection, even counting only those of its side; pass `config_id`. The problem body carries `config_count`. `model_config_provided_by_organization` / `model_config_provided_by_members` — the configuration changed side since the mint, so the connection is of the side it is not provided by.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "410": {
          description: "Gone — pairing token expired or already consumed.",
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
