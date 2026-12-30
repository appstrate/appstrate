// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation with an agent opened in the chat: which thread its page draws, what of it differs
 * from a run's page, and what leads from one to the other. Mounted for real over a fake API.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { act, Children, isValidElement, type ReactElement } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument, propsOf } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { nameOf } from "../../test/mount-node.tsx";

const container = installPlainDocument();
/** The window is wide enough for the panel beside the thread. */
let docks = false;
installSpaStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: docks, addEventListener() {}, removeEventListener() {} }),
});
afterEach(() => {
  docks = false;
  localStorage.clear();
});

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { MenuActionItem } = await import("../../components/menu-action.tsx");
const { Modal } = await import("../../components/modal.tsx");
const { RenameModal, RenameBody } = await import("../../components/rename-modal.tsx");
const { DocumentListPanel } = await import("../../components/document-list-panel.tsx");
const { SidePanel } = await import("../../components/side-panel/side-panel.tsx");
const { ThreadScroller } = await import("../../components/run-thread/thread-scroller.tsx");
const { breadcrumbStore } = await import("../../stores/breadcrumb-store.ts");
const { DropdownMenuContent } = await import("@appstrate/ui/components/dropdown-menu");
const { ChatPage } = await import("@appstrate/module-chat/ui");
const { makeConversation } = await import("../../test/run-fixture.ts");
const { message, named, runPage, said } = await import("../../test/run-page.tsx");
const { ChatModulePage } = await import("./chat-page.tsx");
const { AgentConversationMenu } = await import("./agent-conversation-menu.tsx");
const { SelectConversationProvider } = await import("@appstrate/module-chat/ui");
const { fileFixture } = await import("../../test/render.tsx");
const { mountNode, within } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["common", "agents", "settings", "chat"]);

const { view, markedRead } = runPage(container, <ChatModulePage />);
type Page = Awaited<ReturnType<typeof view>>;

const WRITER = ["runs:read", "agents:read", "agents:run", "chat:read", "chat:write", "mcp:read"];
/** Of who reads the runs of their colleagues too. */
const ALL = [...WRITER, "runs:read-all"];
const MINE = makeConversation({ id: "chs_1", title: "Contrat Dupont" });
const EXCHANGE = [message(1, null), message(2, 1), message(3, 2)];

/** The chat on `runs`, whose last one its reader sent. */
const chat = (runs: EnrichedRun[] = EXCHANGE, over: Parameters<typeof view>[1] = {}) =>
  view(runs, { permissions: WRITER, chat: [named(runs.length)], ...over });

const linkOf = (page: Page, words: string) =>
  page
    .elements()
    .find((at) => at.tagName === "A" && nameOf(at).includes(words))
    ?.attributes.get("href");
const mentions = (page: Page) =>
  page
    .elements()
    .filter((at) =>
      at.attributes.get("aria-label")?.startsWith("Visible par les membres autorisés"),
    );
/** What the « … » of the header offers. */
const menuOf = (page: Page) =>
  page
    .propsOf(DropdownMenuContent)
    .flatMap(({ children }) => Children.toArray(children))
    .filter(
      (each): each is ReactElement<Parameters<typeof MenuActionItem>[0]> =>
        isValidElement(each) && each.type === MenuActionItem,
    )
    .map(({ props }) => props.action);

