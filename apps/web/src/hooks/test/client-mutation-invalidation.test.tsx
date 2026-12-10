// SPDX-License-Identifier: Apache-2.0

// What an OAuth client write leaves stale: read off the cache, whatever filter shape reached it.

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { render } = await import("../../test/render.tsx");
const hooks = await import("../use-integrations.ts");
const { invalidateAfterMove } = await import("../use-packages.ts");

const stubs = (["POST", "PUT", "DELETE"] as const).map((method) =>
  spyOn(client, method).mockResolvedValue({ data: {}, response: new Response() }),
);
afterAll(() => stubs.forEach((stub) => stub.mockRestore()));

const KEYS = {
  connections: ["get", "/api/me/connections", {}],
  orgClients: ["get", "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients", {}],
  readiness: ["get", "/api/agents/{scope}/{name}/connection-readiness", {}],
  schedules: ["schedules", "org_1", "spc_a"],
} as const;

/** Runs one mutation hook's `mutateAsync(vars)`, then names the seeded reads it left stale. */
async function staleAfter<V>(
  use: () => { mutateAsync: (vars: V) => Promise<unknown> },
  vars: V,
): Promise<string[]> {
  const qc = new QueryClient();
  for (const key of Object.values(KEYS)) qc.setQueryData(key, {});
  let mutation!: ReturnType<typeof use>;
  function Probe() {
    mutation = use();
    return null;
  }
  render(<Probe />, { queryClient: qc });
  await mutation.mutateAsync(vars);
  return Object.entries(KEYS)
    .filter(([, key]) => qc.getQueryState(key)?.isInvalidated)
    .map(([name]) => name);
}

const CLIENT = { params: { path: { packageId: "@acme/gmail", clientId: "icl_1" } } };
const AUTH = { path: { packageId: "@acme/gmail", authKey: "primary" } };
const NOWHERE = { all_team_spaces: false, space_ids: [] };

describe("OAuth client writes", () => {
  it("a deletion refreshes the connections it took down and the organization's list", async () => {
    expect(await staleAfter(hooks.useDeleteIntegrationOAuthClient, CLIENT)).toEqual([
      "connections",
      "orgClients",
      "readiness",
      "schedules",
    ]);
  });

  it("an access change does the same", async () => {
    const vars = { ...CLIENT, body: NOWHERE };
    expect(await staleAfter(hooks.useSetIntegrationOAuthClientAccess, vars)).toEqual([
      "connections",
      "orgClients",
      "readiness",
      "schedules",
    ]);
  });

  it("a registration refreshes the readiness it may unblock", async () => {
    const vars = { params: AUTH, body: { client_id: "id" } as never };
    expect(await staleAfter(hooks.useCreateIntegrationOAuthClient, vars)).toContain("readiness");
  });
});

describe("an integration's move of home", () => {
  it("refreshes its clients' organization list and the schedules naming their connections", () => {
    const qc = new QueryClient();
    for (const key of Object.values(KEYS)) qc.setQueryData(key, {});
    invalidateAfterMove(qc, "integration");
    const stale = Object.entries(KEYS)
      .filter(([, key]) => qc.getQueryState(key)?.isInvalidated)
      .map(([name]) => name);
    expect(stale).toEqual(["connections", "orgClients", "readiness", "schedules"]);
  });
});
