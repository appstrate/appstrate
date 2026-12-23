// SPDX-License-Identifier: Apache-2.0

/**
 * The Files tab mounted over a fake API that filters as the server does: what it asks for, what each
 * line says of its file, the toolbar past ten files, and which rows stay while another read is on
 * its way.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Activity, act, useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage();

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { formatBytes } = await import("../../lib/format-bytes.ts");
const { formatDateField } = await import("../../lib/format-date.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { createChatSessionInvalidator } = await import("../../hooks/use-global-run-sync.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { ConversationFileRow } = await import("./conversation-file-row.tsx");
const { ConversationFiles } = await import("./conversation-files-tab.tsx");
const { useReplyFiles } = await import("./use-conversation-lists.ts");
const { useConversationTabs } = await import("./use-conversation-tabs.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents"]);

const FILES = "/api/orgs/{orgId}/files";
const SEARCH = "Rechercher un fichier";
const TODAY = "Aujourd’hui";
type File = ReturnType<typeof fileFixture>;
type Query = Record<string, string | number | undefined>;

const now = new Date().toISOString();
const produced = (name: string, over: Partial<File> = {}) =>
  fileFixture({ name, spaceId: "spc_a", agent_name: "Rédacteur", createdAt: now, ...over });
const attached = (name: string, over: Partial<File> = {}) =>
  produced(name, { purpose: "user_upload", packageId: null, agent_name: null, ...over });
const many = (count: number, prefix = "note") =>
  Array.from({ length: count }, (_, i) => produced(`${prefix}-${i}.md`));

/** The files of each conversation, newest first. */
let api: Record<string, File[]>;
let agents: { id: string; display_name: string }[];
/** While set, a read it holds waits. */
let hold: { holds: (query: Query) => boolean; until: Promise<unknown> } | null;
let get: ReturnType<typeof spyOn>;
let unmount = () => {};
const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterAll(() => orgSlugStore.setState(slugs, true));
beforeEach(() => {
  agents = [];
  hold = null;
  get = spyOn(client, "GET").mockImplementation((async (
    path: string,
    { params }: { params: { query?: Query } },
  ) => {
    const response = new Response();
    if (path === "/api/orgs/{orgId}/agents") {
      return { data: { object: "list", data: agents, hasMore: false }, response };
    }
    if (path !== FILES) return { data: { object: "list", data: [] }, response };
    const query = params.query ?? {};
    if (hold?.holds(query)) await hold.until;
    const kept = (api[String(query.context_chat_session_id)] ?? []).filter(
      (file) =>
        (!query.purpose || file.purpose === query.purpose) &&
        (!query.q || file.name.includes(String(query.q))),
    );
    const from = query.startingAfter
      ? kept.findIndex(({ id }) => id === query.startingAfter) + 1
      : 0;
    const to = from + Number(query.limit);
    const data = structuredClone(kept.slice(from, to));
    return {
      data: { object: "list", data, total: kept.length, hasMore: to < kept.length },
      response,
    };
  }) as never);
});
afterEach(() => {
  unmount();
  unmount = () => {};
  get.mockRestore();
});

/** The queries sent to the files list, what is not set left out. */
const asked = () =>
  get.mock.calls
    .filter(([path]: unknown[]) => path === FILES)
    .map(([, init]: unknown[]) => {
      const { params } = init as { params: { path: unknown; query: Query } };
      expect(params.path).toEqual({ orgId: "org_1" });
      return JSON.parse(JSON.stringify(params.query)) as Query;
    });
const WHOLE = { context_chat_session_id: "chs_1", limit: 100 };

type Drawn = HTMLElement & Record<string, unknown> & { attributes: ReadonlyMap<string, string> };

function elementsOf(at: HTMLElement): Drawn[] {
  return [...(at.childNodes as unknown as Drawn[])].flatMap((node) =>
    node.nodeType === 1 ? [node, ...elementsOf(node)] : [],
  );
}

