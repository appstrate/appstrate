// SPDX-License-Identifier: Apache-2.0

import { integrationClientModalRef, integrationClientModalValue } from "../integration-clients";
import { describe, expect, it } from "bun:test";
import type { IntegrationClient } from "../../hooks/use-integrations";
import {
  INHERIT_ORG_DEFAULT,
  adoptableSystemClientRefs,
  clientChoiceLabel,
  clientDisplayName,
  defaultBadges,
  defaultClient,
  inheritRefused,
  lockedSpaceChoiceRef,
  inheritedOrgDefaultName,
  initialClientOrigin,
  lockedOrgDefaultRef,
  orgDefaultChoices,
  spaceDefaultBody,
  spaceDefaultChoices,
  spaceDefaultValue,
  mergeClientTiers,
  oauthClientCreateBody,
  oauthClientFormState,
  type OAuthClientFormInput,
} from "../integration-clients";

/** Creation dates interleaving the two levels; any other ref was created first. */
const CREATED: Record<string, string> = {
  org_a: "2026-01-01T00:00:01.000Z",
  sp_1: "2026-01-01T00:00:02.000Z",
  org_b: "2026-01-01T00:00:03.000Z",
  sp_2: "2026-01-01T00:00:04.000Z",
};

function client(
  ref: string,
  source: IntegrationClient["source"],
  connectionCount = 0,
  spaceIds?: string[],
): IntegrationClient {
  return {
    client_ref: ref,
    source,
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
    connection_count: connectionCount,
    ...(spaceIds ? { default_in_space_ids: spaceIds } : {}),
    createdAt: CREATED[ref] ?? "2026-01-01T00:00:00.000Z",
  };
}

describe("mergeClientTiers", () => {
  it("lists each client once, in creation order across levels, and keeps both verdicts", () => {
    const space = [client("org_a", "org"), client("sp_1", "space"), client("sp_2", "space")];
    const org = [client("org_b", "org"), client("org_a", "org")];

    const rows = mergeClientTiers(space, org, DEFS("sp_1", false, "org_a"));

    expect(rows.map((r) => r.client.client_ref)).toEqual(["org_a", "sp_1", "org_b", "sp_2"]);
    expect(rows.find((r) => r.spaceChoice)?.client.client_ref).toBe("sp_1");
    expect(rows.find((r) => r.orgDefault)?.client.client_ref).toBe("org_a");
    const orgRow = rows.find((r) => r.client.client_ref === "org_a")!;
    expect(orgRow.inSpaceList && orgRow.inOrgList).toBe(true);
  });

  it("moves no row when the default changes", () => {
    const refs = (spaceDefault: string, orgDefault: string) =>
      mergeClientTiers(
        [client(orgDefault, "org"), client("sp_1", "space"), client("sp_2", "space")],
        [client("org_a", "org"), client("org_b", "org")],
        DEFS(spaceDefault, spaceDefault === orgDefault, orgDefault),
      ).map((r) => r.client.client_ref);
    const order = ["org_a", "sp_1", "org_b", "sp_2"];

    expect(refs("org_a", "org_a")).toEqual(order);
    expect(refs("org_b", "org_b")).toEqual(order);
    expect(refs("sp_2", "org_b")).toEqual(order);
  });

  it("moves no row when a space client is shared with the organization", () => {
    const before = mergeClientTiers(
      [client("org_a", "org"), client("sp_1", "space"), client("sp_2", "space")],
      [client("org_a", "org"), client("org_b", "org")],
      DEFS("org_a", true),
    );
    const after = mergeClientTiers(
      [client("org_a", "org"), client("sp_1", "org"), client("sp_2", "space")],
      [client("org_a", "org"), client("sp_1", "org"), client("org_b", "org")],
      DEFS("org_a", true),
    );

    expect(after.map((r) => r.client.client_ref)).toEqual(before.map((r) => r.client.client_ref));
    expect(after.find((r) => r.client.client_ref === "sp_1")?.level).toBe("org");
  });

  it("without the org tier, shows what the space list carries", () => {
    const inherited = mergeClientTiers([client("org_a", "org")], undefined, DEFS("org_a", true));
    expect(inherited).toHaveLength(1);
    expect(inherited[0]).toMatchObject({ level: "org", spaceChoice: false, orgDefault: true });

    const chosen = mergeClientTiers([client("org_a", "org")], undefined, DEFS("org_a", false));
    expect(chosen[0]).toMatchObject({ spaceChoice: true, orgDefault: false });
  });

  it("reads which spaces chose an org client from the org list", () => {
    const rows = mergeClientTiers(
      [client("org_a", "org")],
      [client("org_a", "org", 0, ["spc_1", "spc_2"])],
      DEFS("org_a", true),
    );

    expect(rows[0]).toMatchObject({ orgDefault: true, defaultSpaceIds: ["spc_1", "spc_2"] });
  });

  it("counts an org client's connections from the org list, where deleting it acts", () => {
    const space = [client("org_a", "org", 1), client("sp_1", "space", 3)];
    const rows = mergeClientTiers(space, [client("org_a", "org", 5)]);

    expect(rows.map((r) => [r.client.client_ref, r.connectionCount])).toEqual([
      ["org_a", 5],
      ["sp_1", 3],
    ]);
    expect(mergeClientTiers(space, undefined).map((r) => r.connectionCount)).toEqual([1, 3]);
  });
});

