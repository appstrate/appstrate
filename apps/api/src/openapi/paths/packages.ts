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
  "active in the space named by `X-Space-Id`: a system package, or one placed there, and switched on.\n\n" +
  "A package placed there and switched off is not listed. `GET /api/spaces/{id}/library` lists it, with the reason it is there and its switch. `GET /api/library` maps every package to the spaces of the organization.";

/** What both import routes answer with a 409. */
const IMPORT_CONFLICT_CODES =
  "The import conflicts with an existing package. The problem's `code` says how:\n\n" +
  "- `draft_overwrite`: the package has unpublished draft changes the import would overwrite. `active_version` is the version the draft declares; `version` is present when a published version of that number differs too.\n" +
  "- `integrity_mismatch`: the published `version` exists with different content.\n" +
  "- `skill_unchanged`: the skill already exists with identical content.\n" +
  "- `version_not_higher`: the version is new but lower than the highest published one. Nothing forces it: raise the version in the manifest. It is checked before the two overwrites.\n" +
  "- `name_collision`: the id belongs to a system package or to another organization.\n" +
  "- `assistant_not_shareable`: the id is a personal assistant's.";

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

/** What each value of a package read's `?version` selects. */
const VERSION_SELECTOR_VALUES =
  "- Omitted: the draft for a caller who may write the package, else the latest published version, else the draft when nothing is published yet.\n" +
  "- `draft`: the author's working copy, reserved to callers who may write the package (`403 draft_not_writable` otherwise).\n" +
  "- Any other value: an exact version, a dist-tag or a semver range.\n\n" +
  "A system package has a single definition: every value but `draft` reads it.";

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
    "Which definition `content`, `manifest` and the fields derived from them are read from. The response's `definition` names the one that answered.\n\n" +
    VERSION_SELECTOR_VALUES,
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
  "\n\n" +
  "**Who may read.** The caller needs the package type's `read` permission in a space where the package is placed: its home, a space it is shared with or offered to, or any space for a system package. The space in `X-Space-Id` does not authorize the read. A credential bound to one space, or limited to a set of spaces, reads only from the space it entered.";

/** The per-space part of a detail (skill / integration): what the request's space decides. */
const PACKAGE_DETAIL_PROJECTION =
  "\n\n" +
  "`availability` describes the space in `X-Space-Id`: `null` when the package is not placed there, absent when the caller lacks the type's `read` there.";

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
  "\n\n" +
  "An agent receives no tool of the `@appstrate/platform` integration (`log`, `note`, `pin`, …) unless its manifest declares that integration. Declared with no `tools` selection, it gives the integration's `default_tools`, `log` included. A selection without `log` leaves the agent unable to write its own progress entries, whatever the prompt asks: the journal of its runs shows only its messages and tool calls. An import of such an agent answers a warning.";

/**
 * How an agent holds a conversation: nothing in the manifest's own schema says that a turn is a
 * run, nor that `output` takes the place of the agent's reply.
 */
const AGENT_CONVERSATION_RULE =
  "\n\n" +
  'An agent people talk to, over several messages, answers one message per run: its `input.schema` requires the field that holds what the user says, usually a string `message`, and it declares no `output`, so that the last message of the run, as text, is its reply. Name that field in `_meta: { "dev.appstrate/interaction": { "message_field": "message" } }`: the web app then presents it as an agent to talk to, and the chat and the Responses API put there what the user says. It must be a property of `input.schema` (`400 validation_failed` otherwise).\n\n' +
  "Each following message is a new run launched with `previous_response_id`, the id of the run before: it already holds the whole conversation, so neither the input nor the reply carries earlier answers or a progress state.\n\n" +
  "To read documents given during the conversation, the agent declares, besides that field, exactly one file field, optional (`format: uri` with a `contentMediaType`), or an array of them to take several at once.\n\n" +
  "An agent that needs to know who it talks to, or the address of the chat conversation, selects `run_context` of `@appstrate/platform` in `integrations_configuration`, beside the other tools it uses: it is not one of the `default_tools`.";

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
  "\n\n" +
  "**Who may do this.** The caller needs the package type's `write` permission (`delete` for a deletion) in the package's home space. The space the request is made from gives no right over the draft, the versions or the name. Every package of the organization has a home; one that belongs to no team is homed in the organization's default space. `PUT /api/packages/{scope}/{name}/home` moves it.\n\n" +
  "A package the caller cannot read answers `404` rather than `403`.";

