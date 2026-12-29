// SPDX-License-Identifier: Apache-2.0

/**
 * The chat in its scope: which conversations the address's space holds, how the conversation
 * panel keeps its lists live across spaces, and the grants the module reads.
 */

import { describe, expect, it, spyOn } from "bun:test";
import type { ReactElement } from "react";
import { Route, Routes } from "react-router";
import type { QueryClient } from "@tanstack/react-query";
import { SidebarProvider } from "@appstrate/ui/components/sidebar";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  // A new conversation's composer reads the pointer.
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
});

const { renderInSpace, memberSpaceClient, testSpace } = await import("../../test/space-context.ts");
const { RUNS_SUMMARY_KEY, makeRun, makeRunsSummary } = await import("../../test/run-fixture.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { inPanel } = await import("../../test/panel-frame.tsx");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { ChatModulePage } = await import("./chat-page.tsx");
const { SpaceTilesOf } = await import("../../components/space-name.tsx");
const { renderSpaces } = await import("./render-spaces.tsx");
const { ChatSidebar } = await import("./chat-sidebar.tsx");
const chatUi = await import("@appstrate/module-chat/ui");
const crumbTitle = await import("./chat-crumb-title.ts");
const { fetchSessionsPage, sessionQueryKey, sessionsQueryKey } =
  await import("../../../../../packages/module-chat/src/ui/sessions.ts");
const { ApiError } = await import("../../api/errors.ts");
const { FilePage } = await import("../../components/side-panel/file-page.tsx");
const { ConversationFiles } = await import("./conversation-files-tab.tsx");
const { ConversationAgentPage } = await import("./conversation-agent-page.tsx");
const { ConversationAgents } = await import("./conversation-agents-tab.tsx");
const { useConversationTabs } = await import("./use-conversation-tabs.ts");
const { useChatCan, useChatTransport } = await import("./use-chat-runtime.ts");
const { usePermissions } = await import("../../hooks/use-permissions.ts");
const { useCanReach } = await import("../../hooks/use-can-reach.ts");
const { useChatPath } = await import("../../hooks/use-scope.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat"]);

const space = (id: string, permissions: string[]) => testSpace(id, permissions, id);

/** The label of a conversation's own skeleton (`conversation.loading`). */
const THREAD_LOADING = "Chargement…";

const noop = () => {};
const NAV = { label: "Fichiers", onClick: noop };

/** `node` with « Tous les espaces » chosen and, when `spaces` is given, the space listing answered. */
function renderOverview(
  node: React.ReactElement,
  spaces?: ReturnType<typeof space>[],
  chosen = true,
): { html: string; queryClient: QueryClient } {
  const queryClient = memberSpaceClient(spaces ?? []);
  // No listing yet: whether it spans spaces is not known.
  if (!spaces) queryClient.removeQueries({ queryKey: ["get", "/api/spaces"] });
  const html = renderInSpace(<SidebarProvider>{node}</SidebarProvider>, {
    queryClient,
    spanning: chosen,
  });
  return { html, queryClient };
}

describe("the chat's list", () => {
  it("leaves the trail to the page: the list publishes none", () => {
    const trail = spyOn(crumbTitle, "chatTrailEntries");
    try {
      renderOverview(<ChatSidebar />);
      expect(trail).not.toHaveBeenCalled();
    } finally {
      trail.mockRestore();
    }
  });
});

/** A conversation row as the list endpoint returns it. */
const row = (id: string, title: string, spaceIds: string[]) => ({
  object: "chat_session",
  id,
  title,
  unread: false,
  generating: false,
  active_runs: 0,
  updatedAt: "",
  spaceId: spaceIds[0] ?? null,
  restricted: false,
  space_ids: spaceIds,
});

/**
 * The chat page at `/o/acme/s/<space>/chat/<id>` (`overview`: `all`, else spc_a), the list of its
 * scope seeded with `listed` and the conversation's own read with `detail`. Returns the page and
 * the trails it published.
 */
