// SPDX-License-Identifier: Apache-2.0

/**
 * The resume turn a completed connection appends, through the real assistant-ui runtime (SSR): a
 * notice on the user's side, drawn as an activity line, and never the instruction the model reads.
 */

import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { AssistantRuntimeProvider, ThreadPrimitive } from "@assistant-ui/react";
import { useAISDKRuntime } from "@assistant-ui/react-ai-sdk";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { resumeInstruction } from "../src/ui/auth-offer.ts";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { UserMessage } from "../src/ui/thread.tsx";
import { testHost } from "./test-host.ts";

type ChatHelpers = Parameters<typeof useAISDKRuntime>[0];

const noop = async () => {};

function Thread({ text, metadata }: { text: string; metadata?: unknown }) {
  const runtime = useAISDKRuntime({
    id: "chat_1",
    messages: [{ id: "m1", role: "user", parts: [{ type: "text", text }], metadata }],
    status: "ready",
    error: undefined,
    setMessages: () => {},
    sendMessage: noop,
    regenerate: noop,
    stop: noop,
    resumeStream: noop,
    addToolResult: noop,
    addToolOutput: noop,
    addToolApprovalResponse: noop,
    clearError: () => {},
  } satisfies ChatHelpers);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage: () => null }} />
    </AssistantRuntimeProvider>
  );
}

function render(text: string, resume?: unknown): string {
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={testHost()}>
        <Thread text={text} metadata={resume ? { appstrate: { resume } } : undefined} />
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}

const INSTRUCTION = resumeInstruction("Notes", false);

describe("the resume turn of a completed connection", () => {
  it("is a notice on the user's side, an activity line with no surface of its own", () => {
    const html = render(INSTRUCTION, { packageId: "@acme/notes", name: "Notes" });
    expect(html).toContain("Notes");
    expect(html).toContain("connect.resumed");
    expect(html).toContain("justify-end");
    // No bubble and no pill: the line of the thread's other activity.
    expect(html).not.toContain("rounded-2xl");
    expect(html).not.toContain("rounded-full");
    // The instruction is the model's to read, never shown.
    expect(html).not.toContain(INSTRUCTION);
  });

  it("names the integration by its package when the turn carries no display name", () => {
    const html = render(INSTRUCTION, { packageId: "@acme/notes" });
    expect(html).toContain("notes");
    expect(html).not.toContain(INSTRUCTION);
  });

  it("is a plain bubble when the text merely looks like a resume, with no metadata", () => {
    const html = render("\u2063appstrate:integration-connected\u2063{}\u2063hello");
    expect(html).not.toContain("connect.resumed");
  });
});
