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
const { libraryItem } = await import("../../test/library-item.ts");

/** A card is drawn in an organization: its page's address is built there. */
const CATALOGUE = { initialEntries: ["/o/acme/catalogue/skill"] };

/** A skill card for a reader holding `spaces:read`, the library listing the skill or not. */
function skillCard(listed: boolean) {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["skills:read", "spaces:read"])]);
  queryClient.setQueryData(
    ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
    {
      spaces: [],
      packages: {
        agent: [],
        skill: listed ? [libraryItem({ id: "@acme/notes", type: "skill" })] : [],
        integration: [],
      },
    },
  );
  return renderInSpace(<PackageCard id="@acme/notes" displayName="Notes" type="skill" />, {
    spanning: false,
    queryClient,
    rest: "skills",
  });
}

describe("a package card's title", () => {
  it("links to the package's page: a skill's sheet, an integration's Studio page", () => {
    const skill = skillCard(true);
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

  it("is plain text, and no link, for a skill whose sheet does not open for the reader", () => {
    const html = skillCard(false);
    expect(html).not.toContain("<a ");
    expect(html).toMatch(/<span class="truncate">Notes<\/span>/);
    // Nothing on the card reacts to the pointer as if it led somewhere.
    expect(html).not.toContain("hover:bg-muted/50");
    expect(skillCard(true)).toContain("hover:bg-muted/50");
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
