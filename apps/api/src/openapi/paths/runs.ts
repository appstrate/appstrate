// SPDX-License-Identifier: Apache-2.0

import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { MODEL_ERROR_CATEGORIES } from "@appstrate/core/model-error";
import { SESSION_ID_PATTERN } from "@appstrate/shared-types/chat/session-id";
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
import { MAX_WAIT_SECONDS } from "../../lib/run-wait-limits.ts";
import { reportedRunStatusValues, runStatusValues } from "@appstrate/core/run-status";
import { TRANSCRIPT_STEP_LEVELS } from "@appstrate/core/transcript";
import { extensibleEnum } from "../extensible-enum.ts";
import { RUN_SUMS_PROPERTIES, RUN_SUMS_REQUIRED } from "../schemas.ts";
import {
  RUN_PROGRESS_MAX_LINE_CHARS,
  RUN_PROGRESS_MAX_LINES,
  RUN_PROGRESS_MAX_RUNS,
} from "../../services/run-progress.ts";
import {
  FILE_BY_ID_READ,
  ORG_READ_REACH,
  packageIdFilterParameter,
  spaceIdFilterParameter,
} from "../parameters.ts";

const inlineDependencyAuthorization =
  "\n\nCaller-authored inline manifests require the read permission for each dependency type. Existing dependencies must be readable in an accessible source space (API keys remain pinned to their space), or belong to the readable system/catalog sources. Missing read permissions return `403`; inaccessible existing sources return `404`, before readiness checks or creation of a run. Nonexistent dependencies retain the normal validation errors.";

const REQUIRED_FILE =
  "A required file field needs one file at least, which a file of `message` does not stand for: without it, `validation_failed` on `input.<field>`. A run that continues another needs none, since the agent still has the files of the earlier ones.";

const runConnectionOverrides = {
  type: "object",
  description: `Connections to use for THIS run, per integration: \`{ "@scope/integration": ["<connection_id>", ...] }\`. Each set holds 0 to ${MAX_CONNECTIONS_PER_INTEGRATION} connections and is always an array; \`[]\` runs without the integration. This is the launch layer of the cascade \`IntegrationAgentResolution\` describes.\n\nUnder an admin pin or an enforced organization default, the imposed connections are all bound whatever you send:\n\n- your set can only add to them;\n- naming only imposed connections, or \`[]\`, changes nothing;\n- adding one needs an admin pin that allows it (\`additional_connections_allowed\` in the readiness verdict); an enforced organization default never does. Otherwise: \`override_outranked\`.\n\nThe run binds the imposed connections, then yours; more than ${MAX_CONNECTIONS_PER_INTEGRATION} in all is \`connection_set_too_large\`. The set is stored with the run. An integration bound to several connections gives each of its tools a required \`connection\` argument listing their labels.\n\nAn id that is not a uuid, or a key naming no integration the agent declares, is \`400 validation_failed\` with an \`errors[]\` item on \`connection_overrides.<id>\` (\`undeclared_connection_override\` for the key).\n\n\`[]\` on a \`required\` integration is accepted where something is imposed, and is \`required_integration_unbound\` otherwise. A set that cannot bind answers \`409 missing_integration_connection\`; each \`errors[].code\` is \`override_connection_unavailable\` (not accessible to the actor), \`override_outranked\`, \`connection_set_too_large\` or \`required_integration_unbound\`.`,
  additionalProperties: connectionIdSetJsonSchema,
} as const;

/** What is said to the agent, of both doors that launch a run from a body. */
const launchMessage = {
  type: "object",
  description:
    "What is said to the agent for this run, apart from its parameters (`input`): a text, files, or both. An agent takes one when its manifest, at the version launched, declares it (its `message`). It is recorded as sent: no default, stored value or lock applies to it, and an input field named `message` is another thing. Blank text without a file is no message.",
  properties: {
    text: {
      type: "string",
      description: `At most ${AGENT_MESSAGE_MAX_BYTES / 1024} KiB in UTF-8.`,
    },
    files: {
      type: "array",
      items: { type: "string" },
      description:
        "The files that come with it, each by its address: `upload://upl_xxx`, a file uploaded with `createUpload`, or `appfile://file_xxx`, a stored file the caller may read. Never its content (`data:`). They never fill a file field of `input`, and count with its files in the limits of the run.",
    },
  },
  additionalProperties: false,
} as const;

/** Why a launch refuses what is said to the agent. */
const MESSAGE_REFUSALS =
  "- `agent_takes_no_message`: the agent declares no message; the refusal names what it takes instead;\n" +
  "- `agent_takes_no_attachment`: it takes a text only, and `message.files` holds some;\n" +
  "- `message_required`: it needs a message to start;\n" +
  "- `message_too_large`: see `message.text`;\n" +
  "- `answer_required`, `answer_takes_no_parameters`: the run continued asked a question; see `previous_response_id`;\n";

const inlineRunPermission =
  "\n\n**Permission:** `agents:write` and `agents:run` — composing a manifest is authoring, launching it is running. A caller holding `agents:run` without `agents:write` — the `operator` and `runner` presets, an API key scoped to `agents:run` — is refused.";

/** Whom a run that asked waits for (`services/run-answer.ts`). */
const ANSWERERS =
  "The one the run waits for, `question.awaiting` of the run: the person or the end-user it was launched for, whatever launched it for them (a schedule and an API key act for a person), and nobody else, whatever they may read. They answer themselves or in a message of their chat, never through another run that acts for them. A run launched by another run is answered by that run, and one launched from a chat in that chat, as long as that run or chat was not deleted. Otherwise: `403 run_answer_not_yours`.";

/** What the run continued waits for decides what the launch is; `by`: what answers it from this door. */
const continuedByAnswer = (by: string) =>
  "**What that run waits for decides what this launch is**, whatever its caller means. After one that waits for nothing, it is a new request, judged as any other. After one that ended on a question (`input_required`), it is its answer, given by " +
  `${by}. An answer goes on with the parameters of the request it answers: it sends none (\`400 answer_takes_no_parameters\`), and is asked for no message or parameter that a new request requires. ` +
  "Its model, `generation`, connections and dependency versions are those of the run that asked, wherever this launch states none.\n\n";

const ASKING_REFUSALS =
  "- `403 run_answer_not_yours`: it ended on a question (`input_required`) that waits for somebody else, whatever is sent;\n" +
  "- `409 run_already_answered`: it ended on a question that another run answered (`answered_by_run_id`);\n";

/** The 403 of an inline run; `held` names the codes of one asked by a run or a message. */
const inlineRunForbidden = (held: string) =>
  "- `inline_run_not_allowed_in_space`: the caller's role in this space does not allow composing an inline run (`agents:write` and `agents:run` are both required); `active_in_spaces` names the caller's other spaces where it does.\n" +
  `- ${held}\n` +
  "- `run_answer_not_yours`: see `previous_response_id`.\n\n" +
  "Any other 403 is an insufficient permission or a draft the caller cannot write.";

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

/** Of both global run lists, their summary and an agent's runs. */
const continuedRunFilterParameter = {
  name: "previous_response_id",
  in: "query",
  schema: { type: "string" },
  description:
    "Return only the runs that continue this run directly: the next turn of its conversation, or several when it was continued more than once. Composes with every other filter; only runs the caller reads are returned.",
};

/** Of both global run lists, their summary and an agent's runs. */
const includeMessagesParameter = {
  name: "include_messages",
  in: "query",
  schema: { type: "boolean", default: false },
  description:
    "Also return the messages of the caller's own chat conversations (`message_session_id` set). They are left out otherwise, and only their author, signed in to the dashboard, ever reads them: for any other caller the parameter changes nothing. Any value other than `true` and `false` is rejected with `400`.",
};

