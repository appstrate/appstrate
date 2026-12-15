// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { tokenUsageSchema } from "@appstrate/core/token-usage";
import { REALTIME_EVENT_SCHEMAS } from "@appstrate/shared-types";

/** A named SSE event the platform sends with JSON `data` (`ping` carries none). */
export type SseEventName = keyof typeof REALTIME_EVENT_SCHEMAS;

/** The component holding an event's `data` schema: `run_update` → `RealtimeRunUpdateEvent`. */
export function sseEventComponentName(event: SseEventName): string {
  return `Realtime${event.replace(/(^|_)(\w)/g, (_, _sep, c: string) => c.toUpperCase())}Event`;
}

/**
 * The `data` schema of every event, under `components/schemas`, derived from the Zod schema the
 * server validates it with. The token usage snapshot is parsed by a transform, which JSON Schema
 * cannot express: it is published as the `TokenUsage` component, the shape that transform yields.
 * Any other transform still fails the conversion.
 */
export const sseEventSchemas = Object.fromEntries(
  Object.entries(REALTIME_EVENT_SCHEMAS).map(([event, schema]) => {
    const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
      io: "output",
      unrepresentable: ({ zodSchema }) =>
        zodSchema === tokenUsageSchema.out ? { $ref: "#/components/schemas/TokenUsage" } : "throw",
    });
    return [sseEventComponentName(event as SseEventName), json];
  }),
);

/**
 * The `text/event-stream` schema of a stream sending `events`: `x-sse-events` maps each `event:`
 * name to the schema of its `data` (Realtime tag description).
 */
export function sseStreamSchema(events: readonly SseEventName[]) {
  return {
    type: "string",
    "x-sse-events": Object.fromEntries(
      events.map((event) => [
        event,
        { $ref: `#/components/schemas/${sseEventComponentName(event)}` },
      ]),
    ),
  };
}
