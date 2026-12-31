// SPDX-License-Identifier: Apache-2.0

/**
 * « À : », in the box of a new conversation: who is listed, and what choosing one does. The page is
 * mounted for real; the assistant's composer, the module's own, is stood in for by what it is given.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { serializeDirective } from "@appstrate/shared-types/chat/directives";
import { installComposerDocument } from "../../../../../packages/ui/test/composer-document.ts";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { nameOf } from "../../test/mount-node.tsx";

const container = installPlainDocument();
const { focused, choose: chooseFiles } = installComposerDocument();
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
const { attachWith } = await import("../../test/attach-files.ts");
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

/** What the assistant's composer was last given. */
let composer: Composer | null = null;
let chatPage: ReturnType<typeof spyOn>;
beforeEach(() => {
  desktop = false;
  composer = null;
  chatPage = spyOn(chatUi, "ChatPage").mockImplementation((given: Composer) => {
    composer = given;
    return <div data-testid="assistant">{given.recipient}</div>;
  });
});
afterEach(() => {
  chatPage.mockRestore();
  drafts.clear();
});
const NEW = chatUi.NEW_DRAFT_KEY;
/** Written to the assistant: its files go up at once in the personal space, `spc_a`. */
const write = (text: string, ...files: File[]) =>
  act(async () => {
    drafts.write(NEW, text, null);
    const added = files.map((file) => drafts.add(NEW, file, { place: null, after: null }));
    drafts.addTo(NEW, "spc_a", added);
  });
