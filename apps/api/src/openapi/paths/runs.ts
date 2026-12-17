// SPDX-License-Identifier: Apache-2.0

import { MODEL_ERROR_CATEGORIES } from "@appstrate/core/model-error";
import {
  agentNotActiveContent,
  connectionConflictContent,
  inlineRunForbiddenContent,
  jsonRpcRequestBody,
  problemContent,
  runListPage,
  scopedRunListValidationError,
} from "../responses.ts";
import {
  RUN_TOOLS_MCP_DESCRIPTION,
  runToolsMcpMethodNotAllowed,
  runToolsMcpResponses,
} from "./run-tools-mcp.ts";
import { STD_RESPONSE_HEADERS, REQUEST_ID_ONLY_HEADERS } from "../headers.ts";
import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";
import { connectionIdSetJsonSchema } from "./integrations.ts";
import { SPACE_ID_RE } from "@appstrate/db/ids";
import { MAX_WAIT_SECONDS } from "../../lib/run-wait-limits.ts";
import { terminalRunStatusValues } from "@appstrate/core/run-status";
import { FILE_BY_ID_READ, ORG_READ_REACH, packageIdFilterParameter } from "../parameters.ts";

const inlineDependencyAuthorization =
  " Caller-authored inline manifests require the read permission for each dependency type. Existing dependencies must be readable in an accessible source space (API keys remain pinned to their space), or belong to the readable system/catalog sources. Missing read permissions return `403`; inaccessible existing sources return `404`, before readiness checks or creation of a run. Nonexistent dependencies retain the normal validation errors.";

const runConnectionOverrides = {
  type: "object",
  description: `Per-integration connection sets for THIS run. Map of sets: \`{ "@scope/integration": ["<connection_id>", ...] }\` — 0..${MAX_CONNECTIONS_PER_INTEGRATION} connections per integration, each carrying its own authKey; \`[]\` runs without the integration (see the set schema). Always an ARRAY, even for a single id. Resolved through the cascade \`IntegrationAgentResolution\` describes: this field is its launch-override layer. Under an admin pin or an enforced org default the governing set is an imposed floor, bound whole whatever the override says: the override names additions only, and one naming only imposed connections (or \`[]\`, meaning no addition) changes nothing. The set is stored as named, imposed ids included: the dashboard writes the additions only. It may name a connection outside the floor only when the admin pin allows additions (\`additional_connections_allowed\` of the readiness verdict; an enforced org default never does); otherwise it is refused with \`override_outranked\` — drop it or choose within the set. The run binds the floor then the additions, each carrying its own \`source\`; a union above ${MAX_CONNECTIONS_PER_INTEGRATION} is refused with \`connection_set_too_large\`. Resolved at kickoff, persisted on \`runs.connection_overrides\` and snapshotted into \`runs.resolved_connections\` so the spawn loader + MITM credentials refresh honour the same set. A namespace bound to more than one connection exposes a REQUIRED \`connection\` argument on each of its tools, enumerating the connection labels. Ids that are not uuids, and a key that names no integration the agent declares, are refused at the write (\`lib/launch-schemas.ts\`): 400 \`validation_failed\`, an \`errors[]\` item on \`connection_overrides.<id>\` (\`code: undeclared_connection_override\` for the key). A set is judged by the resolver, not at the write: \`[]\` on an integration the agent marks \`required\` adds nothing under an admin pin or an enforced org default and is accepted there, and is \`required_integration_unbound\` where nothing imposes a set. A set that cannot bind answers 409 \`missing_integration_connection\`, whose per-integration \`errors[].code\` is \`override_connection_unavailable\` (an id not accessible to the actor), \`override_outranked\`, \`connection_set_too_large\` or \`required_integration_unbound\` (\`source: run_override\`).`,
  additionalProperties: connectionIdSetJsonSchema,
} as const;

const inlineRunPermission =
  " **Permission:** `agents:write` and `agents:run` — composing a manifest is authoring, launching it is running. A caller holding `agents:run` without `agents:write` — the `operator` and `runner` presets, an API key scoped to `agents:run` — is refused.";

/**
 * One entry of the run input-file manifest. A TS const rather than a component
 * `$ref` because it is an inline detail of one response, not a published
 * contract object.
 */
const runFileManifestEntry = {
  type: "object",
  required: ["name", "workspace_name", "size"],
  properties: {
    name: {
      type: "string",
      description: "The file's human display name (may repeat across entries).",
    },
    workspace_name: {
      type: "string",
      description:
        "Unique single path segment the agent writes the file to under `workspace/files/` and fetches its bytes by.",
    },
    size: { type: "integer" },
  },
} as const;

/** Refusals of the run-sink HMAC guard (`middleware/verify-run-signature.ts`), one per route behind it. */
const runSinkUnauthorized = {
  description:
    "`missing_signature_headers` | `invalid_signature` | `invalid_timestamp` | `timestamp_out_of_tolerance`",
  content: problemContent,
} as const;
const runSinkNotFound = {
  description: "`not_found` — no run with this id.",
  content: problemContent,
} as const;
const runSinkGone = {
  description: "`run_sink_closed` | `run_sink_expired`",
  content: problemContent,
} as const;

/** The query of `GET /api/runs` and `GET /api/orgs/{orgId}/runs` (`parseGlobalRunListQuery`). */
const runListQueryParameters = [
  {
    name: "user",
    in: "query",
    schema: { type: "string", enum: ["me"] },
    description:
      "Filter runs by user. `me` is the only accepted value and returns strictly the runs the caller launched — even where they hold `runs:read-all` — composed with every other filter on this operation. Omit (or send an empty value) for every run the caller may see. Any other value — an arbitrary user id, for instance — is rejected with `400`; it is never ignored, so a filtered response is never silently widened.",
  },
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
  {
    name: "kind",
    in: "query",
    schema: { type: "string", enum: ["all", "package", "inline"] },
    description:
      "Filter runs by kind. Omit (or send an empty value) for every kind. Any value outside the enum is rejected with `400`; it is never ignored, so a filtered response is never silently widened.",
  },
  { $ref: "#/components/parameters/RunStatusFilter" },
  {
    name: "start_date",
    in: "query",
    description: "RFC 3339 date and time with an explicit timezone offset or Z.",
    schema: { type: "string", format: "date-time" },
  },
  {
    name: "end_date",
    in: "query",
    description: "RFC 3339 date and time with an explicit timezone offset or Z.",
    schema: { type: "string", format: "date-time" },
  },
  {
    name: "chat_session_id",
    in: "query",
    schema: { type: "string" },
    description: "Return only runs launched from this chat session.",
  },
  {
    name: "space_kind",
    in: "query",
    required: false,
    schema: { type: "string", enum: ["team", "personal"] },
    description:
      "Narrow the list to the runs of team spaces (`team`) or of personal spaces (`personal`) among the spaces the caller reaches. It only narrows, never widens: when no reached space matches, the page is empty (`total: 0`). Omit (or send an empty value) for every reached space. Any value outside the enum is rejected with `400`.",
  },
  {
    name: "spaceId",
    in: "query",
    required: false,
    style: "form" as const,
    explode: false,
    schema: {
      type: "array",
      maxItems: 100,
      items: { type: "string", pattern: SPACE_ID_RE.source },
      example: ["spc_0b5c7e1a-3f2d-4c6b-9a18-7d4e2f1c5b30"],
    },
    description:
      "Narrow the list to the runs of these spaces, comma-separated on the wire (`spaceId=spc_a,spc_b`). It only narrows, never widens: a space the caller does not reach matches nothing, so when none is reached the page is empty (`total: 0`). Composes with `space_kind`. A value that is not a space id, or more than 100 ids, is rejected with `400`. Omit (or send an empty value) for every reached space.",
  },
  packageIdFilterParameter("runs", "page"),
  { $ref: "#/components/parameters/RunSearch" },
  { $ref: "#/components/parameters/RunFields" },
  {
    name: "unread",
    in: "query",
    schema: { type: "boolean" },
    description:
      "When true, only the runs the caller has not read yet are returned (`unread` on each row). Read state is per recipient: a run finished for a dashboard user is unread for that user only. A value that is neither `true` nor `false` is rejected with `400`.",
  },
];

/** The page and the refusal both run lists answer. */
const runListPageResponses = {
  "200": runListPage,
  "400": {
    description:
      "Invalid query: a parameter the list does not take, an unknown `user` value, a malformed date, …",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
      },
    },
  },
};

/** The `wait` long-poll of both run reads. */
const runWaitParameter = {
  name: "wait",
  in: "query",
  required: false,
  schema: {
    oneOf: [
      {
        type: "boolean",
        description: `\`true\` waits the maximum ${MAX_WAIT_SECONDS} s; \`false\` disables.`,
      },
      {
        type: "integer",
        minimum: 0,
        description: `Wait budget in seconds. Values above ${MAX_WAIT_SECONDS} are clamped to ${MAX_WAIT_SECONDS}.`,
      },
    ],
  },
  description: `Hold the request until the run reaches a terminal status or this many seconds elapse (capped at ${MAX_WAIT_SECONDS}, see operation description), then return the run object. \`0\`/\`false\`/absent = return immediately (default). Negative, fractional, or non-numeric values return 400. At most 10 concurrent waits per identity — beyond the cap the request returns immediately as if \`wait\` were 0 (degrade-to-immediate, see operation description).`,
};

