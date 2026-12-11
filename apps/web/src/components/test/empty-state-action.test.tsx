// SPDX-License-Identifier: Apache-2.0

/**
 * The way out of an empty collection: the page's own `MenuAction`, drawn as a button when it acts
 * in place and as a link when it goes to a route, and nothing for a reader it is hidden from.
 */

import { describe, expect, it } from "bun:test";
import { Boxes } from "lucide-react";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { EmptyStateAction } = await import("../page-states.tsx");
const { render } = await import("../../test/render.tsx");

describe("EmptyStateAction", () => {
  it("renders nothing for a hidden action", () => {
    const html = render(
      <EmptyStateAction action={{ label: "Créer", onSelect: () => {}, hidden: true }} />,
    );
    expect(html).toBe("");
  });

  it("draws an in-place action as a button with the creation +", () => {
    const html = render(<EmptyStateAction action={{ label: "Créer", onSelect: () => {} }} />);
    expect(html).toContain("<button");
    expect(html).toContain("lucide-plus");
    expect(html).toContain("Créer");
    expect(html).not.toContain("<a ");
  });

  it("draws a route action as a link, with its own icon", () => {
    const html = render(
      <EmptyStateAction
        action={{
          label: "Aller aux intégrations",
          icon: Boxes,
          to: "/o/acme/s/spc_a/integrations",
          testId: "go-integrations",
        }}
      />,
    );
    expect(html).toContain('href="/o/acme/s/spc_a/integrations"');
    // The page's own entry keeps the bare id: this copy is told apart.
    expect(html).toContain('data-testid="go-integrations-empty"');
    expect(html).toContain("lucide-boxes");
    expect(html).not.toContain("lucide-plus");
  });

  it("hides a route action too", () => {
    const html = render(
      <EmptyStateAction
        action={{ label: "Ajouter", to: "/o/acme/settings/proxies", hidden: true }}
      />,
    );
    expect(html).toBe("");
  });
});
