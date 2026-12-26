// SPDX-License-Identifier: Apache-2.0

/** Which spaces admit each list spanning spaces, and the rules of « Tous les espaces ». */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage();

const {
  actingSpaces,
  connectionRowConfigures,
  opensInScope,
  grantedInSomeActingSpace,
  grantedForRow,
  grantsInRowSpace,
  isListRow,
  listAdmits,
  listAdmitsOn,
  spanningRouteVerdict,
  allSpacesOffered,
  isSpaceEnterable,
  permissionSetReady,
  rememberedStudioScope,
  spacesWhere,
  studioScopeVerdict,
  workReturnAddress,
} = await import("../space-lists.ts");

const space = (id: string, permissions: string[], access = "member") => ({
  id,
  access,
  permissions,
  shows_studio: true,
});
const SHOWN = { shows_studio: true };
const HIDDEN = { shows_studio: false };
const TWO = [space("spc_a", ["runs:read"]), space("spc_b", ["files:read"])];

describe("allSpacesOffered", () => {
  it("is offered from two spaces admitting at least one list, not necessarily the same", () => {
    expect(allSpacesOffered(TWO)).toBe(true);
  });

  it("is offered to a role without the Studio, whose chat holds « Tous les espaces »", () => {
    const withoutStudio = TWO.map((s) => ({
      ...s,
      shows_studio: false,
    }));
    expect(allSpacesOffered(withoutStudio)).toBe(true);
  });

  it("is not offered from one such space, nor counting a space without a role or a list", () => {
    expect(allSpacesOffered([space("spc_a", ["runs:read"])])).toBe(false);
    expect(
      allSpacesOffered([
        space("spc_a", ["runs:read"]),
        space("spc_closed", ["runs:read"], "none"),
        space("spc_blind", ["chat:read"]),
      ]),
    ).toBe(false);
    expect(allSpacesOffered(undefined)).toBe(false);
  });
});

describe("isSpaceEnterable", () => {
  it("enters on member access only", () => {
    expect(isSpaceEnterable({ access: "member" })).toBe(true);
    // A closed space the caller may ask to join, an orphaned personal space.
    expect(isSpaceEnterable({ access: "none" })).toBe(false);
  });
});

describe("listAdmits", () => {
  const gate =
    (...held: string[]) =>
    (permission: string) =>
      held.includes(permission);

  it("admits a list where the permissions of its route hold", () => {
    expect(listAdmits("runs")(gate("runs:read-all"))).toBe(true);
    // An agent is seen by a runner too (`packageSightPermissions("agent")`).
    expect(listAdmits("agents")(gate("agents:run"))).toBe(true);
    expect(listAdmits("skills")(gate("skills:read"))).toBe(true);
    expect(listAdmits("integrations")(gate("integrations:read"))).toBe(true);
    expect(listAdmits("skills")(gate("agents:read", "integrations:read"))).toBe(false);
  });

  it("judges the data alone: a space hiding the Studio admits the list for the chat, not for the Studio", () => {
    const withoutStudio = (permission: string) => permission === "runs:read-all";
    expect(listAdmits("runs")(withoutStudio)).toBe(true);
    expect(listAdmitsOn("runs", "chat")(withoutStudio, HIDDEN)).toBe(true);
    expect(listAdmitsOn("runs", "studio")(withoutStudio, HIDDEN)).toBe(false);
    expect(listAdmitsOn("runs", "studio")(withoutStudio, SHOWN)).toBe(true);
  });

  it("judges each space by its own set, through spacesWhere", () => {
    expect(spacesWhere(TWO, listAdmits("files")).map((s) => s.id)).toEqual(["spc_b"]);
    expect(spacesWhere(TWO, listAdmits("schedules"))).toEqual([]);
    expect(
      spacesWhere([space("spc_c", ["schedules:read"], "none")], listAdmits("schedules")),
    ).toEqual([]);
  });
});

