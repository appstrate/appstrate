// SPDX-License-Identifier: Apache-2.0

/**
 * The context panel: its tabs, the pages over them, and what the Agents tab and an agent's page
 * say. Closed, its reads wait (`active` false), and nothing it draws in the meantime is an error or
 * an empty list made up from a read that never ran. What its reader opens and folds is in
 * `conversation-agents-tab.test.tsx`; the Conversation tab, in `conversation-overview.test.tsx`.
 */

import { describe, expect, it } from "bun:test";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { failRead, renderInSpace, memberSpaceClient, testSpace } =
  await import("../../test/space-context.ts");
const { RUNS_SUMMARY_KEY, makeRun, makeRunsSummary, makeSubRuns } =
  await import("../../test/run-fixture.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { ConversationContext } = await import("./conversation-sidebar.tsx");
const { ConversationFiles } = await import("./conversation-files-tab.tsx");
const { AgentLineOf, ConversationAgents } = await import("./conversation-agents-tab.tsx");
const { ConversationAgentPage } = await import("./conversation-agent-page.tsx");
const { runTreeQuery } = await import("../../hooks/use-run-tree.ts");
const { INITIAL_CONVERSATION_SIDEBAR_STATE, conversationSidebarReducer } =
  await import("./conversation-sidebar-state.ts");
const { ChatTransportProvider } = await import("@appstrate/module-chat/ui");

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
await i18n.loadNamespaces(["chat", "common", "agents"]);

const spaces = [testSpace("spc_a", ["chat:read", "runs:read", "files:read"])];
const noop = () => {};

const NAV = { back: { label: "Agents", onClick: noop } };
/** An agent's page's props past its agent. */
const PAGE_PROPS = { active: true, nav: NAV, missing: false, onShowInThread: noop, dispatch: noop };

const orgPath = { orgId: "org_1" };
const runsKey: QueryKey = [
  "get",
  "/api/orgs/{orgId}/runs",
  "paged",
  { params: { path: orgPath, query: { chat_session_id: "chs_1", limit: 50 } } },
];
const filesKey: QueryKey = [
  "get",
  "/api/orgs/{orgId}/files",
  "paged",
  { params: { path: orgPath, query: { context_chat_session_id: "chs_1", limit: 100 } } },
];
const runKey = (id: string): QueryKey => [
  "get",
  "/api/orgs/{orgId}/runs/{id}",
  { params: { path: { ...orgPath, id } } },
];

const list = (data: unknown[], total = data.length) => ({
  object: "list",
  data,
  total,
  hasMore: total > data.length,
});
/** The first page of a list, of `total`. */
const paged = (data: unknown[], total?: number) => ({
  pages: [list(data, total)],
  pageParams: [undefined],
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
    ...over,
  });

const FILE = {
  id: "fil_1",
  name: "rapport.pdf",
  mime: "application/pdf",
  size: 10,
  purpose: "user_upload",
  createdAt: "2026-11-26T10:00:00.000Z",
  spaceId: "spc_a",
};

/** What the html says, its markup left out: one line per element. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, "\n")
    .replace(/\n+/g, "\n")
    .replace(/\u00a0|\u202f/g, " ");
/** The same in one run, as it reads. */
const sentenceOf = (html: string) => textOf(html).replace(/\n/g, "");
/** Its headings: the groups of a large list, the sections of a page. */
const headings = (html: string) =>
  [...html.matchAll(/<h3[^>]*>([^<]*)/g)].map(([, heading]) => heading);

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
  return { client, built };
}

function render(node: React.ReactElement, queryClient: QueryClient = memberSpaceClient(spaces)) {
  return renderInSpace(<ChatTransportProvider value={TRANSPORT}>{node}</ChatTransportProvider>, {
    queryClient,
    spanning: false,
  });
}

type Action = Parameters<typeof conversationSidebarReducer>[1];

/** The panel after `actions`, over what the cache holds under each key. */
function panel(
  actions: Action[],
  held: [QueryKey, unknown][] = [],
  conversationId: string | null = "chs_1",
  queryClient: QueryClient = memberSpaceClient(spaces),
): string {
  for (const [key, data] of held) queryClient.setQueryData(key, data);
  return render(
    <ConversationContext
      conversationId={conversationId}
      state={actions.reduce(conversationSidebarReducer, INITIAL_CONVERSATION_SIDEBAR_STATE)}
      dispatch={noop}
      closable={false}
      onShowInThread={noop}
    />,
    queryClient,
  );
}

