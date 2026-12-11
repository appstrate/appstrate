// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS, REQUEST_ID_ONLY_HEADERS } from "../headers.ts";
import { agentNotActiveContent } from "../responses.ts";
import {
  AGENT_INPUT_SETTINGS_PROPERTIES,
  inForce,
  NULLABLE_GENERATION,
  NULLABLE_RUN_SIZE,
} from "../schemas.ts";
import { ORG_READ_REACH } from "../parameters.ts";
import { SPACE_ID_RE } from "@appstrate/db/ids";
import { RUN_SIZES } from "@appstrate/db/schema";

const RUN_SIZE = { type: "string", enum: [...RUN_SIZES] };

/** The run-size resource of an agent in a space, answered by both verbs of `…/run-size`. */
const AGENT_RUN_SIZE_RESPONSE = {
  type: "object",
  required: [
    "run_size",
    "organization",
    "in_force",
    "default_size",
    "applied",
    "sandboxed",
    "sizes",
  ],
  properties: {
    run_size: {
      ...NULLABLE_RUN_SIZE,
      description:
        "The size stored for this agent in this space; null = inherit the organization's size, else the default size.",
    },
    organization: {
      type: "object",
      required: ["run_size"],
      description:
        "The organization's level of this agent's settings, which the space inherits where it stores none (`PATCH /api/org-packages/{scope}/{name}/settings`).",
      properties: {
        run_size: {
          ...NULLABLE_RUN_SIZE,
          description: "The size the organization stores for this agent; null = none.",
        },
      },
    },
    in_force: inForce(
      RUN_SIZE,
      "The size a run launched now gets: the space's size, else the organization's, else the default size, held under the instance's ceiling, and the level that names it (`default` when neither does).",
    ),
    default_size: {
      ...RUN_SIZE,
      description:
        "The size a run gets on this instance when nothing is stored at either level: the default size, held under the ceiling.",
    },
    applied: {
      type: "boolean",
      description:
        "Whether a run of this agent is sized: this instance's execution backend applies run sizes, and the run has a sandbox (`sandboxed`). When false the size is stored but changes no run's memory or CPU.",
    },
    sandboxed: {
      type: "boolean",
      description:
        "Whether a run of this agent has a sandbox, the machine a size applies to: the agent declares an integration with a local source, which runs it in its container; a run without one executes in the platform process. Judged on the manifest a launch without a version runs.",
    },
    sizes: {
      type: "array",
      description: "Every size, smallest first.",
      items: {
        type: "object",
        required: ["size", "memory_mb", "cpu", "allowed", "held_size"],
        properties: {
          size: RUN_SIZE,
          memory_mb: { type: "integer", description: "Memory allocated to this size, in MiB." },
          cpu: {
            type: "number",
            description:
              "CPUs a run of this size gets on this instance: the size's CPUs, held under the execution backend's own CPU ceiling.",
          },
          allowed: { type: "boolean", description: "Whether the instance ceiling allows it." },
          held_size: {
            ...RUN_SIZE,
            description:
              "The size a run configured at this one gets: itself, or the largest size the instance ceiling allows.",
          },
        },
      },
    },
  },
};

const persistenceActorId = {
  name: "actor_id",
  in: "query",
  required: false,
  schema: { type: "string", minLength: 1 },
  description:
    "Required for `actor_type=user` or `end_user`. Omit for shared rows or when no actor type is selected.",
};

/** The query of both persistence reads: one space's, and the one spanning spaces. */
const PERSISTENCE_QUERY = [
  {
    name: "kind",
    in: "query",
    required: false,
    schema: { type: "string", enum: ["pinned", "memory"] },
    description: "Limit the response to one kind. Omitted → both.",
  },
  {
    name: "actor_type",
    in: "query",
    required: false,
    schema: { type: "string", enum: ["user", "end_user", "shared"] },
    description:
      "Scope override, honoured only for a caller holding `persistence:delete` (ignored otherwise). Omitted → that caller sees every actor's rows; every other caller sees their own actor scope.",
  },
  persistenceActorId,
  {
    name: "runId",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Narrow `memories` and `pinned` to rows touched during a specific run.",
  },
];

/** The `spaceId` every persistence row carries, on both reads. */
const persistenceRowSpace = {
  spaceId: {
    type: "string",
    pattern: SPACE_ID_RE.source,
    description: "The space this row belongs to.",
  },
};

