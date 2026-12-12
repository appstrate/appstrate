// SPDX-License-Identifier: Apache-2.0

/**
 * A package's sheet: its tabs by type, its definition edited or read by the home's verdict, its
 * actions decided once for every space and read in its home, its published versions at their own
 * address.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import { Route, Routes } from "react-router-dom";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { libraryItem } from "../../../test/library-item.ts";
import { reporter } from "../../../test/agent-detail.ts";
import type { LibraryPackageItem } from "../../../hooks/use-library.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
    title: "",
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { $api } = await import("../../../api/client.ts");
const { memberSpaceClient, testSpace } = await import("../../../test/space-context.ts");
const { renderAtAddress } = await import("../../../test/render-at-address.ts");
const { packageDetailQueryOptions } = await import("../../../hooks/use-packages.ts");
const { useCurrentSpaceId } = await import("../../../hooks/use-scope.ts");
const { SheetPackageProvider } = await import("../../../hooks/sheet-package.tsx");
const { PackageReadSpace } = await import("../../package-read-space.tsx");
const { PackageSheetPage } = await import("../../../pages/package-sheet.tsx");
const { usePackageActions } = await import("../../package-detail/use-package-actions.tsx");
const { sheetTabsOf } = await import("../sheet-tabs.ts");
const { libraryReadSpaceId } = await import("../../../lib/page-space.ts");
const { scopeOfAddress } = await import("../../../lib/request-scope.ts");
const { VersionHistory } = await import("../../version-history.tsx");
const { invalidateCreatedPackage } = await import("../../../hooks/use-mutations.ts");

await i18nReady;
await i18n.changeLanguage("fr");
const t = i18n.getFixedT("fr", "agents");

const SKILL_ID = "@acme/notes";
const AGENT_ID = "@acme/reporter";
const SPACES = [
  testSpace("spc_a", ["skills:read", "skills:write", "agents:read", "agents:write", "spaces:read"]),
  testSpace("spc_b", ["skills:read", "skills:write", "agents:read", "agents:write", "spaces:read"]),
];

function skillDetail(over: Partial<OrgPackageItemDetail> = {}): OrgPackageItemDetail {
  return {
    id: SKILL_ID,
    source: "local",
    version: "1.1.0",
    name: "Notes",
    description: "Prend des notes.",
    icon: null,
    forked_from: null,
    created_by: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    auto_installed: false,
    home_space_id: "spc_a",
    home_writable: true,
    home_deletable: true,
    home_shareable: true,
    definition: "published",
    space_ids: ["spc_a"],
    read_space_ids: ["spc_a"],
    content: "Notez tout.",
    agents: [],
    manifest: { name: SKILL_ID, version: "1.1.0" },
    version_count: 2,
    has_unarchived_changes: false,
    ...over,
  };
}

const libraryKey = $api.queryOptions("get", "/api/library", {
  params: { header: { "X-Org-Id": "org_1" } },
}).queryKey;

function seed(row: LibraryPackageItem, detail: unknown, readSpace: string) {
  const qc = memberSpaceClient(SPACES);
  qc.setQueryData(libraryKey, {
    object: "library",
    spaces: SPACES.map(({ id, name }) => ({ id, name })),
    packages: {
      agent: row.type === "agent" ? [row] : [],
      skill: row.type === "skill" ? [row] : [],
      integration: row.type === "integration" ? [row] : [],
    },
  });
  qc.setQueryData(
    packageDetailQueryOptions(row.type, { orgId: "org_1", spaceId: readSpace }, row.id).queryKey,
    detail,
  );
  return qc;
}

const SHEET_ROUTES = (
  <Routes>
    <Route path="/o/:org/packages/:scope/:name" element={<PackageSheetPage />} />
    <Route path="/o/:org/packages/:scope/:name/versions/:version" element={<PackageSheetPage />} />
  </Routes>
);

function renderSheet(path: string, qc: QueryClient) {
  return renderAtAddress(SHEET_ROUTES, { path, queryClient: qc });
}

const skillRow = (over: Partial<LibraryPackageItem> = {}) =>
  libraryItem({ id: SKILL_ID, name: "Notes", ...over });
const agentRow = (over: Partial<LibraryPackageItem> = {}) =>
  libraryItem({
    id: AGENT_ID,
    type: "agent",
    name: "Rapporteur",
    home_space_id: "spc_b",
    placements: [{ space_id: "spc_b", via: "home", state: "active", shared_by: null }],
    ...over,
  });

describe("the sheet's tabs", () => {
  it("are the five for a skill or an integration, without « Utilisé par » for an agent", () => {
    expect(sheetTabsOf("skill", { system: false })).toEqual([
      "overview",
      "definition",
      "files",
      "versions",
      "used-by",
    ]);
    expect(sheetTabsOf("integration", { system: false })).toContain("used-by");
    expect(sheetTabsOf("agent", { system: false })).toEqual([
      "overview",
      "definition",
      "files",
      "versions",
    ]);
  });

  it("drop the versions of a system package, which has no history of its own", () => {
    expect(sheetTabsOf("integration", { system: true })).not.toContain("versions");
  });

  it("are drawn in the page, named for the type", () => {
    const skill = renderSheet(
      `/o/acme/packages/${SKILL_ID}`,
      seed(skillRow(), skillDetail(), "spc_a"),
    );
    for (const label of ["detail.tabOverview", "detail.overview.definition", "packages.usedBy"]) {
      expect(skill).toContain(`>${t(label)}<`);
    }
    const agent = renderSheet(
      `/o/acme/packages/${AGENT_ID}`,
      seed(agentRow(), reporter({ home_writable: true }), "spc_b"),
    );
    expect(agent).toContain(`>${t("detail.tabOverview")}<`);
    expect(agent).not.toContain(`>${t("packages.usedBy")}<`);
  });
});

describe("the sheet's trail", () => {
  it("leads back to its kind's list, and names the package where it is", () => {
    const html = renderSheet(
      `/o/acme/packages/${AGENT_ID}`,
      seed(agentRow(), reporter({ home_writable: true }), "spc_b"),
    );
    const trail = html.slice(html.indexOf("<nav"), html.indexOf("</nav>"));
    expect(trail).toContain('href="/o/acme/catalogue/agent"');
    expect(trail).toContain('aria-current="page"');
    expect(trail).toContain("Rapporteur");
  });
});

describe("the sheet's overview", () => {
  it("names the space of each « Ouvrir dans le Studio » link", () => {
    const row = agentRow({
      placements: [
        { space_id: "spc_b", via: "home", state: "active", shared_by: null },
        { space_id: "spc_a", via: "shared", state: "active", shared_by: null },
      ],
    });
    const html = renderSheet(
      `/o/acme/packages/${AGENT_ID}`,
      seed(row, reporter({ home_writable: true }), "spc_b"),
    );
    expect(html).toContain('aria-label="Ouvrir dans le Studio : Studio"');
    expect(html).toContain('aria-label="Ouvrir dans le Studio : Atelier"');
  });
});

describe("the sheet's definition", () => {
  const definitionOf = (row: LibraryPackageItem, detail: OrgPackageItemDetail) =>
    renderSheet(`/o/acme/packages/${SKILL_ID}#definition`, seed(row, detail, "spc_a"));

  it("is read-only for a reader whose home role does not write it", () => {
    const html = definitionOf(
      skillRow({ home_writable: false }),
      skillDetail({ home_writable: false }),
    );
    expect(html).toContain('data-testid="sheet-definition-read-only"');
  });

  it("CONTROL: is the editor for a reader who writes its home", () => {
    expect(definitionOf(skillRow(), skillDetail())).not.toContain(
      'data-testid="sheet-definition-read-only"',
    );
  });
});

describe("the sheet's home addressing", () => {
  it("reads the package in its home first, whatever space comes first in its placements", () => {
    const row = agentRow({
      home_space_id: "spc_b",
      placements: [
        { space_id: "spc_a", via: "shared", state: "active", shared_by: null },
        { space_id: "spc_b", via: "home", state: "active", shared_by: null },
      ],
    });
    const listed = SPACES.map((space) => ({ ...space, access: "member" as const }));
    expect(libraryReadSpaceId(row, listed, null)).toBe("spc_b");
  });

  it("names the home as the space its edits and deletion go to", () => {
    function Probe() {
      return <p>{`space:${useCurrentSpaceId()}`}</p>;
    }
    const row = agentRow({
      placements: [
        { space_id: "spc_a", via: "shared", state: "active", shared_by: null },
        { space_id: "spc_b", via: "home", state: "active", shared_by: null },
      ],
    });
    const html = renderAtAddress(
      <Routes>
        <Route
          path="/o/:org/packages/:scope/:name"
          element={
            <SheetPackageProvider value={{ type: "agent", id: AGENT_ID }}>
              <PackageReadSpace pending={<p>pending</p>}>
                <Probe />
              </PackageReadSpace>
            </SheetPackageProvider>
          }
        />
      </Routes>,
      { path: `/o/acme/packages/${AGENT_ID}`, queryClient: seed(row, reporter(), "spc_b") },
    );
    expect(html).toContain("space:spc_b");
  });

  it("sends no space on a read, and the space acted in on a write", () => {
    const path = `/o/acme/packages/${AGENT_ID}`;
    const resolve = () => "org_1";
    expect(scopeOfAddress(path, "read", resolve, () => "spc_a").spaceId).toBeNull();
    expect(scopeOfAddress(path, "write", resolve, () => "spc_a").spaceId).toBe("spc_a");
    // Before the sheet sets its read space as the acting one, a write names none.
    expect(scopeOfAddress(path, "write", resolve, () => null).spaceId).toBeNull();
  });
});

/** The menu's visible entries: `id|reason`, `data-disabled` when greyed. */
function MenuProbe({ row, detail }: { row: LibraryPackageItem; detail: OrgPackageItemDetail }) {
  const { sections } = usePackageActions({
    packageId: row.id,
    type: row.type,
    detail,
    row,
    isHistoricalVersion: false,
    downloadVersion: "1.1.0",
    onDownload: () => {},
    onCreateVersion: () => {},
  });
  return (
    <ul>
      {sections
        .flatMap((section) => section.entries)
        .map((entry) => (
          <li key={entry.id} data-disabled={entry.disabled ? "" : undefined}>
            {`${entry.id}|${entry.reason ?? ""}`}
          </li>
        ))}
    </ul>
  );
}

