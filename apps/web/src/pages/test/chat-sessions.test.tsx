// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { ChatConversationList, ChatTransportProvider } from "@appstrate/module-chat/ui";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import {
  sessionsQueryKey,
  type SessionsCache,
  type SessionSummary,
} from "../../../../../packages/module-chat/src/ui/sessions.ts";
import {
  ChatHostProvider,
  type ChatHost,
  type ChatTransport,
} from "../../../../../packages/module-chat/src/ui/runtime-context.ts";
import { FileAttachment } from "../../../../../packages/module-chat/src/ui/file-attachment.tsx";
import { ChatRunBlock } from "../../../../../packages/module-chat/src/ui/chat-run.tsx";
import { runCallOf } from "@appstrate/ui/transcript/run-call";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { render } from "../../test/render.tsx";
import { ALL_SPACES, parseStudioSpace, runRest, studioPath } from "../../lib/addresses.ts";
import { ConversationUsage } from "../../modules/chat/conversation-info.tsx";
import { conversationStats } from "@appstrate/module-chat/conversation-stats";
import { createChatThread } from "@appstrate/module-chat/chat-thread";
import chatFr from "../../locales/fr/chat.json";
import i18n, { i18nReady } from "../../i18n.ts";

/** A run the conversation launched, as the thread draws it: its call answered with `response`. */
function runBlock(
  response: unknown,
  extra: Record<string, unknown> = {},
  agent: { scope: string; name: string } = { scope: "@acme", name: "bot" },
  aroundRunning = false,
) {
  const item: ToolCallItem = {
    kind: "tool",
    id: "tool:call_1",
    entryId: "e_call",
    responseEntryId: response === undefined ? null : "e_response",
    callId: "call_1",
    name: "start_run",
    arguments: agent,
    lookup: false,
    ...(response === undefined
      ? {}
      : {
          response: {
            type: "tool_call_response" as const,
            id: "call_1",
            response,
            is_error: false,
            ...extra,
          },
        }),
    state: response === undefined ? "running" : "success",
    live: false,
  };
  const call = runCallOf(item)!;
  return (
    <ChatRunBlock
      props={{ item, call, open: false, aroundRunning, onOpenChange: () => {} }}
      waitedOn={false}
    />
  );
}

function conversation(id: string, title: string, unread: boolean): SessionSummary {
  return {
    id,
    title,
    unread,
    generating: false,
    updatedAt: "2026-09-05T10:00:00Z",
    spaceId: "spc_a",
    restricted: false,
    space_ids: ["spc_a"],
  };
}

/** One loaded page, as the session-list infinite query caches it. */
function cache(data: SessionSummary[]): SessionsCache {
  return { pages: [{ data, hasMore: false }], pageParams: [undefined] };
}

/** Filtered to one space; a static render reads the cache and never requests. */
const TRANSPORT: ChatTransport = {
  getHeaders: () => ({ "X-Space-Id": "spc_a" }),
  orgId: "org_1",
  spaceId: "spc_a",
  followRuns: () => () => {},
  request: () => Promise.reject(new Error("no request in a static render")),
};

/**
 * Render the conversation list as the chat shell mounts it. The list is the
 * shell's navigation, not part of `ChatPage`; the transport provider is what
 * scopes the sessions query to one space. Its visibility read needs a document,
 * no DOM or effects.
 */
function renderConversationList(qc: QueryClient, can: (permission: string) => boolean): string {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { visibilityState: "visible" },
  });
  try {
    return render(
      <SidebarProvider>
        <ChatTransportProvider value={TRANSPORT}>
          <ChatConversationList
            activeId="chat_active"
            t={(key) => key}
            can={can}
            renderSpaces={() => null}
          />
        </ChatTransportProvider>
      </SidebarProvider>,
      { queryClient: qc },
    );
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
}