/** The filters of both global run lists and of their summary (`parseGlobalRunFilterQuery`). */
const runFilterQueryParameters = [
  {
    name: "id",
    in: "query",
    required: false,
    style: "form",
    explode: false,
    schema: { type: "array", maxItems: 100, items: { type: "string" } },
    description:
      "Return only these runs, comma-separated on the wire (`id=run_a,run_b`). An id the caller does not read matches nothing; more than 100 are rejected with `400`. Omit (or send an empty value) for every run.",
  },
  {
    name: "user",
    in: "query",
    schema: { type: "string", enum: ["me"] },
    description:
      "Filter runs by user. `me` is the only accepted value and returns strictly the runs the caller launched — even where they hold `runs:read-all` — composed with every other filter on this operation. Omit (or send an empty value) for every run the caller may see. Any other value — an arbitrary user id, for instance — is rejected with `400`; it is never ignored, so a filtered response is never silently widened.",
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
    description:
      "Return only the runs this chat session launched itself; `context_chat_session_id` adds those below them.",
  },
  {
    name: "context_chat_session_id",
    in: "query",
    schema: { type: "string" },
    description:
      "Return every run of this chat session: those it launched and every run of their trees (`root_run_id`), at every depth. A run one of them launched through the MCP server is not among them. Composes with every other filter. Only the session's author is answered; for anyone else, as for an unknown session, no run matches.",
  },
  {
    name: "origin_run_id",
    in: "query",
    schema: { type: "string" },
    description:
      "Return only the runs this run launched with a tool call: its child runs (`start_run`) and the runs its calls to the MCP server launched. Composes with every other filter; a run the caller does not reach launches none it can read.",
  },
  {
    name: "level",
    in: "query",
    schema: { type: "string", enum: ["root", "sub"] },
    description:
      "Keep one level of the run trees: `root` for the runs that belong to no tree but their own (`root_run_id` null: a plain run, a tree's root, a run launched through the MCP server), `sub` for the runs inside a tree. A run launched in another space than its parent's counts as a `root` where the caller reads neither its root nor its parent here. Omit (or send an empty value) for every run. Any other value is rejected with `400`.",
  },
  {
    name: "root_run_id",
    in: "query",
    schema: { type: "string" },
    description:
      "Return only the sub-runs of this root, at every depth (the runs whose `root_run_id` is it); the root itself is not returned, and a run inside a tree is the root of none. Composes with every other filter.",
  },
  continuedRunFilterParameter,
  includeMessagesParameter,
  {
    name: "space_kind",
    in: "query",
    required: false,
    schema: { type: "string", enum: ["team", "personal"] },
    description:
      "Narrow the list to the runs of team spaces (`team`) or of personal spaces (`personal`) among the spaces the caller reaches. It only narrows, never widens: when no reached space matches, the page is empty (`total: 0`). Omit (or send an empty value) for every reached space. Any value outside the enum is rejected with `400`.",
  },
  spaceIdFilterParameter("runs", "the page is empty (`total: 0`). Composes with `space_kind`"),
  packageIdFilterParameter("runs", "page"),
  { $ref: "#/components/parameters/RunSearch" },
  { $ref: "#/components/parameters/RunExchangeId" },
  { $ref: "#/components/parameters/RunAwaitingAnswer" },
  {
    name: "unread",
    in: "query",
    schema: { type: "boolean" },
    description:
      "When true, only the runs the caller has not read yet are returned (`unread` on each row). Read state is per recipient: a run finished for a dashboard user is unread for that user only. A value that is neither `true` nor `false` is rejected with `400`.",
  },
];

/** The query of `GET /api/runs` and `GET /api/orgs/{orgId}/runs` (`parseGlobalRunListQuery`). */
const runListQueryParameters = [
  ...runFilterQueryParameters,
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
  { $ref: "#/components/parameters/RunFields" },
];

/** The refusal of a query by both run lists and their summary. */
const runQueryRefused = {
  description:
    "Invalid query: a parameter the operation does not take, an unknown `user` value, a malformed date, …",
  content: problemContent,
};