const OWNER_ACCESS_ACTIVATION_SEQUENCE =
  "\n\n" +
  "**Changing the home, the access and the activations together.** No single call does it. Send these calls in this order; each takes effect on its own:\n\n" +
  "1. When the home changes, `PUT /api/packages/{scope}/{name}/home`. Then read the package again (`GET /api/library`): the move switched it on in its new home, and kept or withdrew the previous one.\n" +
  "2. `PUT /api/packages/{scope}/{name}/access` with the complete access, `X-Space-Id` naming the home as it now stands.\n" +
  "3. For each space whose switch still differs, `POST /api/spaces/{id}/packages` to switch the package on, or `DELETE /api/spaces/{id}/packages/{scope}/{name}` to switch it off. A caller without the type's `share` in the home withdraws the package from a space with `DELETE /api/packages/{scope}/{name}/shares/{spaceId}`.\n\n" +
  "A refused call undoes nothing: the calls before it stay in force. Read the package again and send what remains, in the same order. Sending a call whose effect already stands is harmless, except for a space that no longer holds the package, which answers `404`. On `409 package_has_no_version`, publish a version and resume.";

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
    `Lists the ${noun} active in at least one space of the organization where the caller holds \`${permission}\`, one row per package, in the order of \`${single}\` (newest first, then by id).\n\n` +
    "Each row is the one of that single-space list, with `space_ids`, the spaces where the package is active: its home first, then the others in the order of `GET /api/spaces`, which gives their names.\n\n" +
    "A caller who may read this type in no space gets an empty list. An unknown query parameter is a `400`.\n\n" +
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
                      "Non-blocking import-time warnings — e.g. `_meta` soft-fails, a retired AFPS 1.x `dependencies` key, an agent `timeout` above this deployment's ceiling, or the tools that act in Appstrate, which an imported agent loses from its selection — and, when `root_active` and the root is an agent, one per integration it declares that is not active in this space, in the `integration_not_active` wording of `POST /api/spaces/{id}/packages`' `warnings[]` (a launch here is refused until a required one is activated). Empty when nothing is degraded.",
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
            "One or more embedded packages collide with existing ones (same identity + different integrity, or owned by another org): `bundle_conflict`. A root whose version is new but lower than the highest published one: `version_not_higher` (a dependency in that case is left as the org has it, with a warning). A package that is a personal assistant: `assistant_not_shareable`.",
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
                      "Non-blocking import-time warnings — e.g. `_meta` soft-fails, an agent `timeout` above this deployment's ceiling, or the tools that act in Appstrate, which an imported agent loses from its selection — and, for an agent switched on in this space, one per integration it declares that is not active there, in the `integration_not_active` wording of `POST /api/spaces/{id}/packages`' `warnings[]` (a launch here is refused until a required one is activated). Present only when warnings were emitted.",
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
            IMPORT_CONFLICT_CODES +
            "\n\n`force=true` overwrites what `draft_overwrite` and `integrity_mismatch` name.",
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
                      "Non-blocking import-time warnings — e.g. `_meta` soft-fails, an agent `timeout` above this deployment's ceiling, or the tools that act in Appstrate, which an imported agent loses from its selection — and, for an agent switched on in this space, one per integration it declares that is not active there, in the `integration_not_active` wording of `POST /api/spaces/{id}/packages`' `warnings[]` (a launch here is refused until a required one is activated). Present only when warnings were emitted.",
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
            IMPORT_CONFLICT_CODES +
            "\n\nThis operation has no option to force the import: publish or discard the draft changes, or raise the version in the source manifest, then import again.",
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
        "Lists every file of a package, one entry per file, sorted by `path`. Directories are not listed.\n\n" +
        "A text file of up to 1 MiB carries its whole content in `inline`, until the response's total budget for inlined content is spent. An entry without `inline` is read with `GET /api/packages/{scope}/{name}/files/content`; `inline` is never a truncated text.\n\n" +
        "Rate limit: 50 requests per minute." +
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
          description: "Which definition to read.\n\n" + VERSION_SELECTOR_VALUES,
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
        "Returns the bytes of one file of a package, to preview or to download it. `path` is exactly the `path` of an entry of `GET /api/packages/{scope}/{name}/files`; any other value is a `404`.\n\n" +
        "The file is always served as `application/octet-stream` with `nosniff` and `attachment`: it is its author's content, never to be run as a page of the platform.\n\n" +
        "Rate limit: 50 requests per minute." +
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
        "Downloads one version of a package as a ZIP archive. The version is an exact version, a dist-tag or a semver range.\n\n" +
        "**The draft.** `draft` downloads the author's working copy instead, reserved to callers who may write the package (`403 draft_not_writable` otherwise, and always for a system package). `restrict_package_copy` does not apply to it. A draft has no integrity hash, so the response carries no `X-Integrity`; it carries a strong `ETag`, and `If-None-Match` answers `304` while the draft is unchanged.\n\n" +
        "Rate limit: 50 requests per minute." +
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
      description:
        "Create a skill from a manifest and the text of its `SKILL.md`. The current space becomes its home and the skill is switched on there. The manifest's `version` is published as the first version. `operations` adds the supporting files. Both `name` and `description` are required in the frontmatter of `SKILL.md`.",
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
        "Publishes the skill's draft as a version, which never changes afterwards. The version number is the manifest's, unless `version` gives another." +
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
        "Replaces the skill's draft with the content of a published version. No version is created." +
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
        "Creates an agent from a manifest and a prompt, and publishes its first version." +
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
        "Returns an agent: its content, its `input` and `output` schemas, its dependencies, and its state in the space named by `X-Space-Id`.\n\n" +
        "**What the caller receives** depends on what they hold in a space where the agent is placed:\n\n" +
        "- `agents:read`: the whole resource.\n" +
        "- `agents:run` alone: a summary, enough to launch the agent. It holds `input` (schema, stored values, locked fields), `output`, `effective_timeout_seconds`, `home_space_id`, `home_writable`, `running_runs`, `last_run` and `dependencies.integrations`. It leaves out the manifest, the prompt, the `ETag`, the version fields, `forked_from` and the agent's skills.\n\n" +
        "The space in `X-Space-Id` does not authorize the read. A credential bound to one space, or limited to a set of spaces, reads only from the space it entered.\n\n" +
        "**What depends on the space in `X-Space-Id`:** `active`, `last_run`, `running_runs`, the stored input values and `availability`. When the agent is not placed there, `active` is `false` and `availability` is `null`. When the caller lacks `agents:read` there, `availability` is absent and the values of locked fields are withheld.",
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
            "Which definition to read. `input`, `output` and `dependencies` come from it, as they would for a run of that version. The response's `definition` says whether it is the draft or a published version.\n\n" +
            "`published` names the latest published version.\n\n" +
            VERSION_SELECTOR_VALUES,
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
        "Updates the draft of an agent: its manifest, its prompt and its files. `If-Match` carries the draft's `ETag`." +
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
        "Publishes the agent's draft as a version, which never changes afterwards. The version number is the manifest's, unless `version` gives another." +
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
            "The draft is unchanged, or the version already exists (`no_changes`, `version_exists`), or the agent is a personal assistant (`assistant_not_shareable`).",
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
        "Deletes a published version of an agent for good. A dist-tag that named it moves to the next best stable version. Refused while runs of the agent are in progress." +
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
        "Says where a package lives, from its id alone. It searches every space the caller reaches, so a client that holds only the id, such as a CLI in a working folder, starts here.\n\n" +
        "- `type`: the package's type.\n" +
        "- `home_space_id`: its home space, `null` when the caller does not reach it.\n" +
        "- `home_writable`, `home_deletable`, `home_shareable`: what the caller may do with the package.\n" +
        "- `read_space_ids`: the spaces where it is placed and the caller sees it. An operation on a package's content (detail, versions, files, download) answers from any space; one that acts on its placement (an agent's model, its runs) needs `X-Space-Id` to name one of these. A credential bound to one space reads the content only when that space is one of them.\n\n" +
        "Answers `404` when no space of the caller holds the package with the permission to see it: the type's `read`, or `agents:run` for an agent.",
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
        "Moves a package to another home space. The home is the space whose members with the type's `write` permission edit, publish and rename the package, and whose members with `delete` delete it.\n\n" +
        "**Who may do this.** The caller needs the type's `write` in the current home and in the destination. For an integration they also need `integrations:configure` in both, since its OAuth clients follow it.\n\n" +
        "**The destination** is a team space the caller reaches (`404` otherwise). A personal space is refused with `409 home_move_into_personal_space`: it homes only what is created or forked in it, and `POST /api/packages/{scope}/{name}/fork` makes a private copy.\n\n" +
        "**A personal assistant** stays its owner's: `409 assistant_not_shareable`. `POST /api/packages/{scope}/{name}/fork` makes an ordinary agent of it.\n\n" +
        "**What changes in the spaces:**\n\n" +
        "- The new home switches the package on, unless it had deliberately switched it off.\n" +
        "- The previous home keeps the package when it is a team space with a switch of its own for it, unless `keep_in_previous_home` is `false`. A previous home the package reaches another way keeps it in every case (see `keep_in_previous_home`). A team space that keeps it without the offer is then listed by `GET /api/packages/{scope}/{name}/shares`.\n" +
        "- Every other space keeps the package as it is.\n\n" +
        "**An integration's OAuth clients** follow it to the new home:\n\n" +
        "- A client is available in the new home from then on.\n" +
        "- With `keep_in_previous_home`, a team space left behind keeps the clients it had.\n" +
        "- Otherwise a client not offered to every team space stops serving the previous home, unless it still reaches it another way. The space loses it as its default client, connections made with it stop being shared there, and schedules there naming one are disabled. The move is refused with `409 connection_pinned` when an administrator's pin or the organization's default names such a connection there.\n\n" +
        "The move is audited, as is each client whose access changed." +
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
                    "Whether the space left behind keeps the package.\n\n" +
                    "- `true` (the default): it keeps the package, with its settings and schedules.\n" +
                    "- `false`: it loses the package and its settings there, and the schedules of the package in that space are disabled (`disabled_reason: package_removed`). It asks no permission beyond the move's.\n\n" +
                    "Two cases ignore the flag:\n\n" +
                    "- A space the package reaches another way keeps it, with its settings and schedules: a team space the organization's offer reaches, or a personal space whose owner had it on in one of their team spaces.\n" +
                    "- Otherwise a personal space loses it, and so does a team space with no switch of its own for it.",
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
            "The destination is a personal space (`home_move_into_personal_space`). A personal space homes only what is created or forked in it — fork the package for a private copy. Or the package is the caller's personal assistant (`assistant_not_shareable`). Or (`connection_pinned`) an integration's OAuth client would stop serving the old home while an admin pin or org default there names a connection it minted. RFC 9457 problem+json.",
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
        "Shares a package with one team space outside its home. The same as switching it on there with `POST /api/spaces/{id}/packages`, for a caller who may share it.\n\n" +
        "**Who may do this.** The caller needs the package type's `share` permission in the package's home. The `admin` and `builder` roles carry it; an API key never does. A system package is refused with `403`: every space already has it.\n\n" +
        "**On or off.** The package arrives switched on when the caller may activate packages of its type in the target space, and off otherwise: it runs with that space's credentials, so its members then switch it on themselves.\n\n" +
        "**Refusals:**\n\n" +
        "- `400 validation_failed` on `spaceId` (`personal_space`): a personal space takes no share. It has what its owner's teams use.\n" +
        "- `404`: a space the caller does not reach.\n" +
        "- `409 share_target_is_home`: the package already lives there.\n" +
        "- `409 space_covered_by_axis`: the package is already offered to every team space. Turn `all_team_spaces` off with `PUT /api/packages/{scope}/{name}/access` to choose spaces one by one.\n" +
        "- `409 package_has_no_version`: outside its home a package runs its latest published version, and it has none.\n\n" +
        "Sharing the same package twice answers `201` with the same entry and leaves its switch as it stands.\n\n" +
        "**Warnings.** Sharing an agent activates none of its integrations. When the agent is on in the target and the caller may activate there, `warnings[]` holds one `integration_not_active` item per integration that is not active in that space. `required` says whether a launch is refused until it is active, or starts without it. Activate it with `POST /api/spaces/{id}/packages`.",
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
            "The target space is the package's own home (`share_target_is_home`), the package has no published version to place (`package_has_no_version` — publish one, then share), or the offer's team axis already reaches every team space (`space_covered_by_axis`). Or the package is a personal assistant (`assistant_not_shareable`). RFC 9457 problem+json.",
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
        "Withdraws a package from a team space outside its home. Its settings there are deleted, nobody can read or run it there any more, and its schedules in that space are disabled (`disabled_reason: package_removed`).\n\n" +
        "**Who may do this.** Either side: a caller with the type's `share` permission in the package's home, or one who may deactivate packages of its type in the target space. A system package is refused with `403`.\n\n" +
        "**Refusals:**\n\n" +
        "- `404`: the package is not placed in that team space outside its home, or the space is a personal one.\n" +
        "- `409 space_covered_by_axis`: the package is offered to every team space. Turn `all_team_spaces` off with `PUT /api/packages/{scope}/{name}/access` to choose spaces one by one.\n\n" +
        "The audit log records which side withdrew it (`authority`: `home` or `recipient`).",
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
            "The team space id (`spc_…`), the `spaceId` of a `GET …/shares` entry. A malformed id is a `400`.",
        },
      ],
      responses: {
        "204": {
          description:
            "Placement removed, with its settings; the package's schedules in that space are disabled (`package_removed`).",
        },
        "400": { $ref: "#/components/responses/ValidationError" },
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
        "Sets who has a package outside its home, in one call. The body is the complete access, both fields required:\n\n" +
        "- `all_team_spaces`: offers the package to every team space of the organization, present and future.\n" +
        "- `space_ids`: the team spaces chosen one by one, never the home. It must be empty while `all_team_spaces` is `true`.\n\n" +
        "To add or withdraw a single space, use `POST` or `DELETE /api/packages/{scope}/{name}/shares`. To change the package's home as well, follow the order given by `PUT /api/packages/{scope}/{name}/home`.\n\n" +
        "**Who may do this.** The caller needs the package type's `share` permission in its home. Changing `all_team_spaces` also takes an owner or admin of the organization, with a user credential that is not limited to spaces. A system package has no home: every change to it takes such an owner or admin, and its `space_ids` stays empty.\n\n" +
        "**Offering to every team space** switches the package on in each team space that holds no switch of its own for it. A space that switched it off keeps it off. The spaces chosen until then keep their switch, settings and schedules, and depend on the offer from then on.\n\n" +
        "**Ending the offer** withdraws the package from every space it reached, except its home and those listed in `space_ids`. Each withdrawn space loses its settings there, and its schedules of the package are disabled (`disabled_reason: package_removed`). A package the deployment activates by default stays where it is.\n\n" +
        "**Choosing spaces:**\n\n" +
        "- A space added receives the package switched on when the caller may activate it there or when the offer that ends was running it there, and off otherwise.\n" +
        "- A space removed loses the package and its settings there; its schedules in that space are disabled (`disabled_reason: package_removed`).\n" +
        "- A space the caller cannot see is left as it is. The answer's `space_ids` lists only the spaces they see.\n\n" +
        "**Refusals:**\n\n" +
        "- `400 validation_failed` on `space_ids`: spaces were listed together with `all_team_spaces`. On `space_ids[i]`: that space is personal (`personal_space`) or is the home (`home_space`).\n" +
        "- `400`: `all_team_spaces: true` on a system package the deployment already activates by default. Narrowing an offer is accepted.\n" +
        "- `404`: a space does not exist or the caller cannot see it.\n" +
        "- `409 package_has_no_version`: outside its home a package runs its latest published version, and it has none.\n\n" +
        "**The answer** is the access now in force. For an agent, `warnings[]` names the integrations it declares that are missing somewhere:\n\n" +
        "- `integration_not_offered`: the integration's own offer does not reach every space the agent's reaches.\n" +
        "- `integration_not_active`: the integration is not active in a space where the agent has just been switched on.\n\n" +
        "A body equal to the current access changes nothing. A change is audited as `package.access_changed`, with one `package.space_entered` or `package.space_left` per space.",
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
            "`validation_failed`: `space_ids` beside `all_team_spaces: true`, a repeated space, the package's home (`space_ids[i]` coded `home_space`) or a personal space (coded `personal_space`); `invalid_request` for `space_ids` on a system package, or for `all_team_spaces: true` on one the deployment already activates by default.",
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
            "The package has no published version to offer or place (`package_has_no_version` — publish one, then retry), or is a personal assistant (`assistant_not_shareable`). RFC 9457 problem+json.",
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
        "Copies a package into the space named by `X-Space-Id`, under the organization's scope. It serves for a package the organization cannot edit, such as a system package. A package already under the organization's scope is a `400`, except the caller's own personal assistant. A name the organization already uses is a `409 name_collision`: send another `name`.\n\n" +
        "The copy is made from the source's latest published version: its manifest, content and files. The copy of an agent loses from its selection the tools that act in Appstrate. The copy's first version is published at once. A source with no published version is a `400`.\n\n" +
        "**Your personal assistant** has no version: the copy is made from what it holds now, and `name` is required (`400` naming the field), which becomes the copy's `display_name` too. The copy is an ordinary agent. It takes neither the memory, the conversations, the schedules nor the model settings. Another person's assistant is a `404`.\n\n" +
        "**Who may do this.** The caller needs the source type's `write` permission in the destination space, and its `read` permission in a space where the source is placed, whichever space `X-Space-Id` names.\n\n" +
        "To copy from another organization, the caller must use their own sign-in (not an API key or a third-party application's token) and be a member of that organization who may read the package. A credential bound to one space cannot, and a published version alone does not make a package visible.",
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
                    "Custom name for the forked package (slug format). Defaults to the source package name. Required when the source is the caller's personal assistant.",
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
            "Already owned, unsupported type, no published version, a personal assistant copied without a `name`, or a source manifest the type's write policy refuses (an integration's non-snake_case identity claim key). RFC 9457 problem+json with `code` one of `invalid_request` (already owned / no published version / unsupported type / missing `name`, in `param`) or `validation_failed` (`errors[].field` names the manifest key).",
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
            "The SOURCE package's published artifact cannot be read: it expands past the platform's decompression ceiling and was refused (`package_archive_unreadable`), or the source's latest published version exists but its archive is gone from storage (`version_artifact_unavailable`). Nothing was written: the fork is rejected while reading the source, before the name-collision check and before any package or version row is created, so there is no partial copy to clean up. A published source is always a package the calling organization does NOT own, so the caller cannot repair the source — report it to whoever publishes it (or to the platform operator if it is a system package). RFC 9457 problem+json.",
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
      description:
        "List the integration packages " +
        listPackagesSharedDescription +
        "\n\nA system integration is not on by default: it is listed once switched on, apart from those bound to the run itself.",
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
        "Publishes the integration's draft as a version, which never changes afterwards. The version number is the manifest's, unless `version` gives another." +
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
        "Replaces the integration's draft with the content of a published version. No version is created." +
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
        "Deletes a published version of an integration for good. A dist-tag that named it moves to the next best stable version." +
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
        "Returns an integration package with its `manifest` and its `content` (the `INTEGRATION.md`, or the manifest as text when it has none). For the integration as a space uses it, with its connections, read `GET /api/integrations/{packageId}`." +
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
