// SPDX-License-Identifier: Apache-2.0

/** What a run's thread shows of its exchange, with its gaps and its choices. */

import { describe, expect, it } from "bun:test";
import { conversationThread } from "../conversation-thread.ts";

/**
 * Messages as text, oldest first: `a` opened the conversation, `b<a` continues `a`, `c<` continues
 * a deleted message, `d<x` one the reader may not read when no `x` is listed.
 */
const rows = (text: string) =>
  text
    .split(" ")
    .filter(Boolean)
    .map((word) => {
      const [id, previous] = word.split("<") as [string, string?];
      return {
        id,
        previous_response_id: previous || null,
        conversation_id: previous === undefined ? null : "a",
      };
    })
    .reverse();

const GAP = { deleted: "-", unreadable: "?" };

/** `a b(b c) -d`: `b` competes with `c`; a message was deleted above `d` (`?`: is unreadable). */
const shown = (text: string, target: string) =>
  conversationThread(rows(text), target)
    .map(({ message, gap, choices }) => {
      const ids = choices.map((choice) => choice.id);
      return (gap ? GAP[gap] : "") + message.id + (ids.length > 1 ? `(${ids.join(" ")})` : "");
    })
    .join(" ");

const CASES: [name: string, messages: string, target: string, shown: string][] = [
  ["nothing for a message it has not", "a b<a", "gone", ""],
  ["one message", "a", "a", "a"],
  ["a chain, whole, whichever of its messages is named", "a b<a c<b", "b", "a b c"],

  ["a fork, on the side named", "a b<a c<a d<b", "d", "a b(b c) d"],
  ["the other side of it", "a b<a c<a d<b", "c", "a c(b c)"],
  ["two forks in a row", "a b<a c<a d<c e<c", "e", "a c(b c) e(d e)"],
  ["an older side that went on last, from the fork", "a b<a c<a d<b", "a", "a b(b c) d"],
  ["the same, from that side", "a b<a c<a d<b", "b", "a b(b c) d"],
  ["the last message under the one named", "a b<a c<a d<b e<b", "a", "a b(b c) e(d e)"],
  ["the same under a side named", "a b<a c<a d<b e<b", "b", "a b(b c) e(d e)"],
  ["a fork under a fork", "a b<a c<a d<b e<b f<d", "a", "a b(b c) d(d e) f"],
  ["the same, from the side it is under", "a b<a c<a d<b e<b f<d", "b", "a b(b c) d(d e) f"],
  ["the last message sent again", "a b<a c<a", "a", "a c(b c)"],
  ["three answers to one message", "a b<a c<a d<a", "c", "a c(b c d)"],

  ["the opener deleted", "b< c<b", "c", "-b c"],
  // Nothing says any more that both continued the opener: the second follows the first.
  ["the opener of a fork deleted", "b< c<", "c", "-b -c"],
  ["a middle message deleted", "a c< d<c", "d", "a -c d"],
  ["a message deleted on one side of a fork", "a b<a c<a d<", "d", "a c(b c) -d"],
  ["two messages deleted", "a c< e<", "e", "a -c -e"],
  [
    "the side of a fork that went on last, under a deleted message",
    "a b<a c< d<a e<c",
    "a",
    "a b(b d) -c e",
  ],

  ["the opener unreadable", "b<a c<b", "c", "?b c"],
  ["the opener of a fork unreadable", "b<a c<a", "c", "?c(b c)"],
  ["the earliest readable message continuing another", "c<b d<c", "d", "?c d"],
  ["a middle message unreadable", "a c<x d<c", "d", "a ?c d"],
  ["two messages that continue the same unreadable one", "a c<x d<x", "d", "a ?d(c d)"],
  ["the same, the second one later", "a c<x d<c e<x", "d", "a ?c(c e) d"],
  ["two unreadable messages in a row", "a c<x e<y", "e", "a ?c ?e"],
  ["a message that competes with one under a gap", "a c<x d<a", "d", "a d(c d)"],
  ["the side that went on last, under an unreadable message", "a c<x d<x e<c", "a", "a ?c(c d) e"],
];

describe("conversationThread", () => {
  for (const [name, messages, target, expected] of CASES) {
    it(`shows ${name}`, () => {
      expect(shown(messages, target)).toBe(expected);
    });
  }

  it("ends on a message that suits the one named, what is above it whole", () => {
    const sender = (id: string) => (id < "d" ? "me" : "other");
    const ids = (text: string, target: string) =>
      conversationThread(rows(text), target, (one, from) => sender(one.id) === sender(from.id)).map(
        ({ message, choices }) => [message.id, choices.length],
      );
    expect(ids("a b<a d<b e<d", "a")).toEqual([
      ["a", 1],
      ["b", 1],
    ]);
    expect(ids("a d<a c<d e<c", "a").map(([id]) => id)).toEqual(["a", "d", "c"]);
    // The version of another one, down to their last.
    expect(ids("a b<a d<a c<d e<c", "d")).toEqual([
      ["a", 1],
      ["d", 2],
      ["c", 1],
      ["e", 1],
    ]);
  });

  it("follows the order of the list, which settles equal and missing start dates", () => {
    const dated = (text: string, started_at: string | null) =>
      rows(text).map((row) => ({ ...row, started_at }));
    const messages = [...dated("e<", null), ...dated("a d<a c<a", "2026-07-01T10:00:00.000Z")];
    const turns = conversationThread(messages, "e");
    expect(turns.map(({ message }) => message.id)).toEqual(["a", "c", "e"]);
    expect(turns[1]!.choices.map(({ id }) => id)).toEqual(["d", "c"]);
  });

  it("shows no message twice and always the one named, whatever the rows say", () => {
    const ids = ["a", "b", "c", "d"];
    const links = ["", "<", "<x", ...ids.map((id) => `<${id}`)];
    const graphs = ids.reduce<string[]>(
      (texts, id) => texts.flatMap((text) => links.map((link) => `${text} ${id}${link}`)),
      [""],
    );
    for (const graph of graphs) {
      // Listed twice, as a list that moved between two pages would.
      const messages = [...rows(graph), ...rows(graph)];
      for (const target of ids) {
        const turns = conversationThread(messages, target);
        const branch = turns.map(({ message }) => message.id);
        expect(branch).toEqual([...new Set(branch)]);
        expect(branch).toContain(target);
        for (const { message, choices } of turns) {
          const among = choices.map(({ id }) => id);
          expect(among).toEqual([...new Set(among)]);
          expect(among).toContain(message.id);
        }
      }
    }
  });
});
