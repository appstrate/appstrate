// SPDX-License-Identifier: Apache-2.0

import { REQUEST_ID_ONLY_HEADERS } from "../headers.ts";

export const iconsPaths = {
  "/icons/lucide/{file}": {
    get: {
      operationId: "getLucideIcon",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Lucide icon file",
      description:
        "Public. One icon of the Lucide set as an SVG file, served from this instance (the set is embedded in the image): the `src` of the MCP `icons` a platform tool result names for an integration whose manifest `icon` is a `lucide:<name>` token, so a client draws it without asking a third-party host. `file` is `<name>.svg`; an alias of the set is served as the icon it points to. Stateless and cacheable for a week; sent with `X-Content-Type-Options: nosniff` and a CSP that allows no script and no load.",
      security: [],
      parameters: [
        {
          name: "file",
          in: "path",
          required: true,
          description: "`<name>.svg`: a Lucide icon name in kebab case.",
          schema: { type: "string", maxLength: 128, pattern: "^[a-z0-9]+(-[a-z0-9]+)*\\.svg$" },
        },
      ],
      responses: {
        "200": {
          description: "The icon",
          headers: {
            ...REQUEST_ID_ONLY_HEADERS,
            "Cache-Control": {
              description: "`public, max-age=604800`.",
              schema: { type: "string" },
            },
            "X-Content-Type-Options": { description: "`nosniff`.", schema: { type: "string" } },
          },
          content: { "image/svg+xml": { schema: { type: "string" } } },
        },
        "404": {
          description: "`file` names no icon of the set",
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
