// SPDX-License-Identifier: Apache-2.0

/**
 * A list spanning spaces does not poll: the organization's realtime stream keeps runs and chat
 * live, and the other resources refresh on navigation and focus like a list inside one space.
 * Only the notification feed keeps its own backstop poll, in a space and across spaces alike.
 */

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { render } = await import("../../test/render.tsx");
const { useRuns } = await import("../use-paginated-runs.ts");
const { useAllSchedules } = await import("../use-schedules.ts");
const { useFiles, useFilesPaged } = await import("../use-files.ts");
const { useAgents, usePackageList } = await import("../use-packages.ts");
const { useNotifications, useUnreadCount } = await import("../use-notifications.ts");

/** The `refetchInterval` the hook's query was built with, keyed under `prefix`. */
function intervalOf(useHook: () => unknown, ...prefix: string[]): unknown {
  const queryClient = new QueryClient();
  function Probe() {
    useHook();
    return null;
  }
  render(<Probe />, { queryClient });
  const query = queryClient.getQueryCache().findAll({ queryKey: prefix })[0];
  expect(query).toBeDefined();
  return (query!.options as { refetchInterval?: unknown }).refetchInterval;
}

describe("a list spanning spaces", () => {
  it("does not poll the runs list", () => {
    expect(
      intervalOf(() => useRuns({ spanning: true, limit: 15 }), "paginated-runs"),
    ).toBeUndefined();
  });

  it("does not poll the schedules list", () => {
    expect(intervalOf(() => useAllSchedules({ spanning: true }), "schedules")).toBeUndefined();
  });

  it("does not poll the agent index or a package index", () => {
    expect(intervalOf(() => useAgents({ spanning: true }), "agents")).toBeUndefined();
    expect(intervalOf(() => usePackageList("skill", true), "packages")).toBeUndefined();
  });

  it("does not poll the files lists", () => {
    expect(
      intervalOf(() => useFilesPaged({ spanning: true }), "get", "/api/orgs/{orgId}/files"),
    ).toBeUndefined();
    expect(
      intervalOf(() => useFiles({ spanning: true }), "get", "/api/orgs/{orgId}/files"),
    ).toBeUndefined();
  });

  it("keeps polling the notification feed and its count at one pace, across spaces or in one", () => {
    // A notification comes of a run or a share: the 5-minute backstop, across spaces too.
    expect(
      intervalOf(
        () => useNotifications({ spanning: true }),
        "get",
        "/api/orgs/{orgId}/notifications",
      ),
    ).toBe(300_000);
    expect(
      intervalOf(
        () => useUnreadCount({ spanning: true }),
        "get",
        "/api/orgs/{orgId}/notifications/unread-count",
      ),
    ).toBe(300_000);
    // One space's feed and its count: the stream keeps them live, the poll is the backstop —
    // both, or a missed share leaves the badge and the bell disagreeing.
    expect(intervalOf(() => useNotifications(), "get", "/api/notifications")).toBe(300_000);
    expect(intervalOf(() => useUnreadCount(), "get", "/api/notifications/unread-count")).toBe(
      300_000,
    );
  });
});
