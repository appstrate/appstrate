// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { tokenUsageSchema } from "@appstrate/core/token-usage";
import { REALTIME_EVENT_SCHEMAS } from "@appstrate/shared-types";

/** A named SSE event the platform sends with JSON `data` (`ping` carries none). */
export type SseEventName = keyof typeof REALTIME_EVENT_SCHEMAS;

/**
 * JSON Schema of the `data` of one event, derived from the Zod schema the server validates it
 * with. The token usage snapshot is parsed by a transform, which JSON Schema cannot express: it is
 * published as the `TokenUsage` component, the shape that transform yields. Any other transform
 * still fails the conversion.
 */
function sseEventDataSchema(event: SseEventName): Record<string, unknown> {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(REALTIME_EVENT_SCHEMAS[event], {
    io: "output",
    unrepresentable: ({ zodSchema }) =>
      zodSchema === tokenUsageSchema.out ? { $ref: "#/components/schemas/TokenUsage" } : "throw",
  });
  return schema;
}

/**
 * The `text/event-stream` schema of a stream sending `events`: `x-sse-events` maps each `event:`
 * name to the JSON Schema of its `data` (Realtime tag description).
 */
export function sseStreamSchema(events: readonly SseEventName[]) {
  return {
    type: "string",
    "x-sse-events": Object.fromEntries(events.map((event) => [event, sseEventDataSchema(event)])),
  };
}
