// SPDX-License-Identifier: Apache-2.0

/**
 * CRIT-12 regression — the ingestion CAS is closed against finalize and the
 * run status is monotone.
 *
 *   1. `persistEventAndAdvance` carries `isNull(runs.sinkClosedAt)` in the
 *      CAS WHERE and reports `"sink_closed"` when finalize won the race —
 *      `ingestRunEvent` surfaces that as a 410 `run_sink_closed` instead of
 *      silently appending events / flipping a finished run back to `running`.
 *   2. `updateRun` refuses to SET an ACTIVE status (`pending`/`running`) on a
 *      run whose current status is terminal (monotone-status WHERE guard).
 *   3. The happy path still works: an in-order event on an open run claims
 *      the sequence, writes the transcript entry, and flips pending → running.
 *
 * Service-level (route-layer coverage lives in
 * `test/integration/routes/runs-events-ingestion.test.ts`, owned separately):
 * we drive `ingestRunEvent` with a STALE `RunSinkContext` snapshot — taken
 * while the sink was open, applied after finalize closed it — which is
 * exactly the race the CAS closes (the middleware's `assertSinkOpen` runs on
 * a snapshot too).
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { runTranscript } from "../../helpers/transcript.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { getRunSinkContext, ingestRunEvent } from "../../../src/services/run-event-ingestion.ts";
import { getEventBuffer } from "../../../src/infra/index.ts";
import { updateRun } from "../../../src/services/state/runs.ts";
import { ApiError } from "../../../src/lib/errors.ts";
import {
  TRANSCRIPT_ENTRY_EVENT,
  transcriptStep,
  type CloudEventEnvelope,
} from "@appstrate/afps-runtime/events";

const AGENT = "@casorg/cas-agent";

function buildEnvelope(
  runId: string,
  sequence: number,
  data: Record<string, unknown> = { entry: transcriptStep("log", "info", { message: "hello" }) },
): CloudEventEnvelope {
  return {
    specversion: "1.0",
    type: TRANSCRIPT_ENTRY_EVENT,
    source: `/afps/runs/${runId}`,
    id: `msg_${crypto.randomUUID()}`,
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    data,
    sequence,
  };
}

async function seedSinkRun(
  ctx: TestContext,
  overrides: {
    status?: "pending" | "running" | "success" | "failed";
    sinkClosedAt?: Date | null;
  } = {},
): Promise<string> {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db.insert(runs).values({
    id: runId,
    packageId: AGENT,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status: overrides.status ?? "running",
    runOrigin: "platform",
    sinkClosedAt: overrides.sinkClosedAt ?? null,
    startedAt: new Date(),
    tokenUsage: { input_tokens: 100, output_tokens: 50 },
  });
  return runId;
}

async function readRun(runId: string) {
  const [row] = await db
    .select({
      status: runs.status,
      lastEventSequence: runs.lastEventSequence,
      sinkClosedAt: runs.sinkClosedAt,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  return row!;
}

describe("run event ingestion — CAS closed against finalize (CRIT-12)", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "casorg" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
  });

  it("an event in flight when finalize closes the sink gets 410 and mutates nothing", async () => {
    const runId = await seedSinkRun(ctx, { status: "running" });

    // Snapshot the sink context while the sink is still OPEN — this is the
    // state the verify-signature middleware would have loaded before the
    // event's CAS commits.
    const run = await getRunSinkContext(runId);
    expect(run).not.toBeNull();
    expect(run!.sinkClosedAt).toBeNull();

    // Finalize wins the race: the run goes terminal and the sink closes
    // BETWEEN the snapshot read and the ingestion CAS.
    const closedAt = new Date();
    await db
      .update(runs)
      .set({ status: "success", sinkClosedAt: closedAt, completedAt: closedAt })
      .where(eq(runs.id, runId));

    const err = await ingestRunEvent({
      run: run!,
      envelope: buildEnvelope(runId, 1),
      webhookId: `msg_${crypto.randomUUID()}`,
    }).catch((e: unknown) => e);

    // Without `isNull(runs.sinkClosedAt)` in the CAS WHERE the update would
    // match, append the event, and (firstEvent branch) try to flip the run
    // back to `running`. Post-fix: a 410 `run_sink_closed`, nothing written.
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(410);
    expect((err as ApiError).code).toBe("run_sink_closed");

    const row = await readRun(runId);
    expect(row.status).toBe("success"); // terminal status untouched
    expect(row.lastEventSequence).toBe(0); // sequence not advanced
    expect(row.sinkClosedAt).not.toBeNull();

    expect(await runTranscript(runId)).toHaveLength(0); // no event row leaked past the closed sink
  });

  it("an event out of order that finalize overtakes leaves nothing buffered", async () => {
    const runId = await seedSinkRun(ctx);
    const run = (await getRunSinkContext(runId))!;
    await db
      .update(runs)
      .set({ status: "success", sinkClosedAt: new Date() })
      .where(eq(runs.id, runId));

    const err = await ingestRunEvent({
      run,
      envelope: buildEnvelope(runId, 3),
      webhookId: `msg_${crypto.randomUUID()}`,
    }).catch((e: unknown) => e);

    expect(err).toMatchObject({ status: 410, code: "run_sink_closed" });
    expect(await (await getEventBuffer()).peekLowest(runId)).toBeNull();
    expect(await runTranscript(runId)).toHaveLength(0);
  });

  it("no type of event stores what waits for a missing one: a run's end goes through finalize", async () => {
    const runId = await seedSinkRun(ctx);
    const outcome = await ingestRunEvent({
      run: (await getRunSinkContext(runId))!,
      envelope: { ...buildEnvelope(runId, 3), type: "run.success" },
      webhookId: `msg_${crypto.randomUUID()}`,
    });
    expect(outcome).toEqual({ status: "buffered", sequence: 3 });
    expect((await readRun(runId)).lastEventSequence).toBe(0);
  });

  it("updateRun refuses to set an ACTIVE status on a terminal run (monotone status)", async () => {
    const runId = await seedSinkRun(ctx, { status: "success" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };

    // A late "flip to running" (event ingestion racing finalize) must be a
    // no-op — the WHERE constrains active-status writes to still-active rows.
    await updateRun(scope, runId, { status: "running" });
    expect((await readRun(runId)).status).toBe("success");

    await updateRun(scope, runId, { status: "pending" });
    expect((await readRun(runId)).status).toBe("success");
  });

  it("updateRun still allows the normal pending → running transition", async () => {
    const runId = await seedSinkRun(ctx, { status: "pending" });
    const scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };

    await updateRun(scope, runId, { status: "running" });
    expect((await readRun(runId)).status).toBe("running");
  });

  it("a normal in-order event on an open run still advances the sequence (happy path)", async () => {
    const runId = await seedSinkRun(ctx, { status: "pending" });
    const run = await getRunSinkContext(runId);
    expect(run).not.toBeNull();

    const outcome = await ingestRunEvent({
      run: run!,
      envelope: buildEnvelope(runId, 1),
      webhookId: `msg_${crypto.randomUUID()}`,
    });

    expect(outcome).toEqual({ status: "persisted", sequence: 1 });

    const row = await readRun(runId);
    expect(row.lastEventSequence).toBe(1);
    // First ingested event flips pending → running (owned by the same CAS tx).
    expect(row.status).toBe("running");

    expect((await runTranscript(runId)).length).toBeGreaterThan(0);
  });

  it("the first event never takes a terminal run whose sink is still open back to running", async () => {
    const runId = await seedSinkRun(ctx, { status: "failed" });

    await ingestRunEvent({
      run: (await getRunSinkContext(runId))!,
      envelope: buildEnvelope(runId, 1),
      webhookId: `msg_${crypto.randomUUID()}`,
    });

    expect(await readRun(runId)).toMatchObject({ status: "failed", lastEventSequence: 1 });
  });

  it("a metric replaces the run's token usage with its running total", async () => {
    const runId = await seedSinkRun(ctx);
    const usage = { input_tokens: 300, output_tokens: 125 };

    await ingestRunEvent({
      run: (await getRunSinkContext(runId))!,
      envelope: { ...buildEnvelope(runId, 1, { usage, cost: 0 }), type: "appstrate.metric" },
      webhookId: `msg_${crypto.randomUUID()}`,
    });

    const [row] = await db
      .select({ tokenUsage: runs.tokenUsage })
      .from(runs)
      .where(eq(runs.id, runId));
    expect(row!.tokenUsage).toEqual(usage);
  });
});
