// SPDX-License-Identifier: Apache-2.0

import { RUN_SIZES } from "@appstrate/db/schema";
import { STD_RESPONSE_HEADERS } from "../headers.ts";
import { NULLABLE_GENERATION } from "../schemas.ts";
import { namedSpaceSchema } from "./integrations.ts";

/**
 * The organization's level of a package's settings (org context, no `X-Space-Id`): every space
 * inherits it where it sets none of its own.
 */

const INHERITANCE =
  "Model, proxy and run size: a space's own value, else the organization's, else the organization-wide default. " +
  "The generation settings in force come from the level that names the model. Input values: field by field, the space's value, else the organization's; " +
  "locks are the space's alone. `block_user_connections`: each level's block holds unless the caller lifts it, `integrations:configure` in the space lifting the space's and `org-integrations:configure` the organization's.";

const packageParams = [
  { $ref: "#/components/parameters/XOrgId" },
  { $ref: "#/components/parameters/PackageScope" },
  { $ref: "#/components/parameters/PackageName" },
] as const;

const NULLABLE_RUN_SIZE = { type: ["string", "null"], enum: [...RUN_SIZES, null] };

const overridingSpaces = { type: "array", items: namedSpaceSchema } as const;

const ORG_PACKAGE_SETTINGS = {
  type: "object",
  required: [
    "packageId",
    "modelId",
    "generation_config",
    "proxyId",
    "run_size",
    "values",
    "block_user_connections",
    "overrides",
  ],
  properties: {
    packageId: { type: "string" },
    modelId: { type: ["string", "null"], description: "Agent only; null = none." },
    generation_config: { ...NULLABLE_GENERATION, description: "Agent only; null = none." },
    proxyId: {
      type: ["string", "null"],
      description: "Agent only; `none` disables the proxy, null = none stored.",
    },
    run_size: { ...NULLABLE_RUN_SIZE, description: "Agent only; null = none." },
    values: {
      type: "object",
      additionalProperties: true,
      description: "Agent only: input values every space inherits field by field.",
    },
    block_user_connections: {
      type: "boolean",
      description: "Integration only: refuses members' own connections in every space.",
    },
    overrides: {
      type: "object",
      required: ["model", "proxy", "run_size", "block_user_connections", "values"],
      additionalProperties: false,
      description:
        "Per setting, the spaces that set their own value, ordered by name: for model, proxy, run size and each input field it takes precedence over the organization's; for `block_user_connections`, the space blocks by itself, whatever the organization does. The model's entry covers the generation settings, and `values` lists only the input fields some space sets. " +
        "A space is named only if the caller holds the package type's read in it (`agents:read`, `integrations:read`), so never another member's personal space.",
      properties: {
        model: overridingSpaces,
        proxy: overridingSpaces,
        run_size: overridingSpaces,
        block_user_connections: overridingSpaces,
        values: { type: "object", additionalProperties: overridingSpaces },
      },
    },
  },
} as const;

const notConfigurable =
  "404 for a skill (which has no settings) and for a package the caller does not read (`agents:read` for an agent, `agents:run` alone is not enough; `integrations:read` for an integration) in a space where it is readable (`GET …/home`'s rule): configuring the type adds no sight, and a package homed in another member's personal space is seen only where it is placed.";

export const orgPackagesPaths = {
  "/api/org-packages/{scope}/{name}/settings": {
    get: {
      operationId: "getOrgPackageSettings",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Packages"],
      summary: "Get the organization's settings of an agent or integration",
      description: `The settings stored for this package at the organization's level; a field none is stored for reads null (\`values\` {}, \`block_user_connections\` false). ${INHERITANCE} ${notConfigurable}`,
      parameters: [...packageParams],
      responses: {
        "200": {
          description: "The organization's settings of the package",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: ORG_PACKAGE_SETTINGS } },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    patch: {
      operationId: "updateOrgPackageSettings",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Packages"],
      summary: "Update the organization's settings of an agent or integration",
      description:
        "Merge semantics: an absent field is unchanged, null clears a nullable one; `values` is the one exception to RFC 7396, replaced whole rather than merged key by key. An agent takes `modelId`, `generation_config`, `proxyId`, `run_size` and `values`; " +
        "an integration takes `block_user_connections`; a field of the other type is a 400 naming it. " +
        "`modelId` must name a model of the organization or a system preset (404 otherwise); an absent `generation_config` keeps the stored one, reconciled against the model. " +
        "`values` is held to the agent's input schema; the audit event names the input fields that changed, never their values. A body that changes nothing writes and audits nothing; one that leaves no setting stored deletes the row. " +
        "No space's own settings change. Requires `org-agents:configure` for an agent, `org-integrations:configure` for an integration, neither ever granted to an API key, and a user credential unconfined to spaces (403 for a token pinned to a space, any call through the space-pinned MCP endpoint and a chat bearer bound to spaces). " +
        `${INHERITANCE} ${notConfigurable}`,
      parameters: [...packageParams],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                modelId: { type: ["string", "null"], minLength: 1 },
                generation_config: NULLABLE_GENERATION,
                proxyId: { type: ["string", "null"], minLength: 1 },
                run_size: NULLABLE_RUN_SIZE,
                values: { type: "object", additionalProperties: true },
                block_user_connections: { type: "boolean" },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The organization's settings of the package after the update",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: ORG_PACKAGE_SETTINGS } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
} as const;