describe("a conversation with an agent, in the chat", () => {
  it("is the thread of its runs, without what tells them apart, and the box that goes on", async () => {
    const page = await chat();
    expect(page.said()).toMatch(
      /^Question 1.*Réponse 1.*Question 2.*Réponse 2.*Question 3.*Réponse 3/,
    );
    expect(page.said()).not.toContain("Run #");
    expect(page.area()).toBeDefined();
    expect(page.propsOf(ChatPage)).toEqual([]);
    expect(breadcrumbStore.getState().entries.map(({ label }) => label)).toEqual([
      "Contrat Dupont",
    ]);
  });

  it("asks the chat what it is once, and nothing else of it, on its list or off it", async () => {
    for (const unlisted of [[], ["chs_1"]]) {
      const page = await chat(EXCHANGE, { unlisted });
      expect(page.reads.filter((read) => read.startsWith("conversation"))).toEqual([
        "conversation chs_1",
      ]);
      expect(page.questions()).toHaveLength(3);
    }
  });

  it("opens at its end, on the branch of the last run its person sent", async () => {
    // Runs 3 and 4 both continue run 2: the person went back and sent run 3 last.
    const runs = [message(1, null), message(2, 1), message(4, 2), message(3, 2)];
    const page = await chat(runs, { chat: [named(3)] });
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(page.propsOf(ThreadScroller)[0]).toMatchObject({ runId: "run_3", start: "end" });
  });

  it("keeps its end, and its box, when a colleague goes on from it", async () => {
    const theirs = { userId: "usr_colleague", can_message: false };
    const runs = [message(1, null), message(2, 1), message(3, 2, theirs)];
    const page = await chat(runs, { permissions: ALL, chat: [named(2)] });
    expect(page.questions()).toEqual(["Question 1", "Question 2"]);
    expect(page.area()).toBeDefined();
    await page.type("Et là ?", page.area());
    await page.moves(() => void runs.push(message(4, 2, theirs)));
    expect(page.questions()).toEqual(["Question 1", "Question 2"]);
    expect(page.text()).toContain("Envoyer");
    expect(page.text()).not.toContain("Envoyer après");
    // The colleague's run its person went on from is above theirs.
    await page.moves(() => void runs.push(message(5, 3)));
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3", "Question 5"]);
  });

  it("shows a colleague's version down to their last run, and its own once that one is gone", async () => {
    const theirs = { userId: "usr_colleague", can_message: false };
    const runs = [
      message(1, null),
      message(2, 1),
      message(3, 1, theirs),
      message(4, 3, theirs),
      message(5, 4),
    ];
    const page = await chat(runs, { permissions: ALL, chat: [named(2)] });
    expect(page.questions()).toEqual(["Question 1", "Question 2"]);
    await page.press("Version suivante");
    await page.settle();
    expect(page.questions()).toEqual(["Question 1", "Question 3", "Question 4"]);
    await page.moves(() => void runs.splice(2));
    expect(page.questions()).toEqual(["Question 1", "Question 2"]);
  });

  it("keeps what was written for a version that is gone, and says that it moved", async () => {
    const runs = [message(1, null), message(2, 1), message(3, 1)];
    const page = await chat(runs, { chat: [named(2)] });
    await page.press("Version suivante");
    await page.settle();
    await page.type("Et là ?", page.area());
    await page.moves(() => void runs.pop());
    expect(page.questions()).toEqual(["Question 1", "Question 2"]);
    expect(page.written()).toEqual(["Et là ?"]);
    expect(page.text()).toContain("Envoyer après le run #2");
  });

  it("stays where it ended when the version chosen is gone and what followed it is not", async () => {
    const after = message(4, 3);
    const runs = [message(1, null), message(3, 1), after, message(2, 1)];
    const sent: unknown[] = [];
    const page = await chat(runs, {
      chat: [named(2)],
      post: (_path, { body }) => {
        sent.push(body.previous_response_id);
        return new Promise(() => {});
      },
    });
    await page.press("Version précédente");
    await page.settle();
    expect(page.questions()).toEqual(["Question 1", "Question 3", "Question 4"]);
    await page.type("Et là ?", page.area());
    // A deletion takes the edge with it.
    await page.moves(() => {
      runs.splice(1, 1);
      Object.assign(after, { previous_response_id: null, previous_run: null });
    });
    expect(page.questions()).toEqual(["Question 1", "Question 4"]);
    expect(page.text()).not.toContain("La conversation a changé");
    const { onKeyDown } = propsOf(page.area()!) as unknown as {
      onKeyDown: (event: object) => void;
    };
    await act(async () => onKeyDown({ key: "Enter", nativeEvent: {}, preventDefault() {} }));
    expect(sent).toEqual(["run_4"]);
  });

  it("goes by its agent and its run's number while it has no name", async () => {
    await chat(EXCHANGE, { chat: [named(3, { title: null })] });
    expect(breadcrumbStore.getState().entries[0]?.label).toBe("Reporter #3");
  });

  it("reads the run it ends on, as that run's page does, not one of another branch", async () => {
    const runs = [
      message(1, null),
      message(2, 1, { unread: true }),
      message(3, 1, { unread: true }),
    ];
    await chat(runs);
    expect(markedRead()).toEqual(["run_3"]);
  });
});

