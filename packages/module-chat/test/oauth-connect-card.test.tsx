// SPDX-License-Identifier: Apache-2.0

/**
 * The connect card's states that a first render decides, inside the real assistant-ui runtime (the
 * card reads its own message and the turns after it). SSR only, like `reasoning-group.test.tsx`.
 *
 * - #1830: a started run's offer is minted at launch but its card shows when the run ends, by
 *   which time the link may have lapsed. An expired card says so and offers no button.
 * - An offer is taken once a resume turn for its package follows it, and by nothing else: one more
 *   connection to an integration already connected keeps its button.
 */

import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AssistantRuntimeProvider, ThreadPrimitive } from "@assistant-ui/react";
import { useAISDKRuntime } from "@assistant-ui/react-ai-sdk";

import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { encodeResume } from "../src/ui/auth-offer.ts";
import { testHost } from "./test-host.ts";
import { OAuthConnectCard } from "../src/ui/oauth-connect-card.tsx";

type ChatHelpers = Parameters<typeof useAISDKRuntime>[0];
type Message = ChatHelpers["messages"][number];

const GMAIL = "@appstrate/gmail";
const noop = async () => {};
const host = testHost({ can: () => false });

const text = (id: string, role: Message["role"], value: string): Message => ({
  id,
  role,
  parts: [{ type: "text", text: value }],
});
const resume = (packageId: string) =>
  text(`resume_${packageId}`, "user", encodeResume({ packageId }, "connected"));

/** The card of the turn's assistant message, with `after` following it in the thread. */
function render({ expiresAt, after = [] }: { expiresAt?: string; after?: Message[] } = {}) {
  const card = () => (
    <OAuthConnectCard
      authUrl="https://app/api/integrations/connect/start?token=t"
      packageId={GMAIL}
      runStarted
      expiresAt={expiresAt}
    />
  );
  function Thread() {
    const runtime = useAISDKRuntime({
      id: "chat_1",
      messages: [text("msg_user", "user", "Bonjour"), text("msg_offer", "assistant", ""), ...after],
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
          components={{ UserMessage: () => null, AssistantMessage: card }}
        />
      </AssistantRuntimeProvider>
    );
  }
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={host}>
        <Thread />
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}

describe("OAuthConnectCard expiry", () => {
  it("shows a lapsed link as expired, with no connect button", () => {
    const html = render({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(html).toContain("connect.expired");
    expect(html).not.toContain("<button");
  });

  it("keeps the connect button while the link is live, or when its expiry is unknown", () => {
    for (const expiresAt of [new Date(Date.now() + 60_000).toISOString(), undefined]) {
      const html = render({ expiresAt });
      expect(html).toContain("connect.start");
      expect(html).not.toContain("connect.expired");
    }
  });
});

describe("OAuthConnectCard taken offer", () => {
  it("is connected, with no button, once a resume turn for its package follows it", () => {
    const html = render({ after: [resume(GMAIL)] });
    expect(html).toContain("connect.connected");
    expect(html).not.toContain("<button");
  });

  it("keeps its button after another package's resume", () => {
    const html = render({ after: [resume("@appstrate/slack")] });
    expect(html).toContain("connect.start");
    expect(html).not.toContain("connect.connected");
  });
});
