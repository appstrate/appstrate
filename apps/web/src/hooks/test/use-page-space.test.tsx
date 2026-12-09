// SPDX-License-Identifier: Apache-2.0

/**
 * The space a page of « Tous les espaces » acts in: the personal space on a list, a package's
 * home on its page (else the personal one), the reader's pick over both, and the pick tied to the
 * page it was made on. Actions follow it.
 */

import { describe, expect, it } from "bun:test";
import { reporter } from "../../test/agent-detail.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage();

const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../use-packages.ts");
const { usePageSpace } = await import("../use-page-space.ts");
const { useSpaceAction } = await import("../use-space-action.tsx");

const PERSONAL = { ...testSpace("spc_me", ["agents:read", "agents:run"], "Moi"), personal: true };
const STUDIO = testSpace("spc_b", ["agents:read", "agents:run"]);
const COFFRE = testSpace("spc_c", ["agents:read", "agents:run"]);
const ATELIER = {
  ...testSpace("spc_a", ["agents:read"]),
  role: { preset_role: "viewer", name: "viewer" },
};
const SPACES = [ATELIER, STUDIO, COFFRE, PERSONAL];

function capture<T>(useHook: () => T) {
  const box: { current: T | undefined; Probe: () => null } = {
    current: undefined,
    Probe: () => {
      box.current = useHook();
      return null;
    },
  };
  return box;
}

/** The page's space on `url`, `picked` having been picked on `pickedOn`. */
function pageSpace(
  url: string,
  {
    spaces = SPACES,
    detail,
    picked,
    pickedOn = url,
  }: {
    spaces?: readonly unknown[];
    detail?: ReturnType<typeof reporter>;
    picked?: string;
    pickedOn?: string;
  } = {},
) {
  const probe = capture(() => usePageSpace());
  const qc = memberSpaceClient(spaces);
  if (detail) {
    qc.setQueryData(
      packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, "@acme/reporter")
        .queryKey,
      detail,
    );
  }
  renderInSpace(<probe.Probe />, {
    overview: true,
    queryClient: qc,
    initialEntries: [url],
    pageSpace: picked ? { pathname: pickedOn, spaceId: picked } : undefined,
  });
  return probe.current!;
}

describe("usePageSpace", () => {
  it("defaults a list to the reader's personal space", () => {
    const page = pageSpace("/agents");
    expect(page.spaceId).toBe("spc_me");
    expect(page.on).toBe(true);
    expect(page.spaces.map((s) => s.id)).toEqual(["spc_a", "spc_b", "spc_c", "spc_me"]);
  });

  it("defaults a package's page to its home space", () => {
    const page = pageSpace("/agents/@acme/reporter", {
      detail: reporter({ home_space_id: "spc_c" }),
    });
    expect(page.spaceId).toBe("spc_c");
    // Only the spaces holding the package may be acted in.
    expect(page.spaces.map((s) => s.id)).toEqual(["spc_b", "spc_c"]);
  });

  it("takes the reader's pick, on the page it was made on only", () => {
    expect(pageSpace("/agents", { picked: "spc_c" }).spaceId).toBe("spc_c");
    expect(pageSpace("/agents", { picked: "spc_c", pickedOn: "/skills" }).spaceId).toBe("spc_me");
  });

  it("acts in no space out of the mode", () => {
    const probe = capture(() => usePageSpace());
    renderInSpace(<probe.Probe />, {
      overview: false,
      queryClient: memberSpaceClient(SPACES),
      initialEntries: ["/agents"],
    });
    expect(probe.current).toMatchObject({ on: false, spaces: [], spaceId: null });
  });
});

describe("an action in the page's space", () => {
  const target = (
    picked: string,
    { among, readsRoles = false }: { among?: string[]; readsRoles?: boolean } = {},
  ) => {
    const probe = capture(() => useSpaceAction({ permission: "agents:run" }, among));
    const qc = memberSpaceClient(SPACES);
    if (readsRoles) {
      qc.setQueryData(
        ["orgs"],
        [{ id: "org_1", name: "Acme", slug: "acme", role: "member", permissions: ["roles:read"] }],
      );
      qc.setQueryData(["get", "/api/roles", { params: { header: { "X-Org-Id": "org_1" } } }], {
        object: "list",
        data: [
          {
            kind: "preset",
            key: "admin",
            id: null,
            name: "admin",
            permissions: ["agents:read", "agents:run", "agents:write"],
          },
          { kind: "preset", key: "runner", id: null, name: "runner", permissions: ["agents:run"] },
          { kind: "preset", key: "viewer", id: null, name: "viewer", permissions: ["agents:read"] },
        ],
      });
    }
    renderInSpace(<probe.Probe />, {
      overview: true,
      queryClient: qc,
      initialEntries: ["/agents"],
      pageSpace: { pathname: "/agents", spaceId: picked },
    });
    return probe.current!;
  };

  it("follows the picked space", () => {
    expect(target("spc_b").ready).toBe(true);
    expect(target("spc_c").ready).toBe(true);
  });

  it("is greyed where the picked space's role does not grant it, saying so, still offered by the others", () => {
    const action = target("spc_a");
    expect(action).toMatchObject({ offered: true, ready: false });
    // The role refuses in the page's space: its reason names the role, the space and whom to ask.
    expect(action.reason).toBe(
      "Votre rôle (Lecteur) ne permet pas cette action dans Atelier. Demandez à un administrateur de l'espace.",
    );
    expect(target("spc_b").reason).toBeUndefined();
  });

  it("names the lowest preset allowing it where the organization role reads the catalogue", () => {
    expect(target("spc_a", { readsRoles: true }).reason).toBe(
      "Votre rôle (Lecteur) ne permet pas cette action dans Atelier : il faut le rôle Exécutant. Demandez-le à un administrateur de l'espace.",
    );
  });

  it("keeps « Indisponible dans … » for another cause: the object is not in the page's space", () => {
    const action = target("spc_b", { among: ["spc_c"] });
    expect(action).toMatchObject({ offered: true, ready: false });
    expect(action.reason).toBe("Indisponible dans Studio : choisissez un autre espace");
  });
});
