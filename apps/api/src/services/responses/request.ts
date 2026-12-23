// SPDX-License-Identifier: Apache-2.0

/**
 * A request of the Responses API as the launch of a saved agent: which fields the platform honours,
 * what it answers to the others, and how `model` and `input` become an agent and its input.
 */

import { z } from "zod";
import { isPlainObject } from "@appstrate/core/safe-json";
import { parseScopedName } from "@appstrate/core/naming";
import { ApiError, invalidRequest, parseBody } from "../../lib/errors.ts";
import type { LoadedPackage } from "../../types/index.ts";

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
  temperature: { instead: "the agent's settings hold it" },
  tools: { instead: "the agent holds its tools" },
  top_p: { instead: "the agent's settings hold it" },
  user: { instead: "name the end user in the `Appstrate-User` header" },
} satisfies Record<string, ParameterRule>;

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

/** Read a create request, what it may not hold being refused by name first. */
export function parseCreateRequest(
  given: Record<string, unknown>,
): z.output<typeof createResponseBodySchema> {
  const others = Object.entries(given).filter(
    ([name]) => !Object.hasOwn(HONOURED_PARAMETERS, name),
  );
  assertSupportedParameters(Object.fromEntries(others), IGNORED_PARAMETERS);
  return parseBody(createResponseBodySchema, given);
}

/** `model` names an agent, and its version when one is given: `@scope/name[@version]`. */
export function parseModel(model: unknown): { agentId: string; version: string | undefined } {
  const [, agentId = "", version] =
    typeof model === "string" ? (/^(@[^@]+)(?:@(.+))?$/.exec(model) ?? []) : [];
  if (!parseScopedName(agentId)) {
    throw invalidRequest(
      "`model` names a saved agent: `@scope/name` or `@scope/name@version`",
      "model",
    );
  }
  return { agentId, version };
}

interface Message {
  role: "user" | "assistant";
  text: string;
}

export interface ConversationInput {
  /** What the caller says now: the messages that end `input`. */
  message: string;
  /** What was said before it. */
  earlier: Message[];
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

/** Split `input` into what the caller says now and what was said before; tool calls are dropped. */
export function readInput(input: string | Record<string, unknown>[]): ConversationInput {
  const messages: Message[] =
    typeof input === "string"
      ? [{ role: "user", text: input }]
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
          return [{ role, text: messageText(content, `${param}.content`) }];
        });
  const lastAnswer = messages.findLastIndex(({ role }) => role === "assistant");
  const said = messages.slice(lastAnswer + 1);
  const message = said.map(({ text }) => text).join("\n\n");
  if (!message.trim()) throw invalidRequest("`input` must end with a message of the user", "input");
  return { message, earlier: messages.slice(0, lastAnswer + 1) };
}

/** The `history` field of an agent's input: the earlier messages, oldest first. */
export function toHistory(earlier: Message[]): { role: "user" | "assistant"; text: string }[] {
  return earlier.map(({ role, text }) => ({ role, text }));
}

/** The input of `agent` for a conversation, whose schema judges it as at any launch. */
export function toAgentInput(
  agent: LoadedPackage,
  { message, earlier }: ConversationInput,
): Record<string, unknown> {
  const fields = agent.manifest.input?.schema.properties ?? {};
  if (!Object.hasOwn(fields, "message")) {
    throw new ApiError({
      status: 400,
      code: "agent_has_no_message_input",
      title: "Agent Takes No Message",
      detail: `Agent '${agent.id}' takes no message: declare a text field named \`message\` in its input schema`,
      param: "model",
    });
  }
  if (earlier.length === 0) return { message };
  if (!Object.hasOwn(fields, "history")) {
    throw new ApiError({
      status: 400,
      code: "agent_has_no_history_input",
      title: "Agent Takes No History",
      detail: `Agent '${agent.id}' takes no earlier message: send the last message alone, continue a response with \`previous_response_id\`, or declare a list named \`history\`, of objects with \`role\` and \`text\`, in its input schema`,
      param: "input",
    });
  }
  return { message, history: toHistory(earlier) };
}
