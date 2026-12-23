// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { tokenUsageSchema } from "@appstrate/core/token-usage";
import { TRANSCRIPT_STREAM_EVENT_SCHEMAS } from "@appstrate/core/transcript";
import { REALTIME_EVENT_SCHEMAS } from "@appstrate/shared-types";
import {
  outputItemSchema,
  RESPONSE_EVENT_NAMES,
  responseErrorSchema,
  responseEventSchema,
  responseObjectSchema,
  type ResponseEventName,
} from "../services/responses/schema.ts";

/** A named SSE event of a realtime channel stream (`ping` carries no JSON). */
export type SseEventName = keyof typeof REALTIME_EVENT_SCHEMAS;

/** A named SSE event of the transcript stream. */
export type TranscriptSseEventName = keyof typeof TRANSCRIPT_STREAM_EVENT_SCHEMAS;

/** The component holding an event's `data` schema: `run_update` → `RealtimeRunUpdateEvent`. */
function sseEventComponentName(event: SseEventName): string {
  return `Realtime${event.replace(/(^|_)(\w)/g, (_, _sep, c: string) => c.toUpperCase())}Event`;
}

/**
 * The component of a transcript frame's `data`. An `entry` is the `TranscriptEntry` component,
 * the item of `GET /api/runs/{id}/transcript` too.
 */
const TRANSCRIPT_EVENT_COMPONENTS: Record<TranscriptSseEventName, string> = {
  entry: "TranscriptEntry",
  partial: "TranscriptPartial",
  delta: "TranscriptDelta",
  settled: "TranscriptSettled",
};

/**
 * A Zod schema as JSON Schema. The token usage snapshot is parsed by a transform, which JSON
 * Schema cannot express: it is published as the `TokenUsage` component, the shape that transform
 * yields. Any other transform still fails the conversion.
 */
function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
    io: "output",
    unrepresentable: ({ zodSchema }) =>
      zodSchema === tokenUsageSchema.out ? { $ref: "#/components/schemas/TokenUsage" } : "throw",
  });
  return json;
}

/** The component of an event of a streamed response: `response.created` → `ResponseCreatedEvent`. */
function responseEventComponentName(event: ResponseEventName): string {
  const name = event === "error" ? "response.stream_error" : event;
  return `${name.replace(/(^|[._])(\w)/g, (_, _sep, c: string) => c.toUpperCase())}Event`;
}

/** The schemas of the Responses API that several others hold, each published once. */
const RESPONSE_COMPONENTS = new Map<unknown, string>([
  [responseObjectSchema, "Response"],
  [outputItemSchema, "ResponseOutputItem"],
]);

/** A Zod schema of the Responses API as JSON Schema, a component it holds being referenced. */
function responseJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, {
    io: "output",
    override: ({ zodSchema, jsonSchema }) => {
      const component = RESPONSE_COMPONENTS.get(zodSchema);
      if (!component || (zodSchema as unknown) === schema) return;
      for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
      jsonSchema.$ref = `#/components/schemas/${component}`;
    },
  });
  return json;
}

/** The bodies of the Responses API, under `components/schemas`. */
export const responseSchemas = {
  Response: responseJsonSchema(responseObjectSchema),
  ResponseOutputItem: responseJsonSchema(outputItemSchema),
  ResponseError: responseJsonSchema(responseErrorSchema),
};

/**
 * The `data` schema of every event, under `components/schemas`, derived from the Zod schema the
 * server validates or builds it with.
 */
export const sseEventSchemas = Object.fromEntries([
  ...Object.entries(REALTIME_EVENT_SCHEMAS).map(([event, schema]) => [
    sseEventComponentName(event as SseEventName),
    toJsonSchema(schema),
  ]),
  ...Object.entries(TRANSCRIPT_STREAM_EVENT_SCHEMAS).map(([event, schema]) => [
    TRANSCRIPT_EVENT_COMPONENTS[event as TranscriptSseEventName],
    toJsonSchema(schema),
  ]),
  ...RESPONSE_EVENT_NAMES.map((event) => [
    responseEventComponentName(event),
    responseJsonSchema(responseEventSchema(event)),
  ]),
]);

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

/** The `text/event-stream` schema of the transcript stream. */
export function transcriptStreamSchema() {
  return {
    type: "string",
    "x-sse-events": Object.fromEntries(
      Object.entries(TRANSCRIPT_EVENT_COMPONENTS).map(([event, component]) => [
        event,
        { $ref: `#/components/schemas/${component}` },
      ]),
    ),
  };
}

/** The `text/event-stream` schema of a streamed response. */
export function responseStreamSchema() {
  return {
    type: "string",
    "x-sse-events": Object.fromEntries(
      RESPONSE_EVENT_NAMES.map((event) => [
        event,
        { $ref: `#/components/schemas/${responseEventComponentName(event)}` },
      ]),
    ),
  };
}
