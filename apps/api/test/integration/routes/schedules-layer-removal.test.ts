// SPDX-License-Identifier: Apache-2.0

/**
 * Removing a layer that names an integration's connection set — a member pin, an admin pin, an org
 * default — disables the schedules it leaves unnamed (`connection_set_unnamed`): the enabled ones
 * whose fired version uses the integration and that no `connection_overrides` key, pin or org
 * default names the set for afterwards, however many connections their actor holds. Each DELETE
 * answers how many it disabled. A connection delete that empties a member pin drops it, the same
 * removal, recorded as `connection_deleted`.
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { asRecord } from "@appstrate/core/safe-json";
import { isEmbeddedDb, reservePgConnection } from "@appstrate/db/client";
import * as storage from "@appstrate/db/storage";
import {
  auditEvents,
  integrationConnections,
  integrationOauthClients,
  spaceIntegrationDefaults,
  integrationPins,
  packages,
  schedules,
} from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { seedEndUser, seedSchedule } from "../../helpers/seed.ts";
import { seedDivergedAgent, seedSchedulableAgent } from "../../helpers/schedule-fixtures.ts";
import {
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../helpers/run-connection-fixtures.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { deactivatePackage } from "../../../src/services/space-packages.ts";
import {
  deleteSpaceDefault,
  upsertSpaceDefault,
} from "../../../src/services/space-integration-defaults-service.ts";
import { deletePin } from "../../../src/services/integration-pins-service.ts";
import { lockIntegrationGovernance } from "../../../src/services/governance-levels.ts";
import {
  disableSchedulesLeftUnnamedByLayers,
  pinLayer,
  removeNamingLayer,
  schedulesLayerMayName,
  type NamingLayer,
} from "../../../src/services/schedules-named-by-layer.ts";
import { readScheduleGovernance } from "../../../src/services/schedule-connections.ts";
import { createSchedule, loadSchedule, updateSchedule } from "../../../src/services/scheduler.ts";
import { AGENT_PACKAGES_BUCKET } from "../../../src/services/package-storage-keys.ts";
import { PLATFORM_WRITER } from "../../../src/services/assistant/lock.ts";

const app = getTestApp();

const AGENT = "@unnamed/agent";
const OTHER_AGENT = "@unnamed/other-agent";
const INTEGRATION = "@unnamed/svc";

const memberPinPath = (agent = AGENT) =>
  `/api/me/integration-pins/${agent}/integrations/${INTEGRATION}`;
const ADMIN_PIN_PATH = `/api/integrations/${INTEGRATION}/pins/${AGENT}`;
const ORG_DEFAULT_PATH = `/api/integrations/${INTEGRATION}/default`;

/** An agent manifest configuring the integration with `config`; `null` declares none. */
function agentManifest(
  id: string,
  config: Record<string, unknown> | null = { tools: ["search"] },
): Record<string, unknown> {
  return {
    name: id,
    version: "1.0.0",
    type: "agent",
    schema_version: "0.2",
    display_name: "Layer Removal Agent",
    ...(config
      ? {
          dependencies: { integrations: { [INTEGRATION]: "^1.0.0" } },
          integrations_configuration: { [INTEGRATION]: config },
        }
      : {}),
  };
}

