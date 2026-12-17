// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  chatSourceOf,
  convertChatMessage,
  createChatThread,
  turnEndOf,
  type AssistantThreadMessage,
  type ChatThreadMessage,
} from "../src/ui/chat-thread.ts";
import { isStampedLookup } from "../src/ui/conversation-tools.ts";
import {
  assistantEntry,
  stepEntry,
  threadOf,
  toolCallPart,
  toolEntry,
  toolResponsePart,
  turnEndEntry,
  userEntry,
} from "./thread-fixture.tsx";

const reply = (messages: readonly ChatThreadMessage[], index: number) =>
  messages[index] as AssistantThreadMessage;

/** The converted content of the reply at `index`. */
function contentOf(messages: readonly ChatThreadMessage[], index: number) {
  const converted = convertChatMessage(messages[index]!);
  return typeof converted.content === "string" ? [] : converted.content;
}

describe("createChatThread", () => {
  it("groups a turn's entries into the reply its turn_end closes", () => {
    const messages = threadOf([
      userEntry("1", "bonjour"),
      assistantEntry("2", [toolCallPart("c1", "search")]),
      toolEntry("3", [toolResponsePart("c1", { hits: 1 })]),
      assistantEntry("4", "voilà"),
      turnEndEntry("5", { model_id: "mdl_a" }),
      userEntry("6", "merci"),
    ]);
    expect(messages.map(({ id, role }) => [id, role])).toEqual([
      ["1", "user"],
      ["reply:1", "assistant"],
      ["6", "user"],
    ]);
    expect(reply(messages, 1).entries.map(({ id }) => id)).toEqual(["2", "3", "4", "5"]);
    expect(turnEndOf(messages[1])?.modelId).toBe("mdl_a");
    expect(turnEndOf(messages[0])).toBeNull();
  });

  it("makes a reply of its own of entries no user message precedes (a run's notice)", () => {
    const messages = threadOf([assistantEntry("1", "le run est fini"), turnEndEntry("2")]);
    expect(messages.map(({ id }) => id)).toEqual(["reply:start"]);
  });

  it("returns a message equal to the one built before as that same object", () => {
    const build = createChatThread();
    const entries = [userEntry("1", "a"), assistantEntry("2", "b"), turnEndEntry("3")];
    const first = build({ entries, live: [], pending: [], running: false });
    const second = build({
      entries: [...entries, userEntry("4", "c")],
      live: [],
      pending: [],
      running: true,
    });
    expect(second[0]).toBe(first[0]!);
    expect(second[1]).toBe(first[1]!);
    expect(second).toHaveLength(4);
  });

  it("shows a sent message until its stored entry arrives, then the entry alone", () => {
    const pending = [
      { localId: "local_1", parts: [{ type: "text" as const, content: "x" }], userEntryId: "7" },
    ];
    expect(threadOf([], { pending }).map(({ id }) => id)).toEqual(["local_1"]);
    expect(threadOf([userEntry("7", "x")], { pending }).map(({ id }) => id)).toEqual(["7"]);
  });

  it("answers a refused send with a reply that carries its refusal and runs no more", () => {
    const refusal = { status: 429, code: "rate_limited" };
    const messages = threadOf([], {
      pending: [
        { localId: "l1", parts: [{ type: "text", content: "x" }], userEntryId: null, refusal },
      ],
      running: true,
    });
    expect(messages.map(({ id }) => id)).toEqual(["l1", "reply:l1"]);
    expect(convertChatMessage(messages[1]!).status).toEqual({
      type: "incomplete",
      reason: "error",
      error: refusal as never,
    });
  });

  it("draws the reply in flight running, its live message after what it stored", () => {
    const live = [
      {
        key: "k1",
        seq: 1,
        parts: [
          { index: 1, type: "tool_call" as const, content: '{"q":', id: "c2", name: "search" },
          { index: 0, type: "text" as const, content: "je cherche" },
        ],
      },
    ];
    const messages = threadOf([userEntry("1", "cherche"), assistantEntry("2", "d'abord")], {
      live: live as never,
      running: true,
    });
    expect(reply(messages, 1).running).toBe(true);
    expect(convertChatMessage(messages[1]!).status).toEqual({ type: "running" });
    expect(contentOf(messages, 1)).toEqual([
      { type: "text", text: "d'abord" },
      { type: "text", text: "je cherche" },
      { type: "tool-call", toolCallId: "c2", toolName: "search", argsText: '{"q":' },
    ]);
  });

  it("draws a running reply with nothing stored yet under the id its first entry keeps", () => {
    const messages = threadOf([userEntry("1", "salut")], { running: true });
    expect(messages.map(({ id }) => id)).toEqual(["1", "reply:1"]);
    expect(threadOf([userEntry("1", "salut"), assistantEntry("2", "…")]).at(-1)?.id).toBe(
      "reply:1",
    );
  });
});

