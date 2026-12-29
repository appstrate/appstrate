// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for scheduler CRUD functions.
 *
 * Uses real BullMQ + Redis (provided by test preload).
 * No mock.module on any src/ path.
 */

import { describe, it, expect, beforeEach, afterAll } from "bun:test";
import { PLATFORM_WRITER } from "../../../src/services/assistant/lock.ts";

// Catch stale fire-and-forget rejections from previous test cycles
// (e.g., ensureDefaultProfile racing with truncateAll)
process.on("unhandledRejection", () => {});
import { and, eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import {
  integrationConnections,
  spaceIntegrationDefaults,
  integrationPins,
  organizationMembers,
  runs,
  schedules,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";
import { Queue, type ConnectionOptions } from "bullmq";
import { truncateAll } from "../../helpers/db.ts";
import {
  createTestUser,
  createTestOrg,
  addOrgMember,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedPackage,
  seedPackageVersion,
  seedSpace,
  seedSpacePackage,
  seedEndUser,
  seedSchedule,
} from "../../helpers/seed.ts";
import {
  createJudgedSchedule,
  seedSchedulableAgent,
  updateJudgedSchedule,
} from "../../helpers/schedule-fixtures.ts";
import {
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../helpers/run-connection-fixtures.ts";
import { twoAuthApiIntegrationManifest } from "../../helpers/integration-manifests.ts";
import { activatePackage, deactivatePackage } from "../../../src/services/space-packages.ts";
import type { Actor } from "../../../src/lib/actor.ts";
import type { SpaceScope } from "../../../src/lib/scope.ts";
import { flushRedis, closeRedis } from "../../helpers/redis.ts";
import { describeRequiresRedis } from "../../helpers/tier.ts";
import {
  listSchedules,
  listPackageSchedules,
  loadSchedule,
  deleteSchedule,
  triggerScheduledRun,
  removeScheduleJobs,
} from "../../../src/services/scheduler.ts";
import { deleteOwnConnection } from "../../../src/services/integration-connections.ts";
import { unshareConnection } from "../../../src/services/connection-shares.ts";
import { leaveOrganization, updateMemberRole } from "../../../src/services/organizations.ts";
import { getRedisQueueConnection } from "../../../src/lib/redis.ts";
import { seedShares, testCaller } from "../../helpers/connection-shares.ts";

/**
 * An agent, published and active in the context's space, that REQUIRES each of `integrations`:
 * with nothing to bind, a fire's preflight answers an error for it, not a warning.
 */
async function seedAgentRequiring(
  ctx: TestContext,
  id: string,
  integrations: readonly string[],
): Promise<void> {
  for (const integration of integrations) {
    await seedConnectionTestIntegration(ctx, integration);
  }
  await seedSchedulableAgent({
    id,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    userId: ctx.user.id,
    manifest: {
      name: id,
      version: "1.0.0",
      type: "agent",
      schema_version: "0.2",
      display_name: "Fire Choice Agent",
      dependencies: { integrations: Object.fromEntries(integrations.map((i) => [i, "^1.0.0"])) },
      integrations_configuration: Object.fromEntries(
        integrations.map((i) => [i, { tools: ["search"], required: true }]),
      ),
    },
  });
}

interface FireOutcome {
  disables: boolean;
  /** The refusal the failed run names: the fire stopped on this verdict, not an earlier gate. */
  error: RegExp;
  /** A refusal of the same fire the failed run must not name. */
  not?: RegExp;
}

/** Fires `schedule` once: one failed run naming `error`, and the row disabled or untouched. */
async function expectFire(
  schedule: typeof schedules.$inferSelect,
  { disables, error, not }: FireOutcome,
): Promise<void> {
  await triggerScheduledRun(schedule.id);

  const fired = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
  expect(fired).toHaveLength(1);
  expect(fired[0]!.status).toBe("failed");
  const message = fired[0]!.error ?? "";
  expect(message).toMatch(error);
  if (not) expect(message).not.toMatch(not);
  const [row] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
  if (disables) {
    expect(message).toStartWith("Schedule disabled: ");
    expect(row).toMatchObject({
      enabled: false,
      disabledReason: "connection_choice_invalid",
      nextRunAt: null,
      connectionOverrides: schedule.connectionOverrides,
    });
  } else {
    expect(message).not.toStartWith("Schedule disabled");
    expect(row).toEqual(schedule);
  }
}

/** A stamp-bumping write that keeps the schedule enabled, as any governed write of it does. */
async function renameBumpingStamp(scheduleId: string): Promise<void> {
  await db
    .update(schedules)
    .set({ name: "renamed", updatedAt: sql`${schedules.updatedAt} + interval '1 second'` })
    .where(eq(schedules.id, scheduleId));
}

/** The one-space list, as `GET /api/schedules` calls it for a caller reading every run. */
function listSchedulesIn(scope: SpaceScope, actor: Actor) {
  return listSchedules(
    scope.orgId,
    [{ spaceId: scope.spaceId, permissions: new Set(["runs:read-all"]) }],
    actor,
  );
}

// Real BullMQ repeatable-job semantics — skipped in tier0 (in-memory queue).
describeRequiresRedis("scheduler service", () => {
  let userId: string;
  let orgId: string;
  let orgSlug: string;
  let defaultSpaceId: string;
  let packageId: string;
  let actor: Actor;

  beforeEach(async () => {
    await truncateAll();
    await flushRedis();
    const { cookie: _cookie, ...user } = await createTestUser();
    userId = user.id;
    const { org, defaultSpaceId: spaceId } = await createTestOrg(userId, { slug: "testorg" });
    orgId = org.id;
    orgSlug = org.slug;
    defaultSpaceId = spaceId;

    actor = { type: "user", id: userId };

    // Seed an agent package that schedules will reference — PLACED here (the
    // default space is its home) and ACTIVE here (`space_packages`, enabled by
    // default). Both halves are fixture, not subject: the tick asks the
    // executable predicate (`agentExecutionBlock` — placed ∧ active, RBAC spec
    // §6.9) BEFORE it resolves a version or reads a manifest, so an agent
    // homed nowhere would make every `triggerScheduledRun` case below fail on
    // placement and assert nothing about what it means to assert.
    // `scheduler-activation-gate.test.ts` is the suite that owns that gate.
    const pkg = await seedPackage({
      orgId,
      id: `@${orgSlug}/scheduled-agent`,
      homeSpaceId: defaultSpaceId,
      draftManifest: {
        name: `@${orgSlug}/scheduled-agent`,
        version: "0.1.0",
        type: "agent",
        description: "An agent for schedule tests",
      },
    });
    packageId = pkg.id;
    await seedSpacePackage(defaultSpaceId, packageId);
  });

  afterAll(async () => {
    await closeRedis();
  });

  // ── createSchedule ──────────────────────────────────────

  describe("createSchedule", () => {
    it("creates a record with correct fields", async () => {
      const schedule = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          name: "Every hour",
          cronExpression: "0 * * * *",
          timezone: "UTC",
        },
      );

      expect(schedule.id).toMatch(/^sched_/);
      expect(schedule.packageId).toBe(packageId);
      expect(schedule.orgId).toBe(orgId);
      expect(schedule.userId).toBe(userId);
      expect(schedule.cron_expression).toBe("0 * * * *");
      expect(schedule.timezone).toBe("UTC");
      expect(schedule.enabled).toBe(true);
      expect(schedule.name).toBe("Every hour");
      expect(typeof schedule.next_run_at).toBe("string");
      expect(typeof schedule.createdAt).toBe("string");
    });

    it("stores JSON input when provided", async () => {
      const inputData = { query: "test search", limit: 10 };

      const schedule = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "*/5 * * * *",
          input: inputData,
        },
      );

      expect(schedule.input).toEqual(inputData);
    });

    it("defaults timezone to UTC when not specified", async () => {
      const schedule = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 9 * * *",
        },
      );

      expect(schedule.timezone).toBe("UTC");
    });

    it("computes nextRunAt in the future", async () => {
      const schedule = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
          timezone: "UTC",
        },
      );

      expect(schedule.next_run_at).not.toBeNull();
      expect(new Date(schedule.next_run_at!).getTime()).toBeGreaterThan(Date.now());
    });

    it("persists per-schedule overrides verbatim", async () => {
      const schedule = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 9 * * *",
          generationConfigOverride: { temperature: 0, reasoning_level: "high" },
          modelIdOverride: "model_abc",
          versionOverride: "1.2.3",
        },
      );

      expect(schedule.generation_config_override).toEqual({
        temperature: 0,
        reasoning_level: "high",
      });
      expect(schedule.model_id_override).toBe("model_abc");
      expect(schedule.version_override).toBe("1.2.3");
    });

    it("defaults all overrides to null when omitted", async () => {
      const schedule = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 9 * * *",
        },
      );

      expect(schedule.generation_config_override).toBeNull();
      expect(schedule.model_id_override).toBeNull();
      expect(schedule.version_override).toBeNull();
    });
  });

  // ── listSchedules ───────────────────────────────────────

  describe("listSchedules", () => {
    it("returns schedules for the org", async () => {
      await createJudgedSchedule({ orgId: orgId, spaceId: defaultSpaceId }, packageId, actor, {
        name: "Schedule A",
        cronExpression: "0 * * * *",
      });
      await createJudgedSchedule({ orgId: orgId, spaceId: defaultSpaceId }, packageId, actor, {
        name: "Schedule B",
        cronExpression: "*/30 * * * *",
      });

      const schedules = await listSchedulesIn({ orgId: orgId, spaceId: defaultSpaceId }, actor);

      expect(schedules).toHaveLength(2);
      const names = schedules.map((s) => s.name);
      expect(names).toContain("Schedule A");
      expect(names).toContain("Schedule B");
    });

    it("does not return schedules from other orgs", async () => {
      await createJudgedSchedule({ orgId: orgId, spaceId: defaultSpaceId }, packageId, actor, {
        name: "My Schedule",
        cronExpression: "0 * * * *",
      });

      const otherUser = await createTestUser({ email: "other@test.com" });
      const { org: otherOrg, defaultSpaceId: otherDefaultSpaceId } = await createTestOrg(
        otherUser.id,
        {
          slug: "otherorg",
        },
      );
      const otherPkg = await seedPackage({
        orgId: otherOrg.id,
        id: "@otherorg/other-agent",
        draftManifest: {
          name: "@otherorg/other-agent",
          version: "0.1.0",
          type: "agent",
          description: "Other",
        },
      });
      await seedSpacePackage(otherDefaultSpaceId, otherPkg.id);
      await createJudgedSchedule(
        { orgId: otherOrg.id, spaceId: otherDefaultSpaceId },
        otherPkg.id,
        { type: "user", id: otherUser.id },
        {
          name: "Other Schedule",
          cronExpression: "0 * * * *",
        },
      );

      const schedules = await listSchedulesIn({ orgId: orgId, spaceId: defaultSpaceId }, actor);
      expect(schedules).toHaveLength(1);
      expect(schedules[0]!.name).toBe("My Schedule");

      const otherSchedules = await listSchedulesIn(
        { orgId: otherOrg.id, spaceId: otherDefaultSpaceId },
        actor,
      );
      expect(otherSchedules).toHaveLength(1);
      expect(otherSchedules[0]!.name).toBe("Other Schedule");
    });

    it("returns an empty array when no schedules exist", async () => {
      const schedules = await listSchedulesIn({ orgId: orgId, spaceId: defaultSpaceId }, actor);
      expect(schedules).toBeArray();
      expect(schedules).toHaveLength(0);
    });
  });

  // ── listPackageSchedules ────────────────────────────────

  describe("listPackageSchedules", () => {
    it("filters by packageId within the org", async () => {
      const pkg2 = await seedPackage({
        orgId,
        id: `@${orgSlug}/other-agent`,
        draftManifest: {
          name: `@${orgSlug}/other-agent`,
          version: "0.1.0",
          type: "agent",
          description: "Other agent",
        },
      });

      await createJudgedSchedule({ orgId: orgId, spaceId: defaultSpaceId }, packageId, actor, {
        name: "Agent 1 Schedule",
        cronExpression: "0 * * * *",
      });
      await seedSpacePackage(defaultSpaceId, pkg2.id);
      await createJudgedSchedule({ orgId: orgId, spaceId: defaultSpaceId }, pkg2.id, actor, {
        name: "Agent 2 Schedule",
        cronExpression: "*/15 * * * *",
      });

      const schedules = await listPackageSchedules(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        undefined,
      );
      expect(schedules).toHaveLength(1);
      expect(schedules[0]!.name).toBe("Agent 1 Schedule");

      const schedules2 = await listPackageSchedules(
        { orgId: orgId, spaceId: defaultSpaceId },
        pkg2.id,
        actor,
        undefined,
      );
      expect(schedules2).toHaveLength(1);
      expect(schedules2[0]!.name).toBe("Agent 2 Schedule");
    });

    it("returns empty array for package with no schedules", async () => {
      const schedules = await listPackageSchedules(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        undefined,
      );
      expect(schedules).toBeArray();
      expect(schedules).toHaveLength(0);
    });
  });

  // ── loadSchedule ─────────────────────────────────────────

  describe("loadSchedule", () => {
    it("returns an existing schedule", async () => {
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          name: "Hourly Run",
          cronExpression: "0 * * * *",
          timezone: "America/New_York",
        },
      );

      const found = await loadSchedule(created.id, { orgId: orgId, spaceId: defaultSpaceId });

      expect(found).not.toBeNull();
      expect(found!.id).toBe(created.id);
      expect(found!.name).toBe("Hourly Run");
      expect(found!.cron_expression).toBe("0 * * * *");
      expect(found!.timezone).toBe("America/New_York");
      expect(found!.packageId).toBe(packageId);
    });

    it("returns null for a non-existent ID", async () => {
      const found = await loadSchedule("sched_nonexistent", {
        orgId: orgId,
        spaceId: defaultSpaceId,
      });
      expect(found).toBeNull();
    });
  });

  // ── updateSchedule ──────────────────────────────────────

  describe("updateSchedule", () => {
    it("updates cronExpression and recomputes nextRunAt", async () => {
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
        },
      );

      const updated = await updateJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        created,
        {
          cronExpression: "*/5 * * * *",
        },
        null,
        undefined,
      );

      expect(updated).not.toBeNull();
      expect(updated!.cron_expression).toBe("*/5 * * * *");
      expect(typeof updated!.next_run_at).toBe("string");
      expect(new Date(updated!.next_run_at!).getTime()).toBeGreaterThan(Date.now());
    });

    it("updates name", async () => {
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          name: "Original Name",
          cronExpression: "0 * * * *",
        },
      );

      const updated = await updateJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        created,
        {
          name: "Updated Name",
        },
        null,
        undefined,
      );

      expect(updated).not.toBeNull();
      expect(updated!.name).toBe("Updated Name");
    });

    it("clears overrides when set to null, keeps when undefined", async () => {
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 9 * * *",
          generationConfigOverride: { reasoning_level: "low" },
          modelIdOverride: "model_init",
          versionOverride: "1.0.0",
        },
      );

      // Cron-only update — overrides untouched (undefined leaves them).
      const partialUpdate = await updateJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        created,
        { cronExpression: "*/15 * * * *" },
        null,
        undefined,
      );
      expect(partialUpdate!.generation_config_override).toEqual({ reasoning_level: "low" });
      expect(partialUpdate!.model_id_override).toBe("model_init");
      expect(partialUpdate!.version_override).toBe("1.0.0");

      // Explicit null clears the override (UI's "Inherit" sentinel).
      // Judged against the row the previous write left (its cron moved).
      const cleared = await updateJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        partialUpdate,
        {
          generationConfigOverride: null,
          modelIdOverride: null,
          versionOverride: null,
        },
        null,
        undefined,
      );
      expect(cleared!.generation_config_override).toBeNull();
      expect(cleared!.model_id_override).toBeNull();
      expect(cleared!.version_override).toBeNull();
    });

    it("sets nextRunAt to null when enabled is false", async () => {
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
        },
      );

      expect(created.enabled).toBe(true);
      expect(created.next_run_at).not.toBeNull();

      const updated = await updateJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        created,
        {
          enabled: false,
        },
        null,
        undefined,
      );

      expect(updated).not.toBeNull();
      expect(updated!.enabled).toBe(false);
      expect(updated!.next_run_at).toBeNull();
    });

    it("re-enables and recomputes nextRunAt", async () => {
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
        },
      );

      const disabled = await updateJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        created,
        {
          enabled: false,
        },
        null,
        undefined,
      );

      const updated = await updateJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        disabled,
        {
          enabled: true,
        },
        null,
        undefined,
      );

      expect(updated).not.toBeNull();
      expect(updated!.enabled).toBe(true);
      expect(typeof updated!.next_run_at).toBe("string");
      expect(new Date(updated!.next_run_at!).getTime()).toBeGreaterThan(Date.now());
    });

    it("updates input data", async () => {
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
          input: { key: "original" },
        },
      );

      const updated = await updateJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        created,
        {
          input: { key: "updated", extra: true },
        },
        null,
        undefined,
      );

      expect(updated).not.toBeNull();
      expect(updated!.input).toEqual({ key: "updated", extra: true });
    });
  });

  // ── deleteSchedule ──────────────────────────────────────

  describe("deleteSchedule", () => {
    it("removes the record and returns true", async () => {
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
        },
      );

      const deleted = await deleteSchedule(
        PLATFORM_WRITER,
        { orgId: orgId, spaceId: defaultSpaceId },
        created.id,
      );
      expect(deleted).toBe(true);

      const found = await loadSchedule(created.id, { orgId: orgId, spaceId: defaultSpaceId });
      expect(found).toBeNull();
    });

    it("returns false for a non-existent ID", async () => {
      const deleted = await deleteSchedule(
        PLATFORM_WRITER,
        { orgId: orgId, spaceId: defaultSpaceId },
        "sched_nonexistent",
      );
      expect(deleted).toBe(false);
    });

    it("does not affect other schedules", async () => {
      const schedule1 = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          name: "Keep This",
          cronExpression: "0 * * * *",
        },
      );
      const schedule2 = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          name: "Delete This",
          cronExpression: "*/30 * * * *",
        },
      );

      await deleteSchedule(
        PLATFORM_WRITER,
        { orgId: orgId, spaceId: defaultSpaceId },
        schedule2.id,
      );

      const remaining = await listSchedulesIn({ orgId: orgId, spaceId: defaultSpaceId }, actor);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.id).toBe(schedule1.id);
      expect(remaining[0]!.name).toBe("Keep This");
    });
  });

  // ── triggerScheduledRun — version resolution (#636 breaking surface) ──
  //
  // The unified model (omit ≡ `published`) means an INHERITING schedule on a
  // never-published agent no longer silently runs the draft — it 404s. This is
  // the riskiest surface of the breaking change because it fires in the BullMQ
  // worker, not in a request: the resolver + run-route tests prove the 404, but
  // only this asserts the worker turns it into a VISIBLE failed run instead of
  // a silent skip. (The seeded agent is a never-published draft.)

  describe("triggerScheduledRun version resolution", () => {
    it("surfaces a failed run when an inheriting schedule fires on a never-published agent", async () => {
      const schedule = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        { cronExpression: "0 * * * *" }, // no versionOverride → inherit
      );

      // Inherit (no versionOverride) → resolves to `published` → 404
      // no_published_version → caught → failSchedule(). Stops before preflight,
      // so nothing executes.
      await triggerScheduledRun(schedule.id);

      const failed = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      expect(failed).toHaveLength(1);
      expect(failed[0]!.status).toBe("failed");
      expect((failed[0]!.error ?? "").toLowerCase()).toContain("no published version");
    });
  });

  // ── triggerScheduledRun — declared-but-unspawnable integration (#737) ──
  //
  // The schedule has an actor, but the agent declares an integration whose
  // package does not exist. resolveOne would skip it silently at spawn
  // (`fetchIntegrationManifest` → not_found → null), so the run would otherwise
  // finish `success` without the integration's tools. The readiness
  // manifest-health gate must turn this into a VISIBLE failed run on the
  // scheduled path too (parity with the 409 on the request path).

  describe("triggerScheduledRun integration manifest health (#737)", () => {
    it("fails fast with a visible failed run when a declared integration package is missing", async () => {
      // Placed + active here, like the suite's own agent: the integration this
      // case is about is only reached once the execution gate has passed.
      const agent = await seedPackage({
        orgId,
        id: `@${orgSlug}/missing-integration-agent`,
        homeSpaceId: defaultSpaceId,
        draftManifest: {
          name: `@${orgSlug}/missing-integration-agent`,
          version: "0.1.0",
          type: "agent",
          description: "Agent declaring a non-existent integration",
          dependencies: { integrations: { "@vendor/does-not-exist": "1.0.0" } },
        },
      });
      await seedSpacePackage(defaultSpaceId, agent.id);

      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        agent.id,
        actor,
        {
          cronExpression: "0 * * * *",
          versionOverride: "draft",
        },
      );

      await triggerScheduledRun(schedule.id);

      const failed = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      expect(failed).toHaveLength(1);
      expect(failed[0]!.status).toBe("failed");
      const err = (failed[0]!.error ?? "").toLowerCase();
      expect(err).toContain("no such package");
    });
  });

  // ── triggerScheduledRun — fire-time actor revalidation (CRIT-13) ──
  //
  // A removed member keeps their `user` row (multi-org), and the schedule row
  // only cascades on account deletion — so a schedule the removeMember cleanup
  // missed would keep firing under the revoked identity. The fire path must
  // revalidate the row's actor on EVERY fire and, when
  // invalid, disable the schedule and record a VISIBLE FAILED run — never a
  // silent skip and never a false-positive `success`.

  describe("triggerScheduledRun fire-time actor revalidation (CRIT-13)", () => {
    it("a schedule whose user actor is no longer a member fires into a FAILED run and is disabled", async () => {
      // Member M owns the schedule as its execution actor.
      const member = await createTestUser({ email: "revoked-member@test.com" });
      await addOrgMember(orgId, member.id, "member");
      const actorM: Actor = { type: "user", id: member.id };

      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        actorM,
        {
          cronExpression: "0 * * * *",
        },
      );
      expect(schedule.enabled).toBe(true);

      // Revoke the membership DIRECTLY (bypassing removeMember's own schedule
      // disable) — this simulates the backstop case: a schedule the
      // revocation path left armed now fires with the row's actor.
      await db
        .delete(organizationMembers)
        .where(
          and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, member.id)),
        );

      await triggerScheduledRun(schedule.id);

      // VISIBLE failed run — never a silent skip, never `success`.
      const fired = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      expect(fired).toHaveLength(1);
      expect(fired[0]!.status).toBe("failed");
      expect(fired[0]!.error ?? "").toStartWith("Schedule disabled: ");
      expect((fired[0]!.error ?? "").toLowerCase()).toContain(
        "is not a member of this organization",
      );

      // The schedule is disabled so the revoked identity never fires again.
      const [row] = await db
        .select({
          enabled: schedules.enabled,
          disabledReason: schedules.disabledReason,
          nextRunAt: schedules.nextRunAt,
        })
        .from(schedules)
        .where(eq(schedules.id, schedule.id));
      expect(row!.enabled).toBe(false);
      expect(row!.disabledReason).toBe("actor_invalid");
      expect(row!.nextRunAt).toBeNull();
    });

    it("a fire racing a person's pause records no reason", async () => {
      const member = await createTestUser({ email: "racing-disable@test.com" });
      await addOrgMember(orgId, member.id, "member");
      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        { type: "user", id: member.id },
        { cronExpression: "0 * * * *" },
      );
      await db
        .delete(organizationMembers)
        .where(
          and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, member.id)),
        );

      // The pause lands after the fire read the row enabled.
      await triggerScheduledRun(schedule.id, async () => {
        await db
          .update(schedules)
          .set({ enabled: false, nextRunAt: null })
          .where(eq(schedules.id, schedule.id));
        return true;
      });

      const [row] = await db
        .select({ enabled: schedules.enabled, disabledReason: schedules.disabledReason })
        .from(schedules)
        .where(eq(schedules.id, schedule.id));
      expect(row).toEqual({ enabled: false, disabledReason: null });
    });

    it("a fire racing a write that keeps the schedule enabled does not disable it", async () => {
      const member = await createTestUser({ email: "racing-write@test.com" });
      await addOrgMember(orgId, member.id, "member");
      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        { type: "user", id: member.id },
        { cronExpression: "0 * * * *" },
      );
      await db
        .delete(organizationMembers)
        .where(
          and(eq(organizationMembers.orgId, orgId), eq(organizationMembers.userId, member.id)),
        );

      // The write lands after the fire read the row: the fire judged another row.
      await triggerScheduledRun(schedule.id, async () => {
        await renameBumpingStamp(schedule.id);
        return true;
      });

      const fired = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      expect(fired).toHaveLength(1);
      expect(fired[0]!.error ?? "").toStartWith("Scheduled run refused: ");
      const [row] = await db
        .select({ enabled: schedules.enabled, disabledReason: schedules.disabledReason })
        .from(schedules)
        .where(eq(schedules.id, schedule.id));
      expect(row).toEqual({ enabled: true, disabledReason: null });
    });

    it("a schedule whose end-user actor does not exist in the space fires into a FAILED run and is disabled", async () => {
      // The end user exists — but in a DIFFERENT space of the same org,
      // so the fire-time revalidation (end user must exist in the SCHEDULE's
      // space) fails.
      const otherSpace = await seedSpace({ orgId });
      const foreignEndUser = await seedEndUser({ spaceId: otherSpace.id, orgId });
      const actorEu: Actor = { type: "end_user", id: foreignEndUser.id };

      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        actorEu,
        { cronExpression: "0 * * * *" },
      );

      await triggerScheduledRun(schedule.id);

      const fired = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      expect(fired).toHaveLength(1);
      expect(fired[0]!.status).toBe("failed");
      expect((fired[0]!.error ?? "").toLowerCase()).toContain("end-user");

      const [row] = await db
        .select({
          enabled: schedules.enabled,
          disabledReason: schedules.disabledReason,
          nextRunAt: schedules.nextRunAt,
        })
        .from(schedules)
        .where(eq(schedules.id, schedule.id));
      expect(row!.enabled).toBe(false);
      expect(row!.disabledReason).toBe("actor_invalid");
      expect(row!.nextRunAt).toBeNull();
    });

    it("a valid member actor does NOT trip the revalidation (control — fails later, not on membership)", async () => {
      // The seeded agent is a never-published draft, so an inheriting
      // schedule fails on version resolution — NOT on actor validity, and the
      // schedule stays ENABLED (revalidation only disables on invalid actor).
      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
        },
      );

      await triggerScheduledRun(schedule.id);

      const fired = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      expect(fired).toHaveLength(1);
      expect((fired[0]!.error ?? "").toLowerCase()).not.toContain(
        "is not a member of this organization",
      );
      // …and it failed on the version, POSITIVELY: a control that only names
      // the cause it rules out passes on any other refusal — including the
      // execution gate two steps later — and would have reported "the actor
      // was fine" about a fire that never reached the resolver at all.
      expect((fired[0]!.error ?? "").toLowerCase()).toContain("no published version");

      const [row] = await db
        .select({ enabled: schedules.enabled })
        .from(schedules)
        .where(eq(schedules.id, schedule.id));
      expect(row!.enabled).toBe(true);
    });
  });

  // ── triggerScheduledRun reads the row, never a job payload ──
  //
  // A job only names its schedule: one armed out of order, or one whose
  // removal failed, must neither fire a disabled/deleted schedule nor replay
  // values the row no longer holds.

  describe("triggerScheduledRun reads the schedule row", () => {
    async function jobOf(scheduleId: string) {
      const queue = new Queue("schedules", {
        connection: getRedisQueueConnection() as unknown as ConnectionOptions,
      });
      try {
        return await queue.getJobScheduler(scheduleId);
      } finally {
        await queue.close();
      }
    }

    it("skips a schedule disabled behind its armed job, and removes the job", async () => {
      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
        },
      );
      expect((await jobOf(schedule.id))?.template?.data).toEqual({ scheduleId: schedule.id });
      await db.update(schedules).set({ enabled: false }).where(eq(schedules.id, schedule.id));

      expect(await triggerScheduledRun(schedule.id)).toBeNull();
      expect(await db.select().from(runs).where(eq(runs.scheduleId, schedule.id))).toHaveLength(0);
      expect(await jobOf(schedule.id)).toBeUndefined();
    });

    it("skips a schedule deleted behind its armed job, and removes the job", async () => {
      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
        },
      );
      await db.delete(schedules).where(eq(schedules.id, schedule.id));

      expect(await triggerScheduledRun(schedule.id)).toBeNull();
      expect(await jobOf(schedule.id)).toBeUndefined();
    });

    /** Armed through the service, not the route: the write rule would refuse this open choice. */
    async function armWithOpenChoice() {
      const ctx = await createTestContext({ orgSlug: "jobsorg" });
      await seedAgentRequiring(ctx, "@jobsorg/agent", ["@jobsorg/svc"]);
      await seedIntegrationConnection(ctx, "@jobsorg/svc");
      await seedIntegrationConnection(ctx, "@jobsorg/svc");
      const schedule = await createJudgedSchedule(
        { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        "@jobsorg/agent",
        { type: "user", id: ctx.user.id },
        { cronExpression: "0 * * * *" },
      );
      expect(await jobOf(schedule.id)).toBeDefined();
      return schedule;
    }

    it("removes the job of a schedule its fire disables over its connection choice", async () => {
      const schedule = await armWithOpenChoice();

      await triggerScheduledRun(schedule.id);

      const [row] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
      expect(row).toMatchObject({ enabled: false, disabledReason: "connection_choice_invalid" });
      expect(await jobOf(schedule.id)).toBeUndefined();
    });

    it("keeps the job of a schedule written while its fire ran", async () => {
      const schedule = await armWithOpenChoice();

      await triggerScheduledRun(schedule.id, async () => {
        await renameBumpingStamp(schedule.id);
        return true;
      });

      const [row] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
      expect(row).toMatchObject({ enabled: true, disabledReason: null, name: "renamed" });
      expect(await jobOf(schedule.id)).toBeDefined();
    });

    it("fires as the row's CURRENT actor, not the one it was armed with", async () => {
      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
        },
      );
      // Re-pointed without re-arming the job: an end user of ANOTHER space fails revalidation.
      const otherSpace = await seedSpace({ orgId });
      const foreign = await seedEndUser({ spaceId: otherSpace.id, orgId });
      await db
        .update(schedules)
        .set({ userId: null, endUserId: foreign.id })
        .where(eq(schedules.id, schedule.id));

      expect(await triggerScheduledRun(schedule.id)).not.toBeNull();
      const [fired] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
      expect(fired!.endUserId).toBe(foreign.id);
      expect((fired!.error ?? "").toLowerCase()).toContain("end-user");
    });
  });

  // ── Cross-space isolation (same org, different space) ────
  //
  // Every scheduler CRUD predicate is scoped by BOTH `orgId` and `spaceId`
  // (`scopedWhere`). A cross-ORG case is satisfied by the org half alone, so
  // it cannot tell a present `spaceId` predicate from a missing one — drop
  // any of them and a second space in the same org sees, edits and deletes
  // the first space's schedules. These cases are the only thing standing
  // between that and a silent org-wide leak. Mirrors the shape of
  // `routes/notifications.test.ts` → "cross-space isolation".
  describe("cross-space isolation", () => {
    let spaceBId: string;
    let scheduleIdInA: string;
    let scheduleInA: Awaited<ReturnType<typeof createJudgedSchedule>>;

    beforeEach(async () => {
      const spaceB = await seedSpace({ orgId, name: "Space B" });
      spaceBId = spaceB.id;
      const created = await createJudgedSchedule(
        { orgId: orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        { name: "Space A Schedule", cronExpression: "0 * * * *" },
      );
      scheduleIdInA = created.id;
      scheduleInA = created;
    });

    it("does not list a schedule belonging to another space", async () => {
      expect(await listSchedulesIn({ orgId: orgId, spaceId: spaceBId }, actor)).toHaveLength(0);
      // Control: the same org, the owning space — still there.
      expect(await listSchedulesIn({ orgId: orgId, spaceId: defaultSpaceId }, actor)).toHaveLength(
        1,
      );
    });

    it("does not list a package's schedules from another space", async () => {
      expect(
        await listPackageSchedules(
          { orgId: orgId, spaceId: spaceBId },
          packageId,
          actor,
          undefined,
        ),
      ).toHaveLength(0);
      expect(
        await listPackageSchedules(
          { orgId: orgId, spaceId: defaultSpaceId },
          packageId,
          actor,
          undefined,
        ),
      ).toHaveLength(1);
    });

    it("does not resolve a schedule by id from another space", async () => {
      expect(await loadSchedule(scheduleIdInA, { orgId: orgId, spaceId: spaceBId })).toBeNull();
      expect(
        await loadSchedule(scheduleIdInA, { orgId: orgId, spaceId: defaultSpaceId }),
      ).not.toBeNull();
    });

    // `updateSchedule` writes against the caller's snapshot, so the UPDATE's `spaceId` predicate
    // is what stands here: another space's snapshot matches no row and writes nothing.
    it("refuses an update issued from another space, and the row is unchanged", async () => {
      await expect(
        updateJudgedSchedule(
          { orgId: orgId, spaceId: spaceBId },
          scheduleInA,
          {
            name: "Hijacked",
          },
          null,
          undefined,
        ),
      ).rejects.toMatchObject({ status: 409 });
      const survivor = await loadSchedule(scheduleIdInA, { orgId: orgId, spaceId: defaultSpaceId });
      expect(survivor?.name).toBe("Space A Schedule");
    });

    it("reports no delete from another space, and the row survives", async () => {
      expect(
        await deleteSchedule(PLATFORM_WRITER, { orgId: orgId, spaceId: spaceBId }, scheduleIdInA),
      ).toBe(false);
      expect(
        await loadSchedule(scheduleIdInA, { orgId: orgId, spaceId: defaultSpaceId }),
      ).not.toBeNull();
      // Control: the identical call from the OWNING space does delete, so
      // "false + survives" above is the predicate at work, not a broken id.
      expect(
        await deleteSchedule(
          PLATFORM_WRITER,
          { orgId: orgId, spaceId: defaultSpaceId },
          scheduleIdInA,
        ),
      ).toBe(true);
    });
  });

  // ── a connection delete and the owner's schedule jobs ──
  //
  // The fire reads the pruned row; the job only has to follow `enabled`.

  describe("deleteOwnConnection and the owner's schedule job", () => {
    it("a shrunk set keeps the job armed, naming only the schedule", async () => {
      const integrationId = `@${orgSlug}/svc`;
      await seedPackage({ orgId, id: integrationId, type: "integration", source: "local" });
      const [kept, gone] = await Promise.all(
        ["kept", "gone"].map(async (label) => {
          const [row] = await db
            .insert(integrationConnections)
            .values({
              integrationId,
              authKey: "primary",
              accountId: `acct-${label}`,
              orgId,
              spaceId: defaultSpaceId,
              userId,
              credentialsEncrypted: "x",
              scopesGranted: [],
              label,
            })
            .returning({ id: integrationConnections.id });
          return row!.id;
        }),
      );
      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
          connectionOverrides: { [integrationId]: [kept!, gone!] },
        },
      );

      // What `DELETE /api/me/connections/:id` does: the service prunes, the route drops the jobs
      // of the schedules it disabled.
      const { disabledScheduleIds } = (await deleteOwnConnection(
        { kind: "delegated", actor, binding: { orgId, spaceIds: [defaultSpaceId] } },
        gone!,
      ))!;
      expect(disabledScheduleIds).toEqual([]);
      await removeScheduleJobs(disabledScheduleIds);

      const [after] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
      expect(after).toMatchObject({
        enabled: true,
        connectionOverrides: { [integrationId]: [kept!] },
      });
      const queue = new Queue("schedules", {
        connection: getRedisQueueConnection() as unknown as ConnectionOptions,
      });
      try {
        const job = await queue.getJobScheduler(schedule.id);
        expect(job?.template?.data).toEqual({ scheduleId: schedule.id });
      } finally {
        await queue.close();
      }
    });

    it("an emptied override disables the schedule and removes its job", async () => {
      const integrationId = `@${orgSlug}/svc`;
      await seedPackage({ orgId, id: integrationId, type: "integration", source: "local" });
      const [row] = await db
        .insert(integrationConnections)
        .values({
          integrationId,
          authKey: "primary",
          accountId: "acct-only",
          orgId,
          spaceId: defaultSpaceId,
          userId,
          credentialsEncrypted: "x",
          scopesGranted: [],
          label: "only",
        })
        .returning({ id: integrationConnections.id });
      const schedule = await createJudgedSchedule(
        { orgId, spaceId: defaultSpaceId },
        packageId,
        actor,
        {
          cronExpression: "0 * * * *",
          connectionOverrides: { [integrationId]: [row!.id] },
        },
      );

      const { disabledScheduleIds } = (await deleteOwnConnection(
        { kind: "delegated", actor, binding: { orgId, spaceIds: [defaultSpaceId] } },
        row!.id,
      ))!;
      expect(disabledScheduleIds).toEqual([schedule.id]);
      await removeScheduleJobs(disabledScheduleIds);

      const [after] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
      expect(after).toMatchObject({
        enabled: false,
        disabledReason: "connection_deleted",
        nextRunAt: null,
        connectionOverrides: null,
      });
      const queue = new Queue("schedules", {
        connection: getRedisQueueConnection() as unknown as ConnectionOptions,
      });
      try {
        expect(await queue.getJobScheduler(schedule.id)).toBeUndefined();
      } finally {
        await queue.close();
      }
    });
  });

  describe("an unshare and a colleague's schedule job", () => {
    it("a demotion that loses the owner the space removes the job of a colleague's schedule", async () => {
      const integrationId = `@${orgSlug}/svc`;
      await seedPackage({ orgId, id: integrationId, type: "integration", source: "local" });
      const admin = await createTestUser();
      await addOrgMember(orgId, admin.id, "admin");
      // No member row: an admin reaches a closed space by org role alone.
      const closed = await seedSpace({ orgId, visibility: "closed" });
      const [conn] = await db
        .insert(integrationConnections)
        .values({
          integrationId,
          authKey: "primary",
          accountId: "acct-admin",
          orgId,
          spaceId: closed.id,
          userId: admin.id,
          credentialsEncrypted: "x",
          scopesGranted: [],
          label: "admin's",
        })
        .returning({ id: integrationConnections.id });
      await seedShares(conn!.id, [closed.id]);
      await seedSpacePackage(closed.id, packageId);
      const schedule = await createJudgedSchedule({ orgId, spaceId: closed.id }, packageId, actor, {
        cronExpression: "0 * * * *",
        connectionOverrides: { [integrationId]: [conn!.id] },
      });
      const queue = new Queue("schedules", {
        connection: getRedisQueueConnection() as unknown as ConnectionOptions,
      });
      try {
        expect(await queue.getJobScheduler(schedule.id)).toBeDefined();

        await updateMemberRole(orgId, admin.id, "member", { userId, firstPartySession: true });

        const [after] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
        expect(after).toMatchObject({ enabled: false, disabledReason: "connection_unshared" });
        expect(await queue.getJobScheduler(schedule.id)).toBeUndefined();
      } finally {
        await queue.close();
      }
    });
  });
});

