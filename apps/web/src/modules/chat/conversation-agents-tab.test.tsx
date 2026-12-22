// SPDX-License-Identifier: Apache-2.0

/**
 * The Agents tab and its pages as their reader works them: mounted for real over a fake API, for
 * what a static render cannot reach, the branches unfolded, the pages opened, an agent's transcript,
 * the tab kept while counts move. What each line and each section says is in
 * `conversation-panel.test.tsx`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useEffect, useReducer, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { QueryClientProvider } from "@tanstack/react-query";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage();
// What a tooltip's trigger asks of its element, past what the plain document has.
type Elements = { Element?: unknown; HTMLElement?: unknown };
beforeAll(() => {
  const { HTMLElement: Element } = globalThis as Elements;
  Object.assign(globalThis, { Element });
  Object.assign(window, { Element });
});
afterAll(() => {
  delete (globalThis as Elements).Element;
});

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { makeRun, makeSubRuns } = await import("../../test/run-fixture.ts");
const { memberSpaceClient, testSpace } = await import("../../test/space-context.ts");
const { ConversationAgents } = await import("./conversation-agents-tab.tsx");
const { ConversationAgentPage } = await import("./conversation-agent-page.tsx");
const { useConversationTabs } = await import("./use-conversation-tabs.ts");
const { INITIAL_CONVERSATION_SIDEBAR_STATE, conversationSidebarReducer, shownPage } =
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

/** What the API answers: the runs launched, those below them, a transcript, the files produced. */
let api: {
  runs: EnrichedRun[];
  tree?: EnrichedRun[];
  transcript?: () => { data: PublicTranscriptEntry[]; hasMore: boolean } | null;
  files?: ReturnType<typeof fileFixture>[];
};
const page = (data: PublicTranscriptEntry[]) => ({ data, hasMore: false });
const list = (data: unknown[]) => ({ object: "list", data, total: data.length, hasMore: false });

let get: ReturnType<typeof spyOn>;
const realFetch = globalThis.fetch;
let unmount = () => {};
const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterAll(() => orgSlugStore.setState(slugs, true));
beforeEach(() => {
  // The transcript's stream stays open, silent.
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  const answer = (path: string, rootRunId: string | undefined, id: string | undefined) => {
    if (path === "/api/runs/{id}/transcript") return api.transcript ? api.transcript() : page([]);
    if (path === "/api/orgs/{orgId}/files") return list(api.files ?? []);
    if (path === "/api/orgs/{orgId}/runs") return list(rootRunId ? (api.tree ?? []) : api.runs);
    if (path === "/api/orgs/{orgId}/runs/summary") {
      return { object: "runs_summary", total: api.runs.length, active: 0, failed: 0, cost: null };
    }
    if (path === "/api/orgs/{orgId}/runs/{id}") {
      return [...api.runs, ...(api.tree ?? [])].find((run) => run.id === id);
    }
    return list([]);
  };
  get = spyOn(client, "GET").mockImplementation((async (
    path: string,
    { params }: { params: { path?: { id?: string }; query?: { root_run_id?: string } } },
  ) => ({
    data: answer(path, params.query?.root_run_id, params.path?.id),
    response: new Response(),
  })) as never);
});
afterEach(() => {
  unmount();
  unmount = () => {};
  get.mockRestore();
  globalThis.fetch = realFetch;
});

type Drawn = HTMLElement & Record<string, unknown> & { attributes: ReadonlyMap<string, string> };

/** Every element under `at`. */
function elementsOf(at: HTMLElement): Drawn[] {
  return [...(at.childNodes as unknown as Drawn[])].flatMap((node) =>
    node.nodeType === 1 ? [node, ...elementsOf(node)] : [],
  );
}

const CONVERSATION: { id: string | null; active: boolean } = { id: "chs_1", active: true };

