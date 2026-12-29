// SPDX-License-Identifier: Apache-2.0

/** The badge of an agent made to be talked to follows its name, on a card and in a table row. */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { PackageCard } = await import("../package-card.tsx");
const { usePackageNameColumn } = await import("../package-columns.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

describe("the « Conversation » badge", () => {
  const item = {
    id: "@acme/reporter",
    displayName: "Un nom d'agent vraiment très long pour un petit écran",
    type: "agent",
  } as const;
  function Name({ messageField }: { messageField: string | null }) {
    return usePackageNameColumn("agent").cell({ ...item, messageField });
  }
  const inSpace = (node: React.ReactElement) =>
    renderInSpace(node, {
      spanning: false,
      queryClient: memberSpaceClient([testSpace("spc_a", ["agents:read", "agents:run"])]),
    });

  it("follows the name on the card, which is cut before it", () => {
    const html = inSpace(<PackageCard {...item} messageField="request" />);
    expect(html).toMatch(
      /<h2 class="[^"]*truncate[^"]*">.*<\/h2><span class="[^"]*shrink-0[^"]*">Conversation</,
    );
    expect(inSpace(<PackageCard {...item} messageField={null} />)).not.toContain("Conversation");
  });

  it("is its icon alone in a narrow table, the word from 32rem", () => {
    const html = inSpace(<Name messageField="request" />);
    expect(html).toMatch(/<svg[^>]*@lg\/table:hidden[^>]*aria-label="Conversation"/);
    expect(html).toMatch(/class="[^"]*hidden @lg\/table:inline[^"]*">Conversation</);
    expect(inSpace(<Name messageField={null} />)).not.toContain("Conversation");
  });
});
