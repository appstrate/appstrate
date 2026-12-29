// SPDX-License-Identifier: Apache-2.0

/**
 * The Agents tab and its pages as their reader works them: mounted for real over a fake API, for
 * what a static render cannot reach, the branches unfolded, the pages opened, an agent's tabs, the
 * tab kept while counts move. What each line and each page says is in `conversation-panel.test.tsx`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useEffect, useReducer, useState, type ReactNode } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import {
  elementsOf,
  installPlainDocument,
} from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { nameOf } = await import("../../test/mount-node.tsx");
const { mountPanel } = await import("../../test/mount-panel.tsx");
const { fileFixture } = await import("../../test/render.tsx");
const { continuing, makeRun, makeRunsSummary, makeSubRuns } =
  await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { ConversationAgents } = await import("./conversation-agents-tab.tsx");
const { ConversationContext } = await import("./conversation-sidebar.tsx");
const { useConversationTabs } = await import("./use-conversation-tabs.ts");
const { setSessionAwaitingCreation } = await import("@appstrate/module-chat/session-creation");
const { INITIAL_CONVERSATION_SIDEBAR_STATE, conversationSidebarReducer } =
  await import("./conversation-sidebar-state.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents"]);

const agentRun = (over: Partial<EnrichedRun>) =>
  makeRun({ spaceId: "spc_a", root_run_id: null, origin_run_id: null, sub_runs: null, ...over });

const CALL: PublicTranscriptEntry = {
  id: "1",
  turn_id: "run_a",
  kind: "message",
  role: "assistant",
  parts: [{ type: "tool_call", id: "call_1", name: "read_page", arguments: {} }],
};

type Query = Record<string, unknown>;

/** What the API answers: the runs launched, those below them, a transcript, the files produced. */
let api: {
  runs: EnrichedRun[];
  /** Null unread. */
  tree?: EnrichedRun[] | null;
  /** The conversation's agents of every level: as many as it launched by default, null unread. */
  total?: number | null;
  /** Those a search or a filter keeps. */
  matching?: (query: Query) => EnrichedRun[] | Promise<EnrichedRun[]>;
  transcript?: () => { data: PublicTranscriptEntry[]; hasMore: boolean } | null;
  files?: ReturnType<typeof fileFixture>[];
};
const page = (data: PublicTranscriptEntry[]) => ({ data, hasMore: false });
const list = (data: unknown[]) => ({ object: "list", data, total: data.length, hasMore: false });
/** The page of `rows` a query asks for. */
const pageOf = (rows: { id: string }[], { startingAfter, limit }: Query) => {
  const from = rows.findIndex(({ id }) => id === startingAfter) + 1;
  const to = from + Number(limit);
  return { ...list(rows.slice(from, to)), total: rows.length, hasMore: to < rows.length };
};

let get: ReturnType<typeof spyOn>;
const realFetch = globalThis.fetch;
let unmount = () => {};
const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterAll(() => orgSlugStore.setState(slugs, true));
beforeEach(() => {
  // The transcript's stream stays open, silent.
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  const answer = async (path: string, query: Query, id: string | undefined) => {
    if (path === "/api/runs/{id}/transcript") return api.transcript ? api.transcript() : page([]);
    if (path === "/api/orgs/{orgId}/files" || path === "/api/files") {
      return pageOf(api.files ?? [], query);
    }
    if (path === "/api/orgs/{orgId}/runs") {
      if (query.root_run_id && api.tree === null) throw new Error("boom");
      if (query.root_run_id) return list(api.tree ?? []);
      return pageOf(query.chat_session_id ? api.runs : await api.matching!(query), query);
    }
    if (path === "/api/orgs/{orgId}/runs/summary") {
      const { total = api.runs.length } = api;
      if (total === null) throw new Error("boom");
      return makeRunsSummary({ total });
    }
    if (path === "/api/orgs/{orgId}/runs/{id}" || path === "/api/runs/{id}") {
      return [...api.runs, ...(api.tree ?? [])].find((run) => run.id === id);
    }
    if (path === "/api/files/{id}") return api.files?.find((file) => file.id === id);
    if (path === "/api/packages/agents/{scope}/{name}") return { id: "@acme/reporter" };
    return list([]);
  };
  get = spyOn(client, "GET").mockImplementation((async (
    path: string,
    { params }: { params: { path?: { id?: string }; query?: Query } },
  ) => ({
    data: await answer(path, params.query ?? {}, params.path?.id),
    response: new Response(),
  })) as never);
});
afterEach(() => {
  unmount();
  unmount = () => {};
  get.mockRestore();
  globalThis.fetch = realFetch;
});

