// SPDX-License-Identifier: Apache-2.0

/**
 * A skill's Studio page (spec §6.3): one view with no tab, in two cards — its definition read-only,
 * then its package: its id, the way to its sheet, whether the space runs it and what that offers. The agents declaring
 * it are the sheet's (« Utilisé par »), never this page's. Its Actions menu switches the read
 * space's placement as the agent's does, and leads to the sheet. The page skeleton draws the same
 * cards.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { Route, Routes } from "react-router";
import type { OrgPackageItemDetail } from "@appstrate/shared-types";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { $api } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { libraryItem } = await import("../../test/library-item.ts");
const { packageDetailQueryOptions } = await import("../../hooks/use-packages.ts");
const { ACROSS_SPACES, agentsKeys } = await import("../../lib/query-keys.ts");
const { SkillDetailPage } = await import("../skill-detail.tsx");
const { PackageDetailSkeleton } = await import("../../components/loading-skeletons.tsx");
const { useSkillActions } = await import("../../components/skill-detail/use-skill-actions.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const ID = "@acme/notes";
const ROUTE = "/o/:org/s/:space/skills/:scope/:name";
const t = (key: string, options?: Record<string, unknown>) =>
  i18n.t(key, { ns: "agents", ...options });

const SPACES = [
  testSpace("spc_a", ["skills:read", "agents:read", "spaces:read"], "Atelier"),
  testSpace("spc_b", ["skills:read", "agents:read", "spaces:read"], "Studio"),
];

function skillDetail(overrides: Partial<OrgPackageItemDetail> = {}): OrgPackageItemDetail {
  return {
    id: ID,
    source: "local",
    version: "1.0.0",
    name: "Notes",
    description: "Prend des notes de réunion.",
    icon: null,
    scope: "@acme",
    forked_from: null,
    created_by: null,
    createdAt: "2026-12-01T10:00:00Z",
    updatedAt: "2026-12-01T10:00:00Z",
    auto_installed: false,
    home_space_id: "spc_a",
    home_writable: true,
    home_deletable: true,
    home_shareable: true,
    space_ids: ["spc_a", "spc_b"],
    definition: "published",
    read_space_ids: ["spc_a", "spc_b"],
    availability: {
      via: "home",
      state: "active",
      shared_by: null,
      access: { all_team_spaces: false, space_ids: [] },
      allowed_actions: [],
      active_by_default: false,
    },
    content: null,
    dependents: [
      { id: "@acme/reporter", display_name: "Rapporteur", type: "agent" },
      { id: "@acme/elsewhere", display_name: "Ailleurs", type: "agent" },
    ],
    ...overrides,
  };
}

const agentRow = (id: string, name: string, spaceIds: string[]) => ({
  id,
  display_name: name,
  space_ids: spaceIds,
  home_space_id: spaceIds[0],
  source: "local",
  version: "1.0.0",
  running_runs: 0,
  unread_count: 0,
  integrations: [],
  inactive_required_integrations: [],
});

/** What the agents' block drew: its heading, its table, its empty state. Absent from the page. */
function expectNoAgentsBlock(html: string) {
  expect(html).not.toContain("Agents ici");
  expect(html).not.toContain("Agents de vos espaces");
  expect(html).not.toContain(t("packages.usedBy"));
  expect(html).not.toContain(t("packages.noAgents"));
  expect(html).not.toContain("/agents/@acme/");
}

/** The page at its address in `spc_a`, or under « Tous les espaces » reading it in `spc_a`. */
function renderPage(
  spanning: boolean,
  node: ReactElement,
  seed: (qc: QueryClient) => void = () => {},
  spaces: readonly unknown[] = SPACES,
) {
  const qc = memberSpaceClient(spaces);
  seed(qc);
  return renderInSpace(
    <Routes>
      <Route path={ROUTE} element={node} />
    </Routes>,
    { spanning, queryClient: qc, rest: `skills/${ID}` },
  );
}

const seedDetail = (qc: QueryClient, detail = skillDetail()) =>
  qc.setQueryData(
    packageDetailQueryOptions("skill", { orgId: "org_1", spaceId: "spc_a" }, ID).queryKey,
    detail,
  );

