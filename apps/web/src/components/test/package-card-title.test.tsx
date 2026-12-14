// SPDX-License-Identifier: Apache-2.0

/** A card's title is its keyboard target: a link to the page, or a button opening it in place. */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
});

const { PackageCard } = await import("../package-card.tsx");
const { render } = await import("../../test/render.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");

/** A card is drawn in an organization: its page's address is built there. */
const CATALOGUE = { initialEntries: ["/o/acme/catalogue/skill"] };

/** A card of `type` for a reader holding `permissions` in the working space. */
function card(type: "skill" | "integration", permissions: string[]) {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  const id = type === "skill" ? "@acme/notes" : "@acme/crm";
  return renderInSpace(<PackageCard id={id} displayName="Notes" type={type} />, {
    spanning: false,
    queryClient,
    rest: type === "skill" ? "skills" : "integrations",
  });
}

describe("a package card's title", () => {
  it("links to the package's Studio page, whatever its type", () => {
    const skill = card("skill", ["skills:read"]);
    expect(skill).toMatch(
      /<a\b[^>]*href="\/o\/acme\/s\/spc_a\/skills\/@acme\/notes"[^>]*>Notes<\/a>/,
    );
    expect(skill).not.toContain("<button");
    expect(card("integration", ["integrations:read"])).toMatch(
      /<a\b[^>]*href="\/o\/acme\/s\/spc_a\/integrations\/@acme\/crm"[^>]*>Notes<\/a>/,
    );
  });

  it("is plain text, and no link, where the page's route refuses the reader", () => {
    const html = card("skill", ["agents:read"]);
    expect(html).not.toContain("<a ");
    expect(html).toMatch(/<span class="truncate">Notes<\/span>/);
    // Nothing on the card reacts to the pointer as if it led somewhere.
    expect(html).not.toContain("hover:bg-muted/50");
    expect(card("skill", ["skills:read"])).toContain("hover:bg-muted/50");
  });

  it("is a button, and no link, when the card opens in place", () => {
    const html = render(
      <PackageCard id="@acme/notes" displayName="Notes" type="skill" onOpen={() => {}} />,
      CATALOGUE,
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
      CATALOGUE,
    );
    expect(html).toMatch(/<a\b[^>]*href="\/o\/acme\/packages\/@acme\/notes"[^>]*>Notes<\/a>/);
    expect(html).not.toContain("<button");
  });
});
