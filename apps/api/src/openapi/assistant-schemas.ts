// SPDX-License-Identifier: Apache-2.0

/** The component schemas of the caller's personal assistant (`routes/assistant.ts`). */

import { API_METHODS } from "@appstrate/core/api-access";

/** The limit of an agent's direct API calls on an integration (`_meta["dev.appstrate/api"]`). */
export const API_ACCESS_PROPERTIES = {
  methods: {
    type: "array",
    items: { type: "string", enum: [...API_METHODS] },
  },
  uris: {
    type: "array",
    items: { type: "string" },
    description: "`authorized_uris` patterns, matched without query string and fragment.",
  },
} as const;

export const GENERATION = {
  oneOf: [{ $ref: "#/components/schemas/ModelGenerationSettings" }, { type: "null" }],
} as const;

const SCHEDULE_VALUES = {
  type: ["object", "null"],
  required: ["name", "request", "cron_expression", "timezone", "enabled"],
  properties: {
    name: { type: ["string", "null"] },
    request: { type: ["string", "null"], description: "What each run is asked." },
    cron_expression: { type: "string" },
    timezone: { type: "string" },
    enabled: { type: "boolean" },
  },
} as const;

const MODEL_VALUES = {
  type: "object",
  required: ["id", "label", "generation"],
  properties: {
    id: { type: ["string", "null"], description: "`null`: the organization's default." },
    label: { type: ["string", "null"] },
    generation: GENERATION,
  },
} as const;

const ACCESS_OR_NULL = {
  oneOf: [{ $ref: "#/components/schemas/AssistantIntegrationAccess" }, { type: "null" }],
} as const;

const shownChange = (
  kind: string,
  properties: Record<string, object>,
  optional: Record<string, object> = {},
) => ({
  type: "object",
  required: ["kind", ...Object.keys(properties)],
  properties: { kind: { type: "string", enum: [kind] }, ...properties, ...optional },
});

export const assistantSchemas = {
  Assistant: {
    type: "object",
    description: "The agent that answers a person in the chat, theirs alone.",
    required: [
      "object",
      "id",
      "spaceId",
      "instructions",
      "skills",
      "model_id",
      "generation",
      "memory_enabled",
    ],
    properties: {
      object: { type: "string", enum: ["assistant"] },
      id: { type: "string", description: "Its package id (`@scope/name`)." },
      spaceId: { type: "string", description: "The person's personal space (`spc_…`)." },
      instructions: { type: "string" },
      skills: {
        type: "array",
        description: "Loaded with every message.",
        items: {
          type: "object",
          required: ["id", "version", "display_name", "home_space_id"],
          properties: {
            id: { type: "string" },
            version: { type: "string", description: "The range it follows." },
            display_name: { type: "string" },
            home_space_id: {
              type: ["string", "null"],
              description:
                "The space whose people write its text; `null` for a skill shipped with the deployment, or when the caller does not reach that space.",
            },
          },
        },
      },
      model_id: { type: ["string", "null"], description: "`null`: the organization's default." },
      generation: GENERATION,
      memory_enabled: { type: "boolean" },
    },
  },
  AssistantMemory: {
    type: "object",
    description: "Something a person's assistant remembers.",
    required: [
      "object",
      "id",
      "key",
      "content",
      "createdAt",
      "updatedAt",
      "runId",
      "scheduleId",
      "chat_session_id",
    ],
    properties: {
      object: { type: "string", enum: ["assistant_memory"] },
      id: { type: "integer" },
      key: {
        type: ["string", "null"],
        description: "Always in view under this key; `null` for a memory the assistant looks up.",
      },
      content: { description: "Text, or the JSON value the assistant wrote under `key`." },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
      runId: {
        type: ["string", "null"],
        description: "The run that wrote it last; `null` once the person corrected it.",
      },
      scheduleId: { type: ["string", "null"], description: "That run's schedule." },
      chat_session_id: { type: ["string", "null"], description: "That run's conversation." },
    },
  },
  AssistantIntegrationAccess: {
    type: "object",
    description:
      "What the assistant may do with an integration, in a conversation and in its scheduled runs alike, worked out by the platform.",
    required: ["id", "display_name", "tools", "api_access", "accounts"],
    properties: {
      id: { type: "string" },
      display_name: { type: "string" },
      tools: {
        type: "array",
        items: {
          type: "object",
          required: ["name", "writes"],
          properties: {
            name: { type: "string" },
            writes: {
              type: "boolean",
              description: "It can change something there: every tool not declared read-only.",
            },
          },
        },
      },
      api_access: {
        type: ["object", "null"],
        description: "The limit on its direct API calls; `null`: none.",
        properties: API_ACCESS_PROPERTIES,
      },
      accounts: {
        type: "array",
        description: "The connections it uses.",
        items: {
          type: "object",
          required: ["id", "label", "account_id"],
          properties: {
            id: { type: "string" },
            label: { type: "string" },
            account_id: { type: "string" },
          },
        },
      },
    },
  },
  AssistantProposal: {
    type: "object",
    description:
      "Changes of its own settings an assistant proposed in a conversation. Only the person answers them.",
    required: [
      "object",
      "id",
      "status",
      "reason",
      "changes",
      "required_permissions",
      "chat_session_id",
      "runId",
      "createdAt",
      "decided_at",
    ],
    properties: {
      object: { type: "string", enum: ["assistant_proposal"] },
      id: { type: "string" },
      status: { type: "string", enum: ["open", "applied", "refused", "out_of_date"] },
      reason: { type: "string", description: "The assistant's own words." },
      changes: {
        type: "array",
        description: "Applied together or not at all. Every value comes from the platform.",
        items: {
          oneOf: [
            shownChange("instructions", { before: { type: "string" }, after: { type: "string" } }),
            shownChange("skill", {
              action: { type: "string", enum: ["add", "remove"] },
              id: { type: "string" },
              display_name: { type: "string" },
            }),
            shownChange("model", { before: MODEL_VALUES, after: MODEL_VALUES }),
            shownChange(
              "integration",
              {
                id: { type: "string" },
                before: ACCESS_OR_NULL,
                after: ACCESS_OR_NULL,
              },
              {
                switches_on: {
                  type: "boolean",
                  enum: [true],
                  description:
                    "The integration is off in the person's personal space, and accepting switches it on there. Absent when it is already on.",
                },
              },
            ),
            shownChange("schedule", {
              id: { type: ["string", "null"], description: "`null` for a schedule to create." },
              before: SCHEDULE_VALUES,
              after: SCHEDULE_VALUES,
              run: {
                type: ["object", "null"],
                description:
                  "What each of its runs gets, beside the instructions, skills and memory: nothing else the assistant has in a conversation. `null` when it will not run.",
                required: ["model", "integrations"],
                properties: {
                  model: {
                    type: "object",
                    description: "Served by the organization, never by a personal connection.",
                    required: ["id", "label"],
                    properties: { id: { type: "string" }, label: { type: "string" } },
                  },
                  integrations: {
                    type: "array",
                    items: { $ref: "#/components/schemas/AssistantIntegrationAccess" },
                  },
                },
              },
            }),
            shownChange("memory", { before: { type: "boolean" }, after: { type: "boolean" } }),
          ],
        },
      },
      required_permissions: {
        type: "array",
        items: { type: "string" },
        description:
          "What accepting it takes in the person's personal space, as `<resource>:<action>`.",
      },
      chat_session_id: { type: "string" },
      runId: { type: "string", description: "The run that proposed it." },
      createdAt: { type: "string", format: "date-time" },
      decided_at: { type: ["string", "null"], format: "date-time" },
    },
  },
} as const;
