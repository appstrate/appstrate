// SPDX-License-Identifier: Apache-2.0

import { SPACE_ID_RE } from "@appstrate/db/ids";
import { webhookEventSchema } from "../service.ts";

export const eventItems = { type: "string", enum: webhookEventSchema.options } as const;

/** Shared webhook creation properties (DRY across oneOf variants). */
const sharedCreateProps = {
  url: { type: "string", format: "uri" },
  events: {
    type: "array",
    minItems: 1,
    description:
      "`credential.needs_reconnection` is announced once, best effort, when a stored credential dies. Payload and routing: https://docs.appstrate.com/features/webhooks",
    items: eventItems,
  },
  packageId: { type: ["string", "null"] },
  payloadMode: { type: "string", enum: ["full", "summary"], default: "full" },
  enabled: { type: "boolean", default: true },
} as const;

export const webhooksSchemas = {
  OrgWebhookInput: {
    type: "object",
    description: "A webhook to create for every space of the organization.",
    required: ["level", "url", "events"],
    properties: { level: { type: "string", enum: ["org"] }, ...sharedCreateProps },
    additionalProperties: false,
  },
  SpaceWebhookInput: {
    type: "object",
    description: "A webhook to create for one space.",
    required: ["level", "spaceId", "url", "events"],
    properties: {
      level: { type: "string", enum: ["space"] },
      spaceId: {
        type: "string",
        pattern: SPACE_ID_RE.source,
        description: "Space ID (spc_ prefix)",
      },
      ...sharedCreateProps,
    },
    additionalProperties: false,
  },
  WebhookObject: {
    type: "object",
    description: "Webhook configuration object",
    required: [
      "id",
      "object",
      "level",
      "spaceId",
      "url",
      "events",
      "packageId",
      "payloadMode",
      "enabled",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      id: { type: "string", description: "Webhook ID (wh_ prefix)" },
      object: { type: "string", enum: ["webhook"] },
      level: {
        type: "string",
        enum: ["org", "space"],
        description:
          "Scoping level. `org` webhooks fire for any space in the org; `space` webhooks are pinned via `spaceId`.",
      },
      spaceId: {
        type: ["string", "null"],
        pattern: SPACE_ID_RE.source,
        description: "Space ID (spc_ prefix) when `level = 'space'`, otherwise null.",
      },
      url: { type: "string", format: "uri" },
      events: { type: "array", items: { type: "string" } },
      packageId: { type: ["string", "null"] },
      payloadMode: { type: "string", enum: ["full", "summary"] },
      enabled: { type: "boolean" },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
};
