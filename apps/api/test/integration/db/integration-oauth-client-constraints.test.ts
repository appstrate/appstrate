// SPDX-License-Identifier: Apache-2.0

/**
 * Constraints of `integration_oauth_clients`. An adoption of a platform client is representable
 * only as a credential-less row: `ioc_system_xor_own` (an adopting row carries no client id, secret,
 * method, redirect nor auto-provisioning; any other row carries a client id) and
 * `idx_ioc_one_adoption` (one adoption of a ref per organization). A default or auto-provisioned
 * client reaches every team space, only an administrator's own client records the server its
 * credentials were entered for, an authorization server holds one auto-provisioned client per
 * organization, and a chosen space is of the client's organization.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { findCause } from "@appstrate/core/error-cause";
import { integrationOauthClients, integrationOauthClientSpaces } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";

/** Resolves to the violated constraint's SQLSTATE and name (both drivers wrap the error). */
async function violation(run: Promise<unknown>): Promise<{ code: string; name: string }> {
  try {
    await run;
  } catch (error) {
    const cause = findCause(error, (c) => typeof c.code === "string" && c.code.startsWith("23"));
    if (cause)
      return {
        code: cause.code as string,
        name: (cause.constraint_name ?? cause.constraint) as string,
      };
    throw error;
  }
  throw new Error("expected a constraint violation");
}

const INTEGRATION = "@testorg/gmail";

describe("integration OAuth client constraints", () => {
  let ctx: TestContext;
  let base: {
    orgId: string;
    allTeamSpaces: boolean;
    integrationId: string;
    authKey: string;
  };

  const insert = (values: Partial<typeof integrationOauthClients.$inferInsert>) =>
    db
      .insert(integrationOauthClients)
      .values({
        ...base,
        clientId: null,
        clientSecretEncrypted: "",
        systemClientRef: "gmail-sys",
        ...values,
      } as typeof integrationOauthClients.$inferInsert)
      .returning({ id: integrationOauthClients.id });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    await seedPackage({ id: INTEGRATION, orgId: ctx.orgId, type: "integration", source: "local" });
    base = {
      orgId: ctx.orgId,
      allTeamSpaces: false,
      integrationId: INTEGRATION,
      authKey: "google",
    };
  });

  it("accepts a credential-less adopting row", async () => {
    const [row] = await insert({});
    expect(row?.id).toBeString();
  });

  it("refuses an adopting row that carries a client_id", async () => {
    expect(await violation(insert({ clientId: "own-client" }))).toEqual({
      code: "23514",
      name: "ioc_system_xor_own",
    });
  });

  it("refuses an adopting row that carries a secret", async () => {
    expect(await violation(insert({ clientSecretEncrypted: "enc-secret" }))).toEqual({
      code: "23514",
      name: "ioc_system_xor_own",
    });
  });

  it("refuses an adopting row that carries a method, a redirect or auto-provisioning", async () => {
    for (const extra of [
      { tokenEndpointAuthMethod: "none" as const },
      { redirectUri: "https://example.test/cb" },
      // An auto-provisioned row must reach every space, so only the adoption rule can refuse it.
      { autoProvisioned: true, allTeamSpaces: true },
    ]) {
      expect(await violation(insert(extra))).toEqual({ code: "23514", name: "ioc_system_xor_own" });
    }
  });

  it("refuses an own row with an empty client_id", async () => {
    expect(
      await violation(
        insert({ systemClientRef: null, clientId: "", clientSecretEncrypted: "enc" }),
      ),
    ).toEqual({ code: "23514", name: "ioc_system_xor_own" });
  });

  it("refuses an own row with a NULL client_id", async () => {
    expect(
      await violation(
        insert({ systemClientRef: null, clientId: null, clientSecretEncrypted: "enc" }),
      ),
    ).toEqual({ code: "23514", name: "ioc_system_xor_own" });
  });

  it("refuses an adopting row whose client_id is the empty string", async () => {
    expect(await violation(insert({ clientId: "" }))).toEqual({
      code: "23514",
      name: "ioc_system_xor_own",
    });
  });

  it("accepts an own row with a client_id", async () => {
    const [row] = await insert({
      systemClientRef: null,
      clientId: "own-client",
      clientSecretEncrypted: "enc",
    });
    expect(row?.id).toBeString();
  });

  it("holds one adoption of a ref per organization", async () => {
    await insert({});
    expect(await violation(insert({}))).toEqual({ code: "23505", name: "idx_ioc_one_adoption" });
    // Reach does not matter: the same ref adopted whole-org is still a duplicate.
    expect(await violation(insert({ allTeamSpaces: true }))).toEqual({
      code: "23505",
      name: "idx_ioc_one_adoption",
    });
  });

  it("lets an organization adopt two refs, and two organizations the same ref", async () => {
    const other = await createTestContext({ orgSlug: "otherorg" });
    await insert({});
    await insert({ systemClientRef: "gmail-sys-2" });
    await insert({ orgId: other.orgId });
    const rows = await db.select().from(integrationOauthClients);
    expect(rows).toHaveLength(3);
  });

  const own = { systemClientRef: null, clientId: "own-client", clientSecretEncrypted: "enc" };
  const auto = {
    systemClientRef: null,
    tokenEndpointAuthMethod: "none" as const,
    autoProvisioned: true,
    allTeamSpaces: true,
  };

  it("refuses a default or auto-provisioned client that does not reach every team space", async () => {
    expect(await violation(insert({ ...own, isDefault: true }))).toEqual({
      code: "23514",
      name: "ioc_default_reaches_all",
    });
    expect(await violation(insert({ ...auto, clientId: "auto", allTeamSpaces: false }))).toEqual({
      code: "23514",
      name: "ioc_auto_reaches_all",
    });
    await insert({ ...own, isDefault: true, allTeamSpaces: true });
  });

  it("holds one auto-provisioned client per organization and authorization server", async () => {
    const other = await createTestContext({ orgSlug: "otherorg" });
    await insert({ ...auto, clientId: "auto-1" });
    expect(await violation(insert({ ...auto, clientId: "auto-2" }))).toEqual({
      code: "23505",
      name: "idx_ioc_one_auto",
    });
    await insert({ ...auto, clientId: "auto-3", issuer: "https://as.example.com" });
    await insert({ ...auto, clientId: "auto-4", orgId: other.orgId });
  });

  it("records the server credentials were entered for on an administrator's own client alone, with its token origin", async () => {
    const registeredTokenOrigin = "https://idp.example.com";
    await insert({ ...own, registeredTokenOrigin });
    for (const values of [
      { registeredTokenOrigin },
      { ...own, registeredIssuer: registeredTokenOrigin },
      { ...auto, registeredTokenOrigin },
    ]) {
      expect(await violation(insert(values))).toEqual({
        code: "23514",
        name: "ioc_registered_server_is_manual",
      });
    }
  });

  it("refuses a chosen space of another organization, whichever organization the row names", async () => {
    const other = await createTestContext({ orgSlug: "otherorg" });
    const [client] = await insert(own);
    const choose = (orgId: string) =>
      db
        .insert(integrationOauthClientSpaces)
        .values({ clientId: client!.id, spaceId: other.defaultSpaceId, orgId });
    expect(await violation(choose(ctx.orgId))).toEqual({
      code: "23503",
      name: "iocs_space_org_fk",
    });
    expect(await violation(choose(other.orgId))).toEqual({
      code: "23503",
      name: "iocs_client_org_fk",
    });
  });
});