/** The queries the runs of the organization were asked with, what is not set left out. */
const asked = () =>
  (get.mock.calls as unknown as [string, { params: { path: object; query: Query } }][])
    .filter(([path]) => path === "/api/orgs/{orgId}/runs")
    .map(([, { params }]) => {
      expect(params.path).toEqual({ orgId: "org_1" });
      return JSON.parse(JSON.stringify(params.query)) as Query;
    });

/** Mounts `node`, answered. */
async function mountNode(node: ReactNode, ids = ["spc_a"]) {
  const grants = ["chat:read", "runs:read", "files:read", "agents:read"];
  const spaces = ids.map((id) => testSpace(id, grants));
  const tab = await mountPanel(container(), node, spaces);
  unmount = tab.unmount;
  return {
    ...tab,
    waits: () => tab.elements().some(({ attributes }) => attributes.get("aria-busy") === "true"),
    /** The agents' lines, by name. */
    lines: () =>
      tab
        .buttons()
        .filter(({ attributes }) => attributes.has("aria-describedby"))
        .map(nameOf),
  };
}

/** The panel on its Agents tab, or on the page of one opened from it. */
function Panel({ agent }: { agent?: string }) {
  const [state, dispatch] = useReducer(
    conversationSidebarReducer,
    [
      { type: "select-tab", tab: "agents" } as const,
      ...(agent ? [{ type: "open-page", page: { kind: "agent", id: agent } } as const] : []),
    ].reduce(conversationSidebarReducer, INITIAL_CONVERSATION_SIDEBAR_STATE),
  );
  return <ConversationContext conversationId="chs_1" state={state} dispatch={dispatch} />;
}

