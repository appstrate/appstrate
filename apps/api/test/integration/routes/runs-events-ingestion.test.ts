// SPDX-License-Identifier: Apache-2.0

/**
 * Regression tests for the HMAC-signed event-ingestion path:
 * `POST /api/runs/:id/events` + `POST /api/runs/:id/events/finalize`.
 *
 * Protects two properties of the HttpSink transport:
 *
 *   1. Ingestion + finalize MUST not crash when the platform is booted
 *      without Redis (Tier 0 dev mode). Before the `EventBuffer` +
 *      `getCache()` abstractions landed, every event POST called
 *      `getRedisConnection()` directly — which throws on `REDIS_URL`
 *      absence, stalling every run at `status=running`. The tests here
 *      go through the same `getCache()` / `getEventBuffer()` indirection
 *      the production code uses; running them in both Redis and
 *      non-Redis modes would require module-reload gymnastics, so we
 *      assert the data-plane contract (events persist → finalize writes
 *      the complete row) which would fail in either infra mode if the
 *      abstractions were bypassed.
 *
 *   2. `result.output` / `result.checkpoint` sent with
 *      finalize land on `runs.result`. Before the tee sink merged
 *      aggregator fields into the finalize POST, tools that emitted
 *      events via stdout produced an empty result column.
 *      This test is the server-side half of the contract: when the
 *      container POSTs a complete `result`, the row is complete too.
 */

import type { ModelPayer } from "@appstrate/core/model-payer";
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
  setSystemTime,
  spyOn,
  type Mock,
} from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs, llmUsage, packages, transcriptEntries } from "@appstrate/db/schema";
import { and } from "drizzle-orm";
import { encrypt } from "@appstrate/connect";
import { _resetCacheForTesting, getEnv } from "@appstrate/env";
import {
  sign,
  TRANSCRIPT_ENTRY_EVENT,
  transcriptEntryEvent,
  transcriptStep,
} from "@appstrate/afps-runtime/events";
import { TRANSCRIPT_ENTRY_BYTE_LIMIT, type TranscriptEntryBody } from "@appstrate/core/transcript";
import { getTestApp } from "../../helpers/app.ts";
import { RUNNER_PROTOCOL_HEADERS } from "../../helpers/runner-protocol.ts";
import { truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedPackageVersion } from "../../helpers/seed.ts";
import { loadModulesFromInstances, resetModules } from "../../../src/lib/modules/module-loader.ts";
import { restoreDiscoveredModules } from "../../helpers/test-modules.ts";
import { failTranscriptInsert, clearTranscriptFault } from "../../helpers/transcript-fault.ts";
import { runTranscriptRows, warningSteps } from "../../helpers/transcript.ts";
import {
  finalizeRun,
  getRunSinkContext,
  synthesiseFinalize,
} from "../../../src/services/run-event-ingestion.ts";
import { emptyRunResult, type TerminalRunResult } from "@appstrate/afps-runtime/runner";
import { SINK_EVENT_RETRY_WAIT_MS } from "@appstrate/afps-runtime/sinks";
import {
  scheduleRunMetricBroadcast,
  activeRunMetricThrottleCount,
} from "../../../src/services/run-metric-broadcaster.ts";
import { createFailedRun, getRunFull } from "../../../src/services/state/runs.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import { askedCall } from "../../helpers/message-fixtures.ts";
import { logger } from "../../../src/lib/logger.ts";
import { getEventBuffer } from "../../../src/infra/index.ts";
import { recordLlmUsage } from "../../../src/services/llm-usage-ledger.ts";
import type { RunArtifactsSummary } from "@appstrate/db/schema";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { AppstrateModule, ModelCost, RunStatusChangeParams } from "@appstrate/core/module";
import type { TokenPricingStatus } from "@appstrate/afps-runtime/runner";

const app = getTestApp();

const RUN_SECRET = "a".repeat(43); // matches mintSinkCredentials base64url(32 bytes)
/** serialization_failure — transient: the ingest must roll back so the runner retries. */
const TRANSIENT_SQLSTATE = "40001";

/** The type `HttpSink` sends a body in: an event is a CloudEvent, the end of the run plain JSON. */
const sentAs = (body: string) =>
  "specversion" in JSON.parse(body) ? "application/cloudevents+json" : "application/json";

function signedHeaders(secret: string, body: string) {
  const msgId = `msg_${crypto.randomUUID()}`;
  const timestampSec = Math.floor(Date.now() / 1000);
  const headers = sign({ msgId, timestampSec, body, secret });
  return {
    "Content-Type": sentAs(body),
    "webhook-id": headers["webhook-id"],
    "webhook-timestamp": headers["webhook-timestamp"],
    "webhook-signature": headers["webhook-signature"],
    ...RUNNER_PROTOCOL_HEADERS,
  };
}

async function seedRunWithSink(
  ctx: TestContext,
  packageId: string,
  overrides: {
    status?: "pending" | "running" | "success" | "failed" | "timeout" | "cancelled";
    sinkClosedAt?: Date | null;
    /**
     * Pre-seed non-zero token usage so `finalizeRun`'s zero-tokens
     * heuristic does not flip `success` → `failed`. Set `null` to leave
     * the row without usage (exercises the heuristic on purpose).
     */
    tokenUsage?: Record<string, number> | null;
    /**
     * Persisted on `runs.modelSource`. A remote run has none, so a value seeds a run this process hosts: finalize it with {@link finalizeHosted}.
     */
    modelSource?: ModelPayer | null;
    /** Persisted on `runs.modelCost` — the kickoff rate snapshot the runner row is classified against. */
    modelCost?: ModelCost | null;
    /** Persisted on `runs.versionRef` — pins the manifest finalize validates against. */
    versionRef?: string;
  } = {},
): Promise<string> {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const hosted = overrides.modelSource != null;
  await db.insert(runs).values({
    id: runId,
    packageId,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status: overrides.status ?? "running",
    ...(overrides.versionRef !== undefined ? { versionRef: overrides.versionRef } : {}),
    runOrigin: hosted ? "platform" : "remote",
    ...(hosted
      ? {}
      : {
          sinkSecretEncrypted: encrypt(RUN_SECRET),
          sinkExpiresAt: new Date(Date.now() + 3600_000),
        }),
    sinkClosedAt: overrides.sinkClosedAt ?? null,
    startedAt: new Date(),
    tokenUsage:
      overrides.tokenUsage === undefined
        ? { input_tokens: 100, output_tokens: 50 }
        : overrides.tokenUsage,
    ...(overrides.modelSource !== undefined ? { modelSource: overrides.modelSource } : {}),
    ...(overrides.modelCost !== undefined ? { modelCost: overrides.modelCost } : {}),
  });
  return runId;
}

async function postEvent(runId: string, envelope: Record<string, unknown>): Promise<Response> {
  const body = JSON.stringify(envelope);
  return app.request(`/api/runs/${runId}/events`, {
    method: "POST",
    headers: signedHeaders(RUN_SECRET, body),
    body,
  });
}

async function postFinalize(runId: string, result: Record<string, unknown>): Promise<Response> {
  const body = JSON.stringify(result);
  return app.request(`/api/runs/${runId}/events/finalize`, {
    method: "POST",
    headers: signedHeaders(RUN_SECRET, body),
    body,
  });
}

/** Finalizes as the in-process sink does. */
async function finalizeHosted(runId: string, result: Partial<TerminalRunResult>): Promise<void> {
  const run = (await getRunSinkContext(runId))!;
  await finalizeRun({ run, result: { ...emptyRunResult(), status: "success", ...result } });
}

function buildEnvelope(
  runId: string,
  type: string,
  data: Record<string, unknown>,
  sequence: number,
): Record<string, unknown> {
  return {
    specversion: "1.0",
    type,
    source: `/afps/runs/${runId}`,
    id: `msg_${crypto.randomUUID()}`,
    time: new Date().toISOString(),
    datacontenttype: "application/json",
    data,
    sequence,
  };
}

/** The already-decoded shape `drainBufferedEvents` reads back out of the buffer. */
function bufferedLogStep(runId: string, message: string): RunEvent {
  return transcriptEntryEvent(runId, transcriptStep("log", "info", { message }));
}

/** The `data` of a transcript entry envelope carrying a `log` step. */
function logStepData(message: string): Record<string, unknown> {
  return { entry: transcriptStep("log", "info", { message }) };
}

/** The `message` of a stored step. */
function stepMessage(row: { entry: TranscriptEntryBody }): unknown {
  return row.entry.kind === "step" ? row.entry.data.message : undefined;
}

