// SPDX-License-Identifier: Apache-2.0

import {
  ETAG_RESPONSE_HEADERS,
  STD_RESPONSE_HEADERS,
  REQUEST_ID_ONLY_HEADERS,
} from "../headers.ts";
import { ORG_READ_REACH } from "../parameters.ts";
import { SKILL_ARCHIVE_MAX_SKILLS } from "@appstrate/core/skill-uri";

/** The body of `PUT …/access`: the access now in force and what the offer's activation warns of. */
const PACKAGE_ACCESS_CONTENT = {
  "application/json": {
    schema: { $ref: "#/components/schemas/PackageAccess" },
  },
};

/** Every door that creates an organization package under a caller-chosen id refuses the platform's scopes. */
const SCOPE_RESERVED_RULE =
  "A package id under a scope the platform owns — `@appstrate/` (system packages) or `@inline/` (inline runs' shadow packages) — answers `scope_reserved` (`param: manifest.name`); a system package itself is never created by an organization.";

/**
 * Shared tail of the three per-type list descriptions (skills / agents /
 * integrations) — only the leading noun differs.
 */
const listPackagesSharedDescription =
  "ACTIVE in the current space (`X-Space-Id`) — the set it can launch: a system " +
  "package, or one placed here (homed here, or holding a row here) and switched on. A " +
  "package placed here and switched OFF is NOT on it — that is " +
  "the space library's subject (`GET /api/spaces/{id}/library`), which names " +
  "each placement's origin and state and carries the switch that activates it. For " +
  "the organization-wide map of placements, use `GET /api/library`.";

/** The 409 both import routes answer: a problem naming what the import would overwrite. */
const importConflictProblem = {
  allOf: [
    { $ref: "#/components/schemas/ProblemDetail" },
    {
      type: "object",
      properties: {
        packageId: { type: "string", description: "The existing package the import targets." },
        active_version: {
          type: ["string", "null"],
          description:
            "`draft_overwrite` only: the version the unpublished draft declares, `null` when it declares none.",
        },
        version: {
          type: "string",
          description:
            "The published version of the same number whose content differs: always on `integrity_mismatch`, and on `draft_overwrite` when the import would replace it too.",
        },
      },
    },
  ],
} as const;

/**
 * The `?version` selector of the two generic package detail routes (skill /
 * integration), and the two answers that come with it.
 *
 * ONE wording for the three, because it is ONE rule — the same rule the agent
 * detail and the file explorer apply, from the same two functions
 * (`assertDraftSelectorAllowed` + `defaultDefinitionSelector`). Spelling it
 * three times is how the Content tab and the Files tab of the same package
 * came to answer "which definition am I looking at" differently.
 */
const PACKAGE_DETAIL_VERSION_PARAM = {
  name: "version",
  in: "query",
  required: false,
  schema: { type: "string" },
  description:
    "Which definition to project into `content`, `manifest` and the fields derived from them. OMITTED reads the one that EXISTS for this caller — the author's live draft when they may WRITE the package, the `latest` published version otherwise, and the draft again when nothing is published yet, because reading a definition is not running it and a package the listing shows must have a page. The response's `definition` says which of the two answered. An EXPLICIT `draft` is an author's act and is reserved to callers who may write the package: `403 draft_not_writable` otherwise. Any other value is resolved as a version spec (exact version, dist-tag, or semver range). A system package ships its definition with the platform, so every selector but the named `draft` reads the same stored tree.",
} as const;

/**
 * The refusals of a detail GET once {@link PACKAGE_DETAIL_VERSION_PARAM} is on
 * it: the `403` gains `draft_not_writable`, the `404` covers a version spec
 * that resolves to nothing, and the `422` a published archive that cannot be
 * read — either at all, or without the entry the type REQUIRES — the same
 * answer every run door and version restore give for that archive.
 */
const PACKAGE_DETAIL_DEFINITION_RESPONSES = {
  "403": {
    $ref: "#/components/responses/Forbidden",
    description:
      "The credential's scopes lack the package type's `read`, or `draft_not_writable` when `version=draft` is named by a caller who cannot WRITE the package.",
  },
  "404": {
    $ref: "#/components/responses/NotFound",
    description:
      "No package with this id that the caller reads in a space where it is placed (an unknown id answers the same), or a version spec that resolves to nothing.",
  },
  "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
} as const;

/**
 * The read rule of every door handing over a package's content (RBAC spec §6.8):
 * one sentence for the detail, versions, files, download and fork-source doors.
 */
const PACKAGE_CONTENT_READ_RULE =
  " **Read where the package is placed** (RBAC spec §6.8): the caller must hold the package type's `read` in a space where the package is placed (its home, a space it is shared with or reaches, any space for a system package), whichever space `X-Space-Id` names; the request's space never authorizes the read. A credential pinned to one space, or bound to a set of spaces, reads from the space it entered only.";

/** The per-space part of a detail (skill / integration): what the request's space decides. */
const PACKAGE_DETAIL_PROJECTION =
  " `availability` describes the space `X-Space-Id` names, `null` when the package is not placed there, absent when the caller lacks the type's `read` there.";

/**
 * The refusals of a content door whose path names no type (files, file content, download, fork): the
 * declared guard asks for SOME package read, and a ceiling lacking the row's own type answers 404,
 * since naming the type would confirm the package.
 */
const ROOT_CONTENT_READ_RESPONSES = {
  "404": {
    $ref: "#/components/responses/NotFound",
    description:
      "No package with this id that the caller reads in a space where it is placed, including when the credential's scopes lack this package's type `read`; an unknown id answers the same.",
  },
} as const;

/** The refusals of a content door: 404 for an unreadable package, 403 for a credential's scopes only. */
const PACKAGE_CONTENT_READ_RESPONSES = {
  "403": {
    $ref: "#/components/responses/Forbidden",
    description: "The credential's scopes lack the package type's `read`.",
  },
  "404": {
    $ref: "#/components/responses/NotFound",
    description:
      "No package with this id that the caller reads in a space where it is placed; an unknown id answers the same.",
  },
} as const;

// ─────────────────────────────────────────────────────────────────────────────
// Mutation response schemas
//
// Mutating package endpoints return the affected resource BARE — the exact
// shape of the corresponding GET detail, `$ref`'d directly. No operation
// envelope: fork provenance (`forked_from`) is resource state and lives INSIDE the
// detail DTOs; the draft version is the response's `ETag` header.
// ─────────────────────────────────────────────────────────────────────────────

/** `POST /packages/{type}` → the created package resource, bare. */
function packageCreateResponseSchema(detailRef: string) {
  return {
    $ref: detailRef,
    description:
      "The created package resource — same shape as its GET detail. Its `ETag` header is the draft version to send in `If-Match` on the next update. No follow-up GET needed.",
  };
}

/** `PATCH /packages/{type}/...` → the updated package resource, bare. */
function packageUpdateResponseSchema(detailRef: string) {
  return {
    $ref: detailRef,
    description:
      "The updated package resource — same shape as its GET detail. Its `ETag` header is the draft's NEW version — send it in `If-Match` on the next edit. No follow-up GET needed.",
  };
}

/**
 * An agent receives no platform tool it does not select (#2125). Stated on the authoring
 * operations because their response is the bare resource (#657), which carries no warning.
 */
const AGENT_PROGRESS_TOOL_RULE =
  " An agent receives no tool of the `@appstrate/platform` integration (`log`, `note`, `pin`, …) " +
  "unless its manifest declares that integration: declared with no `tools` selection it gets the " +
  "integration's `default_tools`, `log` included; a selection without `log` leaves the agent unable " +
  "to write its own progress entries, whatever the prompt asks: the journal of its runs shows only " +
  "its messages and tool calls. An import of such an agent answers a warning.";

/**
 * How an agent holds a conversation: nothing in the manifest's own schema says that a turn is a
 * run, nor that `output` takes the place of the agent's reply.
 */
const AGENT_CONVERSATION_RULE =
  " An agent people talk to, over several messages, answers one message per run: its " +
  "`input.schema` requires a string `message`, what the user says, and it declares no `output`, so " +
  "that the last message of the run, as text, is its reply. Each following message is a new run " +
  "launched with `previous_response_id`, the id of the run before: it already holds the whole " +
  "conversation, so neither the input nor the reply carries earlier answers or a progress state. " +
  "To read documents given during the conversation, the agent declares, besides `message`, exactly " +
  "one file field, optional (`format: uri` with a `contentMediaType`), or an array of them to take " +
  "several at once.";

/** `GET /packages/{type}/.../versions` → the standard list envelope of versions. */
function versionListResponseSchema() {
  return {
    type: "object",
    required: ["object", "data", "hasMore"],
    properties: {
      object: { type: "string", enum: ["list"] },
      data: { type: "array", items: { $ref: "#/components/schemas/AgentVersion" } },
      hasMore: { type: "boolean" },
    },
  };
}

/** `POST /packages/{type}/.../versions` → the created version resource, bare. */
function versionCreateResponseSchema() {
  return {
    $ref: "#/components/schemas/PackageVersionDetail",
    description:
      "The created version resource — same shape as the GET version detail (manifest, integrity, dist_tags, …). `id` (version row id) and `version` are part of the resource. No follow-up GET needed.",
  };
}

/**
 * `POST /packages/.../versions/{v}/restore` → the updated PACKAGE resource,
 * bare. A restore mutates the package draft, so the response is the package
 * detail (not the version detail): the restored version is reflected in the
 * resource's `version` / `manifest` / `content`, and its `ETag` is the draft's
 * NEW version.
 */
function versionRestoreResponseSchema(detailRef: string) {
  return {
    $ref: detailRef,
    description:
      "The updated package resource after the restore — same shape as the package GET detail. The restored version is reflected in `version` / `manifest` / `content`, and its `ETag` header is the draft's NEW version — send it in `If-Match` on the next draft edit.",
  };
}

/**
 * The authority sentence EVERY mutation of an EXISTING package carries — five
 * verbs (draft update, delete, version create, version restore, version delete)
 * times three types, fifteen descriptions off ONE definition. Same reason
 * `PACKAGE_HOME_PROPERTIES` (`../schemas.ts`) is one object rather than three
 * copies: the rule is single (`packages.home_space_id`, RBAC spec §6.9) and
 * hand-copied prose drifts the moment it changes. It answered nothing at all
 * before — a reader could not tell from these descriptions that the space in
 * `X-Space-Id` is not what authorizes them.
 */
