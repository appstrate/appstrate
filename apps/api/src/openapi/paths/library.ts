// SPDX-License-Identifier: Apache-2.0

import { packageTypeValues } from "@appstrate/db/schema";
import { STD_RESPONSE_HEADERS } from "../headers.ts";

/**
 * Library — the map of PLACEMENTS, in its two shapes.
 *
 * `GET /api/library` is the organization map: every package visible to the org
 * (org-owned + system) grouped by type, each carrying one `placements` entry
 * per space it is placed in and the caller reads.
 * `GET /api/spaces/{id}/library` is one space's view of the same, its
 * placements narrowed to that space and its rows widened to what the caller
 * could still put there in one click.
 *
 * There is no `shared` section in either: a package placed here and not yet
 * switched on is a placement with `state: "inactive"`, on the package's own row
 * and behind the same switch as every other space — one act, one control.
 */

/** The spaces the two listings project — identical in both shapes. */
const SPACES_SCHEMA = {
  type: "array",
  description:
    "Accessible spaces in the caller's organization, restricted to an API key's space. The default " +
    "space (if any) is listed first.",
  items: {
    type: "object",
    required: ["id", "name", "isDefault"],
    properties: {
      id: { type: "string", description: "Space id (`spc_…`)." },
      name: { type: "string" },
      isDefault: { type: "boolean" },
    },
  },
} as const;

/** The typed package matrix — identical in both shapes. */
const PACKAGES_SCHEMA = {
  type: "object",
  description: "Packages grouped by type. Every group is always present (possibly empty).",
  required: [...packageTypeValues],
  properties: {
    agent: { $ref: "#/components/schemas/LibraryPackageList" },
    skill: { $ref: "#/components/schemas/LibraryPackageList" },
    integration: { $ref: "#/components/schemas/LibraryPackageList" },
  },
} as const;

/** Shared example rows, so both listings show the same catalogue. */
const PACKAGES_EXAMPLE = {
  agent: [
    {
      id: "pkg_inbox_triage",
      type: "agent",
      source: "local",
      name: "Inbox Triage",
      description: "Sorts incoming Gmail threads into priority buckets.",
      icon: null,
      source_kind: null,
      message: { required: false, attachments: true },
      home_space_id: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
      home_writable: true,
      home_deletable: true,
      access: { all_team_spaces: false, space_ids: [] },
      allowed_actions: ["set_axis", "choose_spaces"],
      active_by_default: false,
      used_by_agents: 0,
      is_assistant: false,
      placements: [
        {
          space_id: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
          via: "home",
          state: "active",
          shared_by: null,
        },
        {
          space_id: "spc_7f0a2c4e-6b81-4d3f-9e57-c2a4b6d8e0f1",
          via: "shared",
          state: "inactive",
          shared_by: { user_id: "usr_1", name: "Alex" },
        },
      ],
      activation: [
        {
          spaceId: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
          activate: "allowed",
          deactivate: "allowed",
        },
        {
          spaceId: "spc_7f0a2c4e-6b81-4d3f-9e57-c2a4b6d8e0f1",
          activate: "allowed",
          deactivate: "forbidden",
        },
      ],
    },
  ],
  skill: [],
  integration: [
    {
      id: "pkg_gmail",
      type: "integration",
      source: "system",
      name: "Gmail",
      description: "Google Mail OAuth integration.",
      icon: "logos:google-gmail",
      source_kind: "none",
      message: null,
      home_space_id: null,
      home_writable: false,
      home_deletable: false,
      access: { all_team_spaces: false, space_ids: [] },
      allowed_actions: [],
      active_by_default: true,
      used_by_agents: 1,
      is_assistant: false,
      placements: [
        {
          space_id: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
          via: "system",
          state: "active",
          shared_by: null,
        },
        {
          space_id: "spc_7f0a2c4e-6b81-4d3f-9e57-c2a4b6d8e0f1",
          via: "system",
          state: "inactive",
          shared_by: null,
        },
      ],
      activation: [
        {
          spaceId: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
          activate: "allowed",
          deactivate: "allowed",
        },
        {
          spaceId: "spc_7f0a2c4e-6b81-4d3f-9e57-c2a4b6d8e0f1",
          activate: "forbidden",
          deactivate: "forbidden",
        },
      ],
    },
  ],
} as const;

const SPACES_EXAMPLE = [
  { id: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0", name: "Default", isDefault: true },
  { id: "spc_7f0a2c4e-6b81-4d3f-9e57-c2a4b6d8e0f1", name: "Staging", isDefault: false },
] as const;

const organizationLibraryPaths = {
  "/api/library": {
    get: {
      operationId: "getLibrary",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Library"],
      summary: "Organization library — the placement map, graded by caller",
      description:
        "Maps the packages of the organization and the system packages to the spaces that have them, grouped by package type. Each package carries its `placements`, one per space:\n\n" +
        "- `via`: why the space has it. `system`, `home`, `shared` with this space, or `organization`: offered to every team space, or, in a personal space, had through its owner's teams.\n" +
        "- `state`: whether the space runs it. `active`, `inactive` when it is switched off there, or `none` when the space has no switch for it and it is not on by default.\n\n" +
        "**What the caller sees.** The map joins the libraries of the spaces the caller may enter with `spaces:read` (`GET /api/spaces/{id}/library`), and in each space only the package types they may read. A package with an empty `placements` is one the caller may share, and that no space they see has yet. The caller's own assistant is among them, marked by `is_assistant`; nobody else's is. An API key or a third-party application's token is refused with `403`.\n\n" +
        "**To act on it**, switch a package on in a space with `POST /api/spaces/{id}/packages`, which shares it first when needed, and off with `DELETE /api/spaces/{id}/packages/{scope}/{name}`.",
      parameters: [
        // `/api/library` is org-scoped, not space-scoped — no X-Space-Id.
        { $ref: "#/components/parameters/XOrgId" },
      ],
      responses: {
        "200": {
          description: "Organization placement map.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "spaces", "packages"],
                properties: {
                  object: { type: "string", enum: ["library"] },
                  spaces: SPACES_SCHEMA,
                  packages: PACKAGES_SCHEMA,
                },
              },
              example: {
                object: "library",
                spaces: SPACES_EXAMPLE,
                packages: PACKAGES_EXAMPLE,
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
} as const;

export const libraryPaths = {
  ...organizationLibraryPaths,
  "/api/spaces/{id}/library": {
    get: {
      operationId: "getSpaceLibrary",
      tags: ["Library"],
      summary: "One space's placements, and what the caller could still place there",
      description:
        "Lists the packages of one space, grouped by package type, with those the caller could still add to it.\n\n" +
        "- A package the space has carries one entry in `placements`: `via` says why (`system`, `home`, `shared` or `organization`), and `state` whether it is switched on. Switch it on with `POST /api/spaces/{id}/packages`.\n" +
        "- A package the caller could add has an empty `placements`, and `choose_spaces` in its `allowed_actions`: they may share it from its home. A personal space never lists any, since nothing is shared with one.\n\n" +
        "The caller needs `spaces:read` in the space, and sees only the package types they may read there. Switching a package on takes the permission to activate its type in the space, except in their own personal space.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "This space's placement map, plus what the caller could still place here.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "spaces", "packages"],
                properties: {
                  object: { type: "string", enum: ["library"] },
                  spaces: SPACES_SCHEMA,
                  packages: PACKAGES_SCHEMA,
                },
              },
              example: {
                object: "library",
                spaces: SPACES_EXAMPLE,
                packages: PACKAGES_EXAMPLE,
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
} as const;
