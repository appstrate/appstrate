// SPDX-License-Identifier: Apache-2.0

/** An agent launch carried by a message: how a retry names it, and how a message shows it. */

import { describe, expect, it } from "bun:test";
import {
  agentOfTurn,
  agentPromptOf,
  retryContent,
  hasBubbleContent,
} from "../src/ui/agent-prompt-part.ts";
import { fromThreadMessageLike } from "@assistant-ui/core";
import { convertChatMessage } from "../src/ui/chat-thread.ts";
import { threadOf, turnEndEntry, userEntry } from "./thread-fixture.tsx";
import { sendWithDirectives } from "../src/ui/directive-send.ts";

const agent = { name: "run-report", title: "Weekly report" };

describe("what a user message shows of its agent", () => {
  const launch = { name: "run-report", title: "Weekly report", text: "LAUNCH INSTRUCTIONS" };
  const live = {
    content: [
      { type: "text", text: "for Q3" },
      { type: "data", name: "agent-prompt", data: launch },
    ],
  };

  it("reads the title off the runtime message, never the launch text", () => {
    expect(agentPromptOf(live)).toEqual({ name: "run-report", title: "Weekly report" });
    const plain = { content: [{ type: "text", text: "plain" }] };
    expect(agentPromptOf(plain)).toBeNull();
  });

  it("ignores an agent prompt part that is not one", () => {
    expect(
      agentPromptOf({ content: [{ type: "data", name: "agent-prompt", data: { title: 3 } }] }),
    ).toBeNull();
  });

  it("draws the bubble for anything but the agent prompt alone", () => {
    expect(hasBubbleContent(live)).toBe(true);
    expect(
      hasBubbleContent({ content: [{ type: "data", name: "agent-prompt", data: launch }] }),
    ).toBe(false);
    expect(hasBubbleContent({ content: [] })).toBe(false);
  });
});

// A turn ended runs started: `conversation-runtime.test.tsx`, over the page's own runtime.
describe("agentOfTurn", () => {
  const launch = { type: "agent_launch" as const, ...agent, instructions: "LAUNCH" };
  const thread = (...last: Parameters<typeof threadOf>[0]) =>
    threadOf([
      userEntry("1", [launch]),
      turnEndEntry("2", { finish_reason: "error" }),
      ...last,
    ]).map((message) => ({
      ...fromThreadMessageLike(convertChatMessage(message), message.id, done),
    }));
  const done = { type: "complete", reason: "stop" } as const;

  it("is the agent of the message a failed turn answers", () => {
    const messages = thread();
    expect(agentOfTurn(messages, messages.at(-1)!)).toEqual(agent);
  });

  it("is none for an unknown turn, or one that answers a message naming none", () => {
    expect(agentOfTurn(thread(), { id: "zz" })).toBeNull();
    const messages = thread(
      userEntry("3", "encore"),
      turnEndEntry("4", { finish_reason: "error" }),
    );
    expect(agentOfTurn(messages, messages.at(-1)!)).toBeNull();
  });
});

describe("retryContent", () => {
  it("is the request alone for a turn that launched no agent", () => {
    expect(retryContent("retry", null)).toEqual([{ type: "text", text: "retry" }]);
  });

  it("leads the request with the directive of the agent the failed turn launched", () => {
    expect(retryContent("retry", agent)).toEqual([
      { type: "text", text: ":agent[Weekly report]{name=run-report} retry" },
    ]);
  });

  it("is sent as the agent prompt part again: the send reads the directive back", () => {
    const [text] = retryContent("retry", agent);
    const message = sendWithDirectives({ role: "user", parts: [text] });
    expect<unknown>(message.parts.at(-1)).toEqual({ type: "data-agent-prompt", data: agent });
  });
});