describe("an agent's page", () => {
  const PARTS = ["read_page", "note_page", "send_page"].map((name, i) => ({
    type: "tool_call" as const,
    id: `call_${i}`,
    name,
    arguments: {},
  }));
  const open = async (over: Partial<EnrichedRun>, transcript?: (typeof api)["transcript"]) => {
    api = { runs: [agentRun({ id: "run_a", ...over })], transcript };
    return mountNode(<Panel agent="run_a" />);
  };
  type Tab = Awaited<ReturnType<typeof open>>;
  const items = (tab: Tab) =>
    tab.elements().flatMap(({ attributes }) => attributes.get("data-item-id") ?? []);
  const current = (tab: Tab) =>
    tab
      .elements()
      .filter(({ attributes }) => attributes.has("data-item-id") && attributes.has("aria-current"))
      .map(({ attributes }) => attributes.get("data-item-id"));

  it("reads a call of its Trace on a page over it, one leading to the next", async () => {
    const tab = await open({}, () => page([{ ...CALL, parts: PARTS }]));
    await tab.press("Trace");
    expect(items(tab)).toEqual(["tool:call_0", "tool:call_1", "tool:call_2"]);
    await tab.press("read_page");
    expect(tab.text()).toContain("@acme/reporter #42");
    await tab.press("Appel suivant");
    expect(tab.text()).toContain("note_page");
    expect(tab.names()).toContain("Retour : @acme/reporter #42");
    await tab.press("Retour");
    // As it was left, on the call read last.
    expect(current(tab)).toEqual(["tool:call_1"]);
  });

  it("starts its Trace afresh each time its tab opens", async () => {
    const tab = await open({}, () => page([{ ...CALL, parts: PARTS }]));
    await tab.press("Trace");
    await tab.press("read_page");
    await tab.press("Retour");
    expect(current(tab)).toEqual(["tool:call_0"]);
    await tab.press("Vue d’ensemble");
    await tab.press("Trace");
    expect(current(tab)).toEqual([]);
  });

  it("leads from a count to its Trace on that filter, from its output to the call's page", async () => {
    const output = { type: "tool_call" as const, id: "call_o", name: "output", arguments: {} };
    const recorded: PublicTranscriptEntry[] = [
      { ...CALL, parts: [PARTS[0]!, output] },
      {
        ...{ id: "2", turn_id: "run_a", kind: "step", type: "output", level: "info" },
        data: { output: { total: 42 } },
      },
      {
        ...{ id: "3", turn_id: "run_a", kind: "message", role: "tool" },
        parts: [{ type: "tool_call_response", id: "call_o", response: "ok", is_error: false }],
      },
    ];
    const tab = await open({ file_counts: { input: 0, output: 0 } }, () => page(recorded));
    await tab.press("Appels d’outils");
    expect(items(tab)).toEqual(["tool:call_0", "tool:call_o"]);
    await tab.press("Résultats");
    await tab.press("Voir le JSON");
    await tab.press("Retour : @acme/reporter #42");
    // The Trace is under it, on its line.
    expect(current(tab)).toEqual(["tool:call_o"]);
  });

  it("is read in its own space, whichever the reader is in", async () => {
    api = { runs: [agentRun({ id: "run_a", spaceId: "spc_b" })] };
    const tab = await mountNode(<Panel agent="run_a" />, ["spc_a", "spc_b"]);
    await tab.press("Résultats");
    const calls = get.mock.calls as unknown as [string, { params: { header?: object } }][];
    const spaces = calls.flatMap(([, { params }]) =>
      params.header && "X-Space-Id" in params.header ? [params.header["X-Space-Id"]] : [],
    );
    expect(calls.map(([path]) => path)).toContain("/api/runs/{id}/transcript");
    expect(calls.map(([path]) => path)).toContain("/api/files");
    expect(new Set(spaces)).toEqual(new Set(["spc_b"]));
  });

  it("goes while the agent does: its call without an answer in progress, then cut", async () => {
    const streams: string[] = [];
    globalThis.fetch = ((url: string) => {
      streams.push(url);
      return new Promise(() => {});
    }) as unknown as typeof fetch;
    const traced = async (status: EnrichedRun["status"]) => {
      const tab = await open({ status }, () => page([CALL]));
      await tab.press("Trace");
      const shimmers = tab
        .elements()
        .filter(({ attributes }) => attributes.get("class")?.includes("shimmer-text"));
      const followed = streams.splice(0).filter((url) => url.includes("/realtime/transcript"));
      const drawn = [items(tab).length, shimmers.length, followed.length];
      unmount();
      return drawn;
    };
    expect(await traced("running")).toEqual([1, 1, 1]);
    expect(await traced("failed")).toEqual([1, 0, 0]);
  });

  it("opens a file it produced over its results, never one it was given", async () => {
    const produced = fileFixture({ name: "rapport.md", runId: "run_a" });
    api = {
      runs: [agentRun({ id: "run_a", file_counts: { input: 1, output: 2 } })],
      files: [
        { ...produced, capabilities: { ...produced.capabilities, preview: true } },
        fileFixture({ name: "annexe.md", runId: "run_a" }),
        fileFixture({ name: "source.csv", runId: "run_0" }),
      ],
    };
    const tab = await mountNode(<Panel agent="run_a" />);
    await tab.press("Résultats");
    expect(tab.text()).toContain("rapport.md");
    expect(tab.text()).not.toContain("source.csv");
    await tab.follow("rapport.md");
    expect(tab.text()).not.toContain("annexe.md");
    await tab.press("Retour : @acme/reporter #42");
    expect(tab.text()).toContain("annexe.md");
  });
});

