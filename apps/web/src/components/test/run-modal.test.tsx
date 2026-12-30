// SPDX-License-Identifier: Apache-2.0

/** What « Lancer » asks for, then sends: the agent's message and, apart, its parameters. */

import { describe, expect, it, spyOn } from "bun:test";
import type { JSONSchema7 } from "@appstrate/core/form";
import type { AgentDetail } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { reporter } from "../../test/agent-detail.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { dialogForm } = await import("../../test/dialog-form.tsx");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { RunAgentButton } = await import("../run-agent-button.tsx");
// Loaded here: the first test that draws a form would wait for it.
await import("@appstrate/ui/schema-form");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount, spies } = inAcme(container);
const SPACES = [testSpace("spc_a", ["agents:read", "agents:run"])];
const NOTHING = { object: "list", data: [], total: 0, hasMore: false };
const MESSAGE = "launch-message";
const FILES = "launch-message_files";
const NEEDS = "Cet agent a besoin d’un message pour démarrer : écrivez-en un avant de le lancer.";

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
  const page = await mount(
    <RunAgentButton
      packageId="@acme/reporter"
      detail={reporter({ space_ids: ["spc_a"], home_space_id: "spc_a", ...over })}
    />,
    SPACES,
    "/o/acme/s/spc_a/agents/@acme/reporter",
  );
  await page.press("Lancer");
  return { ...(await dialogForm(page, mount, SPACES)), sent, held };
}

const file = (name: string, type = "application/pdf") => new File(["x"], name, { type });

describe("« Lancer » of an agent that takes a message", () => {
  it("asks for its message first, and launches without one it may do without", async () => {
    const form = await pressed({ message: { required: false, attachments: false } });
    expect(form.title()).toBe("Lancer Rapporteur");
    expect(form.text()).toContain("Message à Rapporteur");
    expect(form.text()).not.toContain(NEEDS);
    expect(form.field(FILES)).toBeUndefined();
    expect(form.launches()).toBe(true);
    await form.submit();
    expect(form.sent).toEqual([{}]);
  });

  it("waits for a message it needs, and says so", async () => {
    const form = await pressed({ message: { required: true, attachments: false } });
    expect(form.text()).toContain("Message à Rapporteur *");
    expect(form.text()).toContain(NEEDS);
    expect(form.launches()).toBe(false);
    await form.type("  ", MESSAGE);
    expect(form.launches()).toBe(false);
    await form.type(" Trie mes courriels\n", MESSAGE);
    expect(form.launches()).toBe(true);
    await form.submit();
    expect(form.sent).toEqual([{ message: { text: "Trie mes courriels" } }]);
  });

  it("joins files to the message, one alone being a message, and waits while one uploads", async () => {
    const form = await pressed({ message: { required: true, attachments: true } });
    expect(form.text()).toContain("Joindre au message");
    let uploaded = () => {};
    form.held["photo.png"] = new Promise<void>((land) => (uploaded = land));
    await form.pick(FILES, file("photo.png", "image/png"));
    await form.type("Regarde", MESSAGE);
    expect(form.text()).toContain("Téléversement");
    expect(form.launches()).toBe(false);
    uploaded();
    await form.settle();
    expect(form.files()).toEqual(["Retirer photo.png"]);
    await form.type("", MESSAGE);
    expect(form.launches()).toBe(true);
    await form.submit();
    expect(form.sent).toEqual([{ message: { files: ["upload://photo.png"] } }]);
  });

  it("keeps its parameters under it, sent apart once they change, whatever they are called", async () => {
    const form = await pressed({
      message: { required: false, attachments: true },
      input: input({ sujet: TOPIC, message: LETTER, facture: INVOICE }, ["facture"]),
    });
    expect(form.text()).toMatch(/Message à Rapporteur.*Joindre au message.*Facture/);
    await form.type("Et là ?", MESSAGE);
    // A file of the message is not the one a field requires.
    await form.pick(FILES, file("note.pdf"));
    await form.settle();
    await form.submit();
    expect(form.sent).toEqual([]);
    await form.pick("root_facture", file("mars.pdf"));
    await form.settle();
    await form.press("Avancé");
    await form.type("Cher client", "root_message");
    await form.submit();
    expect(form.sent).toEqual([
      {
        message: { text: "Et là ?", files: ["upload://note.pdf"] },
        input: { facture: "upload://mars.pdf", message: "Cher client" },
      },
    ]);
  });

  it("keeps the text, the files and the parameters of a launch that is refused", async () => {
    const form = await pressed(
      { message: { required: true, attachments: true }, input: input({ facture: INVOICE }) },
      {
        answer: () => {
          throw new ApiError("message_too_large", "no", 400);
        },
      },
    );
    await form.type("Un long message", MESSAGE);
    await form.pick(FILES, file("note.pdf"));
    await form.settle();
    await form.pick("root_facture", file("mars.pdf"));
    await form.settle();
    await form.submit();
    expect(form.sent).toHaveLength(1);
    expect(form.isOpen()).toBe(true);
    expect(form.field(MESSAGE)!.value).toBe("Un long message");
    expect(form.files()).toEqual(["Retirer note.pdf", "Retirer mars.pdf"]);
    expect(form.launches()).toBe(true);
  });
});

describe("« Lancer » of an agent that takes no message", () => {
  it("asks for its parameters alone, whatever they are called", async () => {
    const form = await pressed({ input: input({ message: LETTER }) });
    expect(form.field(MESSAGE)).toBeUndefined();
    expect(form.text()).not.toContain("Message à Rapporteur");
    await form.submit();
    expect(form.sent).toEqual([{}]);
  });

  it("asks for nothing when it has none, and launches at once", async () => {
    const form = await pressed({});
    expect(form.isOpen()).toBe(false);
    expect(form.sent).toEqual([{}]);
  });
});