const TOGGLE: Action = { type: "toggle" };
const tabsOf = (html: string) =>
  [...html.matchAll(/<button[^>]*role="tab"[^>]*>.*?<\/button>/g)].map(([tab]) => ({
    text: sentenceOf(tab),
    selected: tab.includes('aria-selected="true"'),
  }));
const selected = (html: string) =>
  tabsOf(html)
    .filter((tab) => tab.selected)
    .map(({ text }) => text);

describe("the panel's tabs", () => {
  const counts = (agents: object, files: number): [QueryKey, unknown][] => [
    [RUNS_SUMMARY_KEY, makeRunsSummary(agents)],
    [filesKey, paged([], files)],
  ];

  it("count what each holds, the agents that go beside theirs", () => {
    const html = panel([TOGGLE], counts({ total: 214, active: 5 }, 340));
    expect(tabsOf(html)).toEqual([
      { text: "Agents21455 en cours", selected: true },
      { text: "Fichiers340", selected: false },
      { text: "Conversation", selected: false },
    ]);
    const idle = panel([TOGGLE], counts({ total: 0 }, 2));
    expect(tabsOf(idle).map(({ text }) => text)).toEqual(["Agents0", "Fichiers2", "Conversation"]);
  });

  it("open on the first that holds something, else on Conversation", () => {
    expect(selected(panel([TOGGLE], counts({ total: 0 }, 2)))).toEqual(["Fichiers2"]);
    expect(selected(panel([TOGGLE], counts({ total: 0 }, 0)))).toEqual(["Conversation"]);
    expect(selected(panel([TOGGLE], [], null))).toEqual(["Conversation"]);
  });

  it("select none while that is not known, over lines on their way and without a count", () => {
    const html = panel([TOGGLE]);
    expect(tabsOf(html)).toEqual(
      ["Agents", "Fichiers", "Conversation"].map((text) => ({ text, selected: false })),
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain('role="tabpanel"');
  });

  it("open on the one chosen, whatever each holds", () => {
    const html = panel([{ type: "select-tab", tab: "files" }], counts({ total: 3 }, 0));
    expect(selected(html)).toEqual(["Fichiers0"]);
    expect(html).toContain(i18n.t("chat:context.files.empty"));
  });

  it("leave a list the reader may not read out, chosen or not", () => {
    const reader = memberSpaceClient([testSpace("spc_a", ["chat:read", "files:read"])]);
    const html = panel(
      [{ type: "select-tab", tab: "agents" }],
      [[filesKey, paged([], 2)]],
      "chs_1",
      reader,
    );
    expect(tabsOf(html)).toEqual([
      { text: "Fichiers2", selected: true },
      { text: "Conversation", selected: false },
    ]);
  });
});

describe("a page over the tabs", () => {
  const wayBack = (html: string) => html.match(/aria-label="(Retour[^"]*)"/)?.[1];
  const agentPage = { kind: "agent", id: "run_1" } as const;

  it("names what is under it: the tab, the page it was opened from, or the calls", () => {
    expect(wayBack(panel([{ type: "show-page", page: agentPage }]))).toBe("Retour : Agents");
    const over: Action[] = [
      { type: "select-tab", tab: "agents" },
      { type: "open-page", page: agentPage },
      { type: "open-page", page: { kind: "agent", id: "run_2" }, back: "reporter #42" },
    ];
    expect(wayBack(panel(over))).toBe("Retour : reporter #42");
    expect(wayBack(panel([{ type: "show-page", page: { kind: "call", id: "call_1" } }]))).toBe(
      `Retour : ${i18n.t("chat:context.calls.title")}`,
    );
  });

  it("covers the tabs and carries no close button beside the header's toggle", () => {
    const html = panel([{ type: "show-page", page: agentPage }]);
    expect(html).not.toContain('role="tab"');
    expect(html).not.toContain(i18n.t("chat:context.collapse"));
  });

  it("draws a file in its own header, over the whole height", () => {
    const html = panel([{ type: "show-page", page: { kind: "file", file: FILE } }]);
    expect(wayBack(html)).toBe("Retour : Fichiers");
    expect(html).toContain("rapport.pdf");
    const whole = "min-h-0 flex-col p-3 flex-1";
    expect(html).toContain(whole);
    expect(panel([{ type: "show-page", page: agentPage }])).not.toContain(whole);
  });
});

