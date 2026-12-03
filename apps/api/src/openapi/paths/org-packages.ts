// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS } from "../headers.ts";

/**
 * The organization's default settings of a package (org context, no `X-Space-Id`): a space uses
 * its own value where it sets one, else the organization's. Both verbs share one authorization: the package must be the organization's or ship with
 * the deployment (otherwise 404), then its type decides the permission.
 */

const ACCESS_NOTE =
  "The package must belong to the organization or ship with the deployment (404 otherwise). An agent requires `org-agents:configure`, an integration `org-integrations:configure`; neither is ever granted to an API key, and a skill has no organization settings (404).";

const packageParams = [
  { $ref: "#/components/parameters/XOrgId" },
  { $ref: "#/components/parameters/PackageScope" },
  { $ref: "#/components/parameters/PackageName" },
] as const;

const settingsResponse = (description: string) => ({
  description,
  headers: STD_RESPONSE_HEADERS,
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/OrgPackageSettings" } },
  },
});

export const orgPackagesPaths = {
  "/api/org-packages/{scope}/{name}/settings": {
    get: {
      operationId: "getOrgPackageSettings",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Packages"],
      summary: "Get the organization's settings of a package",
      description: `The organization's default settings of an agent (model, generation settings, proxy, input values) or of an integration (the lock on members' personal connections). A space uses its own value where it sets one, else the organization's; the lock on members' connections applies when the organization or the space sets it. ${ACCESS_NOTE}`,
      parameters: [...packageParams],
      responses: {
        "200": settingsResponse("The organization's settings"),
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    patch: {
      operationId: "updateOrgPackageSettings",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Packages"],
      summary: "Update the organization's settings of a package",
      description: `Partial update: each field named is replaced whole, an absent field is left unchanged, \`null\` clears a nullable one. The fields use the names of the space's own doors: for an agent \`modelId\` and \`generation_config\` (as \`PATCH /api/spaces/{id}/packages/{scope}/{name}\`), \`proxyId\`, \`values\` (as \`PUT /api/agents/{scope}/{name}/input-settings\`); for an integration \`block_user_connections\`. A field of the other type is a 400 naming it. \`generation_config\` is validated against the selected model, and reconciled against a new one when \`modelId\` changes and it is absent. Input values are validated against the input schema of the latest published version (the draft when nothing is published) with \`required\` dropped. A space uses its own value where it sets one, else the organization's. Audited as \`package.org_settings.updated\` when something changed. ${ACCESS_NOTE}`,
      parameters: [...packageParams],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                modelId: { type: ["string", "null"] },
                generation_config: {
                  oneOf: [
                    { $ref: "#/components/schemas/ModelGenerationSettings" },
                    { type: "null" },
                  ],
                },
                proxyId: { type: ["string", "null"] },
                values: { type: "object", additionalProperties: true },
                block_user_connections: { type: "boolean" },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": settingsResponse("The organization's settings after the update"),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
};
