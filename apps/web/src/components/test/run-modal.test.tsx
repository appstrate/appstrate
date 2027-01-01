// SPDX-License-Identifier: Apache-2.0

/** What « Lancer » asks for, then sends: the agent's message and, apart, its parameters. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { createStore, useStore } from "zustand";
import type { JSONSchema7 } from "@appstrate/core/form";
import type { AgentDetail } from "@appstrate/shared-types";
import { installComposerDocument } from "../../../../../packages/ui/test/composer-document.ts";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { reporter } from "../../test/agent-detail.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
const composer = installComposerDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { placesOf, PLUS, toldOf } = await import("../../test/attach-files.ts");
const { dialogForm } = await import("../../test/dialog-form.tsx");
const { inAcme } = await import("../../test/mount-node.tsx");
const { memberSpaceClient, testSpace } = await import("../../test/space-context.ts");
const { drafts, uploads } = await import("../../stores/composer-drafts.ts");
const { RunAgentButton } = await import("../run-agent-button.tsx");
// Loaded here: the first test that draws a form would wait for it.
await import("@appstrate/ui/schema-form");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount, spies } = inAcme(container);
const SPACES = [testSpace("spc_a", ["agents:read", "agents:run"])];
/** The app's: as the drafts do, it outlives each page of a test. */
let queryClient: QueryClient;
beforeEach(() => {
  queryClient = memberSpaceClient(SPACES);
});
afterEach(() => {
  drafts.clear();
  uploads.clear();
});
const NOTHING = { object: "list", data: [], total: 0, hasMore: false };
const DRAFT = "launch:@acme/reporter:spc_a";
const NEEDS = "Cet agent a besoin d’un message pour démarrer : écrivez-en un.";

const TOPIC: JSONSchema7 = { type: "string", title: "Sujet", default: "hebdo" };
const LETTER: JSONSchema7 = { type: "string", title: "Lettre type", default: "Bonjour" };
const INVOICE: JSONSchema7 = {
  type: "string",
  format: "uri",
  contentMediaType: "application/pdf",
  title: "Facture",
};
const input = (properties: Record<string, JSONSchema7>, required: string[] = []) => ({
  schema: { type: "object" as const, properties, required },
  values: {},
  locked_fields: [],
  organization: { values: {} },
  in_force: { values: {}, sources: {} },
});

/** The reader on « Lancer » of an agent, pressed: its form, and what was sent. */
async function pressed(over: Partial<AgentDetail>, { answer }: { answer?: () => unknown } = {}) {
  const sent: unknown[] = [];
  /** Held uploads, by the name of their file. */
  const held: Record<string, Promise<unknown>> = {};
  spies.push(
    spyOn(client, "GET").mockImplementation((async (path: string) => ({
      data: path.endsWith("/model")
        ? { in_force: { value: { modelId: null, generation: null } } }
        : NOTHING,
      response: new Response(),
    })) as never),
    spyOn(client, "POST").mockImplementation((async (
      path: string,
      { body }: { body: { name: string } },
    ) => {
      if (path === "/api/uploads") {
        await held[body.name];
        return { data: { uri: `upload://${body.name}`, url: "https://storage.test/put" } };
      }
      sent.push(JSON.parse(JSON.stringify(body)));
      return { data: answer?.() ?? { id: "run_1", spaceId: "spc_a", warnings: [] } };
    }) as never),
    spyOn(globalThis, "fetch").mockImplementation((async () => new Response()) as never),
  );
  const agent = createStore(() =>
    reporter({ space_ids: ["spc_a"], home_space_id: "spc_a", ...over }),
  );
  const Button = () => <RunAgentButton packageId="@acme/reporter" detail={useStore(agent)} />;
  const page = await mount(
    <Button />,
    SPACES,
    "/o/acme/s/spc_a/agents/@acme/reporter",
    queryClient,
  );
  const open = async () => {
    await page.press("Lancer");
    return dialogForm(page, mount, SPACES, composer);
  };
  const publish = (version: string) => act(async () => agent.setState({ version }));
  return { ...(await open()), sent, held, reopen: open, publish, leave: page.unmount };
}

const file = (name: string, type = "application/pdf") => new File(["x"], name, { type });

