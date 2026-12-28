// SPDX-License-Identifier: Apache-2.0

/** My assistant in every state, over a fake API: what each asks, shows and sends. */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { Assistant, AssistantMemory } from "../../hooks/use-assistant.ts";

const container = installPlainDocument();
installSpaStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { breadcrumbStore } = await import("../../stores/breadcrumb-store.ts");
const { viewAsStore } = await import("../../stores/view-as-store.ts");
const { inAcme, nameOf } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { PageActionsMenu } = await import("../../components/page-actions-menu.tsx");
const { ForkPackageModal } = await import("../../components/fork-package-modal.tsx");
const { AssistantPage } = await import("./assistant-page.tsx");
const { toast } = await import("sonner");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents", "settings"]);

const assistantOf = (over: Partial<Assistant> = {}) =>
  ({
    object: "assistant",
    id: "@acme/assistant-1",
    spaceId: "spc_me",
    instructions: "Sois bref.",
    skills: [
      { id: "@acme/veille", version: null, display_name: "Veille", home_space_id: "spc_team" },
      { id: "@acme/ton", version: null, display_name: "Ton", home_space_id: null },
    ],
    model_id: null,
    generation: null,
    memory_enabled: true,
    ...over,
  }) as unknown as Assistant;

const memoryOf = (id: number, over: Partial<AssistantMemory> = {}) =>
  ({
    id,
    key: null,
    content: `Souvenir ${id}`,
    createdAt: "2026-12-20T08:00:00Z",
    updatedAt: "2026-12-20T08:00:00Z",
    runId: null,
    scheduleId: null,
    chat_session_id: null,
    ...over,
  }) as AssistantMemory;

const ASSISTANT = "/api/orgs/{orgId}/assistant";
const CHAT = ["chat:write", "chat:read", "mcp:read"];
const OWNER = [...CHAT, "agents:read", "agents:write", "agents:delete", "schedules:read"];
/** `null`: the reader has none. */
let assistant: Assistant | Error | Promise<never> | null;
let memories: AssistantMemory[];
let full: boolean;
let writes: [method: string, path: string, body?: unknown][];
let refusal: Error | null;
let reads: string[];
/** The assistant's agent, and what its space answers of the integrations it is given. */
let agent: { home_writable: boolean; dependencies: { integrations: object[] } };
let placed: object[] | Error;
let readiness: { integrations: object[] } | Error;
/** Every space a read named. */
let spacesRead: Set<string>;
const { mount, unmount, spies } = inAcme(container);
const ok = (data: unknown) => ({
  data,
  response: new Response(null, { headers: { ETag: '"1"' } }),
});

beforeEach(() => {
  assistant = assistantOf();
  memories = [memoryOf(1)];
  full = false;
  writes = [];
  reads = [];
  refusal = null;
  agent = { home_writable: true, dependencies: { integrations: [] } };
  placed = [];
  spacesRead = new Set();
  readiness = { integrations: [] };
  spies.push(
    spyOn(client, "GET").mockImplementation((async (
      path: string,
      init?: { params?: { header?: Record<string, string> } },
    ) => {
      reads.push(path);
      const space = init?.params?.header?.["X-Space-Id"];
      if (space) spacesRead.add(space);
      if (path === ASSISTANT) {
        const now = (await assistant) ?? new ApiError("not_found", "none", 404);
        if (now instanceof Error) throw now;
        return ok(now);
      }
      if (path === `${ASSISTANT}/memories`) return ok({ data: memories, full });
      if (path.startsWith("/api/packages/agents/")) {
        return ok({ id: "@acme/assistant-1", input: { schema: {} }, ...agent });
      }
      if (path.endsWith("/connection-readiness")) {
        if (readiness instanceof Error) throw readiness;
        return ok(readiness);
      }
      if (path === "/api/integrations") {
        if (placed instanceof Error) throw placed;
        return ok({ data: placed });
      }
      return ok({ data: [] });
    }) as never),
    ...(["POST", "PATCH", "DELETE"] as const).map((method) =>
      spyOn(client, method).mockImplementation((async (path: string, init: { body?: object }) => {
        writes.push([method, path, init.body]);
        if (refusal) throw refusal;
        if (method === "DELETE") assistant = null;
        else if (path === ASSISTANT) assistant = { ...(assistant ?? assistantOf()), ...init.body };
        return ok(assistant);
      }) as never),
    ),
  );
});
afterEach(() => viewAsStore.setState({ persona: null }));

