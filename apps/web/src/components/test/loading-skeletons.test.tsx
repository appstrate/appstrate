// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import {
  AgentWelcomeSkeleton,
  ChatConversationSkeleton,
  ChatPanelSkeleton,
  DashboardBodySkeleton,
  DashboardSkeleton,
  DetailPageSkeleton,
  ListPageSkeleton,
  ModelsPageSkeleton,
  NotificationHistorySkeleton,
  CataloguePageSkeleton,
  PackageDetailSkeleton,
  OrganizationShellSkeleton,
  RunRouteSkeleton,
  ScheduleDetailSkeleton,
  SettingsPageSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
  TextSkeleton,
  WorkScopeSkeleton,
} from "../loading-skeletons.tsx";
import { render } from "../../test/render.tsx";
import { ConversationSkeleton } from "@appstrate/module-chat/conversation-skeleton";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { Route, Routes } from "react-router";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import { agentsKeys } from "../../lib/query-keys.ts";
import { renderAtAddress } from "../../test/render-at-address.ts";
import { installThemeEnv } from "../../test/theme-env.ts";
import { CATALOGUE_KINDS } from "../../lib/catalogue-link.ts";
import { FILE_ROW_MEDIA } from "../file-tile.tsx";
import { useListView, type ListView } from "../../stores/list-view-store.ts";
import { INTEGRATION_CONFIGURATION_SECTIONS } from "../../lib/settings-section-href.ts";
import { SCHEDULE_SETTINGS_SECTIONS } from "../../lib/schedule-options.ts";
import { agentConfigurationSections } from "../../lib/agent-configuration-sections.ts";

// The rail shells' skeletons draw the shared header, which reads the window as it renders; the route
// tree, which says what they stand for at an address, reads the document on import.
installThemeEnv({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
});

const { routeHandleAt } = await import("../../test/route-tree.ts");

const count = (html: string, needle: string) => html.split(needle).length - 1;

await i18nReady;

/** Picks a screen's cards-or-table view, as its switch does. */
function ViewAs({ list, view }: { list: string; view: ListView }) {
  useListView(list)[1](view);
  return null;
}

