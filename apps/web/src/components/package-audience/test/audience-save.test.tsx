// SPDX-License-Identifier: Apache-2.0

// `useAudienceSave` against a recording client; an observer keeps the library query active so the
// refresh refetches it.

import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { toast } from "sonner";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { LibraryResponse } from "../../../hooks/use-library.ts";
import type { SaveStep } from "../../../lib/audience-spaces.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../../api/client.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { render } = await import("../../../test/render.tsx");
const { useAudienceSave } = await import("../use-audience-save.ts");
const { default: i18n, i18nReady } = await import("../../../i18n.ts");
await i18nReady;

const STEPS: SaveStep[] = [
  {
    kind: "access",
    access: { all_personal_spaces: true, all_team_spaces: false, space_ids: ["spc_2"] },
  },
  { kind: "space", spaceId: "spc_3", verb: "activate" },
  { kind: "space", spaceId: "spc_4", verb: "deactivate" },
  { kind: "space", spaceId: "spc_5", verb: "remove" },
];

/** Records each write as « METHOD path target »; a call in `refuse` rejects, once. */
const calls: string[] = [];
const refuse = new Set<string>();
let warnings: unknown[] = [];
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
    return Promise.resolve({ data: { warnings }, response: new Response() });
  }) as never),
);
afterEach(() => {
  calls.length = 0;
  refuse.clear();
  warnings = [];
});
afterAll(() => stubs.forEach((stub) => stub.mockRestore()));

function harness(options?: Parameters<typeof useAudienceSave>[1]) {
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
  render(<Probe use={() => (save = useAudienceSave("@acme/notes", options))} />, {
    queryClient: qc,
  });
  return { save: (steps: readonly SaveStep[]) => save.mutateAsync(steps), fetches: () => fetches };
}
function Probe({ use }: { use: () => void }) {
  use();
  return null;
}

const invalidated: string[] = [];
const ACCESS = "PUT /api/packages/{scope}/{name}/access";
const ACTIVATE = "POST /api/spaces/{id}/packages spc_3";
const DEACTIVATE = "DELETE /api/spaces/{id}/packages/{scope}/{name} spc_4";
const WITHDRAW = "DELETE /api/packages/{scope}/{name}/shares/{spaceId} spc_5";

describe("useAudienceSave", () => {
  it("writes the steps in order and refreshes the library once", async () => {
    const { save, fetches } = harness();
    await save(STEPS);
    expect(calls).toEqual([ACCESS, ACTIVATE, DEACTIVATE, WITHDRAW]);
    expect(fetches()).toBe(1);
  });

  it("refreshes the schedules caches, whether the save went through or stopped", async () => {
    await harness().save(STEPS);
    expect(invalidated).toContain("schedules");
    expect(invalidated).toContain("schedule");
    refuse.add(ACCESS);
    const stopped = harness();
    await expect(stopped.save(STEPS)).rejects.toBeInstanceOf(ApiError);
    expect(invalidated).toContain("schedules");
  });

  it("leaves an activation `beforeActivate` takes over unwritten, never asking about a space the access joins", async () => {
    const asked: string[] = [];
    await harness({
      beforeActivate: async (spaceId) => asked.push(spaceId) > 0 && spaceId === "spc_3",
    }).save(STEPS);
    expect(asked).toEqual(["spc_3"]);
    expect(calls).toEqual([ACCESS, DEACTIVATE, WITHDRAW]);
  });

  it("hands over the offer's warnings even when a later step is refused", async () => {
    warnings = [{ package_id: "@acme/gmail" }];
    const heard: unknown[] = [];
    refuse.add("POST /api/spaces/{id}/packages");
    const { save } = harness({ onOffered: (offered) => heard.push(offered) });
    await expect(save(STEPS)).rejects.toBeInstanceOf(ApiError);
    expect(heard).toEqual([
      { offer: { all_personal_spaces: true, all_team_spaces: false }, warnings },
    ]);
  });

  it("toasts once per integration what the spaces the access switched on lack, naming none, and hands only the offer's closure over", async () => {
    const inactive = { field: "integrations.@acme/gmail", code: "integration_not_active" };
    const unoffered = { field: "integrations.@acme/drive", required: false };
    // Two spaces it switched on report the same integration, required in one of them.
    warnings = [
      { ...inactive, required: false },
      { ...inactive, required: true },
      { ...unoffered, code: "integration_not_offered" },
    ];
    const toasted = spyOn(toast, "warning").mockImplementation(() => 0);
    const heard: { warnings: unknown[] }[] = [];
    try {
      await harness({ onOffered: (offered) => heard.push(offered) }).save(STEPS.slice(0, 1));
      expect(toasted.mock.calls.map(([text]) => text)).toEqual([
        i18n.t("settings:catalogue.inactiveRequiredAcross", {
          agent: "@acme/notes",
          integration: "@acme/gmail",
        }),
      ]);
      expect(heard.map((offered) => offered.warnings)).toEqual([[warnings[2]]]);
    } finally {
      toasted.mockRestore();
    }
  });

  it("stops at a refused step with its ApiError, and still refreshes once", async () => {
    refuse.add(ACCESS);
    const { save, fetches } = harness();
    await expect(save(STEPS)).rejects.toBeInstanceOf(ApiError);
    expect(calls).toEqual([ACCESS]);
    expect(fetches()).toBe(1);
  });
});
