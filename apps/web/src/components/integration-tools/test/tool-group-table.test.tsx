// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { ToolTableRow } from "../tool-labels.ts";

installThemeEnv();

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { ToolGroupTable } = await import("../tool-group-table.tsx");
const { orgToolStatusLabel } = await import("../tool-labels.ts");

await i18nReady;

const row = (name: string, part: Partial<ToolTableRow> = {}): ToolTableRow => ({
  name,
  origin: "listed",
  status: "available",
  changed: false,
  kind: "read",
  definition: null,
  approval: null,
  block: null,
  scopesUnknown: false,
  ...part,
});
const names: Record<string, string> = { u_1: "Alice Martin" };
const nameOf = (id: string) => names[id] ?? null;

function table(rows: ToolTableRow[], extra: { decideReason?: string; scoped?: boolean } = {}) {
  return render(
    <ToolGroupTable
      kind="read"
      rows={rows}
      scoped={extra.scoped ?? true}
      namesAuth={false}
      nameOf={nameOf}
      decideReason={extra.decideReason}
      isBusy={() => false}
      onReview={() => {}}
      onToggle={() => {}}
    />,
  );
}

const switchOf = (html: string, name: string) =>
  new RegExp(`<button[^>]*data-testid="tool-authorized-${name}"[^>]*>`).exec(html)?.[0] ?? "";

describe("ToolGroupTable", () => {
  it("heads the group with its counts", () => {
    const html = table([row("a"), row("b", { status: "blocked", block: { by: null, at: "" } })]);
    expect(html).toContain(">Lecture seule<");
    expect(html).toContain("2 outils · 1 autorisé");
  });

  it("draws the « Autorisé » switch on for an available tool, off for a blocked one", () => {
    const html = table([
      row("on"),
      row("off", { status: "blocked", block: { by: "u_1", at: "2026-12-02T00:00:00.000Z" } }),
    ]);
    expect(switchOf(html, "on")).toContain('aria-checked="true"');
    expect(switchOf(html, "off")).toContain('aria-checked="false"');
    expect(switchOf(html, "on")).toContain('aria-label="Autoriser on"');
  });

  it("offers « Examiner » instead of a switch for a tool waiting for a decision, once", () => {
    const html = table([row("wait", { status: "pending", changed: true })]);
    expect(html).toContain('data-testid="tool-review-open-wait"');
    // The row is no link: one control carries the name « Examiner wait ».
    expect(html.match(/Examiner wait/g)).toHaveLength(1);
    expect(html).not.toContain('data-testid="tool-authorized-wait"');
    expect(html).toContain("Définition modifiée");
  });

  it("disables every decision for a reader who does not decide", () => {
    const html = table([row("on"), row("wait", { status: "pending" })], { decideReason: "Non." });
    expect(switchOf(html, "on")).toContain("disabled");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="tool-review-open-wait"/);
  });

  it("shows the first five rows and the way to the others", () => {
    const html = table(Array.from({ length: 8 }, (_, i) => row(`t${i}`)));
    expect(html).toContain('data-testid="tool-authorized-t4"');
    expect(html).not.toContain('data-testid="tool-authorized-t5"');
    expect(html).toContain("Afficher les 3 autres");
  });

  it("flags a callable OAuth tool without a declared scope", () => {
    const html = table([row("bare", { scopesUnknown: true })]);
    expect(html).toContain(">Scopes requis<");
    expect(html).toContain('data-testid="tool-scopes-undeclared-bare"');
    expect(html).toContain("Non déclaré");
  });

  it("draws no scopes column for an integration without an OAuth auth", () => {
    const html = table([row("plain")], { scoped: false });
    expect(html).not.toContain("Scopes requis");
    expect(html).toContain('data-testid="tool-authorized-plain"');
  });
});

describe("orgToolStatusLabel", () => {
  const t = i18n.t.bind(i18n);
  it("says one status, with who blocked and an automatic approval under it", () => {
    expect(orgToolStatusLabel(row("x", { status: "pending" }), t, nameOf).label).toBe("Nouveau");
    expect(
      orgToolStatusLabel(row("x", { status: "pending", changed: true }), t, nameOf).label,
    ).toBe("Définition modifiée");
    const blocked = orgToolStatusLabel(
      row("x", { status: "blocked", block: { by: "u_1", at: "2026-12-02T10:00:00.000Z" } }),
      t,
      nameOf,
    );
    expect(blocked.label).toBe("Bloqué");
    expect(blocked.detail).toStartWith("par Alice Martin, le ");
    const automatic = orgToolStatusLabel(
      row("x", { approval: { by: null, at: "2026-12-01T00:00:00.000Z" } }),
      t,
      nameOf,
    );
    expect([automatic.label, automatic.detail]).toEqual(["Autorisé", "automatiquement"]);
    expect(orgToolStatusLabel(row("x", { status: "missing" }), t, nameOf).label).toBe("Disparu");
  });
});
