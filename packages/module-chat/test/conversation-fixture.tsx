// SPDX-License-Identifier: Apache-2.0

/** An open conversation without its DOM: the page's own runtime over a scripted server and transcript. */

import { afterEach } from "bun:test";
import { act, useMemo, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AssistantRuntimeProvider, useAui } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { EMPTY_TRANSCRIPT } from "@appstrate/ui/transcript/state";
import { chatSourceOf } from "../src/ui/chat-thread.ts";
import { ConversationPathProvider } from "../src/ui/conversation-path.ts";
import { ConversationScopeProvider } from "../src/ui/conversation-scope.ts";
import {
  ChatHostProvider,
  ChatTransportProvider,
  type ChatHost,
  type SelectConversation,
} from "../src/ui/runtime-context.ts";
import type { SessionSummary } from "../src/ui/sessions.ts";
import { useActiveSession } from "../src/ui/use-sessions.ts";
import { useConversationRuntime } from "../src/ui/use-conversation-runtime.ts";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import { transportOver } from "./fake-request.ts";
import { conversationScope, testDrafts, testHost } from "./test-host.ts";

export const SESSION = `chs_${"a".repeat(32)}`;
export const CHAT = "/api/orgs/org_1/chat";

export type Page = ReturnType<typeof useConversationRuntime> & { aui: ReturnType<typeof useAui> };
type Entries = readonly PublicTranscriptEntry[];

interface Opened {
  entries: Entries;
  /** Nothing of it is on the server yet. */
  isNew?: boolean;
  onConversationChange?: SelectConversation;
  /** Its row as the server lists it; without one, the page knows nothing of the server's. */
  row?: SessionSummary;
  /** The server, for what is not the conversation list. */
  answer: (path: string, init: RequestInit | undefined) => Response | Promise<Response>;
  host?: Partial<ChatHost>;
  queryClient?: QueryClient;
  reload?: () => Promise<Entries>;
  /** Drawn inside the conversation. */
  children?: (page: Page) => ReactNode;
}

/** Called once per test file, at its head: opens a conversation, closed after each test. */
export function conversationHarness() {
  const container = installPlainDocument();
  const roots: Root[] = [];
  afterEach(async () => {
    await act(async () => {
      roots.splice(0).forEach((root) => root.unmount());
      // What a query had posted by then still reads `window`.
      await new Promise((posted) => setTimeout(posted, 0));
    });
  });

  return async ({ answer, host, children, reload, row, isNew = false, ...opened }: Opened) => {
    let { entries } = opened;
    const { onConversationChange } = opened;
    const queryClient =
      opened.queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const transport = transportOver(
      async (path, init) =>
        path.startsWith(`${CHAT}/sessions?`) || path === `${CHAT}/sessions`
          ? Response.json({ object: "list", data: row ? [row] : [], hasMore: false })
          : answer(path, init),
      null,
      () => ({ "X-Org-Id": "org_1" }),
    );
    const { drafts, uploads } = { ...testDrafts(), ...host };
    const props = {
      id: SESSION,
      transport,
      isPersisted: !isNew,
      onConversationChange,
      versions: [],
      onCreated: () => {},
      turnSkills: { takeForTurn: () => undefined },
      choiceForTurn: () => ({}),
      getCreation: () => undefined,
    };
    const page = {} as Page;
    function Inside() {
      page.aui = useAui();
      return children?.(page);
    }
    function Conversation() {
      const transcript = useMemo(
        () => ({
          ...EMPTY_TRANSCRIPT,
          entries,
          status: "ready" as const,
          error: null,
          retrying: false,
          retry: () => {},
          reload: reload ?? (async () => entries),
        }),
        [entries],
      );
      const serverGenerating = useActiveSession(transport, SESSION, false)?.generating;
      Object.assign(page, useConversationRuntime({ ...props, serverGenerating, transcript }));
      return (
        <ConversationPathProvider value={page.path}>
          <AssistantRuntimeProvider runtime={page.runtime}>
            <Inside />
          </AssistantRuntimeProvider>
        </ConversationPathProvider>
      );
    }
    const at = container();
    const root = createRoot(at);
    roots.push(root);
    const settled = (run: () => void, wait = 5) =>
      act(async () => {
        run();
        await Bun.sleep(wait);
      });
    /** The transcript as it now is, another path or a longer one. */
    const show = (next: Entries) => {
      entries = next;
      return settled(() =>
        root.render(
          <QueryClientProvider client={queryClient}>
            <ChatTransportProvider value={transport}>
              <ChatHostProvider value={testHost({ ...host, drafts, uploads })}>
                <ConversationScopeProvider value={conversationScope()}>
                  <Conversation />
                </ConversationScopeProvider>
              </ChatHostProvider>
            </ChatTransportProvider>
          </QueryClientProvider>,
        ),
      );
    };
    await show(entries);
    const messages = () => page.aui.thread().getState().messages;
    return {
      /** What `children` drew. */
      at,
      page,
      drafts,
      /** What its composer holds: the text, then the names of the files. */
      written: () => {
        const { text, files } = drafts.get(page.draftKey);
        return [text, ...files.map(({ source }) => source.name)];
      },
      messages,
      sources: () => messages().map((message) => chatSourceOf(message)!),
      running: () => page.aui.thread().getState().isRunning,
      act: settled,
      show,
      /** Its reader goes to another page. */
      leave: () => settled(() => root.unmount()),
      receive: (...more: PublicTranscriptEntry[]) => show([...entries, ...more]),
    };
  };
}
