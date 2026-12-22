// SPDX-License-Identifier: Apache-2.0

/** « Niveau » on the runs page and in an agent's tab: what each asks, and the sub-runs a filter also matches. */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { AgentRunsTab } = await import("../../components/package-detail/agent-tabs.tsx");
const { ScopedRunList } = await import("../../components/scoped-run-list.tsx");
const { makeRun } = await import("../../test/run-fixture.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { RunsPage } = await import("../runs-page.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const READS = ["agents:read", "runs:read", "runs:read-all", "schedules:read"];

type Asked = { level?: string; limit: number; status?: string; user?: string; unread?: boolean };

/** `total` answers the read of matching sub-runs, once its key is known from a first render. */
function show(node: ReactElement, search = "", total?: number) {
  const client = () => {
    const queryClient = memberSpaceClient([testSpace("spc_a", READS)]);
    queryClient.setQueryData(["agents", "org_1", "spc_a"], []);
    return queryClient;
  };
  const draw = (queryClient: QueryClient) =>
    renderInSpace(node, { spanning: false, queryClient, rest: "runs", search });
  const lists = (queryClient: QueryClient) =>
    queryClient
      .getQueryCache()
      .findAll({ queryKey: ["paginated-runs"] })
      .filter((query) => (query.options as { enabled?: unknown }).enabled !== false);
  const read = (key: readonly unknown[]) => key[3] as Asked;
  /** The page header counts the unread runs of every level, whatever the list shows. */
  const isUnreadCount = ({ level, limit }: Asked) => level === undefined && limit === 1;

  const first = client();
  let html = draw(first);
  const asked = lists(first)
    .map((query) => read(query.queryKey))
    .filter((asked) => !isUnreadCount(asked));
  if (total !== undefined) {
    const answered = client();
    for (const { queryKey } of lists(first)) {
      const sub = read(queryKey).level === "sub";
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

  it("says nothing when none matches", () => {
    expect(show(<RunsPage />, "?status=failed", 0).html).not.toContain("Les afficher");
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

describe("a schedule's history", () => {
  it("has no level: its runs are roots", () => {
    const { html, asked } = show(
      <ScopedRunList scope={{ scheduleId: "sch_1" }} emptyState={null} />,
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]!.level).toBeUndefined();
    expect(html).not.toContain("Niveau");
  });
});