describe("the context panel, closed", () => {
  const panes: [string, (active: boolean) => React.ReactElement][] = [
    [
      "Agents",
      (active) => <ConversationAgents conversationId="chs_1" active={active} dispatch={noop} />,
    ],
    [
      "Fichiers",
      (active) => <ConversationFiles conversationId="chs_1" active={active} dispatch={noop} />,
    ],
    [
      "la page d’un agent",
      (active) => <ConversationAgentPage id="chs_1_run" {...PAGE_PROPS} active={active} />,
    ],
  ];
  const readsOf = (pane: React.ReactElement) => {
    const { client, built } = recordingClient();
    const html = render(pane, client);
    // Those of the conversation: the spaces and the packages are the whole app's.
    return { html, reads: built.filter(({ key }) => key.includes("chs_1")) };
  };

  for (const [name, pane] of panes) {
    it(`holds ${name} in its loading shape, its reads waiting until it opens`, () => {
      const { html, reads } = readsOf(pane(false));
      expect(html).not.toContain(i18n.t("common:error.generic"));
      expect(html).not.toContain(i18n.t("chat:context.agents.empty"));
      expect(html).not.toContain(i18n.t("chat:context.files.empty"));
      expect(html.split('role="status"').length - 1).toBe(1);
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.filter(({ enabled }) => enabled !== false)).toEqual([]);
      expect(readsOf(pane(true)).reads.some(({ enabled }) => enabled === true)).toBe(true);
    });
  }
});

describe("the Agents and Files tabs, open", () => {
  it("keep the rows they hold when a refetch fails", () => {
    const queryClient = memberSpaceClient(spaces);
    failRead(queryClient, runsKey, paged([makeRun({ runNumber: 12 })]));
    failRead(queryClient, RUNS_SUMMARY_KEY, makeRunsSummary({ total: 1 }));
    failRead(queryClient, filesKey, paged([fileFixture({ name: "rapport.pdf" })]));
    const html = render(
      <>
        <ConversationAgents conversationId="chs_1" active dispatch={noop} />
        <ConversationFiles conversationId="chs_1" active dispatch={noop} />
      </>,
      queryClient,
    );
    expect(html).toContain("#12");
    expect(html).toContain("rapport.pdf");
    expect(html).not.toContain(i18n.t("common:error.generic"));
  });
});

/** The lines, by the name of the control opening each, and what each says under its name. */
const linesOf = (html: string) =>
  [...html.matchAll(/<button[^>]*aria-describedby="([^"]+)"[^>]*>/g)].map(([tag, id]) => ({
    name: tag.match(/aria-label="([^"]*)"/)?.[1] ?? "",
    facts: sentenceOf(html.slice(html.indexOf(`<div id="${id}"`)).split("</div>")[0]!).trim(),
  }));

