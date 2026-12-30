// SPDX-License-Identifier: Apache-2.0

/**
 * « À : », in the box of a new conversation: who is listed, and what choosing one does. The page is
 * mounted for real; the assistant's composer, the module's own, is stood in for by what it is given.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, Children, isValidElement, type ReactElement, type ReactNode } from "react";
import type { NewMessage } from "@appstrate/module-chat/ui";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { nameOf } from "../../test/mount-node.tsx";

const container = installPlainDocument();
/** Its reader has a wide screen and a mouse. */
let desktop = false;
installSpaStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: desktop, addEventListener() {}, removeEventListener() {} }),
});

const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { Modal } = await import("../../components/modal.tsx");
const { RecipientLineSkeleton } = await import("../../components/loading-skeletons.tsx");
const { RetryAlert } = await import("../../components/retry-alert.tsx");
const { SpaceStepDialog } = await import("../../components/space-step-dialog.tsx");
const { orgModelFixture } = await import("../../test/org-model-fixture.ts");
const { CommandEmpty, CommandInput, CommandItem } =
  await import("@appstrate/ui/components/command");
const { DropdownMenuContent, DropdownMenuItem } =
  await import("@appstrate/ui/components/dropdown-menu");
const { PopoverContent } = await import("@appstrate/ui/components/popover");
const chatUi = await import("@appstrate/module-chat/ui");
const { runPage } = await import("../../test/run-page.tsx");
const { drafts } = await import("../../stores/composer-drafts.ts");
const { chatDraftState } = await import("../../lib/creation-handoff.ts");
const { ChatModulePage } = await import("./chat-page.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["common", "agents", "settings", "chat"]);

const { view } = runPage(container, <ChatModulePage />);
type Page = Awaited<ReturnType<typeof view>>;
type Shown = NonNullable<Parameters<typeof view>[1]>;
type Composer = Pick<
  Parameters<typeof chatUi.ChatPage>[0],
  "newConversationId" | "recipient" | "conversationId"
>;

/** What the assistant's composer was last given, and what is written in it. */
let composer: Composer | null = null;
let written: NewMessage = { text: "", files: [] };
let chatPage: ReturnType<typeof spyOn>;
beforeEach(() => {
  desktop = false;
  composer = null;
  written = { text: "", files: [] };
  chatPage = spyOn(chatUi, "ChatPage").mockImplementation((given: Composer) => {
    composer = given;
    return <div data-testid="assistant">{given.recipient?.({ take: () => written })}</div>;
  });
});
afterEach(() => {
  chatPage.mockRestore();
  drafts.clear();
});
/** The message to the assistant: its text, then its files. */
const forAssistant = () => {
  const { text, files } = drafts.get(chatUi.NEW_DRAFT_KEY);
  return [text, ...files.map(({ source }) => source)];
};

const WRITER = ["runs:read", "agents:read", "agents:run", "chat:read", "chat:write", "mcp:read"];
const agent = (name: string, over: object = {}) => ({
  id: `@acme/${name.toLowerCase()}`,
  display_name: name,
  message_space_ids: ["spc_a"],
  ...over,
});
const AGENTS = [agent("Veille"), agent("Bilan")];
const PDF = { type: "string", format: "uri", contentMediaType: "application/pdf" };
const FACTURE = { facture: { ...PDF, title: "Facture" } };
const NOTE = { note: { ...PDF, title: "Note" } };
const STORAGE = "https://storage.test/put";
const pdf = (name: string) => new File(["x"], name, { type: "application/pdf" });

/** The page of a new conversation; `asks`: what an agent, by its name, asks for besides a message. */
async function open({
  space = "spc_a",
  asks = {},
  ...over
}: Shown & { asks?: Record<string, object> } = {}) {
  const sent: { id: string; message: object; input?: object }[] = [];
  const uploads: (AbortSignal | null | undefined)[] = [];
  const page = await view([], {
    permissions: WRITER,
    chat: [],
    agents: AGENTS,
    models: [orgModelFixture({ is_default: true })],
    startsWith: { agent: "@acme/veille" },
    agent: (_version?: string, name?: string) => ({
      display_name: name === "bilan" ? "Bilan" : "Veille",
      message_space_ids: ["spc_a", "spc_b"],
      message: { required: false, attachments: false },
      input: {
        schema: {
          type: "object",
          properties: asks[name!] ?? {},
          required: Object.keys(asks[name!] ?? {}).filter((key) => key === "ton"),
        },
        locked_fields: [],
        in_force: { values: {}, sources: {} },
        file_constraints: { facture: { accept: ".pdf" } },
      },
    }),
    post: (path, { body }) => {
      if (path === "/api/uploads") {
        return { uri: `upload://${body.name}`, url: STORAGE, method: "PUT", headers: {} };
      }
      const { agent_conversation_id: id, message, input } = body;
      sent.push({ id: String(id), message, input } as (typeof sent)[number]);
      throw new ApiError("invalid_request", "non", 400);
    },
    ...over,
    space,
  });
  const { fetch } = globalThis;
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    if (url !== STORAGE) return fetch(url, init);
    uploads.push(init?.signal);
    return new Promise<Response>(() => {});
  }) as typeof fetch;
  const startsOver = async () => {
    await page.go(`/o/acme/s/${space}/chat`);
    await page.settle();
  };
  await startsOver();
  return { ...page, sent, uploads, startsOver };
}

