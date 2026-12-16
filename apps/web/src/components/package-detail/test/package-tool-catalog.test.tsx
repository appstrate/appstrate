// SPDX-License-Identifier: Apache-2.0

/**
 * A tool's one status as a space reads it: approvals are the organization's alone, so an approved
 * tool reads available and a waiting one names no space; a block names who holds it.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { PackageToolCatalog, type PackageTool } from "../package-tool-catalog.tsx";

await i18nReady;
installFakeStorage({});

function renderTool(tool: Partial<PackageTool>): string {
  return render(
    <PackageToolCatalog tools={[{ name: "export_notes", origin: "approved", ...tool }]} />,
  );
}

describe("PackageToolCatalog, approvals", () => {
  // Text nodes, never an attribute: what a status leaves out is drawn, not hidden in a tooltip.
  it("reads an approved tool as available, naming no level: only the organization approves", () => {
    const html = renderTool({ status: "available" });
    expect(html).toContain(">Disponible<");
    expect(html).not.toContain("Approuvé");
  });

  it("says a waiting tool waits for the organization, naming no space", () => {
    const html = renderTool({ status: "pending", modified: true });
    expect(html).toContain(">En attente de la décision de l’organisation<");
    expect(html).not.toContain("cet espace");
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
    expect(html).toContain(">Bloqué dans cet espace<");
    expect(html).not.toContain("Bloqué par l’organisation");
  });
});

describe("PackageToolCatalog, one status per tool", () => {
  const badge = (html: string, name: string) =>
    new RegExp(`data-testid="tool-status-${name}"[^>]*>([^<]*)<`).exec(html)?.[1];

  it("labels a waiting tool « À examiner », and a changed definition as such", () => {
    expect(badge(renderTool({ status: "pending" }), "export_notes")).toBe("À examiner");
    expect(badge(renderTool({ status: "pending", modified: true }), "export_notes")).toBe(
      "Définition modifiée",
    );
  });

  it("labels a declared tool without approval « Disponible », a missing one « Absent du serveur »", () => {
    const tool = { origin: "declared" as const };
    expect(badge(renderTool({ ...tool, status: "available" }), "export_notes")).toBe("Disponible");
    expect(badge(renderTool({ ...tool, status: "missing" }), "export_notes")).toBe(
      "Absent du serveur",
    );
  });

  it("draws nothing under the badge when the label says it all", () => {
    expect(renderTool({ status: "available" })).not.toContain("tool-reason-");
    expect(renderTool({ status: "blocked", block_level: "organization" })).not.toContain(
      "tool-reason-",
    );
  });

  it("draws no status for a catalog without a verdict", () => {
    const html = render(<PackageToolCatalog tools={[{ name: "draft_tool" }]} />);
    expect(html).not.toContain("tool-status-");
  });

  it("shows the description under the name, not in a column of its own", () => {
    const html = render(
      <PackageToolCatalog tools={[{ name: "search", description: "Cherche des courriels" }]} />,
    );
    expect(html).toContain("Cherche des courriels");
    expect(html).not.toContain(">Description<");
  });
});

describe("PackageToolCatalog, permissions", () => {
  it("names the auth on each scope only when the catalog holds more than one", () => {
    const one = render(
      <PackageToolCatalog tools={[{ name: "a", permissions: { oauth: ["mail.read"] } }]} />,
    );
    expect(one).toContain("mail.read");
    expect(one).not.toContain(">oauth<");
    const two = render(
      <PackageToolCatalog
        tools={[
          { name: "a", permissions: { oauth: ["mail.read"] } },
          { name: "b", permissions: { key: ["admin"] } },
        ]}
      />,
    );
    expect(two).toContain(">oauth<");
    expect(two).toContain(">key<");
  });

  it("flags a tool without a declared permission in the permissions column", () => {
    const html = render(<PackageToolCatalog tools={[{ name: "a", scopesUnknown: true }]} />);
    expect(html).toContain("sans permission déclarée");
  });
});

describe("PackageToolCatalog, a row that opens", () => {
  const tools: PackageTool[] = [
    { name: "pending_tool", status: "pending" },
    { name: "ok_tool", status: "available" },
  ];
  const cover = (html: string) => [...html.matchAll(/<button type="button" aria-label="([^"]*)"/g)];

  it("names what the row's button opens, on the rows that open only", () => {
    const html = render(
      <PackageToolCatalog
        tools={tools}
        rowAction={() => {}}
        rowActionable={(tool) => tool.status === "pending"}
        rowActionLabel={(tool) => `Examiner « ${tool.name} »`}
      />,
    );
    const labels = cover(html).map((match) => match[1]);
    expect(labels).toContain("Examiner « pending_tool »");
    expect(labels).not.toContain("Examiner « ok_tool »");
  });
});