function hostWith(granted: string[]): ChatHost {
  return {
    openFile: () => {},
    openThreadItem: () => {},
    useFileImageSrc: () => "blob:thumbnail",
    useConversationFiles: () => [],
    t: (key) => key,
    can: (permission) => granted.includes(permission),
    canIn: (_spaceId, permission) => granted.includes(permission),
    actingSpaceIds: ["spc_a"],
    attachTarget: { unavailable: "loading" },
    modelConfigs: [],
    modelCredentials: [],
    formatBytes: String,
    lang: "en",
    onPackagesChanged: () => {},
    renderSpaces: () => null,
    // The host owns the address: a run opens in the space its call named.
    runHref: (packageId, runId, spaceId) =>
      studioPath(
        { org: "acme", space: parseStudioSpace(spaceId) ?? ALL_SPACES },
        runRest(packageId, runId),
      ),
    packageHref: () => "/",
    orgHref: (rest) => `/o/acme/${rest}`,
    useSpaceLabelOf: () => () => undefined,
  };
}

describe("chat page session scope", () => {
  it("derives unread markers from the same space cache as its conversation list", () => {
    const qc = new QueryClient();
    qc.setQueryData(
      sessionsQueryKey("org_1", "spc_a"),
      cache([
        conversation("chat_active", "Active conversation", true),
        conversation("chat_unread", "Unread in A", true),
        conversation("chat_read", "Read in A", false),
      ]),
    );
    qc.setQueryData(
      sessionsQueryKey("org_1", "spc_b"),
      cache([conversation("chat_other", "Only in B", true)]),
    );

    const html = renderConversationList(qc, () => true);

    expect(html).toContain("Unread in A");
    expect(html).toContain("Read in A");
    expect(html).not.toContain("Only in B");
    // The unread dot lives in the list itself, and the test injects an identity
    // `t`, so the rendered label is the KEY. Counting it is what proves the
    // marker is derived from the same scoped query as the rows beside it —
    // `chat_active` is excluded because looking at a thread reads it.
    expect(html.match(/aria-label="threads\.unread"/g)).toHaveLength(1);
  });
});

describe("chat surfaces held to the caller's grants", () => {
  it("tells a read-only caller with no conversations nothing about sending one", () => {
    const qc = new QueryClient();
    qc.setQueryData(sessionsQueryKey("org_1", "spc_a"), cache([]));

    const readOnly = renderConversationList(qc, (p) => p === "chat:read");
    expect(readOnly).toContain("threads.emptyReadOnly");
    expect(readOnly).not.toContain("threads.empty<");

    const writer = renderConversationList(qc, (p) => p === "chat:read" || p === "chat:write");
    expect(writer).toContain("threads.empty<");
  });

  it("offers no preview, download or thumbnail of a file without files:read", () => {
    const file = { id: "file_1", name: "report.png", mime: "image/png" };
    const denied = render(
      <ChatHostProvider value={hostWith([])}>
        <FileAttachment file={file} />
      </ChatHostProvider>,
    );
    expect(denied).toContain("report.png");
    expect(denied).toContain('title="file.noAccess"');
    expect(denied).not.toContain("<button");
    expect(denied).not.toContain("blob:thumbnail");

    const granted = render(
      <ChatHostProvider value={hostWith(["files:read"])}>
        <FileAttachment file={file} />
      </ChatHostProvider>,
    );
    expect(granted).toContain("<button");
    expect(granted).toContain("blob:thumbnail");
  });

  it("says a live run is out of reach instead of starting forever", () => {
    const card = (granted: string[]) =>
      render(
        <ChatHostProvider value={hostWith(granted)}>
          {runBlock(
            { id: "run_1", status: "running", packageId: "@acme/bot" },
            { acted_space_ids: ["spc_b"] },
            undefined,
            true,
          )}
        </ChatHostProvider>,
      );

    const denied = card([]);
    expect(denied).toContain("run.noAccess");
    expect(denied).not.toContain("shimmer-text");
    expect(denied).not.toContain('title="run.openPage"');
    // A run out of reach has nothing to unfold either: its name is no button.
    expect(denied).not.toContain("<button");

    const granted = card(["runs:read"]);
    expect(granted).toContain("shimmer-text");
    expect(granted).toContain('title="run.openPage"');
    expect(granted).toContain('href="/o/acme/s/spc_b/agents/@acme/bot/runs/run_1"');
  });
});

