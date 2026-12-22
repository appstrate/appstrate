// SPDX-License-Identifier: Apache-2.0

import { CALL_ORIGINS } from "../../lib/call-origin.ts";
import { extensibleEnum } from "../extensible-enum.ts";
import { STD_RESPONSE_HEADERS } from "../headers.ts";
import { ORG_READ_REACH, packageIdQueryParameter, spaceIdFilterParameter } from "../parameters.ts";
import { packageIdParam, toolNameJsonSchema } from "./integrations.ts";

/**
 * OpenAPI paths for the credential proxy's call journal: its owner door
 * (`/api/me/connections/{connectionId}/calls`), its space door (`/api/integrations/calls`), what an
 * integration's calls add up to (`usage`, `unused-access`), and the organization twins of the
 * space reads.
 */

const connectionCallSchema = {
  type: "object",
  description:
    "One call or MCP operation dispatched to an integration (so it may have reached its upstream), " +
    "in a run or outside one, with or without a connection's credential. The journal outlives what it describes: every id is a plain value " +
    "and may name a connection, space, run, key or principal that no longer exists.",
  required: [
    "id",
    "createdAt",
    "spaceId",
    "connection_id",
    "integration_package_id",
    "owner_type",
    "owner_id",
    "actor_type",
    "actor_id",
    "apiKeyId",
    "auth_method",
    "runId",
    "chat_session_id",
    "method",
    "host",
    "outcome",
    "duration_ms",
    "mcp_method",
    "tool_name",
    "tool_error",
    "tool_call_id",
    "request_id",
    "called_at",
    "call_id",
  ],
  properties: {
    id: { type: "integer", description: "Monotonic row id; the pagination cursor." },
    createdAt: {
      type: "string",
      format: "date-time",
      description:
        "When the row was written. For a call a run's sidecar reported this is later than the call: read `called_at`.",
    },
    spaceId: { type: "string", description: "The space the call was made in." },
    connection_id: {
      type: ["string", "null"],
      format: "uuid",
      description:
        "The connection the call used; null when the integration binds none (unauthenticated, " +
        "AFPS §7.2), and then `owner_type` and `owner_id` are null too.",
    },
    integration_package_id: { type: "string", description: "The integration (`@scope/name`)." },
    owner_type: {
      type: ["string", "null"],
      enum: ["user", "end_user", null],
      description:
        "The connection's owner when the call was made; null when it was gone by then, or when " +
        "the call used no connection.",
    },
    owner_id: { type: ["string", "null"] },
    actor_type: {
      type: "string",
      enum: ["user", "end_user"],
      description: "Who acted. Under an API key, the principal acting through it.",
    },
    actor_id: { type: "string" },
    apiKeyId: {
      type: ["string", "null"],
      description: "The API key the actor acted through, if any.",
    },
    auth_method: {
      type: "string",
      description:
        "How the caller authenticated, as the platform's authentication strategies name it: `api_key`, " +
        "`session`, an OAuth token kind (`oauth2-instance`, `oauth2-dashboard`, `oauth2-end-user`), " +
        "`chat-loopback` for the chat's own calls; `run_token` for a call a platform run's sidecar made. " +
        "An open set: a module may add strategies, so a client treats an unknown value as opaque.",
    },
    runId: {
      type: ["string", "null"],
      description:
        "The run whose sidecar made the call, or the run the call declared (`X-Run-Id`), if any.",
    },
    chat_session_id: {
      type: ["string", "null"],
      description:
        "The chat conversation that issued the call, if any. Null when the call declared a run " +
        "(at most one of `runId` and `chat_session_id` is set).",
    },
    method: { type: "string", description: "The call's HTTP method." },
    host: {
      type: ["string", "null"],
      description:
        "The target's host as the caller wrote it, before substitution: a `{{field}}` placeholder " +
        "is kept as written, never its value. `<templated>` or `<unparseable>` when the target " +
        "names no readable host. Null for a `tools/call` of a local MCP server a run's sidecar " +
        "answered without seeing its upstream requests (an env- or files-delivery integration, " +
        "or one with no credential).",
    },
    outcome: {
      type: "string",
      description:
        "The upstream's HTTP status (`200`, `404`, …), or the proxy's own problem code when the " +
        "proxy answered itself (`unauthorized_target`, `upstream_timeout`, …). `cancelled`: the " +
        "caller stopped the call. For a `tools/call` it " +
        "is the outcome its caller got: a tool that failed answers `200` and `tool_error` says so, " +
        "and a `200` whose answer never came is the code of what stopped it (`upstream_timeout`, " +
        "`upstream_unreachable`, `upstream_response_too_large`, `bad_gateway`).",
    },
    duration_ms: {
      type: "integer",
      minimum: 0,
      description:
        "How long the call took. For a `tools/call`, the whole call, whatever the client sent again.",
    },
    mcp_method: {
      type: ["string", "null"],
      description:
        "The JSON-RPC method of an MCP exchange (`tools/call`, `tools/list`, `initialize`, …). " +
        "Null for a plain HTTP call.",
    },
    tool_name: {
      type: ["string", "null"],
      description:
        "The tool a `tools/call` named, as its server names it. Null on any other call, and when " +
        "the name is out of bounds.",
    },
    tool_error: {
      type: ["boolean", "null"],
      description:
        "Whether the tool of a `tools/call` failed: true when its server answered with an " +
        "`isError` result or a JSON-RPC error, false for a clean result. Null on any other call, " +
        "and when no answer was read (`outcome` says why).",
    },
    tool_call_id: {
      type: ["string", "null"],
      description:
        "The action of the run `runId` the call was made for: the `id` its `tool_call` and " +
        "`tool_call_response` parts carry in the run's transcript, which " +
        "`GET /api/runs/{id}/transcript?tool_call_id=` reads. One action can make several calls. " +
        "Null when not known: a call outside a run, one a run's sidecar or a remote runner made.",
    },
    request_id: {
      type: ["string", "null"],
      description:
        "The `Request-Id` of the platform request that made the call; null for a call reported by a run's sidecar.",
    },
    called_at: {
      type: ["string", "null"],
      format: "date-time",
      description: "When the call started. Null when not recorded.",
    },
    call_id: {
      type: ["string", "null"],
      format: "uuid",
      description: "The call's identity (UUID). Null when not recorded.",
    },
  },
} as const;

