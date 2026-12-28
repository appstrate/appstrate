// SPDX-License-Identifier: Apache-2.0

/** The one read of a conversation's messages: every page of the org route, refreshed by its own runs' events. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { EnrichedRun, RunUpdateEvent } from "@appstrate/shared-types";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { handleSSEMessage, trackStreamGaps } = await import("../use-global-run-sync.ts");
const { runConversationQuery } = await import("../use-run-conversation.ts");
const { runConversationKeys, runKeys } = await import("../../lib/query-keys.ts");
const { makeRun } = await import("../../test/run-fixture.ts");

let get: ReturnType<typeof spyOn>;
beforeEach(() => {
  get = spyOn(client, "GET");
});
afterEach(() => get.mockRestore());

type Asked = [string, { params: { path: unknown; query: Record<string, unknown> } }];

describe("a conversation's read", () => {
  it("follows the pages to the last, with what a message draws at once and nothing heavier", async () => {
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
      for (const field of ["status", "previous_response_id", "sub_runs"]) {
        expect(fields).toContain(field);
      }
      // Read again whenever a run moves: neither what was asked, what came of it, nor the sum.
      for (const field of ["conversation", "file_counts", "input", "result"]) {
        expect(fields).not.toContain(field);
      }
    }
  });

  it("is read again after a gap, whose lost frames may have been of its runs", async () => {
    get.mockResolvedValue({ data: { data: [], hasMore: false } });
    const queryClient = new QueryClient();
    const options = runConversationQuery("org_1", "run_1");
    const stop = new QueryObserver(queryClient, options).subscribe(() => {});
    await Bun.sleep(1);
    expect(get).toHaveBeenCalledTimes(1);
    const stream = trackStreamGaps(() => queryClient, "org_1", "scope");
    stream.missed();
    stream.connected(20_000);
    await Bun.sleep(1);
    expect(get).toHaveBeenCalledTimes(2);
    stop();
  });

  /** What a frame has read again, the messages of `run_1` and the details `held` being on screen. */
  function moved(over: Partial<RunUpdateEvent>, held: readonly EnrichedRun[] = []) {
    const queryClient = new QueryClient();
    queryClient.setQueryData(runConversationQuery("org_1", "run_1").queryKey, [
      makeRun({ id: "run_2" }),
      makeRun({ id: "run_1" }),
    ]);
    for (const run of held) queryClient.setQueryData(runKeys.detail("org_1", "spc_b", run.id), run);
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
    return scheduled;
  }
  const conversationsMoved = (over: Partial<RunUpdateEvent>) =>
    moved(over).filter(([family]) => family === runConversationKeys.all[0]);

  it("is read again for its messages and for the runs below them, whose frames name their root alone", () => {
    const held = [runConversationKeys.of("org_1", "run_1")];
    expect(conversationsMoved({ previousResponseId: "run_2", conversationId: "run_1" })).toEqual(
      held,
    );
    expect(conversationsMoved({ rootRunId: "run_2" })).toEqual(held);
  });

  it("reads again the run that waits there for the answer the frame may be, and no other", () => {
    const question = {
      asked: null,
      awaiting: "user",
      can_answer: true,
      can_abandon: true,
      answer: null,
    } as const;
    const run = (id: string, over: Partial<EnrichedRun>) =>
      makeRun({ id, conversation_id: "run_1", ...over });
    const details = [
      run("run_2", { status: "input_required", question }),
      run("run_3", { status: "success" }),
      run("run_4", { status: "input_required", question, conversation_id: "run_0" }),
    ];
    const frame = { previousResponseId: "run_2", conversationId: "run_1" };
    const read = moved(frame, details).map((key) => JSON.stringify(key));
    const detail = (id: string) => JSON.stringify(runKeys.detail("org_1", "spc_b", id));
    expect(read).toContain(detail("run_2"));
    expect(read).not.toContain(detail("run_3"));
    expect(read).not.toContain(detail("run_4"));
  });
});
