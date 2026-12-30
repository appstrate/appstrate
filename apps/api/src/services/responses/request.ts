// SPDX-License-Identifier: Apache-2.0

/**
 * A request of the Responses API as the launch of a saved agent: which fields the platform honours,
 * what it answers to the others, and how `model` and `input` become an agent and what it is asked.
 */

import { z } from "zod";
import { readAgentMessage, type ReportedMessage } from "@appstrate/core/agent-message";
import { isPlainObject } from "@appstrate/core/safe-json";
import { parseScopedName } from "@appstrate/core/naming";
import { ApiError, invalidRequest, parseBody } from "../../lib/errors.ts";
import { runInputSchema } from "../../lib/launch-schemas.ts";
import type { LoadedPackage } from "../../types/index.ts";
import type { ClientToolResult } from "../client-tool-results.ts";
import type { AskedOfAgent } from "../request-run-launch.ts";
import { functionToolsSchema } from "./tools.ts";

/**
 * What the platform does with a parameter it does not honour: it always behaves as one value of it
 * (`only`, the one value accepted), or it does not support it (`instead`, where to look).
 */
type ParameterRule = { only: unknown } | { instead?: string };

/** The parameters the platform honours, `null` reading as absent. */
const HONOURED_PARAMETERS = {
  model: z.string(),
  // Its items are judged one by one by `readInput`.
  input: z.union([z.string(), z.array(z.looseObject({}))]),
  previous_response_id: z.string().min(1).nullish(),
  stream: z.boolean().nullish(),
  background: z.boolean().nullish(),
  tools: functionToolsSchema.nullish(),
};

/** Every other parameter of the format. Accepted at the values its rule allows, it changes nothing. */
export const IGNORED_PARAMETERS = {
  parallel_tool_calls: { only: true },
  service_tier: { only: "auto" },
  store: { only: true },
  stream_options: { only: { include_obfuscation: false } },
  text: {
    only: { format: { type: "text" } },
    instead: "the agent's output schema gives the format",
  },
  tool_choice: { only: "auto" },
  top_logprobs: { only: 0 },
  truncation: { only: "auto" },

  access_programs: {},
  background_options: {},
  context_management: {},
  conversation: { instead: "continue a response with `previous_response_id`" },
  image: {},
  include: {},
  instructions: { instead: "the agent's prompt holds its instructions" },
  max_output_tokens: { instead: "the agent's settings hold it" },
  max_tool_calls: {},
  metadata: {},
  moderation: {},
  prompt: { instead: "name the agent in `model`" },
  prompt_cache_key: {},
  prompt_cache_options: {},
  prompt_cache_retention: {},
  reasoning: { instead: "the agent's settings hold it" },
  safety_identifier: { instead: "name the end user in the `Appstrate-User` header" },
  storage_routing: {},
  temperature: { instead: "the agent's settings hold it" },
  top_p: { instead: "the agent's settings hold it" },
  user: { instead: "name the end user in the `Appstrate-User` header" },
} satisfies Record<string, ParameterRule>;

/** What is said of `tools` that hold another type than the application's own functions. */
const OTHER_TOOLS = {
  instead: "only tools of type `function`, which the application executes; the agent holds its own",
};

/** Every parameter of a retrieve request, as its query string gives it. */
export const RETRIEVE_PARAMETERS = {
  stream: { only: "false" },
  include: {},
  include_obfuscation: { only: "false" },
  starting_after: {},
} satisfies Record<string, ParameterRule>;

/** Null, empty, or holding nothing but such values: the parameter asks for nothing. */
function asksNothing(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.values(value).every(asksNothing);
}

