// SPDX-License-Identifier: Apache-2.0

/** « Niveau » and « Mode » on the runs page and in an agent's tab: what each asks, and the sub-runs a filter also matches. */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { AgentRunsTab } = await import("../../components/package-detail/agent-tabs.tsx");
const { ScopedRunList } = await import("../../components/scoped-run-list.tsx");
const { libraryItem } = await import("../../test/library-item.ts");
const { makeRun } = await import("../../test/run-fixture.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { RunsPage } = await import("../runs-page.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const LIBRARY = ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }];
const READS = ["agents:read", "runs:read", "runs:read-all", "schedules:read"];

type Asked = {
  level?: string;
  limit: number;
  spaceKind?: string;
  status?: string;
  user?: string;
  messages?: boolean;
  unread?: boolean;
  inConversation?: boolean;
  fold?: string;
};

/**
 * `total` answers the read of matching sub-runs (`"failed"`: it does not), once its key is known
 * from a first render. `spanning`: « Tous les espaces », a personal space among them.
 */
function show(
  node: ReactElement,
  search = "",
  total?: number | "failed",
  { spanning = false, writes = false }: { spanning?: boolean; writes?: boolean } = {},
) {
  const client = () => {
    const queryClient = memberSpaceClient([
      testSpace("spc_a", writes ? [...READS, "chat:write", "chat:read", "mcp:read"] : READS),
      ...(spanning ? [{ ...testSpace("spc_b", READS), personal: true }] : []),
    ]);
    queryClient.setQueryData(["agents", "org_1", "spc_a"], []);
    queryClient.setQueryData(LIBRARY, {
      packages: {
        agent: [
          libraryItem({ id: "@acme/mine", type: "agent", is_assistant: true }),
          libraryItem({ id: "@acme/reporter", type: "agent" }),
        ],
      },
    });
    return queryClient;
  };
  const draw = (queryClient: QueryClient) =>
    renderInSpace(node, { spanning, readSpace: false, queryClient, rest: "runs", search });
  const lists = (queryClient: QueryClient) =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey: ["paginated-runs"] })
      .filter((query) => (query.options as { enabled?: unknown }).enabled !== false);
  const read = (key: readonly unknown[]) => key[3] as Asked;
  /** The page header counts the unread runs of every level, whatever the list shows. */
  const isUnreadCount = ({ level, limit, unread }: Asked) =>
    level === undefined && limit === 1 && unread === true;

  const first = client();
  let html = draw(first);
  const asked = lists(first)
    .map((query) => read(query.queryKey))
    .filter((asked) => !isUnreadCount(asked));
  if (total !== undefined) {
    const answered = client();
    for (const { queryKey } of lists(first)) {
      const sub = read(queryKey).level === "sub";
      if (sub && total === "failed") {
        answered.setQueryDefaults(queryKey, { retryOnMount: false });
        answered
          .getQueryCache()
          .build(answered, { queryKey })
          .setState({ status: "error", fetchStatus: "idle", error: new Error("boom") });
        continue;
      }
      answered.setQueryData(queryKey, {
        pages: [
          { object: "list", hasMore: false, data: sub ? [makeRun()] : [], total: sub ? total : 0 },
        ],
        pageParams: [undefined],
      });
    }
    html = draw(answered);
  }
  return { html, asked };
}

