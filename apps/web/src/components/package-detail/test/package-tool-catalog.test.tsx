// SPDX-License-Identifier: Apache-2.0

/**
 * A tool holding an approval reads « Approuvé » only while that approval is what the space uses,
 * naming the level that approved it.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { PackageToolCatalog, type PackageTool } from "../package-tool-catalog.tsx";

await i18nReady;
installFakeStorage({});

const APPROVED = "Approuvé dans cet espace";

function renderTool(tool: Partial<PackageTool>): string {
  return render(
    <PackageToolCatalog
      tools={[{ name: "export_notes", origin: "approved", approval_level: "space", ...tool }]}
    />,
  );
}

describe("PackageToolCatalog, approved tools", () => {
  it("marks an available approved tool", () => {
    expect(renderTool({ status: "available" })).toContain(APPROVED);
  });

  it("names the organization for an organization approval, never this space", () => {
    const html = renderTool({ status: "available", approval_level: "organization" });
    expect(html).toContain("Approuvé par l’organisation");
    expect(html).not.toContain(APPROVED);
  });

  it("marks a pinned declared tool too", () => {
    expect(renderTool({ status: "available", origin: "declared" })).toContain(APPROVED);
  });

  it("drops the mark once the definition moved and the tool waits for a new approval", () => {
    const html = renderTool({ status: "pending", modified: true });
    expect(html).not.toContain(APPROVED);
    expect(html).toContain("En attente d’approbation dans cet espace");
  });

  it("drops the mark on a blocked tool", () => {
    expect(renderTool({ status: "blocked" })).not.toContain(APPROVED);
  });
});

describe("PackageToolCatalog, blocked tools", () => {
  it("says the organization blocked it, naming no space that could lift it", () => {
    const html = renderTool({ status: "blocked", block_level: "organization" });
    expect(html).toContain("Bloqué par l’organisation");
    expect(html).not.toContain("Bloqué dans");
  });

  it("names the space for the space's own block", () => {
    const html = renderTool({ status: "blocked", block_level: "space" });
    expect(html).toContain("Bloqué dans cet espace");
    expect(html).not.toContain("Bloqué par l’organisation");
  });
});
