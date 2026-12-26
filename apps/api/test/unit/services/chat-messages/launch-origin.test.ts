// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  currentLaunchOrigin,
  withMessageToolCall,
} from "../../../../src/services/chat-messages/launch-origin.ts";

describe("the origin of a message's platform hop", () => {
  it("is the tool call making it, for as long as that call lasts", async () => {
    await withMessageToolCall("run_1", "toolu_1", async () => {
      expect(currentLaunchOrigin()).toEqual({ runId: "run_1", toolCallId: "toolu_1" });
      await Promise.resolve();
      expect(currentLaunchOrigin()).toEqual({ runId: "run_1", toolCallId: "toolu_1" });
    });
    expect(currentLaunchOrigin()).toBeUndefined();
  });

  it("keeps concurrent tool calls apart", async () => {
    const seen = await Promise.all(
      ["toolu_a", "toolu_b"].map((id) =>
        withMessageToolCall("run_1", id, async () => {
          await new Promise((resolve) => setTimeout(resolve, id === "toolu_a" ? 5 : 0));
          return currentLaunchOrigin()?.toolCallId;
        }),
      ),
    );
    expect(seen).toEqual(["toolu_a", "toolu_b"]);
  });

  it("states a missing call id as none", () => {
    withMessageToolCall("run_1", undefined, () =>
      expect(currentLaunchOrigin()).toEqual({ runId: "run_1", toolCallId: null }),
    );
  });
});
