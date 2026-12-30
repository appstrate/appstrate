// SPDX-License-Identifier: Apache-2.0

/**
 * OpenAPI contribution for the chat module — merged into the platform spec
 * at boot (absent when the module is disabled). Every operation answers the dashboard's own session
 * alone, and stays out of the MCP catalog.
 */

import { catalogueSources } from "@appstrate/shared-types/chat/commands";
import { SESSION_ID_PATTERN } from "@appstrate/shared-types/chat/session-id";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { scopedNameRegex } from "@appstrate/core/validation";
import { CHAT_SKILLS_CONTENT_BUDGET_CHARS } from "@appstrate/shared-types/chat/skills";
import { chatSkillStatusValues } from "@appstrate/db/schema";

const problem = {
  "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
} as const;

const stdHeaders = {
  "Request-Id": { $ref: "#/components/headers/RequestId" },
  "Appstrate-Version": { $ref: "#/components/headers/AppstrateVersion" },
} as const;

/** Every operation of the chat: a conversation is its person's, at their dashboard. */
const dashboardSession = [{ cookieAuth: [] }] as const;
const forbidden = {
  $ref: "#/components/responses/Forbidden",
  description:
    "`dashboard_session_required`: the credential is not the dashboard's own session. Otherwise no space the caller reaches grants the permission.",
} as const;

const sessionIdPath = {
  name: "id",
  in: "path",
  required: true,
  schema: { type: "string" },
} as const;

/** A reply to the questions a card shows. */
const replyFields = {
  answers: {
    type: "array",
    description:
      "One item per question, in their order, `{}` for one left without an answer; one of them at least says something.",
    items: { $ref: "#/components/schemas/QuestionAnswer" },
  },
  skipped: { type: "boolean", enum: [true], description: "The person chose not to answer." },
} as const;

/** The person's new message: the composer's parts, resolved by the server into the user entry. */
const submittedMessage = {
  type: "object",
  required: ["id", "role", "parts"],
  properties: {
    id: { type: "string", minLength: 1, description: "The client's id for the message." },
    role: { type: "string", enum: ["user"] },
    metadata: {
      type: "object",
      description:
        "`appstrate.resume` names the integration a message resumes after (its connection was completed).",
      additionalProperties: true,
    },
    parts: {
      type: "array",
      maxItems: 200,
      description: `At most ${AGENT_MESSAGE_MAX_BYTES / 1024} KiB of text in UTF-8, all \`text\` parts together.`,
      items: {
        oneOf: [
          {
            type: "object",
            required: ["type", "text"],
            properties: { type: { const: "text" }, text: { type: "string" } },
            additionalProperties: true,
          },
          {
            type: "object",
            required: ["type", "url", "mediaType"],
            properties: {
              type: { const: "file" },
              url: { type: "string", pattern: "^(upload|appfile)://" },
              mediaType: { type: "string" },
              filename: { type: "string" },
            },
            additionalProperties: true,
          },
          {
            type: "object",
            required: ["type", "data"],
            properties: {
              type: { const: "data-agent-prompt" },
              data: {
                type: "object",
                required: ["name", "title"],
                properties: {
                  name: { type: "string", minLength: 1, maxLength: 64 },
                  title: { type: "string", minLength: 1, maxLength: 200 },
                },
                additionalProperties: false,
              },
            },
            additionalProperties: true,
          },
        ],
      },
    },
  },
  additionalProperties: true,
} as const;

/** What the person answered on the card of a question. */
const questionReply = {
  type: "object",
  required: ["runId"],
  additionalProperties: false,
  description:
    "The answer to a question of the assistant or of an agent it launched, in place of `message`. Either `answers` or `skipped`. A plain `message` instead answers the assistant's whole question in one's own words.",
  properties: {
    runId: {
      type: "string",
      minLength: 1,
      description:
        "The run that asked: the last message (its `turn_id`), the run of the assistant this conversation replies to (`reply_to_run_id`), or a run this conversation launched.",
    },
    ...replyFields,
  },
} as const;

/** Which path of a conversation is on screen, and where it has others. */
const chatPath = {
  type: "object",
  required: ["head_turn_id", "versions"],
  properties: {
    head_turn_id: {
      type: ["string", "null"],
      description:
        "The last message of the current path, from which the next one goes on. Null before the first message.",
    },
    versions: {
      type: "array",
      description:
        "The messages of the current path that have other versions, in the order of the path.",
      items: {
        type: "object",
        required: ["turn_id", "turn_ids"],
        properties: {
          turn_id: { type: "string", description: "The version on the current path." },
          turn_ids: {
            type: "array",
            items: { type: "string" },
            description: "Every version, itself included, oldest first.",
          },
        },
      },
    },
  },
} as const;

/** The model settings a conversation keeps, `null` when it has none of its own. */
const nullableGeneration = {
  oneOf: [{ $ref: "#/components/schemas/ModelGenerationSettings" }, { type: "null" }],
} as const;

/** A list of `@scope/name` package ids, as `pins` carries it. */
const skillIds = {
  type: "array",
  items: {
    type: "string",
    pattern: scopedNameRegex.source,
    description: "`@scope/name` package id",
  },
} as const;

/** The two kinds of a list of conversations, told apart by `object`. */
const eitherKind = (session: "ChatSession" | "ChatSessionDetail") =>
  ({
    oneOf: [
      { $ref: `#/components/schemas/${session}` },
      { $ref: "#/components/schemas/AgentConversation" },
    ],
    discriminator: {
      propertyName: "object",
      mapping: {
        chat_session: `#/components/schemas/${session}`,
        agent_conversation: "#/components/schemas/AgentConversation",
      },
    },
  }) as const;