describe("a branch of the Agents tab", () => {
  const child = (id: string, over: Partial<EnrichedRun> = {}) =>
    agentRun({
      id,
      agent_name: id,
      packageId: `@acme/${id}`,
      package_ephemeral: true,
      origin_run_id: "lead",
      root_run_id: "lead",
      ...over,
    });
  const branch = (below: EnrichedRun[]) => ({
    runs: [
      agentRun({
        id: "lead",
        agent_name: "lead",
        packageId: "@acme/lead",
        sub_runs: makeSubRuns({ total: below.length }),
      }),
    ],
    tree: below,
  });
  const UNFOLD = "Afficher les sous-agents de ";
  /** The runs below the agent whose page is open, by the link of their row. */
  const rows = (tab: Awaited<ReturnType<typeof mountNode>>) =>
    tab
      .elements()
      .filter(({ attributes }) => attributes.get("data-column") === "agent")
      .flatMap((cell) => elementsOf(cell))
      .filter(({ tagName, attributes }) => tagName === "A" && !attributes.has("aria-hidden"))
      .map(({ attributes }) => attributes.get("href")!.split("/").pop());

  it("unfolds five sub-agents under its line, then leads to the page that lists them all", async () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    api = branch(ids.map((id) => child(id)));
    const tab = await mountNode(<Panel />);
    const treeReads = () => asked().filter((query) => "root_run_id" in query).length;
    expect(treeReads()).toBe(0);
    await tab.press(`${UNFOLD}lead`);
    expect(treeReads()).toBe(1);
    await tab.press(`${UNFOLD}lead`);
    expect(tab.lines()).toEqual(["lead #42"]);
    await tab.press(`${UNFOLD}lead`);
    expect(tab.lines()).toEqual(["lead #42", ...ids.slice(0, 5)]);
    await tab.press("Voir les 7 sous-agents");
    expect(rows(tab)).toEqual(ids);
  });

  it("puts first those that go, then those that failed, the page keeping their order", async () => {
    const status = { c: "failed", f: "running" } as Record<string, EnrichedRun["status"]>;
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    api = branch(ids.map((id) => child(id, { status: status[id] ?? "success" })));
    const tab = await mountNode(<Panel />);
    await tab.press(`${UNFOLD}lead`);
    expect(tab.lines()).toEqual(["lead #42", "f", "c", "a", "b", "d"]);
    await tab.press("Voir les 7 sous-agents");
    expect(rows(tab)).toEqual(ids);
  });

  it("says that they could not be read, with a way to try again", async () => {
    const below = [child("a")];
    api = { ...branch(below), tree: null };
    const tab = await mountNode(<Panel />);
    await tab.press(`${UNFOLD}lead`);
    expect(tab.text()).toContain(i18n.t("chat:context.agents.subAgentsError"));
    api.tree = below;
    await tab.press(i18n.t("common:btn.retry"));
    expect(tab.lines()).toEqual(["lead #42", "a"]);
  });

  it("leads to no page when its first level is whole, whatever is below it", async () => {
    api = branch(["a", "b", "c", "d", "e"].map((id) => child(id)));
    api.tree![0]!.sub_runs = makeSubRuns({ total: 4 });
    api.runs[0]!.sub_runs = makeSubRuns({ total: 9 });
    const tab = await mountNode(<Panel />);
    await tab.press(`${UNFOLD}lead`);
    expect(tab.lines()).toEqual(["lead #42", "a", "b", "c", "d", "e"]);
    expect(tab.text()).not.toContain("Voir les");
  });

  it("is read whole in one go on its page, never line by line", async () => {
    const ids = Array.from({ length: 48 }, (_, i) => `commune_${i + 10}`);
    api = branch(ids.map((id) => child(id)));
    const tab = await mountNode(<Panel agent="lead" />);
    expect(rows(tab)).toEqual(ids);
    expect(asked().filter((query) => "root_run_id" in query)).toHaveLength(1);
    const read = (get.mock.calls as unknown as [string, { params: { path: { id: string } } }][])
      .filter(([path]) => path.endsWith("/runs/{id}"))
      .map(([, { params }]) => params.path.id);
    expect(new Set(read)).toEqual(new Set(["lead"]));
  });

  it("opens a sub-agent of any level on its own page, whose way back names the agent it came from", async () => {
    api = branch([
      child("a", { sub_runs: makeSubRuns() }),
      child("b", { origin_run_id: "a", error: "page introuvable", status: "failed" }),
    ]);
    const tab = await mountNode(<Panel />);
    await tab.press(`${UNFOLD}lead`);
    await tab.press(`${UNFOLD}a`);
    expect(tab.lines()).toEqual(["lead #42", "a", "b"]);
    await tab.press("a");
    expect(rows(tab)).toEqual(["b"]);
    await tab.follow("b");
    expect(tab.text()).toContain("page introuvable");
    await tab.press("Retour : a");
    expect(rows(tab)).toEqual(["b"]);
    await tab.press("Retour : Agents");
    expect(tab.lines()).toContain("lead #42");
  });
});

