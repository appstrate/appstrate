// SPDX-License-Identifier: Apache-2.0

/**
 * Static markup of a connect card's tree, rendered as the assistant message of a
 * thread, inside the providers it reads in the chat.
 */

import type * as React from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AssistantRuntimeProvider, ThreadPrimitive } from "@assistant-ui/react";
import { useAISDKRuntime } from "@assistant-ui/react-ai-sdk";

import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";

type ChatHelpers = Parameters<typeof useAISDKRuntime>[0];
export type ThreadMessage = ChatHelpers["messages"][number];

export const textMessage = (
  id: string,
  role: ThreadMessage["role"],
  value: string,
): ThreadMessage => ({ id, role, parts: [{ type: "text", text: value }] });

const noop = async () => {};
const host = testHost({ can: () => false });

function Thread({ node, after }: { node: React.ReactNode; after: ThreadMessage[] }) {
  const runtime = useAISDKRuntime({
    id: "chat_1",
    messages: [
      textMessage("msg_user", "user", "Bonjour"),
      textMessage("msg_offer", "assistant", ""),
      ...after,
    ],
    status: "ready",
    setMessages: () => {},
    sendMessage: noop,
    regenerate: noop,
    stop: noop,
    resumeStream: noop,
    addToolResult: noop,
    addToolOutput: noop,
    addToolApprovalResponse: noop,
    clearError: () => {},
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Messages
        components={{ UserMessage: () => null, AssistantMessage: () => node }}
      />
    </AssistantRuntimeProvider>
  );
}

/** `node` as the thread's assistant message, with `after` following it. */
export function renderConnectCard(node: React.ReactNode, after: ThreadMessage[] = []): string {
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={host}>
        <Thread node={node} after={after} />
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}