function menu(row: LibraryPackageItem, detail: OrgPackageItemDetail) {
  return renderAtAddress(
    <Routes>
      <Route
        path="/o/:org/packages/:scope/:name"
        element={
          <SheetPackageProvider value={{ type: row.type, id: row.id }}>
            <PackageReadSpace pending={<p>pending</p>}>
              <MenuProbe row={row} detail={detail} />
            </PackageReadSpace>
          </SheetPackageProvider>
        }
      />
    </Routes>,
    { path: `/o/acme/packages/${row.id}`, queryClient: seed(row, detail, "spc_a") },
  );
}

const entryOf = (html: string, id: string) =>
  html.match(new RegExp(`<li[^>]*>${id}\\|([^<]*)</li>`))?.[1] ?? null;
const disabled = (html: string, id: string) =>
  new RegExp(`<li data-disabled="">${id}\\|`).test(html);

describe("the sheet's actions", () => {
  it("offer creating a version and deleting to a reader whose home grants them", () => {
    const html = menu(skillRow(), skillDetail());
    expect(entryOf(html, "create-version")).not.toBeNull();
    expect(entryOf(html, "delete")).not.toBeNull();
    expect(disabled(html, "delete")).toBe(false);
  });

  it("hold deleting back, saying why, while an agent of the organization declares the package", () => {
    const html = menu(skillRow({ used_by_agents: 2 }), skillDetail());
    expect(disabled(html, "delete")).toBe(true);
    expect(entryOf(html, "delete")).toContain(
      i18n.getFixedT("fr", "settings")("packages.deleteInUse", { count: 2 }),
    );
  });

  it("offer neither to a reader whose home grants nothing: the sheet reads read-only", () => {
    const html = menu(
      skillRow({ home_writable: false, home_deletable: false }),
      skillDetail({ home_writable: false, home_deletable: false }),
    );
    expect(entryOf(html, "create-version")).toBeNull();
    expect(entryOf(html, "delete")).toBeNull();
  });

  it("hold nothing set in a space: activation, removal and the space's settings are its Studio page's", () => {
    const html = menu(skillRow(), skillDetail());
    for (const id of ["activation", "activate", "deactivate", "remove-here", "clear-runs"]) {
      expect(entryOf(html, id)).toBeNull();
    }
    // CONTROL: the package's own deeds are there.
    expect(entryOf(html, "access")).not.toBeNull();
  });
});