/** The tab beside what else reads the list: the replies and the tabs' counts. */
function Panel({ onMount }: { onMount: (setView: Dispatch<SetStateAction<View>>) => void }) {
  const [view, setView] = useState<View>({ conversationId: "chs_1", active: true, covered: false });
  useEffect(() => onMount(setView), [onMount]);
  const files = useReplyFiles(view.conversationId, view.active);
  const { tabs } = useConversationTabs("files", view.conversationId, view.active);
  return (
    <>
      <output>{`replies:${files?.length} count:${tabs.find(({ id }) => id === "files")?.count}`}</output>
      <Activity mode={view.covered ? "hidden" : "visible"}>
        <main>
          <ConversationFiles
            conversationId={view.conversationId}
            active={view.active}
            dispatch={() => {}}
          />
        </main>
      </Activity>
    </>
  );
}
interface View {
  conversationId: string;
  active: boolean;
  /** A file's page is open over the tab. */
  covered: boolean;
}

async function open({ spaces = ["spc_a"] } = {}) {
  const at = container();
  const root = createRoot(at);
  const queryClient = memberSpaceClient(
    spaces.map((id) => testSpace(id, ["chat:read", "files:read"])),
  );
  queryClient.setDefaultOptions({ queries: { retry: false, staleTime: Infinity } });
  let setView: Dispatch<SetStateAction<View>> = () => {};
  const onMount = (set: typeof setView) => void (setView = set);
  const router = createMemoryRouter([{ path: "*", element: <Panel onMount={onMount} /> }], {
    initialEntries: ["/o/acme/s/spc_a/chat/chs_1"],
  });
  const settle = (ms = 10) => act(() => Bun.sleep(ms));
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
  await settle();
  const all = () => elementsOf(at);
  const main = () => all().find(({ tagName }) => tagName === "MAIN")!;
  /** What React runs: the plain document dispatches nothing. */
  const propsOf = (node: Drawn) =>
    node[Object.keys(node).find((key) => key.startsWith("__reactProps$"))!] as Record<
      string,
      (event: object) => void
    >;
  const field = () =>
    all().find((node) => node.tagName === "INPUT" && node.attributes.get("aria-label") === SEARCH);
  return {
    queryClient,
    settle,
    text: () => main().textContent ?? "",
    readers: () => all().find(({ tagName }) => tagName === "OUTPUT")!.textContent,
    waits: () => elementsOf(main()).some((node) => node.attributes.get("aria-busy") === "true"),
    field,
    /** Types in the search field and lets it pause. */
    type: async (value: string, ms = 350) => {
      await act(async () => propsOf(field()!).onChange!({ target: { value } }));
      await settle(ms);
      // The read the pause started answers.
      await settle();
    },
    press: async (label: string) => {
      const button = all().find((node) => node.tagName === "BUTTON" && node.textContent === label)!;
      const nativeEvent = { preventDefault() {}, stopPropagation() {} };
      await act(async () =>
        propsOf(button).onClick!({ nativeEvent, currentTarget: button, ...nativeEvent }),
      );
      await settle();
    },
    show: async (view: Partial<View>) => {
      await act(async () => setView((current) => ({ ...current, ...view })));
      await settle();
    },
  };
}