function open(permissions = OWNER, inTeam = permissions) {
  const mine = { ...testSpace("spc_me", permissions, "Mon espace"), personal: true };
  const team = {
    ...testSpace("spc_team", inTeam, "Équipe Nord"),
    role: { preset_role: "viewer" },
  };
  return mount(<AssistantPage />, [mine, team], "/o/acme/s/spc_team/assistant");
}

describe("My assistant, opened", () => {
  it("shows what it is told, loads with each skill's space, and remembers", async () => {
    const { text, elements } = await open();
    const area = elements().find(({ tagName }) => tagName === "TEXTAREA");
    expect(area?.textContent || (area as { defaultValue?: unknown })?.defaultValue).toBe(
      "Sois bref.",
    );
    for (const said of ["Veille", "Équipe Nord", "Ton", "Autre espace", "Souvenir 1", "Vous"]) {
      expect(text()).toContain(said);
    }
  });

  it("is a page of its own in the header's trail, and leads to the agent's", async () => {
    const { propsOf } = await open();
    expect(breadcrumbStore.getState().entries).toEqual([{ label: "Mon assistant" }]);
    const agentPage = propsOf(PageActionsMenu)[0]!.actions!.find(({ id }) => id === "agent-page")!;
    expect(agentPage).toMatchObject({
      label: "Voir la page de l’agent",
      to: "/o/acme/s/spc_me/agents/@acme/assistant-1",
    });
  });

  it("asks each thing once", async () => {
    await open();
    expect(new Set(reads).size).toBe(reads.length);
    expect(reads.filter((path) => path.startsWith(ASSISTANT))).toEqual([
      ASSISTANT,
      `${ASSISTANT}/memories`,
    ]);
  });

  it("is created for who has none, once", async () => {
    assistant = null;
    const { text } = await open();
    expect(writes).toEqual([["POST", ASSISTANT, undefined]]);
    expect(text()).toContain("Discuter");
    expect(text()).toContain("Veille");
  });

  it("is in the library its pages read once created", async () => {
    assistant = null;
    let created = () => {};
    const creating = new Promise<void>((resolve) => (created = resolve));
    spyOn(client, "POST").mockImplementation((async () => {
      await creating;
      assistant = assistantOf();
      return { data: assistant, response: new Response() };
    }) as never);
    const { queryClient, settle } = await open();
    const library = ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }];
    queryClient.setQueryData(library, { packages: { agent: [] } });
    created();
    await settle();
    expect(queryClient.getQueryState(library)!.isInvalidated).toBe(true);
  });

  it("creates nothing for who has one", async () => {
    await open();
    expect(writes).toEqual([]);
  });

  it("says why it could not be created, and tries again on demand", async () => {
    assistant = null;
    refusal = new ApiError("internal_error", "boom", 500);
    const { text, press } = await open();
    expect(text()).toContain("Réessayer");
    refusal = null;
    await press("Réessayer");
    expect(writes).toHaveLength(2);
    expect(text()).toContain("Discuter");
  });

  it("holds its place while the server creates or reads it", async () => {
    assistant = new Promise<never>(() => {});
    const { elements, text } = await open();
    expect(text()).toContain("Mon assistant");
    expect(elements().some((node) => node.attributes.get("aria-busy") === "true")).toBe(true);
    expect(text()).not.toContain("Discuter");
  });

  it("says why it could not be read", async () => {
    assistant = new ApiError("internal_error", "boom", 500);
    const { text } = await open();
    expect(text()).toContain("Réessayer");
  });

  it("is hidden, with the reason, during a role preview, and asks nothing", async () => {
    viewAsStore.setState({ persona: { orgId: "org_1", orgRole: "member", space: null } });
    const { text } = await open();
    expect(text()).toContain("masqué pendant l’aperçu d’un rôle");
    expect(reads).not.toContain(ASSISTANT);
  });

  it("tells who may not write in the chat, and asks nothing", async () => {
    const { text } = await open(["chat:read"]);
    expect(text()).toContain("ne permet pas d’écrire dans le chat");
    expect(reads).not.toContain(ASSISTANT);
  });

  it("offers no way to what the role does not open", async () => {
    const { text, names, elements } = await open(CHAT);
    expect(text()).toContain("Discuter");
    expect(text()).not.toContain("Sans vous");
    expect(text()).not.toContain("Intégrations");
    const links = elements().map((node) => node.attributes.get("href") ?? "");
    expect(links.some((href) => href.includes("agents/@acme/assistant-1"))).toBe(false);
    expect(names().some((name) => name.startsWith("Supprimer"))).toBe(false);
  });
});

