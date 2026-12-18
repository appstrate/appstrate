// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { conversationGate } from "../src/ui/conversation-gate.ts";

describe("conversationGate", () => {
  it("opens a conversation not persisted yet at once, whatever its reads", () => {
    expect(conversationGate({ persisted: false, row: "pending", transcript: "loading" })).toBe(
      "thread",
    );
  });

  it("says a conversation is missing as soon as either read is a 404", () => {
    expect(conversationGate({ persisted: true, row: "missing", transcript: "loading" })).toBe(
      "missing",
    );
    expect(conversationGate({ persisted: true, row: "pending", transcript: "missing" })).toBe(
      "missing",
    );
  });

  it("waits while either read is in flight", () => {
    expect(conversationGate({ persisted: true, row: "pending", transcript: "ready" })).toBe(
      "loading",
    );
    expect(conversationGate({ persisted: true, row: "read", transcript: "loading" })).toBe(
      "loading",
    );
  });

  it("shows the thread once both answered", () => {
    expect(conversationGate({ persisted: true, row: "read", transcript: "ready" })).toBe("thread");
  });

  it("says a transcript that could not be read, instead of a thread that would look empty", () => {
    expect(conversationGate({ persisted: true, row: "read", transcript: "error" })).toBe("error");
    expect(conversationGate({ persisted: true, row: "pending", transcript: "error" })).toBe(
      "error",
    );
    expect(conversationGate({ persisted: false, row: "pending", transcript: "error" })).toBe(
      "thread",
    );
  });
});
