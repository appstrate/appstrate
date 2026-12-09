// SPDX-License-Identifier: Apache-2.0

/**
 * Where a package's settings land at each level: a space's section writes the space's own doors
 * (`/api/agents/…/model`, `/proxy`, `/run-size`, `…/input-settings`), « Tous les espaces » the
 * organization's (`PATCH /api/org-packages/…/settings`). The organization's write then refreshes
 * the reads of its package's type alone.
 */

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { render } = await import("../../test/render.tsx");
const { useUpdateIntegrationSettings } = await import("../use-integrations.ts");
const { useSetAgentModel } = await import("../use-models.ts");
const { useSetAgentProxy } = await import("../use-proxies.ts");
const { useSetAgentRunSize } = await import("../use-run-size.ts");
const { useSaveInputSettings } = await import("../use-mutations.ts");
const { useUpdateOrgPackageSettings } = await import("../use-org-package-settings.ts");
const { packageKeys } = await import("../../lib/query-keys.ts");

const calls: { method: string; path: string; body: unknown }[] = [];
const stubs = (["PATCH", "PUT"] as const).map((method) =>
  spyOn(client, method).mockImplementation((async (path: string, init: { body?: unknown }) => {
    calls.push({ method, path, body: init.body });
    return { data: {}, response: new Response() };
  }) as never),
);
afterAll(() => stubs.forEach((stub) => stub.mockRestore()));

const AGENT = "@acme/reporter";
const PATH = { scope: "@acme", name: "reporter" };

/** Renders `use` once in `qc`, then hands back what it returned. */
function mounted<T>(use: () => T, qc = new QueryClient()): T {
  let value!: T;
  function Probe() {
    value = use();
    return null;
  }
  render(<Probe />, { queryClient: qc });
  return value;
}

/** Runs `write`, then gives the one request it sent. */
async function sent(write: () => Promise<unknown>) {
  calls.length = 0;
  await write();
  expect(calls).toHaveLength(1);
  return calls[0];
}

describe("a space's settings", () => {
  it("write the space's own doors", async () => {
    const model = mounted(() => useSetAgentModel(AGENT));
    expect(await sent(() => model.mutateAsync({ modelId: "m_x", generation: null }))).toEqual({
      method: "PATCH",
      path: "/api/agents/{scope}/{name}/model",
      body: { modelId: "m_x", generation: null },
    });
    const proxy = mounted(() => useSetAgentProxy(AGENT));
    expect(await sent(() => proxy.mutateAsync("prx_us"))).toMatchObject({
      method: "PUT",
      path: "/api/agents/{scope}/{name}/proxy",
    });
    const size = mounted(() => useSetAgentRunSize(AGENT));
    expect(await sent(() => size.mutateAsync("m"))).toMatchObject({
      method: "PUT",
      path: "/api/agents/{scope}/{name}/run-size",
    });
    const inputs = mounted(() => useSaveInputSettings(AGENT));
    expect(
      await sent(() => inputs.mutateAsync({ values: { city: "Lyon" }, locked_fields: ["city"] })),
    ).toEqual({
      method: "PUT",
      path: "/api/agents/{scope}/{name}/input-settings",
      body: { values: { city: "Lyon" }, locked_fields: ["city"] },
    });
  });
});

describe("a space's write", () => {
  const SETTINGS_KEY = [
    "get",
    "/api/org-packages/{scope}/{name}/settings",
    { params: { path: PATH } },
  ];

  /** Whether `use`'s write leaves the organization's settings read stale (their `overrides` moved). */
  async function invalidatesOrgSettings<T extends { mutateAsync: (v: never) => Promise<unknown> }>(
    use: () => T,
    variables: unknown,
  ): Promise<boolean> {
    const qc = new QueryClient();
    qc.setQueryData(SETTINGS_KEY, {});
    const mutation = mounted(use, qc);
    await mutation.mutateAsync(variables as never);
    await Bun.sleep(0);
    return qc.getQueryState(SETTINGS_KEY)?.isInvalidated === true;
  }

  it("refreshes the organization's settings, whose overrides it moves", async () => {
    expect(await invalidatesOrgSettings(() => useSetAgentModel(AGENT), "m_x")).toBe(true);
    expect(await invalidatesOrgSettings(() => useSetAgentProxy(AGENT), "prx_us")).toBe(true);
    expect(await invalidatesOrgSettings(() => useSetAgentRunSize(AGENT), "m")).toBe(true);
    expect(
      await invalidatesOrgSettings(() => useSaveInputSettings(AGENT), {
        values: {},
        locked_fields: [],
      }),
    ).toBe(true);
    expect(
      await invalidatesOrgSettings(() => useUpdateIntegrationSettings(), {
        params: { path: { packageId: "@acme/gmail" } },
        body: {},
      }),
    ).toBe(true);
  });
});

describe("the organization's settings", () => {
  it("write the organization's door, merged", async () => {
    const organization = mounted(() => useUpdateOrgPackageSettings(AGENT, "agent"));
    expect(await sent(() => organization.save({ proxyId: "prx_us" }))).toEqual({
      method: "PATCH",
      path: "/api/org-packages/{scope}/{name}/settings",
      body: { proxyId: "prx_us" },
    });
  });

  const KEYS = {
    agentModel: ["get", "/api/agents/{scope}/{name}/model", { params: { path: PATH } }],
    agents: [...packageKeys.family("agents"), "org_1"],
    integration: ["get", "/api/integrations/{packageId}", { params: { path: {} } }],
    settings: ["get", "/api/org-packages/{scope}/{name}/settings", { params: { path: PATH } }],
  } as const;

  /** The seeded reads an organization write of `type` leaves stale. */
  async function staleAfter(type: "agent" | "integration"): Promise<string[]> {
    const qc = new QueryClient();
    for (const key of Object.values(KEYS)) qc.setQueryData(key, {});
    const organization = mounted(() => useUpdateOrgPackageSettings(AGENT, type), qc);
    await organization.save({});
    // The refreshes are started, not awaited, by the write.
    await Bun.sleep(0);
    return Object.entries(KEYS)
      .filter(([, key]) => qc.getQueryState(key)?.isInvalidated)
      .map(([name]) => name);
  }

  it("refresh an agent's reads alone after an agent's write", async () => {
    expect(await staleAfter("agent")).toEqual(["agentModel", "agents", "settings"]);
  });

  it("refresh the integrations' reads alone after an integration's write", async () => {
    expect(await staleAfter("integration")).toEqual(["integration", "settings"]);
  });
});
