// SPDX-License-Identifier: Apache-2.0

/** What a run sends so that a later session of the same conversation finds its prompt cached. */

import { describe, expect, it } from "bun:test";
import { unsafeSchema, type ExtensionFactory } from "../src/pi-sdk.ts";
import { runAgainstStub, stubGatewayModel, toolCallTurn } from "./helpers.ts";

const echo: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "echo",
    label: "echo",
    description: "Echoes.",
    parameters: unsafeSchema<Record<string, never>>({ type: "object", properties: {} }),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  });
};

describe("a run's requests", () => {
  it("carry a call's arguments in one key order, whatever the model wrote", async () => {
    const { requests } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      respond: (request) =>
        request.body.includes('"role":"tool"')
          ? new Response("stop", { status: 400 })
          : toolCallTurn({ name: "echo", args: { zeta: { b: 1, a: 2 }, alpha: 3 } }),
      runner: { noWorkspace: true, extensionFactories: [echo], modelRetry: false },
    });
    const { messages } = JSON.parse(requests[1]!.body) as {
      messages: Array<{ tool_calls?: Array<{ function: { arguments: string } }> }>;
    };
    const call = messages.flatMap((message) => message.tool_calls ?? [])[0];
    expect(call?.function.arguments).toBe('{"alpha":3,"zeta":{"a":2,"b":1}}');
  });

  const firstRequest = async (api: Parameters<typeof stubGatewayModel>[0], sessionId?: string) => {
    const { requests } = await runAgainstStub({
      model: stubGatewayModel(api),
      runner: { modelRetry: false, ...(sessionId ? { sessionId } : {}) },
    });
    const { body, headers } = requests[0]!;
    const { prompt_cache_key: cacheKey } = JSON.parse(body) as { prompt_cache_key?: string };
    return { cacheKey, sent: `${JSON.stringify([...headers])}${body}` };
  };

  it("name the session the caller gave as the provider's cache key, and else one of their own", async () => {
    const cacheKey = async (sessionId?: string) =>
      (await firstRequest("openai-responses", sessionId)).cacheKey;
    expect(await cacheKey("conversation-1")).toBe("conversation-1");
    const unnamed = await Promise.all([cacheKey(), cacheKey()]);
    expect(unnamed[0]).toBeString();
    expect(unnamed[0]).not.toBe(unnamed[1]);
  });

  for (const api of ["anthropic-messages", "openai-completions"] as const) {
    it(`say nothing of the session on ${api}, whose cache is found by the prefix alone`, async () => {
      expect((await firstRequest(api, "conversation-1")).sent).not.toContain("conversation-1");
    });
  }
});
