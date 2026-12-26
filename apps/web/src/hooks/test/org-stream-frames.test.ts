// SPDX-License-Identifier: Apache-2.0

/**
 * A frame of the organization stream is handled in ITS space (`data.spaceId`): the run detail it
 * patches, the lists it refreshes. Asserted on a real `QueryClient`, with the invalidations
 * recorded instead of run.
 */

import { describe, it, expect } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { EnrichedRun, RunUpdateEvent } from "@appstrate/shared-types";
import {
  broadRunKeys,
  createMessageListInvalidator,
  handleSSEMessage,
} from "../use-global-run-sync.ts";
import {
  ACROSS_SPACES,
  paginatedRunsKeys,
  runKeys,
  runTreeKeys,
  scheduleKeys,
} from "../../lib/query-keys.ts";
import { followRunUpdates } from "../../lib/run-updates.ts";

const ORG = "org_1";

function frame(overrides: Partial<RunUpdateEvent>): string {
  const base: RunUpdateEvent = {
    operation: "UPDATE",
    id: "run_1",
    packageId: "@acme/agent",
    status: "running",
    userId: "usr_1",
    endUserId: null,
    orgId: ORG,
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
  };
  return JSON.stringify({ ...base, ...overrides });
}

function harness() {
  const invalidated: (readonly unknown[])[] = [];
  const scheduled: (readonly unknown[])[] = [];
  const qc = new QueryClient();
  qc.invalidateQueries = ((filters: { queryKey?: readonly unknown[] }) => {
    if (filters.queryKey) invalidated.push(filters.queryKey);
    return Promise.resolve();
  }) as QueryClient["invalidateQueries"];
  const broad = { schedule: (key: readonly unknown[]) => scheduled.push(key), dispose: () => {} };
  return { qc, broad, invalidated, scheduled };
}

describe("handleSSEMessage", () => {
  it("hands the update to what follows runs, whatever its space, until it stops following", () => {
    const { qc, broad } = harness();
    const seen: string[] = [];
    const stop = followRunUpdates({
      onUpdate: ({ id, status }) => seen.push(`${id} ${status}`),
      onOpen: () => {},
    });
    handleSSEMessage(qc, broad, ORG, frame({ status: "running" }));
    handleSSEMessage(qc, broad, ORG, "{bad");
    stop();
    handleSSEMessage(qc, broad, ORG, frame({ status: "success" }));
    expect(seen).toEqual(["run_1 running"]);
  });

  it("patches the run detail of the frame's space, not another's", () => {
    const { qc, broad } = harness();
    qc.setQueryData(runKeys.detail(ORG, "spc_a", "run_1"), { id: "run_1", status: "pending" });
    qc.setQueryData(runKeys.detail(ORG, "spc_b", "run_1"), { id: "run_1", status: "pending" });

    handleSSEMessage(qc, broad, ORG, frame({ status: "running" }));

    expect(qc.getQueryData<EnrichedRun>(runKeys.detail(ORG, "spc_b", "run_1"))?.status).toBe(
      "running",
    );
    expect(qc.getQueryData<EnrichedRun>(runKeys.detail(ORG, "spc_a", "run_1"))?.status).toBe(
      "pending",
    );
  });

  it("schedules the frame's space and the lists spanning spaces, never another space", () => {
    const { qc, broad, scheduled } = harness();

    handleSSEMessage(qc, broad, ORG, frame({}));

    expect(scheduled).toEqual([...broadRunKeys(ORG, "spc_b"), runTreeKeys.of(ORG, "run_1")]);
    const keys = scheduled.map((key) => JSON.stringify(key));
    expect(keys).toContain(JSON.stringify(["paginated-runs", ORG, "spc_b"]));
    expect(keys).toContain(JSON.stringify(["paginated-runs", ORG, ACROSS_SPACES]));
    expect(keys).toContain(JSON.stringify(["agents", ORG, "spc_b"]));
    expect(keys).toContain(JSON.stringify(["packages", "agents", ORG, ACROSS_SPACES]));
    expect(keys.some((key) => key.includes("spc_a"))).toBe(false);
    // No family is left as a bare prefix over every space's lists.
    expect(keys).not.toContain('["paginated-runs"]');
    expect(keys).not.toContain(JSON.stringify(["agents", ORG]));
  });

  it("refreshes what a conversation's panel reads of its runs, whatever the frame's space", () => {
    for (const path of ["runs", "runs/summary", "runs/{id}"]) {
      expect(broadRunKeys(ORG, "spc_b")).toContainEqual(["get", `/api/orgs/{orgId}/${path}`]);
    }
  });

  it("refreshes a schedule's caches in the frame's space and across spaces", () => {
    const { qc, broad, invalidated } = harness();

    handleSSEMessage(qc, broad, ORG, frame({ scheduleId: "sch_1" }));

    expect(invalidated).toContainEqual(scheduleKeys.list(ORG, "spc_b"));
    expect(invalidated).toContainEqual(scheduleKeys.list(ORG, ACROSS_SPACES));
    expect(invalidated).toContainEqual(scheduleKeys.detail(ORG, "spc_b", "sch_1"));
  });

  it("on a terminal status refetches that space's run details and the conversation integrations", () => {
    const { qc, broad, invalidated } = harness();

    handleSSEMessage(qc, broad, ORG, frame({ status: "success" }));

    expect(invalidated).toContainEqual(runKeys.inSpace(ORG, "spc_b"));
    expect(invalidated).not.toContainEqual(runKeys.all);
    expect(invalidated).toContainEqual([
      "get",
      "/api/orgs/{orgId}/chat/sessions/{id}/integrations",
    ]);
  });

  it("ignores a malformed frame and a frame without a space", () => {
    const { qc, broad, scheduled } = harness();
    handleSSEMessage(qc, broad, ORG, "{nope");
    const { spaceId: _omitted, ...withoutSpace } = JSON.parse(frame({}));
    handleSSEMessage(qc, broad, ORG, JSON.stringify(withoutSpace));
    expect(scheduled).toHaveLength(0);
  });
});

describe("the lists that show the reader's messages, moved by their conversations' frames", () => {
  it("are read again once per window, in every space, and no other list is", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    const reads: string[] = [];
    const listed = (org: string, space: string, messages?: boolean) => {
      const queryKey = paginatedRunsKeys.list(org, space, {
        endpoint: "/runs",
        limit: 25,
        messages,
      });
      const queryFn = () => (reads.push(`${org} ${space} ${messages ?? false}`), null);
      return new QueryObserver(qc, { queryKey, queryFn }).subscribe(() => {});
    };
    const leave = [
      listed(ORG, "spc_me", true),
      listed(ORG, ACROSS_SPACES, true),
      listed(ORG, "spc_me"),
      listed("org_2", "spc_me", true),
    ];
    await Bun.sleep(5);
    reads.length = 0;

    const lists = createMessageListInvalidator(() => qc, ORG, 20);
    for (let i = 0; i < 5; i++) lists.schedule();
    expect(reads).toEqual([]);
    await Bun.sleep(60);
    expect(reads).toEqual([`${ORG} spc_me true`, `${ORG} ${ACROSS_SPACES} true`]);

    lists.dispose();
    for (const unsubscribe of leave) unsubscribe();
  });
});