describe("the files of a conversation", () => {
  it("are read once for the replies, the tab's count and its list", async () => {
    api = { chs_1: [produced("synthese.md"), attached("releve.pdf")] };
    const tab = await open();
    expect(asked()).toEqual([WHOLE]);
    expect(tab.queryClient.getQueryCache().findAll({ queryKey: ["get", FILES] })).toHaveLength(1);
    expect(tab.readers()).toBe("replies:2 count:2");
    expect(tab.text()).toContain("synthese.md");
  });

  it("are read again by a frame of their conversation, never by another's", async () => {
    api = { chs_1: many(11) };
    const tab = await open();
    await tab.press("Produits");
    const before = asked().length;
    const frames = createChatSessionInvalidator(() => tab.queryClient);
    api.chs_1 = [produced("nouveau.md"), ...api.chs_1!];
    await act(async () => frames.schedule("chs_2"));
    await tab.settle();
    expect(asked()).toHaveLength(before);
    await act(async () => frames.schedule("chs_1"));
    await tab.settle();
    frames.dispose();
    expect(asked().slice(before)).toEqual([WHOLE, { ...WHOLE, purpose: "agent_output" }]);
    expect(tab.text()).toContain("nouveau.md");
    expect(tab.readers()).toBe("replies:12 count:12");
  });

  it("have a page at a time, the next asked after the last file shown", async () => {
    api = { chs_1: many(140) };
    const tab = await open();
    expect(tab.readers()).toBe("replies:100 count:140");
    expect(tab.text()).toContain("100 chargés sur 140");
    await tab.press(i18n.t("common:pagination.loadMore"));
    expect(asked()[1]).toEqual({ ...WHOLE, startingAfter: "file_note-99.md" });
    expect(tab.text()).toContain("note-139.md");
    // One more page for all three: a reply names a file of any page loaded.
    expect(tab.readers()).toBe("replies:140 count:140");
  });

  it("wait while the panel is closed, without an empty list", async () => {
    api = { chs_1: [] };
    const tab = await open();
    expect(tab.text()).toBe(i18n.t("chat:context.files.empty"));
    await tab.show({ conversationId: "chs_2", active: false });
    expect(asked()).toEqual([WHOLE]);
    expect(tab.waits()).toBe(true);
    expect(tab.text()).not.toContain(i18n.t("chat:context.files.empty"));
  });
});

describe("a file's line", () => {
  const lineOf = async (file: File) => {
    api = { chs_1: [file] };
    const text = (await open()).text();
    expect(text).toStartWith(file.name + formatBytes(file.size));
    return text.slice(file.name.length);
  };
  const facts = (file: File, origin: string) =>
    [formatBytes(file.size), formatDateField(file.createdAt, "date"), origin].join(" · ");

  it("names the agent that produced it: as it is now, else as its run did, else as deleted", async () => {
    agents = [{ id: "@acme/reporter", display_name: "Rédacteur en chef" }];
    const live = produced("a.md");
    expect(await lineOf(live)).toBe(facts(live, "Rédacteur en chef"));
    unmount();
    agents = [];
    expect(await lineOf(live)).toBe(facts(live, "Rédacteur"));
    unmount();
    const orphan = produced("a.md", { packageId: null, agent_name: null });
    expect(await lineOf(orphan)).toBe(facts(orphan, i18n.t("agents:runs.deletedAgent")));
    unmount();
    // The run is gone and its agent is out of the reader's reach: no raw id.
    const unknown = produced("a.md", { agent_name: null });
    expect(await lineOf(unknown)).toBe(facts(unknown, i18n.t("agents:runs.deletedAgent")));
  });

  it("says who attached it, never the agent it was sent to", async () => {
    agents = [{ id: "@acme/reporter", display_name: "Rédacteur en chef" }];
    const own = attached("b.pdf", { packageId: "@acme/reporter", runId: "run_1" });
    expect(await lineOf(own)).toBe(facts(own, "joint par vous"));
    unmount();
    const others = {
      ...own,
      name: "file",
      capabilities: { ...own.capabilities, metadata: false, download: false },
    };
    expect(await lineOf(others)).toBe(facts(others, "joint par quelqu’un d’autre"));
  });

  it("names its space once the reader reads files in several", async () => {
    api = { chs_1: [produced("a.md", { spaceId: "spc_a" })] };
    expect((await open()).text()).not.toContain("Atelier");
    unmount();
    expect((await open({ spaces: ["spc_a", "spc_b"] })).text()).toContain("Atelier");
  });

  it("leaves the agent out where the page is the agent's", () => {
    const html = renderInSpace(
      <ConversationFileRow file={produced("a.md")} named={false} onSelect={() => {}} />,
      { queryClient: memberSpaceClient([]), spanning: false },
    );
    expect(html).toContain(formatDateField(now, "date"));
    expect(html).not.toContain("Rédacteur");
  });
});

