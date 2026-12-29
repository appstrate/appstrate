// SPDX-License-Identifier: Apache-2.0

/** `src/ui/conversation-trace.ts` — a conversation's replies, each with all it recorded. */

import { describe, expect, it } from "bun:test";
import { tracedReplies } from "../src/ui/conversation-trace.ts";
import {
  assistantEntry,
  inTurn,
  questionAskedEntry,
  questionPart,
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
      ["u1", "a1:0", "a1:1 success"],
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
    expect(replies.map(lines)).toEqual([["a1:0 interrupted"], ["u2", "a2:0 running"]]);
  });

  it("tells apart the calls two replies made under one id", () => {
    const turn = (n: number) => [
      userEntry(`u${n}`, "encore"),
      assistantEntry(`a${n}`, [toolCallPart("call_1", "x", { n })]),
      toolEntry(`t${n}`, [toolResponsePart("call_1", `answer ${n}`)]),
      turnEndEntry(`e${n}`),
    ];
    const calls = tracedReplies(threadOf([...turn(1), ...turn(2)])).map(({ items }) => items[1]);
    expect(calls).toMatchObject([
      { id: "a1:0", arguments: { n: 1 }, response: { response: "answer 1" } },
      { id: "a2:0", arguments: { n: 2 }, response: { response: "answer 2" } },
    ]);
  });

  it("keeps a question refused in its own message, which the thread leaves out", () => {
    const messages = threadOf([
      userEntry("u1", "hi"),
      assistantEntry("a1", [questionPart("c1", { question: "Lequel ?" })]),
      toolEntry("t1", [toolResponsePart("c1", "Too many questions", { is_error: true })]),
      assistantEntry("a2", "Je choisis."),
      turnEndEntry("e1"),
    ]);
    expect(tracedReplies(messages).map(lines)).toEqual([["u1", "a1:0 error", "a2:0"]]);
  });

  it("keeps, as interrupted, a question whose refusal was lost, and draws no line for the one asked", () => {
    const messages = threadOf([
      userEntry("u1", "hi"),
      assistantEntry("a1", [questionPart("c1", { question: "Lequel ?" })]),
      assistantEntry("a2", [questionPart("c1", { question: "Pour qui ?" })]),
      questionAskedEntry("q1", "a2", "c1"),
      turnEndEntry("e1"),
    ]);
    expect(tracedReplies(messages).map(lines)).toEqual([
      ["u1", "a1:0 interrupted", "a2:0 handed_over"],
    ]);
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
});
