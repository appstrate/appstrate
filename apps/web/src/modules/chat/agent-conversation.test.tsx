// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation with an agent opened in the chat: which thread its page draws, what of it differs
 * from a run's page, and what leads from one to the other. Mounted for real over a fake API.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { act, Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument, propsOf } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { mountNode, nameOf } from "../../test/mount-node.tsx";
import { testSpace } from "../../test/space-context.ts";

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

const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { Modal } = await import("../../components/modal.tsx");
const { RenameModal, RenameBody } = await import("../../components/rename-modal.tsx");
const { DocumentListPanel } = await import("../../components/document-list-panel.tsx");
const { AgentConversationSkeleton, ThreadSkeleton } =
  await import("../../components/loading-skeletons.tsx");
const { SidePanel } = await import("../../components/side-panel/side-panel.tsx");
const { ThreadScroller } = await import("../../components/run-thread/thread-scroller.tsx");
const { breadcrumbStore } = await import("../../stores/breadcrumb-store.ts");
const { refreshChatSession } = await import("../../hooks/use-global-run-sync.ts");
const { AlertDialogContent } = await import("@appstrate/ui/components/alert-dialog");
const { DropdownMenuContent, DropdownMenuItem } =
  await import("@appstrate/ui/components/dropdown-menu");