describe("an agent that continues another run", () => {
  const FOLLOWS = "tri #43 Poursuit le run #41";
  const first = agentRun({
    id: "first",
    agent_name: "tri",
    packageId: "@acme/tri",
    runNumber: 41,
    status: "failed",
    error: "page introuvable",
  });
  const next = agentRun({
    id: "next",
    agent_name: "tri",
    packageId: "@acme/tri",
    runNumber: 43,
    ...continuing({ id: "first", packageId: "@acme/tri" }),
  });

  it("leads to it from its line, a control of its own, and from its page", async () => {
    api = { runs: [next, first] };
    const tab = await mountNode(<Panel />);
    expect(tab.lines()).toEqual(["tri #43", "tri #41"]);
    await tab.press(FOLLOWS);
    expect(tab.text()).toContain("page introuvable");

    await tab.press("Retour : Agents");
    await tab.press("tri #43");
    await tab.press(FOLLOWS);
    expect(tab.text()).toContain("page introuvable");
    await tab.press("Retour : tri #43");
    expect(tab.text()).not.toContain("page introuvable");
  });

  for (const [why, over, words] of [
    [
      "it was deleted",
      { previous_response_id: null, previous_run: null },
      "Poursuit un run supprimé",
    ],
    ["the reader may not read it", { previous_run: null }, "Poursuit un autre run"],
  ] as const) {
    it(`says in words alone that it continues one when ${why}`, async () => {
      api = { runs: [{ ...next, ...over }] };
      const tab = await mountNode(<Panel />);
      expect(tab.text()).toContain(words);
      expect(tab.names().join()).not.toContain("Poursuit");
    });
  }
});