describe("its integrations", () => {
  const READER = [...OWNER, "agents:run", "integrations:read", "spaces:read"];
  const GMAIL = "@appstrate/gmail";
  /** One integration it is given, as each read of its space tells it. */
  function give(over: { entry?: object; active?: boolean | null; ready?: object } = {}) {
    agent.dependencies.integrations = [
      { id: GMAIL, version: "^1.0.0", tools: ["read_mail", "send_mail"], ...over.entry },
    ];
    const manifest = { display_name: "Gmail" };
    placed = over.active === null ? [] : [{ id: GMAIL, active: over.active ?? true, manifest }];
    readiness = {
      integrations: [
        {
          integration_package_id: GMAIL,
          run_blocking: false,
          connection_required: true,
          resolution: { error_code: null, warning: null, resolved_connection_ids: ["con_1"] },
          ...over.ready,
        },
      ],
    };
  }
  const UNCONNECTED = {
    resolution: { error_code: "not_connected", warning: null, resolved_connection_ids: [] },
  };
  const linksOf = (page: Awaited<ReturnType<typeof open>>) =>
    page
      .elements()
      .filter((node) => node.attributes.has("href"))
      .map((node) => [node.textContent, node.attributes.get("href")]);
  const CONNECTIONS = "/o/acme/s/spc_me/agents/@acme/assistant-1?section=connections#configuration";

  it("are one list, said to hold everywhere, apart from the schedules", async () => {
    give();
    const page = await open(READER);
    expect(page.text()).toContain("dans le chat, dans ses planifications et quand vous le lancez");
    expect(page.text().split("Gmail")).toHaveLength(2);
    expect(page.text()).toContain("read_mail, send_mail");
    expect(page.text()).toContain("les mêmes intégrations que dans le chat");
    expect(linksOf(page)).toContainEqual(["Gmail", CONNECTIONS]);
  });

  it("are read in the reader's own space, whatever space the page is opened from", async () => {
    give();
    await open(READER);
    expect(reads).toContain("/api/agents/{scope}/{name}/connection-readiness");
    expect(new Set(reads).size).toBe(reads.length);
    expect([...spacesRead]).toEqual(["spc_me"]);
  });

  it("say how a run finds each, as the agent's Connexions do", async () => {
    for (const [state, said] of [
      [{}, "Prête"],
      [{ ready: UNCONNECTED }, "Non liée"],
      [{ ready: { ...UNCONNECTED, run_blocking: true } }, "À configurer"],
      [{ active: false }, "Inactive"],
      [{ active: null }, "Inactive"],
    ] as const) {
      give(state);
      expect((await open(READER)).text()).toContain(said);
      unmount();
    }
  });

  it("ask nothing of the server when there is none", async () => {
    expect((await open(READER)).text()).toContain("Aucune intégration");
    expect(reads.some((path) => path.endsWith("/connection-readiness"))).toBe(false);
  });

  it("say which the assistant does not answer without", async () => {
    give();
    expect((await open(READER)).text()).not.toContain("Requise");
    unmount();
    give({ entry: { required: true } });
    expect((await open(READER)).text()).toContain("GmailRequise");
  });

  it("are edited by who may write the agent", async () => {
    give();
    const EDIT = "Modifier les intégrations";
    const edit = linksOf(await open(READER)).find(([said]) => said === EDIT);
    expect(edit?.[1]).toContain("?section=integrations#definition");
    unmount();
    agent.home_writable = false;
    const page = await open([...CHAT, "agents:run", "integrations:read", "spaces:read"]);
    expect(page.text()).toContain("Gmail");
    expect(page.text()).not.toContain(EDIT);
  });

  it("stay when their state cannot be read", async () => {
    give();
    readiness = new ApiError("internal_error", "boom", 500);
    const page = await open(READER);
    expect(page.text()).toContain("Gmail");
    expect(page.text()).toContain("—");
  });

  it("say why they cannot be read themselves", async () => {
    give();
    placed = new ApiError("internal_error", "boom", 500);
    const page = await open(READER);
    expect(page.text()).toContain("Une erreur interne est survenue.");
    expect(page.text()).not.toContain("Gmail");
  });
});

