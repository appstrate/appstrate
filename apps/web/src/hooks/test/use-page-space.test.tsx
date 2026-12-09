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
const SPACES = [testSpace("spc_a", ["agents:read"]), STUDIO, COFFRE, PERSONAL];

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

  it("falls back to the personal space when the home is not one the page offers", () => {
    const page = pageSpace("/agents/@acme/reporter", {
      detail: reporter({ home_space_id: null, space_ids: ["spc_b", "spc_me"], read_space_ids: [] }),
    });
    expect(page.spaceId).toBe("spc_me");
  });

  it("has no space to act in when neither default is eligible: the reader chooses", () => {
    const page = pageSpace("/agents", { spaces: [STUDIO, COFFRE] });
    expect(page.spaceId).toBeNull();
    expect(page.space).toBeUndefined();
    expect(page.spaces).toHaveLength(2);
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
  const target = (picked: string) => {
    const probe = capture(() => useSpaceAction({ permission: "agents:run" }));
    renderInSpace(<probe.Probe />, {
      overview: true,
      queryClient: memberSpaceClient(SPACES),
      initialEntries: ["/agents"],
      pageSpace: { pathname: "/agents", spaceId: picked },
    });
    return probe.current!;
  };

  it("follows the picked space", () => {
    expect(target("spc_b").target?.id).toBe("spc_b");
    expect(target("spc_c").target?.id).toBe("spc_c");
  });

  it("is greyed where the picked space does not grant it, still offered by the others", () => {
    const action = target("spc_a");
    expect(action).toMatchObject({ offered: true, ready: false });
    expect(action.target).toBeUndefined();
  });
});