/** Both persistence reads return the same snapshot and refusals. */
const persistenceResponses = {
  "200": {
    description:
      "The agent's persistence snapshot: one resource holding both kinds, each omitted when `kind` names the other.",
    headers: STD_RESPONSE_HEADERS,
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["object"],
          properties: {
            object: { type: "string", enum: ["agent_persistence"] },
            pinned: {
              type: "array",
              items: {
                type: "object",
                required: [
                  "id",
                  "key",
                  "content",
                  "runId",
                  "actor_type",
                  "actor_id",
                  "createdAt",
                  "updatedAt",
                  "spaceId",
                ],
                properties: {
                  id: { type: "integer" },
                  key: { type: "string" },
                  content: {},
                  runId: { type: ["string", "null"] },
                  actor_type: { type: "string", enum: ["user", "end_user", "shared"] },
                  actor_id: { type: ["string", "null"] },
                  createdAt: { type: ["string", "null"], format: "date-time" },
                  updatedAt: { type: ["string", "null"], format: "date-time" },
                  ...persistenceRowSpace,
                },
              },
            },
            memories: {
              type: "array",
              items: {
                type: "object",
                required: [
                  "id",
                  "content",
                  "runId",
                  "actor_type",
                  "actor_id",
                  "createdAt",
                  "spaceId",
                ],
                properties: {
                  id: { type: "integer" },
                  content: { type: "string" },
                  runId: { type: ["string", "null"] },
                  actor_type: { type: "string", enum: ["user", "end_user", "shared"] },
                  actor_id: { type: ["string", "null"] },
                  createdAt: { type: ["string", "null"], format: "date-time" },
                  pinned: { type: "boolean" },
                  ...persistenceRowSpace,
                },
              },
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
};

/** The responses of both agent indexes: one space's, and the one spanning spaces. */
const agentListResponses = {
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
              items: { $ref: "#/components/schemas/AgentListItem" },
            },
            hasMore: { type: "boolean" },
          },
        },
        example: {
          object: "list",
          hasMore: false,
          data: [
            {
              id: "@acme/email-sorter",
              space_ids: ["spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0"],
              home_space_id: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
              icon: "lucide:mail",
              color: "blue",
              display_name: "Email Sorter",
              description: "Automatically sorts and labels incoming emails",
              schema_version: "0.1",
              author: "Acme Corp",
              keywords: ["email", "automation"],
              source: "local",
              scope: "@acme",
              version: "1.2.0",
              published: true,
              type: "agent",
              running_runs: 1,
              unread_count: 2,
              dependencies: {
                skills: {},
                integrations: {},
              },
              integrations: [],
            },
            {
              id: "@appstrate/code-reviewer",
              space_ids: ["spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0"],
              home_space_id: "spc_3e6f8a1b-2c4d-4e70-8f92-a1b3c5d7e9f0",
              icon: null,
              color: null,
              display_name: "Code Reviewer",
              description: "Reviews pull requests and suggests improvements",
              schema_version: "0.1",
              author: "Appstrate",
              keywords: ["code", "review", "github"],
              source: "system",
              scope: "@appstrate",
              version: "2.0.0",
              published: true,
              type: "agent",
              running_runs: 0,
              unread_count: 0,
              dependencies: {
                skills: { "@appstrate/summarize": "^1.0.0" },
                integrations: { "@appstrate/github": "^2.0.0" },
              },
              integrations: [
                {
                  id: "@appstrate/github",
                  name: "GitHub",
                  icon: "logos:github-icon",
                  required: true,
                  authenticated: true,
                },
              ],
            },
          ],
        },
      },
    },
  },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
};

/** Agents paths. */

/** The proxy-setting resource of an agent in a space: GET and PUT …/proxy. */
const AGENT_PROXY_RESPONSE = {
  type: "object",
  required: ["proxyId", "organization", "in_force"],
  properties: {
    proxyId: {
      type: ["string", "null"],
      description:
        'The proxy chosen in this space: an id, "none" to opt out, or null to inherit the organization\'s choice for this agent, else the organization default.',
    },
    organization: {
      type: "object",
      required: ["proxyId"],
      description:
        "The organization's level of this agent's settings, which the space inherits where it sets none (`PATCH /api/org-packages/{scope}/{name}/settings`).",
      properties: { proxyId: { type: ["string", "null"] } },
    },
    in_force: inForce(
      { type: ["string", "null"] },
      "The proxy a run starts from, and the level that names it: the space's, else the organization's, else `default` (value `null`: the organization default applies). `\"none\"` is a choice of no proxy.",
    ),
  },
} as const;