describe("loading skeletons", () => {
  it("wait for a Work scope in the shape of the page its address names", () => {
    const at = (rest: string) =>
      render(<WorkScopeSkeleton />, { initialEntries: [`/o/acme/s/all/${rest}`] });
    const drawn = ["assistant", "dashboard", "chat", "chat/chs_1"].map(at);
    expect(new Set(drawn).size).toBe(4);
    // My assistant's instructions, and the shell's own scroll.
    expect(drawn[0]).toContain("h-44");
    expect(drawn[0]).not.toContain("overflow-y-auto");
  });

  it("wait for a new conversation in the shape of who it is with", () => {
    const at = (path: string) => render(<WorkScopeSkeleton />, { initialEntries: [path] });
    const tile = "size-10 rounded-[10px]";
    expect(at("/o/acme/s/spc_1/chat?agent=%40acme%2Fcontrats")).toContain(tile);
    expect(at("/o/acme/s/all/chat?agent=%40acme%2Fcontrats&space=spc_1")).toContain(tile);
    expect(at("/o/acme/s/spc_1/chat")).not.toContain(tile);
  });

  it("announce one status and hide their blocks from assistive technology", () => {
    for (const node of [
      <TextSkeleton />,
      <SettingsSkeleton />,
      <DetailPageSkeleton tabCount={3} />,
      <ListPageSkeleton />,
      <DashboardBodySkeleton />,
      <ChatPanelSkeleton />,
      <ChatConversationSkeleton />,
      <AgentWelcomeSkeleton spaceId="spc_1" />,
      <SettingsTableSkeleton />,
    ]) {
      const html = render(node);
      expect(count(html, 'role="status"')).toBe(1);
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain('aria-hidden="true"');
      expect(html).not.toContain("animate-spin");
    }
  });

  it("draws as many lines as the text it stands in for", () => {
    expect(count(render(<TextSkeleton lines={5} />), "animate-pulse")).toBe(5);
  });

  it("keeps a collection page header's box, so the real title lands in place", () => {
    expect(render(<ListPageSkeleton />)).toContain("data-page-header");
  });

  it("draws one placeholder per header deed, none for a page without", () => {
    const placeholder = "h-8 w-28 max-sm:w-8";
    expect(count(render(<ListPageSkeleton />), placeholder)).toBe(1);
    expect(count(render(<ListPageSkeleton deeds={2} />), placeholder)).toBe(2);
    expect(render(<ListPageSkeleton deeds={0} />)).not.toContain(placeholder);
  });

  it("waits as cards for a collection its reader sees as cards, as a table otherwise", () => {
    // Integrations default to cards; agents to a table.
    const cardGrid = "grid-cols-[repeat(auto-fill";
    expect(render(<ListPageSkeleton list="integrations" />)).toContain(cardGrid);
    expect(render(<ListPageSkeleton list="agent" />)).not.toContain(cardGrid);
  });

  it("draws a collection's table rows as its identity rows: media tile, name over sub-line", () => {
    const nameLine = "w-32 max-w-full text-sm font-medium";
    const subLine = "w-48 max-w-full text-xs";
    // The run button's box, held on an agent's row only.
    const runBox = "invisible shrink-0";
    const lists = [
      { list: "agent", media: "size-8 rounded-md", defaultView: "table" },
      { list: "skill", media: undefined, defaultView: "table" },
      { list: "integrations", media: "size-7 rounded-md", defaultView: "cards" },
      { list: "documents", media: FILE_ROW_MEDIA, defaultView: "cards" },
    ] as const;
    for (const { list, media, defaultView } of lists) {
      render(<ViewAs list={list} view="table" />);
      const html = render(<ListPageSkeleton list={list} views />);
      render(<ViewAs list={list} view={defaultView} />);
      expect(count(html, nameLine), list).toBe(3);
      expect(count(html, subLine), list).toBe(3);
      expect(count(html, "min-h-12 gap-1.5 py-2"), list).toBe(3);
      expect(count(html, "shrink-0 size-"), list).toBe(media ? 3 : 0);
      if (media) expect(count(html, `shrink-0 ${media}`), list).toBe(3);
      expect(count(html, runBox), list).toBe(list === "agent" ? 3 : 0);
    }
    // A list that is not an identity table (runs, schedules) keeps its one bar per row.
    const plain = render(<ListPageSkeleton />);
    expect(plain).not.toContain(nameLine);
    expect(count(plain, "h-3.5 w-full")).toBe(3);
  });

  it("draws a settings table frameless, as the panel's integrated surface does", () => {
    const html = render(<SettingsTableSkeleton />);
    expect(html).not.toContain("bg-card");
    expect(html).toContain("border-y");
    expect(render(<SettingsTableSkeleton toolbar />)).toContain("@xl/bar:max-w-[280px]");
  });

  it("draws what ends a collection's bar only where the page has it", () => {
    const views = "h-8 w-[5.25rem]";
    expect(render(<ListPageSkeleton list="integrations" views />)).toContain(views);
    expect(render(<ListPageSkeleton />)).not.toContain(views);
  });

  it("waits as file tiles for the gallery shown as cards", () => {
    expect(render(<ListPageSkeleton list="documents" views deeds={0} />)).toContain(
      "aspect-square",
    );
  });

  it("draws a settings table's intro and search-only bar", () => {
    const html = render(<SettingsTableSkeleton toolbar intro="hint" />);
    expect(html).toContain("@xl/bar:max-w-[280px]");
    expect(html).toContain("max-w-2xl");
    expect(html).not.toContain("w-[5.5rem]");
    expect(render(<SettingsTableSkeleton toolbar columns />)).toContain("w-[6.5rem]");
  });

  it("draws the catalogue's table frameless and a page's in its card", () => {
    const at = (path: string) => ({ initialEntries: [path] });
    expect(render(<CataloguePageSkeleton />, at("/o/acme/catalogue/agent"))).not.toContain(
      "bg-card",
    );
    expect(render(<ListPageSkeleton />)).toContain("bg-card");
  });

  it("draws the shell's phone list only on an index, the settings' and the catalogue's", () => {
    const at = (path: string) => ({ initialEntries: [path], handle: routeHandleAt(path) });
    const sectionList = /<div class="-mx-3 -mt-3 flex flex-col md:hidden"/;
    // A kind's list and a sheet: their kinds are the rail's group, the page alone on a phone.
    for (const path of ["/o/acme/catalogue/agent", "/o/acme/packages/@acme/notes"]) {
      const html = render(<OrganizationShellSkeleton />, at(path));
      expect(html, path).not.toMatch(sectionList);
      expect(html, path).toContain("<aside");
    }
    // The catalogue's index: its kinds as the list's rows on a phone, a kind's page from `md` up.
    const catalogue = render(<OrganizationShellSkeleton />, at("/o/acme/catalogue"));
    expect(catalogue).toMatch(sectionList);
    // One touch-sized row per kind in the list, the rail's own rows beside it.
    expect(count(catalogue, "flex items-center gap-2 px-2 h-11")).toBe(CATALOGUE_KINDS.length);
    expect(catalogue).toMatch(/<div class="max-md:hidden[ "]/);
    // A settings scope's index: the list's touch-sized rows on a phone, the page from `md` up.
    const index = render(<OrganizationShellSkeleton />, at("/o/acme/settings"));
    expect(index).toMatch(sectionList);
    expect(index).toMatch(/<div class="max-md:hidden[ "]/);
    // A settings page draws its page alone.
    const page = render(<OrganizationShellSkeleton />, at("/o/acme/settings/members"));
    expect(page).not.toMatch(sectionList);
    expect(page).not.toMatch(/<div class="max-md:hidden[ "]/);
  });

  it("holds a settings page's head in its content: title, then the tab rows its address promises", () => {
    const at = (path: string) => ({ initialEntries: [path], handle: routeHandleAt(path) });
    const underline = "flex h-11 items-center gap-4";
    const pills = "bg-muted inline-flex h-8";
    // A rail's entry: its title's place alone.
    const general = render(<SettingsPageSkeleton />, at("/o/acme/settings/general"));
    expect(general).toContain("data-page-header");
    expect(general).not.toContain("<h1");
    expect(count(general, underline)).toBe(0);
    // A space's: its constant title drawn, the space's pill, the row of its entries, an entry's own
    // tabs as the lighter row under it.
    const title = `>${i18n.t("settings:workspaceSettings.title")}</h1>`;
    const members = render(<SettingsPageSkeleton />, at("/o/acme/s/spc_a/settings/members"));
    expect(members).toContain(title);
    expect(members).toContain("h-6 rounded-md border");
    expect(count(members, underline)).toBe(1);
    expect(count(members, pills)).toBe(0);
    const endUsers = render(<SettingsPageSkeleton />, at("/o/acme/s/spc_a/settings/end-users"));
    expect(endUsers).toContain(title);
    expect(count(endUsers, underline)).toBe(1);
    expect(count(endUsers, pills)).toBe(1);
  });

  it("draws the dashboard's title row with the line under it", () => {
    const html = render(<DashboardSkeleton />);
    expect(html).toContain("data-page-header");
    // The line in `PageHeading`'s own description box, so the real line replaces it in place.
    expect(html).toContain('mt-1 text-sm"><span class="relative block w-56');
  });

  it("holds a reader's read-only note, not a composer, in the chat", () => {
    // No permission loaded: the reader's shape.
    const html = render(<ChatPanelSkeleton />);
    expect(html).toContain("h-[46px]");
    expect(html).not.toContain("h-[30px]");
  });

  it("holds the line of whom a new conversation is for, where there may be an agent to choose", () => {
    const writes = ["chat:read", "chat:write", "mcp:read"];
    const writer = [...writes, "agents:read", "agents:run", "runs:read"];
    const LINE = "desktop-pointer:h-8 flex h-11";
    const drawn = (permissions: string[], agents?: object[]) => {
      const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
      if (agents) queryClient.setQueryData(agentsKeys.list("org_1", "spc_a"), agents);
      return renderInSpace(<ChatPanelSkeleton />, {
        queryClient,
        spanning: false,
        rest: "chat",
        readSpace: false,
      });
    };
    const reporter = { id: "@acme/reporter", display_name: "Bilan", is_assistant: false };
    expect(drawn(writer)).toContain(LINE);
    expect(drawn(writer, [{ ...reporter, message_space_ids: ["spc_a"] }])).toContain(LINE);
    expect(drawn(writer, [{ ...reporter, message_space_ids: [] }])).not.toContain(LINE);
    for (const missing of ["agents:run", "runs:read"]) {
      expect(drawn(writer.filter((one) => one !== missing))).not.toContain(LINE);
    }
    expect(render(<AgentWelcomeSkeleton spaceId="spc_1" />)).toContain(LINE);
  });

  it("uses the module's exact conversation wait for the route fallback", () => {
    expect(render(<ChatConversationSkeleton />)).toBe(
      render(
        <ConversationSkeleton
          label={i18n.t("common:loading")}
          placeholder={null}
          disclaimer={null}
        />,
      ),
    );
  });

  it("shares the writer's composer shape, the module's disclaimer once its namespace is loaded", async () => {
    // Loaded here, not assumed absent: another file of the same process may already have loaded it.
    await i18n.loadNamespaces("chat");
    const writes = render(
      <ConversationSkeleton
        label={i18n.t("common:loading")}
        placeholder={<Skeleton className="h-4 w-48" />}
        disclaimer={i18n.t("chat:thread.disclaimer")}
      />,
    );
    // The chat writes wherever it may act, « Tous les espaces » and a space that does not included.
    const queryClient = memberSpaceClient([
      testSpace("spc_a", ["chat:read", "chat:write", "mcp:read"]),
      testSpace("spc_b", ["chat:read"]),
    ]);
    for (const space of ["all", "spc_a", "spc_b"]) {
      const path = `/o/acme/s/${space}/chat`;
      expect(renderAtAddress(<ChatConversationSkeleton />, { queryClient, path })).toBe(writes);
    }
  });

  it("keeps the thread's 42rem column for a stored conversation", () => {
    expect(render(<ChatConversationSkeleton />)).toContain("max-w-2xl");
  });
});