describe("the runs page", () => {
  it("lists the roots, and says so without calling it a filter of the reader", () => {
    const { html, asked } = show(<RunsPage />);
    expect(asked).toMatchObject([{ level: "root", limit: 25 }]);
    expect(html).toContain("Racines");
    expect(html).not.toContain("Réinitialiser");
  });

  it("lists every level when the address says so", () => {
    const { html, asked } = show(<RunsPage />, "?level=all&status=failed");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.level).toBeUndefined();
    expect(html).toContain("Tous");
  });

  it("asks how many sub-runs a filter also matches, with the filters it does not ask for", () => {
    for (const search of ["?status=failed", "?q=rap", "?kind=inline", "?period=7d"]) {
      const { asked } = show(<RunsPage />, `${search}&user=me&read=unread`);
      expect(asked).toMatchObject([
        { level: "root", limit: 25 },
        { level: "sub", limit: 1, user: "me", unread: true },
      ]);
    }
    expect(show(<RunsPage />, "?agent=@acme/reporter").asked).toHaveLength(2);
  });

  it("asks nothing when only « Mes runs » or unread narrows it", () => {
    expect(show(<RunsPage />, "?user=me&read=unread").asked).toHaveLength(1);
  });

  it("offers them above the table, over the empty state too", () => {
    const { html } = show(<RunsPage />, "?status=failed", 3);
    expect(html).toContain("3 sous-runs correspondent aussi.");
    expect(html.indexOf("Les afficher")).toBeGreaterThan(-1);
    expect(html.indexOf("Les afficher")).toBeLessThan(
      html.indexOf("Aucun run ne correspond à ces filtres"),
    );
  });

  it("says that sub-runs may match when they could not be counted", () => {
    const { html } = show(<RunsPage />, "?status=failed", "failed");
    expect(html).toContain("Des sous-runs peuvent aussi correspondre.");
    expect(html).toContain("Les afficher");
  });

  it("asks for one mode, and how many sub-runs are of it too, a conversation of them not folded", () => {
    for (const [search, inConversation] of [
      ["?mode=conversation", true],
      ["?mode=task", false],
    ] as const) {
      const { asked, html } = show(<RunsPage />, search, 2);
      expect(asked).toMatchObject([
        { level: "root", limit: 25, inConversation, fold: "conversation" },
        { level: "sub", limit: 1, inConversation, fold: undefined },
      ]);
      expect(html).toContain("2 sous-runs correspondent aussi.");
      expect(html).toContain("Aucun run ne correspond à ces filtres");
    }
  });

  it("leaves the mode out of the request on « Tout », and apart from the kind of agent", () => {
    const { asked, html } = show(<RunsPage />);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.inConversation).toBeUndefined();
    expect(html).toContain(">Mode");
    expect(html).toContain(">Type");
  });

  it("lists the runs of every space in « Tous les espaces », the team's alone on demand", () => {
    const across = (search: string) => show(<RunsPage />, search, undefined, { spanning: true });
    const { html, asked } = across("");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.spaceKind).toBeUndefined();
    expect(html).not.toContain("Réinitialiser");

    const team = across("?space=team");
    expect(team.asked[0]).toMatchObject({ level: "root", limit: 25, spaceKind: "team" });
    expect(team.html).toContain("Espaces d'équipe");
    expect(team.html).toContain("Réinitialiser");
  });

  it("says nothing when none matches", () => {
    expect(show(<RunsPage />, "?status=failed", 0).html).not.toContain("Les afficher");
  });
});

describe("the messages of the chat", () => {
  it("are listed on demand, for who writes in the chat", () => {
    const shown = show(<RunsPage />, "?messages=shown", undefined, { writes: true });
    expect(shown.asked[0]!.messages).toBe(true);
    expect(shown.html).toContain("Messages du chat");
    expect(show(<RunsPage />, "", undefined, { writes: true }).asked[0]!.messages).toBeUndefined();

    const reader = show(<RunsPage />, "?messages=shown");
    expect(reader.asked[0]!.messages).toBeUndefined();
    expect(reader.html).not.toContain("Messages du chat");
  });

  it("are offered in the tab of the reader's assistant, and of no other agent", () => {
    const tab = (packageId: string) =>
      show(<AgentRunsTab packageId={packageId} />, "?agentRunMessages=shown", undefined, {
        writes: true,
      }).html;
    expect(tab("@acme/mine")).toContain("Messages du chat");
    expect(tab("@acme/reporter")).not.toContain("Messages du chat");
  });
});

/** The figure on « Filtres », none when nothing narrows the list. */
const filterCount = (html: string) =>
  html.match(/aria-label="Filtres"[\s\S]*?<\/button>/)![0].match(/>(\d+)</)?.[1];

describe("« Niveau » on the « Filtres » button", () => {
  it("counts when it narrows the list, a default included, and never on « Tous »", () => {
    expect(filterCount(show(<RunsPage />).html)).toBe("1");
    expect(filterCount(show(<RunsPage />, "?level=all").html)).toBeUndefined();
    const tab = <AgentRunsTab packageId="@acme/reporter" />;
    expect(filterCount(show(tab).html)).toBeUndefined();
    expect(filterCount(show(tab, "?agentRunLevel=root").html)).toBe("1");
  });
});

describe("an agent's tab", () => {
  it("lists every level at first, and the roots on demand", () => {
    const tab = <AgentRunsTab packageId="@acme/reporter" />;
    const { html, asked } = show(tab);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.level).toBeUndefined();
    expect(html).toContain("Niveau");
    expect(show(tab, "?agentRunLevel=root").asked).toMatchObject([{ level: "root" }]);
  });
});

describe("the mode of an agent's tab", () => {
  it("narrows the tab under a name of its own in the address", () => {
    const tab = <AgentRunsTab packageId="@acme/reporter" />;
    const { asked, html } = show(tab, "?agentRunMode=conversation");
    expect(asked).toMatchObject([{ inConversation: true, fold: "conversation" }]);
    expect(filterCount(html)).toBe("1");
    expect(show(tab, "?mode=conversation").asked[0]!.inConversation).toBeUndefined();
  });
});

describe("a schedule's history", () => {
  it("has no level, its runs being roots, nor a mode, and folds its conversations", () => {
    const { html, asked } = show(
      <ScopedRunList scope={{ scheduleId: "sch_1" }} emptyState={null} />,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]!.level).toBeUndefined();
    expect(asked[0]!.fold).toBe("conversation");
    expect(html).not.toContain("Niveau");
    expect(html).not.toContain(">Mode");
  });
});
