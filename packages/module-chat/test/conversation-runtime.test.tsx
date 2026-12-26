// SPDX-License-Identifier: Apache-2.0

/**
 * A send refused because another turn took the conversation first (ended runs start one on their
 * own): it goes back in the queue whole and leaves once that turn ends. The runtime and the queue's
 * flush are the page's own, mounted without its DOM, over a scripted `POST /chat`. The agent a
 * retry launches is read off that same runtime.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AssistantRuntimeProvider, useAui, type CompleteAttachment } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { EMPTY_TRANSCRIPT } from "@appstrate/ui/transcript/state";
import { AGENT_DIRECTIVE, serializeDirective } from "@appstrate/shared-types/chat/directives";
import { agentOfTurn } from "../src/ui/agent-prompt-part.ts";
import { resumeMessage } from "../src/ui/auth-offer.ts";
import { refusedTurnIdOf } from "../src/ui/chat-thread.ts";
import { ConversationScopeProvider } from "../src/ui/conversation-scope.ts";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { useConversationRuntime } from "../src/ui/use-conversation-runtime.ts";
import { useQueueFlush } from "../src/ui/use-queue-flush.ts";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import { transportOver } from "./fake-request.ts";
import { conversationScope, testHost } from "./test-host.ts";
import { assistantEntry, stepEntry, turnEndEntry, userEntry } from "./thread-fixture.tsx";

const container = installPlainDocument();

const SESSION = `chs_${"a".repeat(32)}`;
const AGENT = serializeDirective({ type: AGENT_DIRECTIVE, label: "Rédacteur", id: "run-writer" });
const FILE: CompleteAttachment = {
  id: "att_1",
  type: "document",
  name: "contrat.pdf",
  contentType: "application/pdf",
  status: { type: "complete" },
  content: [
    { type: "file", data: "upload://upl_1", mimeType: "application/pdf", filename: "contrat.pdf" },
  ],
};

class Refused extends Error {
  readonly status = 409;
  constructor(readonly code: string) {
    super(code);
  }
}

/** In place of a refusal's code: the send's answer never reaches the page. */
const LOST = "";

type Page = ReturnType<typeof useConversationRuntime> & { aui: ReturnType<typeof useAui> };

function Flush({ page }: { page: Page }) {
  page.aui = useAui();
  useQueueFlush(page.messageQueue);
  return null;
}

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

/** The open conversation, after one answered turn; `refusals` answer its first sends. */
async function open(...refusals: string[]) {
  const sent: { text: string; files: unknown[]; metadata: unknown; agents: unknown[] }[] = [];
  const stops: string[] = [];
  let entries: PublicTranscriptEntry[] = [
    userEntry("1", "lance"),
    assistantEntry("2", "lancé"),
    turnEndEntry("3"),
  ];
  const transport = transportOver(async (path, init) => {
    if (path.endsWith("/stop")) {
      stops.push(path);
      return new Response(null, { status: 204 });
    }
    if (!path.endsWith("/chat")) return Response.json({ object: "list", data: [], hasMore: false });
    const { message } = JSON.parse(String(init?.body)) as {
      message: { parts: Record<string, unknown>[]; metadata?: unknown };
    };
    sent.push({
      text: message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""),
      files: message.parts.filter((part) => part.type === "file").map((part) => part.url),
      agents: message.parts
        .filter((part) => part.type !== "text" && part.type !== "file")
        .map((part) => part.data),
      metadata: message.metadata,
    });
    const code = refusals.shift();
    if (code === LOST) throw new TypeError("network error");
    if (code) throw new Refused(code);
    return Response.json({ user_entry_id: "100", uploads: [] }, { status: 202 });
  });

  const page = {} as Page;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props = {
    id: SESSION,
    transport,
    isPersisted: true,
    uploadFile: async () => {
      throw new Error("not uploaded here");
    },
    serverGenerating: undefined,
    versions: [],
    onCreated: () => {},
    turnSkills: { takeForTurn: () => undefined },
    choiceForTurn: () => ({}),
    getCreation: () => undefined,
  };
  function Conversation() {
    Object.assign(
      page,
      useConversationRuntime({
        ...props,
        transcript: {
          ...EMPTY_TRANSCRIPT,
          entries,
          status: "ready",
          error: null,
          retrying: false,
          retry: () => {},
          reload: async () => entries,
        },
      }),
    );
    return (
      <AssistantRuntimeProvider runtime={page.runtime}>
        <Flush page={page} />
      </AssistantRuntimeProvider>
    );
  }
  root = createRoot(container());
  const render = () =>
    act(async () => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <ChatHostProvider value={testHost()}>
            <ConversationScopeProvider value={conversationScope()}>
              <Conversation />
            </ConversationScopeProvider>
          </ChatHostProvider>
        </QueryClientProvider>,
      );
      await Bun.sleep(5);
    });
  await render();
  const messages = () => page.aui.thread().getState().messages;
  return {
    page,
    messages,
    sent,
    stops,
    send: (message: Parameters<ReturnType<Page["aui"]["thread"]>["append"]>[0]) =>
      act(async () => {
        page.aui.thread().append(message);
        await Bun.sleep(5);
      }),
    act: (run: () => void) =>
      act(async () => {
        run();
        await Bun.sleep(5);
      }),
    /** The transcript as it now is. */
    receive: (...more: PublicTranscriptEntry[]) => {
      entries = [...entries, ...more];
      return render();
    },
    queued: () => page.messageQueue.getSnapshot().items.map((item) => item.text),
    running: () => page.aui.thread().getState().isRunning,
    userMessages: () => messages().filter((message) => message.role === "user").length,
    showsRefusal: () => messages().some((message) => refusedTurnIdOf(message) !== null),
  };
}