describe("POST /api/runs/:id/events — ingestion without Redis-specific coupling", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "ingest@test.dev", orgSlug: "ingest-org" });
    await seedPackage({ orgId: ctx.orgId, id: "@test/ingest-agent", type: "agent" });
  });

  it("persists a single signed event and advances the sequence counter", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("hello"), 1);
    const res = await postEvent(runId, envelope);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; outcome: string; sequence: number };
    expect(body.ok).toBe(true);
    expect(body.outcome).toBe("persisted");
    expect(body.sequence).toBe(1);

    // Counter advanced on the run row.
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.lastEventSequence).toBe(1);

    // Event appended its transcript entry (the write-through confirming the
    // dispatch completed without throwing).
    const logs = await runTranscriptRows(runId);
    expect(logs.length).toBeGreaterThan(0);
  });

  it("answers 503 encryption_key_unavailable when the sink secret is under a missing kid", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    await db
      .update(runs)
      .set({ sinkSecretEncrypted: `v1:k0gone:${Buffer.alloc(40).toString("base64")}` })
      .where(eq(runs.id, runId));

    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("hello"), 1);
    const res = await postEvent(runId, envelope);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("encryption_key_unavailable");
  });

  it("answers a run this process hosts as an unknown one, even with a stored secret", async () => {
    const hosted = await seedRunWithSink(ctx, "@test/ingest-agent");
    await db.update(runs).set({ runOrigin: "platform" }).where(eq(runs.id, hosted));
    const bare = await seedRunWithSink(ctx, "@test/ingest-agent");
    await db
      .update(runs)
      .set({ runOrigin: "platform", sinkSecretEncrypted: null, sinkExpiresAt: null })
      .where(eq(runs.id, bare));

    for (const suffix of ["events", "events/finalize", "events/heartbeat", "mcp"]) {
      const post = async (runId: string, secret: string) => {
        const body = JSON.stringify(
          suffix === "events"
            ? buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("forged"), 1)
            : { status: "failed" },
        );
        const res = await app.request(`/api/runs/${runId}/${suffix}`, {
          method: "POST",
          headers: signedHeaders(secret, body),
          body,
        });
        const problem = (await res.json()) as { code: string; detail: string };
        return {
          status: res.status,
          code: problem.code,
          detail: problem.detail.replace(runId, ""),
        };
      };

      const unknown = await post("run_unknown", RUN_SECRET);
      expect(unknown.status).toBe(404);
      expect(await post(hosted, RUN_SECRET)).toEqual(unknown);
      expect(await post(bare, RUN_SECRET)).toEqual(unknown);
      expect(await post(bare, "")).toEqual(unknown);
    }
    for (const id of [hosted, bare]) {
      const [row] = await db.select().from(runs).where(eq(runs.id, id)).limit(1);
      expect(row).toMatchObject({ status: "running", lastEventSequence: 0, sinkClosedAt: null });
    }
  });

  it("refuses any signature on a remote run that has no secret", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    await db
      .update(runs)
      .set({ sinkSecretEncrypted: null, sinkExpiresAt: null })
      .where(eq(runs.id, runId));

    const body = JSON.stringify(
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("forged"), 1),
    );
    for (const secret of ["", "null", RUN_SECRET]) {
      const res = await app.request(`/api/runs/${runId}/events`, {
        method: "POST",
        headers: signedHeaders(secret, body),
        body,
      });
      expect(res.status).toBe(401);
      expect(((await res.json()) as { code: string }).code).toBe("invalid_signature");
    }
    expect(await runTranscriptRows(runId)).toEqual([]);
  });

  it("rejects an unmodelled envelope attribute, persisting nothing", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    const envelope = {
      ...buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("hi"), 1),
      subject: "not-modelled",
    };
    const res = await postEvent(runId, envelope);

    expect(res.status).toBe(400);
    expect(await runTranscriptRows(runId)).toEqual([]);
  });

  it("dedupes replayed webhook-ids — a second POST with the same id returns replay", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("once"), 1);
    const body = JSON.stringify(envelope);
    const headers = signedHeaders(RUN_SECRET, body);

    const a = await app.request(`/api/runs/${runId}/events`, {
      method: "POST",
      headers,
      body,
    });
    const b = await app.request(`/api/runs/${runId}/events`, {
      method: "POST",
      headers, // same webhook-id
      body,
    });

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(((await a.json()) as { outcome: string }).outcome).toBe("persisted");
    expect(((await b.json()) as { outcome: string }).outcome).toBe("replay");
  });

  it("buffers out-of-order events and drains them when the missing sequence arrives", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    // Out of order: 2 before 1 → seq=2 gets buffered.
    const env2 = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("second"), 2);
    const res2 = await postEvent(runId, env2);
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as { outcome: string }).outcome).toBe("buffered");

    // Counter did NOT advance — still 0.
    const [mid] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(mid?.lastEventSequence).toBe(0);

    // Now seq=1 arrives → drains both (1, then 2) in order.
    const env1 = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("first"), 1);
    const res1 = await postEvent(runId, env1);
    expect(res1.status).toBe(200);

    const [after] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(after?.lastEventSequence).toBe(2);
  });

  // Regression for the buffer-stuck-until-finalize bug.
  //
  // Symptom: on a 10-tool parallel turn, the runner's HttpSink fires 10
  // POSTs near-simultaneously. `verifyRunSignature` middleware loads each
  // request's snapshot of `lastEventSequence` BEFORE any of them
  // persists, so all 10 see the same stale value. Only one (whichever
  // matches `seq === snap + 1`) wins the fast path; the other 9 fall
  // into the buffer path. Pre-fix, the buffer path did NOT re-attempt a
  // drain — those 9 events sat in Redis until finalize's gap_fill,
  // collapsing 30s of real-time event activity into a single visual
  // burst at run end.
  //
  // We simulate the snapshot-staleness window by hand-advancing
  // `lastEventSequence` between the two POSTs to mimic a fast-path
  // request that completed between request A's middleware snapshot and
  // request A's drain attempt.
  it("buffer path refreshes snapshot and drains when DB has advanced", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    // Step 1: POST seq=3 with DB.lastSeq=0 → buffered (gap before).
    const env3 = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("third"), 3);
    const res3 = await postEvent(runId, env3);
    expect(res3.status).toBe(200);
    expect(((await res3.json()) as { outcome: string }).outcome).toBe("buffered");

    const [mid1] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(mid1?.lastEventSequence).toBe(0);

    // Step 2: simulate a concurrent fast-path that advanced DB to seq=2
    // without leaving anything in the buffer. Pre-fix, the buffer entry
    // for seq=3 stays untouched — no contiguous arrival ever wakes the
    // drain.
    await db.update(runs).set({ lastEventSequence: 2 }).where(eq(runs.id, runId));

    // Step 3: POST seq=4. Middleware reads fresh snapshot=2; 4 != 3 →
    // buffer path. With the fix, the buffer path's refresh-and-drain
    // now sees DB.lastSeq=2 and seq=3 in the buffer (contiguous!),
    // persists seq=3, then peeks seq=4 (just buffered), persists. Final
    // lastSeq=4. Without the fix, both 3 and 4 sit in the buffer and
    // lastSeq stays at 2 until finalize.
    const env4 = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("fourth"), 4);
    const res4 = await postEvent(runId, env4);
    expect(res4.status).toBe(200);

    const [after] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(after?.lastEventSequence).toBe(4);
  });

  // Regression for the silent-event-drop on bursty parallel turns.
  //
  // Symptom: on a 10-tool parallel turn, the 10 `tool_execution_end`
  // rows were missing from the run's log even though the runner POSTed
  // every event. The runner's HttpSink assigns sequence numbers
  // synchronously but the fetch calls race, so events past the contiguous
  // prefix land at the platform out of order and get buffered. When
  // some intermediate sequence's POST never won the fast-path CAS,
  // every later buffered event sat in the buffer until finalize's
  // last `drainBufferedEvents`, which goes over the gaps. The gap_fill branch called
  // `persistEventAndAdvance(seq=56)` but the strict CAS predicate
  // `lastEventSequence = seq - 1` rejected it (`last` was still 32),
  // the buffer entry was removed regardless, and the row was silently
  // lost. The CAS is on the snapshot the drain judged the head against, so
  // the jump is honoured and what it jumps over is counted.
  it("finalize drains buffered events past a sequence gap (gap_fill regression)", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    // Plant a 50-event burst entirely past a gap: seq=1 is missing,
    // seq=2..51 all post out-of-order so they go to buffer.
    for (const sequence of [3, 5, 4, 7, 6, 2, 9, 8, 11, 10]) {
      const env = buildEnvelope(
        runId,
        TRANSCRIPT_ENTRY_EVENT,
        logStepData(`gap-${sequence}`),
        sequence,
      );
      const res = await postEvent(runId, env);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { outcome: string }).outcome).toBe("buffered");
    }

    const [mid] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(mid?.lastEventSequence).toBe(0);

    // Finalize drains over the gaps. Without the
    // gap_fill CAS fix, every seq=2..11 buffered event would be removed
    // from the buffer with no dispatch — the transcript would hold none of
    // this batch.
    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(res.status).toBe(200);

    const [after] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(after?.lastEventSequence).toBe(11);
    expect(after?.sinkClosedAt).not.toBeNull();

    const logs = await runTranscriptRows(runId);
    const gapLogs = logs
      .map(stepMessage)
      .filter((message) => typeof message === "string" && message.startsWith("gap-"));
    expect(gapLogs.length).toBe(10);
    // The sequence that never came is told, at its place.
    expect(logs[0]!.entry).toMatchObject({ data: { code: "events_lost", count: 1 } });
    expect(await warningSteps(runId, "events_lost")).toHaveLength(1);
  });

  const lostCounts = async (runId: string) =>
    (await warningSteps(runId, "events_lost")).map(({ data }) => data.count);
  const post = (runId: string, sequence: number) =>
    postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData(`event-${sequence}`), sequence),
    );
  const ended = {
    status: "success",
    durationMs: 100,
    usage: { input_tokens: 10, output_tokens: 5 },
  };

  it("tells the last events its runner handed out and never delivered, once", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    await post(runId, 1);

    expect((await postFinalize(runId, { ...ended, lastSequence: 3 })).status).toBe(200);
    expect((await postFinalize(runId, { ...ended, lastSequence: 9 })).status).toBe(410);

    expect((await runTranscriptRows(runId)).map((row) => row.entry)).toMatchObject([
      { data: { message: "event-1" } },
      { type: "warning", level: "warn", data: { code: "events_lost", count: 2 } },
    ]);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(row).toMatchObject({ status: "success", error: null });
  });

  for (const [what, stated] of [
    ["states no last sequence", {}],
    ["states one the platform cannot read", { lastSequence: "3" }],
    ["states the last one stored", { lastSequence: 3 }],
  ] as const) {
    it(`tells no loss when every event came, out of order, and its runner ${what}`, async () => {
      const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
      for (const sequence of [3, 2, 1]) await post(runId, sequence);
      // Drained live, before the end.
      expect((await runTranscriptRows(runId)).map(stepMessage)).toEqual([
        "event-1",
        "event-2",
        "event-3",
      ]);
      expect((await postFinalize(runId, { ...ended, ...stated })).status).toBe(200);
      expect(await runTranscriptRows(runId)).toHaveLength(3);
    });
  }

  it("counts every missing event once, whatever races the end of the run", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    for (const sequence of [3, 6]) await post(runId, sequence);

    const body = { ...ended, lastSequence: 8 };
    await Promise.all([
      post(runId, 1),
      postFinalize(runId, body),
      post(runId, 5),
      postFinalize(runId, body),
      post(runId, 2),
    ]);

    const lost = (await lostCounts(runId)).reduce<number>((sum, count) => sum + Number(count), 0);
    const stored = (await runTranscriptRows(runId))
      .map(stepMessage)
      .filter((message) => String(message).startsWith("event-"));
    expect(new Set(stored).size).toBe(stored.length);
    expect(stored).toContain("event-6");
    expect(lost + stored.length).toBe(8);
  });

  it("stores the later events over a gap its runner gave up on, while the run goes on", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    const start = Date.now();
    const post = async (sequence: number, sinceStartMs: number) => {
      const res = await postEvent(runId, {
        ...buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData(`#${sequence}`), sequence),
        time: new Date(start + sinceStartMs).toISOString(),
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { outcome: string }).outcome;
    };
    const told = async () =>
      (await runTranscriptRows(runId)).map(
        ({ entry }) => entry.kind === "step" && (entry.data.count ?? entry.data.message),
      );

    await post(1, 0);
    // The runner may still be sending #2 and #3 for as long as its attempts last.
    expect(await post(4, 200)).toBe("buffered");
    expect(await post(6, SINK_EVENT_RETRY_WAIT_MS)).toBe("buffered");
    expect(await told()).toEqual(["#1"]);
    // Past that they are lost; #5, sent later, is still waited for.
    const waitedMs = SINK_EVENT_RETRY_WAIT_MS + getEnv().REMOTE_RUN_BUFFER_FLUSH_MS;
    expect(await post(7, waitedMs + 1_000)).toBe("buffered");
    expect(await told()).toEqual(["#1", 2, "#4"]);
    expect(await post(5, SINK_EVENT_RETRY_WAIT_MS)).toBe("persisted");
    expect(await told()).toEqual(["#1", 2, "#4", "#5", "#6", "#7"]);

    // One that comes after its gap was claimed is already counted.
    expect(await post(3, 100)).toBe("replay");
    expect(await told()).toEqual(["#1", 2, "#4", "#5", "#6", "#7"]);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row).toMatchObject({ status: "running", lastEventSequence: 7 });
  });

  it("waits, by default, for a request held until a gateway's 60 s timeout", async () => {
    const flushMs = process.env.REMOTE_RUN_BUFFER_FLUSH_MS;
    delete process.env.REMOTE_RUN_BUFFER_FLUSH_MS;
    _resetCacheForTesting();
    try {
      const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
      const start = Date.now();
      const post = async (sequence: number, sinceStartMs: number) => {
        const res = await postEvent(runId, {
          ...buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData(`#${sequence}`), sequence),
          time: new Date(start + sinceStartMs).toISOString(),
        });
        return ((await res.json()) as { outcome: string }).outcome;
      };
      const told = async () =>
        (await runTranscriptRows(runId)).map(
          ({ entry }) => entry.kind === "step" && (entry.data.count ?? entry.data.message),
        );

      await post(1, 0);
      expect(await post(3, 200)).toBe("buffered");
      expect(await post(4, 61_000)).toBe("buffered");
      expect(await post(2, 100)).toBe("persisted");
      expect(await told()).toEqual(["#1", "#2", "#3", "#4"]);

      // Held longer than that, it is lost, and said to be.
      expect(await post(6, 61_200)).toBe("buffered");
      expect(await post(7, 126_000)).toBe("persisted");
      expect(await post(5, 61_100)).toBe("replay");
      expect(await told()).toEqual(["#1", "#2", "#3", "#4", 1, "#6", "#7"]);
    } finally {
      process.env.REMOTE_RUN_BUFFER_FLUSH_MS = flushMs;
      _resetCacheForTesting();
    }
  });

  it("keeps what waits for a missing event through a long silence", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    const post = (sequence: number) =>
      postEvent(
        runId,
        buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData(`#${sequence}`), sequence),
      );
    await post(1);
    await post(3);
    try {
      setSystemTime(new Date(Date.now() + 30 * 60_000));
      expect((await post(2)).status).toBe(200);
    } finally {
      setSystemTime();
    }
    expect((await runTranscriptRows(runId)).map(stepMessage)).toEqual(["#1", "#2", "#3"]);
  });

  it("judges a buffered event again when another claim stopped short of it", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    await post(runId, 5);
    const stale = (await getRunSinkContext(runId))!;
    for (const sequence of [1, 2]) await post(runId, sequence);

    await finalizeRun({ run: stale, result: { ...emptyRunResult(), ...ended, status: "success" } });

    expect((await runTranscriptRows(runId)).map(stepMessage)).toEqual([
      "event-1",
      "event-2",
      expect.stringContaining("2 event(s)"),
      "event-5",
    ]);
    expect(await lostCounts(runId)).toEqual([2]);
  });

  // Regression for the dead buffer head. `buffer.remove` runs OUTSIDE the
  // transaction that commits the event, so a committed sequence can survive in
  // the buffer (failed removal, or a stale-snapshot POST re-inserting it).
  // The drain used to treat that head as a gap and bail, stranding every later
  // event — over the gaps too, so finalize could not rescue them.
  it("drains past a buffered head the run already persisted", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    const first = await postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("head-1"), 1),
    );
    expect(first.status).toBe(200);

    // seq=1 is committed; plant it back in the buffer, ahead of the seq=2 it strands.
    const buffer = await getEventBuffer();
    await buffer.put(runId, 1, bufferedLogStep(runId, "dead-head-1"), 60);
    await buffer.put(runId, 2, bufferedLogStep(runId, "stranded-2"), 60);

    const res = await postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("live-3"), 3),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { outcome: string }).outcome).toBe("persisted");

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.lastEventSequence).toBe(3);

    const logs = await runTranscriptRows(runId);
    const messages = logs.map(stepMessage);
    expect(messages).toContain("stranded-2");
    expect(messages).toContain("live-3");
    expect(await buffer.peekLowest(runId)).toBeNull();
  });

  it("finalize drains past a buffered head the run already persisted", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    const first = await postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("head-1"), 1),
    );
    expect(first.status).toBe(200);

    const buffer = await getEventBuffer();
    await buffer.put(runId, 1, bufferedLogStep(runId, "dead-head-1"), 60);
    await buffer.put(runId, 2, bufferedLogStep(runId, "stranded-2"), 60);

    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.lastEventSequence).toBe(2);
    expect(row?.sinkClosedAt).not.toBeNull();

    const logs = await runTranscriptRows(runId);
    expect(logs.map(stepMessage)).toContain("stranded-2");
    // Post-CAS cleanup: nothing will ever drain this buffer again.
    expect(await buffer.peekLowest(runId)).toBeNull();
  });

  // The Postgres commit is authoritative — a buffer removal that fails after it
  // must not throw out of ingestion. It used to bubble up to `ingestRunEvent`,
  // which released the replay key and answered 500 for an event already on disk.
  it("answers 200 when the buffer removal fails after a committed drain", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    await postEvent(runId, buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("head-1"), 1));
    const buffered = await postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("ooo-3"), 3),
    );
    expect(((await buffered.json()) as { outcome: string }).outcome).toBe("buffered");

    const buffer = await getEventBuffer();
    const remove = buffer.remove.bind(buffer);
    buffer.remove = () => Promise.reject(new Error("buffer backend unavailable"));
    try {
      const res = await postEvent(
        runId,
        buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("fill-2"), 2),
      );
      expect(res.status).toBe(200);
    } finally {
      buffer.remove = remove;
      await buffer.clear(runId);
    }

    // Both the fast-path event and the drained one committed.
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.lastEventSequence).toBe(3);

    const logs = await runTranscriptRows(runId);
    expect(logs.map(stepMessage)).toContain("ooo-3");
  });

  // Regression for the HttpSink off-by-one: the first event emitted by
  // HttpSink carries sequence=1 (not 0). With `last_event_sequence`
  // defaulting to 0, `sequence === last + 1` must accept 1 on the
  // fast-path — a bug here drops the first event as replay and the user
  // loses the boot-phase logs.
  it("persists the first event (sequence=1) on the fast-path", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent", { status: "pending" });

    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("first log"), 1);
    const res = await postEvent(runId, envelope);

    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; sequence?: number };
    expect(body.outcome).toBe("persisted");
    expect(body.sequence).toBe(1);

    const logs = await runTranscriptRows(runId);
    expect(logs.length).toBeGreaterThan(0);
  });

  // The server-side `run.started` consumer is the handoff that flips
  // `pending → running` for remote runs. Runners never emit it in practice,
  // so the status flip has to be driven by the first event — regardless of
  // its type — or remote runs stay stuck at `pending` until finalize.
  it("flips status pending → running on the first ingested event", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent", { status: "pending" });

    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("first"), 1);
    const res = await postEvent(runId, envelope);
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("running");
  });

  // Regression for the persist-vs-CAS race in `persistEventAndAdvance`.
  //
  // Before the fix, `sink.handle(event)` ran BEFORE the CAS that
  // advances `runs.last_event_sequence`. Two concurrent ingestion
  // paths could both observe `lastSeq === sequence - 1` (the in-memory
  // snapshot taken at request start), both append, and
  // both insert an identical row for the same sequence —
  // only the CAS losing the race would no-op, but the row was already
  // double-written. An append has no idempotency key and the
  // platform-wide replay cache only dedupes on `(runId, webhookId)`,
  // not `(runId, sequence)`, so it cannot save us here.
  //
  // The race manifested in production as identical paired log rows
  // (same `data`, same `toolCallId`, `created_at` ~1ms apart) on
  // tool-heavy turns where the event throughput exposed enough drain
  // concurrency for two requests to peek the same buffered sequence.
  //
  // The fix in `persistEventAndAdvance` reverses the order: CAS first,
  // then dispatch. The loser observes zero affected rows and skips
  // the insert entirely — at most one row per sequence, period.
  it("inserts at most one transcript entry per sequence under concurrent posts", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    // Two POSTs with the SAME sequence but DIFFERENT webhook-ids (the
    // replay cache cannot dedupe these). Each `signedHeaders()` call
    // mints a fresh msg-id, so both pass the replay check and both
    // reach `persistEventAndAdvance` with `sequence === lastSeq + 1`.
    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("racing-event"), 1);
    // `Promise.all` is the closest we can get to a true race in a
    // single-threaded test runner — both POSTs enter the route
    // handler before either yields back from `await c.req.json()`.
    const [a, b] = await Promise.all([postEvent(runId, envelope), postEvent(runId, envelope)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    // Exactly one row, regardless of which request won the CAS.
    const logs = (await runTranscriptRows(runId)).filter(
      (row) => stepMessage(row) === "racing-event",
    );
    expect(logs).toHaveLength(1);

    // Sequence counter advanced exactly once.
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.lastEventSequence).toBe(1);
  });

  // Regression: CAS-advance and the transcript INSERT MUST commit or roll back
  // together. Before the transaction wrap, a transient INSERT failure
  // (FK violation, check constraint, deadlock, network drop mid-statement)
  // left `runs.last_event_sequence` advanced with no row behind it —
  // the next event's CAS predicate `= seq - 1` matched the advanced
  // value and silently skipped the missing row. The fix wraps the CAS
  // and the dispatch in `db.transaction()` so either both apply or
  // neither does.
  //
  // We simulate a TRANSIENT failure: a trigger raises 40001
  // (serialization_failure) on a marker message. The dispatch INSERT throws
  // inside the tx, rolling the CAS back. A row-value failure (22xxx, 23514)
  // would instead be claimed with a placeholder row — see the
  // "Postgres-poisoned values (#1501)" block below.
  it("rolls back the sequence advance when the transcript INSERT fails", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    await failTranscriptInsert("__poison__", TRANSIENT_SQLSTATE);

    try {
      const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("__poison__"), 1);
      const res = await postEvent(runId, envelope);
      // The transaction aborts on the serialization failure; the route surfaces
      // an unhandled error as a 5xx. Either 500 or a problem+json shape
      // is acceptable — the contract is the rollback below.
      expect(res.status).toBeGreaterThanOrEqual(500);

      // CAS was rolled back: counter still 0.
      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.lastEventSequence).toBe(0);

      // No log row was inserted.
      const logs = await runTranscriptRows(runId);
      expect(logs).toHaveLength(0);
    } finally {
      await clearTranscriptFault();
    }
  });

  // Regression: the replay-protection key must be released when ingestion
  // throws so the runner's retry (same webhook-id, same body, same HMAC
  // signature) is not silently absorbed as "replay" → 200 OK with the
  // event never persisted. Models the production case where HttpSink
  // retries a transient 5xx with the identical envelope.
  it("releases the replay key when ingestion throws so a retry can succeed", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");

    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("__poison__"), 1);
    const body = JSON.stringify(envelope);
    const stickyHeaders = signedHeaders(RUN_SECRET, body);

    await failTranscriptInsert("__poison__", TRANSIENT_SQLSTATE);

    // Clearing the fault is part of the test flow (it lifts the simulated
    // failure), but it MUST also run when an assertion above it throws —
    // otherwise the trigger survives on the shared test database and poisons
    // every later test in this process. `clearTranscriptFault` is idempotent.
    try {
      const first = await app.request(`/api/runs/${runId}/events`, {
        method: "POST",
        headers: stickyHeaders,
        body,
      });
      expect(first.status).toBeGreaterThanOrEqual(500);

      // Lift the transient failure and retry with the EXACT SAME envelope
      // (same body, same webhook-id, same HMAC). Before the cleanup the
      // replay key was sticky for `replayWindow` seconds and this retry
      // would have been swallowed as "replay" with the event never
      // persisted.
      await clearTranscriptFault();

      const second = await app.request(`/api/runs/${runId}/events`, {
        method: "POST",
        headers: stickyHeaders,
        body,
      });
      expect(second.status).toBe(200);
      expect(((await second.json()) as { outcome: string }).outcome).toBe("persisted");

      // And the event actually landed in the transcript (proves the retry did
      // real ingestion, not a stale-key passthrough).
      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.lastEventSequence).toBe(1);
      expect((await runTranscriptRows(runId)).map(stepMessage)).toEqual(["__poison__"]);
    } finally {
      await clearTranscriptFault();
    }
  });

  it("appends a file_published step as the run's transcript entry", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    const step = transcriptStep("file_published", "info", {
      file_id: "file_abc12345",
      uri: "appfile://file_abc12345",
      name: "report.html",
      mime: "text/html",
      size: 1234,
      sha256: "f".repeat(64),
    });
    const res = await postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, { entry: step }, 1),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { outcome: string }).outcome).toBe("persisted");

    const rows = await runTranscriptRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ orgId: ctx.orgId, turnId: runId, kind: "step", entry: step });
  });

  it("appends assistant and tool messages in sequence order, the run id as their turn", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent", { status: "pending" });
    const entries: TranscriptEntryBody[] = [
      { kind: "message", role: "user", parts: [{ type: "text", content: "Do the task" }] },
      {
        kind: "message",
        role: "assistant",
        parts: [
          { type: "reasoning", content: "thinking", signature: "sig" },
          {
            type: "tool_call",
            id: "c1",
            name: "read",
            arguments: { path: "a.txt" },
            signature: "call_sig",
          },
        ],
        finish_reason: "tool_call",
        model: "m",
        usage: { input_tokens: 10, output_tokens: 2 },
      },
      {
        kind: "message",
        role: "tool",
        parts: [{ type: "tool_call_response", id: "c1", response: "hello", is_error: false }],
      },
    ];
    for (const [index, entry] of entries.entries()) {
      const res = await postEvent(
        runId,
        buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, { entry }, index + 1),
      );
      expect(res.status).toBe(200);
    }

    const rows = await runTranscriptRows(runId);
    expect(rows.map((row) => row.entry)).toEqual(entries);
    expect(rows.map((row) => row.kind)).toEqual(["message", "message", "message"]);
    expect(new Set(rows.map((row) => row.turnId))).toEqual(new Set([runId]));
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.status).toBe("running");
  });

  it("claims the sequence of an invalid entry with an event_rejected warning step", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    const invalid = { kind: "message", role: "assistant", parts: [{ type: "image" }] };
    const res = await postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, { entry: invalid }, 1),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { outcome: string }).outcome).toBe("persisted");

    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.lastEventSequence).toBe(1);
    const rows = await runTranscriptRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entry).toMatchObject({
      kind: "step",
      type: "warning",
      level: "warn",
      data: { code: "event_rejected", event_type: TRANSCRIPT_ENTRY_EVENT },
    });
    expect(stepMessage(rows[0]!)).toContain("was rejected");

    // The stream keeps moving behind it.
    const next = await postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("after"), 2),
    );
    expect(next.status).toBe(200);
    expect((await runTranscriptRows(runId)).map(stepMessage)).toContain("after");
  });

  it("stores an entry over the row budget bounded with its marker, never dropped", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    const parts = Array.from({ length: 12 }, (_, i) => ({
      type: "tool_call_response" as const,
      id: `c${i}`,
      response: { blob: "a".repeat(60 * 1024) },
      is_error: false,
    }));
    const entry: TranscriptEntryBody = { kind: "message", role: "tool", parts };
    const res = await postEvent(runId, buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, { entry }, 1));
    expect(res.status).toBe(200);

    const [row] = await runTranscriptRows(runId);
    expect(row).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(row!.entry))).toBeLessThanOrEqual(
      TRANSCRIPT_ENTRY_BYTE_LIMIT,
    );
    if (row!.entry.kind !== "message" || row!.entry.role !== "tool")
      throw new Error("tool message");
    expect(row!.entry.parts).toHaveLength(12);
    expect(row!.entry.parts[0]).toMatchObject({
      id: "c0",
      is_error: false,
      response: { __truncated: true, reason: "size" },
    });
  });

  it("writes nothing for an event type that is not a transcript entry or a metric", async () => {
    const runId = await seedRunWithSink(ctx, "@test/ingest-agent");
    const res = await postEvent(runId, buildEnvelope(runId, "acme.custom", { message: "x" }, 1));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, outcome: "persisted", sequence: 1 });
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.lastEventSequence).toBe(1);
    expect(await runTranscriptRows(runId)).toEqual([]);
  });
});

