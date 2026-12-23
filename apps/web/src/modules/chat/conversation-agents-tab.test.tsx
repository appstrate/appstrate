// SPDX-License-Identifier: Apache-2.0

/**
 * The Agents tab as its reader works it: mounted for real over a fake API, for what a static render
 * cannot reach, an open agent's transcript and the branches folded under it. What each line and
 * each section says is in `conversation-panel.test.tsx`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useReducer } from "react";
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

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { makeRun, makeSubRuns } = await import("../../test/run-fixture.ts");
const { memberSpaceClient, testSpace } = await import("../../test/space-context.ts");
const { ConversationAgents } = await import("./conversation-agents-tab.tsx");
const { INITIAL_CONVERSATION_SIDEBAR_STATE, conversationSidebarReducer, openAgent } =
  await import("./conversation-sidebar-state.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents"]);

const NO_CALL = i18n.t("chat:context.agents.noCall");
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
  const answer = (path: string, rootRunId: string | undefined) => {
    if (path === "/api/runs/{id}/transcript") return api.transcript ? api.transcript() : page([]);
    if (path === "/api/orgs/{orgId}/files") return list(api.files ?? []);
    if (path === "/api/orgs/{orgId}/runs") return list(rootRunId ? (api.tree ?? []) : api.runs);
    return path === "/api/runs/{id}" ? api.tree?.[0] : list([]);
  };
  get = spyOn(client, "GET").mockImplementation((async (
    path: string,
    { params }: { params: { query?: { root_run_id?: string } } },
  ) => ({
    data: answer(path, params.query?.root_run_id),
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

/** Mounts the tab on `id`, over the panel's own state. */
async function mount(id: string, above: string[] = []) {
  const at = container();
  const root = createRoot(at);
  const opened = conversationSidebarReducer(INITIAL_CONVERSATION_SIDEBAR_STATE, {
    type: "show-item",
    item: { kind: "run", id, above },
  });
  function Panel() {
    const [state, dispatch] = useReducer(conversationSidebarReducer, opened);
    return (
      <ConversationAgents
        conversationId="chs_1"
        active
        open={openAgent(state)}
        missing={false}
        dispatch={dispatch}
        onShowInThread={() => {}}
      />
    );
  }
  const queryClient = memberSpaceClient([
    testSpace("spc_a", ["chat:read", "runs:read", "files:read"]),
  ]);
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  const router = createMemoryRouter([{ path: "*", element: <Panel /> }], {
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
  for (let turn = 0, idle = 0; idle < 5 && turn < 500; turn += 1) {
    await act(() => Bun.sleep(1));
    idle = queryClient.isFetching() ? 0 : idle + 1;
  }
  const labelled = (label: string) =>
    elementsOf(at).find((node) => node.attributes.get("aria-label")?.startsWith(label));
  return {
    text: () => at.textContent ?? "",
    elements: () => elementsOf(at),
    expanded: (label: string) => labelled(label)?.attributes.get("aria-expanded"),
    /** What React runs on a click: the document above dispatches nothing. */
    press: async (label: string) => {
      const node = labelled(label)!;
      const props = node[Object.keys(node).find((key) => key.startsWith("__reactProps$"))!];
      await act(async () => {
        (props as { onClick: (event: object) => void }).onClick({});
        await Bun.sleep(1);
      });
    },
  };
}

describe("an open agent's calls", () => {
  const open = async (over: Partial<EnrichedRun>, transcript?: (typeof api)["transcript"]) => {
    api = {
      runs: [agentRun({ id: "run_a", file_counts: { input: 0, output: 0 }, ...over })],
      transcript,
    };
    return mount("run_a");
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

  it("are said to be none when the agent is known to have made none", async () => {
    expect((await open({ tool_call_count: 0 })).text()).toContain(NO_CALL);
  });

  it("are left unsaid when they were not recorded, or their transcript is gone", async () => {
    for (const [count, transcript] of [
      [null, () => page([])],
      [null, () => null],
      [0, () => null],
    ] as const) {
      const text = (await open({ tool_call_count: count }, transcript)).text();
      expect(text).toContain("1 agent@acme/reporter #42terminé");
      expect(text).not.toContain(NO_CALL);
      expect(text).not.toContain(CALLS);
      unmount();
    }
  });

  it("say a failed read, never beside « no call »", async () => {
    globalThis.fetch = (async () => new Response("{}", { status: 403 })) as unknown as typeof fetch;
    const tab = await open({ tool_call_count: 0 });
    expect(tab.text()).toContain(CALLS);
    expect(tab.text()).toContain(i18n.t("common:btn.retry"));
    expect(tab.text()).not.toContain(NO_CALL);
  });
});

describe("an open agent's files", () => {
  it("are those it produced, never one it was given", async () => {
    api = {
      runs: [agentRun({ id: "run_a" })],
      files: [
        fileFixture({ name: "rapport.md", runId: "run_a" }),
        fileFixture({ name: "source.csv", runId: "run_0" }),
      ],
    };
    const text = (await mount("run_a")).text();
    expect(text).toContain(i18n.t("chat:context.agents.files"));
    expect(text).toContain("rapport.md");
    expect(text).not.toContain("source.csv");
  });
});

describe("a branch folded by its chevron", () => {
  const branch = () => ({
    runs: [
      agentRun({
        id: "lead",
        agent_name: "lead",
        packageId: "@acme/lead",
        sub_runs: makeSubRuns(),
      }),
    ],
    tree: [
      agentRun({
        id: "child",
        agent_name: "child",
        packageId: "@acme/child",
        origin_run_id: "lead",
        root_run_id: "lead",
      }),
    ],
  });

  it("closes the agent open on it, which does not open again with it", async () => {
    api = branch();
    const tab = await mount("child", ["lead"]);
    expect(tab.expanded("child")).toBe("true");
    await tab.press("Sous-agents de lead");
    expect(tab.expanded("child")).toBeUndefined();
    await tab.press("Sous-agents de lead");
    expect(tab.expanded("child")).toBe("false");
  });

  it("leaves the agent above it open", async () => {
    api = branch();
    const tab = await mount("lead");
    await tab.press("Sous-agents de lead");
    expect(tab.expanded("child")).toBeUndefined();
    expect(tab.expanded("lead")).toBe("true");
  });
});