describe("removing the layer that names a schedule's connection set", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "unnamed" });
    await seedConnectionTestIntegration(ctx, INTEGRATION);
    await seedAgent(AGENT);
  });

  async function seedAgent(id: string, config?: Record<string, unknown> | null): Promise<void> {
    await seedSchedulableAgent({
      id,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      manifest: agentManifest(id, config),
    });
  }

  /** An armed schedule of the context's user on `AGENT`, unless `overrides` say otherwise. */
  function armedSchedule(overrides: Partial<Parameters<typeof seedSchedule>[0]> = {}) {
    return seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      enabled: true,
      nextRunAt: new Date(Date.now() + 3_600_000),
      ...overrides,
    });
  }

  /** A connection of the context's user, shared into the space: what a pin or default may name. */
  async function sharedConnection(): Promise<string> {
    const id = await seedIntegrationConnection(ctx, INTEGRATION);
    await seedShares(id, [ctx.defaultSpaceId]);
    return id;
  }

  /** A pin on `agent`: the admin's (closed unless `open`), or `userId`'s own. */
  async function pin(
    connectionIds: string[],
    {
      userId = null,
      agent = AGENT,
      open = false,
    }: { userId?: string | null; agent?: string; open?: boolean } = {},
  ): Promise<void> {
    await db.insert(integrationPins).values({
      spaceId: ctx.defaultSpaceId,
      packageId: agent,
      integrationId: INTEGRATION,
      userId,
      connectionIds,
      allowAdditionalConnections: open,
    });
  }

  const ownPin = (ids: string[], agent = AGENT) => pin(ids, { userId: ctx.user.id, agent });

  async function spaceDefault(connectionIds: string[], enforce = false): Promise<void> {
    await db.insert(spaceIntegrationDefaults).values({
      spaceId: ctx.defaultSpaceId,
      integrationId: INTEGRATION,
      connectionIds,
      enforce,
    });
  }

  /** DELETE `path` as the org owner; the count it answers. */
  async function remove(path: string): Promise<number> {
    const res = await app.request(path, { method: "DELETE", headers: authHeaders(ctx) });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { schedules_disabled_count: number };
    expect(Object.keys(body)).toEqual(["schedules_disabled_count"]);
    return body.schedules_disabled_count;
  }

  async function rowOf(id: string) {
    const [row] = await db.select().from(schedules).where(eq(schedules.id, id));
    return row!;
  }

  /** The schedules disabled for an unnamed set, by id. */
  async function unnamed(): Promise<string[]> {
    const rows = await db
      .select({ id: schedules.id })
      .from(schedules)
      .where(eq(schedules.disabledReason, "connection_set_unnamed"))
      .orderBy(asc(schedules.id));
    return rows.map((row) => row.id);
  }

  /** The ids of the still-enabled schedules among `rows`. */
  async function stillArmed(rows: { id: string }[]): Promise<string[]> {
    const enabled: string[] = [];
    for (const { id } of rows) if ((await rowOf(id)).enabled) enabled.push(id);
    return enabled;
  }

  /** The disabled schedules the removal's audit entry records, `null` when it records none. */
  async function auditedAs(action: string): Promise<string[] | null> {
    const [audit] = await db
      .select({ after: auditEvents.after })
      .from(auditEvents)
      .where(eq(auditEvents.action, action));
    const after = audit!.after as { disabledScheduleIds: string[] } | null;
    return after ? [...after.disabledScheduleIds].sort() : null;
  }

  async function withScheduleDisableFailure(check: () => Promise<void>): Promise<void> {
    await db.execute(sql`CREATE FUNCTION refuse_schedule_disable_fn() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'schedule disable failed'; END $$ LANGUAGE plpgsql`);
    await db.execute(sql`CREATE TRIGGER refuse_schedule_disable_trg BEFORE UPDATE ON package_schedules
      FOR EACH ROW WHEN (NEW.enabled = false) EXECUTE FUNCTION refuse_schedule_disable_fn()`);
    try {
      await check();
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_schedule_disable_trg ON package_schedules`);
      await db.execute(sql`DROP FUNCTION refuse_schedule_disable_fn()`);
    }
  }

  describe("a member pin — DELETE /api/me/integration-pins/{agent}/integrations/{integration}", () => {
    for (const held of [2, 1]) {
      // The verdict does not count the actor's connections: one would bind by fallback.
      it(`disables the schedule the pin named the set for, its actor holding ${held} connection(s)`, async () => {
        const pinned = await seedIntegrationConnection(ctx, INTEGRATION);
        if (held === 2) await seedIntegrationConnection(ctx, INTEGRATION);
        await ownPin([pinned]);
        const schedule = await armedSchedule();

        expect(await remove(memberPinPath())).toBe(1);
        expect(await rowOf(schedule.id)).toMatchObject({
          enabled: false,
          disabledReason: "connection_set_unnamed",
          nextRunAt: null,
          connectionOverrides: null,
        });
        expect(await auditedAs("integration.member_pin.deleted")).toEqual([schedule.id]);
      });
    }

    for (const [what, set] of [
      ["to none", []],
      ["an unreachable connection", [crypto.randomUUID()]],
    ] as const) {
      // The pin decided the fire without binding: a warning, then an error, carry its source.
      it(`disables the schedule of a pin naming ${what}`, async () => {
        await seedIntegrationConnection(ctx, INTEGRATION);
        await ownPin([...set]);
        const schedule = await armedSchedule();

        expect(await remove(memberPinPath())).toBe(1);
        expect(await unnamed()).toEqual([schedule.id]);
      });
    }

    it("spares a schedule naming its own set, another member's, another agent's and a paused one", async () => {
      const pinned = await seedIntegrationConnection(ctx, INTEGRATION);
      await ownPin([pinned]);
      await seedAgent(OTHER_AGENT);
      const colleague = await memberContext(ctx, "member");
      const bound = await armedSchedule();
      const spared = [
        await armedSchedule({ connectionOverrides: { [INTEGRATION]: [pinned] } }),
        await armedSchedule({ connectionOverrides: { [INTEGRATION]: [] } }),
        await armedSchedule({ userId: colleague.user.id }),
        await armedSchedule({ packageId: OTHER_AGENT }),
      ];
      const paused = await armedSchedule({ enabled: false, nextRunAt: null });

      expect(await remove(memberPinPath())).toBe(1);
      expect(await unnamed()).toEqual([bound.id]);
      expect(await stillArmed(spared)).toEqual(spared.map((s) => s.id));
      expect(await rowOf(paused.id)).toMatchObject({ enabled: false, disabledReason: null });
    });

    it("spares a schedule a soft org default still names the set for", async () => {
      const shared = await sharedConnection();
      await ownPin([shared]);
      await spaceDefault([shared]);
      const schedule = await armedSchedule();

      expect(await remove(memberPinPath())).toBe(0);
      expect((await rowOf(schedule.id)).enabled).toBe(true);
      expect(await auditedAs("integration.member_pin.deleted")).toBeNull();
    });

    it("spares a schedule an admin pin governs", async () => {
      const shared = await sharedConnection();
      await pin([shared]);
      await ownPin([shared]);
      const schedule = await armedSchedule();

      expect(await remove(memberPinPath())).toBe(0);
      expect((await rowOf(schedule.id)).enabled).toBe(true);
    });

    for (const [fired, config] of [
      ["no integration", null],
      ["the integration inert", { tools: [] }],
    ] as const) {
      // The draft declares it with a tool: only the schedule firing the draft uses it.
      it(`judges the version each schedule fires — published declares ${fired}`, async () => {
        const QUIET = "@unnamed/quiet";
        await seedDivergedAgent({
          id: QUIET,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          published: agentManifest(QUIET, config),
          draft: agentManifest(QUIET),
        });
        await ownPin([await seedIntegrationConnection(ctx, INTEGRATION)], QUIET);
        const published = await armedSchedule({ packageId: QUIET });
        const draft = await armedSchedule({ packageId: QUIET, versionOverride: "draft" });

        expect(await remove(memberPinPath(QUIET))).toBe(1);
        expect(await unnamed()).toEqual([draft.id]);
        expect((await rowOf(published.id)).enabled).toBe(true);
      });
    }

    it("judges a schedule whose connection_overrides names only another integration", async () => {
      await ownPin([await seedIntegrationConnection(ctx, INTEGRATION)]);
      const schedule = await armedSchedule({
        connectionOverrides: { "@unnamed/other-svc": [crypto.randomUUID()] },
      });

      expect(await remove(memberPinPath())).toBe(1);
      expect(await unnamed()).toEqual([schedule.id]);
    });

    it("spares a schedule whose version does not resolve: its fire fails on its own", async () => {
      await ownPin([await seedIntegrationConnection(ctx, INTEGRATION)]);
      const schedule = await armedSchedule({ versionOverride: "9.9.9" });

      expect(await remove(memberPinPath())).toBe(0);
      expect((await rowOf(schedule.id)).enabled).toBe(true);
    });

    // The agent selects no tool: only the integration's draft, with a default one, makes it run.
    it("judges each schedule under its own dependency_overrides", async () => {
      const DEFAULTED = "@unnamed/defaulted";
      await seedAgent(DEFAULTED, {});
      const [integration] = await db.select().from(packages).where(eq(packages.id, INTEGRATION));
      await db
        .update(packages)
        .set({
          draftManifest: { ...asRecord(integration!.draftManifest), default_tools: ["search"] },
        })
        .where(eq(packages.id, INTEGRATION));
      await ownPin([await seedIntegrationConnection(ctx, INTEGRATION)], DEFAULTED);
      const published = await armedSchedule({ packageId: DEFAULTED });
      const draft = await armedSchedule({
        packageId: DEFAULTED,
        dependencyOverrides: { [INTEGRATION]: "draft" },
      });

      expect(await remove(memberPinPath(DEFAULTED))).toBe(1);
      expect(await unnamed()).toEqual([draft.id]);
      expect((await rowOf(published.id)).enabled).toBe(true);
    });

    // Off in the space, the fire starts without the integration; back on, it would take the fallback.
    it("disables the schedule while the space has the integration switched off", async () => {
      await ownPin([await seedIntegrationConnection(ctx, INTEGRATION)]);
      const schedule = await armedSchedule();
      await deactivatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);

      expect(await remove(memberPinPath())).toBe(1);
      expect(await unnamed()).toEqual([schedule.id]);
    });

    it("answers 0 and disables nothing when there is no pin", async () => {
      await seedIntegrationConnection(ctx, INTEGRATION);
      const schedule = await armedSchedule();

      expect(await remove(memberPinPath())).toBe(0);
      expect((await rowOf(schedule.id)).enabled).toBe(true);
    });
  });

  describe("an admin pin — DELETE /api/integrations/{integration}/pins/{agent}", () => {
    it("disables the schedules of every actor an OPEN pin named the set for, sparing an actor with a pin of their own", async () => {
      const shared = await sharedConnection();
      await pin([shared], { open: true });
      const colleague = await memberContext(ctx, "member");
      // An addition outside the floor: the pin outlives the open floor (one within it would not).
      await pin([shared, await sharedConnection()], { userId: colleague.user.id });
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const bound = [
        await armedSchedule(),
        await armedSchedule({ userId: null, endUserId: endUser.id }),
      ];
      const pinnedByActor = await armedSchedule({ userId: colleague.user.id });

      expect(await remove(ADMIN_PIN_PATH)).toBe(2);
      const disabled = bound.map((s) => s.id).sort();
      expect(await unnamed()).toEqual(disabled);
      expect((await rowOf(pinnedByActor.id)).enabled).toBe(true);
      expect(await auditedAs("integration.pin.deleted")).toEqual(disabled);
    });

    it("a CLOSED pin purges the member pins it masked: the schedule relying on one is disabled too", async () => {
      const shared = await sharedConnection();
      await pin([shared]);
      const colleague = await memberContext(ctx, "member");
      await pin([shared], { userId: colleague.user.id });
      const bound = await armedSchedule();
      const pinnedByActor = await armedSchedule({ userId: colleague.user.id });

      // The open-pin case above is the control: there the same member pin spares its schedule.
      expect(await remove(ADMIN_PIN_PATH)).toBe(2);
      const disabled = [bound.id, pinnedByActor.id].sort();
      expect(await unnamed()).toEqual(disabled);
      expect(await db.select().from(integrationPins)).toEqual([]);
      expect(await auditedAs("integration.pin.deleted")).toEqual(disabled);
    });

    // Judged under the governance lock: a storage round-trip per fired version would lengthen it.
    it("judges the published version by its catalog manifest, never reading its archive", async () => {
      await pin([await sharedConnection()]);
      const schedule = await armedSchedule();
      // An unreachable archive store: a read would fail the removal, or be counted below.
      const original = storage.downloadFile;
      const downloadSpy = spyOn(storage, "downloadFile").mockImplementation(
        async (bucket, path) => {
          if (bucket === AGENT_PACKAGES_BUCKET) throw new Error("storage unreachable");
          return original(bucket, path);
        },
      );
      try {
        expect(await remove(ADMIN_PIN_PATH)).toBe(1);
        const archiveReads = downloadSpy.mock.calls.filter(
          ([bucket]) => bucket === AGENT_PACKAGES_BUCKET,
        );
        expect(archiveReads).toEqual([]);
      } finally {
        downloadSpy.mockRestore();
      }
      expect(await unnamed()).toEqual([schedule.id]);
    });

    it("spares them all when an org default names the set", async () => {
      const shared = await sharedConnection();
      await pin([shared]);
      await spaceDefault([shared]);
      const endUser = await seedEndUser({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
      const spared = [
        await armedSchedule(),
        await armedSchedule({ userId: null, endUserId: endUser.id }),
      ];

      expect(await remove(ADMIN_PIN_PATH)).toBe(0);
      expect(await stillArmed(spared)).toEqual(spared.map((s) => s.id));
    });
  });

  describe("an org default — DELETE /api/integrations/{integration}/default", () => {
    for (const enforce of [false, true]) {
      it(`disables across agents what the ${enforce ? "enforced" : "soft"} default named the set for, sparing what another layer names`, async () => {
        const PLAIN = "@unnamed/plain";
        const PINNED = "@unnamed/pinned";
        await seedAgent(OTHER_AGENT);
        await seedAgent(PLAIN, null);
        await seedAgent(PINNED);
        const shared = await sharedConnection();
        await spaceDefault([shared], enforce);
        await pin([shared], { agent: PINNED });
        const colleague = await memberContext(ctx, "member");
        await pin([shared], { userId: colleague.user.id });
        // Under the enforced floor an override narrowing it added nothing: it goes too (A).
        const withinFloor = await armedSchedule({ connectionOverrides: { [INTEGRATION]: [] } });
        // The enforced default purged the colleague's pin it masked (I): their schedule is unnamed.
        const pinnedByActor = await armedSchedule({ userId: colleague.user.id });
        const bound = [
          await armedSchedule(),
          await armedSchedule({ packageId: OTHER_AGENT }),
          ...(enforce ? [withinFloor, pinnedByActor] : []),
        ];
        const spared = [
          await armedSchedule({ packageId: PLAIN }),
          await armedSchedule({ packageId: PINNED }),
          ...(enforce ? [] : [withinFloor, pinnedByActor]),
        ];

        expect(await remove(ORG_DEFAULT_PATH)).toBe(bound.length);
        const disabled = bound.map((s) => s.id).sort();
        expect(await unnamed()).toEqual(disabled);
        expect(await stillArmed(spared)).toEqual(spared.map((s) => s.id));
        expect(await auditedAs("integration.org_default.deleted")).toEqual(disabled);
      });
    }

    it("an enforced default's PUT and DELETE purge the member pins it masks, and audit them (#2043 I)", async () => {
      await seedAgent(OTHER_AGENT);
      const shared = await sharedConnection();
      const colleague = await memberContext(ctx, "member");
      await ownPin([shared]);
      /** The `memberPinsCleared` of the last `action` audit entry. */
      const clearedBy = async (action: string) => {
        const rows = await db
          .select({ after: auditEvents.after })
          .from(auditEvents)
          .where(eq(auditEvents.action, action))
          .orderBy(asc(auditEvents.id));
        return asRecord(rows.at(-1)!.after).memberPinsCleared;
      };

      const res = await app.request(ORG_DEFAULT_PATH, {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ connection_ids: [shared], enforce: true }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await clearedBy("integration.org_default.upserted")).toEqual([
        {
          spaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          agentPackageId: AGENT,
          connectionIds: [shared],
        },
      ]);

      // Written past the write rule while the default is enforced: its DELETE purges it too, and
      // the schedule that relied on it is left unnamed.
      await pin([shared], { userId: colleague.user.id, agent: OTHER_AGENT });
      const relied = await armedSchedule({ userId: colleague.user.id, packageId: OTHER_AGENT });
      expect(await remove(ORG_DEFAULT_PATH)).toBe(1);
      expect(await unnamed()).toEqual([relied.id]);
      expect(await clearedBy("integration.org_default.deleted")).toEqual([
        {
          spaceId: ctx.defaultSpaceId,
          userId: colleague.user.id,
          agentPackageId: OTHER_AGENT,
          connectionIds: [shared],
        },
      ]);
      expect(await db.select().from(integrationPins)).toEqual([]);
    });
  });

  describe("removing an imposed floor never changes what a stored selection means (#2043 A)", () => {
    /**
     * A floor of two shared connections and one schedule per selection shape. `within` strictly
     * narrow the floor (`[]`, a strict subset, the same subset repeated in another case); `whole`
     * names the floor itself in another order and case, which binds the same ungoverned (H);
     * `outside` names an addition, `noKey` names nothing (another layer, when the case keeps one,
     * names its set).
     */
    async function selections() {
      const [a, b, c] = [
        await sharedConnection(),
        await sharedConnection(),
        await sharedConnection(),
      ];
      const floor = [a, b];
      const within = [
        await armedSchedule({ connectionOverrides: { [INTEGRATION]: [] } }),
        await armedSchedule({ connectionOverrides: { [INTEGRATION]: [a] } }),
        await armedSchedule({ connectionOverrides: { [INTEGRATION]: [a.toUpperCase(), a] } }),
      ];
      const whole = await armedSchedule({
        connectionOverrides: { [INTEGRATION]: [b.toUpperCase(), a] },
      });
      const outside = await armedSchedule({ connectionOverrides: { [INTEGRATION]: [a, c] } });
      const noKey = await armedSchedule();
      return { floor, a, b, c, within, whole, outside, noKey };
    }

    for (const open of [false, true]) {
      it(`an admin pin DELETE (${open ? "open" : "closed"}) disables the schedules strictly narrowing its floor`, async () => {
        const { floor, a, b, c, within, whole, outside, noKey } = await selections();
        await pin(floor, { open });
        await spaceDefault([a]); // soft: names the set of the schedule with no key
        const colleague = await memberContext(ctx, "member");
        const other = await memberContext(ctx, "member");
        const third = await memberContext(ctx, "member");
        await pin([], { userId: colleague.user.id });
        await pin([a, c], { userId: other.user.id });
        await pin([b, a], { userId: third.user.id });

        expect(await remove(ADMIN_PIN_PATH)).toBe(within.length);
        const disabled = within.map((s) => s.id).sort();
        expect(await unnamed()).toEqual(disabled);
        expect(await stillArmed([whole, outside, noKey])).toEqual([whole.id, outside.id, noKey.id]);
        expect(await auditedAs("integration.pin.deleted")).toEqual(disabled);
        // Open: the member pin narrowing the floor goes; the one adding a connection and the one
        // naming the whole floor stay.
        const memberPins = await db
          .select({ userId: integrationPins.userId })
          .from(integrationPins);
        expect(memberPins.map((p) => p.userId).sort()).toEqual(
          open ? [other.user.id, third.user.id].sort() : [],
        );
      });
    }

    it("an admin pin DELETE of `[]` disables no schedule selecting `[]`: nothing narrows an empty floor (H)", async () => {
      await pin([]);
      const empty = await armedSchedule({ connectionOverrides: { [INTEGRATION]: [] } });

      expect(await remove(ADMIN_PIN_PATH)).toBe(0);
      expect(await stillArmed([empty])).toEqual([empty.id]);
    });

    it("an admin pin DELETE under an enforced default leaves them: a floor still governs", async () => {
      const { floor, within } = await selections();
      await pin(floor);
      await spaceDefault(floor, true);

      expect(await remove(ADMIN_PIN_PATH)).toBe(0);
      expect(await stillArmed(within)).toEqual(within.map((s) => s.id));
    });

    it("an enforced default DELETE disables them, sparing an agent an admin pin still governs", async () => {
      const PINNED = "@unnamed/pinned";
      await seedAgent(PINNED);
      const { floor, within, whole, outside, noKey } = await selections();
      await spaceDefault(floor, true);
      await pin(floor, { agent: PINNED });
      const governed = await armedSchedule({
        packageId: PINNED,
        connectionOverrides: { [INTEGRATION]: [] },
      });

      // The schedule with no key is left unnamed by the default's removal, the existing rule.
      expect(await remove(ORG_DEFAULT_PATH)).toBe(within.length + 1);
      expect(await unnamed()).toEqual([...within, noKey].map((s) => s.id).sort());
      expect(await stillArmed([whole, outside, governed])).toEqual([
        whole.id,
        outside.id,
        governed.id,
      ]);
    });

    it("writing an enforced default back soft (PUT enforce: false) disables them, and audits them", async () => {
      const { floor, within, whole, outside, noKey } = await selections();
      await spaceDefault(floor, true);

      const put = (enforce: boolean) =>
        app.request(ORG_DEFAULT_PATH, {
          method: "PUT",
          headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
          body: JSON.stringify({ connection_ids: floor, enforce }),
        });
      const res = await put(false);
      expect(res.status, await res.clone().text()).toBe(200);
      const disabled = within.map((s) => s.id).sort();
      // The stored default, and how many schedules the write disabled.
      expect(await res.json()).toMatchObject({
        connection_ids: floor,
        enforce: false,
        schedules_disabled_count: disabled.length,
      });
      expect(await unnamed()).toEqual(disabled);
      expect(await stillArmed([whole, outside, noKey])).toEqual([whole.id, outside.id, noKey.id]);
      const [audit] = await db
        .select({ after: auditEvents.after })
        .from(auditEvents)
        .where(eq(auditEvents.action, "integration.org_default.upserted"));
      const after = asRecord(audit!.after);
      expect([...(after.disabledScheduleIds as string[])].sort()).toEqual(disabled);

      // Soft → soft, and soft → enforced, remove no floor: nothing more is disabled.
      const armed = await armedSchedule({ connectionOverrides: { [INTEGRATION]: [] } });
      for (const enforce of [false, true]) {
        const again = await put(enforce);
        expect(again.status).toBe(200);
        const body = (await again.json()) as { schedules_disabled_count: number };
        expect(body.schedules_disabled_count).toBe(0);
      }
      expect((await rowOf(armed.id)).enabled).toBe(true);
    });

    it("a soft write racing the enforcing one disables them whenever it lands last", async () => {
      const { floor, within } = await selections();
      await spaceDefault(floor);
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const write = (enforce: boolean) =>
        upsertSpaceDefault(scope, INTEGRATION, { connectionIds: floor, enforce });
      for (let round = 0; round < 4; round++) {
        // Fired together, in both orders. Soft last removes the floor the enforcing write imposed;
        // its candidates are read before its transaction, so they must not hang on what it reads
        // there (fails on PGlite too when they do, verified).
        const writes = round % 2 === 0 ? [write(false), write(true)] : [write(true), write(false)];
        await Promise.all(writes);

        const [stored] = await db.select().from(spaceIntegrationDefaults);
        expect(await stillArmed(within)).toEqual(stored!.enforce ? within.map((s) => s.id) : []);

        await db
          .update(schedules)
          .set({ enabled: true, disabledReason: null })
          .where(
            inArray(
              schedules.id,
              within.map((s) => s.id),
            ),
          );
        await db.update(spaceIntegrationDefaults).set({ enforce: false });
      }
    });
  });

  describe("a member pin dropped by a connection delete", () => {
    async function deleteConnection(id: string): Promise<void> {
      const res = await app.request(`/api/me/connections/${id}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
      expect(res.status, await res.clone().text()).toBe(204);
    }

    async function ownPins(): Promise<string[][]> {
      const rows = await db.select().from(integrationPins);
      return rows.map((row) => row.connectionIds);
    }

    it("disables the schedule of the pin DELETE /api/me/connections/{id} empties, sparing one naming another set", async () => {
      const gone = await seedIntegrationConnection(ctx, INTEGRATION);
      const kept = await seedIntegrationConnection(ctx, INTEGRATION);
      await ownPin([gone]);
      const bound = await armedSchedule();
      const named = await armedSchedule({ connectionOverrides: { [INTEGRATION]: [kept] } });

      await deleteConnection(gone);

      expect(await ownPins()).toEqual([]);
      expect(await rowOf(bound.id)).toMatchObject({
        enabled: false,
        disabledReason: "connection_deleted",
        nextRunAt: null,
        connectionOverrides: null,
      });
      expect(await rowOf(named.id)).toMatchObject({
        enabled: true,
        connectionOverrides: { [INTEGRATION]: [kept] },
      });
      expect(await auditedAs("integration.connection.deleted")).toEqual([bound.id]);
    });

    it("spares the schedule when the pin only shrinks", async () => {
      const gone = await seedIntegrationConnection(ctx, INTEGRATION);
      const kept = await seedIntegrationConnection(ctx, INTEGRATION);
      await ownPin([gone, kept]);
      const schedule = await armedSchedule();

      await deleteConnection(gone);

      expect(await ownPins()).toEqual([[kept]]);
      expect((await rowOf(schedule.id)).enabled).toBe(true);
      expect(await auditedAs("integration.connection.deleted")).toEqual([]);
    });

    // A patch read before the delete still lands: its compare-and-set is on `updated_at`.
    it("holds a schedule another layer still names without writing it", async () => {
      const gone = await seedIntegrationConnection(ctx, INTEGRATION);
      await ownPin([gone]);
      await spaceDefault([await sharedConnection()]);
      const schedule = await armedSchedule();

      await deleteConnection(gone);

      expect(await ownPins()).toEqual([]);
      const spared = await rowOf(schedule.id);
      expect(spared.enabled).toBe(true);
      expect(spared.updatedAt).toEqual(schedule.updatedAt);
    });

    /** An OAuth client of the space that minted `minted`. */
    async function clientMinting(minted: string[]): Promise<string> {
      const [client] = await db
        .insert(integrationOauthClients)
        .values({
          orgId: ctx.orgId,
          allTeamSpaces: false,
          integrationId: INTEGRATION,
          authKey: "primary",
          clientId: "byo-app",
          clientSecretEncrypted: "x",
        })
        .returning({ id: integrationOauthClients.id });
      await db
        .update(integrationConnections)
        .set({ clientRef: client!.id })
        .where(inArray(integrationConnections.id, minted));
      return client!.id;
    }

    async function deleteClient(clientId: string): Promise<void> {
      const res = await app.request(`/api/integrations/${INTEGRATION}/oauth-clients/${clientId}`, {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
      expect(res.status, await res.clone().text()).toBe(204);
    }

    for (const minting of [1, 2]) {
      // With two, the first forget shrinks the pin and the second drops it.
      it(`disables it when an OAuth client delete drops a pin of ${minting} minted connection(s)`, async () => {
        const minted: string[] = [];
        while (minted.length < minting) {
          minted.push(await seedIntegrationConnection(ctx, INTEGRATION));
        }
        const clientId = await clientMinting(minted);
        await ownPin(minted);
        const schedule = await armedSchedule();

        await deleteClient(clientId);

        expect(await ownPins()).toEqual([]);
        expect(await rowOf(schedule.id)).toMatchObject({
          enabled: false,
          disabledReason: "connection_deleted",
        });
        expect(await auditedAs("integration.oauth_client.deleted")).toEqual([schedule.id]);
      });
    }

    // A trigger inserts after the ordered row locks: resolution after the pin delete must still
    // find and disable the schedule in that same transaction.
    const doors = [
      {
        door: "DELETE /api/me/connections/{id}",
        audit: "integration.connection.deleted",
        remove: (gone: string) => deleteConnection(gone),
      },
      {
        door: "an OAuth client delete",
        audit: "integration.oauth_client.deleted",
        remove: async (gone: string) => deleteClient(await clientMinting([gone])),
      },
    ];
    for (const { door, audit, remove: removeBy } of doors) {
      it(`${door} disables a schedule armed on the pin it empties after the read of the fires`, async () => {
        const gone = await seedIntegrationConnection(ctx, INTEGRATION);
        await ownPin([gone]);
        const id = `sched_${crypto.randomUUID()}`;
        await db.execute(
          sql.raw(`CREATE OR REPLACE FUNCTION late_schedule_fn() RETURNS trigger AS $$
            BEGIN
              INSERT INTO package_schedules (id, package_id, org_id, space_id, user_id, enabled, cron_expression)
              VALUES ('${id}', OLD.package_id, '${ctx.orgId}', OLD.space_id, OLD.user_id, true, '0 * * * *');
              RETURN NULL;
            END $$ LANGUAGE plpgsql`),
        );
        await db.execute(sql`
          CREATE TRIGGER late_schedule_trg AFTER DELETE ON integration_pins
          FOR EACH ROW EXECUTE FUNCTION late_schedule_fn()`);
        try {
          await removeBy(gone);
        } finally {
          await db.execute(sql`DROP TRIGGER IF EXISTS late_schedule_trg ON integration_pins`);
          await db.execute(sql`DROP FUNCTION IF EXISTS late_schedule_fn()`);
        }

        expect(await ownPins()).toEqual([]);
        expect(await rowOf(id)).toMatchObject({
          enabled: false,
          disabledReason: "connection_deleted",
          nextRunAt: null,
        });
        expect(await auditedAs(audit)).toEqual([id]);
      });

      it(`${door} rolls back the connection and pin deletion if disabling a late schedule fails`, async () => {
        const gone = await seedIntegrationConnection(ctx, INTEGRATION);
        await ownPin([gone]);
        const clientId = door === "an OAuth client delete" ? await clientMinting([gone]) : null;
        const path = clientId
          ? `/api/integrations/${INTEGRATION}/oauth-clients/${clientId}`
          : `/api/me/connections/${gone}`;
        const id = `sched_${crypto.randomUUID()}`;
        await db.execute(
          sql.raw(`CREATE FUNCTION late_schedule_fn() RETURNS trigger AS $$
          BEGIN
            INSERT INTO package_schedules (id, package_id, org_id, space_id, user_id, enabled, cron_expression)
            VALUES ('${id}', OLD.package_id, '${ctx.orgId}', OLD.space_id, OLD.user_id, true, '0 * * * *');
            RETURN NULL;
          END $$ LANGUAGE plpgsql`),
        );
        await db.execute(sql`CREATE TRIGGER late_schedule_trg AFTER DELETE ON integration_pins
          FOR EACH ROW EXECUTE FUNCTION late_schedule_fn()`);
        try {
          await withScheduleDisableFailure(async () => {
            const response = await app.request(path, {
              method: "DELETE",
              headers: authHeaders(ctx),
            });
            expect(response.status).toBe(500);
          });
        } finally {
          await db.execute(sql`DROP TRIGGER late_schedule_trg ON integration_pins`);
          await db.execute(sql`DROP FUNCTION late_schedule_fn()`);
        }
        expect(
          await db.select().from(integrationConnections).where(eq(integrationConnections.id, gone)),
        ).toHaveLength(1);
        expect(await ownPins()).toHaveLength(1);
        expect(await db.select().from(schedules).where(eq(schedules.id, id))).toEqual([]);
        if (clientId)
          expect(
            await db
              .select()
              .from(integrationOauthClients)
              .where(eq(integrationOauthClients.id, clientId)),
          ).toHaveLength(1);
        // The failure left the old configuration intact, so an ordinary retry succeeds.
        const retried = await app.request(path, { method: "DELETE", headers: authHeaders(ctx) });
        expect(retried.status, await retried.clone().text()).toBe(204);
        expect(await ownPins()).toEqual([]);
      });
    }

    // The member pin is in the governance a write was judged under, re-checked behind the lock the
    // delete takes first. Sequential: that lock serializing the two in flight is not observable on
    // PGlite, so this holds without it.
    it("a create judged under the member pin a connection delete empties is refused, and stores nothing", async () => {
      const gone = await seedIntegrationConnection(ctx, INTEGRATION);
      await ownPin([gone]);
      const judgedGovernance = await readScheduleGovernance(ctx.defaultSpaceId, AGENT, ctx.user.id);
      await deleteConnection(gone);

      await expect(
        createSchedule(
          PLATFORM_WRITER,
          { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
          AGENT,
          { type: "user", id: ctx.user.id },
          { cronExpression: "0 * * * *", judgedGovernance },
        ),
      ).rejects.toMatchObject({ status: 409, code: "schedule_governance_changed" });
      expect(await db.select().from(schedules)).toEqual([]);
    });
  });

  describe("the current layers and atomic removal", () => {
    for (const kind of ["member_pin", "admin_pin", "space_default"] as const) {
      it(`counts the recreated ${kind} when judging the current connection set`, async () => {
        const connection = await sharedConnection();
        if (kind === "space_default") await spaceDefault([connection]);
        else await pin([connection], { userId: kind === "member_pin" ? ctx.user.id : null });
        const late = await armedSchedule();
        const current: NamingLayer =
          kind === "space_default"
            ? { kind, spaceId: ctx.defaultSpaceId, integrationId: INTEGRATION }
            : pinLayer(
                { spaceId: ctx.defaultSpaceId, integrationId: INTEGRATION, agentPackageId: AGENT },
                kind === "member_pin" ? ctx.user.id : null,
              );

        const disabled = await db.transaction(async (tx) => {
          await lockIntegrationGovernance(tx, current.spaceId, current.integrationId);
          return disableSchedulesLeftUnnamedByLayers(
            tx,
            [{ layer: current, scheduleIds: [late.id] }],
            "connection_set_unnamed",
          );
        });
        expect(disabled).toEqual([]);
        expect((await rowOf(late.id)).enabled).toBe(true);
      });
    }

    it("rolls back a removal when disabling a schedule written after the initial read fails", async () => {
      await ownPin([await sharedConnection()]);
      const current = layer();
      const id = `sched_${crypto.randomUUID()}`;
      await withScheduleDisableFailure(async () => {
        await expect(
          removeNamingLayer(current, async (tx) => {
            await lockIntegrationGovernance(tx, current.spaceId, current.integrationId);
            await tx.insert(schedules).values({
              id,
              packageId: AGENT,
              orgId: ctx.orgId,
              spaceId: ctx.defaultSpaceId,
              userId: ctx.user.id,
              enabled: true,
              cronExpression: "0 * * * *",
            });
            const [previous] = await tx.delete(integrationPins).returning();
            return { previous: previous ?? null };
          }),
        ).rejects.toMatchObject({ cause: { message: "schedule disable failed" } });
      });
      expect(await db.select().from(integrationPins)).toHaveLength(1);
      expect(await db.select().from(schedules).where(eq(schedules.id, id))).toEqual([]);
    });

    const layer = (): NamingLayer => ({
      kind: "member_pin",
      spaceId: ctx.defaultSpaceId,
      integrationId: INTEGRATION,
      agentPackageId: AGENT,
      userId: ctx.user.id,
    });

    it("disables, with the reason given, a schedule with no remaining layer", async () => {
      const late = await armedSchedule();

      expect(
        await db.transaction((tx) =>
          disableSchedulesLeftUnnamedByLayers(
            tx,
            [{ layer: layer(), scheduleIds: [late.id] }],
            "connection_deleted",
          ),
        ),
      ).toEqual([late.id]);
      expect(await rowOf(late.id)).toMatchObject({
        enabled: false,
        disabledReason: "connection_deleted",
        nextRunAt: null,
      });
    });

    it("spares it when another layer names the set by then", async () => {
      await spaceDefault([await sharedConnection()]);
      const late = await armedSchedule();

      expect(
        await db.transaction((tx) =>
          disableSchedulesLeftUnnamedByLayers(
            tx,
            [{ layer: layer(), scheduleIds: [late.id] }],
            "connection_deleted",
          ),
        ),
      ).toEqual([]);
      expect((await rowOf(late.id)).enabled).toBe(true);
    });
  });

  // The row-level helper re-reads current connection choices and layers after locking schedules.
  describe("writes landing between the read of the fires and the removal", () => {
    const pinLayer = () =>
      ({
        kind: "member_pin",
        spaceId: ctx.defaultSpaceId,
        integrationId: INTEGRATION,
        agentPackageId: AGENT,
        userId: ctx.user.id,
      }) as const;

    /** The pin's removal, run with the ids its read returned earlier. */
    function removePinWith(scheduleIds: string[]): Promise<string[]> {
      return db.transaction(async (tx) => {
        await tx.delete(integrationPins);
        return disableSchedulesLeftUnnamedByLayers(
          tx,
          [{ layer: pinLayer(), scheduleIds: scheduleIds }],
          "connection_set_unnamed",
        );
      });
    }

    it("spares a schedule a write names a set for, or pauses", async () => {
      const pinned = await seedIntegrationConnection(ctx, INTEGRATION);
      await ownPin([pinned]);
      const [named, paused, left] = [
        await armedSchedule(),
        await armedSchedule(),
        await armedSchedule(),
      ];
      const read = await schedulesLayerMayName(pinLayer());
      expect([...read].sort()).toEqual([named.id, paused.id, left.id].sort());

      await db
        .update(schedules)
        .set({ connectionOverrides: { [INTEGRATION]: [pinned] } })
        .where(eq(schedules.id, named.id));
      await db.update(schedules).set({ enabled: false }).where(eq(schedules.id, paused.id));

      expect(await removePinWith(read)).toEqual([left.id]);
      expect(await unnamed()).toEqual([left.id]);
      expect(await rowOf(paused.id)).toMatchObject({ enabled: false, disabledReason: null });
    });

    it("disables a schedule holding a key for the integration at the read, dropped before the removal", async () => {
      const pinned = await seedIntegrationConnection(ctx, INTEGRATION);
      await ownPin([pinned]);
      const schedule = await armedSchedule({ connectionOverrides: { [INTEGRATION]: [pinned] } });
      const read = await schedulesLayerMayName(pinLayer());

      await db
        .update(schedules)
        .set({ connectionOverrides: null })
        .where(eq(schedules.id, schedule.id));

      expect(await removePinWith(read)).toEqual([schedule.id]);
    });

    it("disables a schedule paused at the read and enabled before the removal", async () => {
      await ownPin([await seedIntegrationConnection(ctx, INTEGRATION)]);
      const schedule = await armedSchedule({ enabled: false, nextRunAt: null });
      const read = await schedulesLayerMayName(pinLayer());

      await db.update(schedules).set({ enabled: true }).where(eq(schedules.id, schedule.id));

      expect(await removePinWith(read)).toEqual([schedule.id]);
    });

    // The default's removal reads while the pin stands, and the pin's removal while the default does.
    it("disables a schedule the removal of its other layer spared in between", async () => {
      const shared = await sharedConnection();
      await ownPin([shared]);
      await spaceDefault([shared]);
      const schedule = await armedSchedule();
      const defaultLayer = {
        kind: "space_default",
        spaceId: ctx.defaultSpaceId,
        integrationId: INTEGRATION,
      } as const;
      const read = await schedulesLayerMayName(defaultLayer);

      expect(await remove(memberPinPath())).toBe(0);
      expect((await rowOf(schedule.id)).enabled).toBe(true);
      const disabled = await db.transaction(async (tx) => {
        await tx.delete(spaceIntegrationDefaults);
        return disableSchedulesLeftUnnamedByLayers(
          tx,
          [{ layer: defaultLayer, scheduleIds: read }],
          "connection_set_unnamed",
        );
      });

      expect(disabled).toEqual([schedule.id]);
      expect(await unnamed()).toEqual([schedule.id]);
    });
  });

  // Each has deleted its own layer and neither has committed: a verdict read by either now still
  // finds the other's layer, and both would spare the schedule.
  describe("the removals of a schedule's two layers in flight at once", () => {
    it.skipIf(isEmbeddedDb)("disables the schedule once", async () => {
      const shared = await sharedConnection();
      await ownPin([shared]);
      await spaceDefault([shared]);
      const schedule = await armedSchedule();
      const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
      const holder = (await reservePgConnection())!;
      const removals: Promise<unknown>[] = [];
      try {
        // Held on the schedule's row: both removals stop at their lock, their delete behind them.
        await holder.sql`BEGIN`;
        await holder.sql`SELECT id FROM package_schedules WHERE id = ${schedule.id} FOR UPDATE`;
        const pinRemoval = deletePin(PLATFORM_WRITER, scope, AGENT, INTEGRATION, ctx.user.id);
        const defaultRemoval = deleteSpaceDefault(scope, INTEGRATION);
        removals.push(pinRemoval, defaultRemoval);

        // The second waits on the first's tuple lock, not on the holder: follow the queue. Read
        // from pg_locks, live: pg_stat_activity is frozen at this transaction's first read of it.
        const bothQueued = async () => {
          const until = Date.now() + 3_000;
          while (Date.now() < until) {
            const [row] = await holder.sql<{ queued: number }[]>`
              WITH RECURSIVE waiting AS (
                SELECT pid FROM pg_locks
                WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))
                UNION
                SELECT l.pid FROM pg_locks l
                JOIN waiting w ON w.pid = ANY (pg_blocking_pids(l.pid))
                WHERE NOT l.granted
              )
              SELECT count(*)::int AS queued FROM waiting`;
            if (row?.queued === 2) return true;
            await Bun.sleep(10);
          }
          return false;
        };
        expect(await bothQueued()).toBe(true);
        await holder.sql`COMMIT`;

        const [byPin, byDefault] = await Promise.all([pinRemoval, defaultRemoval]);
        expect(byPin.previous).toEqual({
          connectionIds: [shared],
          allowAdditionalConnections: false,
        });
        expect(byDefault.previous).not.toBeNull();
        // The first through the lock spares it; the second reads its verdict after that commit.
        expect([...byPin.disabledScheduleIds, ...byDefault.disabledScheduleIds]).toEqual([
          schedule.id,
        ]);
        expect(await rowOf(schedule.id)).toMatchObject({
          enabled: false,
          disabledReason: "connection_set_unnamed",
        });
      } finally {
        await holder.sql`ROLLBACK`;
        holder.release();
        await Promise.allSettled(removals);
      }
    });
  });

  // A schedule write is judged on `db` outside any transaction, then stored: a floor removed in
  // between must still be judged against what it stored, or refuse to let it store it (#2043 A).
  describe("a schedule write racing the removal of the floor it was judged under", () => {
    const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
    const floors = [
      {
        name: "an admin pin",
        layer: (): NamingLayer => ({
          kind: "admin_pin",
          spaceId: ctx.defaultSpaceId,
          integrationId: INTEGRATION,
          agentPackageId: AGENT,
        }),
        impose: (ids: string[]) => pin(ids),
        remove: async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
          const [row] = await tx
            .delete(integrationPins)
            .where(and(eq(integrationPins.packageId, AGENT), isNull(integrationPins.userId)))
            .returning({ connectionIds: integrationPins.connectionIds });
          return row;
        },
      },
      {
        name: "an enforced org default",
        layer: (): NamingLayer => ({
          kind: "space_default",
          spaceId: ctx.defaultSpaceId,
          integrationId: INTEGRATION,
        }),
        impose: (ids: string[]) => spaceDefault(ids, true),
        remove: async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
          const [row] = await tx
            .delete(spaceIntegrationDefaults)
            .returning({ connectionIds: spaceIntegrationDefaults.connectionIds });
          return row;
        },
      },
    ];

    for (const floor of floors) {
      // The removal's candidates for the unnamed rule are read before its transaction; a schedule
      // stored after that read, selecting `[]` ("no addition" under the floor), must not survive it
      // meaning "no connection" (fails when the narrowing ones are judged from that read, verified).
      it(`the removal of ${floor.name} disables a schedule narrowing it stored after its read`, async () => {
        const imposed = await sharedConnection();
        await floor.impose([imposed]);
        const id = `sched_${crypto.randomUUID()}`;

        const { disabledScheduleIds } = await removeNamingLayer(floor.layer(), async (tx) => {
          // Lands here, on `tx` (PGlite has one connection): after the read, before the removal.
          await tx.insert(schedules).values({
            id,
            packageId: AGENT,
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            userId: ctx.user.id,
            enabled: true,
            cronExpression: "0 * * * *",
            connectionOverrides: { [INTEGRATION]: [] },
          });
          await lockIntegrationGovernance(tx, ctx.defaultSpaceId, INTEGRATION);
          const row = await floor.remove(tx);
          return { previous: row ?? null, removedFloor: row?.connectionIds ?? null };
        });

        expect(disabledScheduleIds).toEqual([id]);
        expect(await rowOf(id)).toMatchObject({
          enabled: false,
          disabledReason: "connection_set_unnamed",
        });
      });
    }

    /** `[]` under the admin pin of one connection: "no addition", judged while the pin stands. */
    async function judgedUnderPin() {
      await pin([await sharedConnection()]);
      return readScheduleGovernance(ctx.defaultSpaceId, AGENT, ctx.user.id);
    }
    const narrowing = { [INTEGRATION]: [] };
    const refusedAsChanged = { status: 409, code: "schedule_governance_changed" };

    it("a create judged under a floor removed before it stores is refused, and stores nothing", async () => {
      const judgedGovernance = await judgedUnderPin();
      await deletePin(PLATFORM_WRITER, scope(), AGENT, INTEGRATION, null);

      await expect(
        createSchedule(
          PLATFORM_WRITER,
          scope(),
          AGENT,
          { type: "user", id: ctx.user.id },
          {
            cronExpression: "0 * * * *",
            connectionOverrides: narrowing,
            judgedGovernance,
          },
        ),
      ).rejects.toMatchObject(refusedAsChanged);
      expect(await db.select().from(schedules)).toEqual([]);
    });

    it("a patch judged under a floor removed before it stores is refused, and writes nothing", async () => {
      // A soft default names its set once the pin is gone: the removal leaves the row as it was.
      await spaceDefault([await sharedConnection()]);
      const seeded = await armedSchedule();
      const judged = (await loadSchedule(seeded.id, scope()))!;
      const judgedGovernance = await judgedUnderPin();
      await deletePin(PLATFORM_WRITER, scope(), AGENT, INTEGRATION, null);

      await expect(
        updateSchedule(
          PLATFORM_WRITER,
          scope(),
          judged,
          { connectionOverrides: narrowing, judgedGovernance },
          null,
          undefined,
        ),
      ).rejects.toMatchObject(refusedAsChanged);
      expect(await rowOf(seeded.id)).toMatchObject({
        enabled: true,
        connectionOverrides: null,
        updatedAt: seeded.updatedAt,
      });
    });

    it("a write judged under the governance still standing stores its set", async () => {
      const judgedGovernance = await judgedUnderPin();

      const created = await createSchedule(
        PLATFORM_WRITER,
        scope(),
        AGENT,
        { type: "user", id: ctx.user.id },
        {
          cronExpression: "0 * * * *",
          connectionOverrides: narrowing,
          judgedGovernance,
        },
      );
      expect((await rowOf(created.id)).connectionOverrides).toEqual(narrowing);
      // The pin it was judged under goes after it stored: the removal sees it and disables it.
      expect(await remove(ADMIN_PIN_PATH)).toBe(1);
      expect(await unnamed()).toEqual([created.id]);
    });

    // Resolution runs after the removal callback, on its transaction, so it includes these rows.
    for (const owner of ["an admin pin", "a member pin"] as const) {
      it(`the removal of ${owner} disables a schedule relying on it stored after the read of the fires`, async () => {
        const userId = owner === "a member pin" ? ctx.user.id : null;
        await pin([await sharedConnection()], { userId });
        const id = `sched_${crypto.randomUUID()}`;

        const layer = pinLayer(
          { spaceId: ctx.defaultSpaceId, agentPackageId: AGENT, integrationId: INTEGRATION },
          userId,
        );
        const { disabledScheduleIds } = await removeNamingLayer(layer, async (tx) => {
          await lockIntegrationGovernance(tx, ctx.defaultSpaceId, INTEGRATION);
          // On `tx` (PGlite has one connection): after the read, committed with the removal.
          await tx.insert(schedules).values({
            id,
            packageId: AGENT,
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            userId: ctx.user.id,
            enabled: true,
            cronExpression: "0 * * * *",
          });
          const [row] = await tx
            .delete(integrationPins)
            .where(
              and(
                eq(integrationPins.packageId, AGENT),
                userId === null
                  ? isNull(integrationPins.userId)
                  : eq(integrationPins.userId, userId),
              ),
            )
            .returning({ connectionIds: integrationPins.connectionIds });
          return { previous: row ?? null };
        });

        expect(disabledScheduleIds).toEqual([id]);
        expect(await rowOf(id)).toMatchObject({
          enabled: false,
          disabledReason: "connection_set_unnamed",
        });
      });
    }

    /** The actor's own pin of one connection naming the set, judged while it stands. */
    async function judgedUnderOwnPin() {
      await ownPin([await sharedConnection()]);
      return readScheduleGovernance(ctx.defaultSpaceId, AGENT, ctx.user.id);
    }
    const removeOwnPin = () => deletePin(PLATFORM_WRITER, scope(), AGENT, INTEGRATION, ctx.user.id);

    // The member pin is in the fingerprint, and an armed write re-checks it with no override
    // stored (both fail without the member pin's layer and the re-check of every armed write).
    it("a create relying on the actor's member pin, removed before it stores, is refused and stores nothing", async () => {
      const judgedGovernance = await judgedUnderOwnPin();
      await removeOwnPin();

      await expect(
        createSchedule(
          PLATFORM_WRITER,
          scope(),
          AGENT,
          { type: "user", id: ctx.user.id },
          { cronExpression: "0 * * * *", judgedGovernance },
        ),
      ).rejects.toMatchObject(refusedAsChanged);
      expect(await db.select().from(schedules)).toEqual([]);
    });

    it("a patch arming a schedule on the actor's member pin, removed before it stores, is refused and writes nothing", async () => {
      // Paused: the removal leaves it as it was.
      const seeded = await armedSchedule({ enabled: false, nextRunAt: null });
      const judged = (await loadSchedule(seeded.id, scope()))!;
      const judgedGovernance = await judgedUnderOwnPin();
      await removeOwnPin();

      await expect(
        updateSchedule(
          PLATFORM_WRITER,
          scope(),
          judged,
          { enabled: true, judgedGovernance },
          null,
          undefined,
        ),
      ).rejects.toMatchObject(refusedAsChanged);
      expect(await rowOf(seeded.id)).toMatchObject({
        enabled: false,
        updatedAt: seeded.updatedAt,
      });
    });

    // It fires nothing, and arming it later is judged then (fails while any write storing a set
    // re-checks, verified).
    it("a patch leaving the schedule paused is not refused by a governance change", async () => {
      const seeded = await armedSchedule({ enabled: false, nextRunAt: null });
      const judged = (await loadSchedule(seeded.id, scope()))!;
      const judgedGovernance = await judgedUnderPin();
      await deletePin(PLATFORM_WRITER, scope(), AGENT, INTEGRATION, null);

      const updated = await updateSchedule(
        PLATFORM_WRITER,
        scope(),
        judged,
        { connectionOverrides: narrowing, judgedGovernance },
        null,
        undefined,
      );
      expect(updated).toMatchObject({ enabled: false, connection_overrides: narrowing });
    });
  });
});
