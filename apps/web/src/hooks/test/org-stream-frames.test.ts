// SPDX-License-Identifier: Apache-2.0

/**
 * A frame of the organization stream is handled in ITS space (`data.spaceId`): the run detail it
 * patches, the lists it refreshes. Asserted on a real `QueryClient`, with the invalidations
 * recorded instead of run.
 */

import { describe, it, expect } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { EnrichedRun, RunUpdateEvent } from "@appstrate/shared-types";
import { broadRunKeys, handleSSEMessage } from "../use-global-run-sync.ts";
import {
  ACROSS_SPACES,
  runConversationKeys,
  runKeys,
  runTreeKeys,
  scheduleKeys,
} from "../../lib/query-keys.ts";
import { followRunUpdates } from "../../lib/run-updates.ts";
import { makeRun } from "../../test/run-fixture.ts";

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

  it("forgets the detail of a run that ended while nobody read it, whose results it lacks", () => {
    const { qc, broad } = harness();
    const [held, other] = ["run_1", "run_2"].map((id) => runKeys.detail(ORG, "spc_b", id));
    for (const key of [held!, other!]) qc.setQueryData(key, { status: "running" });
    handleSSEMessage(qc, broad, ORG, frame({ status: "success" }));
    expect(qc.getQueryData(held!)).toBeUndefined();
    expect(qc.getQueryData<EnrichedRun>(other!)?.status).toBe("running");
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

  describe("reads again, of the exchanges held, those it moves and those not read yet", () => {
    const NOT_READ = "run_n";
    const HELD = {
      run_a: [makeRun({ id: "run_a2", conversation_id: "run_a" }), makeRun({ id: "run_a" })],
      run_b: [makeRun({ id: "run_b" })],
      // Its message was launched by a run of a tree, whose root is no message of it.
      run_c: [makeRun({ id: "run_c", root_run_id: "run_root" })],
    };
    const cases: [string, Partial<RunUpdateEvent>, string[]][] = [
      ["a run that continues one", { id: "run_a3", conversationId: "run_a" }, ["run_a"]],
      ["the run that opened one", { id: "run_a" }, ["run_a"]],
      ["a run below a message", { rootRunId: "run_a2" }, ["run_a"]],
      ["a run below a message that is in a tree", { rootRunId: "run_root" }, ["run_c"]],
      [
        "a run below a message, that continues another exchange",
        { rootRunId: "run_a", conversationId: "run_b" },
        ["run_a", "run_b"],
      ],
      ["an unrelated run", {}, []],
      ["an unrelated run of a tree", { rootRunId: "run_9" }, []],
    ];
    for (const [name, over, moved] of cases) {
      it(name, () => {
        const { qc, broad, scheduled } = harness();
        for (const org of [ORG, "org_2"]) {
          for (const [key, runs] of Object.entries(HELD)) {
            qc.setQueryData(runConversationKeys.of(org, key), runs);
          }
          qc.getQueryCache().build(qc, { queryKey: runConversationKeys.of(org, NOT_READ) });
        }
        handleSSEMessage(qc, broad, ORG, frame(over));
        expect(scheduled.filter(([family]) => family === runConversationKeys.all[0])).toEqual(
          [...moved, NOT_READ].map((key) => runConversationKeys.of(ORG, key)),
        );
      });
    }
  });

  it("reads again the run it continues, whose question it may answer", () => {
    const { qc, broad, scheduled } = harness();
    handleSSEMessage(qc, broad, ORG, frame({ previousResponseId: "run_0" }));
    expect(scheduled).toContainEqual(runKeys.detail(ORG, "spc_b", "run_0"));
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

  it("refreshes the space's schedules once a run that continues another is over, whatever launched it", () => {
    const schedules = [
      scheduleKeys.list(ORG, "spc_b"),
      scheduleKeys.list(ORG, ACROSS_SPACES),
      scheduleKeys.detailsInSpace(ORG, "spc_b"),
    ];
    const refreshed = (over: Partial<RunUpdateEvent>) => {
      const { qc, broad, scheduled } = harness();
      handleSSEMessage(qc, broad, ORG, frame({ status: "success", ...over }));
      return scheduled.filter(([family]) => /^schedule/.test(String(family)));
    };
    // The run that opened the conversation was deleted, or the one before.
    expect(refreshed({ previousResponseId: "run_0", conversationId: "run_0" })).toEqual(schedules);
    expect(refreshed({ conversationId: "run_0" })).toEqual(schedules);
    expect(refreshed({})).toEqual([]);
    expect(refreshed({ previousResponseId: "run_0", status: "running" })).toEqual([]);
    // The prefix reaches the page of any schedule of the space.
    expect(scheduleKeys.detail(ORG, "spc_b", "sch_1").slice(0, 3)).toEqual([...schedules[2]!]);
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