const text = (content: string) => ({ content: [{ type: "text" as const, text: content }] });
const wokenTurn = [
  stepEntry("10", "reprompt", { reason: "runs_ended", runs: [{ id: "run_1" }] }),
  assistantEntry("11", "le run est fini"),
];
const IN_FLIGHT = "chat_turn_in_flight";

describe("a send refused because a turn is in flight", () => {
  it("waits in the queue with no error, and leaves once when that turn ends", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("et ceci"));
    expect(c.queued()).toEqual(["et ceci"]);
    expect(c.userMessages()).toBe(1);
    expect(c.showsRefusal()).toBe(false);
    expect(c.running()).toBe(true);

    await c.receive(...wokenTurn);
    expect(c.sent).toHaveLength(1);
    await c.receive(turnEndEntry("12"));
    expect(c.sent.map((send) => send.text)).toEqual(["et ceci", "et ceci"]);
    expect(c.queued()).toEqual([]);

    await c.receive(userEntry("100", "et ceci"), assistantEntry("101", "vu"), turnEndEntry("102"));
    expect(c.sent).toHaveLength(2);
    expect(c.running()).toBe(false);
  });

  it("is sent again once per turn it meets, never in a loop", async () => {
    const c = await open(IN_FLIGHT, IN_FLIGHT);
    await c.send(text("et ceci"));
    await c.receive(...wokenTurn, turnEndEntry("12"));
    await c.receive();
    expect(c.sent).toHaveLength(2);
    expect(c.queued()).toEqual(["et ceci"]);
    await c.receive(stepEntry("13", "reprompt", { reason: "runs_ended" }), turnEndEntry("14"));
    expect(c.sent).toHaveLength(3);
    expect(c.queued()).toEqual([]);
  });

  it("goes before what was queued since, and joins it", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("un"));
    await c.act(() => void c.page.messageQueue.add("deux"));
    expect(c.queued()).toEqual(["un", "deux"]);
    await c.receive(...wokenTurn, turnEndEntry("12"));
    expect(c.sent[1]!.text).toBe("un\n\ndeux");
  });

  for (const [name, message] of [
    ["its files", { ...text("lis-le"), attachments: [FILE] }],
    ["the agent it launches", text(`${AGENT} résume`)],
    [
      "a connect card's resume",
      resumeMessage({ packageId: "@acme/gmail", name: "Gmail" }, "Connecté, continue."),
    ],
  ] as const) {
    it(`keeps ${name}, and leaves alone`, async () => {
      const c = await open(IN_FLIGHT);
      await c.send(message);
      await c.act(() => void c.page.messageQueue.add("après"));
      await c.receive(...wokenTurn, turnEndEntry("12"));
      expect(c.sent).toHaveLength(2);
      expect(c.sent[1]).toEqual(c.sent[0]!);
      expect(c.queued()).toEqual(["après"]);
      const [first] = c.sent;
      expect([first!.files, first!.agents, first!.metadata]).not.toEqual([[], [], undefined]);

      await c.receive(userEntry("100", "x"), turnEndEntry("102"));
      expect(c.sent[2]!.text).toBe("après");
    });
  }

  it("is held, not sent, once the person stops that turn", async () => {
    const c = await open(IN_FLIGHT);
    await c.send(text("et ceci"));
    await c.act(() => c.page.aui.thread().cancelRun());
    expect(c.stops).toHaveLength(1);
    await c.receive(...wokenTurn, turnEndEntry("12", { finish_reason: "cancelled" }));
    expect(c.running()).toBe(false);
    expect(c.sent).toHaveLength(1);
    expect(c.queued()).toEqual(["et ceci"]);
  });

  it("is a refused send as before for any other reason", async () => {
    const c = await open("chat_turn_scope_changed");
    await c.send(text("et ceci"));
    expect(c.queued()).toEqual([]);
    expect(c.showsRefusal()).toBe(true);
    expect(c.running()).toBe(false);
  });
});

describe("sending a refused message again", () => {
  const resend = (c: Awaited<ReturnType<typeof open>>) =>
    c.act(() => c.page.resend(refusedTurnIdOf(c.messages().at(-1))!));

  it("sends it as it was, under the same message", async () => {
    const c = await open("chat_turn_scope_changed");
    await c.send({ ...text("lis-le"), attachments: [FILE] });
    await resend(c);
    expect(c.sent).toHaveLength(2);
    expect(c.sent[1]).toEqual(c.sent[0]!);
    expect(c.showsRefusal()).toBe(false);
    expect(c.userMessages()).toBe(2);
  });

  it("sends nothing when the server had stored it, an older message of the same text aside", async () => {
    const c = await open(LOST, LOST);
    await c.send(text("lance"));
    await resend(c);
    expect(c.sent).toHaveLength(2);
    await c.receive(userEntry("4", "lance"));
    await resend(c);
    expect(c.sent).toHaveLength(2);
    expect(c.showsRefusal()).toBe(false);
    expect(c.running()).toBe(true);
  });
});

describe("retrying a failed turn", () => {
  const failed = (id: string) => turnEndEntry(id, { finish_reason: "error" });
  const launch = { type: "agent_launch" as const, name: "run-writer", title: "Rédacteur" };

  it("launches the agent of its message again, never for a turn ended runs started", async () => {
    const c = await open();
    await c.receive(userEntry("4", [{ ...launch, instructions: "" }]), failed("5"));
    const agentOfLast = () => agentOfTurn(c.messages(), c.messages()[c.messages().length - 1]!);
    expect(agentOfLast()).toEqual({ name: "run-writer", title: "Rédacteur" });
    await c.receive(...wokenTurn, failed("12"));
    expect(agentOfLast()).toBeNull();
  });
});