const originSchema = extensibleEnum(CALL_ORIGINS, {
  description:
    "What the call came from: `agent`, a run of an agent; `inline_run`; `deleted_agent`, a run whose " +
    "agent or whose own row no longer exists; `chat`, a conversation; `api`, an API or MCP client.",
});

const NAMES_RULE =
  "Null where the caller does not hold `runs:read-all` in the call's space, which is what shows " +
  "who ran which agent there.";

const spaceConnectionCallSchema = {
  allOf: [
    connectionCallSchema,
    {
      type: "object",
      required: [
        "origin",
        "failed",
        "agent_package_id",
        "agent_name",
        "actor_name",
        "connection_label",
      ],
      properties: {
        origin: originSchema,
        failed: {
          type: "boolean",
          description:
            "`tool_error` is true, or `outcome` is neither a 1xx-3xx status nor `cancelled`: what " +
            "every usage read counts as a failure.",
        },
        agent_package_id: {
          type: ["string", "null"],
          description: `The package of the run that made the call: its agent, or the inline run's own. Null for a deleted agent and for a call made outside a run. ${NAMES_RULE}`,
        },
        agent_name: {
          type: ["string", "null"],
          description: `The agent's name when the run started, kept once the agent is deleted. ${NAMES_RULE}`,
        },
        actor_name: {
          type: ["string", "null"],
          description: `The name of \`actor_id\`, null when it has none or is gone. ${NAMES_RULE}`,
        },
        connection_label: {
          type: ["string", "null"],
          description:
            "The connection's label, when it is the caller's own or shared into the call's space. " +
            "Null for another member's private connection, a deleted one, or none.",
        },
      },
    },
  ],
} as const;