const seedLibrary = (qc: QueryClient, row = libraryItem()) => {
  const library = {
    object: "library",
    spaces: SPACES.map((space) => ({ id: space.id, name: space.name })),
    packages: { agent: [], skill: [row], integration: [] },
  };
  qc.setQueryData(
    $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
      .queryKey,
    library,
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/spaces/{id}/library", {
      params: { path: { id: "spc_a" }, header: { "X-Org-Id": "org_1" } },
    }).queryKey,
    library,
  );
};

describe("the skill's Studio page", () => {
  it("draws its definition and what being active here offers, never the agents declaring it", () => {
    const html = renderPage(false, <SkillDetailPage />, (qc) => {
      seedDetail(qc);
      seedLibrary(qc);
      // The space's agents, one declaring the skill: the page lists none of them.
      qc.setQueryData(agentsKeys.list("org_1", "spc_a"), [
        agentRow("@acme/reporter", "Rapporteur", ["spc_a"]),
        agentRow("@acme/other", "Autre", ["spc_a"]),
      ]);
    });
    // Définition, then the package, with « Voir le package » to the sheet.
    expect(html).toContain(t("detail.overview.definition"));
    expect(html).toContain("Prend des notes de réunion.");
    expect(html).toContain('href="/o/acme/packages/@acme/notes"');
    expect(html).toContain("@acme/notes</code>");
    expect(html).not.toContain('role="tabpanel"');
    // The space runs it, offered to its chat and MCP clients.
    expect(html).toContain(i18n.t("settings:packages.availability.here"));
    expect(html).toContain(t("skillPage.availability.served"));
    expect(html).toContain(t("skillPage.availability.runs"));
    // The agents declaring it are the sheet's « Utilisé par ».
    expectNoAgentsBlock(html);
    // Nothing of a space's runs, memory or configuration.
    expect(html).not.toContain(t("detail.tabRuns"));
    expect(html).not.toContain(t("detail.tabConfiguration"));
  });

  it("says what a skill switched off here means", () => {
    const html = renderPage(false, <SkillDetailPage />, (qc) => {
      seedDetail(
        qc,
        skillDetail({ availability: { ...skillDetail().availability!, state: "inactive" } }),
      );
      qc.setQueryData(agentsKeys.list("org_1", "spc_a"), []);
    });
    expect(html).toContain(t("skillPage.availability.notServed"));
    expect(html).not.toContain(t("skillPage.availability.served"));
  });

  it("says a skill read from another of the reader's spaces is not in this one", () => {
    // Its content answers from `spc_b`; the space read from never placed it.
    const html = renderPage(false, <SkillDetailPage />, (qc) => {
      seedDetail(qc, skillDetail({ availability: null, space_ids: ["spc_b"] }));
    });
    expect(html).toContain(t("detail.unplacedHere"));
    expect(html).toContain("Prend des notes de réunion.");
    expect(html).not.toContain(i18n.t("settings:packages.availability.here"));
    expect(html).not.toContain(t("detail.deactivatedHere"));
  });

  it("names, in « Tous les espaces », the spaces it is active in, never the agents", () => {
    const html = renderPage(true, <SkillDetailPage />, (qc) => {
      seedDetail(qc);
      qc.setQueryData(agentsKeys.list("org_1", ACROSS_SPACES), [
        agentRow("@acme/reporter", "Rapporteur", ["spc_a"]),
        agentRow("@acme/elsewhere", "Ailleurs", ["spc_b"]),
      ]);
    });
    expect(html).toContain(t("sheet.placements"));
    expect(html).toContain(">Atelier<");
    expect(html).toContain('aria-label="Actif aussi dans Studio"');
    expect(html).toContain(t("skillPage.availability.servedAcross"));
    expect(html).not.toContain(i18n.t("settings:packages.availability.here"));
    expectNoAgentsBlock(html);
  });

  it("answers the unreadable page, naming no space, where no space of the reader's reads the skill", () => {
    const html = renderPage(false, <SkillDetailPage />, (qc) => {
      // The failed read stands: the page mounts on it rather than retrying it.
      qc.setDefaultOptions({ queries: { retryOnMount: false } });
      qc.getQueryCache()
        .build(qc, {
          queryKey: packageDetailQueryOptions("skill", { orgId: "org_1", spaceId: "spc_a" }, ID)
            .queryKey,
        })
        .setState({
          status: "error",
          fetchStatus: "idle",
          error: new ApiError("not_found", "Package not found", 404),
        });
    });
    expect(html).toContain(i18n.t("common:error.resourceUnavailableHintAcross"));
    expect(html).toContain('href="/o/acme/s/spc_a/skills"');
  });
});