/** The page and the refusal both run lists answer. */
const runListPageResponses = { "200": runListPage, "400": runQueryRefused };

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
          message: null,
          message_withheld: false,
          reported_history: null,
          context_files: null,
          input: { folder: "inbox", maxEmails: 50 },
          client_tools: null,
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
          origin_run_id: null,
          origin_chat_session_id: null,
          origin_tool_call_id: null,
          root_run_id: null,
          previous_response_id: null,
          exchange_id: null,
          message_session_id: null,
          of_assistant: false,
          tool_call_count: 12,
          user_name: "Pierre",
          end_user_name: null,
          api_key_name: null,
          schedule_name: "Weekday morning sort",
          model_connection_label: null,
          run_size: null,
          sandbox_egress: null,
          connections_used: null,
          integrations_unbound: null,
          package_ephemeral: false,
          file_counts: { input: 0, output: 0 },
          origin_run: null,
          previous_run: null,
          answered: false,
          answered_by_run_id: null,
          sub_runs: null,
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
        "Start a run of an agent. The response does not wait for the run to end: it answers `201` with the created run, in the shape of `GET /api/runs/{id}`, plus the launch's `warnings`. At most 20 launches a minute per agent and caller, counted with `POST /api/responses`.\n\n" +
        "**Body.** JSON, and closed: an unknown field, a wrong type or malformed JSON is a `400`. `message` is what is said to the agent, `input` its parameters: the two are judged apart. Send no body when the agent needs no message and the whole input comes from stored values.\n\n" +
        "**Files.** A file field (`format: uri` + `contentMediaType` in the agent's input schema) takes:\n" +
        "- an `upload://upl_xxx` reference from `createUpload` (PUT the bytes to its signed URL first);\n" +
        "- an `appfile://file_xxx` reference to an existing file;\n" +
        "- a data URI `data:<mime>;name=<filename>;base64,<payload>` of at most 4 MiB decoded (`name` is optional), the single-call way for JSON-only clients such as MCP.\n\n" +
        "Inline bytes become a file in the run workspace; the stored input keeps only a `data:<mime>;name=<doc>;base64,` marker. A declared binary MIME type is checked against the bytes.\n\n" +
        "**Replay or continue.** `rerun_from` replays a previous run, under its recorded message and input unless they are sent. `previous_response_id`, beside `message` and `input`, continues a finished run of this agent: the new run is the next turn of its conversation, or the answer to the question that run ended on.\n\n" +
        "**Model.** The first that is set wins: `modelId` of the request, the agent's model setting, the organization default, the system default. It is resolved when the run is created, so a new organization default applies to the next run.\n\n" +
        "**Bad artifacts refuse the launch.** The bundle is assembled from stored artifacts first, and no run is created on `422 dependency_unresolved` (a pin with no published version), `422 bundle_invalid`, `422 bundle_signature_invalid` or `500 bundle_integrity_mismatch`.",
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
            "Which definition of the agent to run. The run's `version_ref` says which one ran.\n\n" +
            "- Omitted, or `published`: the latest published version. `404 no_published_version` when there is none.\n" +
            "- `draft`: the author's working copy, reserved to callers who may write the agent in its home space (`403 draft_not_writable` otherwise).\n" +
            "- Any other value: an exact version, a dist-tag or a semver range.\n\n" +
            "A system agent has a single definition: every value but `draft` runs it.",
        },
      ],
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                message: launchMessage,
                input: {
                  type: "object",
                  description:
                    "Run input values, validated against the agent's input schema. A file field takes one of:\n\n" +
                    "- `upload://upl_xxx`: a file uploaded with `createUpload`.\n" +
                    "- `appfile://file_xxx`: a file the platform already holds and the caller may read.\n" +
                    "- `data:<mime>;name=<filename>;base64,<payload>`: the content itself, up to 4 MiB decoded.\n\n" +
                    `${REQUIRED_FILE}\n\n` +
                    FILE_BY_ID_READ,
                },
                rerun_from: {
                  type: "string",
                  description:
                    "Id of a run to replay, under its recorded message and `input`. A `message` sent beside it takes the place of the message alone, its files included, an `input` that of the whole input alone. A blank `message` is none, so the one of that run is sent again: to launch without one, leave `rerun_from` out. The history an application reported with that run (`reported_history`) comes again with either message. The input is resolved again: a field locked since takes its locked value. Cannot be sent with `previous_response_id` (`400`).\n\n" +
                    "`404` when the caller may not replay that run in this space: they replay their own runs with a right to read runs, any other with `runs:read-all` and `agents:read`; an end-user replays its own only. `409 rerun_agent_mismatch` when it is a run of another agent.\n\n" +
                    "Staged `upload://` inputs were stored as `appfile://` references on the original run, so a replay reuses the same files whatever the upload retention.\n\n" +
                    "Inline `data:` inputs cannot be replayed: only a marker was stored (`409 rerun_inline_input_unavailable`). Use `createUpload` for an input you will replay.\n\n" +
                    "A run an application launched with its own tools, or with its results of their calls, cannot be replayed: only that application can send them again (`409 run_has_client_tools`). The answer to a question is no such result.\n\n" +
                    "Replaying a run that continued another continues that same run, under the refusals of `previous_response_id`. If it answered a question, the same answer is given again; a `message` or an `input` is then refused (`409 run_already_answered`), since it would be another answer.",
                },
                previous_response_id: {
                  type: "string",
                  minLength: 1,
                  description:
                    "Id of a finished run of this agent to continue, whatever its status: the new run joins its exchange (`exchange_id`). Cannot be sent with `rerun_from` (`400`). A run may be continued more than once, each continuation being its own branch; one that ended on a question, once.\n\n" +
                    continuedByAnswer(
                      "`message` (a reply on its card is `answerRun`): without one, `400 answer_required`",
                    ) +
                    "Refused in this order, before a run is created or a file consumed:\n" +
                    "- `404`: the caller may not continue this run here (same rule as `rerun_from`);\n" +
                    ASKING_REFUSALS +
                    "- `409 previous_run_agent_mismatch`: a run of another agent;\n" +
                    "- `409 previous_run_not_finished`;\n" +
                    "- `409 previous_run_version_mismatch`: this launch resolves to another version than the run's `version_ref`; the message says how to ask for it;\n" +
                    "- `409 previous_run_context_unavailable`: that run, or one it continues, was deleted, has no stored transcript, ran outside the platform or is one the caller may not continue.\n\n" +
                    "The files of earlier turns are given back to the run when the caller may read them. One that cannot be is left out and does not fail the launch.",
                },
                agent_conversation_id: {
                  type: "string",
                  pattern: SESSION_ID_PATTERN.source,
                  description:
                    "This run is a message of that agent conversation, in the caller's chat. The run it goes after is the one of `previous_response_id`, or of `rerun_from`; a first message goes after none.\n" +
                    "- No conversation has the id, which the caller mints: it is opened on this run, or `404` with `rerun_from`.\n" +
                    "- A conversation of the caller with an agent, in this space, that ends on the run it goes after: it moves to this run.\n" +
                    "- Any other of theirs in this space: `409 chat_head_moved`.\n" +
                    "- Any other conversation: `404`.\n\n" +
                    "Nothing is launched on a refusal, so the same request sent twice launches one run. Without the field no conversation is opened: one of the caller's that ends on the run continued or replayed moves to the new run, only when the agent still takes a message.\n\n" +
                    "Takes the dashboard's own session (`403 dashboard_session_required`), with `chat:write`, `chat:read` and `mcp:read` in the space, as any message of the chat, and `runs:read`.\n\n" +
                    "`400 agent_takes_no_message` when the agent declares no message at the version launched; an agent that is not ready to run is refused for that first, and the request is judged after. `400 invalid_request` for a personal assistant, whose conversations are the chat's own, and when the run of `previous_response_id` takes no messages from the caller: a run that is not their own, an inline, remote or child run, one the chat or an application with its own tools launched, or a run of a personal assistant.",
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
                connection_overrides: runConnectionOverrides,
                dependency_overrides: {
                  type: "object",
                  description:
                    'Dependency versions for this run only: `{ "@scope/dependency": "draft" | "<semver or dist-tag>" }`. By default every skill resolves to a published version matching the manifest\'s pin.\n\n- `draft` uses the dependency\'s working copy, to edit and test without publishing. It needs write rights on that dependency (else `403 draft_not_writable`).\n- Any other value replaces the pin for this run.\n\nThe overrides are recorded on the run, not in the manifest. A pin nothing satisfies, a never-published dependency included, is `422 dependency_unresolved`. A key naming no declared skill or integration is `400 validation_failed` (`undeclared_dependency_override` on `dependency_overrides.<id>`), checked before rights.',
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
              message: { text: "Summarize my latest emails" },
              input: { folder: "inbox" },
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
                message: { text: "Summarize my latest emails", files: [] },
                message_withheld: false,
                reported_history: null,
                context_files: null,
                input: { folder: "inbox" },
                client_tools: null,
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
                origin_run_id: null,
                origin_chat_session_id: null,
                origin_tool_call_id: null,
                root_run_id: null,
                previous_response_id: null,
                exchange_id: null,
                message_session_id: null,
                of_assistant: false,
                tool_call_count: 0,
                user_name: null,
                end_user_name: null,
                api_key_name: null,
                schedule_name: null,
                model_connection_label: null,
                run_size: null,
                sandbox_egress: null,
                connections_used: null,
                integrations_unbound: null,
                package_ephemeral: false,
                file_counts: { input: 0, output: 0 },
                origin_run: null,
                previous_run: null,
                answered: false,
                answered_by_run_id: null,
                sub_runs: null,
                warnings: [],
              },
            },
          },
        },
        "400": {
          description:
            "The launch is refused as written:\n" +
            "- `validation_failed`: an unknown or mistyped body field, an entry of `message.files` that is neither an `upload://` nor an `appfile://` address, an input that does not match the schema, a dependency override that is neither `draft` nor a version spec, or an override naming an integration or dependency the agent does not declare;\n" +
            "- `invalid_request`: `rerun_from` sent with `previous_response_id`, any other malformed file reference (`param` names its place), or an `agent_conversation_id` where the run continued takes no message from the caller;\n" +
            MESSAGE_REFUSALS +
            "- `agent_requires_parameters`: a message for an agent that also requires a parameter this space locks with no value; without a message, that parameter is a `validation_failed`;\n" +
            "- `locked_input_field`: the input sets a locked field;\n" +
            "- `empty_prompt`, `missing_skill`: the agent is not ready to run;\n" +
            "- `model_not_configured`, `model_credential_missing`;\n" +
            "- `temperature_unsupported`, `reasoning_unsupported`, `reasoning_level_unsupported`, `temperature_with_reasoning_unsupported`: the model refuses a `generation` setting;\n" +
            "- `invalid_idempotency_key`.",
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
            "Insufficient permissions — including `draft_not_writable` when `version=draft`, or a `dependency_overrides` entry spelled `draft`, names a package the caller cannot WRITE (the message names it), and `dashboard_session_required` for an `agent_conversation_id` sent by any other credential.",
        },
        "404": {
          description:
            "`agent_not_found`: the agent is not available in this space. `agent_not_active_in_space`: it is, but switched off; switch it on with `POST /api/spaces/{id}/packages`, or launch it in one of the problem's `active_in_spaces` (reads of the agent still answer `200`, with `active: false`).\n\nAlso answered when nothing is published (`no_published_version`), when `version` matches none, and when `modelId`, a referenced file, or the run named by `rerun_from` or `previous_response_id`, or the conversation of `agent_conversation_id`, is not found.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: agentNotActiveContent,
        },
        "409": {
          description:
            "The launch conflicts with the current state:\n" +
            "- `idempotency_in_progress`: the same `Idempotency-Key` is still being processed;\n" +
            "- `org_deleting`: the organization is being deleted, so no new work is admitted;\n" +
            "- `assistant_not_launchable_here`, `assistant_has_no_version`: a personal assistant is launched by its owner, never by a run or a conversation, and has no version to name;\n" +
            "- `rerun_agent_mismatch`, `rerun_inline_input_unavailable`, `run_has_client_tools`: see `rerun_from`;\n" +
            "- `previous_run_agent_mismatch`, `previous_run_not_finished`, `previous_run_version_mismatch`, `previous_run_context_unavailable`, `run_already_answered`: see `previous_response_id`;\n" +
            "- `chat_head_moved`: see `agent_conversation_id`;\n" +
            "- `missing_integration_connection`: a declared integration blocks the launch, one `errors[]` item each; a `must_choose_connection` item carries `candidate_connections`. What does not block is a `warnings[]` item of the `201`;\n" +
            "- `model_credential_required`: no connection of the model's configuration serves the caller;\n" +
            "- `sandbox_backend_missing`: the run would carry an integration that runs locally (`@appstrate/sandbox` among them) and this instance has no sandbox backend. A non-required integration the run starts without needs none.",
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
            "(4 MiB decoded), or the run's input files together, those of its message included, " +
            "exceed `WORKSPACE_MAX_FILES_BYTES`. Or `file_count_exceeded` — the run would carry " +
            "more than `RUN_MAX_FILES` of them (uploads + inline + `appfile://` refs). " +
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
        "429": {
          $ref: "#/components/responses/RateLimited",
          description:
            "`rate_limited`: more than 20 launches a minute. `org_run_rate_limited` or `org_run_concurrency_exceeded`: an organization limit on launches per minute or on runs at once.",
        },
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
        "The runs of one agent in the selected space that the caller may see, newest first. Filter with `status`, `q` (text or run number), `previous_response_id`, `exchange_id` or `awaiting_answer`; add the messages of your own chat conversations with `include_messages`; page with `startingAfter` (20 per page by default). Any other query parameter is a `400`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        continuedRunFilterParameter,
        includeMessagesParameter,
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
        "Delete every run of an agent in the selected space, and their files (a file another run still uses is kept). Refused while one of them is `pending` or `running`.\n\n" +
        "Requires both `runs:delete` and `runs:read-all`, because it removes the runs of every member and end-user. The messages of chat conversations are kept: they are deleted with their conversation. Answers `{ deleted_count, messages_kept }`.",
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
                required: ["deleted_count", "messages_kept"],
                properties: {
                  deleted_count: {
                    type: "integer",
                    description: "Number of runs deleted",
                  },
                  messages_kept: {
                    type: "integer",
                    description:
                      "Number of messages of chat conversations this agent answered in the space, all kept",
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
          description: "`run_in_progress`: a run of this agent is still `pending` or `running`.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Conflict",
                status: 409,
                detail: "1 run(s) still running",
                code: "run_in_progress",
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
        "Run an agent defined entirely in the request body. The platform creates a temporary (ephemeral) package, launches it like any agent, and returns `201` with the run (same shape as `GET /api/runs/{id}`; `packageId` is the temporary package). Follow it with `GET /api/realtime/runs/{id}`.\n\n`previous_response_id` continues a finished inline run: the new run is the next turn of its conversation, and does what its own `prompt` says.\n\nAn unknown body field is a `400`; `dependency_overrides` is not accepted here." +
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
                  allOf: [{ $ref: "#/components/schemas/InlineAgentManifest" }],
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
                message: launchMessage,
                input: {
                  type: "object",
                  description:
                    "Run input validated against manifest.input.schema (AJV). File fields take " +
                    "`upload://upl_xxx` references (from `createUpload`), `appfile://file_xxx` " +
                    "references, or inline `data:<mime>;name=<filename>;base64,<payload>` URIs " +
                    "(≤4 MiB decoded) — same contract as `POST /agents/{scope}/{name}/run`. " +
                    REQUIRED_FILE,
                },
                context_files: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "`appfile://file_xxx` URIs to mount read-only into the run's `files/` " +
                    "directory, without a file field in the manifest. They are read under the same " +
                    "rights as the files of `message` and `input`, count with them towards the " +
                    "limits on the number and size of a run's files, and are announced to the agent " +
                    "in its prompt. A file named twice is given once. The run records them in its " +
                    "own `context_files`.",
                },
                connection_overrides: runConnectionOverrides,
                modelId: { type: ["string", "null"] },
                generation: {
                  $ref: "#/components/schemas/ModelGenerationSettings",
                  description:
                    "Per-run temperature/reasoning override, same contract as " +
                    "`POST /api/agents/{scope}/{name}/run`. Omitted properties inherit the " +
                    "manifest's model settings.",
                },
                previous_response_id: {
                  type: "string",
                  minLength: 1,
                  description:
                    "Id of a finished inline run to continue, whatever its status: the new run joins its exchange (`exchange_id`). `manifest` and `prompt` are still required, and may differ from that run's. A run may be continued more than once, each continuation being its own branch; one that ended on a question, once.\n\n" +
                    continuedByAnswer("`prompt`, or by `message` when the manifest declares one") +
                    "Refused in this order, before a run is created or a file consumed:\n" +
                    "- `404`: the caller may not continue this run here (same rule as on `runAgent`);\n" +
                    ASKING_REFUSALS +
                    "- `409 previous_run_agent_mismatch`: a run of a saved agent;\n" +
                    "- `409 previous_run_not_finished`;\n" +
                    "- `409 previous_run_context_unavailable`: that run, or one it continues, was deleted, has no stored transcript (an inline run's is kept for `INLINE_RUN_LIMITS.retention_days`), ran outside the platform or is one the caller may not continue.\n\n" +
                    "The files of earlier turns are given back to the run as on `runAgent`.",
                },
              },
              additionalProperties: false,
            },
            // `input` is caller-defined JSON — nothing parses it: keep it clear
            // of the platform's id vocabulary.
            //
            // Editing this example obliges you to run `bun run openapi:baseline`
            // AND `bun run generate:api`: `detect:breaking` fails while the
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
                _meta: { "dev.appstrate/interaction": { message: { attachments: true } } },
              },
              prompt: "Summarize the attached file in three bullet points.",
              message: { text: "Keep the dates.", files: ["upload://upl_3f9c2a7b5d14"] },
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
                message: {
                  text: "Keep the dates.",
                  files: [
                    {
                      uri: "appfile://file_8b1e6d4c2f70",
                      name: "roadmap.pdf",
                      mime_type: "application/pdf",
                      size: 48213,
                    },
                  ],
                },
                message_withheld: false,
                reported_history: null,
                context_files: null,
                input: { audience: "engineering" },
                client_tools: null,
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
                origin_run_id: null,
                origin_chat_session_id: null,
                origin_tool_call_id: null,
                root_run_id: null,
                previous_response_id: null,
                exchange_id: null,
                message_session_id: null,
                of_assistant: false,
                tool_call_count: 0,
                user_name: null,
                end_user_name: null,
                api_key_name: null,
                schedule_name: null,
                model_connection_label: null,
                run_size: null,
                sandbox_egress: null,
                connections_used: null,
                integrations_unbound: null,
                package_ephemeral: true,
                file_counts: { input: 1, output: 0 },
                origin_run: null,
                previous_run: null,
                answered: false,
                answered_by_run_id: null,
                sub_runs: null,
                inline_manifest: {
                  $schema: "https://schemas.afps.dev/v0/agent.schema.json",
                  name: "@inline/summarize-attached-file",
                  display_name: "Summarize attached file",
                  version: "0.0.0",
                  type: "agent",
                  schema_version: "0.3",
                  dependencies: {},
                  _meta: { "dev.appstrate/interaction": { message: { attachments: true } } },
                },
                inline_prompt: "Summarize the attached file in three bullet points.",
                warnings: [],
              },
            },
          },
        },
        "400": {
          description:
            "`invalid_inline_manifest` (the manifest or `prompt` is malformed, too large or declares too many skills); `validation_failed` (an unknown body field, `rerun_from` or `dependency_overrides` included, an entry of `message.files` that is neither an `upload://` nor an `appfile://` address, an input that does not match `manifest.input.schema`, a tool or scope the integration does not offer); `invalid_request` (any other malformed file reference, `param` naming its place: `message.files`, `input.<field>` or `context_files`); or the message, readiness and model refusals of `POST /api/agents/{scope}/{name}/run`.",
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
          description: inlineRunForbidden(
            "`run_tree_integration_not_held`, `run_tree_tool_not_held`, `run_tree_api_access_not_held`, `run_tree_connection_not_held`: asked by a run or a conversation's message, the inline run would hold an integration, a tool, an `api_call` limit or a connection that its launcher does not.",
          ),
          headers: REQUEST_ID_ONLY_HEADERS,
          content: inlineRunForbiddenContent,
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": { $ref: "#/components/responses/RunAdmissionConflict" },
        "410": {
          description: "`upload_expired`: a referenced upload has expired; stage a new one.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "413": {
          description:
            "`payload_too_large` — an inline `data:` input file exceeds the per-file inline cap " +
            "(4 MiB decoded), or the run's input files together, those of its message included, " +
            "exceed `WORKSPACE_MAX_FILES_BYTES`. Or `file_count_exceeded` — the run would carry " +
            "more than `RUN_MAX_FILES` of them (uploads + inline + `appfile://` refs). " +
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
            "Same Idempotency-Key used with a different method, URL or body (`idempotency_conflict`), or a dependency's bundle cannot be assembled from stored artifacts: a pin resolves to no published version (`dependency_unresolved`), a published archive is missing or corrupt (`version_artifact_unavailable`) or too large once expanded (`package_archive_unreadable`), the archive or manifest is malformed (`bundle_invalid`), or the bundle fails the signature policy (`bundle_signature_invalid`)",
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
        "Runs the checks of `POST /api/runs/inline` (manifest, input against its schema, message, integration readiness, the run to continue) without creating a package or a run, and without consuming credits. Asked by a run or a conversation's message, the manifest is completed with its launcher's tools, `api_call` limits and connections, and an integration the launcher does not have is refused; the launch alone judges the rest of what the manifest asks for against its launcher.\n\nReturns `200 { valid: true, warnings }`, where `warnings` lists the integrations the run would start without, or `400` with the collected validation errors.\n\n**Rate limit:** the same per-identity cap as `POST /api/runs/inline` (`INLINE_RUN_LIMITS.rate_per_min`), counted in a bucket of its own: validation calls do not consume the run quota, but tight loops can trigger `429`." +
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
                  allOf: [{ $ref: "#/components/schemas/InlineAgentManifest" }],
                  description:
                    "Full AFPS manifest, with the same task-specific `display_name` and " +
                    "descriptive `@inline/<kebab-case-slug>` naming guidance as " +
                    "`POST /api/runs/inline`.",
                },
                prompt: { type: "string" },
                message: {
                  ...launchMessage,
                  description:
                    "Same field as `POST /api/runs/inline`, judged as the launch judges it. Its files are not read.",
                },
                input: { type: "object" },
                context_files: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Same field as `POST /api/runs/inline`. Only the form of its addresses is judged: " +
                    "the files are not read.",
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
                generation: {
                  $ref: "#/components/schemas/ModelGenerationSettings",
                  description:
                    "Same field as `POST /api/runs/inline` — validated for shape, never applied; " +
                    "no run is created.",
                },
                previous_response_id: {
                  type: "string",
                  minLength: 1,
                  description: "Same field as `POST /api/runs/inline`, under the same refusals.",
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
          description:
            "`validation_failed`, whose `errors[]` lists together what a launch would refuse, each under its code there: the manifest, `prompt`, the input, the message, `connection_overrides`, missing skills, and connections (a `409` of the launch). A body with an unknown or mistyped field is refused first, for that alone. Once all of it passes, `invalid_request` for an entry of `context_files` that is not an `appfile://` address.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description: inlineRunForbidden(
            "`run_tree_integration_not_held`: asked by a run or a conversation's message, the manifest names an integration that its launcher does not have.",
          ),
          headers: REQUEST_ID_ONLY_HEADERS,
          content: inlineRunForbiddenContent,
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "As `POST /api/runs/inline` would answer: the run to continue cannot be (`previous_run_agent_mismatch`, `previous_run_not_finished`, `previous_run_context_unavailable`, `run_already_answered`), or the run or message asking is not one this platform executes at that moment (`run_tree_parent_not_hosted`).",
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
  "/api/runs": {
    get: {
      operationId: "listRuns",
      tags: ["Runs"],
      summary: "List runs across the space (global view)",
      description:
        "The runs of the selected space that the caller may see, newest first, one page at a time: their own with `runs:read`, everyone's with `runs:read-all` (an end-user sees only its own). Filters compose. Inline runs carry `package_ephemeral: true`.",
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
        "Read-only list of the runs of every space of the organization where the caller reads runs, in one page ordered by start time. Each space contributes what its own role grants there: every run where the caller holds `runs:read-all`, the caller's own runs where they hold `runs:read` only, nothing elsewhere.\n\nEach row carries its `spaceId`; map it to a name with `GET /api/spaces`. `input` follows the row's space: on a registered agent's run, a caller who lacks `agents:read` there receives at most the fields they gave themselves. Takes the filters of `GET /api/runs`; any other query parameter is rejected with `400`. A caller who reads runs in no space gets an empty page.\n\n" +
        ORG_READ_REACH,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, ...runListQueryParameters],
      responses: {
        ...runListPageResponses,
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
  "/api/orgs/{orgId}/runs/summary": {
    get: {
      operationId: "getOrgRunsSummary",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Runs"],
      summary: "Add up the runs of a filter across the organization's spaces",
      description:
        "What the runs `GET /api/orgs/{orgId}/runs` lists for the same caller and the same filters add up to, whatever their number: how many, how many still go or failed, their cost and their tool calls. Takes that list's filters; `limit`, `startingAfter` and `fields` are rejected with `400`, as is any other query parameter. A sub-run that matches counts as a run of its own. When no run matches, `total`, `active`, `failed` and `tool_call_count` are 0, `cost` and `cost_pricing_status` are null.\n\n" +
        ORG_READ_REACH,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, ...runFilterQueryParameters],
      responses: {
        "200": {
          description: "What the matching runs add up to.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", ...RUN_SUMS_REQUIRED],
                properties: {
                  object: { type: "string", enum: ["runs_summary"] },
                  ...RUN_SUMS_PROPERTIES,
                },
              },
              example: {
                object: "runs_summary",
                total: 214,
                active: 5,
                failed: 3,
                cost: 4.27,
                cost_pricing_status: "priced",
                tool_call_count: 1890,
              },
            },
          },
        },
        "400": runQueryRefused,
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
        "Marks every unread run of the space read for the caller (read state is per recipient), and the failure notices (`run_failed`) the bell held for them; the messages agents sent stay unread, as do the questions of runs that wait (`run_input_required`). Bulk mutation — returns a documented operation result ({ updated_count }), not a resource.",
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
        "Marks one run read for the caller (read state is per recipient; the dashboard calls it when a finished run is opened), the runs it follows (its `previous_response_id`, then that run's, and so on), and the failure notice (`run_failed`) it is the latest run of. The notice of a run it follows stays unread, as do its question while it waits (`run_input_required`), a notice that counts a later failure and a message its agent sent (`agent_message`), read with `PUT /api/notifications/{id}/read`. Idempotent: a missing run or one the caller holds no read state for is a no-op, always 204.",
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
      description: `One run: status, result, input, duration, cost and the rest of the run object.\n\n**Waiting for the end.** \`?wait=<seconds>\` (or \`?wait=true\` for the maximum) holds the request until the run ends (\`success\`, \`input_required\`, \`failed\`, \`timeout\`, \`cancelled\`) or the wait elapses, then answers the run as it stands. A non-terminal \`status\` means the wait timed out: call again.\n\n**Limits.** The wait is capped at **${MAX_WAIT_SECONDS} seconds**, below the usual 60 s idle timeout of reverse proxies. Each user or API key may hold 10 waits at once; beyond that the request answers at once, as without \`wait\`.`,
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
        "One run, in whichever space of the organization holds it — `GET /api/runs/{id}` without naming the space, with the same body, the same `?wait` long-poll and the same rule, judged in the run's own space: any run with `runs:read-all` there, the caller's own with `runs:read` only. On a registered agent's run where they lack `agents:read`, `input` holds at most the fields they gave themselves.\n\nThe run carries its `spaceId`; every act on it (cancel, transcript, read state) goes to its single-space route in that space. 404, the same as for an unknown id, for a run in a space the caller does not reach or may not read there.\n\n" +
        ORG_READ_REACH,
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        runWaitParameter,
      ],
      responses: runReadResponses,
    },
  },
  "/api/runs/{id}/transcript": {
    get: {
      operationId: "getRunTranscript",
      tags: ["Runs"],
      summary: "Get a run's transcript",
      description:
        "One page of the run's transcript, in order, in the list envelope `{ object: \"list\", data, hasMore }`: the system instructions its model was given (one `system` message, first), the task that launched it (a `user` message), the assistant and tool messages, and the steps the platform recorded. No part carries its provider's signature.\n\n" +
        '**Paging.** Pass `after=<id>` (the last entry id you hold) to read what follows. When more follows, `hasMore` is `true` and a `Link: rel="next"` header points at the next page. Ids increase along a transcript but are not consecutive. The same entries stream live on `GET /api/realtime/transcript?runId=`.\n\n' +
        '**Cuts.** What the assistant wrote is served whole. A tool call\'s `arguments` and `response` are cut at 2 KiB: a longer string, and the longest texts of a longer response, end in `…(truncated, N bytes)`; any other value becomes `{ __truncated: true, reason: "size", bytes, limit, preview }`. Other texts are cut at 64 KiB. A caller given the `system` and `user` messages reads one call whole with `tool_call_id`.\n\n' +
        "**Withheld messages.** The `system` and `user` messages hold the agent's prompt, the task and its input.\n" +
        "- Without `agents:read` in the run's space they are not served for a registered agent's run, not even the fields of `input` the caller gave. An inline run keeps them.\n" +
        "- On a system agent's run nobody is served them, although `input` still is to a reader of agent content.\n" +
        "- A caller not served the `user` message gets no `compaction` steps either, since their summary restates the task.\n\n" +
        "Rate limit: 120 per minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
        {
          name: "after",
          in: "query",
          required: false,
          schema: { type: "string", pattern: "^(0|[1-9][0-9]{0,15})$" },
          description:
            "Return only the entries after this entry id. Anything but a non-negative integer is a 400.",
        },
        {
          name: "tool_call_id",
          in: "query",
          required: false,
          schema: { type: "string" },
          description:
            "Return only the entries holding this tool call: the assistant message with its `tool_call` part and the tool message with its `tool_call_response`. They are served whole, as the run recorded them (at most 512 KiB), to a caller given the run's `system` and `user` messages; to another, cut at 2 KiB as without this parameter. An id the run does not hold gives an empty list.",
        },
        {
          name: "limit",
          in: "query",
          required: false,
          schema: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
          description: "Maximum number of entries to return. Defaults to 200.",
        },
      ],
      responses: {
        "200": {
          description: "Transcript entries (list envelope)",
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
                    items: { $ref: "#/components/schemas/TranscriptEntry" },
                  },
                  hasMore: {
                    type: "boolean",
                    description:
                      'True when more entries follow this page — the `Link; rel="next"` header carries the next page\'s URL.',
                  },
                },
              },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "`after` or `limit` malformed or out of range, or an unknown parameter (`param` names it).",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/progress": {
    get: {
      operationId: "getRunProgress",
      tags: ["Runs"],
      summary: "Get where a run and the runs it launched stand",
      description:
        "Where a run stands now, and every run launched below it (its child runs, and theirs): status, elapsed time, the last lines each logged, when its transcript last grew, and the tool it is calling. Only runs the caller may read are listed.\n\n" +
        "Use it to say what a run is doing, or which child is late or silent. It returns at once and is not a way to wait: to wait, use `GET /api/runs/{id}?wait`. The result is on `GET /api/runs/{id}`, the full record on `GET /api/runs/{id}/transcript`.\n\n" +
        "Rate limit: 120 per minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      responses: {
        "200": {
          description: "Where the run and the runs launched below it stand",
          headers: {
            ...STD_RESPONSE_HEADERS,
            RateLimit: { $ref: "#/components/headers/RateLimit" },
            "RateLimit-Policy": { $ref: "#/components/headers/RateLimitPolicy" },
          },
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "runs", "omitted_runs"],
                properties: {
                  id: { type: "string", description: "The run asked for" },
                  runs: {
                    type: "array",
                    description: `The run asked for, then the runs launched below it, in launch order. Up to ${RUN_PROGRESS_MAX_RUNS} in all: every living one, then the last to have ended.`,
                    items: {
                      type: "object",
                      required: [
                        "id",
                        "origin_run_id",
                        "packageId",
                        "agent_name",
                        "status",
                        "started_at",
                        "completed_at",
                        "elapsed_seconds",
                        "last_activity_at",
                        "calling_tool",
                        "log",
                      ],
                      properties: {
                        id: { type: "string" },
                        origin_run_id: {
                          type: ["string", "null"],
                          description: "The run that launched this one",
                        },
                        packageId: { type: ["string", "null"] },
                        agent_name: {
                          type: ["string", "null"],
                          description: "The agent's display name when the run was launched",
                        },
                        status: {
                          type: "string",
                          enum: [...runStatusValues],
                        },
                        started_at: {
                          type: "string",
                          format: "date-time",
                          description: "When the run was launched, before any wait in the queue",
                        },
                        completed_at: { type: ["string", "null"], format: "date-time" },
                        elapsed_seconds: {
                          type: "integer",
                          description: "From `started_at` to its end, or to now while it lives",
                        },
                        last_activity_at: {
                          type: ["string", "null"],
                          format: "date-time",
                          description:
                            "When the run's transcript last grew; null before its first entry. A run inside a long tool call or a long answer records nothing meanwhile.",
                        },
                        calling_tool: {
                          type: ["string", "null"],
                          description:
                            "The tool a living run is calling, whose response has not come; null when it is calling none",
                        },
                        log: {
                          type: "array",
                          maxItems: RUN_PROGRESS_MAX_LINES,
                          description: `The last lines the agent wrote with its \`log\` tool, oldest first, each cut to ${RUN_PROGRESS_MAX_LINE_CHARS} characters`,
                          items: {
                            type: "object",
                            required: ["at", "level", "message"],
                            properties: {
                              at: { type: "string", format: "date-time" },
                              level: extensibleEnum(TRANSCRIPT_STEP_LEVELS),
                              message: { type: "string" },
                            },
                          },
                        },
                      },
                    },
                  },
                  omitted_runs: {
                    type: "integer",
                    description:
                      "How many runs launched below it are left out, those that ended first",
                  },
                },
              },
              example: {
                id: "run_cm1abc123def456",
                runs: [
                  {
                    id: "run_cm1abc123def456",
                    origin_run_id: null,
                    packageId: "@acme/audit-lead",
                    agent_name: "Audit lead",
                    status: "running",
                    started_at: "2026-12-22T19:00:00.000Z",
                    completed_at: null,
                    elapsed_seconds: 312,
                    last_activity_at: "2026-12-22T19:01:10.000Z",
                    calling_tool: null,
                    log: [
                      {
                        at: "2026-12-22T19:01:08.000Z",
                        level: "info",
                        message: "One child run launched per service.",
                      },
                    ],
                  },
                  {
                    id: "run_cm1def456abc789",
                    origin_run_id: "run_cm1abc123def456",
                    packageId: "@acme/audit-service",
                    agent_name: "Audit of the billing service",
                    status: "running",
                    started_at: "2026-12-22T19:01:00.000Z",
                    completed_at: null,
                    elapsed_seconds: 252,
                    last_activity_at: "2026-12-22T19:05:02.000Z",
                    calling_tool: "bash",
                    log: [],
                  },
                ],
                omitted_runs: 0,
              },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description: "An unknown query parameter (`param` names it).",
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/runs/{id}/answer": {
    post: {
      operationId: "answerRun",
      tags: ["Runs"],
      summary: "Answer the question a run ended on",
      description:
        "Launches the run that answers a run which ended `input_required`: the next turn of its conversation, told the answers, or that there is none (`skipped`). Answers `201` with the created run, plus the launch's `warnings`, as `POST /api/agents/{scope}/{name}/run` does. The run that asked keeps its status; its `answered_by_run_id` names this one.\n\n" +
        "**What runs.** What the run that asked ran, as it ran it: the same agent at the same version (or the same inline manifest and prompt), under its model, `generation`, dependency overrides and connections, picked or not. A model that is gone falls back as if it had not been chosen. A connection that is gone, or that an administrator no longer allows, is never replaced: the launch is refused (`override_connection_unavailable`, `override_outranked`) until `connection_overrides` names another. It goes on with the parameters of the request the question was asked in: none is taken here, and nothing that the agent requires of a new request is asked for.\n\n" +
        "**Who.** " +
        ANSWERERS +
        " The caller also needs what launching that agent asks: `agents:run`, and `agents:write` for an inline run or the draft of an agent.\n\n" +
        "**Once.** A run is answered by one run. A launch that is refused leaves the question open. To give the same answer again, replay the run that answered (`rerun_from`). To answer by a message alone, launch the agent with `previous_response_id`.\n\n" +
        "Counted in the launch rate limit of the agent, or of inline runs.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        { $ref: "#/components/parameters/AppstrateVersion" },
        { $ref: "#/components/parameters/IdempotencyKey" },
        { $ref: "#/components/parameters/ConnectOffers" },
        { name: "id", in: "path", required: true, schema: { type: "string" } },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              description: "Either `answers` or `skipped`, and what is said beside it.",
              properties: {
                answers: {
                  type: "array",
                  description:
                    "One item per question asked (`question.asked.questions` of the run), in their order. At least one says something: send `skipped` to answer none.",
                  items: { $ref: "#/components/schemas/QuestionAnswer" },
                },
                skipped: {
                  type: "boolean",
                  const: true,
                  description: "The run goes on without an answer.",
                },
                message: {
                  ...launchMessage,
                  description:
                    "What the person says beside the reply, never in its place: a text, files, or both, for an agent that declares a message. Same field and refusals as on `POST /api/agents/{scope}/{name}/run`. It is recorded on the run that answers, whose agent reads both.",
                },
                agent_conversation_id: {
                  type: "string",
                  pattern: SESSION_ID_PATTERN.source,
                  description:
                    "This run is a message of that agent conversation, under the rules and refusals of `agent_conversation_id` on `POST /api/agents/{scope}/{name}/run`: `400 agent_takes_no_message` when the agent declares no message, `400 invalid_request` when the run that asked takes none from the caller, an inline run among them.",
                },
                connection_overrides: {
                  ...runConnectionOverrides,
                  description:
                    "Connections to launch with, by integration, instead of those the run that asked was launched with: what a `missing_integration_connection` refusal asks to choose. An integration left out keeps its own.",
                },
              },
              additionalProperties: false,
            },
            example: {
              answers: [{ choices: ["Monthly"] }, { text: "Send it to finance too" }],
              message: { text: "Add last year's figures" },
            },
          },
        },
      },
      responses: {
        "201": {
          description: "The run that answers, created. Same body as a launch of the agent.",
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
            },
          },
        },
        "400": {
          description:
            "`validation_failed`: both `answers` and `skipped`, neither, a `message` alone included, or an unknown field, `input` included. `invalid_request` on `answer`: the answers do not fit the questions (their number, a choice that is not offered, several where one is taken). Otherwise a refusal of the launch, as `POST /api/agents/{scope}/{name}/run` answers it.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "402": {
          description:
            "Usage refused by a billing module, as on `POST /api/agents/{scope}/{name}/run`.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "`run_answer_not_yours`: the caller reads the run, and it waits for somebody else. Otherwise an insufficient permission: `draft_not_writable`, `inline_run_not_allowed_in_space`, `dashboard_session_required` for `agent_conversation_id` included.",
        },
        "404": {
          description:
            "The run does not exist here or is not one the caller may continue. Or its agent is gone from this space (`agent_not_found`), switched off (`agent_not_active_in_space`), or no longer has that version.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: agentNotActiveContent,
        },
        "409": {
          description:
            "- `run_not_awaiting_answer`: the run did not end on a question, or was abandoned;\n" +
            "- `run_already_answered`: `answered_by_run_id` names the run that answered, absent when it was answered in a chat;\n" +
            "- `previous_run_context_unavailable`: the transcript or the inline definition of the run was deleted (`INLINE_RUN_LIMITS.retention_days`): it can only be abandoned;\n" +
            "- `missing_integration_connection`: choose with `connection_overrides`;\n" +
            "- any other 409 of `POST /api/agents/{scope}/{name}/run`.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: connectionConflictContent,
        },
        "422": {
          description:
            "Same Idempotency-Key used with a different body (`idempotency_conflict`), or the agent cannot be assembled from stored artifacts, as on `POST /api/agents/{scope}/{name}/run`.",
          headers: REQUEST_ID_ONLY_HEADERS,
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "503": { $ref: "#/components/responses/RunLaunchUnavailable" },
      },
    },
  },
  "/api/runs/{id}/cancel": {
    post: {
      operationId: "cancelRun",
      tags: ["Runs"],
      summary: "Cancel a run",
      description:
        "Cancel a `pending` or `running` run. The runs it launched in its run tree that are still going are cancelled with it. Returns the run as it ended, in the shape of `GET /api/runs/{id}`: `status` is `cancelled`, with its final cost and duration.\n\n" +
        "**A run that asked a question.** Cancelling a run that ended `input_required` and still waits abandons its question: nobody can answer it any more. Its status becomes `cancelled`, its end, duration and cost stay what they were, and `run.cancelled` is sent. It works on a run whose transcript was deleted too.\n\n" +
        "Who may do so: " +
        ANSWERERS,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/AppstrateUser" },
        { $ref: "#/components/parameters/AppstrateVersion" },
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
                message: null,
                message_withheld: false,
                reported_history: null,
                context_files: null,
                input: { folder: "inbox", maxEmails: 50 },
                client_tools: null,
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
                origin_run_id: null,
                origin_chat_session_id: null,
                origin_tool_call_id: null,
                root_run_id: null,
                previous_response_id: null,
                exchange_id: null,
                message_session_id: null,
                of_assistant: false,
                tool_call_count: 12,
                user_name: "Pierre",
                end_user_name: null,
                api_key_name: null,
                schedule_name: null,
                model_connection_label: null,
                run_size: null,
                sandbox_egress: null,
                connections_used: null,
                integrations_unbound: null,
                package_ephemeral: false,
                file_counts: { input: 0, output: 0 },
                origin_run: null,
                previous_run: null,
                answered: false,
                answered_by_run_id: null,
                sub_runs: null,
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description:
            "`run_answer_not_yours`: the caller reads the run, whose question waits for somebody else. Otherwise an insufficient permission.",
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "- `not_cancellable`: the run has already ended, or ended by itself while being cancelled;\n" +
            "- `run_already_answered`: its question was answered. `answered_by_run_id` names the run that answered, absent when it was answered in a chat;\n" +
            "- `run_not_awaiting_answer`: its question was abandoned by another request at the same time.",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
              example: {
                type: "about:blank",
                title: "Conflict",
                status: 409,
                detail: "This run cannot be cancelled",
                code: "not_cancellable",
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
        "Create a run whose agent executes on the caller's host (CLI, GitHub Action, self-hosted runner) instead of on the platform. The response carries the URLs and the secret of the run's event sink. The host signs its events with that secret and sends them to `POST /api/runs/{id}/events`; they move the run from `pending` to `running`, then to its end. No other route returns the secret: only a retry with the same `Idempotency-Key` does. The organization's limits on launches per minute and on runs at once apply, as for any run.\n\nThe runner states the event protocol it speaks in `Appstrate-Runner-Protocol`, on this request and on every call to the run's sink (events, finalize, heartbeat, run MCP server); a missing or different version is refused with `400 runner_protocol_mismatch`, here before any run is created. The fix is `appstrate self-update`.\n\nA remote runner addresses one connection per integration (its `api_call` tool carries no connection argument), so a run whose connection cascade binds several connections to an integration is refused with `409 missing_integration_connection` carrying one `remote_binds_one_connection` item per such integration (`field: integrations.<id>`): name one in `connection_overrides` or pick one with a member pin (a set an admin pin or an enforced org default imposes is bound whole and no override or member pin narrows it: only an admin changes it), or run the agent on the platform.\n\n**Permission:** `agents:run`; an `inline` source (a manifest the body carries) also requires `agents:write`. A caller missing either half is refused an `inline` source with `403 inline_run_not_allowed_in_space` (carrying `active_in_spaces`), the same refusal as `POST /api/runs/inline`; a `registry` source asks `agents:run` alone and keeps the plain `403 forbidden`." +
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
                      // `modelId` is NOT accepted here (a remote run resolves
                      // no platform model); it remains valid on the classic
                      // agent-run endpoint only.
                      additionalProperties: false,
                      required: ["kind", "manifest", "prompt"],
                      properties: {
                        kind: { const: "inline" },
                        manifest: {
                          allOf: [{ $ref: "#/components/schemas/InlineAgentManifest" }],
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
                message: {
                  ...launchMessage,
                  description:
                    "What is said to the agent for this run, recorded with it: a text alone. `files` are refused (`400 validation_failed`), because the run executes on the caller's host, whose workspace the platform never provisions. Otherwise judged and refused as on `POST /api/agents/{scope}/{name}/run`: `agent_takes_no_message`, `message_required`, `message_too_large`, `agent_requires_parameters`.",
                  properties: { text: launchMessage.properties.text },
                },
                input: {
                  type: "object",
                  description:
                    "Run input, validated against the agent's input schema. File fields (`format: uri` + `contentMediaType`) accept ONLY inline `data:<mime>;name=<file>;base64,<payload>` URIs on remote runs — `upload://` and `appfile://` references are rejected (400), because the run executes on the caller's host, whose workspace the platform never provisions. A required one holds one file at least.",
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
            '`inline_run_not_allowed_in_space` when a `kind: "inline"` source is posted by a caller who cannot compose here (`agents:write` or `agents:run` missing; `active_in_spaces` names the spaces where they can). A plain `forbidden` when a run or a message of a conversation posts one: its inline runs are launched on the platform, with `POST /api/runs/inline`.\n\nOtherwise insufficient permissions — including `draft_not_writable` when `stage: "draft"`, or a `dependency_overrides` entry spelled `draft`, names a package the caller cannot WRITE. Resolution precedes the refusal, so a package id that does not exist, or one this space does not hold, answers 404 `package_not_found` whatever `stage` says — deliberately: 403-ing it would confirm the existence of a package the caller is not entitled to know about, and "not yours" and "not there" must read the same. The 403 therefore only concerns a package the caller can already reach.',
        },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`idempotency_in_progress`, `org_deleting` or `missing_integration_connection` as on the other launch routes (with `active_in_spaces` on an `integration_not_active` item) — a `must_choose_connection` item is cleared by naming one of its `candidate_connections` in `connection_overrides`; a `remote_binds_one_connection` item names an integration the cascade binds several connections to (see above). `sandbox_egress_unenforceable` when the agent declares an integration that runs in a sandbox (`@appstrate/sandbox` among them) and the instance closes the sandbox's network (`SANDBOX_EGRESS=closed`): a remote run executes on the caller's machine, whose network the platform cannot restrict, so it is refused before anything is created. `assistant_not_launchable_here`: a personal assistant runs on the platform alone.",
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
        'Receives a single AFPS `RunEvent` CloudEvent from the run\'s HttpSink. Authenticated via Standard Webhooks HMAC-SHA256 (`webhook-id`, `webhook-timestamp`, `webhook-signature` headers). Idempotent: duplicate `webhook-id` values inside the replay window return `200 { outcome: "replay" }` without reprocessing. Events with non-contiguous sequence numbers are buffered, and drained in order when the missing one arrives, when an event emitted `REMOTE_RUN_BUFFER_FLUSH_MS` (65 s by default) after the first one held gives it up, or when the run ends.',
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
        'Closes the run. Flushes any buffered events (accepting sequence gaps — no more will arrive), sets terminal status/result/cost/duration on the `runs` row, broadcasts the `onRunStatusChange` module event. Idempotent: a replay racing the first returns `200 { ok: true }` without re-broadcasting, and a later one `410`.\n\nEvents the runner handed out and the platform never stored are told in the run\'s transcript, by a `warning` step whose `data` is `{ code: "events_lost", count }`: one where stored events surround the missing ones, and one at the end when `lastSequence` is past the last event stored. The status does not change.\n\nThe runner declares the outcome; the platform infers none of it. `status` is required, and `usage` is required when `status` is `success` — either missing is a 400. Two rules can still turn a reported `success` into `failed`: an output that violates the agent\'s declared output schema, and a `usage` with zero `input_tokens` and zero `output_tokens`, which means the LLM was never reached (the run is failed with a "could not reach the LLM API" error). On any other status, a missing `usage` keeps the last cumulative usage the run reported through `appstrate.metric` events.',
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
                "AFPS runtime `TerminalRunResult` — `output`, the required terminal `status`, optional `error`/`durationMs`/`lastSequence`, and authoritative `usage`/`cost`. Unknown top-level keys are ignored.",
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
                  enum: [...reportedRunStatusValues],
                  description:
                    "Terminal outcome as the runner saw it. `input_required` is not one it can report: a run ends on a question to the person only when the platform hosts it.",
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
                lastSequence: {
                  type: "integer",
                  minimum: 0,
                  description:
                    "The `sequence` of the last event the runner handed out, delivered or not. Without it, events lost at the end of the run go unnoticed. A malformed value is ignored.",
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
        "Proof-of-life beacon posted by a remote runner (CLI, GitHub Action, self-hosted runner). Bumps `runs.last_heartbeat_at = now()` on an open-sink row — no sequence advance, no log row, no payload. The server's stall watchdog reads `last_heartbeat_at` and finalises runs whose heartbeat has slipped past the threshold, the same way for a run the platform hosts. Any authenticated event POST is an implicit heartbeat; this endpoint exists for idle periods (agent waiting on an LLM or tool for longer than the heartbeat interval).",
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
  "/api/runs/{id}/sink/extend": {
    patch: {
      operationId: "extendRunSink",
      tags: ["Runs"],
      summary: "Extend the sink expiry for a long-running remote run",
      description:
        "Set the expiry of a remote run's event sink to `ttl_seconds` from now (at most `REMOTE_RUN_SINK_MAX_TTL_SECONDS`), and count as a heartbeat, so the run is not failed as stalled.\n\n" +
        "Requires `agents:run`, on a run of this space that the caller may read (their own with `runs:read`, any with `runs:read-all`) and whose sink is still open. Anything else is a `404`. Rate limit: 30 per minute.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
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
        "\n\nMounted here for the host executing a remote run. Same Standard Webhooks HMAC auth as the event routes, keyed on the run's sink secret: the signature covers the exact request body bytes, and each `webhook-id` is single-use (a replay answers 409 `message_replayed`). It holds as long as the sink is open, whatever the caller's session. A platform-origin run answers 404 (the platform's own run loop calls these tools in-process).",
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
