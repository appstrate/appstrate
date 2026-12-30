// SPDX-License-Identifier: Apache-2.0

/**
 * The open conversation's « … » trigger in the host's header: its name, its size (32 px under a
 * mouse, 44 px on touch), and which popup it opens (a menu when it holds actions — a writer's, or
 * the host's context views —, else a popover naming the spaces).
 * The popup's items are portalled and not rendered here.
 */

import { describe, expect, it } from "bun:test";
import type { ComponentProps } from "react";
import { renderToString } from "react-dom/server";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import { ChatConversationMenu } from "../src/ui/thread-list.tsx";
import {
  ChatTransportProvider,
  type ConversationContextViews,
  type RenameModal,
} from "../src/ui/runtime-context.ts";
import { transportOf } from "./fake-request.ts";
import { agentConversationRow, agentConversations, sessionRow } from "./test-host.ts";

const transport = transportOf(() => ({ "X-Org-Id": "org_1", "X-Space-Id": "spc_a" }));
const budget = sessionRow({ title: "Budget", space_ids: ["spc_a", "spc_b"] });

function render(node: React.ReactElement, qc = new QueryClient()): string {
  return renderToString(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SidebarProvider>
          <ChatTransportProvider value={transport}>{node}</ChatTransportProvider>
        </SidebarProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const writer = (permission: string) => permission === "chat:read" || permission === "chat:write";
const reader = (permission: string) => permission === "chat:read";
const renderSpaces = (ids: readonly string[]) => ids.join(", ");

const contextViews: ConversationContextViews = {
  views: [{ id: "summary", label: "Résumé", Icon: () => null }],
  open: () => {},
};

const header = (can = writer, views?: ConversationContextViews) =>
  render(
    <ChatConversationMenu
      session={budget}
      agentConversations={agentConversations}
      t={(key) => key}
      can={can}
      renderSpaces={renderSpaces}
      contextViews={views}
      RenameModal={() => null}
    />,
  );

/** The menu trigger a render holds, by its accessible name. */
const trigger = (html: string, label: string) =>
  html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0];

describe("the open conversation's « … » in the header", () => {
  it("is one menu trigger, named for the conversation's actions", () => {
    const button = trigger(header(), "threads\\.actions\\.conversation");
    expect(button).toBeDefined();
    expect(button).toContain('aria-haspopup="menu"');
    expect(button).toContain('data-testid="chat-conversation-menu"');
  });

  it("is a header icon button: 44 px on touch, 32 px under a mouse", () => {
    const button = trigger(header(), "threads\\.actions\\.conversation");
    expect(button).toContain("size-11");
    expect(button).toContain("desktop-pointer:size-8");
  });

  it("is there for a reader too, named for the spaces it opens in a popover, not an (empty) menu", () => {
    const html = header(reader);
    expect(trigger(html, "threads\\.actions\\.conversation")).toBeUndefined();
    const button = trigger(html, "threads\\.actions\\.spaces");
    expect(button).toContain('aria-haspopup="dialog"');
    expect(button).toContain('data-testid="chat-conversation-menu"');
  });

  it("is a menu for a reader too once the host lists context views: they are actions", () => {
    const button = trigger(header(reader, contextViews), "threads\\.actions\\.conversation");
    expect(button).toContain('aria-haspopup="menu"');
  });

  it("stays a popover when the host lists no context view", () => {
    const button = trigger(
      header(reader, { views: [], open: () => {} }),
      "threads\\.actions\\.spaces",
    );
    expect(button).toContain('aria-haspopup="dialog"');
  });

  it.each([
    ["the assistant", budget, { value: "Budget", placeholder: "threads.new" }],
    [
      "an agent",
      agentConversationRow({ title: null, runNumber: 12 }),
      { value: "", placeholder: "run 12" },
    ],
  ])(
    "renames one with %s in the host's dialog, and leaves a failure to the host's mutations, once",
    async (_with, session, shown) => {
      const failed: Error[] = [];
      const sent: string[] = [];
      const mutationCache = new MutationCache({ onError: (error) => void failed.push(error) });
      let dialog: ComponentProps<RenameModal> | undefined;
      const refusal = new Error("refused");
      const refusing = {
        ...transport,
        request: (path: string, init?: RequestInit) => {
          sent.push(`${init?.method} ${path} ${init?.body}`);
          return Promise.reject(refusal);
        },
      };
      render(
        <ChatTransportProvider value={refusing}>
          <ChatConversationMenu
            session={session}
            agentConversations={agentConversations}
            t={(key) => key}
            can={writer}
            renderSpaces={renderSpaces}
            RenameModal={(props) => ((dialog = props), null)}
          />
        </ChatTransportProvider>,
        new QueryClient({ mutationCache }),
      );
      expect(dialog).toMatchObject({ open: false, maxLength: 200, ...shown });
      // Rejected: the dialog stays open on it.
      await expect(dialog!.onSave("Budget 2027")).rejects.toBe(refusal);
      expect(failed).toEqual([refusal]);
      expect(sent).toEqual([
        `PATCH /api/orgs/org_1/chat/sessions/${session.id} {"title":"Budget 2027"}`,
      ]);
    },
  );
});