/** Refuse, by name, every parameter given that `rules` do not hold, or not at that value. */
export function assertSupportedParameters(
  given: Record<string, unknown>,
  rules: Record<string, ParameterRule>,
): void {
  const refused = Object.entries(given).flatMap(([name, value]) => {
    const known = Object.hasOwn(rules, name);
    if (known && asksNothing(value)) return [];
    const rule = known ? rules[name]! : {};
    if ("only" in rule && Bun.deepEquals(value, rule.only, true)) return [];
    const accepted = "only" in rule ? `only ${JSON.stringify(rule.only)} is accepted` : undefined;
    const instead = "instead" in rule ? (rule.instead as string) : undefined;
    const advice = [accepted, instead].filter(Boolean).join(", ");
    return [{ name, text: advice ? `\`${name}\` (${advice})` : `\`${name}\`` }];
  });
  const [first] = refused;
  if (!first) return;
  throw new ApiError({
    status: 400,
    code: "unsupported_parameter",
    title: "Unsupported Parameter",
    detail: `Not supported by an agent: ${refused.map(({ text }) => text).join("; ")}`,
    param: first.name,
  });
}

/** A create request: every parameter it may hold, and no other. */
export const createResponseBodySchema = z.strictObject({
  ...HONOURED_PARAMETERS,
  ...(Object.fromEntries(
    Object.keys(IGNORED_PARAMETERS).map((name) => [name, z.unknown().optional()]),
  ) as Record<keyof typeof IGNORED_PARAMETERS, z.ZodOptional<z.ZodUnknown>>),
});

const holdsOtherTools = (tools: unknown): boolean =>
  Array.isArray(tools) &&
  tools.some(
    (tool) => isPlainObject(tool) && typeof tool.type === "string" && tool.type !== "function",
  );

/** Read a create request, what it may not hold being refused by name first. */
export function parseCreateRequest(
  given: Record<string, unknown>,
): z.output<typeof createResponseBodySchema> {
  const others = Object.entries(given).filter(
    ([name, value]) =>
      !Object.hasOwn(HONOURED_PARAMETERS, name) || (name === "tools" && holdsOtherTools(value)),
  );
  assertSupportedParameters(Object.fromEntries(others), {
    ...IGNORED_PARAMETERS,
    tools: OTHER_TOOLS,
  });
  const { tools, ...rest } = given;
  return parseBody(createResponseBodySchema, asksNothing(tools) ? rest : given);
}

/** `model` names an agent, and its version when one is given: `@scope/name[@version]`. */
export function parseModel(model: string): { agentId: string; version: string | undefined } {
  const [, agentId = "", version] = /^(@[^@]+)(?:@(.+))?$/.exec(model) ?? [];
  if (!parseScopedName(agentId)) {
    throw invalidRequest(
      "`model` names a saved agent: `@scope/name` or `@scope/name@version`",
      "model",
    );
  }
  return { agentId, version };
}

export interface ConversationInput {
  /** The application's results of the calls the continued response handed over to it. */
  results: ClientToolResult[];
  /** What the caller says now: the messages that end `input`. Absent beside results alone. */
  message?: string;
  /** What was said before it. */
  earlier: ReportedMessage[];
}

/** The items a response of this API holds besides its messages, and those that answer them. */
const DROPPED_ITEMS = new Set([
  "reasoning",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "mcp_list_tools",
  "mcp_approval_request",
  "mcp_approval_response",
  "mcp_call",
  "web_search_call",
  "file_search_call",
  "code_interpreter_call",
  "image_generation_call",
  "computer_call",
  "computer_call_output",
  "tool_search_call",
  "tool_search_output",
  "local_shell_call",
  "local_shell_call_output",
  "shell_call",
  "shell_call_output",
  "apply_patch_call",
  "apply_patch_call_output",
]);

function messageText(content: unknown, param: string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) throw invalidRequest(`\`${param}\` must be a text or a list`, param);
  return content
    .map((part: unknown, position) => {
      const place = `${param}[${position}]`;
      if (isPlainObject(part)) {
        const { type, text, refusal } = part;
        if ((type === "input_text" || type === "output_text") && typeof text === "string") {
          return text;
        }
        if (type === "refusal" && typeof refusal === "string") return refusal;
        if (type === "input_image" || type === "input_file") {
          throw invalidRequest(`\`${place}\`: an agent takes text, no \`${type}\``, place);
        }
      }
      throw invalidRequest(`\`${place}\` is not a text part`, place);
    })
    .join("");
}

