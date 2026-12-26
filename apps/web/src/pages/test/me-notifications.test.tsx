// SPDX-License-Identifier: Apache-2.0

/**
 * « Moi ici › Notifications », mounted over a fake API: what its address asks for, its days across
 * pages, its empty states, and each row's « … » menu with the link it copies.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  spyOn,
} from "bun:test";
import { act } from "react";
import { toast } from "sonner";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "https://app.test" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { TableRowActions } = await import("../../components/table-row-actions.tsx");
const { NotificationItem } = await import("../../components/notification-item.tsx");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { queryClient: appClient } = await import("../../lib/query-client.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { mountNode } = await import("../../test/mount-node.tsx");
const { makeNotification } = await import("../../test/notification-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { findElement } = await import("../../test/testid-walker.tsx");
const { MeNotificationsPage } = await import("../me/notifications.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["common", "agents"]);

type Notification = ReturnType<typeof makeNotification>;
type Query = Record<string, unknown>;

const LIST = "/api/orgs/{orgId}/notifications";
const PAGE = "/o/acme/me/notifications";
const MEMBER = ["runs:read", "agents:read", "integrations:read"];
const SPACES = [testSpace("spc_a", MEMBER), testSpace("spc_b", MEMBER)];

let pages: Notification[][];
let unreadCount: number;
let get: ReturnType<typeof spyOn>;
let put: ReturnType<typeof spyOn>;
let unmount = () => {};
const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterAll(() => orgSlugStore.setState(slugs, true));
beforeEach(() => {
  pages = [[]];
  unreadCount = 0;
  put = spyOn(client, "PUT").mockResolvedValue({ data: undefined, response: new Response() });
  get = spyOn(client, "GET").mockImplementation((async (
    path: string,
    init: { params: { query?: Query } },
  ) => {
    if (path !== LIST) return { data: { count: unreadCount }, response: new Response() };
    const after = init.params.query?.startingAfter;
    const index = after ? pages.findIndex((page) => page[page.length - 1]?.id === after) + 1 : 0;
    const data = { object: "list", data: pages[index], hasMore: index < pages.length - 1 };
    return { data, response: new Response() };
  }) as never);
});
afterEach(() => {
  unmount();
  unmount = () => {};
  get.mockRestore();
  put.mockRestore();
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));

async function open(search = "") {
  const page = await mountNode(container(), <MeNotificationsPage />, SPACES, `${PAGE}${search}`);
  unmount = page.unmount;
  await settle();
  return page;
}

const asked = (): Query[] =>
  get.mock.calls
    .filter(([path]: unknown[]) => path === LIST)
    .map(([, init]: unknown[]) =>
      JSON.parse(JSON.stringify((init as { params: { query: Query } }).params.query)),
    );

const lastAsked = () => asked().pop();

const pressed = (page: Awaited<ReturnType<typeof open>>) =>
  page
    .buttons()
    .filter(({ attributes }) => attributes.get("aria-pressed") === "true")
    .map(({ textContent }) => textContent);

/** Just after midnight, `days` ago on the reader's calendar. */
function daysAgo(days: number): string {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 0, 0, 1).toISOString();
}

describe("what the address asks for", () => {
  it("is every notification, read or not, without a filter", async () => {
    await open();
    expect(asked()).toEqual([{ limit: 25 }]);
  });

  it("is the types of the groups ticked, and the unread ones", async () => {
    await open("?kind=connections&kind=runs&read=unread");
    expect(asked()).toEqual([
      {
        limit: 25,
        type: [
          "credential_needs_reconnection",
          "connection_scopes_requested",
          "connection_requested",
          "run_failed",
          "run_input_required",
        ],
        unread: true,
      },
    ]);
  });

  it("reaches messages and tools too, and leaves out what no filter knows", async () => {
    await open("?kind=messages,tools,nope&read=read");
    expect(asked()).toEqual([{ limit: 25, type: ["agent_message", "integration_tools_review"] }]);
  });
});

describe("the read switch", () => {
  it("asks for the unread ones alone, then for every one again, the kind kept", async () => {
    const page = await open("?kind=tools");
    await page.press("Non lues");
    await settle();
    expect(lastAsked()).toEqual({ limit: 25, type: ["integration_tools_review"], unread: true });
    await page.press("Toutes");
    // The first list is still held: its rows need no second read.
    expect(pressed(page)).toEqual(["Toutes"]);
  });

  it("stands on what the address says, apart from the filters", async () => {
    const page = await open("?read=unread");
    expect(pressed(page)).toEqual(["Non lues"]);
    expect(page.text()).toContain("Aucune notification non lue");
    // Not a filter ticked: their row stays shut.
    expect(page.text()).not.toContain("Réinitialiser");
    expect(page.buttons().some(({ textContent }) => textContent === "Type")).toBe(false);
    await page.press("Filtres");
    expect(page.buttons().some(({ textContent }) => textContent === "Type")).toBe(true);
    expect(page.text()).not.toContain("État de lecture");
  });
});

