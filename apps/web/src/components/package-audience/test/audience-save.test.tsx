// SPDX-License-Identifier: Apache-2.0

/**
 * The dialog's submit loop against a fake server: a save plans from the cached library
 * (`audiencePlan`), writes its steps (`useAudienceSave`), and refreshes the library once, failed or
 * not; saving again after a refusal sends only what is left. No DOM: a probe captures the hook,
 * and an observer keeps the library query active so the refresh refetches it.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { LibraryPackageItem, LibraryResponse, OrgOffer } from "../../../hooks/use-library.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { client } = await import("../../../api/client.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { render } = await import("../../../test/render.tsx");
const { audiencePlan } = await import("../../../lib/audience-spaces.ts");
const { useAudienceSave } = await import("../use-audience-save.ts");

const ID = "@acme/notes";
const TEAM_SPACES = ["spc_on", "spc_off", "spc_new"];
const ADMINS: OrgOffer = { personal_spaces: "admins", all_team_spaces: false };
type Placement = LibraryPackageItem["placements"][number];

/**
 * What the server holds, and how each write changes it (the routes' documented behaviour): while
 * `all_team_spaces` holds, the library lists every team space as a placement of the offer, row or
 * not; leaving it, by a `PUT` or a withdrawal, makes every team space an explicit `shared`
 * placement that keeps its state, a space without a row becoming an active one.
 */
function fakeServer() {
  const state = {
    offer: { personal_spaces: "admins", all_team_spaces: true } as OrgOffer | null,
    rows: new Map<string, Pick<Placement, "via" | "state">>([
      ["spc_on", { via: "organization", state: "active" }],
      ["spc_off", { via: "organization", state: "inactive" }],
    ]),
    refuse: new Set<string>(),
    calls: [] as string[],
  };
  const library = (): LibraryResponse => {
    const row: LibraryPackageItem = {
      id: ID,
      type: "skill",
      source: "local",
      name: "Notes",
      description: "",
      home_space_id: "spc_home",
      home_writable: true,
      home_deletable: true,
      home_shareable: true,
      org_offer: state.offer,
      org_offerable: true,
      active_by_default: false,
      activation: TEAM_SPACES.map((spaceId) => ({
        spaceId,
        activate: "allowed",
        deactivate: "allowed",
      })),
      placements: TEAM_SPACES.flatMap((space_id) => {
        const entry =
          state.rows.get(space_id) ??
          (state.offer?.all_team_spaces ? { via: "organization", state: "active" } : null);
        return entry ? [{ space_id, ...entry, shared_by: null }] : [];
      }),
    };
    return {
      spaces: TEAM_SPACES.map((id) => ({ id, name: id, isDefault: false })),
      packages: { agent: [], skill: [row], integration: [] },
    } as unknown as LibraryResponse;
  };
  /** Leaving `all_team_spaces`: every team space but the home keeps its placement as its own. */
  const keepTeamSpaces = () => {
    for (const spaceId of TEAM_SPACES) {
      const entry = state.rows.get(spaceId);
      state.rows.set(spaceId, { via: "shared", state: entry?.state ?? "active" });
    }
  };
  const write = (call: string, apply: () => void) => {
    state.calls.push(call);
    if (state.refuse.delete(call)) {
      return Promise.reject(new ApiError("forbidden", "refused", 403));
    }
    apply();
    return Promise.resolve({ data: { warnings: [] }, response: new Response() });
  };
  const target = (init: unknown) =>
    (init as { params: { path: { spaceId?: string; id?: string } } }).params.path;
  return {
    state,
    library,
    stubs: [
      spyOn(client, "PUT").mockImplementation(((_path: string, init: { body: OrgOffer }) =>
        write("PUT offer", () => {
          if (state.offer?.all_team_spaces && !init.body.all_team_spaces) keepTeamSpaces();
          state.offer = init.body;
        })) as never),
      spyOn(client, "POST").mockImplementation(((path: string, init: unknown) => {
        const spaceId = (init as { body: { spaceId?: string } }).body.spaceId ?? target(init).id!;
        return write(`POST ${path.endsWith("/shares") ? "share" : "activate"} ${spaceId}`, () =>
          state.rows.set(spaceId, { via: "shared", state: "active" }),
        );
      }) as never),
      spyOn(client, "DELETE").mockImplementation(((path: string, init: unknown) => {
        const { spaceId, id } = target(init);
        if (path.endsWith("/org-offer")) {
          return write("DELETE offer", () => {
            if (state.offer?.all_team_spaces) keepTeamSpaces();
            state.offer = null;
          });
        }
        if (spaceId) return write(`DELETE share ${spaceId}`, () => state.rows.delete(spaceId));
        return write(`DELETE activate ${id}`, () =>
          state.rows.set(id!, { ...state.rows.get(id!)!, state: "inactive" }),
        );
      }) as never),
    ],
  };
}

