// SPDX-License-Identifier: Apache-2.0

/**
 * The conversation list, held to the caller's grants: a reader (`chat:read`
 * only) cannot send, and a new conversation IS its first message — so the list
 * offers them none.
 */

import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";

import { ChatConversationList, type AssistantEntry } from "../src/ui/thread-list.tsx";
import { ChatTransportProvider } from "../src/ui/runtime-context.ts";
import { sessionsQueryKey, type SessionsCache } from "../src/ui/sessions.ts";
import { transportOf } from "./fake-request.ts";

const transport = transportOf(() => ({ "X-Org-Id": "org_1", "X-Space-Id": "spc_a" }));

// The list is the shell's navigation, mounted outside `ChatPage`: `t` and `can`
// arrive as props, and it renders into the host's sidebar.
function render(granted: string[], hasMore = false, assistant?: AssistantEntry): string {
  const qc = new QueryClient();
  qc.setQueryData<SessionsCache>(sessionsQueryKey("org_1", "spc_a"), {
    pages: [
      {
        data: [
          {
            id: "chs_1",
            title: "Budget",
            unread: false,
            generating: false,
            active_runs: 0,
            model_id: null,
            generation: null,
            updatedAt: "",
            spaceId: "spc_a",
            restricted: false,
            space_ids: ["spc_a"],
          },
          {
            id: "chs_2",
            title: null,
            unread: false,
            generating: false,
            active_runs: 0,
            model_id: null,
            generation: null,
            updatedAt: "",
            spaceId: "spc_a",
            restricted: false,
            space_ids: ["spc_a"],
          },
        ],
        hasMore,
      },
    ],
    pageParams: [undefined],
  });
  return renderToString(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SidebarProvider>
          <ChatTransportProvider value={transport}>
            <ChatConversationList
              activeId={null}
              t={(key) => key}
              can={(permission) => granted.includes(permission)}
              renderSpaces={(ids) => ids.join(", ")}
              assistant={assistant}
            />
          </ChatTransportProvider>
        </SidebarProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe("the conversation list", () => {
  it("offers a new conversation to a caller who can write", () => {
    const html = render(["chat:read", "chat:write"]);
    expect(html).toContain("<span>threads.new</span>");
    expect(html).toContain('aria-label="threads.actions.openFor"');
  });

  it("offers a reader no new conversation, and rows naming their spaces alone", () => {
    const html = render(["chat:read"]);
    expect(html).toContain("Budget");
    expect(html).not.toContain("<span>threads.new</span>");
    expect(html).not.toContain('aria-label="threads.actions.openFor"');
    expect(html).toContain('aria-label="threads.actions.spacesFor"');
  });

  it("loads more with a plain button, which leaves the phone's drawer open", () => {
    // A menu row closes the drawer on click (packages/ui `SidebarMenuButton`).
    const html = render(["chat:read"], true);
    const showMore = html.match(/<button[^>]*>threads\.showMore<\/button>/)?.[0];
    expect(showMore).toBeDefined();
    expect(showMore).not.toContain('data-sidebar="menu-button"');
  });

  it("leads to the assistant's page, or says why it does not", () => {
    const writes = ["chat:read", "chat:write"];
    const html = render(writes, false, {
      link: <a href="/assistant" aria-current="page" />,
      active: true,
    });
    expect(html).toMatch(/<a[^>]*href="\/assistant"[^>]*>.*assistant\.title/s);
    const withheld = render(writes, false, { withheld: "Hidden during a preview" });
    expect(withheld).toContain("Hidden during a preview");
    for (const none of [withheld, render(writes)]) expect(none).not.toContain("assistant.title");
  });
});
