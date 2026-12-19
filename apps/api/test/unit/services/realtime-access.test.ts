// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { TranscriptStreamParams } from "../../../src/services/transcript-stream.ts";
import {
  followRunTranscript,
  subscribedChannels,
  type RealtimeCaller,
} from "../../../src/services/realtime-access.ts";

function caller(overrides: Partial<RealtimeCaller> = {}): RealtimeCaller {
  return {
    scope: { orgId: "org_1", spaceId: "spc_1" },
    actor: { type: "user", id: "user_1" },
    permissions: new Set(["runs:read"]),
    ceilingAllows: () => true,
    ...overrides,
  };
}

const step = (id: number): PublicTranscriptEntry => ({
  id: String(id),
  turn_id: "run_1",
  kind: "step",
  type: "log",
  level: "info",
  data: { message: `#${id}` },
});

/** A stand-in for `startTranscriptStream`: records its params and its stop. */
function fakeStream() {
  const state: {
    params: TranscriptStreamParams[];
    stops: number;
    resolveStart: () => void;
  } = { params: [], stops: 0, resolveStart: () => {} };
  const start = (params: TranscriptStreamParams) => {
    state.params.push(params);
    return new Promise<() => Promise<void>>((resolve) => {
      state.resolveStart = () =>
        resolve(async () => {
          state.stops += 1;
        });
    });
  };
  return { state, start };
}

/** Let the promise chains settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("followRunTranscript", () => {
  it("streams the run's transcript from its first entry, forwarding entries only, until stopped", async () => {
    const { state, start } = fakeStream();
    const entries: PublicTranscriptEntry[] = [];
    const stop = followRunTranscript(caller(), "run_1", (entry) => entries.push(entry), {
      mayRead: async () => true,
      withheld: async () => new Set<"system" | "user">(["user"]),
      start,
    });
    await settle();
    expect(state.params).toHaveLength(1);
    const params = state.params[0]!;
    expect(params.owner).toEqual({ runId: "run_1" });
    expect(params.scope).toEqual({ orgId: "org_1" });
    expect(params.afterId).toBeUndefined();
    expect([...params.withheld]).toEqual(["user"]);
    state.resolveStart();
    await settle();

    params.send({ event: "entry", data: step(1) });
    params.send({ event: "settled", data: { turn_id: "run_1", message: "m" } });
    params.send({ event: "ping", data: "" });
    params.send({ event: "entry", data: step(4) });
    expect(entries.map((e) => e.id)).toEqual(["1", "4"]);

    stop();
    await settle();
    expect(state.stops).toBe(1);
    params.send({ event: "entry", data: step(5) });
    expect(entries).toHaveLength(2);
  });

  it("stops a stream that was still starting when stopped", async () => {
    const { state, start } = fakeStream();
    const stop = followRunTranscript(caller(), "run_1", () => {}, {
      mayRead: async () => true,
      withheld: async () => new Set<"system" | "user">(["user"]),
      start,
    });
    await settle();
    stop();
    state.resolveStart();
    await settle();
    expect(state.stops).toBe(1);
  });

  it("starts nothing when stopped before the read rule answers", async () => {
    const { state, start } = fakeStream();
    let allow: (allowed: boolean) => void = () => {};
    const stop = followRunTranscript(caller(), "run_1", () => {}, {
      mayRead: () => new Promise<boolean>((resolve) => (allow = resolve)),
      start,
    });
    stop();
    allow(true);
    await settle();
    expect(state.params).toHaveLength(0);
  });

  it("starts nothing for a run the caller may not read", async () => {
    const { state, start } = fakeStream();
    const stop = followRunTranscript(caller(), "run_1", () => {}, {
      mayRead: async () => false,
      start,
    });
    await settle();
    expect(state.params).toHaveLength(0);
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
