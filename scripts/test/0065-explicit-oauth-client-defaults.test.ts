// SPDX-License-Identifier: Apache-2.0

/** Script `0065` against the test database: implicit OAuth client defaults become explicit. */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import {
  integrationOauthClients,
  organizationMembers,
  spacePackages,
  user as userTable,
} from "@appstrate/db/schema";
import {
  PENDING,
  runExplicitOAuthClientDefaults,
} from "../migration/0065-explicit-oauth-client-defaults.ts";
import {
  assertNoPendingDataScripts,
  PENDING_DATA_SCRIPTS,
} from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import {
  seedPackage,
  seedSpace,
  seedOrgOffer,
  seedSpaceClientChoice,
  seedSpacePackage,
  seedUnreachableSpace,
} from "../../apps/api/test/helpers/seed.ts";

const ENTRY = PENDING_DATA_SCRIPTS.find((e) => e.after === "0125")!;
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
/** The script's own copy of the guard's predicate, which must read what the guard reads. */
const scriptPending = async () =>
  toRows<{ pending: number }>(await db.execute(PENDING))[0]?.pending ?? 0;
const choices = async () =>
  new Map(
    (await db.select().from(spacePackages)).flatMap((r) =>
      Object.entries(r.oauthClientDefaults).map(([authKey, clientId]) => [
        `${r.spaceId}|${authKey}`,
        clientId,
      ]),
    ),
  );
const placementOf = async (spaceId: string) =>
  (
    await db
      .select()
      .from(spacePackages)
      .where(and(eq(spacePackages.spaceId, spaceId), eq(spacePackages.packageId, INTEGRATION)))
  )[0];
const rowOf = async (id: string) =>
  (await db.select().from(integrationOauthClients).where(eq(integrationOauthClients.id, id)))[0]!;