describe("the Agents tab, open", () => {
  function agentsTab(runs: unknown[], { total = runs.length, sum = {} } = {}): string {
    const queryClient = memberSpaceClient(spaces);
    queryClient.setQueryData(runsKey, paged(runs, total));
    queryClient.setQueryData(RUNS_SUMMARY_KEY, makeRunsSummary(sum));
    return render(
      <ConversationAgents conversationId="chs_1" active dispatch={noop} />,
      queryClient,
    );
  }
  const factsOf = (over: Partial<EnrichedRun>) => linesOf(agentsTab([agentRun(over)]))[0]!.facts;

  it("counts every launch, and what all the agents cost", () => {
    const html = agentsTab([agentRun()], {
      total: 240,
      sum: { total: 900, cost: 12.5, cost_pricing_status: "priced" },
    });
    expect(textOf(html)).toContain("\n240 lancements\n12,5000 $");
    expect(textOf(agentsTab([agentRun()]))).toContain("\n1 lancement\n");
  });

  it("says of an agent that is over how long it took, what it cost with its sub-agents, and how many", () => {
    const sub_runs = makeSubRuns({ total: 6, cost: 0.3, cost_pricing_status: "priced" });
    expect(factsOf({ sub_runs })).toBe("terminé 4,2 s · 0,4000 $ · 6 sous-agents");
    expect(agentsTab([agentRun()])).toContain('sr-only">terminé');
  });

  it("says what went wrong in place of its cost", () => {
    expect(factsOf({ status: "timeout" })).toBe("Délai dépassé · 4,2 s");
    expect(factsOf({ status: "failed" })).toBe("échoué · 4,2 s");
    expect(factsOf({ status: "cancelled" })).toBe("annulé · 4,2 s · 0,1000 $");
  });

  it("says where a tree stands while any of it goes", () => {
    const going = makeSubRuns({ total: 48, active: 3, failed: 1 });
    const facts = "1 échec · 44 sur 48 terminés · 3 en cours";
    expect(factsOf({ status: "running", sub_runs: going })).toBe(facts);
    expect(factsOf({ sub_runs: going })).toBe(`terminé ${facts}`);
    expect(factsOf({ status: "failed", sub_runs: going })).toBe(`échoué · ${facts}`);
    expect(factsOf({ status: "running" })).toStartWith("en cours · ");
  });

  it("unfolds an agent with sub-agents alone, the others keeping its room", () => {
    const label = "Afficher les sous-agents de reporter";
    const one = agentRun({ agent_name: "reporter", sub_runs: makeSubRuns() });
    const html = agentsTab([one, agentRun({ id: "run_2" })]);
    expect(linesOf(html).map(({ name }) => name)).toHaveLength(2);
    expect(html.split("aria-expanded").length - 1).toBe(1);
    expect(html).toContain(`aria-label="${label}"`);
    expect(html.split("size-6 shrink-0").length - 1).toBe(1);
    expect(agentsTab([agentRun()])).not.toContain("size-6 shrink-0");
  });

  const SEARCH = `placeholder="${i18n.t("chat:context.agents.search")}"`;

  it("has its search and its dates past ten agents, whatever their level", () => {
    const today = agentRun({ started_at: new Date().toISOString() });
    const ten = agentsTab([today], { sum: { total: 10 } });
    expect(ten).not.toContain(SEARCH);
    expect(headings(ten)).toEqual([]);
    const eleven = agentsTab([today], { sum: { total: 11 } });
    expect(eleven).toContain(SEARCH);
    // The server refuses a longer one.
    expect(eleven).toContain('maxLength="200"');
    expect(headings(eleven)).toEqual(["Aujourd’hui"]);
    expect(textOf(eleven)).toContain("\n1 lancement\n");
  });

  it("puts first, in a large list, the launches that go or have a sub-agent that does", () => {
    const now = new Date().toISOString();
    const runs = [
      agentRun({ id: "a", agent_name: "a", started_at: now }),
      agentRun({ id: "b", agent_name: "b", started_at: now, status: "pending" }),
      agentRun({ id: "c", agent_name: "c", sub_runs: makeSubRuns({ active: 1 }) }),
      agentRun({ id: "d", agent_name: "d", started_at: "2020-01-01T10:00:00.000Z" }),
    ].map((run) => ({ ...run, packageId: `@acme/${run.id}`, runNumber: null }));
    const html = agentsTab(runs, { sum: { total: 214 } });
    expect(headings(html)).toEqual(["En cours", "Aujourd’hui", "Plus ancien"]);
    expect(linesOf(html).map(({ name }) => name)).toEqual(["b", "c", "a", "d"]);
  });

  it("holds its lines until it knows whether the list is a large one", () => {
    const queryClient = memberSpaceClient(spaces);
    const tab = () =>
      render(<ConversationAgents conversationId="chs_1" active dispatch={noop} />, queryClient);
    queryClient.setQueryData(runsKey, paged([agentRun()]));
    expect(linesOf(tab())).toEqual([]);
    expect(tab()).toContain('role="status"');
    queryClient.removeQueries({ queryKey: runsKey });
    queryClient.setQueryData(RUNS_SUMMARY_KEY, makeRunsSummary({ total: 214 }));
    // Known to be: its toolbar stands over the lines on their way.
    expect(tab()).toContain(SEARCH);
    expect(tab()).toContain('role="status"');
  });

  it("says none was launched yet", () => {
    expect(agentsTab([])).toContain(i18n.t("chat:context.agents.empty"));
  });

  it("draws one agent on the same line for a page that names it", () => {
    const queryClient = memberSpaceClient(spaces);
    const line = () => render(<AgentLineOf runId="run_1" active onOpen={noop} />, queryClient);
    expect(line()).toContain('role="status"');
    queryClient.setQueryData(runKey("run_1"), agentRun({ sub_runs: makeSubRuns() }));
    expect(linesOf(line())[0]!.facts).toBe("terminé 4,2 s · 0,1000 $ · 1 sous-agent");
    expect(line()).not.toContain("aria-expanded");
  });
});

