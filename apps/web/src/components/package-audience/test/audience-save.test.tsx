// SPDX-License-Identifier: Apache-2.0

// `useAudienceSave` against a recording client; an observer keeps the library query active so the
// refresh refetches it.

import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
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

/** Records each write as « METHOD path target »; a call in `refuse` rejects, once. */
const calls: string[] = [];
const refuse = new Set<string>();
const stubs = (["PUT", "POST", "DELETE"] as const).map((method) =>
  spyOn(client, method).mockImplementation(((path: string, init: unknown) => {
    const { params, body } = init as {
      params: { path: Record<string, string> };
      body?: { spaceId?: string };
    };
    const target = body?.spaceId ?? params.path.spaceId ?? params.path.id;
    calls.push([method, path, target].filter(Boolean).join(" "));
    if (refuse.delete(`${method} ${path}`))
      return Promise.reject(new ApiError("forbidden", "refused", 403));
    return Promise.resolve({ data: { warnings: [] }, response: new Response() });
  }) as never),
);
afterEach(() => {
  calls.length = 0;
  refuse.clear();
});
afterAll(() => stubs.forEach((stub) => stub.mockRestore()));

function harness(beforeActivate?: (spaceId: string) => Promise<boolean>) {
  const qc = new QueryClient();
  invalidated.length = 0;
  const invalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = (filters?: { queryKey?: readonly unknown[] }) => {
    if (filters?.queryKey) invalidated.push(filters.queryKey[0] as string);
    return invalidate(filters);
  };
  const key = ["get", "/api/library", {}];
  const library = { spaces: [], packages: { agent: [], skill: [], integration: [] } };
  let fetches = 0;
  qc.setQueryData(key, library);
  new QueryObserver(qc, {
    queryKey: key,
    queryFn: () => ++fetches && (library as unknown as LibraryResponse),
    staleTime: Infinity,
  }).subscribe(() => {});
  let save!: ReturnType<typeof useAudienceSave>;
  render(<Probe use={() => (save = useAudienceSave("@acme/notes", beforeActivate))} />, {
    queryClient: qc,
  });
  return { save: (steps: readonly SaveStep[]) => save.mutateAsync(steps), fetches: () => fetches };
}
function Probe({ use }: { use: () => void }) {
  use();
  return null;
}

const invalidated: string[] = [];
const OFFER = "PUT /api/packages/{scope}/{name}/org-offer";
const ACTIVATE = "POST /api/spaces/{id}/packages spc_3";
const DEACTIVATE = "DELETE /api/spaces/{id}/packages/{scope}/{name} spc_4";

describe("useAudienceSave", () => {
  it("writes the steps in order and refreshes the library once", async () => {
    const { save, fetches } = harness();
    await save(STEPS);
    expect(calls).toEqual([
      OFFER,
      `${REMOVE_SHARE} spc_1`,
      "POST /api/packages/{scope}/{name}/shares spc_2",
      ACTIVATE,
      DEACTIVATE,
    ]);
    expect(fetches()).toBe(1);
  });

  it("refreshes the schedules caches, whether the save went through or stopped", async () => {
    await harness().save(STEPS);
    expect(invalidated).toContain("schedules");
    expect(invalidated).toContain("schedule");
    refuse.add(REMOVE_SHARE);
    const stopped = harness();
    await expect(stopped.save(STEPS)).rejects.toBeInstanceOf(ApiError);
    expect(invalidated).toContain("schedules");
  });

  it("leaves an activation `beforeActivate` takes over unwritten", async () => {
    await harness(async (spaceId) => spaceId === "spc_3").save(STEPS);
    expect(calls).not.toContain(ACTIVATE);
    expect(calls).toContain(DEACTIVATE);
  });

  it("stops at a refused step with its ApiError, and still refreshes once", async () => {
    refuse.add(REMOVE_SHARE);
    const { save, fetches } = harness();
    await expect(save(STEPS)).rejects.toBeInstanceOf(ApiError);
    expect(calls).toEqual([OFFER, `${REMOVE_SHARE} spc_1`]);
    expect(fetches()).toBe(1);
  });
});