describe("isListRow", () => {
  it("is a row of a list spanning spaces, never the list, a creation or a page of no space", () => {
    for (const path of [
      "/o/:org/s/:space/runs",
      "/o/:org/s/:space/agents",
      "/o/:org/s/:space/integrations/new/mcp",
      "/o/:org/s/:space/notifications/:id",
      "/o/:org/s/:space/dashboard",
      "/o/:org/catalogue/:type",
    ] as const) {
      expect({ path, row: isListRow(path) }).toEqual({ path, row: false });
    }
    for (const path of [
      "/o/:org/s/:space/agents/:scope/:name",
      "/o/:org/s/:space/agents/:scope/:name/runs/:runId",
      "/o/:org/s/:space/runs/conversations/:conversationId",
      "/o/:org/s/:space/schedules/:id",
      "/o/:org/s/:space/files/:fileId",
      "/o/:org/s/:space/integrations/:scope/:name",
    ] as const) {
      expect({ path, row: isListRow(path) }).toEqual({ path, row: true });
    }
    expect(isListRow(undefined)).toBe(false);
  });
});

describe("spanningRouteVerdict", () => {
  it("opens a list where some space admits it under « Tous les espaces », and says nothing of other routes", () => {
    expect(spanningRouteVerdict("/o/:org/s/:space/files", TWO, true)).toBe("granted");
    expect(spanningRouteVerdict("/o/:org/s/:space/schedules", TWO, true)).toBe("denied");
    expect(spanningRouteVerdict("/o/:org/s/:space/agents", TWO, true)).toBe("denied");
    expect(
      spanningRouteVerdict(
        "/o/:org/s/:space/agents",
        [...TWO, space("spc_c", ["agents:run"])],
        true,
      ),
    ).toBe("granted");
    expect(spanningRouteVerdict("/o/:org/s/:space/dashboard", TWO, true)).toBeUndefined();
    expect(
      spanningRouteVerdict("/o/:org/s/:space/integrations/new/mcp", TWO, true),
    ).toBeUndefined();
  });

  it("opens a list's row where some space admits the row's own route, not the hidden space", () => {
    const spaces = [space("spc_a", ["runs:read"]), space("spc_b", ["schedules:read"])];
    expect(spanningRouteVerdict("/o/:org/s/:space/schedules/:id", spaces, true)).toBe("granted");
    expect(
      spanningRouteVerdict("/o/:org/s/:space/agents/:scope/:name/runs/:runId", spaces, true),
    ).toBe("granted");
    expect(spanningRouteVerdict("/o/:org/s/:space/integrations/:scope/:name", spaces, true)).toBe(
      "denied",
    );
    const runner = [...spaces, space("spc_c", ["agents:run"])];
    expect(spanningRouteVerdict("/o/:org/s/:space/agents/:scope/:name", runner, true)).toBe(
      "granted",
    );
    // An `open` row is its own declaration's.
    expect(spanningRouteVerdict("/o/:org/s/:space/files/:fileId", spaces, true)).toBeUndefined();
  });

  it("leaves a row to the working space outside « Tous les espaces »", () => {
    expect(spanningRouteVerdict("/o/:org/s/:space/schedules/:id", TWO, false)).toBeUndefined();
  });

  it("opens a package's page where some space reads its content, in a space too", () => {
    const spaces = [space("spc_a", ["runs:read"]), space("spc_b", ["skills:read"])];
    expect(spanningRouteVerdict("/o/:org/s/:space/skills/:scope/:name", spaces, false)).toBe(
      "granted",
    );
    expect(spanningRouteVerdict("/o/:org/s/:space/integrations/:scope/:name", spaces, false)).toBe(
      "denied",
    );
    expect(opensInScope("/o/:org/s/:space/skills/:scope/:name", spaces, "spc_a")).toBe(true);
    // CONTROL: the list stays the working space's.
    expect(opensInScope("/o/:org/s/:space/skills", spaces, "spc_a")).toBe(false);
  });

  it("opens the reader's assistant from a space where they only read the chat", () => {
    const spaces = [space("spc_team", ["chat:read"]), space("spc_me", ["chat:read", "chat:write"])];
    expect(spanningRouteVerdict("/o/:org/s/:space/assistant", spaces, false)).toBe("granted");
    expect(spanningRouteVerdict("/o/:org/s/:space/assistant", spaces.slice(0, 1), false)).toBe(
      "denied",
    );
  });

  it("leaves a list to the working space outside « Tous les espaces »", () => {
    expect(spanningRouteVerdict("/o/:org/s/:space/files", TWO, false)).toBeUndefined();
  });

  it("says nothing before the space listing has answered", () => {
    expect(spanningRouteVerdict("/o/:org/s/:space/chat", undefined, true)).toBeUndefined();
    expect(spanningRouteVerdict("/o/:org/s/:space/files", undefined, true)).toBeUndefined();
  });
});

