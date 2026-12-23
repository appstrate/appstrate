// SPDX-License-Identifier: Apache-2.0

/**
 * A notification is read by following its row, however it opens, and by the run's page showing the
 * agent's message, and by its own page; one already read writes nothing. The panel's list and its
 * switch, once open.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useEffect, useState } from "react";
import { Route, Routes, useNavigate } from "react-router";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { useNotifications } = await import("../../hooks/use-notifications.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { mountNode } = await import("../../test/mount-node.tsx");
const { makeNotification } = await import("../../test/notification-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { findElement } = await import("../../test/testid-walker.tsx");
const { breadcrumbStore } = await import("../../stores/breadcrumb-store.ts");
const { Popover } = await import("@appstrate/ui/components/popover");
const { NotificationBell, NotificationContent } = await import("../notification-bell.tsx");
const { NotificationItem } = await import("../notification-item.tsx");
const { NotificationDetailPage } = await import("../../pages/notification-detail.tsx");
const { HeaderSlotOutlet, ShellFrameProvider } = await import("../shell-header-slots.tsx");
const { RunMessageNotice } = await import("../run-detail/run-message-notice.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const SPACES = [testSpace("spc_a", ["runs:read"]), testSpace("spc_b", ["runs:read"])];
const RUN = "/o/acme/s/spc_a/agents/@acme/worker/runs/run_1";
const READ_AT = "2026-09-10T11:00:00.000Z";

let put: ReturnType<typeof spyOn>;
let get: ReturnType<typeof spyOn>;
let unmount = () => {};
let answer: unknown;
const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1", other: "org_2" } }));
afterAll(() => orgSlugStore.setState(slugs, true));
beforeEach(() => {
  put = spyOn(client, "PUT").mockResolvedValue({ data: undefined, response: new Response() });
  get = spyOn(client, "GET").mockImplementation((async (path: string) => ({
    data: path === "/api/notifications/{id}" ? answer : { object: "list", data: [] },
    response: new Response(),
  })) as never);
});
afterEach(() => {
  unmount();
  unmount = () => {};
  put.mockRestore();
  get.mockRestore();
});

const written = () =>
  put.mock.calls.map(([path, init]: unknown[]) => [path, (init as { params: unknown }).params]);
const readIn = (space: string) => [
  "/api/notifications/{id}/read",
  { header: { "X-Org-Id": "org_1", "X-Space-Id": space }, path: { id: "ntf_1" } },
];

describe("following a row", () => {
  /** Follows the row of `notification`; how often the panel was told this tab leaves. */
  async function follow(
    notification: ReturnType<typeof makeNotification>,
    handler: "onClick" | "onAuxClick",
    pressed: object,
  ) {
    let left = 0;
    const row = await mountNode(
      container(),
      <NotificationItem notification={notification} onLeave={() => left++} />,
      SPACES,
    );
    unmount = row.unmount;
    const link = row.elements().find(({ tagName }) => tagName === "A")!;
    const props = link[Object.keys(link).find((key) => key.startsWith("__reactProps$"))!] as Record<
      string,
      (event: object) => void
    >;
    await act(async () =>
      props[handler]!({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault() {},
        currentTarget: link,
        ...pressed,
      }),
    );
    return left;
  }

  it("reads it in its own space and closes the panel on a plain click", async () => {
    const elsewhere = makeNotification("credential_needs_reconnection", { spaceId: "spc_b" });
    expect(await follow(elsewhere, "onClick", {})).toBe(1);
    expect(written()).toEqual([readIn("spc_b")]);
  });

  it("reads it and leaves the panel open in a new tab, a middle click included", async () => {
    expect(await follow(makeNotification("run_failed"), "onClick", { metaKey: true })).toBe(0);
    unmount();
    expect(await follow(makeNotification("run_failed"), "onAuxClick", { button: 1 })).toBe(0);
    expect(written()).toEqual([readIn("spc_a"), readIn("spc_a")]);
  });

  it("writes nothing for one already read", async () => {
    const read = makeNotification("run_failed", { read_at: READ_AT });
    expect(await follow(read, "onClick", {})).toBe(1);
    expect(written()).toEqual([]);
  });
});

describe("a run's page showing its agent's message", () => {
  async function open(notification: ReturnType<typeof makeNotification>) {
    answer = notification;
    const page = await mountNode(
      container(),
      <RunMessageNotice runId="run_1" />,
      SPACES,
      "/o/acme/s/spc_a/agents/@acme/worker/runs/run_1?notification=ntf_1",
    );
    unmount = page.unmount;
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
    return page.text();
  }

  it("reads it once shown", async () => {
    expect(await open(makeNotification("agent_message"))).toContain("Factures prêtes");
    expect(written()).toEqual([readIn("spc_a")]);
  });

  it("writes nothing for a message already read, nor for a notification it does not show", async () => {
    await open(makeNotification("agent_message", { read_at: READ_AT }));
    unmount();
    expect(await open(makeNotification("agent_message", { runId: "run_2" }))).toBe("");
    unmount();
    expect(await open(makeNotification("run_failed"))).toBe("");
    expect(written()).toEqual([]);
  });
});

