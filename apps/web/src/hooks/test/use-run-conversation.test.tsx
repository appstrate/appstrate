// SPDX-License-Identifier: Apache-2.0

/** The one read of a conversation's messages: every page of the org route, refreshed by its own runs' events. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { RunUpdateEvent } from "@appstrate/shared-types";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { handleSSEMessage } = await import("../use-global-run-sync.ts");
const { runConversationQuery } = await import("../use-run-conversation.ts");
const { runConversationKeys } = await import("../../lib/query-keys.ts");
const { makeRun } = await import("../../test/run-fixture.ts");

let get: ReturnType<typeof spyOn>;
beforeEach(() => {
  get = spyOn(client, "GET");
});
afterEach(() => get.mockRestore());

type Asked = [string, { params: { path: unknown; query: Record<string, unknown> } }];

describe("a conversation's read", () => {
  it("follows the pages to the last, with what a message's line draws and nothing heavier", async () => {
    get
      .mockResolvedValueOnce({ data: { data: [{ id: "c" }, { id: "b" }], hasMore: true } })
      .mockResolvedValueOnce({ data: { data: [{ id: "a" }], hasMore: false } });
    const rows = await new QueryClient().fetchQuery(runConversationQuery("org_1", "a"));

    expect(rows.map((run) => run.id)).toEqual(["c", "b", "a"]);
    const asked = get.mock.calls as Asked[];
    expect(asked.map(([path]) => path)).toEqual(Array(2).fill("/api/orgs/{orgId}/runs"));
    expect(asked.map(([, init]) => init.params.query.startingAfter)).toEqual([undefined, "b"]);
    for (const [, init] of asked) {
      expect(init.params.query).toMatchObject({ conversation_id: "a", limit: 100 });
      const fields = String(init.params.query.fields).split(",");
      expect(fields).toEqual([...new Set(fields)]);
      for (const field of ["sub_runs", "previous_run", "unread", "user_name", "schedule_name"]) {
        expect(fields).toContain(field);
      }
      for (const field of ["conversation", "result", "input"]) expect(fields).not.toContain(field);
    }
  });

  it("asks for the reader's chat messages where the list holds them, apart from the read without", async () => {
    get.mockResolvedValue({ data: { data: [], hasMore: false } });
    const queryClient = new QueryClient();
    await queryClient.fetchQuery(runConversationQuery("org_1", "a"));
    await queryClient.fetchQuery(runConversationQuery("org_1", "a", true));
    const asked = (get.mock.calls as Asked[]).map(([, { params }]) => params.query);
    expect(asked.map((query) => query.include_messages)).toEqual([undefined, true]);
    for (const query of asked) expect(String(query.fields)).toContain("message_session_id");
  });

  /** The conversations a frame has read again, the messages of `run_1` being on screen. */
  function moved(over: Partial<RunUpdateEvent>) {
    const queryClient = new QueryClient();
    queryClient.setQueryData(runConversationQuery("org_1", "run_1").queryKey, [
      makeRun({ id: "run_2" }),
      makeRun({ id: "run_1" }),
    ]);
    const scheduled: (readonly unknown[])[] = [];
    const frame: RunUpdateEvent = {
      operation: "INSERT",
      id: "run_9",
      packageId: "@acme/agent",
      status: "pending",
      userId: null,
      endUserId: null,
      orgId: "org_1",
      spaceId: "spc_b",
      scheduleId: null,
      rootRunId: null,
      previousResponseId: null,
      conversationId: null,
      error: null,
      modelError: null,
      startedAt: null,
      completedAt: null,
      duration: null,
      ...over,
    };
    const broad = { schedule: (key: readonly unknown[]) => scheduled.push(key), dispose() {} };
    handleSSEMessage(queryClient, broad, "org_1", JSON.stringify(frame));
    return scheduled.filter(([family]) => family === runConversationKeys.all[0]);
  }

  it("is read again for its messages and for the runs below them, whose frames name their root alone", () => {
    const held = [runConversationKeys.inOrg("org_1")];
    expect(moved({ previousResponseId: "run_2", conversationId: "run_1" })).toEqual(held);
    expect(moved({ rootRunId: "run_other" })).toEqual(held);
  });
});