type Held = ReactElement<{ children?: ReactNode }>;
const heldBy = (node: ReactNode): Held[] =>
  Children.toArray(node).flatMap((each) =>
    isValidElement<{ children?: ReactNode }>(each)
      ? [each as Held, ...heldBy(each.props.children)]
      : [],
  );
/** What the list holds: a portal draws nothing on the plain document. */
const listOf = (page: Page) =>
  page.propsOf(PopoverContent).flatMap(({ children }) => heldBy(children));
const rows = (page: Page) =>
  listOf(page)
    .filter(({ type }) => type === CommandItem)
    .map(({ props }) => {
      const row = props as Parameters<typeof CommandItem>[0];
      const [, label] = Children.toArray(row.children) as ReactElement<{ children: string }>[];
      return { name: label!.props.children, current: !!row["aria-current"], row };
    });
const names = (page: Page) => rows(page).map(({ name }) => name);
const choose = async (page: Page, name: string) => {
  await act(async () => rows(page).find((row) => row.name === name)!.row.onSelect!(name));
  await page.settle();
};
const search = (page: Page, words: string) =>
  act(async () => {
    const input = listOf(page).find(({ type }) => type === CommandInput)!;
    (input.props as Parameters<typeof CommandInput>[0]).onValueChange!(words);
  });
/** The name of the line's button. */
const line = (page: Page) => page.names().find((name) => name.startsWith("À :"));
const box = (page: Page) => page.byTestId("exchange-message")[0]!;
const chips = (page: Page) => page.byTestId("message-file").map((chip) => chip.textContent ?? "");
const step = (page: Page) => page.propsOf(SpaceStepDialog)[0];
const params = () => new URLSearchParams(window.location.search);
/** The agent and the space the address names. */
const addressed = () => [params().get("agent"), params().get("space")];
/** What asks which field the files are for. */
const fieldMenu = (page: Page) =>
  page.propsOf(DropdownMenuContent).find(({ title }) => typeof title === "string");

