// SPDX-License-Identifier: Apache-2.0

import { REQUEST_ID_ONLY_HEADERS } from "../headers.ts";

const problem = (description: string) => ({
  description,
  content: {
    "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
  },
});

const iconSchema = {
  type: "object",
  additionalProperties: false,
  required: ["body", "left", "top", "width", "height"],
  properties: {
    body: { type: "string", description: "The SVG markup inside the icon's `<svg>`." },
    left: { type: "number", description: "`viewBox` x origin." },
    top: { type: "number", description: "`viewBox` y origin." },
    width: { type: "number", description: "`viewBox` width." },
    height: { type: "number", description: "`viewBox` height." },
  },
} as const;

export const iconsPaths = {
  "/icons/{file}": {
    get: {
      operationId: "getIconSetIcons",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Integrations"],
      summary: "Icons of a held Iconify set",
      description:
        "Public. Icons of one of the Iconify sets this instance holds (`lucide`, `logos`, `simple-icons`, `mdi`, `cib`, embedded in the image), in the format of Iconify's own API, so the dashboard draws a manifest `icon` such as `logos:slack-icon` without asking a third-party host. `file` is `<prefix>.json`; `icons` lists the names wanted. An alias of the set is served under its own name as the icon it points to. A name the set lacks is listed in `not_found`. Stateless and cacheable for a week.",
      security: [],
      parameters: [
        {
          name: "file",
          in: "path",
          required: true,
          description: "`<prefix>.json`: the prefix of a held set.",
          schema: { type: "string", maxLength: 64, pattern: "^[a-z0-9]+(-[a-z0-9]+)*\\.json$" },
        },
        {
          name: "icons",
          in: "query",
          required: true,
          description: "Comma-separated kebab-case icon names, at most 100 distinct.",
          schema: { type: "string", minLength: 1 },
        },
      ],
      responses: {
        "200": {
          description: "The icons of the set that were found",
          headers: {
            ...REQUEST_ID_ONLY_HEADERS,
            "Cache-Control": {
              description: "`public, max-age=604800`.",
              schema: { type: "string" },
            },
            "X-Content-Type-Options": { description: "`nosniff`.", schema: { type: "string" } },
          },
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: false,
                required: ["prefix", "icons"],
                properties: {
                  prefix: { type: "string", description: "The set's prefix." },
                  icons: {
                    type: "object",
                    additionalProperties: iconSchema,
                    description: "The icons found, by the name asked for.",
                  },
                  not_found: {
                    type: "array",
                    items: { type: "string" },
                    description: "The names asked for that the set lacks; absent when none.",
                  },
                },
              },
              example: {
                prefix: "logos",
                icons: {
                  "slack-icon": {
                    body: '<path fill="#E01E5A" d="M53.841 161.32c0 14.832…"/>',
                    left: 0,
                    top: 0,
                    width: 256,
                    height: 256,
                  },
                },
              },
            },
          },
        },
        "400": problem("`icons` is missing, names more than 100 icons or holds a malformed name"),
        "404": problem("`file` names no held set"),
      },
    },
  },
} as const;
