// SPDX-License-Identifier: Apache-2.0

/**
 * The context panel. Closed, its reads wait (`active` false), and nothing it draws in the meantime
 * is an error or an empty list made up from a read that never ran. Open, each group of the summary
 * stands on its own read. The Tools tab lists the calls by turn as step lines, lookups behind a
 * switch, a call's detail open on its line. The Info tab shows its sections open.
 */

import { describe, expect, it } from "bun:test";
import { hashKey, QueryClient, type QueryKey } from "@tanstack/react-query";
import type { EnrichedRun, SubRunsSummary } from "@appstrate/shared-types";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { renderInSpace, memberSpaceClient, testSpace } = await import("../../test/space-context.ts");
const { makeRun } = await import("../../test/run-fixture.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { formatDuration } = await import("../../lib/format-duration.ts");
const { ConversationSummary } = await import("./conversation-summary.tsx");
const { ConversationInfo } = await import("./conversation-info.tsx");
const { ConversationFiles } = await import("./conversation-sidebar.tsx");
const { ConversationAgents } = await import("./conversation-agents-tab.tsx");
const { runTreeQuery } = await import("../../hooks/use-run-tree.ts");
const { runKeys } = await import("../../lib/query-keys.ts");
const { createBroadInvalidator, handleSSEMessage } =
  await import("../../hooks/use-global-run-sync.ts");
const { ConversationToolsList } = await import("./conversation-tools-tab.tsx");
const { INITIAL_CONVERSATION_SIDEBAR_STATE, conversationSidebarReducer, openToolCallId } =
  await import("./conversation-sidebar-state.ts");
const { publishLiveConversation, withdrawLiveConversation } =
  await import("@appstrate/module-chat/live-conversation");
const { ChatTransportProvider } = await import("@appstrate/module-chat/ui");
const { createChatThread } = await import("@appstrate/module-chat/chat-thread");

/** The chat's transport, so the conversation's own read is built as the page builds it. */
const TRANSPORT = {
  getHeaders: () => ({ "X-Space-Id": "spc_a" }),
  orgId: "org_1",
  spaceId: "spc_a",
  followRuns: () => () => {},
  request: () => Promise.reject(new Error("no request in a static render")),
};

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common"]);

const spaces = [testSpace("spc_a", ["chat:read", "runs:read", "files:read"])];
const noop = () => {};

/** The Tools list's props past its conversation: switch off, every line folded. */
const TOOLS_PROPS = {
  showLookups: false,
  onShowLookupsChange: noop,
  openToolCallId: null,
  missing: false,
  onOpenChange: noop,
  onShowInThread: noop,
  onShowAgents: noop,
};

/** The Agents list's props past its conversation: every line folded. */
const AGENTS_PROPS = {
  open: null,
  origin: null,
  missing: false,
  onOpen: noop,
  onClose: noop,
  onBack: noop,
  onShowInThread: noop,
  onSelectFile: noop,
};

/** A call of the conversation: its `tool_call` part and, once it answered, its response. */
interface StoredCall {
  call: Record<string, unknown>;
  response?: Record<string, unknown>;
}

/** The transcript of `turns`, each a user message and a reply making its calls; `open`: the last runs. */
function entriesOf(turns: StoredCall[][], { open = false }: { open?: boolean } = {}) {
  let id = 0;
  const next = () => String(++id);
  return turns.flatMap((calls, i) => {
    const responses = calls.flatMap(({ response }) => (response ? [response] : []));
    return [
      {
        id: next(),
        turn_id: "trn_1",
        kind: "message",
        role: "user",
        parts: [{ type: "text", content: `tour ${i}` }],
      },
      {
        id: next(),
        turn_id: "trn_1",
        kind: "message",
        role: "assistant",
        parts: calls.map(({ call }) => call),
      },
      ...(responses.length > 0
        ? [{ id: next(), turn_id: "trn_1", kind: "message", role: "tool", parts: responses }]
        : []),
      ...(open && i === turns.length - 1
        ? []
        : [
            {
              id: next(),
              turn_id: "trn_1",
              kind: "step",
              type: "turn_end",
              level: "info",
              data: { finish_reason: "stop" },
            },
          ]),
    ];
  }) as PublicTranscriptEntry[];
}

/** The conversation as the server stores it: its row, and a transcript of `turns`. */
function seedConversation(queryClient: QueryClient, turns: StoredCall[][]) {
  const path = { params: { path: { id: "chs_1" } } };
  queryClient.setQueryData(["get", "/api/orgs/{orgId}/chat/sessions/{id}", path], {
    id: "chs_1",
    title: "Rapport",
    generating: false,
    unread: false,
    updatedAt: "2026-11-26T10:00:00.000Z",
    createdAt: "2026-11-26T09:00:00.000Z",
    spaceId: "spc_a",
    restricted: false,
    space_ids: ["spc_a"],
    usage: {},
    skills: { discovery: true, pins: [] },
  });
  queryClient.setQueryData(
    ["get", "/api/orgs/{orgId}/chat/sessions/{id}/transcript", path],
    entriesOf(turns),
  );
}

const runsKey: QueryKey = [
  "get",
  "/api/orgs/{orgId}/runs",
  { params: { path: { orgId: "org_1" }, query: { chat_session_id: "chs_1", limit: 100 } } },
];
const filesKey: QueryKey = [
  "get",
  "/api/orgs/{orgId}/files",
  {
    params: { path: { orgId: "org_1" }, query: { context_chat_session_id: "chs_1", limit: 100 } },
  },
];
const integrationsKey: QueryKey = [
  "get",
  "/api/orgs/{orgId}/chat/sessions/{id}/integrations",
  { params: { path: { orgId: "org_1", id: "chs_1" } } },
];

const list = (data: unknown[], total = data.length) => ({
  object: "list",
  data,
  total,
  hasMore: total > data.length,
});

/** An agent's run as the list carries it, alone and priced unless told. */
const agentRun = (over: Partial<EnrichedRun> = {}) =>
  makeRun({
    spaceId: "spc_a",
    tool_call_count: 2,
    cost: 0.1,
    cost_pricing_status: "priced",
    root_run_id: null,
    origin_run_id: null,
    sub_runs: null,
    ...over,
  });

/** The figures of the runs below one, none failed, none going, unless told. */
const below = (over: Partial<SubRunsSummary> = {}): SubRunsSummary => ({
  total: 1,
  active: 0,
  failed: 0,
  cost: 0.1,
  cost_pricing_status: "priced",
  tool_call_count: 2,
  ...over,
});

/** What the html says, its markup left out. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, "\n")
    .replace(/\n+/g, "\n")
    .replace(/\u00a0|\u202f/g, " ");

/** A read that failed: `data` kept when the cache held some (a refetch that failed). */
function failRead(queryClient: QueryClient, key: QueryKey, data?: unknown) {
  if (data !== undefined) queryClient.setQueryData(key, data);
  const query = queryClient.getQueryCache().build(queryClient, { queryKey: key });
  query.setState({
    ...query.state,
    status: "error",
    error: new Error("boom"),
    fetchStatus: "idle",
  });
}

/** The member's query client, recording the options every read of the tree is built with. */
function recordingClient() {
  const client = memberSpaceClient(spaces);
  const built: { key: string; enabled: unknown }[] = [];
  const defaults = client.defaultQueryOptions.bind(client);
  client.defaultQueryOptions = ((options: Parameters<typeof defaults>[0]) => {
    const defaulted = defaults(options);
    built.push({ key: JSON.stringify(defaulted.queryKey), enabled: defaulted.enabled });
    return defaulted;
  }) as typeof client.defaultQueryOptions;
  // The conversation's reads: their keys carry its id.
  const conversationReads = () => built.filter(({ key }) => key.includes("chs_1"));
  return { client, built, conversationReads };
}

function render(node: React.ReactElement, queryClient: QueryClient = memberSpaceClient(spaces)) {
  return renderInSpace(node, { queryClient, spanning: false });
}

/** The Tools tab's step lines: one disclosure trigger each. */
const rowsOf = (html: string) => html.split("aria-expanded=").length - 1;

const GMAIL = { kind: "integration", id: "@acme/gmail", display_name: "Gmail" };

/**
 * A stored call: an action unless `lookup`, ran for `durationMs` when given, presented as the
 * platform stamps it (`integration`: a call that reached Gmail). `state` is its outcome:
 * answered, failed, or none yet.
 */
function toolPart(
  toolCallId: string,
  {
    lookup = false,
    state = "output-available",
    durationMs,
    integration = false,
    presentation = integration ? { call: "proxied_request", subject: GMAIL } : undefined,
  }: {
    lookup?: boolean;
    state?: "output-available" | "output-error" | "input-available";
    durationMs?: number;
    integration?: boolean;
    presentation?: Record<string, unknown>;
  } = {},
): StoredCall {
  const call = {
    type: "tool_call",
    id: toolCallId,
    name: integration ? "call_integration_tool" : "invoke_operation",
    arguments: { operation_id: toolCallId },
    ...(lookup ? { lookup: true } : {}),
  };
  if (state === "input-available") return { call };
  return {
    call,
    response: {
      type: "tool_call_response",
      id: toolCallId,
      response: state === "output-error" ? "boom" : { ok: true },
      is_error: state === "output-error",
      ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
      ...(presentation ? { presentation } : {}),
    },
  };
}

/** A stored call without outcome stamp: still running, or cut before it resolved. */
function unstamped({ call, response }: StoredCall): StoredCall {
  if (!response) return { call };
  const { presentation: _presentation, duration_ms: _duration, ...rest } = response;
  return { call, response: rest };
}

describe("the context panel, closed", () => {
  const panes: [string, React.ReactElement<{ active: boolean }>][] = [
    ["Résumé", <ConversationSummary conversationId="chs_1" active={false} dispatch={noop} />],
    ["Infos", <ConversationInfo conversationId="chs_1" active={false} />],
    ["Agents", <ConversationAgents conversationId="chs_1" active={false} {...AGENTS_PROPS} />],
    [
      "Agents, un agent ouvert",
      <ConversationAgents
        conversationId="chs_1"
        active={false}
        {...AGENTS_PROPS}
        open={{ id: "run_1", above: [] }}
      />,
    ],
    ["Fichiers", <ConversationFiles conversationId="chs_1" active={false} onSelect={noop} />],
    ["Outils", <ConversationToolsList conversationId="chs_1" active={false} {...TOOLS_PROPS} />],
    [
      "Outils, un appel ouvert",
      <ConversationToolsList
        conversationId="chs_1"
        active={false}
        {...TOOLS_PROPS}
        openToolCallId="call_1"
      />,
    ],
  ];

  for (const [name, pane] of panes) {
    it(`holds ${name} in its loading shape, never an error or an empty list`, () => {
      const html = render(pane);
      expect(html).not.toContain(i18n.t("common:error.generic"));
      expect(html).not.toContain(i18n.t("chat:context.agents.empty"));
      expect(html).not.toContain(i18n.t("chat:context.files.empty"));
      expect(html).not.toContain(i18n.t("chat:context.tools.empty"));
      // One `status` for the pane that waits.
      expect(html.split('role="status"').length - 1).toBe(1);
    });
  }

  it("builds every read of its views disabled while closed, and enables them once open", () => {
    const views = (active: boolean) => (
      <ChatTransportProvider value={TRANSPORT}>
        <ConversationSummary conversationId="chs_1" active={active} dispatch={noop} />
        <ConversationInfo conversationId="chs_1" active={active} />
        <ConversationAgents
          conversationId="chs_1"
          active={active}
          {...AGENTS_PROPS}
          open={{ id: "run_1", above: [] }}
        />
        <ConversationFiles conversationId="chs_1" active={active} onSelect={noop} />
        <ConversationToolsList
          conversationId="chs_1"
          active={active}
          {...TOOLS_PROPS}
          openToolCallId="call_1"
        />
      </ChatTransportProvider>
    );
    const closed = recordingClient();
    render(views(false), closed.client);
    expect(closed.conversationReads().length).toBeGreaterThan(0);
    expect(closed.conversationReads().filter(({ enabled }) => enabled !== false)).toEqual([]);

    const open = recordingClient();
    render(views(true), open.client);
    expect(open.conversationReads().some(({ enabled }) => enabled === true)).toBe(true);
  });
});

describe("the summary, open", () => {
  /** The summary once its conversation holds `parts` and its runs reads answered. */
  function summary(
    parts: StoredCall[],
    runs: unknown[] | ReturnType<typeof list>,
    { active = true, prepare }: { active?: boolean; prepare?: (qc: QueryClient) => void } = {},
  ): string {
    const queryClient = memberSpaceClient(spaces);
    seedConversation(queryClient, [parts]);
    queryClient.setQueryData(runsKey, Array.isArray(runs) ? list(runs) : runs);
    queryClient.setQueryData(filesKey, { object: "list", data: [], hasMore: false });
    queryClient.setQueryData(integrationsKey, { object: "list", data: [], hasMore: false });
    prepare?.(queryClient);
    return render(
      <ConversationSummary conversationId="chs_1" active={active} dispatch={noop} />,
      queryClient,
    );
  }

  it("draws « Intégrations » with the integration calls, lookups included, and never a platform call", () => {
    const html = summary(
      [
        toolPart("call_i", { integration: true }),
        toolPart("call_l", { integration: true, lookup: true }),
        toolPart("call_p"),
        toolPart("call_s", { lookup: true }),
        // An operation on an integration package is the platform's, its subject notwithstanding.
        toolPart("call_o", {
          presentation: { call: "operation", tag: "Integrations", method: "GET", subject: GMAIL },
        }),
      ],
      [],
    );
    expect(html).toContain(i18n.t("chat:context.summary.integrations"));
    // One line per integration call (Gmail's glyph, no icon: the puzzle), none for the platform's own.
    expect(html.split("lucide-puzzle").length - 1).toBe(2);
  });

  it("draws an integration call with no stamp yet: in flight, or cut before it resolved", () => {
    const html = summary(
      [
        unstamped(toolPart("call_r", { integration: true, state: "input-available" })),
        unstamped(toolPart("call_x", { integration: true, state: "output-error" })),
      ],
      [],
    );
    expect(html).toContain(i18n.t("chat:context.summary.integrations"));
    // Its own icon, the plug, with no subject to draw.
    expect(html.split("lucide-plug").length - 1).toBe(2);
  });

  it("leads each group holding more to its tab, counted where the server counts", () => {
    const runs = [1, 2, 3].map((n) => agentRun({ id: `run_${n}`, runNumber: n }));
    const lead = agentRun({ id: "run_4", sub_runs: below({ total: 7 }) });
    // Four launched, seven below one of them: the figure the Agents tab says.
    expect(summary([], [lead, ...runs])).toContain(
      i18n.t("chat:context.summary.seeAllCount", { count: 11 }),
    );
    // A single agent on its line has more under it.
    expect(summary([], [lead])).toContain(i18n.t("chat:context.summary.seeAllCount", { count: 8 }));
    expect(summary([], runs)).not.toContain(i18n.t("chat:context.summary.seeAll"));
    // The list goes on: no total is claimed.
    const paged = summary([], list(runs.slice(0, 2), 240));
    expect(paged).not.toContain("(2)");
    expect(paged).not.toContain("240");

    const calls = [1, 2, 3, 4].map((n) => toolPart(`call_${n}`, { integration: true }));
    const uncounted = summary(calls, []);
    expect(uncounted).toContain(i18n.t("chat:context.summary.seeAll"));
    expect(uncounted).not.toContain(`${i18n.t("chat:context.summary.seeAll")} (`);
  });

  it("leaves « Intégrations » out when only platform tools were called", () => {
    const html = summary([toolPart("call_p")], []);
    expect(html).not.toContain(i18n.t("chat:context.summary.integrations"));
    expect(html).toContain(i18n.t("chat:context.summary.noActivity"));
    expect(html).toContain(i18n.t("chat:context.summary.noActivityHint"));
  });

  it("says an unsaved conversation has no summary yet, as the other tabs do", () => {
    const html = render(<ConversationSummary conversationId={null} active dispatch={noop} />);
    expect(html).toContain(i18n.t("chat:context.unsaved"));
  });

  it("shows a failure on its own agent and call line", () => {
    const failed = makeRun({ id: "run_7", runNumber: 7, status: "failed" });
    const failedCall = toolPart("call_f", { integration: true, state: "output-error" });
    const html = summary([failedCall], [failed]);
    expect(html).toContain("#7");
    expect(html).toContain(i18n.t("common:status.failed"));
  });

  it("draws an agent as a button opening it in the panel, led by its tile", () => {
    const html = summary([], [makeRun({ id: "run_4", runNumber: 4, package_ephemeral: false })]);
    const line = html.slice(html.indexOf("<button"), html.indexOf("</button>"));
    expect(line).toContain("#4");
    expect(line).toContain('type="button"');
    // Its outcome in the thread's word.
    expect(line).toContain(">terminé<");
    // The run's page is one click away in the open run, not from the line.
    expect(html).not.toContain("<a ");
  });

  it("draws no number for an agent the platform has not numbered", () => {
    const html = summary([], [makeRun({ id: "run_n", runNumber: null })]);
    expect(html).not.toContain("#null");
    expect(html).not.toContain(">#<");
  });

  it("keeps what the cache holds while the panel closes: no skeleton, no read lost", () => {
    const html = summary([], [makeRun({ id: "run_9", runNumber: 9 })], { active: false });
    expect(html).toContain("Rapport");
    expect(html).toContain("#9");
    expect(html).not.toContain('role="status"');
  });

  it("shows its calls at once while the runs are read, the runs waiting in their place", () => {
    const html = summary([toolPart("call_a", { integration: true })], [], {
      prepare: (qc) => qc.removeQueries({ queryKey: runsKey, exact: true }),
    });
    expect(html).toContain(i18n.t("chat:context.summary.integrations"));
    expect(html.split('role="status"').length - 1).toBe(1);
  });

  it("says a failed read in its group alone, the other groups shown", () => {
    // Held closed: open, the read would be tried again on mount.
    const html = summary([toolPart("call_a", { integration: true })], [], {
      active: false,
      prepare: (qc) => {
        qc.removeQueries({ queryKey: runsKey, exact: true });
        failRead(qc, runsKey);
      },
    });
    expect(html).toContain(i18n.t("common:error.generic"));
    expect(html).toContain(i18n.t("chat:context.summary.integrations"));
    expect(html).toContain("Rapport");
  });

  it("stacks the integrations it reached beside « Intégrations », named for assistive tech", () => {
    const html = summary([], [], {
      prepare: (qc) =>
        qc.setQueryData(integrationsKey, {
          object: "list",
          data: [
            { id: "@acme/gmail", display_name: "Gmail", icon: null },
            { id: "@acme/clickup", display_name: "ClickUp", icon: null },
          ],
          hasMore: false,
        }),
    });
    expect(html).toContain(i18n.t("chat:context.summary.integrations"));
    expect(html).toContain('data-testid="integration-logo-stack"');
    expect(html).toContain(
      `aria-label="${i18n.t("common:integrationStack.label", { names: "Gmail, ClickUp" })}"`,
    );
    // Reached by its runs alone, an integration is still activity.
    expect(html).not.toContain(i18n.t("chat:context.summary.noActivity"));
  });

  it("waits for the integrations reached in their place, the calls shown meanwhile", () => {
    const pending = (parts: StoredCall[]) =>
      summary(parts, [], {
        prepare: (qc) => qc.removeQueries({ queryKey: integrationsKey, exact: true }),
      });

    const alone = pending([]);
    expect(alone).not.toContain(i18n.t("chat:context.summary.integrations"));
    expect(alone).not.toContain(i18n.t("chat:context.summary.noActivity"));
    expect(alone.split('role="status"').length - 1).toBe(1);

    const withCalls = pending([toolPart("call_a", { integration: true })]);
    expect(withCalls).toContain(i18n.t("chat:context.summary.integrations"));
    expect(withCalls.split("lucide-puzzle").length - 1).toBe(1);
    expect(withCalls).not.toContain('data-testid="integration-logo-stack"');
    expect(withCalls.split('role="status"').length - 1).toBe(1);
  });

  it("says a failed read of the integrations reached in « Intégrations »", () => {
    // Held closed: open, the read would be tried again on mount.
    const html = summary([], [], {
      active: false,
      prepare: (qc) => {
        qc.removeQueries({ queryKey: integrationsKey, exact: true });
        failRead(qc, integrationsKey);
      },
    });
    expect(html).toContain(i18n.t("chat:context.summary.integrations"));
    expect(html).toContain(i18n.t("common:error.generic"));
    expect(html).not.toContain(i18n.t("chat:context.summary.noActivity"));
  });

  it("keeps the runs it holds when their refetch fails", () => {
    const html = summary([], [], {
      prepare: (qc) => failRead(qc, runsKey, list([makeRun({ runNumber: 11 })])),
    });
    expect(html).toContain("#11");
    expect(html).not.toContain(i18n.t("common:error.generic"));
  });
});

describe("the Info tab, open", () => {
  const usage = i18n.t("chat:context.summary.usageTitle");
  const access = i18n.t("chat:context.summary.access");
  const details = i18n.t("chat:context.summary.details");

  it("shows models and tokens, access and details as open sections", () => {
    const queryClient = memberSpaceClient(spaces);
    seedConversation(queryClient, [[]]);
    const html = render(<ConversationInfo conversationId="chs_1" active />, queryClient);
    for (const title of [usage, access, details]) expect(html).toContain(title);
    expect(html).toContain("chs_1");
    expect(html).not.toContain("aria-expanded");
  });

  it("shows the access alone for a conversation not stored yet", () => {
    const html = render(<ConversationInfo conversationId={null} active />);
    expect(html).toContain(access);
    expect(html).not.toContain(usage);
    expect(html).not.toContain(details);
  });
});

describe("the Tools tab, open", () => {
  function tools(
    turns: StoredCall[][],
    {
      showLookups = false,
      openToolCallId = null,
      missing = false,
    }: { showLookups?: boolean; openToolCallId?: string | null; missing?: boolean } = {},
  ): string {
    const queryClient = memberSpaceClient(spaces);
    seedConversation(queryClient, turns);
    return render(
      <ConversationToolsList
        conversationId="chs_1"
        active
        {...TOOLS_PROPS}
        showLookups={showLookups}
        openToolCallId={openToolCallId}
        missing={missing}
      />,
      queryClient,
    );
  }

  it("keeps the lookups behind its switch, which counts them", () => {
    const turns = [[toolPart("call_a"), toolPart("call_l1", { lookup: true })]];
    const hidden = tools([[...turns[0]!, toolPart("call_l2", { lookup: true })]]);
    expect(hidden).toContain(i18n.t("chat:context.tools.showLookups", { count: 2 }));
    expect(rowsOf(hidden)).toBe(1);
    const shown = tools([[...turns[0]!, toolPart("call_l2", { lookup: true })]], {
      showLookups: true,
    });
    expect(rowsOf(shown)).toBe(3);
  });

  it("lists the lookup it holds open with the switch off", () => {
    const html = tools([[toolPart("call_a"), toolPart("call_l1", { lookup: true })]], {
      openToolCallId: "call_l1",
    });
    expect(rowsOf(html)).toBe(2);
    expect(html).toContain('aria-expanded="true"');
  });

  it("lists and opens a hidden lookup the thread opened, as one opened from the summary", () => {
    // The thread's line opens its call through the host, mapped to the reducer's one action.
    const state = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
      type: "show-item",
      item: { kind: "call", id: "call_l1" },
    });
    expect(state).toMatchObject({ expanded: true, activeTab: "tools", showLookups: false });
    const html = tools([[toolPart("call_a"), toolPart("call_l1", { lookup: true })]], {
      openToolCallId: openToolCallId(state),
    });
    expect(rowsOf(html)).toBe(2);
    expect(html.split('aria-expanded="true"').length - 1).toBe(1);
  });

  it("lists the calls under their turn", () => {
    const html = tools([[toolPart("call_a")], [toolPart("call_b"), toolPart("call_c")]]);
    const first = html.indexOf(i18n.t("chat:context.tools.turn", { turn: 1 }));
    const second = html.indexOf(i18n.t("chat:context.tools.turn", { turn: 2 }));
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    expect(rowsOf(html.slice(first, second))).toBe(1);
    expect(rowsOf(html.slice(second))).toBe(2);
  });

  it("counts each turn's calls beside its heading as the thread's group does", () => {
    const html = tools([
      [
        toolPart("call_a"),
        toolPart("call_l1", { lookup: true }),
        toolPart("call_l2", { lookup: true }),
      ],
      [toolPart("call_b")],
    ]);
    const second = html.indexOf(i18n.t("chat:context.tools.turn", { turn: 2 }));
    const reads = i18n.t("chat:tool.reads.done", { count: 2 });
    const actions = i18n.t("chat:tool.actions.done", { count: 1 });
    // The hidden lookups count all the same: the heading says the whole turn.
    expect(html.slice(0, second)).toContain(`${reads} · ${actions}`);
    expect(html.slice(second)).toContain(actions);
    expect(html.slice(second)).not.toContain(i18n.t("chat:tool.reads.done", { count: 1 }));
  });

  it("draws a call on an agent outside the chat host", () => {
    const agent = { kind: "agent", id: "@acme/bot", display_name: "Bot" };
    const html = tools([
      [
        toolPart("call_a", {
          presentation: { call: "operation", tag: "Agents", method: "POST", subject: agent },
        }),
      ],
    ]);
    expect(rowsOf(html)).toBe(1);
    expect(html).toContain("Bot");
  });

  it("says how long a call ran on its line", () => {
    const html = tools([[toolPart("call_a", { durationMs: 1200 })]]);
    expect(html).toContain(formatDuration(1200));
  });

  it("folds every call's detail until one is open", () => {
    const html = tools([[toolPart("call_a")]]);
    expect(html).not.toContain('aria-expanded="true"');
    expect(html).not.toContain(i18n.t("chat:tool.detail.input"));
  });

  it("holds a call opened from the summary open on its line: its detail, its way to the thread", () => {
    const html = tools([[toolPart("call_a", { durationMs: 2500 }), toolPart("call_b")]], {
      openToolCallId: "call_a",
    });
    expect(html.split('aria-expanded="true"').length - 1).toBe(1);
    expect(html.split('aria-expanded="false"').length - 1).toBe(1);
    expect(html).toContain(formatDuration(2500));
    expect(html).toContain(i18n.t("chat:tool.detail.input"));
    expect(html).toContain(i18n.t("chat:context.showInThread"));
    expect(html).not.toContain(i18n.t("chat:context.tools.notInThread"));
  });

  it("says under the open call that the last reveal found no line", () => {
    const html = tools([[toolPart("call_a"), toolPart("call_b")]], {
      openToolCallId: "call_a",
      missing: true,
    });
    expect(html.split(i18n.t("chat:context.tools.notInThread")).length - 1).toBe(1);
  });

  it("says a failed call the thread's way: a cross named by its outcome, no message under the line, the error in the detail card", () => {
    const turns = [[toolPart("call_x", { state: "output-error" })]];
    const folded = tools(turns);
    expect(folded).toContain("lucide-x");
    // No word beside the cross: it is named for assistive tech.
    expect(folded).toContain(`role="img" aria-label="${i18n.t("common:status.failed")}"`);
    expect(folded).not.toContain(`>${i18n.t("common:status.failed")}<`);
    expect(folded).not.toContain("boom");
    // The cross alone is red: the call's own icon keeps the line's muted tone.
    expect(folded.split("text-destructive").length - 1).toBe(1);
    const open = tools(turns, { openToolCallId: "call_x" });
    expect(open).toContain(i18n.t("chat:tool.detail.error"));
    expect(open).toContain("boom");
  });

  it("says why a call left without an answer failed: it was interrupted", () => {
    const html = tools([[toolPart("call_cut", { state: "input-available" })]], {
      openToolCallId: "call_cut",
    });
    expect(html).toContain(i18n.t("chat:tool.detail.error"));
    expect(html).toContain(i18n.t("chat:transcript.tool.interrupted"));
  });

  it("reads the open chat's turn in flight: its call without outcome is running", () => {
    publishLiveConversation("chs_1", {
      messages: createChatThread()({
        entries: entriesOf([[toolPart("call_live", { state: "input-available" })]], {
          open: true,
        }),
        live: [],
        pending: [],
        running: true,
      }),
      running: true,
    });
    try {
      // Nothing stored: the live conversation alone answers.
      const html = render(<ConversationToolsList conversationId="chs_1" active {...TOOLS_PROPS} />);
      // Its label shimmers, as the thread's running step does.
      expect(html).toContain("shimmer-text");
      expect(html).not.toContain('role="status"');
    } finally {
      withdrawLiveConversation("chs_1");
    }
  });
});