describe("the list", () => {
  it("counts its notifications in their own words, « chargées » while more wait", async () => {
    pages = [[makeNotification("run_failed")], [makeNotification("run_failed", { id: "ntf_2" })]];
    const page = await open();
    expect(page.text()).toContain("1 notification chargée");
    await page.press("Charger plus");
    await settle();
    expect(page.text()).toContain("2 notifications");
    expect(page.text()).not.toContain("chargée");
  });

  it("heads each day once, a day the next page goes on with included", async () => {
    const on = (id: string, days: number) =>
      makeNotification("run_failed", { id, createdAt: daysAgo(days) });
    pages = [
      [on("ntf_1", 0), on("ntf_2", 1)],
      [on("ntf_3", 1), on("ntf_4", 800)],
    ];
    const page = await open();
    const headings = () =>
      page
        .elements()
        .filter(({ tagName }) => tagName === "H2")
        .map(({ textContent }) => textContent);
    expect(headings()).toEqual(["Aujourd’hui", "Hier"]);

    await page.press("Charger plus");
    await settle();
    expect(lastAsked()).toEqual({ limit: 25, startingAfter: "ntf_2" });
    expect(headings().slice(0, 2)).toEqual(["Aujourd’hui", "Hier"]);
    expect(headings()).toHaveLength(3);
    expect(headings()[2]).toContain(String(new Date(daysAgo(800)).getFullYear()));
    expect(page.elements().filter(({ tagName }) => tagName === "LI")).toHaveLength(4);
  });

  it("resets the kind alone from the filters, and the switch too from an empty list", async () => {
    const page = await open("?kind=tools&read=unread");
    await page.press("Réinitialiser");
    await settle();
    expect(lastAsked()).toEqual({ limit: 25, unread: true });
    unmount();

    const empty = await open("?kind=tools&read=unread");
    await empty.press("Tout effacer");
    await settle();
    expect(lastAsked()).toEqual({ limit: 25 });
  });

  it("tells none at all from none matching, which it offers to reset", async () => {
    const page = await open();
    expect(page.text()).toContain("Aucune notification");
    expect(page.text()).not.toContain("ces filtres");
    unmount();

    const filtered = await open("?kind=tools");
    expect(filtered.text()).toContain("Aucune notification ne correspond à ces filtres");
    await filtered.press("Réinitialiser");
    await settle();
    expect(lastAsked()).toEqual({ limit: 25 });
  });

  it("says a refused read, not an empty list", async () => {
    get.mockImplementation(async (path: string) => {
      if (path === LIST) throw new Error("refused");
      return { data: { count: 0 }, response: new Response() };
    });
    const page = await open();
    expect(page.text()).not.toContain("Aucune notification");
    expect(page.text()).toContain(i18n.t("error.generic"));
  });
});

describe("« Tout marquer comme lu »", () => {
  const button = (page: Awaited<ReturnType<typeof open>>) =>
    page.buttons().find(({ textContent }) => textContent === "Tout marquer comme lu");

  it("is not offered under a kind, whose list leaves out what it would read", async () => {
    unreadCount = 2;
    expect(button(await open("?kind=tools"))).toBeUndefined();
    unmount();
    expect(button(await open("?read=unread"))).toBeDefined();
  });

  it("is offered while something is unread, and not again while it runs", async () => {
    expect(button(await open())).toBeUndefined();
    unmount();

    unreadCount = 2;
    put.mockImplementation(() => new Promise(() => {}));
    const page = await open();
    expect(button(page)!.attributes.has("disabled")).toBe(false);
    await page.press("Tout marquer comme lu");
    await settle();
    expect(put).toHaveBeenCalled();
    expect(button(page)!.attributes.has("disabled")).toBe(true);
  });
});

describe("« Tout marquer comme lu », beside questions that still wait", () => {
  const RUNNER = [testSpace("spc_a", [...MEMBER, "agents:run"])];
  const question = makeNotification("run_input_required");
  const disabled = async (rows: Notification[], spaces: readonly unknown[] = RUNNER) => {
    unmount();
    pages = [rows];
    unreadCount = rows.length;
    const page = await mountNode(container(), <MeNotificationsPage />, spaces, PAGE);
    unmount = page.unmount;
    await settle();
    return page
      .buttons()
      .find(({ textContent }) => textContent === "Tout marquer comme lu")!
      .attributes.has("disabled");
  };

  it("has nothing to read when they alone are unread, and reads the rest otherwise", async () => {
    expect(await disabled([question])).toBe(true);
    expect(await disabled([question, makeNotification("agent_message", { id: "ntf_2" })])).toBe(
      false,
    );
    // One who may not run agents there reads theirs as any other.
    expect(await disabled([question], SPACES)).toBe(false);
  });
});

