// SPDX-License-Identifier: Apache-2.0

/**
 * What the organization stream asks for, and when it gives up (#1556).
 *
 * A caller without a run read used to ask for `run_update` regardless, get a
 * 403 for the whole stream, and retry it forever — losing its chat updates
 * along the way.
 */

import { describe, it, expect } from "bun:test";
import { globalStreamChannels, readsRunsInSomeSpace } from "../use-global-run-sync.ts";

describe("globalStreamChannels", () => {
  it("asks for every channel the hook dispatches on when the caller reads runs and chat", () => {
    expect(globalStreamChannels({ readsRuns: true, readsChat: true })).toBe(
      "run_update,chat_session_update",
    );
  });

  it("leaves run_update out for a caller without a run read", () => {
    expect(globalStreamChannels({ readsRuns: false, readsChat: true })).toBe("chat_session_update");
  });

  it("leaves chat_session_update out for a caller who cannot open chat", () => {
    expect(globalStreamChannels({ readsRuns: true, readsChat: false })).toBe("run_update");
    // Nothing to stream: connections reach the cache through the change feed.
    expect(globalStreamChannels({ readsRuns: false, readsChat: false })).toBe("");
  });

  it("never asks for the run_log firehose", () => {
    expect(globalStreamChannels({ readsRuns: true, readsChat: true })).not.toContain("run_log");
  });
});

describe("readsRunsInSomeSpace", () => {
  const listed = (id: string, access: string, permissions: string[]) => ({
    id,
    access,
    personal: false,
    shows_studio: true,
    permissions,
  });

  it("is true when any enterable space grants a run read", () => {
    const spaces = [
      listed("spc_quiet", "member", ["chat:read"]),
      listed("spc_runs", "member", ["runs:read"]),
    ];
    expect(readsRunsInSomeSpace(spaces)).toBe(true);
  });

  it("is false when no enterable space does, a space the reader cannot enter included", () => {
    const spaces = [
      listed("spc_quiet", "member", ["chat:read"]),
      listed("spc_closed", "none", ["runs:read"]),
    ];
    expect(readsRunsInSomeSpace(spaces)).toBe(false);
  });

  it("is not ready until the listing answers", () => {
    expect(readsRunsInSomeSpace(undefined)).toBeNull();
  });
});
