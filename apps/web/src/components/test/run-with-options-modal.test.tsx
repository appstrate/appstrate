// SPDX-License-Identifier: Apache-2.0

/** « Lancer avec options… »: the message and the parameters of the version picked, sent beside the options. */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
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
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { dialogForm } = await import("../../test/dialog-form.tsx");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { drafts, uploads } = await import("../../stores/composer-drafts.ts");
const { AgentActions } = await import("../package-detail/agent-actions.tsx");
const { PackageActionsMenu } = await import("../package-detail/package-actions-menu.tsx");
const { AgentVersionField } = await import("../package-version-select.tsx");
const { RunOverridesPanel } = await import("../run-overrides-panel.tsx");
const { DependencyOverridesSection } = await import("../dependency-overrides-section.tsx");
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
const input: AgentDetail["input"] = {
  schema: { type: "object", properties: { sujet: { type: "string", title: "Sujet" } } },
  values: {},
  locked_fields: [],
  organization: { values: {} },
  in_force: { values: {}, sources: {} },
};

/** The dialog of an agent whose published versions take the `versions` given, and what it sends. */
async function opened(versions: Record<string, AgentDetail["message"]>) {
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
      return {
        data: isAgent
          ? reporter({
              space_ids: ["spc_a"],
              home_space_id: "spc_a",
              active: true,
              version: latest,
              input,
              message: versions[params?.query?.version ?? "published"] ?? null,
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
  return {
    ...form,
    sent,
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
    expect(form.text()).toContain("retirez-le pour envoyer le message");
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

  it.each<[string, (form: Awaited<ReturnType<typeof opened>>) => Promise<unknown>, object]>([
    ["a version is published", (form) => form.publish("2.0.0"), {}],
    [
      "its model and a skill's version change",
      async (form) => {
        const [panel] = form.propsOf(RunOverridesPanel);
        const [skills] = form.propsOf(DependencyOverridesSection);
        await act(async () => {
          panel!.onChange({ ...panel!.value, model_id_override: "autre-modele" });
          skills!.onChange({ "@acme/methode": "1.0.0" });
        });
      },
      { modelId: "autre-modele", dependency_overrides: { "@acme/methode": "1.0.0" } },
    ],
  ])("launches nothing by a press while a file goes up, then %s", async (_, change, chosen) => {
    const form = await opened({ published: TAKES });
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
