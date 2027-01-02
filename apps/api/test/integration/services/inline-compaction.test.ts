// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for the inline-compaction service. Verifies the core
 * retention logic without touching BullMQ (the scheduler is covered by the
 * infrastructure queue adapters).
 */

import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../helpers/db.ts";
import { packages, runs, transcriptEntries } from "@appstrate/db/schema";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { statementsOf } from "../../helpers/query-plans.ts";
import { seedInlineAgent, seedRun, seedPackage } from "../../helpers/seed.ts";
import { compactInlineRuns } from "../../../src/services/inline-compaction.ts";
import type { AgentManifest } from "../../../src/types/index.ts";

const manifest = {
  name: "@inline/r-test",
  display_name: "Test Inline Agent",
  version: "0.0.0",
  type: "agent",
  description: "Inline",
  schema_version: "0.1",
} as unknown as AgentManifest;

async function seedLogStep(runId: string, orgId: string, message: string): Promise<void> {
  await db.insert(transcriptEntries).values({
    runId,
    orgId,
    turnId: runId,
    kind: "step",
    entry: transcriptStep("log", "info", { message }),
  });
}

const transcriptOf = (runId: string) =>
  db.select().from(transcriptEntries).where(eq(transcriptEntries.runId, runId));

async function runOf(id: string) {
  const [run] = await db.select().from(runs).where(eq(runs.id, id));
  return run!;
}

async function backdatePackage(id: string, daysAgo: number): Promise<void> {
  const date = new Date(Date.now() - daysAgo * 86_400_000);
  await db.update(packages).set({ createdAt: date }).where(eq(packages.id, id));
}