describe("a published version's address", () => {
  function versionSheet() {
    const qc = seed(skillRow(), skillDetail(), "spc_a");
    qc.setQueryData(
      $api.queryOptions("get", "/api/packages/skills/{scope}/{name}/versions/{version}", {
        params: {
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
          path: { scope: "@acme", name: "notes", version: "1.0.0" },
        },
      }).queryKey,
      {
        id: 1,
        version: "1.0.0",
        manifest: { name: SKILL_ID, version: "1.0.0", description: "Ancienne version." },
        content: "Notez peu.",
        yanked: false,
        yanked_reason: null,
        integrity: "sha256-x",
        artifact_size: 1,
        createdAt: "2026-11-01T00:00:00.000Z",
        dist_tags: [],
      },
    );
    return renderSheet(`/o/acme/packages/${SKILL_ID}/versions/1.0.0`, qc);
  }

  it("reads that version, read-only, with the way back to the sheet", () => {
    const html = versionSheet();
    expect(html).toContain(t("version.viewingArchive", { version: "1.0.0" }));
    expect(html).toContain(t("version.readOnly"));
    expect(html).toContain(`href="/o/acme/packages/${SKILL_ID}"`);
    expect(html).toContain("Ancienne version.");
  });

  it("trails the kind's list, the package as a link, then the version", () => {
    const html = versionSheet();
    const trail = html.slice(html.indexOf("<nav"), html.indexOf("</nav>"));
    expect(trail).toContain('href="/o/acme/catalogue/skill"');
    expect(trail).toMatch(new RegExp(`href="/o/acme/packages/${SKILL_ID}"[^>]*>Notes</a>`));
    expect(trail).toContain("v1.0.0");
  });

  it("offers no version to create while a published one is read", () => {
    expect(versionSheet()).not.toContain(t("version.createVersion"));
  });

  it("is where the history's versions lead, for every type", () => {
    const qc = seed(skillRow(), skillDetail(), "spc_a");
    qc.setQueryData(
      $api.queryOptions("get", "/api/packages/skills/{scope}/{name}/versions", {
        params: {
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
          path: { scope: "@acme", name: "notes" },
        },
      }).queryKey,
      {
        object: "list",
        hasMore: false,
        data: [
          {
            id: 1,
            version: "1.0.0",
            integrity: "sha256-x",
            artifact_size: 1,
            yanked: false,
            created_by: null,
            createdAt: "2026-11-01T00:00:00.000Z",
          },
        ],
      },
    );
    const html = renderAtAddress(
      <Routes>
        <Route
          path="/o/:org/packages/:scope/:name"
          element={
            <SheetPackageProvider value={{ type: "skill", id: SKILL_ID }}>
              <PackageReadSpace pending={<p>pending</p>}>
                <VersionHistory packageId={SKILL_ID} type="skill" canRestore canDelete />
              </PackageReadSpace>
            </SheetPackageProvider>
          }
        />
      </Routes>,
      { path: `/o/acme/packages/${SKILL_ID}`, queryClient: qc },
    );
    expect(html).toContain(`href="/o/acme/packages/${SKILL_ID}/versions/1.0.0#overview"`);
  });
});

