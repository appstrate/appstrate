// SPDX-License-Identifier: Apache-2.0

/**
 * « Mes connexions » opened on one connection (`?connection=<id>`), mounted: its integration unfolds,
 * its row comes into view with the focus and a mark, once; the reader folds and leaves it freely.
 * Which renewal that row then draws, and which stay in its menu.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useEffect, useState } from "react";
import { useLocation } from "react-router";
import type { MeConnectionEntry, MeConnectionSourceGroup } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { useMyConnections } = await import("../../../hooks/use-me-connections.ts");
const { mountNode } = await import("../../../test/mount-node.tsx");
const { TableRowActions } = await import("../../../components/table-row-actions.tsx");
const { AccountConnectionsPage } = await import("../connections.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["settings", "common", "agents"]);

const connection = (
  id: string,
  label: string,
  over: Partial<MeConnectionEntry> = {},
): MeConnectionEntry => ({
  connection_id: id,
  kind: "integration",
  label,
  scopes_granted: [],
  requested_scopes: [],
  connected_at: "2026-09-01T10:00:00.000Z",
  reconnected_at: null,
  lastUsedAt: null,
  needs_reconnection: true,
  needs_reconnection_cause: null,
  needs_reconnection_at: null,
  expiresAt: null,
  identity: "",
  auth_key: "google",
  scope: "org",
  shared_spaces: [],
  access: { all_team_spaces: false, space_ids: [] },
  allowed_actions: [],
  shareable_spaces: [],
  reconnect_space_id: null,
  reconnect_blocked_by: "no_space",
  replacement_space_id: null,
  locked_by: null,
  locked_by_level: null,
  reused_by_agents: 0,
  org: { id: "org_1", name: "Acme" },
  space: null,
  origin_space: null,
  ...over,
});
const group = (
  source_id: string,
  display_name: string,
  connections: MeConnectionEntry[],
): MeConnectionSourceGroup => ({
  kind: "integration",
  source_id,
  display_name,
  logo: "",
  total_connections: connections.length,
  connections,
});

const GROUPS = [
  group("@acme/notes", "Notes", [connection("conn_1", "sam@notes"), connection("conn_2", "pro")]),
  group("@acme/mail", "Mail", [connection("conn_3", "sam@mail")]),
];

const GONE = "Cette connexion n'existe plus.";

let groups = GROUPS;
let get: ReturnType<typeof spyOn>;
let listed: Promise<void>;
let unmount = () => {};
/** What was asked of the document's elements, in order: the plain one has neither. */
let moves: string[];
beforeAll(() => {
  // The rows' tooltips ask what an element is.
  Object.assign(globalThis, { Element: HTMLElement });
  const { createElement } = document;
  Object.assign(document, {
    createElement: (name: string) => {
      const element = createElement(name);
      const label = () => element.getAttribute("aria-label");
      return Object.assign(element, {
        scrollIntoView: () => void moves.push(`scroll ${label()}`),
        focus: () => void moves.push(`focus ${label()}`),
      });
    },
  });
});
afterAll(() => void Reflect.deleteProperty(globalThis, "Element"));
beforeEach(() => {
  groups = GROUPS;
  get = spyOn(client, "GET").mockImplementation((async (path: string) => {
    if (path === "/api/me/connections") await listed;
    const data = path === "/api/me/connections" ? groups : [];
    return { data: { object: "list", data, hasMore: false }, response: new Response() };
  }) as never);
});
afterEach(() => {
  unmount();
  unmount = () => {};
  get.mockRestore();
});

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));

