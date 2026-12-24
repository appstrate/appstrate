// SPDX-License-Identifier: Apache-2.0

/**
 * Which reads of the runs fold the conversations: the ones that draw or count lines, never the ones
 * that count runs in flight or ask whether a run exists. The key and the request say the same.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage();

const { client } = await import("../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { useAgentLatestRunAcross, useAgentRunsInFlightAcross, useFirstRunsPage, useRuns } =
  await import("../use-paginated-runs.ts");
const { useUnreadRunCount } = await import("../use-run-reads.ts");

let get: ReturnType<typeof spyOn>;
beforeEach(() => {
  get = spyOn(client, "GET").mockResolvedValue({
    data: { object: "list", data: [], total: 0, hasMore: false },
  });
});
afterEach(() => get.mockRestore());

/** The filters `use` puts in its key, and the query it sends. */
async function readOf(use: () => unknown) {
  get.mockClear();
  const queryClient = memberSpaceClient([testSpace("spc_a", ["agents:read", "runs:read"])]);
  function Probe() {
    use();
    return null;
  }
  renderInSpace(<Probe />, { spanning: false, queryClient });
  const [read] = queryClient.getQueryCache().findAll({ queryKey: ["paginated-runs"] });
  await read!.fetch();
  const [, init] = get.mock.calls[0] as [string, { params: { query: Record<string, unknown> } }];
  return { key: read!.queryKey[3] as Record<string, unknown>, query: init.params.query };
}

const AGENT = "@acme/reporter";

describe("a read of the runs", () => {
  it("folds the conversations of every list, and of the unread count", async () => {
    for (const use of [
      () => useRuns({ level: "root" }),
      () => useRuns({ spanning: true }),
      () => useRuns({ packageId: AGENT }),
      () => useRuns({ scheduleId: "sch_1" }),
      () => useFirstRunsPage({ level: "sub", limit: 1 }),
      () => useUnreadRunCount(),
    ]) {
      const { key, query } = await readOf(use);
      expect([key.fold, query.fold]).toEqual(["conversation", "conversation"]);
    }
  });

  it("counts every run in flight, and finds the latest run itself", async () => {
    for (const use of [
      () => useAgentLatestRunAcross(AGENT, { enabled: true }),
      () => useAgentRunsInFlightAcross(AGENT, { enabled: true }),
      () => useFirstRunsPage({ status: ["running"], limit: 1, everyRun: true }),
    ]) {
      const { key, query } = await readOf(use);
      expect([key.fold, query.fold]).toEqual([undefined, undefined]);
    }
  });

  it("asks for the fields a read names, and keys it apart from the whole rows", async () => {
    const { key, query } = await readOf(() => useFirstRunsPage({ fields: ["status", "cost"] }));
    expect([key.fields, query.fields]).toEqual(["status,cost", "status,cost"]);
    expect((await readOf(() => useRuns({}))).key.fields).toBeUndefined();
  });

  it("names a side of the mode only when one is picked", async () => {
    for (const inConversation of [undefined, true, false]) {
      const { key, query } = await readOf(() => useRuns({ inConversation }));
      expect([key.inConversation, query.in_conversation]).toEqual([inConversation, inConversation]);
    }
  });
});
