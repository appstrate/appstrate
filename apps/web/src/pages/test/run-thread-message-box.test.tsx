// SPDX-License-Identifier: Apache-2.0

/** What the box under an exchange takes and sends: the agent's message and, apart, its parameters. */

import { afterEach, describe, expect, it } from "bun:test";
import { act, type ComponentProps, type ReactElement } from "react";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import type { JSONSchema7, SchemaWrapper } from "@appstrate/core/form";
import {
  elementsOf,
  installPlainDocument,
  propsOf,
  type Drawn,
} from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { mountNode, nameOf } from "../../test/mount-node.tsx";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
afterEach(() => localStorage.clear());

const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { packageKeys } = await import("../../lib/query-keys.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { message, runPage } = await import("../../test/run-page.tsx");
const { DropdownMenu, DropdownMenuContent } =
  await import("@appstrate/ui/components/dropdown-menu");
const { PopoverContent, Popover } = await import("@appstrate/ui/components/popover");
const { InputFields, LockedFields } = await import("../../components/agent-input-form.tsx");
// Loaded here: the first test that draws a form would wait for it.
await import("@appstrate/ui/schema-form");

await i18nReady;
await i18n.changeLanguage("fr");

const { view } = runPage(container);
type Page = Awaited<ReturnType<typeof view>>;

const WRITER = ["runs:read", "agents:read", "agents:run"];
const PDF: JSONSchema7 = { type: "string", format: "uri", contentMediaType: "application/pdf" };
const PERIOD: JSONSchema7 = { type: "string", title: "Période" };
const INVOICES: JSONSchema7 = { type: "array", items: PDF, title: "Factures PDF", maxItems: 2 };
const STATEMENT: JSONSchema7 = { ...PDF, title: "Relevé CSV", contentMediaType: "text/csv" };

/** An agent that takes a message, and `properties` as its parameters. */
const input = (
  properties: Record<string, JSONSchema7>,
  over: Partial<SchemaWrapper> & {
    message?: Partial<AgentMessageDeclaration> | null;
    required?: string[];
    locked?: string[];
    /** What the space gives. */
    values?: Record<string, unknown>;
    /** The fields given a value the reader is not shown. */
    hidden?: string[];
  } = {},
) => {
  const { message, required = [], locked = [], values = {}, hidden = [], ...wrapper } = over;
  const given = [...Object.keys(values), ...hidden];
  return {
    message: message === null ? null : { required: false, attachments: false, ...message },
    input: {
      schema: { type: "object", properties, required },
      locked_fields: locked,
      in_force: { values, sources: Object.fromEntries(given.map((key) => [key, "space"])) },
      ...wrapper,
    },
  };
};

const file = (name: string, type = "application/pdf") => new File(["x"], name, { type });

const boxOf = (page: Page) => page.byTestId("exchange-message")[0]!;
const inBox = (page: Page, tag: string) =>
  elementsOf(boxOf(page)).filter(({ tagName }) => tagName === tag);
const buttons = (page: Page) => inBox(page, "BUTTON").map(nameOf);
const text = (page: Page) => inBox(page, "TEXTAREA")[0]!;
const sending = (page: Page) =>
  !inBox(page, "BUTTON")
    .find(({ attributes }) => attributes.get("type") === "submit")!
    .attributes.has("disabled");
/** Its fields to fill in, by name. */
const fieldsIn = (page: Page) =>
  inBox(page, "INPUT").filter(({ attributes }) => attributes.get("type") !== "file");
const files = (page: Page) =>
  page
    .byTestId("message-file")
    .map((chip) => (chip.textContent ?? "").replace(/1 o(ctet)?$/, "").trim());
/** What « Paramètres » holds; a portal draws nothing on the plain document. */
const settingsOf = (page: Page) => {
  const [panel] = page.propsOf(PopoverContent);
  if (!panel) return null;
  const [locked, form] = panel.children as [
    ReactElement<ComponentProps<typeof LockedFields>>,
    ReactElement<ComponentProps<typeof InputFields>>,
  ];
  return { drawn: panel.children, kept: panel.keepMounted, locked: locked.props, form: form.props };
};
/** What the person sets in « Paramètres », as its form tells it. */
const set = (page: Page, values: Record<string, unknown>) =>
  act(async () => {
    const { value, onChange } = settingsOf(page)!.form;
    onChange({ ...value, ...values }, true);
  });
/** The menu of `＋`, whose fields it names: one is chosen by its title. */
const menuOf = (page: Page) => {
  const menu = page.propsOf(DropdownMenu).find(({ children }) => {
    const [, content] = [children].flat(2) as ReactElement[];
    return (
      content?.type === DropdownMenuContent &&
      !!(content.props as { sheetTitle?: string }).sheetTitle
    );
  });
  if (!menu) return null;
  const content = ([menu.children].flat(2) as ReactElement[])[1]!.props as {
    title?: string;
    children: ReactElement<{ children: string; onClick: () => void }>[];
  };
  return {
    open: menu.open,
    asks: content.title,
    names: content.children.map(({ props }) => props.children),
    close: () => act(async () => menu.onOpenChange!(false)),
    choose: (title: string) =>
      act(async () => {
        content.children.find(({ props }) => props.children === title)!.props.onClick();
        menu.onOpenChange!(false);
      }),
  };
};
/** The picker of the field `title`. */
const picker = (page: Page, title: string) =>
  inBox(page, "INPUT").find((each) => nameOf(each) === title)!;
const pick = (page: Page, title: string, ...chosen: File[]) =>
  act(async () => propsOf(picker(page, title)).onChange({ target: { files: chosen, value: "" } }));
const drop = (page: Page, ...given: File[]) => {
  const event = {
    dataTransfer: { types: ["Files"], files: given, dropEffect: "copy" },
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
  };
  const { onDragOver, onDrop } = propsOf(boxOf(page)) as unknown as Record<
    "onDragOver" | "onDrop",
    (event: object) => void
  >;
  return act(async () => {
    onDragOver(event);
    onDrop(event);
    return event;
  });
};
const paste = (page: Page, ...given: File[]) =>
  act(async () => {
    let kept = true;
    const { onPaste } = propsOf(boxOf(page)) as unknown as { onPaste: (event: object) => void };
    onPaste({ clipboardData: { files: given }, preventDefault: () => (kept = false) });
    return kept;
  });

/** What a launch that goes on with run 1 sends: no member is there without what it holds. */
const launch = (message?: object, input?: object) => ({
  version: "1.0.0",
  previous_response_id: "run_1",
  ...(message && { message }),
  ...(input && { input }),
});

/** The page of run 1, whose agent declares `agent`; what was sent, and the uploads. */
async function opened(
  agent: NonNullable<Parameters<typeof view>[1]>["agent"],
  {
    answer,
    runs = [message(1, null)],
    at,
  }: { answer?: () => unknown; runs?: ReturnType<typeof message>[]; at?: string } = {},
) {
  const sent: ReturnType<typeof launch>[] = [];
  const staged: string[] = [];
  const versions: unknown[] = [];
  /** Held uploads, by the name of their file. */
  const held: Record<string, Promise<unknown>> = {};
  const page = await view(runs, {
    at,
    permissions: WRITER,
    agent: async (version) => {
      versions.push(version);
      return typeof agent === "function" ? agent(version) : agent;
    },
    post: async (path, { params, body }) => {
      if (path === "/api/uploads") {
        const name = body.name as string;
        staged.push(name);
        await held[name];
        return {
          uri: `upload://${name}`,
          url: "https://storage.test/put",
          method: "PUT",
          headers: {},
        };
      }
      const { version } = params.query as { version?: string };
      sent.push({ version, ...JSON.parse(JSON.stringify(body)) });
      if (answer) return answer();
      const next = message(runs.length + 1, runs.length, { status: "running" });
      runs.push(next);
      const { can_message: _may, ...run } = next;
      return { ...structuredClone(run), warnings: [] };
    },
  });
  const { fetch } = globalThis;
  globalThis.fetch = ((url: string, init?: RequestInit) =>
    url === "https://storage.test/put"
      ? Promise.resolve(new Response())
      : fetch(url, init)) as typeof globalThis.fetch;
  await page.settle();
  return { ...page, runs, sent, staged, held, versions };
}

const REFUSED = () => {
  throw new ApiError("invalid_input", "no", 400, undefined, { param: "input.periode" });
};

describe("the message box takes what the agent declares", () => {
  it("a file of the type its field declares, without an « accept » of its own", async () => {
    const page = await opened(input({ piece: PDF }));
    await drop(page, file("photo.png", "image/png"));
    await page.settle();
    expect(page.staged).toEqual([]);
    // The picker is given the whole list, the person reads the extension.
    expect(picker(page, "piece").attributes.get("accept")).toBe("application/pdf,.pdf");
    expect(boxOf(page).textContent).toContain("(accepté: .pdf)");
  });

  it("nothing besides the message: a text alone", async () => {
    const page = await opened(input({}));
    expect(buttons(page)).toEqual(["Envoyer"]);
    expect(page.versions).toContain("1.0.0");
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
  });

  it("one file field: a menu that names it, its picker held to its own limits", async () => {
    const page = await opened(
      input(
        { releve: STATEMENT },
        { file_constraints: { releve: { accept: ".pdf", max_size: 10 } } },
      ),
    );
    expect(buttons(page)).toEqual(["Joindre des fichiers", "Envoyer"]);
    expect(menuOf(page)).toMatchObject({ open: false, names: ["Relevé CSV"] });
    expect(picker(page, "Relevé CSV").attributes.get("accept")).toBe(".pdf");
    expect(propsOf(picker(page, "Relevé CSV"))).toHaveProperty("multiple", undefined);
    await pick(page, "Relevé CSV", file("mars.pdf"));
    await page.settle();
    // Its field goes without saying.
    expect(files(page)).toEqual(["mars.pdf"]);
    expect(boxOf(page).textContent).not.toContain("Relevé CSV");
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" }, { releve: "upload://mars.pdf" })]);
  });

  it("several file fields: each file under the name of its field", async () => {
    const page = await opened(input({ factures: INVOICES, releve: STATEMENT }));
    expect(menuOf(page)!.names).toEqual(["Factures PDF", "Relevé CSV"]);
    await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
    await pick(page, "Factures PDF", file("1.pdf"), file("2.pdf"));
    await page.settle();
    expect(boxOf(page).textContent).toMatch(/Relevé CSV.*mars\.csv.*Factures PDF.*1\.pdf.*2\.pdf/);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([
      launch(
        { text: "Et là ?" },
        { factures: ["upload://1.pdf", "upload://2.pdf"], releve: "upload://mars.csv" },
      ),
    ]);
  });

  it("other fields: behind « Paramètres », with their values, sent once changed", async () => {
    const page = await opened(
      input(
        { periode: { ...PERIOD, default: "T1" }, langue: { type: "string", title: "Langue" } },
        { values: { langue: "fr" } },
      ),
    );
    expect(buttons(page)).toEqual(["Paramètres", "Envoyer"]);
    expect(settingsOf(page)!.form).toMatchObject({
      keys: ["periode", "langue"],
      value: { periode: "T1", langue: "fr" },
    });
    await page.type("Et là ?", text(page));
    await set(page, { periode: "T2" });
    await set(page, { langue: "en" });
    expect(buttons(page)).toEqual(["Paramètres (2)", "Envoyer"]);
    expect(inBox(page, "BUTTON")[0]!.textContent).toBe("Paramètres2");
    await set(page, { langue: "fr" });
    expect(buttons(page)).toEqual(["Paramètres (1)", "Envoyer"]);
    await set(page, { periode: "T1" });
    expect(buttons(page)).toEqual(["Paramètres", "Envoyer"]);
    await set(page, { periode: "T2" });
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" }, { periode: "T2" })]);
  });

  it("a parameter called as the message is: one more, never the text", async () => {
    const page = await opened(input({ message: { type: "string", title: "Modèle de message" } }));
    expect(settingsOf(page)!.form.keys).toEqual(["message"]);
    await page.type("Et là ?", text(page));
    await set(page, { message: "Bonjour {nom}" });
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" }, { message: "Bonjour {nom}" })]);
  });

  it("a setting changed alone: nothing is sent, the message named as what is missing", async () => {
    for (const required of [false, true]) {
      const page = await opened(input({ periode: PERIOD }, { message: { required } }));
      expect(boxOf(page).textContent).not.toContain("À remplir");
      await set(page, { periode: "T2" });
      expect(boxOf(page).textContent).toContain("À remplir : Message.");
      expect(sending(page)).toBe(false);
    }
  });

  it("a setting emptied: not counted nor sent, its value back once its reader leaves the field", async () => {
    for (const agent of [
      input({ periode: { ...PERIOD, default: "T1" } }),
      input({ periode: PERIOD }, { values: { periode: "T1" } }),
    ]) {
      const page = await opened(agent);
      await page.type("Et là ?", text(page));
      await set(page, { periode: "T2" });
      await set(page, { periode: undefined });
      expect(buttons(page)).toEqual(["Paramètres", "Envoyer"]);
      // Another value may still be typed in its place.
      expect(settingsOf(page)!.form.value.periode).toBeUndefined();
      await act(async () => (propsOf(boxOf(page)) as unknown as { onBlur: () => void }).onBlur());
      expect(settingsOf(page)!.form.value).toEqual({ periode: "T1" });
      await page.submit();
      expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
    }
  });

  it("a setting emptied alone: nothing to send", async () => {
    const page = await opened(input({ periode: { ...PERIOD, default: "T1" } }));
    await set(page, { periode: undefined });
    expect(sending(page)).toBe(false);
  });

  it("a required field without a value: in the box, empty at each message, named while it is", async () => {
    const page = await opened(
      input(
        { periode: PERIOD, ton: { type: "string", default: "neutre" } },
        { message: { required: true }, required: ["periode", "ton"] },
      ),
    );
    const asked = () =>
      fieldsIn(page).map((each) => (propsOf(each) as unknown as { value: string }).value);
    expect(asked()).toEqual([""]);
    expect(boxOf(page).textContent).toContain("À remplir : Période.");
    await page.type("Et là ?", text(page));
    expect(sending(page)).toBe(false);
    await page.submit();
    expect(page.sent).toEqual([]);
    await page.type("T2", fieldsIn(page)[0]);
    expect(boxOf(page).textContent).not.toContain("À remplir");
    expect(asked()).toEqual(["T2"]);
    // Seen in the box, it is not counted as a setting.
    expect(buttons(page)).toEqual(["Paramètres", "Envoyer"]);
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" }, { periode: "T2" })]);
    await page.settle();
    expect(asked()).toEqual([""]);
  });

  it("a required list: missing until something is chosen in it", async () => {
    const page = await opened(
      input(
        {
          mois: {
            type: "array",
            title: "Mois",
            uniqueItems: true,
            items: { type: "string", enum: ["janvier", "mars"] },
          },
        },
        { required: ["mois"] },
      ),
    );
    await page.type("Et là ?", text(page));
    expect(boxOf(page).textContent).toContain("À remplir : Mois.");
    expect(sending(page)).toBe(false);
  });

  it("a field locked by the space: shown as at a launch, never asked nor sent", async () => {
    const page = await opened(
      input(
        { periode: PERIOD, releve: STATEMENT },
        {
          values: { periode: "T1" },
          locked: ["periode", "releve"],
        },
      ),
    );
    expect(buttons(page)).toEqual(["Paramètres", "Envoyer"]);
    expect(settingsOf(page)!.locked.settings.locked_fields).toEqual(["periode", "releve"]);
    expect(settingsOf(page)!.form.keys).toEqual([]);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
  });

  it("asks nothing for a required field whose value the reader is not shown", async () => {
    const page = await opened(input({ cle: PERIOD }, { required: ["cle"], hidden: ["cle"] }));
    expect(fieldsIn(page)).toEqual([]);
    expect(settingsOf(page)!.form.wrapper!.schema.required).toEqual([]);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
  });

  it("sends the one value a required field may have, which its form fills in", async () => {
    const page = await opened(
      input({ mode: { type: "string", const: "rapport", title: "Mode" } }, { required: ["mode"] }),
    );
    await page.settle();
    // No one wrote it: there is nothing to send yet.
    expect(sending(page)).toBe(false);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" }, { mode: "rapport" })]);
  });
});

describe("the files of a message", () => {
  const RECEIPTS = input(
    { factures: INVOICES },
    {
      file_constraints: { factures: { accept: ".pdf", max_size: 10 } },
    },
  );

  it("dropped or pasted, go to the only field that takes one", async () => {
    const page = await opened(input({ factures: INVOICES }));
    await drop(page, file("1.pdf"));
    expect(await paste(page, file("2.pdf"))).toBe(false);
    await page.settle();
    expect(files(page)).toEqual(["1.pdf", "2.pdf"]);
    expect(await paste(page)).toBe(true);
  });

  it("dropped where several fields take one, wait for the reader to say which", async () => {
    const page = await opened(input({ factures: INVOICES, releve: STATEMENT }));
    await drop(page, file("mars.csv"));
    expect(menuOf(page)).toMatchObject({ open: true, asks: "Où mettre ce fichier ?" });
    expect(page.staged).toEqual([]);
    await menuOf(page)!.choose("Relevé CSV");
    await page.settle();
    expect(menuOf(page)).toMatchObject({ open: false, asks: undefined });
    expect(boxOf(page).textContent).toMatch(/Relevé CSV.*mars\.csv/);
    expect(page.staged).toEqual(["mars.csv"]);
  });

  it("stay when no field is chosen for them, the rest leaving without them", async () => {
    const page = await opened(input({ factures: INVOICES, releve: STATEMENT }));
    await drop(page, file("mars.csv"));
    await menuOf(page)!.close();
    expect(menuOf(page)).toMatchObject({ open: false, asks: undefined });
    expect(boxOf(page).textContent).toContain("Choisissez un champ pour ce fichier");
    expect(sending(page)).toBe(false);
    await page.press("Choisir un champ");
    expect(menuOf(page)).toMatchObject({ open: true, asks: "Où mettre ce fichier ?" });
    await menuOf(page)!.close();
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
    expect(page.staged).toEqual([]);
  });

  it("say once that they wait for a field, under them all", async () => {
    const page = await opened(input({ factures: INVOICES, releve: STATEMENT }));
    await drop(page, file("mars.csv"));
    await drop(page, file("avril.csv"));
    await menuOf(page)!.close();
    expect(files(page)).toEqual(["mars.csv", "avril.csv"]);
    expect(boxOf(page).textContent).toMatch(
      /avril\.csv.*Choisissez un champ pour ces fichiers : sans cela, ils ne seront pas envoyés\.Choisir un champ/,
    );
    expect(boxOf(page).textContent).not.toContain("ce fichier");
  });

  it("are not accepted where no field takes one", async () => {
    const page = await opened(input({}));
    const { dataTransfer, prevented } = await drop(page, file("1.pdf"));
    expect(dataTransfer.dropEffect).toBe("none");
    // The browser would open it in place of the page.
    expect(prevented).toBe(true);
    // Nothing of the box takes it: the field has the text it may come with.
    expect(await paste(page, file("1.pdf"))).toBe(true);
    expect(files(page)).toEqual([]);
    expect(page.staged).toEqual([]);
  });

  it("refused, say why, are not sent, and leave with the message or before", async () => {
    const page = await opened(RECEIPTS);
    const large = new File(["12345678901"], "gros.pdf");
    await pick(page, "Factures PDF", file("photo.png", "image/png"), large);
    await pick(page, "Factures PDF", file("1.pdf"), file("2.pdf"), file("3.pdf"));
    await page.settle();
    expect(page.staged).toEqual(["1.pdf", "2.pdf"]);
    const said = page.byTestId("message-file").map((chip) => chip.textContent);
    expect(said[0]).toContain("Extension non autorisée");
    expect(said[1]).toContain("dépasse la taille max");
    expect(said[4]).toContain("Maximum 2 fichiers");
    await page.press("Retirer gros.pdf");
    expect(page.byTestId("message-file")).toHaveLength(4);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([
      launch({ text: "Et là ?" }, { factures: ["upload://1.pdf", "upload://2.pdf"] }),
    ]);
    await page.settle();
    expect(files(page)).toEqual([]);
  });

  it("hold the message until they are uploaded, or removed", async () => {
    const page = await opened(RECEIPTS);
    const one = Promise.withResolvers<void>();
    Object.assign(page.held, { "1.pdf": one.promise, "2.pdf": new Promise(() => {}) });
    await page.type("Et là ?", text(page));
    await pick(page, "Factures PDF", file("1.pdf"), file("2.pdf"));
    const going = () => elementsOf(boxOf(page)).filter((each) => nameOf(each) === "Téléversement…");
    expect(going()).toHaveLength(2);
    expect(sending(page)).toBe(false);
    await page.press("Retirer 2.pdf");
    expect(sending(page)).toBe(false);
    one.resolve();
    await page.settle();
    expect(going()).toHaveLength(0);
    expect(sending(page)).toBe(true);
  });

  it("whose upload fails say so, and keep their message from nothing", async () => {
    const page = await opened(RECEIPTS);
    page.held["1.pdf"] = Promise.reject(new ApiError("upload_staging_limit_exceeded", "no", 429));
    await pick(page, "Factures PDF", file("1.pdf"));
    await page.settle();
    expect(page.byTestId("message-file")[0]!.textContent).toContain("Trop de téléversements");
    // Refused, it is nothing to send.
    expect(sending(page)).toBe(false);
    await page.type("Et là ?", text(page));
    expect(sending(page)).toBe(true);
  });

  it("in a field alone, leave without a message where it is not required, and wait for it where it is", async () => {
    for (const required of [false, true]) {
      const page = await opened(input({ releve: STATEMENT }, { message: { required } }));
      expect(boxOf(page).textContent).not.toContain("À remplir");
      await pick(page, "Relevé CSV", file("mars.csv"));
      await page.settle();
      expect(sending(page)).toBe(!required);
      expect(boxOf(page).textContent.includes("À remplir : Message.")).toBe(required);
      await page.submit();
      expect(page.sent).toEqual(
        required ? [] : [launch(undefined, { releve: "upload://mars.csv" })],
      );
    }
  });
});

describe("the files that come with the message", () => {
  const ATTACHES = { attachments: true, required: true };

  it("are offered before the fields, each place by its name, and leave in the message", async () => {
    const page = await opened(input({ releve: STATEMENT }, { message: ATTACHES }));
    expect(menuOf(page)!.names).toEqual(["Joindre au message", "Relevé CSV"]);
    const given = picker(page, "Joindre au message");
    // The platform's own limits, which the upload answers with.
    expect(given.attributes.get("accept")).toBeUndefined();
    expect(propsOf(given)).toHaveProperty("multiple", true);
    await pick(page, "Joindre au message", file("photo.png", "image/png"), file("note.txt"));
    await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
    await page.settle();
    expect(boxOf(page).textContent).toMatch(/photo\.png.*note\.txt.*Relevé CSV.*mars\.csv/);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([
      launch(
        { text: "Et là ?", files: ["upload://photo.png", "upload://note.txt"] },
        { releve: "upload://mars.csv" },
      ),
    ]);
  });

  it("are a message by themselves, a required one too", async () => {
    const page = await opened(input({}, { message: ATTACHES }));
    expect(sending(page)).toBe(false);
    await pick(page, "Joindre au message", file("note.txt"));
    await page.settle();
    expect(sending(page)).toBe(true);
    await page.submit();
    expect(page.sent).toEqual([launch({ files: ["upload://note.txt"] })]);
  });

  it("are the ones dropped or pasted, without asking, whatever fields the agent has", async () => {
    const page = await opened(
      input({ factures: INVOICES, releve: STATEMENT }, { message: ATTACHES }),
    );
    await drop(page, file("1.pdf"));
    expect(await paste(page, file("2.pdf"))).toBe(false);
    expect(menuOf(page)).toMatchObject({ open: false, asks: undefined });
    await page.settle();
    await page.submit();
    expect(page.sent).toEqual([launch({ files: ["upload://1.pdf", "upload://2.pdf"] })]);
  });

  it("whose upload fails say so, and are no message", async () => {
    const page = await opened(input({}, { message: ATTACHES }));
    page.held["1.pdf"] = Promise.reject(new ApiError("upload_staging_limit_exceeded", "no", 429));
    await pick(page, "Joindre au message", file("1.pdf"));
    await page.settle();
    expect(page.byTestId("message-file")[0]!.textContent).toContain("Trop de téléversements");
    expect(sending(page)).toBe(false);
  });
});

describe("while a question waits for its reader", () => {
  const FULL = input(
    { periode: PERIOD, ton: { type: "string", title: "Ton" }, releve: STATEMENT },
    { message: { attachments: true, required: true }, required: ["periode"], locked: ["ton"] },
  );
  const asks = (over: Parameters<typeof message>[2] = {}) =>
    message(1, null, {
      status: "input_required",
      question: {
        asked: { call_id: "c1", questions: [{ question: "Quel format ?", choices: [] }] },
        answer: null,
        awaiting: "user",
        can_answer: true,
        can_abandon: false,
      },
      ...over,
    });

  /** By the box, under the form of the card. */
  const send = (page: Page) => page.submit(1, 1);

  it("the box shows no parameter and sends none: a message is an answer", async () => {
    const page = await opened(FULL, { runs: [asks()] });
    expect(buttons(page)).toEqual(["Joindre des fichiers", "Envoyer"]);
    expect(menuOf(page)!.names).toEqual(["Joindre au message"]);
    expect(page.byTestId("message-asked-fields")).toEqual([]);
    expect(boxOf(page).textContent).not.toContain("À remplir");
    expect(sending(page)).toBe(false);
    await page.type("En PDF", text(page));
    await pick(page, "Joindre au message", file("modele.pdf"));
    await page.settle();
    await send(page);
    expect(page.sent).toEqual([launch({ text: "En PDF", files: ["upload://modele.pdf"] })]);
  });

  it("what was prepared for a parameter does not go, and a file says so", async () => {
    const runs = [message(1, null, { status: "running" })];
    const page = await opened(FULL, { runs });
    await pick(page, "Relevé CSV", file("mars.csv"));
    await page.type("T2", fieldsIn(page)[0]);
    await page.settle();
    await page.moves(() => void runs.splice(0, 1, asks()));
    expect(files(page)).toEqual(["mars.csv"]);
    expect(boxOf(page).textContent).toContain(
      "Une réponse ne prend pas les champs de l’agent : ce fichier ne sera pas envoyé.",
    );
    // Neither is an answer.
    expect(sending(page)).toBe(false);
    await page.type("En PDF", text(page));
    await send(page);
    expect(page.sent).toEqual([launch({ text: "En PDF" })]);
  });

  it("an agent that takes no message is answered on the card alone, which is said", async () => {
    const page = await opened(input({}, { message: null }), {
      runs: [asks({ can_message: false })],
    });
    expect(page.byTestId("exchange-message")).toEqual([]);
    expect(page.byTestId("run-question")).toHaveLength(1);
    expect(page.text()).toContain(
      "Répondez à la question ci-dessus : ce run ne prend pas de message.",
    );
  });
});

describe("what the box holds", () => {
  const FULL = input({ periode: { ...PERIOD, default: "T1" }, releve: STATEMENT });
  const write = async (page: Page) => {
    await page.type("Et là ?", text(page));
    await pick(page, "Relevé CSV", file("mars.csv"));
    await set(page, { periode: "T2" });
    await page.settle();
  };
  const SENT = launch({ text: "Et là ?" }, { releve: "upload://mars.csv", periode: "T2" });

  it("is cleared once a message is accepted", async () => {
    const page = await opened(FULL);
    await write(page);
    expect(buttons(page)).toContain("Paramètres (1)");
    await page.submit();
    await page.settle();
    expect(buttons(page)).toContain("Paramètres");
    expect(page.address()).toBe("REPLACE run_2");
    expect(page.sent).toEqual([SENT]);
    expect(page.written()).toEqual([""]);
    expect(files(page)).toEqual([]);
    expect(settingsOf(page)!.form.value).toEqual({ periode: "T1" });
  });

  it("stays after a refusal, which says why, to be sent again as it was", async () => {
    const page = await opened(FULL, { answer: REFUSED });
    await write(page);
    await page.submit();
    await page.settle();
    expect(boxOf(page).textContent).toContain("Paramètres invalides");
    expect(page.written()).toEqual(["Et là ?"]);
    expect(files(page)).toEqual(["mars.csv"]);
    await page.submit();
    expect(page.sent).toEqual([SENT, SENT]);
    expect(page.staged).toEqual(["mars.csv"]);
  });

  it("stays whichever run of the exchange is shown, an upload in progress too", async () => {
    const page = await opened(FULL, { runs: [message(1, null), message(2, 1)] });
    const upload = Promise.withResolvers<void>();
    page.held["mars.csv"] = upload.promise;
    await pick(page, "Relevé CSV", file("mars.csv"));
    await page.follow("Run #1");
    await page.settle();
    expect(files(page)).toEqual(["mars.csv"]);
    expect(sending(page)).toBe(false);
    upload.resolve();
    await page.settle();
    expect(sending(page)).toBe(true);
  });

  it.each<[string, (page: Awaited<ReturnType<typeof opened>>) => Promise<unknown>]>([
    ["a file alone", (page) => pick(page, "Relevé CSV", file("mars.csv"))],
    [
      "a file still going up",
      (page) => {
        page.held["mars.csv"] = new Promise(() => {});
        return pick(page, "Relevé CSV", file("mars.csv"));
      },
    ],
    [
      "a setting alone",
      async (page) => {
        await set(page, { periode: "T2" });
      },
    ],
  ])("%s goes after the run it was prepared for, or its reader is told", async (_what, prepare) => {
    const runs = [message(1, null), message(2, 1), message(3, 2)];
    const page = await opened(FULL, { runs, at: "run_1" });
    await prepare(page);
    // A run beside the one it follows: the side being read stays.
    await page.moves(() => void runs.push(message(4, 2)));
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(buttons(page).slice(-1)[0]).toBe("Envoyer");
    // The run it was to follow takes no more message.
    await page.moves(() => Object.assign(runs[2]!, { can_message: false }));
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 4"]);
    expect(buttons(page).slice(-1)[0]).toBe("Envoyer après le run #4");
    expect(boxOf(page).textContent).toContain(
      "La conversation a changé pendant que vous écriviez.",
    );
  });

  it("a file is not taken to a run that went on after it without a word", async () => {
    const runs = [message(1, null), message(2, 1), message(3, 2)];
    const page = await opened(input({ releve: STATEMENT }), { runs, at: "run_1" });
    await pick(page, "Relevé CSV", file("mars.csv"));
    await page.moves(() => void runs.push(message(4, 3)));
    expect(buttons(page).slice(-1)[0]).toBe("Envoyer après le run #4");
  });

  it("leaves by the button alone once it moved, from a field too", async () => {
    const runs = [message(1, null), message(2, 1)];
    const page = await opened(input({ periode: PERIOD }, { required: ["periode"] }), {
      runs,
      at: "run_1",
    });
    const enter = () => {
      let sends = true;
      propsOf(boxOf(page)).onKeyDown({
        key: "Enter",
        target: { tagName: "INPUT" },
        preventDefault: () => (sends = false),
      });
      return sends;
    };
    await page.type("T2", fieldsIn(page)[0]);
    expect(enter()).toBe(true);
    await page.moves(() => void runs.splice(1, 1, message(3, 1)));
    expect(boxOf(page).textContent).toContain("Envoyer après le run #3");
    expect(enter()).toBe(false);
  });

  /** The panel, drawn apart, where the plain document can. */
  const panelOf = async (page: Page) => {
    const panel = await mountNode(container(), settingsOf(page)!.drawn, [
      testSpace("spc_a", WRITER),
    ]);
    await panel.settle();
    return panel;
  };

  it("does not count what a form fills in by itself", async () => {
    const page = await opened(
      input({ options: { type: "object", properties: { max: { type: "number", default: 3 } } } }),
    );
    const panel = await panelOf(page);
    expect(settingsOf(page)!.form.value).toEqual({ options: { max: 3 } });
    expect(sending(page)).toBe(false);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
    panel.unmount();
  });

  it("is not sent with an invalid setting: the panel that holds it opens on it", async () => {
    const page = await opened(input({ code: { ...PERIOD, pattern: "^T[1-4]$", default: "T1" } }));
    const opens = () => page.propsOf(Popover)[0]!.open;
    await page.type("Et là ?", text(page));
    // Closed and as it was, there is nothing of it to validate.
    expect(settingsOf(page)!.kept).toBe(false);
    const panel = await panelOf(page);
    await panel.type("Z9");
    expect(settingsOf(page)!.form.value).toEqual({ code: "Z9" });
    expect(settingsOf(page)!.kept).toBe(true);
    expect(opens()).toBe(false);
    await page.submit();
    expect(page.sent).toEqual([]);
    expect(opens()).toBe(true);
    await panel.type("T2");
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" }, { code: "T2" })]);
    panel.unmount();
  });

  it("is not sent with an invalid value in a field of the box, which says so", async () => {
    const page = await opened(
      input({ code: { ...PERIOD, pattern: "^T[1-4]$" } }, { required: ["code"] }),
    );
    await page.type("Et là ?", text(page));
    await page.type("Z9", fieldsIn(page)[0]);
    await page.submit();
    expect(page.sent).toEqual([]);
    expect(page.byTestId("message-asked-fields")[0]!.textContent).toContain("format");
  });
});

describe("what was prepared for what the agent no longer takes", () => {
  const BEFORE = input({ periode: { ...PERIOD, default: "T1" }, releve: STATEMENT });
  /** The page, whose agent becomes `after` once `prepare` is done. */
  const edited = async (
    after: object,
    prepare: (page: Page) => Promise<unknown>,
    before: object = BEFORE,
  ) => {
    let agent = before;
    const page = await opened(() => agent);
    await prepare(page);
    await page.settle();
    agent = after;
    await act(async () => page.queryClient.invalidateQueries({ queryKey: packageKeys.all }));
    await page.settle();
    return page;
  };

  it("a setting: is not sent, nor anything to send by itself", async () => {
    const page = await edited(input({}), (at) => set(at, { periode: "T2" }));
    expect(buttons(page)).toEqual(["Envoyer"]);
    expect(sending(page)).toBe(false);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
  });

  it("a file of the message: says it does not go, as one of a field does", async () => {
    const page = await edited(
      input({ releve: STATEMENT }),
      (at) => pick(at, "Joindre au message", file("note.txt")),
      input({ releve: STATEMENT }, { message: { attachments: true } }),
    );
    expect(boxOf(page).textContent).toContain(
      "L’agent ne prend plus ce fichier : il ne sera pas envoyé.",
    );
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
  });

  it("several files: say once that they do not go, a refused one why it was", async () => {
    const before = input(
      { factures: INVOICES, releve: STATEMENT },
      { file_constraints: { factures: { accept: ".pdf" } } },
    );
    const attached = async (at: Page) => {
      await pick(at, "Relevé CSV", file("mars.csv"));
      await pick(at, "Factures PDF", file("1.pdf"), file("photo.png", "image/png"));
    };
    const page = await edited(input({}), attached, before);
    expect(boxOf(page).textContent?.split("L’agent ne prend plus")).toHaveLength(2);
    expect(boxOf(page).textContent).toContain("ces fichiers : ils ne seront pas envoyés.");
    const refused = page.byTestId("message-file").map((chip) => chip.textContent);
    expect(refused.filter((said) => said?.includes("Extension non autorisée"))).toHaveLength(1);
    // The refused one is not counted.
    await page.press("Retirer 1.pdf");
    expect(boxOf(page).textContent).toContain("ce fichier : il ne sera pas envoyé.");
  });

  it("a file: stays in sight, says it does not go, and may be removed", async () => {
    const attached = (at: Page) => pick(at, "Relevé CSV", file("mars.csv"));
    const page = await edited(input({}), attached);
    expect(boxOf(page).textContent).toContain(
      "L’agent ne prend plus ce fichier : il ne sera pas envoyé.",
    );
    expect(sending(page)).toBe(false);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);

    const other = await edited(input({}), attached);
    await other.press("Retirer mars.csv");
    expect(files(other)).toEqual([]);
  });
});