let server: ReturnType<typeof fakeServer>;
beforeEach(() => {
  server = fakeServer();
});
afterEach(() => {
  for (const stub of server.stubs) stub.mockRestore();
});

function harness(removals: ReadonlySet<string> = new Set()) {
  const qc = new QueryClient();
  const key = ["get", "/api/library", {}];
  let fetches = 0;
  qc.setQueryData(key, server.library());
  const observer = new QueryObserver(qc, {
    queryKey: key,
    queryFn: () => {
      fetches += 1;
      return server.library();
    },
    staleTime: Infinity,
  });
  observer.subscribe(() => {});
  let save!: ReturnType<typeof useAudienceSave>;
  function Probe() {
    save = useAudienceSave(ID);
    return null;
  }
  render(<Probe />, { queryClient: qc });
  /** One press of « Enregistrer »: plan from the cache, write, refresh. */
  const submit = () => {
    const library = qc.getQueryData<LibraryResponse>(key)!;
    const spaces = library.spaces.map((space) => ({
      ...space,
      icon: null,
      color: null,
      member: true,
    }));
    const plan = audiencePlan(library.packages.skill[0]!, spaces, {
      choice: ADMINS,
      ticks: { spc_new: true },
      removals,
      workingSpaceId: null,
    });
    return save(plan.steps);
  };
  return { submit, fetches: () => fetches };
}

describe("« Qui peut utiliser » — submit, refusal, submit again", () => {
  it("sends the offer and the removal once each, across a refused save", async () => {
    server.state.refuse.add("DELETE share spc_off");
    const { submit, fetches } = harness(new Set(["spc_off"]));

    await expect(submit()).rejects.toBeInstanceOf(ApiError);
    expect(server.state.calls).toEqual(["PUT offer", "DELETE share spc_off"]);
    // The offer kept every team space, the switched-off one still off, the unlisted one on.
    expect(server.state.rows.get("spc_off")).toEqual({ via: "shared", state: "inactive" });
    expect(server.state.rows.get("spc_new")).toEqual({ via: "shared", state: "active" });

    expect(fetches()).toBe(1);

    await submit();
    // One refresh per save, not one per write.
    expect(fetches()).toBe(2);
    expect(server.state.calls).toEqual([
      "PUT offer",
      "DELETE share spc_off",
      "DELETE share spc_off",
    ]);
    expect(Object.fromEntries(server.state.rows)).toEqual({
      spc_on: { via: "shared", state: "active" },
      spc_new: { via: "shared", state: "active" },
    });
  });

  it("never switches on the space the offer kept off when the offer itself was refused", async () => {
    server.state.refuse.add("PUT offer");
    const { submit } = harness();
    await expect(submit()).rejects.toBeInstanceOf(ApiError);
    await submit();
    expect(server.state.calls).toEqual(["PUT offer", "PUT offer"]);
    expect(server.state.rows.get("spc_off")).toEqual({ via: "shared", state: "inactive" });
    expect(server.state.rows.get("spc_new")).toEqual({ via: "shared", state: "active" });
  });
});