describe("its copy", () => {
  /** « Dupliquer », chosen from the menu: what its dialog is given. */
  async function duplicate(inTeam: string[]) {
    const { propsOf } = await open(OWNER, inTeam);
    const fork = propsOf(PageActionsMenu)[0]!.actions!.find(({ id }) => id === "fork")!;
    expect(fork.hidden).toBe(false);
    await act(async () => fork.onSelect!());
    return propsOf(ForkPackageModal)[0]!;
  }

  it("goes to the working space, under a name to keep", async () => {
    const { defaultName, spaces } = await duplicate(OWNER);
    expect(defaultName).toBe("mon-assistant");
    expect(spaces.map(({ id }) => id)).toEqual(["spc_team"]);
  });

  it("goes to its owner's own space where the working one takes no agent from them", async () => {
    const { spaces } = await duplicate(["agents:read"]);
    expect(spaces.map(({ id }) => id)).toEqual(["spc_me"]);
  });
});

describe("its instructions", () => {
  it("leave once, on demand, however much was typed", async () => {
    const { elements, type, press } = await open();
    const area = () => elements().find(({ tagName }) => tagName === "TEXTAREA")!;
    for (const typed of ["Sois bref. E", "Sois bref. En", "Sois bref. En anglais."]) {
      await type(typed, area());
    }
    expect(writes).toEqual([]);
    await press("Enregistrer");
    expect(writes).toEqual([["PATCH", ASSISTANT, { instructions: "Sois bref. En anglais." }]]);
  });

  it("are not emptied", async () => {
    const { elements, type, buttons, text } = await open();
    await type(
      "  ",
      elements().find(({ tagName }) => tagName === "TEXTAREA"),
    );
    expect(text()).toContain("Écrivez au moins une phrase.");
    const save = buttons().find((button) => nameOf(button).startsWith("Enregistrer"))!;
    expect(save.attributes.has("disabled")).toBe(true);
  });
});

