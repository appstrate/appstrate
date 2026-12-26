// SPDX-License-Identifier: Apache-2.0

/** My assistant in every state, over a fake API: what each asks, shows and sends. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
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
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { breadcrumbStore } = await import("../../stores/breadcrumb-store.ts");
const { viewAsStore } = await import("../../stores/view-as-store.ts");
const { mountNode, nameOf } = await import("../../test/mount-node.tsx");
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
let unmount = () => {};
const spies: { mockRestore: () => void }[] = [];
const ok = (data: unknown) => ({
  data,
  response: new Response(null, { headers: { ETag: '"1"' } }),
});

const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterAll(() => orgSlugStore.setState(slugs, true));
beforeEach(() => {
  assistant = assistantOf();
  memories = [memoryOf(1)];
  full = false;
  writes = [];
  reads = [];
  refusal = null;
  spies.push(
    spyOn(client, "GET").mockImplementation((async (path: string) => {
      reads.push(path);
      if (path === ASSISTANT) {
        const now = (await assistant) ?? new ApiError("not_found", "none", 404);
        if (now instanceof Error) throw now;
        return ok(now);
      }
      if (path === `${ASSISTANT}/memories`) return ok({ data: memories, full });
      if (path.startsWith("/api/packages/agents/")) {
        return ok({
          id: "@acme/assistant-1",
          home_writable: true,
          dependencies: { integrations: [] },
        });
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
afterEach(() => {
  unmount();
  unmount = () => {};
  viewAsStore.setState({ persona: null });
  for (const spy of spies.splice(0)) spy.mockRestore();
});

async function open(permissions = OWNER, inTeam = permissions) {
  const mine = { ...testSpace("spc_me", permissions, "Mon espace"), personal: true };
  const team = {
    ...testSpace("spc_team", inTeam, "Équipe Nord"),
    role: { preset_role: "viewer" },
  };
  const drawn = await mountNode(
    container(),
    <AssistantPage />,
    [mine, team],
    "/o/acme/s/spc_team/assistant",
  );
  unmount = drawn.unmount;
  const settle = async () => {
    for (let turn = 0, idle = 0; idle < 5 && turn < 60; turn += 1) {
      await act(() => Bun.sleep(1));
      idle = drawn.queryClient.isFetching() ? 0 : idle + 1;
    }
  };
  await settle();
  const press = async (label: string) => {
    await drawn.press(label);
    await settle();
  };
  return { ...drawn, press, settle, names: () => drawn.buttons().map(nameOf) };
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
    const links = elements().map((node) => node.attributes.get("href") ?? "");
    expect(links.some((href) => href.includes("agents/@acme/assistant-1"))).toBe(false);
    expect(names().some((name) => name.startsWith("Supprimer"))).toBe(false);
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
    for (const said of ["Une conversation", "Une planification", "Vous"]) {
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
