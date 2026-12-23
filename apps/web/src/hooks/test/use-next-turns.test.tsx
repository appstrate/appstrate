// SPDX-License-Identifier: Apache-2.0

/** The runs that continue the one on screen follow the realtime events: nothing polls. */

import { afterEach, describe, expect, it, jest } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { createBroadInvalidator, handleSSEMessage } = await import("../use-global-run-sync.ts");
const { useNextTurns } = await import("../use-next-turns.ts");
const { makeRun } = await import("../../test/run-fixture.ts");
const { memberSpaceClient, renderInSpace } = await import("../../test/space-context.ts");

/** The launch of a run that continues `run_1`, as the stream says it. */
const LAUNCHED = JSON.stringify({
  operation: "INSERT",
  id: "run_2",
  packageId: "@acme/reporter",
  status: "pending",
  userId: null,
  endUserId: null,
  orgId: "org_1",
  spaceId: "spc_a",
  scheduleId: null,
  rootRunId: null,
  previousResponseId: "run_1",
  conversationId: "run_1",
  error: null,
  modelError: null,
  startedAt: null,
  completedAt: null,
  duration: null,
});

/** The key the page's read is under. */
function keyOfRead() {
  const queryClient = memberSpaceClient([]);
  function Probe() {
    useNextTurns(makeRun({ id: "run_1" }));
    return null;
  }
  renderInSpace(<Probe />, { spanning: false, queryClient });
  return queryClient
    .getQueryCache()
    .getAll()
    .find(({ queryKey }) => queryKey[1] === "/api/orgs/{orgId}/runs")!.queryKey;
}

describe("the runs that continue the one on screen", () => {
  afterEach(() => jest.useRealTimers());

  it("are read again when one is launched, never on their own", async () => {
    const queryKey = keyOfRead();
    jest.useFakeTimers();
    const queryClient = new QueryClient();
    let reads = 0;
    const leave = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () => ++reads,
      staleTime: Infinity,
    }).subscribe(() => {});
    const settle = async (ms: number) => {
      jest.advanceTimersByTime(ms);
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
    };
    const broad = createBroadInvalidator(() => queryClient);
    await settle(1);
    await settle(60_000);
    expect(reads).toBe(1);

    handleSSEMessage(queryClient, broad, "org_1", LAUNCHED);
    await settle(3000);
    expect(reads).toBe(2);
    leave();
  });
});
