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

const overridingSpaces = {
  type: "array",
  items: {
    ...namedSpaceSchema,
    required: [...namedSpaceSchema.required, "value", "can_reset"],
    properties: {
      ...namedSpaceSchema.properties,
      value: {
        description:
          "The space's own value: a model id, a proxy id or `none`, a run size, `true` for the block, an input field's JSON value.",
      },
      can_reset: {
        type: "boolean",
        description:
          "The caller holds the space's configure permission of the type (`agents:configure`, `integrations:configure` for the block): `POST …/settings/reset` takes this space.",
      },
    },
  },
} as const;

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
        "Per setting, the spaces that set their own value, with that value, ordered by name: for model, proxy, run size and each input field it takes precedence over the organization's; for `block_user_connections`, the space blocks by itself, whatever the organization does. The model's entry covers the generation settings, and `values` lists only the input fields some space sets. " +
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
        "`values` is held to the agent's input schema; the audit event names the input fields that changed, never their values. " +
        "New `values` leaving a required field locked in any space of the organization with no value there, here or as the author `default` are refused, 400 `locked_required_field_empty` on `values.<field>`, nothing written and no space named. A body that changes nothing writes and audits nothing; one that leaves no setting stored deletes the row. " +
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
  "/api/org-packages/{scope}/{name}/settings/reset": {
    post: {
      operationId: "resetOrgPackageSpaceSettings",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Packages"],
      summary: "Return spaces to the organization's value of an agent or integration setting",
      description:
        "In each space of `space_ids`, one transaction for all: `model` clears the space's model and its generation settings, `proxy` and `run_size` clear its own, `block_user_connections` lifts its own block, `value` removes the input field `field` from its stored values (its locks kept). " +
        "Each space then inherits the organization's level, and each space written is audited as its own door audits it. A space keeping no value of its own is left as is. " +
        "An agent takes `model`, `proxy`, `run_size` and `value`, an integration `block_user_connections`; another setting is a 400 naming it. `field` is required with `value` and refused otherwise. " +
        "Removing the value of a locked required field that neither the organization's value nor an author `default` fills is refused as `PUT /api/agents/{scope}/{name}/input-settings` refuses it, 400 `locked_required_field_empty`, nothing written. " +
        "The whole request is refused, nothing written, when one space is not one the caller sees the package in (404, as an unknown space) or one where the caller lacks `agents:configure` (`integrations:configure` for the block) (403): the `can_reset` of `overrides`. " +
        "Requires a user credential unconfined to spaces (403 for an API key, a token pinned to a space, any call through the space-pinned MCP endpoint and a chat bearer bound to spaces). " +
        notConfigurable,
      parameters: [...packageParams],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["setting", "space_ids"],
              properties: {
                setting: {
                  type: "string",
                  enum: ["model", "proxy", "run_size", "block_user_connections", "value"],
                },
                field: {
                  type: "string",
                  minLength: 1,
                  description: "The input field, with `setting: value` only.",
                },
                space_ids: {
                  type: "array",
                  items: { type: "string", minLength: 1 },
                  minItems: 1,
                  uniqueItems: true,
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The organization's settings of the package, with the overrides left",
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
