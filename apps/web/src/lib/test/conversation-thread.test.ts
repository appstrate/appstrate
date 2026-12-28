// SPDX-License-Identifier: Apache-2.0

/** The branch a conversation's page shows, with its gaps and its choices. */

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
const shown = (text: string, target: string | null = null) =>
  conversationThread(rows(text), target)
    .map(({ message, gap, choices }) => {
      const ids = choices.map((choice) => choice.id);
      return (gap ? GAP[gap] : "") + message.id + (ids.length > 1 ? `(${ids.join(" ")})` : "");
    })
    .join(" ");

const CASES: [name: string, messages: string, target: string | null, shown: string][] = [
  ["nothing for no message", "", null, ""],
  ["one message", "a", null, "a"],
  ["a chain, on its latest message", "a b<a c<b", null, "a b c"],
  ["a chain whole, whichever message is named", "a b<a c<b", "a", "a b c"],
  ["the latest message for an unknown one", "a b<a c<a", "gone", "a c(b c)"],

  ["a fork, on the most recent side", "a b<a c<a d<b", null, "a b(b c) d"],
  ["a fork, on the side named", "a b<a c<a d<b", "c", "a c(b c)"],
  ["a fork from above, down its most recent side", "a b<a c<a d<b", "a", "a c(b c)"],
  ["two forks in a row", "a b<a c<a d<c e<c", null, "a c(b c) e(d e)"],
  ["two forks in a row, on the first side of each", "a b<a c<a d<c e<c", "d", "a c(b c) d(d e)"],
  ["three answers to one message", "a b<a c<a d<a", "c", "a c(b c d)"],

  ["the opener deleted", "b< c<b", null, "-b c"],
  // Nothing says any more that both continued the opener: the second follows the first.
  ["the opener of a fork deleted", "b< c<", null, "-b -c"],
  ["a middle message deleted", "a c< d<c", null, "a -c d"],
  ["a message deleted on one side of a fork", "a b<a c<a d<", null, "a c(b c) -d"],
  ["two messages deleted", "a c< e<", null, "a -c -e"],

  ["the opener unreadable", "b<a c<b", null, "?b c"],
  ["the opener of a fork unreadable", "b<a c<a", null, "?c(b c)"],
  ["the opener of a fork unreadable, on the side named", "b<a c<a", "b", "?b(b c)"],
  ["the earliest readable message continuing another", "c<b d<c", null, "?c d"],
  ["a middle message unreadable", "a c<x d<c", null, "a ?c d"],
  ["two messages that continue the same unreadable one", "a c<x d<x", null, "a ?d(c d)"],
  ["the same, the second one later", "a c<x d<c e<x", "d", "a ?c(c e) d"],
  ["two unreadable messages in a row", "a c<x e<y", null, "a ?c ?e"],
  ["a message that competes with one under a gap", "a c<x d<a", null, "a d(c d)"],

  ["a new message that continues the leaf", "a b<a c<b", "b", "a b c"],
  ["a new message that continues an earlier one", "a b<a c<b d<a", "c", "a b(b d) c"],
];

describe("conversationThread", () => {
  for (const [name, messages, target, expected] of CASES) {
    it(`shows ${name}`, () => {
      expect(shown(messages, target)).toBe(expected);
    });
  }

  it("follows the order of the list, which settles equal and missing start dates", () => {
    const dated = (text: string, started_at: string | null) =>
      rows(text).map((row) => ({ ...row, started_at }));
    const messages = [...dated("e<", null), ...dated("a d<a c<a", "2026-07-01T10:00:00.000Z")];
    const turns = conversationThread(messages, null);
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
