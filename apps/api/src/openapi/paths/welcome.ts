// SPDX-License-Identifier: Apache-2.0

import { STD_RESPONSE_HEADERS } from "../headers.ts";

export const welcomePaths = {
  "/api/welcome/setup": {
    post: {
      operationId: "welcomeSetup",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Welcome"],
      summary: "Post-invite profile setup",
      description:
        "Sets the caller's display name, the last step of signing up from an invitation. The name is trimmed; a blank or absent `displayName` changes nothing. It takes no `X-Org-Id`. Only the user's own credential may call it: an API key or a third-party application's token is a `403`.",
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                displayName: { type: "string", maxLength: 100 },
              },
              additionalProperties: false,
            },
          },
        },
      },
      responses: {
        "204": {
          description: "Profile updated",
          headers: STD_RESPONSE_HEADERS,
        },
        "400": { $ref: "#/components/responses/ValidationError" },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": { $ref: "#/components/responses/Forbidden" },
      },
    },
  },
} as const;