describe("a message sent from the chat", () => {
  it("adds its run at the end, at the same address", async () => {
    const next = message(4, 3, { status: "running" });
    const runs = [...EXCHANGE];
    const page = await chat(runs, {
      chat: [named(3)],
      post: () => {
        runs.push(next);
        return { ...structuredClone(next), warnings: [] };
      },
    });
    await page.type("Question 4", page.area());
    await page.submit();
    await page.settle();
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3", "Question 4"]);
    expect(page.address()).toBe("POP chs_1");
    expect(page.written()).toEqual([""]);
  });
});

describe("a run of the conversation", () => {
  it("opens in the side panel on its Trace, which is closed at first", async () => {
    const page = await chat();
    expect(page.propsOf(SidePanel)[0]?.open).toBe(false);
    const traces = page.buttons().filter((button) => nameOf(button).includes("Trace"));
    expect(traces).toHaveLength(3);
    await page.press("Trace");
    const panel = page.propsOf(SidePanel)[0]!;
    expect(panel.open).toBe(true);
    expect((panel.children as ReactElement<{ tab: string }>).props.tab).toBe("trace");
    expect(page.address()).toBe("POP chs_1");
  });

  describe("its Trace", () => {
    const lines = [
      { ...said(""), parts: [{ type: "reasoning", content: "Je réfléchis" }] },
      said("Fini.", "2"),
    ];
    /** The Trace of run 1, opened from the thread. */
    const traced = async () => {
      docks = true;
      const page = await chat(EXCHANGE, { transcripts: { run_1: lines, run_2: lines } });
      const panel = within(() =>
        page.elements().find(({ attributes }) => attributes.get("id") === "run-panel")!,
      );
      const open = async (n: number) => {
        await within(() => page.parts()[n - 1]!).press("Trace");
        await page.settle();
      };
      await open(1);
      return { page, panel, open };
    };
    type Panel = Awaited<ReturnType<typeof traced>>["panel"];
    const marked = (panel: Panel) =>
      panel
        .elements()
        .filter(
          ({ attributes }) => attributes.has("data-item-id") && attributes.has("aria-current"),
        )
        .map(({ attributes }) => attributes.get("data-item-id"));

    it("opens a line, which it marks once back, however fast its reader goes back", async () => {
      const { panel } = await traced();
      await panel.press("Je réfléchis");
      expect(panel.names()).toContain("Retour : Trace");
      await panel.press("Retour : Trace");
      expect(marked(panel)).toEqual(["1:0"]);
      await panel.pressAtOnce("Message de l’agent", "Retour : Trace");
      expect(marked(panel)).toEqual(["2:0"]);
    });

    it.each<[string, (at: Awaited<ReturnType<typeof traced>>) => Promise<unknown>]>([
      [
        "another tab",
        async ({ panel }) => {
          await panel.press("Vue d’ensemble");
          await panel.press("Trace");
        },
      ],
      ["another run", ({ open }) => open(2)],
      [
        "another run, then this one again",
        async ({ open }) => {
          await open(2);
          await open(1);
        },
      ],
      [
        "the panel closed",
        async ({ page, panel, open }) => {
          await panel.press("Fermer");
          await page.settle();
          await open(1);
        },
      ],
    ])("marks it no more after %s", async (_what, leave) => {
      const at = await traced();
      await at.panel.pressAtOnce("Je réfléchis", "Retour : Trace");
      expect(marked(at.panel)).toEqual(["1:0"]);
      await leave(at);
      expect(at.panel.text()).toContain("Je réfléchis");
      expect(marked(at.panel)).toEqual([]);
    });
  });

  it("opens one of the files it published, from its results", async () => {
    docks = true;
    const files = ["bilan.pdf", "notes.md"].map((name) => fileFixture({ name, runId: "run_3" }));
    const page = await chat(EXCHANGE, { files, permissions: [...WRITER, "files:read"] });
    await within(() => page.parts()[2]!).press("Trace");
    await page.press("Résultats");
    await page.settle();
    const [list] = page.propsOf(DocumentListPanel);
    await act(async () => list!.onOpen!(files[0]!));
    expect(page.names()).toContain("Retour : Résultats");
  });
});

