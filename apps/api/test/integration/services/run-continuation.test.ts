// SPDX-License-Identifier: Apache-2.0

/** What a judged continuation hands to the run, and what `createRun` still refuses under its lock. */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedTurn } from "../../helpers/conversation-fixtures.ts";
import { seedAgent, seedPublishedVersion } from "../../helpers/seed.ts";
import { getPlacedPackage } from "../../../src/services/package-catalog.ts";
import { resolveRunContinuation } from "../../../src/services/run-continuation.ts";
import { initRunLimits } from "../../../src/services/run-limits.ts";
import { createRun } from "../../../src/services/state/runs.ts";

describe("resolveRunContinuation", () => {
  let ctx: TestContext;
  let agentId: string;

  beforeEach(async () => {
    await truncateAll();
    initRunLimits();
    ctx = await createTestContext({ orgSlug: "handover" });
    agentId = `@${ctx.org.slug}/assistant`;
    await seedAgent({ id: agentId, orgId: ctx.orgId, createdBy: ctx.user.id });
    await seedPublishedVersion(agentId, "1.0.0");
  });

  const scope = () => ({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId });
  const resolve = async (previousRunId: string) =>
    resolveRunContinuation(scope(), {
      saved: {
        agent: (await getPlacedPackage(agentId, ctx.orgId, ctx.defaultSpaceId))!,
        overrideVersionLabel: "1.0.0",
      },
      previousRunId,
      mayContinue: () => true,
      by: { actor: { type: "user", id: ctx.user.id }, runId: null },
    });

  it("gives the turns oldest first, as each run recorded them, and none of a fork", async () => {
    const opening = await seedTurn(ctx, agentId, {
      modelId: "model-a",
      input: {
        page: 1,
        message: "See appfile://file_quoted",
        report: "appfile://file_one",
        attachments: ["appfile://file_two", "data:text/csv;name=june.csv;base64,"],
      },
    });
    const failed = await seedTurn(ctx, agentId, {
      previous: opening,
      status: "failed",
      modelId: "model-b",
    });
    await seedTurn(ctx, agentId, { previous: opening });
    const last = await seedTurn(ctx, agentId, { previous: failed });

    const { conversationId, turns } = await resolve(last.id);
    expect(conversationId).toBe(opening.id);
    expect(turns.map((turn) => turn.runId)).toEqual([opening.id, failed.id, last.id]);
    expect(turns[0]).toMatchObject({ status: "success", modelId: "model-a" });
    expect(turns[0].fileValues.toSorted()).toEqual([
      "appfile://file_one",
      "appfile://file_two",
      "data:text/csv;name=june.csv;base64,",
    ]);
    expect(turns[1]).toMatchObject({ status: "failed", modelId: "model-b", fileValues: [] });
  });

  it("creates no run once a turn it was judged on is gone", async () => {
    const opening = await seedTurn(ctx, agentId);
    const last = await seedTurn(ctx, agentId, { previous: opening });
    const continuation = await resolve(last.id);
    await db.delete(runs).where(eq(runs.id, opening.id));
    await expect(
      createRun(scope(), {
        id: "run_next",
        packageId: agentId,
        actor: { type: "user", id: ctx.user.id },
        input: null,
        modelId: null,
        inferenceRoute: null,
        continuation,
      }),
    ).rejects.toMatchObject({ status: 409, code: "previous_run_context_unavailable" });
    expect(await db.$count(runs)).toBe(1);
  });
});
