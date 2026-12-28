// SPDX-License-Identifier: Apache-2.0

import { packageTypeValues, RUN_SIZES } from "@appstrate/db/schema";
import { SPACE_ROLE_PRESETS, SPACE_VISIBILITIES } from "@appstrate/core/permissions";
import { APPEARANCE_COLORS, ICON_MAX_LENGTH } from "@appstrate/core/appearance";
import { STD_RESPONSE_HEADERS, REQUEST_ID_ONLY_HEADERS } from "../headers.ts";
import { ASSISTANT_DASHBOARD_ONLY } from "../responses.ts";
import {
  CREDENTIAL_PROXY_OPEN_DESCRIPTION,
  EMOJI_ICON_WRITE_RULE,
  NULLABLE_GENERATION,
  NULLABLE_RUN_SIZE,
  SPACE_ROLE_ID_PATTERN,
  SPACE_ROLE_REFERENCE_ONE_OF,
} from "../schemas.ts";

export const spacesPaths = {
  "/api/spaces": {
    post: {
      operationId: "createSpace",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Spaces"],
      summary: "Create a space",
      description:
        'Create a team space. It starts `open` with `default_role: "operator"`, so every organization member can use it until `PATCH /api/spaces/{id}` narrows it. Requires `spaces:write` (owner or admin) and the user\'s own credential: an API key or a third-party OAuth token is refused with 403.',
      parameters: [{ $ref: "#/components/parameters/XOrgId" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["name"],
              properties: {
                name: {
                  type: "string",
                  minLength: 1,
                  maxLength: 100,
                  description: "Human-readable space name",
                },
                settings: {
                  type: "object",
                  properties: {
                    allowedRedirectDomains: {
                      type: "array",
                      items: { type: "string" },
                      maxItems: 20,
                      description:
                        "Allowed OAuth redirect domains (e.g. myapp.com, staging.myapp.com). Subdomains are matched automatically.",
                    },
                  },
                  additionalProperties: false,
                  description:
                    "Space settings. Written as a whole: an unknown key is a 400, never a silently dropped value that would erase the stored settings.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Space created",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpaceObject" },
              example: {
                id: "spc_5b8c0e13-4f7a-4d92-b3c6-71e0a4d9f582",
                object: "space",
                orgId: "550e8400-e29b-41d4-a716-446655440000",
                name: "My SaaS App",
                icon: null,
                color: null,
                isDefault: false,
                settings: {
                  allowedRedirectDomains: ["myapp.com", "staging.myapp.com"],
                },
                visibility: "open",
                default_role: "operator",
                credential_proxy_open: true,
                personal: false,
                access: "member",
                role: { preset_role: "admin", name: "admin" },
                permissions: ["agents:read", "agents:run"],
                shows_studio: true,
                created_by: "usr_k7x9m2p4q1",
                createdAt: "2026-01-15T10:30:00Z",
                updatedAt: "2026-01-15T10:30:00Z",
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
    get: {
      operationId: "listSpaces",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Spaces"],
      summary: "List spaces",
      description:
        "List the spaces of the organization the caller reaches: the default space first, then personal spaces (the caller's own and, for an owner or admin, orphaned ones), then team spaces, each oldest first. A `member` also sees the `closed` team spaces they have not joined; a `private` space they are not in is not listed. A credential bound to one space lists that space alone.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XViewAs" },
      ],
      responses: {
        "200": {
          description: "Space list",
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
                    items: { $ref: "#/components/schemas/SpaceObject" },
                  },
                  hasMore: {
                    type: "boolean",
                    description: "Whether more results exist beyond this page",
                  },
                },
              },
              example: {
                object: "list",
                data: [
                  {
                    id: "spc_0a2b4c6d-8e10-4f32-9a54-b6c8d0e2f416",
                    object: "space",
                    orgId: "550e8400-e29b-41d4-a716-446655440000",
                    name: "Default",
                    icon: null,
                    color: null,
                    isDefault: true,
                    settings: { allowedRedirectDomains: [] },
                    visibility: "open",
                    default_role: "operator",
                    credential_proxy_open: true,
                    personal: false,
                    access: "member",
                    role: { preset_role: "operator", name: "operator" },
                    permissions: ["agents:read", "agents:run"],
                    shows_studio: true,
                    created_by: null,
                    createdAt: "2026-01-10T08:00:00Z",
                    updatedAt: "2026-01-10T08:00:00Z",
                  },
                  {
                    id: "spc_5b8c0e13-4f7a-4d92-b3c6-71e0a4d9f582",
                    object: "space",
                    orgId: "550e8400-e29b-41d4-a716-446655440000",
                    name: "My SaaS App",
                    icon: "emoji:🚀",
                    color: "violet",
                    isDefault: false,
                    settings: { allowedRedirectDomains: ["myapp.com"] },
                    visibility: "closed",
                    default_role: "operator",
                    credential_proxy_open: true,
                    personal: false,
                    access: "none",
                    role: null,
                    permissions: ["org:read", "spaces:read"],
                    shows_studio: false,
                    created_by: "usr_k7x9m2p4q1",
                    createdAt: "2026-01-15T10:30:00Z",
                    updatedAt: "2026-01-15T10:30:00Z",
                  },
                ],
                hasMore: false,
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/spaces/{id}": {
    get: {
      operationId: "getSpace",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Spaces"],
      summary: "Get a space",
      description: "Get a single space by ID.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XViewAs" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Space detail",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpaceObject" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    patch: {
      operationId: "updateSpace",
      tags: ["Spaces"],
      summary: "Update a space",
      description:
        "Changes a space: its name, icon, colour, settings, visibility, default role, or the switch of the credential proxy. An absent field is unchanged; `null` clears `icon` and `color`.\n\n" +
        "**Who may do this.** The caller needs `space-settings:write` in this space, which the `admin` role gives. The organization-level `spaces:write` is not enough. To open the space or change its default role, the caller must also hold every permission that role gives (`403` otherwise).\n\n" +
        "**When the change ends a member's access**, as closing an open space does, the connections that member shared with the space stop being shared there. The schedules of the space that use one of them are disabled.\n\n" +
        "**The default space** of the organization stays `open`: any other visibility is a `400`.\n\n" +
        "**A personal space** has nothing to change: a body naming any field is a `409 personal_space_immutable`. Its name is fixed, since each client labels it in its reader's language. It takes a name when it becomes a team space, with `POST /api/spaces/{id}/convert-to-team`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                name: {
                  type: "string",
                  minLength: 1,
                  maxLength: 100,
                  description: "Human-readable space name",
                },
                icon: {
                  type: ["string", "null"],
                  maxLength: ICON_MAX_LENGTH,
                  description: `\`lucide:<name>\` or \`emoji:<one emoji>\`; \`null\` clears it. ${EMOJI_ICON_WRITE_RULE}`,
                },
                color: {
                  type: ["string", "null"],
                  enum: [...APPEARANCE_COLORS, null],
                  description:
                    "A palette key; `null` clears it, the colour then derived from the space id.",
                },
                settings: {
                  type: "object",
                  properties: {
                    allowedRedirectDomains: {
                      type: "array",
                      items: { type: "string" },
                      maxItems: 20,
                      description:
                        "Allowed OAuth redirect domains (e.g. myapp.com, staging.myapp.com). Subdomains are matched automatically.",
                    },
                  },
                  additionalProperties: false,
                  description:
                    "Space settings. Written as a whole: an unknown key is a 400, never a silently dropped value that would erase the stored settings.",
                },
                visibility: {
                  type: "string",
                  enum: [...SPACE_VISIBILITIES],
                  description:
                    "Who reaches the space without an explicit membership row. The default space must stay `open`.",
                },
                default_role: {
                  type: "string",
                  enum: [...SPACE_ROLE_PRESETS],
                  description: "Preset the implicit members of an `open` space hold",
                },
                credential_proxy_open: {
                  type: "boolean",
                  description: CREDENTIAL_PROXY_OPEN_DESCRIPTION,
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Space updated",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpaceObject" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The space is a personal space and the body names any field (`personal_space_immutable`), or its `visibility` or `default_role` changed between the moment this request was authorized and the write (`space_access_changed`) — reload and retry.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
    delete: {
      operationId: "deleteSpace",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Spaces"],
      summary: "Delete a space",
      description:
        "Deletes a space with everything in it: its runs, files, schedules, end users, API keys, space webhooks and the connections that serve it alone. Chat conversations started in it are kept, without their space. It cannot be undone.\n\n" +
        "These spaces are refused with `409`:\n\n" +
        "- the organization's default space;\n" +
        "- a space where a run is in progress;\n" +
        "- a space that is the home of a package. Move each package first with `PUT /api/packages/{scope}/{name}/home`;\n" +
        "- a personal space. It is deleted 30 days after its owner leaves the organization, or sooner with `POST /api/spaces/{id}/sweep-now`.\n\n" +
        "Somebody else's personal space, while they are a member, answers `404` rather than `409`, so that nobody learns whose it is. An API key and a third-party application's token never count as the owner: they get that `404` for the personal space of the person behind them too.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": {
          description: "Space deleted",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The space cannot be deleted. The problem's `code` says why:\n\n" +
            "- `default_space_not_deletable`: it is the organization's default space.\n" +
            "- `space_has_active_runs`: a run is in progress in it.\n" +
            "- `space_homes_packages`: it is the home of the packages listed in `packages`.\n" +
            "- `personal_space_not_deletable`: it is the caller's own personal space, or one whose owner has left.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/spaces/{id}/convert-to-team": {
    post: {
      operationId: "convertSpaceToTeam",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Spaces"],
      summary: "Convert a personal space to a team space",
      description:
        "Turns the personal space of somebody who left the organization into a team space, with what it holds. It is how an administrator keeps what a former member built, and the only way to see inside a personal space.\n\n" +
        "The space takes the `name` given in the body, stays `private`, and is no longer deleted at the end of the 30 days.\n\n" +
        "**Who may do this.** The caller needs `spaces:write` in the organization (owner or admin), with their own credential: an API key, a third-party application's token or a token bound to a space is refused.\n\n" +
        "**The organization's rules now apply in it.** The connections an administrator pinned for the whole organization, and its default connections, come into force where the space sets none. The former owner's own pins that they replace are deleted. The conversion is refused if one of these rules contradicts the space's own (`409 connection_additions_conflict`).\n\n" +
        "**A member's live personal space** cannot be converted: `409` for its owner, `404` for anybody else, so that nobody learns whose it is.\n\n" +
        "**What was the person's alone is erased.** Their personal assistant with its memory and schedules, their chat conversations in the whole organization, the runs of both, and every inline run of the space, with their files. Runs of other agents stay.\n\n" +
        "The conversion is audited as `space.converted_to_team`.",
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
              required: ["name"],
              properties: {
                name: {
                  type: "string",
                  minLength: 1,
                  maxLength: 100,
                  description: "The team space's name, written with the conversion",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The space, now a team space",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpaceObject" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The space cannot be converted. The problem's `code` says why, and nothing is written:\n\n" +
            "- `space_has_active_runs`: a run is in progress in it.\n" +
            "- `space_not_personal`: it is already a team space.\n" +
            "- `personal_space_not_orphaned`: it is the caller's own personal space, and they are still a member. Somebody else's answers `404`.\n" +
            "- `connection_additions_conflict`: for an agent active in the space, a pin that lets members add connections would meet an enforced default. One comes from the organization, the other from the space.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/spaces/{id}/sweep-now": {
    post: {
      operationId: "sweepPersonalSpace",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Spaces"],
      summary: "Sweep an orphaned personal space now",
      description:
        "Deletes now the personal space of somebody who left the organization, instead of at the end of the 30 days. Its runs and files are deleted with it, and so are the person's assistant and all their chat conversations in the organization.\n\n" +
        "A package whose home is that space moves to the organization's default space when another space has it, switched on or off, and is deleted otherwise.\n\n" +
        "**Who may do this.** The caller needs `spaces:delete` in the organization (owner or admin), with their own credential: an API key, a third-party application's token or a token bound to a space is refused.\n\n" +
        "The personal space of a current member answers `404` to anybody but its owner, so that nobody learns whose it is.\n\n" +
        "The deletion is audited as `space.swept`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "The space was swept",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpaceSweepResult" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The space cannot be deleted now. The problem's `code` says why, and nothing is deleted:\n\n" +
            "- `space_has_active_runs`: a run is in progress in it.\n" +
            "- `space_not_personal`: it is a team space.\n" +
            "- `personal_space_not_orphaned`: it is the caller's own personal space, and they are still a member.\n" +
            "- `organization_has_no_default_space`: a package of the space is used elsewhere and has no default space to move to. Give the organization a default space, then call again.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/spaces/{id}/packages": {
    get: {
      operationId: "listSpacePackages",
      tags: ["Space Packages"],
      summary: "List this space's package placements",
      description:
        "Lists the packages placed in this space, switched on or off, with their `enabled` switch and the settings the space gives them. A package switched off keeps its settings. Only the package types the caller may read are listed.\n\nA system package, or one offered by the organization, is listed only once the space has a switch or a setting of its own for it. `GET /api/spaces/{id}/library` lists everything placed.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        {
          name: "type",
          in: "query",
          required: false,
          schema: { type: "string", enum: [...packageTypeValues] },
          description: "Filter by package type",
        },
      ],
      responses: {
        "200": {
          description: "Placement list",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: {
                    type: "array",
                    items: { $ref: "#/components/schemas/SpacePackage" },
                  },
                  hasMore: {
                    type: "boolean",
                    description: "Whether more results exist beyond this page",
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
    post: {
      operationId: "activatePackage",
      tags: ["Space Packages"],
      summary: "Activate a package in this space",
      description:
        "Switches a package on in this space. It serves every package type, in a team space and in a personal one.\n\n" +
        "- A package placed here is switched on, with the model and input settings it had. A package is placed in its home, in each space it is shared with or offered to, and everywhere for a system package.\n" +
        "- A package that is not placed here is shared with this space first. That takes the type's `share` permission in the package's home and a published version. An API key never holds `share`.\n" +
        "- A package already on answers `200` and changes nothing.\n\n" +
        "The space runs the package's latest published version. The draft runs only for a caller who may write the package.\n\n" +
        "**In a personal space**, its owner needs no permission to switch a package on. The space has what lives in it, what the platform activates by default, and what is active in the team spaces where its owner may run agents and read it. No package is shared with it: any other package is a `404`.\n\n" +
        "**An agent's integrations are not switched on with it.** Each one that is not active here is an `integration_not_active` item of `warnings[]`, where `required` says whether a launch is refused until it is active or starts without it. Activate it with this same call.\n\n" +
        "**Refusals:**\n\n" +
        "- `403`: the caller may not activate packages of this type here, or may not share this one.\n" +
        "- `404`: the package does not exist, the caller cannot see it, or it was withdrawn from the space meanwhile.\n" +
        "- `409 package_has_no_version`: the package would have to be shared and has no published version.",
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
              required: ["packageId"],
              properties: {
                packageId: {
                  type: "string",
                  minLength: 1,
                  description: "Package ID from org catalog",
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
            "The package was already on: nothing changed, and nothing is audited. A package the deployment activates by default answers this too.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { $ref: "#/components/schemas/SpacePackage" },
                  { $ref: "#/components/schemas/ActivationWarnings" },
                ],
              },
            },
          },
        },
        "201": {
          description:
            "This call turned the package on here — it was not active before, and now it is.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { $ref: "#/components/schemas/SpacePackage" },
                  { $ref: "#/components/schemas/ActivationWarnings" },
                ],
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The caller may not activate packages of this type in this space, or the package is not placed here and they lack its `share` permission in its home.",
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The package has no published version to place (`package_has_no_version`), or is a personal assistant (`assistant_not_shareable`). RFC 9457 problem+json.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/spaces/{id}/packages/{scope}/{name}": {
    get: {
      operationId: "getSpacePackage",
      tags: ["Space Packages"],
      summary: "Get one placement",
      description:
        "Get one of this space's package placements with its `enabled` flag and its model overrides.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Placement detail",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpacePackage" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    patch: {
      operationId: "updateSpacePackage",
      tags: ["Space Packages"],
      summary: "Configure how this space runs a placed package",
      description:
        "Changes the model, the generation settings and the run size a placed package uses in this space. An absent field is unchanged; `null` clears it, and the space then follows the organization's setting.\n\n" +
        "**Who may do this.** The caller needs `agents:configure`, `skills:write` or `integrations:install` here, by package type, in their own personal space too: choosing a model spends the organization's budget.\n\n**A system package** the space has never switched or set has nothing to change: it answers `404` until `POST /api/spaces/{id}/packages` names it.\n\n" +
        "**Generation settings follow the model.** They come from the level that names the model. While the organization names one and this space does not:\n\n" +
        "- `generation` in the body is a `400`;\n" +
        "- the settings this space stored earlier are ignored, and are dropped by the next change of `modelId` or `generation` that leaves the space without a model.\n\n" +
        "**What is set elsewhere:**\n\n" +
        "- On or off: `POST /api/spaces/{id}/packages` and `DELETE /api/spaces/{id}/packages/{scope}/{name}`. An `enabled` field here is a `400`.\n" +
        "- The agent's input values: `PUT /api/agents/{scope}/{name}/input-settings`.\n" +
        "- The version: a space does not choose one. It runs the latest published version.\n\n" +
        'A change is audited as `package.settings_updated`, with `after.level: "space"`.',
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                generation: NULLABLE_GENERATION,
                modelId: { type: ["string", "null"] },
                run_size: {
                  ...NULLABLE_RUN_SIZE,
                  description:
                    "Run size of the agent in this space. `null` clears it: the agent then inherits the organization's size, else the default size. A size above the instance's largest allowed one (`PLATFORM_RUN_LIMITS.max_run_size`) is a 400.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Updated placement",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpacePackage" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description: `The caller lacks the package type's \`configure\` grant in this space — for a skill, \`skills:write\`. ${ASSISTANT_DASHBOARD_ONLY}`,
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
      },
    },
    delete: {
      operationId: "deactivatePackage",
      tags: ["Space Packages"],
      summary: "Deactivate a package in this space",
      description:
        "Switches a package off in this space. It serves every package type, system packages included.\n\n" +
        "The package stays placed here with its settings (model, generation settings, input values), which come back when it is switched on again. To withdraw it from the space with its settings, use `DELETE /api/packages/{scope}/{name}/shares/{spaceId}`.\n\n" +
        "Its schedules in this space stay enabled: each one fails when it fires, until the package is switched on again.\n\n" +
        "**Refusals:**\n\n" +
        "- `400`: the integration serves the platform's own tools during a run, and is active in every space.\n" +
        "- `404`: there is nothing to switch off. The package is not placed here, or has no switch here and is not on without one.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "204": {
          description: "Switched off here, or already off. No audit entry when nothing changed.",
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/spaces/{id}/packages/{scope}/{name}/run-config": {
    get: {
      operationId: "getSpacePackageRunConfig",
      tags: ["Space Packages"],
      summary: "Get the resolved per-space run configuration",
      description:
        "The configuration this space applies when it runs the given agent: model, generation settings, run size and stored input (values and locked fields). It names no version: each launch chooses one with `version`, the latest published version by default. Requires `agents:read` in the space. `404 package_not_placed` for a package that is not an agent placed there.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Resolved run configuration",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["generation", "modelId", "run_size", "input"],
                properties: {
                  generation: NULLABLE_GENERATION,
                  modelId: { type: ["string", "null"] },
                  run_size: {
                    type: "string",
                    enum: [...RUN_SIZES],
                    description:
                      "The run size a launch gets: the size in force (the space's, else the organization's, else the default size), held under the instance's ceiling.",
                  },
                  input: {
                    type: "object",
                    allOf: [{ $ref: "#/components/schemas/AgentInputSettings" }],
                    description:
                      "Stored input layer for this space — the editor's values and the fields it locked. A locally executed run applies `values` under the caller's input and refuses a caller value naming a locked field.",
                  },
                },
              },
              example: {
                generation: { temperature: 0.2, reasoning_level: "high" },
                modelId: "claude-sonnet-4-6",
                run_size: "m",
                input: { values: { dry_run: true }, locked_fields: ["dry_run"] },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/spaces/{id}/roles": {
    get: {
      operationId: "listAssignableSpaceRoles",
      tags: ["Spaces"],
      summary: "List assignable space roles",
      description:
        "Returns presets and organization roles whose permissions are held by the caller in this space, and nothing the caller could not actually grant — a role reaching further than the caller does is omitted here, while the org catalogue `GET /api/roles` lists every bundle unfiltered. Requires space-members:invite, space-members:change-role, or space-settings:write.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XViewAs" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Assignable space roles",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: { $ref: "#/components/schemas/RoleObject" } },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },

  "/api/spaces/{id}/members": {
    get: {
      operationId: "listSpaceMembers",
      tags: ["Spaces"],
      summary: "List space members",
      description:
        'Everyone who actually reaches the space, not just everyone who was added: explicit rows, org owners/admins (`source: "org_role"`) and — in an `open` space — every org member (`source: "open_space"`).',
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XViewAs" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Space member list",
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
                    items: { $ref: "#/components/schemas/SpaceMemberObject" },
                  },
                  hasMore: {
                    type: "boolean",
                    description: "Whether more results exist beyond this page",
                  },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ViewAsRefused" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    post: {
      operationId: "addSpaceMember",
      tags: ["Spaces"],
      summary: "Add a space member",
      description:
        "Grant a user an explicit role in this space, limited to permissions held by the caller. Identify the user by exactly one of userId or email (trimmed and case-normalized). The user must already be an org member (404 otherwise). An existing explicit row is refused with 409 `space_member_exists`; use PATCH to change its role. Owners and admins are refused with 409 `redundant_space_role` — they already run every space. A `custom_role_id` must name a bundle of this organization (404 otherwise); a preset and a bundle are bounded the same way.",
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
              allOf: [
                { oneOf: [{ required: ["userId"] }, { required: ["email"] }] },
                { oneOf: [{ required: ["preset_role"] }, { required: ["custom_role_id"] }] },
              ],
              properties: {
                userId: { type: "string", minLength: 1 },
                email: { type: "string", format: "email" },
                preset_role: { type: "string", enum: [...SPACE_ROLE_PRESETS] },
                custom_role_id: { type: "string", pattern: SPACE_ROLE_ID_PATTERN },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Space member added",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpaceMemberAssignment" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The target is an owner/admin (`redundant_space_role`) or already has an explicit role (`space_member_exists`)",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },

  "/api/spaces/{id}/members/{userId}": {
    patch: {
      operationId: "updateSpaceMember",
      tags: ["Spaces"],
      summary: "Change a space member's role",
      description:
        "Change the role of an EXISTING explicit membership row (404 when there is none). Both ends are bounded by the caller: the new role may only grant permissions they hold, and the member's CURRENT role must be one they could have granted (403 otherwise) — including when changing their own role. A `custom_role_id` must name a bundle of this organization (404 otherwise).",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "userId", in: "path", required: true, schema: { type: "string" } },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              oneOf: SPACE_ROLE_REFERENCE_ONE_OF,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Space member role changed",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpaceMemberAssignment" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The target is an owner or admin — an explicit space role would grant nothing",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
    delete: {
      operationId: "removeSpaceMember",
      tags: ["Spaces"],
      summary: "Remove a space member",
      description:
        "Drop the explicit role. `access_after` says whether the member keeps implicit access (an `open` space) or loses the space entirely. Refused with 403 if the member's current role is one the caller could not have granted, or if removing the row would grant implicit permissions the caller does not hold. A personal space is refused with 409 `personal_space_has_no_members`: its owner's own role there is cleared with `DELETE /api/orgs/{orgId}/members/{userId}/personal-space-role`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "userId", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Space member removed",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SpaceMemberRemoval" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description: "The space is a personal space (`personal_space_has_no_members`)",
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