const filterParameters = [
  {
    name: "actor_id",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Only the calls this principal made.",
  },
  {
    name: "runId",
    in: "query",
    required: false,
    schema: { type: "string" },
    description: "Only the calls that declared this run.",
  },
  {
    name: "start_date",
    in: "query",
    required: false,
    schema: { type: "string", format: "date-time" },
    description:
      "Only the calls recorded at or after this instant (`createdAt`; ISO 8601 with an offset).",
  },
  {
    name: "end_date",
    in: "query",
    required: false,
    schema: { type: "string", format: "date-time" },
    description:
      "Only the calls recorded at or before this instant (`createdAt`; ISO 8601 with an offset).",
  },
] as const;

const pageParameters = [
  {
    name: "limit",
    in: "query",
    required: false,
    schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
  },
  {
    name: "startingAfter",
    in: "query",
    required: false,
    schema: { type: "string", pattern: "^[1-9][0-9]{0,14}$" },
    description:
      "Cursor: the `id` of the last call of the previous page. Follow the RFC 5988 " +
      '`Link: <…>; rel="next"` response header instead of building it by hand.',
  },
] as const;

/** The filters the space door's list and the usage aggregate share, dates aside. */
const spaceFilterParameters = [
  {
    name: "connection_id",
    in: "query",
    required: false,
    schema: { type: "string", format: "uuid" },
    description: "Only the calls made with this connection.",
  },
  {
    name: "tool_name",
    in: "query",
    required: false,
    schema: toolNameJsonSchema,
    description: "Only the calls of this tool.",
  },
  packageIdQueryParameter(
    "agent_package_id",
    "Only the calls the runs of this agent (`@scope/name`) made. Matches nothing in a space where " +
      "the caller does not hold `runs:read-all`.",
  ),
  {
    name: "origin",
    in: "query",
    required: false,
    schema: { type: "string", enum: [...CALL_ORIGINS] },
    description: "Only the calls that came from this kind of caller (the rows' `origin`).",
  },
  {
    name: "failed",
    in: "query",
    required: false,
    schema: { type: "string", enum: ["true"] },
    description: "Only the failed calls (the rows' `failed`).",
  },
  spaceIdFilterParameter("calls", "the answer holds no call"),
] as const;

const integrationFilterParameter = packageIdQueryParameter(
  "integration_package_id",
  "Only the CALLS of this integration (`@scope/name`): its plain HTTP calls and its `tools/call` " +
    "exchanges, the rows `GET /api/integrations/{packageId}/usage` counts. Its other MCP exchanges " +
    "(`tools/list`, `initialize`, …) are left out; without this filter every row is listed.",
);

const toolCallFilterParameter = {
  name: "tool_call_id",
  in: "query",
  required: false,
  schema: { type: "string", minLength: 1 },
  description:
    "Only the calls made for this action of a run (the rows' `tool_call_id`). The id is the " +
    "model's and names an action within its run only: give `runId` too.",
} as const;

const periodParameters = [
  {
    name: "start_date",
    in: "query",
    required: true,
    schema: { type: "string", format: "date-time" },
    description:
      "Start of the period, inclusive (`createdAt` of the calls; ISO 8601 with an offset).",
  },
  {
    name: "end_date",
    in: "query",
    required: false,
    schema: { type: "string", format: "date-time" },
    description:
      "End of the period, inclusive, at most 366 days after `start_date`; now when omitted.",
  },
  {
    name: "timezone",
    in: "query",
    required: true,
    schema: { type: "string" },
    example: "Europe/Paris",
    description:
      "The time zone the days are cut in: an IANA `Area/Location` name or `UTC`. An offset " +
      "(`+02:00`), an abbreviation (`CET`) or a name the database does not know is a 400.",
  },
] as const;

const callFiguresProperties = {
  calls: {
    type: "integer",
    minimum: 0,
    description: "Plain HTTP calls and `tools/call` exchanges.",
  },
  failed: {
    type: "integer",
    minimum: 0,
    description: "How many of `calls` failed (the `failed` of the calls list).",
  },
} as const;

const callsRecordedSchema = (empty: string) =>
  ({
    type: "boolean",
    description:
      "Whether the platform records the calls of this integration. False for one whose tools run " +
      `inside the platform (\`@appstrate/platform\`): ${empty}`,
  }) as const;

const callsRecordedSinceSchema = {
  type: ["string", "null"],
  format: "date-time",
  description:
    "The oldest call kept for the spaces read, any integration; null when none is. The answer " +
    "covers nothing before it.",
} as const;