describe("a large list of agents", () => {
  const named = (id: string, over: Partial<EnrichedRun> = {}) =>
    agentRun({ id, agent_name: id, packageId: `@acme/${id}`, runNumber: null, ...over });
  const launched = (count: number) => Array.from({ length: count }, (_, i) => named(`run_${i}`));
  const LAUNCHES = { chat_session_id: "chs_1", limit: 50 };
  const EVERY_LEVEL = { context_chat_session_id: "chs_1", limit: 50 };
  const { going, failed, all } = {
    going: i18n.t("chat:context.agents.filter.going"),
    failed: i18n.t("chat:context.agents.filter.failed"),
    all: i18n.t("chat:context.agents.filter.all"),
  };

  it("asks for the launches alone, fifty at a time, and counts them all", async () => {
    api = { runs: launched(65), total: 214 };
    const tab = await mountNode(<Panel />);
    expect(asked()).toEqual([LAUNCHES]);
    expect(tab.lines()).toHaveLength(50);
    expect(tab.text()).toContain("65 lancements");
    await tab.press(i18n.t("common:pagination.loadMore"));
    expect(asked()[1]).toEqual({ ...LAUNCHES, startingAfter: "run_49" });
    expect(tab.lines()).toEqual(api.runs.map(({ id }) => id));
  });

  it("searches every level, side by side, a sub-agent naming the one that launched it", async () => {
    const lead = named("lead", { sub_runs: makeSubRuns() });
    const origin_run = { ...lead, runNumber: 42 } as EnrichedRun["origin_run"];
    const commune = named("commune", { origin_run_id: "lead", root_run_id: "lead", origin_run });
    api = { runs: [lead, ...launched(11)], total: 214, matching: () => [commune, lead] };
    const tab = await mountNode(<Panel />);
    expect(tab.text()).not.toContain("dans lead");
    await tab.search(" com ");
    expect(asked().slice(1)).toEqual([{ ...EVERY_LEVEL, q: "com" }]);
    expect(tab.lines()).toEqual(["commune", "lead"]);
    expect(tab.text().split("dans lead")).toHaveLength(2);
    expect(tab.text()).not.toContain("lancements");
    expect(tab.elements().some(({ attributes }) => attributes.has("aria-expanded"))).toBe(false);
    expect(tab.elements().some(({ tagName }) => tagName === "H3")).toBe(false);
    await tab.search("");
    expect(tab.lines()).toHaveLength(12);
  });

  it("asks for each filter's statuses, with the search beside it, and says what found nothing", async () => {
    api = { runs: launched(11), matching: () => [] };
    const tab = await mountNode(<Panel />);
    await tab.press(going);
    expect(tab.text()).toContain("Aucun agent en cours.");
    await tab.press(failed);
    expect(tab.text()).toContain("Aucun agent en échec.");
    await tab.search("com");
    expect(asked().slice(1)).toEqual([
      { ...EVERY_LEVEL, status: ["pending", "running"] },
      { ...EVERY_LEVEL, status: ["failed", "timeout"] },
      { ...EVERY_LEVEL, status: ["failed", "timeout"], q: "com" },
    ]);
    await tab.press(all);
    expect(tab.text()).toContain("Aucun agent ne correspond à cette recherche.");
    // Of the next search, nothing is said before it answers.
    api.matching = () => new Promise(() => {});
    await tab.search("zzz");
    expect(tab.text()).not.toContain("Aucun agent");
    expect(tab.waits()).toBe(true);
  });

  it("keeps its rows while a search is on its way, as they were drawn, never while a filter is", async () => {
    let answer: (runs: EnrichedRun[]) => void = () => {};
    const matching = () => new Promise<EnrichedRun[]>((resolve) => (answer = resolve));
    api = { runs: [named("lead", { sub_runs: makeSubRuns() }), ...launched(10)], matching };
    const tab = await mountNode(<Panel />);
    const answered = async (runs: EnrichedRun[]) => {
      await act(async () => answer(runs));
      await tab.settled();
    };
    await tab.search("run");
    expect(tab.lines()).toHaveLength(11);
    expect(tab.text()).toContain("11 lancements");
    expect(tab.waits()).toBe(false);
    await answered([named("run_1")]);
    expect(tab.lines()).toEqual(["run_1"]);
    await tab.press(failed);
    expect(tab.lines()).toEqual([]);
    expect(tab.waits()).toBe(true);
    await answered([named("run_2")]);
    expect(tab.lines()).toEqual(["run_2"]);
  });

  it("keeps a line unfolded as its agent ends, and changes group", async () => {
    const lead = (over: Partial<EnrichedRun>) =>
      named("lead", { sub_runs: makeSubRuns(), ...over });
    api = {
      runs: [lead({ status: "running" }), ...launched(10)],
      tree: [named("commune", { origin_run_id: "lead", root_run_id: "lead" })],
    };
    const tab = await mountNode(<Panel />);
    await tab.press("Afficher les sous-agents de lead");
    expect(tab.lines().slice(0, 2)).toEqual(["lead", "commune"]);
    api.runs = [lead({ status: "success" }), ...launched(10)];
    const queryKey = ["get", "/api/orgs/{orgId}/runs"];
    await act(() => tab.queryClient.invalidateQueries({ queryKey }));
    await tab.settled();
    expect(tab.text()).not.toContain("en cours ·");
    expect(tab.lines().slice(0, 2)).toEqual(["lead", "commune"]);
  });

  it("starts anew for another conversation", async () => {
    let show: (id: string) => void = () => {};
    function Shown() {
      const [id, setId] = useState("chs_1");
      useEffect(() => {
        show = setId;
      }, []);
      return <ConversationAgents conversationId={id} dispatch={() => {}} />;
    }
    api = { runs: launched(11), matching: () => [] };
    const tab = await mountNode(<Shown />);
    await tab.press(failed);
    await act(async () => show("chs_2"));
    await tab.settled();
    expect(asked().slice(2)).toEqual([{ ...LAUNCHES, chat_session_id: "chs_2" }]);
    expect(tab.lines()).toHaveLength(11);
  });

  it("is drawn as a short one when its size could not be read", async () => {
    api = { runs: launched(12), total: null };
    const tab = await mountNode(<Panel />);
    expect(tab.lines()).toHaveLength(12);
    expect(tab.elements().some(({ tagName }) => tagName === "INPUT")).toBe(false);
  });
});

