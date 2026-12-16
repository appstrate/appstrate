// SPDX-License-Identifier: Apache-2.0

import { REQUEST_ID_ONLY_HEADERS, STD_RESPONSE_HEADERS } from "../headers.ts";
import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";
import { connectionIdSetJsonSchema } from "./integrations.ts";
import {
  connectionConflictContent,
  runListPage,
  scopedRunListValidationError,
} from "../responses.ts";
import { ORG_READ_REACH, packageIdFilterParameter } from "../parameters.ts";
import { NULLABLE_GENERATION } from "../schemas.ts";

/**
 * The 409 both schedule writes answer when an armed schedule leaves a connection choice open, or
 * a default to take.
 */
const scheduleConnectionNotChosen = {
  description:
    "`missing_integration_connection` — the schedule is (or stays) enabled and nothing names the connections a fire binds for an integration: no `connection_overrides` entry, no pin (an admin's, or the actor's own for the agent) and no org default, while its actor holds one connection or several, or only connections other members share. An unattended run cannot ask, and the actor's one connection bound by default becomes that question at their next connection, so the set is named at this write — by the server itself when the caller writes for itself (that one connection is stored in `connection_overrides`, so this refusal then means several connections or only shared ones); a write for another member is never refused `must_choose_connection`, whatever connections its actor holds: the write does not depend on what that member holds, so it does not tell it; a fire binds the actor's one connection by default and, over several own connections with no pin, is refused over a choice still open (see below), which the schedule's `disabled_reason` and the failed run then show to whoever reads them. `errors[]` carries one `must_choose_connection` item per such integration (`field: integrations.<id>`), with `candidate_connections` to name in `connection_overrides` — or `override_connection_unavailable` when a set `connection_overrides` names a connection the actor cannot reach (deleted, unshared, or another identity's), which only a new pick clears — or `override_outranked` when a set in `connection_overrides` names a connection outside the set an admin pin or an enforced org default binds for that integration when that governance allows no additions, which outranks it (name only connections of that set, or drop the override; an admin pin that allows additions accepts them) — or `auth_serves_no_selected_tool` when the schedule's own `connection_overrides` binds a connection on an auth exposing none of the agent's selected tools (`connection_id` names it; bound by a pin or default instead, it is accepted here) — or `required_integration_unbound` when the schedule's own `connection_overrides` sets `[]` on an integration the agent marks `required` and no admin pin or enforced org default imposes a set (`source: schedule_override`) — or `connection_set_too_large` when the schedule's additions take the imposed set past the cap. Judged for the schedule's actor against the definition it fires (`version_override`). A caller writing a schedule whose actor is ANOTHER MEMBER binds only what both reach: on every write (enabled or not), a `connection_overrides` set naming a connection that is not shared is refused as `override_connection_unavailable`, the same answer whatever the id; a set is exempt only when this write changes neither the actor nor that set, and an item about a connection of that set that is not shared names no label or account. For an END-USER actor the caller picks among all of its connections and names one in `connection_overrides`. Every other connection problem (not connected, needs reconnection, missing scopes, inactive integration) is accepted here: it is repaired without editing the schedule, and a fire it still blocks records a failed run and leaves the schedule enabled. A fire refused over one of the items above records a failed run and disables the schedule (`disabled_reason: connection_choice_invalid`), which then stays disabled until it is re-enabled. A non-required integration a fire would start without is reported in the success body's `warnings` instead. — Or `model_credential_required`: the effective model (`model_id_override`, else the agent's model in the space, else the organization default) is served only by each member's own credential; a schedule spends organization credentials only, so every fire would fail. — Or `schedule_governance_changed`: the write leaves the schedule enabled, and the admin pin of the agent, the actor's own pin for it or the space's org default of an integration its connections were judged under, or of one its `connection_overrides` names, changed between that judgment and the write (a concurrent pin or default write or delete); nothing was written — reload and retry.",
  headers: REQUEST_ID_ONLY_HEADERS,
  content: connectionConflictContent,
};