describe("compactInlineRuns", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "compactorg" });
  });

  it("is a no-op when no shadow packages exist", async () => {
    const result = await compactInlineRuns(30);
    expect(result).toEqual({
      compactedPackages: 0,
      deletedTranscriptEntries: 0,
    });
  });

  it("leaves recent shadows alone (younger than retention window)", async () => {
    const shadowId = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "hello",
    });

    const result = await compactInlineRuns(30);
    expect(result.compactedPackages).toBe(0);

    const [row] = await db.select().from(packages).where(eq(packages.id, shadowId));
    expect(row?.draftManifest).toEqual(manifest as unknown as Record<string, unknown>);
    expect(row?.draftContent).toBe("hello");
  });

  it("NULLs manifest + prompt for shadows older than retention, deletes their transcript, preserves runs rows", async () => {
    const shadowId = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "compact me",
    });
    await backdatePackage(shadowId, 60);

    const run = await seedRun({
      packageId: shadowId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success",
    });
    await seedLogStep(run.id, ctx.orgId, "old step 1");
    await seedLogStep(run.id, ctx.orgId, "old step 2");
    await seedLogStep(run.id, ctx.orgId, "old step 3");

    const result = await compactInlineRuns(30);
    expect(result.compactedPackages).toBe(1);
    expect(result.deletedTranscriptEntries).toBe(3);

    const [pkg] = await db.select().from(packages).where(eq(packages.id, shadowId));
    expect(pkg?.draftManifest).toEqual({});
    expect(pkg?.draftContent).toBe("");

    expect(await transcriptOf(run.id)).toHaveLength(0);

    // Run row itself is preserved for accounting/audit.
    const [preservedRun] = await db.select().from(runs).where(eq(runs.id, run.id));
    expect(preservedRun).toBeDefined();
    expect(preservedRun?.status).toBe("success");
  });

  it("erases what was said to an expired inline run, not its parameters nor its files", async () => {
    const message = {
      text: "Said",
      files: [{ uri: "appfile://file_a", name: "a.txt", mime_type: "text/plain", size: 1 }],
    };
    const reportedHistory = [{ role: "user" as const, content: "Before" }];
    const run = {
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success" as const,
      input: { topic: "Kept" },
      contextFiles: ["appfile://file_b"],
      reportedHistory,
    };
    const said = { ...run, message, messageAuthored: true };
    const inline = (prompt: string) =>
      seedInlineAgent({ orgId: ctx.orgId, createdBy: ctx.user.id, manifest, prompt });
    const [expired, recent] = [await inline("old"), await inline("recent")];
    const saved = await seedPackage({ orgId: ctx.orgId, createdBy: ctx.user.id });
    await backdatePackage(expired, 60);
    await backdatePackage(saved.id, 60);
    const erased = [
      await seedRun({ ...said, packageId: expired }),
      await seedRun({ ...run, packageId: expired }),
    ];
    const kept = [
      await seedRun({ ...said, packageId: recent }),
      await seedRun({ ...said, packageId: saved.id }),
    ];

    await compactInlineRuns(30);

    const { input, contextFiles } = run;
    const nothing = {
      input,
      contextFiles,
      message: null,
      messageAuthored: null,
      reportedHistory: null,
    };
    for (const { id } of erased) expect(await runOf(id)).toMatchObject(nothing);
    for (const { id } of kept) expect(await runOf(id)).toMatchObject(said);
  });

  it("does not compact non-ephemeral packages even if old", async () => {
    const pkg = await seedPackage({
      id: "@compactorg/regular",
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
    });
    await backdatePackage(pkg.id, 999);

    const result = await compactInlineRuns(30);
    expect(result.compactedPackages).toBe(0);

    const [row] = await db.select().from(packages).where(eq(packages.id, pkg.id));
    expect(row?.draftManifest).not.toEqual({});
  });

  it("is idempotent — re-running on already-compacted shadows is a no-op", async () => {
    const shadowId = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "compact me",
    });
    await backdatePackage(shadowId, 60);

    const first = await compactInlineRuns(30);
    expect(first.compactedPackages).toBe(1);

    const second = await compactInlineRuns(30);
    expect(second.compactedPackages).toBe(0);
    expect(second.deletedTranscriptEntries).toBe(0);
  });

  it("skips shadows with active runs (running/pending) and preserves their logs", async () => {
    // Operator lowers retention near the timeout ceiling — a still-running run
    // on an old shadow must NOT see its logs wiped mid-flight.
    const runningShadow = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "still running",
    });
    await backdatePackage(runningShadow, 60);

    const pendingShadow = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "still pending",
    });
    await backdatePackage(pendingShadow, 60);

    const runningRun = await seedRun({
      packageId: runningShadow,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "running",
    });
    await seedLogStep(runningRun.id, ctx.orgId, "live step");

    const pendingRun = await seedRun({
      packageId: pendingShadow,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "pending",
    });
    await seedLogStep(pendingRun.id, ctx.orgId, "queued step");

    const result = await compactInlineRuns(30);
    expect(result.compactedPackages).toBe(0);
    expect(result.deletedTranscriptEntries).toBe(0);

    // Manifest + prompt + logs preserved on both shadows.
    const [runningPkg] = await db.select().from(packages).where(eq(packages.id, runningShadow));
    expect(runningPkg?.draftManifest).not.toEqual({});
    expect(runningPkg?.draftContent).toBe("still running");

    expect(await transcriptOf(runningRun.id)).toHaveLength(1);

    const [pendingPkg] = await db.select().from(packages).where(eq(packages.id, pendingShadow));
    expect(pendingPkg?.draftManifest).not.toEqual({});

    expect(await transcriptOf(pendingRun.id)).toHaveLength(1);
  });

  it("compacts a shadow once its active run terminates", async () => {
    // Re-running compaction after status flips from running → success must
    // now clean up the shadow. Confirms the guard doesn't permanently
    // block compaction.
    const shadowId = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "compact later",
    });
    await backdatePackage(shadowId, 60);

    const run = await seedRun({
      packageId: shadowId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "running",
    });
    await seedLogStep(run.id, ctx.orgId, "step");

    const first = await compactInlineRuns(30);
    expect(first.compactedPackages).toBe(0);

    await db.update(runs).set({ status: "success" }).where(eq(runs.id, run.id));

    const second = await compactInlineRuns(30);
    expect(second.compactedPackages).toBe(1);
    expect(second.deletedTranscriptEntries).toBe(1);
  });

  /** An inline run ended long ago, with one transcript entry. */
  async function seedExpiredRun() {
    const packageId = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "compact me",
    });
    await backdatePackage(packageId, 60);
    const run = await seedRun({
      packageId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "success",
    });
    await seedLogStep(run.id, ctx.orgId, "old step");
    return { packageId, runId: run.id };
  }

  it.each(["delete", "update"] as const)(
    "cut short before its %s, leaves nothing behind after the next pass",
    async (statement) => {
      const { packageId, runId } = await seedExpiredRun();
      const cut = spyOn(db, statement).mockImplementationOnce(() => {
        throw new Error("cut short");
      });
      try {
        await expect(compactInlineRuns(30)).rejects.toThrow("cut short");
      } finally {
        cut.mockRestore();
      }

      await compactInlineRuns(30);
      expect(await transcriptOf(runId)).toEqual([]);
      const [row] = await db.select().from(packages).where(eq(packages.id, packageId));
      expect(row).toMatchObject({ draftManifest: {}, draftContent: "" });
    },
  );

  it("runs the same statements, however many runs there are", async () => {
    const sqlFor = async (count: number): Promise<string[]> => {
      for (let n = 0; n < count; n++) await seedExpiredRun();
      const statements = await statementsOf(() => compactInlineRuns(30));
      return statements.map((statement) => statement.sql);
    };
    expect(await sqlFor(3)).toEqual(await sqlFor(1));
  });

  it("honors the retentionDays parameter (shorter window compacts more)", async () => {
    const shadow1 = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "old",
    });
    await backdatePackage(shadow1, 10);

    const shadow2 = await seedInlineAgent({
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      manifest,
      prompt: "recent",
    });
    await backdatePackage(shadow2, 2);

    const result = await compactInlineRuns(5);
    expect(result.compactedPackages).toBe(1);

    const [pkg1] = await db.select().from(packages).where(eq(packages.id, shadow1));
    const [pkg2] = await db.select().from(packages).where(eq(packages.id, shadow2));
    expect(pkg1?.draftManifest).toEqual({});
    expect(pkg2?.draftManifest).not.toEqual({});
  });
});