function conversationPage(
  id: string | null,
  {
    overview,
    listed = [],
    detail,
    detailError,
    permissions = ["chat:read", "chat:write"],
  }: {
    overview: boolean;
    permissions?: string[];
    listed?: ReturnType<typeof row>[];
    /** `null`: the server holds none of the reader's. */
    detail?: ReturnType<typeof row> | null;
    /** The conversation's own read failed with it. */
    detailError?: Error;
  },
) {
  const trail = spyOn(crumbTitle, "chatTrailEntries");
  // The thread reads the page's visibility: a document, no DOM or effects.
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { visibilityState: "visible" },
  });
  try {
    const queryClient = memberSpaceClient([
      space("spc_a", permissions),
      space("spc_b", permissions),
    ]);
    queryClient.setQueryData(sessionsQueryKey("org_1", overview ? null : "spc_a"), {
      pages: [{ data: listed, hasMore: false }],
      pageParams: [undefined],
    });
    if (detail !== undefined) {
      queryClient.setQueryData(sessionQueryKey("org_1", id), detail);
    }
    if (detailError) {
      // Failed for good: the mount does not read it again.
      queryClient.setQueryDefaults(sessionQueryKey("org_1", id), { retryOnMount: false });
      queryClient
        .getQueryCache()
        .build(queryClient, { queryKey: sessionQueryKey("org_1", id) })
        .setState({ status: "error", error: detailError });
    }
    const html = renderInSpace(
      <SidebarProvider>
        <Routes>
          <Route path="/o/:org/s/:space/chat" element={<ChatModulePage />} />
          <Route path="/o/:org/s/:space/chat/:conversationId" element={<ChatModulePage />} />
        </Routes>
      </SidebarProvider>,
      { queryClient, spanning: overview, rest: id ? `chat/${id}` : "chat", readSpace: false },
    );
    // The thread mounted: it draws its own skeleton while its conversation is read.
    const threadMounted = html.includes(THREAD_LOADING);
    return { html, trails: trail.mock.calls, threadMounted };
  } finally {
    trail.mockRestore();
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  }
}

const NOT_FOUND = "Cette page n'existe pas ici.";

describe("a conversation and the address's scope", () => {
  it("names the open conversation, in its space and under « Tous les espaces »", () => {
    const budget = row("chs_1", "Budget", ["spc_a"]);
    const inSpace = conversationPage("chs_1", { overview: false, listed: [budget] });
    expect(inSpace.trails).toContainEqual(["Chat", "Budget", false]);
    const inAll = conversationPage("chs_1", { overview: true, listed: [budget] });
    expect(inAll.trails).toContainEqual(["Chat", "Budget", false]);
  });

  it("opens a conversation of another space under « Tous les espaces »", () => {
    const other = row("chs_2", "Ailleurs", ["spc_b"]);
    const { html, trails } = conversationPage("chs_2", { overview: true, detail: other });
    expect(html).not.toContain(NOT_FOUND);
    expect(trails).toContainEqual(["Chat", "Ailleurs", false]);
  });

  it("answers not-found for a conversation the space did not touch", () => {
    const other = row("chs_2", "Ailleurs", ["spc_b"]);
    const { html, trails } = conversationPage("chs_2", { overview: false, detail: other });
    expect(html).toContain(NOT_FOUND);
    expect(trails).toEqual([]);
  });

  it("opens one that touched the space, or touched none yet", () => {
    for (const spaceIds of [["spc_b", "spc_a"], []]) {
      const { html, trails } = conversationPage("chs_3", {
        overview: false,
        detail: row("chs_3", "Partagée", spaceIds),
      });
      expect(html).not.toContain(NOT_FOUND);
      expect(trails).toContainEqual(["Chat", "Partagée", false]);
    }
  });

  it("holds a conversation opened cold on its skeleton until it is read, whatever the scope", () => {
    for (const overview of [false, true]) {
      const { html, trails, threadMounted } = conversationPage("chs_4", { overview });
      expect(html).toContain("Chargement...");
      expect(html).not.toContain(NOT_FOUND);
      // The trail stands meanwhile, the conversation not named yet.
      expect(trails[trails.length - 1]?.slice(0, 2)).toEqual(["Chat", null]);
      expect(threadMounted).toBe(false);
    }
  });

  it("answers a failed read of its spaces with the resource error, not the thread", () => {
    const { html, threadMounted } = conversationPage("chs_4", {
      overview: false,
      detailError: new ApiError("forbidden", "Forbidden", 403),
    });
    expect(html).toContain("Élément introuvable ou inaccessible.");
    expect(threadMounted).toBe(false);
  });

  it("says a conversation that is unknown, or a colleague's, is not found, and offers no box", () => {
    for (const overview of [false, true]) {
      const { html } = conversationPage("chs_4", { overview, detail: null });
      expect(html).toContain("Conversation introuvable");
      expect(html).not.toContain("<textarea");
    }
  });

  it("opens a new conversation in a space at once", () => {
    const { html } = conversationPage(null, { overview: false });
    expect(html).not.toContain(NOT_FOUND);
    expect(html).not.toContain("Élément introuvable ou inaccessible.");
  });
});

