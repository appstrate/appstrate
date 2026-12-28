// SPDX-License-Identifier: Apache-2.0

/**
 * Which door a page of the Runs list asks: the current space's `GET /api/runs` unless it spans
 * spaces, then `GET /api/orgs/{orgId}/runs`, naming no space. An agent's runs are the same list
 * narrowed by `packageId`, on either door.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { fetchRunPage } = await import("../use-paginated-runs.ts");

const PAGE = { object: "list", data: [], total: 0, hasMore: false };

let get: ReturnType<typeof spyOn>;
beforeEach(() => {
  get = spyOn(client, "GET").mockResolvedValue({ data: PAGE });
});
afterEach(() => get.mockRestore());

describe("fetchRunPage", () => {
  it("asks the current space unless it spans spaces", async () => {
    await fetchRunPage({
      status: ["failed"],
      search: "rap",
      acrossOrgId: null,
      limit: 15,
    });
    expect(get.mock.calls).toEqual([
      [
        "/api/runs",
        {
          params: {
            query: {
              limit: 15,
              startingAfter: undefined,
              user: undefined,
              kind: undefined,
              status: ["failed"],
              q: "rap",
              unread: undefined,
            },
            header: { "X-Org-Id": undefined, "X-Space-Id": undefined },
          },
        },
      ],
    ]);
  });

  it("asks the org route naming no space, the other filters unchanged", async () => {
    await fetchRunPage({
      user: "me",
      kind: "inline",
      acrossOrgId: "org_1",
      limit: 15,
      startingAfter: "run_15",
    });
    expect(get.mock.calls).toEqual([
      [
        "/api/orgs/{orgId}/runs",
        {
          params: {
            path: { orgId: "org_1" },
            query: {
              limit: 15,
              startingAfter: "run_15",
              user: "me",
              kind: "inline",
              status: undefined,
              q: undefined,
              unread: undefined,
            },
          },
        },
      ],
    ]);
  });

  it("narrows either door to one agent with packageId", async () => {
    for (const acrossOrgId of [null, "org_1"]) {
      await fetchRunPage({ packageId: "@acme/reporter", acrossOrgId, limit: 25 });
    }
    expect(
      (get.mock.calls as [string, { params: { query: { packageId?: string } } }][]).map(
        ([path, init]) => [path, init.params.query.packageId],
      ),
    ).toEqual([
      ["/api/runs", "@acme/reporter"],
      ["/api/orgs/{orgId}/runs", "@acme/reporter"],
    ]);
  });

  it("folds the conversations and names their side on every door, a schedule's included", async () => {
    for (const door of [{}, { acrossOrgId: "org_1" }, { scheduleId: "sch_1" }]) {
      await fetchRunPage({
        acrossOrgId: null,
        fold: "conversation",
        inConversation: false,
        limit: 25,
        ...door,
      });
    }
    const asked = get.mock.calls as [string, { params: { query: Record<string, unknown> } }][];
    expect(asked.map(([path]) => path)).toEqual([
      "/api/runs",
      "/api/orgs/{orgId}/runs",
      "/api/schedules/{id}/runs",
    ]);
    for (const [, init] of asked) {
      expect(init.params.query).toMatchObject({ fold: "conversation", in_conversation: false });
    }
  });

  it("sends the period as a start date counted back from the request, with the unread runs only", async () => {
    const now = spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-16T12:00:00.000Z"));
    try {
      await fetchRunPage({
        packageId: "@acme/reporter",
        period: "7d",
        unread: true,
        acrossOrgId: null,
        limit: 25,
      });
    } finally {
      now.mockRestore();
    }
    const [, init] = get.mock.calls[0] as [string, { params: { query: Record<string, unknown> } }];
    expect(init.params.query).toMatchObject({
      packageId: "@acme/reporter",
      start_date: "2026-12-09T12:00:00.000Z",
      unread: true,
    });
  });

  it("asks for the messages of the chat only when told to", async () => {
    const asked = async (messages?: boolean) => {
      get.mockClear();
      await fetchRunPage({ messages, acrossOrgId: null, limit: 15 });
      return (get.mock.calls[0]![1] as { params: { query: object } }).params.query;
    };
    expect(await asked(true)).toMatchObject({ include_messages: true });
    expect(await asked()).toMatchObject({ include_messages: undefined });
  });
});