describe("0065 — OAuth client defaults become explicit", () => {
  let ctx: TestContext;
  let spaceB: string;
  let spaceC: string;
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
    spaceC = (await seedSpace({ orgId: ctx.orgId, name: "C" })).id;
    // Homed in A (placed there without a row), shared into B (a row), placed nowhere in C.
    await seedPackage({ id: INTEGRATION, orgId: ctx.orgId, type: "integration", source: "local" });
    await seedSpacePackage(spaceB, INTEGRATION, { enabled: true });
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
    // A space the integration is not placed in: its choice cannot be written.
    ids.unplaced = await seed({ spaceId: spaceC, authKey: "solo", isDefault: true });
  });

  it("a dry run writes nothing", async () => {
    const before = await pending();
    expect(before).toBeGreaterThan(0);
    const dry = await run(false);
    expect(lines.at(-1)).toContain("DRY RUN");
    expect(dry.flaggedSpaceChoices).toHaveLength(1);
    expect((await choices()).size).toBe(0);
    expect((await rowOf(ids.flagged!)).isDefault).toBe(true);
    expect(await placementOf(ctx.defaultSpaceId)).toBeUndefined();
    expect(await pending()).toBe(before);
  });

  it("--apply preserves the effective defaults the old rules gave", async () => {
    const A = ctx.defaultSpaceId;
    const result = await run(true);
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
    // A placed without a row: the row is created with the default `enabled` (off), never activated.
    expect(await placementOf(A)).toMatchObject({ enabled: false, placedByOffer: false });
    // B's existing row keeps its state.
    expect((await placementOf(spaceB))!.enabled).toBe(true);
    // C: no placement, no choice, reported.
    expect(await placementOf(spaceC)).toBeUndefined();
    expect(result.unplacedSpaceChoices).toEqual([
      { integrationId: INTEGRATION, authKey: "solo", clientId: ids.unplaced!, spaceId: spaceC },
    ]);
    expect(result.placementRowsCreated).toBe(1);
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

  it("the script's predicate reads what the guard reads", async () => {
    expect(await scriptPending()).toBe(await pending());
    await run(true);
    expect(await scriptPending()).toBe(await pending());
    await seed({ spaceId: spaceB, authKey: "again", isDefault: true });
    await seed({ spaceId: null, authKey: "again2" });
    expect(await scriptPending()).toBe(2);
    expect(await pending()).toBe(2);
  });

  it("a re-run after the release writes nothing: a space that chose to inherit stays so", async () => {
    await db.delete(integrationOauthClients);
    // After the release some space has chosen (the first space client writes one).
    const chosen = await seed({ spaceId: spaceB, authKey: "solo" });
    await seedSpaceClientChoice(spaceB, INTEGRATION, "solo", chosen);
    await seed({ spaceId: ctx.defaultSpaceId, authKey: "bonly" });
    expect(await pending()).toBe(0);
    const result = await run(true);
    expect(result.fallbackSpaceChoices).toEqual([]);
    expect((await choices()).has(`${ctx.defaultSpaceId}|bonly`)).toBe(false);
    expect(lines.at(-1)).toContain("nothing pending");
  });

  it("a database whose only implicit defaults are step b's is still made explicit", async () => {
    await db.delete(integrationOauthClients);
    // Every org tier flagged, no flagged space row, no choice anywhere: the guard reads 0.
    await seed({ spaceId: null, authKey: "flagged", isDefault: true });
    const oldest = await seed({ spaceId: spaceB, authKey: "solo" });
    await seed({ spaceId: spaceB, authKey: "solo" });
    expect(await pending()).toBe(0);
    const result = await run(true);
    expect(lines.at(-1)).toBe("0065: APPLIED — committed.");
    expect(result.fallbackSpaceChoices).toHaveLength(1);
    expect((await choices()).get(`${spaceB}|solo`)).toBe(oldest);
  });

  it("does not override a space that already has a choice while other rows are pending", async () => {
    const A = ctx.defaultSpaceId;
    await seed({ spaceId: A, authKey: "chosen" });
    const second = await seed({ spaceId: A, authKey: "chosen" });
    await seedSpaceClientChoice(A, INTEGRATION, "chosen", second);
    await run(true);
    expect((await choices()).get(`${A}|chosen`)).toBe(second);
  });

  it("an offer places it without a row: the created row is on and offer-only", async () => {
    await seedOrgOffer(ctx.orgId, INTEGRATION, { personalSpaces: "all", allTeamSpaces: true });
    await run(true);
    expect(await placementOf(spaceC)).toMatchObject({ enabled: true, placedByOffer: true });
    expect((await choices()).get(`${spaceC}|solo`)).toBe(ids.unplaced!);
  });

  it("two auths of one integration in one space land on a single created row", async () => {
    await seedOrgOffer(ctx.orgId, INTEGRATION, { personalSpaces: "all", allTeamSpaces: true });
    const second = await seed({ spaceId: spaceC, authKey: "second", isDefault: true });
    const result = await run(true);
    // A (home) and C (offer): one row each.
    expect(result.placementRowsCreated).toBe(2);
    expect((await placementOf(spaceC))!.oauthClientDefaults).toEqual({
      solo: ids.unplaced!,
      second,
    });
  });

  it("a personal space takes a choice only where an offer places the integration", async () => {
    const personal = await seedUnreachableSpace(ctx.orgId);
    const client = await seed({ spaceId: personal, authKey: "solo", isDefault: true });
    const before = await run(false);
    expect(before.unplacedSpaceChoices.map((c) => c.spaceId)).toContain(personal);
    await seedOrgOffer(ctx.orgId, INTEGRATION, { personalSpaces: "all", allTeamSpaces: true });
    await run(true);
    expect(await placementOf(personal)).toMatchObject({
      enabled: true,
      placedByOffer: true,
      oauthClientDefaults: { solo: client },
    });
  });

  it("an offer to every team space alone reaches team spaces, never a personal one", async () => {
    await seedOrgOffer(ctx.orgId, INTEGRATION, { personalSpaces: "none", allTeamSpaces: true });
    const personal = (
      await seedSpace({
        orgId: ctx.orgId,
        name: "O",
        ownerUserId: ctx.user.id,
        visibility: "private",
      })
    ).id;
    const personalClient = await seed({ spaceId: personal, authKey: "solo", isDefault: true });
    const result = await run(true);
    expect(await placementOf(spaceC)).toMatchObject({
      enabled: true,
      placedByOffer: true,
      oauthClientDefaults: { solo: ids.unplaced! },
    });
    expect(await placementOf(personal)).toBeUndefined();
    expect(result.unplacedSpaceChoices).toContainEqual({
      integrationId: INTEGRATION,
      authKey: "solo",
      clientId: personalClient,
      spaceId: personal,
    });
  });

  it("an offer to admins' personal spaces reaches only those, not a member's nor a team space", async () => {
    await seedOrgOffer(ctx.orgId, INTEGRATION, { personalSpaces: "admins", allTeamSpaces: false });
    // A plain member's personal space: not reached.
    const member = crypto.randomUUID();
    await db.insert(userTable).values({
      id: member,
      name: "Member",
      email: `member-${member}@test.com`,
      emailVerified: false,
      realm: "platform",
    });
    await db
      .insert(organizationMembers)
      .values({ orgId: ctx.orgId, userId: member, role: "member" });
    const memberPersonal = (
      await seedSpace({ orgId: ctx.orgId, name: "M", ownerUserId: member, visibility: "private" })
    ).id;
    const memberClient = await seed({ spaceId: memberPersonal, authKey: "solo", isDefault: true });
    // The owner's personal space: reached, so placed and active without a row.
    const ownerPersonal = (
      await seedSpace({
        orgId: ctx.orgId,
        name: "O",
        ownerUserId: ctx.user.id,
        visibility: "private",
      })
    ).id;
    const ownerClient = await seed({ spaceId: ownerPersonal, authKey: "solo", isDefault: true });

    const result = await run(true);
    // Team space C and the member's personal space: no row, no choice, reported.
    expect(await placementOf(spaceC)).toBeUndefined();
    expect(await placementOf(memberPersonal)).toBeUndefined();
    expect(result.unplacedSpaceChoices).toEqual(
      expect.arrayContaining([
        { integrationId: INTEGRATION, authKey: "solo", clientId: ids.unplaced!, spaceId: spaceC },
        {
          integrationId: INTEGRATION,
          authKey: "solo",
          clientId: memberClient,
          spaceId: memberPersonal,
        },
      ]),
    );
    expect(await placementOf(ownerPersonal)).toMatchObject({
      enabled: true,
      placedByOffer: true,
      oauthClientDefaults: { solo: ownerClient },
    });
  });

  it("a system integration is placed without a row: the row is created off, not offered", async () => {
    const SYSTEM = "@mig0065/system";
    await seedPackage({ id: SYSTEM, orgId: null, type: "integration", source: "system" });
    const [client] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: ctx.orgId,
        spaceId: spaceC,
        integrationId: SYSTEM,
        authKey: "solo",
        clientId: "sys-c",
        clientSecretEncrypted: "x",
        isDefault: true,
      })
      .returning({ id: integrationOauthClients.id });
    await run(true);
    const [row] = await db
      .select()
      .from(spacePackages)
      .where(and(eq(spacePackages.spaceId, spaceC), eq(spacePackages.packageId, SYSTEM)));
    expect(row).toMatchObject({
      enabled: false,
      placedByOffer: false,
      oauthClientDefaults: { solo: client!.id },
    });
  });
});