describe("the list of « À : »", () => {
  it("is the assistant, then by name the agents that take a message", async () => {
    const page = await open({
      agents: [
        ...AGENTS,
        agent("Muet", { message_space_ids: [] }),
        agent("Ancien", { message_space_ids: undefined }),
        agent("Mon double", { is_assistant: true }),
        agent("Ailleurs", { message_space_ids: ["spc_b"] }),
      ],
    });
    expect(line(page)).toBe("À : Mon assistant");
    expect(names(page)).toEqual(["Mon assistant", "Bilan", "Veille"]);
    expect(rows(page).map(({ current }) => current)).toEqual([true, false, false]);
  });

  it("is searched by name, and says who is listed when no one is found", async () => {
    const page = await open();
    await search(page, "bil");
    expect(names(page)).toEqual(["Bilan"]);
    await search(page, "zzz");
    expect(names(page)).toEqual([]);
    const empty = listOf(page).find(({ type }) => type === CommandEmpty)!;
    expect(empty.props.children).toBe(
      "Aucun résultat. Seuls les agents qui prennent un message sont proposés.",
    );
  });

  it.each<[string, Shown]>([
    ["no agent takes a message", { agents: [agent("Muet", { message_space_ids: [] })] }],
    ["its reader may not launch", { permissions: WRITER.filter((one) => one !== "agents:run") }],
    ["its reader may not read runs", { permissions: WRITER.filter((one) => one !== "runs:read") }],
    ["its reader may not write", { permissions: WRITER.filter((one) => one !== "chat:write") }],
  ])("is not there, nor its place, when %s", async (_why, over) => {
    const page = await open(over);
    expect(page.byTestId("assistant")).toHaveLength(1);
    expect(page.byTestId("assistant")[0]!.childNodes).toHaveLength(0);
  });

  describe("when the agents cannot be read", () => {
    /** The first read fails, the next one waits for `answer`. */
    const failing = (error: Error) => {
      const { promise, resolve } = Promise.withResolvers<typeof AGENTS>();
      let reads = 0;
      const agents = () => {
        reads += 1;
        if (reads === 1) throw error;
        return promise;
      };
      return { agents, answer: () => resolve(AGENTS) };
    };
    const failure = (page: Page) =>
      listOf(page).find(({ type }) => type === RetryAlert)?.props as
        Parameters<typeof RetryAlert>[0] | undefined;

    it("stays for the assistant, says so, and reads them again when asked", async () => {
      const { agents, answer } = failing(new ApiError("internal_error", "no", 500));
      const page = await open({ agents });
      expect(line(page)).toBe("À : Mon assistant");
      await page.press("À : Mon assistant");
      expect(names(page)).toEqual(["Mon assistant"]);
      expect(failure(page)?.message).toBe("Les agents n’ont pas pu être chargés.");
      await search(page, "zzz");
      expect(listOf(page).some(({ type }) => type === CommandEmpty)).toBe(false);
      await search(page, "");
      await act(async () => failure(page)!.onRetry());
      await act(() => Bun.sleep(20));
      expect(failure(page)).toBeUndefined();
      expect(line(page)).toBe("À : Mon assistant");
      answer();
      await page.settle();
      expect(names(page)).toEqual(["Mon assistant", "Bilan", "Veille"]);
      expect(failure(page)).toBeUndefined();
    });

    it("says so in the box of an agent", async () => {
      const { agents } = failing(new TypeError("Failed to fetch"));
      const page = await open({ agents });
      await page.go("/o/acme/s/spc_a/chat?agent=%40acme%2Fveille");
      await page.settle();
      expect(line(page)).toBe("À : Veille");
      expect(names(page)).toEqual(["Mon assistant"]);
      expect(failure(page)).toBeDefined();
    });

    it("offers nothing to who may not read them", async () => {
      const { agents } = failing(new ApiError("forbidden", "no", 403));
      const page = await open({ agents });
      expect(line(page)).toBeUndefined();
      await page.go("/o/acme/s/spc_a/chat?agent=%40acme%2Fveille");
      await page.settle();
      expect(line(page)).toBe("À : Veille");
      expect(failure(page)).toBeUndefined();
    });
  });

  it("has its place held while it is read", async () => {
    let answer = () => {};
    const agentsHeld = new Promise<void>((resolve) => (answer = resolve));
    const page = await open({ agentsHeld });
    expect(page.propsOf(RecipientLineSkeleton)).toHaveLength(1);
    answer();
    await page.settle();
    expect(page.propsOf(RecipientLineSkeleton)).toHaveLength(0);
    expect(line(page)).toBe("À : Mon assistant");
  });
});

