// SPDX-License-Identifier: Apache-2.0

/**
 * The Trace of a conversation and the page of one of its calls, as its reader works them. What a run's
 * Trace does with the same lines is in `run-trace.test.tsx`; an agent's, in
 * `conversation-agents-tab.test.tsx`.
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useReducer } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { ConversationSidebarAction } from "./conversation-sidebar-state.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
});

const { createChatThread } = await import("@appstrate/module-chat/chat-thread");
const { publishLiveConversation, withdrawLiveConversation } =
  await import("@appstrate/module-chat/live-conversation");
const { ToolCallLine } = await import("@appstrate/ui/transcript/tool-call-line");
const { CopyButton } = await import("@appstrate/ui/components/copy-button");
const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { formatDateField } = await import("../../lib/format-date.ts");
const { formatDuration } = await import("../../lib/format-duration.ts");
const { entriesOf, storedConversation, toolPart, TRANSCRIPT_KEY, withLiveConversation } =
  await import("../../test/conversation-fixture.ts");
const { CALL } = await import("../../test/integration-call-fixture.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { mountPanel } = await import("../../test/mount-panel.tsx");
const { inPanel } = await import("../../test/panel-frame.tsx");
const { makeRun, STARTED_AT } = await import("../../test/run-fixture.ts");
const { failRead, memberSpaceClient, renderInSpace, testSpace } =
  await import("../../test/space-context.ts");
const { PanelWideProvider } = await import("../../components/side-panel/panel-frame.ts");
const { TraceView } = await import("../../components/run-detail/trace-view.tsx");
const { ThreadScroller } = await import("../../components/run-thread/thread-scroller.tsx");
const { ConversationContext } = await import("./conversation-sidebar.tsx");
const { INITIAL_CONVERSATION_SIDEBAR_STATE, conversationSidebarReducer } =
  await import("./conversation-sidebar-state.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents"]);

const RUNS = "/api/orgs/{orgId}/runs";
const RECEIVED = i18n.t("chat:transcript.role.toAssistant");
const GRANTS = ["chat:read", "runs:read", "files:read", "agents:read"];
// None is the reader's own, as under a role preview: a page waits for no space.
const SPACES = [testSpace("spc_a", GRANTS), testSpace("spc_b", GRANTS)];

type Turns = Parameters<typeof storedConversation>[1];

/** The run that wrote reply `i`. */
const wrote = (i: number, over: Partial<EnrichedRun> = {}) =>
  makeRun({
    id: `trn_${i}`,
    packageId: "@acme/assistant-1",
    spaceId: "spc_a",
    duration: (i + 1) * 1000,
    ...over,
  });

/** An agent the first reply launched. */
const launched = (over: Partial<EnrichedRun>) =>
  makeRun({ spaceId: "spc_a", origin_run_id: "trn_0", root_run_id: "trn_0", ...over });

/** The conversation as it is stored, the runs it names read when given. */
function conversation(turns: Turns, runs?: EnrichedRun[], spaces = SPACES): QueryClient {
  const queryClient = storedConversation(memberSpaceClient(spaces), turns);
  queryClient.setDefaultOptions({
    queries: { retry: false, staleTime: Infinity, retryOnMount: false },
  });
  if (runs) {
    const path = { orgId: "org_1" };
    const id = [...new Set([...turns.map((_, i) => `trn_${i}`), ...runs.map((run) => run.id)])];
    queryClient.setQueryData(["get", RUNS, "named", { params: { path, query: { id } } }], runs);
    for (const run of runs) {
      const at = { params: { path: { ...path, id: run.id } } };
      queryClient.setQueryData(["get", `${RUNS}/{id}`, at], run);
    }
  }
  return queryClient;
}
const launch = (id: string, runId: string) =>
  toolPart(id, {
    name: "start_run",
    args: { scope: "@acme", name: "bot" },
    response: { id: runId, object: "run", status: "success", packageId: "@acme/bot" },
  });