const omittedSchema = (what: string) =>
  ({
    type: "integer",
    minimum: 0,
    description: `How many ${what} the list leaves out: it holds the 100 most called.`,
  }) as const;

const usageSchema = {
  type: "object",
  required: [
    "calls_recorded",
    "retention_days",
    "calls_recorded_since",
    "totals",
    "previous",
    "days",
    "callers",
    "callers_omitted",
    "tools",
    "tools_omitted",
  ],
  properties: {
    calls_recorded: callsRecordedSchema("every figure is then empty, whatever it was called."),
    retention_days: { type: "integer", minimum: 1, description: "How long a call is kept." },
    calls_recorded_since: callsRecordedSinceSchema,
    totals: {
      type: "object",
      required: ["calls", "failed", "median_duration_ms", "p95_duration_ms", "calling_agents"],
      properties: {
        ...callFiguresProperties,
        median_duration_ms: { type: ["integer", "null"], description: "Null without a call." },
        p95_duration_ms: {
          type: ["integer", "null"],
          description: "The duration 95 % of the calls did not exceed; null without a call.",
        },
        calling_agents: {
          type: "integer",
          minimum: 0,
          description:
            "How many distinct agents made a call. An agent that no longer declares the " +
            "integration counts; a deleted one does not.",
        },
      },
    },
    previous: {
      type: ["object", "null"],
      required: ["calls", "failed"],
      properties: callFiguresProperties,
      description:
        "The same period moved back by the smallest whole number of days that covers it, in " +
        "`timezone` (7 days for a period from midnight six days ago to now), under the same " +
        "filters: the same hours are compared. Null when it starts before `calls_recorded_since`.",
    },
    days: {
      type: "array",
      description: "Every calendar day of the period in `timezone`, in order, empty ones included.",
      items: {
        type: "object",
        required: ["date", "calls", "failed"],
        properties: { date: { type: "string", format: "date" }, ...callFiguresProperties },
      },
    },
    callers: {
      type: "array",
      description:
        "Who made the calls in each space, the most calls first. Each agent is one caller; so are " +
        "all inline runs together, all runs of deleted agents, all conversations, and all API and " +
        "MCP clients. The agents the caller may not be told about are one, unnamed.",
      items: {
        type: "object",
        required: [
          "spaceId",
          "origin",
          "agent_package_id",
          "name",
          "calls",
          "failed",
          "last_call_at",
        ],
        properties: {
          spaceId: { type: "string" },
          origin: originSchema,
          agent_package_id: {
            type: ["string", "null"],
            description: `Set for the origin \`agent\` only. ${NAMES_RULE}`,
          },
          name: {
            type: ["string", "null"],
            description: "The agent's name, as its last calling run carries it; null with its id.",
          },
          ...callFiguresProperties,
          last_call_at: { type: "string", format: "date-time" },
        },
      },
    },
    callers_omitted: omittedSchema("callers"),
    tools: {
      type: "array",
      description:
        "What was called, the most calls first: each tool by name, and the calls that name none " +
        "(plain HTTP) by `method` and `host`.",
      items: {
        type: "object",
        required: ["tool_name", "method", "host", "calls", "failed", "median_duration_ms"],
        properties: {
          tool_name: { type: ["string", "null"] },
          method: { type: ["string", "null"], description: "Null when `tool_name` is set." },
          host: {
            type: ["string", "null"],
            description: "Null when `tool_name` is set, or when the call names no host.",
          },
          ...callFiguresProperties,
          median_duration_ms: { type: "integer", minimum: 0 },
        },
      },
    },
    tools_omitted: omittedSchema("tools"),
  },
} as const;

const unusedAgentProperties = {
  spaceId: { type: "string" },
  agent_package_id: { type: "string" },
  name: { type: "string", description: "The agent's display name." },
  version_created_at: {
    type: ["string", "null"],
    format: "date-time",
    description:
      "When the version judged was published; null for an agent judged on its draft and for one " +
      "that ships with the platform.",
  },
} as const;

