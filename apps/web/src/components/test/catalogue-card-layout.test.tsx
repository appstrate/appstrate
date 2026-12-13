// SPDX-License-Identifier: Apache-2.0

/**
 * A Découvrir card keeps its name on one line and two lines of description at every width the grid
 * allows: its « Gérer l'accès… » sits in the footer row, under a rule at the card's full width,
 * never beside the title.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackageCard, PackageCardSkeleton } = await import("../package-card.tsx");
const { CatalogueCardAccess } = await import("../catalogue-card-access.tsx");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");
const settingsFr = (await import("../../locales/fr/settings.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const MANAGE = settingsFr["packages.access"];

function card() {
  return render(
    <PackageCard
      id="@acme/activecampaign"
      displayName="ActiveCampaign"
      description="Automatisation marketing, contacts et campagnes e-mail."
      type="integration"
      href="/o/acme/packages/@acme/activecampaign"
      meta={<span>Appstrate (système)</span>}
      actions={
        <div className="ml-auto flex min-w-0 justify-end">
          <CatalogueCardAccess active onOpenAudience={() => {}} />
        </div>
      }
    />,
    { initialEntries: ["/o/acme/catalogue/integration"] },
  );
}

/** The markup from the footer row's opening tag to the end. */
const footerOf = (html: string) => {
  const at = html.search(/<div[^>]*class="[^"]*\bborder-t\b[^"]*"/);
  expect(at).toBeGreaterThan(-1);
  return { before: html.slice(0, at), footer: html.slice(at) };
};

describe("a catalogue card", () => {
  it("draws « Gérer l'accès… » in the footer row, nothing acting beside the title", () => {
    const { before, footer } = footerOf(card());
    expect(footer).toContain(MANAGE);
    expect(footer).toContain("<button");
    // Above the rule: the title link, the description and the meta line, no control.
    expect(before).not.toContain(MANAGE);
    expect(before).not.toContain("<button");
  });

  it("keeps the name on one line and the description on two", () => {
    const html = card();
    expect(html).toMatch(/<h2 class="[^"]*\btruncate\b[^"]*"><a\b[^>]*>ActiveCampaign<\/a><\/h2>/);
    expect(html).toMatch(/<p class="[^"]*\bline-clamp-2\b[^"]*">Automatisation marketing/);
  });

  it("waits in the same shape: the footer row and its button", () => {
    const { footer } = footerOf(
      render(<PackageCardSkeleton meta="line" keywords={false} action />),
    );
    expect(footer).toContain("h-7");
    expect(render(<PackageCardSkeleton meta="line" keywords={false} />)).not.toContain("border-t");
  });
});
