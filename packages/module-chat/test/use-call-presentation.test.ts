// SPDX-License-Identifier: Apache-2.0

/**
 * The thread reads a call's stored outcome off the AI SDK message behind the assistant-ui one:
 * assistant-ui's `tool-call` part drops `resultProviderMetadata`.
 */

import { describe, expect, it } from "bun:test";
import type { UIMessage } from "ai";
import { bindExternalStoreMessage, type ThreadMessage } from "@assistant-ui/react";
import { resultMetadataOf } from "../src/ui/use-call-presentation.ts";

describe("resultMetadataOf", () => {
  it("reads each settled call's stored metadata, by call id, a failure's included", () => {
    const ok = { appstrate: { actedSpaceIds: ["spc_a"] } };
    const failed = { appstrate: { presentation: { call: "proxied_request" } } };
    const source = {
      id: "m1",
      role: "assistant",
      parts: [
        { type: "text", text: "Voilà." },
        {
          type: "tool-search",
          toolCallId: "c1",
          state: "output-available",
          input: {},
          output: {},
          resultProviderMetadata: ok,
        },
        {
          type: "dynamic-tool",
          toolName: "call_integration_tool",
          toolCallId: "c2",
          state: "output-error",
          input: {},
          errorText: "403",
          resultProviderMetadata: failed,
        },
        { type: "tool-search", toolCallId: "c3", state: "input-available", input: {} },
      ],
    } as unknown as UIMessage;
    const message = { id: "m1", role: "assistant", content: [] } as unknown as ThreadMessage;
    bindExternalStoreMessage(message, source);

    expect([...resultMetadataOf(message)]).toEqual([
      ["c1", ok],
      ["c2", failed],
    ]);
  });
});
