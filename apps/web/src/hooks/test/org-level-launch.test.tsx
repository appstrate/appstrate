// SPDX-License-Identifier: Apache-2.0

/**
 * What a run prepared in a space starts from when the space leaves a setting to its organization:
 * the organization's model, proxy and input values, never the org-wide default in their place.
 * An organization with no default model that names one for the agent blocks no run, and the
 * launch forms name that model and prefill the values it set.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { installThemeEnv } from "../../test/theme-env.ts";
import { reporter } from "../../test/agent-detail.ts";
import { orgModelFixture } from "../../test/org-model-fixture.ts";

installThemeEnv();

const { i18nReady } = await import("../../i18n.ts");
const { $api } = await import("../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../use-packages.ts");
const { useAgentModelBlocker } = await import("../use-agent-readiness.ts");
const { useScheduleFormDeps } = await import("../use-schedules.ts");
const { RunOverridesPanel } = await import("../../components/run-overrides-panel.tsx");
await i18nReady;

const PACKAGE_ID = "@acme/reporter";
const PATH = { scope: "@acme", name: "reporter" };
const ORG = { "X-Org-Id": "org_1" };
const SPACE = { ...ORG, "X-Space-Id": "spc_a" };

type OrganizationChoices = {
  modelId: string | null;
  proxyId: string | null;
  values: Record<string, unknown>;
};

/** Renders `node` in the working space, the agent's reads seeded. */
function renderWithReads(node: ReactElement, organization: OrganizationChoices): string {
  const qc = memberSpaceClient([
    testSpace("spc_a", ["agents:read", "agents:run"]),
    testSpace("spc_b", ["agents:read"]),
  ]);
  // No default model: only the agent's own choice can serve a run.
  qc.setQueryData($api.queryOptions("get", "/api/models", { params: { header: ORG } }).queryKey, {
    data: [orgModelFixture({ id: "m_x", label: "Mistral Large", is_default: false })],
  });
  qc.setQueryData($api.queryOptions("get", "/api/proxies", { params: { header: ORG } }).queryKey, {
    data: [{ id: "prx_us", label: "Proxy US", is_default: false, enabled: true }],
  });
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/model", {
      params: { path: PATH, header: SPACE },
    }).queryKey,
    {
      modelId: null,
      generation: null,
      organization: { modelId: organization.modelId, generation: { temperature: 0.3 } },
      in_force: {
        value: { modelId: organization.modelId, generation: { temperature: 0.3 } },
        source: "organization",
      },
    },
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/proxy", {
      params: { path: PATH, header: SPACE },
    }).queryKey,
    {
      proxyId: null,
      organization: { proxyId: organization.proxyId },
      in_force: {
        value: organization.proxyId,
        source: organization.proxyId ? "organization" : "default",
      },
    },
  );
  qc.setQueryData(
    packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, PACKAGE_ID).queryKey,
    reporter({
      active: true,
      input: {
        schema: {
          type: "object",
          properties: { city: { type: "string" }, tone: { type: "string" } },
          required: ["city"],
        },
        values: { tone: "Formel" },
        locked_fields: [],
        organization: { values: organization.values },
        in_force: {
          values: { ...organization.values, tone: "Formel" },
          sources: {
            ...Object.fromEntries(Object.keys(organization.values).map((k) => [k, "organization"])),
            tone: "space",
          },
        },
      },
    }),
  );
  return renderInSpace(node, { overview: false, queryClient: qc });
}

/** What `use` returns, rendered in the working space with the agent's reads seeded. */
function inSpace<T>(use: () => T, organization: OrganizationChoices): T {
  let value!: T;
  function Probe() {
    value = use();
    return null;
  }
  renderWithReads(<Probe />, organization);
  return value;
}

/** The schedule editor's overrides, fed by the form's deps as it is. */
function ScheduleOverrides() {
  const { deps } = useScheduleFormDeps(PACKAGE_ID);
  return (
    <RunOverridesPanel
      packageId={PACKAGE_ID}
      persistedModelId={deps?.persistedModelId ?? null}
      persistedGenerationConfig={deps?.persistedGenerationConfig ?? null}
      persistedProxyId={deps?.persistedProxyId ?? null}
      value={{}}
      onChange={() => undefined}
      version="latest"
      layout="settings"
    />
  );
}

const ORG_CHOICES = { modelId: "m_x", proxyId: "prx_us", values: { city: "Lyon", tone: "Libre" } };

describe("a run in a space leaving the model to its organization", () => {
  it("is not blocked when the organization names a model, though it has no default", () => {
    expect(inSpace(() => useAgentModelBlocker(PACKAGE_ID), ORG_CHOICES)).toBeNull();
  });

  it("is blocked when neither the space nor the organization names one", () => {
    const blocker = inSpace(() => useAgentModelBlocker(PACKAGE_ID), {
      modelId: null,
      proxyId: null,
      values: {},
    });
    expect(blocker).toBe("detail.titleNoDefaultModel");
  });
});

describe("the launch forms of a space leaving its settings to the organization", () => {
  it("start from the organization's model, generation settings and proxy", () => {
    const { deps } = inSpace(() => useScheduleFormDeps(PACKAGE_ID), ORG_CHOICES);
    expect(deps).toMatchObject({
      persistedModelId: "m_x",
      persistedGenerationConfig: { temperature: 0.3 },
      persistedProxyId: "prx_us",
    });
  });

  it("name the organization's model and proxy as what they inherit", () => {
    const html = renderWithReads(<ScheduleOverrides />, ORG_CHOICES);
    expect(html).toContain("Hériter (Mistral Large)");
    expect(html).toContain("Hériter (Proxy US)");
  });

  it("prefill a field the organization fills, the space's own value winning", () => {
    const { deps } = inSpace(() => useScheduleFormDeps(PACKAGE_ID), ORG_CHOICES);
    expect(deps?.inputWrapper.values).toEqual({ city: "Lyon", tone: "Formel" });
  });
});