/** The answers of both run reads. */
const runReadResponses = {
  "200": {
    description: "Run detail",
    headers: STD_RESPONSE_HEADERS,
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/Run" },
        example: {
          id: "run_cm1abc123def456",
          packageId: "@acme/email-sorter",
          userId: "usr_k7x9m2p4q1",
          endUserId: null,
          apiKeyId: null,
          orgId: "org_r3t5w8y1z6",
          spaceId: "spc_1d4e7a90-3c21-4b6f-8e05-6a9c2f7b1d38",
          scheduleId: "sched_cm1abc456def789",
          status: "success",
          input: { folder: "inbox", maxEmails: 50 },
          result: { output: { processed: 42, labeled: 38 } },
          artifacts: { status: "complete", published: 2, failed: [] },
          checkpoint: { lastProcessedId: "msg_99f2a" },
          error: null,
          model_error: null,
          metadata: null,
          generation: { reasoning_level: "medium" },
          generation_override: null,
          started_at: "2026-01-15T10:30:00Z",
          completed_at: "2026-01-15T10:31:12Z",
          duration: 72000,
          cost: 0.0034,
          cost_pricing_status: "priced",
          unread: true,
          runNumber: 17,
          token_usage: {
            input_tokens: 8200,
            output_tokens: 4250,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 1024,
          },
          version_label: "1.2.0",
          version_ref: "1.2.0",
          proxy_label: null,
          model_label: "Claude Sonnet 4",
          model_source: "system",
          runner_name: null,
          runner_kind: null,
          agent_scope: "@acme",
          agent_name: "email-sorter",
          runOrigin: "platform",
          contextSnapshot: null,
          modelCredentialId: null,
          connection_overrides: null,
          dependency_overrides: null,
          user_name: "Pierre",
          end_user_name: null,
          api_key_name: null,
          schedule_name: "Weekday morning sort",
          model_connection_label: null,
          run_size: null,
          connections_used: null,
          integrations_unbound: null,
          package_ephemeral: false,
          file_counts: { input: 0, output: 0 },
        },
      },
    },
  },
  "400": {
    description:
      "Invalid `wait` parameter (negative, fractional, or non-numeric value — see the `wait` parameter description), or a query parameter other than `wait`",
    content: {
      "application/problem+json": {
        schema: { $ref: "#/components/schemas/ProblemDetail" },
        example: {
          type: "about:blank",
          title: "Bad Request",
          status: 400,
          detail: `Invalid 'wait' value: expected true, false, or a non-negative integer number of seconds (max ${MAX_WAIT_SECONDS})`,
          code: "invalid_request",
          request_id: "req_abc123",
        },
      },
    },
  },
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
  "404": { $ref: "#/components/responses/NotFound" },
};

