// SPDX-License-Identifier: Apache-2.0

/** What the box under an exchange takes and sends: the agent's message and, apart, its parameters. */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { act, type ComponentProps, type ReactElement } from "react";
import { toast } from "sonner";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import type { JSONSchema7, SchemaWrapper } from "@appstrate/core/form";
import {
  dropOn,
  fire,
  installComposerDocument,
} from "../../../../../packages/ui/test/composer-document.ts";
import {
  elementsOf,
  installPlainDocument,
  propsOf,
} from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { mountNode, nameOf } from "../../test/mount-node.tsx";

const container = installPlainDocument();
const { picker, choose } = installComposerDocument();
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
const { attachWith, placesOf, PLUS, toldOf } = await import("../../test/attach-files.ts");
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
/** Its fields to fill in. */
const fieldsIn = (page: Page) => inBox(page, "INPUT");
const says = (page: Page) =>
  elementsOf(boxOf(page)).find(({ attributes }) => attributes.get("role") === "status")!
    .textContent;
/** Its files, each with what is said of it. */
const files = (page: Page) =>
  page
    .byTestId("message-file")
    .map((chip) => (chip.textContent ?? "").replace(/1 o(ctet)?/, " ").trim());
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
const pick = attachWith({ choose });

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
  await page.settle();
  return { ...page, runs, sent, staged, held, versions };
}

const REFUSED = () => {
  const item = { field: "input.periode", code: "invalid_input", message: "must be string" };
  throw new ApiError("validation_failed", "no", 400, [item]);
};

