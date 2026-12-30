// SPDX-License-Identifier: Apache-2.0

/** What the box under an exchange takes besides a text: what the agent's input declares. */

import { afterEach, describe, expect, it } from "bun:test";
import { act, type ComponentProps, type ReactElement } from "react";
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
const STATEMENT: JSONSchema7 = { ...PDF, title: "Relevé CSV" };

/** The input of an agent that takes a message, and `properties` besides. */
const input = (
  properties: Record<string, JSONSchema7>,
  over: Partial<SchemaWrapper> & {
    required?: string[];
    locked?: string[];
    /** What the space gives. */
    values?: Record<string, unknown>;
    /** The fields given a value the reader is not shown. */
    hidden?: string[];
  } = {},
) => {
  const { required = [], locked = [], values = {}, hidden = [], ...wrapper } = over;
  const given = [...Object.keys(values), ...hidden];
  return {
    input: {
      schema: {
        type: "object",
        properties: { message: { type: "string", title: "Votre demande" }, ...properties },
        required,
      },
      message_field: "message",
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

/** The page of run 1, whose agent declares `agent`; what was sent, and the uploads. */
async function opened(
  agent: NonNullable<Parameters<typeof view>[1]>["agent"],
  {
    launch,
    runs = [message(1, null)],
    at,
  }: { launch?: () => unknown; runs?: ReturnType<typeof message>[]; at?: string } = {},
) {
  const sent: { input: unknown; after: unknown; version: unknown }[] = [];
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
      sent.push({
        input: JSON.parse(JSON.stringify(body.input)),
        after: body.previous_response_id,
        version: (params.query as { version?: string }).version,
      });
      if (launch) return launch();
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
  throw new ApiError("run_limit", "no", 429);
};

describe("the message box takes what the agent's input declares", () => {
  it("nothing besides the message: a text alone", async () => {
    const page = await opened(input({}));
    expect(buttons(page)).toEqual(["Envoyer"]);
    expect(page.versions).toContain("1.0.0");
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([
      { input: { message: "Et là ?" }, after: "run_1", version: "1.0.0" },
    ]);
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
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?", releve: "upload://mars.pdf" });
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
    expect(page.sent[0]!.input).toEqual({
      message: "Et là ?",
      factures: ["upload://1.pdf", "upload://2.pdf"],
      releve: "upload://mars.csv",
    });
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
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?", periode: "T2" });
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
      expect(page.sent[0]!.input).toEqual({ message: "Et là ?" });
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
        {
          required: ["message", "periode", "ton"],
        },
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
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?", periode: "T2" });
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
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?" });
  });

  it("asks nothing for a required field whose value the reader is not shown", async () => {
    const page = await opened(input({ cle: PERIOD }, { required: ["cle"], hidden: ["cle"] }));
    expect(fieldsIn(page)).toEqual([]);
    expect(settingsOf(page)!.form.wrapper!.schema.required).toEqual([]);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?" });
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
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?", mode: "rapport" });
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
    expect(files(page)).toEqual([]);
    expect(menuOf(page)).toMatchObject({ open: true, asks: "Où mettre ce fichier ?" });
    await menuOf(page)!.choose("Relevé CSV");
    await page.settle();
    expect(menuOf(page)).toMatchObject({ open: false, asks: undefined });
    expect(boxOf(page).textContent).toMatch(/Relevé CSV.*mars\.csv/);
    expect(page.staged).toEqual(["mars.csv"]);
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
    expect(page.sent[0]!.input).toEqual({
      message: "Et là ?",
      factures: ["upload://1.pdf", "upload://2.pdf"],
    });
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

  it("alone, are a message where the text is not required, and wait for it where it is", async () => {
    for (const required of [[], ["message"]]) {
      const page = await opened(input({ releve: STATEMENT }, { required }));
      expect(boxOf(page).textContent).not.toContain("À remplir");
      await pick(page, "Relevé CSV", file("mars.csv"));
      await page.settle();
      expect(sending(page)).toBe(required.length === 0);
      expect(boxOf(page).textContent.includes("À remplir : Votre demande.")).toBe(
        required.length > 0,
      );
    }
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
  const SENT = { message: "Et là ?", releve: "upload://mars.csv", periode: "T2" };

  it("is cleared once a message is accepted", async () => {
    const page = await opened(FULL);
    await write(page);
    expect(buttons(page)).toContain("Paramètres (1)");
    await page.submit();
    await page.settle();
    expect(buttons(page)).toContain("Paramètres");
    expect(page.address()).toBe("REPLACE run_2");
    expect(page.sent.map((each) => each.input)).toEqual([SENT]);
    expect(page.written()).toEqual([""]);
    expect(files(page)).toEqual([]);
    expect(settingsOf(page)!.form.value).toEqual({ periode: "T1" });
  });

  it("stays after a refusal, to be sent again as it was", async () => {
    const page = await opened(FULL, { launch: REFUSED });
    await write(page);
    await page.submit();
    await page.settle();
    expect(page.written()).toEqual(["Et là ?"]);
    expect(files(page)).toEqual(["mars.csv"]);
    await page.submit();
    expect(page.sent.map((each) => each.input)).toEqual([SENT, SENT]);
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
    expect(boxOf(page).textContent).toContain("Le run que vous suiviez n’accepte plus de message.");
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
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?" });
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
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?", code: "T2" });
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

describe("what was prepared for a field the agent no longer takes", () => {
  const BEFORE = input({ periode: { ...PERIOD, default: "T1" }, releve: STATEMENT });
  /** The page, whose agent becomes `after` once `prepare` is done. */
  const edited = async (after: object, prepare: (page: Page) => Promise<unknown>) => {
    let agent: object = BEFORE;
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
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?" });
  });

  it("a file: stays in sight, says it does not go, and may be removed", async () => {
    const attached = (at: Page) => pick(at, "Relevé CSV", file("mars.csv"));
    const page = await edited(input({}), attached);
    expect(page.byTestId("message-file")[0]!.textContent).toContain(
      "L’agent ne prend plus ce fichier : il ne sera pas envoyé.",
    );
    expect(sending(page)).toBe(false);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?" });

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

  it("cannot be: the text goes alone, and a refusal says what it lacked", async () => {
    const page = await opened(
      () => {
        throw new ApiError("internal", "no", 500);
      },
      {
        launch: () => {
          throw new ApiError("invalid_input", "manquant", 400, undefined, {
            param: "input.periode",
          });
        },
      },
    );
    expect(buttons(page)).toEqual(["Envoyer"]);
    expect(boxOf(page).textContent).toContain("seul le texte sera envoyé");
    await page.type("Et là ?", text(page));
    await page.submit();
    await page.settle();
    expect(page.sent[0]!.input).toEqual({ message: "Et là ?" });
    expect(page.written()).toEqual(["Et là ?"]);
    expect(boxOf(page).textContent).toContain("Paramètres invalides");
  });

  it("no longer can be: the text goes alone, what was prepared stays for when it is read again", async () => {
    const fields = input({
      releve: STATEMENT,
      factures: INVOICES,
      periode: { ...PERIOD, default: "T1" },
    });
    const runs = [message(1, null), message(2, 1, { version_ref: "2.0.0" })];
    let fails = true;
    const page = await opened(
      (version) => {
        if (version === "2.0.0" && fails) throw new ApiError("internal", "no", 500);
        return fields;
      },
      { runs: runs.slice(0, 1) },
    );
    await set(page, { periode: "T2" });
    await pick(page, "Factures PDF", file("a.pdf"), file("b.pdf"));
    // The thread now ends on a run of another version.
    await page.moves(() => void page.runs.push(runs[1]!));
    await page.settle();
    expect(boxOf(page).textContent).toContain("seul le texte sera envoyé");
    const kept = ["a.pdf", "b.pdf"].map(
      (name) => `${name}1 oPas envoyé avec ce message : ce fichier reste ici.`,
    );
    const chips = () => page.byTestId("message-file").map(({ textContent }) => textContent);
    expect(chips()).toEqual(kept);
    // They are no message by themselves.
    expect(sending(page)).toBe(false);
    await page.type("Et là ?", text(page));
    await page.submit();
    await page.settle();
    expect(page.sent.map((each) => each.input)).toEqual([{ message: "Et là ?" }]);
    expect(page.written()).toEqual([""]);
    expect(files(page)).toHaveLength(2);

    fails = false;
    await page.moves(() => Object.assign(page.runs[2]!, { status: "success" }));
    await act(async () => page.queryClient.invalidateQueries({ queryKey: packageKeys.all }));
    await page.settle();
    expect(files(page)).toEqual(["a.pdf", "b.pdf"]);
    expect(buttons(page)).toContain("Paramètres (1)");
    await page.type("Encore", text(page));
    await page.submit();
    expect(page.sent[1]!.input).toEqual({
      message: "Encore",
      periode: "T2",
      factures: ["upload://a.pdf", "upload://b.pdf"],
    });
  });

  it("is not where there is no box to draw", async () => {
    const page = await opened(input({}), { runs: [message(1, null, { can_message: false })] });
    expect(page.byTestId("exchange-message")).toEqual([]);
    expect(page.versions).not.toContain("1.0.0");
  });
});
