// SPDX-License-Identifier: Apache-2.0

/**
 * The conversation list shows the spaces each conversation touched (through the host's rendering),
 * under every filter: a conversation can have touched other spaces than the selected one. Every
 * row, a writer's as a reader's, closes its title's line with their tiles.
 */

import { describe, expect, it } from "bun:test";
import type { ComponentProps } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import { ChatConversationList } from "../src/ui/thread-list.tsx";
import { ChatTransportProvider } from "../src/ui/runtime-context.ts";
import {
  sessionsQueryKey,
  type ListedConversation,
  type SessionsCache,
  type SessionSummary,
} from "../src/ui/sessions.ts";
import { transportOf } from "./fake-request.ts";
import { agentConversations, namedRow, sessionRow } from "./test-host.ts";

const sessions: ListedConversation[] = [
  sessionRow({ id: "chs_1", spaceId: null, space_ids: ["spc_a"] }),
  sessionRow({ id: "chs_2", spaceId: null, space_ids: ["spc_a", "spc_b"] }),
  sessionRow({ id: "chs_3", spaceId: null, space_ids: [] }),
];

/** The list under `filter` (`null`: « Tous les espaces »), seeded with `rows`, for a writer or a reader. */
function render(
  filter: string | null,
  { write = true, rows = sessions, conversations = agentConversations } = {},
): string {
  const transport = transportOf(() => ({ "X-Org-Id": "org_1" }), filter);
  const qc = new QueryClient();
  qc.setQueryData<SessionsCache>(sessionsQueryKey("org_1", filter), {
    pages: [{ data: rows, hasMore: false }],
    pageParams: [undefined],
  });
  return renderToString(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <SidebarProvider>
          <ChatTransportProvider value={transport}>
            <ChatConversationList
              activeId={null}
              agentConversations={conversations}
              RenameModal={() => null}
              t={(key) => key}
              can={(permission) => write || permission !== "chat:write"}
              renderSpaces={(ids, options) => (
                <i
                  data-spaces={ids.join(",")}
                  data-tiles-only={options?.tilesOnly ? "" : undefined}
                >
                  spaces
                </i>
              )}
            />
          </ChatTransportProvider>
        </SidebarProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const MODES = [
  ["in « Tous les espaces »", null],
  ["under a selected space", "spc_a"],
] as const;

describe("a conversation row's status", () => {
  const status = (over: Partial<SessionSummary>) => {
    const html = render(null, { rows: [sessionRow(over)] });
    return (["generating", "unread"] as const)
      .filter((key) => html.includes(`aria-label="threads.${key}"`))
      .map(String)
      .concat(html.match(/data-testid="chat-session-agents".*?<\/svg>(\d+)/)?.[1] ?? []);
  };

  it("counts the agents that go once no turn does, beside an unread reply", () => {
    expect(status({})).toEqual([]);
    expect(status({ active_runs: 3 })).toEqual(["3"]);
    expect(status({ active_runs: 3, unread: true })).toEqual(["unread", "3"]);
    expect(status({ active_runs: 3, generating: true })).toEqual(["generating"]);
  });
});

for (const [who, write] of [
  ["a writer's", true],
  ["a reader's", false],
] as const) {
  describe(`${who} conversation row`, () => {
    for (const [mode, filter] of MODES) {
      it(`closes the title's line with the tiles of every space it touched ${mode}`, () => {
        const html = render(filter, { write });
        expect(html).toContain('data-spaces="spc_a" data-tiles-only=""');
        expect(html).toContain('data-spaces="spc_a,spc_b" data-tiles-only=""');
      });
    }

    it("draws no names line, and no tiles for a conversation that touched no space", () => {
      const html = render("spc_a", { write });
      expect(html).not.toContain('data-testid="chat-session-spaces"');
      // Two rows touched a space, none skipped for being the filter's own; the third has none.
      expect(html.match(/data-testid="chat-session-space-tiles"/g)).toHaveLength(2);
      expect(html).not.toContain("common:overview.title");
    });
  });
}

describe("the row of a conversation with an agent", () => {
  const html = render(null, {
    rows: [
      sessionRow({ title: "Budget" }),
      namedRow({ spaceId: "spc_b", unread: true }),
      namedRow({ id: "chs_10", title: null, runNumber: 12, generating: true }),
      namedRow({
        id: "chs_11",
        title: "Orpheline",
        agent: { packageId: null, display_name: null, icon: null, color: null },
      }),
    ],
  });
  const [assistant, named, unnamed, orphan] = html.split('data-sidebar="menu-item"').slice(-4) as [
    string,
    string,
    string,
    string,
  ];

  it("stands among those with the assistant, in the order served", () => {
    expect(assistant).toContain("Budget");
    expect(named).toContain("Contrat Dupont");
    expect(unnamed).toContain("run 12");
    expect(orphan).toContain("Orpheline");
  });

  it("leads with its agent's tile, which one with the assistant has not", () => {
    expect(named).toContain("bg-identity-");
    expect(orphan).toContain("lucide-bot");
    expect(assistant).not.toMatch(/bg-identity-|lucide-bot/);
  });

  it("closes with the tile of its space, then its state", () => {
    expect(named).toContain('data-spaces="spc_b" data-tiles-only=""');
    expect(named).toContain('aria-label="threads.unread"');
    expect(unnamed).toContain('aria-label="threads.generating"');
    expect(orphan).not.toMatch(/threads\.(unread|generating)/);
  });

  it("has its host's « … », for a reader of the chat too", () => {
    const Menu = ({ conversation, active }: ComponentProps<typeof agentConversations.Menu>) => (
      <b data-menu-of={conversation.id} data-active={active} />
    );
    for (const write of [true, false]) {
      const list = render(null, {
        write,
        rows: [sessionRow(), namedRow()],
        conversations: { ...agentConversations, Menu },
      });
      expect(list.match(/data-menu-of="[^"]*" data-active="false"/g)).toEqual([
        'data-menu-of="chs_9" data-active="false"',
      ]);
    }
  });
});
