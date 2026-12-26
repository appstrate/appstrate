// SPDX-License-Identifier: Apache-2.0

/** The reader's own assistant: absent from the catalogue, and what its package pages offer and say, against any other agent's. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { Route, Routes } from "react-router";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { libraryItem } from "../../test/library-item.ts";
import { reporter } from "../../test/agent-detail.ts";

const container = installPlainDocument();
installSpaStorage({
  __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

// The theme store writes to the document as it loads; the toasts must load without one.
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add() {}, remove() {} } },
    querySelector: () => null,
  },
});
const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { mountNode, nameOf } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { PackageSheetPage } = await import("../package-sheet.tsx");
const { AgentDetailPage } = await import("../agent-detail.tsx");
const { PackageReadSpace } = await import("../../components/package-read-space.tsx");
const { CataloguePage } = await import("../catalogue.tsx");
const { breadcrumbStore } = await import("../../stores/breadcrumb-store.ts");
const { ShellFrameProvider, HeaderSlotOutlet } =
  await import("../../components/shell-header-slots.tsx");
const { PackageActionsMenu } =
  await import("../../components/package-detail/package-actions-menu.tsx");
const { ForkPackageModal } = await import("../../components/fork-package-modal.tsx");
const { ConfirmModal } = await import("../../components/confirm-modal.tsx");
const { SheetOverview } = await import("../../components/package-sheet/sheet-overview.tsx");
const { SheetAccess } = await import("../../components/package-sheet/sheet-access.tsx");
const { PackageVersionsSection } =
  await import("../../components/package-detail/package-versions-section.tsx");

Reflect.deleteProperty(globalThis, "document");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents", "settings"]);

const MINE = "@acme/assistant-1";
const OTHER = "@acme/brouillon";
const PROVENANCE = "Acme (organisation)";
const GRANTS = [
  "chat:write",
  "chat:read",
  "mcp:read",
  "agents:read",
  "agents:write",
  "agents:delete",
  "agents:share",
  "spaces:read",
];
const SPACES = [
  { ...testSpace("spc_me", GRANTS, "Mon espace"), personal: true },
  testSpace("spc_team", GRANTS, "Équipe Nord"),
];

/** The package open, and where it lives; the reader's assistant is always `MINE`. */
let open: { id: string; home: string; active: boolean };
let reads: string[];
let writes: [method: string, path: string][];
let unmount = () => {};
const spies: { mockRestore: () => void }[] = [];

function library(home: string) {
  const state = open.active ? "active" : "inactive";
  const row = (id: string, name: string, mine: boolean) =>
    libraryItem({
      id,
      type: "agent",
      name,
      home_space_id: home,
      is_assistant: mine,
      allowed_actions: mine ? [] : ["choose_spaces"],
      placements: [{ space_id: home, via: "home", state, shared_by: null }],
      activation: [{ spaceId: home, activate: "allowed", deactivate: "allowed" }],
    });
  return {
    object: "library",
    spaces: SPACES.map(({ id, name }) => ({ id, name, isDefault: false })),
    packages: {
      agent: [row(MINE, "Mon assistant", true), row(OTHER, "Brouillon", false)],
      skill: [],
      integration: [],
    },
  };
}

function answer(path: string) {
  const { id, home } = open;
  if (path.endsWith("/library")) return library(home);
  if (path === "/api/packages/agents/{scope}/{name}") {
    return reporter({
      id,
      display_name: "Mon assistant",
      version_count: 0,
      definition: "draft",
      home_space_id: home,
      home_writable: true,
      home_deletable: true,
      active: open.active,
      space_ids: [home],
      read_space_ids: [home],
    });
  }
  // The agent page's own panels: not what is read here.
  if (path.startsWith("/api/agents/")) return new Promise(() => {});
  if (path.endsWith("/runs")) return { object: "list", data: [], total: 0, hasMore: false };
  return { object: "list", data: [], hasMore: false };
}

const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterAll(() => orgSlugStore.setState(slugs, true));
beforeEach(() => {
  open = { id: MINE, home: "spc_me", active: true };
  reads = [];
  writes = [];
  spies.push(
    spyOn(client, "GET").mockImplementation((async (path: string) => {
      reads.push(path);
      return { data: await answer(path), response: new Response() };
    }) as never),
    ...(["POST", "PUT", "DELETE"] as const).map((method) =>
      spyOn(client, method).mockImplementation((async (path: string) => {
        writes.push([method, path]);
        return { data: { id: "@acme/mon-assistant" }, response: new Response() };
      }) as never),
    ),
  );
});
afterEach(() => {
  unmount();
  unmount = () => {};
  for (const spy of spies.splice(0)) spy.mockRestore();
});