const unusedAccessSchema = {
  type: "object",
  required: [
    "calls_recorded",
    "calls_recorded_since",
    "declaring_agents",
    "unattributed_calls",
    "agents_without_call",
    "agents_with_unused_tools",
  ],
  properties: {
    calls_recorded: callsRecordedSchema("both lists are then empty, and no agent is judged."),
    calls_recorded_since: callsRecordedSinceSchema,
    declaring_agents: {
      type: "integer",
      minimum: 0,
      description:
        "The distinct agents active in the spaces read that declare the integration, those a " +
        "personal space only gets from its owner's teams left out.",
    },
    unattributed_calls: {
      type: "integer",
      minimum: 0,
      description:
        "The calls kept whose run was deleted, so whose agent is no longer known: an agent listed " +
        "below may have made them.",
    },
    agents_without_call: {
      type: "array",
      description: "Of those, by space, the ones with no recorded call to the integration.",
      items: {
        type: "object",
        required: ["spaceId", "agent_package_id", "name", "version_created_at"],
        properties: unusedAgentProperties,
      },
    },
    agents_with_unused_tools: {
      type: "array",
      description:
        "The ones that did call it, with the tools they select by name and never called. Only an " +
        "agent whose recorded calls in the space all carry their tool is judged: not one with a " +
        "call recorded as plain HTTP (`api_call`, `api_upload`, the requests of a local server the " +
        "platform injects a credential into). An agent that " +
        "takes all the tools (`*`) or names none is not listed, nor are `api_call` and `api_upload`.",
      items: {
        type: "object",
        required: ["spaceId", "agent_package_id", "name", "version_created_at", "tools"],
        properties: {
          ...unusedAgentProperties,
          tools: { type: "array", items: { type: "string" }, minItems: 1 },
        },
      },
    },
  },
} as const;

const figuresResponses = <Schema, Example>(description: string, schema: Schema, example: Example) =>
  ({
    "200": {
      description,
      headers: STD_RESPONSE_HEADERS,
      content: { "application/json": { schema, example } },
    },
    "400": { $ref: "#/components/responses/ValidationError" },
    "401": { $ref: "#/components/responses/Unauthorized" },
    "403": { $ref: "#/components/responses/Forbidden" },
    "404": { $ref: "#/components/responses/NotFound" },
    "429": { $ref: "#/components/responses/RateLimited" },
  }) as const;

const usageResponses = figuresResponses("The integration's usage over the period.", usageSchema, {
  calls_recorded: true,
  retention_days: 90,
  calls_recorded_since: "2026-09-23T03:11:09.114Z",
  totals: {
    calls: 42,
    failed: 3,
    median_duration_ms: 180,
    p95_duration_ms: 940,
    calling_agents: 1,
  },
  previous: { calls: 30, failed: 3 },
  days: [
    { date: "2026-12-20", calls: 0, failed: 0 },
    { date: "2026-12-21", calls: 42, failed: 3 },
  ],
  callers: [
    {
      spaceId: "spc_1a2b3c",
      origin: "agent",
      agent_package_id: "@acme/triage",
      name: "Triage",
      calls: 40,
      failed: 3,
      last_call_at: "2026-12-21T16:04:11.532Z",
    },
    {
      spaceId: "spc_1a2b3c",
      origin: "chat",
      agent_package_id: null,
      name: null,
      calls: 2,
      failed: 0,
      last_call_at: "2026-12-21T09:12:40.010Z",
    },
  ],
  callers_omitted: 0,
  tools: [
    {
      tool_name: "search_issues",
      method: null,
      host: null,
      calls: 42,
      failed: 3,
      median_duration_ms: 180,
    },
  ],
  tools_omitted: 0,
});

const unusedAccessResponses = figuresResponses(
  "The access no recorded call has used.",
  unusedAccessSchema,
  {
    calls_recorded: true,
    calls_recorded_since: "2026-09-23T03:11:09.114Z",
    declaring_agents: 3,
    unattributed_calls: 0,
    agents_without_call: [
      {
        spaceId: "spc_1a2b3c",
        agent_package_id: "@acme/digest",
        name: "Digest",
        version_created_at: "2026-11-02T10:15:00.000Z",
      },
    ],
    agents_with_unused_tools: [
      {
        spaceId: "spc_1a2b3c",
        agent_package_id: "@acme/triage",
        name: "Triage",
        version_created_at: null,
        tools: ["delete_issue"],
      },
    ],
  },
);

