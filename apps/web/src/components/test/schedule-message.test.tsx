// SPDX-License-Identifier: Apache-2.0

/** The message of a schedule: written as it is created, changed in its settings, read on its page. */

import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, type ReactNode } from "react";
import { Route, Routes } from "react-router";
import type { AgentDetail, EnrichedSchedule } from "@appstrate/shared-types";
import { fire } from "../../../../../packages/ui/test/composer-document.ts";
import { installPlainDocument, propsOf } from "../../../../../packages/ui/test/plain-document.ts";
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
const { authStore } = await import("../../stores/auth-store.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { OptionSelect } = await import("../app-ui/option-select.tsx");
const { Modal } = await import("../modal.tsx");
const { NewScheduleModal } = await import("../new-schedule-modal.tsx");
const { PackageVersionSelect } = await import("../package-version-select.tsx");
const { ScheduleSettings } = await import("../schedule-settings.tsx");
const { ScheduleDetailPage } = await import("../../pages/schedule-detail.tsx");
const { VERSION_INHERIT } = await import("../../lib/schedule-options.ts");
// Loaded here: the first test that draws a form would wait for it.
await import("@appstrate/ui/schema-form");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount, spies } = inAcme(container);
const auth = authStore.getState();
authStore.setState({ user: { id: "usr_bob", email: "bob@acme.test", emailVerified: true } });
afterAll(() => authStore.setState(auth, true));

const SPACES = [
  testSpace("spc_a", ["agents:read", "agents:run", "schedules:read", "schedules:write"]),
];
const NEEDS = "Cet agent a besoin d’un message pour démarrer : écrivez-en un.";
const NO_FILE = "Une planification n’envoie pas de fichier à l’agent.";
const NOT_TAKEN = "Cette version de l’agent ne reçoit pas de message";
const TOPIC = {
  schema: {
    type: "object" as const,
    properties: { sujet: { type: "string" as const, title: "Sujet" } },
  },
  values: {},
  locked_fields: [],
  organization: { values: {} },
  in_force: { values: {}, sources: {} },
};
const OPTIONAL = { required: false, attachments: false };
const REQUIRED = { required: true, attachments: false };

/** What each agent declares, by version asked (`draft` by default, as for its author). */
let agents: Record<string, (version: string) => Partial<AgentDetail>>;
let schedule: EnrichedSchedule;
let sent: unknown[];
/** The code the next write is refused with. */
let refused: string | undefined;
/** An agent is read once this settles. */
let reading: Promise<unknown> | undefined;

beforeEach(() => {
  agents = { reporter: () => ({ message: OPTIONAL }) };
  sent = [];
  refused = undefined;
  reading = undefined;
  schedule = {
    id: "sch_1",
    packageId: "@acme/reporter",
    userId: "usr_bob",
    endUserId: null,
    orgId: "org_1",
    spaceId: "spc_a",
    name: "Point du matin",
    enabled: true,
    disabled_reason: null,
    cron_expression: "0 9 * * *",
    timezone: "UTC",
    message: { text: "Trie mes courriels" },
    input: null,
    generation_config_override: null,
    model_id_override: null,
    version_override: null,
    connection_overrides: null,
    dependency_overrides: null,
    last_run_at: null,
    next_run_at: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    actor_name: "Bob",
    actor_type: "user",
    agent_name: "Rapporteur",
    unread_count: 0,
    running_runs: 0,
    last_run_number: 0,
  };
  const list = (data: unknown[]) => ({ object: "list", data, total: data.length, hasMore: false });
  const read = (
    path: string,
    params: { path?: { name?: string }; query?: { version?: string } },
  ) => {
    const name = params.path?.name ?? "";
    if (path === "/api/agents") {
      return list(
        Object.keys(agents).map((id) => ({ id: `@acme/${id}`, display_name: id, description: "" })),
      );
    }
    if (path === "/api/packages/agents/{scope}/{name}") {
      const version = params.query?.version ?? "draft";
      return reporter({ id: `@acme/${name}`, display_name: name, ...agents[name]!(version) });
    }
    if (path.endsWith("/versions")) return list([{ id: 1, version: "2.0.0", yanked: false }]);
    if (path.endsWith("/model"))
      return { in_force: { value: { modelId: null, generation: null } } };
    if (path === "/api/schedules/{id}") return schedule;
    return list([]);
  };
  const write = async (_path: string, { body }: { body: unknown }) => {
    sent.push(JSON.parse(JSON.stringify(body)));
    if (refused) throw new ApiError(refused, "", 400);
    return { data: { ...schedule, warnings: undefined } };
  };
  spies.push(
    spyOn(client, "GET").mockImplementation((async (path: string, init?: { params?: object }) => {
      if (path.startsWith("/api/packages/agents/")) await reading;
      return {
        data: read(path, init?.params ?? {}),
        response: new Response(null, { headers: { ETag: '"1"' } }),
      };
    }) as never),
    spyOn(client, "POST").mockImplementation(write as never),
    spyOn(client, "PATCH").mockImplementation(write as never),
  );
});

