// SPDX-License-Identifier: Apache-2.0

/**
 * The resume turn a completed connection appends, through the real assistant-ui runtime (SSR): a
 * notice on the user's side, drawn as an activity line, and never the instruction the model reads.
 */

import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { ThreadPrimitive } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { resumeInstruction } from "../src/ui/auth-offer.ts";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { UserMessage } from "../src/ui/thread.tsx";
import { testHost } from "./test-host.ts";
import { ThreadRuntime, threadOf, userEntry, type UserPartFixture } from "./thread-fixture.tsx";

function render(
  text: string,
  resume?: Omit<Extract<UserPartFixture, { type: "integration_resumed" }>, "type">,
): string {
  const parts: UserPartFixture[] = [{ type: "text", content: text }];
  if (resume) parts.push({ type: "integration_resumed", ...resume });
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

const INSTRUCTION = resumeInstruction("Notes", false);

describe("the resume turn of a completed connection", () => {
  it("is a notice on the user's side, an activity line with no surface of its own", () => {
    const html = render(INSTRUCTION, { packageId: "@acme/notes", name: "Notes" });
    expect(html).toContain("Notes");
    expect(html).toContain("connect.resumed");
    expect(html).toContain("justify-end");
    // No bubble and no pill: the line of the thread's other activity.
    expect(html).not.toContain("rounded-2xl");
    expect(html).not.toContain("rounded-full");
    // The instruction is the model's to read, never shown.
    expect(html).not.toContain(INSTRUCTION);
  });

  it("names the integration by its package when the turn carries no display name", () => {
    const html = render(INSTRUCTION, { packageId: "@acme/notes" });
    expect(html).toContain("notes");
    expect(html).not.toContain(INSTRUCTION);
  });

  it("is the user's bubble, instruction shown, when the message resumes nothing", () => {
    // Guards the assertions above: the harness does render a plain message's text.
    const html = render("Bonjour");
    expect(html).toContain("Bonjour");
    expect(html).not.toContain("connect.resumed");
  });
});
