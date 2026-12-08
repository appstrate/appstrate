// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's settings sections at the level the switcher picks: in a space they edit the space's
 * value and their inherit option names the organization's choice; in « Tous les espaces » they
 * edit the organization's own value, read-only without `org-agents:configure`, and an input has
 * no lock there.
 */

import { describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../../test/theme-env.ts";
import { reporter } from "../../../test/agent-detail.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { $api } = await import("../../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../../../hooks/use-packages.ts");
const { AgentConfigurationTab } = await import("../agent-configuration-tab.tsx");
await i18nReady;

const PACKAGE_ID = "@acme/reporter";
const PATH = { scope: "@acme", name: "reporter" };
const ORG = { "X-Org-Id": "org_1" };
const SPACE = { ...ORG, "X-Space-Id": "spc_a" };
const CONFIGURES = ["agents:read", "agents:configure"];

type Section = "proxy" | "size" | "inputs";

function renderSection(
  section: Section,
  {
    overview,
    permissions = CONFIGURES,
    organization = {},
    space = {},
  }: {
    overview: boolean;
    permissions?: string[];
    /** The organization's settings of the agent. */
    organization?: { proxyId?: string | null; run_size?: "s" | "m" | "l" | null; values?: object };
    /** The space's reads: what it stores, and the organization's value they carry. */
    space?: { proxyId?: string | null; orgProxyId?: string | null };
  },
): string {
  const qc = memberSpaceClient([testSpace("spc_a", permissions), testSpace("spc_b", permissions)]);
  qc.setQueryData($api.queryOptions("get", "/api/proxies", { params: { header: ORG } }).queryKey, {
    data: [
      { id: "prx_eu", label: "Proxy EU", is_default: true, enabled: true },
      { id: "prx_us", label: "Proxy US", is_default: false, enabled: true },
    ],
  });
  qc.setQueryData(
    $api.queryOptions("get", "/api/org-packages/{scope}/{name}/settings", {
      params: { path: PATH, header: ORG },
    }).queryKey,
    {
      packageId: PACKAGE_ID,
      modelId: null,
      generation_config: null,
      proxyId: organization.proxyId ?? null,
      run_size: organization.run_size ?? null,
      values: organization.values ?? {},
      block_user_connections: false,
    },
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/proxy", {
      params: { path: PATH, header: SPACE },
    }).queryKey,
    { proxyId: space.proxyId ?? null, organization: { proxyId: space.orgProxyId ?? null } },
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/run-size", {
      params: { path: PATH, header: SPACE },
    }).queryKey,
    {
      run_size: null,
      effective_size: "s",
      default_size: "s",
      applied: true,
      organization: { run_size: organization.run_size ?? null },
      sizes: [
        { size: "s", memory_mb: 1024, cpu: 1, allowed: true },
        { size: "m", memory_mb: 2048, cpu: 2, allowed: true },
      ],
    },
  );
  qc.setQueryData(
    packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, PACKAGE_ID).queryKey,
    reporter({
      active: true,
      input: {
        schema: { type: "object", properties: { city: { type: "string" } } },
        values: {},
        locked_fields: [],
        organization: { values: {} },
      },
    }),
  );
  return renderInSpace(<AgentConfigurationTab packageId={PACKAGE_ID} section={section} />, {
    overview,
    queryClient: qc,
  });
}

const SELECT = /<button[^>]*role="combobox"[^>]*>/;

describe("in a space", () => {
  it("the inherit option names the organization's choice", () => {
    const html = renderSection("proxy", { overview: false, space: { orgProxyId: "prx_us" } });
    expect(html).toMatch(SELECT);
    expect(html).toContain("Hériter de l’organisation (Proxy US)");
  });

  it("names the organization's default when the organization chose nothing for the agent", () => {
    const html = renderSection("proxy", { overview: false });
    expect(html).toContain("Hériter de l’organisation (Proxy EU)");
  });

  it("an input keeps its lock", () => {
    const html = renderSection("inputs", { overview: false });
    expect(html).toContain('id="lock-city"');
  });
});

describe("in « Tous les espaces »", () => {
  const ORG_CONFIGURES = ["agents:read", "org-agents:configure"];

  it("edits the organization's value, its inherit option naming the default alone", () => {
    const html = renderSection("proxy", {
      overview: true,
      permissions: ORG_CONFIGURES,
      space: { orgProxyId: "prx_us" },
    });
    expect(html).toMatch(SELECT);
    expect(html).toContain("Hériter (Proxy EU)");
    expect(html).not.toContain("Hériter de l’organisation");
  });

  it("shows the organization's stored choice, not the space's", () => {
    const html = renderSection("size", {
      overview: true,
      permissions: ORG_CONFIGURES,
      organization: { run_size: "m" },
    });
    expect(html).toMatch(SELECT);
    expect(html).toContain('<span class="line-clamp-1">M · ');
    expect(html).not.toContain("Hériter");
  });

  it("reads as text without the organization's right", () => {
    const html = renderSection("proxy", {
      overview: true,
      organization: { proxyId: "prx_us" },
    });
    expect(html).not.toMatch(SELECT);
    expect(html).toContain('<p class="text-sm">Proxy US</p>');
  });

  it("an input has no lock: locks are each space's", () => {
    const html = renderSection("inputs", { overview: true, permissions: ORG_CONFIGURES });
    expect(html).toContain('data-testid="input-setting-city"');
    expect(html).not.toContain('id="lock-city"');
  });
});
