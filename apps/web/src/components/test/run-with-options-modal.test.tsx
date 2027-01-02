// SPDX-License-Identifier: Apache-2.0

/** « Lancer avec options… »: the message and the parameters of the version picked, sent beside the options. */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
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
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { placesOf } = await import("../../test/attach-files.ts");
const { dialogForm } = await import("../../test/dialog-form.tsx");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { drafts } = await import("../../stores/composer-drafts.ts");
const { uploads } = await import("../../stores/uploads.ts");
const { AgentInputForm } = await import("../agent-input-form.tsx");
const { AgentActions } = await import("../package-detail/agent-actions.tsx");
const { PackageActionsMenu } = await import("../package-detail/package-actions-menu.tsx");
const { AgentVersionField, PackageVersionSelect } = await import("../package-version-select.tsx");
const { RunOverridesPanel } = await import("../run-overrides-panel.tsx");
// Loaded here: the first test that draws a form would wait for it.
await import("@appstrate/ui/schema-form");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount, spies } = inAcme(container);
afterEach(() => {
  drafts.clear();
  uploads.clear();
});
const SPACES = [testSpace("spc_a", ["agents:read", "agents:run"])];
const SUBJECT: JSONSchema7 = { type: "string", title: "Sujet" };
const INVOICE: JSONSchema7 = {
  type: "string",
  format: "uri",
  contentMediaType: "application/pdf",
  title: "Facture",
};
/** `sources`: the fields a level gives, whose values this reader is not shown. */
const input = (
  properties: Record<string, JSONSchema7>,
  required: string[] = [],
  sources: AgentDetail["input"]["in_force"]["sources"] = {},
): AgentDetail["input"] => ({
  schema: { type: "object", properties, required },
  values: {},
  locked_fields: [],
  organization: { values: {} },
  in_force: { values: {}, sources },
});

const METHOD = { id: "@acme/methode", name: "Méthode", version: "^1.0.0", home_writable: true };
const TONE = { id: "@acme/ton", home_writable: false };

/** The dialog of an agent whose published versions take the `versions` given, and what it sends. */
async function opened(
  versions: Record<string, AgentDetail["message"]>,
  inputs: Record<string, AgentDetail["input"]> = {},
  skills: Record<string, AgentDetail["dependencies"]["skills"]> = {},
) {
  const sent: { version?: string; body: unknown }[] = [];
  let latest = "1.0.0";
  /** An agent is read once this settles. */
  let reading: Promise<unknown> | undefined;
  const nothing = {
    ...{ object: "list", data: [], total: 0, hasMore: false, spaces: [], packages: {} },
    in_force: { value: { modelId: null, generation: null } },
  };
  spies.push(
    spyOn(client, "GET").mockImplementation((async (
      path: string,
      { params }: { params?: { query?: { version?: string } } } = {},
    ) => {
      const isAgent = path === "/api/packages/agents/{scope}/{name}";
      if (isAgent) await reading;
      const version = params?.query?.version ?? "published";
      return {
        data: isAgent
          ? reporter({
              space_ids: ["spc_a"],
              home_space_id: "spc_a",
              active: true,
              version: latest,
              input: inputs[version] ?? input({ sujet: SUBJECT }),
              message: versions[version] ?? null,
              dependencies: { skills: skills[version], integrations: [] },
            })
          : nothing,
        response: new Response(),
      };
    }) as never),
    spyOn(client, "POST").mockImplementation((async (
      path: string,
      { params, body }: { params: { query?: { version?: string } }; body: { name: string } },
    ) => {
      if (path === "/api/uploads") {
        return { data: { uri: `upload://${body.name}`, url: "https://storage.test/put" } };
      }
      sent.push({ version: params.query?.version, body: JSON.parse(JSON.stringify(body)) });
      return { data: { id: "run_1", spaceId: "spc_a", warnings: [] } };
    }) as never),
    spyOn(globalThis, "fetch").mockImplementation((async () => new Response()) as never),
  );
  const page = await mount(
    <AgentActions packageId="@acme/reporter" />,
    SPACES,
    "/o/acme/s/spc_a/agents/@acme/reporter",
  );
  const entry = page
    .propsOf(PackageActionsMenu)[0]!
    .sections!.flatMap(({ entries }) => entries)
    .find(({ label }) => label === "Lancer avec options…")!;
  await act(async () => entry.onSelect!());
  const form = await dialogForm(page, mount, SPACES, composer);
  const skillRows = () => form.propsOf(PackageVersionSelect).filter(({ type }) => type === "skill");
  return {
    ...form,
    sent,
    /** What each skill may run at, before its published versions. */
    skills: () =>
      skillRows().map(({ packageId, leadingOptions }) => [
        packageId,
        ...leadingOptions!.map(({ label }) => label),
      ]),
    pickSkill: (id: string, version: string) =>
      skillRows()
        .find(({ packageId }) => packageId === id)!
        .onChange(version),
    holdReads: (until?: Promise<unknown>) => (reading = until),
    publish: async (version: string) => {
      latest = version;
      await act(async () => page.queryClient.invalidateQueries({ queryKey: ["packages"] }));
      await form.settle();
    },
    pickVersion: async (version: string) => {
      await act(async () => form.propsOf(AgentVersionField)[0]!.onChange(version));
      await form.settle();
    },
  };
}

