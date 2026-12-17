// SPDX-License-Identifier: Apache-2.0

/**
 * The thread reads a call's stored response off the tool-call part assistant-ui hands it: the
 * transcript parts `convertChatMessage` puts on the part's `artifact` (`chat-thread.ts`).
 */

import { describe, expect, it } from "bun:test";
import type { ThreadMessage } from "@assistant-ui/react";
import { convertChatMessage } from "../src/ui/chat-thread.ts";
import { callPartSpaceOf, responsesOf } from "../src/ui/use-call-presentation.ts";
import { responseOutcome } from "@appstrate/ui/transcript/tool-presentation";
import {
  assistantEntry,
  threadOf,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  userEntry,
} from "./thread-fixture.tsx";

describe("responsesOf", () => {
  it("reads each settled call's stored response, by call id, a failure's included", () => {
    const ok = toolResponsePart("c1", {}, { acted_space_ids: ["spc_a"] });
    const failed = toolResponsePart("c2", "403", {
      is_error: true,
      presentation: {
        call: "proxied_request",
        subject: { kind: "integration", id: "@appstrate/gmail" },
      },
    });
    const thread = threadOf(
      [
        userEntry("u1", "hi"),
        assistantEntry("a1", [
          { type: "text", content: "Voilà." },
          toolCallPart("c1", "search"),
          toolCallPart("c2", "call_integration_tool"),
          toolCallPart("c3", "search"),
        ]),
        toolEntry("t1", [ok, failed]),
      ],
      { running: true },
    );
    const message = convertChatMessage(thread[1]!) as unknown as ThreadMessage;

    expect([...responsesOf(message)]).toEqual([
      ["c1", ok],
      ["c2", failed],
    ]);
  });
});

describe("callPartSpaceOf", () => {
  it("reads the space off the call's stored outcome, nothing while it has none", () => {
    const stored = responseOutcome(
      toolResponsePart("c1", {}, { acted_space_ids: ["spc_caller", "spc_target"] }),
    );
    expect(callPartSpaceOf({ stored })).toBe("spc_target");
    expect(callPartSpaceOf({})).toBeUndefined();
  });
});