// A plain `describe`: the compare-and-set is SQL on `updated_at`, no queue semantics, so every tier
// runs it. The snapshot is what the caller's checks judged; a row that moved since writes nothing.
describe("updateSchedule — a compare-and-set on the caller's read", () => {
  let ctx: TestContext;
  let scope: SpaceScope;
  let actor: Actor;
  let packageId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "casorg" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    actor = { type: "user", id: ctx.user.id };
    packageId = (await seedPackage({ orgId: ctx.orgId, id: "@casorg/agent" })).id;
    await seedSpacePackage(scope.spaceId, packageId);
  });

  /** The caller's read of a new schedule — what a PATCH judges, then writes against. */
  function read(as: Actor = actor, connectionOverrides?: Record<string, string[]>) {
    return createJudgedSchedule(scope, packageId, as, {
      cronExpression: "0 * * * *",
      ...(connectionOverrides ? { connectionOverrides } : {}),
    });
  }

  const refusedAsStale = { status: 409, code: "schedule_modified_concurrently" };
  // Every schedule writer bumps `updated_at`; a second later stands for "any later write".
  const bumped = sql`${schedules.updatedAt} + interval '1 second'`;

  it("refuses a stale snapshot with 409 and leaves the row as it is", async () => {
    const created = await read();
    await db
      .update(schedules)
      .set({ enabled: false, updatedAt: bumped })
      .where(eq(schedules.id, created.id));

    await expect(
      updateJudgedSchedule(scope, created, { name: "renamed" }, null, undefined),
    ).rejects.toMatchObject(refusedAsStale);
    const [row] = await db.select().from(schedules).where(eq(schedules.id, created.id));
    expect(row).toMatchObject({ enabled: false, name: null });
  });

  // One stamp covers every field a check reads, not a list that can miss one.
  it("refuses a snapshot whose row moved on a field no patch check lists, like version_override", async () => {
    const created = await read();
    await db
      .update(schedules)
      .set({ versionOverride: "draft", updatedAt: bumped })
      .where(eq(schedules.id, created.id));

    await expect(
      updateJudgedSchedule(scope, created, { enabled: true }, null, undefined),
    ).rejects.toMatchObject(refusedAsStale);
  });

  it("accepts the snapshot of a row stamped by the database clock (microseconds)", async () => {
    const created = await read();
    await db
      .update(schedules)
      .set({ updatedAt: sql`now()` })
      .where(eq(schedules.id, created.id));
    const [fresh] = await db.select().from(schedules).where(eq(schedules.id, created.id));

    const updated = await updateJudgedSchedule(
      scope,
      { ...created, updatedAt: fresh!.updatedAt.toISOString() },
      { name: "renamed" },
      null,
      undefined,
    );
    expect(updated.name).toBe("renamed");
  });

  it("refuses a snapshot of a row deleted since, with the same 409", async () => {
    const created = await read();
    await deleteSchedule(PLATFORM_WRITER, scope, created.id);
    await expect(
      updateJudgedSchedule(scope, created, { cronExpression: "*/5 * * * *" }, null, undefined),
    ).rejects.toMatchObject(refusedAsStale);
  });

  // The real writers, not a hand-bumped stamp: each must move the token it races.
  it("a connection delete pruning the schedule's set makes the read stale", async () => {
    const integrationId = "@casorg/svc";
    await seedPackage({ orgId: ctx.orgId, id: integrationId, type: "integration" });
    const [kept, gone] = await db
      .insert(integrationConnections)
      .values(
        ["kept", "gone"].map((label) => ({
          integrationId,
          authKey: "primary",
          accountId: label,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          credentialsEncrypted: "x",
          scopesGranted: [],
          label,
        })),
      )
      .returning({ id: integrationConnections.id });
    const created = await read(actor, { [integrationId]: [kept!.id, gone!.id] });

    await deleteOwnConnection(
      { kind: "delegated", actor, binding: { orgId: scope.orgId, spaceIds: [scope.spaceId] } },
      gone!.id,
    );

    await expect(
      updateJudgedSchedule(scope, created, { name: "renamed" }, null, undefined),
    ).rejects.toMatchObject(refusedAsStale);
  });

  it("a colleague deleting or unsharing a connection the schedule names makes the read stale", async () => {
    const member = await memberContext(ctx, "member");
    const integrationId = "@casorg/svc";
    await seedPackage({ orgId: ctx.orgId, id: integrationId, type: "integration" });
    const [deleted, unshared] = await db
      .insert(integrationConnections)
      .values(
        ["deleted", "unshared"].map((label) => ({
          integrationId,
          authKey: "primary",
          accountId: label,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: member.user.id,
          credentialsEncrypted: "x",
          scopesGranted: [],
          label,
        })),
      )
      .returning({ id: integrationConnections.id });
    await seedShares(deleted!.id, [ctx.defaultSpaceId]);
    await seedShares(unshared!.id, [ctx.defaultSpaceId]);
    const reads = [
      await read(actor, { [integrationId]: [deleted!.id] }),
      await read(actor, { [integrationId]: [unshared!.id] }),
    ];

    const owner: Actor = { type: "user", id: member.user.id };
    await deleteOwnConnection(
      {
        kind: "delegated",
        actor: owner,
        binding: { orgId: scope.orgId, spaceIds: [scope.spaceId] },
      },
      deleted!.id,
    );
    await unshareConnection({
      connectionId: unshared!.id,
      spaceId: scope.spaceId,
      integrationId: null,
      caller: testCaller(
        { kind: "person", binding: null, actor: owner },
        { spaceId: scope.spaceId },
      ),
    });

    for (const created of reads) {
      await expect(
        updateJudgedSchedule(scope, created, { name: "renamed" }, null, undefined),
      ).rejects.toMatchObject(refusedAsStale);
    }
  });

  it("the actor leaving the organization, which disables the schedule, makes the read stale", async () => {
    const member = await memberContext(ctx, "member");
    const created = await read({ type: "user", id: member.user.id });

    await leaveOrganization(ctx.orgId, member.user.id);

    await expect(
      updateJudgedSchedule(scope, created, { name: "renamed" }, null, undefined),
    ).rejects.toMatchObject(refusedAsStale);
    const [row] = await db.select().from(schedules).where(eq(schedules.id, created.id));
    expect(row).toMatchObject({ enabled: false, disabledReason: "actor_left_org", name: null });
  });
});