const ON_TRACE: ConversationSidebarAction = { type: "select-tab", tab: "trace" };
/** On the page of the line `id`: the first call of the first turn is "2:1". */
const line = (id: string): ConversationSidebarAction => ({
  type: "open-page",
  page: { kind: "line", runId: null, id },
});
const stateAfter = (actions: ConversationSidebarAction[]) =>
  actions.reduce(conversationSidebarReducer, INITIAL_CONVERSATION_SIDEBAR_STATE);

const drawn = (
  queryClient: QueryClient,
  actions: ConversationSidebarAction[] = [ON_TRACE],
  id: string | null = "chs_1",
) =>
  renderInSpace(
    inPanel(
      <ConversationContext conversationId={id} state={stateAfter(actions)} dispatch={() => {}} />,
    ),
    { queryClient, spanning: false },
  );
/** What the panel says after `actions`, its markup left out, on one line. */
function said(queryClient: QueryClient, actions = [ON_TRACE], id: string | null = "chs_1") {
  const html = drawn(queryClient, actions, id);
  const shown = html.slice(html.lastIndexOf('role="tabpanel"'));
  return (actions.length > 1 ? html : shown)
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");
}

const { mount, unmount, spies } = inAcme(container);
let get: ReturnType<typeof spyOn>;
beforeEach(() => {
  get = spyOn(client, "GET").mockImplementation(async () => {
    throw new Error("unread");
  });
  spies.push(get);
});

/** The panel on `queryClient`, after `actions`. */
async function open(queryClient: QueryClient, actions = [ON_TRACE], wide = false) {
  function Panel() {
    const [state, dispatch] = useReducer(conversationSidebarReducer, stateAfter(actions));
    return <ConversationContext conversationId="chs_1" state={state} dispatch={dispatch} />;
  }
  const panel = await mountPanel(
    mount,
    <QueryClientProvider client={queryClient}>
      <PanelWideProvider value={wide}>
        <Panel />
      </PanelWideProvider>
    </QueryClientProvider>,
    SPACES,
  );
  return {
    ...panel,
    lines: () => panel.elements().flatMap(({ attributes }) => attributes.get("data-item-id") ?? []),
    /** « 2 / 3 », as it is named. */
    position: () =>
      panel
        .elements()
        .flatMap(
          ({ attributes }) => attributes.get("aria-label")?.match(/^Ligne (\d.*)$/)?.[1] ?? [],
        )[0],
    links: () =>
      panel.propsOf(CopyButton).flatMap((props) => ("getValue" in props ? props.getValue!() : [])),
  };
}

/** The lines drawn as the one read. */
const marked = (panel: Awaited<ReturnType<typeof open>>) =>
  panel
    .elements()
    .filter(({ attributes }) => attributes.has("data-item-id") && attributes.has("aria-current"))
    .map(({ attributes }) => attributes.get("data-item-id"));