const { ChatPage } = await import("@appstrate/module-chat/ui");
const { chatOn, message, runPage, said } = await import("../../test/run-page.tsx");
const { ChatModulePage } = await import("./chat-page.tsx");
const { fileFixture } = await import("../../test/render.tsx");
const { within } = await import("../../test/mount-node.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["common", "agents", "settings", "chat"]);

const { view, markedRead } = runPage(container, <ChatModulePage />);
type Page = Awaited<ReturnType<typeof view>>;

const WRITER = ["runs:read", "agents:read", "agents:run", "chat:read", "chat:write", "mcp:read"];
/** Of who reads the runs of their colleagues too. */
const ALL = [...WRITER, "runs:read-all"];
const EXCHANGE = [message(1, null), message(2, 1), message(3, 2)];
/** Run `n`, which stops on a question of its reader's to answer. */
const asking = (n: number, after: number | null) =>
  message(n, after, {
    status: "input_required",
    question: {
      asked: { call_id: "c1", questions: [{ question: "Quel format ?", choices: [] }] },
      answer: null,
      awaiting: "user",
      can_answer: true,
      can_abandon: false,
    },
  });

/** The chat on `runs`, whose last one its reader sent. */
const chat = (runs: EnrichedRun[] = EXCHANGE, over: Parameters<typeof view>[1] = {}) =>
  view(runs, { permissions: WRITER, chat: [chatOn(runs.length)], ...over });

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
type Element = ReactElement<{ children?: ReactNode; onClick?: () => unknown }>;
/** What `node` holds, a closed menu's or dialog's items included. */
const heldBy = (node: ReactNode): Element[] =>
  Children.toArray(node).flatMap((each) =>
    isValidElement<{ children?: ReactNode }>(each)
      ? [each as Element, ...heldBy(each.props.children)]
      : [],
  );
const wordsOf = ({ props }: Element) =>
  Children.toArray(props.children)
    .filter((each) => typeof each === "string")
    .join("");
const itemsOf = (page: Page) =>
  page
    .propsOf(DropdownMenuContent)
    .flatMap(({ children }) => heldBy(children))
    .filter(({ type }) => type === DropdownMenuItem);
/** What the « … » of the header offers. */
const menuOf = (page: Page) => itemsOf(page).map(wordsOf);
const choose = (page: Page, words: string) =>
  act(async () => void itemsOf(page).find((item) => wordsOf(item) === words)!.props.onClick!());
/** What its confirmation says, and its button. */
const confirmation = (page: Page) => {
  const held = page.propsOf(AlertDialogContent).flatMap(({ children }) => heldBy(children));
  return {
    says: held.map(wordsOf).filter(Boolean),
    confirm: () =>
      act(async () => void held.filter(({ props }) => props.onClick).pop()!.props.onClick!()),
  };
};
/** The chat says that conversation `chs_1` moved. */
const signalled = async (page: Page, id = "chs_1") => {
  await act(async () => refreshChatSession(page.queryClient, id));
  await page.settle();
};
const enter = (page: Page) =>
  act(async () =>
    (propsOf(page.area()!) as unknown as { onKeyDown: (event: object) => void }).onKeyDown({
      key: "Enter",
      nativeEvent: {},
      preventDefault() {},
    }),
  );
const trail = () => breadcrumbStore.getState().entries.map(({ label }) => label);

describe("a conversation with an agent, in the chat", () => {
  it("is the thread of its runs, without what tells them apart, and the box that goes on", async () => {
    const page = await chat();
    expect(page.said()).toMatch(
      /^Question 1.*Réponse 1.*Question 2.*Réponse 2.*Question 3.*Réponse 3/,
    );
    expect(page.said()).not.toContain("Run #");
    expect(page.area()).toBeDefined();
    expect(page.propsOf(ChatPage)).toEqual([]);
    expect(trail()).toEqual(["Contrat Dupont"]);
  });

  it("asks the chat what it is once, and nothing else of it", async () => {
    const page = await chat();
    expect(page.reads.filter((read) => read.startsWith("conversation"))).toEqual([
      "conversation chs_1",
    ]);
    expect(page.questions()).toHaveLength(3);
  });

  it("is the branch that ends on its last message, and it alone", async () => {
    const theirs = { userId: "usr_colleague", can_message: false };
    // Run 2 was gone on from twice, and a colleague goes on from run 3.
    const runs = [message(1, null), message(2, 1), message(3, 2), message(4, 2)];
    runs.push(message(5, 3, theirs));
    const page = await chat(runs, { permissions: ALL, chat: [chatOn(3)] });
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(page.names().filter((name) => name.startsWith("Version"))).toEqual([]);
    expect(page.area()).toBeDefined();
    expect(page.propsOf(ThreadScroller)[0]).toMatchObject({ runId: "run_3", start: "end" });
    await page.type("Et là ?", page.area());
    await page.moves(() => void runs.push(message(6, 3, theirs)));
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(page.text()).not.toContain("Envoyer après");
  });

  it("follows its last message, sent elsewhere or launched again", async () => {
    const runs = [...EXCHANGE];
    const list = [chatOn(3)];
    const page = await chat(runs, { chat: list });
    runs.push(message(4, 3));
    list[0] = chatOn(4);
    await signalled(page);
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3", "Question 4"]);
    // It takes the place of run 4.
    runs.push(message(5, 3));
    list[0] = chatOn(5);
    await signalled(page);
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3", "Question 5"]);
    expect(page.address()).toBe("POP chs_1");
  });

  it("keeps the thread on screen until its new last message is read", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const runs = [...EXCHANGE];
    const list = [chatOn(3)];
    const page = await chat(runs, { chat: list, held: { run_4: promise } });
    runs.push(message(4, 3));
    list[0] = chatOn(4);
    await act(async () => refreshChatSession(page.queryClient, "chs_1"));
    for (let turn = 0; turn < 20; turn += 1) await act(() => Bun.sleep(1));
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    await act(async () => resolve());
    await page.settle();
    expect(page.questions()).toHaveLength(4);
  });

  it("goes by its agent and its run's number while it has no name", async () => {
    await chat(EXCHANGE, { chat: [chatOn(3, { title: null })] });
    expect(trail()).toEqual(["Reporter #3"]);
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

  it("reads the runs above it, and its failure's notice though the others cannot be read", async () => {
    const theirs = message(2, 1, { userId: "usr_colleague" });
    await chat([message(1, null, { unread: true }), theirs, message(3, 2)], { permissions: ALL });
    expect(markedRead()).toEqual(["run_3"]);
    const failed = [message(1, null, { unread: true }), message(2, 1, { status: "failed" })];
    await chat(failed, { exchange: "failed" });
    expect(markedRead()).toEqual(["run_2"]);
    await chat([message(1, null, { unread: true }), message(2, 1)], { exchange: "failed" });
    expect(markedRead()).toEqual([]);
  });

  it("opens at its end once its runs are read, from a finished run nobody continued too", async () => {
    for (const runs of [EXCHANGE, [message(1, null)]]) {
      const { promise, resolve } = Promise.withResolvers<void>();
      const page = await chat(runs, { exchange: promise });
      expect(page.propsOf(ThreadSkeleton)).toMatchObject([{ numbered: false }]);
      await act(async () => resolve());
      await page.settle();
      expect(page.propsOf(ThreadSkeleton)).toEqual([]);
      expect(page.propsOf(ThreadScroller)[0]).toMatchObject({
        runId: `run_${runs.length}`,
        start: "end",
      });
    }
  });
});

describe("a message sent from the chat", () => {
  it("adds its run at the end, at the same address, before the chat says that it moved", async () => {
    const next = message(4, 3, { status: "running" });
    const runs = [...EXCHANGE];
    const sent: unknown[] = [];
    const page = await chat(runs, {
      chat: [chatOn(3)],
      post: (path, { body }) => {
        sent.push([path, body.previous_response_id, body.agent_conversation_id]);
        runs.push(next);
        return { ...structuredClone(next), warnings: [] };
      },
    });
    await page.type("Question 4", page.area());
    await page.submit();
    await page.settle();
    expect(sent).toEqual([["/api/agents/{scope}/{name}/run", "run_3", "chs_1"]]);
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3", "Question 4"]);
    expect(page.address()).toBe("POP chs_1");
    expect(page.written()).toEqual([""]);
    expect(page.reads).not.toContain("run run_4");
  });

  it("names no conversation from a run's page", async () => {
    const sent: object[] = [];
    const page = await view(EXCHANGE, {
      permissions: WRITER,
      post: (_path, { body }) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return new Promise(() => {});
      },
    });
    await page.type("Question 4", page.area());
    await page.submit();
    expect(sent).toEqual([
      {
        input: { message: "Question 4" },
        previous_response_id: "run_3",
      },
    ]);
  });

  it.each(["chat:write", "mcp:read"])(
    "is not sent without %s: no box is drawn, nor announced while its runs are read",
    async (denied) => {
      const permissions = WRITER.filter((permission) => permission !== denied);
      const page = await chat(EXCHANGE, { permissions });
      expect(page.questions()).toHaveLength(3);
      expect(page.area()).toBeUndefined();
      const waiting = async (granted: string[]) => {
        const skeleton = <AgentConversationSkeleton spaceId="spc_a" deleted={false} />;
        const drawn = await mountNode(container(), skeleton, [testSpace("spc_a", granted)]);
        const text = drawn.text();
        drawn.unmount();
        return text;
      };
      expect(await waiting(WRITER)).toContain("Visible par les membres autorisés");
      expect(await waiting(permissions)).toBe("");
    },
  );

  it("is followed to its end, unlike one that comes from elsewhere", async () => {
    const runs = [...EXCHANGE];
    const list = [chatOn(3)];
    const page = await chat(runs, {
      chat: list,
      post: () => {
        runs.push(message(5, 4));
        return { ...structuredClone(runs[4]!), warnings: [] };
      },
    });
    const { scroll } = page.propsOf(ThreadScroller)[0]!;
    const follow = spyOn(scroll, "follow");
    runs.push(message(4, 3));
    list[0] = chatOn(4);
    await signalled(page);
    expect(page.questions()).toHaveLength(4);
    expect(follow).not.toHaveBeenCalled();
    await page.type("Question 5", page.area());
    await page.submit();
    await page.settle();
    expect(page.questions()).toHaveLength(5);
    expect(follow.mock.calls).toEqual([[true]]);
  });

  it("stays written when the conversation moved elsewhere, and leaves by a click alone", async () => {
    const runs = [...EXCHANGE];
    const list = [chatOn(3)];
    const sent: unknown[] = [];
    const page = await chat(runs, {
      chat: list,
      post: (_path, { body }) => {
        sent.push(body.previous_response_id);
        if (sent.length > 1) return new Promise(() => {});
        runs.push(message(4, 3));
        list[0] = chatOn(4);
        throw new ApiError("chat_head_moved", "moved", 409);
      },
    });
    await page.type("Et là ?", page.area());
    await page.submit();
    await page.settle();
    expect(page.questions()).toHaveLength(4);
    expect(page.written()).toEqual(["Et là ?"]);
    const heard = page.elements().find(({ attributes }) => attributes.get("role") === "status");
    expect(heard?.textContent).toBe("La conversation a changé pendant que vous écriviez.");
    expect(page.text()).toContain("Envoyer après le run #4");
    await enter(page);
    expect(sent).toEqual(["run_3"]);
    await page.submit();
    expect(sent).toEqual(["run_3", "run_4"]);
  });

  it("answers the question it ends on, as a message of the same conversation", async () => {
    const sent: unknown[] = [];
    const page = await chat([message(1, null), message(2, 1), asking(3, 2)], {
      post: (path, { body }) => {
        sent.push([path, body.agent_conversation_id]);
        return new Promise(() => {});
      },
    });
    await page.type("PDF", page.area());
    await page.submit();
    expect(sent).toEqual([["/api/runs/{id}/answer", "chs_1"]]);
  });

  it("answers no question for who may not write in the chat, and says why", async () => {
    const permissions = WRITER.filter((permission) => permission !== "mcp:read");
    const runs = [message(1, null), message(2, 1), asking(3, 2)];
    const page = await chat(runs, { permissions });
    const disabled = () =>
      within(() => page.byTestId("run-question")[0]!)
        .elements()
        .filter(({ tagName }) => tagName === "TEXTAREA" || tagName === "INPUT")
        .map((field) => (propsOf(field) as { disabled?: boolean }).disabled);
    expect(disabled()).toEqual([true]);
    expect(page.said()).toContain("Votre rôle permet de relire vos conversations");
    const ofRuns = await view(runs, { permissions });
    expect(ofRuns.said()).not.toContain("Votre rôle permet de relire vos conversations");
  });

  it("says where its question was answered, when that is not in the conversation", async () => {
    const asks = asking(3, 2);
    const runs = [message(1, null), message(2, 1), asks];
    const page = await chat(runs);
    await page.moves(() => {
      Object.assign(asks, { answered: true, answered_by_run_id: "run_4" });
      runs.push(message(4, 3));
    });
    expect(page.questions()).toHaveLength(3);
    expect(page.text()).not.toContain("L’agent travaille");
    expect(linkOf(page, "Répondu dans le Run #4")).toBe(
      "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_4",
    );
    await page.moves(() => void Object.assign(asks, { answered_by_run_id: null }));
    const box = within(() => page.byTestId("exchange-message")[0]!);
    expect(box.text()).toContain("Répondu dans un run que vous ne pouvez pas lire");
  });
});

describe("the focus", () => {
  /** How many times the box took it since the call. */
  const taken = () => {
    const create = document.createElement;
    let times = 0;
    const spy = spyOn(document, "createElement").mockImplementation((name: string) => {
      const element = create(name);
      if (name === "textarea") element.focus = () => void (times += 1);
      return element;
    });
    return { times: () => times, [Symbol.dispose]: () => spy.mockRestore() };
  };

  it("goes to the box as a conversation opens, and never again", async () => {
    docks = true;
    using focus = taken();
    const runs = [...EXCHANGE];
    const list = [chatOn(3)];
    const page = await chat(runs, { chat: list });
    expect(focus.times()).toBe(1);
    runs.push(message(4, 3));
    list[0] = chatOn(4);
    await signalled(page);
    expect(page.questions()).toHaveLength(4);
    expect(focus.times()).toBe(1);
  });

  it("goes to it as one starts, which its first message stored takes nothing from", async () => {
    docks = true;
    using focus = taken();
    const runs = [...EXCHANGE];
    const list: ReturnType<typeof chatOn>[] = [];
    const page = await view(runs, {
      permissions: WRITER,
      chat: list,
      startsFrom: "run_3",
      post: (_path, { body }) => {
        runs.push(message(4, 3));
        list[0] = chatOn(4, { id: String(body.agent_conversation_id) });
        return { ...structuredClone(runs[3]!), warnings: [] };
      },
    });
    expect(focus.times()).toBe(1);
    await page.type("Question 4", page.area());
    await page.submit();
    await page.settle();
    expect(page.address()).toMatch(/^REPLACE chs_/);
    expect(focus.times()).toBe(1);
  });

  it("is left where it is on a touch screen, and on the page of a run", async () => {
    using focus = taken();
    await chat();
    docks = true;
    await view(EXCHANGE, { permissions: WRITER });
    expect(focus.times()).toBe(0);
  });
});

describe("a conversation about to start from a run", () => {
  type Start = NonNullable<Parameters<typeof view>[1]>;
  const start = (runs: EnrichedRun[] = EXCHANGE, over: Start = {}) =>
    view(runs, {
      permissions: WRITER,
      chat: [],
      startsFrom: "run_2",
      agents: [{ id: "@acme/reporter", display_name: "Rapport trimestriel" } as { id: string }],
      ...over,
    });
  const MINTED = /^chs_[0-9a-f]{32}$/;

  it("is the thread that leads to that run, its box, and nothing stored", async () => {
    const page = await start();
    expect(page.questions()).toEqual(["Question 1", "Question 2"]);
    expect(trail()).toEqual(["Rapport trimestriel"]);
    expect(page.text()).toContain("Visible par les membres autorisés de l’espace Atelier");
    expect(linkOf(page, "Ouvrir dans Runs")).toBe(
      "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2",
    );
    expect(menuOf(page)).toEqual([]);
    await page.type("Et les retards ?", page.area());
    expect(page.writes).toEqual([]);
    expect(page.reads.filter((read) => read.startsWith("conversation"))).toEqual([]);
    expect(page.address()).toBe("POP chat");
    expect(window.location.search).toBe("?run=run_2");
  });

  it("is stored by its first message, whose conversation takes its address, the thread in place", async () => {
    const runs = [...EXCHANGE];
    const list: ReturnType<typeof chatOn>[] = [];
    const sent: string[] = [];
    const page = await start(runs, {
      chat: list,
      post: (_path, { body }) => {
        const id = String(body.agent_conversation_id);
        sent.push(`${body.previous_response_id} ${id}`);
        const next = message(3 + sent.length, sent.length === 1 ? 2 : 4);
        runs.push(next);
        list[0] = chatOn(3 + sent.length, { id, title: "Question 4" });
        return { ...structuredClone(next), warnings: [] };
      },
    });
    const [thread] = page.byTestId("exchange-message");
    await page.type("Question 4", page.area());
    await page.submit();
    await page.settle();
    const id = page.address().replace("REPLACE ", "");
    expect(id).toMatch(MINTED);
    expect(page.byTestId("exchange-message")[0]).toBe(thread);
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 4"]);
    expect(page.written()).toEqual([""]);
    expect(trail()).toEqual(["Question 4"]);
    expect(menuOf(page)).toEqual(["Renommer", "Retirer du chat"]);
    // It goes on as any other.
    await page.type("Question 5", page.area());
    await page.submit();
    await page.settle();
    expect(sent).toEqual([`run_2 ${id}`, `run_4 ${id}`]);
    expect(page.questions()).toHaveLength(4);
    expect(page.address()).toBe(`REPLACE ${id}`);
  });

  it("opens again at its address, as another conversation", async () => {
    const minted = new Set<unknown>();
    const post: Start["post"] = (_path, { body }) => {
      minted.add(body.agent_conversation_id);
      return new Promise(() => {});
    };
    for (let opened = 0; opened < 2; opened += 1) {
      const page = await start(EXCHANGE, { post });
      await page.type("Et les retards ?", page.area());
      await page.submit();
    }
    expect(minted.size).toBe(2);
  });

  it("keeps what is written when its first message is refused, still not stored", async () => {
    const page = await start(EXCHANGE, {
      post: () => {
        throw new ApiError("invalid_request", "non", 400);
      },
    });
    await page.type("Et les retards ?", page.area());
    await page.submit();
    await page.settle();
    expect(page.written()).toEqual(["Et les retards ?"]);
    expect(page.address()).toBe("POP chat");
    expect(page.questions()).toHaveLength(2);
  });

  it("opens the conversation its first message made, when its answer was lost", async () => {
    const runs = [...EXCHANGE];
    const list: ReturnType<typeof chatOn>[] = [];
    const page = await start(runs, {
      chat: list,
      post: (_path, { body }) => {
        runs.push(message(4, 2));
        list[0] = chatOn(4, { id: String(body.agent_conversation_id) });
        throw new ApiError("chat_head_moved", "moved", 409);
      },
    });
    await page.type("Question 4", page.area());
    await page.submit();
    await page.settle();
    expect(page.address()).toMatch(/^REPLACE chs_/);
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 4"]);
    expect(page.written()).toEqual(["Question 4"]);
    expect(page.text()).toContain("Envoyer après le run #4");
  });

  it("opens the conversation its first answer made, once the list holds it, when it was lost", async () => {
    const asks = asking(2, 1);
    const runs = [message(1, null), asks];
    const list: ReturnType<typeof chatOn>[] = [];
    let id = "";
    const page = await start(runs, {
      chat: list,
      post: (_path, { body }) => {
        id = String(body.agent_conversation_id);
        throw new TypeError("Failed to fetch");
      },
    });
    await page.type("PDF", page.area());
    await page.submit();
    await page.settle();
    expect(page.address()).toBe("POP chat");
    Object.assign(asks, { answered: true, answered_by_run_id: "run_3" });
    runs.push(message(3, 2));
    list[0] = chatOn(3, { id });
    await signalled(page, id);
    expect(page.address()).toBe(`REPLACE ${id}`);
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(menuOf(page)).toEqual(["Renommer", "Retirer du chat"]);
  });

  it("leaves its reader where they went while its first message was on its way", async () => {
    const launch = Promise.withResolvers<unknown>();
    const page = await start(EXCHANGE, { post: () => launch.promise });
    await page.type("Question 4", page.area());
    await page.submit();
    await page.go("/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1");
    await act(async () => launch.resolve({ ...message(4, 2), warnings: [] }));
    await page.settle();
    expect(page.address()).toBe("PUSH run_1");
  });

  it("leads to the conversation the run is a message of already", async () => {
    const runs = [message(1, null), message(2, 1, { agent_conversation_id: "chs_1" })];
    const page = await start(runs, { chat: [chatOn(2)] });
    expect(page.address()).toBe("REPLACE chs_1");
    expect(trail()).toEqual(["Contrat Dupont"]);
  });

  it.each<[string, EnrichedRun[], Start]>([
    ["cannot go on with", [message(1, null), message(2, 1, { can_message: false })], {}],
    ["may not read", [message(1, null)], {}],
    [
      "has no right to read",
      EXCHANGE,
      { permissions: WRITER.filter((permission) => permission !== "runs:read") },
    ],
    [
      "asked what was answered since",
      [message(1, null), message(2, 1, { status: "input_required", answered: true })],
      {},
    ],
    [
      "may discuss nowhere, for want of writing in the chat",
      EXCHANGE,
      { permissions: WRITER.filter((permission) => permission !== "chat:write") },
    ],
    [
      "may discuss nowhere, for want of the chat's tools",
      EXCHANGE,
      { permissions: WRITER.filter((permission) => permission !== "mcp:read") },
    ],
  ])("is unknown for a run its reader %s", async (_why, runs, over) => {
    const page = await start(runs, over);
    expect(page.text()).toContain("Conversation introuvable");
    expect(page.questions()).toEqual([]);
    expect(page.area()).toBeUndefined();
  });

  it("says that the run could not be read, when that is all", async () => {
    const page = await start(EXCHANGE, { unread: { run_2: new ApiError("internal", "no", 500) } });
    expect(page.text()).not.toContain("Conversation introuvable");
    expect(page.byTestId("exchange-message")).toEqual([]);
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

  it("says what the conversation cost, whichever of its runs the panel shows, asking for nothing", async () => {
    docks = true;
    // A colleague's branch is none of it.
    const runs = [message(1, null, { cost: 0.01 }), message(2, 1, { cost: 0.02 })];
    runs.push(message(3, 2, { cost: 0.04 }), message(4, 1, { cost: 5 }));
    const page = await chat(runs, { chat: [chatOn(3)] });
    page.reads.length = 0;
    for (const n of [3, 1]) {
      await within(() => page.parts()[n - 1]!).press("Trace");
      await page.press("Vue d’ensemble");
      await page.settle();
      expect(page.text()).toMatch(/Coût de la conversation0,0700/);
    }
    expect(page.reads).not.toContain("exchange");
    const alone = await chat([message(1, null)]);
    await within(() => alone.parts()[0]!).press("Trace");
    await alone.press("Vue d’ensemble");
    await alone.settle();
    expect(alone.text()).toContain("Coût estimé de ce run");
    expect(alone.text()).not.toContain("Coût de la conversation");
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

  const DISCUSS = "Discuter dans le Chat";
  const OPEN = "Ouvrir dans le Chat";
  const without = (denied: string) => WRITER.filter((permission) => permission !== denied);
  const inConversation = { agent_conversation_id: "chs_1" };
  it.each<[string, Partial<EnrichedRun>, string[], string | undefined, string | undefined]>([
    ["one to go on with", {}, WRITER, "/o/acme/s/spc_a/chat?run=run_3", undefined],
    ["one still going", { status: "running" }, WRITER, "/o/acme/s/spc_a/chat?run=run_3", undefined],
    ["a message of theirs", inConversation, WRITER, undefined, "/o/acme/s/spc_a/chat/chs_1"],
    ["one they cannot go on with", { can_message: false }, WRITER, undefined, undefined],
    [
      "one whose question has its answer",
      { status: "input_required", answered: true },
      WRITER,
      undefined,
      undefined,
    ],
    ["one, without the chat", {}, without("chat:read"), undefined, undefined],
    ["one, without writing in the chat", {}, without("chat:write"), undefined, undefined],
    ["one, without the tools of the chat", {}, without("mcp:read"), undefined, undefined],
    [
      "a message of theirs, without the chat",
      inConversation,
      without("chat:read"),
      undefined,
      undefined,
    ],
  ])("offers one action on the page of %s", async (_run, over, permissions, discuss, open) => {
    const page = await view([message(1, null), message(2, 1), message(3, 2, over)], {
      permissions,
    });
    expect(linkOf(page, DISCUSS)).toBe(discuss);
    expect(linkOf(page, OPEN)).toBe(open);
  });

  it.each<[string, string | null, number]>([
    ["reads the run again after a reply to a message that is not the last", "chs_1", 1],
    ["reads nothing more after a reply to a run of no conversation", null, 0],
  ])("%s", async (_reply, agent_conversation_id, again) => {
    const runs = [message(1, null), message(2, 1), message(3, 2, { agent_conversation_id })];
    const next = message(4, 3, { agent_conversation_id: null });
    const read = Promise.withResolvers<void>();
    const page = await view(runs, {
      permissions: WRITER,
      held: { run_4: read.promise },
      post: () => {
        runs.push(next);
        return { ...next, can_message: undefined, agent_conversation_id: undefined, warnings: [] };
      },
    });
    await page.type("Question 4", page.area());
    await page.submit();
    await act(() => Bun.sleep(20));
    // The page is there, the box free again, while the run is read.
    expect(page.address()).toBe("REPLACE run_4");
    expect(page.written()).toEqual([""]);
    expect(linkOf(page, OPEN)).toBe(
      agent_conversation_id ? "/o/acme/s/spc_a/chat/chs_1" : undefined,
    );
    read.resolve();
    await page.settle();
    expect(page.reads.filter((one) => one === "run run_4")).toHaveLength(again);
    expect(linkOf(page, OPEN)).toBeUndefined();
    expect(linkOf(page, DISCUSS)).toBe("/o/acme/s/spc_a/chat?run=run_4");
  });

  it("starts a conversation in the space of the run, from any scope", async () => {
    const page = await view(EXCHANGE, { permissions: WRITER, space: "all" });
    expect(linkOf(page, DISCUSS)).toBe("/o/acme/s/spc_a/chat?run=run_3");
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
  it("renames it and takes it out of the chat, and offers nothing of the assistant's", async () => {
    expect(menuOf(await chat())).toEqual(["Renommer", "Retirer du chat"]);
  });

  it("renames it as any conversation of the chat", async () => {
    const page = await chat(EXCHANGE, { space: "all" });
    const [modal] = page.propsOf(RenameModal);
    expect(modal).toMatchObject({ value: "Contrat Dupont" });
    await act(async () => modal!.onSave("Contrat signé"));
    await page.settle();
    expect(page.writes).toEqual(['PATCH chs_1 {"title":"Contrat signé"}']);
    expect(trail()).toEqual(["Contrat signé"]);
  });

  it("asks before it takes it out, says that its runs stay, then leaves for a new one", async () => {
    const page = await chat();
    await choose(page, "Retirer du chat");
    expect(page.writes).toEqual([]);
    const { says, confirm } = confirmation(page);
    expect(says).toContain("Retirer cette conversation du chat ?");
    expect(says).toContain("« Contrat Dupont » quittera votre chat. Ses runs restent dans Runs.");
    await confirm();
    await page.settle();
    expect(page.writes).toEqual(["DELETE chs_1"]);
    expect(page.address()).toBe("REPLACE chat");
    expect(page.questions()).toEqual([]);
    expect(page.links().map(({ textContent }) => textContent)).not.toContain("Ouvrir dans Runs");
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
    const shown: Shown = { space: "all", chat: [chatOn(3)], unread: {} };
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
      chat: [
        chatOn(3, { agent: { packageId: null, display_name: null, icon: null, color: null } }),
      ],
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
    await choose(page, "Renommer");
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
    expect(menuOf(page)).toContain("Retirer du chat");
  });
});