describe("the way between the chat and the runs", () => {
  it("leads from the conversation to the page of its last run, in the scope", async () => {
    const page = await chat(EXCHANGE, { space: "all" });
    expect(linkOf(page, "Ouvrir dans Runs")).toBe("/o/acme/s/all/agents/@acme/reporter/runs/run_3");
  });

  it("leads from a run's page to the conversation, for its person who may open the chat", async () => {
    const mine = EXCHANGE.map((run) => ({ ...run, conversation: MINE }));
    expect(linkOf(await view(mine, { permissions: WRITER }), "Ouvrir dans le chat")).toBe(
      "/o/acme/s/spc_a/chat/chs_1",
    );
    const without = WRITER.filter((permission) => permission !== "chat:read");
    expect(
      linkOf(await view(mine, { permissions: without }), "Ouvrir dans le chat"),
    ).toBeUndefined();
    const theirs = EXCHANGE.map((run) => ({
      ...run,
      conversation: makeConversation({ title: "Contrat Dupont" }),
    }));
    expect(
      linkOf(await view(theirs, { permissions: WRITER }), "Ouvrir dans le chat"),
    ).toBeUndefined();
  });
});

describe("who else reads it", () => {
  const places = [
    ["in the chat", chat],
    [
      "on a run's page",
      (_: undefined, over = {}) => view(EXCHANGE, { permissions: WRITER, ...over }),
    ],
  ] as const;

  it.each(places)("is said by the box and in the header of a shared space, %s", async (_, open) => {
    const page = await open(undefined);
    // Its text is the line under the box; the header's is an icon.
    expect(page.text()).toMatch(/EnvoyerVisible par les membres autorisés de l’espace Atelier/);
    expect(mentions(page)).toHaveLength(1);
  });

  it.each(places)(
    "is not in a personal space, whose person alone reads it, %s",
    async (_, open) => {
      const page = await open(undefined, { spaces: { personal: true } });
      expect(page.area()).toBeDefined();
      expect(page.text()).not.toContain("Visible par les membres autorisés");
      expect(mentions(page)).toEqual([]);
    },
  );
});

