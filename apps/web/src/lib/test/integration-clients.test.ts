// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { IntegrationClient } from "../../hooks/use-integrations";
import type { ReachAccess } from "../reach-axes.ts";
import {
  AUTOMATIC_CLIENT,
  WHOLE_ORGANIZATION_ACCESS,
  adoptableSystemClientRefs,
  clientDisplayName,
  clientRows,
  defaultBadges,
  defaultClient,
  enforcementImpact,
  automaticClient,
  initialClientOrigin,
  integrationClientModalRef,
  integrationClientModalValue,
  oauthClientCreateBody,
  oauthClientFormState,
  oauthClientUpdateBody,
  orgDefaultChoices,
  normalizeClientAccess,
  spaceDefaultBody,
  spaceDefaultChoices,
  spaceDefaultValue,
  type OAuthClientFormInput,
} from "../integration-clients";
import { integrationClient, type ClientOverrides } from "../../test/integration-client.ts";

/** Creation dates interleaving the two lists; any other ref was created first. */
const CREATED: Record<string, string> = {
  every_a: "2026-01-01T00:00:01.000Z",
  here_1: "2026-01-01T00:00:02.000Z",
  every_b: "2026-01-01T00:00:03.000Z",
  here_2: "2026-01-01T00:00:04.000Z",
};

/** A client reaching only its integration's home, unless `over` widens it. */
function client(ref: string, over: ClientOverrides = {}): IntegrationClient {
  return integrationClient(ref, {
    createdAt: CREATED[ref] ?? "2026-01-01T00:00:00.000Z",
    ...over,
  });
}

/** A client reaching every space of the organization, present and future. */
function everywhere(ref: string, over: ClientOverrides = {}) {
  return client(ref, { all_team_spaces: true, ...over });
}

/** An org list's `overrides`: each space of `spaceIds` chose the client `ref`. */
function choosing(ref: string, spaceIds: string[]) {
  return spaceIds.map((id) => ({ id, name: id, value: ref, can_reset: true }));
}

/** The list envelope's defaults; with `inherited` the space follows the org default `ref`. */
function DEFS(ref: string, inherited: boolean, orgRef?: string | null) {
  return {
    default: { client_ref: ref, inherited },
    automatic: null,
    org_default_ref: orgRef === undefined ? (inherited ? ref : null) : orgRef,
    default_enforced: false,
  };
}