describe("the tab the panel opened on", () => {
  let show: (id: string | null) => void;
  function Tab() {
    const [id, setId] = useState<string | null>("chs_1");
    useEffect(() => {
      show = setId;
    }, []);
    return <p>{useConversationTabs(null, id).tab?.id ?? "…"}</p>;
  }
  /** The panel's content, drawn anew at each opening. */
  function Openings() {
    const [opening, setOpening] = useState(0);
    return (
      <>
        <Tab key={opening} />
        <button onClick={() => setOpening(opening + 1)}>Rouvrir</button>
      </>
    );
  }
  const files = [fileFixture({ name: "rapport.md" })];

  it("stays while the counts move, and is found anew at the next opening", async () => {
    api = { runs: [], files };
    const tab = await mountNode(<Openings />);
    expect(tab.text()).toBe("filesRouvrir");
    api = { runs: [agentRun({})], files };
    const queryKey = ["get", "/api/orgs/{orgId}/runs/summary"];
    await act(() => tab.queryClient.invalidateQueries({ queryKey }));
    await tab.settled();
    expect(tab.text()).toBe("filesRouvrir");
    await tab.press("Rouvrir");
    expect(tab.text()).toBe("agentsRouvrir");
  });

  it("stays when the first message saves the conversation, and is found anew for another one", async () => {
    api = { runs: [agentRun({})] };
    const tab = await mountNode(<Tab />);
    expect(tab.text()).toBe("agents");
    act(() => show(null));
    expect(tab.text()).toBe("conversation");
    setSessionAwaitingCreation("chs_2", true);
    act(() => show("chs_2"));
    act(() => setSessionAwaitingCreation("chs_2", false));
    await tab.settled();
    expect(tab.text()).toBe("conversation");
    act(() => show("chs_1"));
    expect(tab.text()).toBe("agents");
    // Picked from the list, not saved by a first message.
    act(() => show(null));
    act(() => show("chs_1"));
    expect(tab.text()).toBe("agents");
  });
});