describe("the « … » of a conversation with an agent", () => {
  const patches = () => {
    const sent: unknown[] = [];
    const spy = spyOn(client, "PATCH").mockImplementation((async (path: string, init: object) => {
      sent.push([path, init]);
      return { data: undefined, response: new Response(null, { status: 204 }) };
    }) as never);
    return { sent, spy };
  };
  const TARGET = { params: { path: { id: "chs_1" }, header: { "X-Space-Id": "spc_a" } } };

  it("renames it and takes it off the list, and offers nothing of the assistant's", async () => {
    const page = await chat();
    expect(menuOf(page).map(({ label }) => label)).toEqual(["Renommer", "Retirer de la liste"]);
  });

  it("writes its name in the space of its runs", async () => {
    const { sent, spy } = patches();
    try {
      const page = await chat(EXCHANGE, { space: "all" });
      const [modal] = page.propsOf(RenameModal);
      expect(modal).toMatchObject({ value: "Contrat Dupont" });
      await act(async () => modal!.onSave("Contrat signé"));
      expect(sent).toMatchObject([
        ["/api/conversations/{id}", { ...TARGET, body: { title: "Contrat signé" } }],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("leaves for a new conversation once the open one is off the list, at once", async () => {
    const { sent, spy } = patches();
    try {
      const page = await chat();
      await act(async () => {
        menuOf(page).find(({ id }) => id === "unlist")!.onSelect!();
      });
      await page.settle();
      expect(sent).toMatchObject([
        ["/api/conversations/{id}", { ...TARGET, body: { listed: false } }],
      ]);
      expect(page.address()).toBe("REPLACE chat");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the « … » of the open conversation, on its row", () => {
  it("leaves for a new conversation although the list lost the row meanwhile", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const spy = spyOn(client, "PATCH").mockImplementation((async () => {
      await promise;
      return { data: undefined, response: new Response(null, { status: 204 }) };
    }) as never);
    try {
      const picked: (string | null)[] = [];
      const row = await mountNode(
        container(),
        <SelectConversationProvider value={(id) => void picked.push(id)}>
          <AgentConversationMenu conversation={named(3)} active>
            <button type="button" />
          </AgentConversationMenu>
        </SelectConversationProvider>,
        [testSpace("spc_a", WRITER)],
      );
      const items = row
        .propsOf(DropdownMenuContent)
        .flatMap(({ children }) => Children.toArray(children)) as ReactElement<
        Parameters<typeof MenuActionItem>[0]
      >[];
      await act(async () => {
        items.find(({ props }) => props.action?.id === "unlist")!.props.action.onSelect!();
      });
      row.unmount();
      expect(picked).toEqual([]);
      resolve();
      await Bun.sleep(5);
      expect(picked).toEqual([null]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a conversation its reader may no longer read", () => {
  type Shown = NonNullable<Parameters<typeof view>[1]>;
  it.each<[string, (page: Page, shown: Shown) => Promise<unknown>]>([
    [
      "its runs answer that they are not there",
      (page, shown) =>
        page.moves(() => {
          shown.unread!.run_3 = new ApiError("not_found", "no", 404);
        }),
    ],
    [
      "the space of its runs is lost",
      (page) =>
        act(async () => {
          page.queryClient.setQueriesData(
            { queryKey: ["get", "/api/spaces"] },
            (listing: object | undefined) => listing && { ...listing, data: [] },
          );
        }),
    ],
  ])("says so in its place, once %s", async (_when, lose) => {
    const shown: Shown = { space: "all", chat: [named(3)], unread: {}, unlisted: ["chs_1"] };
    const page = await chat(EXCHANGE, shown);
    await page.type("Question 4", page.area());
    shown.chat!.length = 0;
    await lose(page, shown);
    await page.settle();
    expect(page.questions()).toEqual([]);
    expect(page.text()).toContain("Conversation introuvable");
  });
});

describe("a conversation whose agent is deleted", () => {
  it("opens, without a box nor a way to a page it no longer has", async () => {
    const runs = EXCHANGE.map((run) => ({ ...run, packageId: null, can_message: false }));
    const page = await chat(runs, {
      chat: [named(3, { agent: { packageId: null, display_name: null, icon: null, color: null } })],
    });
    expect(page.questions()).toHaveLength(3);
    expect(page.area()).toBeUndefined();
    expect(linkOf(page, "Ouvrir dans Runs")).toBeUndefined();
  });
});

describe("while it is read", () => {
  it("draws no page of the assistant's before it is known to be one", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const reading = chat(EXCHANGE, {
      unlisted: ["chs_1"],
      chatHeld: promise,
      held: { run_3: promise },
    });
    const page = await reading;
    expect(page.propsOf(ChatPage)).toEqual([]);
    expect(page.area()).toBeUndefined();
    expect(page.skeletons()).toBeGreaterThan(0);
    await act(async () => resolve());
    await page.settle();
    expect(page.questions()).toHaveLength(3);
  });

  it("stands under its own header, the box's place kept for who may launch its agent", async () => {
    const held = { run_3: new Promise(() => {}) };
    const waiting = (over: Parameters<typeof view>[1] = {}) => chat(EXCHANGE, { held, ...over });
    const page = await waiting();
    expect(linkOf(page, "Ouvrir dans Runs")).toBeDefined();
    expect(page.skeletons()).toBeGreaterThan(0);
    expect(page.text()).toContain("Visible par les membres autorisés de l’espace Atelier");
    const reader = await waiting({ permissions: WRITER.filter((one) => one !== "agents:run") });
    expect(reader.skeletons()).toBeGreaterThan(0);
    expect(reader.text()).not.toContain("Visible par les membres autorisés");
  });

  it("keeps the dialog of its new name, and what is typed there, when its thread comes", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const page = await chat(EXCHANGE, { held: { run_3: promise } });
    await act(async () => {
      menuOf(page).find(({ id }) => id === "rename")!.onSelect!();
    });
    const dialog = () => page.propsOf(Modal).find(({ open }) => open)!;
    // Its field is in a portal, which draws nothing here: what is typed stays as the dialog's own state does.
    const { props } = dialog().children as ReactElement<Parameters<typeof RenameBody>[0]>;
    await act(async () => props.onPendingChange!(true));
    await act(async () => resolve());
    await page.settle();
    expect(page.questions()).toHaveLength(3);
    expect(dialog().preventClose).toBe(true);
  });

  it("says when its last run cannot be read, its header and its way out in place", async () => {
    const page = await chat(EXCHANGE, {
      unread: { run_3: new ApiError("forbidden", "no", 403) },
    });
    expect(page.text()).toContain("Élément introuvable ou inaccessible.");
    expect(menuOf(page).map(({ id }) => id)).toContain("unlist");
  });
});
