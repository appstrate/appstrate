// SPDX-License-Identifier: Apache-2.0

/**
 * Where a package's settings land at each level, and what the write refreshes: a space's section
 * writes the space's own doors (`/api/agents/…/model`, `/run-size`, `…/input-settings`)
 * and refreshes the organization's settings, whose overrides move; « Tous les espaces » writes the
 * organization's (`PATCH /api/org-packages/…/settings`), refreshing the reads of its type alone.
 */

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { render } = await import("../../test/render.tsx");
const { useUpdateIntegrationSettings } = await import("../use-integrations.ts");
const { useSetAgentModel } = await import("../use-models.ts");
const { useSetAgentRunSize } = await import("../use-run-size.ts");
const { useSaveInputSettings } = await import("../use-mutations.ts");
const { useUpdateOrgPackageSettings } = await import("../use-org-package-settings.ts");
const { invalidatePackageActivation } = await import("../use-library.ts");
const { packageKeys, runKeys } = await import("../../lib/query-keys.ts");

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
    const DOORS: [string, () => Promise<unknown>, string, unknown][] = [
      [
        "PATCH",
        () =>
          mounted(() => useSetAgentModel(AGENT)).mutateAsync({ modelId: "m_x", generation: null }),
        "model",
        { modelId: "m_x", generation: null },
      ],
      [
        "PUT",
        () => mounted(() => useSetAgentRunSize(AGENT)).mutateAsync("m"),
        "run-size",
        { run_size: "m" },
      ],
      [
        "PUT",
        () =>
          mounted(() => useSaveInputSettings(AGENT)).mutateAsync({
            values: { city: "Lyon" },
            locked_fields: ["city"],
          }),
        "input-settings",
        { values: { city: "Lyon" }, locked_fields: ["city"] },
      ],
    ];
    for (const [method, write, door, body] of DOORS) {
      expect(await sent(write)).toEqual({
        method,
        path: `/api/agents/{scope}/{name}/${door}`,
        body,
      });
    }
  });
});

describe("a space's write", () => {
  const SETTINGS_KEY = [
    "get",
    "/api/org-packages/{scope}/{name}/settings",
    { params: { path: PATH } },
  ];

  /** Whether `use`'s write leaves the organization's settings read stale (their `overrides` moved). */
  async function invalidatesOrgSettings<V>(
    use: () => { mutateAsync: (variables: V) => Promise<unknown> },
    variables: V,
  ): Promise<boolean> {
    const qc = new QueryClient();
    qc.setQueryData(SETTINGS_KEY, {});
    const mutation = mounted(use, qc);
    await mutation.mutateAsync(variables);
    await Bun.sleep(0);
    return qc.getQueryState(SETTINGS_KEY)?.isInvalidated === true;
  }

  it("refreshes the organization's settings, whose overrides it moves", async () => {
    expect(await invalidatesOrgSettings(() => useSetAgentModel(AGENT), "m_x")).toBe(true);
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
        body: { block_user_connections: true },
      }),
    ).toBe(true);
  });
});

describe("a run's detail, which says whether a message may follow it", () => {
  const RUN = runKeys.detail("org_1", "spc_a", "run_1");

  it("is read again after a write that moves it", async () => {
    const writes: ((qc: QueryClient) => Promise<unknown>)[] = [
      (qc) =>
        mounted(() => useSaveInputSettings(AGENT), qc).mutateAsync({
          values: {},
          locked_fields: ["message"],
        }),
      invalidatePackageActivation,
    ];
    for (const write of writes) {
      const qc = new QueryClient();
      qc.setQueryData(RUN, {});
      await write(qc);
      expect(qc.getQueryState(RUN)?.isInvalidated).toBe(true);
    }
  });
});

describe("the organization's settings", () => {
  it("write the organization's door, merged", async () => {
    const organization = mounted(() => useUpdateOrgPackageSettings(AGENT, "agent"));
    expect(await sent(() => organization.save({ run_size: "m" }))).toEqual({
      method: "PATCH",
      path: "/api/org-packages/{scope}/{name}/settings",
      body: { run_size: "m" },
    });
  });

  const KEYS = {
    agentModel: ["get", "/api/agents/{scope}/{name}/model", { params: { path: PATH } }],
    modelConfigs: ["get", "/api/model-configs", {}],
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
    expect(await staleAfter("agent")).toEqual(["agentModel", "modelConfigs", "agents", "settings"]);
  });

  it("refresh the integrations' reads alone after an integration's write", async () => {
    expect(await staleAfter("integration")).toEqual(["integration", "settings"]);
  });
});
