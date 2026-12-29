// SPDX-License-Identifier: Apache-2.0

/** `src/ui/conversation-trace.ts` — a conversation's replies, each with all it recorded. */

import { describe, expect, it } from "bun:test";
import { createChatThread } from "../src/ui/chat-thread.ts";
import { tracedReplies } from "../src/ui/conversation-trace.ts";
import {
  assistantEntry,
  inTurn,
  stepEntry,
  threadOf,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

const lines = (reply: ReturnType<typeof tracedReplies>[number] | undefined) =>
  reply?.items.map((item) => (item.kind === "tool" ? `${item.id} ${item.state}` : item.id));

describe("tracedReplies", () => {
  it("lists the replies in order, each with the message it answers and its own lines", () => {
    const messages = threadOf([
      ...inTurn(
        "run_a",
        userEntry("u1", "Fais le point"),
        assistantEntry("a1", [{ type: "text", content: "Je regarde." }, toolCallPart("c1", "x")]),
        toolEntry("t1", [toolResponsePart("c1", "ok")]),
        turnEndEntry("e1"),
      ),
      ...inTurn(
        "run_b",
        userEntry("u2", "Merci"),
        assistantEntry("a2", "De rien"),
        turnEndEntry("e2"),
      ),
    ]);
    const replies = tracedReplies(messages);
    expect(replies.map(({ number, runId, asked }) => [number, runId, asked])).toEqual([
      [1, "run_a", "Fais le point"],
      [2, "run_b", "Merci"],
    ]);
    expect(replies.map(lines)).toEqual([
      ["u1", "a1:0", "tool:c1 success"],
      ["u2", "a2:0"],
    ]);
    expect(replies[0]!.items[0]).toMatchObject({ role: "user", toAssistant: true, entryId: null });
    expect(replies[0]!.entries.map(({ id }) => id)).toEqual(["a1", "t1", "e1"]);
  });

  it("opens a heading on the start of what was asked, a file's name, or nothing", () => {
    const messages = threadOf([
      userEntry("u1", `Vérifie\n:skill[Budget]{name=@acme/budget}  ${"x".repeat(300)}`),
      assistantEntry("a1", "ok"),
      turnEndEntry("e1"),
      userEntry("u2", [
        { type: "file", uri: "appfile://f", mime_type: "text/csv", name: "ventes.csv" },
      ]),
      assistantEntry("a2", "ok"),
      turnEndEntry("e2"),
      // Ended runs started this one: no message of the person's.
      assistantEntry("a3", "ok"),
      turnEndEntry("e3"),
    ]);
    const [first, ...others] = tracedReplies(messages);
    expect(first!.asked).toStartWith("Vérifie /Budget xxx");
    expect(first!.asked.length).toBeLessThanOrEqual(200);
    expect(others.map(({ asked }) => asked)).toEqual(["ventes.csv", ""]);
    expect(lines(others[1])).toEqual(["a3:0"]);
  });

  it("keeps the error that ended a reply, which the thread says otherwise", () => {
    const messages = threadOf([
      userEntry("u1", "hi"),
      stepEntry("s1", "error", { message: "boom" }, "error"),
      turnEndEntry("e1", { finish_reason: "error", error_category: "credential_unavailable" }),
    ]);
    expect(tracedReplies(messages).map(lines)).toEqual([["u1", "s1"]]);
  });

  it("holds a call with no outcome as running in the reply being written alone", () => {
    const messages = threadOf(
      [
        assistantEntry("a1", [toolCallPart("old", "x")]),
        turnEndEntry("e1"),
        userEntry("u2", "again"),
        assistantEntry("a2", [toolCallPart("p1", "x")]),
      ],
      { running: true },
    );
    const replies = tracedReplies(messages);
    expect(replies.map(({ running }) => running)).toEqual([false, true]);
    expect(replies.map(lines)).toEqual([["tool:old interrupted"], ["u2", "tool:p1 running"]]);
  });

  it("leaves out a send the server refused", () => {
    const messages = threadOf(
      [userEntry("u1", "hi"), assistantEntry("a1", "ok"), turnEndEntry("e1")],
      {
        pending: [
          {
            localId: "local_1",
            parts: [{ type: "text", content: "encore" }],
            after: "e1",
            userEntryId: null,
            refusal: { status: 500 },
          },
        ],
      },
    );
    expect(messages).toHaveLength(4);
    expect(tracedReplies(messages)).toHaveLength(1);
  });

  it("derives a settled reply once, whatever is still being written", () => {
    const build = createChatThread();
    const entries = [
      userEntry("u1", "hi"),
      assistantEntry("a1", "ok"),
      turnEndEntry("e1"),
      userEntry("u2", "again"),
      assistantEntry("a2", [toolCallPart("c2", "search")]),
    ];
    const writing = (content: string) =>
      tracedReplies(
        build({
          entries,
          live: [
            {
              turn_id: "trn_1",
              message: "m2",
              seq: content.length,
              parts: [{ index: 0, type: "text", content }],
            },
          ],
          pending: [],
          running: true,
        }),
      );
    const [settled, last] = writing("a");
    const [sameSettled, grown] = writing("ab");
    expect(sameSettled).toBe(settled!);
    expect(grown).not.toBe(last!);
  });
});