describe("« Lancer » of an agent that takes a message", () => {
  it("asks for its message first, and launches without one it may do without", async () => {
    const form = await pressed({ message: { required: false, attachments: false } });
    expect(form.title()).toBe("Lancer Rapporteur");
    expect(form.message()).toBeDefined();
    expect(form.text()).not.toContain(NEEDS);
    expect(form.names()).not.toContain(PLUS);
    expect(form.launches()).toBe(true);
    await form.submit();
    expect(form.sent).toEqual([{}]);
  });

  it("waits for a message it needs, and says so", async () => {
    const form = await pressed({ message: { required: true, attachments: false } });
    expect(form.text()).toContain(NEEDS);
    expect(form.launches()).toBe(false);
    await form.write("  ");
    expect(form.launches()).toBe(false);
    await form.enter();
    expect(form.sent).toEqual([]);
    await form.write(" Trie mes courriels\n");
    expect(form.launches()).toBe(true);
    expect(form.text()).not.toContain(NEEDS);
    await form.enter({ shiftKey: true });
    await form.enter({ isComposing: true });
    expect(form.sent).toEqual([]);
    await form.enter();
    // Word for word: what it is told may be laid out.
    expect(form.sent).toEqual([{ message: { text: " Trie mes courriels\n" } }]);
  });

  it.each(["1.0.0", "2.0.0"])(
    "joins files to the message, one alone being a message, and waits for a press once they are up, at version %s",
    async (version) => {
      const form = await pressed({
        message: { required: true, attachments: true },
        input: input({ facture: INVOICE }),
      });
      let uploaded = () => {};
      form.held["photo.png"] = new Promise<void>((land) => (uploaded = land));
      await form.attach(file("photo.png", "image/png"));
      await form.settle();
      expect(form.files()).toEqual(["Retirer photo.png"]);
      expect(form.text()).toContain("Un fichier est en cours de téléversement.");
      expect(form.launches()).toBe(false);
      await form.enter();
      await form.submit();
      expect(form.isPending()).toBe(false);
      await form.publish(version);
      uploaded();
      await form.settle();
      expect(form.sent).toEqual([]);
      expect(form.launches()).toBe(true);
      await form.submit();
      expect(form.sent).toEqual([{ message: { files: ["upload://photo.png"] } }]);
    },
  );

  it("takes the files of its fields in the box, each by its name, its other parameters under it", async () => {
    const pieces: JSONSchema7 = { type: "array", items: INVOICE, title: "Pièces", minItems: 2 };
    const facture = { ...INVOICE, description: "Celle du mois" };
    const form = await pressed({
      message: { required: false, attachments: true },
      input: input({ sujet: TOPIC, message: LETTER, facture, pieces }, ["facture"]),
    });
    expect(placesOf(form)).toEqual(["Joindre au message", "Facture", "Pièces"]);
    expect(toldOf(form, "Joindre au message")).toBeUndefined();
    expect(toldOf(form, "Facture")).toBe("Celle du mois · Formats acceptés : .pdf");
    expect(!!form.field("root_facture")).toBe(false);
    expect(form.text()).toContain("À remplir : Facture.");
    await form.write("Et là ?");
    // A file of the message is not the one a field requires.
    await form.attach(file("note.pdf"));
    await form.settle();
    expect(form.text()).toContain("À remplir : Facture.");
    expect(form.launches()).toBe(false);
    await form.submit();
    await form.enter();
    await form.attachTo("Facture", file("mars.pdf"));
    await form.attachTo("Pièces", file("avril.pdf"));
    await form.settle();
    expect(form.text()).toContain("À remplir : Pièces (2 fichiers minimum).");
    expect(form.launches()).toBe(false);
    await form.attachTo("Pièces", file("mai.pdf"));
    await form.settle();
    expect(form.sent).toEqual([]);
    await form.press("Avancé");
    await form.type("Cher client", "root_message");
    await form.submit();
    expect(form.sent).toEqual([
      {
        message: { text: "Et là ?", files: ["upload://note.pdf"] },
        input: {
          facture: "upload://mars.pdf",
          pieces: ["upload://avril.pdf", "upload://mai.pdf"],
          message: "Cher client",
        },
      },
    ]);
  });

  it.each([
    ["shown to its reader", { facture: "appfile://file_1" }],
    ["not shown to them", {}],
  ])(
    "says that the settings give a field its file, %s, which stands until another is given",
    async (_, values) => {
      const form = await pressed({
        message: { required: false, attachments: true },
        input: {
          ...input({ facture: INVOICE }, ["facture"]),
          in_force: { values, sources: { facture: "space" } },
        },
      });
      const told =
        "Formats acceptés : .pdf · Fourni par les réglages de l’agent, sauf si vous ajoutez un fichier";
      expect(toldOf(form, "Facture")).toBe(told);
      expect([form.files(), form.launches()]).toEqual([[], true]);
      await form.submit();
      const again = await form.reopen();
      await again.attachTo("Facture", file("mars.pdf"));
      await again.settle();
      await again.submit();
      expect(form.sent).toEqual([{}, { input: { facture: "upload://mars.pdf" } }]);
    },
  );

  it("keeps the text, the files and the parameters of a launch that is refused", async () => {
    const form = await pressed(
      { message: { required: true, attachments: true }, input: input({ facture: INVOICE }) },
      {
        answer: () => {
          throw new ApiError("message_too_large", "no", 400);
        },
      },
    );
    await form.write("Un long message");
    await form.attach(file("note.pdf"));
    await form.attachTo("Facture", file("mars.pdf"));
    await form.settle();
    await form.submit();
    expect(form.sent).toHaveLength(1);
    expect(form.isOpen()).toBe(true);
    expect(form.message()!.value).toBe("Un long message");
    expect(form.files()).toEqual(["Retirer note.pdf", "Retirer mars.pdf"]);
    expect(form.launches()).toBe(true);
  });

  it("keeps what is written when it closes, and is over once its launch is accepted", async () => {
    const form = await pressed({ message: { required: false, attachments: true } });
    await form.write("Trie");
    await form.attach(file("note.pdf"));
    await form.settle();
    await form.close();
    expect(form.isOpen()).toBe(false);
    const again = await form.reopen();
    expect(again.message()!.value).toBe("Trie");
    expect(again.files()).toEqual(["Retirer note.pdf"]);
    await again.submit();
    expect(form.sent).toEqual([{ message: { text: "Trie", files: ["upload://note.pdf"] } }]);
    expect(again.isOpen()).toBe(false);
    expect(drafts.get(DRAFT)).toMatchObject({ text: "", files: [] });
  });

  it("is over with its launch too when the box held the file of a field alone", async () => {
    const form = await pressed({
      message: { required: false, attachments: false },
      input: input({ facture: INVOICE }),
    });
    await form.attachTo("Facture", file("mars.pdf"));
    await form.settle();
    expect(form.files()).toEqual(["Retirer mars.pdf"]);
    await form.submit();
    expect(form.sent).toEqual([{ input: { facture: "upload://mars.pdf" } }]);
    expect((await form.reopen()).files()).toEqual([]);
  });
});

