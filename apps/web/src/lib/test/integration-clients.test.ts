// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { IntegrationClient } from "../../hooks/use-integrations";
import {
  INHERIT_ORG_DEFAULT,
  WHOLE_ORGANIZATION_ACCESS,
  accessNarrows,
  clientReachSummary,
  clientSpaceRow,
  storedClientSpaceIds,
  adoptableSystemClientRefs,
  clientAccessOf,
  clientAccessRequests,
  clientDisplayName,
  clientRows,
  defaultBadges,
  defaultClient,
  inheritRefused,
  inheritedOrgDefaultName,
  initialClientOrigin,
  integrationClientModalRef,
  integrationClientModalValue,
  lockedOrgDefaultRef,
  oauthClientCreateBody,
  oauthClientFormState,
  orgDefaultChoices,
  normalizeClientAccess,
  reachesEverySpace,
  spaceDefaultBody,
  spaceDefaultChoices,
  spaceDefaultValue,
  type ClientAccess,
  type ClientAxes,
  type OAuthClientFormInput,
} from "../integration-clients";

/** Creation dates interleaving the two lists; any other ref was created first. */
const CREATED: Record<string, string> = {
  every_a: "2026-01-01T00:00:01.000Z",
  here_1: "2026-01-01T00:00:02.000Z",
  every_b: "2026-01-01T00:00:03.000Z",
  here_2: "2026-01-01T00:00:04.000Z",
};

