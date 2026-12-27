// SPDX-License-Identifier: Apache-2.0

import { platformOwnName } from "@appstrate/core/integration";
import type { AppstrateToolDefinition } from "@appstrate/mcp-transport";
import { handlerFetch, modernMcpHandler } from "@appstrate/mcp-transport/testing";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import type { createPiProxyModelBinding } from "@appstrate/runner-pi/model-binding";
import type { MessageLoopInput } from "../../../../src/services/chat-messages/loop.ts";
import {
  openMessageTools,
  type MessageToolsAccess,
  type OpenMessageToolsInput,
} from "../../../../src/services/chat-messages/open-tools.ts";
import { heldTools } from "./held-tools.ts";
import { MESSAGE, messageLargeResults } from "./turn-fixture.ts";
import { inertTurnSpaces } from "./turn-spaces.ts";

/**
 * A 2026-07-28 platform MCP server listing `tools` and answering `tools/call` with `call`; its URL
 * is distinct per use, as the chat caches a surface by URL.
 */
export function stubPlatformMcp(
  tools: Array<{ name: string; [key: string]: unknown }>,
  call: (params: { name: string; arguments: Record<string, unknown> }) => unknown = () => ({}),
): { url: string; fetch: typeof fetch } {
  const handler = modernMcpHandler({
    tools: tools.map((descriptor): AppstrateToolDefinition => ({
      descriptor: descriptor as AppstrateToolDefinition["descriptor"],
      handler: async (args) =>
        call({ name: descriptor.name, arguments: args }) as Awaited<
          ReturnType<AppstrateToolDefinition["handler"]>
        >,
    })),
  });
  return {
    url: `http://127.0.0.1:1/api/mcp/o/org_stub_${crypto.randomUUID()}`,
    fetch: handlerFetch(handler),
  };
}

/** The slice of a Pi session a loop drives, for a session that misbehaves on demand. */
export interface StubPiSession {
  agent: {
    finishTurn?: (turn: { toolResults: readonly { toolCallId: string }[] }) => unknown;
  };
  setActiveToolsByName(toolNames: string[]): void;
  prompt(message: string): Promise<unknown>;
  subscribe(listener: (event: unknown) => void): () => void;
  abort(): Promise<void>;
  dispose(): void;
}

export type OrgModel = Parameters<typeof createPiProxyModelBinding>[0]["model"];

/** A model of the organization, which the llm-proxy serves. */
export const orgModel = (): OrgModel => ({
  id: "preset_live",
  modelId: "upstream-model-must-stay-behind-proxy",
  apiShape: "openai-completions",
  piProvider: "openai",
  dialect: null,
  input: ["text"],
  contextWindow: 128_000,
  maxTokens: 4_096,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
});

/** The live side of a message nobody watches. */
export const NOT_STREAMED: MessageLoopInput["sink"]["live"] = {
  delta: () => {},
  storeMessage: (entry, store) => store(entry),
};

/** The message "dis bonjour" of a new conversation, with nothing to stop it; `over` is what its test is about. */
export const messageLoopInput = async (
  over: Partial<Omit<MessageLoopInput, "tools">> &
    Pick<MessageLoopInput, "modelBinding" | "sink"> & {
      tools: Pick<MessageToolsAccess, "url" | "fetch"> & Partial<MessageToolsAccess>;
    },
): Promise<MessageLoopInput> => ({
  presetId: "preset_live",
  modelLabel: "Live Preset",
  orgId: "org_live",
  userId: "user_live",
  chatSessionId: "chs_live",
  runId: "run_live",
  model: {
    aliased: false,
    aliasId: "preset_live",
    modelId: "live-model",
    cost: orgModel().cost ?? null,
  },
  history: [],
  byRunningModel: () => false,
  prompt: {
    id: "1",
    turn_id: "trn_1",
    kind: "message",
    role: "user",
    parts: [{ type: "text", content: "dis bonjour" }],
  },
  readAttachment: async () => null,
  system: "You are a helpful assistant.",
  shownSkills: new Set(),
  readsSkills: true,
  generation: {},
  abortSignal: new AbortController().signal,
  ...over,
  tools: {
    ...(await heldTools()),
    headers: {},
    organization: inertTurnSpaces(),
    ...over.tools,
  },
});

/** A tool as Pi registers it. */
interface RegisteredTool<Result> {
  name: string;
  description: string;
  parameters: { properties?: Record<string, unknown> };
  execute: (toolCallId: string, params: unknown, signal?: AbortSignal) => Promise<Result>;
}

/** The tools of a message, as Pi registers them, found by the name their server gives them; `over` is what its test is about. */
export async function platformToolsOf<Result = { content: Array<{ type: "text"; text: string }> }>(
  over: Partial<OpenMessageToolsInput> & Pick<OpenMessageToolsInput, "url" | "fetch">,
) {
  const built = await openMessageTools({
    ...(await heldTools()),
    headers: {},
    organization: inertTurnSpaces(),
    fileDelivery: { image: false, pdf: false },
    largeResults: messageLargeResults(),
    signal: new AbortController().signal,
    onRequiredFailure: () => {},
    turnBudget: { deadlineAt: Date.now() + 10 * 60_000, stepCount: () => 0, runId: MESSAGE },
    ...over,
  });
  const tools: RegisteredTool<Result>[] = [];
  const pi = {
    registerTool: (tool: RegisteredTool<Result>) => tools.push(tool),
  } as unknown as ExtensionAPI;
  for (const factory of built.extensionFactories) factory(pi);
  return {
    ...built,
    tools,
    tool: (name: string) => tools.find((tool) => platformOwnName(tool.name) === name)!,
  };
}
