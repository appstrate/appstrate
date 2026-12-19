// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { conversationGate } from "../src/ui/conversation-gate.ts";

const none = { entries: 0 };

describe("conversationGate", () => {
  it("opens a conversation not persisted yet at once, whatever its reads", () => {
    expect(
      conversationGate({ persisted: false, row: "pending", transcript: "loading", ...none }),
    ).toBe("thread");
    expect(
      conversationGate({ persisted: false, row: "pending", transcript: "error", ...none }),
    ).toBe("thread");
  });

  it("says a conversation is missing as soon as either read is a 404", () => {
    expect(
      conversationGate({ persisted: true, row: "missing", transcript: "loading", ...none }),
    ).toBe("missing");
    expect(
      conversationGate({ persisted: true, row: "pending", transcript: "missing", ...none }),
    ).toBe("missing");
    // Its stream answered 404 once the thread was drawn: deleted meanwhile.
    expect(
      conversationGate({ persisted: true, row: "read", transcript: "missing", entries: 4 }),
    ).toBe("missing");
  });

  it("waits while either read is in flight", () => {
    expect(
      conversationGate({ persisted: true, row: "pending", transcript: "ready", ...none }),
    ).toBe("loading");
    expect(conversationGate({ persisted: true, row: "read", transcript: "loading", ...none })).toBe(
      "loading",
    );
  });

  it("shows the thread once both answered", () => {
    expect(conversationGate({ persisted: true, row: "read", transcript: "ready", ...none })).toBe(
      "thread",
    );
  });

  it("says a transcript of which nothing could be read, instead of a thread that would look empty", () => {
    expect(conversationGate({ persisted: true, row: "read", transcript: "error", ...none })).toBe(
      "error",
    );
    expect(
      conversationGate({ persisted: true, row: "pending", transcript: "error", ...none }),
    ).toBe("error");
  });

  it("keeps the thread drawn when a read fails once entries are held", () => {
    expect(
      conversationGate({ persisted: true, row: "read", transcript: "error", entries: 3 }),
    ).toBe("thread");
  });
});