/** The list envelope's two fields; with `inherited` the space follows the org default `ref`. */
function DEFS(ref: string, inherited: boolean, orgRef?: string | null) {
  return {
    default: { client_ref: ref, inherited },
    org_default_ref: orgRef === undefined ? (inherited ? ref : null) : orgRef,
  };
}

function rowsFor(space: IntegrationClient[], org?: IntegrationClient[]) {
  return mergeClientTiers(space, org);
}

describe("defaultBadges", () => {
  it("lists the org first, then the working space, then the other spaces", () => {
    const [row] = mergeClientTiers(
      [client("org_a", "org")],
      [client("org_a", "org", 0, ["spc_b", "spc_w", "spc_c"])],
      DEFS("org_a", true),
    );

    expect(defaultBadges(row!, "spc_w")).toEqual([
      { kind: "org" },
      { kind: "space", spaceId: "spc_w", working: true },
      { kind: "space", spaceId: "spc_b", working: false },
      { kind: "space", spaceId: "spc_c", working: false },
    ]);
  });

  it("without the org list, knows only the working space's choice and the inherited org default", () => {
    const [chosen] = mergeClientTiers([client("sp_1", "space")], undefined, DEFS("sp_1", false));
    expect(defaultBadges(chosen!, "spc_w")).toEqual([
      { kind: "space", spaceId: "spc_w", working: true },
    ]);

    const [inherited] = mergeClientTiers([client("org_a", "org")], undefined, DEFS("org_a", true));
    expect(defaultBadges(inherited!, "spc_w")).toEqual([{ kind: "org" }]);
  });

  it("does not repeat the working space when the org list names it too", () => {
    const [row] = mergeClientTiers(
      [client("org_a", "org")],
      [client("org_a", "org", 0, ["spc_w"])],
      DEFS("org_a", false),
    );

    expect(defaultBadges(row!, "spc_w")).toEqual([
      { kind: "space", spaceId: "spc_w", working: true },
    ]);
  });

  it("is empty for a client that is no default", () => {
    expect(defaultBadges(rowsFor([client("sp_1", "space")])[0]!, "spc_w")).toEqual([]);
  });
});