describe("a notification's own page", () => {
  /** The page with the shell's header, where its title and its action stand. */
  async function open(notification: ReturnType<typeof makeNotification>) {
    answer = notification;
    const page = await mountNode(
      container(),
      <ShellFrameProvider>
        <HeaderSlotOutlet slot="lead" />
        <HeaderSlotOutlet slot="actions" />
        <Routes>
          <Route path="/o/:org/s/:space/notifications/:id" element={<NotificationDetailPage />} />
        </Routes>
      </ShellFrameProvider>,
      SPACES,
      "/o/acme/s/spc_a/notifications/ntf_1",
    );
    unmount = page.unmount;
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
    return page;
  }

  /** The header's action: its words and its address. */
  const action = (page: Awaited<ReturnType<typeof open>>) => {
    const link = page
      .elements()
      .find(({ attributes }) => attributes.get("data-page-action") === "open-target")!;
    return [link.textContent, link.attributes.get("href")];
  };

  it("sits under the history in the header's trail", async () => {
    await open(makeNotification("agent_message"));
    expect(breadcrumbStore.getState().entries).toEqual([
      { label: "Notifications", href: "/o/acme/me/notifications" },
      { label: "Factures prêtes" },
    ]);
  });

  it("reads it, and offers its action", async () => {
    const page = await open(makeNotification("credential_needs_reconnection"));
    expect(page.text()).toContain("Notes à reconnecter");
    expect(page.text()).toContain("sam@notes.test");
    expect(action(page)).toEqual(["Reconnecter", "/account/connections"]);
    // Its target is the reader's own: no link to give.
    expect(page.text()).not.toContain("Actions");
    expect(written()).toEqual([readIn("spc_a")]);
  });

  it("shows an agent's message in full, its action being the run", async () => {
    const page = await open(makeNotification("agent_message", { read_at: READ_AT }));
    expect(page.text()).toContain("Message de Worker");
    expect(page.text()).toContain("12 factures attendent votre relecture.");
    expect(action(page)).toEqual(["Voir l'exécution", `${RUN}?notification=ntf_1`]);
    expect(page.text()).toContain("Actions");
    expect(written()).toEqual([]);
  });
});

describe("the open panel", () => {
  it("lists the latest, then the unread ones alone once « Non lues » is pressed", async () => {
    const LIST = "/api/orgs/{orgId}/notifications";
    get.mockImplementation(
      async (path: string, init: { params: { query?: { unread?: boolean } } }) => {
        const read = makeNotification("agent_message", { id: "ntf_2", read_at: READ_AT });
        const rows = [makeNotification("run_failed"), ...(init.params.query?.unread ? [] : [read])];
        const data = path === LIST ? { object: "list", data: rows } : { count: 1 };
        return { data, response: new Response() };
      },
    );
    let setOpen = (_open: boolean) => {};
    // The popover itself needs a layout: its panel is drawn in place, on the bell's own state.
    function Bell() {
      const bell = NotificationBell({});
      const popover = findElement<{ onOpenChange: (open: boolean) => void }>(
        bell,
        ({ type }) => type === Popover,
      );
      useEffect(() => {
        setOpen = popover!.props.onOpenChange;
      });
      return findElement(bell, ({ type }) => type === NotificationContent);
    }
    const panel = await mountNode(container(), <Bell />, SPACES);
    unmount = panel.unmount;
    const settle = () =>
      act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
    const reads = () => get.mock.calls.filter(([path]: unknown[]) => path === LIST).length;
    await settle();
    expect(reads()).toBe(0);

    await act(async () => setOpen(true));
    await settle();
    expect(panel.text()).toContain("Worker");
    expect(panel.text()).toContain("Factures prêtes");

    await panel.press("Non lues");
    await settle();
    expect(reads()).toBe(2);
    expect(panel.text()).toContain("Worker");
    expect(panel.text()).not.toContain("Factures prêtes");
  });
});

describe("the list", () => {
  it("keeps its rows while the other filter is read, never another organization's", async () => {
    let show: { unread: (on: boolean) => void; go: (to: string) => void };
    function List() {
      const [unread, setUnread] = useState(false);
      const navigate = useNavigate();
      const { data } = useNotifications({ unread, enabled: true });
      useEffect(() => {
        show = { unread: setUnread, go: (to) => void navigate(to) };
      }, [navigate]);
      return <p>{data?.map(({ id }) => id).join() ?? "nothing"}</p>;
    }
    const list = "/api/orgs/{orgId}/notifications";
    get.mockImplementation(
      async (
        path: string,
        { params }: { params: { path?: { orgId: string }; query?: { unread?: boolean } } },
      ) => {
        // Only the first list ever answers.
        if (path === list && (params.query?.unread || params.path?.orgId !== "org_1")) {
          await new Promise(() => {});
        }
        const data = path === list ? [makeNotification("run_failed")] : [];
        return { data: { object: "list", data, hasMore: false }, response: new Response() };
      },
    );
    const mounted = await mountNode(container(), <List />, SPACES);
    unmount = mounted.unmount;
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 5))));
    expect(mounted.text()).toBe("ntf_1");
    await act(async () => show.unread(true));
    expect(mounted.text()).toBe("ntf_1");
    await act(async () => show.go("/o/other/s/all/dashboard"));
    expect(mounted.text()).toBe("nothing");
  });
});
