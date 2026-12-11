// SPDX-License-Identifier: Apache-2.0

/**
 * A Découvrir card keeps its name on one line and two lines of description at every width the grid
 * allows: its « Ajouter à … » sits in the footer row, under a rule at the card's full width, never
 * beside the title, and a long space name shortens the button's label, not the card.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackageCard, PackageCardSkeleton } = await import("../package-card.tsx");
const { CatalogueAddButton } = await import("../catalogue-add-button.tsx");
const { catalogueAddDraws } = await import("../../lib/catalogue-add.ts");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const SPACE = {
  id: "spc_a",
  name: "Une équipe au nom vraiment très long",
  personal: false,
  icon: null,
  color: null,
};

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
          <CatalogueAddButton
            state={{ space: "addable" }}
            busy={false}
            onAdd={() => {}}
            into={{ spaces: [SPACE], space: SPACE, onPick: () => {} }}
          />
        </div>
      }
    />,
  );
}

/** The markup from the footer row's opening tag to the end. */
const footerOf = (html: string) => {
  const at = html.search(/<div[^>]*class="[^"]*\bborder-t\b[^"]*"/);
  expect(at).toBeGreaterThan(-1);
  return { before: html.slice(0, at), footer: html.slice(at) };
};

describe("a catalogue card", () => {
  it("draws its add button in the footer row, nothing acting beside the title", () => {
    const { before, footer } = footerOf(card());
    expect(footer).toContain(SPACE.name);
    expect(footer).toContain("<button");
    // Above the rule: the title link, the description and the meta line, no control.
    expect(before).not.toContain(SPACE.name);
    expect(before).not.toContain("<button");
  });

  it("keeps the name on one line and the description on two", () => {
    const html = card();
    expect(html).toMatch(/<h2 class="[^"]*\btruncate\b[^"]*"><a\b[^>]*>ActiveCampaign<\/a><\/h2>/);
    expect(html).toMatch(/<p class="[^"]*\bline-clamp-2\b[^"]*">Automatisation marketing/);
  });

  it("shortens a long space name in the button's label, which may shrink", () => {
    const { footer } = footerOf(card());
    expect(footer).toMatch(
      /<button[^>]*class="[^"]*\bmin-w-0\b[^"]*"[^>]*>.*?<span class="truncate">/,
    );
  });

  it("waits in the same shape: the footer row and its button", () => {
    const { footer } = footerOf(
      render(<PackageCardSkeleton meta="line" keywords={false} action />),
    );
    expect(footer).toContain("h-7");
    expect(render(<PackageCardSkeleton meta="line" keywords={false} />)).not.toContain("border-t");
  });
});

describe("catalogueAddDraws — a card with nothing to draw has no footer row", () => {
  it("draws where the reader may add, or where it is added", () => {
    expect(catalogueAddDraws({ space: "addable" }, false)).toBe(true);
    expect(catalogueAddDraws({ space: "added" }, false)).toBe(true);
    expect(catalogueAddDraws({ space: null }, true)).toBe(false);
  });

  it("with no space to add to, draws the check or « Accès »", () => {
    expect(catalogueAddDraws({ active: true }, false)).toBe(true);
    expect(catalogueAddDraws({ active: false }, true)).toBe(true);
    expect(catalogueAddDraws({ active: false }, false)).toBe(false);
  });

  it("agrees with what the button renders", () => {
    for (const state of [{ space: "addable" }, { space: "added" }, { space: null }] as const) {
      const html = render(<CatalogueAddButton state={state} busy={false} onAdd={() => {}} />);
      expect(html !== "").toBe(catalogueAddDraws(state, false));
    }
    for (const active of [true, false]) {
      for (const audience of [true, false]) {
        const html = render(
          <CatalogueAddButton
            state={{ active }}
            busy={false}
            onAdd={() => {}}
            onOpenAudience={audience ? () => {} : undefined}
          />,
        );
        expect(html !== "").toBe(catalogueAddDraws({ active }, audience));
      }
    }
  });
});
