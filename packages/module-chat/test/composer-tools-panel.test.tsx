// SPDX-License-Identifier: Apache-2.0

/** The tools panel's link to the assistant's settings, mounted for real: pressing it closes the panel. */

import { afterEach, describe, expect, it } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ComposerPanelProvider, useComposerPanel } from "../src/ui/composer-panel.ts";
import { ComposerToolsPanel } from "../src/ui/composer-tools-panel.tsx";
import { ConversationScopeProvider } from "../src/ui/conversation-scope.ts";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import { conversationScope, testHost } from "./test-host.ts";

const container = installPlainDocument();
let root: Root | undefined;
afterEach(() => act(() => root?.unmount()));

function Runtime({ children }: { children: ReactNode }) {
  const runtime = useLocalRuntime({ run: async () => ({ content: [] }) });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}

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
              <Runtime>
                <ComposerPanelProvider>
                  <Panel />
                </ComposerPanelProvider>
              </Runtime>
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
