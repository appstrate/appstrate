// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { conversationRunning } from "../src/ui/conversation-running.ts";

const base = {
  sending: false,
  awaitingReply: false,
  writing: false,
  serverGenerating: undefined as boolean | undefined,
  endsOpen: false,
  serverSaysIdle: false,
};

describe("conversationRunning", () => {
  it("runs while a send is out, a reply is awaited, or the model writes", () => {
    expect(conversationRunning({ ...base, sending: true })).toBe(true);
    expect(conversationRunning({ ...base, awaitingReply: true })).toBe(true);
    expect(conversationRunning({ ...base, writing: true })).toBe(true);
    expect(conversationRunning(base)).toBe(false);
  });

  it("follows a turn it did not send only while its transcript ends open", () => {
    expect(conversationRunning({ ...base, serverGenerating: true, endsOpen: true })).toBe(true);
    expect(conversationRunning({ ...base, serverGenerating: true })).toBe(false);
  });

  it("stops waiting on a turn the server says is over: no turn_end, no settled", () => {
    const dead = { ...base, awaitingReply: true, writing: true, serverSaysIdle: true };
    expect(conversationRunning(dead)).toBe(false);
  });

  it("never reads the server's silence while a send is out", () => {
    expect(conversationRunning({ ...base, sending: true, serverSaysIdle: true })).toBe(true);
  });
});
