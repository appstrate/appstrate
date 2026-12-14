// SPDX-License-Identifier: Apache-2.0

/**
 * What the global realtime stream asks for, and when it gives up (#1556).
 *
 * A caller without a run read used to ask for `run_update` regardless, get a
 * 403 for the whole stream, and retry it forever — losing its chat and
 * connection updates along the way.
 */

import { describe, it, expect } from "bun:test";
import {
  extraSyncSpace,
  globalStreamChannels,
  globalSyncSpace,
  readsRunsIn,
  isRetryableStreamStatus,
  reconnectUntilRefused,
} from "../use-global-run-sync.ts";

describe("globalStreamChannels", () => {
  it("asks for every channel the hook dispatches on when the caller reads runs and chat", () => {
    expect(globalStreamChannels({ readsRuns: true, readsChat: true })).toBe(
      "run_update,connection_update,chat_session_update",
    );
  });

  it("leaves run_update out for a caller without a run read", () => {
    expect(globalStreamChannels({ readsRuns: false, readsChat: true })).toBe(
      "connection_update,chat_session_update",
    );
  });

  it("leaves chat_session_update out for a caller who cannot open chat", () => {
    expect(globalStreamChannels({ readsRuns: true, readsChat: false })).toBe(
      "run_update,connection_update",
    );
    expect(globalStreamChannels({ readsRuns: false, readsChat: false })).toBe("connection_update");
  });

  it("never asks for the run_log firehose", () => {
    expect(globalStreamChannels({ readsRuns: true, readsChat: true })).not.toContain("run_log");
  });
});

describe("isRetryableStreamStatus", () => {
  it("gives up on a refusal of the request itself", () => {
    for (const status of [400, 401, 403, 404]) expect(isRetryableStreamStatus(status)).toBe(false);
  });

  it("retries a rate limit and a server-side failure", () => {
    for (const status of [429, 500, 502, 503]) expect(isRetryableStreamStatus(status)).toBe(true);
  });
});

describe("reconnectUntilRefused", () => {
  it("stops at the first refusal, without backing off", async () => {
    let connects = 0;
    let backoffs = 0;
    await reconnectUntilRefused(
      async () => (++connects, "refused"),
      new AbortController().signal,
      async () => void backoffs++,
    );
    expect([connects, backoffs]).toEqual([1, 0]);
  });

  it("backs off and retries an ended stream or a failed attempt until aborted", async () => {
    const controller = new AbortController();
    let connects = 0;
    await reconnectUntilRefused(
      async () => {
        if (++connects === 3) controller.abort();
        if (connects === 1) throw new Error("503");
        return "ended";
      },
      controller.signal,
      async () => {},
    );
    expect(connects).toBe(3);
  });
});

describe("extraSyncSpace", () => {
  it("asks for a second stream only for a read space the global stream does not listen in", () => {
    expect(extraSyncSpace("spc_b", "spc_a")).toBe("spc_b");
    expect(extraSyncSpace("spc_b", null)).toBe("spc_b");
  });

  it("never doubles the global stream's space, nor opens one without a read space", () => {
    expect(extraSyncSpace("spc_a", "spc_a")).toBeNull();
    expect(extraSyncSpace(null, "spc_a")).toBeNull();
  });
});

describe("globalSyncSpace", () => {
  const listed = (
    id: string,
    { personal = false, access = "member" }: { personal?: boolean; access?: string } = {},
  ) => ({ id, access, personal, permissions: [] as string[] });
  const spaces = [
    listed("spc_closed", { access: "none" }),
    listed("spc_team"),
    listed("spc_own", { personal: true }),
  ];
  const all = (lastSpaceId: string | null) => ({ spaceId: null, all: true, lastSpaceId });

  it("listens in the page's space when the address names one", () => {
    expect(
      globalSyncSpace({ spaceId: "spc_team", all: false, lastSpaceId: "spc_own" }, spaces),
    ).toBe("spc_team");
  });

  it("under « Tous les espaces », listens in the last space worked in when it is enterable", () => {
    expect(globalSyncSpace(all("spc_team"), spaces)).toBe("spc_team");
  });

  it("falls back to the personal space, then the first enterable one", () => {
    expect(globalSyncSpace(all(null), spaces)).toBe("spc_own");
    expect(globalSyncSpace(all("spc_closed"), spaces)).toBe("spc_own");
    expect(globalSyncSpace(all(null), [spaces[0]!, spaces[1]!])).toBe("spc_team");
  });

  it("listens nowhere when no space is enterable, before the listing, or outside the Studio", () => {
    expect(globalSyncSpace(all(null), [spaces[0]!])).toBeNull();
    expect(globalSyncSpace(all("spc_team"), undefined)).toBeNull();
    expect(
      globalSyncSpace({ spaceId: null, all: false, lastSpaceId: "spc_team" }, spaces),
    ).toBeNull();
  });
});

describe("readsRunsIn", () => {
  const spaces = [
    { id: "spc_runs", access: "member", personal: false, permissions: ["runs:read"] },
    { id: "spc_quiet", access: "member", personal: false, permissions: ["chat:read"] },
    { id: "spc_closed", access: "none", personal: false, permissions: ["runs:read"] },
  ];

  it("asks the grants of the space the stream opens in", () => {
    expect(readsRunsIn("spc_runs", spaces)).toBe(true);
    expect(readsRunsIn("spc_quiet", spaces)).toBe(false);
  });

  it("is not ready for a space the reader cannot enter or the listing does not show", () => {
    expect(readsRunsIn("spc_closed", spaces)).toBeNull();
    expect(readsRunsIn("spc_unknown", spaces)).toBeNull();
    expect(readsRunsIn("spc_runs", undefined)).toBeNull();
    expect(readsRunsIn(null, spaces)).toBeNull();
  });
});
