// SPDX-License-Identifier: Apache-2.0

import { integrationClientModalRef, integrationClientModalValue } from "../integration-clients";
import { describe, expect, it } from "bun:test";
import type { IntegrationClient } from "../../hooks/use-integrations";
import { clientDisplayName, mergeClientTiers, oauthClientCreateBody } from "../integration-clients";

function client(
  ref: string,
  source: IntegrationClient["source"],
  isDefault = false,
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
  };
}

describe("mergeClientTiers", () => {
  it("lists each client once, space first, and keeps both verdicts", () => {
    const space = [client("org_a", "org"), client("sp_1", "space", true), client("sp_2", "space")];
    const org = [client("org_b", "org"), client("org_a", "org", true)];

    const rows = mergeClientTiers(space, org);

    expect(rows.map((r) => r.client.client_ref)).toEqual(["sp_1", "sp_2", "org_a", "org_b"]);
    expect(rows.find((r) => r.usedHere)?.client.client_ref).toBe("sp_1");
    expect(rows.find((r) => r.orgDefault)?.client.client_ref).toBe("org_a");
    const orgRow = rows.find((r) => r.client.client_ref === "org_a")!;
    expect(orgRow.inSpaceList && orgRow.inOrgList).toBe(true);
  });

  it("without the org tier, shows what the space list carries", () => {
    const rows = mergeClientTiers([client("org_a", "org", true)], undefined);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ level: "org", usedHere: true, orgDefault: false });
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
    expect(oauthClientCreateBody({ source: "platform", systemClientRef: "sys_a" })).toEqual({
      system_client_ref: "sys_a",
    });
  });

  it("sends a confidential own client with its secret", () => {
    expect(
      oauthClientCreateBody({
        source: "own",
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
        source: "own",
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
