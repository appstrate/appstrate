// SPDX-License-Identifier: Apache-2.0

/**
 * An event's ingestion takes no lock on a row its run references. The deletion of such a row
 * (the launching run, the model credential) holds it, then waits for the run to clear the
 * reference (`ON DELETE SET NULL`); an ingestion waiting for the referenced row while it holds
 * the run closes the cycle, and Postgres aborts one side with `40P01`. It did when it wrote the
 * run twice: Postgres re-checks every foreign key of a row its own transaction already wrote.
 */

import { beforeEach, expect, it } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { modelProviderCredentials, runs } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedOrgModelProviderKey, seedPackage, seedRun } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";
import { getRunSinkContext, ingestRunEvent } from "../../../src/services/run-event-ingestion.ts";

const AGENT = "@lockorg/agent";

// Separate PostgreSQL connections are required: PGlite serializes transactions.
describeRequiresPostgres("ingesting an event while a row its run references is deleted", () => {
  let ctx: TestContext;
  let launcherId: string;
  let credentialId: string;
  let runId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "lockorg" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
    const scope = { packageId: AGENT, orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
    launcherId = (await seedRun({ ...scope, status: "running" })).id;
    credentialId = (await seedOrgModelProviderKey({ orgId: ctx.orgId, createdBy: ctx.user.id })).id;
    runId = (
      await seedRun({
        ...scope,
        status: "pending",
        originRunId: launcherId,
        modelCredentialId: credentialId,
        sinkSecretEncrypted: encrypt("b".repeat(43)),
        sinkExpiresAt: new Date(Date.now() + 3600_000),
      })
    ).id;
  });

  const referenced = {
    "its launching run": () => ({ table: runs, id: launcherId }),
    "its model credential": () => ({ table: modelProviderCredentials, id: credentialId }),
  };

  async function ingest(sequence: number, type: string, data: Record<string, unknown>) {
    const run = await getRunSinkContext(runId);
    return ingestRunEvent({
      run: run!,
      envelope: {
        specversion: "1.0",
        type,
        source: `/afps/runs/${runId}`,
        id: `msg_${crypto.randomUUID()}`,
        time: new Date().toISOString(),
        datacontenttype: "application/json",
        data,
        sequence,
      },
      webhookId: `msg_${crypto.randomUUID()}`,
    });
  }

  const ingestStep = (sequence: number) => {
    const { type, entry } = transcriptEntryEvent(
      runId,
      transcriptStep("log", "info", { message: "hello" }),
    );
    return ingest(sequence, type, { entry });
  };

  /** Deletes the row as its `DELETE` does: locked first, the run's reference cleared after. */
  async function deleteDuring(
    { table, id }: ReturnType<(typeof referenced)[keyof typeof referenced]>,
    ingestion: () => Promise<unknown>,
  ) {
    let ingested!: Promise<unknown>;
    const deletion = db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM ${table} WHERE ${table.id} = ${id} FOR UPDATE`);
      ingested = ingestion();
      // Done before the deletion goes on, or waiting on its lock.
      await Promise.race([ingested.catch(() => {}), Bun.sleep(1_000)]);
      await tx.delete(table).where(eq(table.id, id));
    });
    return Promise.all([
      deletion.then(() => "deleted"),
      deletion.catch(() => {}).then(() => ingested),
    ]);
  }

  const readRun = async () => (await db.select().from(runs).where(eq(runs.id, runId)))[0]!;

  for (const [name, row] of Object.entries(referenced)) {
    it(`ingests the first event while ${name} is deleted`, async () => {
      expect(await deleteDuring(row(), () => ingestStep(1))).toEqual([
        "deleted",
        { status: "persisted", sequence: 1 },
      ]);
      expect(await readRun()).toMatchObject({ status: "running", lastEventSequence: 1 });
    }, 15_000);

    it(`ingests a metric while ${name} is deleted`, async () => {
      await ingestStep(1);
      const usage = { input_tokens: 10, output_tokens: 5 };
      expect(
        await deleteDuring(row(), () => ingest(2, "appstrate.metric", { usage, cost: 0 })),
      ).toEqual(["deleted", { status: "persisted", sequence: 2 }]);
      expect(await readRun()).toMatchObject({ lastEventSequence: 2, tokenUsage: usage });
    }, 15_000);
  }
});
