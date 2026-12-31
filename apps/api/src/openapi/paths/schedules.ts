// SPDX-License-Identifier: Apache-2.0

import { REQUEST_ID_ONLY_HEADERS, STD_RESPONSE_HEADERS } from "../headers.ts";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";
import { connectionIdSetJsonSchema } from "./integrations.ts";
import {
  ASSISTANT_DASHBOARD_ONLY,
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
  description: `Something a fire needs is not settled; nothing was written.

\`missing_integration_connection\`: nothing names the connections a fire binds for an integration (no \`connection_overrides\` entry, no admin pin, no pin of the actor for this agent, no org default), and its actor holds one or several, or only connections other members share. An unattended run cannot ask. It is judged while the schedule is, or stays, enabled, for the actor, against the definition it fires.

A caller writing for itself is not refused over one own connection: the server stores it in \`connection_overrides\`. A write for another member is never refused \`must_choose_connection\`, whatever that member holds.

\`errors[]\` carries one item per integration (\`field: integrations.<id>\`):

- \`must_choose_connection\`: name one of \`candidate_connections\` in \`connection_overrides\`.
- \`override_connection_unavailable\`: the set names a connection the actor cannot reach (deleted, unshared, or another identity's). Only a new pick clears it.
- \`override_outranked\`: the set names a connection outside the one an admin pin or enforced org default imposes, and no additions are allowed.
- \`auth_serves_no_selected_tool\`: a connection of the set is on an auth exposing none of the agent's selected tools.
- \`required_integration_unbound\`: the set is \`[]\` on a \`required\` integration and nothing imposes a set.
- \`connection_set_too_large\`: the additions take the imposed set past the cap.

When the actor is another member, the caller binds only what both reach. On every write, enabled or not, a set naming an unshared connection is refused as \`override_connection_unavailable\`, the same answer whatever the id. A set is exempt only when the write changes neither the actor nor that set. For an end-user actor the caller picks among all of its connections.

Other connection problems (not connected, needs reconnection, missing scopes, inactive integration) are accepted here: they are repaired without editing the schedule, and a fire they block records a failed run. A fire refused over one of the items above records a failed run and disables the schedule (\`disabled_reason: connection_choice_invalid\`).

Or \`model_credential_required\`: the model a fire would use (\`model_id_override\`, else the agent's model in the space, else the organization default) is served only by each member's own credential, and a schedule spends organization credentials only.

Or \`schedule_governance_changed\`: a pin or org default the connections were judged under changed before the write. Reload and retry.`,
  headers: REQUEST_ID_ONLY_HEADERS,
  content: connectionConflictContent,
};

/** What each run says to the agent, of both schedule writes. */
const scheduleMessage = {
  type: ["object", "null"],
  description:
    "What each run says to the agent, apart from its parameters (`input`): a text alone, since a schedule sends no file. An agent takes one when the version the schedule runs (`version_override`, else the latest published) declares it: the `message` of its manifest. It is sent as written: no default, stored value or lock applies to it, and an input field named `message` is another thing. `null` or a blank text: nothing.",
  required: ["text"],
  properties: {
    text: {
      type: "string",
      description: `At most ${AGENT_MESSAGE_MAX_BYTES / 1024} KiB in UTF-8.`,
    },
  },
  additionalProperties: false,
} as const;