const DRAFT = "launch:@acme/reporter:spc_a";
const TAKES = { required: false, attachments: true };
const note = new File(["x"], "note.pdf", { type: "application/pdf" });

describe("« Lancer avec options… »", () => {
  it("sends the message beside the options, and the parameters changed apart", async () => {
    const form = await opened({ published: TAKES });
    expect(form.title()).toBe("Lancer Rapporteur avec options");
    expect(form.launches()).toBe(true);
    await form.write("Trie mes courriels");
    await form.attach(note);
    await form.settle();
    await form.type("Mars", "root_sujet");
    await form.submit();
    const message = { text: "Trie mes courriels", files: ["upload://note.pdf"] };
    expect(form.sent).toEqual([
      { version: "published", body: { message, input: { sujet: "Mars" } } },
    ]);
    expect(form.isOpen()).toBe(false);
    expect(drafts.get(DRAFT)).toMatchObject({ text: "", files: [] });
  });

  it("asks what the version picked takes, and gives back what was written once it takes it", async () => {
    const form = await opened({
      published: TAKES,
      "1.0.0": { required: true, attachments: false },
    });
    await form.write("Bonjour");
    await form.attach(note);
    await form.settle();
    await form.pickVersion("1.0.0");
    expect(form.text()).toContain("Ne peut pas être joint ici");
    expect(form.text()).toContain("Un fichier ne peut pas être joint : retirez-le.");
    expect(form.launches()).toBe(false);
    await form.pickVersion("0.9.0");
    expect(form.message()).toBeUndefined();
    expect(form.launches()).toBe(true);
    await form.pickVersion("published");
    expect(form.message()!.value).toBe("Bonjour");
    expect(form.files()).toEqual(["Retirer note.pdf"]);
    expect(form.launches()).toBe(true);
    await form.pickVersion("0.9.0");
    await form.submit();
    expect(form.sent).toEqual([{ version: "0.9.0", body: {} }]);
    expect(drafts.get(DRAFT).text).toBe("Bonjour");
  });

  it("launches nothing while the version picked is read, and refuses no file meanwhile", async () => {
    const form = await opened({ published: TAKES, "1.0.0": TAKES });
    await form.attach(note);
    await form.settle();
    let answered = () => {};
    form.holdReads(new Promise<void>((land) => (answered = land)));
    await form.pickVersion("1.0.0");
    expect(form.launches()).toBe(false);
    expect(form.text()).not.toContain("Ne peut pas être joint ici");
    answered();
    await form.settle();
    expect(form.launches()).toBe(true);
  });

  it("asks for the files and the parameters of the last version read, until another is", async () => {
    const tone: JSONSchema7 = { type: "string", title: "Ton" };
    const form = await opened(
      { published: TAKES, "1.0.0": TAKES },
      { "1.0.0": input({ facture: INVOICE, ton: tone }, ["facture"]) },
    );
    expect(placesOf(form)).toEqual([]);
    await form.pickVersion("1.0.0");
    const asked = () => [placesOf(form), !!form.field("root_ton"), !!form.field("root_sujet")];
    expect(asked()).toEqual([["Joindre au message", "Facture"], true, false]);
    expect(form.text()).toContain("À remplir : Facture.");
    await form.attachTo("Facture", note);
    await form.settle();
    let answered = () => {};
    form.holdReads(new Promise<void>((land) => (answered = land)));
    await form.pickVersion("0.9.0");
    expect(asked()).toEqual([["Joindre au message", "Facture"], true, false]);
    answered();
    await form.settle();
    expect(asked()).toEqual([[], false, true]);
    await form.pickVersion("1.0.0");
    await form.type("Sec", "root_ton");
    await form.submit();
    expect(form.sent).toEqual([
      { version: "1.0.0", body: { input: { ton: "Sec", facture: "upload://note.pdf" } } },
    ]);
  });

  it("gives a field the default of the version picked, beside what was typed for another", async () => {
    const tone = (value: string): JSONSchema7 => ({ type: "string", title: "Ton", default: value });
    const form = await opened(
      {},
      {
        published: input({ sujet: SUBJECT, ton: tone("Chaleureux") }),
        "1.0.0": input({ sujet: SUBJECT, ton: tone("Sec") }),
      },
    );
    await form.press("Avancé");
    await form.type("Mars", "root_sujet");
    await form.pickVersion("1.0.0");
    expect(form.field("root_ton")!.value).toBe("Sec");
    expect(form.field("root_sujet")!.value).toBe("Mars");
    await form.submit();
    expect(form.sent).toEqual([{ version: "1.0.0", body: { input: { sujet: "Mars" } } }]);
  });

  it("gives a field emptied then left the default of the version picked since", async () => {
    const tone = (value: string): JSONSchema7 => ({ type: "string", title: "Ton", default: value });
    const form = await opened(
      {},
      { published: input({ ton: tone("Chaleureux") }), "1.0.0": input({ ton: tone("Sec") }) },
    );
    await form.press("Avancé");
    await form.type("", "root_ton");
    await form.blur();
    await form.pickVersion("1.0.0");
    expect(form.field("root_ton")!.value).toBe("Sec");
    await form.submit();
    expect(form.sent).toEqual([{ version: "1.0.0", body: {} }]);
  });

  it("sends what was typed with what the version picked adds to it", async () => {
    const address = (more: Record<string, JSONSchema7> = {}) =>
      input({ adresse: { type: "object", properties: { rue: { type: "string" }, ...more } } });
    const ville: JSONSchema7 = { type: "string", default: "Lyon" };
    const form = await opened({}, { published: address(), "1.0.0": address({ ville }) });
    await form.type("Rue A", "root_adresse_rue");
    await form.pickVersion("1.0.0");
    expect(form.field("root_adresse_ville")!.value).toBe("Lyon");
    await form.submit();
    const adresse = { rue: "Rue A", ville: "Lyon" };
    expect(form.sent).toEqual([{ version: "1.0.0", body: { input: { adresse } } }]);
  });

  const address = (ville: string): JSONSchema7 => ({
    type: "object",
    properties: { ville: { type: "string", default: ville } },
  });
  it.each<[string, Record<string, JSONSchema7>, Record<string, JSONSchema7>, object]>([
    [
      "the one value a field may have",
      { genre: { const: "facture" } },
      { genre: { const: "devis" } },
      { input: { genre: "devis" } },
    ],
    [
      "the default of a field in a group",
      { adresse: address("Lyon") },
      { adresse: address("Nantes") },
      { input: { adresse: { ville: "Nantes" } } },
    ],
    [
      "the value it wrote before, in a field called otherwise",
      { genre: { const: "facture", title: "Genre" } },
      { genre: { const: "facture", title: "Type" } },
      { input: { genre: "facture" } },
    ],
    [
      "nothing of a field it lacks",
      { sujet: SUBJECT, genre: { const: "facture" } },
      { sujet: SUBJECT },
      {},
    ],
  ])("sends what the form writes for the version picked: %s", async (_, left, picked, body) => {
    const form = await opened({}, { published: input(left), "1.0.0": input(picked) });
    await form.pickVersion("1.0.0");
    await form.submit();
    expect(form.sent).toEqual([{ version: "1.0.0", body }]);
  });

  it("leaves out what was typed in a field the version picked lacks, until the field is back", async () => {
    const form = await opened({}, { "1.0.0": input({ ton: { type: "string" } }) });
    await form.type("Mars", "root_sujet");
    await form.pickVersion("1.0.0");
    await form.pickVersion("published");
    expect(form.field("root_sujet")!.value).toBe("Mars");
    await form.pickVersion("1.0.0");
    await form.submit();
    expect(form.sent).toEqual([{ version: "1.0.0", body: {} }]);
  });

  it("leaves the focus on its select, whatever form the version picked has", async () => {
    const form = await opened({}, { "1.0.0": input({ ton: { type: "string" } }) });
    const takesFocus = () => form.propsOf(AgentInputForm)[0]!.autoFocus;
    expect(takesFocus()).toBe(true);
    await form.pickVersion("1.0.0");
    expect(takesFocus()).toBe(false);
  });

  it("lets the file of a field go up while the version picked has the same fields", async () => {
    const fields = input({ facture: INVOICE });
    const form = await opened({}, { published: fields, "1.0.0": structuredClone(fields) });
    const upload = Promise.withResolvers<Response>();
    spyOn(globalThis, "fetch").mockReturnValueOnce(upload.promise);
    await form.pick("root_facture", note);
    await form.settle();
    await form.pickVersion("1.0.0");
    upload.resolve(new Response());
    await form.settle();
    await form.submit();
    const body = { input: { facture: "upload://note.pdf" } };
    expect(form.sent).toEqual([{ version: "1.0.0", body }]);
  });

  it("keeps the field of a file on its way, which the version picked lacks, until it is taken away", async () => {
    const form = await opened({}, { published: input({ facture: INVOICE }) });
    spyOn(globalThis, "fetch").mockImplementationOnce(((_: string, { signal }: RequestInit) => {
      const { promise, reject } = Promise.withResolvers();
      signal!.addEventListener("abort", () => reject(signal!.reason));
      return promise;
    }) as never);
    await form.pick("root_facture", note);
    await form.settle();
    await form.pickVersion("1.0.0");
    const stands = () => [form.files(), !!form.field("root_sujet"), form.launches()];
    expect(stands()).toEqual([["Retirer note.pdf"], false, false]);
    await form.press("Retirer note.pdf");
    expect(stands()).toEqual([[], true, true]);
  });

  it("offers the draft of a skill to who may write that skill", async () => {
    const form = await opened({}, {}, { published: [METHOD, TONE] });
    expect(form.text()).toContain("Méthode");
    expect(form.skills()).toEqual([
      ["@acme/methode", "Hériter (^1.0.0)", "Brouillon (copie de travail)"],
      ["@acme/ton", "Hériter (pin du manifeste)"],
    ]);
  });

  it("draws no skill for a caller who is told none: they may launch the agent, not read it", async () => {
    const form = await opened({}, {}, { published: undefined });
    expect(form.skills()).toEqual([]);
    expect(form.text()).not.toContain("Dépendances");
    expect(form.launches()).toBe(true);
  });

  it("keeps the skills of the last version read, until another is, or when it cannot be", async () => {
    const form = await opened({}, {}, { published: [METHOD], "1.0.0": [TONE], "0.9.0": [METHOD] });
    const shown = () => form.skills().map(([id]) => id);
    await form.pickVersion("1.0.0");
    expect(shown()).toEqual(["@acme/ton"]);
    const read = Promise.withResolvers<void>();
    form.holdReads(read.promise);
    await form.pickVersion("0.9.0");
    expect(shown()).toEqual(["@acme/ton"]);
    read.resolve();
    await form.settle();
    expect(shown()).toEqual(["@acme/methode"]);
    const unread = Promise.reject(new ApiError("internal_error", "no", 500));
    unread.catch(() => {});
    form.holdReads(unread);
    await form.pickVersion("0.8.0");
    expect(shown()).toEqual(["@acme/methode"]);
    expect(form.launches()).toBe(true);
  });

  const draft = { dependency_overrides: { "@acme/methode": "draft" } };
  it.each<[string, string[], { version: string; body: object }]>([
    ["another, without it", ["1.0.0"], { version: "1.0.0", body: {} }],
    ["the first again", ["1.0.0", "published"], { version: "published", body: draft }],
  ])(
    "sends the draft chosen of a skill with a version that has it: %s",
    async (_, picked, launch) => {
      const form = await opened({}, {}, { published: [METHOD], "1.0.0": [TONE] });
      await act(async () => form.pickSkill("@acme/methode", "draft"));
      await form.settle();
      for (const version of picked) await form.pickVersion(version);
      await form.submit();
      expect(form.sent).toEqual([launch]);
    },
  );

  it("does not ask for what a level gives, though its reader is not shown it", async () => {
    const given = input({ sujet: SUBJECT }, ["sujet"], { sujet: "space" });
    const form = await opened({ published: TAKES }, { published: given });
    await form.submit();
    expect(form.sent).toEqual([{ version: "published", body: {} }]);
  });

  it.each<[string, (form: Awaited<ReturnType<typeof opened>>) => Promise<unknown>, object]>([
    ["a version is published", (form) => form.publish("2.0.0"), {}],
    [
      "its model and a skill's version change",
      async (form) => {
        const [panel] = form.propsOf(RunOverridesPanel);
        await act(async () => {
          panel!.onChange({ ...panel!.value, model_id_override: "autre-modele" });
          form.pickSkill("@acme/methode", "1.0.0");
        });
      },
      { modelId: "autre-modele", dependency_overrides: { "@acme/methode": "1.0.0" } },
    ],
  ])("launches nothing by a press while a file goes up, then %s", async (_, change, chosen) => {
    const form = await opened({ published: TAKES }, {}, { published: [METHOD] });
    const upload = Promise.withResolvers<Response>();
    spyOn(globalThis, "fetch").mockReturnValueOnce(upload.promise);
    await form.attach(note);
    await form.settle();
    expect(form.launches()).toBe(false);
    await form.submit();
    await change(form);
    upload.resolve(new Response());
    await form.settle();
    expect(form.sent).toEqual([]);
    await form.submit();
    const message = { files: ["upload://note.pdf"] };
    expect(form.sent).toEqual([{ version: "published", body: { message, ...chosen } }]);
  });

  it("finds there what was written in « Lancer », and the other way round", async () => {
    drafts.write(DRAFT, "Trie mes courriels", null);
    const form = await opened({ published: TAKES });
    expect(form.message()!.value).toBe("Trie mes courriels");
    await form.write("Classe mes courriels");
    await form.close();
    expect(drafts.get(DRAFT).text).toBe("Classe mes courriels");
  });
});