describe("the link to the assistant's settings", () => {
  const linkFor = (overview: boolean, permissions: string[]) => {
    let given: ReactElement<{ to: string }> | null | undefined;
    const page = spyOn(chatUi, "ChatPage").mockImplementation(((props: {
      assistantSettings: typeof given;
    }) => {
      given = props.assistantSettings;
      return null;
    }) as never);
    const config = window.__APP_CONFIG__;
    window.__APP_CONFIG__ = { ...config, features: { ...config.features, chat: true } };
    try {
      conversationPage(null, { overview, permissions });
      return given && given.props.to;
    } finally {
      window.__APP_CONFIG__ = config;
      page.mockRestore();
    }
  };

  it("leads to My assistant in the page's scope, for who may write in the chat", () => {
    const writer = ["chat:read", "chat:write", "mcp:read"];
    expect(linkFor(false, writer)).toBe("/o/acme/s/spc_a/assistant");
    expect(linkFor(true, writer)).toBe("/o/acme/s/all/assistant");
    expect(linkFor(false, ["chat:read"])).toBeNull();
  });
});

describe("the conversation panel", () => {
  const spaces = [
    space("spc_a", ["chat:read", "chat:write", "mcp:read", "runs:read"]),
    space("spc_b", ["chat:read", "chat:write", "mcp:read", "runs:read"]),
  ];

  it("reads the runs of every space without polling: the organization stream refreshes them", () => {
    const { queryClient } = renderOverview(
      <ConversationAgents conversationId="chs_1" dispatch={noop} />,
      spaces,
    );
    const query = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["get", "/api/orgs/{orgId}/runs"] })[0];
    expect(query).toBeDefined();
    expect((query!.options as { refetchInterval?: unknown }).refetchInterval).toBeUndefined();
  });

  /** What the panel draws once the query of `path` answered with `data`, under `spaces`. */
  function answered(
    node: React.ReactElement,
    spaces: ReturnType<typeof space>[],
    path: string,
    data: unknown,
  ): string {
    const { queryClient } = renderOverview(node, spaces);
    queryClient.setQueryData(RUNS_SUMMARY_KEY, makeRunsSummary({ total: 1 }));
    const query = queryClient
      .getQueryCache()
      .getAll()
      .find((q) => JSON.stringify(q.queryKey).includes(`"${path}"`));
    queryClient.setQueryData(query!.queryKey, data);
    return renderInSpace(<SidebarProvider>{node}</SidebarProvider>, {
      queryClient,
      spanning: true,
    });
  }

  it("names each run's and file's space only when several spaces admit the list", () => {
    const runs = [makeRun({ id: "run_b", spaceId: "spc_b" })];
    const files = [fileFixture({ name: "b.md", spaceId: "spc_b" })];
    const both = (permission: string) => [
      testSpace("spc_a", ["chat:read", permission]),
      testSpace("spc_b", ["chat:read", permission]),
    ];
    const one = (permission: string) => [
      testSpace("spc_a", ["chat:read", permission]),
      testSpace("spc_b", ["chat:read"]),
    ];
    const runList = <ConversationAgents conversationId="chs_1" dispatch={noop} />;
    const fileList = <ConversationFiles conversationId="chs_1" dispatch={noop} />;
    // The row is drawn either way; only its space's name depends on how many spaces admit the list.
    const cases: [React.ReactElement, string, string, unknown[], string][] = [
      [runList, "runs:read", "/api/orgs/{orgId}/runs", runs, "#42"],
      [fileList, "files:read", "/api/orgs/{orgId}/files", files, "b.md"],
    ];
    for (const [list, permission, path, rows, row] of cases) {
      const page = { object: "list", hasMore: false, total: rows.length, data: rows };
      const data = { pages: [page], pageParams: [undefined] };
      const several = answered(list, both(permission), path, data);
      const single = answered(list, one(permission), path, data);
      expect(several).toContain(row);
      expect(single).toContain(row);
      expect(several).toContain("Studio");
      expect(single).not.toContain("Studio");
    }
  });

  function Tabs() {
    return (
      <p>
        {useConversationTabs(null, "chs_1")
          .tabs.map(({ id }) => id)
          .join(",")}
      </p>
    );
  }

  it("lists the agents and files tabs where some space admits them, before Info and Trace", () => {
    expect(renderOverview(<Tabs />, spaces).html).toContain("<p>agents,conversation,trace</p>");
    const files = [space("spc_a", ["chat:read"]), space("spc_b", ["chat:read", "files:read"])];
    expect(renderOverview(<Tabs />, files).html).toContain("<p>files,conversation,trace</p>");
    expect(renderOverview(<Tabs />, [space("spc_a", ["chat:read"])]).html).toContain(
      "<p>conversation,trace</p>",
    );
  });

  it("lists the agents and files tabs for a role without the Studio: the chat keeps its data", () => {
    const chatOnly = [
      testSpace("spc_a", ["chat:read", "runs:read", "files:read"], "spc_a", { studio: false }),
    ];
    expect(renderOverview(<Tabs />, chatOnly).html).toContain(
      "<p>agents,files,conversation,trace</p>",
    );
  });

  it("opens an agent of a space without the Studio with no way to its page: a Studio screen", () => {
    const run = makeRun({ id: "run_a", spaceId: "spc_a", packageId: "@acme/reporter" });
    const html = (studio: boolean) =>
      answered(
        inPanel(
          <ConversationAgentPage
            id="run_a"
            nav={NAV}
            missing={false}
            onShowInThread={noop}
            over={null}
            dispatch={noop}
          />,
        ),
        [testSpace("spc_a", ["chat:read", "runs:read"], "spc_a", { studio })],
        "/api/orgs/{orgId}/runs/{id}",
        run,
      );
    expect(html(false)).toContain("#42");
    expect(html(false)).not.toContain("/runs/run_a");
    expect(html(true)).toContain("/runs/run_a");
  });
});