/** Why both schedule writes refuse what the runs would be launched with. */
const REQUEST_REFUSALS =
  "\n\nThe message and the input are refused as a launch refuses them:\n\n" +
  "- `agent_takes_no_message`: the agent declares no message; the refusal names its parameters;\n" +
  "- `message_required`: it needs a message to start;\n" +
  "- `message_too_large`: see `message.text`;\n" +
  "- `agent_requires_parameters`: a message for an agent that also requires a parameter this space locks with no value; without a message, that parameter is a `validation_failed`;\n" +
  "- `validation_failed`: the input does not match its schema, or `message` holds `files`;\n" +
  "- `locked_input_field`: the input sets a locked field.";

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
          description: `Non-required integrations the schedule's fires would start without (a \`required\` one in the same state is a \`409\`). \`[]\` when judged and nothing is missing.

\`null\` when nothing was judged: the schedule is disabled; the write changes nothing a fire resolves its connections with (actor, \`connection_overrides\`, \`version_override\`, \`dependency_overrides\`, or enabling it); or the actor is another member, whose missing connections are not disclosed.`,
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
          message: { text: "Sort the emails received since yesterday" },
          input: { folder: "inbox", maxEmails: 50 },
          generation_config_override: null,
          model_id_override: null,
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
      description: `The schedules of the space, of every agent or of one (\`packageId\`). Requires \`schedules:read\`. Any other query parameter is a \`400\`.`,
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
        `The schedules of every space of the organization where the caller holds \`schedules:read\`, oldest first. A caller who reads schedules in no space gets an empty list.

Each row carries its \`spaceId\` (names: \`GET /api/spaces\`). Its run counters (\`running_runs\`, \`last_run_number\`, \`unread_count\`) cover every run of the schedule with \`runs:read-all\` in that space, the caller's own otherwise.

\`packageId\` narrows to one agent; any other query parameter is a \`400\`.

` + ORG_READ_REACH,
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
        `The same body and \`ETag\` as \`GET /api/schedules/{id}\`, without naming the space. It needs \`schedules:read\` in the schedule's space. Update, delete and its runs use the single-space routes in that space.

\`404\`, as for an unknown id, for a schedule in a space the caller does not reach or does not read schedules in.

` + ORG_READ_REACH,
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
      description: `The schedules of one agent in the space. Requires \`schedules:read\`.`,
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
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    post: {
      operationId: "createSchedule",
      tags: ["Schedules"],
      summary: "Create a schedule",
      description: `Creates a cron schedule for an agent. Requires \`schedules:write\`; 10 per minute. The agent must be active in the space, and an agent with file inputs cannot be scheduled.

The write checks what a fire would: the version to run, the message with the input, the actor, the connections (\`409\`) and the model. A fire that cannot start records a failed run.`,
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
                message: scheduleMessage,
                input: { type: "object", additionalProperties: true },
                generation_config_override: {
                  $ref: "#/components/schemas/ModelGenerationSettings",
                  description:
                    "Temperature/reasoning overrides applied to every run fired by this schedule.",
                },
                model_id_override: {
                  type: "string",
                  description: `The model of every run this schedule fires; unset, the agent's model in the space, else the organization default. The model used must be served by an organization credential (\`409 model_credential_required\`): a schedule never spends a member's own credential.`,
                },
                version_override: {
                  type: "string",
                  description: `Which definition every fire runs: \`draft\`, \`published\` (the default: latest published version) or a version spec (exact version, dist-tag or semver range).

\`draft\` requires write authority on the agent, checked at this write only (\`403 draft_not_writable\`). The definition is resolved at each fire; one that no longer resolves records a failed run.`,
                },
                connection_overrides: {
                  type: "object",
                  description: `Connection sets frozen on the schedule: \`{ "@scope/integration": ["<connection_id>", ...] }\`, 0 to ${MAX_CONNECTIONS_PER_INTEGRATION} ids per integration, always an array. \`[]\` fires without the integration. This is the launch-override layer of every fire (cascade: \`IntegrationAgentResolution\`).

A fire takes no fallback. So when the caller writes for itself, the server stores, for each integration the set leaves unpicked and nothing imposes, the one own connection it would bind. A write for another member stores none and may name only shared connections; a fire then binds the member's one own connection, or is refused over several and disables the schedule.

Under an admin pin or an enforced org default, the imposed set is bound whole at every fire:

- this field names additions only; \`[]\`, or naming only imposed ids, changes nothing;
- an id outside the imposed set needs a pin that allows additions (\`override_outranked\`);
- more than ${MAX_CONNECTIONS_PER_INTEGRATION} in all is \`connection_set_too_large\`.

An id that is not a uuid, or a key naming no integration the fired agent declares (\`undeclared_connection_override\`), is a \`400 validation_failed\` on \`connection_overrides.<id>\`. \`[]\` on a \`required\` integration that nothing imposes is a \`409\` (\`required_integration_unbound\`).`,
                  additionalProperties: connectionIdSetJsonSchema,
                },
                dependency_overrides: {
                  type: "object",
                  description: `Version overrides of dependencies, frozen on the schedule: \`{ "@scope/dep": "draft" | "<version or dist-tag>" }\`. Keys name a declared skill or integration.

- A value is \`draft\` or a version spec (semver range, exact version or dist-tag). \`latest\` and \`published\` are refused.
- \`draft\` requires write authority on that dependency, checked at this write only (\`403 draft_not_writable\`).
- A key the fired definition does not declare is a \`400 validation_failed\` (\`undeclared_dependency_override\` on \`dependency_overrides.<id>\`), raised before the authority check.`,
                  additionalProperties: { type: "string" },
                },
                actor: {
                  type: "object",
                  description: `Who the fired runs act as: exactly one of \`userId\` (a member) or \`endUserId\` (an end-user of the space). Default: the caller. It must be able to run agents in the space (\`400 schedule_actor_invalid\`).

Naming another member takes the org role owner or admin on the user's own credential (never an API key or a third-party OAuth client). Naming an end-user other than the caller takes an API key or \`api-keys:create\`. Else \`403 forbidden\` with \`param: actor\`.`,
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
                message: { text: "Sort the emails received since yesterday" },
                input: { folder: "inbox", maxEmails: 50 },
                generation_config_override: null,
                model_id_override: null,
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
          description: `Validation error. Possible causes: missing/invalid cron expression (\`code: invalid_cron_expression\`), a timezone \`cron-parser\` cannot schedule against (\`code: invalid_timezone\`, \`param: timezone\`), a message or an input that cannot launch a run (below), an agent with file inputs, or an actor that cannot run agents in this space (\`code: schedule_actor_invalid\`, \`param: actor\`).${REQUEST_REFUSALS}`,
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
            "Insufficient permissions — including `forbidden` with `param: actor` when a caller who is not an org owner or admin on the user's own credential (an API key or a third-party OAuth client never is) names another member as `actor`, or when a caller who is neither an API key nor a holder of `api-keys:create` names an end user, and `draft_not_writable` when `version_override` is `draft` and the caller cannot WRITE the agent, or a `dependency_overrides` entry is `draft` on a dependency they cannot WRITE (the message names it). Authority is checked at this write; the scheduler does not re-check at fire time.\n\n" +
            ASSISTANT_DASHBOARD_ONLY,
        },
        // Shared with `PATCH /api/schedules/{id}`: both writes resolve the
        // manifest the schedule will FIRE, so both refuse a never-published
        // agent with `no_published_version`. Arming a schedule is an execution
        // decision, so this door also carries the activation refusal — LISTING
        // an agent's schedules does not.
        "404": {
          $ref: "#/components/responses/NoPublishedVersion",
          description:
            "`no_published_version` when the agent has never been published, `agent_not_found` when this space holds no placement for it, `agent_not_active_in_space` when it holds one that is switched OFF (switch it back on with `POST /api/spaces/{id}/packages`; its `active_in_spaces` names where this version and its required integrations are active, the caller holds `schedules:write` and the schedule’s actor can run agents). `not_found` for an unknown `model_id_override` or a `version_override` that names no version.",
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
      description: `Updates a schedule: name, expression, timezone, enabled state, message, input, overrides or actor. Requires \`schedules:write\`. Merge semantics (RFC 7396): an absent field is unchanged, \`null\` clears a nullable one.

The message and the input are judged together when the patch sends either of them or \`version_override\`, or turns the schedule back on. Turning it off is accepted whatever they hold.

A schedule running as another member lends that member's connections to its runs. Any patch of it, enabling and disabling included, takes the org role owner or admin on the user's own credential, never an API key or a third-party OAuth client (\`403 forbidden\`). A schedule running as an end-user takes an API key or \`api-keys:create\`.`,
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
                message: scheduleMessage,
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
                  description: `Changes who the fired runs act as: exactly one of \`userId\` or \`endUserId\`. Omit to keep the actor; it cannot be cleared. Changing it resets \`connection_overrides\` unless this patch also sends them.

The authority rules are those of create. A schedule already running as another member, or as an end-user, takes the matching authority for any patch.`,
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
          description: `Validation error. Possible causes: missing/invalid cron expression (\`code: invalid_cron_expression\`), a timezone \`cron-parser\` cannot schedule against (\`code: invalid_timezone\`, \`param: timezone\`), a message or an input that cannot launch a run (below), \`message\`, \`input\` or \`version_override\` sent for an agent with file inputs, or an enabled schedule whose actor cannot run agents in this space (\`code: schedule_actor_invalid\`, \`param: actor\`).${REQUEST_REFUSALS}`,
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
            "Insufficient permissions — including `forbidden` when a caller who is not an org owner or admin on the user's own credential (an API key or a third-party OAuth client never is) patches a schedule running as another member (any field), or (with `param: actor`) changes `actor` to another member; a schedule running as an end user, and `actor` naming one, take an API key or `api-keys:create` instead; and `draft_not_writable` when the patch CHANGES `version_override` to `draft` and the caller cannot WRITE the agent, or changes a `dependency_overrides` entry to `draft` on a dependency they cannot WRITE. A value identical to the one already stored is an echo, not a decision, and is not judged.\n\n" +
            ASSISTANT_DASHBOARD_ONLY,
        },
        // `loadScheduleOr404` runs first (unknown schedule id — the dominant
        // 404 here). A patch judged against the manifest its fires replay
        // resolves it as create does (`resolveAgentRunVersion`), so a
        // never-published agent gets `no_published_version` here too. The
        // description lists when, and every other cause.
        "404": {
          $ref: "#/components/responses/NoPublishedVersion",
          description:
            "The schedule id is unknown in this space (checked first). `no_published_version` when the patch carries `message`, `input`, `version_override`, `connection_overrides` or `dependency_overrides`, or turns the schedule back on, and the agent it would fire has no published version. `not_found` for an unknown `model_id_override` or a `version_override` that names no version.",
        },
        // `must_choose_connection` / `override_outranked` / `auth_serves_no_selected_tool` need the
        // schedule to stay enabled; `override_connection_unavailable` on another member's schedule (an owner/admin
        // write) is judged on every write, disabled or not; the concurrent-write one can be raised
        // by any patch.
        "409": {
          ...scheduleConnectionNotChosen,
          description: `${scheduleConnectionNotChosen.description}

Or \`schedule_modified_concurrently\`: the schedule was written since this patch read it (another patch, a connection deleted or unshared, the removal of a pin or org default, a fire disabling it, the actor leaving the organization, or a field lock). Nothing was written; reload and retry.`,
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
      description: `Deletes a schedule. Requires \`schedules:delete\`. One running as another member also takes the org role owner or admin on the user's own credential, never an API key or a third-party OAuth client (\`403 forbidden\`).`,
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
            "Insufficient permissions — including `forbidden` when a caller who is not an org owner or admin on the user's own credential (an API key or a third-party OAuth client never is) deletes a schedule running as another member, or when a caller who is neither an API key nor a holder of `api-keys:create` deletes one running as an end user.\n\n" +
            ASSISTANT_DASHBOARD_ONLY,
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
      description: `The runs this schedule fired, newest first. Takes \`schedules:read\` and a run read permission: \`runs:read\` lists those the caller can read as its own, \`runs:read-all\` every one in the space. \`schedules:read\` alone is a \`403\`. An unknown schedule id gives an empty list.`,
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
        { $ref: "#/components/parameters/RunExchangeId" },
        { $ref: "#/components/parameters/RunAwaitingAnswer" },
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