const canonicalRunsPaths = {
  "/api/agents/{scope}/{name}/run": {
    post: {
      operationId: "runAgent",
      tags: ["Runs"],
      summary: "Execute an agent",
      description:
        "Start an agent run (fire-and-forget — the response does not wait for execution). Returns `201` + the created run resource — same shape as `GET /runs/{id}` — including the resolved `model_label` / `model_source`. Rate-limited to 20/min. " +
        "The body is JSON. File-typed input fields (`format: uri` + `contentMediaType` in the " +
        "agent's input schema) accept either of two forms: " +
        "(1) an `upload://upl_xxx` reference from `createUpload` — stage the bytes first by " +
        "PUTting them to the signed URL (see `createUpload` for the step-by-step recipe); or " +
        "(2) an inline RFC 2397 data URI `data:<mime>;name=<filename>;base64,<payload>` with up " +
        "to 4 MiB of decoded content (`name` is optional) — the single-call path for JSON-only " +
        "clients such as MCP. Inline bytes are written to the run workspace as a file and " +
        "the payload is stripped from the persisted run input (the stored value keeps only a " +
        "`data:<mime>;name=<doc>;base64,` marker). Declared binary MIMEs are verified by " +
        "magic-byte sniffing in both forms. " +
        "Send `rerun_from` instead of `input` to replay a previous run's input — same files, " +
        "new overrides — without re-uploading. " +
        "The effective model is resolved at run creation with precedence: request `modelId` > " +
        "agent model setting > org default model > system default. Without an explicit `modelId`, " +
        "a change to the org default model between triggers applies to the next run — send " +
        "`modelId` to pin a specific model per run. " +
        "A run against a published version assembles its bundle from stored artifacts before " +
        "the container starts, so a bad artifact fails the trigger rather than the run: `422 " +
        "dependency_unresolved` (a pin with no published version), `422 bundle_invalid` (the " +
        "stored archive cannot be assembled), `422 bundle_signature_invalid` (rejected by " +
        "`AFPS_SIGNATURE_POLICY`), or `500 bundle_integrity_mismatch` (the stored bytes no " +
        "longer match the integrity hash recorded at publish time — republish the package). " +
        "No run row is created in any of those cases. " +
        "The body is closed: an unknown field, or a field whose type does not match, is a " +
        "`400` rather than a silently ignored value, and a malformed JSON body is a `400` " +
        "rather than an input-less run. Send no body at all for a run whose input resolves " +
        "entirely from stored values.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        { $ref: "#/components/parameters/AppstrateVersion" },
        { $ref: "#/components/parameters/IdempotencyKey" },
        { $ref: "#/components/parameters/ConnectOffers" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "version",
          in: "query",
          required: false,
          schema: { type: "string" },
          description:
            "Which agent definition to execute: `draft` (the live editor working copy), `published` (the latest published version), or a version spec (exact version, dist-tag, or semver range). Omitted means the latest published version, and returns `404 no_published_version` when nothing is published. `draft` requires WRITE authority on the package — the type's `write` permission in the package's home space — and answers `403 draft_not_writable` otherwise: a working copy runs for the people who author it, everybody else runs what they published. The run object's `version_ref` states which definition executed. Ignored for system agents.",
        },
      ],
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                input: {
                  type: "object",
                  description:
                    "Run input values, validated against the agent's input schema. File fields " +
                    "take `upload://upl_xxx` references (from `createUpload`), " +
                    "`appfile://file_xxx` references (an existing file, under its container " +
                    "ACL. " +
                    FILE_BY_ID_READ +
                    "), " +
                    "or inline `data:<mime>;name=<filename>;base64,<payload>` URIs (≤4 MiB decoded).",
                },
                rerun_from: {
                  type: "string",
                  description:
                    "Run id whose persisted `input` to replay on this run. Mutually exclusive with `input` (400 if both are sent). The referenced run must be visible in the caller's org + space scope (404 otherwise; end-users can only replay their own runs) and must belong to the agent being triggered (409 `rerun_agent_mismatch`). Staged `upload://` inputs are materialized on the original run and rewritten in its persisted input as durable `appfile://` references, so later reruns reuse the same files without depending on upload retention. Existing `appfile://` inputs remain unchanged. **Limitation:** inline `data:` inputs are NOT replayable — their bytes are materialized into the original run's workspace and stripped from the stored input (only a payload-less marker is persisted), so replaying a run whose input carried an inline file returns 409 `rerun_inline_input_unavailable`. Stage the file with `createUpload` when the input must be replayable.",
                },
                modelId: {
                  type: "string",
                  description:
                    "Model ID override for this run — a system model key or an org-model UUID. Pins THIS run to that model, taking priority over the full resolution cascade (request `modelId` > agent model setting > org default model > system default). Without it, the org default is resolved at run creation — not ahead of time — so changing the org default between triggers silently changes the model used by subsequent runs. Returns 404 when the referenced model does not exist. The response echoes the resolved `model_label` + `model_source` so callers can verify which model the run actually uses.",
                },
                generation: {
                  $ref: "#/components/schemas/ModelGenerationSettings",
                  description:
                    "Per-run temperature/reasoning override. A custom temperature is rejected only when explicitly unsupported; a reasoning level is accepted only when explicitly supported. Omitted properties inherit the agent defaults.",
                },
                proxyId: {
                  type: "string",
                  description:
                    'Proxy ID override for this run, or "none" to disable proxying. Takes priority over agent and org defaults.',
                },
                connection_overrides: runConnectionOverrides,
                dependency_overrides: {
                  type: "object",
                  description:
                    'Per-run dependency version overrides. Flat map: `{ "@scope/skill": "draft" | "<semver|dist-tag>" }`. By default every skill in the agent\'s closure resolves against PUBLISHED versions honoring its manifest pin; an entry here overrides that for a single run — `"draft"` pulls the dependency\'s mutable working copy (the skill edit loop: edit → run → observe, no republish) and requires WRITE authority on THAT dependency (`403 draft_not_writable` naming it otherwise: an unpublished definition runs for its author, whichever package declared it), any other value replaces the pin with that spec. Run-scoped only (never stored in the manifest) and recorded on the run object so a run that consumed draft bytes is never mistaken for a reproducible one. An unsatisfiable pin (including a never-published dependency) returns 422 `dependency_unresolved` before the run starts — pass an override or publish the dependency to fix it. A key that names no declared skill or integration of the effective manifest is a `400 validation_failed` with an `errors[]` item `undeclared_dependency_override` on `dependency_overrides.<id>`, and it is raised BEFORE the authority gate — a typo is a malformed request, not a missing grant.',
                  additionalProperties: { type: "string" },
                },
              },
              // An unknown field is a 400, never a silent drop — the
              // same rule `POST /api/runs/remote` and `POST /api/runs/inline`
              // apply. A caller pinned to an older field name learns it stopped
              // being honoured instead of getting a run with other parameters.
              additionalProperties: false,
            },
            example: {
              input: { message: "Summarize my latest emails" },
              dependency_overrides: { "@test/test-skill": "draft" },
            },
          },
        },
      },
      responses: {
        "201": {
          description:
            "Run created (fire-and-forget — execution continues asynchronously). The body is the created run resource, same shape as `GET /runs/{id}`: resolved `model_label` / `model_source` (detect org-default drift at trigger time), `status`, `version_ref`, `agent_scope`, etc., so no follow-up GET is needed — plus the launch's `warnings`.",
          headers: {
            ...STD_RESPONSE_HEADERS,
            "Idempotent-Replayed": { $ref: "#/components/headers/IdempotentReplayed" },
            RateLimit: { $ref: "#/components/headers/RateLimit" },
            "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          },
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { $ref: "#/components/schemas/Run" },
                  { $ref: "#/components/schemas/LaunchWarnings" },
                ],
              },
              example: {
                id: "run_cm1abc123def456",
                packageId: "@acme/email-sorter",
                userId: "usr_k7x9m2p4q1",
                endUserId: null,
                apiKeyId: null,
                orgId: "org_r3t5w8y1z6",
                spaceId: "spc_1d4e7a90-3c21-4b6f-8e05-6a9c2f7b1d38",
                scheduleId: null,
                status: "pending",
                input: { message: "Summarize my latest emails" },
                result: null,
                artifacts: null,
                checkpoint: {},
                error: null,
                model_error: null,
                metadata: null,
                generation: { temperature: 0.2, reasoning_level: "high" },
                generation_override: { temperature: 0.2, reasoning_level: "high" },
                started_at: "2026-01-15T10:30:00Z",
                completed_at: null,
                duration: null,
                cost: null,
                cost_pricing_status: null,
                unread: false,
                runNumber: 17,
                token_usage: null,
                version_label: "1.2.0",
                version_ref: "1.2.0",
                proxy_label: null,
                model_label: "Claude Sonnet 4",
                model_source: "org",
                runner_name: null,
                runner_kind: null,
                agent_scope: "@acme",
                agent_name: "email-sorter",
                runOrigin: "platform",
                contextSnapshot: null,
                modelCredentialId: "mpc_8h2k4m6n",
                connection_overrides: null,
                dependency_overrides: null,
                user_name: null,
                end_user_name: null,
                api_key_name: null,
                schedule_name: null,
                model_connection_label: null,
                run_size: null,
                connections_used: null,
                integrations_unbound: null,
                package_ephemeral: false,
                file_counts: { input: 0, output: 0 },
                warnings: [],
              },
            },
          },
        },
        "400": {
          description:
            "Agent readiness validation failed (empty prompt, missing skill, or inactive integration)",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "402": {
          description:
            "Usage refused by a billing module; only emitted when one is enabled (e.g. `@appstrate/module-billing`). `code` is `quota_exceeded` when the org is out of credits, or `subscription_blocked` when its subscription is suspended or cancelled.",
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
            "Insufficient permissions — including `draft_not_writable` when `version=draft`, or a `dependency_overrides` entry spelled `draft`, names a package the caller cannot WRITE (the message names it).",
        },
        "404": {
          description:
            "`agent_not_found` when this space holds no placement for the agent (homed here, holding a row here, or system), and `agent_not_active_in_space` when it holds one that is switched OFF — an execution refusal, raised by this door and not by the reads: `GET /api/packages/agents/{scope}/{name}` still answers 200 with `active: false`. Switch it back on with `POST /api/spaces/{id}/packages`, or launch it in one of the problem's `active_in_spaces`.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: agentNotActiveContent,
        },
        "409": {
          description:
            "Concurrent request with the same Idempotency-Key still in flight, the organization's deletion is reserved so no new work is admitted (`org_deleting`), the `rerun_from` run belongs to a different agent (`rerun_agent_mismatch`), the `rerun_from` run's input carried an inline `data:` file whose bytes were materialized and are not replayable (`rerun_inline_input_unavailable` — re-send the file in `input`, preferably as an `upload://` reference), or a declared integration blocks the launch (`missing_integration_connection` — one `errors[]` item per integration, `must_choose_connection` items carrying `candidate_connections`; what does not block is a 201 `warnings[]` item, see LaunchWarnings), or `model_credential_required` (the model has no organization credential and the caller holds no personal credential that serves it)",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: connectionConflictContent,
        },
        "410": {
          description:
            "A referenced upload has expired before consume, or its post-consume reuse window has elapsed (`upload_expired`) — stage a fresh upload and retry",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "413": {
          description:
            "`payload_too_large` — an inline `data:` input file exceeds the per-file inline cap " +
            "(4 MiB decoded), or the run's input files together exceed " +
            "`WORKSPACE_MAX_FILES_BYTES`. Or `file_count_exceeded` — the run would carry more " +
            "than `RUN_MAX_FILES` input files (uploads + inline + `appfile://` refs). " +
            "Both are refused before the run launches, so nothing is charged and no workspace is " +
            'provisioned; distinct codes so a client can tell "one file too big" from "too ' +
            'many files".',
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "422": {
          description:
            "Same Idempotency-Key used with a different method, URL or body (`idempotency_conflict`), a published version is selected whose archive is missing, corrupt or without `prompt.md` (`version_artifact_unavailable`; the working copy is never substituted) or expands past the decompression ceiling (`package_archive_unreadable`), or the versioned bundle cannot be assembled from stored artifacts: a dependency pin resolves to no published version (`dependency_unresolved`), the stored archive or manifest is malformed or exceeds limits (`bundle_invalid`), or the bundle fails the signature policy (`bundle_signature_invalid`)",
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
            "Unexpected server error (`internal_error`), or the stored bundle's bytes no longer match their recorded integrity hash (`bundle_integrity_mismatch`) — corruption or tampering at rest; retrying will not help, republish the version or contact the operator",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "503": { $ref: "#/components/responses/RunLaunchUnavailable" },
      },
    },
  },
  "/api/agents/{scope}/{name}/runs": {
    get: {
      operationId: "listAgentRuns",
      tags: ["Runs"],
      summary: "List runs for an agent",
      description:
        "List the visible runs of one agent in the selected space, newest first. Supports status and text or run-number search, with `startingAfter` pagination and a default limit of 20.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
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
        // A READ: `requireAgent()` asks placement only, so the 404 is the opaque
        // `agent_not_found` and nothing else — an agent switched off here still
        // has a history, and hiding it would blank the page that switches it
        // back on. The org/space-context middleware 403s on an org/space
        // mismatch (org-context.ts / space-context.ts). Both are reachable on
        // this space-scoped read.
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    delete: {
      operationId: "deleteAgentRuns",
      tags: ["Runs"],
      summary: "Delete all runs for an agent",
      description:
        "Delete all completed runs for an agent. Requires both `runs:delete` and `runs:read-all`: the deletion spans every run of the agent in the space, including colleagues' and end-users', so it takes the space-wide read as well as the mutation. Bulk mutation — returns a documented operation result ({ deleted_count }), not a 204.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
      ],
      responses: {
        "200": {
          description: "Runs deleted",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["deleted_count"],
                properties: {
                  deleted_count: {
                    type: "integer",
                    description: "Number of runs deleted",
                  },
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        // `agent_not_found` when the space holds no placement for the agent.
        // Deleting a switched-off agent's runs is housekeeping, not execution,
        // so the activation gate is not mounted here.
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description: "Running runs exist",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Conflict",
                status: 409,
                detail: "Cannot delete runs while agent has active runs",
                code: "conflict",
                request_id: "req_abc123",
              },
            },
          },
        },
      },
    },
  },
  "/api/runs/inline": {
    post: {
      operationId: "runInline",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Runs"],
      summary: "Execute an inline agent (no persisted package)",
      description:
        "Run an agent defined entirely in the request body. The platform creates a shadow `packages` row (ephemeral = true), runs it through the standard pipeline, and returns `201` + the created run resource (same shape as `GET /runs/{id}`; the shadow package id is the resource's `packageId`). Stream progress via `GET /api/realtime/runs/{id}`. The body is closed: an unknown field is a `400`, never a silently dropped value — `dependency_overrides` in particular is NOT honoured on this surface and is refused rather than ignored." +
        inlineDependencyAuthorization +
        inlineRunPermission,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        { $ref: "#/components/parameters/AppstrateVersion" },
        { $ref: "#/components/parameters/IdempotencyKey" },
        { $ref: "#/components/parameters/ConnectOffers" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["manifest", "prompt"],
              properties: {
                manifest: {
                  type: "object",
                  description:
                    "Full AFPS manifest (agent type). Give each inline run a concise, " +
                    "task-specific `display_name` in the user's language and a matching " +
                    "descriptive `@inline/<kebab-case-slug>` name — never an id or a generic " +
                    "label such as `one-shot`. All referenced skills/integrations must already " +
                    "exist in the org or system catalog — registry-only dependencies.",
                },
                prompt: {
                  type: "string",
                  description: "Contents of prompt.md — the agent's system prompt.",
                },
                input: {
                  type: "object",
                  description:
                    "Run input validated against manifest.input.schema (AJV). File fields take " +
                    "`upload://upl_xxx` references (from `createUpload`), `appfile://file_xxx` " +
                    "references, or inline `data:<mime>;name=<filename>;base64,<payload>` URIs " +
                    "(≤4 MiB decoded) — same contract as `POST /agents/{scope}/{name}/run`.",
                },
                context_files: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "`appfile://file_xxx` URIs to mount read-only into the run's `files/` " +
                    "directory — fan-in by reference, without declaring a file field in the " +
                    "manifest. The platform declares a reserved `_context_files` input field " +
                    "for them, so they go through the same ACL, byte/count caps and " +
                    "`file_links` chaining as any other file input, and are announced to " +
                    "the agent in its prompt. A manifest (or `input`) that already declares " +
                    "`_context_files` is rejected with a `400` — the name is reserved.",
                },
                connection_overrides: runConnectionOverrides,
                modelId: { type: ["string", "null"] },
                proxyId: { type: ["string", "null"] },
                generation: {
                  $ref: "#/components/schemas/ModelGenerationSettings",
                  description:
                    "Per-run temperature/reasoning override, same contract as " +
                    "`POST /api/agents/{scope}/{name}/run`. Omitted properties inherit the " +
                    "manifest's model settings.",
                },
              },
              additionalProperties: false,
            },
            // `input` is caller-defined JSON — nothing parses it, so this
            // example is pure documentation and is held to a documentation
            // standard: keep it clear of the platform's id vocabulary. It used
            // to read `{ docId: "doc_123" }`, teaching the retired file-id
            // prefix that migration `0044_finish_file_rename` rewrote and that
            // `FILE_ID_RE` (`@appstrate/core/file-uri`) no longer accepts.
            //
            // Editing it obliges you to run `bun run openapi:baseline` AND
            // `bun run generate:api`: `detect:breaking` fails while the
            // committed baseline differs from the spec, and `verify:api-types`
            // while the copy embedded in `apps/web/src/api/schema.d.ts` does.
            example: {
              manifest: {
                $schema: "https://schemas.afps.dev/v0/agent.schema.json",
                name: "@inline/summarize-attached-file",
                display_name: "Summarize attached file",
                version: "0.0.0",
                type: "agent",
                schema_version: "0.3",
                dependencies: {},
              },
              prompt: "Summarize the attached file in three bullet points.",
              input: { audience: "engineering" },
            },
          },
        },
      },
      responses: {
        "201": {
          description:
            "Inline run created — stream via SSE. The body is the created run resource (same shape as `GET /runs/{id}`) plus the launch's `warnings`.",
          headers: {
            ...STD_RESPONSE_HEADERS,
            "Idempotent-Replayed": { $ref: "#/components/headers/IdempotentReplayed" },
            RateLimit: { $ref: "#/components/headers/RateLimit" },
            "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          },
          content: {
            "application/json": {
              schema: {
                allOf: [
                  { $ref: "#/components/schemas/Run" },
                  { $ref: "#/components/schemas/LaunchWarnings" },
                ],
                description:
                  "The created run resource — same shape as `GET /runs/{id}`. `packageId` is the shadow package id (reserved `@inline/r-<uuid>` scope, hidden from catalog queries).",
              },
              example: {
                id: "run_cm1abc123",
                packageId: "@inline/r-abc12345-6789-4cde-8f01-23456789abcd",
                userId: "usr_k7x9m2p4q1",
                endUserId: null,
                apiKeyId: null,
                orgId: "org_r3t5w8y1z6",
                spaceId: "spc_1d4e7a90-3c21-4b6f-8e05-6a9c2f7b1d38",
                scheduleId: null,
                status: "pending",
                input: { audience: "engineering" },
                result: null,
                artifacts: null,
                checkpoint: {},
                error: null,
                model_error: null,
                metadata: null,
                generation: null,
                generation_override: null,
                started_at: "2026-01-15T10:30:00Z",
                completed_at: null,
                duration: null,
                cost: null,
                cost_pricing_status: null,
                unread: false,
                runNumber: 1,
                token_usage: null,
                version_label: null,
                version_ref: "draft",
                proxy_label: null,
                model_label: "Claude Sonnet 4",
                model_source: "org",
                runner_name: null,
                runner_kind: null,
                agent_scope: "@inline",
                agent_name: "Summarize attached file",
                runOrigin: "platform",
                contextSnapshot: null,
                modelCredentialId: "mpc_8h2k4m6n",
                connection_overrides: null,
                dependency_overrides: null,
                user_name: null,
                end_user_name: null,
                api_key_name: null,
                schedule_name: null,
                model_connection_label: null,
                run_size: null,
                connections_used: null,
                integrations_unbound: null,
                package_ephemeral: true,
                file_counts: { input: 0, output: 0 },
                inline_manifest: {
                  $schema: "https://schemas.afps.dev/v0/agent.schema.json",
                  name: "@inline/summarize-attached-file",
                  display_name: "Summarize attached file",
                  version: "0.0.0",
                  type: "agent",
                  schema_version: "0.3",
                  dependencies: {},
                },
                inline_prompt: "Summarize the attached file in three bullet points.",
                warnings: [],
              },
            },
          },
        },
        "400": {
          description:
            "Invalid manifest, oversized payload, wildcard URI when disallowed, or schema validation failure",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "402": {
          description:
            "Usage refused by a billing module; only emitted when one is enabled (e.g. `@appstrate/module-billing`). `code` is `quota_exceeded` when the org is out of credits, or `subscription_blocked` when its subscription is suspended or cancelled.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description:
            "`inline_run_not_allowed_in_space` when the caller's role in this space does not allow composing an inline run (`agents:write` and `agents:run` are both required): `active_in_spaces` names the caller's other spaces where it does. Any other 403 is an insufficient permission or a draft the caller cannot write.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: inlineRunForbiddenContent,
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": { $ref: "#/components/responses/RunAdmissionConflict" },
        "413": {
          description:
            "`payload_too_large` — an inline `data:` input file exceeds the per-file inline cap " +
            "(4 MiB decoded), or the run's input files together exceed " +
            "`WORKSPACE_MAX_FILES_BYTES`. Or `file_count_exceeded` — the run would carry more " +
            "than `RUN_MAX_FILES` input files (uploads + inline + `appfile://` refs). " +
            "Both are refused before the run launches, so nothing is charged and no workspace is " +
            'provisioned; distinct codes so a client can tell "one file too big" from "too ' +
            'many files".',
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "422": {
          description:
            "Same Idempotency-Key used with a different method, URL or body (`idempotency_conflict`), or a pinned dependency's bundle cannot be assembled from stored artifacts: a dependency pin resolves to no published version (`dependency_unresolved`), the stored archive or manifest is malformed or exceeds limits (`bundle_invalid`), or the bundle fails the signature policy (`bundle_signature_invalid`)",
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
            "Unexpected server error (`internal_error`), or a stored bundle's bytes no longer match their recorded integrity hash (`bundle_integrity_mismatch`) — corruption or tampering at rest; retrying will not help, republish the version or contact the operator",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "503": { $ref: "#/components/responses/RunLaunchUnavailable" },
      },
    },
  },
  "/api/runs/inline/validate": {
    post: {
      operationId: "validateInlineRun",
      "x-appstrate-space": { kind: "request", default: { personal: "first" } },
      tags: ["Runs"],
      summary: "Validate an inline manifest without firing a run",
      description:
        "Dry-run validator. Runs the same preflight as `POST /api/runs/inline` — manifest shape, input against the manifest schema, and integration readiness — but never inserts a shadow package, never fires the pipeline, and never consumes run credits. Returns `200 { valid: true, warnings }` on success (`warnings`: the integrations the run would start without), `400` problem+json for validation failures (with the accumulated validation errors). Lets developers iterate on a manifest without leaving run history behind.\n\n**Rate limit:** the same per-identity cap as `POST /api/runs/inline` (`INLINE_RUN_LIMITS.rate_per_min`), counted in a bucket of its own: validation calls do not consume the run quota, but tight loops can trigger `429`." +
        inlineDependencyAuthorization +
        inlineRunPermission,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        { $ref: "#/components/parameters/AppstrateVersion" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["manifest", "prompt"],
              properties: {
                manifest: {
                  type: "object",
                  description:
                    "Full AFPS manifest, with the same task-specific `display_name` and " +
                    "descriptive `@inline/<kebab-case-slug>` naming guidance as " +
                    "`POST /api/runs/inline`.",
                },
                prompt: { type: "string" },
                input: { type: "object" },
                context_files: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Same field as `POST /api/runs/inline` — validated here for shape and for the " +
                    "reserved `_context_files` name collision, never mounted.",
                },
                connection_overrides: {
                  type: "object",
                  additionalProperties: connectionIdSetJsonSchema,
                  description:
                    "Same field as `POST /api/runs/inline` — applied to the integration readiness " +
                    "check so a pick that clears `must_choose_connection` here clears it on the " +
                    "real launch too. Never persisted; no run is created. Same array shape and " +
                    "same bounds as on the launch surfaces.",
                },
                modelId: { type: ["string", "null"] },
                proxyId: { type: ["string", "null"] },
                generation: {
                  $ref: "#/components/schemas/ModelGenerationSettings",
                  description:
                    "Same field as `POST /api/runs/inline` — validated for shape, never applied; " +
                    "no run is created.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Manifest + inputs + integration readiness all pass",
          headers: {
            ...STD_RESPONSE_HEADERS,
            RateLimit: { $ref: "#/components/headers/RateLimit" },
            "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          },
          content: {
            "application/json": {
              schema: {
                allOf: [
                  {
                    type: "object",
                    required: ["valid"],
                    properties: {
                      valid: {
                        type: "boolean",
                        enum: [true],
                        description:
                          "Always `true` on 200 — validation failures are reported as `400` problem+json with the accumulated error list.",
                      },
                    },
                  },
                  { $ref: "#/components/schemas/LaunchWarnings" },
                ],
              },
              example: { valid: true, warnings: [] },
            },
          },
        },
        "400": {
          description: "Invalid manifest, schema mismatch, or missing connection readiness",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description:
            "`inline_run_not_allowed_in_space` when the caller's role in this space does not allow composing an inline run (`agents:write` and `agents:run` are both required): `active_in_spaces` names the caller's other spaces where it does. Any other 403 is an insufficient permission or a draft the caller cannot write.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: inlineRunForbiddenContent,
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "500": { $ref: "#/components/responses/InternalServerError" },
      },
    },
  },
  "/api/runs": {
    get: {
      operationId: "listRuns",
      tags: ["Runs"],
      summary: "List runs across the space (global view)",
      description:
        "Org + space scoped paginated list. Supports filtering by `user=me` (self-owned, also implicit for end-user impersonation), `kind` (all, package, inline), `status`, text or run-number search (`q`), a date range, and the chat session that launched the run. Every filter composes: `user=me` narrows to the caller's own runs and the remaining filters still apply on top of it. Inline runs surface via `package_ephemeral: true` on each row.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        ...runListQueryParameters,
      ],
      responses: {
        ...runListPageResponses,
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/orgs/{orgId}/runs": {
    get: {
      operationId: "listOrgRuns",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Runs"],
      summary: "List runs across the organization's spaces",
      description:
        "Read-only list of the runs of every space of the organization where the caller reads runs, in one page ordered by start time. Each space contributes what its own role grants there: every run where the caller holds `runs:read-all`, the caller's own runs where they hold `runs:read` only, nothing elsewhere. Each row carries its `spaceId`; map it to a name with `GET /api/spaces`. `input` follows the row's space: it is `null` on a registered agent's run where the caller lacks `agents:read`. Takes the filters of `GET /api/runs`; any other query parameter is rejected with `400`. A caller who reads runs in no space gets an empty page. " +
        ORG_READ_REACH,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, ...runListQueryParameters],
      responses: {
        ...runListPageResponses,
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/runs/read-all": {
    put: {
      operationId: "markAllRunsRead",
      tags: ["Runs"],
      summary: "Mark every run read",
      description:
        "Marks every unread run of the space read for the caller (read state is per recipient), and the failure notices (`run_failed`) the bell held for them; the messages agents sent stay unread. Bulk mutation — returns a documented operation result ({ updated_count }), not a resource.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
      ],
      responses: {
        "200": {
          description: "Update result",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  updated_count: { type: "integer", description: "Number of runs marked read" },
                },
                required: ["updated_count"],
              },
              example: { updated_count: 3 },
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
  "/api/runs/{id}/read": {
    put: {
      operationId: "markRunRead",
      tags: ["Runs"],
      summary: "Mark a run read",
      description:
        "Marks one run read for the caller (read state is per recipient; the dashboard calls it when a finished run is opened), and its failure notice (`run_failed`) when the bell held one — never a message its agent sent (`agent_message`), which is read on its own page. Idempotent: a missing run or one the caller holds no read state for is a no-op, always 204.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        {
          name: "id",
          in: "path",
          required: true,
          schema: { type: "string" },
          description: "Run id",
        },
      ],
      responses: {
        "204": {
          description: "Run marked read (idempotent — 204 even if it was already read)",
          headers: STD_RESPONSE_HEADERS,
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/runs/{id}": {
    get: {
      operationId: "getRun",
      tags: ["Runs"],
      summary: "Get run status/result (optionally long-poll until terminal)",
      description: `Get run details including status, result, input, and duration.\n\nPass \`?wait=<seconds>\` (or \`?wait=true\` for the maximum) to long-poll: the server holds the request until the run reaches a terminal status (\`success\`, \`failed\`, \`timeout\`, \`cancelled\`) or the wait elapses, then returns the current run object exactly as the plain call does. The wait is capped at **${MAX_WAIT_SECONDS} seconds** — deliberately below the 60 s idle timeouts that ship as defaults in common reverse proxies (nginx \`proxy_read_timeout\`, ALB idle timeout) so the long poll always completes with a real response instead of a proxy 504; values above the cap are clamped. A response with a non-terminal \`status\` simply means the wait timed out — issue the same call again to keep waiting. One long poll replaces N sleep+getRun round-trips, which is the recommended completion-wait pattern for MCP clients (the SSE stream is not reachable through the MCP server).\n\n**Concurrency bound:** each identity (user or API key) may hold at most **10** concurrent waits across all runs. Beyond the cap the request degrades to the immediate no-wait response (\`wait\` is ignored) — a non-terminal \`status\` means poll again, and capacity self-heals as earlier waits resolve.`,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        runWaitParameter,
      ],
      responses: runReadResponses,
    },
  },
  "/api/orgs/{orgId}/runs/{id}": {
    get: {
      operationId: "getOrgRun",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Runs"],
      summary: "Get a run in any space of the organization",
      description:
        "One run, in whichever space of the organization holds it — `GET /api/runs/{id}` without naming the space, with the same body, the same `?wait` long-poll and the same rule, judged in the run's own space: where the caller holds `runs:read-all` there every run, where they hold `runs:read` only their own runs, and `input` is `null` on a registered agent's run where they lack `agents:read` there. The run carries its `spaceId`; every act on it (cancel, logs, read state) goes to its single-space route in that space. 404, the same as for an unknown id, for a run in a space the caller does not reach or may not read there. " +
        ORG_READ_REACH,
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        runWaitParameter,
      ],
      responses: runReadResponses,
    },
  },
  "/api/runs/{id}/logs": {
    get: {
      operationId: "getRunLogs",
      tags: ["Runs"],
      summary: "Get run logs",
      description:
        'Get persisted log entries for a run, wrapped in the standard list envelope `{ object: "list", data, hasMore }`. Pass `?since=<id>` to receive only entries with `id > since` — the cursor used by the CLI\'s polling tail to bound per-poll payload growth, and the pagination cursor when combined with `?limit=`. Pass `?level=` to filter by minimum severity (`level=info` skips debug breadcrumbs). `limit` defaults to 1000 when omitted — the response is never unbounded; when more entries follow, `hasMore` is `true` and an RFC 5988 `Link: <…?since=<lastId>>; rel="next"` response header points at the next page. `id` is a monotonic int64 (one sequence across all runs, so consecutive entries of a run are not contiguous); invalid `since`/`level`/`limit` values fall back to the default rather than 400 so a stale cursor never breaks a polling tail. Rate-limited to 120/min per identity. Note: tool-call arguments and results inside `data` are truncated at write time by the runner (default 2048 bytes each, operator-tunable via `TOOL_RESULT_BYTE_LIMIT`), and a `data` payload over 32 KiB is cut by the same rule, largest values first, with a truncation marker — entries already persisted truncated cannot be recovered by this endpoint.',
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        {
          name: "since",
          in: "query",
          required: false,
          schema: { type: "integer", format: "int64", minimum: 0 },
          description:
            'Return only log entries with `id > since`. Used by the CLI\'s `appstrate run` remote polling loop to fetch incremental tails without re-shipping the full history each poll, and as the cursor in the `Link; rel="next"` pagination header.',
        },
        {
          name: "level",
          in: "query",
          required: false,
          schema: { type: "string", enum: ["debug", "info", "warn", "error"] },
          description:
            "Minimum severity to include (`debug < info < warn < error`). `level=info` returns info, warn and error entries. Defaults to `debug` (everything).",
        },
        {
          name: "limit",
          in: "query",
          required: false,
          schema: { type: "integer", minimum: 1, maximum: 1000, default: 1000 },
          description:
            'Maximum number of entries to return. Defaults to 1000 when omitted. When more entries follow, the response carries a `Link; rel="next"` header whose URL re-uses `since` as the cursor — page with it to read longer histories.',
        },
      ],
      responses: {
        "200": {
          description: "Log entries (list envelope)",
          headers: {
            ...STD_RESPONSE_HEADERS,
            Link: { $ref: "#/components/headers/Link" },
            RateLimit: { $ref: "#/components/headers/RateLimit" },
            "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          },
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: {
                    type: "array",
                    items: { $ref: "#/components/schemas/RunLog" },
                  },
                  hasMore: {
                    type: "boolean",
                    description:
                      'True when more entries follow the current page (the server caps each page at `limit`, default 1000) — the `Link; rel="next"` header carries the next page\'s URL.',
                  },
                },
              },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "`limit` outside its declared range (`param` names it).",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/cancel": {
    post: {
      operationId: "cancelRun",
      tags: ["Runs"],
      summary: "Cancel a run",
      description:
        "Cancel a running or pending run. Returns the updated run resource — same shape as `GET /runs/{id}` — read after the terminal pipeline ran, so `status` is `cancelled` and cost/duration reflect the final state.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Run cancelled — the body is the updated run resource (`status: cancelled`)",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Run" },
              example: {
                id: "run_cm1abc123def456",
                packageId: "@acme/email-sorter",
                userId: "usr_k7x9m2p4q1",
                endUserId: null,
                apiKeyId: null,
                orgId: "org_r3t5w8y1z6",
                spaceId: "spc_1d4e7a90-3c21-4b6f-8e05-6a9c2f7b1d38",
                scheduleId: null,
                status: "cancelled",
                input: { folder: "inbox", maxEmails: 50 },
                result: null,
                artifacts: null,
                checkpoint: {},
                error: "Cancelled by user",
                model_error: null,
                metadata: null,
                generation: null,
                generation_override: null,
                started_at: "2026-01-15T10:30:00Z",
                completed_at: "2026-01-15T10:30:45Z",
                duration: 45000,
                cost: 0.0012,
                cost_pricing_status: "priced",
                unread: false,
                runNumber: 18,
                token_usage: null,
                version_label: "1.2.0",
                version_ref: "1.2.0",
                proxy_label: null,
                model_label: "Claude Sonnet 4",
                model_source: "org",
                runner_name: null,
                runner_kind: null,
                agent_scope: "@acme",
                agent_name: "email-sorter",
                runOrigin: "platform",
                contextSnapshot: null,
                modelCredentialId: null,
                connection_overrides: null,
                dependency_overrides: null,
                user_name: "Pierre",
                end_user_name: null,
                api_key_name: null,
                schedule_name: null,
                model_connection_label: null,
                run_size: null,
                connections_used: null,
                integrations_unbound: null,
                package_ephemeral: false,
                file_counts: { input: 0, output: 0 },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description: "Run not cancellable (already completed/failed)",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Conflict",
                status: 409,
                detail: "Run has already completed and cannot be cancelled",
                code: "conflict",
                request_id: "req_def456",
              },
            },
          },
        },
      },
    },
  },
  "/api/runs/remote": {
    post: {
      operationId: "createRemoteRun",
      "x-appstrate-space": {
        kind: "request",
        parameter: "spaceId",
        default: { personal: "first", when: { field: "source.kind", equals: "inline" } },
      },
      tags: ["Runs"],
      summary: "Create a remote-backed run (caller executes the agent)",
      description:
        "Create a run whose agent process runs on the caller's host (CLI, GitHub Action, self-hosted runner) instead of inside a platform container. Returns ephemeral HMAC-signed sink credentials the caller plugs into `HttpSink` to stream `RunEvent`s back via `POST /api/runs/{id}/events`. The secret is returned exactly once and is never retrievable afterwards. Status lifecycle (`pending` → `running` → terminal) flows through the signed-event ingestion routes. Matches the quota/rate-limit gates of classic runs: `per_org_global_rate_per_min` and `max_concurrent_per_org` both apply.\n\nThe runner states the event protocol it speaks in `Appstrate-Runner-Protocol`, on this request and on every call to the run's sink (events, finalize, heartbeat, run MCP server); a missing or different version is refused with `400 runner_protocol_mismatch`, here before any run is created. The fix is `appstrate self-update`.\n\nA remote runner addresses one connection per integration (its `api_call` tool carries no connection argument), so a run whose connection cascade binds several connections to an integration is refused with `409 missing_integration_connection` carrying one `remote_binds_one_connection` item per such integration (`field: integrations.<id>`): name one in `connection_overrides` or pick one with a member pin (a set an admin pin or an enforced org default imposes is bound whole and no override or member pin narrows it: only an admin changes it), or run the agent on the platform.\n\n**Permission:** `agents:run`; an `inline` source (a manifest the body carries) also requires `agents:write`. A caller missing either half is refused an `inline` source with `403 inline_run_not_allowed_in_space` (carrying `active_in_spaces`), the same refusal as `POST /api/runs/inline`; a `registry` source asks `agents:run` alone and keeps the plain `403 forbidden`." +
        inlineDependencyAuthorization,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/AppstrateVersion" },
        { $ref: "#/components/parameters/IdempotencyKey" },
        { $ref: "#/components/parameters/RunnerProtocol" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              // Mirrors the `.strict()` envelope in `routes/runs-remote.ts` —
              // an unknown key at the body root is a 400, not a silent strip.
              additionalProperties: false,
              required: ["source", "spaceId"],
              properties: {
                source: {
                  description:
                    "Two attribution shapes: `inline` ships the manifest+prompt in the body (ad-hoc agents — always lands on a shadow ephemeral package); `registry` declares the package by id and the server reads the manifest from its own catalog (deterministic attribution, no fingerprint reconciliation).",
                  oneOf: [
                    {
                      type: "object",
                      // Mirrors the `.strict()` Zod variant in
                      // `routes/runs-remote.ts` — an unknown key inside
                      // `source` is a 400, not a silent drop. In particular
                      // `modelId`/`proxyId` are NOT accepted here (a remote
                      // run resolves no platform model); they remain valid on
                      // the classic agent-run endpoint only.
                      additionalProperties: false,
                      required: ["kind", "manifest", "prompt"],
                      properties: {
                        kind: { const: "inline" },
                        manifest: {
                          type: "object",
                          description:
                            "Full AFPS manifest (agent type). All referenced skills/integrations must already exist in the org or system catalog.",
                        },
                        prompt: { type: "string", minLength: 1 },
                      },
                    },
                    {
                      type: "object",
                      // Same `.strict()` mirror as the `inline` variant above.
                      additionalProperties: false,
                      required: ["kind", "packageId"],
                      properties: {
                        kind: { const: "registry" },
                        packageId: {
                          type: "string",
                          minLength: 1,
                          description: "Scoped package id (`@scope/name`).",
                        },
                        stage: {
                          type: "string",
                          enum: ["draft", "published"],
                          default: "published",
                          description:
                            "`draft` reads `draft_manifest`/`draftContent` (mutable) and is reserved to callers who may WRITE the package — `403 draft_not_writable` otherwise, the same rule and the same refusal as `?version=draft` on the platform run route. `published` resolves a concrete `package_versions` row.",
                        },
                        spec: {
                          type: "string",
                          description:
                            "Version, semver range, or dist-tag. Only valid with `stage: published`. Resolution falls back to the `latest` dist-tag.",
                        },
                        integrity: {
                          type: "string",
                          description:
                            "Optional SRI digest (`sha256-…`) the runner received with the bundle download. Triggers a structured warn-log when the resolved version's stored artifact integrity diverges (dist-tag drift, mid-flight draft edit). Never a rejection signal.",
                        },
                      },
                    },
                  ],
                },
                spaceId: { type: "string", minLength: 1 },
                input: {
                  type: "object",
                  description:
                    "Run input, validated against the agent's input schema. File fields (`format: uri` + `contentMediaType`) accept ONLY inline `data:<mime>;name=<file>;base64,<payload>` URIs on remote runs — `upload://` and `appfile://` references are rejected (400), because the run executes on the caller's host, whose workspace the platform never provisions.",
                },
                dependency_overrides: {
                  type: "object",
                  description:
                    'Per-run dependency version overrides. Flat map `{ "@scope/dep": "draft" | "<semver|dist-tag>" }`; keys may name a declared skill OR integration. `"draft"` opts that dependency into its working copy and needs WRITE authority on THAT dependency — `403 draft_not_writable` naming it otherwise, since running an unpublished definition answers to its author whichever package declared it. Any other value replaces the manifest pin; an unsatisfiable pin aborts the run with `dependency_unresolved` (422). A key that names no declared skill or integration of the effective manifest is a `400 validation_failed` with an `errors[]` item `undeclared_dependency_override` on `dependency_overrides.<id>`, and it is raised BEFORE the authority gate — a typo is a malformed request, not a missing grant.',
                  additionalProperties: { type: "string" },
                },
                connection_overrides: {
                  ...runConnectionOverrides,
                  description:
                    "The launch-override layer documented on `POST /api/agents/{scope}/{name}/run`, with this route's rule: ONE connection per integration. A set of several, named here or bound by another layer, answers 409 `missing_integration_connection` with a `remote_binds_one_connection` item.",
                },
                contextSnapshot: {
                  type: "object",
                  description:
                    "Caller-provided execution-environment metadata (os, cli version, git sha). Capped at 16 KiB serialised.",
                },
                sink: {
                  type: "object",
                  properties: {
                    ttl_seconds: {
                      type: "integer",
                      minimum: 1,
                      maximum: 86400,
                      description:
                        "Requested sink lifetime in seconds. Clamped to REMOTE_RUN_SINK_MAX_TTL_SECONDS (default 24h).",
                    },
                  },
                  // Closed like the `source` variants above: a stripped
                  // `ttlSeconds` silently falls back to the 2h default.
                  additionalProperties: false,
                },
              },
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Run created — use the returned credentials to stream events",
          headers: {
            ...STD_RESPONSE_HEADERS,
            "Idempotent-Replayed": { $ref: "#/components/headers/IdempotentReplayed" },
            RateLimit: { $ref: "#/components/headers/RateLimit" },
            "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          },
          content: {
            "application/json": {
              schema: {
                allOf: [
                  {
                    type: "object",
                    description:
                      "Operation envelope (not the run resource): the one-time sink credentials plus the created run's `id`. Fetch the resource itself via `GET /runs/{id}`.",
                    required: [
                      "id",
                      "url",
                      "finalize_url",
                      "mcp_url",
                      "heartbeat_url",
                      "workspace_url",
                      "files_url",
                      "secret",
                      "expiresAt",
                    ],
                    properties: {
                      id: { type: "string", description: "The created run's id." },
                      url: {
                        type: "string",
                        format: "uri",
                        description: "Absolute URL for `HttpSink.url`.",
                      },
                      finalize_url: {
                        type: "string",
                        format: "uri",
                        description: "Absolute URL for `HttpSink.finalizeUrl`.",
                      },
                      mcp_url: {
                        type: "string",
                        format: "uri",
                        description: "Run-scoped MCP endpoint.",
                      },
                      heartbeat_url: {
                        type: "string",
                        format: "uri",
                        description: "Endpoint for signed heartbeat requests.",
                      },
                      workspace_url: {
                        type: "string",
                        format: "uri",
                        description: "Endpoint for fetching the run workspace.",
                      },
                      files_url: {
                        type: "string",
                        format: "uri",
                        description: "Endpoint for the run's input files and output uploads.",
                      },
                      secret: {
                        type: "string",
                        description:
                          "32-byte ephemeral secret, base64url-encoded. Returned once and never retrievable afterwards.",
                      },
                      expiresAt: {
                        type: "string",
                        format: "date-time",
                        description:
                          "ISO-8601. Events posted after this timestamp reject with 410.",
                      },
                    },
                  },
                  { $ref: "#/components/schemas/LaunchWarnings" },
                ],
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "402": {
          description:
            "Usage refused by a billing module; only emitted when one is enabled (e.g. `@appstrate/module-billing`). `code` is `quota_exceeded` when the org is out of credits, or `subscription_blocked` when its subscription is suspended or cancelled.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "403": {
          headers: REQUEST_ID_ONLY_HEADERS,
          content: inlineRunForbiddenContent,
          description:
            '`inline_run_not_allowed_in_space` when a `kind: "inline"` source is posted by a caller who cannot compose here (`agents:write` or `agents:run` missing; `active_in_spaces` names the spaces where they can). Otherwise insufficient permissions — including `draft_not_writable` when `stage: "draft"`, or a `dependency_overrides` entry spelled `draft`, names a package the caller cannot WRITE. Resolution precedes the refusal, so a package id that does not exist, or one this space does not hold, answers 404 `package_not_found` whatever `stage` says — deliberately: 403-ing it would confirm the existence of a package the caller is not entitled to know about, and "not yours" and "not there" must read the same. The 403 therefore only concerns a package the caller can already reach.',
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`idempotency_in_progress`, `org_deleting` or `missing_integration_connection` as on the other launch routes (with `active_in_spaces` on an `integration_not_active` item) — a `must_choose_connection` item is cleared by naming one of its `candidate_connections` in `connection_overrides`; a `remote_binds_one_connection` item names an integration the cascade binds several connections to (see above).",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: connectionConflictContent,
        },
        "422": {
          description:
            'Same Idempotency-Key used with a different method, URL or body (`idempotency_conflict`), a dependency pin or `dependency_overrides` entry resolves to no published version (`dependency_unresolved`), or — `registry` source with `stage: "published"` (the default) only — the archive of the selected version is missing, corrupt or without `prompt.md` (`version_artifact_unavailable`); the working copy is never substituted. When `AFPS_SIGNATURE_POLICY` is `required`, a corrupt archive answers `bundle_invalid` instead and an unsigned or untrusted one `bundle_signature_invalid`. An archive past the decompression ceiling answers `package_archive_unreadable`',
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "500": { $ref: "#/components/responses/InternalServerError" },
      },
    },
  },
  "/api/runs/{id}/events": {
    post: {
      operationId: "ingestRunEvent",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "Ingest one signed CloudEvent (HMAC)",
      description:
        'Receives a single AFPS `RunEvent` CloudEvent from the run\'s HttpSink. Authenticated via Standard Webhooks HMAC-SHA256 (`webhook-id`, `webhook-timestamp`, `webhook-signature` headers). Idempotent: duplicate `webhook-id` values inside the replay window return `200 { outcome: "replay" }` without reprocessing. Events with non-contiguous sequence numbers are buffered and drained in order on the next contiguous arrival or when a terminal event flushes the buffer.',
      parameters: [
        {
          name: "id",
          in: "path",
          required: true,
          schema: { type: "string" },
        },
        {
          name: "webhook-id",
          in: "header",
          required: true,
          schema: { type: "string" },
          description: "Idempotency + replay dedup key — typically a UUIDv4.",
        },
        {
          name: "webhook-timestamp",
          in: "header",
          required: true,
          schema: { type: "string", pattern: "^[0-9]+$" },
          description: "Unix seconds. Rejected when outside the 5-minute tolerance window.",
        },
        {
          name: "webhook-signature",
          in: "header",
          required: true,
          schema: { type: "string" },
          description: "`v1,<base64 hmac-sha256>`. Space-separated lists supported for rotation.",
        },
        { $ref: "#/components/parameters/RunnerProtocolSink" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/cloudevents+json": {
            schema: {
              type: "object",
              required: [
                "specversion",
                "type",
                "source",
                "id",
                "time",
                "datacontenttype",
                "data",
                "sequence",
              ],
              // Kept in step with `CloudEventEnvelopeSchema` (routes/runs-events.ts)
              // by verify-openapi §4 — the envelope is `.strict()`, so a
              // divergence here 400s the whole event on the runtime→platform
              // boundary the image-tag lockstep cannot always cover.
              properties: {
                specversion: { type: "string", const: "1.0" },
                type: { type: "string", minLength: 1 },
                source: { type: "string", minLength: 1 },
                id: { type: "string", minLength: 1 },
                time: { type: "string", format: "date-time" },
                datacontenttype: { type: "string", const: "application/json" },
                data: { type: "object" },
                sequence: { type: "integer", minimum: 0 },
              },
              additionalProperties: false,
            },
          },
        },
      },
      security: [],
      responses: {
        "200": {
          description: "Event accepted (persisted, buffered, or replay-dedup)",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ok", "outcome"],
                properties: {
                  ok: { const: true },
                  outcome: { type: "string", enum: ["persisted", "replay", "buffered"] },
                  sequence: { type: "integer" },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": runSinkUnauthorized,
        "404": runSinkNotFound,
        "410": runSinkGone,
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/events/finalize": {
    post: {
      operationId: "finalizeRemoteRun",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "Terminal RunResult — close the sink (HMAC, idempotent)",
      description:
        'Closes the run. Flushes any buffered events (accepting sequence gaps — no more will arrive), sets terminal status/result/cost/duration on the `runs` row, broadcasts the `onRunStatusChange` module event. Idempotent: a replay after the sink is closed returns `200 { ok: true }` without re-broadcasting.\n\nThe runner declares the outcome; the platform infers none of it. `status` is required, and `usage` is required when `status` is `success` — either missing is a 400. Two rules can still turn a reported `success` into `failed`: an output that violates the agent\'s declared output schema, and a `usage` with zero `input_tokens` and zero `output_tokens`, which means the LLM was never reached (the run is failed with a "could not reach the LLM API" error). On any other status, a missing `usage` keeps the last cumulative usage the run reported through `appstrate.metric` events.',
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "webhook-id", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-timestamp", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-signature", in: "header", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/RunnerProtocolSink" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              description:
                "AFPS runtime `TerminalRunResult` — `output`, the required terminal `status`, optional `error`/`durationMs`, and authoritative `usage`/`cost`. Unknown top-level keys are ignored.",
              required: ["status"],
              properties: {
                output: {},
                error: {
                  type: "object",
                  required: ["message"],
                  properties: {
                    code: { type: "string", maxLength: 64 },
                    context: {
                      type: "object",
                      additionalProperties: true,
                      properties: {
                        error_category: {
                          type: "string",
                          examples: [...MODEL_ERROR_CATEGORIES],
                          description:
                            "Model-call classification from the runner. Unknown categories fall back to the server classifier.",
                        },
                      },
                    },
                    message: { type: "string" },
                    stack: { type: "string" },
                  },
                },
                status: {
                  type: "string",
                  enum: [...terminalRunStatusValues],
                  description: "Terminal outcome as the runner saw it.",
                },
                durationMs: { type: "integer", minimum: 0 },
                usage: {
                  $ref: "#/components/schemas/TokenUsage",
                  description:
                    "Authoritative terminal token usage written to the `runs` row. Required when `status` is `success`; a success with zero `input_tokens` and `output_tokens` is recorded as `failed` (LLM never reached). The schema is the contract: it is the stored shape, and what a runner must send. A counter that breaks it makes the whole usage invalid, which is a 400 on a success. Undeclared keys and malformed `tiers` bands also break it, but the server tolerates them so that a platform and a runner of different versions still agree: it drops them, never stores them, and keeps the counters, priced at the base rate.",
                },
                cost: {
                  type: "number",
                  minimum: 0,
                  description: "Authoritative terminal run cost in USD, written to the `runs` row.",
                },
                artifacts: {
                  type: "object",
                  description:
                    'Terminal summary of the container\'s `outputs/` sweep, written verbatim to `runs.artifacts`. `status: "partial"` iff a deliverable was lost. Validated strictly — a malformed summary yields 400. Absent from older containers (column stays null).',
                  required: ["status", "published", "failed"],
                  properties: {
                    status: { type: "string", enum: ["complete", "partial"] },
                    published: { type: "integer", minimum: 0 },
                    failed: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["name", "code"],
                        properties: {
                          name: { type: "string", maxLength: 512 },
                          code: { type: "string", maxLength: 64 },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      security: [],
      responses: {
        "200": {
          description: "Sink closed or already closed",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ok"],
                properties: { ok: { const: true } },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": runSinkUnauthorized,
        "404": runSinkNotFound,
        "410": runSinkGone,
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/events/heartbeat": {
    post: {
      operationId: "heartbeatRemoteRun",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "Runner liveness keep-alive (HMAC)",
      description:
        "Proof-of-life beacon posted by the runner itself (platform container, remote CLI, GitHub Action). Bumps `runs.last_heartbeat_at = now()` on an open-sink row — no sequence advance, no log row, no payload. The server's stall watchdog reads `last_heartbeat_at` and finalises runs whose heartbeat has slipped past the threshold, giving every runner topology one unified crash-detection path. Any authenticated event POST is an implicit heartbeat; this endpoint exists for idle periods (agent waiting on an LLM or tool for longer than the heartbeat interval).",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "webhook-id", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-timestamp", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-signature", in: "header", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/RunnerProtocolSink" },
      ],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              description: "Empty body — the HMAC covers the zero-length payload.",
            },
          },
        },
      },
      security: [],
      responses: {
        "200": {
          description: "Heartbeat accepted",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ok"],
                properties: { ok: { const: true } },
              },
            },
          },
        },
        "400": {
          description:
            "`runner_protocol_mismatch` — a remote run's runner sent no `Appstrate-Runner-Protocol`, or not this platform's.",
          content: problemContent,
        },
        "401": runSinkUnauthorized,
        "404": runSinkNotFound,
        "410": runSinkGone,
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/workspace": {
    get: {
      operationId: "fetchRunWorkspace",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "Fetch the run bundle archive (HMAC)",
      description:
        "Fetched by the agent runtime at startup to self-provision its `/workspace`. Returns the AFPS bundle (`agent-package.afps` = manifest + prompt + skills; itself a ZIP) verbatim — small and constant; the agent writes it straight to its workspace root. Input files are NOT bundled here; the agent fetches them separately and streams each to disk (`GET /api/runs/{id}/files`). This pull-based delivery means workspace correctness no longer depends on a shared run volume's driver (a tmpfs-backed `local` volume is not shared between the seed helper and the agent). Same Standard Webhooks HMAC auth as the event routes: the signature covers the empty GET body. A 404 means no bundle was provisioned, which the runtime treats as a fatal provisioning fault (the platform always uploads the agent package).",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "webhook-id", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-timestamp", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-signature", in: "header", required: true, schema: { type: "string" } },
      ],
      security: [],
      responses: {
        "200": {
          description: "Bundle archive (ZIP)",
          content: {
            "application/zip": {
              schema: { type: "string", format: "binary" },
            },
          },
        },
        "401": runSinkUnauthorized,
        "404": {
          description: "`not_found` — no run with this id, or no workspace was provisioned for it.",
          content: problemContent,
        },
        "410": runSinkGone,
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/files": {
    get: {
      operationId: "fetchRunFilesManifest",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "List the run's input files (HMAC)",
      description:
        "Fetched by the agent runtime to enumerate the input files it must provision. Returns the manifest of files the run carries; the agent then fetches each via `GET /api/runs/{id}/files/{workspace_name}` and writes it to `workspace/files/<workspace_name>`. Each entry carries `name` (the file's human display name) and `workspace_name` (the unique single-segment filename to write on disk — the platform disambiguates colliding display names, e.g. `report.pdf`, `report-2.pdf`, so two files never overwrite each other). Same Standard Webhooks HMAC auth as the workspace route. A 404 means the run carries no input files (the common case), which the runtime treats as an empty file set — not a fault. A 400 `duplicate_file_name` means the stored manifest is malformed (two identical workspace names).",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "webhook-id", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-timestamp", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-signature", in: "header", required: true, schema: { type: "string" } },
      ],
      security: [],
      responses: {
        "200": {
          description: "Files manifest",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["files"],
                properties: {
                  files: {
                    type: "array",
                    items: runFileManifestEntry,
                  },
                },
              },
            },
          },
        },
        "400": {
          description: "`duplicate_file_name` — the stored manifest has colliding workspace names",
          content: problemContent,
        },
        "401": runSinkUnauthorized,
        "404": {
          description: "`not_found` — no run with this id, or it carries no input files.",
          content: problemContent,
        },
        "410": runSinkGone,
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    post: {
      operationId: "publishRunFile",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "Publish an agent-produced file (HMAC, streaming)",
      description:
        "Posted by the agent runtime — via the runner's `publish_file` tool or the end-of-run `outputs/` sweep — to store a file the agent produced as a durable `agent_output` file attached to the run. The raw file bytes are the request body (streamed straight to storage, up to `FILE_MAX_BYTES`, 100 MiB by default); metadata is carried in the `X-File-Name` and `Content-Type` headers. Same Standard Webhooks HMAC auth as the other run routes, verified over an EMPTY body (the bytes stream unbuffered; integrity is the returned sha256). Enforced synchronously: the per-file cap and per-run output budget cut the stream mid-flight (413, deleting any partial object); the org storage quota returns 403. Idempotent for sweep retries: an identical (run, sha256, name) upload returns the existing file with 200 instead of storing it twice. Requires the run to be `running` (409 `run_not_running` otherwise). Each `webhook-id` is single-use: because the signature covers an empty body, replaying a captured header set with different bytes is refused with 409 `message_replayed` (the runtime signs a fresh id per attempt, so retries are unaffected).",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        {
          name: "X-File-Name",
          in: "header",
          required: true,
          schema: { type: "string" },
          description:
            "Display name for the file, percent-encoded with `encodeURIComponent` (an HTTP header value cannot carry a raw non-ASCII filename). The server decodes it strictly and returns 400 on a malformed encoding, then sanitises the decoded name (path separators, control characters and `..` collapsed, 255 chars max). A request without it is a 400.",
        },
        {
          name: "Content-Type",
          in: "header",
          required: true,
          schema: { type: "string" },
          description: "MIME type of the file bytes.",
        },
        { name: "webhook-id", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-timestamp", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-signature", in: "header", required: true, schema: { type: "string" } },
      ],
      requestBody: {
        required: true,
        content: {
          "application/octet-stream": {
            schema: { type: "string", format: "binary" },
          },
        },
      },
      security: [],
      responses: {
        "201": {
          description: "File stored",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "uri", "name", "mime", "size", "sha256"],
                properties: {
                  id: { type: "string" },
                  uri: { type: "string", description: "`appfile://<id>` durable URI." },
                  name: { type: "string" },
                  mime: { type: "string" },
                  size: { type: "integer" },
                  sha256: { type: "string" },
                },
              },
            },
          },
        },
        "200": {
          description:
            "Idempotent replay — an identical (run, sha256, name) file already existed; the existing file is returned.",
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "uri", "name", "mime", "size", "sha256"],
                properties: {
                  id: { type: "string" },
                  uri: { type: "string" },
                  name: { type: "string" },
                  mime: { type: "string" },
                  size: { type: "integer" },
                  sha256: { type: "string" },
                },
              },
            },
          },
        },
        "400": {
          description:
            "X-File-Name missing or not a valid percent-encoded filename / Content-Type header missing / empty body",
          content: problemContent,
        },
        "401": runSinkUnauthorized,
        "403": {
          description:
            "`storage_limit_exceeded` — the write would overrun the organization's storage limit.",
          content: problemContent,
        },
        "404": runSinkNotFound,
        "409": {
          description:
            "`run_not_running` — the run is not in `running` state. Or `message_replayed` — this " +
            "`webhook-id` was already used for this run. Because the HMAC is verified over an " +
            "EMPTY body, one captured header set would otherwise authenticate an unbounded " +
            "number of DIFFERENT bodies inside the timestamp tolerance (distinct bytes defeat " +
            "the (run, sha256, name) dedup), each spending the org quota and the run's file " +
            "budget. The id is therefore single-use for `REMOTE_RUN_REPLAY_WINDOW_SECONDS`. " +
            "The runtime signs a fresh `webhook-id` on every attempt, so retries are unaffected.",
          content: problemContent,
        },
        "410": runSinkGone,
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "413": {
          description:
            "`payload_too_large` — the file exceeds the per-file cap " +
            "(`FILE_MAX_BYTES`) or the run's total output budget; the stream is cut " +
            "mid-flight and any partial object deleted. Or `file_count_exceeded` — the run " +
            "already holds `RUN_MAX_FILES` files. Distinct codes so a client can tell " +
            '"one file too big" from "too many files".',
          content: problemContent,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/files/{name}": {
    get: {
      operationId: "fetchRunFile",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "Fetch a single run input file (HMAC)",
      description:
        "Fetched by the agent runtime for each entry in the files manifest. The bytes are streamed straight from storage so neither the platform nor the agent buffers the whole file; the agent streams the response body to `files/{name}` on disk. Same Standard Webhooks HMAC auth as the workspace route. A 404 on a file the manifest listed is a fatal provisioning fault.",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "name", in: "path", required: true, schema: { type: "string" } },
        { name: "webhook-id", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-timestamp", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-signature", in: "header", required: true, schema: { type: "string" } },
      ],
      security: [],
      responses: {
        "200": {
          description: "File bytes",
          content: {
            "application/octet-stream": {
              schema: { type: "string", format: "binary" },
            },
          },
        },
        "401": runSinkUnauthorized,
        "404": {
          description: "`not_found` — no run with this id, or no input file of that name.",
          content: problemContent,
        },
        "410": runSinkGone,
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/sink/extend": {
    patch: {
      operationId: "extendRunSink",
      tags: ["Runs"],
      summary: "Extend the sink expiry for a long-running remote run",
      description:
        "Pushes `sink_expires_at` out to `now() + ttl_seconds`, clamped to `REMOTE_RUN_SINK_MAX_TTL_SECONDS`, and bumps `last_heartbeat_at` (the column the stall watchdog reads). Extendable sinks are the open ones (not closed, not already expired) on a run in the caller's org and space that the caller may READ: `runs:read` is the runs they launched, `runs:read-all` the whole space. Anything else returns 404 rather than confirming the run exists.",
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
              required: ["ttl_seconds"],
              properties: {
                ttl_seconds: { type: "integer", minimum: 1, maximum: 86400 },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "Sink extended",
          content: {
            "application/json": {
              schema: {
                type: "object",
                description:
                  "Operation result (not the run resource): `sink_expires_at` is internal sink state, deliberately not part of the public Run shape.",
                required: ["id", "expiresAt"],
                properties: {
                  id: { type: "string", description: "The run's id." },
                  expiresAt: { type: "string", format: "date-time" },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/mcp": {
    post: {
      operationId: "runToolsMcpPost",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "Run MCP server of a remote run (HMAC)",
      description:
        RUN_TOOLS_MCP_DESCRIPTION +
        " Mounted here for the host executing a remote run. Same Standard Webhooks HMAC auth as the event routes, keyed on the run's sink secret: the signature covers the exact request body bytes, and each `webhook-id` is single-use (a replay answers 409 `message_replayed`). It holds as long as the sink is open, whatever the caller's session. A platform-origin run answers 404 (its sidecar serves these tools on `/internal/mcp`).",
      parameters: [
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        { name: "webhook-id", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-timestamp", in: "header", required: true, schema: { type: "string" } },
        { name: "webhook-signature", in: "header", required: true, schema: { type: "string" } },
        { $ref: "#/components/parameters/RunnerProtocolSink" },
      ],
      security: [],
      requestBody: jsonRpcRequestBody,
      responses: {
        ...runToolsMcpResponses,
        "401": runSinkUnauthorized,
        "404": {
          description: "`not_found` — no run with this id, or a platform-origin run.",
          content: problemContent,
        },
        "409": {
          description:
            "`message_replayed` — this `webhook-id` was already used for this run. Each id is " +
            "single-use for `REMOTE_RUN_REPLAY_WINDOW_SECONDS`, so a captured request cannot be " +
            "replayed inside the timestamp tolerance; the CLI signs a fresh id on every request.",
          content: problemContent,
        },
        "410": runSinkGone,
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
      },
    },
    get: {
      operationId: "runToolsMcpGet",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Runs"],
      summary: "Run MCP server of a remote run (GET)",
      description:
        "The GET channel of the run MCP server. The server is stateless and opens no standalone server-initiated SSE stream, so GET (and every verb but POST) answers 405.",
      parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
      security: [],
      responses: { "405": runToolsMcpMethodNotAllowed },
    },
  },
} as const;

export const runsPaths = canonicalRunsPaths;