describe("the grants the chat module reads", () => {
  // The working space (spc_a) reads files but is no place the chat acts; spc_b is, and reads skills.
  const spaces = [
    space("spc_a", ["chat:read", "files:read", "runs:read"]),
    space("spc_b", ["chat:read", "chat:write", "mcp:read", "skills:read", "runs:read"]),
  ];

  function Probe({ permission }: { permission: string }) {
    return <p>{String(useChatCan()(permission))}</p>;
  }
  const can = (permission: string) =>
    renderOverview(<Probe permission={permission} />, spaces).html;

  // The rule itself is `grantedInSomeActingSpace` (`lib/test/space-lists.test.ts`): this pins the wiring.
  it("keeps an administrator grant absent from the previewed space out of both the working gate and the chat", () => {
    const qc = memberSpaceClient([space("spc_a", ["chat:read", "chat:write", "mcp:read"])]);
    qc.setQueryData(
      ["orgs"],
      [{ id: "org_1", name: "Acme", role: "admin", permissions: ["files:read"] }],
    );
    function Gates() {
      return (
        <p>
          {String(usePermissions().can("files:read"))}|{String(useChatCan()("files:read"))}
        </p>
      );
    }
    expect(
      renderInSpace(<Gates />, { queryClient: qc, spanning: false, spaceId: "spc_a" }),
    ).toContain("<p>false|false</p>");
  });

  it("reads each space's effective grants", () => {
    expect(can("skills:read")).toContain("<p>true</p>");
    expect(can("files:read")).toContain("<p>false</p>");
  });
});

