// SPDX-License-Identifier: Apache-2.0

/**
 * `useAudienceSave` against a recording client: the steps are written in order, a refusal stops the
 * loop with its `ApiError`, and the library is refreshed once per save, failed or not. No DOM: a
 * probe captures the hook, and an observer keeps the library query active so the refresh refetches
 * it.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { LibraryResponse } from "../../../hooks/use-library.ts";
import type { SaveStep } from "../../../lib/audience-spaces.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../../api/client.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { render } = await import("../../../test/render.tsx");
const { useAudienceSave } = await import("../use-audience-save.ts");

const REMOVE_SHARE = "DELETE /api/packages/{scope}/{name}/shares/{spaceId}";
const STEPS: SaveStep[] = [
  { kind: "offer", offer: { personal_spaces: "admins", all_team_spaces: false } },
  { kind: "space", spaceId: "spc_1", verb: "remove" },
  { kind: "space", spaceId: "spc_2", verb: "share" },
  { kind: "space", spaceId: "spc_3", verb: "activate" },
  { kind: "space", spaceId: "spc_4", verb: "deactivate" },
];

/** Records each write as « METHOD path target »; a path in `refuse` rejects, once. */
function recorder() {
  const calls: string[] = [];
  const refuse = new Set<string>();
  const write = (method: string, path: string, init: unknown) => {
    const { params, body } = init as {
      params: { path: { id?: string; spaceId?: string } };
      body?: { spaceId?: string };
    };
    const target = body?.spaceId ?? params.path.spaceId ?? params.path.id;
    calls.push([method, path, target].filter(Boolean).join(" "));
    if (refuse.delete(`${method} ${path}`)) {
      return Promise.reject(new ApiError("forbidden", "refused", 403));
    }
    return Promise.resolve({ data: { warnings: [] }, response: new Response() });
  };
  const stubs = [
    spyOn(client, "PUT").mockImplementation(((path: string, init: unknown) =>
      write("PUT", path, init)) as never),
    spyOn(client, "POST").mockImplementation(((path: string, init: unknown) =>
      write("POST", path, init)) as never),
    spyOn(client, "DELETE").mockImplementation(((path: string, init: unknown) =>
      write("DELETE", path, init)) as never),
  ];
  return { calls, refuse, stubs };
}

let writes: ReturnType<typeof recorder>;
beforeEach(() => {
  writes = recorder();
});
afterEach(() => {
  for (const stub of writes.stubs) stub.mockRestore();
});

function harness(beforeActivate?: (spaceId: string) => Promise<boolean>) {
  const qc = new QueryClient();
  const key = ["get", "/api/library", {}];
  const library = { spaces: [], packages: { agent: [], skill: [], integration: [] } };
  let fetches = 0;
  qc.setQueryData(key, library);
  new QueryObserver(qc, {
    queryKey: key,
    queryFn: () => {
      fetches += 1;
      return library as unknown as LibraryResponse;
    },
    staleTime: Infinity,
  }).subscribe(() => {});
  let save!: ReturnType<typeof useAudienceSave>;
  function Probe() {
    save = useAudienceSave("@acme/notes", beforeActivate);
    return null;
  }
  render(<Probe />, { queryClient: qc });
  return { save: (steps: readonly SaveStep[]) => save(steps), fetches: () => fetches };
}

describe("useAudienceSave", () => {
  it("writes the steps in order and refreshes the library once", async () => {
    const { save, fetches } = harness();
    await save(STEPS);
    expect(writes.calls).toEqual([
      "PUT /api/packages/{scope}/{name}/org-offer",
      `${REMOVE_SHARE} spc_1`,
      "POST /api/packages/{scope}/{name}/shares spc_2",
      "POST /api/spaces/{id}/packages spc_3",
      "DELETE /api/spaces/{id}/packages/{scope}/{name} spc_4",
    ]);
    expect(fetches()).toBe(1);
  });

  it("leaves an activation `beforeActivate` takes over unwritten", async () => {
    const { save } = harness(async (spaceId) => spaceId === "spc_3");
    await save(STEPS);
    expect(writes.calls).not.toContain("POST /api/spaces/{id}/packages spc_3");
    expect(writes.calls).toContain("DELETE /api/spaces/{id}/packages/{scope}/{name} spc_4");
  });

  it("stops at a refused step with its ApiError, and still refreshes once", async () => {
    writes.refuse.add(REMOVE_SHARE);
    const { save, fetches } = harness();
    await expect(save(STEPS)).rejects.toBeInstanceOf(ApiError);
    expect(writes.calls).toEqual([
      "PUT /api/packages/{scope}/{name}/org-offer",
      `${REMOVE_SHARE} spc_1`,
    ]);
    expect(fetches()).toBe(1);
  });
});