/** One deed of the skill menu: `hidden|disabled`, or `none` without the entry. */
function DeedProbe({ of }: { of: string }) {
  const sections = useSkillActions(ID);
  const entry = sections.flatMap((section) => section.entries).find((e) => e.id === of);
  return <p>{entry ? `shown|${entry.disabled ? "disabled" : ""}` : "none"}</p>;
}

describe("the skill page's Actions", () => {
  const probe = (of: string, row = libraryItem()) =>
    renderPage(false, <DeedProbe of={of} />, (qc) => {
      seedDetail(qc);
      seedLibrary(qc, row);
    });

  it("offers « Désactiver » where it runs here and the verdict allows it, never « Activer »", () => {
    const row = libraryItem({
      activation: [{ spaceId: "spc_a", activate: "allowed", deactivate: "allowed" }],
    });
    expect(probe("deactivate", row)).toContain("<p>shown|</p>");
    expect(probe("activate", row)).toContain("<p>none</p>");
  });

  it("offers « Activer » where it is off here and the verdict allows it", () => {
    const row = libraryItem({
      placements: [{ space_id: "spc_a", via: "home", state: "inactive", shared_by: null }],
      activation: [{ spaceId: "spc_a", activate: "allowed", deactivate: "allowed" }],
    });
    expect(probe("activate", row)).toContain("<p>shown|</p>");
    expect(probe("deactivate", row)).toContain("<p>none</p>");
  });

  it("leaves « Activer » to the band where the skill is not placed here: one deed, one place", () => {
    const row = libraryItem({
      placements: [{ space_id: "spc_a", via: "home", state: "inactive", shared_by: null }],
      activation: [{ spaceId: "spc_a", activate: "allowed", deactivate: "allowed" }],
    });
    const html = renderPage(false, <DeedProbe of="activate" />, (qc) => {
      seedDetail(qc, skillDetail({ availability: null, space_ids: ["spc_b"] }));
      seedLibrary(qc, row);
    });
    expect(html).toContain("<p>none</p>");
  });

  it("offers neither where the served verdict refuses the reader", () => {
    const off = libraryItem({
      placements: [{ space_id: "spc_a", via: "home", state: "inactive", shared_by: null }],
      activation: [{ spaceId: "spc_a", activate: "forbidden", deactivate: "forbidden" }],
    });
    expect(probe("activate", off)).toContain("<p>none</p>");
    const on = libraryItem({
      activation: [{ spaceId: "spc_a", activate: "forbidden", deactivate: "forbidden" }],
    });
    expect(probe("deactivate", on)).toContain("<p>none</p>");
  });

  it("leads to the sheet where it opens for the reader", () => {
    expect(probe("view-package")).toContain("<p>shown|</p>");
    expect(
      renderPage(false, <DeedProbe of="view-package" />, (qc) => seedDetail(qc), [
        testSpace("spc_a", ["skills:read"], "Atelier"),
      ]),
    ).toContain("<p>none</p>");
  });
});

describe("the skill page's skeleton", () => {
  it("draws the page's two cards, labels included", () => {
    const html = renderPage(false, <PackageDetailSkeleton type="skill" />);
    expect(html).toContain(t("detail.overview.definition"));
    expect(html).toContain(i18n.t("settings:packages.availability.here"));
    expect(html).not.toContain("Agents ici");
    expect(html).not.toContain(t("detail.overview.runs"));
  });

  it("draws the spaces it is active in under « Tous les espaces »", () => {
    const html = renderPage(true, <PackageDetailSkeleton type="skill" />);
    expect(html).toContain(t("sheet.placements"));
    expect(html).not.toContain(i18n.t("settings:packages.availability.here"));
  });
});