const CONFIGURE_ONLY =
  "Requires `integrations:configure`, a session-only permission: no API key reads it. ";

const USAGE_DESCRIPTION =
  "What the calls made to the integration over a period add up to: totals, the calls and failures of " +
  "an earlier comparable period, one entry per day, the callers and the tools. Counts the rows " +
  "`GET /api/integrations/calls?integration_package_id=…` lists under the same filters: plain HTTP " +
  "calls and `tools/call` exchanges. Rate-limited to 60/min. ";

const UNUSED_ACCESS_DESCRIPTION =
  "Over everything the journal keeps: the agents active in the space whose definition (the one a " +
  "launch without a version runs) declares the integration and that never called it, and the tools " +
  "the others select and never called. A personal space is judged on the agents homed there and the " +
  "platform's: one it only gets from its owner's teams is judged in the team's space, where the " +
  "access is given. Also requires `agents:read`: which tools an agent selects is its content. " +
  "Rate-limited to 60/min. ";

const orgPackageParameters = [
  { $ref: "#/components/parameters/OrgIdPath" },
  { $ref: "#/components/parameters/PackageScope" },
  { $ref: "#/components/parameters/PackageName" },
] as const;

const spacePackageParameters = [
  { $ref: "#/components/parameters/XOrgId" },
  { $ref: "#/components/parameters/XSpaceId" },
  packageIdParam,
] as const;

const usageParameters = [
  ...periodParameters,
  ...spaceFilterParameters,
  ...filterParameters.filter(({ name }) => name === "actor_id" || name === "runId"),
];

const PAGINATION =
  "Newest first by `id`, the order rows were recorded in (a run's sidecar reports its calls in batches, so " +
  "it can differ slightly from `called_at`), keyset-paginated on `id`: the `Link` header names the next page. An unknown " +
  "query parameter is a 400, never an ignored filter. Rate-limited to 60/min.";

/** A call of one connection: the owner door lists no call without a connection. */
const ownConnectionCallSchema = {
  allOf: [
    connectionCallSchema,
    {
      type: "object",
      properties: {
        connection_id: {
          type: "string",
          format: "uuid",
          description: "The connection the call used: never null here, the caller owns it.",
        },
      },
    },
  ],
} as const;

const callsPage = <Item>(item: Item) =>
  ({
    description: "A page of calls, newest first.",
    headers: { ...STD_RESPONSE_HEADERS, Link: { $ref: "#/components/headers/Link" } },
    content: {
      "application/json": {
        schema: {
          type: "object",
          required: ["object", "data", "hasMore"],
          properties: {
            object: { type: "string", enum: ["list"] },
            data: { type: "array", items: item },
            hasMore: { type: "boolean" },
          },
        },
      },
    },
  }) as const;

