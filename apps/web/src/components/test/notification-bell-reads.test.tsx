// SPDX-License-Identifier: Apache-2.0

/**
 * What the bell reads and writes, whatever the address: closed, the badge's unread count alone
 * (the rows are an organization-wide read, made while the panel is open); « Tout marquer comme
 * lu » writes in every space it lists.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { SpaceScopedInit } from "../../lib/mark-all-read.ts";

installSpaStorage({ location: { pathname: "/" } });

const { client } = await import("../../api/client.ts");
const { NotificationBell, NotificationContent } = await import("../notification-bell.tsx");
const { useNotifications } = await import("../../hooks/use-notifications.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { render } = await import("../../test/render.tsx");
const { findElement } = await import("../../test/testid-walker.tsx");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
await i18nReady;

const SPACES = [
  testSpace("spc_a", ["agents:read", "runs:read"]),
  testSpace("spc_b", ["agents:read", "runs:read"]),
];

/** The enabled queries of `queryClient`, the org and space listings aside. */
function enabledReads(queryClient: ReturnType<typeof memberSpaceClient>) {
  return queryClient
    .getQueryCache()
    .findAll()
    .filter((query) => (query.options as { enabled?: unknown }).enabled !== false)
    .map((query) => query.queryKey)
    .filter(([head, path]) => head !== "orgs" && path !== "/api/spaces");
}

const COUNT = [
  "get",
  "/api/orgs/{orgId}/notifications/unread-count",
  { params: { path: { orgId: "org_1" } } },
];

describe("the closed bell", () => {
  it("reads the organization's unread count alone, in one space and in « Tous les espaces »", () => {
    for (const spanning of [true, false]) {
      const queryClient = memberSpaceClient(SPACES);
      renderInSpace(<NotificationBell />, { spanning, queryClient, readSpace: false });
      expect(enabledReads(queryClient)).toEqual([COUNT]);
    }
  });

  it("reads the same count on an Organization page, which names no space", () => {
    for (const path of ["/o/acme/catalogue/agent", "/o/acme/settings/general"]) {
      const queryClient = memberSpaceClient(SPACES);
      const slugs = spyOn(orgSlugStore, "getInitialState").mockReturnValue({
        ids: { acme: "org_1" },
      });
      try {
        render(<NotificationBell />, { queryClient, initialEntries: [path] });
      } finally {
        slugs.mockRestore();
      }
      expect(enabledReads(queryClient)).toEqual([COUNT]);
    }
  });
});

describe("the bell's name", () => {
  /** The trigger's name and its badge, for `count` unread. */
  function trigger(count: number) {
    const queryClient = memberSpaceClient(SPACES);
    queryClient.setQueryData(COUNT, { count });
    const html = renderInSpace(<NotificationBell />, { spanning: true, queryClient });
    const button = html.match(/<button[^>]*>/)![0];
    return {
      name: button.match(/aria-label="([^"]*)"/)![1],
      badge: html.match(/<span[^>]*>/)?.[0],
    };
  }

  it("says how many wait, once: the badge is left out of the reading", async () => {
    await i18n.changeLanguage("fr");
    expect(trigger(17).name).toBe("Notifications, 17 non lues");
    expect(trigger(1).name).toBe("Notifications, 1 non lue");
    expect(trigger(17).badge).toContain('aria-hidden="true"');
    expect(trigger(17).badge).not.toContain("aria-label");
    await i18n.changeLanguage("en");
    try {
      expect(trigger(17).name).toBe("Notifications, 17 unread");
      expect(trigger(1).name).toBe("Notifications, 1 unread");
    } finally {
      await i18n.changeLanguage("fr");
    }
  });

  it("is the bare word when nothing waits", () => {
    expect(trigger(0)).toEqual({ name: "Notifications", badge: undefined });
  });
});

describe("the open bell", () => {
  it("reads the 20 latest, or the 20 latest unread", () => {
    for (const unread of [false, true]) {
      const queryClient = memberSpaceClient(SPACES);
      function List() {
        useNotifications({ unread, enabled: true });
        return null;
      }
      renderInSpace(<List />, { spanning: false, queryClient });
      expect(JSON.parse(JSON.stringify(enabledReads(queryClient)))).toEqual([
        [
          "get",
          "/api/orgs/{orgId}/notifications",
          {
            params: {
              path: { orgId: "org_1" },
              query: unread ? { limit: 20, unread: true } : { limit: 20 },
            },
          },
        ],
      ]);
    }
  });

  it("marks all read in every space the reader enters, from a single space too", async () => {
    const put = spyOn(client, "PUT").mockResolvedValue({ data: undefined });
    let markAllRead = () => {};
    function Probe() {
      const panel = findElement<{ markAllRead: () => void }>(
        NotificationBell({}),
        ({ type }) => type === NotificationContent,
      );
      markAllRead = panel!.props.markAllRead;
      return null;
    }
    try {
      renderInSpace(<Probe />, {
        spanning: false,
        // A closed space not joined is listed, never entered: it sends the reader nothing.
        queryClient: memberSpaceClient([...SPACES, { ...testSpace("spc_c", []), access: "none" }]),
      });
      markAllRead();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        put.mock.calls.map((call) => (call[1] as SpaceScopedInit).params.header["X-Space-Id"]),
      ).toEqual(["spc_a", "spc_b"]);
    } finally {
      put.mockRestore();
    }
  });
});