describe("the Trace of a conversation", () => {
  const TURNS: Turns = [
    { asked: "Fais\nun inventaire", calls: [toolPart("a"), toolPart("b", { state: "failed" })] },
    { asked: "Refais-le", calls: [toolPart("c")] },
  ];

  it("draws each reply under its heading, in the order of the thread", async () => {
    const panel = await open(conversation(TURNS, [wrote(0), wrote(1)]));
    const text = panel.text();
    const headings = panel.elements().filter(({ tagName }) => tagName === "H3");
    expect(headings.map((heading) => heading.parentNode!.textContent)).toEqual([
      `Réponse 1Fais un inventaire${formatDuration(1000)}`,
      `Réponse 2Refais-le${formatDuration(2000)}`,
    ]);
    // What was asked is the first line of each, read on its page; its answer reads whole.
    expect(text.split(RECEIVED)).toHaveLength(3);
    expect(text).not.toContain("Fais\nun inventaire");
    const calls = panel.propsOf(ToolCallLine).map(({ item }) => item.id);
    expect(calls).toEqual(["2:1", "2:2", "6:1"]);
  });

  it("keeps the headings of the replies a search finds something in", async () => {
    const panel = await open(conversation(TURNS));
    const headings = () =>
      panel
        .elements()
        .filter(({ tagName }) => tagName === "H3")
        .map(({ textContent }) => textContent);
    await panel.search("boom");
    expect(headings()).toEqual(["Réponse 1"]);
    expect(panel.lines()).toEqual(["2:2"]);
    await panel.search("");
    expect(headings()).toEqual(["Réponse 1", "Réponse 2"]);
  });

  it("opens a line as a page, one leading to the next through every reply", async () => {
    const panel = await open(conversation(TURNS, [wrote(0), wrote(1)]));
    const all = panel.lines();
    await panel.press(RECEIVED);
    expect(panel.text()).toContain("Fais\nun inventaire");
    expect(panel.position()).toBe(`1 sur ${all.length}`);
    expect(panel.text()).toContain("Réponse 1");
    // A message is no call of the thread.
    expect(panel.names()).not.toContain(i18n.t("chat:context.showInThread"));
    for (let at = 0; at < all.indexOf("6:1"); at += 1) await panel.press("Ligne suivante");
    expect(panel.position()).toBe(`${all.indexOf("6:1") + 1} sur ${all.length}`);
    expect(panel.text()).toContain("Réponse 2");
    await panel.press("Retour : Trace");
    expect(marked(panel)).toEqual(["6:1"]);
    // However fast its reader goes back.
    await panel.pressAtOnce(RECEIVED, "Ligne suivante", "Retour : Trace");
    expect(marked(panel)).toEqual([all[1]]);
  });

  it("opens each of two calls that bear the same id on its own page", async () => {
    const turn = (asked: string, marker: string) => ({
      asked,
      calls: [toolPart("call_1", { args: { marker }, response: { found: `${marker} found` } })],
    });
    const twice = [turn("first", "ONLY_FIRST"), turn("second", "ONLY_SECOND")];
    // As a page over the list, then beside it.
    for (const wide of [false, true]) {
      const panel = await open(conversation(twice, [wrote(0), wrote(1)]), [ON_TRACE], wide);
      const all = panel.lines();
      const [first, second] = [all.indexOf("2:1"), all.indexOf("6:1")];
      const calls = panel.propsOf(ToolCallLine);
      expect(calls).toHaveLength(2);
      await act(async () => calls[1]!.onOpen!());
      expect(panel.text()).toContain("ONLY_SECOND found");
      expect(panel.text()).not.toContain("ONLY_FIRST");
      expect(panel.position()).toBe(`${second + 1} sur ${all.length}`);
      // Looked for in the thread, it is the second too.
      const looked: string[] = [];
      const thread = { querySelector: (selector: string) => void looked.push(selector) };
      const query = spyOn(document, "querySelector").mockImplementation((selector: string) =>
        selector === "[data-chat-thread]" ? thread : null,
      );
      await panel.press(i18n.t("chat:context.showInThread"));
      query.mockRestore();
      expect(looked).toEqual(['[data-thread-item-id="6:1"]']);
      for (let at = second; at > first; at -= 1) await panel.press("Ligne précédente");
      expect(panel.text()).toContain("ONLY_FIRST found");
      expect(panel.text()).not.toContain("ONLY_SECOND");
      expect(panel.position()).toBe(`${first + 1} sur ${all.length}`);
      for (let at = first; at < second; at += 1) await panel.press("Ligne suivante");
      expect(panel.text()).toContain("ONLY_SECOND found");
      expect(marked(panel)).toEqual(wide ? ["6:1"] : []);
      unmount();
    }
  });

  it("reads its active line at its right in a wide panel, from the last reply's first", async () => {
    const panel = await open(conversation(TURNS, [wrote(0), wrote(1)]), [ON_TRACE], true);
    const all = panel.lines();
    // What was asked, first under the heading.
    const asked = all.indexOf("2:2") + 1;
    expect(panel.position()).toBe(`${asked + 1} sur ${all.length}`);
    expect(panel.text()).toContain("Réponse 2 · ");
    for (let at = asked; at < all.indexOf("6:1"); at += 1) await panel.press("Ligne suivante");
    expect(panel.names()).not.toContain("Retour : Trace");
    expect(panel.names()).toContain(i18n.t("chat:context.showInThread"));
    expect(panel.lines()).toEqual(all);
    expect(marked(panel)).toEqual(["6:1"]);
  });

  it("opens at the head of the last reply, or of the one asked for", async () => {
    const opened = async (actions: ConversationSidebarAction[]) => {
      const panel = await open(conversation(TURNS), actions);
      const { runId, start } = panel.propsOf(ThreadScroller)[0]!;
      const groups = panel
        .elements()
        .flatMap(({ attributes }) => attributes.get("id")?.match(/^part-(.*)$/)?.[1] ?? []);
      unmount();
      return { runId, start, groups };
    };
    const { groups, ...last } = await opened([ON_TRACE]);
    expect(groups).toHaveLength(2);
    expect(last).toEqual({ runId: groups[1]!, start: "head" });
    const asked = await opened([{ type: "open-trace", reply: groups[0]! }]);
    expect(asked).toEqual({ runId: groups[0]!, start: "head", groups });
  });

  it("names the space of each call once they acted in several", async () => {
    const names = async (...ids: string[]) => {
      const calls = ids.map((spaceId, i) => toolPart(`${i}`, { spaceId }));
      const panel = await open(conversation([{ calls }]));
      const text = panel.text();
      unmount();
      return SPACES.map(({ name }) => text.split(name).length - 1);
    };
    expect(await names("spc_a", "spc_a")).toEqual([0, 0]);
    const [first, second] = await names("spc_a", "spc_b", "spc_b");
    expect(second).toBe(2 * first!);
    expect(first).toBeGreaterThan(0);
  });

  it("draws an agent it launched on one line, which opens the agent's page", async () => {
    const run = launched({
      id: "run_1",
      agent_name: "Relire le plan",
      status: "failed",
      tool_call_count: 6,
      duration: 4200,
    });
    const panel = await open(conversation([{ calls: [launch("run", "run_1")] }], [wrote(0), run]));
    expect(panel.text()).toContain("Relire le plan");
    expect(panel.text()).toContain(`6 appels · ${formatDuration(4200)}`);
    expect(
      panel.elements().some(({ attributes }) => attributes.get("aria-label") === "échoué"),
    ).toBe(true);
    await panel.press("Relire le plan");
    expect(panel.names()).toContain("Retour : Trace");
    expect(panel.names()).toContain(i18n.t("agents:run.tabOverview"));
  });

  it("draws the call itself of an agent the reader cannot read, once the others are", async () => {
    const turns: Turns = [{ calls: [launch("a", "run_1"), launch("b", "run_2")] }];
    const queryClient = conversation(turns);
    expect(drawn(queryClient)).not.toContain("@acme/bot");
    // `run_2` is not among those that came.
    get.mockImplementation(async () => ({
      data: { data: [wrote(0), launched({ id: "run_1", agent_name: "Relire le plan" })] },
    }));
    const panel = await open(queryClient);
    await panel.settle();
    expect(panel.text()).toContain("Relire le plan");
    expect(panel.text()).toContain("@acme/bot");
  });

  it("follows the open chat: the turn in flight is in it, its call in progress", () => {
    withLiveConversation([{}, { calls: [toolPart("x", { state: "unanswered" })] }], () => {
      const html = drawn(memberSpaceClient(SPACES));
      expect(html).toContain("Réponse 2");
      expect(html).toContain("shimmer-text");
    });
  });

  it("opens at the end of the reply being written, those before it left as they are", async () => {
    const calls = ["b", "c"].map((id) => toolPart(id));
    const entries = entriesOf([{ calls: [toolPart("a")] }, { calls }], { open: true });
    const thread = createChatThread();
    const write = (count: number) => {
      const held = { entries: entries.slice(0, count), live: [], pending: [], running: true };
      publishLiveConversation("chs_1", { messages: thread(held), whole: true });
    };
    write(entries.length - 1);
    try {
      const panel = await open(memberSpaceClient(SPACES));
      expect(panel.propsOf(ThreadScroller)[0]!.start).toBe("end");
      const [first, second] = panel.propsOf(ToolCallLine);
      await act(async () => write(entries.length));
      const lines = panel.propsOf(ToolCallLine);
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe(first);
      expect(lines[1]).not.toBe(second!);
    } finally {
      unmount();
      withdrawLiveConversation("chs_1");
    }
  });

  it("is exported with what each reply answers, once the conversation is read whole", async () => {
    const exported = async (queryClient: QueryClient) => {
      const panel = await open(queryClient);
      const held = panel.propsOf(TraceView)[0]!.exported;
      unmount();
      return held;
    };
    const entries = entriesOf(TURNS);
    const [asked, ...recorded] = entries.filter((entry) => entry.turn_id === "trn_0");
    const { filename, content } = (await exported(conversation(TURNS)))!();
    expect(filename).toBe("conversation-chs_1-transcript.json");
    expect(content).toMatchObject({
      conversationId: "chs_1",
      replies: [
        { runId: "trn_0", asked: (asked as { parts: unknown }).parts, entries: recorded },
        { runId: "trn_1" },
      ],
    });
    const messages = createChatThread()({ entries, live: [], pending: [], running: false });
    publishLiveConversation("chs_1", { messages, whole: false });
    try {
      expect(await exported(memberSpaceClient(SPACES))).toBeNull();
    } finally {
      withdrawLiveConversation("chs_1");
    }
  });

  it("says a conversation not saved, one without a reply, and a read that failed", () => {
    expect(said(memberSpaceClient(SPACES), [ON_TRACE], null)).toContain(
      i18n.t("chat:context.unsaved"),
    );
    expect(said(conversation([]))).toContain(i18n.t("chat:context.trace.empty"));
    const failed = memberSpaceClient(SPACES);
    failed.setDefaultOptions({ queries: { retryOnMount: false } });
    failRead(failed, TRANSCRIPT_KEY);
    expect(said(failed)).toContain(i18n.t("common:error.generic"));
  });
});