describe("a row's menu", () => {
  type Actions = NonNullable<Parameters<typeof TableRowActions>[0]["actions"]>;

  /** The entries the row of `notification` offers, by id. */
  async function menu(notification: Notification, spaces: readonly unknown[] = SPACES) {
    let actions: Actions = [];
    function Probe() {
      const row = NotificationItem({ notification, menu: true });
      const own = findElement(row, ({ props }) => props.notification === notification)!;
      const drawn = (own.type as (props: unknown) => unknown)(own.props);
      actions = findElement<{ actions: Actions }>(drawn, ({ type }) => type === TableRowActions)!
        .props.actions;
      return null;
    }
    const mounted = await mountNode(container(), <Probe />, spaces, PAGE);
    unmount = mounted.unmount;
    // A failed write is reported as the app's own client reports it.
    mounted.queryClient.getMutationCache().config = appClient.getMutationCache().config;
    // An integration's sheet opens on an organization grant.
    mounted.queryClient.setQueryData(
      ["orgs"],
      [{ id: "org_1", name: "Acme", slug: "acme", role: "member", permissions: ["spaces:read"] }],
    );
    await settle();
    return new Map(actions.filter(({ hidden }) => !hidden).map((action) => [action.id, action]));
  }

  it("stands beside the row's one link", async () => {
    pages = [[makeNotification("run_failed")]];
    const page = await open();
    const link = page.elements().find(({ tagName, attributes }) => {
      return tagName === "A" && attributes.get("href")?.includes("/runs/");
    })!;
    const trigger = page.buttons().find(({ attributes }) => {
      return attributes.get("aria-label") === "Plus d'actions pour Worker";
    })!;
    expect(trigger).toBeDefined();
    expect(link.contains(trigger)).toBe(false);
  });

  it("opens the notification's own page, in its space", async () => {
    const actions = await menu(makeNotification("run_failed"));
    expect(actions.get("open")?.to).toMatch(/^\/o\/acme\/s\/(all|spc_a)\/notifications\/ntf_1$/);
  });

  it("offers a link only for what a colleague can open, and only while the reader can", async () => {
    const withLink = async (type: Notification["type"], spaces?: readonly unknown[]) => {
      const offered = (await menu(makeNotification(type), spaces)).has("copy-link");
      unmount();
      return offered;
    };
    expect(await withLink("run_failed")).toBe(true);
    expect(await withLink("agent_message")).toBe(true);
    expect(await withLink("integration_tools_review")).toBe(true);
    expect(await withLink("credential_needs_reconnection")).toBe(false);
    expect(await withLink("connection_scopes_requested")).toBe(false);
    expect(await withLink("connection_requested")).toBe(false);
    expect(await withLink("run_failed", [testSpace("spc_a", [])])).toBe(false);
  });

  it("copies the run's absolute address, not the recipient's message, and says so", async () => {
    const copied: string[] = [];
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void copied.push(text) },
    });
    const said = spyOn(toast, "success").mockReturnValue("toast");
    const actions = await menu(makeNotification("agent_message", { spaceId: "spc_b" }));
    // The copy's own reset waits two seconds: it must not outlive the document.
    jest.useFakeTimers();
    try {
      await act(async () => actions.get("copy-link")!.onSelect!());
      expect(copied).toEqual(["https://app.test/o/acme/s/spc_b/agents/@acme/worker/runs/run_1"]);
      expect(said.mock.calls).toEqual([["Lien copié."]]);
    } finally {
      jest.useRealTimers();
      said.mockRestore();
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("marks an unread one read in its space, and offers nothing of it once read", async () => {
    const unread = await menu(makeNotification("run_failed", { spaceId: "spc_b" }));
    await act(async () => unread.get("mark-read")!.onSelect!());
    expect(put.mock.calls.map(([, init]: unknown[]) => init)).toMatchObject([
      { params: { header: { "X-Space-Id": "spc_b" }, path: { id: "ntf_1" } } },
    ]);
    unmount();
    const read = await menu(
      makeNotification("run_failed", { read_at: "2026-09-10T11:00:00.000Z" }),
    );
    expect(read.has("mark-read")).toBe(false);
  });

  it("says a mark that failed", async () => {
    const said = spyOn(toast, "error").mockReturnValue("toast");
    put.mockRejectedValue(new Error("refused"));
    try {
      const actions = await menu(makeNotification("run_failed"));
      await act(async () => actions.get("mark-read")!.onSelect!());
      await settle();
      expect(said).toHaveBeenCalledTimes(1);
    } finally {
      said.mockRestore();
    }
  });
});
