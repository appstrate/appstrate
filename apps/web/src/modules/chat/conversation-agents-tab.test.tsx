// SPDX-License-Identifier: Apache-2.0

/**
 * The Agents tab and its pages as their reader works them: mounted for real over a fake API, for
 * what a static render cannot reach, the branches unfolded, the pages opened, an agent's transcript,
 * the tab kept while counts move. What each line and each section says is in
 * `conversation-panel.test.tsx`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useEffect, useReducer, useState, type ReactNode } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage();

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const mounted = await import("../../test/mount-node.tsx");
const { fileFixture } = await import("../../test/render.tsx");
const { continuing, makeRun, makeRunsSummary, makeSubRuns } =
  await import("../../test/run-fixture.ts");
const { inPanel } = await import("../../test/panel-frame.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { ConversationAgents } = await import("./conversation-agents-tab.tsx");
const { ConversationAgentPage } = await import("./conversation-agent-page.tsx");
const { shownPage } = await import("../../components/side-panel/stacked-page.ts");
const { useConversationTabs } = await import("./use-conversation-tabs.ts");
const { setSessionAwaitingCreation } = await import("@appstrate/module-chat/session-creation");
const { INITIAL_CONVERSATION_SIDEBAR_STATE, conversationSidebarReducer } =
  await import("./conversation-sidebar-state.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents"]);

const CALLS = i18n.t("chat:context.agents.calls");

const agentRun = (over: Partial<EnrichedRun>) =>
  makeRun({ spaceId: "spc_a", root_run_id: null, origin_run_id: null, sub_runs: null, ...over });

const CALL: PublicTranscriptEntry = {
  id: "1",
  turn_id: "trn_1",
  kind: "message",
  role: "assistant",
  parts: [{ type: "tool_call", id: "call_1", name: "read_page", arguments: {} }],
};

type Query = Record<string, unknown>;

/** What the API answers: the runs launched, those below them, a transcript, the files produced. */
let api: {
  runs: EnrichedRun[];
  tree?: EnrichedRun[];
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
    if (path === "/api/orgs/{orgId}/files") return pageOf(api.files ?? [], query);
    if (path === "/api/orgs/{orgId}/runs") {
      if (query.root_run_id) return list(api.tree ?? []);
      return pageOf(query.chat_session_id ? api.runs : await api.matching!(query), query);
    }
    if (path === "/api/orgs/{orgId}/runs/summary") {
      const { total = api.runs.length } = api;
      if (total === null) throw new Error("boom");
      return makeRunsSummary({ total });
    }
    if (path === "/api/orgs/{orgId}/runs/{id}") {
      return [...api.runs, ...(api.tree ?? [])].find((run) => run.id === id);
    }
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

/** Mounts `node`, answered: what it draws, and what the reader does with it. */
async function mountNode(node: ReactNode) {
  const spaces = [testSpace("spc_a", ["chat:read", "runs:read", "files:read"])];
  const tab = await mounted.mountNode(container(), inPanel(node), spaces);
  unmount = tab.unmount;
  const settled = async () => {
    for (let turn = 0, idle = 0; idle < 5 && turn < 500; turn += 1) {
      await act(() => Bun.sleep(1));
      idle = tab.queryClient.isFetching() ? 0 : idle + 1;
    }
  };
  await settled();
  return {
    ...tab,
    settled,
    waits: () => tab.elements().some(({ attributes }) => attributes.get("aria-busy") === "true"),
    /** Types in the search field, and lets it pause. */
    search: async (value: string) => {
      await tab.type(value);
      await act(() => Bun.sleep(320));
      await settled();
    },
    /** The agents' lines, by name. */
    lines: () =>
      tab
        .buttons()
        .filter(({ attributes }) => attributes.has("aria-describedby"))
        .map(mounted.nameOf),
    press: async (label: string) => {
      await tab.press(label);
      await settled();
    },
  };
}

/** The tab, or the page of the agent open over it. */
function Panel({ agent }: { agent?: string }) {
  const [state, dispatch] = useReducer(
    conversationSidebarReducer,
    agent
      ? conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
          type: "open-page",
          page: { kind: "agent", id: agent },
        })
      : INITIAL_CONVERSATION_SIDEBAR_STATE,
  );
  const page = shownPage(state.pages);
  if (page?.kind !== "agent") {
    return <ConversationAgents conversationId="chs_1" dispatch={dispatch} />;
  }
  return (
    <ConversationAgentPage
      key={page.id}
      id={page.id}
      nav={{
        label: state.pages[state.pages.length - 1]?.back ?? "Agents",
        onClick: () => dispatch({ type: "back" }),
      }}
      missing={false}
      onShowInThread={() => {}}
      dispatch={dispatch}
    />
  );
}