export const connectionCallsPaths = {
  "/api/me/connections/{connectionId}/calls": {
    get: {
      operationId: "listMyConnectionCalls",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Profile"],
      summary: "The credential proxy's calls made with one of the caller's connections",
      description:
        "Every call the credential proxy (`/api/credential-proxy/proxy`, `/api/credential-proxy/tools` " +
        "and `/tools/call`, and the MCP exchanges of `POST /api/integrations/{packageId}/discover`) " +
        "made with a connection the caller owns, whoever made it and from whichever space: a " +
        "colleague using a connection shared into a space, a run, an API key. One row per call " +
        "or MCP operation dispatched to the upstream, and so may have sent the credential, " +
        "successful or not; `connection_id` is never null here. Authorized by ownership, capped by a delegated " +
        "credential's `integrations:read` ceiling. A delegated or end-user credential reads " +
        "inside its bound organization (and space, when it pins one) only. Ownership is read on " +
        "the connection itself: once it is deleted this route answers 404, and its calls remain " +
        "listed by `GET /api/integrations/calls` in the spaces they were made in. " +
        PAGINATION,
      parameters: [
        {
          name: "connectionId",
          in: "path",
          required: true,
          schema: { type: "string", format: "uuid" },
        },
        ...filterParameters,
        ...pageParameters,
      ],
      responses: {
        "200": callsPage(ownConnectionCallSchema),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          $ref: "#/components/responses/Forbidden",
          description: "The credential's scope ceiling lacks `integrations:read`.",
        },
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "The id is not a UUID, names no connection (a deleted one included), names one the " +
            "caller does not own, or names one outside a bound credential's organization (and space).",
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/integrations/calls": {
    get: {
      operationId: "listConnectionCalls",
      tags: ["Integrations"],
      summary: "The credential proxy's calls made in the current space",
      description:
        "Every call the credential proxy (`/api/credential-proxy/proxy`, `/api/credential-proxy/tools` and " +
        "`/tools/call`, and the MCP exchanges of `POST /api/integrations/{packageId}/discover`), and " +
        "every direct MCP operation toward an unauthenticated integration's server, made in the current " +
        "space, whatever the connection and whoever owns it: who used which connection, against " +
        "which host, with what outcome. One row per call or MCP operation dispatched to an " +
        "upstream (and so may have reached it), with or without a credential " +
        "(`connection_id` null when the integration binds no connection), successful or not. Requires `integrations:configure`, the permission that " +
        "governs which credential the space resolves to; it is session-only, so no API key " +
        "reads this journal. Calls made in another space are never listed, including those made " +
        "with a connection shared into both. " +
        PAGINATION,
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        integrationFilterParameter,
        toolCallFilterParameter,
        ...spaceFilterParameters,
        ...filterParameters,
        ...pageParameters,
      ],
      responses: {
        "200": callsPage(spaceConnectionCallSchema),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/orgs/{orgId}/integrations/calls": {
    get: {
      operationId: "listOrgConnectionCalls",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Integrations"],
      summary: "The credential proxy's calls made across the organization's spaces",
      description:
        "Read-only: the calls of `GET /api/integrations/calls` in every space of the organization " +
        "where the caller holds `integrations:configure`, in one page, each row naming its " +
        "`spaceId`. Names follow the caller's role in the row's space. A caller who holds it in no " +
        "space gets an empty page. " +
        PAGINATION +
        " " +
        ORG_READ_REACH,
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        integrationFilterParameter,
        toolCallFilterParameter,
        ...spaceFilterParameters,
        ...filterParameters,
        ...pageParameters,
      ],
      responses: {
        "200": callsPage(spaceConnectionCallSchema),
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/integrations/{packageId}/usage": {
    get: {
      operationId: "getIntegrationUsage",
      tags: ["Integrations"],
      summary: "What an integration's calls in the current space add up to",
      description: USAGE_DESCRIPTION + CONFIGURE_ONLY,
      parameters: [...spacePackageParameters, ...usageParameters],
      responses: usageResponses,
    },
  },
  "/api/orgs/{orgId}/integrations/{scope}/{name}/usage": {
    get: {
      operationId: "getOrgIntegrationUsage",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Integrations"],
      summary: "What an integration's calls add up to across the organization's spaces",
      description:
        USAGE_DESCRIPTION +
        "Sums the spaces where the caller holds `integrations:configure`; `404` when none of them " +
        "has the integration. " +
        ORG_READ_REACH,
      parameters: [...orgPackageParameters, ...usageParameters],
      responses: usageResponses,
    },
  },
  "/api/integrations/{packageId}/unused-access": {
    get: {
      operationId: "getIntegrationUnusedAccess",
      tags: ["Integrations"],
      summary: "The access to an integration no recorded call has used",
      description: UNUSED_ACCESS_DESCRIPTION + CONFIGURE_ONLY,
      parameters: spacePackageParameters,
      responses: unusedAccessResponses,
    },
  },
  "/api/orgs/{orgId}/integrations/{scope}/{name}/unused-access": {
    get: {
      operationId: "getOrgIntegrationUnusedAccess",
      "x-appstrate-space": { kind: "aggregate" },
      tags: ["Integrations"],
      summary: "The unused access to an integration across the organization's spaces",
      description:
        UNUSED_ACCESS_DESCRIPTION +
        "Reads the spaces where the caller holds `integrations:configure` and `agents:read`, " +
        "judging an agent in each space it is active in; `404` when none of them has the " +
        "integration. " +
        ORG_READ_REACH,
      parameters: orgPackageParameters,
      responses: unusedAccessResponses,
    },
  },
} as const;