/** `node` drawn at `rest` of the space, and its message's box. */
async function shown(node: ReactNode, rest = "schedules") {
  const view = await mount(node, SPACES, `/o/acme/s/spc_a/${rest}`);
  const box = () =>
    view.elements().find(({ attributes }) => attributes.get("id") === "schedule-message");
  /** What the box is read out with, besides its label. */
  const described = () => {
    const by = box()!.attributes.get("aria-describedby");
    return by && view.elements().find(({ attributes }) => attributes.get("id") === by)!.textContent;
  };
  const pressable = (label: string) =>
    view
      .buttons()
      .some((button) => button.textContent === label && !button.attributes.has("disabled"));
  return {
    ...view,
    box,
    described,
    pressable,
    write: async (text: string) => {
      await view.type(text, box());
      await view.settle();
    },
    version: async (next: string) => {
      await act(async () => view.propsOf(PackageVersionSelect)[0]!.onChange(next));
      await view.settle();
    },
  };
}

describe("a new schedule of an agent that takes a message", () => {
  async function creating() {
    const dialog = await mount(<NewScheduleModal onClose={() => {}} />, SPACES);
    const form = await shown(dialog.propsOf(Modal)[0]!.children);
    return {
      ...form,
      pick: async (agent: string) => {
        await act(async () => form.propsOf(OptionSelect)[0]!.onValueChange(`@acme/${agent}`));
        await form.settle();
      },
      submit: async () => {
        const node = form.elements().find(({ tagName }) => tagName === "FORM")!;
        const { onSubmit } = propsOf(node) as Record<string, (event: object) => void>;
        await act(async () => onSubmit!({ preventDefault() {} }));
        await form.settle();
      },
    };
  }

  it("asks for it over the parameters, and is created without one it may do without", async () => {
    agents = { reporter: () => ({ message: OPTIONAL, input: TOPIC }) };
    const form = await creating();
    expect(form.text()).toMatch(/Message à reporter.*Paramètres d'entrée.*Sujet/);
    expect(form.text()).not.toContain(NEEDS);
    expect(form.text()).not.toContain(NO_FILE);
    expect(form.pressable("Créer")).toBe(true);
    await form.submit();
    await form.write(" Trie mes courriels\n");
    await form.submit();
    expect(sent.map((body) => (body as { message?: unknown }).message)).toEqual([
      undefined,
      { text: " Trie mes courriels\n" },
    ]);
  });

  it("waits for one the agent needs, says so, and offers no file while saying none is sent", async () => {
    agents = { reporter: () => ({ message: { required: true, attachments: true } }) };
    const form = await creating();
    expect(form.text()).toContain(NO_FILE);
    expect(form.names()).not.toContain("Joindre des fichiers");
    for (const text of ["", "  ", "Trie", ""]) {
      await form.write(text);
      const waits = text !== "Trie";
      expect(form.text()).toContain("Message à reporter *");
      expect(form.text().includes(NEEDS)).toBe(waits);
      expect(form.described()).toBe(waits ? NEEDS : undefined);
      expect(form.pressable("Créer")).toBe(!waits);
    }
  });

  it("asks an agent that takes none for no message", async () => {
    agents = { reporter: () => ({ message: null, input: TOPIC }) };
    const form = await creating();
    expect(form.box()).toBeUndefined();
    expect(form.text()).toContain("Sujet");
  });

  it("gives an emptied parameter back the agent's value once it is left, which each fire uses", async () => {
    const properties = { ...TOPIC.schema.properties, note: { type: "string" as const } };
    const in_force = { values: { sujet: "hebdo" }, sources: {} };
    const asked = { ...TOPIC, schema: { ...TOPIC.schema, properties }, in_force };
    agents = { reporter: () => ({ input: asked }) };
    const form = await creating();
    await form.press("Avancé");
    const field = (id: string) =>
      form.elements().find(({ attributes }) => attributes.get("id") === id)!;
    const stands = () => ["root_sujet", "root_note"].map((id) => field(id).value);
    await form.type("Urgent", field("root_note"));
    await form.type("", field("root_sujet"));
    expect(stands()).toEqual(["", "Urgent"]);
    await fire(field("root_sujet"), "onBlur");
    expect(stands()).toEqual(["hebdo", "Urgent"]);
    await form.submit();
    expect(sent.map((body) => (body as { input?: unknown }).input)).toEqual([{ note: "Urgent" }]);
  });

  it("keeps the text for another agent or version, one that takes none waiting for it to be cleared", async () => {
    agents = {
      reporter: (version) => ({ message: version === "2.0.0" ? null : OPTIONAL }),
      sorter: () => ({ message: REQUIRED }),
      clerk: () => ({ message: null }),
    };
    const form = await creating();
    /** The text it holds, whether it is said not to be taken, and whether « Créer » creates. */
    const stands = () => [
      form.box()?.value,
      form.text().includes(NOT_TAKEN),
      form.pressable("Créer"),
    ];
    await form.write("Trie mes courriels");
    await form.pick("sorter");
    expect(stands()).toEqual(["Trie mes courriels", false, true]);
    await form.pick("clerk");
    expect(stands()).toEqual(["Trie mes courriels", true, false]);
    await form.pick("reporter");
    expect(stands()).toEqual(["Trie mes courriels", false, true]);
    await form.press("Identité, version et modèle");
    await form.version("2.0.0");
    expect(stands()).toEqual(["Trie mes courriels", true, false]);
    await form.version(VERSION_INHERIT);
    expect(stands()).toEqual(["Trie mes courriels", false, true]);

    await form.pick("clerk");
    await form.write("");
    expect(stands()).toEqual([undefined, false, true]);
    await form.submit();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("message");
  });

  it("waits for a version just picked to be read, which may take none", async () => {
    const form = await creating();
    await form.write("Trie mes courriels");
    await form.press("Identité, version et modèle");
    let answered = () => {};
    reading = new Promise<void>((land) => (answered = land));
    await form.version("2.0.0");
    expect(form.pressable("Créer")).toBe(false);
    answered();
    await form.settle();
    expect(form.pressable("Créer")).toBe(true);
  });
});

describe("the message in a schedule's settings", () => {
  const settings = (section = "inputs") =>
    shown(
      <ScheduleSettings schedule={{ ...schedule, etag: '"1"' }} />,
      `schedules/sch_1?scheduleSettings=${section}#settings`,
    );

  it("opens on the text stored, over the parameters, and sends it alone once it changes", async () => {
    agents = { reporter: () => ({ message: { ...OPTIONAL, attachments: true }, input: TOPIC }) };
    const page = await settings();
    expect(page.box()!.value).toBe("Trie mes courriels");
    expect(page.text()).toMatch(/Message à Rapporteur.*Sujet/);
    expect(page.text()).toContain(NO_FILE);
    expect(page.pressable("Enregistrer")).toBe(false);
    await page.write("Trie");
    await page.write("Trie mes courriels");
    expect(page.pressable("Enregistrer")).toBe(false);
    await page.write("Classe mes courriels ");
    await page.press("Enregistrer");
    expect(sent).toEqual([{ message: { text: "Classe mes courriels " } }]);
  });

  it("names the agent, though the version its fires run cannot be read", async () => {
    agents = {
      reporter: (version) => {
        if (version === "published") throw new ApiError("no_published_version", "", 404);
        return { message: REQUIRED };
      },
    };
    expect((await settings()).text()).toContain("Message à Rapporteur *");
  });

  it("sends an emptied one as none, and says that the agent needs one", async () => {
    const page = await settings();
    await page.write(" ");
    await page.press("Enregistrer");
    expect(sent).toEqual([{ message: null }]);
    page.unmount();

    agents = { reporter: () => ({ message: REQUIRED }) };
    const needy = await settings();
    expect(needy.text()).not.toContain(NEEDS);
    await needy.write("");
    expect(needy.text()).toContain(NEEDS);
  });

  it("keeps the version refused for want of one, which leaves with it once written", async () => {
    schedule = { ...schedule, message: null };
    agents = { reporter: (version) => ({ message: version === "2.0.0" ? REQUIRED : OPTIONAL }) };
    refused = "message_required";
    const page = await settings("execution");
    await page.version("2.0.0");
    await page.press("Enregistrer");
    await page.settle();
    refused = undefined;
    await page.follow("Entrées");
    await page.settle();
    expect(page.text()).toContain(NEEDS);
    await page.write("Trie mes courriels");
    await page.press("Enregistrer");
    expect(sent).toMatchObject([
      { version_override: "2.0.0" },
      { version_override: "2.0.0", message: { text: "Trie mes courriels" } },
    ]);
  });

  it("keeps the text of one the agent takes no more, for its person to clear", async () => {
    agents = { reporter: () => ({ message: null, input: TOPIC }) };
    const page = await settings();
    expect(page.box()!.value).toBe("Trie mes courriels");
    expect(page.text()).toContain(NOT_TAKEN);
    refused = "agent_takes_no_message";
    await page.write("Trie");
    await page.press("Enregistrer");
    await page.settle();
    expect(page.box()!.value).toBe("Trie");
    refused = undefined;
    await page.write("");
    expect(page.box()).toBeUndefined();
    expect(page.text()).not.toContain(NOT_TAKEN);
    await page.press("Enregistrer");
    expect(sent).toEqual([{ message: { text: "Trie" } }, { message: null }]);
  });

  it("lets through what the message does not decide", async () => {
    agents = { reporter: () => ({ message: null }) };
    const page = await settings("general");
    expect(page.text()).not.toContain(NOT_TAKEN);
    await page.type("Point du soir");
    await page.settle();
    await page.press("Enregistrer");
    expect(sent).toEqual([{ name: "Point du soir" }]);
  });
});

describe("the message on a schedule's page", () => {
  const overview = async () => {
    const routes = (
      <Routes>
        <Route path="o/:org/s/:space/schedules/:id" element={<ScheduleDetailPage />} />
      </Routes>
    );
    return (await shown(routes, "schedules/sch_1")).text();
  };

  it("is shown first, apart from the parameters, whatever they are called", async () => {
    schedule = { ...schedule, input: { message: "Bonjour", max_lignes: 3 } };
    expect(await overview()).toContain(
      "MessageTrie mes courrielsParamètresMessageBonjourMax lignes3",
    );
  });

  it("leaves the parameters alone without one", async () => {
    schedule = { ...schedule, message: null, input: { sujet: "Mars" } };
    const text = await overview();
    expect(text).toContain("SujetMars");
    expect(text).not.toContain("Aucune entrée");
  });

  it("says when there is neither", async () => {
    schedule = { ...schedule, message: null };
    expect(await overview()).toContain("Aucune entrée spécifique à cette planification.");
  });
});
