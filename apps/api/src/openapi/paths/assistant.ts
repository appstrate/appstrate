// SPDX-License-Identifier: Apache-2.0

import { ETAG_RESPONSE_HEADERS, STD_RESPONSE_HEADERS } from "../headers.ts";
import { MAX_INSTRUCTIONS, MAX_MEMORY_CONTENT, MAX_SKILLS } from "@appstrate/core/assistant-limits";
import { GENERATION } from "../assistant-schemas.ts";
import { listSchemaOf } from "./integrations.ts";

const SESSION_NOTE =
  "Made by the person from the dashboard: any other credential is a 403 `dashboard_session_required`, a role preview a 403 `assistant_dashboard_only`. Requires `chat:write`, `chat:read` and `mcp:read` in one space at least.";

/** What an answer to a proposal does to its conversation. */
const GOES_ON =
  "Once answered, the platform opens the conversation's next message, which tells the assistant the answer, or posts a notice in it when none can be opened.";

const orgPath = { $ref: "#/components/parameters/OrgIdPath" } as const;
const memoryId = {
  name: "id",
  in: "path",
  required: true,
  description: "Memory id.",
  schema: { type: "integer", minimum: 1 },
} as const;
const proposalId = {
  name: "id",
  in: "path",
  required: true,
  description: "Proposal id (`prp_…`).",
  schema: { type: "string" },
} as const;

const answers = (schema: string, description: string, headers: object = STD_RESPONSE_HEADERS) => ({
  description,
  headers,
  content: { "application/json": { schema: { $ref: `#/components/schemas/${schema}` } } },
});

const LISTED = listSchemaOf("AssistantMemory");

const NOT_THEIRS = {
  "401": { $ref: "#/components/responses/Unauthorized" },
  "403": { $ref: "#/components/responses/Forbidden" },
  "404": { $ref: "#/components/responses/NotFound" },
} as const;

const CHANGED = {
  description:
    "`conflict`: the assistant changed while the write was judged. Nothing was written: read it again and retry.",
  headers: STD_RESPONSE_HEADERS,
  content: {
    "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
  },
} as const;

const MEMORIES = {
  ...LISTED,
  required: [...LISTED.required, "full"],
  properties: {
    ...LISTED.properties,
    full: {
      type: "boolean",
      description:
        "The assistant can add no memory without `key`: one must be deleted or the memory cleared first.",
    },
  },
} as const;

/** An act of the dashboard session in the caller's own assistant, which lives in no space the request names. */
const ownAssistant = {
  security: [{ cookieAuth: [] }],
  "x-appstrate-space": { kind: "organization" },
} as const;

