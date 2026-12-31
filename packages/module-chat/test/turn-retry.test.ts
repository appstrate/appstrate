// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { LOST_ANSWER, answerWasLost, storedEntryOf } from "../src/ui/turn-retry.ts";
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

describe("storedEntryOf", () => {
  const entries = [
    user("1", [text("A")]),
    { id: "2", kind: "message", role: "assistant", parts: [text("C")] },
    user("3", [text("B"), file("b.pdf"), file("a_b.pdf")]),
  ];
  const said = (words: string, ...names: string[]) => ({
    text: words,
    files: names.map((name) => ({ name })),
  });

  it("finds the message that says it: same text, same files, as the server names them", () => {
    expect(storedEntryOf(entries, said("A"), "0")).toBe("1");
    expect(storedEntryOf(entries, said("B", "b..pdf", "a/b.pdf"), "0")).toBe("3");
  });

  it("ignores those stored before it", () => {
    expect(storedEntryOf(entries, said("B", "b.pdf", "a_b.pdf"), "2")).toBe("3");
    expect(storedEntryOf(entries, said("B", "b.pdf", "a_b.pdf"), "3")).toBeNull();
  });

  it("does not take another message, nor the same text with other files", () => {
    expect(storedEntryOf(entries, said("C"), "0")).toBeNull();
    for (const names of [[], ["b.pdf"], ["b.pdf", "c.pdf"], ["a_b.pdf", "b.pdf"]])
      expect(storedEntryOf(entries, said("B", ...names), "0")).toBeNull();
  });

  it("reads past entries that are not messages", () => {
    expect(storedEntryOf([null, "x", { kind: "step" }], said("A"), "0")).toBeNull();
  });
});