const PACKAGE_MUTATION_AUTHORITY =
  " **Authority is the package's HOME space** (`packages.home_space_id`, RBAC spec §6.9): this route requires the package type's `write` (`delete` for a delete) THERE and nowhere else — not in the space the request is made from, which merely consumes a placement and has no say over the draft, the versions or the identity. Every package of the organization has a home; one that belongs to no team is homed in the organization's default space, which owners and admins reach like any other. An id the caller cannot READ at all answers 404 rather than 403, so this is not an existence oracle. Move the home with `PUT /api/packages/{scope}/{name}/home`.";

const OWNER_ACCESS_ACTIVATION_SEQUENCE =
  " **Changing owner, access and activations together.** No single call writes them; each step below is its own transaction, sent in this order (the dashboard's « Accès » dialog does exactly this): " +
  "(1) when the owner changes, `PUT /api/packages/{scope}/{name}/home`, then re-read the package (its library entry, `GET /api/library`): the move switches the package on in its new home and keeps or withdraws the previous one (`keep_in_previous_home`), so what is left to write is planned on that new state; " +
  "(2) `PUT /api/packages/{scope}/{name}/access` with the complete access, `X-Space-Id` naming the home as it now stands; " +
  "(3) one space at a time, each switch that still differs and that step 2 did not settle: `POST /api/spaces/{id}/packages` to switch the package on, `DELETE /api/spaces/{id}/packages/{scope}/{name}` to switch it off, or, for a caller without the type's `share` in the home, `DELETE /api/packages/{scope}/{name}/shares/{spaceId}` to withdraw it from a space. " +
  "A refused step leaves every step answered before it in force: nothing is rolled back, and the steps after it are not sent. Re-read the package and plan the remaining steps on what it now holds, then send them in the same order. Replaying a step whose effect already stands is harmless (the same access writes nothing, a switch-on of an active package answers `200`, a switch-off of a placement already off `204`), except a withdrawal from, or a switch-off in, a space the package no longer holds, which answers `404`. A `409 package_has_no_version` at step 2 or 3 is resolved by publishing a version, then resuming.";

const UPDATED_MANIFEST_DESCRIPTION =
  "When sent, the complete manifest: it replaces the draft's. Its `name` must stay the package's " +
  "id (`400` otherwise). Omitted, the stored manifest is kept.";

const fileOperationsProperty = {
  type: "array",
  minItems: 1,
  items: { $ref: "#/components/schemas/PackageFileWriteOperation" },
  description:
    "Ordered file edits saved with the manifest. On creation they are validated before creating the package and included in its initial version. Updates are guarded by the same `If-Match` as the manifest; a stale draft returns 412 without applying the batch. manifest.json is edited through manifest; required content cannot be deleted or moved. Executable file edits validate bundle references. There is no cap on the number of operations, so a whole working folder can be written in one atomic request: the bounds are bytes — the global request body limit (`API_BODY_LIMIT_BYTES`), 1 MiB per written file (`413 file_too_large`), and 50 MB / 10,000 entries for the resulting tree (`413 tree_too_large`). Legacy content, when supplied, is applied before operations.",
} as const;

/** `?type=` on the three import doors: refuse an archive of another package type before writing. */
const importTypeParameter = {
  name: "type",
  in: "query",
  required: false,
  description:
    "The package type the import is made for. When set, an archive whose package (for a bundle, its root) is another type is refused with 400 `unexpected_package_type` before anything is written.",
  schema: { type: "string", enum: ["agent", "skill", "integration"] },
} as const;

const skillEntrySchema = {
  type: "object",
  description:
    "A skill as the MCP Skills extension (SEP-2640) serves it: the entry of `skills/list` and " +
    "`skills/get`.",
  properties: {
    uri: {
      type: "string",
      description:
        "`skill://` URI of the skill's `SKILL.md`: " +
        "`skill://<spaceId>/<scope>/<package-name>/<name>/SKILL.md` for the published " +
        "definition, `<package-name>@draft` in place of `<package-name>` for the draft.",
    },
    frontmatter: {
      type: "object",
      description:
        "The YAML frontmatter of the served `SKILL.md`, verbatim. `metadata.version` is the " +
        "package version: the semver of a published definition; a draft has none.",
      properties: { name: { type: "string" }, description: { type: "string" } },
      required: ["name", "description"],
      additionalProperties: true,
    },
    resources: {
      type: "array",
      description: "Every file of the skill, `SKILL.md` included.",
      items: {
        type: "object",
        properties: {
          uri: { type: "string", description: "`skill://` URI of the file." },
          digest: {
            type: "string",
            description: "`sha256:<hex>` of the bytes `resources/read` serves for `uri`.",
          },
          size: { type: "integer", description: "Size of the file in bytes." },
        },
        required: ["uri", "digest", "size"],
      },
    },
    _meta: {
      type: "object",
      description:
        "Present on a draft's entry only: `dev.appstrate/lock_version` is the `lock_version` of " +
        "the draft whose files `resources` describes.",
      properties: { "dev.appstrate/lock_version": { type: "integer" } },
      required: ["dev.appstrate/lock_version"],
    },
  },
  required: ["uri", "frontmatter", "resources"],
} as const;

const SERVED_SKILLS_DESCRIPTION =
  "Serves `appstrate code sync` and reflects the MCP Skills extension (SEP-2640) of the MCP " +
  "endpoint: same server function, same entries, same bytes, for the space `X-Space-Id` names. " +
  "Requires `skills:read` in that space. Rate-limited to 50 requests/minute.";

const servedSkillErrors = {
  "422": { $ref: "#/components/responses/PackageArchiveUnreadable" },
  "400": { $ref: "#/components/responses/ValidationError" },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
  "429": { $ref: "#/components/responses/RateLimited" },
} as const;

/** The responses of both skill indexes: one space's, and the one spanning spaces. */
const skillListResponses = {
  "200": {
    description: "Skill list",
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
              items: { $ref: "#/components/schemas/OrgPackageItem" },
            },
            hasMore: { type: "boolean" },
          },
        },
        example: {
          object: "list",
          hasMore: false,
          data: [
            {
              id: "@acme/summarize",
              space_ids: ["spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0"],
              name: "Summarize",
              description: "Summarizes long text into key points",
              icon: "lucide:file-text",
              keywords: ["summary", "text"],
              source: "local",
              version: "1.0.0",
              created_by: "usr_cm3abc123",
              used_by_agents: 2,
              auto_installed: false,
              forked_from: null,
              home_space_id: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
              home_writable: true,
              home_deletable: true,
              home_shareable: true,
              createdAt: "2026-01-10T08:00:00Z",
              updatedAt: "2026-01-10T08:00:00Z",
            },
          ],
        },
      },
    },
  },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
};

/** The responses of both integration package indexes: one space's, and the one spanning spaces. */
const integrationPackageListResponses = {
  "200": {
    description: "Integration package list",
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
              items: { $ref: "#/components/schemas/IntegrationIndexItem" },
            },
            hasMore: { type: "boolean" },
          },
        },
      },
    },
  },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
};

/**
 * The description of a package index spanning the spaces of an organization;
 * `noun` names the type, `permission` its read grant.
 */
function orgPackageIndexDescription(noun: string, single: string, permission: string): string {
  return (
    `Read-only index of the ${noun} of every space of the organization where the caller holds \`${permission}\`: the rows of \`${single}\`, one row per package ACTIVE in at least one of those spaces, in the order of the single-space index (newest first, then by id). ` +
    "`space_ids` names those spaces (map them to names with `GET /api/spaces`), the package's home first when it is one of them, then in the order of `GET /api/spaces`. `home_space_id` and the `home_*` flags follow the caller's role in the package's home, as on the single-space index. A caller who reads this type in no space gets an empty list. An unknown query parameter is rejected with `400`. " +
    ORG_READ_REACH
  );
}

