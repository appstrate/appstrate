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
      home_space_id: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
      home_writable: true,
      home_deletable: true,
      access: { all_team_spaces: false, space_ids: [] },
      allowed_actions: ["set_axis", "choose_spaces"],
      active_by_default: false,
      used_by_agents: 0,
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
      home_space_id: null,
      home_writable: false,
      home_deletable: false,
      access: { all_team_spaces: false, space_ids: [] },
      allowed_actions: [],
      active_by_default: true,
      used_by_agents: 1,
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
        "Returns every package the organization can see (org-owned + system), grouped by type, each carrying its " +
        "`placements`: one entry per space the package is placed in and the caller reads, saying WHY it is there " +
        "(`via`: system, home, shared, organization) and whether that space runs it (`state`: active, inactive, none). " +
        "Graded by the caller: the spaces list and the placements include only the spaces whose own library " +
        "(`GET /api/spaces/{id}/library`) the caller reads — spaces it can enter and holds `spaces:read` in — " +
        "and each package type also requires that type's read permission in the space. So the response is the union " +
        "of those per-space libraries: an owner's or admin's whole map, a member's or guest's own spaces. A package " +
        "with no placement the caller reads is listed, with empty `placements`, when its home grants the caller " +
        "`<type>:share` and a team space read here could receive it. Delegated credentials (API keys, pinned to one " +
        "space) receive 403. Ephemeral packages are excluded. " +
        "Acting on the map is the same pair of doors as anywhere else: `POST /api/spaces/{id}/packages` " +
        "activates a package in a space — placing it there when the caller holds `<type>:share` " +
        "in its home — and `DELETE /api/spaces/{id}/packages/{scope}/{name}` deactivates it there.",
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
        "Accessible to readers of the target space. Every row carries its `placements`, narrowed to this space: a package homed here, holding a `space_packages` row here, or shipped with the platform, with `state` saying whether the space runs it — a placement switched off reads `inactive` and is switched on with `POST /api/spaces/{id}/packages` like any other activation. The rows also include what the caller could still PLACE here, so the listing never proposes a package that door would refuse: for a TEAM destination, a package whose home grants them the type's `share` permission (`allowed_actions` holds `choose_spaces`, since activating then places it); for a PERSONAL destination, nothing beyond what is already placed — placing into somebody's own space is somebody else's act. Such a candidate carries an EMPTY `placements` array. Each package type requires read permission in the target space. Activation remains subject to the target space's permissions, waived in the caller's own personal space. Personal spaces remain private and API keys remain pinned to their space.",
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