describe("a large list", () => {
  it("starts past ten files: its toolbar, and its lines under their dates, which they no longer say", async () => {
    api = { chs_1: many(10) };
    const small = await open();
    expect(small.field()).toBeUndefined();
    expect(small.text()).not.toContain(TODAY);
    expect(small.text()).toContain(formatDateField(now, "date"));
    unmount();
    api = { chs_1: many(11) };
    const large = await open();
    expect(large.field()).toBeDefined();
    expect(large.text()).toContain(TODAY);
    expect(large.text()).not.toContain(formatDateField(now, "date"));
    // One page: nothing to load, nothing to count.
    expect(large.text()).not.toContain("chargés");
  });

  it("asks the server for a search once the typing pauses, and for a filter at once", async () => {
    api = { chs_1: [...many(10), attached("releve.pdf")] };
    const tab = await open();
    await tab.type("rel", 20);
    await tab.type(" releve ");
    expect(asked()).toEqual([WHOLE, { ...WHOLE, q: "releve" }]);
    expect(tab.text()).toContain("releve.pdf");
    expect(tab.text()).toContain(TODAY);
    expect(tab.text()).not.toContain("note-0.md");
    await tab.press("Joints");
    expect(asked()[2]).toEqual({ ...WHOLE, q: "releve", purpose: "user_upload" });
    // Neither moves what the replies and the count read.
    expect(tab.readers()).toBe("replies:11 count:11");
    await tab.type("", 10);
    expect(asked()[3]).toEqual({ ...WHOLE, purpose: "user_upload" });
    await tab.press("Tous");
    expect(asked()).toHaveLength(4);
    expect(tab.text()).toContain("note-0.md");
  });

  it("says what it holds none of: no match, nothing produced, nothing attached", async () => {
    api = { chs_1: many(11) };
    const tab = await open();
    await tab.press("Joints");
    expect(tab.text()).toContain(i18n.t("chat:context.files.noneAttached"));
    await tab.type("zzz");
    expect(tab.text()).toContain(i18n.t("chat:context.files.noMatch"));
    unmount();
    api = { chs_1: many(11).map((file) => ({ ...file, purpose: "user_upload" as const })) };
    const uploads = await open();
    await uploads.press("Produits");
    expect(uploads.text()).toContain(i18n.t("chat:context.files.noneProduced"));
  });

  it("keeps its rows while a search is on its way, never while a filter is", async () => {
    api = { chs_1: many(11) };
    const tab = await open();
    let answer = () => {};
    const until = new Promise<void>((resolve) => (answer = resolve));
    hold = { holds: ({ q, purpose }) => q === "note-3" || purpose === "agent_output", until };
    await tab.type("note-3");
    expect(tab.text()).toContain("note-5.md");
    await tab.type("", 10);
    await tab.press("Produits");
    expect(tab.text()).not.toContain("note-5.md");
    expect(tab.waits()).toBe(true);
    expect(tab.field()).toBeDefined();
    answer();
    await tab.settle();
    expect(tab.text()).toContain("note-5.md");
  });

  it("keeps the search under the file it opened, and drops it with the conversation", async () => {
    api = { chs_1: many(11), chs_2: many(12, "autre") };
    const tab = await open();
    await tab.type("note-3");
    await tab.show({ covered: true });
    await tab.show({ covered: false });
    expect(tab.field()!.value).toBe("note-3");
    expect(tab.text()).not.toContain("note-5.md");
    let answer = () => {};
    hold = { holds: () => true, until: new Promise<void>((resolve) => (answer = resolve)) };
    await tab.show({ conversationId: "chs_2" });
    // Not one row of the conversation before, for any of the three readers.
    expect(tab.text().trim()).toBe("");
    expect(tab.waits()).toBe(true);
    expect(tab.readers()).toBe("replies:0 count:undefined");
    answer();
    await tab.settle();
    expect(tab.text()).toContain("autre-5.md");
    expect(asked().at(-1)).toEqual({ ...WHOLE, context_chat_session_id: "chs_2" });
  });
});