/** The model-setting resource of an agent in a space: GET and PATCH …/model. */
const AGENT_MODEL_RESPONSE = {
  type: "object",
  required: ["modelId", "generation", "organization", "in_force"],
  properties: {
    modelId: {
      type: ["string", "null"],
      description:
        "The model chosen in this space; null inherits the organization's choice for this agent, else the organization default.",
    },
    generation: NULLABLE_GENERATION,
    organization: {
      type: "object",
      required: ["modelId", "generation"],
      description:
        "The organization's level of this agent's settings, which the space inherits where it sets none (`PATCH /api/org-packages/{scope}/{name}/settings`). The generation settings in force come from the level that names the model.",
      properties: { modelId: { type: ["string", "null"] }, generation: NULLABLE_GENERATION },
    },
    in_force: inForce(
      {
        type: "object",
        required: ["modelId", "generation"],
        properties: { modelId: { type: ["string", "null"] }, generation: NULLABLE_GENERATION },
      },
      "The model and generation settings a run starts from, and the level that names the model (`default` when neither does). Generation settings come from the level that names the model.",
    ),
  },
} as const;

export const agentsPaths = {
  "/api/agents": {
    get: {
      operationId: "listAgents",
      tags: ["Agents"],
      summary: "List all agents",
      description:
        "Returns the agents ACTIVE in the space named by `X-Space-Id`, with running run counts: a system agent, or one placed there (homed there, or holding a row there) and switched on. Active is not launchable: `inactive_required_integrations` names the required integrations not active in this space, each of which refuses the launch (`409`) until it is activated here; the agent stays listed so it can be repaired. An agent placed here and switched OFF is NOT on it — that is the space library's subject (`GET /api/spaces/{id}/library`), which names each placement's origin and state and carries the switch that activates it; the agent's own detail opens either way. Requires `X-Org-Id` header for cookie auth. Two tiers of read: `agents:read` returns every field, while `agents:run` alone returns a summary that omits `dependencies.skills` — the skills the agent is built from — and keeps `dependencies.integrations` and `integrations` along with the identity, labels and run counters a launcher picks an agent by.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      responses: {
        ...agentListResponses,
      },
    },
  },
  "/api/orgs/{orgId}/agents": {
    get: {
      operationId: "listOrgAgents",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Agents"],
      summary: "List agents across the organization's spaces",
      description:
        "Read-only agent index of every space of the organization where the caller holds `agents:read` or `agents:run`: one row per agent ACTIVE in at least one of those spaces, in the order of the single-space index (by id). `space_ids` names those spaces (map them to names with `GET /api/spaces`), the agent's home first when it is one of them, then in the order of `GET /api/spaces`. `dependencies.skills` is withheld unless one of them grants `agents:read` (`agents:run` alone is a summary read); `running_runs` / `unread_count` add up the agent's runs in every space read, each space counting every run there under `runs:read-all`, the caller's own runs otherwise. A caller who reads agents in no space gets an empty list. An unknown query parameter is rejected with `400`. " +
        ORG_READ_REACH,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }],
      responses: {
        ...agentListResponses,
        "400": { $ref: "#/components/responses/ValidationError" },
      },
    },
  },
  "/api/agents/{scope}/{name}/input-settings": {
    put: {
      operationId: "saveAgentInputSettings",
      tags: ["Agents"],
      summary: "Save agent input settings",
      description:
        "Save the agent's stored input values and field locks for this space. `values` are validated against the manifest `input.schema` of the definition this space RUNS — the draft for a caller who may write the agent, the latest published version for everybody else — so the editor never validates against a definition the page did not show (`defaultDefinitionSelector` — the same answer the detail projection and the readiness badge use, which falls back to the draft when nothing is published rather than refusing a readable agent). `values` are checked with `required` dropped (a required field left empty is asked at launch). Locking a required field that has no value — no author `default` and no entry in `values` — is refused with 400 `locked_required_field_empty`.",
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
            // Spelled out rather than `$ref: AgentInputSettings`, and CLOSED:
            // `agentInputSettingsSchema` (`routes/agents.ts`) is `.strict()`,
            // so an unknown field is a 400. The component cannot carry the
            // closure — `AgentDetail.input` composes it with three more members
            // through `allOf`, and `additionalProperties` does not compose.
            schema: {
              type: "object",
              required: ["values", "locked_fields"],
              description:
                "The input settings to store for this space. Both members are full replacements — an omitted key means cleared, never unchanged.",
              properties: AGENT_INPUT_SETTINGS_PROPERTIES,
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Saved — returns the bare persisted input-settings resource",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              // Bare persisted resource — no `validation` echo:
              // validation failures are 400s.
              schema: { $ref: "#/components/schemas/AgentInputSettings" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
  },
  "/api/agents/{scope}/{name}/proxy": {
    get: {
      operationId: "getAgentProxy",
      tags: ["Agents"],
      summary: "Get agent proxy configuration",
      description:
        "Returns the proxy chosen for an agent in this space (null inherits) and the organization's choice beside it.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Agent proxy config",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: AGENT_PROXY_RESPONSE,
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    put: {
      operationId: "setAgentProxy",
      tags: ["Agents"],
      summary: "Set agent proxy override",
      description:
        "Set a proxy override for this agent in this space. Pass a proxy ID, \"none\" to disable proxying, or null to inherit the organization's choice for this agent, else the org default. A proxy ID naming no proxy of the organization (or built-in one) is a 404, as on the organization's level. At run time a proxy that has become unavailable (disabled) is skipped to the organization's choice for the agent, then the default.",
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
              required: ["proxyId"],
              properties: {
                proxyId: {
                  type: ["string", "null"],
                  description:
                    'Proxy ID, "none" to opt out, or null to inherit the organization\'s choice for this agent, else the org default',
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Agent proxy updated — returns the bare proxy-setting resource",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              // Bare proxy-setting resource — same shape as GET …/proxy.
              schema: AGENT_PROXY_RESPONSE,
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/agents/{scope}/{name}/run-size": {
    get: {
      operationId: "getAgentRunSize",
      tags: ["Agents"],
      summary: "Get agent run size",
      description:
        "Returns the run size stored for this agent in the current space, the size a run launched now gets, and every size this instance knows with its memory and CPU allocation and whether the instance ceiling allows it.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Agent run size",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: AGENT_RUN_SIZE_RESPONSE } },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    put: {
      operationId: "setAgentRunSize",
      tags: ["Agents"],
      summary: "Set agent run size",
      description:
        "Set the run size of this agent in the current space, or null to inherit the organization's size (else the default size). A size above the instance ceiling is a 400 naming `run_size`.",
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
              required: ["run_size"],
              properties: {
                run_size: {
                  ...NULLABLE_RUN_SIZE,
                  description:
                    "Run size, or null to inherit the organization's size, else the default size",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Agent run size updated — returns the same resource as the GET",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: AGENT_RUN_SIZE_RESPONSE } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/agents/{scope}/{name}/connection-readiness": {
    get: {
      operationId: "getAgentConnectionReadiness",
      tags: ["Agents"],
      summary: "Bulk integration connection readiness for an agent",
      description:
        "Single call replacing N per-integration resolutions. `blocks_run`/`errors` are the authoritative run-blocking verdict: the run-kickoff 409 (run semantics, includeInert false + required-auth carve-out; a required integration switched off in the space is `integration_not_active`), plus `agent_not_active` when the SPACE has switched the agent off. This is a READ and answers 200 either way — the execution doors answer `404 agent_not_active_in_space` for the same state, and a panel that 404s cannot tell anyone what to fix. `integrations[]` lists every declared integration with its management verdict (includeInert true), in the resolver's own vocabulary (`source` + `error_code`) plus the agent's `required` flag and, under an admin pin, whether members may add to the imposed set (`additional_connections_allowed`), so the Connexions tab and the launch badge share one source of truth. A non-required integration the run would start without is not in `errors`: its `resolution.warning` says why.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "scheduleId",
          in: "query",
          schema: { type: "string" },
          description:
            "Apply the stored dependency version overrides of this agent's schedule in the current space. Requires schedules:read. The version parameter selects the agent definition and connection visibility remains the caller's.",
        },
        {
          name: "version",
          in: "query",
          required: false,
          schema: { type: "string" },
          description:
            "Which agent definition to assess: `draft` (the live editor working copy), `published` (the latest published version), or a version spec (exact version, dist-tag, or semver range). Omitted judges EXACTLY what the agent detail page rendered — the draft for a caller who may WRITE the agent, otherwise the latest published version, and the draft in read-only when nothing is published — so the badge can never 404 a page that just loaded. `draft` named explicitly requires that write authority and answers `403 draft_not_writable` otherwise. Pass a concrete version to get the same run-blocking verdict the run would produce for it, so the modal and badge never disagree with the actual run. Ignored for system agents.",
        },
      ],
      responses: {
        "200": {
          description: "Connection readiness",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/AgentConnectionReadiness" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "Insufficient permissions — including `draft_not_writable` when `version=draft` is named by a caller who cannot WRITE the package.",
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "422": { $ref: "#/components/responses/VersionArtifactUnavailable" },
      },
    },
  },
  "/api/agents/{scope}/{name}/persistence": {
    get: {
      operationId: "listAgentPersistence",
      tags: ["Agents"],
      summary: "List unified agent persistence (pinned slots + memories)",
      description:
        "Returns the agent's named pinned slots and archive memories visible to the caller's actor scope. Pinned slots include the `checkpoint` carry-over slot alongside Letta-style named blocks (`persona`, `goals`, …). A caller holding `persistence:delete` who names no `actor_type` sees every actor's rows in both halves; `runId` only narrows the rows to one run and never changes whose rows are visible. Every other caller sees their own actor scope plus shared rows, in both halves. An inline run's shadow agent (`@inline/r-…`) is readable here by a caller who may read a run of it in this space, so its run page can show what `note`/`pin` wrote. Every row names its `spaceId`. An unknown query parameter, or a `kind` / `actor_type` outside its set, is a `400`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        ...PERSISTENCE_QUERY,
      ],
      responses: persistenceResponses,
    },
    delete: {
      operationId: "deleteAgentPersistence",
      tags: ["Agents"],
      summary: "Bulk-delete persistence rows for an agent",
      description:
        "Wipes memories (always) and optionally the `checkpoint` slot (when `actor_type` + `actor_id` resolve to a single scope). Other named pinned slots must be deleted individually via DELETE /persistence/pinned/{id}. Admin-only. Bulk mutation — returns a documented operation result with snake_case counts, not a 204. An unknown query parameter, or a `kind` / `actor_type` outside its set, is a `400`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "kind",
          in: "query",
          required: false,
          schema: { type: "string", enum: ["pinned", "memory"] },
        },
        {
          name: "actor_type",
          in: "query",
          required: false,
          schema: { type: "string", enum: ["user", "end_user", "shared"] },
        },
        persistenceActorId,
      ],
      responses: {
        "200": {
          description: "Counts of deleted rows",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["memory_count", "checkpoint_count"],
                properties: {
                  memory_count: {
                    type: "integer",
                    description: "Number of memory rows deleted",
                  },
                  checkpoint_count: {
                    type: "integer",
                    description: "Number of checkpoint slots deleted (0 or 1)",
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
  },
  "/api/orgs/{orgId}/agents/{scope}/{name}/persistence": {
    get: {
      operationId: "listOrgAgentPersistence",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Agents"],
      summary: "List an agent's persistence across the organization's spaces",
      description:
        "Read-only: the agent's pinned slots and memories in every space of the organization where the caller holds `persistence:read` and the space reads the agent (homed, placed or shipped with the deployment), each row naming its `spaceId`. The query and the actor partition are those of `GET /api/agents/{scope}/{name}/persistence`, judged per space: where the caller holds `persistence:delete` they see every actor's rows (or the `actor_type` they name), elsewhere their own actor scope plus the shared rows. Pinned slots come newest update first and memories oldest first, across spaces. `404` when no such space reads the agent. An inline run's shadow agent is not served here. " +
        ORG_READ_REACH,
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        ...PERSISTENCE_QUERY,
      ],
      responses: persistenceResponses,
    },
  },
  "/api/agents/{scope}/{name}/persistence/memories/{id}": {
    delete: {
      operationId: "deleteAgentPersistenceMemory",
      tags: ["Agents"],
      summary: "Delete a single memory by id",
      description: "Admin-only. The id must belong to the targeted agent in the current space.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { name: "id", in: "path", required: true, schema: { type: "integer" } },
      ],
      responses: {
        "204": {
          description: "Memory deleted",
          headers: STD_RESPONSE_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/agents/{scope}/{name}/persistence/pinned/{id}": {
    delete: {
      operationId: "deleteAgentPersistencePinnedSlot",
      tags: ["Agents"],
      summary: "Delete a single pinned slot by id",
      description:
        "Admin-only. Deletes any named pinned slot (`checkpoint`, `persona`, `goals`, …). The id must belong to the targeted agent in the current space.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        { name: "id", in: "path", required: true, schema: { type: "integer" } },
      ],
      responses: {
        "204": {
          description: "Pinned slot deleted",
          headers: STD_RESPONSE_HEADERS,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/agents/{scope}/{name}/model": {
    get: {
      operationId: "getAgentModel",
      tags: ["Agents"],
      summary: "Get agent model configuration",
      description:
        "Returns the LLM model chosen for an agent in this space and its persisted generation defaults (null values inherit the organization's choice for this agent, else the organization/runtime defaults), with the organization's choice beside it. Readable with `agents:read` or `agents:run`: the launch form resolves the model a run will use from it, and the body carries no manifest and no prompt.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Agent model config",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: AGENT_MODEL_RESPONSE,
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    patch: {
      operationId: "setAgentModel",
      tags: ["Agents"],
      summary: "Set agent model override",
      description:
        "Set a model override and optional generation defaults for this agent. Pass a model ID, or null to inherit the organization's choice for this agent, else the organization-wide default; null generation settings inherit runtime defaults. The model ID must name a system model preset or an org model owned by the organization — unknown or cross-org IDs are rejected with 404. Merge semantics (RFC 7396): an absent `generation` keeps the stored settings, reconciled against the selected model. While the organization's level names a model and this space names none, generation settings come from the organization's level: sent here they are a 400 on `generation`, and any write here leaving this space naming no model clears the ones it stored. Until such a write, those this space stored before the organization named a model stay stored, ignored while it names one, and are in force again if it clears it.",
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
              required: ["modelId"],
              properties: {
                modelId: {
                  type: ["string", "null"],
                  description:
                    "Model ID, or null to inherit the organization's choice for this agent, else the organization-wide default",
                },
                generation: NULLABLE_GENERATION,
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Agent model updated — returns the bare model-setting resource",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              // Bare model-setting resource — same shape as GET …/model,
              // no `success` scrap.
              schema: AGENT_MODEL_RESPONSE,
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
      },
    },
  },
  "/api/agents/{scope}/{name}/bundle": {
    get: {
      operationId: "exportAgentBundle",
      tags: ["Agents"],
      summary: "Export an agent as an .afps-bundle",
      description:
        "Streams a canonical multi-package .afps-bundle archive containing the agent and all its transitive dependencies: its skills, and its integrations at the version a run resolves (the published version the pin selects, or the system version). The archive is deterministic (byte-identical across calls with the same inputs) and carries per-file RECORD hashes plus a bundle-level SRI digest (also echoed in the `X-Bundle-Integrity` response header). Two modes: `?source=published` (default) exports the `latest` dist-tag, or the version `?version=` pins; `?source=draft` bundles the agent's current draft state as the bundle ROOT — its dependencies are still the PUBLISHED versions the manifest pins select, exactly as a server-side `version=draft` run resolves them, so the archive carries the bytes that run would execute and a dependency with no satisfying published version answers the same `422 dependency_unresolved`. `?source=draft` is reserved to callers who may WRITE the agent (`403 draft_not_writable` otherwise) — handing over the working copy IS running it, once `--local` is in the picture. `?source=draft` cannot be combined with `?version=`. Assembly reads the same stored artifacts a run does, so it reports the same coded bundle failures — see the 422 and 500 responses. This route hands over a COPY of the agent and of every dependency's files, so an organization that sets `restrict_package_copy` narrows it to callers holding the agent's `agents:share` in its HOME space: `403 package_copy_restricted` otherwise, exactly as on `fork` and `download`. That is what the setting means — `appstrate run --local` downloads a bundle, so it is refused there too, while a server-side run is unaffected. Skills and system packages are exempt.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          in: "query",
          name: "version",
          required: false,
          description:
            "Version to export — exact semver, dist-tag, or semver range. Defaults to the `latest` dist-tag. Mutually exclusive with `?source=draft`.",
          schema: { type: "string" },
        },
        {
          in: "query",
          name: "source",
          required: false,
          description:
            "Bundle source. `published` (default) exports a published version archive — reproducible and signable. `draft` bundles the agent's live draft state as the ROOT and resolves its dependencies against PUBLISHED versions — the same closure a `version=draft` run gets — so the CLI can run a never-published agent on an explicit `@draft` spec without walking away with a skill's working copy. A dependency's own draft is reachable by the one act that names it, `dependency_overrides`, which asks for write authority on THAT package. It hands over the unpublished manifest and prompt and `--local` executes them, so it is the same act as running the draft and answers to the same authority: `403 draft_not_writable` for a caller who cannot WRITE the agent.",
          schema: { type: "string", enum: ["draft", "published"] },
        },
      ],
      responses: {
        "200": {
          description: "The .afps-bundle archive",
          headers: {
            ...STD_RESPONSE_HEADERS,
            "Content-Disposition": {
              description: "Attachment filename for the downloaded archive",
              schema: { type: "string" },
            },
            "X-Bundle-Integrity": {
              description:
                "Bundle-level SRI digest (`sha256-<base64>`) over the canonical packages map — clients may compare this against a client-side recompute to validate the transfer without unzipping.",
              schema: { type: "string" },
            },
            "X-Bundle-Version": {
              description:
                'Resolved version label of the served bundle: a concrete semver for `source=published`, or `"draft"` for `source=draft`. Lets a CLI/runner attribute its run via `POST /api/runs/remote` `kind: "registry"` without parsing the manifest.',
              schema: { type: "string" },
            },
            "Appstrate-Space-Approved-Tools": {
              description:
                'An RFC 9651 Structured Field List of Inner Lists of two strings, `("<integrationId>" "<tool>")`, e.g. `("@acme/notion" "export_all"), ("@acme/crm" "créer")` (non-ASCII text is a Display String, `%"cr%c3%a9er"`). Present only when the exported agent selects tools that run in the current space because the space approved their definition (undeclared tools of a closed catalog the organization has not approved: an organization approval holds in any space of the organization). The archive does not carry that approval: whoever imports it elsewhere must review those tools there.',
              schema: { type: "string" },
            },
          },
          content: {
            "application/zip": {
              schema: { type: "string", format: "binary" },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "Insufficient permissions — `package_copy_restricted` under `restrict_package_copy`, `draft_not_writable` when `?source=draft` is asked by a caller who cannot WRITE the agent, or the caller lacks the read scope of a dependency type the bundle carries (`skills:read`, `integrations:read`).",
        },
        "404": {
          description:
            "`agent_not_found` when this space holds no placement for the agent (homed here, holding a row here, or system), and `agent_not_active_in_space` when it holds one that is switched OFF — the bundle is what a `--local` run executes, so this door asks the execution question like `POST …/run` does. Switch it back on with `POST /api/spaces/{id}/packages`, or export it from one of the problem's `active_in_spaces` (where it is active, whatever its integrations). `no_published_version` when the agent exists and is active but has never been published and no `?version` was given — publish a version, or export the working copy with `?source=draft`.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: agentNotActiveContent,
        },
        "422": {
          description:
            "The bundle cannot be assembled from stored artifacts. `version_artifact_unavailable`: the selected published version of the agent itself exists but its archive is gone from storage — nothing is substituted for it. `dependency_unresolved`: a declared dependency resolves to no published version (an integration pin included, exactly as a run refuses it), or it resolved but its artifact is absent from storage or out of this organization's scope — the detail names the dependency. `bundle_invalid`: a stored archive or manifest is malformed or exceeds an archive limit (for example an archive with no `manifest.json` at its root); the package must be republished. `bundle_signature_invalid`: rejected by `AFPS_SIGNATURE_POLICY`",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "500": {
          description:
            "Unexpected server error (`internal_error`), or a dependency artifact's bytes no longer match the integrity hash recorded when that version was published (`bundle_integrity_mismatch`) — corruption or tampering at rest; retrying will not help, republish the named dependency or contact the operator",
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
