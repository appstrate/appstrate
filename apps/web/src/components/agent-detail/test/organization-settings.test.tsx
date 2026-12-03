// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's model, proxy and inputs in « Tous les espaces »: the fields edit the ORGANIZATION
 * level every space inherits, read-only without `org-agents:configure`, with the spaces that
 * replace a field listed under it only when some do. Inside a space the same fields say what they
 * inherit.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type { AgentDetail } from "@appstrate/shared-types";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { $api } = await import("../../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { reporter } = await import("../../../test/agent-detail.ts");
const { orgModelFixture } = await import("../../../test/org-model-fixture.ts");
const { AgentConfigurationView } = await import("../agent-configuration-view.tsx");
const { orgOnlyHeader } = await import("../../../hooks/use-org-scope.ts");
const { scopeHeader } = await import("../../../lib/scoping-headers.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const PATH = { scope: "@acme", name: "reporter" };
const ORG = orgOnlyHeader("org_1");

const t = (key: string, options?: Record<string, unknown>) =>
  i18n.t(key, { ns: "agents", ...options });
const ts = (key: string, options?: Record<string, unknown>) =>
  i18n.t(key, { ns: "settings", ...options });

const READS = ["agents:read"];
/** Atelier is the working space; Studio is granted configuring, Coffre is not. */
const spaces = (workingExtra: string[] = []) => [
  testSpace("spc_a", [...READS, ...workingExtra]),
  testSpace("spc_b", [...READS, "agents:configure"]),
  testSpace("spc_c", READS),
];

const MODELS = [
  orgModelFixture({ id: "mdl_default", label: "Modèle défaut", is_default: true }),
  orgModelFixture({ id: "mdl_org", label: "Modèle orga" }),
  orgModelFixture({ id: "mdl_studio", label: "Modèle Studio" }),
];
const PROXIES = [
  { id: "px_1", label: "Proxy A", enabled: true, is_default: false },
  { id: "px_2", label: "Proxy B", enabled: true, is_default: true },
];

type OrgSettings = {
  modelId?: string | null;
  generation_config?: Record<string, unknown> | null;
  proxyId?: string | null;
  values?: Record<string, unknown>;
  locked_fields?: string[];
  overrides?: Record<string, unknown>[];
};

function detailWith(input: Partial<AgentDetail["input"]> = {}): AgentDetail {
  const base = reporter({ active: true, space_ids: ["spc_a", "spc_b", "spc_c"] });
  return {
    ...base,
    read_space_ids: ["spc_a", "spc_b", "spc_c"],
    input: {
      ...base.input,
      schema: { type: "object", properties: { city: { type: "string" } } },
      ...input,
    },
  };
}

function seed(options: {
  overview: boolean;
  workingExtra?: string[];
  org?: OrgSettings;
  agentModel?: Record<string, unknown>;
  agentProxy?: Record<string, unknown>;
}) {
  const qc = memberSpaceClient(spaces(options.workingExtra));
  qc.setQueryData($api.queryOptions("get", "/api/models", { params: { header: ORG } }).queryKey, {
    object: "list",
    hasMore: false,
    data: MODELS,
  });
  qc.setQueryData($api.queryOptions("get", "/api/proxies", { params: { header: ORG } }).queryKey, {
    object: "list",
    hasMore: false,
    data: PROXIES,
  });
  if (options.org) {
    qc.setQueryData(
      $api.queryOptions("get", "/api/org-packages/{scope}/{name}/settings", {
        params: { path: PATH, header: ORG },
      }).queryKey,
      {
        object: "org_package_settings",
        packageId: PACKAGE_ID,
        type: "agent",
        modelId: null,
        generation_config: null,
        proxyId: null,
        values: {},
        locked_fields: [],
        block_user_connections: false,
        overrides: [],
        ...options.org,
      },
    );
  }
  const header = scopeHeader("org_1", "spc_a");
  if (options.agentModel) {
    qc.setQueryData(
      $api.queryOptions("get", "/api/agents/{scope}/{name}/model", {
        params: { path: PATH, header },
      }).queryKey,
      options.agentModel,
    );
  }
  if (options.agentProxy) {
    qc.setQueryData(
      $api.queryOptions("get", "/api/agents/{scope}/{name}/proxy", {
        params: { path: PATH, header },
      }).queryKey,
      options.agentProxy,
    );
  }
  return qc;
}

function renderSection(
  section: "model" | "proxy" | "inputs",
  options: Parameters<typeof seed>[0],
  detail: AgentDetail = detailWith(),
) {
  return renderInSpace(
    <AgentConfigurationView
      packageId={PACKAGE_ID}
      detail={detail}
      section={section}
      permission="agents:configure"
    />,
    { overview: options.overview, queryClient: seed(options) },
  );
}

const SPACE_LABEL = () => t("detail.configuration.spaceLabel");
const ORG_GROUP = () => ts("integration.clients.orgGroup");
const REVERT = () => ts("packageOrg.revert");
const count = (html: string, text: string) => html.split(text).length - 1;

describe("the proxy in « Tous les espaces »", () => {
  it("is the organization's, under its group, with no space line", () => {
    const html = renderSection("proxy", {
      overview: true,
      workingExtra: ["org-agents:configure"],
      org: { proxyId: "px_1" },
    });
    expect(html).toContain(ORG_GROUP());
    expect(html).not.toContain(SPACE_LABEL());
    expect(html).toContain("Proxy A");
    expect(html).not.toContain("org-overrides-proxy");
  });

  it("is read-only without org-agents:configure, with the role notice, showing what the organization sets", () => {
    const html = renderSection("proxy", {
      overview: true,
      agentProxy: { proxyId: null, resolved: true, organization: { proxyId: "px_1" } },
    });
    expect(html).toContain(t("detail.roleLimit.organization"));
    expect(html).toContain("Proxy A");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>(?:(?!<\/button>).)*Proxy A/s);
  });

  it("lists the spaces that replace it, each reverting only where the reader configures", () => {
    const html = renderSection("proxy", {
      overview: true,
      workingExtra: ["org-agents:configure"],
      org: {
        proxyId: "px_1",
        overrides: [
          { spaceId: "spc_b", proxyId: "none" },
          { spaceId: "spc_c", proxyId: "px_2" },
        ],
      },
    });
    expect(html).toContain('data-testid="org-overrides-proxy"');
    expect(html).toContain(ts("packageOrg.overridden", { count: 2 }));
    expect(html).toContain("Aucun proxy");
    expect(html).toContain("Proxy B");
    // Studio grants configuring, Coffre does not: one revert, one open.
    expect(count(html, REVERT())).toBe(1);
    expect(count(html, ts("packageOrg.open"))).toBe(1);
  });
});

describe("the model in « Tous les espaces »", () => {
  it("names the org-wide default as what the organization's field inherits", () => {
    const html = renderSection("model", {
      overview: true,
      workingExtra: ["org-agents:configure"],
      org: {},
    });
    expect(html).toContain(ORG_GROUP());
    expect(html).toContain(ts("models.agent.inherit", { name: "Modèle défaut" }));
    expect(html).not.toContain(SPACE_LABEL());
  });

  it("lists a space's own model under the field", () => {
    const html = renderSection("model", {
      overview: true,
      workingExtra: ["org-agents:configure"],
      org: { modelId: "mdl_org", overrides: [{ spaceId: "spc_b", modelId: "mdl_studio" }] },
    });
    expect(html).toContain('data-testid="org-overrides-model"');
    expect(html).toContain("Modèle Studio");
    expect(html).toContain(ts("packageOrg.overridden", { count: 1 }));
  });
});

describe("the inputs in « Tous les espaces »", () => {
  it("shows the organization's values with the spaces replacing one under its field", () => {
    const html = renderSection("inputs", {
      overview: true,
      workingExtra: ["org-agents:configure"],
      org: {
        values: { city: "Paris" },
        overrides: [{ spaceId: "spc_b", values: { city: "Lyon" } }],
      },
    });
    // The field itself is the lazy form's: only its row and the line under it render here.
    expect(html).toContain('data-testid="input-setting-city"');
    expect(html).toContain('data-testid="org-overrides-input-city"');
    expect(html).toContain("Lyon");
    expect(count(html, REVERT())).toBe(1);
  });

  it("draws no override line when no space replaces the field", () => {
    const html = renderSection("inputs", {
      overview: true,
      workingExtra: ["org-agents:configure"],
      org: { values: { city: "Paris" }, overrides: [{ spaceId: "spc_b", values: { tone: "x" } }] },
    });
    expect(html).not.toContain("org-overrides-input-city");
  });
});

describe("what a space inherits, out of the mode", () => {
  it("names the organization's model for the agent on the inherit option", () => {
    const html = renderSection("model", {
      overview: false,
      agentModel: {
        modelId: null,
        generation: null,
        organization: { modelId: "mdl_org", generation: null },
      },
    });
    expect(html).toContain(ts("models.agent.inheritOrg", { name: "Modèle orga" }));
    expect(html).not.toContain(ORG_GROUP());
  });

  it("CONTROL: names the org-wide default when the organization picks none", () => {
    const html = renderSection("model", {
      overview: false,
      agentModel: {
        modelId: null,
        generation: null,
        organization: { modelId: null, generation: null },
      },
    });
    expect(html).toContain(ts("models.agent.inherit", { name: "Modèle défaut" }));
  });

  it("names the organization's proxy on the inherit option, none included", () => {
    const html = renderSection("proxy", {
      overview: false,
      agentProxy: { proxyId: null, resolved: false, organization: { proxyId: "none" } },
    });
    expect(html).toContain(ts("proxies.agent.inheritOrg", { name: "Aucun proxy" }));
  });

  it("shows a field the organization locks with the hint and without a lock checkbox", () => {
    const html = renderSection(
      "inputs",
      { overview: false },
      detailWith({ organization: { values: { city: "Paris" }, locked_fields: ["city"] } }),
    );
    expect(html).toContain(t("detail.inputSettings.lockedByOrganization"));
    expect(html).not.toContain('id="lock-city"');
  });

  it("shows the organization's value as the inherited default of an unlocked field", () => {
    const html = renderSection(
      "inputs",
      { overview: false },
      detailWith({ organization: { values: { city: "Paris" }, locked_fields: [] } }),
    );
    expect(html).toContain(t("detail.inputSettings.organizationValue", { value: "Paris" }));
    expect(html).toContain('id="lock-city"');
    expect(html).not.toContain(t("detail.inputSettings.lockedByOrganization"));
  });
});