export const packagesPaths = {
  "/api/orgs/{orgId}/packages/skills": {
    get: {
      operationId: "listOrgSkills",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Packages"],
      summary: "List skills across the organization's spaces",
      description: orgPackageIndexDescription("skills", "GET /api/packages/skills", "skills:read"),
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }],
      responses: {
        ...skillListResponses,
        "400": { $ref: "#/components/responses/ValidationError" },
      },
    },
  },
  "/api/orgs/{orgId}/packages/integrations": {
    get: {
      operationId: "listOrgIntegrationPackages",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Packages"],
      summary: "List integration packages across the organization's spaces",
      description: orgPackageIndexDescription(
        "integration packages",
        "GET /api/packages/integrations",
        "integrations:read",
      ),
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }],
      responses: {
        ...integrationPackageListResponses,
        "400": { $ref: "#/components/responses/ValidationError" },
      },
    },
  },
  "/api/packages/import-bundle": {
    post: {
      operationId: "importBundle",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Packages"],
      summary: "Import a multi-package .afps-bundle",
      description:
        "Import a multi-package `.afps-bundle` archive (exported via `GET /api/agents/:scope/:name/bundle`). Also accepts a raw `.afps` archive, which is promoted to a bundle-of-one by resolving its transitive dependencies against the org registry. Every embedded package is registered in the org (or reused if a byte-identical version already exists), and the root is activated in the current space. Rate-limited to 10 requests/minute. Returns 409 with a `bundle_conflict` code if any embedded package conflicts with an existing one (same identity, different bytes, or owned by another org).",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        importTypeParameter,
      ],
      requestBody: {
        required: true,
        content: {
          "multipart/form-data": {
            schema: {
              type: "object",
              required: ["file"],
              properties: {
                file: {
                  type: "string",
                  format: "binary",
                  description:
                    "`.afps-bundle` (preferred), `.afps`, or `.zip` archive — detected automatically via the bundle.json marker.",
                },
              },
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Bundle imported",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              // CASING: this import-result envelope is snake_case throughout
              // (`root_package_id`, `root_version`, `imported[].version_id`),
              // matching the runtime serializer. `version_id`/`root_package_id`
              // therefore DIVERGE from the universal *Id camelCase carve-out used
              // by request-body `packageId` — a documented, intentional
              // divergence kept because spec==runtime is the hard invariant.
              schema: {
                type: "object",
                required: [
                  "imported",
                  "root_active",
                  "root_package_id",
                  "root_version",
                  "root_type",
                  "warnings",
                ],
                properties: {
                  imported: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["identity", "status"],
                      properties: {
                        identity: {
                          type: "string",
                          description: "Bundle package identity (@scope/name@version)",
                        },
                        status: {
                          type: "string",
                          enum: ["inserted", "reused"],
                          description:
                            "`inserted` means the version is new; `reused` means the version already existed with matching integrity.",
                        },
                        version_id: {
                          type: ["integer", "null"],
                          description: "DB row id for the version; null for system packages.",
                        },
                        type: {
                          type: "string",
                          description:
                            "Package type (agent, skill, integration). Present on `inserted` entries only.",
                        },
                      },
                    },
                  },
                  root_active: {
                    type: "boolean",
                    description:
                      "Whether the root package is ACTIVE in the calling space after the import. False when the root lives in another space and the caller may not place it outside that home — the import still landed every package it carried.",
                  },
                  root_package_id: { type: "string" },
                  root_version: { type: "string" },
                  root_type: {
                    type: "string",
                    enum: ["agent", "skill", "integration"],
                    description: "The root package's type.",
                  },
                  warnings: {
                    type: "array",
                    items: { type: "string" },
                    description:
                      "Non-blocking import-time warnings — e.g. `_meta` soft-fails, a retired AFPS 1.x `dependencies` key, or an agent `timeout` above this deployment's ceiling — and, when `root_active` and the root is an agent, one per integration it declares that is not active in this space, in the `integration_not_active` wording of `POST /api/spaces/{id}/packages`' `warnings[]` (a launch here is refused until a required one is activated). Empty when nothing is degraded.",
                  },
                },
              },
            },
          },
        },
        "400": {
          description:
            "Validation error. RFC 9457 problem+json with `code` one of `validation_failed`, `invalid_request` (including a circular dependency), or `unexpected_package_type` (the root is not the `type` asked for). A skill whose SKILL.md violates AFPS §3.3 answers `validation_failed` with the offending rule as the first `errors[]` entry's `code`; for a bundle the rule applies to the ROOT package only, never to a carried dependency copy." +
            " " +
            SCOPE_RESERVED_RULE,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "409": {
          description:
            "One or more embedded packages collide with existing ones (same identity + different integrity, or owned by another org): `bundle_conflict`. A root whose version is new but lower than the highest published one: `version_not_higher` (a dependency in that case is left as the org has it, with a warning).",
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
  "/api/packages/import": {
    post: {
      operationId: "importPackage",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Packages"],
      summary: "Import a package from ZIP",
      description:
        "Import a package (agent, skill, or integration) from a ZIP file. The ZIP must contain a valid manifest.json. The package scope does not need to match your organization; imported packages are owned by your org and remain editable regardless of their scope name. Rate-limited to 10 requests/minute. Returns 409 if the target package has unpublished draft changes — re-submit with ?force=true to overwrite.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        importTypeParameter,
        {
          name: "force",
          in: "query",
          required: false,
          description:
            "Skip draft overwrite protection. Set to true to overwrite a package with unpublished changes.",
          schema: { type: "boolean" },
        },
      ],
      requestBody: {
        required: true,
        content: {
          "multipart/form-data": {
            schema: {
              type: "object",
              required: ["file"],
              properties: {
                file: {
                  type: "string",
                  format: "binary",
                  description: "ZIP file containing the package",
                },
              },
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Package imported",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["packageId", "type"],
                properties: {
                  packageId: { type: "string", description: "The imported package ID" },
                  type: {
                    type: "string",
                    description: "Package type (agent/skill/integration)",
                  },
                  version: {
                    type: "string",
                    description:
                      "Imported manifest version (semver). Omitted when the manifest carries no version field.",
                  },
                  warnings: {
                    type: "array",
                    items: { type: "string" },
                    description:
                      "Non-blocking import-time warnings — e.g. `_meta` soft-fails or an agent `timeout` above this deployment's ceiling — and, for an agent switched on in this space, one per integration it declares that is not active there, in the `integration_not_active` wording of `POST /api/spaces/{id}/packages`' `warnings[]` (a launch here is refused until a required one is activated). Present only when warnings were emitted.",
                  },
                },
              },
              example: { packageId: "@acme/email-sorter", type: "agent", version: "1.0.0" },
            },
          },
        },
        "400": {
          description:
            "Validation error. RFC 9457 problem+json with `code` one of `validation_failed`, `invalid_request` (including a circular dependency), `type_mismatch` (existing package has a different type), `unexpected_package_type` (the archive is not the `type` asked for), or a ZIP parse code (e.g. `missing_manifest`). A skill whose SKILL.md violates AFPS §3.3 answers `validation_failed` with the offending rule as the first `errors[]` entry's `code`; for a bundle the rule applies to the ROOT package only, never to a carried dependency copy." +
            " " +
            SCOPE_RESERVED_RULE,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "409": {
          description:
            "Package has unpublished draft changes that would be overwritten, the version exists with different content, a skill already exists with identical content, the version is new but lower than the highest published one, or the identifier is taken (a system package, or a package owned by another organization). RFC 9457 problem+json with `code` one of `draft_overwrite`, `integrity_mismatch`, `skill_unchanged`, `version_not_higher`, or `name_collision`. `version_not_higher` has no override and is answered before the two overwrite checks: bump the version in the manifest. The first two name what `force=true` would overwrite: `packageId`, plus `active_version` (`draft_overwrite`) and `version` (`integrity_mismatch`, and `draft_overwrite` when a published version of that number also differs — one forced import overwrites both).",
          content: {
            "application/problem+json": {
              schema: importConflictProblem,
            },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/packages/import-github": {
    post: {
      operationId: "importPackageFromGithub",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Packages"],
      summary: "Import a package from a GitHub URL",
      description:
        "Import a package (agent, skill, or integration) from a public GitHub repository URL. The URL must point to a directory containing a valid manifest.json. The package scope does not need to match your organization; imported packages are owned by your org and remain editable regardless of their scope name. Rate-limited to 10 requests/minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        importTypeParameter,
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["url"],
              properties: {
                url: {
                  type: "string",
                  description:
                    "GitHub URL pointing to a repository or subdirectory (e.g. https://github.com/owner/repo/tree/main/path)",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Package imported",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["packageId", "type"],
                properties: {
                  packageId: { type: "string", description: "The imported package ID" },
                  type: {
                    type: "string",
                    description: "Package type (agent/skill/integration)",
                  },
                  version: {
                    type: "string",
                    description:
                      "Imported manifest version (semver). Omitted when the manifest carries no version field.",
                  },
                  warnings: {
                    type: "array",
                    items: { type: "string" },
                    description:
                      "Non-blocking import-time warnings — e.g. `_meta` soft-fails or an agent `timeout` above this deployment's ceiling — and, for an agent switched on in this space, one per integration it declares that is not active there, in the `integration_not_active` wording of `POST /api/spaces/{id}/packages`' `warnings[]` (a launch here is refused until a required one is activated). Present only when warnings were emitted.",
                  },
                },
              },
            },
          },
        },
        "400": {
          description:
            "Validation error or GitHub import error (invalid URL, repo too large, rate limited, etc.) or a refusal of the fetched package. RFC 9457 problem+json. `code` is a GitHub-fetch code (`INVALID_URL`, `NOT_FOUND`, `RATE_LIMITED`, `GITHUB_ERROR`, `REPO_TOO_LARGE`, `EMPTY_PATH`, `TOO_MANY_FILES`, `TOO_LARGE`, `FILE_TOO_LARGE`, `DOWNLOAD_FAILED`), a validation code (`validation_failed`, `invalid_request`), or an import code (`type_mismatch`, `unexpected_package_type`). A skill whose SKILL.md violates AFPS §3.3 answers `validation_failed` with the offending rule as the first `errors[]` entry's `code`; for a bundle the rule applies to the ROOT package only, never to a carried dependency copy." +
            " " +
            SCOPE_RESERVED_RULE,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "409": {
          description:
            "Package has unpublished draft changes that would be overwritten, the version exists with different content, a skill already exists with identical content, the version is new but lower than the highest published one, or the identifier is taken (a system package, or a package owned by another organization). RFC 9457 problem+json with `code` one of `draft_overwrite`, `integrity_mismatch`, `skill_unchanged`, `version_not_higher`, or `name_collision`. `version_not_higher` has no override and is answered before the two overwrite checks: bump the version in the manifest. The first two name what the import would overwrite: `packageId`, plus `active_version` (`draft_overwrite`) and `version` (`integrity_mismatch`, and `draft_overwrite` when a published version of that number also differs). This operation has no force option: publish or discard the draft changes, or bump the version in the source manifest, then import again.",
          content: {
            "application/problem+json": {
              schema: importConflictProblem,
            },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/packages/{scope}/{name}/files": {
    get: {
      operationId: "listPackageFiles",
      tags: ["Packages"],
      summary: "List the files in a package artifact",
      description:
        "Flat index of every file in the package artifact — one entry per real file, sorted by `path`; " +
        "directories are not synthesized. Text files up to 1 MiB carry their full content in `inline` " +
        "while the response's cumulative inline budget lasts; `inline` is never a truncated prefix, so an " +
        "entry without it must be fetched from `GET /api/packages/{scope}/{name}/files/content`. " +
        "Read-only. Rate-limited to 50 requests/minute." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "version",
          in: "query",
          required: false,
          schema: { type: "string" },
          description:
            "Which definition to read. OMITTED reads the one that exists for this caller — the author's live draft (the stored artifact overlaid with the authoritative `manifest.json` / primary content from the database) when they may WRITE the package, the `latest` published version otherwise, and the draft again when nothing is published yet. An EXPLICIT `draft` is an author's act and is reserved to callers who may write the package: `403 draft_not_writable` otherwise. Any other value is resolved as a version spec (exact version, dist-tag, or semver range) and returns exactly the published bytes, with no overlay. A system package ships its definition with the platform and has no published versions, so every selector but the named `draft` reads the same stored tree — nobody writes a platform-shipped package, so `?version=draft` answers `403 draft_not_writable` there like anywhere else.",
        },
        {
          name: "If-None-Match",
          in: "header",
          required: false,
          description: "Entity-tag of a cached copy. A match yields `304 Not Modified`.",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "File index",
          headers: {
            ...STD_RESPONSE_HEADERS,
            ETag: {
              description:
                'Strong entity-tag of this index representation (`"i-…"`), derived from the version artifact\'s integrity hash or from a content digest of the overlaid draft. It never matches a `files/content` tag.',
              schema: { type: "string" },
            },
            "Cache-Control": {
              description:
                "Always `private, no-cache`, for every selector — draft, exact version pin, dist-tag, semver range. Always `private`: the response is tenant-scoped. Never a fresh window and never `immutable`: this index is RBAC-gated, and a copy the browser may serve without contacting the server would outlive a revoked `<type>:read`, an org removal, or a placement withdrawn. `no-cache` still permits the `304` round-trip, which a version pin answers from a single database read.",
              schema: { type: "string" },
            },
            Vary: {
              description:
                "Always `X-Org-Id`: the organization decides which package the id names, so a cache must not reuse this body across organizations. The request's space decides neither access nor the body; every reuse revalidates (`no-cache`), which re-runs the read.",
              schema: { type: "string" },
            },
          },
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PackageFileIndex" },
            },
          },
        },
        "304": {
          description: "Cached copy is still current (`If-None-Match` matched). No body.",
          headers: {
            ETag: {
              description: "Strong entity-tag of this index representation.",
              schema: { type: "string" },
            },
            "Cache-Control": {
              description: "Always `private, no-cache`, as on the `200`.",
              schema: { type: "string" },
            },
            Vary: {
              description: "Always `X-Org-Id`, as on the `200`.",
              schema: { type: "string" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scopes hold no package type's `read`, or `draft_not_writable` when `?version=draft` is asked by a caller who cannot WRITE the package.",
        },
        "404": ROOT_CONTENT_READ_RESPONSES["404"],
        "422": { $ref: "#/components/responses/PackageArchiveUnreadable" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "500": {
          description:
            "The artifact could not be read: integrity/signature verification failed (`INTEGRITY_MISMATCH`), or the stored bytes are not a readable ZIP. RFC 9457 problem+json.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/{scope}/{name}/files/content": {
    get: {
      operationId: "getPackageFileContent",
      tags: ["Packages"],
      summary: "Download one file from a package artifact",
      description:
        "Raw bytes of a single file from the package artifact — the fetch path for both preview and " +
        "download. Always served as `application/octet-stream` with `nosniff` and `attachment`: package " +
        "bytes are author-controlled and must never be rendered or executed in the platform origin. " +
        "`path` must match an entry returned by `GET /api/packages/{scope}/{name}/files` exactly; " +
        "anything else is a `404`. Read-only. Rate-limited to 50 requests/minute." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "path",
          in: "query",
          required: true,
          schema: { type: "string" },
          description: "Exact `path` of an entry from the file index.",
        },
        {
          name: "version",
          in: "query",
          required: false,
          schema: { type: "string" },
          description:
            "Which definition to read from — same resolution as the file index: omitted picks the draft for a caller who may WRITE the package and the `latest` published version otherwise (the draft again when nothing is published), an explicit `draft` answers `403 draft_not_writable` to a caller who may not write it, and any other value is an exact version, dist-tag, or semver range.",
        },
        {
          name: "If-None-Match",
          in: "header",
          required: false,
          description: "Entity-tag of a cached copy. A match yields `304 Not Modified`.",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "Raw file bytes",
          headers: {
            ...STD_RESPONSE_HEADERS,
            ETag: {
              description:
                'Strong entity-tag of THIS FILE (`"f-…"`), folding in both the snapshot identity and the `path`. Per RFC 9110 §8.8.1 it identifies one representation: a tag obtained for another `path`, or from the file index, will not match.',
              schema: { type: "string" },
            },
            "Cache-Control": {
              description:
                "Always `private, no-cache`, for every selector — draft, exact version pin, dist-tag, semver range. Never a fresh window and never `immutable`: these bytes are RBAC-gated, and a copy the browser may serve without contacting the server would outlive a revoked `<type>:read`, an org removal, or a placement withdrawn.",
              schema: { type: "string" },
            },
            Vary: {
              description:
                "Always `X-Org-Id`: the organization decides which package the id names, so a cache must not reuse these bytes across organizations. The request's space decides neither access nor the bytes; every reuse revalidates (`no-cache`), which re-runs the read.",
              schema: { type: "string" },
            },
            "Content-Disposition": {
              description: "`attachment` with the file's sanitized base name.",
              schema: { type: "string" },
            },
            "X-Content-Type-Options": {
              description: "Always `nosniff`.",
              schema: { type: "string" },
            },
            "Referrer-Policy": {
              description: "Always `no-referrer`.",
              schema: { type: "string" },
            },
            "Cross-Origin-Resource-Policy": {
              description: "Always `same-origin`.",
              schema: { type: "string" },
            },
          },
          content: {
            "application/octet-stream": {
              schema: { type: "string", format: "binary" },
            },
          },
        },
        "304": {
          description:
            "Cached copy of THIS file is still current (`If-None-Match` matched its per-file tag). No body. A bare `If-None-Match: *` is deliberately NOT honoured before the artifact is read — it carries no path, so it cannot establish that the file exists.",
          headers: {
            ETag: {
              description: "Strong entity-tag of this file representation.",
              schema: { type: "string" },
            },
            "Cache-Control": {
              description: "Always `private, no-cache`, as on the `200`.",
              schema: { type: "string" },
            },
            Vary: {
              description: "Always `X-Org-Id`, as on the `200`.",
              schema: { type: "string" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scopes hold no package type's `read`, or `draft_not_writable` when `?version=draft` is asked by a caller who cannot WRITE the package.",
        },
        "404": ROOT_CONTENT_READ_RESPONSES["404"],
        "422": { $ref: "#/components/responses/PackageArchiveUnreadable" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "500": {
          description:
            "The artifact could not be read: integrity/signature verification failed (`INTEGRITY_MISMATCH`), or the stored bytes are not a readable ZIP. RFC 9457 problem+json.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/{scope}/{name}/{version}/download": {
    get: {
      operationId: "downloadPackageVersion",
      tags: ["Packages"],
      summary: "Download a package ZIP — a published version, or the draft",
      description:
        "Download a specific version of a package as a ZIP file. Supports exact version, dist-tag, or semver range resolution. The literal `draft` downloads the author's working copy instead — the same tree `GET /api/packages/{scope}/{name}/files?version=draft` lists (the stored draft archive overlaid with the authoritative `manifest.json` and primary content from the database), zipped. Naming the draft is an author's act: it is reserved to callers who may WRITE the package (`403 draft_not_writable` otherwise, a system package included), on top of the read every download applies. `restrict_package_copy` does not apply to the draft: an author fetching their own working copy is editing it, as the file routes already let them, not copying it out. A draft archive has no integrity hash, so it carries no `X-Integrity`; it carries a strong `ETag` instead and answers `If-None-Match` with `304`. Rate-limited to 50 requests/minute." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "version",
          in: "path",
          required: true,
          description:
            "Exact version, dist-tag (e.g. 'latest'), semver range (e.g. '^1.0.0'), or the literal `draft` for the author's working copy.",
          schema: { type: "string" },
        },
        {
          name: "If-None-Match",
          in: "header",
          required: false,
          description:
            "Entity-tag of a cached draft archive (`draft` only). A match yields `304 Not Modified`.",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description:
            "ZIP file. A published version carries `X-Integrity`; the draft carries `ETag`, `Cache-Control` and `Vary` instead.",
          headers: {
            "X-Integrity": {
              description: "SHA256 SRI hash of the artifact. Published versions only.",
              schema: { type: "string" },
            },
            "Content-Disposition": {
              description:
                "Attachment filename: `<scope>-<name>-<version>.afps`, with `draft` as the version for the draft.",
              schema: { type: "string" },
            },
            "Content-Length": {
              description: "Archive size in bytes.",
              schema: { type: "string" },
            },
            ETag: {
              description:
                'Draft only. Strong entity-tag of the draft archive (`"z-…"`), a content digest of the overlaid tree: it changes with every save that changes a byte, and never matches a file-index or file-content tag.',
              schema: { type: "string" },
            },
            "Cache-Control": {
              description:
                "Draft only. Always `private, no-cache` — the archive is tenant-scoped and RBAC-gated, so every reuse revalidates.",
              schema: { type: "string" },
            },
            Vary: {
              description: "Draft only. Always `X-Org-Id`.",
              schema: { type: "string" },
            },
          },
          content: {
            "application/afps+zip": {
              schema: { type: "string", format: "binary" },
            },
          },
        },
        "304": {
          description:
            "The cached draft archive is still current (`If-None-Match` matched). No body. Reached only after every refusal, `draft_not_writable` included.",
          headers: {
            ETag: {
              description: "Strong entity-tag of the draft archive.",
              schema: { type: "string" },
            },
            "Cache-Control": {
              description: "Always `private, no-cache`, as on the `200`.",
              schema: { type: "string" },
            },
            Vary: {
              description: "Always `X-Org-Id`, as on the `200`.",
              schema: { type: "string" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scopes hold no package type's `read`; `draft_not_writable` when `draft` is asked by a caller who cannot WRITE the package; or `package_copy_restricted` under `restrict_package_copy`, which narrows this route to callers holding the package type's `share` in its HOME space. That is what the setting means — the ZIP is a COPY leaving the platform, so reading the package and taking it away are two different permissions here, exactly as on `fork` and on the agent `bundle` route. Skills and system packages are exempt from that setting, and so is the draft, an author's own working copy.",
        },
        "404": ROOT_CONTENT_READ_RESPONSES["404"],
        // The draft is read through the file explorer's reader, which unzips
        // the stored draft archive under the package decompression ceiling.
        "422": { $ref: "#/components/responses/PackageArchiveUnreadable" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "500": {
          description: "Integrity check failed",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/skills": {
    get: {
      operationId: "listSkills",
      tags: ["Packages"],
      summary: "List skills",
      description: "List the skills " + listPackagesSharedDescription,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      responses: skillListResponses,
    },
    post: {
      operationId: "createSkill",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Packages"],
      summary: "Create a skill",
      description: "Create a new skill in the organization packages.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              // `content` is mandatory on create for every type whose content
              // file is (`agent`, `skill`) — the handler refuses a blank one.
              required: ["manifest", "content"],
              properties: {
                operations: fileOperationsProperty,
                manifest: {
                  allOf: [{ $ref: "#/components/schemas/SkillManifest" }],
                  description: "The package ID is derived from `manifest.name`.",
                },
                content: {
                  type: "string",
                  description:
                    "SKILL.md content (markdown with YAML frontmatter). Must not be blank.",
                },
              },
              // An unknown field is a 400, never a silent drop: the create /
              // update bodies are `.strict()` in `routes/packages.ts`, so a
              // client still sending the retired `source_code` learns it is
              // gone instead of getting a 201 without it. Same rule as the four
              // launch surfaces.
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Skill created",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: packageCreateResponseSchema("#/components/schemas/OrgPackageItemDetail"),
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "Validation error. A SKILL.md violating AFPS §3.3 answers `validation_failed` with the offending rule as the first `errors[]` entry's `code`: `skill_invalid_frontmatter` (with `line`/`column` on a YAML syntax error), `skill_missing_frontmatter_name`, `skill_invalid_frontmatter_name`, `skill_missing_frontmatter_description` or `skill_invalid_frontmatter_description`. Every agent manifest rule answers `invalid_manifest`. " +
            SCOPE_RESERVED_RULE,
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "A file operation refers to a missing file.",
        },
        "409": {
          description: "A package with this name already exists (`code: name_collision`).",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "413": {
          description: "File or resulting package exceeds the editing limits.",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/packages/skills/served": {
    get: {
      operationId: "listServedSkills",
      tags: ["Packages"],
      summary: "List skills as the MCP Skills extension serves them",
      description:
        "The entries of `skills/list`: the published definition of each active skill of the " +
        "space that the caller may read and the server can serve whole. With " +
        "`definition=draft`, the drafts of the space that the caller may read (only a caller " +
        "who may write a package reads its draft), at their `@draft` URIs, as `skills/list` " +
        'lists them with the request `_meta` `{"dev.appstrate/definition": "draft"}`. ' +
        SERVED_SKILLS_DESCRIPTION,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        {
          name: "definition",
          in: "query",
          required: false,
          schema: { type: "string", enum: ["published", "draft"], default: "published" },
          description: "The definition listed.",
        },
      ],
      responses: {
        "200": {
          description: "Skill entries",
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: skillEntrySchema },
                  hasMore: { type: "boolean" },
                },
                required: ["object", "data", "hasMore"],
              },
            },
          },
        },
        ...servedSkillErrors,
      },
    },
  },
  "/api/packages/skills/served/archive": {
    get: {
      operationId: "getServedSkillArchive",
      tags: ["Packages"],
      summary: "Download every file of a skill as the MCP Skills extension serves it",
      description:
        "A ZIP of every file `resources/read` serves for the skill whose `SKILL.md` is at the " +
        "`skill://` URI `uri`, at its path inside the skill directory; each file's `sha256` is " +
        "the `digest` of its entry. " +
        SERVED_SKILLS_DESCRIPTION,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        {
          name: "uri",
          in: "query",
          required: true,
          schema: { type: "string" },
          description: "`skill://` URI of a skill entry's `SKILL.md` (the entry's `uri`).",
        },
      ],
      responses: {
        "200": {
          description: "ZIP archive of the skill's files",
          content: {
            "application/zip": { schema: { type: "string", format: "binary" } },
          },
        },
        ...servedSkillErrors,
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "No skill the caller may read in this space is served at `uri`.",
        },
      },
    },
    post: {
      operationId: "getServedSkillsArchive",
      tags: ["Packages"],
      summary: "Download every file of several skills as the MCP Skills extension serves them",
      description:
        "One ZIP of the files `GET` returns for each skill of `uris`, those of a skill in the " +
        "directory `<scope>/<package-name>/<name>/` (`<package-name>@draft` for a draft): the path " +
        "of its `skill://` URI below the space. A skill the caller may not read in this space, or " +
        `not served at its URI, has no file in the archive. At most ${SKILL_ARCHIVE_MAX_SKILLS} ` +
        "skills, holding 16 MiB together. Changes nothing. " +
        SERVED_SKILLS_DESCRIPTION,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["uris"],
              properties: {
                uris: {
                  type: "array",
                  minItems: 1,
                  maxItems: SKILL_ARCHIVE_MAX_SKILLS,
                  items: { type: "string", minLength: 1 },
                  description:
                    "`skill://` URIs of the `SKILL.md` of the skills (the `uri` of their entries).",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "ZIP archive of the skills' files",
          content: {
            "application/zip": { schema: { type: "string", format: "binary" } },
          },
        },
        ...servedSkillErrors,
        "413": {
          description: "The skills hold more than 16 MiB together (`payload_too_large`).",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
      },
    },
  },
  "/api/packages/skills/{scope}/{name}/versions/info": {
    get: {
      operationId: "getSkillVersionInfo",
      tags: ["Packages"],
      summary: "Get version info for a skill (latest published + draft)",
      description:
        "Returns the latest published version and the current draft version from the manifest." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Version info",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  latest_published_version: { type: ["string", "null"] },
                  active_version: { type: ["string", "null"] },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
      },
    },
  },
  "/api/packages/skills/{scope}/{name}/versions": {
    get: {
      operationId: "listSkillVersions",
      tags: ["Packages"],
      summary: "List skill versions",
      description: "List all published versions for a skill." + PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Version list",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionListResponseSchema(),
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
      },
    },
    post: {
      operationId: "createSkillVersion",
      tags: ["Packages"],
      summary: "Create a version from draft",
      description:
        "Create an immutable version snapshot from the current skill draft. Version is determined by the manifest version field unless overridden." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatch" },
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                version: {
                  type: "string",
                  minLength: 1,
                  description: "Optional semver version override (e.g. from bump selector)",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Version created",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionCreateResponseSchema(),
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "Validation error. A SKILL.md violating AFPS §3.3 answers `validation_failed` with the offending rule as the first `errors[]` entry's `code`: `skill_invalid_frontmatter` (with `line`/`column` on a YAML syntax error), `skill_missing_frontmatter_name`, `skill_invalid_frontmatter_name`, `skill_missing_frontmatter_description` or `skill_invalid_frontmatter_description`. Every agent manifest rule answers `invalid_manifest`.",
        },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "409": {
          description:
            "No changes to snapshot, or version already published (immutable — bump the version). RFC 9457 problem+json with `code` one of `no_changes`, `version_exists`.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/skills/{scope}/{name}/versions/{version}/restore": {
    post: {
      operationId: "restoreSkillVersion",
      tags: ["Packages"],
      summary: "Restore a skill version into the draft",
      description:
        "Restore a previously published version into the skill draft. Does not create a new version." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatch" },
        {
          name: "version",
          in: "path",
          required: true,
          schema: { type: "string" },
          description: "Version to restore (exact, dist-tag, or semver range)",
        },
      ],
      responses: {
        "200": {
          description: "Version restored",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionRestoreResponseSchema("#/components/schemas/OrgPackageItemDetail"),
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "Validation error. A SKILL.md violating AFPS §3.3 answers `validation_failed` with the offending rule as the first `errors[]` entry's `code`: `skill_invalid_frontmatter` (with `line`/`column` on a YAML syntax error), `skill_missing_frontmatter_name`, `skill_invalid_frontmatter_name`, `skill_missing_frontmatter_description` or `skill_invalid_frontmatter_description`. Every agent manifest rule answers `invalid_manifest`.",
        },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
  },
  "/api/packages/skills/{scope}/{name}/versions/{version}": {
    get: {
      operationId: "getSkillVersionDetail",
      tags: ["Packages"],
      summary: "Get skill version detail",
      description:
        "Resolve a version query and return versioned skill data including content extracted from ZIP." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "version",
          in: "path",
          required: true,
          schema: { type: "string" },
          description: "Version query — exact version, dist-tag, or semver range",
        },
      ],
      responses: {
        "200": {
          description: "Versioned skill detail",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PackageVersionDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
    delete: {
      operationId: "deleteSkillVersion",
      tags: ["Packages"],
      summary: "Delete a skill version",
      description:
        "Permanently delete a skill version. Reassigns affected dist-tags to the next best stable version." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { name: "version", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": {
          description: "Version deleted",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/packages/skills/{scope}/{name}": {
    get: {
      operationId: "getSkill",
      tags: ["Packages"],
      summary: "Get skill detail",
      description:
        "Get a skill's full details including content." +
        PACKAGE_CONTENT_READ_RULE +
        PACKAGE_DETAIL_PROJECTION,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        PACKAGE_DETAIL_VERSION_PARAM,
      ],
      responses: {
        "200": {
          description: "Skill detail",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OrgPackageItemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_DETAIL_DEFINITION_RESPONSES,
      },
    },
    patch: {
      operationId: "updateSkill",
      tags: ["Packages"],
      summary: "Update a skill",
      description:
        "Update a skill in the organization packages. Built-in skills cannot be modified." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatchRequired" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                manifest: {
                  allOf: [{ $ref: "#/components/schemas/SkillManifest" }],
                  description: UPDATED_MANIFEST_DESCRIPTION,
                },
                content: { type: "string" },
                operations: fileOperationsProperty,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Skill updated",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: packageUpdateResponseSchema("#/components/schemas/OrgPackageItemDetail"),
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "Validation error. A SKILL.md violating AFPS §3.3 answers `validation_failed` with the offending rule as the first `errors[]` entry's `code`: `skill_invalid_frontmatter` (with `line`/`column` on a YAML syntax error), `skill_missing_frontmatter_name`, `skill_invalid_frontmatter_name`, `skill_missing_frontmatter_description` or `skill_invalid_frontmatter_description`. Every agent manifest rule answers `invalid_manifest`.",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "428": { $ref: "#/components/responses/PreconditionRequired" },
        "413": {
          description: "Written file or resulting tree exceeds its byte/count limit",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
      },
    },
    delete: {
      operationId: "deleteSkill",
      tags: ["Packages"],
      summary: "Delete a skill",
      description:
        "Delete a skill from the organization packages. Built-in skills cannot be deleted." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "204": {
          description: "Skill deleted",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "Skill is referenced by agents or required by other packages. RFC 9457 problem+json with `code` of `in_use`.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/agents": {
    get: {
      operationId: "listAgentPackages",
      tags: ["Packages"],
      summary: "List agent packages",
      description: "List the agent packages " + listPackagesSharedDescription,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      responses: {
        "200": {
          description: "Agent list",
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
                    items: { $ref: "#/components/schemas/OrgPackageItem" },
                  },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
    post: {
      operationId: "createAgent",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Packages"],
      summary: "Create a user agent",
      description:
        "Create a new user agent from manifest and content. Creates an initial version automatically." +
        AGENT_PROGRESS_TOOL_RULE +
        AGENT_CONVERSATION_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              // `content` is mandatory on create for every type whose content
              // file is (`agent`, `skill`) — the handler refuses a blank one.
              required: ["manifest", "content"],
              properties: {
                operations: fileOperationsProperty,
                manifest: { $ref: "#/components/schemas/AgentManifest" },
                content: {
                  type: "string",
                  description: "Agent prompt (markdown). Must not be blank.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Agent created",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: packageCreateResponseSchema("#/components/schemas/AgentDetail"),
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "Validation error. " + SCOPE_RESERVED_RULE,
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "A file operation refers to a missing file.",
        },
        "409": {
          description: "A package with this name already exists (`code: name_collision`).",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "413": {
          description: "File or resulting package exceeds the editing limits.",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/packages/agents/{scope}/{name}": {
    get: {
      operationId: "getAgentPackage",
      tags: ["Packages"],
      summary: "Get agent detail",
      description:
        "Returns agent detail including `input`, `output`, and the `dependencies` group (skills, integrations). Two tiers of read, each held in a space where the agent is placed: `agents:read` returns the whole resource, while `agents:run` alone returns a summary — `input` (schema, stored values, locked fields), `output`, `effective_timeout_seconds`, `home_space_id`, `home_writable`, `running_runs`, `last_run` and `dependencies.integrations` — omitting `manifest`, `prompt`, `updatedAt`, the `ETag`, `version_count`, `has_unarchived_changes`, `forked_from` and the skills the agent is built from (`dependencies.skills`). Both tiers answer whichever space `X-Space-Id` names: the request's space never authorizes the read (RBAC spec §6.8), and a credential pinned to one space, or bound to a set of spaces, reads from the space it entered only." +
        " `active`, `last_run`, `running_runs`, the stored input values and `availability` describe the space `X-Space-Id` names; `active` is `false` when the agent is not placed there, and `availability` is `null` there; `availability` is absent, and the stored input's locked values are withheld, where the caller lacks `agents:read` in that space.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "version",
          in: "query",
          required: false,
          schema: { type: "string" },
          description:
            "Which agent definition to project: `draft` (the live editor working copy), `published` (latest published), or a version spec (exact version, dist-tag, or semver range). Omitted follows authority WITHOUT ever refusing a readable agent: the draft for a caller who may WRITE it, the latest published version for everybody else, and the draft in read-only when nothing is published at all — reading is not executing, and a package the listing shows must have a page. The response's `definition` says which of the two was projected. Explicit `draft` is a different act: naming the working copy requires that write authority and answers `403 draft_not_writable` otherwise. A concrete version returns `input` / `output` / `dependencies` from that published manifest — the same definition the run executes — so the run-with-options modal stays consistent with the selected version. Ignored for system agents.",
        },
      ],
      responses: {
        "200": {
          description: "Agent detail",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/AgentDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scopes hold neither `agents:read` nor `agents:run`, or `draft_not_writable` when `version=draft` is named by a caller who cannot WRITE the package.",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No agent with this id that the caller holds `agents:read` or `agents:run` for in a space where it is placed (an unknown id answers the same), or a version spec that resolves to nothing.",
        },
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
    patch: {
      operationId: "updateAgent",
      tags: ["Packages"],
      summary: "Update a user agent",
      description:
        "Update manifest and content of a user agent, under its `If-Match`." +
        AGENT_PROGRESS_TOOL_RULE +
        AGENT_CONVERSATION_RULE +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatchRequired" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                manifest: {
                  allOf: [{ $ref: "#/components/schemas/AgentManifest" }],
                  description: UPDATED_MANIFEST_DESCRIPTION,
                },
                content: { type: "string" },
                operations: fileOperationsProperty,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Agent updated",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: packageUpdateResponseSchema("#/components/schemas/AgentDetail"),
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "413": {
          description: "Written file or resulting tree exceeds its byte/count limit",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "428": { $ref: "#/components/responses/PreconditionRequired" },
      },
    },
    delete: {
      operationId: "deleteAgent",
      tags: ["Packages"],
      summary: "Delete a user agent",
      description:
        "Delete a user agent. Built-in agents cannot be deleted." + PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "204": {
          description: "Agent deleted",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "Agent in use: it has runs in progress in some space of the organization. RFC 9457 problem+json with `code` of `agent_in_use`.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/agents/{scope}/{name}/versions/info": {
    get: {
      operationId: "getAgentVersionInfo",
      tags: ["Packages"],
      summary: "Get agent version info (latest published + draft)",
      description:
        "Returns the latest published version and current draft version for an agent." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Version info",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  latest_published_version: { type: ["string", "null"] },
                  active_version: { type: ["string", "null"] },
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
      },
    },
  },
  "/api/packages/agents/{scope}/{name}/versions": {
    get: {
      operationId: "listAgentVersions",
      tags: ["Packages"],
      summary: "List agent versions",
      description: "Returns all published versions for an agent." + PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Version list",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionListResponseSchema(),
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
      },
    },
    post: {
      operationId: "createAgentVersion",
      tags: ["Packages"],
      summary: "Create an agent version from draft",
      description:
        "Create an immutable version snapshot. Version is determined by the manifest version field unless overridden." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatch" },
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                version: {
                  type: "string",
                  minLength: 1,
                  description: "Optional semver version override (e.g. from bump selector)",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Version created",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionCreateResponseSchema(),
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "409": {
          description:
            "The draft is unchanged, or the version already exists (`no_changes`, `version_exists`).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/agents/{scope}/{name}/versions/{version}/restore": {
    post: {
      operationId: "restoreAgentVersion",
      tags: ["Packages"],
      summary: "Restore an agent version into the draft",
      description: "Restore a published version into the draft." + PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatch" },
        { name: "version", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Version restored",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionRestoreResponseSchema("#/components/schemas/AgentDetail"),
            },
          },
        },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description: "The draft was modified concurrently (`conflict`).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
  },
  "/api/packages/agents/{scope}/{name}/versions/{version}": {
    get: {
      operationId: "getAgentVersionDetail",
      tags: ["Packages"],
      summary: "Get agent version detail",
      description:
        "Returns the detail of a specific agent version including manifest and content." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { name: "version", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Version detail",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PackageVersionDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
    delete: {
      operationId: "deleteAgentVersion",
      tags: ["Packages"],
      summary: "Delete an agent version",
      description:
        "Permanently delete an agent version. Reassigns affected dist-tags to the next best stable version. Blocked if runs are in progress." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { name: "version", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": {
          description: "Version deleted",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "Agent has runs in progress in some space of the organization (`agent_in_use`).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/{scope}/{name}/home": {
    get: {
      operationId: "getPackageHome",
      tags: ["Packages"],
      summary: "Locate a package: its type, its home and the spaces you read it from",
      description:
        "Resolve a package by id alone, across EVERY space the caller reaches. This is where a client that holds only the id (a CLI pointed at a working folder, for instance) learns the package's `type`, whether it may author it (`home_writable`, `home_deletable`, `home_shareable`), and the spaces where it is placed and seen (`read_space_ids`): a content door (detail, versions, files, download) answers from any request space, while a door acting on a placement (an agent's model, its runs, activation) and a credential pinned to one space need one of them. `home_space_id` follows the same projection as on every package shape: `null` when the home is not a space the caller reaches, even when a placement elsewhere makes the package readable. Answers 404 exactly when the package is not reachable: no space where the caller holds the type's sight permission (agents:read or agents:run for an agent) and the placement (home or row) grants it — a system package is readable wherever that read is held. Read-only.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "The package's type, home and reach for this caller.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PackageHome" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "`package_not_found`: no package with this id that the caller can read. (An unknown route answers `not_found`.)",
        },
      },
    },
    put: {
      operationId: "movePackageHome",
      tags: ["Packages"],
      summary: "Move a package to another home space",
      description:
        "Change the package's home space — the space whose `<type>:write` authorizes editing, publishing and renaming it. Deletion requires `<type>:delete` in the home. To move it, the caller must hold the type's `write` in BOTH the current home and the destination space, which must be one the caller can reach; an unreachable destination answers 404 rather than confirming it exists. The destination can never be a PERSONAL space (`409 home_move_into_personal_space`): a personal space homes only what is created or forked in it. Organization administrators cannot enter another member's personal space (RBAC §3.6). `POST /api/packages/{scope}/{name}/fork` is the private copy. `home_space_id` is required and cannot be null: every package of the organization is homed in one of its spaces, and one that belongs to no team is homed in the organization's default space. Every other space keeps its `space_packages` row, which goes on placing the package there; the old home keeps the package through its own row unless `keep_in_previous_home` is `false`, it is a personal space, or an offer of the organization reaches it. Where an offer reaches the old home, its row becomes an offer row (`enabled`, settings and schedules kept) whatever the flag says, and `GET /api/packages/{scope}/{name}/shares` does not list it; a personal old home no offer reaches loses the package. The destination is ACTIVATED through the activation door itself — a package lives where it is written, exactly as creating one activates it at home — which writes the same `package.activated` audit entry a click on the switch would. A destination that had deliberately switched the package OFF keeps that decision: the move transfers authority over a package, not a verdict about what a space runs. A row the old home keeps of its own now places the package outside its home, so `GET /api/packages/{scope}/{name}/shares` lists it (with a null sharer when nobody had placed it there), and revoking it removes the package from that space like any other revocation. An integration's OAuth clients reach its home, so they follow it, and their governor moves with it: moving an integration also requires `integrations:configure`, clients or not, in BOTH the current home and the destination (`403` otherwise). The new home leaves their chosen spaces, and each client its axis did not bring there enters it; with `keep_in_previous_home` and a team space left, that space becomes a chosen space of each client that does not reach it through `all_team_spaces`; otherwise each client whose axis does not cover the old home stops serving it as a narrowing of its access does (the space's default-client choice of it goes, the schedules there naming a connection it minted are disabled, and an admin pin or org default there naming one refuses the move with `409 connection_pinned`). Each client whose access or reach changed is audited `integration.oauth_client.access_changed` (reason `package_home_moved`) under the new home, with its `space_entered` / `space_left`; a personal old home is named there by its owner, never by id. The draft itself is edited through `PATCH /api/packages/{type}/{scope}/{name}`, under its `If-Match`." +
        OWNER_ACCESS_ACTIVATION_SEQUENCE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["home_space_id"],
              properties: {
                home_space_id: {
                  type: "string",
                  description:
                    "Destination space id (`spc_…`). Required and non-nullable — a package always has a home space.",
                },
                keep_in_previous_home: {
                  type: "boolean",
                  default: true,
                  description:
                    "Does the space being LEFT keep the package? `true` (the default) leaves its `space_packages` row in place, so it goes on reading and running the package and nothing it had scheduled stops. `false` completes the move: that row is removed, settings and all, and every enabled schedule of the package in that space is disabled (`disabled_reason: package_removed`, jobs removed), in the same transaction. It asks no authority beyond the move's own `<type>:write` in both homes; requiring `<type>:share` as well would mean a caller holding `write` and not `share` could never move a package cleanly, only leave a copy behind, and withdrawing an access is the safe direction. Whatever the flag says, an old home an offer of the organization reaches keeps the package through the offer: its row, if any, becomes an offer row (`enabled`, settings and schedules kept), which `GET /api/packages/{scope}/{name}/shares` does not list. Otherwise a personal old home loses it (outside its home a personal space takes the organization's offer only), and so does an old home that held no row: nothing places the package there once the home has moved, so its schedules there are disabled all the same. The audit entry `package.home_space_changed` records it as `keptInPreviousHome`: `true` (its own row), `\"offer\"` (an offer reaches it) or `false` (withdrawn).",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The package resource, with its new `home_space_id`.",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                oneOf: [
                  { $ref: "#/components/schemas/AgentDetail" },
                  { $ref: "#/components/schemas/OrgPackageItemDetail" },
                ],
                description:
                  "The moved package resource — same shape as its GET detail (`AgentDetail` for agents, otherwise `OrgPackageItemDetail`). No follow-up GET needed.",
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        // Ordered AFTER the 404 on purpose: a destination the caller cannot
        // reach is never confirmed to exist, so the 409 is only ever seen for
        // the caller's OWN personal space.
        "409": {
          description:
            "The destination is a personal space (`home_move_into_personal_space`). A personal space homes only what is created or forked in it — fork the package for a private copy. Or (`connection_pinned`) an integration's OAuth client would stop serving the old home while an admin pin or org default there names a connection it minted. RFC 9457 problem+json.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/{scope}/{name}/shares": {
    get: {
      operationId: "listPackageShares",
      tags: ["Packages"],
      summary: "List the spaces a package is shared with",
      description:
        "The package's AUDIENCE — the spaces it is placed in outside its home, each with its `enabled` state there. Requires the package type's `share` permission in its home space; a package the caller cannot reach at all answers 404. Personal spaces never appear: they hold the package through the organization offer, not a share.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "The package's shares, oldest first.",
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
                    items: { $ref: "#/components/schemas/PackageShare" },
                  },
                  hasMore: {
                    type: "boolean",
                    description: "Always false — a package's audience is not paginated.",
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
      operationId: "sharePackage",
      tags: ["Packages"],
      summary: "Share a package with a team space",
      description:
        "Place the package in a space outside its home — one `space_packages` row, the same placement `POST /api/spaces/{id}/packages` creates when it activates a package that is not there yet. The row lands switched ON when the caller holds the type's activation grant in the target and OFF otherwise: the package runs with the target's credentials, so its members switch it on themselves through `POST /api/spaces/{id}/packages`. Requires the package type's `share` permission in the package's home space; `share` is carried by the `admin` and `builder` presets and by no API key. The target is a team space the caller can reach (`spaceId`). A PERSONAL space is never a target: `400 validation_failed` on `spaceId`, coded `personal_space` (a personal space has what its owner's teams use; another member's personal space still answers 404). Sharing a package with the space it already lives in is `409 share_target_is_home`. While the offer has `all_team_spaces`, every team space is reached by the axis and none is added alone: `409 space_covered_by_axis` (turn the axis off with `PUT …/access` to choose spaces one by one). EVERY target requires the package to have a published version (`409 package_has_no_version`): outside its home a package runs its latest published version, so a placement with nothing published places nothing runnable. A share landing ON is an activation: the row it creates is audited `package.activated` as the activation door audits one. Idempotent: sharing the same pair twice answers 201 with the same entry and leaves an existing row's state as it stands. `warnings[]` follows `ActivationWarnings`: an AGENT whose row is ON in the target, when the caller may activate there (the row's state alone is not enough: a recipient may have switched it on themselves), carries, in `warnings[]`, each integration it declares that is not active there (`code: integration_not_active`, `required` saying whether a launch there is refused until it is activated, or starts without it): the share activates nothing else — the remedy is `POST /api/spaces/{id}/packages` with the integration's `packageId`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["spaceId"],
              properties: {
                spaceId: {
                  type: "string",
                  description:
                    "Team space id (`spc_…`) the caller can reach. A personal space is `400 validation_failed` coded `personal_space` on `spaceId`: it has what its owner's teams use.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "The placement, new or already present.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { $ref: "#/components/schemas/PackageShare" },
                  { $ref: "#/components/schemas/ActivationWarnings" },
                ],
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
            "The target space is the package's own home (`share_target_is_home`), the package has no published version to place (`package_has_no_version` — publish one, then share), or the offer's team axis already reaches every team space (`space_covered_by_axis`). RFC 9457 problem+json.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/{scope}/{name}/shares/{spaceId}": {
    delete: {
      operationId: "revokePackageShare",
      tags: ["Packages"],
      summary: "Withdraw a package share",
      description:
        "Remove the placement: the target's `space_packages` row is deleted, its settings with it, and the package is no longer readable or runnable there. In the same transaction, every enabled schedule of the package in that space is disabled (`disabled_reason: package_removed`, jobs removed). Either side may withdraw: the home side, holding the package type's `share` in its home space, or the recipient side, holding the type's deactivation permission in the target space. 404 when the package is not placed in that team space outside its home, or when the target is a personal space. `409 space_covered_by_axis` while the offer has `all_team_spaces`: the axis reaches the space, turn it off with `PUT …/access` to choose spaces one by one. Audited as the access door audits a change (`package.access_changed` in the home, `package.space_left` in the space), with `authority` (`home` or `recipient`) naming the side that withdrew it.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "spaceId",
          in: "path",
          required: true,
          schema: { type: "string" },
          description:
            "The team space id (`spc_…`), the `spaceId` of a `GET …/shares` entry. Anything else is a 400.",
        },
      ],
      responses: {
        "204": {
          description:
            "Placement removed, with its settings; the package's schedules in that space are disabled (`package_removed`).",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "The offer's team axis reaches the space (`space_covered_by_axis`). RFC 9457 problem+json.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/{scope}/{name}/access": {
    put: {
      operationId: "setPackageAccess",
      tags: ["Packages"],
      summary: "Set a package's complete access",
      description:
        "Replace the package's whole access in one transaction (RFC 9110 PUT: every field is required, the body is the complete state). Two parts: `all_team_spaces`, the offer to the organization (every team space, present and future), and `space_ids`, the team spaces chosen one by one (unique, in any order, never the home; the answer lists them by id). The team axis and the chosen spaces never stand together: `space_ids` must be empty while `all_team_spaces` is true (`400 validation_failed` on `space_ids` otherwise). An offer places and activates the package in every space it reaches that holds no `space_packages` row of its own; a space's own row always wins, so a space keeps the package off with an `enabled = false` row. With `all_team_spaces` `false` there is no offer. The explicit placements outside the home (rows not placed by the offer) become exactly `space_ids`: a space added is placed as `POST …/shares` places it (ON where the caller may activate there or where the `all_team_spaces` this body turns off ran the package without a row, OFF otherwise; no published version `409 package_has_no_version`; a personal space or the home in `space_ids` is `400 validation_failed` on `space_ids[i]`, coded `personal_space` or `home_space`, and a space unknown to the organization or that the caller cannot see is a 404), a space removed loses its row (settings with it, its armed schedules disabled with `package_removed`). Turning `all_team_spaces` on makes every explicit placement outside the home an offer row (`placed_by_offer`), its `enabled`, settings and schedules kept, including those in spaces the caller cannot see. Turning the axis off retracts what stood on the offer: the package leaves every space the offer no longer reaches and that holds no placement of its own (rows the offer placed deleted, armed schedules disabled with `package_removed`), while a space listed in `space_ids` keeps it, and a package active by the deployment's default stays where it is, rows and schedules untouched. Every call on a package homed in a space requires the type's `share` permission in that home, checked before the body is read (`403` otherwise, whatever the body); a system package has no home, so every call on it requires the offer rule below. Changing the axis ALSO requires an owner or admin user credential of the organization whose scope ceiling leaves the type's `share`, never a credential confined to spaces; a body that keeps the axis as it stands needs no more than the home's `share`. A package already active by the deployment's default (`active_by_default`) takes no wider offer: `400` when the body would reach a space its offer does not reach; narrowing or removing an existing offer is accepted. Idempotent: a body identical to the current access writes and audits nothing. While the team axis stays off, a placement in a team space the caller cannot see is outside what the body can say: it is kept. `space_ids` of the answer lists only the spaces the caller sees. Answers `200` with the access now in force (`all_team_spaces`, `space_ids`) and `warnings[]` (`ActivationWarnings`): for an AGENT, one item per integration it declares whose own offer does not reach every space the agent's offer reaches and that is not active by default (`code: integration_not_offered`), and, for each space added where the row lands ON, the caller may activate and the package did not run before the call (no `all_team_spaces` this body turns off reached it), one item per integration it declares that is not active there (`code: integration_not_active`), as `POST …/shares` answers; `[]` for any other type. Audited as `package.access_changed` in the home space (`before` and `after`: `allTeamSpaces`, `spaceIds`, spaces the caller cannot see included; `after.leftSpaceIds` and `after.enteredSpaceIds`; `after.disabledScheduleIds` when schedules were disabled), plus one `package.space_entered` / `package.space_left` in each space the package began or stopped reaching. A single space is added or withdrawn by `POST …/shares` and `DELETE …/shares/{spaceId}`, both `409 space_covered_by_axis` while `all_team_spaces` is true." +
        OWNER_ACCESS_ACTIVATION_SEQUENCE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ReachAccess" },
          },
        },
      },
      responses: {
        "200": {
          description: "The access now in force and what the offer's activation warns of.",
          headers: STD_RESPONSE_HEADERS,
          content: PACKAGE_ACCESS_CONTENT,
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "`validation_failed`: `space_ids` beside `all_team_spaces: true`, a repeated space, the package's home (`space_ids[i]` coded `home_space`) or a personal space (coded `personal_space`); `invalid_request` on `space_ids` for a system package.",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "No such package, or a `space_ids` entry that is not a space of the organization or that the caller cannot see.",
        },
        "409": {
          description:
            "The package has no published version to offer or place (`package_has_no_version` — publish one, then retry). RFC 9457 problem+json.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/{scope}/{name}/fork": {
    post: {
      operationId: "forkPackage",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Packages"],
      summary: "Fork a package to your organization",
      description:
        "Create a copy of a package the org does not already own (e.g. a read-only system package) under the current organization's scope. Org-owned packages are editable in place regardless of their scope name, so forking is only needed for packages the org does not own. The source is read under the content rule (RBAC spec §6.8): the source package type's `read` in a space where it is placed, whichever space `X-Space-Id` names, which only chooses the destination. Reading a source in another organization requires a session caller with live membership and package read access in that source organization; space-pinned credentials cannot cross organizations. Published versions alone do not grant visibility. The caller also needs the source package type's write permission in the destination space. The fork is based on the latest published version of the source package — the version manifest, content, and ZIP are copied. A local published version is automatically created. Returns 400 if the source has no published version.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                name: {
                  type: "string",
                  pattern: "^[a-z0-9]([a-z0-9-]*[a-z0-9])?$",
                  description:
                    "Custom name for the forked package (slug format). Defaults to the source package name.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Package forked successfully",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                // The forked package resource, bare — same shape as the new
                // package's GET detail, selected by the source package type at
                // runtime. Fields vary by type, so the response is
                // a `oneOf`. Fork provenance is resource state: `forked_from`
                // is part of both detail DTOs.
                oneOf: [
                  { $ref: "#/components/schemas/AgentDetail" },
                  { $ref: "#/components/schemas/OrgPackageItemDetail" },
                ],
                description:
                  "The forked package resource — same shape as the new package's GET detail (`AgentDetail` for agents, otherwise `OrgPackageItemDetail`). The resource's `id` is the new package ID under org scope and `forked_from` carries the source package ID. No follow-up GET needed.",
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "400": {
          description:
            "Already owned, unsupported type, no published version, or a source manifest the type's write policy refuses (an integration's non-snake_case identity claim key). RFC 9457 problem+json with `code` one of `invalid_request` (already owned / no published version / unsupported type) or `validation_failed` (`errors[].field` names the manifest key).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "The credential's scopes hold no package type's `read`, the caller lacks the source type's `write` in the destination space, or `package_copy_restricted` when the SOURCE organization sets `restrict_package_copy`, which narrows forking to callers holding the source package type's `share` in its HOME space. That is what the setting means — a fork is a COPY leaving the space that owns it, exactly as on `download` and on the agent `bundle` route. The setting read is the SOURCE organization's, since it is the source's content being protected. Skills and system packages are exempt.",
        },
        "404": ROOT_CONTENT_READ_RESPONSES["404"],
        "409": {
          description:
            "A package with the fork's name already exists in the organization (`code: name_collision`).",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        // Same CONDITIONS as `#/components/responses/PackageArchiveUnreadable`,
        // deliberately NOT `$ref`-ed: the shared component tells the caller to
        // republish the package, which is impossible here (a fork's source is
        // always a package the calling org does not own), and it cannot state
        // that nothing was written. Both facts are specific to this boundary.
        "422": {
          description:
            "The SOURCE package's published artifact cannot be read: it expands past the platform's decompression ceiling and was refused (`package_archive_unreadable`), or the source's latest published version exists but its archive is gone from storage (`version_artifact_unavailable`). Nothing was written: the fork is rejected while reading the source, before the name-collision check and before any package or version row is created, so there is no partial copy to clean up. A fork always targets a package the calling organization does NOT own, so the caller cannot repair the source — report it to whoever publishes it (or to the platform operator if it is a system package). RFC 9457 problem+json.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  // --- By-ID routes (unscoped package identifiers) ---

  // --- Integration package CRUD routes (registry packages, distinct from the
  //     /api/integrations connection domain) ---

  "/api/packages/integrations": {
    get: {
      operationId: "listIntegrationPackages",
      tags: ["Packages"],
      summary: "List integration packages",
      description: "List the integration packages " + listPackagesSharedDescription,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      responses: integrationPackageListResponses,
    },
    post: {
      operationId: "createIntegrationPackage",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Packages"],
      summary: "Create an integration package, including a remote MCP",
      description:
        'Create a new integration package in the organization packages. An upstream-hosted MCP endpoint belongs here as an integration with `source.kind: "remote"`; a local MCP server (`source.kind: "local"`) ships its server payload inside the integration archive, so it is created by importing that archive (`POST /api/packages/import`), not by this JSON form.',
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["manifest"],
              properties: {
                operations: fileOperationsProperty,
                manifest: {
                  allOf: [{ $ref: "#/components/schemas/IntegrationManifest" }],
                  description: "The package ID is derived from `manifest.name`.",
                },
                content: {
                  type: "string",
                  description: "Primary package file content (manifest file).",
                },
                publish: {
                  type: "boolean",
                  default: true,
                  description:
                    "`false` skips the initial version snapshot of `manifest.version`: the package is created as a draft only (`version_count: 0`), and still activated in its home space (the current space), so it can be connected and its draft synchronized from its server. The manifest is validated exactly as with `true`, `version` included. Until a version is published, a run declaring the integration fails with `422 dependency_unresolved`. Omitted or `true`, the version is published when the manifest allows it, and the package is activated only when it was.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Integration package created",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: packageCreateResponseSchema("#/components/schemas/OrgPackageItemDetail"),
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "Validation error. " + SCOPE_RESERVED_RULE,
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description: "A file operation refers to a missing file.",
        },
        "409": {
          description: "A package with this name already exists (`code: name_collision`).",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "413": {
          description: "File or resulting package exceeds the editing limits.",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/packages/integrations/{scope}/{name}/versions/info": {
    get: {
      operationId: "getIntegrationPackageVersionInfo",
      tags: ["Packages"],
      summary: "Get version info for an integration package (latest published + draft)",
      description:
        "Returns the latest published version and the current draft version from the manifest." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Version info",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  latest_published_version: { type: ["string", "null"] },
                  active_version: { type: ["string", "null"] },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
      },
    },
  },
  "/api/packages/integrations/{scope}/{name}/versions": {
    get: {
      operationId: "listIntegrationPackageVersions",
      tags: ["Packages"],
      summary: "List integration package versions",
      description:
        "List all published versions for an integration package." + PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Version list",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionListResponseSchema(),
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
      },
    },
    post: {
      operationId: "createIntegrationPackageVersion",
      tags: ["Packages"],
      summary: "Create a version from draft",
      description:
        "Create an immutable version snapshot from the current integration package draft. Version is determined by the manifest version field unless overridden." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatch" },
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                version: {
                  type: "string",
                  minLength: 1,
                  description: "Optional semver version override (e.g. from bump selector)",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Version created",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionCreateResponseSchema(),
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "409": {
          description:
            "No changes to snapshot, or version already published (immutable — bump the version). RFC 9457 problem+json with `code` one of `no_changes`, `version_exists`.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
  "/api/packages/integrations/{scope}/{name}/versions/{version}/restore": {
    post: {
      operationId: "restoreIntegrationPackageVersion",
      tags: ["Packages"],
      summary: "Restore an integration package version into the draft",
      description:
        "Restore a previously published version into the integration package draft. Does not create a new version." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatch" },
        {
          name: "version",
          in: "path",
          required: true,
          schema: { type: "string" },
          description: "Version to restore (exact, dist-tag, or semver range)",
        },
      ],
      responses: {
        "200": {
          description: "Version restored",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: versionRestoreResponseSchema("#/components/schemas/OrgPackageItemDetail"),
            },
          },
        },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
  },
  "/api/packages/integrations/{scope}/{name}/versions/{version}": {
    get: {
      operationId: "getIntegrationPackageVersionDetail",
      tags: ["Packages"],
      summary: "Get integration package version detail",
      description:
        "Resolve a version query and return versioned integration package data including content extracted from ZIP." +
        PACKAGE_CONTENT_READ_RULE,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "version",
          in: "path",
          required: true,
          schema: { type: "string" },
          description: "Version query — exact version, dist-tag, or semver range",
        },
      ],
      responses: {
        "200": {
          description: "Versioned integration package detail",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PackageVersionDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_CONTENT_READ_RESPONSES,
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
    delete: {
      operationId: "deleteIntegrationPackageVersion",
      tags: ["Packages"],
      summary: "Delete an integration package version",
      description:
        "Permanently delete an integration package version. Reassigns affected dist-tags to the next best stable version." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { name: "version", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": {
          description: "Version deleted",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/packages/integrations/{scope}/{name}": {
    get: {
      operationId: "getIntegrationPackage",
      tags: ["Packages"],
      summary: "Get integration package detail",
      description:
        "Get an integration package's full details including content. The space's view of the integration (its connections and auth status) is `GET /api/integrations/{packageId}`, a door of the placement in the request's space." +
        PACKAGE_CONTENT_READ_RULE +
        PACKAGE_DETAIL_PROJECTION,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        PACKAGE_DETAIL_VERSION_PARAM,
      ],
      responses: {
        "200": {
          description: "Integration package detail",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/OrgPackageItemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        ...PACKAGE_DETAIL_DEFINITION_RESPONSES,
      },
    },
    patch: {
      operationId: "updateIntegrationPackage",
      tags: ["Packages"],
      summary: "Update an integration package",
      description:
        "Update an integration package in the organization packages. Built-in integration packages cannot be modified." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { $ref: "#/components/parameters/IfMatchRequired" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                manifest: {
                  allOf: [{ $ref: "#/components/schemas/IntegrationManifest" }],
                  description: UPDATED_MANIFEST_DESCRIPTION,
                },
                content: { type: "string" },
                operations: fileOperationsProperty,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Integration package updated",
          headers: ETAG_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: packageUpdateResponseSchema("#/components/schemas/OrgPackageItemDetail"),
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "428": { $ref: "#/components/responses/PreconditionRequired" },
        "413": {
          description: "Written file or resulting tree exceeds its byte/count limit",
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
      },
    },
    delete: {
      operationId: "deleteIntegrationPackage",
      tags: ["Packages"],
      summary: "Delete an integration package",
      description:
        "Delete an integration package from the organization packages. Built-in integration packages cannot be deleted." +
        PACKAGE_MUTATION_AUTHORITY,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "204": {
          description: "Integration package deleted",
          headers: REQUEST_ID_ONLY_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "Integration package is referenced by agents or required by other packages. RFC 9457 problem+json with `code` of `in_use`.",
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