describe("POST /api/runs/:id/events — tool call count", () => {
  const AGENT = "@test/ingest-agent";
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "ingest@test.dev", orgSlug: "ingest-org" });
    await seedPackage({ orgId: ctx.orgId, id: AGENT, type: "agent" });
  });

  /** A run as its launch leaves it: nothing called yet. */
  async function launchedRun(toolCallCount: number | null = 0): Promise<string> {
    const runId = await seedRunWithSink(ctx, AGENT);
    await db.update(runs).set({ toolCallCount }).where(eq(runs.id, runId));
    return runId;
  }

  const call = (id: string, name = "read") => ({ type: "tool_call", id, name, arguments: {} });
  const assistant = (...parts: unknown[]) => ({ kind: "message", role: "assistant", parts });
  const entryEnvelope = (runId: string, sequence: number, entry: unknown) =>
    buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, { entry }, sequence);

  async function post(runId: string, envelope: Record<string, unknown>): Promise<string> {
    const res = await postEvent(runId, envelope);
    expect(res.status).toBe(200);
    return ((await res.json()) as { outcome: string }).outcome;
  }

  /** The count a reader of the run sees. */
  async function countOf(runId: string): Promise<unknown> {
    const res = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    return ((await res.json()) as { tool_call_count: unknown }).tool_call_count;
  }

  it("adds every call of an assistant message, and nothing for any other entry", async () => {
    const runId = await launchedRun();
    const entries = [
      { kind: "message", role: "user", parts: [{ type: "text", content: "Do the task" }] },
      assistant({ type: "text", content: "On it" }, call("c1"), call("c2", "bash")),
      {
        kind: "message",
        role: "tool",
        parts: [{ type: "tool_call_response", id: "c1", response: "ok", is_error: false }],
      },
      transcriptStep("log", "info", { message: "halfway" }),
      assistant(call("c3")),
      assistant({ type: "text", content: "Done" }),
    ];
    const seen: unknown[] = [];
    for (const [index, entry] of entries.entries()) {
      await post(runId, entryEnvelope(runId, index + 1, entry));
      seen.push(await countOf(runId));
    }
    expect(seen).toEqual([0, 2, 2, 2, 3, 3]);
  });

  it("counts a buffered message once it is drained", async () => {
    const runId = await launchedRun();
    expect(await post(runId, entryEnvelope(runId, 2, assistant(call("c2"))))).toBe("buffered");
    expect(await countOf(runId)).toBe(0);
    await post(runId, entryEnvelope(runId, 1, assistant(call("c1"))));
    expect(await countOf(runId)).toBe(2);
  });

  it("counts a replayed message once, under its own id or another", async () => {
    const runId = await launchedRun();
    const envelope = entryEnvelope(runId, 1, assistant(call("c1"), call("c2")));
    const body = JSON.stringify(envelope);
    const headers = signedHeaders(RUN_SECRET, body);
    for (let i = 0; i < 2; i++) {
      await app.request(`/api/runs/${runId}/events`, { method: "POST", headers, body });
    }
    await post(runId, envelope);
    expect(await countOf(runId)).toBe(2);
  });

  it("counts nothing of a rejected entry", async () => {
    const runId = await launchedRun();
    await post(runId, entryEnvelope(runId, 1, assistant(call("c1"), { type: "image" })));
    expect(await countOf(runId)).toBe(0);
  });

  it("counts nothing of an entry the database refuses", async () => {
    const runId = await launchedRun();
    await failTranscriptInsert("poison", "22P05");
    try {
      await post(runId, entryEnvelope(runId, 1, assistant(call("c1", "poison"))));
    } finally {
      await clearTranscriptFault();
    }
    expect(await countOf(runId)).toBe(0);
  });

  it("is 0 on a run refused at launch, not unknown", async () => {
    const runId = `run_${crypto.randomUUID()}`;
    await createFailedRun(
      { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
      runId,
      AGENT,
      { type: "user", id: ctx.user.id },
      "Package not found",
    );
    expect(await countOf(runId)).toBe(0);
  });

  it("stays not recorded on a run launched before the count existed", async () => {
    const runId = await launchedRun(null);
    await post(runId, entryEnvelope(runId, 1, assistant(call("c1"))));
    expect(await countOf(runId)).toBeNull();
  });
});