/** A client homed in `spc_home` reaching nothing else, unless `over` widens it. */
function client(
  ref: string,
  over: Partial<IntegrationClient> = {},
  spaceIds?: string[],
): IntegrationClient {
  return {
    client_ref: ref,
    home_space_id: "spc_home",
    personal_spaces: "none",
    all_team_spaces: false,
    space_ids: [],
    actions: { edit: true, delete: true, manage_access: true },
    client_id: `${ref}.apps.example.com`,
    client_id_fingerprint: null,
    last_refresh_error: null,
    last_refresh_error_at: null,
    auto_provisioned: false,
    has_client_secret: true,
    token_endpoint_auth_method: null,
    redirect_uri: null,
    system_client_ref: null,
    available: true,
    connection_count: 0,
    ...(spaceIds ? { default_in_space_ids: spaceIds } : {}),
    createdAt: CREATED[ref] ?? "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

/** A client reaching every space of the organization, present and future. */
function everywhere(ref: string, over: Partial<IntegrationClient> = {}, spaceIds?: string[]) {
  return client(ref, { personal_spaces: "all", all_team_spaces: true, ...over }, spaceIds);
}

/** The list envelope's two fields; with `inherited` the space follows the org default `ref`. */
function DEFS(ref: string, inherited: boolean, orgRef?: string | null) {
  return {
    default: { client_ref: ref, inherited },
    org_default_ref: orgRef === undefined ? (inherited ? ref : null) : orgRef,
  };
}

function rowsFor(space: IntegrationClient[], org?: IntegrationClient[]) {
  return clientRows(
    { clients: space, ...DEFS("none", false, null), default: null },
    org && {
      clients: org,
      default: null,
      org_default_ref: null,
    },
  );
}

describe("clientRows", () => {
  it("lists each client once, in creation order across lists, and keeps both verdicts", () => {
    const space = [everywhere("every_a"), client("here_1"), client("here_2")];
    const org = [everywhere("every_b"), everywhere("every_a")];

    const rows = clientRows(
      { clients: space, ...DEFS("here_1", false, "every_a") },
      {
        clients: org,
        default: { client_ref: "every_a", inherited: false },
        org_default_ref: "every_a",
      },
    );

    expect(rows.map((r) => r.client.client_ref)).toEqual([
      "every_a",
      "here_1",
      "every_b",
      "here_2",
    ]);
    expect(rows.find((r) => r.spaceChoice)?.client.client_ref).toBe("here_1");
    expect(rows.find((r) => r.orgDefault)?.client.client_ref).toBe("every_a");
    // Only the space list's clients reach the working space; every_b is known from the org list alone.
    expect(rows.map((r) => [r.client.client_ref, r.reachesHere])).toEqual([
      ["every_a", true],
      ["here_1", true],
      ["every_b", false],
      ["here_2", true],
    ]);
  });

  it("moves no row when the default changes or an access is widened", () => {
    const refs = (spaceDefault: string, orgDefault: string, widened: boolean) =>
      clientRows(
        {
          clients: [
            everywhere("every_a"),
            client("here_1", widened ? { all_team_spaces: true } : {}),
            client("here_2"),
          ],
          ...DEFS(spaceDefault, spaceDefault === orgDefault, orgDefault),
        },
        {
          clients: [everywhere("every_a"), everywhere("every_b")],
          default: { client_ref: orgDefault, inherited: false },
          org_default_ref: orgDefault,
        },
      ).map((r) => r.client.client_ref);
    const order = ["every_a", "here_1", "every_b", "here_2"];

    expect(refs("every_a", "every_a", false)).toEqual(order);
    expect(refs("every_b", "every_b", false)).toEqual(order);
    expect(refs("here_2", "every_b", false)).toEqual(order);
    expect(refs("here_1", "every_a", true)).toEqual(order);
  });

  it("without the org list, shows what the space list carries", () => {
    const inherited = clientRows(
      { clients: [everywhere("every_a")], ...DEFS("every_a", true) },
      undefined,
    );
    expect(inherited).toHaveLength(1);
    expect(inherited[0]).toMatchObject({
      reachesHere: true,
      spaceChoice: false,
      orgDefault: true,
      defaultSpaceIds: [],
    });

    const chosen = clientRows(
      { clients: [everywhere("every_a")], ...DEFS("every_a", false) },
      undefined,
    );
    expect(chosen[0]).toMatchObject({ spaceChoice: true, orgDefault: false });
  });

  it("in « Tous les espaces », reads the org list alone: no client reaches a working space", () => {
    const rows = clientRows(undefined, {
      clients: [everywhere("every_a"), client("here_1")],
      default: { client_ref: "every_a", inherited: false },
      org_default_ref: "every_a",
    });

    expect(
      rows.map((r) => [r.client.client_ref, r.reachesHere, r.spaceChoice, r.orgDefault]),
    ).toEqual([
      ["every_a", false, false, true],
      ["here_1", false, false, false],
    ]);
  });

  it("reads which spaces chose a client from the org list", () => {
    const rows = clientRows(
      { clients: [everywhere("every_a")], ...DEFS("every_a", true) },
      {
        clients: [everywhere("every_a", {}, ["spc_1", "spc_2"])],
        default: { client_ref: "every_a", inherited: false },
        org_default_ref: "every_a",
      },
    );

    expect(rows[0]).toMatchObject({ orgDefault: true, defaultSpaceIds: ["spc_1", "spc_2"] });
  });

  it("counts connections from whichever list carries the row first, the org list's org-wide count", () => {
    const rows = clientRows(
      {
        clients: [
          everywhere("every_a", { connection_count: 1 }),
          client("here_1", { connection_count: 3 }),
        ],
        default: null,
        org_default_ref: null,
      },
      {
        clients: [everywhere("every_a", { connection_count: 5 })],
        default: null,
        org_default_ref: null,
      },
    );

    expect(rows.map((r) => [r.client.client_ref, r.client.connection_count])).toEqual([
      ["every_a", 5],
      ["here_1", 3],
    ]);
  });
});

describe("defaultBadges", () => {
  const orgDefaultRow = (spaceIds: string[], inherited = true) =>
    clientRows(
      { clients: [everywhere("every_a")], ...DEFS("every_a", inherited, "every_a") },
      {
        clients: [everywhere("every_a", {}, spaceIds)],
        default: { client_ref: "every_a", inherited: false },
        org_default_ref: "every_a",
      },
    )[0]!;

  it("lists the org first, then the working space, then the other spaces", () => {
    expect(defaultBadges(orgDefaultRow(["spc_b", "spc_w", "spc_c"]), "spc_w")).toEqual([
      { kind: "org" },
      { kind: "space", spaceId: "spc_w", working: true },
      { kind: "space", spaceId: "spc_b", working: false },
      { kind: "space", spaceId: "spc_c", working: false },
    ]);
  });

  it("without the org list, knows only the working space's choice and the inherited org default", () => {
    const [chosen] = clientRows(
      { clients: [client("here_1")], ...DEFS("here_1", false, null) },
      undefined,
    );
    expect(defaultBadges(chosen!, "spc_w")).toEqual([
      { kind: "space", spaceId: "spc_w", working: true },
    ]);

    const [inherited] = clientRows(
      { clients: [everywhere("every_a")], ...DEFS("every_a", true) },
      undefined,
    );
    expect(defaultBadges(inherited!, "spc_w")).toEqual([{ kind: "org" }]);
  });

  it("does not repeat the working space when the org list names it too", () => {
    const row = clientRows(
      { clients: [everywhere("every_a")], ...DEFS("every_a", false, null) },
      {
        clients: [everywhere("every_a", {}, ["spc_w"])],
        default: null,
        org_default_ref: null,
      },
    )[0]!;

    expect(defaultBadges(row, "spc_w")).toEqual([
      { kind: "space", spaceId: "spc_w", working: true },
    ]);
  });

  it("is empty for a client that is no default", () => {
    expect(defaultBadges(rowsFor([client("here_1")])[0]!, "spc_w")).toEqual([]);
  });
});

describe("default client choices", () => {
  const unavailable = everywhere("sys_x", { system_client_ref: "gmail", available: false });
  const auto = client("auto_1", { auto_provisioned: true });
  const orgOnly = everywhere("every_c");
  const space = [client("here_1"), auto, unavailable, everywhere("every_a"), client("here_2")];
  const org = [everywhere("every_a"), unavailable, orgOnly, client("here_1")];
  const rows = clientRows(
    { clients: space, ...DEFS("every_a", true) },
    {
      clients: org,
      default: { client_ref: "every_a", inherited: false },
      org_default_ref: "every_a",
    },
  );

  it("offers the space every usable client reaching it, never an auto-provisioned or unavailable one", () => {
    expect(spaceDefaultChoices(rows).map((c) => [c.clientRef, c.everywhere])).toEqual([
      ["every_a", true],
      ["here_1", false],
      ["here_2", false],
    ]);
  });

  it("offers the org only the usable clients reaching every space, in creation order", () => {
    expect(orgDefaultChoices(rows)).toEqual([
      { clientRef: "every_c", name: "every_c.apps.example.com", everywhere: true },
      { clientRef: "every_a", name: "every_a.apps.example.com", everywhere: true },
    ]);
  });

  it("does not offer the org a client reaching every team space but not the personal ones", () => {
    const teamsOnly = clientRows(
      {
        clients: [client("here_1", { all_team_spaces: true })],
        default: null,
        org_default_ref: null,
      },
      undefined,
    );
    expect(orgDefaultChoices(teamsOnly)).toEqual([]);
  });

  it("offers an available adopted platform client under its platform name", () => {
    const adopted = client("every_c", { system_client_ref: "gmail", client_id: null });
    expect(spaceDefaultChoices(rowsFor([adopted]))[0]!.name).toBe("gmail");
  });
});

describe("the space field's value and request body", () => {
  it("reads inherit unless the space chose its own", () => {
    expect(spaceDefaultValue(null)).toBe(INHERIT_ORG_DEFAULT);
    expect(spaceDefaultValue({ client_ref: "every_a", inherited: true })).toBe(INHERIT_ORG_DEFAULT);
    expect(spaceDefaultValue({ client_ref: "here_1", inherited: false })).toBe("here_1");
  });

  it("sends null for inherit, never the sentinel, and the ref otherwise", () => {
    expect(spaceDefaultBody(INHERIT_ORG_DEFAULT)).toEqual({ client_ref: null });
    expect(spaceDefaultBody("here_1")).toEqual({ client_ref: "here_1" });
  });
});

describe("inheritedOrgDefaultName", () => {
  it("names the org default, even for a space that chose its own, without the org list", () => {
    const rows = clientRows(
      { clients: [client("here_1"), everywhere("every_a")], ...DEFS("here_1", false, "every_a") },
      undefined,
    );

    expect(rows.find((r) => r.client.client_ref === "every_a")).toMatchObject({
      orgDefault: true,
      spaceChoice: false,
    });
    expect(rows.find((r) => r.client.client_ref === "here_1")).toMatchObject({
      orgDefault: false,
      spaceChoice: true,
    });
    expect(inheritedOrgDefaultName(rows)).toBe("every_a.apps.example.com");
  });

  it("says none when the org has no default", () => {
    const rows = clientRows(
      { clients: [client("here_1")], ...DEFS("here_1", false, null) },
      undefined,
    );

    expect(inheritedOrgDefaultName(rows)).toBeNull();
    expect(inheritedOrgDefaultName([])).toBeNull();
  });
});

it("addresses only the exact auth key when restoring a client editor URL", () => {
  const value = integrationClientModalValue("key:extended", "icl_1");
  expect(integrationClientModalRef("key:extended", value)).toBe("icl_1");
  expect(integrationClientModalRef("key", value)).toBeNull();
  expect(integrationClientModalRef("key", "key:icl_2")).toBe("icl_2");
});

describe("lockedOrgDefaultRef", () => {
  const withDefault = (clients: IntegrationClient[], def: string | null) =>
    clientRows(undefined, { clients, default: null, org_default_ref: def });

  it("locks the org default while another manual client reaching every space could replace it", () => {
    expect(
      lockedOrgDefaultRef(withDefault([everywhere("every_a"), everywhere("every_b")], "every_a")),
    ).toBe("every_a");
  });

  it("leaves the last client reaching every space deletable", () => {
    expect(lockedOrgDefaultRef(withDefault([everywhere("every_a")], "every_a"))).toBeNull();
  });

  it("does not count a client that does not reach every space, nor an auto-provisioned one", () => {
    expect(
      lockedOrgDefaultRef(
        withDefault(
          [everywhere("every_a"), client("here_1", { all_team_spaces: true })],
          "every_a",
        ),
      ),
    ).toBeNull();
    expect(
      lockedOrgDefaultRef(
        withDefault(
          [everywhere("every_a"), everywhere("every_b", { auto_provisioned: true })],
          "every_a",
        ),
      ),
    ).toBeNull();
  });

  it("locks nothing when the org has no default", () => {
    expect(
      lockedOrgDefaultRef(withDefault([everywhere("every_a"), everywhere("every_b")], null)),
    ).toBeNull();
  });
});

describe("defaultClient", () => {
  it("is the listed client the list's default names, none without a default", () => {
    const clients = [everywhere("every_a"), client("here_1")];
    expect(defaultClient({ clients, ...DEFS("here_1", false) })?.client_ref).toBe("here_1");
    expect(defaultClient({ clients, default: null, org_default_ref: null })).toBeUndefined();
    expect(defaultClient(undefined)).toBeUndefined();
  });
});

describe("inheritRefused", () => {
  const space = [everywhere("every_a"), client("here_1"), client("here_2")];
  const rows = (orgRef: string | null, clients = space) =>
    clientRows({ clients, ...DEFS("here_1", false, orgRef) }, undefined);

  it("refuses inherit while the org has no default and a usable client reaches the space", () => {
    expect(inheritRefused(rows(null))).toBe(true);
    expect(inheritRefused(rows("every_a"))).toBe(false);
  });

  it("allows inherit when no usable client reaches the space", () => {
    expect(inheritRefused(rows(null, []))).toBe(false);
    const gone = [client("here_1", { system_client_ref: "gmail", available: false })];
    expect(inheritRefused(rows(null, gone))).toBe(false);
    const auto = [client("here_1", { auto_provisioned: true })];
    expect(inheritRefused(rows(null, auto))).toBe(false);
  });

  it("ignores a usable client the space list does not carry", () => {
    const orgOnlyRows = clientRows(undefined, {
      clients: [everywhere("every_a")],
      default: null,
      org_default_ref: null,
    });
    expect(inheritRefused(orgOnlyRows)).toBe(false);
  });
});

describe("clientDisplayName", () => {
  it("names an own client by its client_id", () => {
    expect(clientDisplayName(client("a"))).toBe("a.apps.example.com");
  });

  it("names an adopted client by the platform's reference, available or not", () => {
    const adopted = client("a", { system_client_ref: "gmail-platform" });
    expect(
      clientDisplayName({ ...adopted, client_id: null, client_id_fingerprint: "sys_9f2c" }),
    ).toBe("gmail-platform");
    expect(clientDisplayName({ ...adopted, client_id: null, available: false })).toBe(
      "gmail-platform",
    );
  });
});

describe("access", () => {
  const access = (over: Partial<ClientAccess> = {}): ClientAccess => ({
    personal_spaces: "none",
    all_team_spaces: false,
    space_ids: [],
    ...over,
  });

  it("reads a client's access as the wire's complete state, copying the chosen spaces", () => {
    const c = client("a", { personal_spaces: "all", space_ids: ["spc_1", "spc_2"] });
    const read = clientAccessOf(c);

    expect(read).toEqual({
      personal_spaces: "all",
      all_team_spaces: false,
      space_ids: ["spc_1", "spc_2"],
    });
    expect(read.space_ids).not.toBe(c.space_ids);
    expect(WHOLE_ORGANIZATION_ACCESS).toEqual({
      personal_spaces: "all",
      all_team_spaces: true,
    });
  });

  it("reaches every space only with the personal and the team axes both open", () => {
    expect(reachesEverySpace(access({ personal_spaces: "all", all_team_spaces: true }))).toBe(true);
    expect(reachesEverySpace(access({ personal_spaces: "all" }))).toBe(false);
    expect(reachesEverySpace(access({ all_team_spaces: true }))).toBe(false);
    expect(reachesEverySpace(access())).toBe(false);
  });

  describe("normalizeClientAccess", () => {
    it("drops the chosen spaces under all_team_spaces", () => {
      expect(
        normalizeClientAccess(
          access({ all_team_spaces: true, space_ids: ["spc_1", "spc_2"] }),
          "spc_home",
        ),
      ).toEqual({ personal_spaces: "none", all_team_spaces: true, space_ids: [] });
    });

    it("removes the home, dedupes and sorts the chosen spaces", () => {
      expect(
        normalizeClientAccess(
          access({
            personal_spaces: "all",
            space_ids: ["spc_c", "spc_home", "spc_a", "spc_c", "spc_b"],
          }),
          "spc_home",
        ),
      ).toEqual({
        personal_spaces: "all",
        all_team_spaces: false,
        space_ids: ["spc_a", "spc_b", "spc_c"],
      });
    });

    it("keeps the personal axis unchanged and an empty choice as is", () => {
      expect(normalizeClientAccess(access(), "spc_home")).toEqual(access());
    });
  });

  describe("clientAccessRequests", () => {
    const teams = ["spc_1", "spc_2", "spc_3"];

    it("sends nothing when nothing changes", () => {
      expect(clientAccessRequests(access(), access(), teams)).toEqual([]);
      expect(
        clientAccessRequests(
          access({ space_ids: ["spc_1"] }),
          access({ space_ids: ["spc_1"] }),
          teams,
        ),
      ).toEqual([]);
    });

    it("sends the axes alone when only they change", () => {
      expect(clientAccessRequests(access(), access({ personal_spaces: "all" }), teams)).toEqual([
        { kind: "axes", body: { personal_spaces: "all", all_team_spaces: false } },
      ]);
    });

    it("adds and removes the chosen team spaces one by one, adds first", () => {
      expect(
        clientAccessRequests(
          access({ space_ids: ["spc_1", "spc_2"] }),
          access({ space_ids: ["spc_2", "spc_3"] }),
          teams,
        ),
      ).toEqual([
        { kind: "add", spaceId: "spc_3" },
        { kind: "remove", spaceId: "spc_1" },
      ]);
    });

    it("names no space when the team axis turns on, whatever was chosen", () => {
      expect(
        clientAccessRequests(
          access({ space_ids: ["spc_1"] }),
          access({ all_team_spaces: true }),
          teams,
        ),
      ).toEqual([{ kind: "axes", body: { personal_spaces: "none", all_team_spaces: true } }]);
    });

    it("leaving the team axis removes the spaces left unticked from the ones it kept", () => {
      expect(
        clientAccessRequests(
          access({ all_team_spaces: true }),
          access({ space_ids: ["spc_2"] }),
          teams,
        ),
      ).toEqual([
        { kind: "axes", body: { personal_spaces: "none", all_team_spaces: false } },
        { kind: "remove", spaceId: "spc_1" },
        { kind: "remove", spaceId: "spc_3" },
      ]);
    });

    it("leaving the team axis with every space ticked sends the axes alone", () => {
      expect(
        clientAccessRequests(
          access({ all_team_spaces: true }),
          access({ space_ids: teams }),
          teams,
        ),
      ).toEqual([{ kind: "axes", body: { personal_spaces: "none", all_team_spaces: false } }]);
    });
  });

  describe("accessNarrows", () => {
    const teams = ["spc_1", "spc_2"];
    const narrows = (current: ClientAccess, next: ClientAccess) =>
      accessNarrows(current, next, clientAccessRequests(current, next, teams));

    it("is true when the personal spaces are no longer all reached", () => {
      expect(narrows(access({ personal_spaces: "all" }), access())).toBe(true);
      expect(narrows(access(), access({ personal_spaces: "all" }))).toBe(false);
    });

    it("is true when leaving the team axis drops a team space, false when every one stays ticked", () => {
      expect(narrows(access({ all_team_spaces: true }), access({ space_ids: ["spc_1"] }))).toBe(
        true,
      );
      expect(narrows(access({ all_team_spaces: true }), access())).toBe(true);
      expect(narrows(access({ all_team_spaces: true }), access({ space_ids: teams }))).toBe(false);
      expect(narrows(access({ space_ids: ["spc_1"] }), access({ all_team_spaces: true }))).toBe(
        false,
      );
    });

    it("is true when a chosen team space is dropped, false when only added", () => {
      expect(narrows(access({ space_ids: teams }), access({ space_ids: ["spc_2"] }))).toBe(true);
      expect(narrows(access({ space_ids: ["spc_1"] }), access({ space_ids: teams }))).toBe(false);
      expect(narrows(access({ space_ids: ["spc_1"] }), access({ space_ids: ["spc_1"] }))).toBe(
        false,
      );
    });
  });

  describe("clientReachSummary", () => {
    it("counts the chosen team spaces, the home aside", () => {
      expect(clientReachSummary(client("a"))).toEqual({ personal: "none", teams: 0 });
      expect(clientReachSummary(everywhere("a"))).toEqual({ personal: "all", teams: "all" });
      const own = client("a", { space_ids: ["spc_1", "spc_2"] });
      expect(clientReachSummary(own)).toEqual({ personal: "none", teams: 2 });
      expect(clientReachSummary(client("a", { space_ids: [own.home_space_id, "spc_1"] }))).toEqual({
        personal: "none",
        teams: 1,
      });
    });
  });

  describe("clientSpaceRow, storedClientSpaceIds", () => {
    it("locks a space from what is stored, never from the draft", () => {
      // Stored and unticked in the draft: still the governor's to put back.
      expect(clientSpaceRow(["spc_1"], [], "spc_1", false)).toEqual({
        checked: false,
        disabled: false,
      });
      // Not stored: ticking it needs the permission there, and the tick does not unlock it.
      expect(clientSpaceRow(["spc_1"], ["spc_2"], "spc_2", false)).toEqual({
        checked: true,
        disabled: true,
      });
      expect(clientSpaceRow([], [], "spc_2", true).disabled).toBe(false);
    });

    it("stores every team space under the team axis, else the chosen ones", () => {
      expect(storedClientSpaceIds(access({ all_team_spaces: true }), ["a", "b"])).toEqual([
        "a",
        "b",
      ]);
      expect(storedClientSpaceIds(access({ space_ids: ["a"] }), ["a", "b"])).toEqual(["a"]);
    });
  });
});

describe("oauthClientCreateBody", () => {
  const chosen: ClientAxes = { personal_spaces: "all", all_team_spaces: false };

  it("sends only the reference when a platform client is adopted", () => {
    expect(oauthClientCreateBody({ origin: "platform", systemClientRef: "sys_a" })).toEqual({
      system_client_ref: "sys_a",
    });
  });

  it("sends a confidential own client with its secret", () => {
    expect(
      oauthClientCreateBody({
        origin: "own",
        clientId: "id",
        clientSecret: "shh",
        publicClient: false,
        redirectUri: "",
      }),
    ).toEqual({ client_id: "id", client_secret: "shh" });
  });

  it("declares a public own client and sends no secret", () => {
    expect(
      oauthClientCreateBody({
        origin: "own",
        clientId: "id",
        clientSecret: "ignored",
        publicClient: true,
        redirectUri: "https://x.example.test/cb",
      }),
    ).toEqual({
      client_id: "id",
      token_endpoint_auth_method: "none",
      redirect_uri: "https://x.example.test/cb",
    });
  });

  it("carries the access beside an adopted reference, and beside own credentials, when given", () => {
    expect(oauthClientCreateBody({ origin: "platform", systemClientRef: "sys_a" }, chosen)).toEqual(
      { system_client_ref: "sys_a", access: chosen },
    );
    expect(
      oauthClientCreateBody(
        {
          origin: "own",
          clientId: "id",
          clientSecret: "shh",
          publicClient: false,
          redirectUri: "",
        },
        WHOLE_ORGANIZATION_ACCESS,
      ),
    ).toEqual({ client_id: "id", client_secret: "shh", access: WHOLE_ORGANIZATION_ACCESS });
    expect(
      oauthClientCreateBody(
        { origin: "own", clientId: "id", clientSecret: "", publicClient: true, redirectUri: "" },
        chosen,
      ),
    ).toEqual({ client_id: "id", token_endpoint_auth_method: "none", access: chosen });
  });

  it("omits the access key altogether when none is given", () => {
    expect(
      "access" in oauthClientCreateBody({ origin: "platform", systemClientRef: "sys_a" }),
    ).toBe(false);
  });
});

describe("adoptableSystemClientRefs", () => {
  const adopted = (ref: string, home: string, systemRef: string, over = {}) =>
    client(ref, { home_space_id: home, system_client_ref: systemRef, ...over });

  it("keeps the refs the home space has not adopted yet", () => {
    const clients = [adopted("c1", "spc_a", "sys_a"), client("c2", { home_space_id: "spc_a" })];
    expect(adoptableSystemClientRefs(["sys_a", "sys_b"], clients, "spc_a")).toEqual(["sys_b"]);
  });

  it("looks at the registering home space only", () => {
    const clients = [adopted("c1", "spc_a", "sys_a")];
    expect(adoptableSystemClientRefs(["sys_a"], clients, "spc_b")).toEqual(["sys_a"]);
    expect(adoptableSystemClientRefs(["sys_a"], clients, "spc_a")).toEqual([]);
    expect(adoptableSystemClientRefs(["sys_a"], clients, null)).toEqual(["sys_a"]);
  });

  it("counts an adopted client that is no longer available", () => {
    const clients = [adopted("c1", "spc_a", "sys_a", { available: false })];
    expect(adoptableSystemClientRefs(["sys_a"], clients, "spc_a")).toEqual([]);
  });
});

describe("clientDisplayName", () => {
  it("names an own client by its client_id", () => {
    expect(clientDisplayName(client("a"))).toBe("a.apps.example.com");
  });

  it("names an adopted client by the platform's reference, available or not", () => {
    const adopted = { ...client("a"), system_client_ref: "gmail-platform" };
    expect(
      clientDisplayName({ ...adopted, client_id: null, client_id_fingerprint: "sys_9f2c" }),
    ).toBe("gmail-platform");
    expect(clientDisplayName({ ...adopted, client_id: null, available: false })).toBe(
      "gmail-platform",
    );
  });
});

describe("oauthClientFormState", () => {
  const base: OAuthClientFormInput = {
    mode: "create",
    adoptableRefs: ["sys_a"],
    origin: "platform",
    systemClientRef: "sys_a",
    clientId: "",
    clientSecret: "",
    publicClient: false,
  };

  it("starts on the platform when a ref is offered, on own credentials otherwise", () => {
    expect(initialClientOrigin("create", ["sys_a"])).toBe("platform");
    expect(initialClientOrigin("create", [])).toBe("own");
    expect(initialClientOrigin("edit", ["sys_a"])).toBe("own");
  });

  it("adopts without asking for credentials", () => {
    expect(oauthClientFormState(base)).toEqual({
      offered: true,
      adopting: true,
      secretMissing: false,
      submitDisabled: false,
    });
  });

  it("blocks submit when the adopted ref is empty", () => {
    expect(oauthClientFormState({ ...base, systemClientRef: "" }).submitDisabled).toBe(true);
  });

  it("requires the secret of an own client unless it is declared public", () => {
    const own = { ...base, origin: "own" as const, clientId: "id" };
    expect(oauthClientFormState(own)).toMatchObject({ adopting: false, secretMissing: true });
    expect(oauthClientFormState({ ...own, clientSecret: "shh" }).secretMissing).toBe(false);
    expect(oauthClientFormState({ ...own, publicClient: true }).secretMissing).toBe(false);
  });

  it("requires a client id for own credentials", () => {
    expect(oauthClientFormState({ ...base, origin: "own" }).submitDisabled).toBe(true);
  });

  it("offers no platform choice when nothing is adoptable", () => {
    const state = oauthClientFormState({
      ...base,
      adoptableRefs: [],
      origin: "own",
      clientId: "id",
    });
    expect(state).toMatchObject({ offered: false, adopting: false });
  });

  it("never offers the platform on an edit and keeps an untouched secret", () => {
    const state = oauthClientFormState({ ...base, mode: "edit", origin: "own", clientId: "id" });
    expect(state).toMatchObject({ offered: false, adopting: false, secretMissing: false });
  });
});