describe("another recipient", () => {
  it("takes what is written, both ways, each under its own conversation", async () => {
    const page = await open({ asks: { veille: FACTURE }, spaces: { personal: true } });
    const assistantId = composer!.newConversationId;
    const mars = pdf("mars.pdf");
    written = { text: "Relis tone", files: [mars] };
    await choose(page, "Veille");
    expect(addressed()).toEqual(["@acme/veille", null]);
    expect(page.address()).toBe("REPLACE chat");
    expect(line(page)).toBe("À : Veille");
    expect(page.written()).toEqual(["Relis tone"]);
    // Its one file field took it.
    expect(chips(page)).toHaveLength(1);
    expect(page.uploads).toHaveLength(1);
    expect(page.byTestId("assistant")).toHaveLength(0);

    await page.type("Relis encore", page.area());
    await choose(page, "Mon assistant");
    expect(window.location.search).toBe("");
    expect(composer!.newConversationId).toBe(assistantId);
    expect(forAssistant()).toEqual(["Relis encore", mars]);
    // The upload is that agent's: given up with it. The assistant's goes to the personal space.
    expect(page.uploads.map((signal) => signal!.aborted)).toEqual([true, false]);
  });

  it("keeps the text and drops the fields from an agent to another, and finds its first again", async () => {
    const page = await open({ asks: { veille: { ton: { type: "string" } } } });
    await choose(page, "Veille");
    await page.type("formel");
    await page.type("Bonjour", page.area());
    await page.submit();
    await page.settle();
    await choose(page, "Bilan");
    expect(line(page)).toBe("À : Bilan");
    expect(page.written()).toEqual(["Bonjour"]);
    await page.submit();
    await page.settle();
    await choose(page, "Veille");
    expect(box(page).textContent).toContain("À remplir");
    await page.type("bref");
    await page.submit();
    await page.settle();
    const [first, second, again] = page.sent;
    const message = { text: "Bonjour" };
    expect(first).toEqual({ id: first!.id, message, input: { ton: "formel" } });
    expect(second).toEqual({ id: second!.id, message });
    expect(again).toEqual({ id: first!.id, message, input: { ton: "bref" } });
    expect(second!.id).not.toBe(first!.id);
  });

  it("changes nothing when it is the same", async () => {
    const page = await open();
    const { newConversationId } = composer!;
    await choose(page, "Mon assistant");
    expect(page.address()).toBe("PUSH chat");
    expect(composer!.newConversationId).toBe(newConversationId);
  });

  it("is not remembered: another new conversation is for the assistant, with nothing written", async () => {
    const page = await open();
    const { newConversationId } = composer!;
    written = { text: "Bonjour", files: [] };
    await choose(page, "Veille");
    await page.startsOver();
    expect(line(page)).toBe("À : Mon assistant");
    expect(composer!.newConversationId).not.toBe(newConversationId);
    expect(forAssistant()).toEqual([""]);
  });

  it("gives what was written back to the assistant when the agent is no longer available", async () => {
    const page = await open({
      agent: () => {
        throw new ApiError("not_found", "no", 404);
      },
    });
    written = { text: "Bonjour", files: [] };
    await choose(page, "Veille");
    expect(page.text()).toContain("Cet agent n’est pas disponible");
    await page.press("Nouvelle conversation");
    await page.settle();
    expect(forAssistant()).toEqual(["Bonjour"]);
  });

  it("has the caret after the text it is given, from the assistant as from an agent", async () => {
    desktop = true;
    const page = await open();
    written = { text: "Bonjour", files: [] };
    await choose(page, "Veille");
    expect(page.area()!.selectionStart).toBe("Bonjour".length);
    await page.type("Bonjour à tous", page.area());
    await choose(page, "Bilan");
    expect(page.area()!.selectionStart).toBe("Bonjour à tous".length);
  });

  it.each([
    ["the field, with a mouse", true, "TEXTAREA"],
    ["the line, on touch: no keyboard comes up", false, "BUTTON"],
  ])("leaves the focus in the box: on %s", async (_where, mouse, tag) => {
    desktop = mouse;
    const create = document.createElement;
    const focused: string[] = [];
    document.createElement = (name: string) => {
      const element = create.call(document, name);
      element.focus = () => void focused.push(element.tagName);
      return element;
    };
    try {
      const page = await open();
      focused.length = 0;
      await choose(page, "Veille");
      expect(focused).toEqual([tag]);
    } finally {
      document.createElement = create;
    }
  });
});

describe("the files another recipient is given", () => {
  const given = async (asks: object, ...files: File[]) => {
    const page = await open({ asks: { veille: asks } });
    written = { text: "Bonjour", files };
    await choose(page, "Veille");
    return page;
  };

  it("are asked about when several fields take one, and stay when none is chosen", async () => {
    const page = await given({ ...FACTURE, ...NOTE }, pdf("mars.pdf"));
    expect(fieldMenu(page)?.title).toBe("Où mettre ce fichier ?");
    expect(page.uploads).toHaveLength(0);
    expect(chips(page)[0]).toContain("mars.pdf");
    expect(box(page).textContent).toContain("sans cela, il ne sera pas envoyé");
    // What they are not in goes without them.
    await page.submit();
    await page.settle();
    expect(page.sent).toEqual([{ id: page.sent[0]!.id, message: { text: "Bonjour" } }]);
    const items = heldBy(fieldMenu(page)!.children).filter(({ type }) => type === DropdownMenuItem);
    const facture = items.find(({ props }) => props.children === "Facture")!;
    await act(async () => (facture.props as { onClick: () => void }).onClick());
    await page.settle();
    expect(page.uploads).toHaveLength(1);
    expect(fieldMenu(page)).toBeUndefined();
    expect(chips(page)).toHaveLength(1);
  });

  it("stay, said once not to be sent, when the agent takes none", async () => {
    const page = await given({}, pdf("mars.pdf"), pdf("avril.pdf"));
    expect(chips(page)[0]).toContain("mars.pdf");
    expect(box(page).textContent?.split("L’agent ne prend pas de fichier")).toHaveLength(2);
    expect(box(page).textContent).toContain("ceux-ci ne seront pas envoyés");
    await page.submit();
    await page.settle();
    expect(page.sent).toEqual([{ id: page.sent[0]!.id, message: { text: "Bonjour" } }]);
  });

  it("say why its field refuses one, which stays", async () => {
    const page = await given(FACTURE, new File(["x"], "photo.png", { type: "image/png" }));
    expect(chips(page)[0]).toContain("Extension non autorisée");
    expect(page.uploads).toHaveLength(0);
  });
});