export const chatComponentSchemas = {
  ChatSession: {
    type: "object",
    required: [
      "object",
      "id",
      "generating",
      "active_runs",
      "unread",
      "model_id",
      "generation",
      "skill_discovery",
      "pins",
      "spaceId",
      "restricted",
      "space_ids",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      object: { type: "string", enum: ["chat_session"] },
      id: { type: "string", description: "Session ID (chs_ prefix)" },
      title: { type: ["string", "null"] },
      generating: {
        type: "boolean",
        description: "Whether a message of this conversation is being answered.",
      },
      active_runs: {
        type: "integer",
        minimum: 0,
        description:
          "How many runs the conversation launched itself are pending or running, the runs below them not counted. They outlive the message that launched them: `generating` can be false while some go. List them with `GET /api/orgs/{orgId}/runs?chat_session_id=`.",
      },
      unread: {
        type: "boolean",
        description:
          "Whether an assistant reply landed after the caller last read the conversation. Computed server-side; cleared via PUT /api/orgs/{orgId}/chat/sessions/{id}/read.",
      },
      model_id: {
        type: ["string", "null"],
        description:
          "The model chosen for this conversation (`GET /api/models`), which answers its next message. Null when none was: its assistant's model answers, else the organization's default. Set by PATCH /api/orgs/{orgId}/chat/sessions/{id}, or by a message carrying `modelId`. A model that no longer serves the caller is skipped, and the answer says so.",
      },
      generation: {
        ...nullableGeneration,
        description:
          "The settings chosen with `model_id`; null for the model's own. Replaced with it: another model starts from its own settings.",
      },
      skill_discovery: {
        type: "boolean",
        description:
          "Whether the assistant may find skills beyond the pinned ones. On: the skills of the spaces the conversation can act in (its origin space alone when it is limited), minus the pinned ones, are listed in the context and the assistant loads what fits. Off: the message holds no `skills:*` permission, so it lists, loads, declares and writes no other skill. Set by PATCH /api/orgs/{orgId}/chat/sessions/{id}/skills, or by the message that creates the conversation.",
      },
      pins: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "status", "chars"],
          properties: {
            id: { type: "string", description: "`@scope/name` package id." },
            status: {
              type: ["string", "null"],
              enum: [...chatSkillStatusValues, null],
              description: `What the last message did with it, recorded even if its answer failed afterwards: \`injected\` (in the assistant's context), or left out — \`over_budget\` (the pinned skills share a ${CHAT_SKILLS_CONTENT_BUDGET_CHARS}-character budget, spent in pin order), \`unavailable\` (in no skill listing the message read: removed, deactivated or out of reach), \`unreadable\` (its read failed, or its SKILL.md was not the text listed). Null until a message evaluates it.`,
            },
            chars: {
              type: ["integer", "null"],
              minimum: 0,
              description: `The characters its SKILL.md takes of the ${CHAT_SKILLS_CONTENT_BUDGET_CHARS}-character budget, as that message read it (with \`injected\` and \`over_budget\`); null otherwise.`,
            },
          },
        },
        description: `The skills the user pinned to this conversation, sorted by id: injected in full in every message, in that order, within the ${CHAT_SKILLS_CONTENT_BUDGET_CHARS}-character budget, whatever \`skill_discovery\`; a pin that does not fit is reported \`over_budget\`. Set by PATCH /api/orgs/{orgId}/chat/sessions/{id}/skills, or by the message that creates the conversation. The assistant reading a skill's SKILL.md pins nothing.`,
      },
      spaceId: {
        type: ["string", "null"],
        description:
          "The origin space: the space selected when the conversation was created, null when it was created from the overview or that space was deleted (the conversation is then detached and no longer limited). Not an owner: lists, filters and opening do not depend on it. It is the space of an act that names none (other than an inline run, a new package or a direct integration tool call, which go to the caller's personal space first), and the space a limited conversation is confined to.",
      },
      restricted: {
        type: "boolean",
        description:
          "Whether the conversation is limited to its origin space: its tools act there alone. Always false without an origin space.",
      },
      space_ids: {
        type: "array",
        items: { type: "string" },
        description:
          "The touched spaces: the origin space (first), then those a tool call named by `space_id` or a `skill://` read, those of the files a served call or a gallery attachment named, and those a search or configuration refusal disclosed, by touch time. The conversation is listed and opened only while the caller reaches every one of them with `chat:read`.",
      },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  ChatSessionDetail: {
    description: "A conversation with the assistant, its current path and what it consumed.",
    allOf: [
      { $ref: "#/components/schemas/ChatSession" },
      chatPath,
      {
        type: "object",
        required: ["usage", "cost", "cost_pricing_status"],
        properties: {
          usage: {
            $ref: "#/components/schemas/TokenUsage",
            description:
              "Tokens of every model call metered for the conversation's messages. Runs launched from it are metered to the run.",
          },
          cost: {
            type: ["number", "null"],
            description:
              "What those calls cost in USD, without the runs launched from the conversation (`GET /api/orgs/{orgId}/runs/summary` adds those up). Null while none was metered.",
          },
          cost_pricing_status: {
            type: ["string", "null"],
            enum: ["priced", "partial", "unpriced", null],
            description:
              "The worst pricing status among those calls, read as a run's `cost_pricing_status`. Null when none carries one.",
          },
        },
      },
    ],
  },
  AgentConversation: {
    type: "object",
    description:
      "A conversation the caller holds with an agent. Its messages are runs of that agent: `runId`, then those before it along `previous_run_id`, back to the first one sent in it. It holds no message, model, skill or limit of its own. One is opened by launching a run with `agent_conversation_id` (`POST /api/agents/{scope}/{name}/run`), and only so.",
    required: [
      "object",
      "id",
      "title",
      "agent",
      "spaceId",
      "runId",
      "runNumber",
      "generating",
      "unread",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      object: { type: "string", enum: ["agent_conversation"] },
      id: {
        type: "string",
        description:
          "`chs_` prefix: the `agent_conversation_id` of each run that is one of its messages.",
      },
      title: {
        type: ["string", "null"],
        description:
          "The first message the caller sent in it, cut, until they rename it. Null when that message had no text.",
      },
      agent: {
        type: "object",
        required: ["packageId", "display_name", "icon", "color"],
        properties: {
          packageId: {
            type: ["string", "null"],
            description: "Null once the agent is deleted.",
          },
          display_name: {
            type: ["string", "null"],
            description:
              "The agent's current name; the one it had at the run `runId` when it is deleted or no longer in the space. Null when that run recorded none.",
          },
          icon: {
            type: ["string", "null"],
            description:
              "The agent's `icon`. Null when it has none, is deleted or is no longer in the space.",
          },
          color: {
            type: ["string", "null"],
            description: "The palette key of the agent's color, null as `icon` is.",
          },
        },
      },
      spaceId: { type: "string", description: "The space of its runs." },
      runId: {
        type: "string",
        description:
          "Its last message: the run the next message continues (`previous_response_id`).",
      },
      runNumber: { type: ["integer", "null"], description: "The number of `runId`." },
      generating: { type: "boolean", description: "Whether `runId` is pending or running." },
      unread: {
        type: "boolean",
        description:
          "Whether `runId` is unread. Reading that run clears it (`PUT /api/runs/{id}/read`).",
      },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: {
        type: "string",
        format: "date-time",
        description:
          "Moves with each message and when `runId` ends. Reading and renaming never move it.",
      },
    },
  },
  ChatCommands: {
    type: "object",
    required: ["skills", "agents"],
    description:
      "What the composer's `/` menu offers, as the platform MCP server serves it to the caller (`skills/list`, `prompts/list`).",
    properties: {
      unavailable: {
        type: "array",
        items: { type: "string", enum: catalogueSources },
        description:
          "Lists whose read failed. Retry the request to reload them. An omitted field means all permitted lists were read.",
      },
      skills: {
        type: "array",
        description:
          "The skills the caller can read in the spaces asked, one per package (the first space's). Empty without `skills:read`.",
        items: {
          type: "object",
          required: ["id", "name", "description", "version", "bytes"],
          properties: {
            id: { type: "string", description: "`@scope/name`: what `pins` names." },
            name: { type: "string", description: "The skill's `SKILL.md` frontmatter `name`." },
            description: { type: "string" },
            version: {
              type: ["string", "null"],
              description: "The published version; null for a draft.",
            },
            bytes: {
              type: ["integer", "null"],
              minimum: 0,
              description: `The listed UTF-8 size of its SKILL.md: an upper bound on the characters it would take of the pins' ${CHAT_SKILLS_CONTENT_BUDGET_CHARS}-character budget (equal for ASCII text). Null when the server lists no file sizes.`,
            },
          },
        },
      },
      agents: {
        type: "array",
        description:
          "The agents the caller can launch, as launch prompts. Empty when the caller cannot run agents.",
        items: {
          type: "object",
          required: [
            "name",
            "title",
            "description",
            "packageId",
            "spaceId",
            "icon",
            "color",
            "integrations",
          ],
          properties: {
            name: {
              type: "string",
              description:
                "The prompt name (`run-<agent>`): what a `data-agent-prompt` part names.",
            },
            title: { type: "string" },
            description: { type: "string" },
            packageId: {
              type: "string",
              description: "`@scope/name`: the seed of the agent's derived colour.",
            },
            spaceId: {
              type: "string",
              description:
                "The space the agent is installed in, where its prompt launches it. An agent installed in several spaces is listed once per space.",
            },
            icon: {
              type: ["string", "null"],
              description:
                "The agent's chosen icon (`@appstrate/core/appearance` grammar, e.g. `lucide:bot`); null when none.",
            },
            color: {
              type: ["string", "null"],
              description: "The agent's chosen colour (a palette key); null when none.",
            },
            integrations: {
              type: "array",
              description:
                "The integrations a launch of the agent uses, as the agents index (`GET /api/agents`) lists them in `spaceId`; `[]` when none.",
              items: {
                type: "object",
                required: ["id", "name", "icon"],
                properties: {
                  id: { type: "string", description: "`@scope/name` integration package id." },
                  name: {
                    type: "string",
                    description: "The manifest's `display_name`; the id when it declares none.",
                  },
                  icon: {
                    type: ["string", "null"],
                    description:
                      "The manifest's `icon` (an Iconify id or an image URL); null when it declares none.",
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  ChatSessionIntegration: {
    type: "object",
    required: ["id", "display_name", "icon"],
    properties: {
      id: { type: "string", description: "`@scope/name` integration package id." },
      display_name: {
        type: "string",
        description:
          "The integration manifest's `display_name`; the id when it declares none or the package is gone.",
      },
      icon: {
        type: ["string", "null"],
        description:
          "The integration manifest's `icon` (an Iconify id or an image URL); null when it declares none or the package is gone.",
      },
    },
  },
} as const;

export const chatPaths = {
  "/api/orgs/{orgId}/chat/sessions": {
    get: {
      operationId: "listChatSessions",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "List chat sessions",
      description:
        'List the caller\'s conversations of the organization, most recent activity (`updatedAt`) first: those with the assistant (`object: "chat_session"`) and those with an agent (`object: "agent_conversation"`). One is listed while the caller reaches every space it touched with `chat:read`: a conversation with an agent touches the space of its runs, and also needs `runs:read` or `runs:read-all` there. With `?spaceId=`, those whose touched spaces include that space, or that touched none yet (a conversation that has acted nowhere holds no space data).\n\nIgnores `X-Space-Id` (like every `/api/orgs/{orgId}` route); admitted when some reachable space grants `chat:read`. Only the dashboard\'s own session is served (403 `dashboard_session_required`). Keyset-paginated: when `hasMore` is `true`, pass the last session\'s `id` as `?startingAfter=`, or follow the RFC 5988 `Link: <…>; rel="next"` response header. A session whose activity moves it to the head while you page is not repeated later in that walk; re-read the first page to see it.',
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        {
          name: "limit",
          in: "query",
          description: "Page size. Anything but an integer from 1 to 100 is a 400.",
          schema: { type: "integer", minimum: 1, maximum: 100, default: 100 },
        },
        {
          name: "spaceId",
          in: "query",
          description:
            "Keep the conversations that touched this space or no space yet; the space is one the caller must read with `chat:read` (else a 400 naming `spaceId`). The cursor and the page size apply within the filtered list.",
          schema: { type: "string" },
        },
        {
          name: "q",
          in: "query",
          description:
            "Case-insensitive substring search on the session title (`%`, `_` and `\\` match literally). Surrounding whitespace is ignored; blank means no filter. Untitled sessions never match. Combines with `startingAfter` and `limit`. Longer than 200 characters is a 400.",
          schema: { type: "string", maxLength: 200 },
        },
        {
          name: "startingAfter",
          in: "query",
          description:
            "Keyset cursor — the `id` of the last session of the previous page. An id that is not one of the caller's sessions in this (filtered) list is a 400.",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "Sessions page",
          headers: { ...stdHeaders, Link: { $ref: "#/components/headers/Link" } },
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: eitherKind("ChatSession") },
                  hasMore: {
                    type: "boolean",
                    description: "True when older sessions follow this page.",
                  },
                },
              },
            },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": forbidden,
      },
    },
    post: {
      operationId: "createChatSession",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Create a chat session",
      description:
        "Starts a conversation of the organization and its author. `spaceId` is its origin space — the space selected when it is created, which must be one of the spaces the conversation can act in (the reachable spaces where the caller holds `chat:write`, `chat:read` and `mcp:read` together; else a 400 naming the field) — and it is touched by definition, so the conversation is listed in that space before anything else.\n\n`restricted: true` limits it to that space and needs `spaceId` (else a 400 naming the field).\n\n`reply_to_run_id` replies to a run of the caller's assistant (a run whose `can_reply` is true): the conversation goes on from that run and every run it continues. It starts with the spaces they acted in, its transcript opens on their entries, and its first message goes on from them. Replying twice opens two conversations; the run itself is unchanged.\n\nIgnores `X-Space-Id`; admitted when the acting set is not empty. Only the dashboard's own session is served (403 `dashboard_session_required`).",
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                title: { type: "string", minLength: 1, maxLength: 200 },
                spaceId: {
                  type: "string",
                  minLength: 1,
                  description:
                    "The origin space: the space selected when the conversation is created. Absent from the overview.",
                },
                restricted: {
                  type: "boolean",
                  description: "Limit the conversation to its origin space; needs `spaceId`.",
                },
                reply_to_run_id: {
                  type: "string",
                  minLength: 1,
                  description:
                    "The run of the caller's assistant the conversation replies to, once it has ended.",
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "201": {
          description: "Session created",
          headers: stdHeaders,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ChatSession" } },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": forbidden,
        "404": {
          $ref: "#/components/responses/NotFound",
          description:
            "`reply_to_run_id` names no run the caller may reply to: unknown, another person's, not one of their assistant's, itself a chat message, one that acted, or continues a run that acted, in a space they no longer read, or asked for during a role preview.",
        },
        "409": {
          description:
            "`run_in_progress`: the run to reply to has not ended. `run_not_continuable`: it no longer has its transcript. RFC 9457 problem+json.",
          content: problem,
        },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description: "Rate limited (30/min per caller)",
        },
      },
    },
  },
  "/api/orgs/{orgId}/chat/sessions/{id}": {
    get: {
      operationId: "getChatSession",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Get a chat session",
      description:
        'One conversation with the assistant, with its current path and the tokens and cost of its own messages, those of every path. The runs it launched are not counted here. Or one with an agent (`object: "agent_conversation"`), as the list serves it: it is renamed and deleted as the others, and every other operation of the chat answers its id with a 404. The caller\'s own conversations only: a 404 otherwise, or once the caller no longer reads one of its spaces, or, for one with an agent, the runs of its space.',
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, sessionIdPath],
      responses: {
        "200": {
          description:
            "The conversation; one with the assistant with its usage and what that cost. Its entries: `getChatSessionTranscript`.",
          headers: stdHeaders,
          content: {
            "application/json": {
              schema: eitherKind("ChatSessionDetail"),
            },
          },
        },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
    patch: {
      operationId: "updateChatSession",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Rename a chat session, choose its model or change its limit",
      description:
        "`title` renames the conversation, with the assistant or with an agent. The other fields are those of a conversation with the assistant: with any of them, one with an agent answers 404. Renaming never reorders the list.\n\n`model_id` chooses the model that answers its messages, with the settings of `generation`; either one can be null to go back to the assistant's, then the organization's. A new `model_id` without `generation` starts from that model's own settings. Allowed while a message is being answered: the next one reads it.\n\n`restricted: true` limits it to its origin space, which the caller must be able to act in; `false` lifts the limit and keeps the origin. `spaceId` sets the origin of a conversation without one: once, only together with `restricted: true`, and only to a space the conversation can act in. The conversation is then listed under that space; the spaces it touched before stay recorded.\n\nChanging the limit is refused while a message is being answered (409 `chat_turn_in_flight`): that message keeps the reach it started with.",
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, sessionIdPath],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                title: { type: "string", minLength: 1, maxLength: 200 },
                restricted: { type: "boolean" },
                spaceId: {
                  type: "string",
                  minLength: 1,
                  description:
                    "The origin space of a conversation without one (with `restricted: true` only).",
                },
                model_id: {
                  type: ["string", "null"],
                  minLength: 1,
                  description:
                    "One of the models the caller can choose, else a 400 naming `model_id`.",
                },
                generation: {
                  ...nullableGeneration,
                  description: "Settings of the conversation's model, which must support them.",
                },
              },
              minProperties: 1,
              dependentSchemas: {
                spaceId: {
                  properties: { restricted: { const: true } },
                  required: ["restricted"],
                },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "204": { description: "Session updated" },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`chat_turn_in_flight` — `restricted` would change while a message is being answered. RFC 9457 problem+json.",
          content: problem,
        },
      },
    },
    delete: {
      operationId: "deleteChatSession",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Delete a chat session",
      description:
        "Deletes the conversation, its messages, their transcript and the files attached to it. A message being answered is stopped first. An attached file is kept only when a run in the file's own space still uses it. Files produced by the runs it launched stay with those runs. A conversation with an agent leaves the chat alone: its runs, their transcript and their files stay in Runs. Cannot be undone.",
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, sessionIdPath],
      responses: {
        "204": { description: "Session deleted, with its messages and transcript" },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
  "/api/orgs/{orgId}/chat/sessions/{id}/integrations": {
    get: {
      operationId: "listChatSessionIntegrations",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "List the integrations a chat session reached",
      description:
        "Each integration the conversation reached, once, in order of its first call, read from the integration call journal: its own calls (through the credential proxy) and those of the runs it launched and of every run of their trees (recorded by the platform, or by the run's sidecar for a local integration). A call reached an integration when it was sent to it, whatever its outcome, a catalog listing included. Only calls the journal recorded with their conversation count. Empty when it reached none. The conversation's author only (404 otherwise, as `GET …/sessions/{id}`).",
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, sessionIdPath],
      responses: {
        "200": {
          description: "The integrations reached",
          headers: stdHeaders,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: {
                    type: "array",
                    items: { $ref: "#/components/schemas/ChatSessionIntegration" },
                  },
                  hasMore: { type: "boolean", description: "Always false: the list is whole." },
                },
              },
            },
          },
        },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description: "Rate limited (120/min per caller)",
        },
      },
    },
  },
  "/api/orgs/{orgId}/chat/sessions/{id}/skills": {
    patch: {
      operationId: "updateChatSessionSkills",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Set a chat session's pinned skills or skill discovery",
      description: `\`pins\` replaces the whole set of pinned skills (deduplicated and sorted; any number, held to the content budget in each message); a new pin has no status until a message evaluates it. \`skill_discovery\` sets the discovery switch. The single-pin form sets or clears one pin atomically on the latest selection. Supply at least one field, and choose either the full set or a single pin. Allowed while a message is being answered: that message keeps the skills it started with, and the next one reads these. Never reorders the conversation list.`,
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, sessionIdPath],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                pins: { ...skillIds, description: "The full set of pinned skills." },
                pin: {
                  type: "object",
                  properties: { id: skillIds.items, pinned: { type: "boolean" } },
                  required: ["id", "pinned"],
                  additionalProperties: false,
                },
                skill_discovery: { type: "boolean" },
              },
              minProperties: 1,
              not: { properties: { pin: {}, pins: {} }, required: ["pin", "pins"] },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The session, as updated",
          headers: stdHeaders,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ChatSession" } },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description: "Rate limited (60/min per caller)",
        },
      },
    },
  },
  "/api/orgs/{orgId}/chat/sessions/{id}/read": {
    put: {
      operationId: "markChatSessionRead",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Mark a chat session read",
      description:
        "Records that the caller has seen the conversation up to now (clears `unread`). Idempotent. Does not affect the session's `updatedAt` ordering.",
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, sessionIdPath],
      responses: {
        "204": { description: "Session marked read" },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description: "Rate limited (120/min per caller)",
        },
      },
    },
  },
  "/api/orgs/{orgId}/chat/sessions/{id}/head": {
    put: {
      operationId: "showChatMessageVersion",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      security: dashboardSession,
      summary: "Show another version of a message",
      description:
        "Goes back to another version of a message (`versions` of `getChatSession`), and to what followed it: the most recent message under it becomes the conversation's last. The next message goes on from there. Nothing is deleted nor undone. A message already on the current path changes nothing.",
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, sessionIdPath],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["turn_id", "head_turn_id"],
              additionalProperties: false,
              properties: {
                turn_id: { type: "string", minLength: 1, description: "The version to show." },
                head_turn_id: {
                  type: "string",
                  minLength: 1,
                  description: "The conversation's last message, as the caller holds it.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The conversation's current path.",
          headers: stdHeaders,
          content: { "application/json": { schema: chatPath } },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`chat_head_moved`: the conversation goes on from another message than `head_turn_id`. Or `chat_turn_in_flight`: a message is being answered. RFC 9457 problem+json.",
          content: problem,
        },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description: "Rate limited (120/min per caller)",
        },
      },
    },
  },
  "/api/orgs/{orgId}/chat/sessions/{id}/transcript": {
    get: {
      operationId: "getChatSessionTranscript",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Get a chat session's transcript",
      description:
        "One page of the conversation's transcript, in order, wrapped in the standard list envelope `{ object: \"list\", data, hasMore }`: each message of the current path, what the person said, then the assistant messages, tool messages and steps answering it, all carrying one `turn_id`: the id of the run that answers. The other versions of a message are not served (`getChatSession` names them). What the platform adds to a message for the model is not served. No part carries its provider's signature.\n\nA conversation that replies to a run (`reply_to_run_id`) opens on the entries of that run and of every run it continues, the earliest first, each under its run's id. A run's task message is served as what was asked (the `message` of its input), and left out when nothing was; the runs' instructions are left out.\n\nLong values are served cut, though the model still reads them whole: a tool result within 64 KiB, its longest texts ending in `…(truncated, N bytes)` and its other fields kept (one with too little text to cut is replaced by `{ __truncated: true, reason: \"size\", bytes, limit, preview }`); a call's arguments or a step's value at 64 KiB; a user text at 256 KiB. What the assistant wrote is served whole.\n\nPass `after=<id>` (the last entry id you hold) to read what follows; when more entries follow, `hasMore` is `true` and an RFC 8288 `Link: <…?after=<lastId>>; rel=\"next\"` header points at the next page. Entry ids increase along a transcript but are not contiguous. The same entries stream live on `GET /api/realtime/transcript?chat_session_id=`, with the message in progress. Rate limited (120/min per caller).",
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        sessionIdPath,
        {
          name: "after",
          in: "query",
          required: false,
          schema: { type: "string", pattern: "^(0|[1-9][0-9]{0,15})$" },
          description:
            "Return only the entries after this entry id. Anything but a non-negative integer is a 400.",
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
          headers: { ...stdHeaders, Link: { $ref: "#/components/headers/Link" } },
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
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`chat_head_moved`: `after` is no entry of the current path. Read it again from its start. RFC 9457 problem+json.",
          content: problem,
        },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description: "Rate limited (120/min per caller)",
        },
      },
    },
  },
  "/api/orgs/{orgId}/chat/commands": {
    get: {
      operationId: "listChatCommands",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "List the composer's commands",
      description:
        "The skills a conversation can pin and the agents the caller can launch, read as an MCP client reads the platform server (`skills/list`, `prompts/list`) with the caller's own permissions: in every space the caller can act in, or, with `?spaceId=`, in that space alone (a conversation limited to it).\n\nWith `skills:write`, a skill is listed at the caller's draft when there is one (the definition a message injects); without it, at its published version, and a skill with no published version is not listed. An agent is listed where the caller has a definition to launch: its draft in its home space with `agents:write` there, else its latest published version. It is launched by a user message carrying a `data-agent-prompt` part (see `streamChat`).\n\nA failed read is named in `unavailable` alongside the successful lists; a server that cannot be reached is a 502. Rate limited (60/min per caller). Ignores `X-Space-Id`; admitted when the acting set is not empty. Only the dashboard's own session is served (403 `dashboard_session_required`).",
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        {
          name: "spaceId",
          in: "query",
          description:
            "Read the commands in this space alone; it must be a space the caller can act in (else a 400 naming `spaceId`).",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "The commands",
          headers: stdHeaders,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ChatCommands" } },
          },
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "403": forbidden,
        "429": {
          $ref: "#/components/responses/RateLimited",
          description: "Rate limited (60/min per caller)",
        },
        "502": {
          description:
            "`bad_gateway` — the platform's MCP server could not be reached, so the commands are unknown (not empty). RFC 9457 problem+json. A 200 lists any failed catalogue reads in unavailable.",
          content: problem,
        },
      },
    },
  },
  "/api/orgs/{orgId}/chat": {
    post: {
      operationId: "streamChat",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Send a message to a conversation",
      description: [
        "Stores the person's new message and launches the run of their assistant that answers it. Answers `202` at once, with that run's id (`turn_id`) and the stored entry's id. The run goes on on the server, whether or not the client stays connected. The first message of an unknown `id` creates the conversation.",
        "Read the answer on `GET /api/realtime/transcript?chat_session_id=` (live) or `getChatSessionTranscript` (pages). `stopChatStream` stops it. An answer lasts 10 minutes at most and makes at most 30 model calls; runs it launched keep going.",
        "**Questions.** The assistant may end a message on a question to the person: a `tool_call` part marked `question`, with no response. The next message answers it: `answer` holds what they answered on its card, and a plain `message` is an answer in their own words. A question takes one answer: a later one stores nothing and is answered `200` with the first.",
        "**A question of an agent.** An agent the assistant launched may end on a question to the person (a run whose status is `input_required`). `answer` replies to it the same way, `runId` being that run. It is one that the current path of this conversation launched for the person (else a 400). The run that answers it is launched with the reply as sent, before this answers `202`: when that launch is refused, the message is refused the same way, nothing is written, and the question still waits. A question takes one reply on a path: a later one stores nothing and is answered `200` with the first.",
        "**Another version of a message.** `replaces_turn_id` names a message of the person on the current path, which this one takes the place of: the conversation goes on from the message before it, and the replaced one is kept as another version (`showChatMessageVersion` goes back to it). With `message`, it says something else; with `answer`, it answers a question otherwise; with neither, it is sent again as it was. Only the conversation goes back: what the replaced messages did stays done.",
        "**Model.** The message is answered by the model chosen for the conversation, else for the caller's assistant, else the organization's default. `modelId` and `generation` choose the conversation's, as PATCH /api/orgs/{orgId}/chat/sessions/{id} does; absent, its choice stands. An API-key model goes through the llm-proxy (key added server-side). An OAuth-subscription model is called at the provider's own base URL. Usage is metered server-side.",
        "**Spaces.** A tool call acts only in a space where the caller holds `chat:write`, `chat:read` and `mcp:read` together. With no such space, the message is refused (403). A limited conversation (`restricted`) acts in its origin space alone, and is refused (403) once the caller can no longer act there. When the request names no space, the act goes to: the only space it can act in; else, for an inline run or a new package, the caller's personal space; else the conversation's origin space.\n\nWith no origin space, a new connection and `getIntegration` go to the personal space, and any other act is refused with the eligible spaces, for the assistant to ask the user which one. When the chosen space cannot serve the request, the assistant stops and asks: it never activates, connects or switches space on its own.",
        "**Visibility.** Every space a call acts in, or a result discloses, is recorded on the conversation, which stays openable only while the caller reaches all of them with `chat:read`.",
        "**Agent launch.** A message may carry one `data-agent-prompt` part, `{ name, title }`, from the composer's menu (`listChatCommands`). The launch instructions of `name` are read with `prompts/get` before anything is stored (an unknown name is a 400). The model reads them in place of the message's text, in this message and later ones.",
        "**Files.** Each `upload://` file part is stored with the conversation; `uploads` in the answer maps it to its `appfile://` file.",
        "Ignores `X-Space-Id`. Only the dashboard's own session is served (403 `dashboard_session_required`). Rate limited (20/min per caller).",
      ].join("\n\n"),
      parameters: [
        { $ref: "#/components/parameters/OrgIdPath" },
        {
          name: "X-Chat-Locale",
          in: "header",
          description:
            "The interface's language, such as `fr` or `en-US`: the assistant is told its two-letter subtag. Absent or malformed means `fr`.",
          schema: { type: "string" },
        },
        {
          name: "X-Chat-Time-Zone",
          in: "header",
          description:
            "The person's time zone, as an IANA name such as `Europe/Paris`: the assistant is told it beside the date, and proposes schedules in it. Absent or malformed, the assistant asks when it needs one.",
          schema: { type: "string" },
        },
        { $ref: "#/components/parameters/ConnectOffers" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["id"],
              additionalProperties: false,
              description:
                "Exactly one of `message` and `answer`, or neither with `replaces_turn_id`.",
              properties: {
                id: {
                  type: "string",
                  pattern: SESSION_ID_PATTERN.source,
                  description:
                    "Conversation ID (`chs_` followed by 32 lowercase hex digits, as `createChatSession` mints it); its first message creates it.",
                },
                message: submittedMessage,
                answer: questionReply,
                replaces_turn_id: {
                  type: "string",
                  minLength: 1,
                  description:
                    "The message this one takes the place of, by its `turn_id`: one of the current path that the person opened (else a 400 naming the field). Needs `head_turn_id`.",
                },
                head_turn_id: {
                  type: "string",
                  minLength: 1,
                  description:
                    "The conversation's last message, as the caller holds it. With `replaces_turn_id` it must still be the last; else it must still be on the current path.",
                },
                modelId: {
                  type: "string",
                  description:
                    "Chooses the conversation's model (see ChatSession `model_id`), from this message on. Absent: its choice stands.",
                },
                spaceId: {
                  type: "string",
                  minLength: 1,
                  description:
                    "The origin space of a conversation this message creates, one of the spaces it can act in (else a 400 naming the field). Ignored for an existing conversation. Absent from the overview.",
                },
                restricted: {
                  type: "boolean",
                  description:
                    "Limits a conversation this message creates to its origin space; needs `spaceId` (else a 400 naming the field). Ignored for an existing conversation.",
                },
                generation: { $ref: "#/components/schemas/ModelGenerationSettings" },
                inline_runs_use_chat_model: {
                  type: "boolean",
                  description:
                    "Launches the inline runs of this message on the model that answers it, with its settings (`modelId` and `generation` of `POST /api/runs/inline`, judged like any explicit model); absent = off, they run on the default model. A saved agent's run keeps its own model.",
                },
                context_all_spaces: {
                  type: "boolean",
                  description:
                    "Details in the assistant's context the integrations and agents of every space the message can act in, not only those the conversation already depends on (its origin, the caller's personal space, the spaces it acted in); absent = off. Detailing a space does not record it on the conversation: only an act, a read or a search result does.",
                },
                pins: {
                  ...skillIds,
                  description:
                    "The pins of a conversation this message creates (see ChatSession `pins`), written with its row. Ignored for an existing conversation, whose pins change through PATCH /api/orgs/{orgId}/chat/sessions/{id}/skills.",
                },
                skill_discovery: {
                  type: "boolean",
                  description:
                    "The discovery switch of a conversation this message creates (see ChatSession `skill_discovery`); absent = on. Same rule as `pins`: ignored for an existing conversation.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description:
            "The question was answered already, by the message `turn_id`. Nothing was stored.",
          headers: stdHeaders,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["turn_id", "answered"],
                additionalProperties: false,
                properties: {
                  turn_id: { type: "string" },
                  answered: {
                    type: "object",
                    additionalProperties: false,
                    description:
                      "How: `answers` or `skipped`, as `answer` takes them, or `in_message`, by the text of that message (a question of the assistant only).",
                    properties: {
                      ...replyFields,
                      in_message: { type: "boolean", enum: [true] },
                    },
                  },
                },
              },
            },
          },
        },
        "202": {
          description: "The message is stored and its answer started.",
          headers: stdHeaders,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["turn_id", "user_entry_id", "uploads"],
                additionalProperties: false,
                properties: {
                  turn_id: {
                    type: "string",
                    description:
                      "The id of the run answering the message, carried by the user entry and every entry answering it.",
                  },
                  user_entry_id: {
                    type: "string",
                    description:
                      "The id of the last entry the message opens on: its `user` entry, or the step that follows an answer given on a card.",
                  },
                  uploads: {
                    type: "array",
                    description: "The stored file each `upload://` of the message became.",
                    items: {
                      type: "object",
                      required: ["uri", "file"],
                      additionalProperties: false,
                      properties: {
                        uri: { type: "string" },
                        file: {
                          type: "object",
                          required: ["id", "spaceId"],
                          additionalProperties: false,
                          properties: { id: { type: "string" }, spaceId: { type: "string" } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "400": {
          $ref: "#/components/responses/ValidationError",
          description:
            "No configured model the chat can use, a model that cannot serve, or invalid body — including a message that is not a valid user message, a message whose text is too long (`message_too_large`), a message carrying nothing to send, an answer that does not fit its question, or to a run that asked nothing in this conversation (`param` is `answer`), a malformed or repeated `data-agent-prompt` part, an agent name the server does not serve, or launch instructions over 64 KB.",
        },
        "402": {
          description:
            "Usage refused by the `beforeUsage` admission hook; only emitted when a module provides it. RFC 9457 problem+json; `code` is `quota_exceeded` when the org is out of credits, or `subscription_blocked` when its subscription is suspended or cancelled.",
          content: problem,
        },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          description:
            "`org_deleting` — the organization's deletion is reserved, so no new metered usage is admitted. Refused whatever modules the deployment loads.\n\nOr `needs_reconnection` — the selected model's subscription credential is dead (revoked, or expired beyond refresh), so the message is refused before inference starts rather than failing upstream. RFC 9457 problem+json.\n\nOr `model_credential_required`: the selected model has no organization credential and the caller has no usable personal credential for it.\n\nOr `no_enabled_model`: the organization has no model, or gives access to none.\n\nOr `chat_turn_scope_changed`: the conversation's limit (or its origin space) or the person's assistant changed while the message was starting; nothing was written, and sending it again starts it on what they are now. Or `chat_turn_in_flight`: another message of the conversation is being answered (one at a time); nothing was written, and this one can be sent again once that answer ends.\n\nOr `missing_integration_connection`: an integration the assistant requires has no account that serves it, is switched off in the person's personal space or cannot be loaded; the body is the one a run launch answers (`errors[]` names each integration, with a `connect_url` when the request asked for one with `X-Appstrate-Connect-Offers: 1`). Or `sandbox_backend_missing`: one it requires runs in a sandbox, and the instance has none. Or `agent_launch_not_held`: the message launches an agent (`data-agent-prompt`) or replies to one, and the assistant's page does not give it the `start_run` tool. Nothing was written.\n\nOr `chat_head_moved`: the conversation goes on from another message than `head_turn_id`, or the question is on another path. Or `chat_question_closed`: the question was abandoned, or the message that asked it was stopped or failed. Nothing was written.\n\nOr, for a reply to an agent, `run_already_answered`: the run was answered otherwise than by a reply, by `answered_by_run_id`. Or `run_not_awaiting_answer`: it waits for no answer. Or what `answerRun` refuses the launch with, `missing_integration_connection` among them: `errors[]` then names the agent's integrations. Nothing was written.",
          content: problem,
        },
        "422": {
          description:
            "`dependency_unresolved` — an integration the assistant requires is pinned to a version that is not published, or its server cannot be used (its address, its package). `errors[]` names it. Nothing was written. RFC 9457 problem+json.",
          content: problem,
        },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description:
            "Rate limited (20/min per caller), or `chat_capacity` — the instance is answering as many messages as it can at once. Both carry `Retry-After`. Or, for a reply to an agent, a limit on runs (`org_run_rate_limited`, `org_run_concurrency_exceeded`).",
        },
        "502": {
          description:
            "`bad_gateway` — the message launches an agent (`data-agent-prompt`) and the platform's MCP server could not be reached or failed to answer `prompts/get`. Nothing was written. RFC 9457 problem+json.",
          content: problem,
        },
        "503": {
          description:
            "`encryption_key_unavailable` — the selected model's stored credential is encrypted under a key id missing from the platform's keyring (operator configuration; nothing is flagged for reconnection). RFC 9457 problem+json.",
          content: problem,
        },
      },
    },
  },
  "/api/orgs/{orgId}/chat/sessions/{id}/stop": {
    post: {
      operationId: "stopChatStream",
      security: dashboardSession,
      "x-appstrate-space": { kind: "organization" },
      tags: ["Chat"],
      summary: "Stop an in-progress chat generation",
      description:
        "Stops the message being answered (distinct from a client disconnect, which never stops one). What it wrote stays, and it ends with `finish_reason: cancelled`; the runs it launched go on. No-op if no message is being answered.",
      parameters: [{ $ref: "#/components/parameters/OrgIdPath" }, sessionIdPath],
      responses: {
        "204": { description: "Stop signal accepted" },
        "403": forbidden,
        "404": { $ref: "#/components/responses/NotFound" },
        "429": {
          $ref: "#/components/responses/RateLimited",
          description: "Rate limited (60/min per caller)",
        },
      },
    },
  },
} as const;
