// SPDX-License-Identifier: Apache-2.0

/**
 * A run's cached spend follows its ledger rows, including the ones that land
 * after the run settled.
 *
 * A streamed proxy call's row lands only once its usage tap ends. A run whose
 * loop was cancelled, killed or timed out is finalized while the provider is
 * still generating that call (the upstream outlives its client), and a durable
 * retry can replay a row long after. When such a row lands on a run already
 * terminal, `refreshSettledRunSpend` re-caches `cost`, `cost_pricing_status`
 * and, for a run the proxy serves, `token_usage`, and announces it on
 * `run_metric`, without touching anything a status change carries.
 *
 * A run the proxy serves takes its terminal `token_usage` from the same ledger
 * rows as its cost, since the loop's own usage misses a call whose stream it
 * aborted; every other run keeps the usage its runner reported.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, mock } from "bun:test";
import { eq } from "drizzle-orm";
import { db, isEmbeddedDb } from "@appstrate/db/client";
import { llmUsage, runs, type InferenceRoute } from "@appstrate/db/schema";
import { encrypt } from "@appstrate/connect";
import { emptyRunResult, type TerminalRunResult } from "@appstrate/afps-runtime/runner";
import type { AppstrateModule, RunStatusChangeParams } from "@appstrate/core/module";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { heldTransactions, waitsOn } from "../../helpers/pg-locks.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { eventData } from "../../helpers/sse.ts";
import { restoreDiscoveredModules } from "../../helpers/test-modules.ts";
import { loadModulesFromInstances, resetModules } from "../../../src/lib/modules/module-loader.ts";
import {
  addSubscriber,
  removeSubscriber,
  initRealtime,
  type RealtimeEvent,
} from "../../../src/services/realtime.ts";
import {
  finalizeRun,
  getRunSinkContext,
  synthesiseFinalize,
} from "../../../src/services/run-event-ingestion.ts";
import { recordProxyUsage } from "../../../src/services/llm-proxy/metering.ts";
import type { UpstreamUsage } from "../../../src/services/llm-proxy/types.ts";
import type { BoundModel } from "../../../src/services/org-models.ts";

const AGENT = "@lateproxy/agent";
/** USD per 1M tokens: input 3, output 4. */
const RATES = { input: 3, output: 4 };
const SUBSCRIBER = "sub-late-proxy";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("late proxy rows — the cached spend of a settled run", () => {
  let ctx: TestContext;
  let terminalEvents: RunStatusChangeParams[];

  beforeAll(async () => {
    await initRealtime();
  });

  beforeEach(async () => {
    await truncateAll();
    resetModules();
    ctx = await createTestContext({ orgSlug: "lateproxy" });
    await seedPackage({ id: AGENT, orgId: ctx.orgId, type: "agent" });
    terminalEvents = [];
    const spy: AppstrateModule = {
      manifest: { id: "late-proxy-spy", name: "Late Proxy Spy", version: "1.0.0" },
      async init() {},
      events: {
        onRunStatusChange: (params) => {
          if (params.status !== "started") terminalEvents.push(params);
        },
      },
    };
    await loadModulesFromInstances([spy], {
      redisUrl: null,
      appUrl: "http://localhost:3000",
      getSendMail: async () => async () => {},
      getOrgOwnerEmails: async () => [],
      getOrgMembers: async () => [],
      getOrgName: async () => null,
      getAccountLocale: async () => "fr",
      services: {} as never,
    });
  });

  const { holding, releaseAll } = heldTransactions();
  afterEach(async () => {
    removeSubscriber(SUBSCRIBER);
    await releaseAll();
  });

  afterAll(async () => {
    await restoreDiscoveredModules();
  });

  async function seedRun(route: {
    inferenceRoute: InferenceRoute | null;
    runOrigin?: "platform" | "remote";
  }): Promise<string> {
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const platform = (route.runOrigin ?? "platform") === "platform";
    await db.insert(runs).values({
      id: runId,
      packageId: AGENT,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      runOrigin: route.runOrigin ?? "platform",
      modelSource: platform ? "system" : null,
      modelId: platform ? "sys-preset" : null,
      inferenceRoute: route.inferenceRoute,
      modelCost: platform ? RATES : null,
      ...(platform
        ? {}
        : {
            sinkSecretEncrypted: encrypt("l".repeat(43)),
            sinkExpiresAt: new Date(Date.now() + 3600_000),
          }),
      startedAt: new Date(),
    });
    return runId;
  }

  /** One proxy call of `runId` landing through the proxy's own ledger writer. */
  function landProxyRow(runId: string, usage: UpstreamUsage): Promise<void> {
    return recordProxyUsage({
      principal: { kind: "jwt_user", userId: ctx.user.id, orgId: ctx.orgId },
      runId,
      chatSessionId: null,
      presetId: "sys-preset",
      resolved: {
        modelId: "real-model",
        apiShape: "openai-completions",
        credentialSource: "system",
        cost: RATES,
      } as BoundModel,
      usage,
      durationMs: 10,
    });
  }

  async function finalizeWith(runId: string, status: TerminalRunResult["status"], usage: object) {
    const run = await getRunSinkContext(runId);
    const result: TerminalRunResult = { ...emptyRunResult(), status };
    result.usage = usage as TerminalRunResult["usage"];
    await finalizeRun({ run: run!, result });
  }

  async function runRow(runId: string) {
    const [row] = await db.select().from(runs).where(eq(runs.id, runId));
    return row!;
  }

  function subscribe(runId: string) {
    const send = mock((_e: RealtimeEvent) => {});
    addSubscriber({
      id: SUBSCRIBER,
      filter: {
        readAll: true,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        runId,
      },
      send,
    });
    return send;
  }

  it.skipIf(isEmbeddedDb)("a row landing as the run ends is in its cost", async () => {
    const runId = await seedRun({ inferenceRoute: "proxy" });
    const landing = await holding(
      (tx) => tx.select().from(runs).where(eq(runs.id, runId)).for("update"),
      (tx) =>
        tx.insert(llmUsage).values({
          source: "proxy",
          orgId: ctx.orgId,
          runId,
          credentialSource: "system",
          costUsd: 0.25,
          pricingStatus: "priced",
          requestId: "req_landing",
        }),
    );
    const ending = finalizeWith(runId, "cancelled", { input_tokens: 0, output_tokens: 0 });
    ending.catch(() => {});
    await waitsOn(landing.pid);
    await landing.release();
    await ending;
    expect(await runRow(runId)).toMatchObject({ status: "cancelled", cost: 0.25 });
  });

  it("a late row on a cancelled proxy-served run re-caches cost, provenance and token_usage only", async () => {
    const runId = await seedRun({ inferenceRoute: "proxy" });
    // The run's first call landed while it ran; its loop reported no usage
    // (an aborted stream never delivers it), so `runs.token_usage` is empty.
    await landProxyRow(runId, { inputTokens: 1000, outputTokens: 500 });
    await synthesiseFinalize(runId, {
      status: "cancelled",
      error: { message: "Cancelled by user" },
    });

    const settled = await runRow(runId);
    expect(settled.status).toBe("cancelled");
    expect(settled.cost).toBeCloseTo(0.005, 12);
    expect(settled.tokenUsage).toEqual({
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    expect(terminalEvents).toHaveLength(1);

    const send = subscribe(runId);
    // The call the cancel cut on the client side, still generated and metered.
    await landProxyRow(runId, { inputTokens: 854, outputTokens: 9260 });
    await wait(100);

    const refreshed = await runRow(runId);
    // 0.005 + 854×3/1e6 + 9260×4/1e6
    expect(refreshed.cost).toBeCloseTo(0.005 + 0.002562 + 0.03704, 12);
    expect(refreshed.costPricingStatus).toBe("priced");
    expect(refreshed.tokenUsage).toEqual({
      input_tokens: 1854,
      output_tokens: 9760,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    // Nothing else moved: the cost columns aside, the row is the settled one.
    const { cost: _c, costPricingStatus: _p, tokenUsage: _t, ...rest } = refreshed;
    const { cost: _sc, costPricingStatus: _sp, tokenUsage: _st, ...settledRest } = settled;
    expect(rest).toEqual(settledRest);
    // No second status event, one `run_metric` frame and no `run_update` frame.
    expect(terminalEvents).toHaveLength(1);
    expect(send.mock.calls.map(([e]) => e.event)).toEqual(["run_metric"]);
    const frame = eventData(send.mock.calls[0]![0], "run_metric");
    expect(frame.costSoFar).toBeCloseTo(refreshed.cost!, 12);
    expect(frame.costPricingStatus).toBe("priced");
    expect(frame.tokenUsage).toEqual(refreshed.tokenUsage);
  });

  it("a proxy-served run's terminal token_usage is the ledger sum, not the loop's report", async () => {
    const runId = await seedRun({ inferenceRoute: "proxy" });
    await landProxyRow(runId, { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200 });
    await landProxyRow(runId, { inputTokens: 300, outputTokens: 100, cacheWriteTokens: 50 });
    await finalizeWith(runId, "success", { input_tokens: 1, output_tokens: 1 });

    const row = await runRow(runId);
    expect(row.status).toBe("success");
    expect(row.tokenUsage).toEqual({
      input_tokens: 1300,
      output_tokens: 600,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 50,
    });
  });

  it("a run the proxy does not serve keeps its runner's usage, before and after a late row", async () => {
    // A remote run: its runner reports its own usage, proxy rows priced per call.
    const runId = await seedRun({ inferenceRoute: null, runOrigin: "remote" });
    await landProxyRow(runId, { inputTokens: 1000, outputTokens: 500 });
    const reported = { input_tokens: 1000, output_tokens: 500 };
    await finalizeWith(runId, "success", reported);
    expect((await runRow(runId)).tokenUsage).toEqual(reported);

    await landProxyRow(runId, { inputTokens: 10, outputTokens: 10 });
    const row = await runRow(runId);
    expect(row.tokenUsage).toEqual(reported);
    expect(row.cost).toBeCloseTo(0.005 + 0.00007, 12);
  });

  it("a row landing on a run still open leaves its cached spend to finalize", async () => {
    const runId = await seedRun({ inferenceRoute: "proxy" });
    await landProxyRow(runId, { inputTokens: 1000, outputTokens: 500 });

    const row = await runRow(runId);
    expect(row.status).toBe("running");
    expect(row.cost).toBeNull();
    expect(row.tokenUsage).toBeNull();
    expect(await db.select().from(llmUsage).where(eq(llmUsage.runId, runId))).toHaveLength(1);
  });
});
