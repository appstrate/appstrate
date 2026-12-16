// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { ToolCatalogEntry } from "../../../lib/integration-tool-policy.ts";

installThemeEnv();

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { renderInOrganization } = await import("../../../test/render.tsx");
const { SpaceToolsSection } = await import("../space-tools-section.tsx");

await i18nReady;

const t = i18n.getFixedT("fr", "agents");

const entry = (name: string, part: Partial<ToolCatalogEntry> = {}): ToolCatalogEntry => ({
  name,
  status: "available",
  organization_status: "available",
  origin: "declared",
  modified: false,
  ...part,
});

const CATALOG = [
  entry("read_file"),
  entry("send_mail", { status: "pending", organization_status: "pending", origin: "listed" }),
  entry("delete_file", { status: "pending", organization_status: "pending", modified: true }),
  entry("purge", {
    status: "blocked",
    organization_status: "blocked",
    block_level: "organization",
  }),
  entry("export", { status: "blocked", block_level: "space" }),
];

const section = (canConfigure: boolean) =>
  renderInOrganization(
    <SpaceToolsSection packageId="@acme/files" catalog={CATALOG} canConfigure={canConfigure} />,
  );

/** The ONE status label of a tool's row. */
const statusOf = (html: string, name: string) =>
  new RegExp(`data-testid="tool-space-status-${name}"[^>]*>([^<]*)<`).exec(html)?.[1];

describe("SpaceToolsSection", () => {
  it("says what each tool is in this space, a changed one suspended until the decision", () => {
    const html = section(false);
    expect(statusOf(html, "read_file")).toBe(t("integrationTools.space.status.available"));
    expect(statusOf(html, "send_mail")).toBe(t("integrationTools.space.status.new"));
    expect(statusOf(html, "delete_file")).toBe(t("integrationTools.space.status.changed"));
    expect(html).toContain(t("integrationTools.space.status.suspended"));
    expect(statusOf(html, "purge")).toBe(t("packageTools.reason.blockedByOrganization"));
    expect(statusOf(html, "export")).toBe(t("integrationTools.space.status.withdrawn"));
  });

  it("counts the available, the waiting and the blocked tools", () => {
    const counts = /data-testid="tool-space-counts"[\s\S]*?<\/dl>/.exec(section(false))?.[0] ?? "";
    expect([...counts.matchAll(/<dd[^>]*>(\d+)<\/dd>/g)].map((m) => m[1])).toEqual(["1", "2", "2"]);
  });

  it("gives whoever configures the space a switch on an allowed tool and « Remettre » on a withdrawn one, and no approval", () => {
    const html = section(true);
    expect(html).toContain('data-testid="tool-space-withdraw-read_file"');
    expect(html).toContain('data-testid="tool-space-restore-export"');
    // Neither a tool waiting for the organization nor one it blocked is the space's to change.
    for (const name of ["send_mail", "delete_file", "purge"]) {
      expect(html).not.toContain(`data-testid="tool-space-withdraw-${name}"`);
      expect(html).not.toContain(`data-testid="tool-space-restore-${name}"`);
    }
    expect(html).not.toContain("tool-review");
  });

  it("leaves a reader who does not configure the space without a control", () => {
    const html = section(false);
    expect(html).not.toContain("tool-space-withdraw-");
    expect(html).not.toContain("tool-space-restore-");
    expect(html).toContain('data-testid="tool-space-callout"');
  });
});
