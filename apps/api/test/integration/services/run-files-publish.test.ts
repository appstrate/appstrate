// SPDX-License-Identifier: Apache-2.0

/**
 * `services/run-files-publish.ts`: what a run's published file becomes. A live
 * run stores it as a durable `agent_output` file (row, org counter, sha256,
 * audit), an identical `(run, sha256, name)` re-publish answers the existing
 * file, the per-file cap, per-run budget, file count and org quota refuse it
 * without leaving a row, and the stored mime is the one the bytes carry.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { and, eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs, files, organizations, auditEvents } from "@appstrate/db/schema";
import { ApiError } from "@appstrate/core/api-errors";
import { _resetCacheForTesting } from "@appstrate/env";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  assertRunPublishes,
  storeRunFile,
  type PublishingRun,
} from "../../../src/services/run-files-publish.ts";

async function withEnv(key: string, value: string, fn: () => Promise<void>): Promise<void> {
  const prev = process.env[key];
  process.env[key] = value;
  _resetCacheForTesting();
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
    _resetCacheForTesting();
  }
}

async function seedRun(
  ctx: TestContext,
  status: "pending" | "running" | "success" = "running",
): Promise<PublishingRun> {
  const id = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db.insert(runs).values({
    id,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status,
    runOrigin: "platform",
    startedAt: new Date(),
  });
  return { id, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
}

function store(run: PublishingRun, name: string, bytes: Uint8Array | string, mime = "text/plain") {
  const body = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return storeRunFile(run, null, { name, mime, body: new Response(body).body! });
}

/** The ApiError a refused store throws. */
async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

async function orgBytesUsed(orgId: string): Promise<number> {
  const [org] = await db
    .select({ used: organizations.filesBytesUsed })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  return org!.used;
}

async function runFiles(runId: string) {
  return db.select().from(files).where(eq(files.runId, runId));
}

describe("run file publishing", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "docpub" });
  });

  it("stores a durable file: row, org counter, sha256, audit", async () => {
    const run = await seedRun(ctx);
    const bytes = new TextEncoder().encode("<html>report</html>");
    const { file, deduped } = await store(run, "report.html", bytes, "text/html");

    expect(deduped).toBe(false);
    expect(file.id).toMatch(/^file_/);
    expect(file.uri).toBe(`appfile://${file.id}`);
    expect(file.name).toBe("report.html");
    expect(file.mime).toBe("text/html");
    expect(file.size).toBe(bytes.byteLength);
    expect(file.sha256).toBe(sha256Hex(bytes));

    const [row] = await db.select().from(files).where(eq(files.id, file.id));
    expect(row!.purpose).toBe("agent_output");
    expect(row!.runId).toBe(run.id);
    expect(row!.orgId).toBe(ctx.orgId);
    expect(row!.size).toBe(bytes.byteLength);
    expect(await orgBytesUsed(ctx.orgId)).toBe(bytes.byteLength);
  });

  it("dedups an identical (sha256, name) re-publish: existing file, one row, one count, one audit", async () => {
    const run = await seedRun(ctx);
    const first = await store(run, "out.txt", "idempotent-body");
    const second = await store(run, "out.txt", "idempotent-body");

    expect(second.deduped).toBe(true);
    expect(second.file.id).toBe(first.file.id);
    expect(await runFiles(run.id)).toHaveLength(1);
    expect(await orgBytesUsed(ctx.orgId)).toBe("idempotent-body".length);
    const audits = await db
      .select()
      .from(auditEvents)
      .where(
        and(eq(auditEvents.action, "file.published"), eq(auditEvents.resourceId, first.file.id)),
      );
    expect(audits).toHaveLength(1);
  });

  it("publishes only for a live run: 409 run_not_running, 404 for an unknown run", async () => {
    const pending = await seedRun(ctx, "pending");
    const notRunning = await refusal(assertRunPublishes(pending.id));
    expect(notRunning.status).toBe(409);
    expect(notRunning.code).toBe("run_not_running");

    const unknown = await refusal(assertRunPublishes("run_missing"));
    expect(unknown.status).toBe(404);
  });

  it("cuts an over-per-file-cap upload mid-stream: 413, no row, no counter", async () => {
    const run = await seedRun(ctx);
    await withEnv("FILE_MAX_BYTES", "8", async () => {
      const err = await refusal(store(run, "big.txt", "way too many bytes for the cap"));
      expect(err.status).toBe(413);
      expect(err.message).toContain("per-file");
      expect(await runFiles(run.id)).toHaveLength(0);
      expect(await orgBytesUsed(ctx.orgId)).toBe(0);
    });
  });

  it("refuses over the per-run output budget with a distinct 413", async () => {
    const run = await seedRun(ctx);
    await withEnv("RUN_MAX_OUTPUT_BYTES", "4", async () => {
      const err = await refusal(store(run, "run.txt", "more-than-four"));
      expect(err.status).toBe(413);
      expect(err.message).toContain("per-run");
      expect(await orgBytesUsed(ctx.orgId)).toBe(0);
    });
  });

  it("refuses over the org storage quota: 403 storage_limit_exceeded", async () => {
    const run = await seedRun(ctx);
    await withEnv("ORG_STORAGE_QUOTA_BYTES", "4", async () => {
      const err = await refusal(store(run, "quota.txt", "exceeds-quota"));
      expect(err.status).toBe(403);
      expect(err.code).toBe("storage_limit_exceeded");
      expect(await runFiles(run.id)).toHaveLength(0);
      expect(await orgBytesUsed(ctx.orgId)).toBe(0);
    });
  });

  it("refuses over the per-run file COUNT cap with a distinct 413", async () => {
    const run = await seedRun(ctx);
    await withEnv("RUN_MAX_FILES", "2", async () => {
      await store(run, "a.txt", "aaa");
      await store(run, "b.txt", "bbb");
      const err = await refusal(store(run, "c.txt", "ccc"));
      expect(err.status).toBe(413);
      expect(err.code).toBe("file_count_exceeded");
      expect(await runFiles(run.id)).toHaveLength(2);
    });
  });

  it("relabels a file whose bytes mismatch the declared mime", async () => {
    const run = await seedRun(ctx);
    // Declared text/plain, but the bytes are a real (1×1) PNG — enough header
    // for `file-type` to sniff image/png.
    const png = new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const { file } = await store(run, "chart.png", png, "text/plain");
    expect(file.mime).toBe("image/png");
    const [row] = await db.select().from(files).where(eq(files.id, file.id));
    expect(row!.mime).toBe("image/png");
  });
});
