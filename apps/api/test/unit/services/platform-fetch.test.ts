// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  currentLaunchOrigin,
  platformFetch,
  withLaunchOrigin,
} from "../../../src/services/run-launcher/platform-fetch.ts";

describe("the origin of a loop's platform hop", () => {
  it("is the tool call making it, for as long as that call lasts", async () => {
    await withLaunchOrigin("run_1", "toolu_1", async () => {
      expect(currentLaunchOrigin()).toEqual({ runId: "run_1", toolCallId: "toolu_1" });
      await Promise.resolve();
      expect(currentLaunchOrigin()).toEqual({ runId: "run_1", toolCallId: "toolu_1" });
    });
    expect(currentLaunchOrigin()).toBeUndefined();
  });

  it("keeps concurrent tool calls apart", async () => {
    const seen = await Promise.all(
      ["toolu_a", "toolu_b"].map((id) =>
        withLaunchOrigin("run_1", id, async () => {
          await new Promise((resolve) => setTimeout(resolve, id === "toolu_a" ? 5 : 0));
          return currentLaunchOrigin()?.toolCallId;
        }),
      ),
    );
    expect(seen).toEqual(["toolu_a", "toolu_b"]);
  });

  it("states a missing call id as none", () => {
    withLaunchOrigin("run_1", undefined, () =>
      expect(currentLaunchOrigin()).toEqual({ runId: "run_1", toolCallId: null }),
    );
  });
});

it("lets an aborted hop go without waiting for the platform", async () => {
  const stop = new AbortController();
  const hop = platformFetch("http://platform.invalid/api/runs", { signal: stop.signal });
  stop.abort(new Error("stopped"));
  await expect(hop).rejects.toThrow("stopped");
});