describe("spanningRouteVerdict on the chat", () => {
  const spaces = [space("spc_a", ["runs:read"]), space("spc_b", ["chat:read"])];

  it("opens the chat under « Tous les espaces » where some space admits it", () => {
    expect(spanningRouteVerdict("/o/:org/s/:space/chat", spaces, true)).toBe("granted");
    expect(spanningRouteVerdict("/o/:org/s/:space/chat/:conversationId", spaces, true)).toBe(
      "granted",
    );
  });

  it("leaves it to the space the address names outside « Tous les espaces »", () => {
    expect(spanningRouteVerdict("/o/:org/s/:space/chat", spaces, false)).toBeUndefined();
    expect(
      spanningRouteVerdict("/o/:org/s/:space/chat/:conversationId", spaces, false),
    ).toBeUndefined();
  });

  it("refuses it under « Tous les espaces » where no space admits it", () => {
    expect(spanningRouteVerdict("/o/:org/s/:space/chat", TWO, true)).toBe("denied");
    expect(
      spanningRouteVerdict(
        "/o/:org/s/:space/chat",
        [space("spc_closed", ["chat:read"], "none")],
        true,
      ),
    ).toBe("denied");
  });
});

describe("grantedInSomeActingSpace", () => {
  const acting = ["chat:write", "chat:read", "mcp:read"];
  const spaces = [
    // The working space may read files but is no place the chat acts.
    space("spc_a", ["chat:read", "files:read"]),
    space("spc_b", [...acting, "skills:read"]),
  ];

  it("judges a permission in the spaces where the chat may act, not in the others", () => {
    expect(grantedInSomeActingSpace(spaces, "skills:read")).toBe(true);
    expect(grantedInSomeActingSpace(spaces, "files:read")).toBe(false);
    expect(grantedInSomeActingSpace(spaces, "chat:write")).toBe(true);
  });

  it("holds nothing while the listing loads", () => {
    expect(grantedInSomeActingSpace(undefined, "chat:write")).toBe(false);
  });

  it("holds nothing where the acting set is incomplete", () => {
    expect(
      grantedInSomeActingSpace([space("spc_c", ["chat:write", "chat:read"])], "chat:read"),
    ).toBe(false);
  });
});

describe("actingSpaces", () => {
  const spaces = [
    space("spc_a", ["chat:read", "chat:write", "mcp:read"]),
    space("spc_viewer", ["chat:read", "mcp:read"]),
  ];

  it("keeps the spaces holding the whole acting triple", () => {
    expect(actingSpaces(spaces).map((s) => s.id)).toEqual(["spc_a"]);
  });
});

describe("spacesWhere", () => {
  const spaces = [
    space("spc_a", ["agents:write"]),
    space("spc_b", ["agents:read"]),
    space("spc_closed", ["agents:write"], "none"),
  ];
  const writes = (can: (permission: string) => boolean) => can("agents:write");

  it("keeps the spaces held with a role whose grants admit the action", () => {
    expect(spacesWhere(spaces, writes).map((s) => s.id)).toEqual(["spc_a"]);
  });

  it("holds nothing before the listing answers", () => {
    expect(spacesWhere(undefined, writes)).toEqual([]);
  });
});

