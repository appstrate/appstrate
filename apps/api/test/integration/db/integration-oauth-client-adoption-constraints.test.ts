// SPDX-License-Identifier: Apache-2.0

/**
 * Constraints of `integration_oauth_clients` that make an adoption of a platform client
 * representable only as a credential-less row: `ioc_system_xor_own` (an adopting row carries no
 * client id, secret, method, redirect nor auto-provisioning; any other row carries a client id) and
 * `idx_ioc_one_adoption` (one adoption of a ref per tier).
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { findCause } from "@appstrate/core/error-cause";
import { integrationOauthClients } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpace } from "../../helpers/seed.ts";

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

describe("integration OAuth client adoption constraints", () => {
  let ctx: TestContext;
  let base: {
    orgId: string;
    homeSpaceId: string;
    allPersonalSpaces: false | "all";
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
      homeSpaceId: ctx.defaultSpaceId,
      allPersonalSpaces: false,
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
      { autoProvisioned: true, allPersonalSpaces: true, allTeamSpaces: true },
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

  it("holds one adoption of a ref per home space", async () => {
    await insert({});
    expect(await violation(insert({}))).toEqual({ code: "23505", name: "idx_ioc_one_adoption" });
    // Reach does not matter: the same ref adopted whole-org from the same home is still a duplicate.
    expect(await violation(insert({ allPersonalSpaces: true, allTeamSpaces: true }))).toEqual({
      code: "23505",
      name: "idx_ioc_one_adoption",
    });
  });

  it("lets two home spaces adopt the same ref, and one home adopt two refs", async () => {
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    await insert({});
    await insert({ homeSpaceId: other.id });
    await insert({ allPersonalSpaces: true, allTeamSpaces: true, systemClientRef: "gmail-sys-3" });
    await insert({ systemClientRef: "gmail-sys-2" });
    const rows = await db.select().from(integrationOauthClients);
    expect(rows).toHaveLength(4);
  });
});
