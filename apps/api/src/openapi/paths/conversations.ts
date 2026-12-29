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
      summary: "Rename a conversation held with an agent, or take it off the chat list",
      description:
        "`title` names the exchange of runs that `conversation.id` of a run stands for; the name never changes by itself. `listed: false` takes the conversation off its person's chat list (`GET /api/orgs/{orgId}/chat/sessions`), which deletes nothing, and `true` puts it back, as their next reply does. Neither moves it in a list. Supply at least one.\n\nIts person alone does: anyone else's id, one of another space and a conversation with the assistant (`PATCH /api/orgs/{orgId}/chat/sessions/{id}`) are a 404.\n\nRequires `runs:read`. Made from the dashboard, signed in as a person: any other credential is a 403 `dashboard_session_required`.",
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
              minProperties: 1,
              additionalProperties: false,
              properties: {
                title: { type: "string", minLength: 1, maxLength: 200 },
                listed: {
                  type: "boolean",
                  description: "Whether the conversation is in its person's chat list.",
                },
              },
            },
            example: { title: "Invoices of November" },
          },
        },
      },
      responses: {
        "204": { description: "Conversation updated", headers: STD_RESPONSE_HEADERS },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
      },
    },
  },
} as const;