describe("the chat's transport", () => {
  const spaces = [
    space("spc_a", ["chat:read", "chat:write", "mcp:read", "runs:read"]),
    space("spc_b", ["chat:read", "chat:write", "mcp:read", "runs:read"]),
  ];

  function Filter() {
    const transport = useChatTransport();
    return <p>{transport ? `${transport.orgId}|${String(transport.spaceId)}` : "none"}</p>;
  }
  const filter = (chosen: boolean, list = spaces) => renderOverview(<Filter />, list, chosen).html;

  it("filters the list to the address's space, and to none in « Tous les espaces »", () => {
    expect(filter(false)).toContain("<p>org_1|spc_a</p>");
    expect(filter(true)).toContain("<p>org_1|null</p>");
  });

  it("names its filter from the address, before the space listing answers", () => {
    expect(renderOverview(<Filter />, undefined, false).html).toContain("<p>org_1|spc_a</p>");
    expect(renderOverview(<Filter />, undefined, true).html).toContain("<p>org_1|null</p>");
  });

  it("asks the list endpoint for the space's conversations, every one under « Tous les espaces »", async () => {
    const asked: string[] = [];
    const transport = (spaceId: string | null) => ({
      orgId: "org_1",
      spaceId,
      getHeaders: () => ({}),
      followRuns: () => () => {},
      request: async (path: string) => {
        asked.push(path);
        return new Response(JSON.stringify({ data: [], hasMore: false }));
      },
    });
    await fetchSessionsPage(transport("spc_a"), undefined);
    await fetchSessionsPage(transport(null), undefined);
    expect(asked).toEqual([
      "/api/orgs/org_1/chat/sessions?spaceId=spc_a",
      "/api/orgs/org_1/chat/sessions",
    ]);
  });
});

describe("a file of another space in the context panel", () => {
  const spaces = [
    space("spc_a", ["chat:read", "files:read", "runs:read"]),
    space("spc_b", ["chat:read", "files:read", "runs:read"]),
  ];

  it("is read in its own space, not the working one", () => {
    const { queryClient } = renderOverview(
      inPanel(<FilePage file={{ id: "file_1", name: "a.md", spaceId: "spc_b" }} nav={NAV} />),
      spaces,
    );
    const [query] = queryClient.getQueryCache().findAll({ queryKey: ["get", "/api/files/{id}"] });
    expect(query).toBeDefined();
    expect(JSON.stringify(query!.queryKey)).toContain('"X-Space-Id":"spc_b"');
  });

  it("is read in the working space when it is that space's", () => {
    const { queryClient } = renderOverview(
      inPanel(<FilePage file={{ id: "file_1", name: "a.md", spaceId: "spc_a" }} nav={NAV} />),
      spaces,
    );
    const [query] = queryClient.getQueryCache().findAll({ queryKey: ["get", "/api/files/{id}"] });
    expect(JSON.stringify(query!.queryKey)).toContain('"X-Space-Id":"spc_a"');
  });

  it("is found by the organization when its space is unknown, and takes its own name once read", () => {
    const queryClient = memberSpaceClient(spaces);
    const key = [
      "get",
      "/api/orgs/{orgId}/files/{id}",
      { params: { path: { orgId: "org_1", id: "file_1" } } },
    ];
    const shown = () =>
      renderInSpace(inPanel(<FilePage file={{ id: "file_1", name: "le rapport" }} nav={NAV} />), {
        queryClient,
        spanning: false,
      });
    expect(shown()).toContain("le rapport");
    expect(queryClient.getQueryState(key)).toBeDefined();
    queryClient.setQueryData(key, {
      ...fileFixture({ name: "report.zip", spaceId: "spc_b" }),
      mime: "application/zip",
    });
    expect(shown()).toContain("report.zip");
    expect(shown()).not.toContain("le rapport");
  });
});