describe("default client choices", () => {
  const unavailable = { ...client("sys_x", "org"), system_client_ref: "gmail", available: false };
  const auto = { ...client("auto_1", "space"), auto_provisioned: true };
  const space = [
    client("sp_1", "space"),
    auto,
    unavailable,
    client("org_a", "org"),
    client("org_b", "org"),
  ];
  const org = [client("org_a", "org"), unavailable, client("org_b", "org")];
  const rows = mergeClientTiers(space, org, DEFS("org_a", true));

  it("offers the space every usable manual client, never an auto-provisioned or unavailable one", () => {
    expect(spaceDefaultChoices(rows).map((c) => [c.clientRef, c.level])).toEqual([
      ["org_a", "org"],
      ["sp_1", "space"],
      ["org_b", "org"],
    ]);
  });

  it("offers the org only its own clients", () => {
    expect(orgDefaultChoices(rows).map((c) => c.clientRef)).toEqual(["org_a", "org_b"]);
  });

  it("offers an available adopted platform client under its platform name", () => {
    const adopted = { ...client("org_c", "org"), system_client_ref: "gmail" };
    expect(spaceDefaultChoices(mergeClientTiers([adopted], undefined))[0]!.name).toBe("gmail");
  });
});

describe("the space field's value and request body", () => {
  it("reads inherit unless the space chose its own", () => {
    expect(spaceDefaultValue(null)).toBe(INHERIT_ORG_DEFAULT);
    expect(spaceDefaultValue({ client_ref: "org_a", inherited: true })).toBe(INHERIT_ORG_DEFAULT);
    expect(spaceDefaultValue({ client_ref: "sp_1", inherited: false })).toBe("sp_1");
  });

  it("sends null for inherit, never the sentinel, and the ref otherwise", () => {
    expect(spaceDefaultBody(INHERIT_ORG_DEFAULT)).toEqual({ client_ref: null });
    expect(spaceDefaultBody("sp_1")).toEqual({ client_ref: "sp_1" });
  });
});

