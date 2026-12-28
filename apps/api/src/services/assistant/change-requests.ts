// SPDX-License-Identifier: Apache-2.0

/** What an assistant may ask to change of its own settings: a closed list, as the model writes it. */

import { z } from "zod";
import { MAX_INSTRUCTIONS } from "@appstrate/core/assistant-limits";
import { modelReasoningLevelSchema } from "@appstrate/core/model-generation";
import { toPgSafe } from "@appstrate/db/pg-safe";
import type { Permission } from "../../lib/permissions.ts";

/** Bounds of what one card holds. */
const MAX_CHANGES = 10;
const MAX_REQUEST = 4_000;

const text = (max: number) => z.string().trim().min(1).max(max).overwrite(toPgSafe);

const changeRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("instructions"),
    text: text(MAX_INSTRUCTIONS).describe("The whole new text; it replaces the current one"),
  }),
  z.strictObject({
    kind: z.literal("skill"),
    action: z.enum(["add", "remove"]),
    id: z.string().describe("@scope/name; it is loaded whole with every message"),
  }),
  z.strictObject({
    kind: z.literal("model"),
    model_id: z.string().nullable().describe("null returns to the organization's default"),
    reasoning_level: modelReasoningLevelSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal("integration"),
    action: z.enum(["set", "remove"]),
    id: z.string().describe("@scope/name"),
    tools: z
      .array(z.string())
      .min(1)
      .max(200)
      .optional()
      .describe("Every tool of it you may use, by name; replaces the current list"),
    access: z
      .enum(["read", "write"])
      .optional()
      .describe(
        "read: `api_call` sends GET and HEAD alone. write: when the work changes something there, " +
          "or when the API reads through POST, as many search and scraping APIs do. When absent, an " +
          "integration of your list keeps the access it has, and one you add gets read",
      ),
    connection_id: z.uuid().optional().describe("The account to use, when the person has several"),
  }),
  z.strictObject({
    kind: z.literal("schedule"),
    action: z.enum(["create", "change", "remove"]),
    id: z.string().optional().describe("The schedule to change or remove"),
    name: text(200).optional(),
    request: text(MAX_REQUEST)
      .optional()
      .describe("What each run has to do, said in full: it sees no conversation"),
    cron_expression: z.string().max(200).optional(),
    timezone: z
      .string()
      .max(100)
      .optional()
      .describe(
        "IANA name of the person's time zone: the one your context gives; ask them when it gives none",
      ),
    enabled: z.boolean().optional().describe("false pauses it"),
  }),
  z.strictObject({
    kind: z.literal("memory"),
    enabled: z.boolean(),
  }),
]);

export const proposeSettingsSchema = z.object({
  changes: z
    .array(changeRequestSchema)
    .min(1)
    .max(MAX_CHANGES)
    .describe("Applied together or not at all"),
  reason: text(500).describe("Why, in one sentence, in the person's language"),
});

export type ChangeRequest = z.output<typeof changeRequestSchema>;
export type RequestOf<K extends ChangeRequest["kind"]> = Extract<ChangeRequest, { kind: K }>;

/** The right each change asks of the person, beside writing in the chat. */
export function requiredPermissions(requests: readonly ChangeRequest[]): Permission[] {
  const needed = requests.flatMap((change): Permission[] => {
    if (change.kind === "integration") {
      return change.action === "set" && change.connection_id
        ? ["agents:run", "integrations:connect"]
        : ["agents:run"];
    }
    if (change.kind === "schedule") {
      return change.action === "remove" ? ["schedules:delete"] : ["schedules:write"];
    }
    return [];
  });
  return [...new Set(needed)];
}

/** The thing a change touches: a card holds one change of each. */
export function touchedThing(change: ChangeRequest, index: number): string {
  switch (change.kind) {
    case "skill":
    case "integration":
      return `${change.kind}:${change.id}`;
    case "schedule":
      return `schedule:${change.action === "create" ? `new-${index}` : change.id}`;
    default:
      return change.kind;
  }
}