/** Mounts `node`, answered: what it draws, and what the reader does with it. */
async function mountNode(node: ReactNode) {
  const at = container();
  const root = createRoot(at);
  const queryClient = memberSpaceClient([
    testSpace("spc_a", ["chat:read", "runs:read", "files:read"]),
  ]);
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  const router = createMemoryRouter([{ path: "*", element: node }], {
    initialEntries: ["/o/acme/s/spc_a/chat/chs_1"],
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <RouterProvider router={router} />
        </I18nextProvider>
      </QueryClientProvider>,
    ),
  );
  unmount = () => act(() => root.unmount());
  const settled = async () => {
    for (let turn = 0, idle = 0; idle < 5 && turn < 500; turn += 1) {
      await act(() => Bun.sleep(1));
      idle = queryClient.isFetching() ? 0 : idle + 1;
    }
  };
  await settled();
  const nameOf = (button: Drawn) => button.attributes.get("aria-label") ?? button.textContent ?? "";
  const buttons = () => elementsOf(at).filter(({ tagName }) => tagName === "BUTTON");
  return {
    queryClient,
    settled,
    text: () => at.textContent ?? "",
    elements: () => elementsOf(at),
    /** The agents' lines, by name. */
    lines: () =>
      buttons()
        .filter(({ attributes }) => attributes.has("aria-describedby"))
        .map(nameOf),
    /** What React runs on a click: the document above dispatches nothing. */
    press: async (label: string) => {
      const button = buttons().find((candidate) => nameOf(candidate).startsWith(label))!;
      const props = button[Object.keys(button).find((key) => key.startsWith("__reactProps$"))!];
      await act(async () => (props as { onClick: (event: object) => void }).onClick({}));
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
  const page = shownPage(state);
  if (page?.kind !== "agent") {
    return <ConversationAgents conversationId="chs_1" active dispatch={dispatch} />;
  }
  return (
    <ConversationAgentPage
      key={page.id}
      id={page.id}
      active
      nav={{
        back: {
          label: state.pages[state.pages.length - 1]?.back ?? "Agents",
          onClick: () => dispatch({ type: "back" }),
        },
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

  it("are left unsaid when it made none, or its transcript is gone", async () => {
    for (const transcript of [() => page([]), () => null]) {
      const text = (await open({}, transcript)).text();
      expect(text).toContain("@acme/reporter #42");
      expect(text).not.toContain(CALLS);
      unmount();
    }
  });

  it("say a failed read", async () => {
    globalThis.fetch = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
    const tab = await open({});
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
    expect(tab.lines()).toEqual(["lead #42"]);
    await tab.press(`${UNFOLD}lead`);
    expect(tab.lines()).toEqual(["lead #42", ...ids.slice(0, 5)]);
    await tab.press("Voir les 7 sous-agents");
    expect(tab.lines()).toEqual(ids);
    expect(tab.text()).toContain("Sous-agents7");
  });

  it("reads its tree once unfolded, and folds back", async () => {
    api = branch([child("a")]);
    const tab = await mountNode(<Panel />);
    const treeReads = () =>
      (get.mock.calls as unknown as [string, { params: { query?: object } }][]).filter(
        ([, { params }]) => "root_run_id" in (params.query ?? {}),
      ).length;
    expect(treeReads()).toBe(0);
    await tab.press(`${UNFOLD}lead`);
    expect(treeReads()).toBe(1);
    await tab.press(`${UNFOLD}lead`);
    expect(tab.lines()).toEqual(["lead #42"]);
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

describe("the tab the panel opened on", () => {
  let show: (next: typeof CONVERSATION) => void;
  function Tab() {
    const [{ id, active }, setShown] = useState(CONVERSATION);
    useEffect(() => {
      show = setShown;
    }, []);
    return <p>{useConversationTabs(null, id, active).tab?.id ?? "…"}</p>;
  }
  const files = [fileFixture({ name: "rapport.md" })];

  it("stays while the counts move, and is found anew at the next opening", async () => {
    api = { runs: [], files };
    const tab = await mountNode(<Tab />);
    expect(tab.text()).toBe("files");
    api = { runs: [agentRun({})], files };
    const queryKey = ["get", "/api/orgs/{orgId}/runs/summary"];
    await act(() => tab.queryClient.invalidateQueries({ queryKey }));
    await tab.settled();
    expect(tab.text()).toBe("files");
    // Closing, it stays drawn on its way out.
    act(() => show({ id: "chs_1", active: false }));
    expect(tab.text()).toBe("files");
    act(() => show({ id: "chs_1", active: true }));
    expect(tab.text()).toBe("agents");
  });

  it("stays when the first message saves the conversation, and is found anew for another one", async () => {
    api = { runs: [agentRun({})] };
    const tab = await mountNode(<Tab />);
    expect(tab.text()).toBe("agents");
    act(() => show({ id: null, active: true }));
    expect(tab.text()).toBe("conversation");
    act(() => show({ id: "chs_2", active: true }));
    await tab.settled();
    expect(tab.text()).toBe("conversation");
    act(() => show({ id: "chs_1", active: true }));
    expect(tab.text()).toBe("agents");
  });
});