async function open(search: string) {
  let address = "";
  let answer = () => {};
  listed = new Promise((resolve) => (answer = resolve));
  moves = [];
  function Address() {
    const { pathname, search } = useLocation();
    address = pathname + search;
    return null;
  }
  const page = await mountNode(
    container(),
    <>
      <Address />
      <AccountConnectionsPage />
    </>,
    [],
    `/account/connections${search}`,
  );
  unmount = page.unmount;
  expect(moves).toEqual([]);
  expect(page.text()).not.toContain(GONE);
  answer();
  await settle();
  const row = (label: string) =>
    page.elements().find(({ attributes }) => attributes.get("aria-label") === label);
  type Handlers = Record<"onClick" | "onBlur", ((event?: object) => void) | undefined>;
  const handlersOf = (node: object) =>
    (node as Record<string, Handlers>)[
      Object.keys(node).find((key) => key.startsWith("__reactProps$"))!
    ]!;
  return {
    ...page,
    address: () => address,
    row,
    marked: (label: string) => (row(label)?.getAttribute("class") ?? "").includes("ring-2"),
    /** The focus goes from the row to `relatedTarget`; `active`: what the document then holds as focused. */
    leave: (label: string, relatedTarget: unknown = null, active: unknown = null) =>
      act(async () => {
        Object.assign(document, { activeElement: active });
        const own = row(label)!;
        handlersOf(own).onBlur?.({ target: own, currentTarget: own, relatedTarget });
        Object.assign(document, { activeElement: null });
      }),
    toggle: async (name: string) => {
      const title = page
        .elements()
        .find(({ tagName, textContent }) => tagName === "H3" && textContent === name)!;
      let head: HTMLElement = title;
      while (!handlersOf(head).onClick) head = head.parentNode as HTMLElement;
      await act(async () => handlersOf(head).onClick!());
    },
  };
}

describe("« Mes connexions » on one connection", () => {
  it("unfolds its integration alone, and gives its row the view, the focus and a mark", async () => {
    const page = await open("?connection=conn_2");
    expect(moves).toEqual(["scroll pro", "focus pro"]);
    expect(page.marked("pro")).toBe(true);
    expect(page.marked("sam@notes")).toBe(false);
    expect(page.row("sam@mail")).toBeUndefined();
    // Dropped from the address: a reload or a way back asks for nothing.
    expect(page.address()).toBe("/account/connections");
  });

  it("drops the mark once the focus leaves the row", async () => {
    const page = await open("?connection=conn_2");
    // Its own menu is still the row.
    const menu = page.buttons().find((button) => page.row("pro")!.contains(button));
    expect(menu).toBeDefined();
    await page.leave("pro", menu);
    expect(page.marked("pro")).toBe(true);
    await page.leave("pro");
    expect(page.marked("pro")).toBe(false);
    expect(page.row("pro")).toBeDefined();
  });

  it("keeps the mark while the window alone loses the focus, as for the reconnect popup", async () => {
    const page = await open("?connection=conn_2");
    await page.leave("pro", null, page.row("pro"));
    expect(page.marked("pro")).toBe(true);
    await page.leave("pro");
    expect(page.marked("pro")).toBe(false);
  });

  it("leaves folded an integration the reader folds, and asks nothing when it is unfolded again", async () => {
    const page = await open("?connection=conn_2");
    await page.toggle("Notes");
    await settle();
    expect(page.row("pro")).toBeUndefined();
    await page.toggle("Notes");
    expect(page.row("pro")).toBeDefined();
    expect(page.marked("pro")).toBe(false);
    expect(moves).toEqual(["scroll pro", "focus pro"]);
  });

  it("says a connection it does not list is gone, on the plain page", async () => {
    for (const search of ["?connection=conn_gone", ""]) {
      const page = await open(search);
      expect(page.text().split(GONE)).toHaveLength(search ? 2 : 1);
      expect(page.address()).toBe("/account/connections");
      expect(page.row("pro")).toBeUndefined();
      expect(page.row("sam@mail")).toBeUndefined();
      expect(moves).toEqual([]);
      unmount();
    }
  });

  it("says nothing of the kind for one removed later, nor when the list cannot be read", async () => {
    const page = await open("?connection=conn_3");
    expect(page.marked("sam@mail")).toBe(true);
    groups = GROUPS.slice(0, 1);
    await act(async () => page.queryClient.invalidateQueries());
    await settle();
    expect(page.row("sam@mail")).toBeUndefined();
    expect(page.text()).not.toContain(GONE);
    unmount();

    get.mockRejectedValue(new Error("refused"));
    expect((await open("?connection=conn_gone")).text()).not.toContain(GONE);
  });

  it("waits for a list being read again before it says so", async () => {
    let show = () => {};
    function Later() {
      const [shown, setShown] = useState(false);
      useMyConnections();
      useEffect(() => {
        show = () => setShown(true);
      });
      return shown && <AccountConnectionsPage />;
    }
    listed = Promise.resolve();
    moves = [];
    const address = "/account/connections?connection=conn_new";
    const page = await mountNode(container(), <Later />, [], address);
    unmount = page.unmount;
    await settle();

    // The list held is older than the connection its notice names.
    groups = [group("@acme/notes", "Notes", [connection("conn_new", "new@notes")])];
    let answer = () => {};
    listed = new Promise((resolve) => (answer = resolve));
    await act(async () => {
      await page.queryClient.invalidateQueries({ refetchType: "none" });
      show();
    });
    await settle();
    expect(page.text()).toContain("Mail");
    expect(page.text()).not.toContain(GONE);
    answer();
    await settle();
    expect(moves).toEqual(["scroll new@notes", "focus new@notes"]);
    expect(page.text()).not.toContain(GONE);
  });
});

