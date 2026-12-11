// SPDX-License-Identifier: Apache-2.0

/** A card's title is its keyboard target: a link to the page, or a button opening it in place. */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
});

const { PackageCard } = await import("../package-card.tsx");
const { render } = await import("../../test/render.tsx");

describe("a package card's title", () => {
  it("links to the package's page: a skill's sheet, an integration's Studio page", () => {
    const skill = render(<PackageCard id="@acme/notes" displayName="Notes" type="skill" />, {
      initialEntries: ["/o/acme/s/spc_a/skills"],
    });
    expect(skill).toMatch(/<a\b[^>]*href="\/o\/acme\/packages\/@acme\/notes"[^>]*>Notes<\/a>/);
    expect(skill).not.toContain("<button");
    const integration = render(
      <PackageCard id="@acme/crm" displayName="CRM" type="integration" />,
      { initialEntries: ["/o/acme/s/spc_a/integrations"] },
    );
    expect(integration).toMatch(
      /<a\b[^>]*href="\/o\/acme\/s\/spc_a\/integrations\/@acme\/crm"[^>]*>CRM<\/a>/,
    );
  });

  it("is a button, and no link, when the card opens in place", () => {
    const html = render(
      <PackageCard id="@acme/notes" displayName="Notes" type="skill" onOpen={() => {}} />,
    );
    expect(html).toMatch(/<button\b[^>]*type="button"[^>]*>Notes<\/button>/);
    expect(html).not.toContain("<a ");
  });

  // The catalogue's card opens the package's sheet: a page, so a link (a new tab, a copied address).
  it("links to the address it is given, the in-place opener aside", () => {
    const html = render(
      <PackageCard
        id="@acme/notes"
        displayName="Notes"
        type="skill"
        href="/o/acme/packages/@acme/notes"
        onOpen={() => {}}
      />,
    );
    expect(html).toMatch(/<a\b[^>]*href="\/o\/acme\/packages\/@acme\/notes"[^>]*>Notes<\/a>/);
    expect(html).not.toContain("<button");
  });
});