describe("an agent's calls", () => {
  const open = async (over: Partial<EnrichedRun>, transcript?: (typeof api)["transcript"]) => {
    api = {
      runs: [agentRun({ id: "run_a", file_counts: { input: 0, output: 0 }, ...over })],
      transcript,
    };
    return mountNode(<Panel agent="run_a" />);
  };

  it("go while the agent does, the one without an answer in progress, and were cut once it is over", async () => {
    const shimmering = (tab: Awaited<ReturnType<typeof open>>) =>
      tab.elements().filter((node) => node.attributes.get("class")?.includes("shimmer-text"));
    const running = await open({ status: "running" }, () => page([CALL]));
    expect(running.text()).toContain(CALLS);
    expect(shimmering(running)).toHaveLength(1);
    unmount();
    expect(shimmering(await open({ status: "failed" }, () => page([CALL])))).toHaveLength(0);
  });

  it("name the one of an external tool, whose result is none of them", async () => {
    const [part] = CALL.parts;
    const answer = { type: "tool_call_response", id: "c_0", name: "pick_color", response: "Bleu" };
    const asks = { ...CALL, parts: [{ ...part, client: true }] };
    const opening = { ...CALL, id: "0", role: "tool", parts: [{ ...answer, is_error: false }] };
    const tab = await open({ status: "success" }, () =>
      page([opening, asks] as PublicTranscriptEntry[]),
    );
    expect(tab.text()).toContain(`${CALLS}1`);
    expect(tab.text()).toContain("Outil externe");
    expect(tab.text()).not.toContain("pick_color");
  });

  it("are the first five, then all of them in place", async () => {
    const parts = Array.from({ length: 7 }, (_, i) => ({
      type: "tool_call" as const,
      id: `call_${i}`,
      name: `read_page_${i}`,
      arguments: {},
    }));
    const tab = await open({}, () => page([{ ...CALL, parts }]));
    const shown = () => parts.filter(({ name }) => tab.text().includes(name)).length;
    expect(tab.text()).toContain(`${CALLS}7`);
    expect(shown()).toBe(5);
    await tab.press("Voir les 7 appels");
    expect(shown()).toBe(7);
    expect(tab.text()).not.toContain("Voir les 7 appels");
  });

  it("are followed live only while it goes", async () => {
    const streams: string[] = [];
    globalThis.fetch = ((url: string) => {
      streams.push(url);
      return new Promise(() => {});
    }) as unknown as typeof fetch;
    const followed = () => streams.filter((url) => url.includes("/realtime/transcript"));
    await open({ status: "success" }, () => page([CALL]));
    expect(followed()).toEqual([]);
    unmount();
    await open({ status: "running" }, () => page([CALL]));
    expect(followed()).toHaveLength(1);
  });

  it("are left unsaid when it made none, or its transcript is gone", async () => {
    for (const transcript of [() => page([]), () => null]) {
      const text = (await open({}, transcript)).text();
      expect(text).toContain("@acme/reporter #42");
      expect(text).not.toContain(CALLS);
      unmount();
    }
  });

  it("say a failed read", async () => {
    const tab = await open({}, () => {
      throw Object.assign(new Error("refused"), { status: 403 });
    });
    expect(tab.text()).toContain(CALLS);
    expect(tab.text()).toContain(i18n.t("common:btn.retry"));
  });
});

describe("an agent's files", () => {
  it("are those it produced, never one it was given", async () => {
    api = {
      runs: [agentRun({ id: "run_a" })],
      files: [
        fileFixture({ name: "rapport.md", runId: "run_a" }),
        fileFixture({ name: "source.csv", runId: "run_0" }),
      ],
    };
    const text = (await mountNode(<Panel agent="run_a" />)).text();
    expect(text).toContain("Fichiers1");
    expect(text).toContain("rapport.md");
    expect(text).not.toContain("source.csv");
  });

  it("are all within reach, a page at a time", async () => {
    const files = Array.from({ length: 130 }, (_, i) =>
      fileFixture({ name: `fiche-${i}.md`, runId: "run_a" }),
    );
    api = { runs: [agentRun({ id: "run_a", file_counts: { input: 0, output: 130 } })], files };
    const tab = await mountNode(<Panel agent="run_a" />);
    expect(tab.text()).toContain("Fichiers130");
    expect(tab.text()).toContain("100 chargés sur 130");
    expect(tab.text()).not.toContain("fiche-129.md");
    await tab.press(i18n.t("common:pagination.loadMore"));
    expect(tab.text()).toContain("fiche-129.md");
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
    expect(tab.lines()).toEqual(ids);
    expect(tab.text()).toContain("Sous-agents7");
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
    expect(tab.lines()).toEqual(ids);
    expect(asked().filter((query) => "root_run_id" in query)).toHaveLength(1);
    const single = (get.mock.calls as unknown[][]).filter(
      ([path]) => path === "/api/orgs/{orgId}/runs/{id}",
    );
    expect(single).toHaveLength(1);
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
    expect(tab.lines()).toEqual(["b"]);
    await tab.press("b");
    expect(tab.text()).toContain("page introuvable");
    await tab.press("Retour : a");
    expect(tab.lines()).toEqual(["b"]);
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
      expect(tab.buttons().map(mounted.nameOf).join()).not.toContain("Poursuit");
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