/** The `packageId` filter of both schedule lists. */
const schedulePackageFilter = packageIdFilterParameter("schedules", "list");

/** A schedule write's success body: the schedule, plus what its fires would start without. */
const scheduleWriteSchema = {
  allOf: [
    { $ref: "#/components/schemas/Schedule" },
    {
      type: "object",
      required: ["warnings"],
      properties: {
        warnings: {
          type: ["array", "null"],
          description:
            "Declared, non-required integrations the schedule's fires would start without (a `required` integration in the same state is a 409 instead). `null` when this write judged nothing to report: the schedule is disabled, the write moves nothing a fire resolves its connections with (actor, `connection_overrides`, `version_override`, `dependency_overrides`, or switching it on), or the actor is another platform member — whose connections the caller must not learn of, so their absence is withheld. `[]` when the write was judged and its fires lack nothing.",
          items: { $ref: "#/components/schemas/ConnectionResolutionWarning" },
        },
      },
    },
  ],
};

/** The answer of both schedule lists (`GET /api/schedules`, `GET /api/orgs/{orgId}/schedules`). */
const scheduleListResponses = {
  "200": {
    description: "Schedule list",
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
              items: { $ref: "#/components/schemas/Schedule" },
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

/** The answers of both schedule reads (`GET /api/schedules/{id}`, `GET /api/orgs/{orgId}/schedules/{id}`). */
const scheduleReadResponses = {
  "200": {
    description: "Schedule details",
    headers: {
      ...STD_RESPONSE_HEADERS,
      ETag: {
        description:
          "The schedule's version (its `updatedAt` in milliseconds, quoted). Send it as `If-Match` on `PATCH /api/schedules/{id}` to refuse overwriting a write you have not seen.",
        schema: { type: "string" },
      },
    },
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/Schedule" },
        example: {
          id: "sched_cm1abc456def789",
          packageId: "@acme/email-sorter",
          userId: "usr_r3t5w8y1z6",
          endUserId: null,
          orgId: "org_r3t5w8y1z6",
          spaceId: "spc_9c1f4a2e-7b30-4d58-9a61-2e5c8f0b3d47",
          name: "Weekday morning sort",
          enabled: true,
          disabled_reason: null,
          cron_expression: "0 9 * * 1-5",
          timezone: "Europe/Paris",
          input: { folder: "inbox", maxEmails: 50 },
          generation_config_override: null,
          model_id_override: null,
          proxy_id_override: null,
          version_override: "1.2.0",
          connection_overrides: null,
          dependency_overrides: null,
          last_run_at: "2026-01-15T09:00:00Z",
          next_run_at: "2026-01-16T09:00:00Z",
          createdAt: "2026-01-14T14:00:00Z",
          updatedAt: "2026-01-15T09:00:05Z",
          agent_name: "Email Sorter",
          actor_name: "Pierre",
          actor_type: "user",
          running_runs: 0,
          unread_count: 2,
          last_run_number: 12,
        },
      },
    },
  },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
  "404": { $ref: "#/components/responses/NotFound" },
};

