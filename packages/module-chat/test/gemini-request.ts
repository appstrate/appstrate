// SPDX-License-Identifier: Apache-2.0

/** The request Pi itself sends Gemini for a conversation, captured at the HTTP transport. */

import {
  loadPiCodingAgentSdk,
  type ExtensionAPI,
  type ExtensionFactory,
  type Message,
} from "@appstrate/runner-pi";
import { piChatModelRuntimeOptions } from "@appstrate/runner-pi/model-binding";
import { getPiModel, listPiModels } from "@appstrate/runner-pi/pi-model";

export const GEMINI_API = "google-generative-ai";
/** Files nest in this one's tool results; the other takes them in a user turn. */
export const GEMINI_4 = "gemini-4-argon";
export const GEMINI_2_5 = "gemini-2.5-flash";
export const GEMINI_MODELS = listPiModels("google", GEMINI_API).map(({ id }) => id);

export type GeminiPart = Record<string, unknown>;
export interface GeminiContent {
  role: string;
  parts: GeminiPart[];
}

/** The two ways Pi hands Gemini a tool's files. */
export const GEMINI_LAYOUTS = [GEMINI_4, GEMINI_2_5];

export const user = (...parts: GeminiPart[]): GeminiContent => ({ role: "user", parts });
/** The result of a `read` call as Pi writes it, the call's id only where Pi sends one. */
export const readResult = (
  model: string,
  response: object,
  files: GeminiPart[] = [],
  id = "call_a",
): GeminiPart => ({
  functionResponse: {
    name: "read",
    response,
    ...(files.length ? { parts: files } : {}),
    ...(model === GEMINI_4 ? { id } : {}),
  },
});

export interface ReadCall {
  id?: string;
  content: Extract<Message, { role: "toolResult" }>["content"];
  isError?: boolean;
  args?: object;
}

export const userMessage = (content: Extract<Message, { role: "user" }>["content"]): Message => ({
  role: "user",
  content,
  timestamp: 0,
});

/** The step in which `modelId` made these `read` calls, then their results, in the same order. */
export function toolStep(modelId: string, ...calls: ReadCall[]): Message[] {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  return [
    {
      role: "assistant",
      content: calls.map(({ id = "call_a", args }) => ({
        type: "toolCall",
        id,
        name: "read",
        arguments: { ...args },
        thoughtSignature: "c2ln",
      })),
      api: GEMINI_API,
      provider: "google",
      model: modelId,
      usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 0,
    },
    ...calls.map(({ id = "call_a", content, isError = false }) => ({
      role: "toolResult" as const,
      toolCallId: id,
      toolName: "read",
      content,
      isError,
      timestamp: 0,
    })),
  ];
}

/** The `before_provider_request` handler of an extension, called on a payload. */
export function requestHook(extension: ExtensionFactory): (payload: unknown) => unknown {
  let hook: ((event: { payload: unknown }) => unknown) | undefined;
  extension({
    on(event: string, handler: typeof hook) {
      if (event === "before_provider_request") hook = handler;
    },
  } as unknown as ExtensionAPI);
  return (payload) => hook!({ payload }) ?? payload;
}

/**
 * Sends `messages` through Pi's Gemini adapter with `hooks` run on the payload in order, and
 * answers `refusal` as Google would. Returns the turns on the wire and the error text Pi surfaces.
 */
export async function sendToGemini(
  modelId: string,
  messages: Message[],
  hooks: ((payload: unknown) => unknown)[] = [],
  refusal: Response = Response.json({}, { status: 400 }),
): Promise<{ contents: GeminiContent[]; error: string }> {
  const { ModelRuntime } = await loadPiCodingAgentSdk();
  const runtime = await ModelRuntime.create(piChatModelRuntimeOptions());
  await runtime.setRuntimeApiKey("google", "test-key");
  let body: { contents: GeminiContent[] } | undefined;
  const transport = async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(init!.body as string) as typeof body;
    return refusal;
  };
  const answer = await runtime.completeSimple(
    getPiModel("google", modelId, GEMINI_API)!,
    { messages },
    {
      maxRetries: 0,
      // Pi puts the turn's abort signal in the payload the hooks receive.
      signal: new AbortController().signal,
      fetch: Object.assign(transport, { preconnect() {} }),
      onPayload: (payload) => hooks.reduce((value, hook) => hook(value), payload),
    },
  );
  if (!body) throw new Error(`no request sent: ${answer.errorMessage}`);
  return { contents: body.contents, error: answer.errorMessage ?? "" };
}
