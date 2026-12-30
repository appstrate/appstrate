// SPDX-License-Identifier: Apache-2.0

/** What a line is on every list of runs: its run and nothing of the exchange. Mounted for real over a fake API. */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { AgentListItem, EnrichedRun } from "@appstrate/shared-types";
import {
  elementsOf,
  installPlainDocument,
} from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { inAcme, nameOf } from "../../test/mount-node.tsx";
import { continuing, makeRun, makeSubRuns } from "../../test/run-fixture.ts";
import { testSpace } from "../../test/space-context.ts";

const container = installPlainDocument();
installSpaStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { ScopedRunList } = await import("../../components/scoped-run-list.tsx");
const { useUnreadRunCount } = await import("../../hooks/use-run-reads.ts");
const { DashboardPage } = await import("../dashboard.tsx");
const { RunsPage } = await import("../runs-page.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount, spies } = inAcme(container);
const SPACES = [
  testSpace("spc_a", [
    "agents:read",
    "runs:read",
    "schedules:read",
    "chat:read",
    "chat:write",
    "mcp:read",
  ]),
];

type Query = Record<string, unknown>;

/** The runs the API holds, newest first. */
let held: EnrichedRun[] = [];
let agents: AgentListItem[] = [];
/** What each list of runs was asked. */
let asked: Query[] = [];
/** What becomes of the read that orders the agents of the dashboard. */
let ordering: "answered" | "failed" | "held" = "answered";

const run = (id: string, over: Partial<EnrichedRun> = {}) =>
  makeRun({
    id,
    agent_name: id,
    spaceId: "spc_a",
    root_run_id: null,
    cost: 0.1,
    cost_pricing_status: "priced",
    unread: false,
    ...over,
  });
/** A sub-run of `root`. */
const below = (id: string, root: string) => run(id, { origin_run_id: root, root_run_id: root });
const listed = (data: unknown[]) => ({ object: "list", data, total: data.length, hasMore: false });

function runsOf(query: Query, among: (run: EnrichedRun) => boolean = () => true) {
  asked.push(query);
  const fields = (query.fields as string | undefined)?.split(",");
  const kept = held
    .filter(among)
    .filter((run) => query.level !== "root" || run.root_run_id === null)
    .filter((run) => query.level !== "sub" || run.root_run_id !== null)
    .filter((run) => !query.root_run_id || run.root_run_id === query.root_run_id)
    .filter((run) => !query.unread || run.unread);
  const page = kept
    .slice(0, query.limit as number)
    .map((run) =>
      fields
        ? Object.fromEntries(
            Object.entries(run).filter(([name]) => ["id", ...fields].includes(name)),
          )
        : run,
    );
  return { ...listed(page), total: kept.length };
}

beforeEach(() => {
  asked = [];
  agents = [];
  ordering = "answered";
  const answer = async (
    path: string,
    { params }: { params: { path?: { id: string }; query?: Query } },
  ) => {
    const query = params.query ?? {};
    if (path === "/api/runs" && query.limit === 100) {
      if (ordering === "failed") throw new ApiError("internal", "boom", 500);
      if (ordering === "held") return new Promise(() => {});
    }
    if (path === "/api/runs" || path === "/api/orgs/{orgId}/runs") return runsOf(query);
    if (path === "/api/schedules/{id}/runs") {
      return runsOf(query, (run) => run.scheduleId === params.path!.id);
    }
    if (path === "/api/agents") return listed(agents);
    if (path === "/api/library") return { packages: {} };
    return listed([]);
  };
  spies.push(
    spyOn(client, "GET").mockImplementation((async (...args: Parameters<typeof answer>) => ({
      data: await answer(...args),
    })) as never),
  );
});

type Page = Awaited<ReturnType<typeof mount>>;
const at = (rest: string) => `/o/acme/s/spc_a/${rest}`;

/** The lines of a table of runs, as read: each cell by its column. */
function linesOf(page: Page) {
  const cells = (row: HTMLElement) =>
    elementsOf(row).filter(({ tagName }) => tagName === "TD" || tagName === "TH");
  return page
    .elements()
    .filter(({ tagName }) => tagName === "TR")
    .flatMap((row) => {
      const link = elementsOf(row).find(({ tagName }) => tagName === "A");
      if (!link) return [];
      const read = (column: string) =>
        cells(row).find((cell) => cell.attributes.get("data-column") === column)?.textContent ?? "";
      return [
        {
          name: nameOf(link),
          status: read("status"),
          cost: read("cost"),
          href: link.attributes.get("href"),
        },
      ];
    });
}
const namesOf = (page: Page) => linesOf(page).map(({ name }) => name);

/** A failed run with a sub-run, then the reply that succeeded, with two of its own. */
const FIRST = run("first", {
  runNumber: 1,
  status: "failed",
  sub_runs: makeSubRuns({ cost: 0.05, cost_pricing_status: "priced", failed: 1 }),
});
const REPLY = run("reply", {
  ...continuing({ id: "first", runNumber: 1 }),
  runNumber: 2,
  cost: 0.2,
  unread: true,
  sub_runs: makeSubRuns({ total: 2, cost: 0.1, cost_pricing_status: "priced" }),
});
const SUBS = [below("of-first", "first"), below("of-reply", "reply"), below("of-reply-2", "reply")];

describe("the runs list", () => {
  it("draws a run and its reply as two lines, each with its own status, cost and page", async () => {
    held = [REPLY, FIRST, ...SUBS];
    const lines = linesOf(await mount(<RunsPage />, SPACES, at("runs")));
    expect(lines).toEqual([
      {
        name: "Run #2 (reply), 2 sous-runs",
        status: expect.stringContaining("succès"),
        cost: "0,3000\u00a0$",
        href: at("agents/@acme/reporter/runs/reply"),
      },
      {
        name: "Run #1 (first), 1 sous-run, 1 échec",
        status: expect.stringContaining("échoué"),
        cost: "0,1500\u00a0$",
        href: at("agents/@acme/reporter/runs/first"),
      },
    ]);
  });

  it("unfolds one run of an exchange and leaves the other folded", async () => {
    held = [REPLY, FIRST, ...SUBS];
    const page = await mount(<RunsPage />, SPACES, at("runs"));
    expect(namesOf(page)).toHaveLength(2);
    await page.press("Sous-runs de first");
    expect(namesOf(page)).toEqual([
      "Run #2 (reply), 2 sous-runs",
      "Run #1 (first), 1 sous-run, 1 échec",
      "Run #42 (of-first), sous-run de niveau 1",
    ]);
    await page.press("Sous-runs de first");
    await page.press("Sous-runs de reply");
    expect(namesOf(page)).toEqual([
      "Run #2 (reply), 2 sous-runs",
      "Run #42 (of-reply), sous-run de niveau 1",
      "Run #42 (of-reply-2), sous-run de niveau 1",
      "Run #1 (first), 1 sous-run, 1 échec",
    ]);
  });

  it("leads each message to the assistant to its conversation", async () => {
    const said = { message_session_id: "chs_1", message_field: "message" };
    held = [run("second", { ...continuing({ id: "opener" }), ...said }), run("opener", said)];
    const page = await mount(<RunsPage />, SPACES, `${at("runs")}?messages=shown`);
    expect(asked).toContainEqual(expect.objectContaining({ include_messages: true }));
    expect(linesOf(page).map(({ href }) => href)).toEqual([
      "/o/acme/s/all/chat/chs_1",
      "/o/acme/s/all/chat/chs_1",
    ]);
  });
});

describe("the unread badge", () => {
  it("counts what « Non lus » lists on « Tous »", async () => {
    // Two branches of one exchange, each with an unread answer.
    held = [run("other", { ...continuing({ id: "first" }), unread: true }), REPLY, FIRST, ...SUBS];
    function Badge() {
      return <output>{useUnreadRunCount()}</output>;
    }
    const badge = await mount(<Badge />, SPACES, at("runs"));
    expect(badge.text()).toBe("2");
    const [counted] = asked.splice(0);
    const page = await mount(<RunsPage />, SPACES, `${at("runs")}?level=all&read=unread`);
    expect(namesOf(page)).toHaveLength(2);
    expect(asked).toContainEqual({ ...counted, limit: 25 });
  });
});

describe("the dashboard", () => {
  const agent = (name: string) =>
    ({
      id: `@acme/${name}`,
      display_name: name,
      source: "local",
      integrations: [],
      skills: [],
    }) as unknown as AgentListItem;
  const hrefs = (page: Page, part: RegExp) =>
    page.elements().flatMap((element) => {
      const href = element.tagName === "A" ? element.attributes.get("href") : undefined;
      return part.exec(href ?? "")?.[1] ?? [];
    });
  const runRows = (page: Page) => hrefs(page, /\/runs\/([^/#?]+)$/);
  const agentCards = (page: Page) => hrefs(page, /\/agents\/@acme\/([^/#?]+)$/);

  /** An exchange that fills the recent runs, after two runs of other agents. */
  const busy = () => {
    held = [
      ...Array.from({ length: 16 }, (_, i) =>
        run(`talk_${i}`, {
          ...(i < 15 && continuing({ id: `talk_${i + 1}` })),
          packageId: "@acme/talker",
        }),
      ),
      run("later", { packageId: "@acme/later" }),
      run("earlier", { packageId: "@acme/earlier" }),
    ];
    agents = ["earlier", "idle", "later", "talker"].map(agent);
  };

  it("lists a run and its reply as two rows, and counts both on its cards", async () => {
    held = [REPLY, FIRST, ...SUBS];
    const page = await mount(<DashboardPage />, SPACES, at("dashboard"));
    expect(runRows(page)).toEqual(["reply", "first"]);
    expect(page.text()).toContain("Runs2");
    expect(page.text()).toContain("Réussite des derniers runs50\u00a0%");
  });

  it("orders its agents by their last run, past an exchange that fills the recent runs", async () => {
    busy();
    const page = await mount(<DashboardPage />, SPACES, at("dashboard"));
    expect(new Set(runRows(page).map((id) => id.split("_")[0]))).toEqual(new Set(["talk"]));
    expect([...new Set(agentCards(page))]).toEqual(["talker", "later", "earlier", "idle"]);
    expect(asked.filter(({ limit }) => limit === 15)).toHaveLength(1);
    expect(asked.filter(({ limit }) => limit === 100)).toMatchObject([
      { level: "root", fields: "packageId" },
    ]);
  });

  it("keeps the agents in the order of their list when that order cannot be read", async () => {
    busy();
    ordering = "failed";
    const page = await mount(<DashboardPage />, SPACES, at("dashboard"));
    expect([...new Set(agentCards(page))]).toEqual(["earlier", "idle", "later", "talker"]);
    expect(runRows(page)).toHaveLength(7);
  });

  it("waits for that order as for its other reads", async () => {
    busy();
    ordering = "held";
    const page = await mount(<DashboardPage />, SPACES, at("dashboard"));
    expect(page.text()).toContain("Bonjour");
    expect(runRows(page)).toEqual([]);
  });
});

describe("a schedule's history", () => {
  it("shows what a scheduled run cost and failed, without the reply it got, and unfolds its sub-runs", async () => {
    held = [REPLY, { ...FIRST, scheduleId: "sch_1" }, ...SUBS];
    const history = <ScopedRunList scope={{ scheduleId: "sch_1" }} emptyState={null} />;
    const page = await mount(history, SPACES, at("schedules/sch_1"));
    expect(linesOf(page)).toMatchObject([
      { name: "Run #1 (first), 1 sous-run, 1 échec", cost: "0,1500\u00a0$" },
    ]);
    await page.press("Sous-runs de first");
    expect(namesOf(page)).toEqual([
      "Run #1 (first), 1 sous-run, 1 échec",
      "Run #42 (of-first), sous-run de niveau 1",
    ]);
  });
});