describe("in « Tous les espaces »", () => {
  const BOTH = {
    space: "all",
    agents: [agent("Veille", { message_space_ids: ["spc_a", "spc_b"] }), agent("Bilan")],
  } as const;

  it("asks for the space of an agent offered in several, in the words of a discussion", async () => {
    const page = await open({ ...BOTH, agents: [...BOTH.agents] });
    written = { text: "Bonjour", files: [] };
    await choose(page, "Veille");
    expect(step(page)).toMatchObject({
      title: "Discuter avec “Veille” dans quel espace ?",
      confirm: "Discuter",
    });
    expect(step(page)!.spaces.map(({ id }) => id)).toEqual(["spc_a", "spc_b"]);
    expect(addressed()).toEqual([null, null]);

    await act(async () => step(page)!.onClose());
    expect(step(page)).toBeUndefined();
    expect(addressed()).toEqual([null, null]);
    expect(line(page)).toBe("À : Mon assistant");

    await choose(page, "Veille");
    await act(async () => step(page)!.onConfirm("spc_b"));
    await page.settle();
    expect(step(page)).toBeUndefined();
    expect(addressed()).toEqual(["@acme/veille", "spc_b"]);
    expect(page.written()).toEqual(["Bonjour"]);
  });

  it("names the space on the line, and changes it when the same agent is chosen again", async () => {
    const page = await open({ ...BOTH, agents: [...BOTH.agents] });
    await choose(page, "Veille");
    await act(async () => step(page)!.onConfirm("spc_b"));
    await page.settle();
    expect(line(page)).toMatch(/^À : Veille, ./);
    const there = line(page);
    await page.type("Bonjour", page.area());
    await choose(page, "Veille");
    expect(step(page)!.ownerSpaceId).toBe("spc_b");
    await act(async () => step(page)!.onConfirm("spc_a"));
    await page.settle();
    expect(addressed()).toEqual(["@acme/veille", "spc_a"]);
    expect(line(page)).not.toBe(there);
    expect(page.written()).toEqual(["Bonjour"]);
  });

  it("opens the step on the personal space when it is offered, else on none", async () => {
    const opened = async (space_ids: string[]) => {
      const page = await open({
        ...BOTH,
        spaces: { personal: true },
        agents: [agent("Veille", { message_space_ids: space_ids })],
      });
      await choose(page, "Veille");
      const [body] = heldBy(
        page.propsOf(Modal).find(({ title }) => title === step(page)?.title)!.children,
      );
      return (body!.props as { value: string | null }).value;
    };
    expect(await opened(["spc_b", "spc_a"])).toBe("spc_a");
    expect(await opened(["spc_b", "spc_c"])).toBeNull();
  });

  it("takes the only space of an agent without asking", async () => {
    const page = await open({ ...BOTH, agents: [...BOTH.agents] });
    await choose(page, "Bilan");
    expect(step(page)).toBeUndefined();
    expect(addressed()).toEqual(["@acme/bilan", "spc_a"]);
    expect(nameOf(page.area()!)).toBe("Message à Bilan");
  });
});

it("puts a text prepared elsewhere once in the message to the assistant, under what is written", async () => {
  const page = await open();
  drafts.write(chatUi.NEW_DRAFT_KEY, "Bonjour", null);
  const at = "/o/acme/s/spc_a/chat";
  for (const to of [at, `${at}/chs_1`, at]) {
    await page.go(to, to === at ? chatDraftState("Crée un agent") : undefined);
    await page.settle();
  }
  expect(forAssistant()).toEqual(["Bonjour\n\nCrée un agent"]);
});