// Plain `describe`: pure SQL on the row, so every tier runs it.
describe("schedule disabled_reason", () => {
  let scope: SpaceScope;
  let actor: Actor;
  let packageId: string;

  beforeEach(async () => {
    await truncateAll();
    const ctx = await createTestContext({ orgSlug: "reasonorg" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    actor = { type: "user", id: ctx.user.id };
    packageId = (await seedPackage({ orgId: ctx.orgId, id: "@reasonorg/agent" })).id;
    await seedSpacePackage(scope.spaceId, packageId);
  });

  const create = () =>
    createJudgedSchedule(scope, packageId, actor, { cronExpression: "0 * * * *" });

  it("a person's pause records no reason", async () => {
    const paused = await updateJudgedSchedule(
      scope,
      await create(),
      { enabled: false },
      null,
      undefined,
    );
    expect(paused).toMatchObject({ enabled: false, disabled_reason: null });
  });

  it("keeps a system disable's reason until a write re-enables the schedule", async () => {
    const created = await create();
    const [row] = await db
      .update(schedules)
      .set({ enabled: false, disabledReason: "connection_deleted", nextRunAt: null })
      .where(eq(schedules.id, created.id))
      .returning();

    const renamed = await updateJudgedSchedule(
      scope,
      { ...created, enabled: false, updatedAt: row!.updatedAt.toISOString() },
      { name: "renamed", enabled: false },
      null,
      undefined,
    );
    expect(renamed.disabled_reason).toBe("connection_deleted");
    const resumed = await updateJudgedSchedule(scope, renamed, { enabled: true }, null, undefined);
    expect(resumed).toMatchObject({ enabled: true, disabled_reason: null });
  });

  it("a connection delete emptying the schedule's set records `connection_deleted`", async () => {
    const integrationId = "@reasonorg/svc";
    await seedPackage({ orgId: scope.orgId, id: integrationId, type: "integration" });
    const [gone] = await db
      .insert(integrationConnections)
      .values({
        integrationId,
        authKey: "primary",
        accountId: "gone",
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        userId: actor.id,
        credentialsEncrypted: "x",
        scopesGranted: [],
        label: "gone",
      })
      .returning({ id: integrationConnections.id });
    const created = await createJudgedSchedule(scope, packageId, actor, {
      cronExpression: "0 * * * *",
      connectionOverrides: { [integrationId]: [gone!.id] },
    });

    await deleteOwnConnection(
      { kind: "delegated", actor, binding: { orgId: scope.orgId, spaceIds: [scope.spaceId] } },
      gone!.id,
    );

    const [row] = await db.select().from(schedules).where(eq(schedules.id, created.id));
    expect(row).toMatchObject({ enabled: false, disabledReason: "connection_deleted" });
  });

  it("a connection delete on an ALREADY disabled schedule drops the key and records no reason", async () => {
    const integrationId = "@reasonorg/svc";
    await seedPackage({ orgId: scope.orgId, id: integrationId, type: "integration" });
    const [gone] = await db
      .insert(integrationConnections)
      .values({
        integrationId,
        authKey: "primary",
        accountId: "gone",
        orgId: scope.orgId,
        spaceId: scope.spaceId,
        userId: actor.id,
        credentialsEncrypted: "x",
        scopesGranted: [],
        label: "gone",
      })
      .returning({ id: integrationConnections.id });
    const created = await createJudgedSchedule(scope, packageId, actor, {
      cronExpression: "0 * * * *",
      connectionOverrides: { [integrationId]: [gone!.id] },
    });
    await db
      .update(schedules)
      .set({ enabled: false, nextRunAt: null })
      .where(eq(schedules.id, created.id));

    const { disabledScheduleIds } = (await deleteOwnConnection(
      { kind: "delegated", actor, binding: { orgId: scope.orgId, spaceIds: [scope.spaceId] } },
      gone!.id,
    ))!;

    expect(disabledScheduleIds).toEqual([]);
    const [row] = await db.select().from(schedules).where(eq(schedules.id, created.id));
    expect(row).toMatchObject({
      enabled: false,
      disabledReason: null,
      connectionOverrides: null,
    });
  });

  it("refuses an enabled row with a reason", async () => {
    const created = await create();
    const caught = await db
      .update(schedules)
      .set({ disabledReason: "actor_invalid" })
      .where(eq(schedules.id, created.id))
      .catch((err: unknown) => err);
    const cause = (caught as { cause?: { message?: string } }).cause;
    expect(String(cause?.message ?? caught)).toContain(
      "package_schedules_enabled_has_no_disabled_reason",
    );
  });
});

// Plain `describe`: every case stops at the preflight, so no queue semantics and no orchestrator.
// The write rule, repeated at the fire: a refusal carrying a verdict the schedule write refuses
// disables the schedule; any other is a failed run on a schedule left armed. Rows are seeded
// directly, since the write rule would refuse most of them.
describe("triggerScheduledRun — the schedule's own connection choice", () => {
  const AGENT = "@fireorg/agent";
  const SVC = "@fireorg/svc";
  const OTHER = "@fireorg/other";
  let ctx: TestContext;
  /** OTHER's one connection: it binds by the fallback unless a case removes it. */
  let other: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "fireorg" });
    await seedAgentRequiring(ctx, AGENT, [SVC, OTHER]);
    other = await seedIntegrationConnection(ctx, OTHER);
  });

  const connect = (integration: string) => seedIntegrationConnection(ctx, integration);

  type Layer = "admin pin" | "member pin" | "enforced org default";

  /** Names `connectionIds` as SVC's set in one layer other than the schedule's own. */
  async function nameSet(layer: Layer, connectionIds: string[]): Promise<void> {
    if (layer === "enforced org default") {
      await db.insert(spaceIntegrationDefaults).values({
        spaceId: ctx.defaultSpaceId,
        integrationId: SVC,
        connectionIds,
        enforce: true,
      });
    } else {
      await db.insert(integrationPins).values({
        spaceId: ctx.defaultSpaceId,
        packageId: AGENT,
        integrationId: SVC,
        userId: layer === "admin pin" ? null : ctx.user.id,
        connectionIds,
      });
    }
  }

  function seedArmed(connectionOverrides: Record<string, string[]> | null) {
    return seedSchedule({
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      nextRunAt: new Date("2030-01-01T00:00:00Z"),
      connectionOverrides,
    });
  }

  interface FireCase extends FireOutcome {
    verdict: string;
    /** Seeds what the fire resolves against; returns the schedule's `connection_overrides`. */
    arrange: () => Promise<Record<string, string[]> | null>;
  }

  const outranked = (by: "admin pin" | "enforced org default"): FireCase => ({
    verdict: `overrides adding to the set an ${by} imposes, closed to additions (override_outranked)`,
    arrange: async () => {
      const [governed, picked] = [await connect(SVC), await connect(SVC)];
      await nameSet(by, [governed]);
      return { [SVC]: [picked] };
    },
    disables: true,
    error: new RegExp(`add connections outside the set an ${by} imposes, which allows no addition`),
  });

  // The pin is what to fix, whoever set it: the schedule names nothing here.
  const pinUnavailable = (by: "admin pin" | "member pin"): FireCase => ({
    verdict: `a ${by} naming a connection that is gone (pinned_connection_unavailable)`,
    arrange: async () => {
      await nameSet(by, [crypto.randomUUID()]);
      return null;
    },
    disables: false,
    error: /[Pp]inned connection '[^']+' for \S+ is not accessible/,
  });

  const notConnected = /has no connection accessible to this actor/;

  const cases: FireCase[] = [
    {
      verdict: "two own connections and no set named (must_choose_connection)",
      arrange: async () => {
        await connect(SVC);
        await connect(SVC);
        return null;
      },
      disables: true,
      error: /needs a connection choice/,
    },
    {
      verdict: "overrides naming a connection that is gone (override_connection_unavailable)",
      arrange: async () => {
        await connect(SVC);
        return { [SVC]: [crypto.randomUUID()] };
      },
      disables: true,
      error: /Schedule-override connection '[^']+' for \S+ is not accessible/,
    },
    outranked("admin pin"),
    outranked("enforced org default"),
    {
      verdict: "its own additions taking an open admin pin past the cap (connection_set_too_large)",
      arrange: async () => {
        const imposed = await connect(SVC);
        await db.insert(integrationPins).values({
          spaceId: ctx.defaultSpaceId,
          packageId: AGENT,
          integrationId: SVC,
          userId: null,
          connectionIds: [imposed],
          allowAdditionalConnections: true,
        });
        const added: string[] = [];
        for (let i = 0; i < MAX_CONNECTIONS_PER_INTEGRATION; i++) added.push(await connect(SVC));
        return { [SVC]: added };
      },
      disables: true,
      error: /past the cap of \d+: drop some additions/,
    },
    {
      verdict: "its own empty set on a required integration (required_integration_unbound)",
      arrange: async () => ({ [SVC]: [] }),
      disables: true,
      error: /Schedule-override connection set for \S+ is empty/,
    },
    // Same code, another layer's set: `source` decides.
    {
      verdict: "an admin pin's empty set on a required integration (required_integration_unbound)",
      arrange: async () => {
        await nameSet("admin pin", []);
        return null;
      },
      disables: false,
      error: /Pinned connection set for \S+ is empty/,
    },
    pinUnavailable("admin pin"),
    pinUnavailable("member pin"),
    {
      verdict: "a required integration its actor never connected (not_connected)",
      arrange: async () => null,
      disables: false,
      error: notConnected,
    },
    {
      verdict: "a required integration switched off in the space (integration_not_active)",
      arrange: async () => {
        await deactivatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, SVC);
        return null;
      },
      disables: false,
      error: /Integration '\S+' is not active in this space/,
    },
    // Any, not all and not the first: either integration may carry the schedule's verdict, and
    // the failed run names that one, never the refusal that disables nothing.
    {
      verdict: "an unreachable pick beside another integration not connected",
      arrange: async () => ({ [OTHER]: [crypto.randomUUID()] }),
      disables: true,
      error: /^Schedule disabled: Schedule-override connection '[^']+' for @fireorg\/other is not/,
      not: notConnected,
    },
    {
      verdict: "an integration not connected beside an unreachable pick",
      arrange: async () => {
        await db.delete(integrationConnections).where(eq(integrationConnections.id, other));
        return { [SVC]: [crypto.randomUUID()] };
      },
      disables: true,
      error: /^Schedule disabled: Schedule-override connection '[^']+' for @fireorg\/svc is not/,
      not: notConnected,
    },
    {
      verdict: "two verdicts of its own, both named",
      arrange: async () => {
        await connect(SVC);
        await connect(SVC);
        return { [OTHER]: [crypto.randomUUID()] };
      },
      disables: true,
      error: /^(?=.*needs a connection choice)(?=.*for @fireorg\/other is not accessible)/,
    },
  ];

  for (const { verdict, arrange, ...outcome } of cases) {
    it(`${outcome.disables ? "disables" : "leaves armed"} a schedule whose fire meets ${verdict}`, async () => {
      await expectFire(await seedArmed(await arrange()), outcome);
    });
  }

  it("names the cause of a query that fails in the preflight, not the query", async () => {
    const schedule = await seedArmed(null);
    await db.execute(sql`ALTER TABLE integration_connections RENAME TO _test_connections_away`);
    try {
      await triggerScheduledRun(schedule.id);
    } finally {
      await db.execute(sql`ALTER TABLE _test_connections_away RENAME TO integration_connections`);
    }

    const fired = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
    expect(fired.map((run) => run.error)).toEqual([
      'Preflight error: relation "integration_connections" does not exist',
    ]);
  });

  it("does not relabel a schedule a person paused while the fire ran", async () => {
    await connect(SVC);
    await connect(SVC);
    const schedule = await seedArmed(null);

    // The pause lands after the fire read the row enabled.
    await triggerScheduledRun(schedule.id, async () => {
      await db
        .update(schedules)
        .set({ enabled: false, nextRunAt: null })
        .where(eq(schedules.id, schedule.id));
      return true;
    });

    const [row] = await db
      .select({ enabled: schedules.enabled, disabledReason: schedules.disabledReason })
      .from(schedules)
      .where(eq(schedules.id, schedule.id));
    expect(row).toEqual({ enabled: false, disabledReason: null });
    const [fired] = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
    expect(fired!.error ?? "").not.toStartWith("Schedule disabled");
  });

  // Scenario of a connection delete pruning the set, or a PATCH repairing it, mid-fire: the
  // verdict judged the row the fire read, so the row that write stored is the next tick's.
  it("does not disable a schedule written while the fire ran: a plain failed run", async () => {
    await connect(SVC);
    await connect(SVC);
    const schedule = await seedArmed(null);

    await triggerScheduledRun(schedule.id, async () => {
      await renameBumpingStamp(schedule.id);
      return true;
    });

    const fired = await db.select().from(runs).where(eq(runs.scheduleId, schedule.id));
    expect(fired).toHaveLength(1);
    expect(fired[0]!.error ?? "").toMatch(/needs a connection choice/);
    expect(fired[0]!.error ?? "").not.toStartWith("Schedule disabled");
    const [row] = await db.select().from(schedules).where(eq(schedules.id, schedule.id));
    expect(row).toMatchObject({
      enabled: true,
      disabledReason: null,
      name: "renamed",
      nextRunAt: schedule.nextRunAt,
    });
  });
});

