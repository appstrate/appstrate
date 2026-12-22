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
  unblocked_status: "available",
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
  new RegExp(`data-testid="tool-status-${name}"[^>]*>([^<]*)<`).exec(html)?.[1];
const menuOf = (name: string) => `aria-label="${t("editor.rowActions", { name })}"`;

describe("SpaceToolsSection", () => {
  it("says what each tool is in this space, in the words of the sheet and the agent picker", () => {
    const html = section(false);
    expect(statusOf(html, "read_file")).toBe(t("packageTools.state.available"));
    expect(statusOf(html, "send_mail")).toBe(t("packageTools.state.pending"));
    expect(statusOf(html, "delete_file")).toBe(t("packageTools.state.changed"));
    expect(statusOf(html, "purge")).toBe(t("packageTools.reason.blockedByOrganization"));
    expect(statusOf(html, "export")).toBe(t("packageTools.state.blocked"));
    expect(html).toContain('data-testid="tool-space-callout"');
  });

  it("gives whoever configures the space a menu on an allowed tool and a withdrawn one only", () => {
    const html = section(true);
    for (const name of ["read_file", "export"]) expect(html).toContain(menuOf(name));
    // Neither a tool waiting for the organization nor one it blocked is the space's to change.
    for (const name of ["send_mail", "delete_file", "purge"]) {
      expect(html).not.toContain(menuOf(name));
    }
  });

  it("leaves a reader who does not configure the space without a menu", () => {
    expect(section(false)).not.toContain(menuOf("read_file"));
  });
});