async function visit(path: string) {
  const page = await mountNode(
    container(),
    <TooltipProvider>
      <ShellFrameProvider>
        <HeaderSlotOutlet slot="lead" />
        <HeaderSlotOutlet slot="actions" />
        <HeaderSlotOutlet slot="tabs" />
        <Routes>
          <Route path="/o/:org/packages/:scope/:name" element={<PackageSheetPage />} />
          <Route path="/o/:org/catalogue/:type" element={<CataloguePage />} />
          <Route
            path="/o/:org/s/:space/agents/:scope/:name"
            element={
              <PackageReadSpace pending={null}>
                <AgentDetailPage />
              </PackageReadSpace>
            }
          />
          <Route path="*" element={<p>ailleurs</p>} />
        </Routes>
      </ShellFrameProvider>
    </TooltipProvider>,
    SPACES,
    path,
  );
  unmount = page.unmount;
  const settle = async () => {
    for (let turn = 0, idle = 0; idle < 5 && turn < 100; turn += 1) {
      await act(() => Bun.sleep(1));
      idle = page.queryClient.isFetching() + page.queryClient.isMutating() ? 0 : idle + 1;
    }
  };
  await settle();
  const entries = () =>
    page.propsOf(PackageActionsMenu)[0]!.sections!.flatMap((section) => section.entries);
  return {
    ...page,
    settle,
    ids: () => entries().map(({ id }) => id),
    links: () => page.elements().flatMap((node) => (node.tagName === "A" ? [nameOf(node)] : [])),
    choose: (id: string) =>
      act(async () => entries().find((entry) => entry.id === id)!.onSelect!()),
    /** The one confirmation open. */
    asked: () => page.propsOf(ConfirmModal).find((modal) => modal.open),
    confirm: async () => {
      await act(async () =>
        page
          .propsOf(ConfirmModal)
          .find((modal) => modal.open)!
          .onConfirm(),
      );
      await settle();
    },
  };
}

const sheet = (tab = "overview") => visit(`/o/acme/packages/${open.id}#${tab}`);

describe("the assistant's Actions menu", () => {
  it("offers to duplicate it, and nothing that asks for a version", async () => {
    const { ids } = await sheet();
    expect(ids()).toEqual(["fork", "delete"]);
  });

  it("proposes a name its owner can keep", async () => {
    const { choose, propsOf } = await sheet();
    await choose("fork");
    const [modal] = propsOf(ForkPackageModal);
    expect(modal!.defaultName).toBe("mon-assistant");
    expect(modal!.spaces.map(({ id }) => id).sort()).toEqual(["spc_me", "spc_team"]);
  });

  it("says what goes with it before it deletes it, then leads to the chat", async () => {
    const { choose, asked, confirm, address } = await sheet();
    await choose("delete");
    expect(asked()!.title).toBe("Supprimer votre assistant ?");
    expect(asked()!.description).toContain("sa mémoire");
    await confirm();
    expect(writes.map(([method]) => method)).toEqual(["DELETE"]);
    expect(address()).toBe("/o/acme/s/all/chat");
  });

  it("CONTROL: is any other agent's for an agent of the same space", async () => {
    open.id = OTHER;
    const { ids, choose, asked } = await sheet();
    expect(ids()).toEqual(["create-version", "download", "bundle", "delete"]);
    await choose("delete");
    expect(asked()!.title).not.toBe("Supprimer votre assistant ?");
  });
});

