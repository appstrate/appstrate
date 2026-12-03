// SPDX-License-Identifier: Apache-2.0

import { integrationClientModalRef, integrationClientModalValue } from "../integration-clients";
import { describe, expect, it } from "bun:test";
import type { IntegrationClient } from "../../hooks/use-integrations";
import {
  adoptableSystemClientRefs,
  clientDisplayName,
  initialClientOrigin,
  mergeClientTiers,
  oauthClientCreateBody,
  oauthClientFormState,
  type OAuthClientFormInput,
} from "../integration-clients";

function client(
  ref: string,
  source: IntegrationClient["source"],
  isDefault = false,
  connectionCount = 0,
): IntegrationClient {
  return {
    client_ref: ref,
    source,
    client_id: `${ref}.apps.example.com`,
    is_default: isDefault,
    auto_provisioned: false,
    has_client_secret: true,
    token_endpoint_auth_method: null,
    redirect_uri: null,
    system_client_ref: null,
    available: true,
    connection_count: connectionCount,
  };
}

describe("mergeClientTiers", () => {
  it("lists each client once, space first then org in creation order, and keeps both verdicts", () => {
    const space = [client("org_a", "org"), client("sp_1", "space", true), client("sp_2", "space")];
    const org = [client("org_b", "org"), client("org_a", "org", true)];

    const rows = mergeClientTiers(space, org);

    expect(rows.map((r) => r.client.client_ref)).toEqual(["sp_1", "sp_2", "org_b", "org_a"]);
    expect(rows.find((r) => r.usedHere)?.client.client_ref).toBe("sp_1");
    expect(rows.find((r) => r.orgDefault)?.client.client_ref).toBe("org_a");
    const orgRow = rows.find((r) => r.client.client_ref === "org_a")!;
    expect(orgRow.inSpaceList && orgRow.inOrgList).toBe(true);
  });

  it("moves no row when the default changes", () => {
    const refs = (spaceDefault: string, orgDefault: string) =>
      mergeClientTiers(
        [
          client(orgDefault, "org", spaceDefault === orgDefault),
          client("sp_1", "space", spaceDefault === "sp_1"),
          client("sp_2", "space", spaceDefault === "sp_2"),
        ],
        [
          client("org_a", "org", orgDefault === "org_a"),
          client("org_b", "org", orgDefault === "org_b"),
        ],
      ).map((r) => r.client.client_ref);
    const order = ["sp_1", "sp_2", "org_a", "org_b"];

    expect(refs("org_a", "org_a")).toEqual(order);
    expect(refs("org_b", "org_b")).toEqual(order);
    expect(refs("sp_2", "org_b")).toEqual(order);
  });

  it("without the org tier, shows what the space list carries", () => {
    const rows = mergeClientTiers([client("org_a", "org", true)], undefined);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ level: "org", usedHere: true, orgDefault: false });
  });

  it("counts an org client's connections from the org list, where deleting it acts", () => {
    const space = [client("org_a", "org", true, 1), client("sp_1", "space", false, 3)];
    const rows = mergeClientTiers(space, [client("org_a", "org", true, 5)]);

    expect(rows.map((r) => [r.client.client_ref, r.connectionCount])).toEqual([
      ["sp_1", 3],
      ["org_a", 5],
    ]);
    expect(mergeClientTiers(space, undefined).map((r) => r.connectionCount)).toEqual([3, 1]);
  });
});

it("addresses only the exact auth key when restoring a client editor URL", () => {
  const value = integrationClientModalValue("key:extended", "icl_1");
  expect(integrationClientModalRef("key:extended", value)).toBe("icl_1");
  expect(integrationClientModalRef("key", value)).toBeNull();
  expect(integrationClientModalRef("key", "key:icl_2")).toBe("icl_2");
});

describe("clientDisplayName", () => {
  it("names an own client by its client_id", () => {
    expect(clientDisplayName(client("a", "space"))).toBe("a.apps.example.com");
  });

  it("names an adopted client by the platform's reference, available or not", () => {
    const adopted = { ...client("a", "org"), system_client_ref: "gmail-platform" };
    expect(clientDisplayName({ ...adopted, client_id: "sys_9f2c" })).toBe("gmail-platform");
    expect(clientDisplayName({ ...adopted, client_id: "", available: false })).toBe(
      "gmail-platform",
    );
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