export const schedulesPaths = {
  "/api/schedules": {
    get: {
      operationId: "listSchedules",
      tags: ["Schedules"],
      summary: "List all schedules",
      description:
        "List the schedules of the space, every agent's or one agent's (`packageId`). Any other query parameter is rejected with `400`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        schedulePackageFilter,
      ],
      responses: {
        ...scheduleListResponses,
        "400": { $ref: "#/components/responses/ValidationError" },
      },
    },
  },
  "/api/orgs/{orgId}/schedules": {
    get: {
      operationId: "listOrgSchedules",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Schedules"],
      summary: "List schedules across the organization's spaces",
      description:
        "Read-only list of the schedules of every space of the organization where the caller holds `schedules:read`, oldest first. Each row carries its `spaceId`; map it to a name with `GET /api/spaces`. The run counters (`running_runs`, `last_run_number`, `unread_count`) follow the row's space: they span every run of the schedule where the caller holds `runs:read-all` there, the caller's own runs otherwise. A caller who reads schedules in no space gets an empty list. `packageId` narrows it to one agent's schedules; any other query parameter is rejected with `400`. " +
        ORG_READ_REACH,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, schedulePackageFilter],
      responses: {
        ...scheduleListResponses,
        "400": { $ref: "#/components/responses/ValidationError" },
      },
    },
  },
  "/api/orgs/{orgId}/schedules/{id}": {
    get: {
      operationId: "getOrgSchedule",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Schedules"],
      summary: "Get a schedule in any space of the organization",
      description:
        "One schedule, in whichever space of the organization holds it — `GET /api/schedules/{id}` without naming the space, with the same body and `ETag`, judged in the schedule's own space: it needs `schedules:read` there, and its run counters follow the caller's run-read grant there. The schedule carries its `spaceId`; every act on it (update, delete, its runs) goes to its single-space route in that space. 404, the same as for an unknown id, for a schedule in a space the caller does not reach or does not read schedules in. " +
        ORG_READ_REACH,
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: scheduleReadResponses,
    },
  },
  "/api/agents/{scope}/{name}/schedules": {
    get: {
      operationId: "listAgentSchedules",
      tags: ["Schedules"],
      summary: "List schedules for an agent",
      description: "List all cron schedules configured for a specific agent.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Schedule list",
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
                    items: { $ref: "#/components/schemas/Schedule" },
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
      operationId: "createSchedule",
      tags: ["Schedules"],
      summary: "Create a schedule",
      description: "Create a cron schedule for an agent.",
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
              required: ["cron_expression"],
              properties: {
                name: { type: "string" },
                cron_expression: {
                  type: "string",
                  minLength: 1,
                  description: "Cron expression (e.g. '0 9 * * 1-5')",
                },
                timezone: { type: "string", default: "UTC" },
                input: { type: "object", additionalProperties: true },
                generation_config_override: {
                  $ref: "#/components/schemas/ModelGenerationSettings",
                  description:
                    "Temperature/reasoning overrides applied to every run fired by this schedule.",
                },
                model_id_override: {
                  type: "string",
                  description:
                    "Override the persisted model on every run triggered by this schedule. It must be bound to an organization credential (a schedule never spends a member's own credential): a model each member serves with their own is a 409 `model_credential_required`. When unset, the effective model is the agent's model in the space, else the organization default, and the same rule applies to it.",
                },
                proxy_id_override: {
                  type: "string",
                  description:
                    "Override the persisted proxy on every run triggered by this schedule.",
                },
                version_override: {
                  type: "string",
                  description:
                    "Which agent definition every run triggered by this schedule executes: `draft`, `published`, or a version spec (exact version, dist-tag, or semver range). Omitting it is identical to `published` (latest published version; the working copy is opt-in via `draft` only). `draft` requires WRITE authority on the agent at THIS write — `403 draft_not_writable` otherwise — and is not re-checked at fire time, the way `connection_overrides` are frozen here too. The selected definition (manifest + prompt) is resolved at each fire — a schedule inheriting (`published`) on a never-published agent skips the fire and logs a warning until a version is published or `draft` is selected.",
                },
                connection_overrides: {
                  type: "object",
                  description: `Per-integration connection sets frozen on the schedule row. Map of sets: \`{ "@scope/integration": ["<connection_id>", ...] }\`, 0..${MAX_CONNECTIONS_PER_INTEGRATION} per integration, always an ARRAY; \`[]\` fires without the integration (see the set schema). Resolved through the cascade \`IntegrationAgentResolution\` describes: this field is the launch-override layer of every fire, and a fire takes no fallback: when the caller writes for itself, the server names the one own connection its fallback binds for each integration the set leaves unpicked that no admin pin or enforced org default governs (an imposed set takes no fallback), and stores it (a write for another member stores none: it may name only a connection shared in the space, and when none is named and the member has not pinned one, a fire binds their one own connection, or is refused over several and disables the schedule, see 409). Under an admin pin or an enforced org default the governing set is an imposed floor, bound whole at every fire whatever the set says: the set names additions only (naming only imposed connections, or \`[]\` meaning no addition, changes nothing), and a connection outside the floor is accepted only when the admin pin allows additions, \`override_outranked\` otherwise (see 409); a floor plus additions above ${MAX_CONNECTIONS_PER_INTEGRATION} is refused too (\`connection_set_too_large\`). The set is stored as named, imposed ids included: the dashboard writes the additions only. Stored on \`package_schedules.connection_overrides\` and replayed on every fire. Ids that are not uuids, and a key that names no integration the fired agent declares, are refused here: 400 \`validation_failed\`, an \`errors[]\` item on \`connection_overrides.<id>\` (\`code: undeclared_connection_override\` for the key). \`[]\` on an integration the agent marks \`required\` adds nothing under an admin pin or an enforced org default and is accepted there; where nothing imposes a set it is refused as \`required_integration_unbound\` (see 409).`,
                  additionalProperties: connectionIdSetJsonSchema,
                },
                dependency_overrides: {
                  type: "object",
                  description:
                    'Per-dependency version overrides frozen on the schedule row. Shape: `{ "@scope/dep": "draft" | "<semver|dist-tag>" }`; keys may name a declared skill OR integration. Forwarded to each fired run so it resolves dependencies exactly as the schedule froze them. Each value must be `draft` or a resolvable version spec (semver range, exact version, or dist-tag); the protected tags `latest` and `published` are refused at this write rather than failing at every fire. A `draft` entry requires WRITE authority on THAT dependency, proved at THIS write (`403 draft_not_writable` naming it) and never re-checked at fire time — the authority belongs to the principal who wrote the schedule, frozen exactly as `connection_overrides` are. A key that names no declared skill or integration of the effective manifest is a `400 validation_failed` with an `errors[]` item `undeclared_dependency_override` on `dependency_overrides.<id>`, and it is raised BEFORE the authority gate — a typo is a malformed request, not a missing grant.',
                  additionalProperties: { type: "string" },
                },
                actor: {
                  type: "object",
                  description:
                    "Execution identity for runs this schedule fires. Provide exactly one of `userId` (an org member) or `endUserId` (an end-user of this space). Omit to default to the calling identity. The actor must be able to run agents in this space (the check every fire repeats) — else `400`. Requires `schedules:write`; naming ANOTHER member (`userId` other than the caller's) also requires the org role owner or admin on the user's own credential (an API key or a third-party OAuth client is refused), and naming an end user other than the caller takes an API key or the `api-keys:create` permission in the space — else `403 forbidden` with `param: actor`.",
                  properties: {
                    userId: { type: "string" },
                    endUserId: { type: "string" },
                  },
                  // Closed like the body around it: a typo here is stripped by
                  // an open object, the `oneOf` still counts one key, and the
                  // schedule freezes onto the wrong identity on every fire.
                  additionalProperties: false,
                  oneOf: [{ required: ["userId"] }, { required: ["endUserId"] }],
                },
              },
              // An unknown field is a 400, never a silent drop — the same rule
              // the other launch bodies publish (`paths/runs.ts`). It matters
              // most here: a schedule FREEZES this body and replays it on every
              // fire, so a stripped field is a wrong run forever.
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description:
            "Schedule created, plus `warnings`: the integrations its fires would start without.",
          headers: {
            ...STD_RESPONSE_HEADERS,
            ETag: {
              description:
                "The schedule's version (its `updatedAt` in milliseconds, quoted). Send it as `If-Match` on `PATCH /api/schedules/{id}` to refuse overwriting a write you have not seen.",
              schema: { type: "string" },
            },
          },
          content: {
            "application/json": {
              schema: scheduleWriteSchema,
              example: {
                id: "sched_cm1abc456def789",
                packageId: "@acme/email-sorter",
                userId: "usr_r3t5w8y1z6",
                endUserId: null,
                orgId: "org_r3t5w8y1z6",
                spaceId: "spc_9c1f4a2e-7b30-4d58-9a61-2e5c8f0b3d47",
                name: "Weekday morning sort",
                enabled: true,
                disabled_reason: null,
                cron_expression: "0 9 * * 1-5",
                timezone: "Europe/Paris",
                input: { folder: "inbox", maxEmails: 50 },
                generation_config_override: null,
                model_id_override: null,
                proxy_id_override: null,
                version_override: null,
                connection_overrides: null,
                dependency_overrides: null,
                last_run_at: null,
                next_run_at: "2026-01-16T09:00:00Z",
                createdAt: "2026-01-15T10:30:00Z",
                updatedAt: "2026-01-15T10:30:00Z",
                agent_name: "Email Sorter",
                actor_name: "Pierre",
                actor_type: "user",
                running_runs: 0,
                unread_count: 0,
                last_run_number: 0,
                warnings: [],
              },
            },
          },
        },
        "400": {
          description:
            "Validation error. Possible causes: missing/invalid cron expression (`code: invalid_cron_expression`), a timezone `cron-parser` cannot schedule against (`code: invalid_timezone`, `param: timezone`), invalid input, agent has file inputs (cannot be scheduled), or an actor that cannot run agents in this space (`code: schedule_actor_invalid`, `param: actor`).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "Insufficient permissions — including `forbidden` with `param: actor` when a caller who is not an org owner or admin on the user's own credential (an API key or a third-party OAuth client never is) names another member as `actor`, or when a caller who is neither an API key nor a holder of `api-keys:create` names an end user, and `draft_not_writable` when `version_override` is `draft` and the caller cannot WRITE the agent, or a `dependency_overrides` entry is `draft` on a dependency they cannot WRITE (the message names it). Authority is checked at this write; the scheduler does not re-check at fire time.",
        },
        // Shared with `PATCH /api/schedules/{id}`: both writes resolve the
        // manifest the schedule will FIRE, so both refuse a never-published
        // agent with `no_published_version`. Arming a schedule is an execution
        // decision, so this door also carries the activation refusal — LISTING
        // an agent's schedules does not.
        "404": {
          $ref: "#/components/responses/NoPublishedVersion",
          description:
            "`no_published_version` when the agent has never been published, `agent_not_found` when this space holds no placement for it, `agent_not_active_in_space` when it holds one that is switched OFF (switch it back on with `POST /api/spaces/{id}/packages`; its `active_in_spaces` names where this version and its required integrations are active, the caller holds `schedules:write` and the schedule’s actor can run agents).",
        },
        "409": scheduleConnectionNotChosen,
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
      },
    },
  },
  "/api/schedules/{id}": {
    get: {
      operationId: "getSchedule",
      tags: ["Schedules"],
      summary: "Get a schedule",
      description: "Get a single schedule by ID.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: scheduleReadResponses,
    },
    patch: {
      operationId: "updateSchedule",
      tags: ["Schedules"],
      summary: "Update a schedule",
      description:
        "Update a cron schedule (expression, timezone, enabled state, or input). Merge semantics (RFC 7396): an absent field is left unchanged, `null` clears a nullable one. A schedule whose actor is ANOTHER platform member than the caller lends that member's connections to every run, so any patch of it — whatever the fields, enabling and disabling included — requires the org role owner or admin on the user's own credential, never an API key or a third-party OAuth client (else `403 forbidden`); schedules running as the caller or as an end user need `schedules:write` only.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/IfMatch" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                name: { type: "string" },
                cron_expression: { type: "string" },
                timezone: { type: "string" },
                enabled: { type: "boolean" },
                input: { type: "object", additionalProperties: true },
                generation_config_override: {
                  ...NULLABLE_GENERATION,
                  description:
                    "Temperature/reasoning overrides for scheduled runs. Pass null to clear.",
                },
                model_id_override: {
                  type: ["string", "null"],
                  description:
                    "Same rule as on create: a model served only by each member's own credential is a 409 `model_credential_required`. Pass null to clear.",
                },
                proxy_id_override: { type: ["string", "null"] },
                version_override: {
                  type: ["string", "null"],
                  description:
                    "Version selector (`draft` | `published` | version spec). Pass `null` to clear (back to the latest published version; the working copy is opt-in via `draft` only). `draft` requires WRITE authority on the agent, but only when this patch MOVES the selector: re-sending the value the row already holds decides nothing and is never refused, so a member editing the cron of someone else's draft schedule is not asked for an authority the request does not exercise.",
                },
                connection_overrides: {
                  type: ["object", "null"],
                  description: `Per-integration connection sets frozen on the schedule, one array of 0..${MAX_CONNECTIONS_PER_INTEGRATION} connection ids per integration. Pass \`null\` to clear. Same array shape, same bounds and same cascade layer as on create. Its keys are judged against the definition the row fires after the patch, whenever the map or \`version_override\` moves: a key it does not declare is a 400 \`validation_failed\`. \`[]\` on an integration it marks \`required\` that no admin pin or enforced org default governs is refused as \`required_integration_unbound\` (see 409) when the schedule is, or stays, enabled; governed, \`[]\` only adds nothing to the imposed set. A disabled schedule stores it, and it is judged when the schedule is enabled.`,
                  additionalProperties: connectionIdSetJsonSchema,
                },
                dependency_overrides: {
                  type: ["object", "null"],
                  description:
                    'Per-dependency version overrides frozen on the schedule. Shape: `{ "@scope/dep": "draft" | "<semver|dist-tag>" }`; skill or integration ids. Pass `null` to clear. Each value must be `draft` or a resolvable version spec — same rule as on create. WRITE authority is proved per KEY and only for the keys this patch MOVES: a `draft` entry whose value the row already holds was proved at the write that introduced it, and re-sending it decides nothing.',
                  additionalProperties: { type: "string" },
                },
                actor: {
                  type: "object",
                  description:
                    "Re-point the schedule's execution identity. Provide exactly one of `userId` (an org member) or `endUserId` (an end-user of this space). Omit to leave the actor unchanged — it cannot be cleared. Changing the actor resets frozen `connection_overrides` unless this patch also supplies them. Requires `schedules:write`; changing it to ANOTHER member (`userId` other than the caller's) also requires the org role owner or admin on the user's own credential (an API key or a third-party OAuth client is refused), and changing it to an end user other than the caller takes an API key or the `api-keys:create` permission in the space — else `403 forbidden` with `param: actor`. A schedule already running as another member, or as an end user, takes the matching authority for any patch, this field included.",
                  properties: {
                    userId: { type: "string" },
                    endUserId: { type: "string" },
                  },
                  // Closed like the body around it: a typo here is stripped by
                  // an open object, the `oneOf` still counts one key, and the
                  // schedule freezes onto the wrong identity on every fire.
                  additionalProperties: false,
                  oneOf: [{ required: ["userId"] }, { required: ["endUserId"] }],
                },
              },
              // An unknown field is a 400, never a silent drop — the same rule
              // the other launch bodies publish (`paths/runs.ts`). It matters
              // most here: a schedule FREEZES this body and replays it on every
              // fire, so a stripped field is a wrong run forever.
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description:
            "Schedule updated, plus `warnings`: the integrations its fires would start without, `null` unless this write moves what they resolve with.",
          headers: {
            ...STD_RESPONSE_HEADERS,
            ETag: {
              description:
                "The schedule's version (its `updatedAt` in milliseconds, quoted). Send it as `If-Match` on `PATCH /api/schedules/{id}` to refuse overwriting a write you have not seen.",
              schema: { type: "string" },
            },
          },
          content: {
            "application/json": {
              schema: scheduleWriteSchema,
            },
          },
        },
        "400": {
          description:
            "Validation error. Possible causes: missing/invalid cron expression (`code: invalid_cron_expression`), a timezone `cron-parser` cannot schedule against (`code: invalid_timezone`, `param: timezone`), invalid input, or an enabled schedule whose actor cannot run agents in this space (`code: schedule_actor_invalid`, `param: actor`).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "Insufficient permissions — including `forbidden` when a caller who is not an org owner or admin on the user's own credential (an API key or a third-party OAuth client never is) patches a schedule running as another member (any field), or (with `param: actor`) changes `actor` to another member; a schedule running as an end user, and `actor` naming one, take an API key or `api-keys:create` instead; and `draft_not_writable` when the patch CHANGES `version_override` to `draft` and the caller cannot WRITE the agent, or changes a `dependency_overrides` entry to `draft` on a dependency they cannot WRITE. A value identical to the one already stored is an echo, not a decision, and is not judged.",
        },
        // Two causes, both on this one response: `loadScheduleOr404` runs
        // first (unknown schedule id — the dominant 404 here), and a patch
        // carrying `input` or `version_override` additionally runs the same
        // `assertScheduleTargetValid` the create route does, so repointing or
        // revalidating onto a never-published agent gets `no_published_version`
        // here too. The shared component's description names both.
        "404": { $ref: "#/components/responses/NoPublishedVersion" },
        // `must_choose_connection` / `override_outranked` / `auth_serves_no_selected_tool` need the
        // schedule to stay enabled; `override_connection_unavailable` on another member's schedule (an owner/admin
        // write) is judged on every write, disabled or not; the concurrent-write one can be raised
        // by any patch.
        "409": {
          ...scheduleConnectionNotChosen,
          description: `${scheduleConnectionNotChosen.description} — Or \`schedule_modified_concurrently\`: the schedule was written since this patch read it (\`updated_at\` moved: another patch, a connection delete or unshare, the removal of the pin or org default that alone named one of its connection sets, a fire disabling it for an actor who lost access or for its own connection choice, the actor's removal from the organization, or a lock on one of its input fields); nothing was written — reload the schedule and retry.`,
        },
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
      },
    },
    delete: {
      operationId: "deleteSchedule",
      tags: ["Schedules"],
      summary: "Delete a schedule",
      description:
        "Permanently delete a cron schedule. A schedule whose actor is ANOTHER platform member than the caller requires the org role owner or admin on the user's own credential, never an API key or a third-party OAuth client (else `403 forbidden`), on top of `schedules:delete`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "204": {
          description: "Schedule deleted",
          headers: STD_RESPONSE_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "Insufficient permissions — including `forbidden` when a caller who is not an org owner or admin on the user's own credential (an API key or a third-party OAuth client never is) deletes a schedule running as another member, or when a caller who is neither an API key nor a holder of `api-keys:create` deletes one running as an end user.",
        },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/schedules/{id}/runs": {
    get: {
      operationId: "listScheduleRuns",
      tags: ["Schedules"],
      summary: "List runs for a schedule",
      description:
        "List recent runs triggered by a specific schedule. Takes `schedules:read` AND a run read permission: the rows are runs, so `runs:read` lists the ones the caller launched — including the runs of the caller's own schedules — and `runs:read-all` the whole space. A credential holding `schedules:read` alone is rejected with 403.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        {
          name: "limit",
          in: "query",
          schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
        },
        {
          name: "startingAfter",
          in: "query",
          schema: { type: "string" },
          description:
            'Cursor: the id of the last run of the previous page. Follow the `Link; rel="next"` header instead of building it.',
        },
        { $ref: "#/components/parameters/RunStatusFilter" },
        { $ref: "#/components/parameters/RunSearch" },
        { $ref: "#/components/parameters/RunFields" },
      ],
      responses: {
        "200": runListPage,
        "400": scopedRunListValidationError,
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
} as const;
