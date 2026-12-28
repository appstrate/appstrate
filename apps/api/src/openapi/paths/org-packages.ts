// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS } from "../headers.ts";
import { NULLABLE_GENERATION, NULLABLE_RUN_SIZE } from "../schemas.ts";
import { namedSpaceSchema } from "./integrations.ts";

/**
 * The organization's level of a package's settings (org context, no `X-Space-Id`): every space
 * inherits it where it sets none of its own.
 */

const INHERITANCE =
  "**Which value applies in a space:**\n\n" +
  "- Model and run size: the space's own value, else the organization's, else the default. The generation settings come from the level that names the model.\n" +
  "- Input values: for each field, the space's value, else the organization's. Locks belong to the space alone.\n" +
  "- `block_user_connections`: the block of each level holds unless the caller may lift it, with `integrations:configure` in the space for the space's, and with `org-integrations:configure` on a user credential not limited to spaces for the organization's.\n" +
  "- `refuse_broader_connections`: the refusal of each level holds, for everybody.";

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
        "For each setting, the spaces that set their own value, ordered by name.\n\n" +
        "- Model, run size and each input field: the space's value comes before the organization's.\n" +
        "- `block_user_connections`, `refuse_broader_connections`: the space sets it whatever the organization does.\n\n" +
        "The entry for the model covers the generation settings: `value: null` means the space keeps its own generation settings and names no model. `values` lists only the input fields some space sets.\n\n" +
        "A space is named only to a caller who may read packages of this type in it, so never another member's personal space.",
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
  "**`404`** answers for a skill, which has no settings, and for a package the caller cannot read in any space where it is placed: `agents:read` for an agent (`agents:run` alone is not enough), `integrations:read` for an integration. The right to configure gives no right to read.";

export const orgPackagesPaths = {
  "/api/org-packages/{scope}/{name}/settings": {
    get: {
      operationId: "getOrgPackageSettings",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Packages"],
      summary: "Get the organization's settings of an agent or integration",
      description:
        "Returns the settings the organization stores for an agent or an integration. Every space inherits them where it sets none of its own. A setting never stored reads `null`; `values` then reads `{}`, and the two connection switches `false`.\n\n" +
        INHERITANCE +
        "\n\n" +
        notConfigurable,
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
        "Changes the settings every space inherits for an agent or an integration. The spaces' own settings do not change, and still come first: `getOrgPackageSettings` says which value applies.\n\n" +
        "An agent takes `modelId`, `generation`, `run_size` and `values`. An integration takes `block_user_connections` and `refuse_broader_connections`. A field of the other type is a `400` naming it.\n\n" +
        "- An absent field is unchanged. `null` clears a field that accepts it.\n" +
        "- `values` merges field by field and no deeper: a field sent replaces the whole value stored for it, an object included; `null` removes it. `values` itself is never `null`. The result must satisfy the agent's input schema.\n" +
        "- `modelId` names a model of the organization or a system preset (`404` otherwise). Without `generation`, the stored generation settings are kept, adjusted to what the model accepts.\n" +
        "- A `run_size` above the largest this instance allows is a `400`.\n\n" +
        "**Who may do this.** `org-agents:configure` for an agent, `org-integrations:configure` for an integration, with a user credential that is not limited to spaces. An API key never holds them. A token bound to a space, the MCP endpoint of a space and a chat limited to spaces are refused (`403`).\n\n" +
        "A change is audited as `package.settings_updated`, which names the input fields that changed and never their values.\n\n" +
        notConfigurable,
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
        "Makes spaces follow the organization's value again for one setting, by removing the value each of them set. Either every space of `space_ids` changes, or none does.\n\n" +
        "`setting` says what each space gives up:\n\n" +
        "- `model` (agent): its model and generation settings.\n" +
        "- `run_size` (agent): its run size.\n" +
        "- `value` (agent): its stored value of the input field named by `field`. `field` is required here and refused with any other setting. The space keeps its locks.\n" +
        "- `block_user_connections`, `refuse_broader_connections` (integration): its own switch.\n\n" +
        "A setting of the other type is a `400` naming it. A space with no value of its own is left as it is. Each space changed is audited: `package.settings_updated`, or `integration.block_user_connections.updated` and `integration.refuse_broader_connections.updated` for a switch.\n\n" +
        "**Refusals.** Nothing is written when one of the spaces is refused. `can_reset`, in the `overrides` of the settings, says beforehand which ones can be reset:\n\n" +
        "- `404`: the caller holds no `agents:read` (`integrations:read` for an integration) in that space, or the space does not exist.\n" +
        "- `403`: the caller lacks `agents:configure` there, or `integrations:configure` for a connection switch.\n" +
        "- `400 input_field_locked`: the space locks `field`. Unlock it there first.\n\n" +
        "An API key, a token bound to a space and the MCP endpoint of a space reset that space alone. A chat limited to spaces reaches none here and gets a `404`.\n\n" +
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