describe("convertChatMessage", () => {
  it("converts a user message: text, agent launch, files as attachments", () => {
    const [message] = threadOf([
      userEntry("1", [
        { type: "text", content: "lance-le" },
        { type: "agent_launch", name: "report", title: "Rapport", instructions: "…" },
        {
          type: "file",
          uri: "appfile://file_abcd1234",
          mime_type: "image/png",
          name: "a.png",
          spaceId: "spc_me",
        },
        { type: "integration_resumed", packageId: "@acme/gmail" },
      ]),
    ]);
    const converted = convertChatMessage(message!);
    expect(converted.content).toEqual([
      { type: "text", text: "lance-le" },
      { type: "data-agent-prompt", data: { name: "report", title: "Rapport" } },
    ]);
    expect(converted.attachments as unknown).toEqual([
      {
        id: "1:2",
        type: "image",
        name: "a.png",
        contentType: "image/png",
        status: { type: "complete" },
        content: [
          {
            type: "file",
            data: "appfile://file_abcd1234",
            mimeType: "image/png",
            filename: "a.png",
            spaceId: "spc_me",
          },
        ],
      },
    ]);
    // The resume is read off the source message.
    expect(chatSourceOf(message)).toBe(message!);
  });

  it("converts a reply: text, reasoning, each call with its response as its artifact", () => {
    const call = toolCallPart(
      "c1",
      "invoke_operation",
      { operation_id: "listRuns" },
      { lookup: true },
    );
    const response = toolResponsePart("c1", { ok: true }, { duration_ms: 12 });
    const messages = threadOf([
      userEntry("1", "liste"),
      assistantEntry("2", [{ type: "reasoning", content: "hmm", redacted: true }, call]),
      toolEntry("3", [response]),
      assistantEntry("4", "fait"),
      turnEndEntry("5"),
    ]);
    const content = contentOf(messages, 1);
    expect(content).toEqual([
      { type: "reasoning", text: "hmm", unstable_redacted: true },
      {
        type: "tool-call",
        toolCallId: "c1",
        toolName: "invoke_operation",
        args: { operation_id: "listRuns" },
        result: { ok: true },
        isError: false,
        artifact: { call, response },
      },
      { type: "text", text: "fait" },
    ]);
    expect(convertChatMessage(messages[1]!).status).toEqual({ type: "complete", reason: "stop" });
    // The server's lookup stamp reaches the thread's grouping.
    expect(isStampedLookup(content[1] as never)).toBe(true);
  });

  it("keeps a call without response unanswered: a run it launched still runs", () => {
    const messages = threadOf(
      [userEntry("1", "lance"), assistantEntry("2", [toolCallPart("c1", "run_and_wait", "raw")])],
      { running: true },
    );
    const [part] = contentOf(messages, 1);
    expect(part).toMatchObject({ type: "tool-call", toolCallId: "c1", argsText: '"raw"' });
    expect(part).not.toHaveProperty("result");
    expect(convertChatMessage(messages[1]!).status).toEqual({ type: "running" });
  });

  it("draws each told step as a notice part where it happened", () => {
    const messages = threadOf([
      userEntry("1", "go"),
      stepEntry("2", "compaction", { summary: "…", tokens_before: 9000 }),
      stepEntry("3", "warning", {}, "warn"),
      stepEntry("4", "reprompt", { text: "…", reason: "tool_steps" }),
      stepEntry("5", "deadline", { message: "Durée maximale atteinte.", deadline_ms: 1000 }),
      stepEntry("6", "log", { message: "bookkeeping" }),
      stepEntry("7", "error", { error_category: "rate_limited", retryable: true }, "error"),
      turnEndEntry("8"),
    ]);
    expect(contentOf(messages, 1)).toEqual([
      { type: "data-notice", data: { kind: "compaction" } },
      { type: "data-notice", data: { kind: "warning" } },
      { type: "data-notice", data: { kind: "reprompt" } },
      { type: "data-notice", data: { kind: "deadline", text: "Durée maximale atteinte." } },
      { type: "data-notice", data: { kind: "error", category: "rate_limited" } },
    ]);
  });

  it("renders a refused-then-retried attempt as a notice in a reply that completes", () => {
    const messages = threadOf([
      userEntry("1", "go"),
      stepEntry("2", "error", { error_category: "upstream_unavailable", retryable: true }, "error"),
      assistantEntry("3", "réussi"),
      turnEndEntry("4"),
    ]);
    expect(convertChatMessage(messages[1]!).status).toEqual({ type: "complete", reason: "stop" });
    expect(contentOf(messages, 1)[0]).toEqual({
      type: "data-notice",
      data: { kind: "error", category: "upstream_unavailable" },
    });
  });

  it("leaves a failed turn's own error to the message's error, never a notice", () => {
    const messages = threadOf([
      userEntry("1", "go"),
      stepEntry("2", "error", { error_category: "rate_limited", retryable: true }, "error"),
      turnEndEntry("3", { finish_reason: "error", error_category: "rate_limited" }),
    ]);
    expect(contentOf(messages, 1)).toEqual([]);
    expect(convertChatMessage(messages[1]!).status).toEqual({
      type: "incomplete",
      reason: "error",
    });
  });

  it("says a stopped turn was stopped, as a notice and as its status", () => {
    const messages = threadOf([
      userEntry("1", "go"),
      assistantEntry("2", "début"),
      turnEndEntry("3", { finish_reason: "cancelled" }),
    ]);
    expect(contentOf(messages, 1)).toEqual([
      { type: "text", text: "début" },
      { type: "data-notice", data: { kind: "cancelled" } },
    ]);
    expect(convertChatMessage(messages[1]!).status).toEqual({
      type: "incomplete",
      reason: "cancelled",
    });
  });
});