describe("a connection to repair", () => {
  const RENEWABLE = {
    reconnect_space_id: "spc_a",
    reconnect_blocked_by: null,
    allowed_actions: ["reconnect" as const],
  };
  const HEALTHY = { needs_reconnection: false };

  type Fiber = { type: unknown; return: Fiber | null; memoizedProps: unknown };
  /** What the row's « … » menu holds to repair it, closed: read where React keeps its actions. */
  function inMenu(elements: readonly object[]) {
    for (const element of elements) {
      const key = Object.keys(element).find((name) => name.startsWith("__reactFiber$"))!;
      let fiber: Fiber | null = (element as Record<string, Fiber>)[key]!;
      while (fiber && fiber.type !== TableRowActions) fiber = fiber.return;
      if (!fiber) continue;
      const { actions = [] } = fiber.memoizedProps as Parameters<typeof TableRowActions>[0];
      return actions.filter(({ id, hidden }) => /^re(connect|placement)/.test(id) && !hidden);
    }
    throw new Error("The row has no menu");
  }

  /** The row of the one connection `over` describes: what repairs it there and in its menu. */
  async function row(over: Partial<MeConnectionEntry>) {
    groups = [group("@acme/notes", "Notes", [connection("conn_1", "sam@notes", over)])];
    const page = await open("?connection=conn_1");
    const own = page.row("sam@notes")!;
    const inside = page.elements().filter((element) => own.contains(element));
    const actions = inMenu(inside);
    return {
      menu: actions.map(({ id }) => id),
      refusal: actions.find(({ id }) => id === "reconnect")?.reason,
      text: own.textContent ?? "",
      repairs: inside
        .map(({ attributes }) => attributes.get("data-testid"))
        .filter((id) => id && /^connection-re(connect|placement)/.test(id)),
    };
  }

  it("draws « Reconnecter » on the row of a dead one that can be renewed", async () => {
    const { text, repairs, menu } = await row(RENEWABLE);
    expect(repairs).toEqual(["connection-reconnect-conn_1"]);
    expect(menu).toEqual([]);
    expect(text).toContain("Reconnecter");
  });

  it("draws the reconnection with the scopes asked for, dead or not", async () => {
    for (const needs_reconnection of [false, true]) {
      const asked = { needs_reconnection, requested_scopes: ["mail.send"] };
      const { text, repairs, menu } = await row({ ...RENEWABLE, ...asked });
      expect(repairs).toEqual(["connection-reconnect-scopes-conn_1"]);
      // Without them stays possible, in the menu.
      expect(menu).toEqual(["reconnect"]);
      expect(text).toContain("Reconnecter avec ces droits");
      unmount();
    }
  });

  it("draws nothing on a healthy one, whose menu renews it", async () => {
    const { repairs, menu, refusal } = await row({ ...HEALTHY, ...RENEWABLE });
    expect(repairs).toEqual([]);
    expect(menu).toEqual(["reconnect"]);
    expect(refusal).toBeUndefined();
  });

  it("leaves a refused renewal in the menu with its reason, beside the replacement of a dead one", async () => {
    const asked = { requested_scopes: ["mail.send"] };
    const cases: [Partial<MeConnectionEntry>, string[]][] = [
      [{}, ["reconnect"]],
      [asked, ["reconnect"]],
      [{ ...HEALTHY, ...asked }, ["reconnect"]],
      [{ replacement_space_id: "spc_b" }, ["reconnect", "replacement"]],
    ];
    for (const [over, menu] of cases) {
      const shown = await row(over);
      expect(shown.repairs).toEqual([]);
      expect(shown.menu).toEqual(menu);
      expect(shown.refusal).toContain("Aucun de vos espaces");
      unmount();
    }
  });
});