/** Of the {@link DROPPED_ITEMS}, those that answer the model; it wrote the others. */
const answersModel = (type: string) => type.endsWith("_output") || type === "mcp_approval_response";

/** The results `input` brings to the response it `continues`; without one, none may wait for an answer. */
function readResults(input: Record<string, unknown>[], continues: boolean): ClientToolResult[] {
  const isResult = ({ type }: Record<string, unknown>) => type === "function_call_output";
  if (!continues) {
    const lastWritten = input.findLastIndex(({ type = "message", role }) =>
      type === "message"
        ? role === "assistant"
        : typeof type === "string" && DROPPED_ITEMS.has(type) && !answersModel(type),
    );
    const waiting = input.findIndex((item, position) => position > lastWritten && isResult(item));
    if (waiting === -1) return [];
    const param = `input[${waiting}]`;
    throw invalidRequest(
      `\`${param}\`: send a \`function_call_output\` with \`previous_response_id\`, the id of the response that made the call, and in \`input\` only what is new since that response`,
      param,
    );
  }
  const firstMessage = input.findIndex(({ type = "message" }) => type === "message");
  return input.flatMap((item, position) => {
    if (!isResult(item)) return [];
    const param = `input[${position}]`;
    if (firstMessage !== -1 && position > firstMessage) {
      throw invalidRequest(
        `\`${param}\`: with \`previous_response_id\`, \`input\` holds only what is new, each \`function_call_output\` before the message`,
        param,
      );
    }
    if (typeof item.call_id !== "string" || !item.call_id) {
      throw invalidRequest(
        `\`${param}.call_id\` must be the \`call_id\` of the call it answers`,
        `${param}.call_id`,
      );
    }
    return [{ callId: item.call_id, output: messageText(item.output, `${param}.output`) }];
  });
}

/**
 * Split `input` into the results it brings to the response it `continues`, what the caller says now
 * and what was said before; other tool calls are dropped.
 */
export function readInput(
  input: string | Record<string, unknown>[],
  continues: boolean,
): ConversationInput {
  const results = typeof input === "string" ? [] : readResults(input, continues);
  const messages: ReportedMessage[] =
    typeof input === "string"
      ? [{ role: "user", content: input }]
      : input.flatMap((item, position) => {
          const param = `input[${position}]`;
          const { type = "message", role, content } = item;
          if (typeof type === "string" && DROPPED_ITEMS.has(type)) return [];
          if (type !== "message") {
            throw invalidRequest(
              `\`${param}\`: \`${String(type)}\` items are not supported`,
              param,
            );
          }
          if (role !== "user" && role !== "assistant") {
            throw invalidRequest(
              `\`${param}\`: a message is the user's or the assistant's, the agent's prompt holds the instructions`,
              `${param}.role`,
            );
          }
          return [{ role, content: messageText(content, `${param}.content`) }];
        });
  const lastAnswer = messages.findLastIndex(({ role }) => role === "assistant");
  const said = messages.slice(lastAnswer + 1);
  const earlier = messages.slice(0, lastAnswer + 1);
  if (said.length === 0) {
    if (results.length > 0) return { results, earlier };
    throw invalidRequest("`input` must end with a message of the user", "input");
  }
  return { results, message: said.map(({ content }) => content).join("\n\n"), earlier };
}

/** The JSON object `text` holds, if it holds one, read as the `input` of a launch. */
function readParameters(text: string): Record<string, unknown> | undefined {
  try {
    return runInputSchema.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/**
 * What `agent` is asked by a conversation that ends on `message`. What it declares decides, never the
 * text: an agent that takes a message is given it as it is, any other the parameters it holds.
 */
export function toAgentRequest(
  agent: LoadedPackage,
  { message, earlier }: ConversationInput,
): AskedOfAgent {
  if (message === undefined) return {};
  const input = readAgentMessage(agent.manifest) ? undefined : readParameters(message);
  return input
    ? { input, reportedHistory: earlier }
    : {
        message: { text: message },
        reportedHistory: earlier,
        sendsFiles: false,
        sendsParameters: false,
      };
}