describe("POST /api/runs/:id/events/finalize — complete result persistence", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "finalize@test.dev", orgSlug: "finalize-org" });
    await seedPackage({ orgId: ctx.orgId, id: "@test/final-agent", type: "agent" });
  });

  it("writes output + checkpoint from the finalize body onto runs.result", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    const result = {
      checkpoint: { step: 3 },
      output: { answer: 42 },
      status: "success",
      durationMs: 1234,
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const res = await postFinalize(runId, result);
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.duration).toBe(1234);
    expect(row?.sinkClosedAt).not.toBeNull();

    const persisted = row?.result as { output?: unknown } | null;
    expect(persisted).not.toBeNull();
    expect(persisted?.output).toEqual({ answer: 42 });
  });

  it("persists the artifacts summary beside the run's success, and serves it", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    const artifacts = {
      status: "partial",
      published: 2,
      // Every failure code the runner's summary (`summarizeArtifacts`) produces.
      failed: [
        { name: "outputs/", code: "listing_truncated" },
        { name: "outputs/", code: "unsafe_name" },
        { name: "outputs/big.csv", code: "file_too_large" },
        { name: "outputs/n201.txt", code: "file_limit" },
      ],
    } satisfies RunArtifactsSummary;
    await finalizeHosted(runId, {
      output: { ok: true },
      usage: { input_tokens: 10, output_tokens: 5 },
      artifacts,
    });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.artifacts).toEqual(artifacts);

    // The run DTO exposes `artifacts` snake_case (field + inner keys).
    const dto = await getRunFull(
      ctx.orgId,
      [{ spaceId: ctx.defaultSpaceId, permissions: new Set() }],
      runId,
      null,
      undefined,
    );
    expect(dto?.artifacts).toEqual(artifacts);
  });

  // The `report` channel is gone. Finalize reports an ALREADY-FINISHED run, so
  // a 400 there is a lost run, not a validation win — the field must be ignored
  // whatever sends it (no 400, no `runs.result` row invented from it). The
  // sender that still would is a runner older than the platform, which the
  // image-trio tag rule refuses at boot except where it is blind: a floating
  // tag rebuilt on one side, a digest-pinned ref, a platform with no build
  // identity.
  it("strips an unknown top-level key from the finalize body", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");
    const res = await postFinalize(runId, {
      output: null,
      not_a_finalize_field: { anything: true },
      status: "success",
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.result).toBeNull();
  });

  // Regression (#run_300c5118): a cosmetic/non-essential field in the finalize
  // body must NEVER fail an already-completed run. Before the fix, a `log`
  // entry missing its `timestamp` (the built-in `log` tool over the
  // sidecar/MCP path) made the strict `RunResultSchema` reject the whole POST
  // with a 400, and the runner's HttpSink flipped a successful run to failed.
  // The schema now degrades malformed cosmetic fields instead of rejecting.
  it("tolerates malformed cosmetic fields — log without timestamp, degenerate cost", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: 10, output_tokens: 5 },
    });

    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 100,
      // log line with NO timestamp — the exact shape the sidecar path emitted.
      logs: [{ level: "info", message: "done" }],
      usage: { input_tokens: 7, output_tokens: 2 },
      // a present-but-malformed cost degrades to "absent" rather than 400.
      cost: -1,
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.error).toBeNull();
    expect(row?.sinkClosedAt).not.toBeNull();
  });

  // A failed run has already failed: a malformed `usage` on it degrades to
  // absent — keeping the side-channel snapshot (B2) — or the 400 would leave
  // it `running` until the watchdog.
  it("tolerates a degenerate usage on a non-success finalize", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: 7, output_tokens: 2 },
    });

    const res = await postFinalize(runId, {
      status: "failed",
      error: { message: "boom" },
      usage: { input_tokens: "lots", output_tokens: -3 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.sinkClosedAt).not.toBeNull();
    expect(row?.tokenUsage).toEqual({ input_tokens: 7, output_tokens: 2 });
  });

  // ...but a success is only a success with valid usage: degenerate usage
  // there is the same 400 as none at all.
  it("rejects a success finalize whose usage is degenerate", async () => {
    for (const usage of [{ input_tokens: "lots" }, { input_tokens: 12.5, output_tokens: 3 }]) {
      const runId = await seedRunWithSink(ctx, "@test/final-agent");

      const res = await postFinalize(runId, { status: "success", output: { ok: true }, usage });
      expect({ usage, status: res.status }).toEqual({ usage, status: 400 });

      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.status).toBe("running");
    }
  });

  // The metric broadcaster keeps a per-run throttle entry in module memory.
  // It used to be released from inside `finalizeRunImpl`, so any throw in the
  // post-CAS side effects leaked the entry for the lifetime of the process.
  // The release now lives in `finalizeRun`'s `finally`, which covers every
  // exit — including the idempotent "sink already closed" early return.
  it("releases the metric throttle entry on every finalize exit", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: 10, output_tokens: 5 },
    });
    const baseline = activeRunMetricThrottleCount();

    scheduleRunMetricBroadcast(runId);
    expect(activeRunMetricThrottleCount()).toBe(baseline + 1);

    const run = await getRunSinkContext(runId);
    const result: TerminalRunResult = { ...emptyRunResult(), status: "success" };
    await finalizeRun({ run: run!, result });
    expect(activeRunMetricThrottleCount()).toBe(baseline);

    // Second finalize takes the idempotent branch (sink already closed) and
    // must still release an entry created in between.
    scheduleRunMetricBroadcast(runId);
    expect(activeRunMetricThrottleCount()).toBe(baseline + 1);
    const reread = await getRunSinkContext(runId);
    await finalizeRun({ run: reread!, result });
    expect(activeRunMetricThrottleCount()).toBe(baseline);
  });

  it("strips unknown keys from finalize usage before the runs.tokenUsage write", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", { tokenUsage: null });

    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 10,
      usage: { input_tokens: 12, output_tokens: 3, vendor_specific: { huge: "blob" } },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    // Only the canonical TokenUsage fields land on the column.
    expect(row?.tokenUsage).toEqual({ input_tokens: 12, output_tokens: 3 });
  });

  it("drops malformed tier bands but keeps a success and its counters", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", { tokenUsage: null });
    const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const res = await postFinalize(runId, {
        status: "success",
        output: { ok: true },
        usage: {
          input_tokens: 12,
          output_tokens: 3,
          tiers: [{ input_tokens_above: 1, input_tokens: -1 }],
        },
      });
      expect(res.status).toBe(200);

      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      expect(row?.status).toBe("success");
      expect(row?.tokenUsage).toEqual({ input_tokens: 12, output_tokens: 3 });
      expect(
        warnSpy.mock.calls.filter(([message]) => message.includes("tier bands dropped")),
      ).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // B2 preservation semantics: a NON-success terminal that carries no
  // runner-posted usage must keep the cumulative snapshot the
  // `appstrate.metric` side-channel wrote during the run — done atomically
  // in SQL (COALESCE in the CAS UPDATE), so a metric event racing the
  // finalize can never be clobbered by a stale JS read (review S-9).
  it("preserves the last-known metric snapshot on a non-success finalize without usage", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: 50, output_tokens: 25 },
    });

    const run = await getRunSinkContext(runId);
    expect(run).not.toBeNull();
    const result: TerminalRunResult = { ...emptyRunResult(), status: "failed" };
    result.error = { message: "container crashed", code: "crash" };
    // No result.usage at all — the watchdog-kill / crash shape.

    await finalizeRun({ run: run!, result });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.sinkClosedAt).not.toBeNull();
    // The side-channel snapshot survives — never masked by zeros.
    expect(row?.tokenUsage).toEqual({ input_tokens: 50, output_tokens: 25 });
  });

  it("zero-fills a non-success finalize when NO usage was ever recorded", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", { tokenUsage: null });

    const run = await getRunSinkContext(runId);
    expect(run).not.toBeNull();
    const result: TerminalRunResult = { ...emptyRunResult(), status: "failed" };
    result.error = { message: "died at boot", code: "crash" };

    await finalizeRun({ run: run!, result });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.tokenUsage).toEqual({ input_tokens: 0, output_tokens: 0 });
  });

  it("does not throw on a corrupt tokenUsage JSONB during a non-success finalize", async () => {
    // readLastKnownUsage's tolerant Zod boundary: a corrupt column value
    // degrades to null for the ledger fallback, and the finalize still
    // closes the run — never a crash mid-terminal-transition.
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: "corrupt" } as unknown as Record<string, number>,
    });

    const run = await getRunSinkContext(runId);
    expect(run).not.toBeNull();
    const result: TerminalRunResult = { ...emptyRunResult(), status: "failed" };
    result.error = { message: "boom", code: "crash" };

    await finalizeRun({ run: run!, result });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.sinkClosedAt).not.toBeNull();
  });

  // Zod boundary on `runs.result` (runResultSchema, 512 KiB cap): an
  // over-cap payload degrades to `result: null` + a warn log — it must
  // never fail the terminal transition of an already-completed run.
  it("drops an oversized result payload without failing the finalize", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    const res = await postFinalize(runId, {
      status: "success",
      output: { blob: "x".repeat(600 * 1024) },
      durationMs: 5,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.sinkClosedAt).not.toBeNull();
    expect(row?.result).toBeNull();
  });

  it("idempotent — once the sink is closed, further finalize POSTs reject with 410", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    const first = {
      status: "success",
      output: { v: 1 },
      durationMs: 10,
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const second = {
      status: "success",
      output: { v: 2 },
      durationMs: 20,
      usage: { input_tokens: 20, output_tokens: 10 },
    };

    const a = await postFinalize(runId, first);
    expect(a.status).toBe(200);

    // First write closed the sink (`sink_closed_at` now set). The
    // `assertSinkOpen` middleware rejects subsequent POSTs with 410 Gone —
    // the contract that keeps platform synthesis and container-posted
    // finalize from racing each other on live runs.
    const b = await postFinalize(runId, second);
    expect(b.status).toBe(410);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    const persisted = row?.result as { output?: { v: number } } | null;
    // First write wins.
    expect(persisted?.output?.v).toBe(1);
    expect(row?.duration).toBe(10);
  });

  it("finalize after cancel is a no-op (sink already closed by the cancel route)", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      status: "cancelled",
      sinkClosedAt: new Date(),
    });

    const res = await postFinalize(runId, { status: "success", output: { late: true } });
    // The route returns 410 gone when the sink is closed.
    expect(res.status).toBe(410);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("cancelled");
    expect(row?.result).toBeNull();
  });

  // ---------------------------------------------------------------------
  // Authoritative usage in the finalize body — closes the race window
  // where the side-channel `appstrate.metric` POST landed AFTER the
  // finalize POST, leading `runHadZeroTokens` to read a stale (zero)
  // `runs.tokenUsage` and flip a healthy run to "failed: could not
  // reach the LLM API". The runner now ships `usage` in the finalize
  // body and the platform reads it preferentially.
  // ---------------------------------------------------------------------
  it("uses result.usage as the authoritative zero-tokens signal (success path)", async () => {
    // DB column starts empty — proves the body, not the column, drives
    // the heuristic. A pre-fix run would have flipped to failed here.
    const runId = await seedRunWithSink(ctx, "@test/final-agent", { tokenUsage: null });

    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 100,
      usage: { input_tokens: 1234, output_tokens: 56 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.error).toBeNull();
    // Finalize also persists usage from the body so the column reflects
    // truth even when the metric event was dropped (process exit, network).
    expect(row?.tokenUsage).toMatchObject({ input_tokens: 1234, output_tokens: 56 });
  });

  it("flips to failed with LLM-unreachable when result.usage reports zero tokens", async () => {
    // Seed the column with a non-zero count to prove the body wins —
    // an authoritative `usage: {0, 0}` from the runner overrides any
    // late-arriving metric events that previously updated the column.
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: 999, output_tokens: 999 },
    });

    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 100,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/could not reach the LLM API/);
    // Body wins on persistence too — the column ends at zero.
    expect(row?.tokenUsage).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });

  // The platform infers no part of the outcome: a success without `usage`
  // and a body without `status` are 400s, and the run stays open for a
  // corrected finalize (or the watchdog).
  it("rejects a success finalize without usage and leaves the run open", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: 50, output_tokens: 25 },
    });

    const res = await postFinalize(runId, { status: "success", output: { ok: true } });
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { errors?: { field?: string }[] };
    expect(JSON.stringify(problem.errors)).toContain("usage");

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("running");
    expect(row?.sinkClosedAt).toBeNull();
  });

  it("rejects a finalize without status instead of inferring it from error", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    const res = await postFinalize(runId, { error: { message: "boom" } });
    expect(res.status).toBe(400);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("running");
    expect(row?.sinkClosedAt).toBeNull();
  });

  // ---------------------------------------------------------------------
  // Authoritative runner status (issue: run_fd977eb6). Terminal
  // success/failure is the RUNNER's call — `PiRunner.run()` inspects the
  // settled session and stamps `status`/`error` (see runner-pi's bridge
  // `getTerminalError()`). The platform TRUSTS that status and must NOT
  // re-derive it from the run's `error` steps. The old
  // server-side "adapter-error backstop" (#427) did that archaeology and
  // produced false positives: it failed runs whose agent recovered from a
  // transient mid-loop error and finished without structured output (which
  // legitimately leaves `output === null`). These tests pin that the trail
  // never flips a runner-declared `success`.
  // ---------------------------------------------------------------------
  it("trusts a runner-declared failure (status=failed) over inference", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    const res = await postFinalize(runId, {
      status: "failed",
      error: { code: "adapter_error", message: "Codex error: server_error" },
      durationMs: 100,
      usage: { input_tokens: 5_000, output_tokens: 1_423 },
      // No `output` — the agent's final turn ended in an error.
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/server_error/);
  });

  it("classifies a model-call failure once, at finalize, and serves it as model_error", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    const res = await postFinalize(runId, {
      status: "failed",
      error: {
        code: "adapter_error",
        message: '429 {"error":{"type":"rate_limit_error","message":"Too many requests"}}',
      },
      durationMs: 100,
      usage: { input_tokens: 5, output_tokens: 1 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    // `error` keeps the provider's text verbatim; the reader branches on the classification.
    expect(row?.error).toStartWith("429 {");
    expect(row?.modelErrorCategory).toBe("rate_limited");
    expect(row?.modelErrorStatus).toBe(429);
    expect(row?.modelErrorMessage).toBe("Too many requests");

    const read = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(((await read.json()) as { model_error: unknown }).model_error).toEqual({
      category: "rate_limited",
      retryable: true,
      status: 429,
      message: "Too many requests",
    });
  });

  it("serves the terminal provider reason without reading advisory logs", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");
    const res = await postFinalize(runId, {
      status: "failed",
      durationMs: 10,
      error: {
        code: "adapter_error",
        message:
          '400 {"error":{"message":"Version refusée","details":{"error_code":"claude_code_version_too_old"}}}',
        context: { error_category: "invalid_request" },
      },
      usage: { input_tokens: 1, output_tokens: 0 },
    });
    expect(res.status).toBe(200);
    const read = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
    expect(await read.json()).toMatchObject({
      model_error: { category: "invalid_request", reason: "runtime_version_too_old" },
    });
  });

  it("persists the runner's category independently of provider prose and ignores future category values", async () => {
    for (const [reported, expected] of [
      ["credential_unavailable", "credential_unavailable"],
      ["future_category", "unknown"],
    ]) {
      const runId = await seedRunWithSink(ctx, "@test/final-agent");
      const res = await postFinalize(runId, {
        status: "failed",
        error: {
          code: "adapter_error",
          message: "Service momentanément inaccessible",
          context: { error_category: reported, external_extension: 7 },
        },
        usage: { input_tokens: 5, output_tokens: 1 },
      });
      expect(res.status).toBe(200);
      const read = await app.request(`/api/runs/${runId}`, { headers: authHeaders(ctx) });
      expect(await read.json()).toMatchObject({ model_error: { category: expected } });
    }
  });

  it("classifies nothing on a failure that is not a model call", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    // A provider-shaped text without the runner's `adapter_error` code is not read.
    const res = await postFinalize(runId, {
      status: "failed",
      error: { code: "timeout", message: '429 {"error":{"message":"looks like a refusal"}}' },
      durationMs: 100,
      usage: { input_tokens: 5, output_tokens: 1 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.modelErrorCategory).toBeNull();
    expect(row?.modelErrorStatus).toBeNull();
    expect(row?.modelErrorMessage).toBeNull();
  });

  it("preserves success when output is null and no error is declared", async () => {
    // An agent that legitimately has no output schema (a side-effect run)
    // finalizes with output=null and status=success. The platform must not
    // invent a failure.
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
      // No `output`, no `error`.
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.error).toBeNull();
  });

  it("does NOT flip success → failed from an adapter_error trail when the runner recovered", async () => {
    // Regression for run_fd977eb6 — a transient OpenAI 5xx `server_error`
    // left an `adapter_error` row, but the agent recovered, finished its
    // work, and the runner declared `status: success` (output null because
    // it produced no structured output). The trail must NOT override that.
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    await db.insert(transcriptEntries).values({
      runId,
      orgId: ctx.orgId,
      turnId: runId,
      kind: "step",
      entry: transcriptStep("error", "error", {
        message: 'Codex error: {"error":{"type":"server_error","code":"server_error"}}',
        code: "adapter_error",
      }),
    });

    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 5_000, output_tokens: 1_423 },
      // No `output` — a side-effect run; runner already declared success.
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.error).toBeNull();
  });

  // ---------------------------------------------------------------------
  // Authoritative cost in the finalize body — closes the second race
  // window. The runtime emits `appstrate.metric` as fire-and-forget
  // POST and `process.exit(0)` immediately after finalize returns; if
  // the metric POST is aborted mid-flight we used to lose the runner-
  // source `llm_usage` ledger row entirely. Now finalize synthesises
  // the row from `result.cost` whenever the runner ledger is empty.
  // ---------------------------------------------------------------------
  it("synthesises a runner ledger row from result.cost when metric never landed", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    // No metric events posted — simulate `process.exit(0)` aborting the
    // fire-and-forget POST. Finalize MUST still attribute the cost.
    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 100,
      usage: { input_tokens: 200, output_tokens: 100 },
      cost: 0.0042,
    });
    expect(res.status).toBe(200);

    // The finalize fallback writes the single runner row when the
    // metric event never arrived.
    const ledger = await db
      .select()
      .from(llmUsage)
      .where(and(eq(llmUsage.runId, runId), eq(llmUsage.source, "runner")));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.costUsd).toBeCloseTo(0.0042, 5);
    expect(ledger[0]!.inputTokens).toBe(200);
    expect(ledger[0]!.outputTokens).toBe(100);

    // runs.cost reflects the synthesised row.
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.cost).toBeCloseTo(0.0042, 5);
  });

  it("does NOT duplicate the runner ledger row when a metric event already landed", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    // Metric arrives first — the platform persists the single
    // runner-source row.
    const ev = buildEnvelope(
      runId,
      "appstrate.metric",
      {
        usage: { input_tokens: 200, output_tokens: 100 },
        cost: 0.0042,
        timestamp: Date.now(),
      },
      1,
    );
    expect((await postEvent(runId, ev)).status).toBe(200);

    // Finalize ships the same `cost` in the body. The partial unique
    // index on `(run_id) WHERE source='runner'` guarantees a single
    // runner row regardless of which writer raced first.
    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 100,
      usage: { input_tokens: 200, output_tokens: 100 },
      cost: 0.0042,
    });
    expect(res.status).toBe(200);

    const ledger = await db
      .select()
      .from(llmUsage)
      .where(and(eq(llmUsage.runId, runId), eq(llmUsage.source, "runner")));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.costUsd).toBeCloseTo(0.0042, 5);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.cost).toBeCloseTo(0.0042, 5);
  });

  it("pins a zero-COST terminal snapshot that still consumed tokens", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: 100, output_tokens: 50 },
    });

    // A run that bridge-emitted `cost: 0` (free model, no catalog rate) still
    // consumed tokens. The terminal ledger barrier makes that snapshot durable
    // BEFORE the CAS settles the run — the row can no longer be written
    // afterwards, so "write it later" is not an option. The monotonic upsert's
    // second level (equal cost, higher token total) is what keeps a zero-cost
    // model's token columns advancing.
    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
      cost: 0,
    });
    expect(res.status).toBe(200);

    const ledger = await db
      .select()
      .from(llmUsage)
      .where(and(eq(llmUsage.runId, runId), eq(llmUsage.source, "runner")));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.costUsd).toBe(0);
    expect(ledger[0]!.inputTokens).toBe(100);
    expect(ledger[0]!.outputTokens).toBe(50);
  });

  it("mints no ledger row for a run that consumed nothing at all", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    // Zero tokens AND no reported cost — there is no accounting fact to pin,
    // so the barrier writes nothing. (The zero-token liveness heuristic turns
    // this into a failed run; that is asserted elsewhere.)
    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 100,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(res.status).toBe(200);

    const ledger = await db
      .select()
      .from(llmUsage)
      .where(and(eq(llmUsage.runId, runId), eq(llmUsage.source, "runner")));
    expect(ledger).toHaveLength(0);
  });

  // Cost-ledger end-to-end regression: before the llm_usage unification,
  // runs.cost was overwritten with null at finalize for platform runs
  // because aggregateRunCost only summed the proxy tables. Now finalize
  // reads the unified ledger, which includes the single runner-source
  // row written by the sink on the `appstrate.metric` event.
  it("accumulates runner-source cost into runs.cost at finalize", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent");

    // Emit one metric event with the runner's final cost + usage.
    const ev = buildEnvelope(
      runId,
      "appstrate.metric",
      {
        usage: { input_tokens: 300, output_tokens: 125 },
        cost: 0.003,
        timestamp: Date.now(),
      },
      1,
    );
    expect((await postEvent(runId, ev)).status).toBe(200);

    // Single runner-source ledger row.
    const ledger = await db
      .select()
      .from(llmUsage)
      .where(and(eq(llmUsage.runId, runId), eq(llmUsage.source, "runner")));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.costUsd).toBeCloseTo(0.003, 5);

    // Finalize caches the aggregate into runs.cost.
    const res = await postFinalize(runId, {
      status: "success",
      output: { ok: true },
      durationMs: 100,
      usage: { input_tokens: 300, output_tokens: 125 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.cost).toBeCloseTo(0.003, 5);
    expect(row?.tokenUsage).toMatchObject({ input_tokens: 300, output_tokens: 125 });
  });

  // ---------------------------------------------------------------------
  // Killed-run usage preservation — a run that dies without posting a
  // terminal `result.usage` (watchdog kill, container crash, runner-declared
  // failure with no billing block) must NOT have its recorded spend erased
  // at finalize. The per-call usage already flowed through the platform
  // during the run (`appstrate.metric` → runner ledger row + the
  // `runs.tokenUsage` snapshot); the "absent usage = explicit zero" rule
  // only applies to success terminals, where it feeds the zero-token
  // liveness heuristic. Pre-fix, the zero-token terminal path overwrote
  // the snapshot with `{0, 0}` on every kill path.
  // ---------------------------------------------------------------------
  it("preserves last-known metric usage and ledger cost when a failed finalize carries no usage", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", { tokenUsage: null });

    // Live metric event during the run — writes the runner-source ledger
    // row AND the runs.tokenUsage running-total snapshot.
    const ev = buildEnvelope(
      runId,
      "appstrate.metric",
      {
        usage: { input_tokens: 300, output_tokens: 125 },
        cost: 0.003,
        timestamp: Date.now(),
      },
      1,
    );
    expect((await postEvent(runId, ev)).status).toBe(200);

    // Runner dies mid-flight: the terminal POST carries a failure and no
    // usage/cost fields (the billing block is assembled last).
    const res = await postFinalize(runId, {
      status: "failed",
      error: { message: "container killed" },
      durationMs: 100,
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    // Snapshot preserved — not masked by a zero-token terminal write.
    expect(row?.tokenUsage).toMatchObject({ input_tokens: 300, output_tokens: 125 });
    // Cost captured from the ledger row the metric event wrote.
    expect(row?.cost).toBeCloseTo(0.003, 5);

    // Exactly one runner-source ledger row — preservation writes nothing,
    // so there is no double count.
    const ledger = await db
      .select()
      .from(llmUsage)
      .where(and(eq(llmUsage.runId, runId), eq(llmUsage.source, "runner")));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.costUsd).toBeCloseTo(0.003, 5);
    expect(ledger[0]!.inputTokens).toBe(300);
    expect(ledger[0]!.outputTokens).toBe(125);
  });

  it("captures usage and cost for a watchdog-style kill (service-level finalize without result.usage)", async () => {
    const runId = await seedRunWithSink(ctx, "@test/final-agent", { tokenUsage: null });

    const ev = buildEnvelope(
      runId,
      "appstrate.metric",
      {
        usage: { input_tokens: 450, output_tokens: 60 },
        cost: 0.0071,
        timestamp: Date.now(),
      },
      1,
    );
    expect((await postEvent(runId, ev)).status).toBe(200);

    // A bare failed RunResult, with NO usage reconstruction: finalizeRun
    // itself must fall back to the metric snapshot.
    const run = await getRunSinkContext(runId);
    expect(run).not.toBeNull();
    const result: TerminalRunResult = { ...emptyRunResult(), status: "failed" };
    result.error = { message: "Runner stopped reporting — no heartbeat for 60s." };
    await finalizeRun({ run: run!, result });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.tokenUsage).toMatchObject({ input_tokens: 450, output_tokens: 60 });
    expect(row?.cost).toBeCloseTo(0.0071, 5);
  });

  it("terminal result.usage stays authoritative on a failed finalize — preservation only fills absence", async () => {
    // Guard direction: when the dying runner DID post terminal usage with
    // its failure, the body wins over the column snapshot exactly as on the
    // success path — the fallback never overrides an explicit value.
    const runId = await seedRunWithSink(ctx, "@test/final-agent", {
      tokenUsage: { input_tokens: 999, output_tokens: 999 },
    });

    const res = await postFinalize(runId, {
      status: "failed",
      error: { message: "adapter blew up after the last turn" },
      durationMs: 100,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.tokenUsage).toMatchObject({ input_tokens: 10, output_tokens: 5 });
  });

  // -------------------------------------------------------------------
  // Terminal pricing-provenance cache (`runs.cost_pricing_status`) —
  // written next to `runs.cost`, over the SAME ledger rows, as the WORST
  // verdict among them. A run can mix per-call proxy rows with its one
  // cumulative runner row, and a single unpriced call is enough to make the
  // cached total an undercount.
  // -------------------------------------------------------------------
  describe("terminal pricing-provenance cache", () => {
    /** One per-call proxy row on the run, with an explicit verdict. */
    async function seedProxyRow(runId: string, pricingStatus: TokenPricingStatus, costUsd: number) {
      await recordLlmUsage({
        source: "proxy",
        orgId: ctx.orgId,
        runId,
        credentialSource: "system",
        inputTokens: 10,
        outputTokens: 10,
        costUsd,
        pricingStatus,
        requestId: `req_${crypto.randomUUID()}`,
      });
    }

    async function finalizeAndRead(runId: string) {
      await finalizeHosted(runId, {
        output: { ok: true },
        durationMs: 100,
        usage: { input_tokens: 100, output_tokens: 50 },
        cost: 0.002,
      });
      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      return row;
    }

    it("mixed rows: one `unpriced` runner row poisons an otherwise `priced` run", async () => {
      const runId = await seedRunWithSink(ctx, "@test/final-agent", {
        modelSource: "org",
        modelCost: null, // the model resolved no rates → runner row is `unpriced`
      });
      await seedProxyRow(runId, "priced", 0.01);

      const row = await finalizeAndRead(runId);
      expect(row?.costPricingStatus).toBe("unpriced");
      // The cached cost still sums both rows — the status qualifies it, it does
      // not replace it. The runner row contributes exactly 0: its cost is the
      // platform's own product of `runs.model_cost` × tokens, and there are no
      // rates, so the `$0.002` the container reported is not summed in. That
      // zero and this `unpriced` verdict are now the same fact, which is the
      // point — a total the platform cannot price says so instead of quietly
      // adopting the container's figure.
      expect(row?.cost).toBeCloseTo(0.01, 5);
    });

    it("mixed rows: `partial` wins over `priced` but loses to `unpriced`", async () => {
      const runId = await seedRunWithSink(ctx, "@test/final-agent", {
        modelSource: "system",
        modelCost: { input: 3, output: 15 },
      });
      await seedProxyRow(runId, "priced", 0.01);
      await seedProxyRow(runId, "partial", 0.01);

      expect((await finalizeAndRead(runId))?.costPricingStatus).toBe("partial");
    });

    it("every row priced → `priced`", async () => {
      const runId = await seedRunWithSink(ctx, "@test/final-agent", {
        modelSource: "org",
        modelCost: { input: 3, output: 15, cacheRead: 0.3 },
      });
      await seedProxyRow(runId, "priced", 0.01);

      expect((await finalizeAndRead(runId))?.costPricingStatus).toBe("priced");
    });

    it("a run whose rows carry no verdict stays NULL — never coerced to `priced`", async () => {
      // Remote-origin shape: `model_source` NULL ⟹ the runner row carries no
      // platform verdict, and there is nothing else on the ledger.
      const runId = await seedRunWithSink(ctx, "@test/final-agent", {
        modelSource: null,
        modelCost: null,
      });

      const row = await finalizeAndRead(runId);
      expect(row?.costPricingStatus).toBeNull();
      expect(row?.cost).toBeCloseTo(0.002, 5);
    });
  });
});