describe("run page skeleton", () => {
  it("holds a place for what a person said, not where the run's agent is listed as taking no message", () => {
    const WORDS = "w-2/5";
    const drawn = (run: string, agents: object[]) => {
      const queryClient = memberSpaceClient([testSpace("spc_a", ["runs:read", "agents:read"])]);
      queryClient.setQueryData(agentsKeys.list("org_1", "spc_a"), agents);
      return renderAtAddress(
        <Routes>
          <Route
            path="/o/:org/s/:space/agents/:scope/:name/runs/:runId"
            element={<RunRouteSkeleton />}
          />
        </Routes>,
        { path: `/o/acme/s/spc_a/agents/${run}`, queryClient },
      );
    };
    const run = "@acme/reporter/runs/run_1";
    const listed = (message: object | null) => [{ id: "@acme/reporter", message }];
    expect(drawn(run, listed({ required: true, attachments: false }))).toContain(WORDS);
    expect(drawn(run, listed(null))).not.toContain(WORDS);
    expect(drawn(run, [])).toContain(WORDS);
    // An inline run opens on its prompt.
    expect(drawn("@inline/r-1/runs/run_1", [])).toContain(WORDS);
  });
});

describe("detail page skeleton", () => {
  // The rail split's grid, which only a framed settings tab draws.
  const rail = "grid-cols-[14rem_minmax(0,1fr)]";

  it("draws the tab the address opens on, not always the first one", () => {
    const at = (hash: string) =>
      render(<ScheduleDetailSkeleton />, {
        initialEntries: [`/o/acme/s/spc_a/schedules/sched_1${hash}`],
      });
    expect(at("#settings")).toContain(rail);
    expect(at("#runs")).toContain("@xl/bar:max-w-[280px]");
    expect(at("")).not.toContain(rail);
    expect(at("")).not.toContain("@xl/bar:max-w-[280px]");
  });

  it("draws a schedule's Paramètres rail as its heading over its sections", () => {
    const html = render(<ScheduleDetailSkeleton />, {
      initialEntries: ["/o/acme/s/spc_a/schedules/sched_1#settings"],
    });
    expect(count(html, "h-7 w-full")).toBe(1 + SCHEDULE_SETTINGS_SECTIONS.length);
  });

  it("draws an agent's Configuration rail as its heading over the sections every agent shows", () => {
    const html = render(<PackageDetailSkeleton type="agent" />, {
      initialEntries: ["/o/acme/s/spc_a/agents/@acme/briefing#configuration"],
    });
    expect(count(html, "h-7 w-full")).toBe(
      1 +
        agentConfigurationSections({ integrations: false, inputs: false, sandboxed: true }).length,
    );
  });
});

