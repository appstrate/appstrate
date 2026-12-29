// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS } from "../headers.ts";

/**
 * The named conversations (space context): what their person does with the name of an exchange. They
 * take the dashboard's own session, and stay out of the MCP catalog. Read on the runs.
 */
export const conversationsPaths = {
  "/api/conversations/{id}": {
    patch: {
      operationId: "updateConversation",
      tags: ["Runs"],
      summary: "Rename a conversation held with an agent",
      description:
        "Names the exchange of runs that `conversation.id` of a run stands for. Its person alone does: anyone else's id, one of another space and a conversation with the assistant (`PATCH /api/orgs/{orgId}/chat/sessions/{id}`) are a 404. The name never changes by itself, and renaming does not move the conversation in a list.\n\nRequires `runs:read`. Made from the dashboard, signed in as a person: any other credential is a 403 `dashboard_session_required`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        {
          name: "id",
          in: "path",
          required: true,
          description: "The conversation: `conversation.id` of one of its runs.",
          schema: { type: "string" },
        },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["title"],
              additionalProperties: false,
              properties: { title: { type: "string", minLength: 1, maxLength: 200 } },
            },
            example: { title: "Invoices of November" },
          },
        },
      },
      responses: {
        "204": { description: "Conversation renamed", headers: STD_RESPONSE_HEADERS },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
} as const;
