// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, spyOn } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import {
  ChatConversationSkeleton,
  ChatPanelSkeleton,
  DashboardBodySkeleton,
  DashboardSkeleton,
  DetailPageSkeleton,
  ListPageSkeleton,
  ModelsPageSkeleton,
  OverlayPanelSkeleton,
  ScheduleDetailSkeleton,
  SettingsSkeleton,
  SettingsTableSkeleton,
  TextSkeleton,
} from "../loading-skeletons.tsx";
import { render } from "../../test/render.tsx";
import { ConversationSkeleton } from "@appstrate/module-chat/conversation-skeleton";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { QueryClient } from "@tanstack/react-query";
import { orgStore } from "../../stores/org-store";

const count = (html: string, needle: string) => html.split(needle).length - 1;

await i18nReady;

describe("loading skeletons", () => {
  it("announce one status and hide their blocks from assistive technology", () => {
    for (const node of [
      <TextSkeleton />,
      <SettingsSkeleton />,
      <DetailPageSkeleton tabCount={3} />,
      <ListPageSkeleton />,
      <DashboardBodySkeleton />,
      <ChatPanelSkeleton />,
      <ChatConversationSkeleton />,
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

  it("draws the action placeholder only for a page that has actions", () => {
    const placeholder = "h-8 w-24 shrink-0";
    expect(render(<ListPageSkeleton />)).toContain(placeholder);
    expect(render(<ListPageSkeleton actions={false} />)).not.toContain(placeholder);
  });

  it("waits as cards for a collection its reader sees as cards, as a table otherwise", () => {
    // Integrations default to cards; agents to a table.
    const cardGrid = "grid-cols-[repeat(auto-fill";
    expect(render(<ListPageSkeleton list="integrations" />)).toContain(cardGrid);
    expect(render(<ListPageSkeleton list="agent" />)).not.toContain(cardGrid);
  });

  it("draws a settings table frameless, as the panel's integrated surface does", () => {
    const html = render(<SettingsTableSkeleton />);
    expect(html).not.toContain("bg-card");
    expect(html).toContain("border-y");
    expect(render(<SettingsTableSkeleton toolbar />)).toContain("sm:max-w-[280px]");
  });

  it("draws what ends a collection's bar only where the page has it", () => {
    const views = "h-8 w-[5.25rem]";
    expect(render(<ListPageSkeleton list="integrations" views />)).toContain(views);
    expect(render(<ListPageSkeleton />)).not.toContain(views);
  });

  it("waits as file tiles for the gallery shown as cards", () => {
    expect(render(<ListPageSkeleton list="documents" views actions={false} />)).toContain(
      "aspect-square",
    );
  });

  it("draws a settings table's intro and search-only bar", () => {
    const html = render(<SettingsTableSkeleton toolbar intro="hint" />);
    expect(html).toContain("sm:max-w-[280px]");
    expect(html).toContain("max-w-2xl");
    expect(html).not.toContain("w-[5.5rem]");
    expect(render(<SettingsTableSkeleton toolbar columns />)).toContain("w-[6.5rem]");
  });

  it("draws an overlay's table frameless and a page's in its card", () => {
    expect(render(<OverlayPanelSkeleton list />)).not.toContain("bg-card");
    expect(render(<ListPageSkeleton />)).toContain("bg-card");
  });

  it("draws an overlay's phone navigation where the page has it", () => {
    // The catalogue's kind chips, in the band and below `md` only.
    const catalogue = render(<OverlayPanelSkeleton list />);
    expect(count(catalogue, "rounded-full")).toBe(3);
    expect(catalogue).toMatch(/absolute inset-x-0 top-0 [^"]*h-14/);
    // A settings scope's index: the list of sections on a phone, the page from `md` up.
    const index = render(<OverlayPanelSkeleton />, { initialEntries: ["/org-settings"] });
    expect(index).toContain('class="-mt-3 md:hidden"');
    expect(index).toContain("h-11");
    expect(index).toContain('<div class="max-md:hidden">');
    // A settings page draws its page alone.
    const page = render(<OverlayPanelSkeleton />, { initialEntries: ["/org-settings/members"] });
    expect(page).not.toContain('<div class="max-md:hidden">');
    expect(page).not.toContain("h-11");
  });

  it("draws the dashboard's title row with the line under it", () => {
    const html = render(<DashboardSkeleton />);
    expect(html).toContain("data-page-header");
    expect(html).toContain("mt-1 w-56");
  });

  it("holds a reader's read-only note, not a composer, in the chat", () => {
    // No permission loaded: the reader's shape.
    const html = render(<ChatPanelSkeleton />);
    expect(html).toContain("h-[46px]");
    expect(html).not.toContain("h-[30px]");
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

  it("shares the writer's composer shape without waiting for the chat namespace", () => {
    const qc = new QueryClient();
    qc.setQueryData(["orgs"], [{ id: "org_writer", permissions: ["chat:write"] }]);
    const org = spyOn(orgStore, "getInitialState").mockReturnValue({
      ...orgStore.getInitialState(),
      id: "org_writer",
    });
    try {
      expect(render(<ChatConversationSkeleton />, { queryClient: qc })).toBe(
        render(
          <ConversationSkeleton
            label={i18n.t("common:loading")}
            placeholder={<Skeleton className="h-4 w-48" />}
            disclaimer={<Skeleton className="mx-auto my-0.5 h-3 w-64" />}
          />,
        ),
      );
    } finally {
      org.mockRestore();
      qc.clear();
    }
  });

  it("keeps the thread's 42rem column for a stored conversation", () => {
    expect(render(<ChatConversationSkeleton />)).toContain("max-w-2xl");
  });
});

describe("detail page skeleton", () => {
  // The rail split's grid, which only a framed settings tab draws.
  const rail = "grid-cols-[14rem_minmax(0,1fr)]";

  it("draws the tab the address opens on, not always the first one", () => {
    const at = (hash: string) =>
      render(<ScheduleDetailSkeleton />, { initialEntries: [`/schedules/sched_1${hash}`] });
    expect(at("#settings")).toContain(rail);
    expect(at("#runs")).toContain("sm:max-w-[280px]");
    expect(at("")).not.toContain(rail);
    expect(at("")).not.toContain("sm:max-w-[280px]");
  });
});

describe("models page skeleton", () => {
  it("draws the collapsed rows in their layout, with the controls each page ends a row with", () => {
    const settings = render(<ModelsPageSkeleton />);
    const preferences = render(<ModelsPageSkeleton withDefault={false} />);
    for (const html of [settings, preferences]) {
      expect(count(html, "@container/row")).toBe(3);
      expect(html).toContain("@xl/row:flex-nowrap");
    }
    // Settings: a badge beside the label and the state badge, the menu and the chevron.
    expect(count(settings, "size-7")).toBe(6);
    expect(count(settings, "animate-pulse border-transparent")).toBe(6);
    // Preferences: label over description alone, as a row the organization provides; its intro first.
    expect(preferences).not.toContain("size-7");
    expect(preferences).not.toContain("animate-pulse border-transparent");
    expect(preferences).toContain("mb-4 w-3/4");
    expect(settings).not.toContain("mb-4 w-3/4");
  });
});
