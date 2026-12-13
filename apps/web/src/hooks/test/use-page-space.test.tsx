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

const { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } =
  await import("../../test/space-context.ts");
const { ALL_SPACES, studioPath } = await import("../../lib/addresses.ts");
type StudioRest = import("../../lib/addresses.ts").StudioRest;
const { packageDetailQueryOptions } = await import("../use-packages.ts");
const { usePageSpace } = await import("../use-page-space.ts");
const { useSpaceAction } = await import("../use-space-action.tsx");
const { usePageSpaceDeed } = await import("../../components/space-deed.ts");
const { render } = await import("../../test/render.tsx");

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

const urlOf = (rest: StudioRest) => studioPath({ org: TEST_ORG.slug, space: ALL_SPACES }, rest);

/** The page's space on `rest`, `picked` having been picked on `pickedOn`. */
function pageSpace(
  rest: StudioRest,
  {
    spaces = SPACES,
    detail,
    picked,
    pickedOn = urlOf(rest),
    readSpace = "spc_a",
  }: {
    spaces?: readonly unknown[];
    detail?: ReturnType<typeof reporter>;
    picked?: string;
    pickedOn?: string;
    /** The space the enclosing page reads in (`ReadSpaceProvider`). */
    readSpace?: string;
  } = {},
) {
  const probe = capture(() => usePageSpace());
  const qc = memberSpaceClient(spaces);
  if (detail) {
    qc.setQueryData(
      packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: readSpace }, "@acme/reporter")
        .queryKey,
      detail,
    );
  }
  renderInSpace(<probe.Probe />, {
    spanning: true,
    queryClient: qc,
    rest,
    spaceId: readSpace,
    pageSpace: picked ? { pathname: pickedOn, spaceId: picked } : undefined,
  });
  return probe.current!;
}

describe("usePageSpace", () => {
  it("defaults a list to the reader's personal space", () => {
    const page = pageSpace("agents");
    expect(page.spaceId).toBe("spc_me");
    expect(page.spanning).toBe(true);
    expect(page.spaces.map((s) => s.id)).toEqual(["spc_a", "spc_b", "spc_c", "spc_me"]);
  });

  it("defaults a package's page to the space it reads the package in", () => {
    const page = pageSpace("agents/@acme/reporter", {
      detail: reporter({ home_space_id: "spc_c" }),
      readSpace: "spc_c",
    });
    expect(page.spaceId).toBe("spc_c");
    // Only the spaces holding the package may be acted in.
    expect(page.spaces.map((s) => s.id)).toEqual(["spc_b", "spc_c"]);
  });

  it("acts where the page reads even when that is not the home, never in a space of its own", () => {
    // The home is a space the reader does not reach (`home_space_id: null` on the wire): the read
    // falls to the first space holding the package, and the actions follow it there instead of
    // asking for a space.
    const page = pageSpace("agents/@acme/reporter", {
      detail: reporter({ home_space_id: null }),
      readSpace: "spc_b",
    });
    expect(page.spaceId).toBe("spc_b");
  });

  it("leaves the read space for the personal one only where the reader may not act in it", () => {
    // The page reads in a space whose role admits no package page: the actions go where the route
    // admits them, the personal space, holding the package here.
    const bare = testSpace("spc_x", []);
    const page = pageSpace("agents/@acme/reporter", {
      spaces: [bare, STUDIO, PERSONAL],
      detail: reporter({ space_ids: ["spc_x", "spc_me"], read_space_ids: ["spc_x", "spc_me"] }),
      readSpace: "spc_x",
    });
    expect(page.spaces.map((s) => s.id)).toEqual(["spc_me"]);
    expect(page.spaceId).toBe("spc_me");
  });

  it("takes the reader's pick, on the page it was made on only", () => {
    expect(pageSpace("agents", { picked: "spc_c" }).spaceId).toBe("spc_c");
    expect(pageSpace("agents", { picked: "spc_c", pickedOn: urlOf("skills") }).spaceId).toBe(
      "spc_me",
    );
  });

  it("acts in no space in one space", () => {
    const probe = capture(() => usePageSpace());
    renderInSpace(<probe.Probe />, {
      spanning: false,
      queryClient: memberSpaceClient(SPACES),
      rest: "agents",
    });
    expect(probe.current).toMatchObject({ spanning: false, spaces: [], spaceId: null });
  });
});

/** The catalogue's presets the tests name (`lowestPresetGranting`). */
const CATALOGUE = {
  object: "list",
  data: [
    {
      kind: "preset",
      key: "admin",
      id: null,
      name: "admin",
      permissions: ["agents:read", "agents:run", "agents:write"],
    },
    {
      kind: "preset",
      key: "operator",
      id: null,
      name: "operator",
      permissions: ["agents:read", "agents:run"],
    },
    { kind: "preset", key: "runner", id: null, name: "runner", permissions: ["agents:run"] },
    { kind: "preset", key: "viewer", id: null, name: "viewer", permissions: ["agents:read"] },
  ],
};

