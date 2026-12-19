// SPDX-License-Identifier: Apache-2.0

/**
 * Static markup of a connect card's tree, rendered as the assistant message of a
 * thread, inside the providers it reads in the chat.
 */

import type * as React from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThreadPrimitive } from "@assistant-ui/react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";

import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";
import {
  ThreadRuntime,
  assistantEntry,
  threadOf,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

const host = testHost({ can: () => false });

/** `node` as the thread's assistant message, with the entries of `after` following its turn. */
export function renderConnectCard(
  node: React.ReactNode,
  after: readonly PublicTranscriptEntry[] = [],
): string {
  const messages = threadOf([
    userEntry("e_user", "Bonjour"),
    assistantEntry("e_offer", ""),
    turnEndEntry("e_offer_end"),
    ...after,
  ]);
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={host}>
        <ThreadRuntime messages={messages}>
          <ThreadPrimitive.Messages
            components={{ UserMessage: () => null, AssistantMessage: () => node }}
          />
        </ThreadRuntime>
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}