/** The new conversation's message: its text, then its files. */
const message = () => {
  const { text, files } = drafts.get(NEW);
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
const STORAGE = "https://storage.test/";
const pdf = (name: string) => new File(["x"], name, { type: "application/pdf" });

/**
 * The page of a new conversation; `asks`: what an agent, by its name, asks for besides a message;
 * `takes`: those that take attachments. An upload ends once `stored`, which answers it, is called.
 */
async function open({
  space = "spc_a",
  asks = {},
  takes = [],
  ...over
}: Shown & { asks?: Record<string, object>; takes?: string[] } = {}) {
  const sent: { id: string; message: object; input?: object }[] = [];
  const uploads: { to: string; signal: AbortSignal; stored: () => void }[] = [];
  const page = await view([], {
    permissions: WRITER,
    chat: [],
    agents: AGENTS,
    models: [orgModelFixture({ is_default: true })],
    startsWith: { agent: "@acme/veille" },
    agent: (_version?: string, name?: string) => ({
      display_name: name === "bilan" ? "Bilan" : "Veille",
      message_space_ids: ["spc_a", "spc_b"],
      message: { required: false, attachments: takes.includes(name!) },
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
    post: (path, { body, params }) => {
      if (path === "/api/uploads") {
        const to = `${body.name} ${(params as { header?: Record<string, string> }).header!["X-Space-Id"]}`;
        return { uri: `upload://${to}`, url: STORAGE + to, method: "PUT", headers: {} };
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
    if (!url.startsWith?.(STORAGE)) return fetch(url, init);
    const { promise, resolve } = Promise.withResolvers<Response>();
    uploads.push({
      to: url.slice(STORAGE.length),
      signal: init!.signal!,
      stored: () => resolve(new Response()),
    });
    return promise;
  }) as typeof fetch;
  const startsOver = async () => {
    await page.go(`/o/acme/s/${space}/chat`);
    await page.settle();
  };
  await startsOver();
  /** What went up, and where; `store` ends those on their way. */
  const uploaded = () => uploads.map(({ to }) => to);
  const store = async () => {
    await act(async () => uploads.forEach(({ stored }) => stored()));
    await page.settle();
  };
  return { ...page, sent, uploads, uploaded, store, startsOver };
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
const attach = attachWith({ choose: chooseFiles });
const step = (page: Page) => page.propsOf(SpaceStepDialog)[0];
const params = () => new URLSearchParams(window.location.search);
/** The agent and the space the address names. */
const addressed = () => [params().get("agent"), params().get("space")];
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
  it("has what is written, both ways, each under its own conversation", async () => {
    const page = await open({ asks: { veille: FACTURE } });
    const assistantId = composer!.newConversationId;
    const mars = pdf("mars.pdf");
    await write("Relis tone", mars);
    await choose(page, "Veille");
    expect(addressed()).toEqual(["@acme/veille", null]);
    expect(page.address()).toBe("REPLACE chat");
    expect(line(page)).toBe("À : Veille");
    expect(page.written()).toEqual(["Relis tone"]);
    // Its one file field does not take it by itself.
    expect(chips(page)).toEqual([expect.stringContaining("Aucun champ choisi")]);
    expect(page.byTestId("assistant")).toHaveLength(0);

    await page.type("Relis encore", page.area());
    await choose(page, "Mon assistant");
    expect(window.location.search).toBe("");
    expect(composer!.newConversationId).toBe(assistantId);
    expect(message()).toEqual(["Relis encore", mars]);
    expect(page.uploaded()).toEqual(["mars.pdf spc_a"]);
    expect(page.uploads[0]!.signal.aborted).toBe(false);
  });

  it("reads as words the names chosen with `/`, for good, and nothing else changes", async () => {
    const page = await open();
    const skill = serializeDirective({ type: "skill", label: "ton maison", id: "@acme/tone" });
    const helper = serializeDirective({ type: "agent", label: "Relecteur", id: "run-relecteur" });
    await write(`  Relis avec ${skill}\n\npuis\t${helper} : l’été,  déjà…\n`);
    const words = "  Relis avec ton maison\n\npuis\tRelecteur : l’été,  déjà…\n";
    await choose(page, "Veille");
    expect(page.written()).toEqual([words]);
    await choose(page, "Mon assistant");
    expect(message()).toEqual([words]);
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

  it("is not remembered: another new conversation is for the assistant, with what is written", async () => {
    const page = await open();
    const { newConversationId } = composer!;
    await write("Bonjour");
    await choose(page, "Veille");
    await page.type("Bonjour à tous", page.area());
    await page.startsOver();
    expect(line(page)).toBe("À : Mon assistant");
    expect(composer!.newConversationId).not.toBe(newConversationId);
    expect(message()).toEqual(["Bonjour à tous"]);
  });

  it("has what was written to the assistant, by the address of an agent too", async () => {
    const page = await open();
    await write("Bonjour");
    await page.go("/o/acme/s/spc_a/chat?agent=%40acme%2Fveille");
    await page.settle();
    expect(line(page)).toBe("À : Veille");
    expect(page.written()).toEqual(["Bonjour"]);
  });

  it("leaves what was written to the assistant when the agent is no longer available", async () => {
    const page = await open({
      agent: () => {
        throw new ApiError("not_found", "no", 404);
      },
    });
    const skill = serializeDirective({ type: "skill", label: "tone", id: "@acme/tone" });
    await write(`Bonjour ${skill}`);
    await choose(page, "Veille");
    expect(page.text()).toContain("Cet agent n’est pas disponible");
    await page.press("Nouvelle conversation");
    await page.settle();
    expect(page.byTestId("assistant")).toHaveLength(1);
    expect(message()).toEqual([`Bonjour ${skill}`]);
  });

  it("has the caret after the text it is given, from the assistant as from an agent", async () => {
    desktop = true;
    const page = await open();
    await write("Bonjour");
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
    const page = await open();
    focused();
    await choose(page, "Veille");
    expect(focused().map(({ tagName }) => tagName)).toEqual([tag]);
  });
});

describe("the files another recipient is given", () => {
  /** `spc_a` is the personal space, where the assistant works; « Bilan » is offered in the other. */
  const ACROSS = {
    space: "all",
    spaces: { personal: true },
    agents: [agent("Veille"), agent("Bilan", { message_space_ids: ["spc_b"] })],
  } as const;
  const across = (over: Parameters<typeof open>[0] = {}) =>
    open({ ...ACROSS, agents: [...ACROSS.agents], ...over });
  const isAdded = (page: Page) => !page.names().some((name) => name.startsWith("Ajouter dans "));

  it.each<[string, object, string[]]>([
    ["its one field", FACTURE, ["Facture"]],
    ["one of its fields", { ...FACTURE, ...NOTE }, ["Facture", "Note"]],
  ])("wait for %s, then for its space", async (_which, asks, all) => {
    const page = await across({ asks: { bilan: asks } });
    await write("Bonjour", pdf("mars.pdf"));
    await page.store();
    await choose(page, "Bilan");
    await page.submit();
    expect(page.sent).toEqual([]);
    await page.press("Choisir un champ");
    const [menu] = page.propsOf(DropdownMenuContent).filter(({ title }) => title);
    expect(menu!.title).toBe("Où mettre ce fichier ?");
    const fields = heldBy(menu!.children).filter(({ type }) => type === DropdownMenuItem);
    expect(fields.map(({ props }) => props.children)).toEqual(all);
    await act(async () => (fields[0]!.props as { onClick: () => void }).onClick());
    expect(page.uploaded()).toEqual(["mars.pdf spc_a"]);
    await page.press("Ajouter dans ");
    await page.settle();
    expect(page.uploaded()).toEqual(["mars.pdf spc_a", "mars.pdf spc_b"]);
  });

  it("enter another space together, once told, and once each", async () => {
    const page = await across({ takes: ["veille", "bilan"] });
    await write("Compare ces deux contrats", pdf("mars.pdf"), pdf("avril.pdf"));
    await page.store();
    // The agent of the same space has them already.
    await choose(page, "Veille");
    expect(isAdded(page)).toBe(true);
    await choose(page, "Bilan");
    expect(box(page).textContent).toContain("2 fichiers ne sont pas encore dans Studio");
    await page.submit();
    expect(page.sent).toEqual([]);
    await page.press("Ajouter dans ");
    await page.settle();
    await page.store();
    // Back where they already are, nothing is asked.
    await choose(page, "Veille");
    expect(isAdded(page)).toBe(true);
    await choose(page, "Bilan");
    expect(isAdded(page)).toBe(true);
    await page.submit();
    await page.settle();
    const both = ["mars.pdf", "avril.pdf"];
    expect(page.uploaded()).toEqual([
      ...both.map((name) => `${name} spc_a`),
      ...both.map((name) => `${name} spc_b`),
    ]);
    expect(page.sent.map(({ message }) => message)).toEqual([
      {
        text: "Compare ces deux contrats",
        files: both.map((name) => `upload://${name} spc_b`),
      },
    ]);
  });

  it("stay, marked, before one that takes none: nothing leaves until their person decides", async () => {
    const page = await across({ takes: ["veille"] });
    await write("Compare ces deux contrats", pdf("mars.pdf"), pdf("avril.pdf"));
    await page.store();
    await choose(page, "Bilan");
    expect(chips(page)).toHaveLength(2);
    expect(box(page).textContent).toContain("2 fichiers ne peuvent pas être joints");
    expect(isAdded(page)).toBe(true);
    await page.submit();
    expect(page.sent).toEqual([]);
    // Another recipient, which takes them.
    await choose(page, "Veille");
    await page.submit();
    await page.settle();
    expect(page.sent).toHaveLength(1);
    // Or the text alone.
    await choose(page, "Bilan");
    await page.press("Retirer mars.pdf");
    await page.submit();
    expect(page.sent).toHaveLength(1);
    await page.press("Retirer avril.pdf");
    await page.submit();
    await page.settle();
    expect(page.sent[1]!.message).toEqual({ text: "Compare ces deux contrats" });
    expect(page.uploaded()).toEqual(["mars.pdf spc_a", "avril.pdf spc_a"]);
  });

  it("end their upload where it was going, which serves there alone", async () => {
    const page = await across({ takes: ["veille", "bilan"] });
    await write("Bonjour", pdf("mars.pdf"));
    await choose(page, "Bilan");
    expect(page.uploads[0]!.signal.aborted).toBe(false);
    expect(isAdded(page)).toBe(false);
    await page.store();
    expect(isAdded(page)).toBe(false);
    await page.submit();
    expect(page.sent).toEqual([]);
    await choose(page, "Veille");
    await page.submit();
    await page.settle();
    expect(page.sent.map(({ message }) => message)).toEqual([
      { text: "Bonjour", files: ["upload://mars.pdf spc_a"] },
    ]);
    expect(page.uploaded()).toEqual(["mars.pdf spc_a"]);
  });

  it("fill no field of the next agent, though it has one of the same name", async () => {
    const page = await open({ asks: { veille: FACTURE, bilan: FACTURE } });
    await choose(page, "Veille");
    await page.type("Bonjour", page.area());
    await attach(page, "Facture", pdf("mars.pdf"));
    await page.store();
    await choose(page, "Bilan");
    expect(chips(page)).toEqual([expect.stringContaining("Aucun champ choisi")]);
    await page.submit();
    expect(page.sent).toEqual([]);
    await choose(page, "Veille");
    await page.submit();
    await page.settle();
    expect(page.sent.map(({ input }) => input)).toEqual([{ facture: "upload://mars.pdf spc_a" }]);
  });
});

describe("in « Tous les espaces »", () => {
  const BOTH = {
    space: "all",
    agents: [agent("Veille", { message_space_ids: ["spc_a", "spc_b"] }), agent("Bilan")],
  } as const;

  it("asks for the space of an agent offered in several, in the words of a discussion", async () => {
    const page = await open({ ...BOTH, agents: [...BOTH.agents] });
    await write("Bonjour");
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

describe("a text prepared elsewhere", () => {
  const AT = "/o/acme/s/spc_a/chat";
  const to = async (page: Page, address: string | -1, prepared?: string) => {
    await page.go(address, prepared === undefined ? undefined : chatDraftState(prepared));
    await page.settle();
  };

  it("lands below what is written, once: Back finds it as its person left it", async () => {
    const page = await open();
    await write("Bonjour");
    await to(page, AT, "Crée un agent");
    expect(message()).toEqual(["Bonjour\n\nCrée un agent"]);
    await write("Crée un petit agent");
    await to(page, `${AT}/chs_1`);
    await to(page, -1);
    expect(message()).toEqual(["Crée un petit agent"]);
    await write("");
    await to(page, `${AT}/chs_1`);
    await to(page, -1);
    expect(message()).toEqual([""]);
  });

  it("lands again when it is asked for again", async () => {
    const page = await open();
    await to(page, AT, "Crée un agent");
    await to(page, `${AT}/chs_1`);
    await to(page, AT, "Crée un agent");
    expect(message()).toEqual(["Crée un agent\n\nCrée un agent"]);
  });
});
