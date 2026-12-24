// SPDX-License-Identifier: Apache-2.0

/**
 * The SSE frames the spec publishes (`x-sse-events` of each stream's `text/event-stream` schema)
 * are the Zod schemas the server validates them with, converted, and every stream declares exactly
 * the events it can send.
 */

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import { tokenUsageSchema } from "@appstrate/core/token-usage";
import { TRANSCRIPT_STREAM_EVENT_SCHEMAS } from "@appstrate/core/transcript";
import { REALTIME_EVENT_SCHEMAS } from "@appstrate/shared-types";
import { buildOpenApiSpec } from "../../src/openapi/index.ts";
import {
  outputItemSchema,
  RESPONSE_EVENT_NAMES,
  responseEventSchema,
  responseObjectSchema,
} from "../../src/services/responses/schema.ts";
import { ORG_STREAM_CHANNELS, REALTIME_CHANNELS } from "../../src/services/realtime.ts";

type Operation = {
  responses: Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }>;
};
const spec = buildOpenApiSpec() as unknown as {
  paths: Record<string, { get?: Operation; post?: Operation }>;
  components: { schemas: Record<string, unknown> };
};

/** Every operation answering `text/event-stream`, with the events it declares: a proxy relays its upstream's. */
const streams = Object.fromEntries(
  Object.entries(spec.paths).flatMap(([path, item]) => {
    if (path.includes("/llm-proxy/")) return [];
    const responses = (item.get ?? item.post)?.responses;
    const schema = responses?.["200"]?.content?.["text/event-stream"]?.schema;
    return schema ? [[path, schema["x-sse-events"] as Record<string, unknown> | undefined]] : [];
  }),
);

/** Every named frame's Zod schema, the transcript stream's beside the channel streams'. */
const EVENT_SCHEMAS: Record<string, z.ZodType> = {
  ...REALTIME_EVENT_SCHEMAS,
  ...TRANSCRIPT_STREAM_EVENT_SCHEMAS,
  ...Object.fromEntries(RESPONSE_EVENT_NAMES.map((name) => [name, responseEventSchema(name)])),
};
/** The schemas several events of a response hold, published as components of their own. */
const SHARED = new Map<unknown, string>([
  [responseObjectSchema, "Response"],
  [outputItemSchema, "ResponseOutputItem"],
]);

/** The conversion, written out apart from the spec's own helper. */
function zodDerived(event: string): Record<string, unknown> {
  const { $schema: _dialect, ...schema } = z.toJSONSchema(EVENT_SCHEMAS[event]!, {
    io: "output",
    unrepresentable: ({ zodSchema }) =>
      zodSchema === tokenUsageSchema.out ? { $ref: "#/components/schemas/TokenUsage" } : "throw",
    override: ({ zodSchema, jsonSchema }) => {
      const shared = SHARED.get(zodSchema);
      if (!shared) return;
      for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
      jsonSchema.$ref = `#/components/schemas/${shared}`;
    },
  });
  return schema;
}

describe("SSE event schemas in the OpenAPI spec", () => {
  it("declares, on every stream, exactly the events it sends", () => {
    const space = [...REALTIME_CHANNELS].sort();
    expect(
      Object.fromEntries(
        Object.entries(streams).map(([path, events]) => [path, Object.keys(events ?? {}).sort()]),
      ),
    ).toEqual({
      "/api/realtime/runs": space,
      "/api/realtime/runs/{id}": space,
      "/api/realtime/agents/{packageId}/runs": space,
      "/api/orgs/{orgId}/realtime": [...ORG_STREAM_CHANNELS].sort(),
      "/api/realtime/changes": ["request_done", "resource_change"],
      "/api/realtime/transcript": ["delta", "entry", "partial", "settled"],
      "/api/responses": [...RESPONSE_EVENT_NAMES].sort(),
    });
  });

  it("publishes each event's data as the JSON Schema of its Zod schema", () => {
    const published = new Set<string>();
    for (const events of Object.values(streams)) {
      for (const [event, ref] of Object.entries(events ?? {})) {
        const name = ((ref as { $ref: string }).$ref ?? "").replace("#/components/schemas/", "");
        expect([event, spec.components.schemas[name]]).toEqual([event, zodDerived(event)]);
        published.add(event);
      }
    }
    // No event of the wire union goes undocumented.
    expect([...published].sort()).toEqual(Object.keys(EVENT_SCHEMAS).sort());
  });

  it("refers only to component schemas the spec defines", () => {
    const refs = JSON.stringify(streams).match(/#\/components\/schemas\/\w+/g) ?? [];
    for (const ref of new Set(refs)) {
      expect(spec.components.schemas[ref.split("/").pop()!]).toBeDefined();
    }
  });

  it("names the operation of a resource_change in the vocabulary of connection_update", () => {
    type Frame = { properties: { operation: { enum: string[] } } };
    const { RealtimeResourceChangeEvent: changes, RealtimeConnectionUpdateEvent: connection } = spec
      .components.schemas as Record<string, Frame>;
    expect(changes!.properties.operation.enum).toEqual(connection!.properties.operation.enum);
  });
});
