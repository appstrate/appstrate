// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { describe, it, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { libraryItem } from "../../test/library-item.ts";
import type { LibraryPackageItem } from "../../hooks/use-library.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackageOverview } = await import("../package-detail/package-overview");
const { Markdown } = await import("../markdown-impl");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const i18nModule = await import("../../i18n");
const i18n = i18nModule.default;

await i18nModule.i18nReady;
await i18n.changeLanguage("fr");
const t = i18n.getFixedT("fr", "settings");
const noop = () => {};

const AVAILABILITY = {
  via: "home",
  state: "inactive",
  shared_by: null,
  access: { all_team_spaces: false, space_ids: [] },
  allowed_actions: [],
  active_by_default: false,
} as const;

function libraryEntry(overrides: Partial<LibraryPackageItem> = {}): LibraryPackageItem {
  return libraryItem({
    id: "@acme/rapprochement",
    name: "Rapprochement",
    home_writable: false,
    home_deletable: false,
    allowed_actions: [],
    placements: [{ space_id: "spc_a", via: "home", state: "inactive", shared_by: null }],
    ...overrides,
  });
}

function render(
  props: Partial<ComponentProps<typeof PackageOverview>> = {},
  {
    overview = false,
    entry = libraryEntry(),
    seedLibrary = true,
  }: { overview?: boolean; entry?: LibraryPackageItem; seedLibrary?: boolean } = {},
) {
  const queryClient = memberSpaceClient([
    testSpace("spc_a", ["skills:read", "spaces:read"], "Studio"),
    testSpace("spc_b", ["skills:read", "spaces:read"], "Coffre"),
  ]);
  if (seedLibrary) {
    queryClient.setQueryData(
      ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
      {
        spaces: [],
        packages: { agent: [], skill: [entry], integration: [] },
      },
    );
  }
  return renderInSpace(
    <PackageOverview
      packageId="@acme/rapprochement"
      type="skill"
      availability={{
        ...AVAILABILITY,
        access: entry.access,
        allowed_actions: entry.allowed_actions,
        active_by_default: entry.active_by_default,
      }}
      content="Vérifiez les pièces sources."
      historical={false}
      agentCount={2}
      onOpenFiles={noop}
      onOpenUsage={noop}
      {...props}
    />,
    {
      overview,
      queryClient,
      initialEntries: ["/skills/@acme/rapprochement"],
    },
  );
}

describe("package overview", () => {
  it("shows what the package does here, not what the catalogue sheet says it is", () => {
    const html = render();
    expect(html).toContain("Vérifiez les pièces sources.");
    expect(html).toContain("2");
    expect(html).not.toContain("Méthode de rapprochement");
    expect(html).not.toContain("1.4.0");
    expect(html).not.toContain("MIT");
  });
  it("previews the instructions, not the frontmatter that names the skill", () => {
    const html = render({
      content:
        "---\nname: rapprochement\ndescription: Rapproche les pièces.\n---\n\nVérifiez les pièces sources.",
    });
    expect(html).toContain("Vérifiez les pièces sources.");
    expect(html).not.toContain("name: rapprochement");
    expect(html).not.toContain("<h2>");
  });
  it("does not offer an empty usage link", () => {
    expect(render({ agentCount: 0 })).not.toContain("Voir les agents utilisateurs");
  });
  it("identifies live usage even when inspecting an archived version", () => {
    expect(render({ historical: true })).toContain("toutes versions confondues");
  });
  it("renders author-controlled previews without links, images or raw HTML", () => {
    const html = renderToStaticMarkup(
      <Markdown inert>
        {
          '# Instructions\n\n**Verify** [the source](https://source.invalid)\n\n![pixel](https://tracking.invalid/pixel)\n\n<img src="https://tracking.invalid/raw"><script>boom()</script>'
        }
      </Markdown>,
    );
    expect(html).toContain("<h1>Instructions</h1>");
    expect(html).toContain("<strong>Verify</strong>");
    expect(html).toContain("the source");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<a ");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("https://");
  });
  describe("the availability card", () => {
    it("says how the working space got the skill, in the masculine", () => {
      const html = render();
      expect(html).toContain(t("packages.availability.title"));
      expect(html).toContain("Non activé · chez son propriétaire");
    });
    it("is hidden in « Tous les espaces », which has no working-space answer", () => {
      expect(render({}, { overview: true })).not.toContain(t("packages.availability.title"));
    });
    it("is absent when the detail carries no availability", () => {
      expect(render({ availability: undefined })).not.toContain(t("packages.availability.title"));
    });
    it("says a package the deployment activates everywhere takes no offer", () => {
      const html = render({}, { entry: libraryEntry({ active_by_default: true }) });
      expect(html).toContain(t("catalogue.orgOffer.defaultActive"));
      expect(html).not.toContain(t("audience.label"));
    });
    it("draws no audience skeleton while the library loads for a package with no offer", () => {
      const loading = render({}, { seedLibrary: false });
      expect(loading).not.toContain("animate-pulse");
      expect(loading).toContain(t("packages.availability.title"));
    });
    it("opens the catalogue on the version the page reads, as the actions menu does", () => {
      const html = render({ historical: true, catalogueVersion: "1.2.0" });
      expect(html).toContain(t("catalogue.openInCatalogueVersion", { version: "1.2.0" }));
      expect(html).toContain("version=1.2.0");
      expect(render()).toContain(t("catalogue.openInCatalogue"));
    });
    it("draws the offer row only when the offer stands or the reader may change it", () => {
      expect(render()).not.toContain(t("audience.label"));
      expect(render()).not.toContain('data-testid="package-audience-row"');
      const html = render({}, { entry: libraryEntry({ allowed_actions: ["set_axis"] }) });
      expect(html).toContain(t("audience.label"));
    });
    it("says the audience read-only, changed in the catalogue only", () => {
      // A home builder on chosen team spaces: « Accès » is theirs, in the catalogue.
      const entry = libraryEntry({
        allowed_actions: ["choose_spaces"],
        access: { all_team_spaces: false, space_ids: ["spc_b"] },
      });
      const html = render({}, { entry });
      expect(html).toContain(t("audience.label"));
      expect(html).not.toContain(">Modifier<");
      // The card's way to the catalogue says where it changes.
      expect(html).toContain(t("catalogue.manageInCatalogue"));
    });
  });
});
