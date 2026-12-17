// SPDX-License-Identifier: Apache-2.0

import { beforeAll, describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry, TranscriptEntry } from "@appstrate/core/transcript";
import { activeSubscriberCount, initRealtime } from "../../../src/services/realtime.ts";
import {
  followRunTranscript,
  subscribedChannels,
  type RealtimeCaller,
} from "../../../src/services/realtime-access.ts";

/** The `transcript_entry_insert` LISTEN handler, captured from an injected `listen`. */
let deliverInsert: (row: Record<string, unknown>) => void = () => {
  throw new Error("realtime not initialised");
};

beforeAll(async () => {
  await initRealtime(
    async (channel, handler) => {
      if (channel === "transcript_entry_insert") {
        deliverInsert = (row) => handler(JSON.stringify(row));
      }
    },
    { promise: null, installed: new Set() },
  );
});

function caller(overrides: Partial<RealtimeCaller> = {}): RealtimeCaller {
  return {
    scope: { orgId: "org_1", spaceId: "spc_1" },
    actor: { type: "user", id: "user_1" },
    permissions: new Set(["runs:read"]),
    ceilingAllows: () => true,
    ...overrides,
  };
}

function insert(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    org_id: "org_1",
    run_id: "run_1",
    chat_session_id: null,
    turn_id: "run_1",
    kind: "step",
    space_id: "spc_1",
    user_id: "user_1",
    end_user_id: null,
    created_at: "2026-12-17T00:00:00.000Z",
    ...overrides,
  };
}

/** A stored `log` step at `id`, with a reasoning-free body. */
async function readStep(
  _scope: { orgId: string },
  _owner: unknown,
  id: number,
): Promise<TranscriptEntry> {
  return { id: String(id), kind: "step", type: "log", level: "info", data: { message: `#${id}` } };
}

/** Let the promise chains settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("followRunTranscript", () => {
  it("delivers each entry appended to the run, in order, then unsubscribes on stop", async () => {
    const before = activeSubscriberCount();
    const entries: PublicTranscriptEntry[] = [];
    const stop = followRunTranscript(caller(), "run_1", (entry) => entries.push(entry), {
      mayRead: async () => true,
      read: readStep,
    });
    await settle();
    expect(activeSubscriberCount()).toBe(before + 1);

    deliverInsert(insert({ id: 1 }));
    deliverInsert(insert({ id: 2, run_id: "run_other" }));
    deliverInsert(insert({ id: 3, org_id: "org_other" }));
    deliverInsert(insert({ id: 4 }));
    await settle();
    expect(entries.map((e) => e.id)).toEqual(["1", "4"]);

    stop();
    expect(activeSubscriberCount()).toBe(before);
    deliverInsert(insert({ id: 5 }));
    await settle();
    expect(entries).toHaveLength(2);
  });

  it("registers nothing when stopped before the read rule answers", async () => {
    const before = activeSubscriberCount();
    let allow: (allowed: boolean) => void = () => {};
    const stop = followRunTranscript(caller(), "run_1", () => {}, {
      mayRead: () => new Promise<boolean>((resolve) => (allow = resolve)),
      read: readStep,
    });
    stop();
    allow(true);
    await settle();
    expect(activeSubscriberCount()).toBe(before);
  });

  it("registers nothing for a run the caller may not read", async () => {
    const before = activeSubscriberCount();
    const stop = followRunTranscript(caller(), "run_1", () => {}, {
      mayRead: async () => false,
      read: readStep,
    });
    await settle();
    expect(activeSubscriberCount()).toBe(before);
    stop();
  });
});

describe("subscribedChannels", () => {
  it("keeps the requested channels the caller may receive", () => {
    expect([
      ...subscribedChannels(
        caller({ permissions: new Set(["runs:read"]), ceilingAllows: () => false }),
        undefined,
      ),
    ]).toEqual(["run_update", "run_metric"]);
    expect([...subscribedChannels(caller(), new Set(["run_metric"]))]).toEqual(["run_metric"]);
  });
});