/**
 * Renders `useHook` in « Tous les espaces » on the agents list, `picked` being the page's space. The
 * catalogue is cached when `catalogue`; the organization role reads it when `readsRoles`.
 */
function inPageSpace<T>(
  useHook: () => T,
  picked: string,
  { catalogue = false, readsRoles = false }: { catalogue?: boolean; readsRoles?: boolean } = {},
): T {
  const probe = capture(useHook);
  const qc = memberSpaceClient(SPACES);
  qc.setQueryData(
    ["orgs"],
    [
      {
        id: "org_1",
        name: "Acme",
        slug: "acme",
        role: readsRoles ? "member" : "guest",
        permissions: readsRoles ? ["roles:read"] : [],
      },
    ],
  );
  if (catalogue) {
    qc.setQueryData(
      ["get", "/api/roles", { params: { header: { "X-Org-Id": "org_1" } } }],
      CATALOGUE,
    );
  }
  renderInSpace(<probe.Probe />, {
    spanning: true,
    queryClient: qc,
    rest: "agents",
    pageSpace: { pathname: urlOf("agents"), spaceId: picked },
  });
  return probe.current!;
}

describe("an action in the page's space", () => {
  const target = (picked: string, among?: string[], readsRoles = false) =>
    inPageSpace(() => useSpaceAction({ permission: "agents:run" }, among), picked, {
      catalogue: readsRoles,
      readsRoles,
    });

  it("follows the picked space", () => {
    expect(target("spc_b").ready).toBe(true);
    expect(target("spc_c").ready).toBe(true);
  });

  it("is greyed where the picked space's role does not grant it, saying so, still offered by the others", () => {
    const action = target("spc_a");
    expect(action).toMatchObject({ offered: true, ready: false });
    // The role refuses in the page's space: its reason names the role, its space and whom to ask.
    expect(action.reason).toBe(
      "Votre rôle (Lecteur) dans Atelier ne permet pas cette action. Demandez à un administrateur de l'espace.",
    );
    expect(target("spc_b").reason).toBeUndefined();
  });

  it("names the lowest preset allowing it and keeping the role's rights where the organization role reads the catalogue", () => {
    // Exécutant runs agents but does not read them, which Lecteur does: Opérateur keeps both.
    expect(target("spc_a", undefined, true).reason).toBe(
      "Votre rôle (Lecteur) dans Atelier ne permet pas cette action : il faut le rôle Opérateur. Demandez-le à un administrateur de l'espace.",
    );
  });

  it("ignores a cached catalogue where the organization role does not read it (a guest)", () => {
    const reason = inPageSpace(() => useSpaceAction({ permission: "agents:run" }), "spc_a", {
      catalogue: true,
    }).reason;
    expect(reason).toBe(
      "Votre rôle (Lecteur) dans Atelier ne permet pas cette action. Demandez à un administrateur de l'espace.",
    );
  });

  it("cannot act where the address names no space and spans none (outside the Work shell)", () => {
    const probe = capture(() => useSpaceAction({ permission: "agents:run" }));
    render(<probe.Probe />, {
      queryClient: memberSpaceClient(SPACES),
      initialEntries: ["/o/acme/settings/members"],
    });
    expect(probe.current).toMatchObject({ spanning: false, ready: false });
  });

  it("keeps « Indisponible dans … » for another cause: the object is not in the page's space", () => {
    const action = target("spc_b", ["spc_c"]);
    expect(action).toMatchObject({ offered: true, ready: false });
    expect(action.reason).toBe("Indisponible dans Studio : choisissez un autre espace");
  });
});

describe("a deed on the page's space without entering it (`usePageSpaceDeed`)", () => {
  const act = () => {};
  const deed = (
    spaces: readonly (typeof SPACES)[number][],
    picked: string,
    permissions: readonly string[],
    among?: readonly string[],
  ) => inPageSpace(() => usePageSpaceDeed(spaces, act, permissions, among), picked);

  it("blames the role where the page's space lacks the permission the spaces were drawn on", () => {
    expect(deed([STUDIO, COFFRE], "spc_a", ["agents:run"])).toMatchObject({
      offered: true,
      disabled: true,
      reason:
        "Votre rôle (Lecteur) dans Atelier ne permet pas cette action. Demandez à un administrateur de l'espace.",
    });
  });

  it("keeps « Indisponible dans … » where the role holds it and another cause excluded the space", () => {
    expect(deed([COFFRE], "spc_b", ["agents:run"]).reason).toBe(
      "Indisponible dans Studio : choisissez un autre espace",
    );
  });

  it("keeps « Indisponible dans … » where the deed's object is not in the page's space", () => {
    // The object is in Studio and Coffre only: a role in Atelier would not reach it.
    expect(deed([STUDIO, COFFRE], "spc_a", ["agents:run"], ["spc_b", "spc_c"]).reason).toBe(
      "Indisponible dans Atelier : choisissez un autre espace",
    );
  });

  it("CONTROL: names no role without the permission", () => {
    expect(deed([STUDIO, COFFRE], "spc_a", []).reason).toBe(
      "Indisponible dans Atelier : choisissez un autre espace",
    );
  });
});