describe("the assistant's package page", () => {
  const TABS = ["Versions", "Accès"];

  it("has neither « Versions » nor « Accès »: their addresses open the first tab and read no history", async () => {
    for (const tab of ["versions", "access"]) {
      const { text, propsOf } = await sheet(tab);
      expect(propsOf(SheetOverview)).toHaveLength(1);
      expect(propsOf(SheetAccess)).toHaveLength(0);
      expect(propsOf(PackageVersionsSection)).toHaveLength(0);
      for (const label of [...TABS, "Gérer l'accès"]) expect(text()).not.toContain(label);
      unmount();
    }
    expect(reads.some((path) => path.endsWith("/versions"))).toBe(false);
  });

  it("wears no version and no organization, and leads back to « Mon assistant »", async () => {
    const { text } = await sheet();
    expect(text()).toContain("Agent");
    expect(text()).not.toContain("v1.0.0");
    expect(text()).not.toContain(PROVENANCE);
    expect(breadcrumbStore.getState().entries[0]).toEqual({
      label: "Mon assistant",
      href: "/o/acme/s/all/assistant",
    });
  });

  it("CONTROL: another agent of the same space has all of them, under the catalogue", async () => {
    open.id = OTHER;
    const access = await sheet("access");
    expect(access.propsOf(SheetAccess)).toHaveLength(1);
    for (const label of [...TABS, "v1.0.0", PROVENANCE]) expect(access.text()).toContain(label);
    expect(breadcrumbStore.getState().entries[0]).toEqual({ label: "Catalogue" });
    unmount();
    const versions = await sheet("versions");
    expect(versions.propsOf(PackageVersionsSection)).toHaveLength(1);
  });

  it("asks nothing else to know it is the assistant's", async () => {
    await sheet();
    expect(reads.filter((path) => path.includes("/assistant"))).toEqual([]);
  });
});

describe("the catalogue", () => {
  it("lists the reader's other agents in both views, and never their assistant", async () => {
    for (const view of ["", "?view=spaces"]) {
      const { text } = await visit(`/o/acme/catalogue/agent${view}`);
      expect(text()).toContain("Brouillon");
      expect(text()).not.toContain("Mon assistant");
      unmount();
    }
  });

  it("does not find it by its name", async () => {
    const { text } = await visit("/o/acme/catalogue/agent?q=assistant");
    expect(text()).not.toContain("Mon assistant");
    expect(text()).not.toContain("Brouillon");
  });
});

describe("the assistant's Studio page", () => {
  const entriesAt = async (space: string) =>
    (await visit(`/o/acme/s/${space}/agents/${open.id}`)).ids();

  it("switches it off and on under « Tous les espaces » too, with no way to an « Accès »", async () => {
    for (const space of ["spc_me", "all"]) {
      const ids = await entriesAt(space);
      expect(ids).toContain("deactivate");
      expect(ids).not.toContain("manage-access");
      unmount();
    }
    open.active = false;
    expect(await entriesAt("all")).toContain("activate");
    unmount();
    // In its own space, the band above the page holds « Activer ».
    expect(await entriesAt("spc_me")).not.toContain("activate");
  });

  it("CONTROL: another agent's switches give way to « Accès » under « Tous les espaces »", async () => {
    open.id = OTHER;
    const ids = await entriesAt("all");
    expect(ids).toContain("manage-access");
    expect(ids).not.toContain("deactivate");
  });

  it("leads back to « Mon assistant », any other agent's to the agents", async () => {
    await visit(`/o/acme/s/spc_me/agents/${MINE}`);
    expect(breadcrumbStore.getState().entries[0]).toEqual({
      label: "Mon assistant",
      href: "/o/acme/s/spc_me/assistant",
    });
    unmount();
    open.id = OTHER;
    await visit(`/o/acme/s/spc_me/agents/${OTHER}`);
    expect(breadcrumbStore.getState().entries[0]?.href).toBe("/o/acme/s/spc_me/agents");
  });

  it("names no catalogue on the way to its package page", async () => {
    const mine = await visit(`/o/acme/s/spc_me/agents/${MINE}`);
    expect(mine.links()).toContain(MINE);
    expect(mine.links()).not.toContain(`Voir dans le catalogue : ${MINE}`);
    unmount();
    open.id = OTHER;
    const other = await visit(`/o/acme/s/spc_me/agents/${OTHER}`);
    expect(other.links()).toContain(`Voir dans le catalogue : ${OTHER}`);
  });
});

describe("the assistant switched off in its space", () => {
  it("still answers in the chat, and its page says so; any other agent's says nothing more", async () => {
    open.active = false;
    const still = "Dans le chat, il vous répond toujours.";
    const mine = await visit(`/o/acme/s/spc_me/agents/${MINE}`);
    expect(mine.text()).toContain(i18n.t("detail.deactivatedHere", { ns: "agents" }));
    expect(mine.text()).toContain(still);
    unmount();
    open.id = OTHER;
    const other = await visit(`/o/acme/s/spc_me/agents/${open.id}`);
    expect(other.text()).toContain(i18n.t("detail.deactivatedHere", { ns: "agents" }));
    expect(other.text()).not.toContain(still);
  });
});