describe("grantsInRowSpace", () => {
  const spaces = [
    space("spc_a", ["files:read"]),
    space("spc_b", ["agents:run"]),
    space("spc_closed", ["agents:run"], "none"),
  ];
  const working = (permission: string) => permission === "files:read";
  const grants = (rowSpaceId: string | undefined) =>
    grantsInRowSpace(rowSpaceId, "spc_a", working, spaces, "agents:run");

  it("judges a row of another space by that space's grants, not the working space's", () => {
    expect(grants("spc_b")).toBe(true);
  });

  it("judges a row of the working space, or of no space, by the working space's gate", () => {
    expect(grants("spc_a")).toBe(false);
    expect(grants(undefined)).toBe(false);
  });

  it("grants nothing in a space held without a role, or not listed", () => {
    expect(grants("spc_closed")).toBe(false);
    expect(grants("spc_gone")).toBe(false);
  });

  it("does not add a missing grant to the row's space", () => {
    expect(grantsInRowSpace("spc_b", "spc_a", working, spaces, "x:y")).toBe(false);
  });
});

describe("grantedForRow", () => {
  const spaces = [
    space("spc_a", ["integrations:configure"]),
    space("spc_b", []),
    space("spc_closed", ["integrations:configure"], "none"),
  ];

  it("judges a row of one space in that space, never the working one", () => {
    expect(grantedForRow(spaces, "spc_a", "integrations:configure")).toBe(true);
    expect(grantedForRow(spaces, "spc_b", "integrations:configure")).toBe(false);
    // A space held with no role grants nothing.
    expect(grantedForRow(spaces, "spc_closed", "integrations:configure")).toBe(false);
  });

  it("judges an org-wide row in any space held with a role, org-level grants included", () => {
    expect(grantedForRow(spaces, null, "integrations:configure")).toBe(true);
    expect(grantedForRow([space("spc_b", [])], null, "integrations:configure")).toBe(false);
    expect(grantedForRow(undefined, null, "integrations:configure")).toBe(false);
  });
});

const CONNECTION_SPACES = [
  space("spc_a", ["integrations:read"]),
  space("spc_b", ["integrations:read", "integrations:configure"]),
];
const connectionRow = (spaceId: string | null) => ({
  space: spaceId ? { id: spaceId, name: spaceId } : null,
});

describe("connectionRowConfigures (Compte › Mes connexions)", () => {
  it("follows the row's own space in its organization's listing", () => {
    expect(connectionRowConfigures(connectionRow("spc_b"), CONNECTION_SPACES)).toBe(true);
    expect(connectionRowConfigures(connectionRow("spc_a"), CONNECTION_SPACES)).toBe(false);
  });

  it("is any reached space's grant for an org-wide row", () => {
    expect(connectionRowConfigures(connectionRow(null), CONNECTION_SPACES)).toBe(true);
  });

  it("is refused while the row's organization has not listed its spaces", () => {
    expect(connectionRowConfigures(connectionRow("spc_b"), undefined)).toBe(false);
    expect(connectionRowConfigures(connectionRow(null), undefined)).toBe(false);
  });
});

describe("opensInScope", () => {
  const studio = (id: string, permissions: string[], shows_studio = true) => ({
    ...space(id, permissions),
    shows_studio,
  });
  const spaces = [studio("spc_a", []), studio("spc_b", ["integrations:read"])];

  it("judges a named space by its own grants", () => {
    expect(opensInScope("/o/:org/s/:space/integrations", spaces, "spc_b")).toBe(true);
    expect(opensInScope("/o/:org/s/:space/integrations", spaces, "spc_a")).toBe(false);
  });

  it("opens « Tous les espaces » where some space admits it", () => {
    expect(opensInScope("/o/:org/s/:space/integrations", spaces, null)).toBe(true);
    expect(opensInScope("/o/:org/s/:space/integrations", [studio("spc_a", [])], null)).toBe(false);
  });

  it("asks the Studio of the space, and refuses an unlisted organization", () => {
    const hidden = [studio("spc_b", ["integrations:read"], false)];
    expect(opensInScope("/o/:org/s/:space/integrations", hidden, "spc_b")).toBe(false);
    expect(opensInScope("/o/:org/s/:space/integrations", undefined, null)).toBe(false);
  });
});

