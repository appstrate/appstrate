// SPDX-License-Identifier: Apache-2.0

/**
 * A package's sheet: its tabs by type, its definition edited or read by the home's verdict, its
 * actions decided once for every space and read in its home, its published versions at their own
 * address.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import { Route, Routes } from "react-router";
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
const { PackageReadSpace } = await import("../../package-read-space.tsx");
const { SkillDetailPage } = await import("../../../pages/skill-detail.tsx");
const { PackageSheetPage } = await import("../../../pages/package-sheet.tsx");
const { usePackageActions } = await import("../../package-detail/use-package-actions.tsx");
const { sheetTabsOf } = await import("../sheet-tabs.ts");
const { sheetTrail } = await import("../../../lib/catalogue-trail.ts");
const { libraryReadSpaceId } = await import("../../../lib/read-space.ts");
const { scopeOfAddress } = await import("../../../lib/request-scope.ts");
const { VersionHistory } = await import("../../version-history.tsx");
const { invalidateCreatedPackage } = await import("../../../hooks/use-mutations.ts");
const { ACROSS_SPACES, paginatedRunsKeys } = await import("../../../lib/query-keys.ts");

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
    dependents: [],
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
  it("are the six for a skill or an integration, without « Utilisé par » for an agent", () => {
    expect(sheetTabsOf("skill", { system: false })).toEqual([
      "overview",
      "definition",
      "files",
      "versions",
      "access",
      "used-by",
    ]);
    expect(sheetTabsOf("integration", { system: false })).toContain("used-by");
    expect(sheetTabsOf("agent", { system: false })).toEqual([
      "overview",
      "definition",
      "files",
      "versions",
      "access",
    ]);
  });

  it("drop the versions of a system package, which has no history of its own", () => {
    expect(sheetTabsOf("integration", { system: true })).not.toContain("versions");
  });

  // The tabs, like the title block, are the Organization shell header's (`DetailBar` portals
  // them): the page's own column draws neither, only the open tab's panel.
  it("are drawn in the header, not in the page", () => {
    const skill = renderSheet(
      `/o/acme/packages/${SKILL_ID}`,
      seed(skillRow(), skillDetail(), "spc_a"),
    );
    expect(skill).not.toContain(`>${t("packages.usedBy")}<`);
    expect(skill).not.toContain("<h1");
    expect(skill).not.toContain('data-testid="sheet-badges"');
    // CONTROL: the open tab's panel is in the page.
    expect(skill).toContain('role="tabpanel"');
  });

  it("open « Accès » from its address: the editor the catalogue's dialog draws", () => {
    const html = renderSheet(
      `/o/acme/packages/${SKILL_ID}#access`,
      seed(skillRow(), skillDetail(), "spc_a"),
    );
    expect(html).toContain('data-testid="audience-owner"');
    // CONTROL: another tab's address opens another panel.
    const overview = renderSheet(
      `/o/acme/packages/${SKILL_ID}`,
      seed(skillRow(), skillDetail(), "spc_a"),
    );
    expect(overview).not.toContain('data-testid="audience-owner"');
  });
});

describe("the sheet's trail", () => {
  const ft = i18n.getFixedT("fr", ["settings", "common"]) as unknown as Parameters<
    typeof sheetTrail
  >[0]["t"];

  it("leads back to its kind's list, under the catalogue", () => {
    expect(
      sheetTrail({ t: ft, org: "acme", type: "agent", title: "Rapporteur", sheetHref: "/x" }),
    ).toEqual([
      { label: "Catalogue" },
      { label: ft("packages.type.agents", { ns: "settings" }), href: "/o/acme/catalogue/agent" },
    ]);
  });

  it("names the package as a link back to its sheet before a version", () => {
    const trail = sheetTrail({
      t: ft,
      org: "acme",
      type: "skill",
      title: "Notes",
      sheetHref: `/o/acme/packages/${SKILL_ID}`,
      version: "1.0.0",
    });
    expect(trail.map((entry) => entry.href)).toEqual([
      undefined,
      "/o/acme/catalogue/skill",
      `/o/acme/packages/${SKILL_ID}`,
    ]);
    expect(trail[trail.length - 1]?.label).toBe("Notes");
  });
});

describe("a system package's read-only notice", () => {
  const readOnly = t("ownership.readOnly");
  const row = skillRow({ source: "system", home_space_id: null, home_writable: false });
  const detail = skillDetail({ source: "system", home_space_id: null, home_writable: false });

  it("is the sheet's, whose menu duplicates it, and says nothing of the organization's own", () => {
    const sheet = `/o/acme/packages/${SKILL_ID}`;
    expect(renderSheet(sheet, seed(row, detail, "spc_a"))).toContain(readOnly);
    expect(renderSheet(sheet, seed(skillRow(), skillDetail(), "spc_a"))).not.toContain(readOnly);
  });

  it("is not on the package's page in a space, where nothing duplicates it", () => {
    const html = renderAtAddress(
      <Routes>
        <Route path="/o/:org/s/:space/skills/:scope/:name" element={<SkillDetailPage />} />
      </Routes>,
      { path: `/o/acme/s/spc_a/skills/${SKILL_ID}`, queryClient: seed(row, detail, "spc_a") },
    );
    expect(html).not.toContain(readOnly);
    // CONTROL: the page itself is drawn, not its skeleton.
    expect(html).toContain('role="tabpanel"');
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

  it("names the inputs in form order: a listed key the schema lacks is dropped, an unlisted one follows", () => {
    const detail = reporter();
    const html = renderSheet(
      `/o/acme/packages/${AGENT_ID}`,
      seed(
        agentRow(),
        reporter({
          input: {
            ...detail.input,
            schema: {
              type: "object",
              properties: { topic: { type: "string", title: "Sujet" }, tone: { type: "string" } },
            },
            property_order: ["gone", "topic"],
          },
        }),
        "spc_b",
      ),
    );
    expect(html).toContain("Sujet, tone");
    expect(html).not.toContain("gone");
  });
});

describe("the sheet's definition", () => {
  const definitionOf = (row: LibraryPackageItem, detail: OrgPackageItemDetail) =>
    renderSheet(`/o/acme/packages/${SKILL_ID}#definition`, seed(row, detail, "spc_a"));

  // A reader who does not write the home reads the same form, disabled (`PackageEditorFrame`'s
  // `readOnly`, pinned in `package-editor-frame.test.tsx`): no notice standing in for it.
  it("is the definition's form, not a notice, for a reader whose home role does not write it", () => {
    const html = definitionOf(
      skillRow({ home_writable: false }),
      skillDetail({ home_writable: false }),
    );
    expect(html).not.toContain('data-testid="sheet-definition-read-only"');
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
            <PackageReadSpace pending={<p>pending</p>}>
              <Probe />
            </PackageReadSpace>
          }
        />
      </Routes>,
      { path: `/o/acme/packages/${AGENT_ID}`, queryClient: seed(row, reporter(), "spc_b") },
    );
    expect(html).toContain("space:spc_b");
  });

  it("names no space from its address: a request carries the one its call names", () => {
    const path = `/o/acme/packages/${AGENT_ID}`;
    expect(scopeOfAddress(path, () => "org_1")).toEqual({ orgId: "org_1", spaceId: null });
  });
});

/** The menu's visible entries: `id|reason`, `data-disabled` when greyed. */
function MenuProbe({ row, detail }: { row: LibraryPackageItem; detail: OrgPackageItemDetail }) {
  const { sections } = usePackageActions({
    packageId: row.id,
    type: row.type,
    detail,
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

function menu(
  row: LibraryPackageItem,
  detail: OrgPackageItemDetail,
  { readSpace = "spc_a", extra }: { readSpace?: string; extra?: (qc: QueryClient) => void } = {},
) {
  const queryClient = seed(row, detail, readSpace);
  extra?.(queryClient);
  return renderAtAddress(
    <Routes>
      <Route
        path="/o/:org/packages/:scope/:name"
        element={
          <PackageReadSpace pending={<p>pending</p>}>
            <MenuProbe row={row} detail={detail} />
          </PackageReadSpace>
        }
      />
    </Routes>,
    { path: `/o/acme/packages/${row.id}`, queryClient },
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

  it("hold deleting back, saying why, while any package of the organization declares it", () => {
    // A skill declaring it counts, as it does for the server's 409: no agent does here.
    const dependents = [
      { id: "@acme/wrapper-skill", display_name: "Wrapper", type: "skill" as const },
      { id: "@acme/other-skill", display_name: "Other", type: "skill" as const },
    ];
    const html = menu(skillRow({ used_by_agents: 0 }), skillDetail({ dependents }));
    expect(disabled(html, "delete")).toBe(true);
    expect(entryOf(html, "delete")).toContain(
      i18n.getFixedT("fr", "settings")("packages.deleteInUse", { count: 2 }),
    );
  });

  it("hold an agent's deletion while its runs in flight are counted, saying why only once known", () => {
    const row = agentRow({ home_writable: true, home_deletable: true });
    const detail = skillDetail({
      id: AGENT_ID,
      home_space_id: "spc_b",
      space_ids: ["spc_b"],
      read_space_ids: ["spc_b"],
      manifest: { name: AGENT_ID, version: "1.1.0" },
    });
    const inFlight = (total: number) => (qc: QueryClient) =>
      qc.setQueryData(
        paginatedRunsKeys.list(
          "org_1",
          ACROSS_SPACES,
          `/agents/${AGENT_ID}/runs`,
          undefined,
          undefined,
          "pending,running",
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          25,
        ),
        {
          pages: [{ object: "list", data: [], total, hasMore: false }],
          pageParams: [undefined],
        },
      );
    const inUse = i18n.t("apiError.agent_in_use", { ns: "common" });
    const counting = menu(row, detail, { readSpace: "spc_b" });
    expect(disabled(counting, "delete")).toBe(true);
    expect(entryOf(counting, "delete")).toBe("");
    const running = menu(row, detail, { readSpace: "spc_b", extra: inFlight(1) });
    expect(disabled(running, "delete")).toBe(true);
    expect(entryOf(running, "delete")).toBe(inUse);
    // CONTROL: none in flight, nothing holds it.
    expect(disabled(menu(row, detail, { readSpace: "spc_b", extra: inFlight(0) }), "delete")).toBe(
      false,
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
    // The access is its own tab, not a menu entry.
    expect(entryOf(html, "access")).toBeNull();
    // CONTROL: the package's own deeds are there.
    expect(entryOf(html, "download")).not.toBeNull();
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
    // The banner says it; the « Lecture seule » badge is the header's, beside the title.
    expect(html).toContain(t("version.viewingArchive", { version: "1.0.0" }));
    expect(html).toContain(`href="/o/acme/packages/${SKILL_ID}"`);
    expect(html).toContain("Ancienne version.");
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
            <PackageReadSpace pending={<p>pending</p>}>
              <VersionHistory packageId={SKILL_ID} type="skill" canRestore canDelete />
            </PackageReadSpace>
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
    // The tab the address opens (its title is the header's).
    expect(read).toContain('data-package-files="true"');
  });
});