// The other code `source` discriminates, on its own fixture: an `api_call` integration whose two
// auths both expose the tool, and an agent selecting the `primary` one only.
describe("triggerScheduledRun — a set on an auth serving no selected tool", () => {
  const AGENT = "@fireorg/api-agent";
  const API = "@fireorg/api";
  let ctx: TestContext;
  /** The actor's connection on the `backup` auth, which serves none of the selected tools. */
  let backup: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "fireorg" });
    const manifest = twoAuthApiIntegrationManifest(API);
    await seedPackage({
      id: API,
      orgId: ctx.orgId,
      homeSpaceId: ctx.defaultSpaceId,
      type: "integration",
      source: "local",
      draftManifest: manifest,
    });
    await seedPackageVersion({
      packageId: API,
      version: "1.0.0",
      manifest: manifest as unknown as Record<string, unknown>,
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, API);
    await seedSchedulableAgent({
      id: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      manifest: {
        name: AGENT,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.2",
        display_name: "Fire Auth Agent",
        dependencies: { integrations: { [API]: "^1.0.0" } },
        integrations_configuration: { [API]: { tools: ["api_call__primary"] } },
      },
    });
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: API,
        authKey: "backup",
        accountId: "spare",
        orgId: ctx.orgId,
        spaceId: null,
        originSpaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k" } }),
        scopesGranted: [],
        label: "spare",
      })
      .returning({ id: integrationConnections.id });
    backup = row!.id;
  });

  const cases = [
    { boundBy: "the schedule's own override", disables: true },
    { boundBy: "an admin pin", disables: false },
  ] as const;

  for (const { boundBy, disables } of cases) {
    it(`${disables ? "disables" : "leaves armed"} a schedule whose fire binds it by ${boundBy}`, async () => {
      if (!disables) {
        await db.insert(integrationPins).values({
          spaceId: ctx.defaultSpaceId,
          packageId: AGENT,
          integrationId: API,
          userId: null,
          connectionIds: [backup],
        });
      }
      const schedule = await seedSchedule({
        packageId: AGENT,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        connectionOverrides: disables ? { [API]: [backup] } : null,
      });

      await expectFire(schedule, {
        disables,
        error: /uses auth 'backup', which exposes none of the agent's selected tools/,
      });
    });
  }
});
