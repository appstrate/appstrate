// SPDX-License-Identifier: Apache-2.0

/**
 * The agent handed to a new conversation goes in its composer as the chip the `/` menu inserts:
 * once, at the head of what was typed while the list loaded, or not at all with a word of why.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useAui } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import type { ChatCommands } from "../src/commands.ts";
import { AGENT_DIRECTIVE, serializeDirective } from "../src/directives.ts";
import { ConversationScopeProvider } from "../src/ui/conversation-scope.ts";
import { InitialComposerAgent } from "../src/ui/initial-composer-agent.tsx";
import { ChatHostProvider, ChatTransportProvider } from "../src/ui/runtime-context.ts";
import { transportOver } from "./fake-request.ts";
import { conversationScope, testHost } from "./test-host.ts";
import { ThreadRuntime } from "./thread-fixture.tsx";

const container = installPlainDocument();

const entry = (spaceId: string, name: string) => ({
  name,
  title: "Rapporteur",
  description: "",
  packageId: "@acme/reporter",
  spaceId,
  icon: null,
  color: null,
  integrations: [],
});
const LISTED: ChatCommands = {
  skills: [],
  agents: [entry("spc_a", "run-reporter"), entry("spc_b", "run-b-reporter")],
};
const chip = (id: string) => serializeDirective({ type: AGENT_DIRECTIVE, label: "Rapporteur", id });
const CHIP = `${chip("run-b-reporter")} `;

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

/** A new conversation opened on the agent of spc_b; `answer` settles the list's read in flight. */
async function open(cached?: ChatCommands) {
  const waiting: ((response: Response | Error) => void)[] = [];
  const transport = transportOver(
    () =>
      new Promise((resolve, reject) =>
        waiting.push((r) => (r instanceof Error ? reject(r) : resolve(r))),
      ),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (cached) queryClient.setQueryData(["packages", "chat-commands", "org_1", null], cached);
  let aui!: ReturnType<typeof useAui>;
  function Composer({ shown }: { shown: boolean }) {
    aui = useAui();
    const seededRef = useRef(false);
    return shown ? (
      <InitialComposerAgent
        agent={{ packageId: "@acme/reporter", spaceId: "spc_b" }}
        seededRef={seededRef}
      />
    ) : null;
  }
  const at = container();
  root = createRoot(at);
  const show = (shown: boolean) =>
    act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <ChatHostProvider value={testHost({ actingSpaceIds: ["spc_a", "spc_b"] })}>
            <ChatTransportProvider value={transport}>
              <ConversationScopeProvider value={conversationScope()}>
                <ThreadRuntime messages={[]}>
                  <Composer shown={shown} />
                </ThreadRuntime>
              </ConversationScopeProvider>
            </ChatTransportProvider>
          </ChatHostProvider>
        </QueryClientProvider>,
      );
      await Bun.sleep(5);
    });
  await show(true);
  return {
    show,
    text: () => aui.composer.getState().text,
    type: (text: string) => act(async () => aui.composer.setText(text, { origin: "user" })),
    answer: (response: ChatCommands | Error) =>
      act(async () => {
        waiting.shift()!(response instanceof Error ? response : Response.json(response));
        await Bun.sleep(5);
      }),
    refetch: () =>
      act(async () => {
        void queryClient.invalidateQueries();
        await Bun.sleep(5);
      }),
    notice: () => at.textContent ?? "",
  };
}

describe("the agent handed to a new conversation", () => {
  it("is in the box at once when the list is already read, the install of its space", async () => {
    const page = await open(LISTED);
    expect(page.text()).toBe(CHIP);
    expect(page.notice()).toBe("");
  });

  it("comes when the list answers", async () => {
    const page = await open();
    expect(page.text()).toBe("");
    await page.answer(LISTED);
    expect(page.text()).toBe(CHIP);
  });

  it("goes before what was typed meanwhile, never over it", async () => {
    const page = await open();
    await page.type("résume la semaine");
    await page.answer(LISTED);
    expect(page.text()).toBe(`${CHIP}résume la semaine`);
  });

  it("gives way to an agent the person chose meanwhile: one per message", async () => {
    const page = await open();
    await page.type(`${chip("run-other")} bonjour`);
    await page.answer(LISTED);
    expect(page.text()).toBe(`${chip("run-other")} bonjour`);
  });

  it("leaves the box as it is when the list does not offer it, says so, and holds to it", async () => {
    const page = await open();
    await page.type("bonjour");
    await page.answer({ skills: [], agents: [entry("spc_a", "run-reporter")] });
    expect(page.text()).toBe("bonjour");
    expect(page.notice()).toBe("composer.agentUnavailable");
    await page.refetch();
    await page.answer(LISTED);
    expect(page.text()).toBe("bonjour");
  });

  it("does not blame the agent for a failed read: a retry brings it", async () => {
    const page = await open();
    await page.answer(new Error("network"));
    expect(page.notice()).toContain("slash.error");
    expect(page.notice()).not.toContain("composer.agentUnavailable");
    await page.refetch();
    await page.answer(LISTED);
    expect(page.text()).toBe(CHIP);
    expect(page.notice()).toBe("");
  });

  it("does not come back once removed, nor when the composer is mounted again", async () => {
    const page = await open(LISTED);
    await page.type("");
    await page.refetch();
    await page.answer(LISTED);
    await page.show(false);
    await page.show(true);
    expect(page.text()).toBe("");
  });
});