describe("inheritedOrgDefaultName", () => {
  it("names the org default, even for a space that chose its own, without the org list", () => {
    const rows = mergeClientTiers(
      [client("sp_1", "space"), client("org_a", "org")],
      undefined,
      DEFS("sp_1", false, "org_a"),
    );

    expect(rows.find((r) => r.client.client_ref === "org_a")).toMatchObject({
      orgDefault: true,
      spaceChoice: false,
    });
    expect(rows.find((r) => r.client.client_ref === "sp_1")).toMatchObject({
      orgDefault: false,
      spaceChoice: true,
    });
    expect(inheritedOrgDefaultName(rows)).toBe("org_a.apps.example.com");
  });

  it("says none when the org has no default", () => {
    const rows = mergeClientTiers([client("sp_1", "space")], undefined, DEFS("sp_1", false, null));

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
  const org = (refs: string[], def: string) =>
    mergeClientTiers(
      [],
      refs.map((r) => client(r, "org")),
      {
        default: null,
        org_default_ref: def,
      },
    );

  it("locks the org default while another manual org client could replace it", () => {
    expect(lockedOrgDefaultRef(org(["org_a", "org_b"], "org_a"))).toBe("org_a");
  });

  it("leaves the last org client deletable", () => {
    expect(lockedOrgDefaultRef(org(["org_a"], "org_a"))).toBeNull();
  });

  it("locks nothing when the org list is not read", () => {
    const rows = mergeClientTiers([client("org_a", "org"), client("org_b", "org")], undefined, {
      default: { client_ref: "org_a", inherited: true },
      org_default_ref: "org_a",
    });
    expect(lockedOrgDefaultRef(rows)).toBeNull();
  });
});

describe("defaultClient", () => {
  it("is the listed client the tier's default names, none without a default", () => {
    const clients = [client("org_a", "org"), client("sp_1", "space")];
    expect(defaultClient({ clients, ...DEFS("sp_1", false) })?.client_ref).toBe("sp_1");
    expect(defaultClient({ clients, default: null, org_default_ref: null })).toBeUndefined();
    expect(defaultClient(undefined)).toBeUndefined();
  });
});

describe("the defaults the server refuses to drop", () => {
  const space = [client("org_a", "org"), client("sp_1", "space"), client("sp_2", "space")];

  it("refuses inherit while the org has no default and the space has a usable client of its own", () => {
    expect(inheritRefused(mergeClientTiers(space, undefined, DEFS("sp_1", false, null)))).toBe(
      true,
    );
    expect(inheritRefused(mergeClientTiers(space, undefined, DEFS("sp_1", false, "org_a")))).toBe(
      false,
    );
    const orgOnly = [client("org_a", "org")];
    expect(inheritRefused(mergeClientTiers(orgOnly, undefined, DEFS("org_a", false, null)))).toBe(
      false,
    );
    const gone = [{ ...client("sp_1", "space"), system_client_ref: "gmail", available: false }];
    expect(inheritRefused(mergeClientTiers(gone, undefined, DEFS("sp_1", false, null)))).toBe(
      false,
    );
  });

  it("locks the space's choice while another own client could replace it and the org has no default", () => {
    expect(
      lockedSpaceChoiceRef(mergeClientTiers(space, undefined, DEFS("sp_1", false, null))),
    ).toBe("sp_1");
    expect(
      lockedSpaceChoiceRef(mergeClientTiers(space, undefined, DEFS("sp_1", false, "org_a"))),
    ).toBeNull();
    expect(
      lockedSpaceChoiceRef(
        mergeClientTiers([client("sp_1", "space")], undefined, DEFS("sp_1", false, null)),
      ),
    ).toBeNull();
    expect(
      lockedSpaceChoiceRef(mergeClientTiers(space, undefined, DEFS("org_a", true, null))),
    ).toBeNull();
  });
});

it("labels a choice by its name and level", () => {
  const t = ((key: string) => (key === "source.org" ? "Organisation" : "Espace")) as never;
  expect(clientChoiceLabel({ name: "a", level: "org" }, t)).toBe("a · Organisation");
  expect(clientChoiceLabel({ name: "b", level: "space" }, t)).toBe("b · Espace");
});

describe("clientDisplayName", () => {
  it("names an own client by its client_id", () => {
    expect(clientDisplayName(client("a", "space"))).toBe("a.apps.example.com");
  });

  it("names an adopted client by the platform's reference, available or not", () => {
    const adopted = { ...client("a", "org"), system_client_ref: "gmail-platform" };
    expect(
      clientDisplayName({ ...adopted, client_id: null, client_id_fingerprint: "sys_9f2c" }),
    ).toBe("gmail-platform");
    expect(
      clientDisplayName({
        ...adopted,
        client_id: null,
        client_id_fingerprint: null,
        available: false,
      }),
    ).toBe("gmail-platform");
  });
});

describe("oauthClientCreateBody", () => {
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
});

describe("adoptableSystemClientRefs", () => {
  const adopted = (ref: string, tier: IntegrationClient["source"], systemRef: string) => ({
    ...client(ref, tier),
    system_client_ref: systemRef,
  });

  it("keeps the refs the tier has not adopted yet", () => {
    const clients = [adopted("c1", "space", "sys_a"), client("c2", "space")];
    expect(adoptableSystemClientRefs(["sys_a", "sys_b"], clients, "space")).toEqual(["sys_b"]);
  });

  it("looks at the registering tier only", () => {
    const clients = [adopted("c1", "org", "sys_a")];
    expect(adoptableSystemClientRefs(["sys_a"], clients, "space")).toEqual(["sys_a"]);
    expect(adoptableSystemClientRefs(["sys_a"], clients, "org")).toEqual([]);
  });

  it("counts an adopted client that is no longer available", () => {
    const clients = [{ ...adopted("c1", "org", "sys_a"), available: false }];
    expect(adoptableSystemClientRefs(["sys_a"], clients, "org")).toEqual([]);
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