describe("another tab's changes", () => {
  const OVERTAKEN = "Modifié ailleurs entre-temps";
  const count = (text: string, said: string) => text.split(said).length - 1;
  const written = (page: Awaited<ReturnType<typeof open>>) =>
    page.elements().find(({ tagName }) => tagName === "TEXTAREA") as unknown as { value: string };
  const typeInstructions = (page: Awaited<ReturnType<typeof open>>, text: string) =>
    page.type(
      text,
      page.elements().find(({ tagName }) => tagName === "TEXTAREA"),
    );
  /** The next write finds `now` stored, the assistant changed since it was read. */
  const changedTo = (now: Assistant | null) => {
    assistant = now;
    refusal = now
      ? new ApiError("precondition_failed", "changed", 412)
      : new ApiError("not_found", "You have no assistant yet", 404);
  };

  it("of the temperature stays when the instructions are saved over it", async () => {
    const said = spyOn(toast, "error");
    spies.push(said);
    const page = await open();
    await typeInstructions(page, "En anglais.");
    changedTo(assistantOf({ generation: { temperature: 0.4 } }));
    await page.press("Enregistrer");
    expect(said).toHaveBeenCalledTimes(1);
    expect(written(page).value).toBe("En anglais.");
    // Shown, and in the way of nothing the reader wrote.
    const values = page.elements().map((node) => String(node.value));
    expect(values.filter((value) => value === "0.4")).toHaveLength(1);
    expect(count(page.text(), OVERTAKEN)).toBe(0);

    refusal = null;
    await page.press("Enregistrer");
    expect(writes.map(([, , body]) => body)).toEqual([
      { instructions: "En anglais." },
      { instructions: "En anglais." },
    ]);
    expect(assistant).toMatchObject({
      instructions: "En anglais.",
      generation: { temperature: 0.4 },
    });
  });

  it("of the same field is said, and replaced by the next press alone", async () => {
    spies.push(spyOn(toast, "error"));
    const page = await open();
    await typeInstructions(page, "En anglais.");
    changedTo(assistantOf({ instructions: "En espagnol." }));
    await page.press("Enregistrer");
    expect(written(page).value).toBe("En anglais.");
    expect(count(page.text(), OVERTAKEN)).toBe(1);

    refusal = null;
    await page.press("Enregistrer");
    expect(assistant).toMatchObject({ instructions: "En anglais." });
    expect(count(page.text(), OVERTAKEN)).toBe(0);
  });

  it("which deleted it leaves what was typed, and creates another only when asked", async () => {
    const said = spyOn(toast, "error");
    spies.push(said);
    const page = await open();
    await typeInstructions(page, "En anglais.");
    changedTo(null);
    await page.press("Enregistrer");
    expect(writes.map(([method]) => method)).toEqual(["PATCH"]);
    expect(written(page).value).toBe("En anglais.");
    expect(count(page.text(), "Votre assistant a été supprimé entre-temps.")).toBe(1);
    expect(page.text()).not.toContain("You have no assistant");
    expect(said).toHaveBeenCalledTimes(0);

    refusal = null;
    await page.press("Créer un nouvel assistant");
    expect(count(page.text(), "supprimé entre-temps")).toBe(0);
    expect(written(page).value).toBe("En anglais.");
    await page.press("Enregistrer");
    expect(writes.map(([method, , body]) => [method, body])).toEqual([
      ["PATCH", { instructions: "En anglais." }],
      ["POST", undefined],
      ["PATCH", { instructions: "En anglais." }],
    ]);
  });
});

describe("its memory switched off", () => {
  it("is kept, and said to be neither read nor written, nor full", async () => {
    assistant = assistantOf({ memory_enabled: false });
    full = true;
    const { text } = await open();
    expect(text()).toContain("Rien n’est lu ni retenu");
    expect(text()).toContain("Souvenir 1");
    expect(text()).not.toContain("La mémoire est pleine");
  });
});

describe("its memory", () => {
  it("says who wrote each entry, with the way there", async () => {
    memories = [
      memoryOf(1, { chat_session_id: "chs_9", runId: "run_1" }),
      memoryOf(2, { runId: "run_2", scheduleId: "sch_1" }),
      memoryOf(3),
    ];
    const { text, elements } = await open([...OWNER, "runs:read"]);
    for (const said of ["Une conversation", "Une planification", "Vous, ou une source supprimée"]) {
      expect(text()).toContain(said);
    }
    const links = elements().map((node) => node.attributes.get("href") ?? "");
    expect(links).toContain("/o/acme/s/all/chat/chs_9");
    expect(links.some((href) => href.endsWith("/runs/run_2"))).toBe(true);
  });

  it("titles the preferences by their name, any other key as it is", async () => {
    memories = [memoryOf(1, { key: "preferences" }), memoryOf(2, { key: "projets" })];
    const { text } = await open();
    expect(text()).toContain("Préférences");
    expect(text()).not.toContain("preferences");
    expect(text()).toContain("projets");
  });

  it("is empty, or full as the server says", async () => {
    memories = [];
    const empty = await open();
    expect(empty.text()).toContain("Aucun souvenir");
    expect(empty.names()).not.toContain("Tout supprimer");
    expect(empty.text()).not.toContain("La mémoire est pleine");
    unmount();
    memories = [memoryOf(1)];
    full = true;
    expect((await open()).text()).toContain("La mémoire est pleine");
  });
});
