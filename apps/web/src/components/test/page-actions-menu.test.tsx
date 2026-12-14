// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { DropdownMenuItem } from "@appstrate/ui/components/dropdown-menu";
import { LibraryBig, Plus } from "lucide-react";
import { installSpaStorage } from "../../test/fake-storage.ts";

// The menu reads the page's space (`usePageSpace`), which reads the app's config and storage.
installSpaStorage();

const { PageActionsMenu } = await import("../page-actions-menu.tsx");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { render } = await import("../../test/render.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

describe("PageActionsMenu", () => {
  it("keeps one trigger, named Actions at every width, instead of rendering deeds directly", () => {
    const html = render(
      <PageActionsMenu>
        <DropdownMenuItem data-page-action="create">Create</DropdownMenuItem>
      </PageActionsMenu>,
    );

    expect(html.match(/data-page-actions-trigger/g)).toHaveLength(1);
    expect(html).toContain("Actions");
    expect(html).not.toContain("hidden sm:inline");
  });

  it("keeps the trigger in place, disabled, when the caller may not act", () => {
    const html = render(<PageActionsMenu disabled />);

    expect(html.match(/data-page-actions-trigger/g)).toHaveLength(1);
    expect(html).toContain("disabled");
    expect(html).toContain("Actions");
  });

  it("draws the primary deed as a button, apart from the menu of the rest", () => {
    const html = render(
      <PageActionsMenu
        primary={{ id: "catalogue", label: "Catalogue", icon: LibraryBig, to: "/o/acme/catalogue" }}
        actions={[{ id: "create", label: "Créer", icon: Plus, onSelect: () => {} }]}
      />,
    );

    expect(html).toMatch(/<a[^>]*data-page-action="catalogue"/);
    expect(html).toContain('href="/o/acme/catalogue"');
    expect(html.match(/data-page-actions-trigger/g)).toHaveLength(1);
    // The menu's entries render only once it opens.
    expect(html).not.toContain('data-page-action="create"');
  });

  it("draws no trigger when the primary deed was the only one", () => {
    const html = render(
      <PageActionsMenu
        primary={{ id: "create", label: "Créer", icon: Plus, onSelect: () => {} }}
        actions={[{ id: "hidden", label: "Caché", icon: Plus, hidden: true }]}
      />,
    );

    expect(html).toMatch(/<button[^>]*data-page-action="create"/);
    expect(html).not.toContain("data-page-actions-trigger");
  });

  it("holds a primary deed back with its reason instead of hiding it", () => {
    const html = render(
      <PageActionsMenu
        primary={{ id: "create", label: "Créer", icon: Plus, reason: "Pas le droit" }}
      />,
    );

    expect(html).toMatch(/<button[^>]*disabled/);
    expect(html).toContain("Pas le droit");
  });

  it("renders nothing for a hidden primary deed and an empty menu", () => {
    const html = render(
      <PageActionsMenu primary={{ id: "create", label: "Créer", icon: Plus, hidden: true }} />,
    );

    expect(html).toBe("");
  });

  it("draws the primary deed in outline, filled only when asked (Activer)", () => {
    const deed = { id: "create", label: "Créer", icon: Plus, onSelect: () => {} };
    expect(render(<PageActionsMenu primary={deed} />)).toContain("bg-card");
    expect(render(<PageActionsMenu primary={deed} />)).not.toContain("bg-primary");
    expect(render(<PageActionsMenu primary={deed} filled />)).toContain("bg-primary");
  });

  it("shrinks the primary deed and the trigger to their icon on a phone, keeping their names", () => {
    const html = render(
      <PageActionsMenu
        primary={{ id: "catalogue", label: "Catalogue", icon: LibraryBig, to: "/o/acme/catalogue" }}
        actions={[{ id: "create", label: "Créer", icon: Plus, onSelect: () => {} }]}
      />,
    );

    expect(html.match(/max-sm:size-8/g)).toHaveLength(2);
    expect(html).toContain('<span class="max-sm:sr-only">Catalogue</span>');
    expect(html).toContain('<span class="max-sm:sr-only">Actions</span>');
  });
});
