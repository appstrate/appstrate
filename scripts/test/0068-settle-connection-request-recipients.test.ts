// SPDX-License-Identifier: Apache-2.0

/** Script `0068` against the test database: covered recipients with a NULL `fulfilled_at` are settled. */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { db } from "@appstrate/db/client";
import {
  connectionRequestRecipients,
  connectionRequests,
  integrationConnections,
  integrationScopeSets,
} from "@appstrate/db/schema";
import { runSettleConnectionRequestRecipients } from "../migration/0068-settle-connection-request-recipients.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import {
  createTestContext,
  memberContext,
  type TestContext,
} from "../../apps/api/test/helpers/auth.ts";
import { seedPackage } from "../../apps/api/test/helpers/seed.ts";
import {
  GMAIL_SCOPE_CATALOG,
  googleOAuthAuth,
  localIntegrationManifest,
} from "../../apps/api/test/helpers/integration-manifests.ts";

const PACKAGE = "@mig0068/gmail";
const lines: string[] = [];
const run = (apply: boolean) =>
  runSettleConnectionRequestRecipients({ apply, out: (line) => lines.push(line) });

describe("0068 — covered recipients are settled", () => {
  let ctx: TestContext;
  let covered: string;
  let uncovered: string;
  let requestId: string;

  const fulfilledAt = async (userId: string) =>
    (
      await db
        .select({ at: connectionRequestRecipients.fulfilledAt })
        .from(connectionRequestRecipients)
        .where(
          and(
            eq(connectionRequestRecipients.requestId, requestId),
            eq(connectionRequestRecipients.userId, userId),
          ),
        )
    )[0]!.at;

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    ctx = await createTestContext({ orgSlug: "mig0068" });
    const other = await memberContext(ctx, "member", "operator");
    covered = ctx.user.id;
    uncovered = other.user.id;
    await seedPackage({
      id: PACKAGE,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: localIntegrationManifest({
        name: PACKAGE,
        displayName: "Gmail",
        description: "Gmail integration",
        auths: { google: googleOAuthAuth(GMAIL_SCOPE_CATALOG) },
      }),
    });
    const [set] = await db
      .insert(integrationScopeSets)
      .values({
        orgId: ctx.orgId,
        packageId: PACKAGE,
        authKey: "google",
        name: "Écriture",
        scopes: ["write"],
      })
      .returning({ id: integrationScopeSets.id });
    const [request] = await db
      .insert(connectionRequests)
      .values({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        packageId: PACKAGE,
        authKey: "google",
        scopeSetId: set!.id,
      })
      .returning({ id: connectionRequests.id });
    requestId = request!.id;
    await db.insert(connectionRequestRecipients).values([
      { requestId, userId: covered },
      { requestId, userId: uncovered },
    ]);
    await db.insert(integrationConnections).values({
      integrationId: PACKAGE,
      authKey: "google",
      accountId: "acct-0068",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: covered,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { x: "secret" } }),
      scopesGranted: ["read", "write"],
      label: "Connexion 0068",
    });
  });

  it("writes nothing on a dry run, settles the covered recipient once, then finds nothing to change", async () => {
    const dry = await run(false);
    expect(dry).toMatchObject({ orgs: 1, unsettledBefore: 2, unsettledAfter: null });
    expect(await fulfilledAt(covered)).toBeNull();

    const applied = await run(true);
    expect(applied.unsettledAfter).toBe(1);
    const stamp = await fulfilledAt(covered);
    expect(stamp).not.toBeNull();
    expect(await fulfilledAt(uncovered)).toBeNull();

    const again = await run(true);
    expect(again.unsettledAfter).toBe(1);
    expect(await fulfilledAt(covered)).toEqual(stamp);
    expect(await fulfilledAt(uncovered)).toBeNull();
  });
});
