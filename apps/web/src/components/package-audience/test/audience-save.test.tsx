// SPDX-License-Identifier: Apache-2.0

// `useAudienceSave` against a recording client; an observer keeps the library query active so the
// refresh refetches it.

import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { toast } from "sonner";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { LibraryPackageItem, LibraryResponse } from "../../../hooks/use-library.ts";
import type { SaveStep } from "../../../lib/audience-spaces.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../../api/client.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { render } = await import("../../../test/render.tsx");
const { useAudienceSave } = await import("../use-audience-save.ts");
const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { libraryItem } = await import("../../../test/library-item.ts");
await i18nReady;

const STEPS: SaveStep[] = [
  {
    kind: "access",
    access: { all_team_spaces: false, space_ids: ["spc_2"] },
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

type Options = Omit<Parameters<typeof useAudienceSave>[1], "row" | "reload">;
const BEFORE = libraryItem({ home_space_id: "spc_1" });
const AFTER = libraryItem({ home_space_id: "spc_9" });

function harness(options: Options = {}) {
  const qc = new QueryClient();
  invalidated.length = 0;
  const invalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = (filters?: { queryKey?: readonly unknown[] }) => {
    // A typed-client key is named by its path, a pinned one by its first segment.
    const [head, path] = filters?.queryKey ?? [];
    if (head) invalidated.push((head === "get" ? path : head) as string);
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
  const planned: LibraryPackageItem[] = [];
  const reload = async () => AFTER;
  render(
    <Probe
      use={() => (save = useAudienceSave("@acme/notes", { row: BEFORE, reload, ...options }))}
    />,
    { queryClient: qc },
  );
  return {
    save: (steps: readonly SaveStep[], move?: { spaceId: string; keep: boolean }) =>
      save.mutateAsync({
        move,
        plan: (row) => {
          planned.push(row);
          return steps;
        },
      }),
    fetches: () => fetches,
    planned,
  };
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
const MOVE = "PUT /api/packages/{scope}/{name}/home";
/** Stale only once a move is written: the space it leaves may lose the package. */
const SPACE_LISTING = "/api/spaces/{id}/packages";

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

  it("asks `beforeActivate` about each activation step, and leaves unwritten the one it takes over", async () => {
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
    expect(heard).toEqual([{ offer: { all_team_spaces: false }, warnings }]);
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

  it("moves the owner first, then plans the rest on the row read again", async () => {
    let heard = 0;
    const { save, planned } = harness({ onMoved: () => heard++ });
    await save(STEPS, { spaceId: "spc_9", keep: true });
    expect(calls).toEqual([MOVE, ACCESS, ACTIVATE, DEACTIVATE, WITHDRAW]);
    expect(planned).toEqual([AFTER]);
    expect(heard).toBe(1);
  });

  it("plans on the row « Accès » reads without a move", async () => {
    const { save, planned } = harness();
    await save(STEPS.slice(0, 1));
    expect(planned).toEqual([BEFORE]);
  });

  it("writes nothing after a refused move, and hears no move", async () => {
    refuse.add(MOVE);
    let heard = 0;
    const { save, planned } = harness({ onMoved: () => heard++ });
    await expect(save(STEPS, { spaceId: "spc_9", keep: false })).rejects.toBeInstanceOf(ApiError);
    expect(calls).toEqual([MOVE]);
    expect([planned.length, heard]).toEqual([0, 0]);
    expect(invalidated).not.toContain(SPACE_LISTING);
  });

  it("keeps a written move heard when the access after it is refused", async () => {
    refuse.add(ACCESS);
    let heard = 0;
    const { save } = harness({ onMoved: () => heard++ });
    await expect(save(STEPS, { spaceId: "spc_9", keep: true })).rejects.toBeInstanceOf(ApiError);
    expect(calls).toEqual([MOVE, ACCESS]);
    expect(heard).toBe(1);
    expect(invalidated).toContain(SPACE_LISTING);
  });
});
