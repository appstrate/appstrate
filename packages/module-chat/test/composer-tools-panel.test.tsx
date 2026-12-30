// SPDX-License-Identifier: Apache-2.0

/** The tools panel's link to the assistant's settings, mounted for real: pressing it closes the panel. */

import { afterEach, describe, expect, it } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ComposerPanelProvider, useComposerPanel } from "../src/ui/composer-panel.ts";
import { ComposerToolsPanel } from "../src/ui/composer-tools-panel.tsx";
import { ConversationScopeProvider } from "../src/ui/conversation-scope.ts";
import { createMessageQueue } from "../src/ui/message-queue.ts";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { ThreadDraftProvider } from "../src/ui/thread-draft-provider.tsx";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import { conversationScope, testHost } from "./test-host.ts";
import { ThreadRuntime } from "./thread-fixture.tsx";

const container = installPlainDocument();
let root: Root | undefined;
afterEach(() => act(() => root?.unmount()));

describe("the tools panel's link to the assistant's settings", () => {
  it("follows the host's own link, and closes the panel", () => {
    let panel!: ReturnType<typeof useComposerPanel>;
    const followed: string[] = [];
    let press: (event: object) => void = () => {};
    /** The host's router link. */
    function HostLink(props: { onClick?: (event: object) => void; children?: ReactNode }) {
      press = (event) => {
        props.onClick?.(event);
        followed.push("/assistant");
      };
      return <a href="/assistant">{props.children}</a>;
    }
    function Panel() {
      panel = useComposerPanel();
      return panel.open ? <ComposerToolsPanel /> : null;
    }
    const at = container();
    root = createRoot(at);
    act(() =>
      root!.render(
        <QueryClientProvider client={new QueryClient()}>
          <ChatHostProvider value={testHost({ assistantSettings: <HostLink /> })}>
            <ConversationScopeProvider value={conversationScope()}>
              <ThreadRuntime messages={[]}>
                <ThreadDraftProvider draftKey="new" queue={createMessageQueue()}>
                  <ComposerPanelProvider>
                    <Panel />
                  </ComposerPanelProvider>
                </ThreadDraftProvider>
              </ThreadRuntime>
            </ConversationScopeProvider>
          </ChatHostProvider>
        </QueryClientProvider>,
      ),
    );
    act(() => panel.openAt("tools"));
    expect(at.textContent).toContain("composer.assistantSettings");
    act(() => press({ nativeEvent: {} }));
    expect(followed).toEqual(["/assistant"]);
    expect(panel.open).toBe(false);
  });
});