describe("an agent's page", () => {
  function agentPage(
    run: Partial<EnrichedRun>,
    { tree, missing = false, permissions = [] as string[] }: PageOptions = {},
  ): string {
    const queryClient = memberSpaceClient([
      testSpace("spc_a", ["chat:read", "runs:read", "files:read", ...permissions]),
    ]);
    const row = agentRun(run);
    queryClient.setQueryData(runKey(row.id), row);
    if (tree) queryClient.setQueryData(runTreeQuery("org_1", row.id).queryKey, tree as never);
    return render(
      <ConversationAgentPage id={row.id} {...PAGE_PROPS} missing={missing} />,
      queryClient,
    );
  }
  interface PageOptions {
    tree?: unknown[];
    missing?: boolean;
    permissions?: string[];
  }
  const child = (id: string, over: Partial<EnrichedRun> = {}) =>
    agentRun({
      id,
      agent_name: id,
      packageId: `@acme/${id}`,
      origin_run_id: "run_1",
      root_run_id: "run_1",
      package_ephemeral: true,
      ...over,
    });

  it("says how the agent ended, and its own part of its tree's cost", () => {
    const sub_runs = makeSubRuns({ cost: 0.3, cost_pricing_status: "priced" });
    expect(sentenceOf(agentPage({ sub_runs }))).toContain(
      "terminé · 4,2 s · 0,4000 $, dont 0,1000 $ hors sous-agents",
    );
    expect(sentenceOf(agentPage({}))).toContain("terminé · 4,2 s · 0,1000 $");
    expect(agentPage({})).not.toContain("hors sous-agents");
  });

  it("says how it stands itself while its sub-agents go", () => {
    const sub_runs = makeSubRuns({ total: 48, active: 3, failed: 1 });
    const facts = "1 échec · 44 sur 48 terminés · 3 en cours";
    expect(sentenceOf(agentPage({ sub_runs }))).toContain(`terminé · 4,2 s · ${facts}`);
    expect(sentenceOf(agentPage({ status: "running", sub_runs }))).toMatch(
      new RegExp(`en cours · [^·]+ s · ${facts}`),
    );
  });

  it("says it waits for an answer, neither done nor failed", () => {
    const html = agentPage({ status: "input_required" });
    expect(sentenceOf(html)).toContain("en attente de réponse · 4,2 s");
    expect(html).toMatch(/text-warning[^>]*>en attente de réponse/);
  });

  it("leads to the thread and to its run, under the way back", () => {
    const html = agentPage({});
    expect(html).toContain(`aria-label="${i18n.t("chat:context.showInThread")}"`);
    expect(html).toMatch(
      /<a[^>]*aria-label="Ouvrir la page"[^>]*href="[^"]*\/runs\/run_1"|<a[^>]*href="[^"]*\/runs\/run_1"[^>]*aria-label="Ouvrir la page"/,
    );
    expect(html).toContain('aria-label="Retour : Agents"');
  });

  it("has no line in the thread for an agent another one launched", () => {
    const html = agentPage({ origin_run_id: "run_0", root_run_id: "run_0" });
    expect(html).not.toContain(i18n.t("chat:context.showInThread"));
  });

  it("says why it failed or timed out, not what a cancelled one was told", () => {
    const said = (status: EnrichedRun["status"]) =>
      agentPage({ status, error: "quota exceeded" }).includes("quota exceeded");
    expect(said("failed")).toBe(true);
    expect(said("timeout")).toBe(true);
    expect(said("cancelled")).toBe(false);
  });

  it("lists its files before its sub-agents, however many these are", () => {
    const queryClient = memberSpaceClient(spaces);
    const run = agentRun({ sub_runs: makeSubRuns({ total: 48 }), result: { output: { n: 3 } } });
    queryClient.setQueryData(runKey(run.id), run);
    queryClient.setQueryData(
      [
        "get",
        "/api/orgs/{orgId}/files",
        "paged",
        {
          params: {
            path: orgPath,
            query: { runId: run.id, purpose: "agent_output", limit: 100 },
          },
        },
      ],
      paged([fileFixture({ name: "rapport.md", runId: run.id })]),
    );
    const html = render(<ConversationAgentPage id={run.id} {...PAGE_PROPS} />, queryClient);
    expect(headings(html)).toEqual(["Résultat", "Fichiers", "Sous-agents", "Outils"]);
  });

  it("draws its result, and no section it has nothing for", () => {
    const html = agentPage({ result: { output: { total: 3 } } });
    expect(headings(html)).toContain("Résultat");
    // Its calls are on their way until its transcript answers.
    expect(headings(agentPage({ result: { output: {} } }))).toEqual(["Outils"]);
  });

  it("lists all its sub-agents: those that go, those that failed, the others as launched", () => {
    const tree = [
      child("a"),
      child("b", { status: "failed" }),
      child("c"),
      child("d", { status: "running" }),
      child("e", { sub_runs: makeSubRuns({ active: 1 }) }),
      child("f"),
      child("g"),
    ].map((run, i) => ({ ...run, started_at: `2026-07-01T10:0${i}:00.000Z` }));
    const html = agentPage({ sub_runs: makeSubRuns({ total: 8 }) }, { tree });
    expect(linesOf(html).map(({ name }) => name)).toEqual(["d", "e", "b", "a", "c", "f", "g"]);
    expect(textOf(html)).toContain("\nSous-agents\n8\n");
    expect(html).not.toContain("Voir les");
  });

  it("holds the sub-agents' lines while their tree loads, and says a read that failed", () => {
    const run = agentRun({ sub_runs: makeSubRuns() });
    expect(agentPage(run)).toContain('role="status"');

    const queryClient = memberSpaceClient(spaces);
    // A failed read is not tried again on mount.
    queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
    queryClient.setQueryData(runKey("run_1"), run);
    failRead(queryClient, runTreeQuery("org_1", "run_1").queryKey);
    const failed = render(<ConversationAgentPage id="run_1" {...PAGE_PROPS} />, queryClient);
    expect(failed).toContain(i18n.t("chat:context.agents.subAgentsError"));
    expect(failed).toContain(i18n.t("common:btn.retry"));
  });

  it("draws the row its list holds until its own read answers, without what that row lacks", () => {
    const queryClient = memberSpaceClient(spaces);
    const row = agentRun({ status: "failed", error: "quota" });
    queryClient.setQueryData(runsKey, paged([row]));
    const html = render(<ConversationAgentPage id="run_1" {...PAGE_PROPS} />, queryClient);
    expect(html).toContain("reporter #42");
    expect(html).not.toContain("quota");
  });

  it("says that the last reveal found no line", () => {
    const note = i18n.t("chat:context.agents.notInThread");
    expect(agentPage({}, { missing: true })).toContain(note);
    expect(agentPage({})).not.toContain(note);
  });

  it("offers to cancel an agent that goes, where the reader may", () => {
    const cancel = `aria-label="${i18n.t("chat:context.agents.cancel")}"`;
    const permissions = ["runs:cancel"];
    const running = { status: "running", runOrigin: "platform" } as const;
    expect(agentPage(running, { permissions })).toContain(cancel);
    expect(agentPage(running)).not.toContain(cancel);
    expect(agentPage({}, { permissions })).not.toContain(cancel);
    expect(agentPage({ ...running, runOrigin: "remote" }, { permissions })).not.toContain(cancel);
  });
});
