// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS } from "../headers.ts";
import { NULLABLE_GENERATION, NULLABLE_RUN_SIZE } from "../schemas.ts";
import { namedSpaceSchema } from "./integrations.ts";

/**
 * The organization's level of a package's settings (org context, no `X-Space-Id`): every space
 * inherits it where it sets none of its own.
 */

const INHERITANCE =
  "Model and run size: a space's own value, else the organization's, else the organization-wide default. " +
  "The generation settings in force come from the level that names the model. Input values: field by field, the space's value, else the organization's; " +
  "locks are the space's alone. `block_user_connections`: each level's block holds unless the caller lifts it, `integrations:configure` in the space lifting the space's and `org-integrations:configure` on a user credential unconfined to spaces the organization's. `refuse_broader_connections`: each level's refusal holds, and nobody is exempt.";

const packageParams = [
  { $ref: "#/components/parameters/XOrgId" },
  { $ref: "#/components/parameters/PackageScope" },
  { $ref: "#/components/parameters/PackageName" },
] as const;

const overridingSpaces = {
  type: "array",
  items: {
    ...namedSpaceSchema,
    required: [...namedSpaceSchema.required, "value", "can_reset"],
    properties: {
      ...namedSpaceSchema.properties,
      value: {
        description:
          "The space's own value: a model id (null: the default model, with the space's own generation settings while the organization names no model), a run size, `true` for a connection switch, an input field's JSON value.",
      },
      can_reset: {
        type: "boolean",
        description:
          "The caller holds the space's configure permission of the type (`agents:configure`, `integrations:configure` for a connection switch), on an input field the space does not lock: `POST …/settings/reset` takes this space.",
      },
    },
  },
} as const;

/** An input field's overriding spaces: each says whether it locks the field. */
const overridingValueSpaces = {
  ...overridingSpaces,
  items: {
    ...overridingSpaces.items,
    required: [...overridingSpaces.items.required, "locked"],
    properties: {
      ...overridingSpaces.items.properties,
      locked: {
        type: "boolean",
        description:
          "The space locks the field: its value is not reset from here (`can_reset` false), unlock it in the space first.",
      },
    },
  },
} as const;

const ORG_PACKAGE_SETTINGS = {
  type: "object",
  required: [
    "packageId",
    "modelId",
    "generation",
    "run_size",
    "values",
    "block_user_connections",
    "refuse_broader_connections",
    "overrides",
  ],
  properties: {
    packageId: { type: "string" },
    modelId: { type: ["string", "null"], description: "Agent only; null = none." },
    generation: { ...NULLABLE_GENERATION, description: "Agent only; null = none." },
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
    refuse_broader_connections: {
      type: "boolean",
      description:
        "Integration only: refuses, in every space, a run bound to a connection granting more scopes than its agent asks.",
    },
    overrides: {
      type: "object",
      required: [
        "model",
        "run_size",
        "block_user_connections",
        "refuse_broader_connections",
        "values",
      ],
      additionalProperties: false,
      description:
        "Per setting, the spaces that set their own value, with that value, ordered by name: for model, run size and each input field it takes precedence over the organization's; for `block_user_connections` and `refuse_broader_connections`, the space sets it by itself, whatever the organization does. The model's entry covers the generation settings: an entry with `value: null` keeps its own generation settings and does not name a model, and `values` lists only the input fields some space sets. " +
        "A space is named only if the caller holds the package type's read in it (`agents:read`, `integrations:read`), so never another member's personal space.",
      properties: {
        model: overridingSpaces,
        run_size: overridingSpaces,
        block_user_connections: overridingSpaces,
        refuse_broader_connections: overridingSpaces,
        values: { type: "object", additionalProperties: overridingValueSpaces },
      },
    },
  },
} as const;

const notConfigurable =
  "404 for a skill (which has no settings) and for a package the caller does not read (`agents:read` for an agent, `agents:run` alone is not enough; `integrations:read` for an integration) in a space where it is placed (the content read, RBAC spec §6.8): configuring the type adds no sight, and a package homed in another member's personal space is seen only where it is placed.";

export const orgPackagesPaths = {
  "/api/org-packages/{scope}/{name}/settings": {
    get: {
      operationId: "getOrgPackageSettings",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Packages"],
      summary: "Get the organization's settings of an agent or integration",
      description: `The settings stored for this package at the organization's level; a field none is stored for reads null (\`values\` {}, \`block_user_connections\` and \`refuse_broader_connections\` false). ${INHERITANCE} ${notConfigurable}`,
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
        "Merge semantics: an absent field is unchanged and null clears a nullable one. `values` merges at the level of the input field, not recursively (not RFC 7396's merge): an input field sent replaces its whole value, an object included; `null` removes it; a field not sent is unchanged; `values` itself is not nullable. An agent takes `modelId`, `generation`, `run_size` and `values`; " +
        "an integration takes `block_user_connections` and `refuse_broader_connections`; a field of the other type is a 400 naming it. " +
        "`modelId` must name a model of the organization or a system preset (404 otherwise); an absent `generation` keeps the stored one, reconciled against the model. " +
        "The merged `values` are held to the agent's input schema. Audited as `package.settings_updated` with `after.level: organization`, `before` / `after` reduced to the settings that changed and `after.fields` naming the input fields that changed, never their values. A body that changes nothing writes and audits nothing. " +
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
                generation: NULLABLE_GENERATION,
                run_size: NULLABLE_RUN_SIZE,
                values: { type: "object", additionalProperties: true },
                block_user_connections: { type: "boolean" },
                refuse_broader_connections: { type: "boolean" },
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
        "In each space of `space_ids`, one transaction for all: `model` clears the space's model and its generation settings, `run_size` clears its own, `block_user_connections` lifts its own block, `refuse_broader_connections` lifts its own refusal, `value` removes the input field `field` from its stored values (its locks kept). " +
        "Each space then inherits the organization's level, and each space written is audited as `package.settings_updated` with `after.level: space`, `before` holding what it cleared (an input value is named in `after.fields`, never recorded). A space keeping no value of its own is left as is. " +
        "An agent takes `model`, `run_size` and `value`, an integration `block_user_connections` and `refuse_broader_connections`; another setting is a 400 naming it. `field` is required with `value` and refused otherwise. " +
        "The whole request is refused, nothing written, when one space is not one the caller sees the package in (404, as an unknown space), one where the caller lacks `agents:configure` (`integrations:configure` for a connection switch) (403), or, with `value`, one that locks `field` (400 `input_field_locked`, whatever the field's default or optional status: unlock it in the space first): the `can_reset` of `overrides`. " +
        "An API key, a token pinned to a space or the space-pinned MCP endpoint sees that space alone and resets it; a chat bearer bound to spaces enters no space on this organization-level route and sees none: 404, its own spaces included. " +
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
                  enum: [
                    "model",
                    "run_size",
                    "block_user_connections",
                    "refuse_broader_connections",
                    "value",
                  ],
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
