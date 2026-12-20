// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { LOST_ANSWER, answerWasLost, storedEntryOfTurn } from "../src/ui/turn-retry.ts";
import type { UserPart } from "@appstrate/ui/transcript/rows";

const text = (content: string): UserPart => ({ type: "text", content });
const file = (name: string): UserPart => ({
  type: "file",
  uri: `upload://${name}`,
  mime_type: "application/pdf",
  name,
});
const user = (id: string, parts: UserPart[]) => ({ id, kind: "message", role: "user", parts });

describe("answerWasLost", () => {
  it("tells a send with no answer from a refusal the server stated", () => {
    expect(answerWasLost(LOST_ANSWER)).toBe(true);
    expect(answerWasLost({ status: 429, code: "chat_capacity" })).toBe(false);
    expect(answerWasLost(undefined)).toBe(false);
  });
});

describe("storedEntryOfTurn", () => {
  const entries = [
    user("1", [text("A")]),
    { id: "2", kind: "message", role: "assistant", parts: [] },
    user("3", [text("B"), file("b.pdf")]),
  ];

  it("finds the stored copy of a turn: same text, same files", () => {
    expect(storedEntryOfTurn(entries, [text("B"), file("b.pdf")], new Set(["1"]))).toBe("3");
  });

  it("ignores entries held before the send and entries other sends were accepted as", () => {
    expect(storedEntryOfTurn(entries, [text("A")], new Set(["1"]))).toBeNull();
    expect(storedEntryOfTurn(entries, [text("B"), file("b.pdf")], new Set(["3"]))).toBeNull();
  });

  it("does not take another message, nor the same text without its files", () => {
    expect(storedEntryOfTurn(entries, [text("C")], new Set())).toBeNull();
    expect(storedEntryOfTurn(entries, [text("B")], new Set(["1"]))).toBeNull();
  });

  it("reads past entries that are not user messages", () => {
    expect(storedEntryOfTurn([null, "x", { kind: "step" }], [text("A")], new Set())).toBeNull();
  });
});
