// SPDX-License-Identifier: Apache-2.0

/**
 * The creation page has no saved package, so no tool catalog: the section still
 * edits `tools_policy` and `allow_undeclared_tools` straight from the draft.
 */

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { render } = await import("../../../test/render.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const { IntegrationToolsSection } = await import("../integration-tools-section.tsx");

await i18nReady;

const manifest = {
  allow_undeclared_tools: false,
  auths: { primary: { type: "api_key" } },
  tools_policy: { list_issues: { required_scopes: { primary: ["issues:read"] } } },
};

describe("IntegrationToolsSection without a saved catalog", () => {
  it("lists the tools the draft declares a policy for, with their scopes", () => {
    const html = render(
      <IntegrationToolsSection
        packageId="@acme/crm"
        tools={[]}
        edit={{ manifest, onChange: () => {} }}
      />,
    );
    expect(html).toContain("list_issues");
    expect(html).toContain("issues:read");
  });

  it("offers the wildcard toggle", () => {
    const html = render(
      <IntegrationToolsSection
        packageId="@acme/crm"
        tools={[]}
        edit={{ manifest, onChange: () => {} }}
      />,
    );
    expect(html).toContain('data-testid="integration-editor-allow-undeclared-tools"');
  });
});

describe("IntegrationToolsSection for a reader who decides for the organization alone", () => {
  const packageId = "@acme/crm";
  function renderSection(): string {
    const queryClient = memberSpaceClient([testSpace("spc_a", ["integrations:read"])]);
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/integrations/{packageId}/tool-policy", {
        params: { path: { packageId }, header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" } },
      }).queryKey,
      { listed: [{ name: "search", fingerprint: "s", definition: {} }], approvals: [], blocks: [] },
    );
    return renderInSpace(
      <IntegrationToolsSection
        packageId={packageId}
        tools={[{ name: "search", status: "pending", origin: "listed", modified: false }]}
        spacePolicy={{ packageId, review: false, organization: true }}
      />,
      { queryClient, overview: false },
    );
  }

  it("draws the row menu and the organization's approval on the review card, not the space's", () => {
    const html = renderSection();
    expect(html).toContain('aria-label="Actions pour search"');
    expect(html).toContain('aria-label="Approuver search pour l’organisation"');
    expect(html).not.toContain('aria-label="Approuver search"');
    expect(html).not.toContain('aria-label="Bloquer search"');
  });
});
