// SPDX-License-Identifier: Apache-2.0

import { packageTypeValues, RUN_SIZES } from "@appstrate/db/schema";
import { SPACE_ROLE_PRESETS, SPACE_VISIBILITIES } from "@appstrate/core/permissions";
import { APPEARANCE_COLORS, ICON_MAX_LENGTH } from "@appstrate/core/appearance";
import { STD_RESPONSE_HEADERS, REQUEST_ID_ONLY_HEADERS } from "../headers.ts";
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
        "Create a new space for the organization. Spaces scope end-users and their sessions.",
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
        "List the spaces of the organization the caller reaches: the default space first, then personal spaces (the caller's own and, for an owner or admin, orphaned ones), then team spaces, each oldest first.",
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
        "Update space name, icon, colour, settings, visibility, default role or credential proxy switch. Merge semantics (RFC 7396): an absent field is left unchanged, `null` clears `icon` or `color`. Requires `space-settings:write` in THIS space (preset `admin`), not the org-level `spaces:write`. Changing the default role or opening a space requires the caller to hold every permission of the resulting default role (403 otherwise). Making the org's default space non-`open` is a 400. A personal space has no writable field: a body naming any field, `name` included, is a 409 `personal_space_immutable` (an empty body writes nothing and answers 200). Its stored name is fixed — clients label a personal space in their reader's own words — and it takes a team name only when converted (`POST /api/spaces/{id}/convert-to-team`).",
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
        "Delete a space and all associated end-users. The default space cannot be deleted; neither can a space with runs in progress (the delete cascade-drops `runs`, which would rip the rows out from under a live container), nor one that is the home of one or more packages (`packages.home_space_id`, the space whose `<type>:write` governs them): move those with `PUT /api/packages/{scope}/{name}/home` first. A personal space is not deletable here at all — it goes away through offboarding, once its owner has left the organization; a live personal space that is not the caller's own answers 404 rather than 409, and a delegated credential is never its owner (it carries its creator's authority, not their privacy), so it gets the 404 too.",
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
            "It is the organization's default space (`default_space_not_deletable`), runs are in progress in the space (`space_has_active_runs`), the space is the home of one or more packages (`space_homes_packages`; their ids are listed in the problem's `packages` extension), or it is a personal space the caller owns or administers as an orphan (`personal_space_not_deletable`).",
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
        "Turn an ORPHANED personal space — one whose owner has left the organization — into an ordinary team space: it stops belonging to them, the offboarding window (`orphaned_at`) is cleared, it takes the team `name` the body gives (its personal name is never shown, so there is none to keep), and its `visibility` stays `private`. This is what keeps what a departing member built, and the ONE way an administrator reaches what is inside a personal space; it is recorded in the audit log (`space.converted_to_team`, with `after.memberPinsCleared` when it purged member pins). The organization's admin pins and default connection sets the space sets none of come in force there with the effect their write has in a team space: the member pins they mask are deleted, and a pair the space's own governance would contradict is refused. A LIVE personal space is refused — an active member's private workspace is not administrable — and refused as a **404** to anybody but its owner, because a 409 there would confirm that the id is somebody's personal space. Requires the org-level `spaces:write` (owner or admin); delegated credentials are refused.",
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
            "The space is already a team space (`space_not_personal`), or it is the CALLER'S OWN personal space and its owner — them — is still in the organization (`personal_space_not_orphaned`). Somebody else's live personal space answers 404, not 409. `connection_additions_conflict`: an organization admin pin open to additions would come in force where a default is enforced, or an enforced organization default where an admin pin open to additions stands, for an agent active in the space; nothing is written.",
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
        "Run the offboarding routine on an orphaned personal space immediately, instead of waiting for the rest of the 30-day window: every package the space HOMES is either re-homed to the organization's default space (when another space holds it) or deleted (when it lived only there), and the space is then deleted with its runs, files and sessions. A live personal space that is not the caller's own answers **404**, never 409: confirming that an id is somebody's personal space is itself a disclosure. Requires the org-level `spaces:delete` (owner or admin); delegated credentials are refused. Recorded in the audit log (`space.swept`).",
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
            "Runs are in progress in the space (`space_has_active_runs`) — the sweep deletes the space, whose cascade drops `runs`, so it refuses for the same reason `DELETE` does and before it has emptied anything —, the space is a team space (`space_not_personal`), it is the caller's own personal space and they are still in the organization (`personal_space_not_orphaned`), or the organization has no default space to re-home the swept packages into (`organization_has_no_default_space`): a package the organization still runs elsewhere has to land somewhere, and the default space is where a package that belongs to no team lives. Give the organization a default space and re-run. Somebody else's live personal space answers 404.",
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
        "List the packages PLACED in this space — active and inactive alike — with their `enabled` flag and their model/proxy overrides. A row survives deactivation, so an inactive entry still carries the settings the space chose. Returns only package types the caller has permission to read, within the credential scope ceiling.",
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
        "Activate a package here — the ONE activation door, for every package type, for a personal space as for a team one. " +
        "Idempotent: a package that is already active answers `200` with the same body, and one that was switched off comes back with the per-space model, proxy and input settings it kept. " +
        "Where the package is PLACED here — homed in this space, holding a row here (`POST /api/packages/{scope}/{name}/shares` creates one), or a system package, placed everywhere — the row is switched on. " +
        "Where it is not, this call places it, but only for a caller holding the package type's `share` permission in the package's HOME space and only when the package has a published version (`409 package_has_no_version`) — `403` without the permission, `404` when the package id is not reachable at all. " +
        "Without that permission the call only switches on a row that exists, so a placement withdrawn while the call is in flight is refused with `404` rather than recreated. An API key never carries `share`, so it activates only what is already placed. " +
        "In the caller's OWN personal space the type's activation grant is not required: ownership is the authorization, which is how the owner switches back on a package they switched off there, an offered one included (an offer that reaches the space already activates the package). " +
        "A PERSONAL space has what is homed there, what the platform activates by default and what its owner's teams use (a package active in a team space where the owner may run agents and read it); it is placed nowhere, so a package it does not have is `404`, whatever the caller holds. " +
        "The placement carries no version: the package runs its latest published version, and its draft runs for whoever can write it. " +
        "Activating an AGENT activates nothing else: each integration it declares that is not active here is a `warnings[]` item of the response (`code: integration_not_active`, `required` saying whether a launch here is refused until it is activated, or starts without it) — activate it with this same call and its `packageId`, or leave the agent on without it.",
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
            "Already active here — nothing changed. A package the deployment switches on without any placement row (a system agent or skill, an integration bound to the runtime) was active before this call, so its first activation answers `200` too and writes no audit entry.",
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
            "The caller lacks the package type's activation grant in this space, or — for a package not yet placed here — its `share` permission in the package's home space.",
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The package has no published version to place (`package_has_no_version`). RFC 9457 problem+json.",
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
        "Get one of this space's package placements with its `enabled` flag and its model and proxy overrides.",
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
        "Update the model/proxy overrides and generation settings of a package PLACED in this space. Merge semantics (RFC 7396): an absent field is left unchanged, `null` clears a nullable one. Requires the package type's `configure` grant, personal space included: selecting a model spends the organization's budget. While the organization's level names a model and this space names none, generation settings come from the organization's level: sent here they are a 400 on `generation`, and a write of `modelId` or `generation` leaving this space naming no model clears the ones it stored. Until such a write, those this space stored before the organization named a model stay stored, ignored while it names one, and are in force again if it clears it. " +
        'A `proxyId` naming no proxy of the organization (or built-in one) and not `none` is a 404. Audited as `package.settings_updated` with `after.level: "space"`, `before` / `after` reduced to what changed. ' +
        "There is no `enabled` field: activating and deactivating are their own acts, on `POST /api/spaces/{id}/packages` and `DELETE /api/spaces/{id}/packages/{scope}/{name}`, where the placement rule and the placement that may have to be created with it are stated once. Sending it is a `400`. " +
        "There is no version field either: a placement carries no version — outside its home space a package runs its latest published version, and its draft runs for whoever can write it. The agent's stored input values are NOT settable here — use `PUT /api/agents/{scope}/{name}/input-settings`, which validates them against the manifest input schema.",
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
                proxyId: { type: ["string", "null"] },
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
          description:
            "The caller lacks the package type's `configure` grant in this space — for a skill, `skills:write`.",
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
        "Switch the package off here — every package type, system packages included: the placement row always outranks the deployment's default, so a switch that changes nothing is never rendered. The row and every setting on it — model, proxy, generation settings, stored input values — are KEPT, so activating it again restores them; only withdrawing the placement (`DELETE /api/packages/{scope}/{name}/shares/{spaceId}`) removes the row. A SYSTEM package with no row yet gets one saying `false`, which is what makes the opt-out survive the next run. `404` when the package has no row here and the deployment does not switch it on by default: there is nothing to switch off. `400` for a system integration bound to the runtime (it serves the run's own tools and stays active in every space).",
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
        "Returns the configuration applied when this space runs the given agent: model override, generation settings, proxy override, and the stored input layer (editor values plus locked fields). It carries no version — which bytes run is decided per launch by the `version` selector, defaulting to the latest published version. Used by the CLI to reproduce a UI run without stitching together three separate calls; the UI uses the same source for its run-from-space flow. 404 `package_not_placed` for a package that is not an agent placed in the space.",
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
                required: ["generation", "modelId", "proxyId", "run_size", "input"],
                properties: {
                  generation: NULLABLE_GENERATION,
                  modelId: { type: ["string", "null"] },
                  proxyId: { type: ["string", "null"] },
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
                proxyId: null,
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