describe("the Agents and Files tabs, open", () => {
  it("keep the rows they hold when a refetch fails", () => {
    const queryClient = memberSpaceClient(spaces);
    failRead(queryClient, runsKey, list([makeRun({ runNumber: 12 })]));
    failRead(
      queryClient,
      filesKey,
      list([
        {
          id: "fil_1",
          name: "rapport.pdf",
          mime: "application/pdf",
          size: 10,
          purpose: "user_upload",
          createdAt: "2026-11-26T10:00:00.000Z",
          spaceId: "spc_a",
        },
      ]),
    );
    const html = render(
      <>
        <ConversationAgents conversationId="chs_1" active {...AGENTS_PROPS} />
        <ConversationFiles conversationId="chs_1" active onSelect={noop} />
      </>,
      queryClient,
    );
    expect(html).toContain("#12");
    expect(html).toContain("rapport.pdf");
    expect(html).not.toContain(i18n.t("common:error.generic"));
  });
});

describe("the agents' line of the Tools tab", () => {
  /** The Tools tab's text once the conversation launched `runs`. */
  function toolsWith(runs: unknown[] | ReturnType<typeof list> | null): string {
    const queryClient = memberSpaceClient(spaces);
    seedConversation(queryClient, [[toolPart("call_a")]]);
    if (runs) queryClient.setQueryData(runsKey, Array.isArray(runs) ? list(runs) : runs);
    return textOf(
      render(<ConversationToolsList conversationId="chs_1" active {...TOOLS_PROPS} />, queryClient),
    );
  }

  it("titles the list as the assistant's own", () => {
    expect(toolsWith([])).toContain("Appels de l’assistant");
  });

  it("says how many calls how many agents made, sub-agents included, and leads to them", () => {
    const text = toolsWith([
      agentRun({ tool_call_count: 4, sub_runs: below({ total: 9, tool_call_count: 57 }) }),
      agentRun({ id: "run_2", tool_call_count: 3 }),
    ]);
    expect(text).toContain("64 appels faits par 11 agents");
    expect(text).toContain("Voir dans Agents");
  });

  it("leaves the number of calls out when an agent has none recorded, or the list goes on", () => {
    const unrecorded = [agentRun(), agentRun({ id: "run_2", tool_call_count: null })];
    expect(toolsWith(unrecorded)).toContain("\nAppels faits par 2 agents\n");
    expect(toolsWith(list([agentRun(), agentRun({ id: "run_2" })], 240))).toContain(
      "\nAppels faits par plus de 2 agents\n",
    );
  });

  it("leaves the number of calls out while an agent goes: nothing reads its row again at a call", () => {
    const active = "\nAppels faits par 2 agents\n";
    const over = agentRun({ id: "run_2" });
    expect(toolsWith([agentRun({ status: "running" }), over])).toContain(active);
    expect(toolsWith([agentRun({ sub_runs: below({ active: 1 }) })])).toContain(active);
  });

  it("says nothing of agents when none was launched, or they are not known yet", () => {
    expect(toolsWith([])).not.toContain("Voir dans Agents");
    expect(toolsWith(null)).not.toContain("Voir dans Agents");
  });
});

