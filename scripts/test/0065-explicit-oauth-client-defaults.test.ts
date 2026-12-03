// SPDX-License-Identifier: Apache-2.0

/** Script `0065` against the test database: implicit OAuth client defaults become explicit. */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { integrationOauthClients, integrationSpaceDefaultClients } from "@appstrate/db/schema";
import { runExplicitOAuthClientDefaults } from "../migration/0065-explicit-oauth-client-defaults.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import { seedPackage, seedSpace } from "../../apps/api/test/helpers/seed.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find((e) => e.after === "0123")!;
const INTEGRATION = "@mig0065/service";
const lines: string[] = [];
const run = (apply: boolean) =>
  runExplicitOAuthClientDefaults({ apply, out: (line) => lines.push(line) });
const pending = async () => {
  const err = await assertNoPendingDataScripts(null, [ENTRY]).then(
    () => null,
    (e: Error) => e,
  );
  return err === null ? 0 : Number(/: (\d+) pending/.exec(err.message)![1]);
};
const choices = async () =>
  new Map(
    (await db.select().from(integrationSpaceDefaultClients)).map((r) => [
      `${r.spaceId}|${r.authKey}`,
      r.clientId,
    ]),
  );
const rowOf = async (id: string) =>
  (await db.select().from(integrationOauthClients).where(eq(integrationOauthClients.id, id)))[0]!;

describe("0065 — OAuth client defaults become explicit", () => {
  let ctx: TestContext;
  let spaceB: string;
  let clock = 0;

  const seed = async (opts: {
    spaceId: string | null;
    authKey: string;
    isDefault?: boolean;
    auto?: boolean;
  }) => {
    const [row] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        spaceId: opts.spaceId,
        integrationId: INTEGRATION,
        authKey: opts.authKey,
        clientId: `c-${clock}`,
        clientSecretEncrypted: opts.auto ? "" : "x",
        tokenEndpointAuthMethod: opts.auto ? "none" : null,
        ...(opts.auto ? { autoProvisioned: true, issuer: "https://as.example.com" } : {}),
        isDefault: opts.isDefault ?? false,
        // Creation order is the old fallback's order.
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)),
      })
      .returning({ id: integrationOauthClients.id });
    return row!.id;
  };

  // Ids by case.
  const ids: Record<string, string> = {};

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    clock = 0;
    ctx = await createTestContext({ orgSlug: "mig0065" });
    spaceB = (await seedSpace({ orgId: ctx.orgId, name: "B" })).id;
    await seedPackage({ id: INTEGRATION, orgId: ctx.orgId, type: "integration", source: "local" });
    const A = ctx.defaultSpaceId;

    // a: a flagged space row (not the oldest) beside an org flag → choice = the flagged row.
    ids.flaggedOld = await seed({ spaceId: A, authKey: "flagged" });
    ids.flagged = await seed({ spaceId: A, authKey: "flagged", isDefault: true });
    await seed({ spaceId: null, authKey: "flagged", isDefault: true });
    // b: no flag anywhere → the oldest own manual client.
    ids.fallbackOldest = await seed({ spaceId: A, authKey: "fallback" });
    await seed({ spaceId: A, authKey: "fallback" });
    await seed({ spaceId: A, authKey: "fallback", auto: true });
    // b skipped: the org flags a client for the auth, the space inherits.
    await seed({ spaceId: A, authKey: "orgflag" });
    ids.orgFlagged = await seed({ spaceId: null, authKey: "orgflag", isDefault: true });
    // c: an org tier with manual clients and none flagged → its oldest manual one (the auto one is skipped).
    await seed({ spaceId: null, authKey: "orgfallback", auto: true });
    ids.orgOldest = await seed({ spaceId: null, authKey: "orgfallback" });
    await seed({ spaceId: null, authKey: "orgfallback" });
    // Another space, own manual client, org tier with no clients at all.
    ids.otherSpace = await seed({ spaceId: spaceB, authKey: "solo" });
  });

  it("a dry run writes nothing", async () => {
    const before = await pending();
    expect(before).toBeGreaterThan(0);
    const dry = await run(false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(dry.flaggedSpaceChoices).toHaveLength(1);
    expect((await choices()).size).toBe(0);
    expect((await rowOf(ids.flagged!)).isDefault).toBe(true);
    expect(await pending()).toBe(before);
  });

  it("--apply preserves the effective defaults the old rules gave", async () => {
    const A = ctx.defaultSpaceId;
    await run(true);
    expect(lines.at(-1)).toBe("0065: APPLIED — committed.");
    const chosen = await choices();
    // a: the flagged row, not the oldest.
    expect(chosen.get(`${A}|flagged`)).toBe(ids.flagged!);
    // b: the oldest manual client, never the auto-provisioned one; none where the org flags one.
    expect(chosen.get(`${A}|fallback`)).toBe(ids.fallbackOldest!);
    expect(chosen.has(`${A}|orgflag`)).toBe(false);
    // b also reaches a space whose org has no client.
    expect(chosen.get(`${spaceB}|solo`)).toBe(ids.otherSpace!);
    // c: the oldest manual org client is flagged; a flagged one stays.
    expect((await rowOf(ids.orgOldest!)).isDefault).toBe(true);
    expect((await rowOf(ids.orgFlagged!)).isDefault).toBe(true);
    // d: no space row is flagged any more.
    const flaggedSpaceRows = (await db.select().from(integrationOauthClients)).filter(
      (r) => r.spaceId !== null && r.isDefault,
    );
    expect(flaggedSpaceRows).toEqual([]);
    expect(await pending()).toBe(0);
  });

  it("a second --apply writes nothing", async () => {
    await run(true);
    const again = await run(true);
    expect(again.flaggedSpaceChoices).toEqual([]);
    expect(again.fallbackSpaceChoices).toEqual([]);
    expect(again.orgDefaultsFlagged).toEqual([]);
    expect(again.spaceFlagsCleared).toBe(0);
    expect(await pending()).toBe(0);
  });

  it("a space with own clients, no choice and no org default is not pending, and the script still fixes it", async () => {
    await db.delete(integrationOauthClients);
    const only = await seed({ spaceId: ctx.defaultSpaceId, authKey: "bonly" });
    expect(await pending()).toBe(0);
    const result = await run(true);
    expect(result.fallbackSpaceChoices).toHaveLength(1);
    expect((await choices()).get(`${ctx.defaultSpaceId}|bonly`)).toBe(only);
  });

  it("does not override a space that already has a choice", async () => {
    await db.delete(integrationOauthClients);
    await seed({ spaceId: ctx.defaultSpaceId, authKey: "chosen" });
    const second = await seed({ spaceId: ctx.defaultSpaceId, authKey: "chosen" });
    await db.insert(integrationSpaceDefaultClients).values({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      integrationId: INTEGRATION,
      authKey: "chosen",
      clientId: second,
    });
    const result = await run(true);
    expect(result.fallbackSpaceChoices).toEqual([]);
    expect((await choices()).get(`${ctx.defaultSpaceId}|chosen`)).toBe(second);
  });
});
