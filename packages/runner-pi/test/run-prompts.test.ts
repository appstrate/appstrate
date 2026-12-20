// SPDX-License-Identifier: Apache-2.0

/**
 * A run's model input is split the way model APIs and OpenTelemetry GenAI split it: the system
 * prompt travels apart from the conversation, and the run's task is the first user message. The
 * system text is never sent as a user message, and the transcript records it once, first, as a
 * `system` message.
 */

import { describe, expect, it } from "bun:test";
import { entriesOf, runAgainstStub, stubGatewayModel } from "./helpers.ts";

const SYSTEM = "SYSTEM-INSTRUCTIONS: you run on the platform.";
const TASK = "TASK: summarise the input.";

interface ChatMessage {
  role: string;
  content: string | Array<{ type: string; text?: string }>;
}

function textOf(message: ChatMessage): string {
  return typeof message.content === "string"
    ? message.content
    : message.content.map((part) => part.text ?? "").join("");
}

describe("PiRunner prompts", () => {
  it("sends the system prompt apart and the task as the one user message", async () => {
    const { requests } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      runner: { systemPrompt: SYSTEM, task: TASK, noWorkspace: true, modelRetry: false },
    });
    const { messages } = JSON.parse(requests[0]!.body) as { messages: ChatMessage[] };
    const system = messages.filter((m) => m.role === "system" || m.role === "developer");
    const users = messages.filter((m) => m.role === "user");
    expect(system.map(textOf)).toEqual([SYSTEM]);
    expect(users.map(textOf)).toEqual([TASK]);
  });

  it("records the system instructions first, then the task", async () => {
    const { sink } = await runAgainstStub({
      model: stubGatewayModel("openai-completions"),
      runner: { systemPrompt: SYSTEM, task: TASK, noWorkspace: true, modelRetry: false },
    });
    const messages = entriesOf(sink.events).filter((entry) => entry.kind === "message");
    expect(messages.slice(0, 2)).toEqual([
      { kind: "message", role: "system", parts: [{ type: "text", content: SYSTEM }] },
      { kind: "message", role: "user", parts: [{ type: "text", content: TASK }] },
    ]);
    expect(messages.filter((entry) => entry.role === "system")).toHaveLength(1);
  });
});