describe("the Agents tab, open", () => {
  const sub = (id: string, origin: string, over: Partial<EnrichedRun> = {}) =>
    agentRun({
      id,
      agent_name: id,
      packageId: `@acme/${id}`,
      origin_run_id: origin,
      root_run_id: "lead",
      ...over,
    });
  /** « lead » over « redaction », itself over « relecture », and over « recherche », which failed. */
  const LEAD = agentRun({
    id: "lead",
    agent_name: "lead",
    packageId: "@acme/lead",
    sub_runs: below({ total: 3, failed: 1, cost: 0.3, tool_call_count: 6 }),
  });
  const TREE = [
    sub("redaction", "lead", { sub_runs: below() }),
    sub("relecture", "redaction", { package_ephemeral: true }),
    sub("recherche", "lead", { status: "failed", started_at: "2026-07-01T10:05:00.000Z" }),
  ];

  type Props = Partial<React.ComponentProps<typeof ConversationAgents>>;

  function agentsTab(
    runs: unknown[] | ReturnType<typeof list>,
    { tree, ...props }: Props & { tree?: unknown[] } = {},
    queryClient: QueryClient = memberSpaceClient(spaces),
  ): string {
    queryClient.setQueryData(runsKey, Array.isArray(runs) ? list(runs) : runs);
    if (tree) queryClient.setQueryData(runTreeQuery("org_1", "lead").queryKey, tree as never);
    return render(
      <ConversationAgents conversationId="chs_1" active {...AGENTS_PROPS} {...props} />,
      queryClient,
    );
  }

  /** The lines, by the name of the control opening each. */
  const lines = (html: string) =>
    [...html.matchAll(/<button[^>]*aria-describedby=[^>]*>/g)].map(
      ([tag]) => tag.match(/aria-label="([^"]*)"/)?.[1] ?? "",
    );

  it("says on a line how the agent ended, its duration, its tools and its tree's cost", () => {
    const html = agentsTab([LEAD]);
    expect(lines(html)).toEqual(["lead #42, 3 sous-agents, 1 échec"]);
    const facts = html.match(/aria-describedby="([^"]+)"/)?.[1];
    const sub = html.slice(html.indexOf(`<span id="${facts}"`));
    expect(textOf(sub).replace(/\n/g, "")).toStartWith("terminé · 4,2 s · 2 outils · 0,4000 $");
  });

  it("says no tools of an agent in flight, whose detail would list more", () => {
    const line = (status: EnrichedRun["status"]) =>
      textOf(agentsTab([agentRun({ status, tool_call_count: 1 })]));
    expect(line("running")).not.toContain("1 outil");
    expect(line("pending")).not.toContain("1 outil");
    expect(line("failed")).toContain("1 outil");
  });

  it("heads the list with every agent, the ones still going and what they cost so far", () => {
    const over = textOf(agentsTab([LEAD, agentRun({ id: "run_2" })]));
    expect(over).toContain("\n5 agents\n");
    expect(over).toContain("0,5000 $");
    expect(over).not.toContain("à ce stade");

    const going = textOf(
      agentsTab([
        agentRun({ sub_runs: below({ total: 2, active: 1 }) }),
        agentRun({ id: "run_2", status: "running" }),
      ]),
    );
    expect(going).toContain("4 agents, 2 en cours");
    expect(going).toContain("à ce stade");
  });

  it("claims no total the list does not hold", () => {
    const text = textOf(agentsTab(list([LEAD, agentRun({ id: "run_2" })], 240)));
    expect(text).toContain("plus de 5 agents");
    expect(text).toContain(
      i18n.t("chat:context.agents.partial", { shown: 2, total: 240 }).replace(/\u00a0/g, " "),
    );
  });

  it("draws the tree down to a failure said in text, each line naming its level", () => {
    const html = agentsTab([LEAD], { tree: TREE, open: { id: "redaction", above: ["lead"] } });
    expect(lines(html)).toEqual([
      "lead #42, 3 sous-agents, 1 échec",
      "redaction #42, sous-agent de niveau 1, 1 sous-agent",
      "relecture, sous-agent de niveau 2",
      "recherche #42, sous-agent de niveau 1",
    ]);
    const failed = textOf(html.slice(html.lastIndexOf("recherche #42")));
    expect(failed).toContain(i18n.t("common:status.failed"));
    expect(html).toContain('aria-label="Sous-agents de redaction"');
  });

  it("shows only the agents launched while every line is folded, and reads no tree", () => {
    const { client, built } = recordingClient();
    const html = agentsTab([LEAD], {}, client);
    expect(lines(html)).toHaveLength(1);
    expect(built.filter(({ key }) => key.includes('"root_run_id"'))).toEqual([]);
  });

  it("reads one tree for the agent it opens, and none of it while the panel is closed", () => {
    const trees = (active: boolean) => {
      const { client, built } = recordingClient();
      const html = agentsTab([LEAD], { active, open: { id: "lead", above: [] } }, client);
      return { html, reads: built.filter(({ key }) => key.includes('"run-tree"')) };
    };
    const opened = trees(true);
    expect(opened.reads.length).toBeGreaterThan(0);
    expect(opened.reads.every(({ enabled }) => enabled === true)).toBe(true);
    expect(trees(false).reads).toEqual([]);
  });

  it("reads the transcript of the agent it opens only", () => {
    const busy = (html: string) => html.split('aria-busy="true"').length - 1;
    const none = { input: 0, output: 0 };
    const runs = [
      agentRun({ id: "run_a", file_counts: none }),
      agentRun({ id: "run_b", runNumber: 43, file_counts: none }),
    ];
    const closed = agentsTab(runs);
    const open = agentsTab(runs, { open: { id: "run_a", above: [] } });
    // The open agent's calls wait for their first page; the folded one reads nothing.
    expect(busy(open) - busy(closed)).toBe(1);
  });

  it("opens an agent on its actions, its error, its result and its tools, never its journal", () => {
    const html = agentsTab(
      [
        agentRun({
          id: "run_a",
          status: "failed",
          error: "quota exceeded",
          result: { output: { total: 3 } },
        }),
        agentRun({ id: "run_b" }),
      ],
      { open: { id: "run_a", above: [] } },
    );
    expect(html.split('aria-expanded="true"').length - 1).toBe(1);
    expect(html).toContain(i18n.t("chat:context.showInThread"));
    expect(html).toContain("quota exceeded");
    expect(html).toContain(i18n.t("chat:context.agents.result"));
    expect(html).toContain(`>${i18n.t("chat:context.agents.calls")}<`);
    expect(html).toContain("/runs/run_a");
    expect(html).not.toContain('role="log"');
    expect(html).not.toContain(i18n.t("chat:context.agents.notInThread"));
  });

  it("opens a sub-agent the same way, off its own read in its space, with no line in the thread", () => {
    const { client, built } = recordingClient();
    const key = runKeys.detail("org_1", "spc_a", "recherche");
    client.setQueryData(key, { ...TREE[2], error: "page introuvable" });
    const html = agentsTab(
      [LEAD],
      { tree: TREE, open: { id: "recherche", above: ["lead"] } },
      client,
    );
    expect(html).toContain("page introuvable");
    expect(html).toContain("/runs/recherche");
    expect(html).not.toContain(i18n.t("chat:context.showInThread"));
    expect(built.some(({ key: read }) => read === JSON.stringify(key))).toBe(true);
  });

  it("leads back to the agent it was opened from, by name, or to the summary", () => {
    const open = { id: "relecture", above: ["lead", "redaction"] };
    const tab = (props: Props) => agentsTab([LEAD], { tree: TREE, ...props });
    expect(tab({ open, origin: "redaction" })).toContain("Revenir à redaction");
    expect(tab({ open: { id: "lead", above: [] }, origin: "summary" })).toContain(
      i18n.t("chat:context.backToSummary"),
    );
    expect(tab({ open })).not.toContain("Revenir");
  });

  it("tells an agent's own cost from its tree's once open", () => {
    const html = textOf(agentsTab([LEAD], { tree: TREE, open: { id: "lead", above: [] } }));
    expect(html).toContain("0,1000 $");
    expect(html).toContain(i18n.t("chat:context.agents.ownCost"));
  });

  it("holds the sub-agents' lines while their tree loads, and says a read that failed", () => {
    const open = { id: "lead", above: [] };
    const loading = agentsTab([LEAD], { open });
    expect(lines(loading)).toHaveLength(1);
    expect(loading).toContain('role="status"');
    expect(loading).not.toContain('role="alert"');

    const queryClient = memberSpaceClient(spaces);
    // A failed read is not tried again on mount.
    queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
    failRead(queryClient, runTreeQuery("org_1", "lead").queryKey);
    const failed = agentsTab([LEAD], { open }, queryClient);
    expect(failed).toContain(i18n.t("chat:context.agents.subAgentsError"));
    expect(failed).toContain(i18n.t("common:btn.retry"));
  });

  it("says under the open agent that the last reveal found no line", () => {
    const html = agentsTab([agentRun()], { open: { id: "run_1", above: [] }, missing: true });
    expect(html.split(i18n.t("chat:context.agents.notInThread")).length - 1).toBe(1);
  });

  it("offers to cancel a running agent only where the reader may cancel runs", () => {
    const running = agentRun({ status: "running", runOrigin: "platform" });
    const open = { id: "run_1", above: [] };
    const cancel = `>${i18n.t("chat:context.agents.cancel")}<`;
    expect(agentsTab([running], { open })).not.toContain(cancel);
    const allowed = memberSpaceClient([
      testSpace("spc_a", ["chat:read", "runs:read", "runs:cancel"]),
    ]);
    expect(agentsTab([running], { open }, allowed)).toContain(cancel);
  });

  it("says none was launched yet", () => {
    expect(agentsTab([])).toContain(i18n.t("chat:context.agents.empty"));
  });

  it("reads its lines and an open tree again once per window for the frames of a run two levels down", async () => {
    const queryClient = memberSpaceClient(spaces);
    const treeKey = runTreeQuery("org_1", "lead").queryKey;
    queryClient.setQueryData(runsKey, list([LEAD]));
    queryClient.setQueryData(treeKey, TREE);
    const invalidated: string[] = [];
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "invalidate") return;
      invalidated.push(event.query.queryHash);
    });
    const broad = createBroadInvalidator(() => queryClient, 5);
    // « relecture », launched by « redaction », itself launched by « lead ».
    const frame = JSON.stringify({
      operation: "UPDATE",
      id: "relecture",
      packageId: null,
      status: "running",
      userId: "usr_1",
      endUserId: null,
      orgId: "org_1",
      spaceId: "spc_a",
      scheduleId: null,
      rootRunId: "lead",
      error: null,
      modelError: null,
      startedAt: null,
      completedAt: null,
      duration: null,
    });
    handleSSEMessage(queryClient, broad, "org_1", frame);
    handleSSEMessage(queryClient, broad, "org_1", frame);
    await Bun.sleep(20);
    broad.dispose();
    expect(invalidated.sort()).toEqual([hashKey(runsKey), hashKey(treeKey)].sort());
  });
});