describe("a package just created", () => {
  // Studio › Skills read the library (its links ask `sheetOpens`), then « Nouveau skill » lands on
  // the new skill's sheet before that copy is read again.
  it("opens its sheet once the library is read again, never not-found while it is", () => {
    const qc = memberSpaceClient(SPACES);
    // The app's default: a copy read moments ago is fresh, so nothing re-reads it by itself.
    qc.setQueryDefaults(libraryKey, { staleTime: 30_000 });
    const library = (rows: LibraryPackageItem[]) => ({
      object: "library",
      spaces: SPACES.map(({ id, name }) => ({ id, name })),
      packages: { agent: [], skill: rows, integration: [] },
    });
    qc.setQueryData(libraryKey, library([]));
    const notFound = i18n.t("access.unavailable", { ns: "common" });
    const path = `/o/acme/packages/${SKILL_ID}#files`;

    // CONTROL: a fresh library that does not list it, nothing written since: not found here.
    expect(renderSheet(path, qc)).toContain(notFound);

    invalidateCreatedPackage(qc, "skill");
    const reading = renderSheet(path, qc);
    expect(reading).toContain('data-testid="package-sheet-skeleton"');
    expect(reading).not.toContain(notFound);

    qc.setQueryData(libraryKey, library([skillRow()]));
    qc.setQueryData(
      packageDetailQueryOptions("skill", { orgId: "org_1", spaceId: "spc_a" }, SKILL_ID).queryKey,
      skillDetail({ definition: "draft", version: null, version_count: 0 }),
    );
    const read = renderSheet(path, qc);
    expect(read).not.toContain(notFound);
    expect(read).not.toContain('data-testid="package-sheet-skeleton"');
    expect(read).toContain("Notes");
  });
});
