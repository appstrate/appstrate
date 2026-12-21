// SPDX-License-Identifier: Apache-2.0

/**
 * The LIVE half of the keyring boot guard (#1768): the default inventory boot actually runs,
 * against the test database. The decision itself is covered by injection in
 * `../../unit/keyring-boot-guard.test.ts`; a typo in the SQL or the adapter would refuse every
 * boot, and only a real database shows it.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { encrypt } from "@appstrate/connect";
import { modelProviderCredentials } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { seedModelConfigFor } from "../../helpers/seed.ts";
import { assertKeyringCoversCiphertexts } from "../../../src/lib/boot-guards/schema-invariants.ts";

describe("assertKeyringCoversCiphertexts — live inventory", () => {
  let orgId: string;
  let configId: string;

  beforeEach(async () => {
    await truncateAll();
    ({ orgId } = await createTestContext({ orgSlug: "keyringorg" }));
    configId = await seedModelConfigFor(orgId, "openai");
  });

  it("boots on ciphertexts the configured keyring opens", async () => {
    await db.insert(modelProviderCredentials).values({
      orgId,
      configId,
      label: "M",
      providerId: "openai",
      credentialsEncrypted: encrypt("sk-test"),
    });
    expect(await assertKeyringCoversCiphertexts()).toBeUndefined();
  });

  it("refuses, naming the kid and its column, for one row under a missing kid", async () => {
    await db.insert(modelProviderCredentials).values({
      orgId,
      configId,
      label: "M",
      providerId: "openai",
      credentialsEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}`,
    });
    await expect(assertKeyringCoversCiphertexts()).rejects.toThrow(
      "'k0gone' in model_provider_credentials.credentials_encrypted (1)",
    );
  });
});
