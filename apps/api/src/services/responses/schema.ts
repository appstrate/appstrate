// SPDX-License-Identifier: Apache-2.0

/**
 * What the Responses API answers, in the wire format of OpenAI's Responses API: the response, its
 * output items and the events of its stream. The types and the OpenAPI schemas both come from here.
 */

import { z } from "zod";

const outputTextSchema = z.strictObject({
  type: z.literal("output_text"),
  text: z.string(),
  annotations: z.array(z.never()),
});

const messageItemSchema = z.strictObject({
  type: z.literal("message"),
  id: z.string(),
  role: z.literal("assistant"),
  status: z.enum(["in_progress", "completed", "incomplete"]),
  content: z.array(outputTextSchema),
});
export type MessageItem = z.infer<typeof messageItemSchema>;

const mcpCallItemSchema = z.strictObject({
  type: z.literal("mcp_call"),
  id: z.string(),
  server_label: z.string().describe("The namespace of the integration that owns the tool."),
  name: z.string(),
  arguments: z.string().describe("The arguments, as JSON text."),
  status: z.enum(["in_progress", "completed", "incomplete", "failed"]),
  output: z.string().nullable(),
  error: z
    .strictObject({ type: z.literal("mcp_tool_execution_error"), content: z.unknown() })
    .nullable(),
  approval_request_id: z.null(),
});
export type McpCallItem = z.infer<typeof mcpCallItemSchema>;

const functionCallItemSchema = z.strictObject({
  type: z.literal("function_call"),
  id: z.string(),
  call_id: z.string().describe("The id a `function_call_output` answers the call by."),
  name: z.string(),
  arguments: z.string().describe("The arguments, as JSON text."),
  status: z.enum(["in_progress", "completed"]),
});
export type FunctionCallItem = z.infer<typeof functionCallItemSchema>;

export const outputItemSchema = z.discriminatedUnion("type", [
  messageItemSchema,
  mcpCallItemSchema,
  functionCallItemSchema,
]);
export type OutputItem = z.infer<typeof outputItemSchema>;

const functionToolSchema = z.strictObject({
  type: z.literal("function"),
  name: z.string(),
  description: z.string().nullable(),
  parameters: z.record(z.string(), z.unknown()),
  strict: z.boolean().nullable(),
});

/** A response: the run of the agent that answers, its id included. */
export const responseObjectSchema = z.strictObject({
  id: z.string().describe("The id of the run that answers."),
  object: z.literal("response"),
  created_at: z.int(),
  completed_at: z.int().nullable(),
  status: z.enum(["queued", "in_progress", "completed", "failed", "cancelled"]),
  model: z.string().describe("The agent that answers and its version, `@scope/name@version`."),
  output: z.array(outputItemSchema),
  previous_response_id: z.string().nullable(),
  background: z.boolean().optional().describe("As the create request gave it; absent elsewhere."),
  usage: z
    .strictObject({
      input_tokens: z.int(),
      input_tokens_details: z.strictObject({ cached_tokens: z.int(), cache_write_tokens: z.int() }),
      output_tokens: z.int(),
      output_tokens_details: z.strictObject({ reasoning_tokens: z.int() }),
      total_tokens: z.int(),
    })
    .nullable()
    .describe("Null until the platform has recorded the run's consumption."),
  error: z.strictObject({ code: z.literal("server_error"), message: z.string() }).nullable(),
  // What the format requires and an agent settles by itself.
  access_programs: z.null(),
  incomplete_details: z.null(),
  instructions: z.null(),
  metadata: z.strictObject({}),
  parallel_tool_calls: z.literal(true),
  store: z.literal(true),
  temperature: z.null(),
  text: z.strictObject({ format: z.strictObject({ type: z.literal("text") }) }),
  tool_choice: z.literal("auto"),
  tools: z
    .array(functionToolSchema)
    .describe("The tools the application sent with the request; the agent's own are not listed."),
  top_p: z.null(),
  truncation: z.literal("auto"),
});
export type ResponseObject = z.infer<typeof responseObjectSchema>;

/** The body of every refusal on the paths of the Responses API. */
export const responseErrorSchema = z.strictObject({
  error: z.strictObject({
    message: z.string(),
    type: z.enum(["invalid_request_error", "rate_limit_error", "server_error"]),
    param: z.string().nullable(),
    code: z.string().describe("The platform's error code."),
  }),
});
export type ResponseError = z.infer<typeof responseErrorSchema>;

const outputIndex = { output_index: z.int().nonnegative() };
const itemPlace = { ...outputIndex, item_id: z.string() };
const contentPlace = { ...itemPlace, content_index: z.literal(0) };

/** The events about one output item, by name. */
const OUTPUT_EVENTS = {
  "response.output_item.added": z.object({ ...outputIndex, item: outputItemSchema }),
  "response.output_item.done": z.object({ ...outputIndex, item: outputItemSchema }),
  "response.content_part.added": z.object({ ...contentPlace, part: outputTextSchema }),
  "response.content_part.done": z.object({ ...contentPlace, part: outputTextSchema }),
  "response.output_text.delta": z.object({
    ...contentPlace,
    delta: z.string(),
    logprobs: z.array(z.never()),
  }),
  "response.output_text.done": z.object({
    ...contentPlace,
    text: z.string(),
    logprobs: z.array(z.never()),
  }),
  "response.function_call_arguments.delta": z.object({ ...itemPlace, delta: z.string() }),
  "response.function_call_arguments.done": z.object({ ...itemPlace, arguments: z.string() }),
  "response.mcp_call_arguments.delta": z.object({ ...itemPlace, delta: z.string() }),
  "response.mcp_call_arguments.done": z.object({ ...itemPlace, arguments: z.string() }),
  "response.mcp_call.in_progress": z.object(itemPlace),
  "response.mcp_call.completed": z.object(itemPlace),
  "response.mcp_call.failed": z.object(itemPlace),
};

const lifecycle = z.object({ response: responseObjectSchema });

/** Every event of a streamed response, by name; {@link responseEventSchema} completes its data. */
const RESPONSE_EVENTS = {
  "response.created": lifecycle,
  "response.in_progress": lifecycle,
  ...OUTPUT_EVENTS,
  "response.completed": lifecycle,
  "response.failed": lifecycle,
  "response.incomplete": lifecycle,
  error: z.object({ code: z.string(), message: z.string(), param: z.null() }),
};
export type ResponseEventName = keyof typeof RESPONSE_EVENTS;
export const RESPONSE_EVENT_NAMES = Object.keys(RESPONSE_EVENTS) as ResponseEventName[];

/** The `data` of the event `name`. */
export function responseEventSchema(name: ResponseEventName): z.ZodType {
  return RESPONSE_EVENTS[name].extend({
    type: z.literal(name),
    sequence_number: z.int().nonnegative(),
  });
}

type EventsOf<T extends Record<string, z.ZodType>> = {
  [Name in keyof T]: { type: Name } & z.infer<T[Name]>;
}[keyof T];

/** An event about one output item, before it takes its place in the stream (`sequence_number`). */
export type OutputEvent = EventsOf<typeof OUTPUT_EVENTS>;
/** Any event of the stream, before it takes its place in it (`sequence_number`). */
export type ResponseEvent = EventsOf<typeof RESPONSE_EVENTS>;