function rowsFor(space: IntegrationClient[], org?: IntegrationClient[]) {
  return clientRows(
    { clients: space, ...DEFS("none", false, null), default: null },
    org && {
      clients: org,
      default: null,
      automatic: null,
      org_default_ref: null,
      default_enforced: false,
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
        automatic: null,
        org_default_ref: "every_a",
        default_enforced: false,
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
          automatic: null,
          org_default_ref: orgDefault,
          default_enforced: false,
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

  it("names no space's stored choice as a default while the organization enforces its own", () => {
    const badges = (enforced: boolean) =>
      clientRows(
        {
          clients: [everywhere("every_a"), client("here_1")],
          default: { client_ref: "every_a", inherited: true },
          automatic: { client_ref: "every_a" },
          org_default_ref: "every_a",
          default_enforced: enforced,
        },
        {
          clients: [everywhere("every_a"), client("here_1")],
          default: { client_ref: "every_a", inherited: false },
          automatic: null,
          org_default_ref: "every_a",
          default_enforced: enforced,
          overrides: choosing("here_1", ["spc_here"]),
        },
      ).map((row) => defaultBadges(row, "spc_here"));

    expect(badges(true)).toEqual([[{ kind: "org" }], []]);
    expect(badges(false)).toEqual([
      [{ kind: "org" }],
      [{ kind: "space", spaceId: "spc_here", working: true }],
    ]);
  });

  it("in « Tous les espaces », reads the org list alone: no client reaches a working space", () => {
    const rows = clientRows(undefined, {
      clients: [everywhere("every_a"), client("here_1")],
      default: { client_ref: "every_a", inherited: false },
      automatic: null,
      org_default_ref: "every_a",
      default_enforced: false,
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
        clients: [everywhere("every_a")],
        default: { client_ref: "every_a", inherited: false },
        automatic: null,
        org_default_ref: "every_a",
        default_enforced: false,
        overrides: choosing("every_a", ["spc_1", "spc_2"]),
      },
    );

    expect(rows[0]).toMatchObject({ orgDefault: true, defaultSpaceIds: ["spc_1", "spc_2"] });
  });

  it("counts what enforcing the org default sets aside: other clients' spaces and connections", () => {
    const orgList = {
      clients: [
        everywhere("every_a", { connection_count: 4 }),
        client("here_1", { connection_count: 2 }),
        client("here_2", { connection_count: 3 }),
        // A machine client is no choice of an admin: its connections are not counted.
        client("dcr", { connection_count: 7, auto_provisioned: true }),
      ],
      default: { client_ref: "every_a", inherited: false },
      automatic: null,
      org_default_ref: "every_a",
      default_enforced: false,
      overrides: [...choosing("here_1", ["spc_1", "spc_2"]), ...choosing("every_a", ["spc_3"])],
    };
    expect(enforcementImpact(orgList)).toEqual({ spaces: 2, connections: 5 });
    expect(enforcementImpact({ ...orgList, overrides: undefined })).toEqual({
      spaces: 0,
      connections: 5,
    });
  });

  it("counts connections from whichever list carries the row first, the org list's org-wide count", () => {
    const rows = clientRows(
      {
        clients: [
          everywhere("every_a", { connection_count: 1 }),
          client("here_1", { connection_count: 3 }),
        ],
        default: null,
        automatic: null,
        org_default_ref: null,
        default_enforced: false,
      },
      {
        clients: [everywhere("every_a", { connection_count: 5 })],
        default: null,
        automatic: null,
        org_default_ref: null,
        default_enforced: false,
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
        clients: [everywhere("every_a")],
        default: { client_ref: "every_a", inherited: false },
        automatic: null,
        org_default_ref: "every_a",
        default_enforced: false,
        overrides: choosing("every_a", spaceIds),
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
        clients: [everywhere("every_a")],
        default: null,
        automatic: null,
        org_default_ref: null,
        default_enforced: false,
        overrides: choosing("every_a", ["spc_w"]),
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
      automatic: null,
      org_default_ref: "every_a",
      default_enforced: false,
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

  it("offers an available adopted platform client under its platform name", () => {
    const adopted = client("every_c", { system_client_ref: "gmail", client_id: null });
    expect(spaceDefaultChoices(rowsFor([adopted]))[0]!.name).toBe("gmail");
  });
});

describe("the space field's value and request body", () => {
  it("reads inherit unless the space chose its own", () => {
    expect(spaceDefaultValue(null)).toBe(AUTOMATIC_CLIENT);
    expect(spaceDefaultValue({ client_ref: "every_a", inherited: true })).toBe(AUTOMATIC_CLIENT);
    expect(spaceDefaultValue({ client_ref: "here_1", inherited: false })).toBe("here_1");
  });

  it("sends null for inherit, never the sentinel, and the ref otherwise", () => {
    expect(spaceDefaultBody(AUTOMATIC_CLIENT)).toEqual({ client_ref: null });
    expect(spaceDefaultBody("here_1")).toEqual({ client_ref: "here_1" });
  });
});

describe("automaticClient", () => {
  it("is the listed client the server resolves a space to without its own choice", () => {
    const clients = [client("here_1"), everywhere("every_a")];
    const list = { clients, ...DEFS("here_1", false, "every_a") };
    expect(automaticClient({ ...list, automatic: { client_ref: "every_a" } })?.client_ref).toBe(
      "every_a",
    );
  });

  it("is none when nothing resolves, when it is not listed, or without a list", () => {
    const list = { clients: [client("here_1")], ...DEFS("here_1", false, null) };
    expect(automaticClient(list)).toBeUndefined();
    expect(automaticClient({ ...list, automatic: { client_ref: "gone" } })).toBeUndefined();
    expect(automaticClient(undefined)).toBeUndefined();
  });
});

it("addresses only the exact auth key when restoring a client editor URL", () => {
  const value = integrationClientModalValue("key:extended", "icl_1");
  expect(integrationClientModalRef("key:extended", value)).toBe("icl_1");
  expect(integrationClientModalRef("key", value)).toBeNull();
  expect(integrationClientModalRef("key", "key:icl_2")).toBe("icl_2");
});

describe("defaultClient", () => {
  it("is the listed client the list's default names, none without a default", () => {
    const clients = [everywhere("every_a"), client("here_1")];
    expect(defaultClient({ clients, ...DEFS("here_1", false) })?.client_ref).toBe("here_1");
    expect(
      defaultClient({
        clients,
        default: null,
        automatic: null,
        org_default_ref: null,
        default_enforced: false,
      }),
    ).toBeUndefined();
    expect(defaultClient(undefined)).toBeUndefined();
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
  const access = (over: Partial<ReachAccess> = {}): ReachAccess => ({
    all_team_spaces: false,
    space_ids: [],
    ...over,
  });

  describe("normalizeClientAccess", () => {
    it("chooses no space under all_team_spaces, which covers them all", () => {
      expect(
        normalizeClientAccess(
          access({ all_team_spaces: true, space_ids: ["spc_1", "spc_2"] }),
          "spc_home",
        ),
      ).toEqual({ all_team_spaces: true, space_ids: [] });
    });

    it("removes the home and dedupes the chosen spaces", () => {
      expect(
        normalizeClientAccess(
          access({
            space_ids: ["spc_c", "spc_home", "spc_a", "spc_c", "spc_b"],
          }),
          "spc_home",
        ),
      ).toEqual({
        all_team_spaces: false,
        space_ids: ["spc_c", "spc_a", "spc_b"],
      });
    });

    it("keeps an empty choice as is", () => {
      expect(normalizeClientAccess(access(), "spc_home")).toEqual(access());
    });

    it("removes nothing for a platform integration, which has no home", () => {
      expect(normalizeClientAccess(access({ space_ids: ["spc_a"] }), null)).toEqual(
        access({ space_ids: ["spc_a"] }),
      );
    });
  });
});

describe("oauthClientUpdateBody", () => {
  const PUBLIC = client("pub", { token_endpoint_auth_method: "none", has_client_secret: false });
  const form = { clientSecret: "", publicClient: false, redirectUri: "" };
  const CB = "https://x.example.test/cb";

  it("sends a confidential client's secret only once typed", () => {
    expect(oauthClientUpdateBody(client("a"), { ...form, redirectUri: CB })).toEqual({
      redirect_uri: CB,
    });
    expect(oauthClientUpdateBody(client("a"), { ...form, clientSecret: "shh" })).toEqual({
      redirect_uri: null,
      client_secret: "shh",
    });
  });

  it("declares a client public when it becomes so, or when saved with nothing else changed", () => {
    const declared = { token_endpoint_auth_method: "none", client_secret: "" } as const;
    const saved = { ...form, publicClient: true };
    expect(oauthClientUpdateBody(client("a"), { ...saved, redirectUri: CB })).toEqual({
      redirect_uri: CB,
      ...declared,
    });
    expect(oauthClientUpdateBody(PUBLIC, saved)).toEqual({ redirect_uri: null, ...declared });
    // The redirect URI alone: the credentials are not saved again.
    expect(oauthClientUpdateBody(PUBLIC, { ...saved, redirectUri: CB })).toEqual({
      redirect_uri: CB,
    });
  });

  it("saves a public client's credentials with any edit once its server changed", () => {
    expect(
      oauthClientUpdateBody(
        { ...PUBLIC, server_changed: true },
        { ...form, publicClient: true, redirectUri: CB },
      ),
    ).toEqual({ redirect_uri: CB, token_endpoint_auth_method: "none", client_secret: "" });
  });

  it("leaves a confidential client's redirect URI editable without its secret, server changed or not", () => {
    expect(
      oauthClientUpdateBody(client("a", { server_changed: true }), { ...form, redirectUri: CB }),
    ).toEqual({ redirect_uri: CB });
  });
});

describe("oauthClientCreateBody", () => {
  const chosen: ReachAccess = {
    all_team_spaces: false,
    space_ids: ["spc_1"],
  };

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
  const adopted = (ref: string, systemRef: string, over = {}) =>
    client(ref, { system_client_ref: systemRef, ...over });

  it("keeps the refs the organization has not adopted yet, whatever reaches them", () => {
    const clients = [adopted("c1", "sys_a", { all_team_spaces: true }), client("c2")];
    expect(adoptableSystemClientRefs(["sys_a", "sys_b"], clients)).toEqual(["sys_b"]);
    expect(adoptableSystemClientRefs(["sys_a"], [client("c2")])).toEqual(["sys_a"]);
  });

  it("counts an adopted client that is no longer available", () => {
    const clients = [adopted("c1", "sys_a", { available: false })];
    expect(adoptableSystemClientRefs(["sys_a"], clients)).toEqual([]);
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
