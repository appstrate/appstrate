// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { IntegrationManifestView } from "@appstrate/shared-types";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { ToolPolicy } from "../../../lib/integration-tool-policy.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { renderInOrganization } = await import("../../../test/render.tsx");
const { IntegrationToolsTab } = await import("../integration-tools-tab.tsx");

await i18nReady;

type PolicyTool = ToolPolicy["tools"][number];
const tool = (name: string, part: Partial<PolicyTool> = {}): PolicyTool => ({
  name,
  description: `Tool ${name}`,
  status: "available",
  organization_status: "available",
  origin: "declared",
  modified: false,
  approval: null,
  block: null,
  ...part,
});

const POLICY: ToolPolicy = {
  tool_admission: "review",
  listed: [],
  approvals: [],
  blocks: [],
  tools: [
    tool("list_notes"),
    tool("create_note", { status: "pending", organization_status: "pending", origin: "listed" }),
  ],
};

const manifest = (auths: Record<string, unknown>) =>
  ({ auths }) as unknown as IntegrationManifestView;

const tab = ({ decides, oauth }: { decides: boolean; oauth: boolean }) =>
  renderInOrganization(
    <IntegrationToolsTab
      packageId="@acme/notes"
      detail={{
        manifest: manifest(oauth ? { oauth: { type: "oauth2" } } : {}),
        allow_undeclared_tools: false,
      }}
      policy={POLICY}
      remote
      snapshot={{
        summary: {
          connection_id: null,
          listed_at: "2026-12-15T10:00:00.000Z",
          truncated: false,
          added: 1,
          missing: 0,
          modified: 0,
        },
        connectionLabel: null,
        refreshBlock: "unpublished",
      }}
      decides={decides}
      spaces={{ active: 1, everywhere: false }}
      forkable={false}
    />,
  );

describe("IntegrationToolsTab", () => {
  it("tells whoever decides that agents wait for their decision", () => {
    const html = tab({ decides: true, oauth: false });
    expect(html).toContain("avant votre décision");
    expect(html).not.toContain("avant la décision de l’organisation");
  });

  it("tells a reader who does not decide that agents wait for the organization", () => {
    const html = tab({ decides: false, oauth: false });
    expect(html).toContain("avant la décision de l’organisation");
    expect(html).not.toContain("avant votre décision");
  });

  it("states the listing without counting moves since a previous read", () => {
    const html = tab({ decides: true, oauth: false });
    expect(html).toContain("2 outils listés par le serveur");
    expect(html).not.toContain("lecture précédente");
  });

  it("shows scopes only for an integration with an OAuth auth", () => {
    const plain = tab({ decides: true, oauth: false });
    expect(plain).not.toContain("Scopes requis");
    expect(plain).not.toContain('data-testid="tool-requested-scopes"');
    const oauth = tab({ decides: true, oauth: true });
    expect(oauth).toContain("Scopes requis");
    expect(oauth).toContain('data-testid="tool-requested-scopes"');
  });
});