describe("while the agent is read", () => {
  it("the box holds its place, and sends once it knows what is asked", async () => {
    const read = Promise.withResolvers<object>();
    const page = await view([message(1, null)], {
      permissions: WRITER,
      agent: () => read.promise,
      post: () => new Promise(() => {}),
    });
    const box = boxOf(page);
    const row = () => {
      const { parentNode } = inBox(page, "BUTTON").slice(-1)[0]! as unknown as {
        parentNode: Drawn;
      };
      return parentNode.attributes.get("class");
    };
    const before = row();
    expect(buttons(page)).toEqual(["Envoyer"]);
    await page.type("Et là ?", text(page));
    expect(sending(page)).toBe(false);
    read.resolve(input({ releve: STATEMENT, periode: PERIOD }));
    await page.settle();
    expect(boxOf(page) === box).toBe(true);
    expect(buttons(page)).toEqual(["Joindre des fichiers", "Paramètres", "Envoyer"]);
    // As tall as it was, buttons or not.
    expect(row()).toBe(before);
    expect(row()).toContain("min-h-12");
    expect(sending(page)).toBe(true);
  });

  it("cannot be: nothing is sent, what was prepared stays until it is read again", async () => {
    const fields = input({ factures: INVOICES, periode: { ...PERIOD, default: "T1" } });
    const runs = [message(1, null), message(2, 1, { version_ref: "2.0.0" })];
    let fails = true;
    let read = Promise.resolve();
    const page = await opened(
      async (version) => {
        await read;
        if (version === "2.0.0" && fails) throw new ApiError("internal", "no", 500);
        return fields;
      },
      { runs: runs.slice(0, 1) },
    );
    await page.type("Et là ?", text(page));
    await set(page, { periode: "T2" });
    await pick(page, "Factures PDF", file("a.pdf"), file("b.pdf"));
    // The thread now ends on a run of another version.
    await page.moves(() => void page.runs.push(runs[1]!));
    await page.settle();
    expect(page.byTestId("message-file")).toHaveLength(2);
    expect(sending(page)).toBe(false);
    await page.submit();
    expect(page.sent).toEqual([]);

    // A run's event reads the agent again: the alert holds its place meanwhile.
    const unread = "Les champs de l’agent n’ont pas pu être lus";
    expect(page.text()).toContain(unread);
    const { promise, resolve } = Promise.withResolvers<void>();
    read = promise;
    await act(async () => {
      void page.queryClient.refetchQueries({ predicate: ({ state }) => state.status === "error" });
      await Bun.sleep(5);
    });
    expect(page.queryClient.isFetching()).toBe(1);
    expect(page.text()).toContain(unread);
    await act(async () => resolve());
    await page.settle();

    fails = false;
    await page.press("Réessayer");
    await page.settle();
    expect(page.names()).not.toContain("Réessayer");
    expect(buttons(page)).toContain("Paramètres (1)");
    await page.submit();
    expect(page.sent).toEqual([
      {
        version: "2.0.0",
        previous_response_id: "run_2",
        message: { text: "Et là ?" },
        input: { periode: "T2", factures: ["upload://a.pdf", "upload://b.pdf"] },
      },
    ]);
  });

  it("is not where there is no box to draw", async () => {
    const page = await opened(input({}), { runs: [message(1, null, { can_message: false })] });
    expect(page.byTestId("exchange-message")).toEqual([]);
    expect(page.versions).not.toContain("1.0.0");
  });
});