describe("integration page skeleton", () => {
  it("draws an integration's Configuration rail as its heading over the sections every integration shows", () => {
    const html = render(<PackageDetailSkeleton type="integration" />, {
      initialEntries: ["/o/acme/s/spc_a/integrations/@acme/crm#configuration"],
    });
    expect(count(html, "h-7 w-full")).toBe(1 + INTEGRATION_CONFIGURATION_SECTIONS.length);
  });

  it("draws an integration's Utilisation in its own shape when the address opens on it", () => {
    const at = (hash: string) =>
      render(<PackageDetailSkeleton type="integration" />, {
        initialEntries: [`/o/acme/s/spc_a/integrations/@acme/crm${hash}`],
      });
    const figures = "grid-cols-2 gap-px overflow-hidden rounded-lg border lg:grid-cols-4";
    expect(at("#usage")).toContain(figures);
    expect(at("")).not.toContain(figures);
    const calls = at("?view=calls#usage");
    expect(calls).not.toContain(figures);
    expect(calls).toContain("Appels par jour");
  });
});

describe("notification history skeleton", () => {
  it("draws its filter button and no search, then rows; the rows alone while the page loads them", () => {
    const route = render(<NotificationHistorySkeleton />);
    const loading = render(<NotificationHistorySkeleton toolbar={false} />);
    for (const html of [route, loading]) {
      expect(count(html, "size-8 rounded-lg")).toBe(5);
      expect(count(html, "size-7")).toBe(5);
    }
    expect(route).not.toContain("@xl/bar:max-w-[280px]");
    expect(route.length).toBeGreaterThan(loading.length);
  });
});

describe("models page skeleton", () => {
  it("draws the collapsed rows in their layout, with the controls each page ends a row with", () => {
    const settings = render(<ModelsPageSkeleton />);
    const me = render(<ModelsPageSkeleton withDefault={false} />);
    for (const html of [settings, me]) {
      expect(count(html, "@container/row")).toBe(3);
      expect(html).toContain("@xl/row:flex-nowrap");
    }
    // Settings: a badge beside the label and the state badge, the menu and the chevron.
    expect(count(settings, "size-7")).toBe(6);
    expect(count(settings, "animate-pulse border-transparent")).toBe(6);
    // Moi ici: label over description alone, as a row the organization provides; its intro first.
    expect(me).not.toContain("size-7");
    expect(me).not.toContain("animate-pulse border-transparent");
    expect(me).toContain("mb-4 w-3/4");
    expect(settings).not.toContain("mb-4 w-3/4");
  });
});