describe("isSpaceEnterable", () => {
  it("is every space held with a role, whatever it grants: what the bell lists and marks read", () => {
    const spaces = [
      space("spc_a", ["runs:read"]),
      space("spc_blind", []),
      space("spc_closed", ["runs:read"], "none"),
    ];
    expect(spaces.filter(isSpaceEnterable).map((s) => s.id)).toEqual(["spc_a", "spc_blind"]);
  });
});

describe("studioScopeVerdict", () => {
  const listed = [space("spc_a", []), space("spc_closed", [], "none")];

  it("accepts « Tous les espaces » whatever the listing", () => {
    expect(studioScopeVerdict("all", undefined, false)).toBe("accepted");
  });

  it("accepts a space the listing shows enterable, refuses one it does not", () => {
    expect(studioScopeVerdict("spc_a", listed, false)).toBe("accepted");
    expect(studioScopeVerdict("spc_closed", listed, false)).toBe("refused");
    expect(studioScopeVerdict("spc_unknown", listed, false)).toBe("refused");
  });

  it("waits for the listing, refuses when it failed or the segment is not a scope", () => {
    expect(studioScopeVerdict("spc_a", undefined, false)).toBe("pending");
    expect(studioScopeVerdict("spc_a", undefined, true)).toBe("refused");
    expect(studioScopeVerdict(null, listed, false)).toBe("refused");
  });
});

describe("workReturnAddress", () => {
  const listed = [space("spc_a", []), space("spc_closed", [], "none")];
  const returnOf = (segment: "all" | `spc_${string}` | null, spaces = listed) =>
    workReturnAddress(studioScopeVerdict(segment, spaces, false), "/o/acme/s/x/runs");

  it("keeps a Work address the scope gate accepts", () => {
    expect(returnOf("spc_a")).toBe("/o/acme/s/x/runs");
    expect(returnOf("all")).toBe("/o/acme/s/x/runs");
  });

  it("never keeps one it refuses or has not judged yet", () => {
    expect(returnOf("spc_closed")).toBeNull();
    expect(returnOf("spc_unknown")).toBeNull();
    expect(returnOf(null)).toBeNull();
    expect(workReturnAddress(studioScopeVerdict("spc_a", undefined, false), "/x")).toBeNull();
  });
});

describe("rememberedStudioScope", () => {
  const listed = [space("spc_a", []), space("spc_closed", [], "none")];

  it("opens the remembered scope while the scope gate accepts it", () => {
    expect(rememberedStudioScope("spc_a", listed, false)).toBe("spc_a");
    expect(rememberedStudioScope("all", undefined, false)).toBe("all");
  });

  it("opens « Tous les espaces » for a space the gate refuses, and without a remembered scope", () => {
    expect(rememberedStudioScope("spc_gone", listed, false)).toBe("all");
    expect(rememberedStudioScope("spc_closed", listed, false)).toBe("all");
    expect(rememberedStudioScope("spc_a", undefined, true)).toBe("all");
    expect(rememberedStudioScope(null, listed, false)).toBe("all");
  });

  it("keeps a space the listing has not judged yet", () => {
    expect(rememberedStudioScope("spc_a", undefined, false)).toBe("spc_a");
  });
});

describe("permissionSetReady", () => {
  it("answers for a space the answered listing does not show: refused, never a wait", () => {
    // `/o/acme/s/spc_gone/agents`: the listing answered without `spc_gone`.
    expect(permissionSetReady({ orgKnown: true, readsInSpace: true, listingLoading: false })).toBe(
      true,
    );
  });

  it("waits for the organization, and for the listing's first answer where the page reads in a space", () => {
    expect(
      permissionSetReady({ orgKnown: false, readsInSpace: false, listingLoading: false }),
    ).toBe(false);
    expect(permissionSetReady({ orgKnown: true, readsInSpace: true, listingLoading: true })).toBe(
      false,
    );
    expect(permissionSetReady({ orgKnown: true, readsInSpace: false, listingLoading: true })).toBe(
      true,
    );
  });
});