export const assistantPaths = {
  "/api/orgs/{orgId}/assistant": {
    get: {
      operationId: "getAssistant",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Read the caller's personal assistant",
      description: `The agent that answers the caller in the chat. Reading creates nothing: a 404 while they have none. ${SESSION_NOTE}`,
      parameters: [orgPath],
      responses: {
        "200": answers("Assistant", "The assistant", ETAG_RESPONSE_HEADERS),
        ...NOT_THEIRS,
      },
    },
    post: {
      operationId: "openAssistant",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Create the caller's personal assistant, or read the one they have",
      description: `Created in their personal space, as their first message in the chat does. Safe to repeat: a person has one assistant. ${SESSION_NOTE}`,
      parameters: [orgPath],
      responses: {
        "200": answers("Assistant", "The assistant they already had", ETAG_RESPONSE_HEADERS),
        "201": answers("Assistant", "The assistant, created", ETAG_RESPONSE_HEADERS),
        ...NOT_THEIRS,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    patch: {
      operationId: "updateAssistant",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Change the caller's personal assistant",
      description: `Applies the fields sent, together or not at all; the next message uses them. Integrations and schedules are changed on the agent's own resources. ${SESSION_NOTE}`,
      parameters: [orgPath, { $ref: "#/components/parameters/IfMatchRequired" }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              minProperties: 1,
              properties: {
                instructions: { type: "string", maxLength: MAX_INSTRUCTIONS },
                skills: {
                  type: "array",
                  maxItems: MAX_SKILLS,
                  items: { type: "string" },
                  description:
                    "The whole list (`@scope/name`) of the skills loaded with every message. A skill added needs a published version, and to be active in the caller's personal space, where what their teams give them is active too.",
                },
                model_id: {
                  type: ["string", "null"],
                  minLength: 1,
                  description:
                    "A model the caller may choose in the chat; `null` for the organization's default.",
                },
                generation: GENERATION,
                memory_enabled: {
                  type: "boolean",
                  description:
                    "Off: the assistant neither reads nor writes its memory, which is kept.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": answers("Assistant", "The assistant as changed", ETAG_RESPONSE_HEADERS),
        "400": { $ref: "#/components/responses/ValidationError" },
        ...NOT_THEIRS,
        "409": CHANGED,
        "412": { $ref: "#/components/responses/PreconditionFailed" },
        "428": { $ref: "#/components/responses/PreconditionRequired" },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/orgs/{orgId}/assistant/memories": {
    get: {
      operationId: "listAssistantMemories",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "List what the caller's assistant remembers",
      description: `Every memory, not paginated, oldest first. ${SESSION_NOTE}`,
      parameters: [orgPath],
      responses: {
        "200": {
          description: "The memories",
          headers: STD_RESPONSE_HEADERS,
          content: { "application/json": { schema: MEMORIES } },
        },
        ...NOT_THEIRS,
      },
    },
    delete: {
      operationId: "clearAssistantMemories",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Erase everything the caller's assistant remembers",
      description: `Permanent. Conversations are kept. ${SESSION_NOTE}`,
      parameters: [orgPath],
      responses: {
        "204": { description: "Nothing left of it", headers: STD_RESPONSE_HEADERS },
        ...NOT_THEIRS,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/orgs/{orgId}/assistant/memories/{id}": {
    patch: {
      operationId: "updateAssistantMemory",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Correct a memory of the caller's assistant",
      description: `Replaces its text; the memory then names no run as its author. ${SESSION_NOTE}`,
      parameters: [orgPath, memoryId],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["content"],
              properties: {
                content: {
                  type: "string",
                  minLength: 1,
                  maxLength: MAX_INSTRUCTIONS,
                  description: `The new text. A memory without \`key\` holds at most ${MAX_MEMORY_CONTENT} characters.`,
                },
              },
            },
          },
        },
      },
      responses: {
        "200": answers("AssistantMemory", "The memory as corrected"),
        "400": { $ref: "#/components/responses/ValidationError" },
        ...NOT_THEIRS,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
    delete: {
      operationId: "deleteAssistantMemory",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Delete a memory of the caller's assistant",
      description: `Permanent. ${SESSION_NOTE}`,
      parameters: [orgPath, memoryId],
      responses: {
        "204": { description: "Nothing left of it", headers: STD_RESPONSE_HEADERS },
        "400": { $ref: "#/components/responses/ValidationError" },
        ...NOT_THEIRS,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/orgs/{orgId}/assistant/proposals/{id}": {
    get: {
      operationId: "getAssistantProposal",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Read a change the caller's assistant proposed",
      description: `What its card shows: the old and new values the platform worked out from the stored settings. Only the person it was proposed to reads it. ${SESSION_NOTE}`,
      parameters: [orgPath, proposalId],
      responses: { "200": answers("AssistantProposal", "The proposal"), ...NOT_THEIRS },
    },
  },
  "/api/orgs/{orgId}/assistant/proposals/{id}/accept": {
    post: {
      operationId: "acceptAssistantProposal",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Apply a change the caller's assistant proposed",
      description: `Applies every change of the card or none, with the rights the caller holds now in their personal space: each of its \`required_permissions\`. A right missing is a 403 and leaves the proposal open. When anything the card shows changed since, nothing is applied and its status becomes \`out_of_date\`. A proposal already answered keeps its answer, which is returned.\n\n${GOES_ON} ${SESSION_NOTE}`,
      parameters: [orgPath, proposalId],
      responses: {
        "200": answers("AssistantProposal", "The proposal as answered: read its `status`"),
        "400": { $ref: "#/components/responses/ValidationError" },
        ...NOT_THEIRS,
        "409": CHANGED,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/orgs/{orgId}/assistant/proposals/{id}/refuse": {
    post: {
      operationId: "refuseAssistantProposal",
      ...ownAssistant,
      tags: ["Organizations"],
      summary: "Refuse a change the caller's assistant proposed",
      description: `Nothing is changed. A proposal already answered keeps its answer, which is returned.\n\n${GOES_ON} ${SESSION_NOTE}`,
      parameters: [orgPath, proposalId],
      responses: {
        "200": answers("AssistantProposal", "The proposal as answered"),
        ...NOT_THEIRS,
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
} as const;
