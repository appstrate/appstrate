// SPDX-License-Identifier: Apache-2.0

/**
 * The copy button rendered OUTSIDE a host that provides `UiLabelsContext` — a module's own modal
 * mounted on its own, a test — still has a label: the context's default is the English set,
 * never an empty string or a missing accessible name.
 */

import { describe, expect, it } from "bun:test";
import type { ContextType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CopyButton } from "../src/components/copy-button.tsx";
import { Breadcrumb, BreadcrumbEllipsis } from "../src/components/breadcrumb.tsx";
import { UiLabelsContext } from "../src/components/ui-labels.ts";

const button = <CopyButton value="x" />;

const FRENCH_LABELS: ContextType<typeof UiLabelsContext> = {
  close: "Fermer",
  back: "Retour",
  sidebar: "Barre latérale",
  sidebarDescription: "Affiche la barre latérale mobile.",
  toggleSidebar: "Afficher ou masquer la barre latérale",
  breadcrumb: "Fil d'Ariane",
  breadcrumbMore: "Plus d'éléments",
  copy: "Copier",
  copied: "Copié",
  copyFailed: "Copie impossible.",
  moreInfo: "Plus d'informations",
  integrations: "Intégrations",
  integrationsNamed: (names) => `Intégrations : ${names}`,
  integrationInactive: (name) => `${name} (inactive dans cet espace)`,
};

describe("UiLabelsContext", () => {
  it("falls back to English without a provider", () => {
    expect(renderToStaticMarkup(button)).toContain("Copy");
  });

  it("renders the host's labels under a provider", () => {
    const html = renderToStaticMarkup(
      <UiLabelsContext.Provider value={FRENCH_LABELS}>{button}</UiLabelsContext.Provider>,
    );
    expect(html).toContain("Copier");
    expect(html).not.toContain(">Copy<");
  });

  it("names the breadcrumb and its ellipsis from the host's labels", () => {
    const trail = (
      <Breadcrumb>
        <BreadcrumbEllipsis />
      </Breadcrumb>
    );
    expect(renderToStaticMarkup(trail)).toContain('aria-label="Breadcrumb"');
    const html = renderToStaticMarkup(
      <UiLabelsContext.Provider value={FRENCH_LABELS}>{trail}</UiLabelsContext.Provider>,
    );
    expect(html).toContain("Fil d&#x27;Ariane");
    expect(html).toContain("Plus d&#x27;éléments");
  });
});