// ---------------------------------------------------------------------------
// Terminal broadcast contract — what a subscriber is told of the end of a run.
// ---------------------------------------------------------------------------
describe("finalizeRun — terminal broadcast params", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    resetModules();
    ctx = await createTestContext({ email: "hook@test.dev", orgSlug: "hook-org" });
    await seedPackage({ orgId: ctx.orgId, id: "@test/hook-agent", type: "agent" });
  });

  afterAll(async () => {
    // Don't leak the spy module into sibling test files — and leave the
    // registry as the preload populated it, not empty.
    await restoreDiscoveredModules();
  });

  async function captureTerminalParams(): Promise<{
    captured: () => RunStatusChangeParams | null;
  }> {
    let last: RunStatusChangeParams | null = null;
    const mod: AppstrateModule = {
      manifest: { id: "terminal-spy", name: "Terminal Spy", version: "1.0.0" },
      async init() {},
      events: {
        onRunStatusChange: (params) => {
          if (params.status !== "started") last = params;
        },
      },
    };
    await loadModulesFromInstances([mod], {
      redisUrl: null,
      appUrl: "http://localhost:3000",
      getSendMail: async () => async () => {},
      getOrgOwnerEmails: async () => [],
      getOrgMembers: async () => [],
      getOrgName: async () => null,
      getAccountLocale: async () => "fr",
      services: {} as never,
    });
    return { captured: () => last };
  }

  it("tells a subscriber which run ended, how, and how long it took", async () => {
    const { captured } = await captureTerminalParams();
    const runId = await seedRunWithSink(ctx, "@test/hook-agent", { modelSource: "system" });
    await finalizeHosted(runId, {
      output: { ok: true },
      durationMs: 100,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(captured()).toMatchObject({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      runId,
      packageId: "@test/hook-agent",
      status: "success",
      packageEphemeral: false,
      duration: 100,
    });
  });

  it("gives a subscriber the questions a run ended on, and not its result", async () => {
    const { captured } = await captureTerminalParams();
    const runId = await seedRunWithSink(ctx, "@test/hook-agent", { modelSource: "system" });
    const asked = { question: "Quel pays ?", choices: [{ label: "France" }, { label: "Canada" }] };
    await appendTranscriptEntry(ctx, { runId }, askedCall("call_1", asked));
    await finalizeHosted(runId, {
      status: "input_required",
      output: { ok: true },
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(captured()).toMatchObject({ runId, status: "input_required" });
    expect(captured()!.extra).toEqual({ questions: [asked] });
  });
});

// ---------------------------------------------------------------------------
// Liveness bumps — ingestion + /sink/extend + /events/heartbeat feed the
// same `last_heartbeat_at` column the stall watchdog reads. If any of
// these stops updating the column the runner's proof-of-life is
// invisible to the watchdog and a healthy run gets murdered as "stalled".
// ---------------------------------------------------------------------------
describe("runs liveness — unified last_heartbeat_at bumps", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "beat@test.dev", orgSlug: "beat-org" });
    await seedPackage({ orgId: ctx.orgId, id: "@test/beat-agent", type: "agent" });
  });

  async function readHeartbeatMs(runId: string): Promise<number> {
    const [row] = await db
      .select({ lastHeartbeatAt: runs.lastHeartbeatAt })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    return row!.lastHeartbeatAt.getTime();
  }

  it("event ingestion bumps last_heartbeat_at to the write-time timestamp", async () => {
    // Seed with an old heartbeat so any future timestamp is a clear win.
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db.insert(runs).values({
      id: runId,
      packageId: "@test/beat-agent",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "running",
      runOrigin: "remote",
      sinkSecretEncrypted: (await import("@appstrate/connect")).encrypt(RUN_SECRET),
      sinkExpiresAt: new Date(Date.now() + 3600_000),
      startedAt: new Date(),
      lastHeartbeatAt: new Date(Date.now() - 5 * 60_000), // 5 min ago
      tokenUsage: { input_tokens: 100, output_tokens: 50 } as unknown as Record<string, number>,
    });

    const before = await readHeartbeatMs(runId);

    // Fire an event — implicit heartbeat.
    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("alive"), 1);
    const res = await postEvent(runId, envelope);
    expect(res.status).toBe(200);

    const after = await readHeartbeatMs(runId);
    expect(after).toBeGreaterThan(before);
  });

  it("POST /events/heartbeat is HMAC-authed and bumps last_heartbeat_at without advancing sequence", async () => {
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db.insert(runs).values({
      id: runId,
      packageId: "@test/beat-agent",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "running",
      runOrigin: "remote",
      sinkSecretEncrypted: (await import("@appstrate/connect")).encrypt(RUN_SECRET),
      sinkExpiresAt: new Date(Date.now() + 3600_000),
      startedAt: new Date(),
      lastHeartbeatAt: new Date(Date.now() - 5 * 60_000),
      tokenUsage: { input_tokens: 100, output_tokens: 50 } as unknown as Record<string, number>,
    });

    const before = await readHeartbeatMs(runId);
    const [rowBefore] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);

    // Non-empty JSON body — Hono/undici drop a truly empty body on fetch,
    // making the HMAC-signed bytes differ between client and server.
    // The route ignores the payload, so any valid JSON works.
    const body = "{}";
    const res = await app.request(`/api/runs/${runId}/events/heartbeat`, {
      method: "POST",
      headers: signedHeaders(RUN_SECRET, body),
      body,
    });
    expect(res.status).toBe(200);

    const after = await readHeartbeatMs(runId);
    const [rowAfter] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);

    expect(after).toBeGreaterThan(before);
    // Sequence counter untouched — heartbeat is out-of-band from the
    // event stream on purpose (no log row, no ordering semantics).
    expect(rowAfter?.lastEventSequence).toBe(rowBefore?.lastEventSequence);
  });

  it("heartbeat without a valid signature is rejected (same auth surface as events)", async () => {
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db.insert(runs).values({
      id: runId,
      packageId: "@test/beat-agent",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "running",
      runOrigin: "remote",
      sinkSecretEncrypted: (await import("@appstrate/connect")).encrypt(RUN_SECRET),
      sinkExpiresAt: new Date(Date.now() + 3600_000),
      startedAt: new Date(),
      tokenUsage: { input_tokens: 100, output_tokens: 50 } as unknown as Record<string, number>,
    });

    // Signed with the wrong secret — middleware must reject. An attacker
    // who could spoof heartbeats would keep dead runs alive forever.
    const body = "{}";
    const res = await app.request(`/api/runs/${runId}/events/heartbeat`, {
      method: "POST",
      headers: signedHeaders("z".repeat(43), body),
      body,
    });
    expect(res.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Remote-origin `run.started` timing (finding #26). Remote runs no longer
// emit `started` at row-insert time (run-creation.ts) — that fired before
// the DB transitioned and never fired again when it actually happened.
// The `onRunStatusChange { status: "started" }` event now fires from
// `persistEventAndAdvance` at the moment the row flips pending → running
// (first ingested event). Platform-origin runs still emit from
// `executeAgentInBackground` and must NOT double-emit here.
// ---------------------------------------------------------------------------
describe("remote run.started — emitted at first event, not at row insert", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    resetModules();
    ctx = await createTestContext({ email: "started@test.dev", orgSlug: "started-org" });
    await seedPackage({ orgId: ctx.orgId, id: "@test/started-agent", type: "agent" });
  });

  afterAll(async () => {
    // Leave the registry as the preload populated it, not empty.
    await restoreDiscoveredModules();
  });

  async function captureStartedEvents(): Promise<{
    started: () => RunStatusChangeParams[];
  }> {
    const seen: RunStatusChangeParams[] = [];
    const mod: AppstrateModule = {
      manifest: { id: "started-spy", name: "Started Spy", version: "1.0.0" },
      async init() {},
      events: {
        onRunStatusChange: async (params) => {
          if (params.status === "started") seen.push(params);
        },
      },
    };
    await loadModulesFromInstances([mod], {
      redisUrl: null,
      appUrl: "http://localhost:3000",
      getSendMail: async () => async () => {},
      getOrgOwnerEmails: async () => [],
      getOrgMembers: async () => [],
      getOrgName: async () => null,
      getAccountLocale: async () => "fr",
      services: {} as never,
    });
    return { started: () => seen };
  }

  /**
   * Wait until `started()` has observed at least `n` events.
   *
   * `emitEvent` is fire-and-forget, so a single `setTimeout(0)` tick is NOT a
   * guarantee that the async listener chain has run — it only happened to work.
   * Poll instead, bounded by an attempt count so a slow box cannot flake.
   */
  async function waitForStarted(
    started: () => RunStatusChangeParams[],
    n: number,
    attempts = 100,
  ): Promise<RunStatusChangeParams[]> {
    for (let i = 0; i < attempts && started().length < n; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return started();
  }

  /**
   * Give any pending emit a bounded chance to land, then return what was seen.
   * Used for NEGATIVE assertions — polling cannot prove a negative, so this
   * makes the "nothing was emitted" claim rest on a real settle window rather
   * than on one macrotask tick.
   */
  async function settleStarted(
    started: () => RunStatusChangeParams[],
  ): Promise<RunStatusChangeParams[]> {
    await new Promise((r) => setTimeout(r, 150));
    return started();
  }

  async function seedPendingRemoteRun(
    extra: Partial<typeof runs.$inferInsert> = {},
  ): Promise<string> {
    const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    await db.insert(runs).values({
      id: runId,
      packageId: "@test/started-agent",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      status: "pending",
      runOrigin: "remote",
      sinkSecretEncrypted: encrypt(RUN_SECRET),
      sinkExpiresAt: new Date(Date.now() + 3600_000),
      startedAt: new Date(),
      tokenUsage: { input_tokens: 100, output_tokens: 50 } as unknown as Record<string, number>,
      ...extra,
    });
    return runId;
  }

  async function firstEvent(runId: string): Promise<void> {
    const res = await postEvent(
      runId,
      buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("first"), 1),
    );
    expect(res.status).toBe(200);
  }

  it("carries the integrations the run recorded starting without", async () => {
    const { started } = await captureStartedEvents();
    const integrationsUnbound = [
      { integrationId: "@acme/slack", code: "not_connected" as const },
      {
        integrationId: "@acme/notion",
        code: "integration_unbound" as const,
        source: "member_pin" as const,
      },
    ];
    const runId = await seedPendingRemoteRun({ integrationsUnbound });

    await firstEvent(runId);

    const [event] = await waitForStarted(started, 1);
    expect(event!.integrationsUnbound).toEqual(integrationsUnbound);
  });

  it("emits run.started within the first event's request, so a finalize right after cannot overtake it", async () => {
    const statuses: string[] = [];
    const mod: AppstrateModule = {
      manifest: { id: "order-spy", name: "Order Spy", version: "1.0.0" },
      async init() {},
      events: {
        onRunStatusChange: async (params) => {
          statuses.push(params.status);
        },
      },
    };
    await loadModulesFromInstances([mod], {
      redisUrl: null,
      appUrl: "http://localhost:3000",
      getSendMail: async () => async () => {},
      getOrgOwnerEmails: async () => [],
      getOrgMembers: async () => [],
      getOrgName: async () => null,
      getAccountLocale: async () => "fr",
      services: {} as never,
    });
    const runId = await seedPendingRemoteRun({
      integrationsUnbound: [{ integrationId: "@acme/slack", code: "not_connected" }],
    });

    await firstEvent(runId);
    // No polling: the emit is not deferred behind a read of its own.
    expect(statuses).toEqual(["started"]);

    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(res.status).toBe(200);
    for (let i = 0; i < 100 && statuses.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(statuses).toHaveLength(2);
    expect(statuses[0]).toBe("started");
  });

  it("ingests events and emits run.started without the field when integrations_unbound drifted", async () => {
    const { started } = await captureStartedEvents();
    const runId = await seedPendingRemoteRun({
      integrationsUnbound: [{ integrationId: "@acme/slack", code: "retired_code" }] as never,
    });

    // The sink context is the auth path: a drifted row must not fail it.
    await firstEvent(runId);

    const [event] = await waitForStarted(started, 1);
    expect(event).toBeDefined();
    expect(event).not.toHaveProperty("integrationsUnbound");
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("running");
  });

  it("omits integrationsUnbound when the run recorded none", async () => {
    const { started } = await captureStartedEvents();
    const runId = await seedPendingRemoteRun();

    await firstEvent(runId);

    const [event] = await waitForStarted(started, 1);
    expect(event).toBeDefined();
    expect(event).not.toHaveProperty("integrationsUnbound");
  });

  it("does not fire run.started for a remote run until the first event is ingested", async () => {
    const { started } = await captureStartedEvents();
    const runId = await seedPendingRemoteRun();

    // No event yet — the row was created `pending`; nothing should have
    // emitted `started` (the old insert-time emit is gone).
    expect(await settleStarted(started)).toHaveLength(0);

    // First signed event arrives → DB flips pending → running.
    const envelope = buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData("first"), 1);
    const res = await postEvent(runId, envelope);
    expect(res.status).toBe(200);

    // emitEvent is fire-and-forget — poll until the listener chain has run.
    const events = await waitForStarted(started, 1);
    expect(events).toHaveLength(1);
    expect(events[0]!.runId).toBe(runId);
    expect(events[0]!.status).toBe("started");

    // And the row actually transitioned to running.
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("running");
  });

  it("emits run.started only once across subsequent events", async () => {
    const { started } = await captureStartedEvents();
    const runId = await seedPendingRemoteRun();

    for (const seq of [1, 2, 3]) {
      const res = await postEvent(
        runId,
        buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData(`e${seq}`), seq),
      );
      expect(res.status).toBe(200);
    }
    // Wait for the FIRST emit to land, then confirm no further one follows —
    // "exactly once" needs both halves, and a bare tick proved neither.
    await waitForStarted(started, 1);
    expect(await settleStarted(started)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Output-schema validation at finalize — declared via `manifest.output.schema`
// (AFPS). A mismatch flips the run to failed with the validation errors on
// `runs.error`, but the payload is still persisted on `runs.result` — the
// deliverable is flagged, never dropped.
// ---------------------------------------------------------------------------
describe("POST /api/runs/:id/events/finalize — output-schema validation persistence", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "outschema632@test.dev", orgSlug: "outschema632-org" });
    await seedPackage({
      orgId: ctx.orgId,
      id: "@test/schema-agent",
      type: "agent",
      draftManifest: {
        name: "@test/schema-agent",
        version: "0.1.0",
        type: "agent",
        description: "Agent with a declared output schema",
        output: {
          schema: {
            type: "object",
            required: ["answer"],
            additionalProperties: false,
            properties: { answer: { type: "string" } },
          },
        },
      },
    });
  });

  it("schema-conforming output stays success and is persisted", async () => {
    const runId = await seedRunWithSink(ctx, "@test/schema-agent");

    const res = await postFinalize(runId, {
      status: "success",
      output: { answer: "42" },
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.error).toBeNull();
    expect((row?.result as { output?: unknown } | null)?.output).toEqual({ answer: "42" });
  });

  it("schema mismatch flips to failed but still persists the payload (flag, don't drop)", async () => {
    const runId = await seedRunWithSink(ctx, "@test/schema-agent");

    const res = await postFinalize(runId, {
      status: "success",
      output: { wrong: 1 },
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/Output validation failed/);
    const persisted = row?.result as { output?: unknown } | null;
    // The non-conforming payload is stored, flagged via status + error.
    expect(persisted?.output).toEqual({ wrong: 1 });

    // The validation failure also leaves its structured trail in the transcript.
    const steps = (await runTranscriptRows(runId)).map((r) => r.entry);
    expect(steps).toEqual([
      {
        kind: "step",
        type: "warning",
        level: "warn",
        data: {
          code: "output_validation",
          message: row?.error,
          errors: [expect.any(String)],
        },
      },
    ]);
  });

  // Regression for the CAS-ordering bug: a side effect (the output_validation
  // step) fired *before* the CAS update, so a concurrent synthesiseFinalize racing
  // with a container-posted finalize duplicated it. Only the CAS winner writes it.
  it("CAS-guards all side effects — only the winning finalize writes the step", async () => {
    const runId = await seedRunWithSink(ctx, "@test/schema-agent");
    const body = {
      status: "success",
      output: { wrong: 1 },
      durationMs: 10,
      usage: { input_tokens: 10, output_tokens: 5 },
    };

    const [a, b] = await Promise.all([postFinalize(runId, body), postFinalize(runId, body)]);
    // The loser may see 200 (CAS no-op past the gate) or 410 (gate refused it).
    expect([a.status, b.status]).toContain(200);
    expect(await runTranscriptRows(runId)).toHaveLength(1);
  });

  it("output tool never called fails with a tool-not-called message, not a bare validation error", async () => {
    const runId = await seedRunWithSink(ctx, "@test/schema-agent");

    // Agent never emitted structured output (`result.output` stays null). The
    // empty `{}` only fails because `answer` is required — the error must say
    // the tool was never called, not imply a malformed payload.
    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/without calling the required `output` tool/);
    expect(row?.error).not.toMatch(/^Output validation failed/);
  });

  it("takes no output for a run that handed a call over, but still judges the one it gave", async () => {
    const usage = { input_tokens: 100, output_tokens: 50 };
    const ended = async (result: Partial<TerminalRunResult>) => {
      const runId = await seedRunWithSink(ctx, "@test/schema-agent");
      await finalizeHosted(runId, { handedOver: true, usage, ...result });
      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      return row!;
    };
    expect(await ended({})).toMatchObject({ status: "success", error: null, result: null });
    const wrong = await ended({ output: { wrong: 1 } });
    expect(wrong.status).toBe("failed");
    expect(wrong.error).toMatch(/^Output validation failed/);
  });

  it("takes no output for a run that ended on a question, but still judges the one it gave", async () => {
    const usage = { input_tokens: 100, output_tokens: 50 };
    const ended = async (result: Partial<TerminalRunResult>) => {
      const runId = await seedRunWithSink(ctx, "@test/schema-agent");
      await finalizeHosted(runId, { status: "input_required", usage, ...result });
      const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
      return row!;
    };
    expect(await ended({})).toMatchObject({ status: "input_required", error: null, result: null });
    expect(await ended({ output: { answer: "42" } })).toMatchObject({
      status: "input_required",
      result: { output: { answer: "42" } },
    });
    const wrong = await ended({ output: { wrong: 1 } });
    expect(wrong.status).toBe("failed");
    expect(wrong.error).toMatch(/^Output validation failed/);
    // It asked nothing: its model was never reached.
    const silent = await ended({ usage: { input_tokens: 0, output_tokens: 0 } });
    expect(silent.status).toBe("failed");
    expect(silent.error).toContain("LLM API");
  });

  it("does not take a remote runner's word that it asked a question", async () => {
    const runId = await seedRunWithSink(ctx, "@test/schema-agent");
    const res = await postFinalize(runId, {
      status: "input_required",
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(400);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row).toMatchObject({ status: "running", sinkClosedAt: null });
  });

  it("does not take a remote runner's word that it handed a call over", async () => {
    const runId = await seedRunWithSink(ctx, "@test/schema-agent");
    const res = await postFinalize(runId, {
      status: "success",
      handedOver: true,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(200);
    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/without calling the required `output` tool/);
  });

  it("a platform-SYNTHESISED success still gets the `output` tool wording when the schema was unmet", async () => {
    // Lost finalize POST + container exit 0: execute-background synthesises
    // success. A run delivers structured output only through the `output`
    // tool, so an unmet schema fails with that tool's wording.
    const runId = await seedRunWithSink(ctx, "@test/schema-agent");

    await synthesiseFinalize(runId, {
      status: "success",
      durationMs: 100,
    });

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/without calling the required `output` tool/);
  });

  // ── Version-pinned runs: finalize validates against the manifest the run
  //    EXECUTED (`runs.version_ref` → `package_versions` snapshot), never the
  //    mutable draft. A post-kickoff draft edit must not flip a pinned run's
  //    outcome in either direction.

  it("pinned run: a draft schema tightened AFTER publish does not fail a run valid per its pinned manifest", async () => {
    // Published 1.0.0 has NO output schema; the draft (seeded in beforeEach)
    // requires `answer`. A run pinned to 1.0.0 finishing without output must
    // stay success — validating against the draft would flip it to failed.
    await seedPackageVersion({
      packageId: "@test/schema-agent",
      version: "1.0.0",
      manifest: {
        name: "@test/schema-agent",
        version: "1.0.0",
        type: "agent",
      },
    });
    const runId = await seedRunWithSink(ctx, "@test/schema-agent", { versionRef: "1.0.0" });

    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.error).toBeNull();
  });

  it("pinned run: the pinned manifest's schema IS enforced even when the draft dropped it", async () => {
    // Published 2.0.0 requires `answer`; replace the draft with one declaring
    // NO output schema. A run pinned to 2.0.0 finishing without output must
    // fail — validating against the draft would let it pass.
    await seedPackageVersion({
      packageId: "@test/schema-agent",
      version: "2.0.0",
      manifest: {
        name: "@test/schema-agent",
        version: "2.0.0",
        type: "agent",
        output: {
          schema: {
            type: "object",
            required: ["answer"],
            additionalProperties: false,
            properties: { answer: { type: "string" } },
          },
        },
      },
    });
    await db
      .update(packages)
      .set({
        draftManifest: {
          name: "@test/schema-agent",
          version: "2.0.1",
          type: "agent",
        },
      })
      .where(eq(packages.id, "@test/schema-agent"));
    const runId = await seedRunWithSink(ctx, "@test/schema-agent", { versionRef: "2.0.0" });

    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/without calling the required `output` tool/);
  });

  it("pinned run whose version row is gone FAILS LOUD — it never falls back to the draft schema", async () => {
    // `version_ref` names a version that was deleted after kickoff. The output
    // contract the run agreed to is unreadable, so finalize cannot render a
    // verdict against it: the run fails naming that cause. It must NOT be
    // judged against the draft (the old degradation), and it must not slip
    // through as `success` with validation silently skipped.
    const runId = await seedRunWithSink(ctx, "@test/schema-agent", { versionRef: "9.9.9" });

    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/no longer readable/i);
    expect(row?.error).toContain("9.9.9");
    expect(row?.error).toContain("@test/schema-agent");
    // Not the draft-schema verdict — the draft was never consulted.
    expect(row?.error).not.toMatch(/without calling the required `output` tool/);
  });

  it("run whose AGENT row is gone finalizes NORMALLY — output validation is skipped, not failed", async () => {
    // Deleting an agent mid-run is a designed state, not an anomaly:
    // `runs.package_id` is `ON DELETE SET NULL` and the run survives for
    // observability/billing. There is no contract left to validate against, so
    // finalize honours the runner's verdict instead of manufacturing a failure.
    // Contrast with the pinned-version case above, where the agent still exists
    // and its unreadable contract IS the anomaly.
    //
    // The draft seeded in beforeEach requires `answer` and this finalize emits
    // no output, so the very same run WITH its agent present fails (see "output
    // tool never called"). Deleting the agent must not be what decides that.
    const runId = await seedRunWithSink(ctx, "@test/schema-agent");
    await db.delete(packages).where(eq(packages.id, "@test/schema-agent"));

    const res = await postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
    expect(row?.status).toBe("success");
    expect(row?.error).toBeNull();
    expect(row?.packageId).toBeNull();
  });
});