describe("the page of a call of the assistant", () => {
  const page = (id: string, turns: Turns, runs?: EnrichedRun[]) =>
    said(conversation(turns, runs), [ON_TRACE, line(id)]);

  it("is placed by its reply, its date and its duration, over what it was given and answered", () => {
    const turns: Turns = [{}, { calls: [toolPart("a", { durationMs: 2500 })] }];
    const text = page("5:1", turns, [wrote(0), wrote(1)]);
    const lasted = formatDuration(2500).replace(/\s+/g, " ");
    expect(text).toContain(`Réponse 2 · ${formatDateField(STARTED_AT)} · ${lasted} `);
    expect(text).toContain(i18n.t("chat:tool.detail.input"));
    expect(text).toContain(i18n.t("agents:log.copyEntry"));
    expect(text).not.toContain(i18n.t("chat:context.trace.notInThread"));
    expect(text).not.toContain(i18n.t("chat:context.trace.agent"));
    // Its reply's run unread, the rest is said.
    expect(page("5:1", turns)).toContain(`Réponse 2 · ${lasted} `);
  });

  it("copies its address in the Trace of the run that made it, while its agent exists", async () => {
    const turns: Turns = [{}, { calls: [toolPart("a")] }];
    const links = async (runs?: EnrichedRun[]) => {
      const panel = await open(conversation(turns, runs), [ON_TRACE, line("5:1")]);
      const copied = panel.links();
      unmount();
      return copied;
    };
    // The assistant's message of the second turn is the fifth entry.
    expect(await links([wrote(0), wrote(1)])).toEqual([
      "http://localhost/o/acme/s/spc_a/agents/@acme/assistant-1/runs/trn_1?entry=5%3A1#trace",
    ]);
    expect(await links([wrote(0), wrote(1, { packageId: null })])).toEqual([]);
    expect(await links()).toEqual([]);
  });

  it("says why a call failed, that one was cut before its answer, and nothing yet of one that runs", () => {
    expect(page("2:1", [{ calls: [toolPart("x", { state: "failed" })] }])).toContain("boom");
    const cut = i18n.t("chat:transcript.tool.interrupted");
    const unanswered = [{ calls: [toolPart("x", { state: "unanswered" })] }];
    expect(page("2:1", unanswered)).toContain(cut);
    withLiveConversation(unanswered, () => {
      const text = said(memberSpaceClient(SPACES), [ON_TRACE, line("2:1")]);
      expect(text).toContain("Réponse 1");
      expect(text).not.toContain(cut);
    });
  });

  it("leads to its line in the thread, and says when there is none", async () => {
    const queryClient = conversation([{ calls: [toolPart("a")] }]);
    const panel = await open(queryClient, [ON_TRACE, line("2:1")]);
    expect(panel.text()).not.toContain(i18n.t("chat:context.trace.notInThread"));
    // The plain document holds no thread.
    await panel.press(i18n.t("chat:context.showInThread"));
    expect(panel.text()).toContain(i18n.t("chat:context.trace.notInThread"));
  });

  it("reads the integration calls it made in the space of its reply's run, once known", async () => {
    const reads = async (runs?: EnrichedRun[]) => {
      const grants = [...GRANTS, "integrations:configure"];
      const queryClient = conversation([{ calls: [toolPart("a")] }], runs, [
        testSpace("spc_a", grants),
        testSpace("spc_b", grants),
      ]);
      const panel = await open(queryClient, [ON_TRACE, line("2:1")]);
      expect(panel.text()).toContain("Réponse 1");
      unmount();
      return (get.mock.calls as unknown as [string, { params: { header: object } }][])
        .filter(([path]) => path === "/api/integrations/calls")
        .map(([, { params }]) => params.header);
    };
    expect(await reads()).toEqual([]);
    expect(await reads([wrote(0, { spaceId: "spc_b" })])).toEqual([
      { "X-Org-Id": "org_1", "X-Space-Id": "spc_b" },
    ]);
  });

  it("reads what each of two actions of one id sent as its page opens, once", async () => {
    const sent = (id: number, tool_name: string, connection_label: string) => ({
      ...CALL,
      ...{ id, tool_name, connection_label },
    });
    const recorded = [sent(1, "list_deals", "Compte ventes")];
    const asked: string[] = [];
    get.mockImplementation(async (path: string) => {
      asked.push(path);
      if (path !== "/api/integrations/calls") throw new Error("unread");
      return {
        data: { object: "list", data: [...recorded], hasMore: false },
        response: new Response(),
      };
    });
    const calls = ["list_deals", "get_me"].map((tool) =>
      toolPart("call_1", { name: `acme_crm__${tool}` }),
    );
    const spaces = [testSpace("spc_a", [...GRANTS, "integrations:configure"])];
    const panel = await open(conversation([{ calls }], [wrote(0)], spaces), [
      ON_TRACE,
      line("2:1"),
    ]);
    const reads = () => asked.filter((path) => path === "/api/integrations/calls").length;
    expect(panel.text()).toContain("Compte ventes");
    expect(reads()).toBe(1);
    recorded.unshift(sent(2, "get_me", "Compte moi"));
    await panel.press("Ligne suivante");
    expect(panel.text()).toContain("Compte moi");
    expect(panel.text()).not.toContain("Compte ventes");
    expect(reads()).toBe(2);
  });

  it("says a call the conversation does not hold", async () => {
    const panel = await open(conversation([{ calls: [toolPart("a")] }]), [ON_TRACE, line("gone")]);
    expect(panel.text()).toContain(i18n.t("agents:log.unknownLine"));
    expect(panel.names()).not.toContain(i18n.t("chat:context.showInThread"));
  });

  it("holds the agent it launched, as the list draws it", async () => {
    const runs = [wrote(0), launched({ id: "run_1", agent_name: "Relire le plan" })];
    const queryClient = conversation([{ calls: [launch("run", "run_1")] }], runs);
    const panel = await open(queryClient, [ON_TRACE, line("2:1")]);
    expect(panel.text()).toContain(i18n.t("chat:context.trace.agent"));
    await panel.press("Relire le plan");
    expect(panel.names()).toContain(i18n.t("agents:run.tabOverview"));
    // Its way back names the page of the call.
    expect(panel.names()).toContain(`Retour : ${i18n.t("chat:tool.name.start_run")} · @acme/bot`);
  });
});