describe("chat run line", () => {
  const agent = {
    name: "run-bot",
    title: "Bot",
    description: "",
    packageId: "@acme/bot",
    spaceId: "spc_a",
    icon: "lucide:mail",
    color: "teal",
    integrations: [
      { id: "@acme/gmail", name: "Gmail", icon: null },
      { id: "@acme/slack", name: "Slack", icon: null },
    ],
  };
  /** The line under a commands cache holding `agents`, keyed as `useChatCommands` reads it outside a transport. */
  const card = (packageId: `@${string}/${string}`) => {
    const [scope, name] = packageId.split("/") as [string, string];
    const qc = new QueryClient();
    qc.setQueryData(["packages", "chat-commands", undefined, null], {
      skills: [],
      agents: [agent],
    });
    return render(
      <ChatHostProvider value={hostWith(["runs:read"])}>
        {runBlock(undefined, {}, { scope, name })}
      </ChatHostProvider>,
      { queryClient: qc },
    );
  };

  it("leads with the agent's glyph, its integrations left to the context panel", () => {
    const html = card("@acme/bot");
    expect(html).toContain("bg-identity-");
    expect(html).not.toContain('data-testid="integration-logo-stack"');
  });

  it("leads with the bot icon, and no logos, for an agent the commands do not hold", () => {
    const html = card("@inline/shadow");
    expect(html).toContain("lucide-bot");
    expect(html).not.toContain('data-testid="integration-logo-stack"');
  });
});

describe("conversation sidebar usage", () => {
  const session = { usage: {} } as unknown as Parameters<typeof ConversationUsage>[0]["session"];
  /** One answered turn, measured against a window the model declared or not. */
  const messages = (windowAssumed: boolean) =>
    createChatThread()({
      entries: [
        {
          id: "1",
          turn_id: "trn_1",
          kind: "message",
          role: "user",
          parts: [{ type: "text", content: "salut" }],
        },
        {
          id: "2",
          turn_id: "trn_1",
          kind: "message",
          role: "assistant",
          parts: [{ type: "text", content: "ok" }],
        },
        {
          id: "3",
          turn_id: "trn_1",
          kind: "step",
          type: "turn_end",
          level: "info",
          data: {
            finish_reason: "stop",
            model_id: "mdl_a",
            model_label: "Model A",
            context: {
              tokens: 64_000,
              window: 128_000,
              compact_at: 100_000,
              ...(windowAssumed ? { window_assumed: true } : {}),
            },
          },
        },
      ],
      live: [],
      pending: [],
      running: false,
    });
  const usage = (assumed: boolean) => (
    <ConversationUsage session={session} stats={conversationStats(messages(assumed))} />
  );

  it("marks an assumed window with ≈ and says why", async () => {
    await i18nReady;
    await i18n.changeLanguage("fr");
    await i18n.loadNamespaces("chat");
    const html = render(usage(true));
    expect(html).toContain("≈");
    expect(html).toContain(chatFr["contextUsage.windowAssumed"].split("{{window}}")[0]!.trim());
  });

  it("states nothing about the window when the model declared it", async () => {
    await i18nReady;
    await i18n.changeLanguage("fr");
    await i18n.loadNamespaces("chat");
    const html = render(usage(false));
    expect(html).not.toContain("≈");
    expect(html).not.toContain(chatFr["contextUsage.windowAssumed"].split("{{window}}")[0]!.trim());
  });
});