// #1501 — a runner value Postgres refuses must not wedge the event stream.
// NUL / lone surrogates are stored as U+FFFD at the write; a write that still
// fails on its own values (class 22, 23514) claims the sequence with an
// `event_rejected` warning step and one error log; any other failure rolls back.
// Row-value failures are forced with `failTranscriptInsert` (a real trigger), so
// they travel through Drizzle as genuine Postgres errors.
describe("Postgres-poisoned values (#1501)", () => {
  const AGENT = "@test/poison-agent";
  const POISON = "__poison__";
  const FFFD = "\uFFFD";
  let ctx: TestContext;
  let error: Mock<typeof logger.error>;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "poison@test.dev", orgSlug: "poison-org" });
    await seedPackage({ orgId: ctx.orgId, id: AGENT, type: "agent" });
    error = spyOn(logger, "error");
  });

  afterEach(async () => {
    error.mockRestore();
    await clearTranscriptFault();
  });

  /** Posts a `log` step carrying `data` (its `message`, and any other key). */
  const progress = async (runId: string, sequence: number, data: Record<string, unknown>) => {
    const res = await postEvent(
      runId,
      buildEnvelope(
        runId,
        TRANSCRIPT_ENTRY_EVENT,
        { entry: transcriptStep("log", "info", data) },
        sequence,
      ),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { outcome: string }).outcome;
  };
  const finalize = (runId: string, body: Record<string, unknown>) =>
    postFinalize(runId, {
      status: "success",
      durationMs: 100,
      usage: { input_tokens: 10, output_tokens: 5 },
      ...body,
    });
  const readRun = async (runId: string) =>
    (await db.select().from(runs).where(eq(runs.id, runId)).limit(1))[0]!;
  const readLogs = (runId: string) => runTranscriptRows(runId);
  const isPlaceholder = (row: { entry: TranscriptEntryBody }) =>
    row.entry.kind === "step" && row.entry.data.code === "event_rejected";
  /** Step messages in sequence order, placeholders shown as `<dropped>`. */
  const timeline = (logs: Awaited<ReturnType<typeof readLogs>>) =>
    logs.map((l) => (isPlaceholder(l) ? "<dropped>" : stepMessage(l)));
  const dropLogs = () =>
    error.mock.calls.filter((c) => c[0] === "run event could not be stored and was dropped");

  function expectPlaceholder(
    logs: Awaited<ReturnType<typeof readLogs>>,
    sequence: number,
    code: string,
  ) {
    const dropped = logs.filter(isPlaceholder);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]!.entry).toMatchObject({
      type: "warning",
      level: "warn",
      data: { event_type: TRANSCRIPT_ENTRY_EVENT },
    });
    for (const part of [`"${TRANSCRIPT_ENTRY_EVENT}"`, `#${sequence}`, code]) {
      expect(stepMessage(dropped[0]!)).toContain(part);
    }
    expect(dropLogs()).toHaveLength(1);
  }

  it("stores a NUL / lone surrogate in event data (incl. a key) as U+FFFD and keeps the stream moving", async () => {
    const runId = await seedRunWithSink(ctx, AGENT);

    expect(
      await progress(runId, 1, {
        message: "step",
        data: { text: "a\u0000b", note: "x\uD800y", ["k\u0000"]: "v" },
      }),
    ).toBe("persisted");
    expect(await progress(runId, 2, { message: "two" })).toBe("persisted");

    expect((await readRun(runId)).lastEventSequence).toBe(2);
    const logs = await readLogs(runId);
    expect(timeline(logs)).toEqual(["step", "two"]);
    expect(logs[0]!.entry).toMatchObject({
      data: { data: { text: `a${FFFD}b`, note: `x${FFFD}y`, [`k${FFFD}`]: "v" } },
    });
    expect(error).not.toHaveBeenCalled();
  });

  it("stores a NUL / lone surrogate in the message as U+FFFD", async () => {
    const runId = await seedRunWithSink(ctx, AGENT);

    expect(await progress(runId, 1, { message: "a\u0000b\uDC00" })).toBe("persisted");

    expect(timeline(await readLogs(runId))).toEqual([`a${FFFD}b${FFFD}`]);
    expect(error).not.toHaveBeenCalled();
  });

  it("sanitises a direct append, outside event ingestion", async () => {
    const runId = await seedRunWithSink(ctx, AGENT);

    await appendTranscriptEntry(
      { orgId: ctx.orgId },
      { runId },
      transcriptStep("error", "error", { message: "console\u0000tail", text: "a\u0000b" }),
    );

    const [log] = await readLogs(runId);
    expect(log!.entry).toMatchObject({
      data: { message: `console${FFFD}tail`, text: `a${FFFD}b` },
    });
  });

  it("drains a buffered successor behind a dirty event that arrives late", async () => {
    const runId = await seedRunWithSink(ctx, AGENT);

    expect(await progress(runId, 2, { message: "two" })).toBe("buffered");
    expect(await progress(runId, 1, { message: "one\u0000", data: { text: "a\u0000b" } })).toBe(
      "persisted",
    );

    expect((await readRun(runId)).lastEventSequence).toBe(2);
    expect(timeline(await readLogs(runId))).toEqual([`one${FFFD}`, "two"]);
  });

  it("stores a NUL in the finalize body's output and error sanitised", async () => {
    const runId = await seedRunWithSink(ctx, AGENT);

    const res = await finalize(runId, {
      status: "failed",
      output: { text: "out\u0000put", ["k\uD800"]: 1 },
      error: { message: "boom\u0000!" },
    });
    expect(res.status).toBe(200);

    const row = await readRun(runId);
    expect(row).toMatchObject({ status: "failed", error: `boom${FFFD}!` });
    expect(row.sinkClosedAt).not.toBeNull();
    expect((row.result as { output?: unknown }).output).toEqual({
      text: `out${FFFD}put`,
      [`k${FFFD}`]: 1,
    });
  });

  // 22xxx data exception, 23514 CHECK violation: determined by the row's own
  // values, so a retry would replay the failure identically.
  for (const code of ["22P05", "23514"]) {
    it(`claims the sequence with an event_rejected step on the fast path (${code})`, async () => {
      const runId = await seedRunWithSink(ctx, AGENT);
      await failTranscriptInsert(POISON, code);

      expect(await progress(runId, 1, { message: "one" })).toBe("persisted");
      expect(await progress(runId, 2, { message: POISON })).toBe("persisted");
      expect(await progress(runId, 3, { message: "three" })).toBe("persisted");

      expect((await readRun(runId)).lastEventSequence).toBe(3);
      const logs = await readLogs(runId);
      expect(timeline(logs)).toEqual(["one", "<dropped>", "three"]);
      expectPlaceholder(logs, 2, code);
    });
  }

  it("a poisoned FIRST event still flips a pending run to running", async () => {
    const runId = await seedRunWithSink(ctx, AGENT, { status: "pending" });
    await failTranscriptInsert(POISON, "22P05");

    expect(await progress(runId, 1, { message: POISON })).toBe("persisted");

    expect(await readRun(runId)).toMatchObject({ status: "running", lastEventSequence: 1 });
    expectPlaceholder(await readLogs(runId), 1, "22P05");
  });

  it("drops a buffered poisoned event without failing the POST that drains it", async () => {
    const runId = await seedRunWithSink(ctx, AGENT);
    await failTranscriptInsert(POISON, "22P05");

    expect(await progress(runId, 3, { message: "three" })).toBe("buffered");
    expect(await progress(runId, 2, { message: POISON })).toBe("buffered");
    // seq 1 persists, then its drain meets the poisoned head: still 200.
    expect(await progress(runId, 1, { message: "one" })).toBe("persisted");

    expect((await readRun(runId)).lastEventSequence).toBe(3);
    const logs = await readLogs(runId);
    expect(timeline(logs)).toEqual(["one", "<dropped>", "three"]);
    expectPlaceholder(logs, 2, "22P05");
  });

  it("finalize drains a buffered poisoned event and terminates the run", async () => {
    const runId = await seedRunWithSink(ctx, AGENT);
    await failTranscriptInsert(POISON, "22P05");

    expect(await progress(runId, 1, { message: "one" })).toBe("persisted");
    // seq 2 never arrives: the poisoned seq 3 stays buffered behind the gap.
    expect(await progress(runId, 3, { message: POISON })).toBe("buffered");

    expect((await finalize(runId, {})).status).toBe(200);

    const row = await readRun(runId);
    expect(row).toMatchObject({ status: "success", lastEventSequence: 3 });
    expect(row.sinkClosedAt).not.toBeNull();
    const logs = await readLogs(runId);
    expect(timeline(logs)).toEqual(["one", expect.stringContaining("1 event(s)"), "<dropped>"]);
    expectPlaceholder(logs, 3, "22P05");
  });

  // 08006 connection failure (transient), 23505 unique violation (depends on
  // OTHER rows), 23502 NOT NULL (not a row-value class): the runner must retry.
  for (const code of ["08006", "23505", "23502"]) {
    it(`${code} still rolls back: 5xx, sequence not advanced, nothing dropped`, async () => {
      const runId = await seedRunWithSink(ctx, AGENT);
      await failTranscriptInsert(POISON, code);

      const res = await postEvent(
        runId,
        buildEnvelope(runId, TRANSCRIPT_ENTRY_EVENT, logStepData(POISON), 1),
      );
      expect(res.status).toBeGreaterThanOrEqual(500);

      expect((await readRun(runId)).lastEventSequence).toBe(0);
      expect(await readLogs(runId)).toHaveLength(0);
      expect(dropLogs()).toHaveLength(0);
    });
  }
});