describe("the stream's chat channel", () => {
  // `useGlobalRunSync` asks for it when the chat is reachable in some space, whatever the address.
  function Reach() {
    return <p>{String(useCanReach()(useChatPath()(undefined, "all")))}</p>;
  }
  const withChat = (check: () => void) => {
    const config = window.__APP_CONFIG__;
    window.__APP_CONFIG__ = { ...config, features: { ...config.features, chat: true } };
    try {
      check();
    } finally {
      window.__APP_CONFIG__ = config;
    }
  };

  // The organization stream spans every space: the page's own space does not decide it.
  it("is wanted when another space than the page's reads the chat, in either mode", () => {
    withChat(() => {
      const spaces = [space("spc_a", ["runs:read"]), space("spc_b", ["chat:read", "runs:read"])];
      expect(renderOverview(<Reach />, spaces, true).html).toContain("<p>true</p>");
      expect(renderOverview(<Reach />, spaces, false).html).toContain("<p>true</p>");
    });
  });

  it("is not wanted while the chat is turned off, whatever the spaces grant", () => {
    const spaces = [space("spc_a", ["chat:read"]), space("spc_b", ["chat:read"])];
    expect(renderOverview(<Reach />, spaces, true).html).toContain("<p>false</p>");
    expect(renderOverview(<Reach />, spaces, false).html).toContain("<p>false</p>");
  });

  it("is not wanted, in either mode, when no space reads the chat", () => {
    withChat(() => {
      const spaces = [space("spc_a", ["runs:read"]), space("spc_b", ["files:read"])];
      expect(renderOverview(<Reach />, spaces, true).html).toContain("<p>false</p>");
      expect(renderOverview(<Reach />, spaces, false).html).toContain("<p>false</p>");
    });
  });
});

describe("the spaces a conversation touched", () => {
  const named = (id: string, name: string) => ({
    ...space(id, ["chat:read", "runs:read"]),
    name,
    icon: null,
    color: null,
  });
  const spaces = [named("spc_a", "Studio"), named("spc_b", "Coffre"), named("spc_c", "Atelier")];
  // An identity tile (the « +N » count is not one).
  const tiles = (html: string) => html.match(/overflow-hidden @container/g)?.length ?? 0;

  it("names the first touched space after the tiles and counts the others, their names said", () => {
    const { html } = renderOverview(<>{renderSpaces(["spc_a", "spc_b", "spc_c"])}</>, spaces);
    expect(tiles(html)).toBe(3);
    expect(html).toContain('title="Studio">Studio</span>');
    expect(html).toContain('title="Coffre, Atelier"');
    expect(html).toContain(">+2</span>");
  });

  it("rings the stacked tiles in the container's variable, the page background by default", () => {
    const { html } = renderOverview(<SpaceTilesOf spaceIds={["spc_a", "spc_b"]} />, spaces);
    expect(html.match(/ring-\(--tile-ring,var\(--background\)\)/g)).toHaveLength(2);
  });

  it("reads a single space as the usual tile and name", () => {
    const { html } = renderOverview(<SpaceTilesOf spaceIds={["spc_b"]} />, spaces);
    expect(tiles(html)).toBe(1);
    expect(html).toContain("Coffre");
  });

  it("leaves the spaces the reader does not reach out", () => {
    const { html } = renderOverview(<SpaceTilesOf spaceIds={["spc_a", "spc_gone"]} />, spaces);
    expect(tiles(html)).toBe(1);
  });
});