describe("« Lancer » of an agent whose launch is on its way, its page left and opened again", () => {
  it.each<[string, () => unknown, string]>([
    ["accepted, it is over", () => ({ id: "run_1", spaceId: "spc_a", warnings: [] }), ""],
    [
      "refused, it may leave again",
      () => {
        throw new ApiError("message_too_large", "no", 400);
      },
      "Paie la facture",
    ],
  ])("is locked until that launch settles: %s", async (_, answered, text) => {
    const agent = { message: { required: true, attachments: false } };
    const settled = Promise.withResolvers<void>();
    const answer = () => settled.promise.then(answered);
    const left = await pressed(agent, { answer });
    await left.write("Paie la facture");
    await left.submit();
    left.leave();

    const form = await pressed(agent, { answer });
    expect(form.message()!.value).toBe("Paie la facture");
    expect(form.isPending()).toBe(true);
    await form.submit();
    expect(form.sent).toEqual([]);

    settled.resolve();
    await form.settle();
    expect(form.isPending()).toBe(false);
    expect(form.message()!.value).toBe(text);
    expect(form.launches()).toBe(text !== "");
  });
});

describe("« Lancer » of an agent that takes no message", () => {
  it("asks for its parameters alone, whatever they are called", async () => {
    const form = await pressed({ input: input({ message: LETTER }) });
    expect(form.message()).toBeUndefined();
    // What was written for a version that took one waits for it.
    drafts.write(DRAFT, "Trie", null);
    await form.submit();
    expect(form.sent).toEqual([{}]);
    expect(drafts.get(DRAFT).text).toBe("Trie");
  });

  it("waits for the files it needs, a list left or made empty included, and says so", async () => {
    const pieces: JSONSchema7 = { type: "array", items: INVOICE, title: "Pièces" };
    const form = await pressed({
      input: input({ facture: INVOICE, pieces }, ["facture", "pieces"]),
    });
    await form.settle();
    const asks = () => form.text().split("Ce champ est requis.").length - 1;
    await form.submit();
    expect(asks()).toBe(2);
    await form.pick("root_facture", file("mars.pdf"));
    await form.pick("root_pieces", file("avril.pdf"));
    await form.settle();
    await form.press("Retirer avril.pdf");
    await form.submit();
    expect(asks()).toBe(1);
    expect(form.sent).toEqual([]);
    await form.pick("root_pieces", file("mai.pdf"));
    await form.settle();
    await form.submit();
    expect(form.sent).toEqual([
      { input: { facture: "upload://mars.pdf", pieces: ["upload://mai.pdf"] } },
    ]);
  });

  it("says how many files a list needs, and asks for none where it may be left empty", async () => {
    const pieces: JSONSchema7 = { type: "array", items: INVOICE, title: "Pièces", minItems: 2 };
    const form = await pressed({ input: input({ pieces }, ["pieces"]) });
    await form.settle();
    await form.submit();
    const said = () => form.field("root_pieces__error")?.textContent;
    expect(said()).toContain("Ce champ est requis.");
    await form.pick("root_pieces", file("mars.pdf"));
    await form.settle();
    await form.submit();
    expect(said()).toBe("Ajoutez au moins 2 éléments.");
    expect(form.sent).toEqual([]);

    const free = await pressed({ input: input({ pieces }) });
    await free.settle();
    await free.submit();
    expect(free.sent).toEqual([{}]);
  });

  it("asks for nothing when it has none, and launches at once", async () => {
    const form = await pressed({});
    expect(form.isOpen()).toBe(false);
    expect(form.sent).toEqual([{}]);
  });
});
