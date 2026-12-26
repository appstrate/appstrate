// SPDX-License-Identifier: Apache-2.0

/**
 * A user message that names an agent or a skill, through the real assistant-ui runtime (SSR): each
 * is a chip inline in the text, from a live message or one replayed from history, and the launch
 * text the server wrote into the part is never shown.
 */

import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { ThreadPrimitive } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { UserMessage } from "../src/ui/thread.tsx";
import { testHost } from "./test-host.ts";
import { ThreadRuntime, threadOf, userEntry, type UserPartFixture } from "./thread-fixture.tsx";

function render(parts: UserPartFixture[]): string {
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={testHost()}>
        <ThreadRuntime messages={threadOf([userEntry("m1", parts)])}>
          <ThreadPrimitive.Messages components={{ UserMessage, AssistantMessage: () => null }} />
        </ThreadRuntime>
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}

const LAUNCH = "LAUNCH-INSTRUCTIONS-FROM-THE-SERVER";
const AGENT = ":agent[Weekly report]{name=run-report}";
const SKILL = ":skill[tone]{name=@acme/tone}";
const prompt: UserPartFixture = {
  type: "agent_launch",
  // As the stored entry holds it: the instructions the server resolved.
  name: "run-report",
  title: "Weekly report",
  instructions: LAUNCH,
};

describe("a user message that names an agent or a skill", () => {
  it("draws each as a chip inside the text, where it was typed, and never the launch text", () => {
    const html = render([
      { type: "text", content: `${AGENT} for Q3 in the ${SKILL} style` },
      prompt,
    ]);
    expect(html.match(/data-testid="directive-chip"/g)).toHaveLength(2);
    expect(html).toContain('data-directive-type="agent"');
    expect(html).toContain('data-directive-type="skill"');
    expect(html).toContain("Weekly report");
    expect(html).toContain("for Q3 in the");
    expect(html).not.toContain(LAUNCH);
    // The directive syntax is never shown.
    expect(html).not.toContain(":agent[");
    expect(html).not.toContain("run-report");
    expect(html.indexOf("Weekly report")).toBeLessThan(html.indexOf("for Q3"));
  });

  it("draws an agent chip alone in its bubble", () => {
    const html = render([{ type: "text", content: AGENT }, prompt]);
    expect(html).toContain("Weekly report");
    expect(html).toContain("rounded-2xl");
  });

  it("draws no bubble for a replayed launch with no text at all", () => {
    const html = render([prompt]);
    expect(html).not.toContain(LAUNCH);
    expect(html).not.toContain("rounded-2xl");
  });

  it("says that the questions of an agent asked elsewhere were passed, and of nothing else", () => {
    const passed = (count: number, ...beside: UserPartFixture[]) =>
      render([
        {
          type: "agent_answer",
          runId: "run_1",
          agent: "Bilan",
          questions: Array.from({ length: count }, () => ({ question: "Quelle période ?" })),
          reply: { skipped: true },
        },
        ...beside,
      ]);
    expect(passed(1)).toContain("question.skipped");
    expect(passed(1).match(/rounded-2xl/g)).toHaveLength(1);
    const said = passed(1, { type: "text", content: "plus tard" });
    expect(said).toContain("plus tard");
    expect(said).not.toContain("question.skipped");
  });

  it("draws an ordinary message as before: a bubble, no chip", () => {
    const html = render([{ type: "text", content: "hello :smile[x]" }]);
    expect(html).toContain("hello :smile[x]");
    expect(html).not.toContain("directive-chip");
  });
});