describe("the message box takes what the agent declares", () => {
  it("a file of the type its field declares, without an « accept » of its own", async () => {
    const page = await opened(input({ piece: PDF }));
    await page.press(PLUS);
    expect(picker()).toHaveProperty("accept", "application/pdf,.pdf");
    await choose(file("photo.png", "image/png"));
    await page.settle();
    expect(page.staged).toEqual([]);
    // The picker is given the whole list, the person reads the extension.
    expect(files(page)).toEqual(["photo.png photo.png. Formats acceptés : .pdf"]);
  });

  it("nothing besides the message: a text alone", async () => {
    const page = await opened(input({}));
    expect(buttons(page)).toEqual(["Envoyer"]);
    expect(page.versions).toContain("1.0.0");
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
  });

  it("one file field: its picker at once, held to its own limits, its name over its file", async () => {
    const page = await opened(
      input(
        { releve: STATEMENT },
        { file_constraints: { releve: { accept: ".pdf", max_size: 10 } } },
      ),
    );
    expect(buttons(page)).toEqual(["Joindre des fichiers", "Envoyer"]);
    expect(placesOf(page)).toEqual([]);
    await page.press(PLUS);
    expect(picker()).toMatchObject({ accept: ".pdf", multiple: false });
    await choose(file("mars.pdf"));
    await page.settle();
    expect(files(page)).toEqual(["mars.pdf"]);
    expect(boxOf(page).textContent).toMatch(/Relevé CSV.*mars\.pdf/);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([launch({ text: "Et là ?" }, { releve: "upload://mars.pdf" })]);
  });

  it("several file fields: each file under the name of its field", async () => {
    const page = await opened(input({ factures: INVOICES, releve: STATEMENT }));
    expect(placesOf(page)).toEqual(["Factures PDF", "Relevé CSV"]);
    await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
    await pick(page, "Factures PDF", file("1.pdf"), file("2.pdf"));
    await page.settle();
    expect(boxOf(page).textContent).toMatch(/Factures PDF.*1\.pdf.*2\.pdf.*Relevé CSV.*mars\.csv/);
    await page.type("Et là ?", text(page));
    await page.submit();
    expect(page.sent).toEqual([
      launch(
        { text: "Et là ?" },
        { factures: ["upload://1.pdf", "upload://2.pdf"], releve: "upload://mars.csv" },
      ),
    ]);
  });

  it.each<[string, Parameters<typeof input>[1]]>([
    ["shown to its reader", { values: { releve: "appfile://file_1" } }],
    ["not shown to them", { hidden: ["releve"] }],
  ])(
    "a file field the space gives its file, %s: said, and nothing is sent of it until another is given",
    async (_, given) => {
      const agent = input({ factures: INVOICES, releve: STATEMENT }, given);
      const page = await opened(agent, { answer: REFUSED });
      expect(toldOf(page, "Factures PDF")).toBe("Formats acceptés : .pdf");
      const told =
        "Formats acceptés : .csv · Fourni par les réglages de l’agent, sauf si vous ajoutez un fichier";
      expect(toldOf(page, "Relevé CSV")).toBe(told);
      await page.type("Et là ?", text(page));
      await page.submit();
      await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
      await page.settle();
      await page.submit();
      expect(page.sent).toEqual([
        launch({ text: "Et là ?" }),
        launch({ text: "Et là ?" }, { releve: "upload://mars.csv" }),
      ]);
    },
  );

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
      await act(async () => (page.propsOf(PopoverContent)[0]!.onBlur as () => void)());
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
  const ATTACHES = { attachments: true, required: true };

  it("leave in it, and in the fields of the agent, each place by its name", async () => {
    const page = await opened(input({ releve: STATEMENT }, { message: ATTACHES }));
    expect(placesOf(page)).toEqual(["Joindre au message", "Relevé CSV"]);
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

  it("are the ones dropped on its conversation, or pasted in its box", async () => {
    const page = await opened(input({ releve: STATEMENT }, { message: ATTACHES }));
    await dropOn(
      page.byTestId("part-content")[0] ?? page.byTestId("composer-drop-area")[0]!,
      file("1.pdf"),
    );
    await fire(text(page), "onPasteCapture", { clipboardData: { files: [file("2.pdf")] } });
    await page.settle();
    await page.submit();
    expect(page.sent).toEqual([launch({ files: ["upload://1.pdf", "upload://2.pdf"] })]);
  });

  it("are not taken by the conversation of an agent that takes none", async () => {
    const page = await opened(input({}));
    const dropped = await dropOn(page.byTestId("composer-drop-area")[0]!, file("1.pdf"));
    // The browser would open it in place of the page.
    expect(dropped).toEqual({ prevented: true, effect: "none" });
    expect(files(page)).toEqual([]);
  });

  it("in a field alone, leave without a message where it is not required, and wait for it where it is", async () => {
    for (const required of [false, true]) {
      const page = await opened(input({ releve: STATEMENT }, { message: { required } }));
      expect(says(page)).toBe("");
      await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
      await page.settle();
      expect(sending(page)).toBe(!required);
      expect(says(page)).toBe(required ? "À remplir : Message." : "");
      await page.submit();
      expect(page.sent).toEqual(
        required ? [] : [launch(undefined, { releve: "upload://mars.csv" })],
      );
    }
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
    expect(placesOf(page)).toEqual([]);
    expect(page.byTestId("message-asked-fields")).toEqual([]);
    expect(boxOf(page).textContent).not.toContain("À remplir");
    expect(sending(page)).toBe(false);
    await page.type("En PDF", text(page));
    await pick(page, "Joindre au message", file("modele.pdf"));
    await page.settle();
    await send(page);
    expect(page.sent).toEqual([launch({ text: "En PDF", files: ["upload://modele.pdf"] })]);
  });

  it.each<[string, AgentMessageDeclaration, string[], object]>([
    ["goes with", { attachments: true, required: true }, [], { files: ["upload://mars.csv"] }],
    [
      "keeps",
      { attachments: false, required: true },
      ["mars.csv mars.csv. Ne peut pas être joint ici"],
      {},
    ],
  ])(
    "no parameter goes, and a file of one %s the answer, as the agent takes some or none",
    async (_what, takes, marked, sent) => {
      const runs = [message(1, null, { status: "running" })];
      const agent = input(
        { periode: PERIOD, releve: STATEMENT },
        { message: takes, required: ["periode"] },
      );
      const page = await opened(agent, { runs });
      await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
      await page.type("T2", fieldsIn(page)[0]);
      await page.settle();
      await page.moves(() => void runs.splice(0, 1, asks()));
      await page.type("En PDF", text(page));
      expect(files(page).filter((said) => said !== "mars.csv")).toEqual(marked);
      expect(sending(page)).toBe(marked.length === 0);
      if (marked.length > 0) await page.press("Retirer mars.csv");
      await send(page);
      expect(page.sent).toEqual([launch({ text: "En PDF", ...sent })]);
    },
  );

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
    await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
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
    expect(boxOf(page).textContent).toContain("Paramètres invalides, champ « periode »");
    expect(page.written()).toEqual(["Et là ?"]);
    expect(files(page)).toEqual(["mars.csv"]);
    await page.submit();
    expect(page.sent).toEqual([SENT, SENT]);
    expect(page.staged).toEqual(["mars.csv"]);
  });

  it("says a refusal in a toast once it is under another run than the one it was sent after", async () => {
    const launched = Promise.withResolvers<never>();
    const page = await opened(input({}), { answer: () => launched.promise });
    await page.type("Et là ?", text(page));
    await page.submit();
    await page.moves(() => void page.runs.push(message(2, 1)));
    const toasted = spyOn(toast, "error").mockReturnValue("");
    launched.reject(new ApiError("rate_limited", "slow down", 429));
    await page.settle();
    const words = "Trop de requêtes. Patientez un instant avant de réessayer.";
    expect(toasted.mock.calls.map(([each]) => each)).toEqual([words]);
    toasted.mockRestore();
    expect(boxOf(page).textContent).not.toContain(words);
    expect(page.written()).toEqual(["Et là ?"]);
  });

  it.each<[string, () => unknown, object]>([
    [
      "accepted, it is over",
      () => ({ ...message(2, 1), warnings: [] }),
      { value: "", readOnly: false },
    ],
    [
      "refused, it may leave again",
      () => {
        throw new ApiError("rate_limited", "slow down", 429);
      },
      { value: "Et là ?", readOnly: false },
    ],
  ])(
    "is locked while it is on its way, its page left and opened again: %s",
    async (_, answered, after) => {
      const settled = Promise.withResolvers<void>();
      const page = await opened(input({}), { answer: () => settled.promise.then(answered) });
      await page.type("Et là ?", text(page));
      await page.submit();
      await page.go("/o/acme/s/spc_a/chat");
      await page.go(-1);
      await page.settle();
      expect(propsOf(text(page))).toMatchObject({ value: "Et là ?", readOnly: true });
      await page.submit();
      expect(page.sent).toHaveLength(1);
      settled.resolve();
      await page.settle();
      expect(propsOf(text(page))).toMatchObject(after);
    },
  );

  it("stays whichever run of the exchange is shown, an upload in progress too", async () => {
    const page = await opened(FULL, { runs: [message(1, null), message(2, 1)] });
    const upload = Promise.withResolvers<void>();
    page.held["mars.csv"] = upload.promise;
    await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
    await page.follow("Run #1");
    await page.settle();
    expect(files(page)).toEqual(["Téléversement…mars.csv"]);
    upload.resolve();
    await page.settle();
    expect(files(page)).toEqual(["mars.csv"]);
  });

  type Opened = Awaited<ReturnType<typeof opened>>;
  it.each<[string, (page: Opened) => Promise<unknown>, string, string]>([
    [
      "a file alone",
      (page) => pick(page, "Relevé CSV", file("mars.csv", "text/csv")),
      "Envoyer après le run #4",
      "La conversation a changé pendant que vous écriviez.",
    ],
    [
      "a file still going up",
      (page) => {
        page.held["mars.csv"] = new Promise(() => {});
        return pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
      },
      "Envoyer après le run #4",
      "Un fichier est en cours de téléversement.",
    ],
    [
      // No message yet: it goes with the one written after.
      "a setting alone",
      async (page) => {
        await set(page, { periode: "T2" });
      },
      "Envoyer",
      "À remplir : Message.",
    ],
  ])("%s keeps to the run it was prepared for, else says so", async (_, prepare, action, said) => {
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
    expect(buttons(page).slice(-1)[0]).toBe(action);
    expect(says(page)).toBe(said);
  });

  it("a file is not taken to a run that went on after it without a word", async () => {
    const runs = [message(1, null), message(2, 1), message(3, 2)];
    const page = await opened(input({ releve: STATEMENT }), { runs, at: "run_1" });
    await pick(page, "Relevé CSV", file("mars.csv", "text/csv"));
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
    await page.type("Et là ?", text(page));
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

  it.each(["Joindre au message", "Relevé CSV"])(
    "a file of « %s »: stays in sight, and keeps the message until it is removed",
    async (place) => {
      const page = await edited(
        input({}),
        (at) => pick(at, place, file("mars.csv", "text/csv")),
        input({ releve: STATEMENT }, { message: { attachments: true } }),
      );
      await page.type("Et là ?", text(page));
      expect(files(page)).toEqual(["mars.csv mars.csv. Ne peut pas être joint ici"]);
      expect(sending(page)).toBe(false);
      await page.press("Retirer mars.csv");
      await page.submit();
      expect(page.sent).toEqual([launch({ text: "Et là ?" })]);
    },
  );
});

describe("while the agent is read", () => {
  it("the box is there, and sends once it knows what is asked", async () => {
    const read = Promise.withResolvers<object>();
    const page = await view([message(1, null)], {
      permissions: WRITER,
      agent: () => read.promise,
      post: () => new Promise(() => {}),
    });
    const box = boxOf(page);
    expect(buttons(page)).toEqual(["Envoyer"]);
    await page.type("Et là ?", text(page));
    expect(sending(page)).toBe(false);
    read.resolve(input({ releve: STATEMENT, periode: PERIOD }));
    await page.settle();
    expect(boxOf(page) === box).toBe(true);
    expect(buttons(page)).toEqual(["Joindre des fichiers", "Paramètres", "Envoyer"]);
    expect(sending(page)).toBe(true);
  });

  it("again, as each event of its runs has it: what is being typed stays, in the same field", async () => {
    let running_runs = 0;
    const fields = input({ seuil: { type: "number" } }, { required: ["seuil"] });
    const page = await opened(() => ({ ...fields, running_runs }));
    const [field] = fieldsIn(page);
    await page.type("1.", field);
    running_runs = 1;
    await act(async () => page.queryClient.invalidateQueries({ queryKey: packageKeys.all }));
    await page.settle();
    // One made anew would lose the focus, and the point.
    expect(fieldsIn(page)[0] === field).toBe(true);
    expect(propsOf(field!)).toMatchObject({ value: "1." });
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
