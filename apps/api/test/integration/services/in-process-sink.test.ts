// SPDX-License-Identifier: Apache-2.0

/**
 * The in-process event sink drives the ingestion service the signed HTTP routes call, so a
 * hosted loop's events land exactly as a remote runner's would: in emission order, one sequence
 * each after the run's last persisted one, a transient failure retried on its own sequence with
 * the HttpSink schedule, the run's current row judged per event, and a finalize that closes the
 * sink once.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";
import { emptyRunResult, type TerminalRunResult } from "@appstrate/afps-runtime/runner";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { askedCall } from "../../helpers/message-fixtures.ts";
import { runTranscript, runTranscriptRows } from "../../helpers/transcript.ts";
import { clearTranscriptFault, failTranscriptInsert } from "../../helpers/transcript-fault.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage } from "../../helpers/seed.ts";
import { gone } from "@appstrate/core/api-errors";
import { SINK_EVENT_BACKOFF, SINK_EVENT_MAX_ATTEMPTS } from "@appstrate/afps-runtime/sinks";
import { openInProcessEventSink } from "../../../src/services/run-loop/in-process-sink.ts";
import { logger } from "../../../src/lib/logger.ts";
import {
  ingestHostedEvent,
  synthesiseFinalize,
} from "../../../src/services/run-event-ingestion.ts";
import { cancelRun } from "../../../src/services/run-cancel.ts";
import { appendTranscriptEntry } from "../../../src/services/state/transcript.ts";
import { hostRun } from "../../../src/services/run-loop/hosted-run.ts";
import { getCache, getEventBuffer } from "../../../src/infra/index.ts";

getTestApp();

const PACKAGE_ID = "@test/in-process-agent";

async function seedOpenRun(
  ctx: TestContext,
  overrides: { lastEventSequence?: number } = {},
): Promise<string> {
  const runId = `run_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db.insert(runs).values({
    id: runId,
    packageId: PACKAGE_ID,
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    status: "running",
    runOrigin: "platform",
    startedAt: new Date(),
    lastEventSequence: overrides.lastEventSequence ?? 0,
    tokenUsage: { input_tokens: 100, output_tokens: 50 } as unknown as Record<string, number>,
  });
  return runId;
}

/** A success that reached the model: a terminal with no usage is judged a failure to reach it. */
function succeeded(): TerminalRunResult {
  return {
    ...emptyRunResult(),
    status: "success",
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

/** The transcript entry event of a `log` step carrying `message`. */
function progress(runId: string, message: string): RunEvent {
  return transcriptEntryEvent(runId, transcriptStep("log", "info", { message }));
}

/** The message of each stored entry of the run, in order. */
async function progressMessages(runId: string): Promise<unknown[]> {
  return (await runTranscript(runId)).map((entry) =>
    entry.kind === "step" ? entry.data.message : entry.kind,
  );
}

/** What each stored step says: its message, or how many events are missing at its place. */
async function told(runId: string): Promise<unknown[]> {
  return (await runTranscript(runId)).map(
    (entry) => entry.kind === "step" && (entry.data.count ?? entry.data.message),
  );
}

async function readRun(runId: string) {
  const [row] = await db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  return row!;
}

describe("in-process event sink", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ email: "sink@test.dev", orgSlug: "sink-org" });
    await seedPackage({ orgId: ctx.orgId, id: PACKAGE_ID, type: "agent" });
  });

  it("ingests events in emission order, one sequence each, through the real ingestion", async () => {
    const runId = await seedOpenRun(ctx);
    const sink = await openInProcessEventSink(runId);

    // Not awaited one by one: the sink alone keeps them in order.
    await Promise.all(["one", "two", "three"].map((m) => sink.handle(progress(runId, m))));

    expect(await progressMessages(runId)).toEqual(["one", "two", "three"]);
    expect((await readRun(runId)).lastEventSequence).toBe(3);
  });

  it("answers an entry with the id it is stored under, and nothing for one it did not store", async () => {
    const runId = await seedOpenRun(ctx);
    const sink = await openInProcessEventSink(runId);
    const invalid = transcriptEntryEvent(runId, { kind: "nonsense" } as never);

    const receipts = await Promise.all(
      [progress(runId, "one"), invalid, progress(runId, "two")].map((e) => sink.handle(e)),
    );

    const [one, , two] = await runTranscriptRows(runId);
    expect(receipts).toEqual([
      { entryId: String(one!.id) },
      undefined,
      { entryId: String(two!.id) },
    ]);
  });

  it("continues after the run's last persisted sequence", async () => {
    const runId = await seedOpenRun(ctx, { lastEventSequence: 4 });
    const sink = await openInProcessEventSink(runId);

    await sink.handle(progress(runId, "next"));

    expect(await progressMessages(runId)).toEqual(["next"]);
    expect((await readRun(runId)).lastEventSequence).toBe(5);
  });

  it("emit is fire-and-forget and lands in order before finalize", async () => {
    const runId = await seedOpenRun(ctx);
    const sink = await openInProcessEventSink(runId);

    sink.emit(progress(runId, "a"));
    sink.emit(progress(runId, "b"));
    await sink.finalize(succeeded());

    expect(await progressMessages(runId)).toContain("a");
    const messages = await progressMessages(runId);
    expect(messages.indexOf("a")).toBeLessThan(messages.indexOf("b"));
    expect((await readRun(runId)).lastEventSequence).toBe(2);
  });

  it("finalizes once: a second finalize, from this sink or another, changes nothing", async () => {
    const runId = await seedOpenRun(ctx);
    const [sink, idle] = [await openInProcessEventSink(runId), await openInProcessEventSink(runId)];
    await sink.handle(progress(runId, "work"));

    await sink.finalize(succeeded());
    const first = await readRun(runId);
    expect(first.status).toBe("success");
    expect(first.sinkClosedAt).not.toBeNull();

    await sink.finalize({ ...emptyRunResult(), status: "failed", error: { message: "late" } });
    for (const other of [idle, await openInProcessEventSink(runId)]) {
      await other.finalize({ ...emptyRunResult(), status: "failed", error: { message: "later" } });
    }

    const after = await readRun(runId);
    expect(after.status).toBe("success");
    expect(after.error).toBe(first.error);
    expect(after.sinkClosedAt?.getTime()).toBe(first.sinkClosedAt?.getTime());
  });

  it("refuses an event after the sink closed, and persists nothing", async () => {
    const runId = await seedOpenRun(ctx);
    const sink = await openInProcessEventSink(runId);
    await sink.finalize(succeeded());
    const logsBefore = (await progressMessages(runId)).length;

    await expect(sink.handle(progress(runId, "too late"))).rejects.toMatchObject({ status: 410 });
    sink.emit(progress(runId, "also too late"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect((await progressMessages(runId)).length).toBe(logsBefore);
  });

  it("refuses an event once another path closed the sink", async () => {
    const runId = await seedOpenRun(ctx);
    const sink = await openInProcessEventSink(runId);
    const other = await openInProcessEventSink(runId);
    await other.finalize({ ...emptyRunResult(), status: "cancelled" });

    await expect(sink.handle(progress(runId, "after cancel"))).rejects.toMatchObject({
      status: 410,
    });
    expect((await readRun(runId)).status).toBe("cancelled");
  });

  it("stores the run's entries as a remote runner's: the prompt, a message, a refused one", async () => {
    const runId = await seedOpenRun(ctx);
    const sink = await openInProcessEventSink(runId);

    await sink.handle(
      transcriptEntryEvent(runId, {
        kind: "message",
        role: "user",
        parts: [{ type: "text", content: "Summarise the inbox" }],
      }),
    );
    await sink.handle({
      ...progress(runId, "x"),
      entry: { kind: "message", role: "system", parts: [] },
    });
    await sink.handle(progress(runId, "after"));

    const rows = await runTranscriptRows(runId);
    expect(rows.map((row) => row.turnId)).toEqual([runId, runId, runId]);
    expect(rows[0]!.entry).toEqual({
      kind: "message",
      role: "user",
      parts: [{ type: "text", content: "Summarise the inbox" }],
    });
    expect(rows[1]!.entry).toMatchObject({
      kind: "step",
      type: "warning",
      data: { code: "event_rejected", event_type: "appstrate.transcript.entry" },
    });
    expect(rows[2]!.entry).toMatchObject({ data: { message: "after" } });
    expect((await readRun(runId)).lastEventSequence).toBe(3);
  });

  it("will not open a run that does not exist", async () => {
    await expect(openInProcessEventSink("run_missing")).rejects.toMatchObject({ status: 404 });
  });

  it("retries a transiently failed ingest on the same sequence, so later events stay contiguous", async () => {
    const runId = await seedOpenRun(ctx);
    const delays: number[] = [];
    let failures = 1;
    const sink = await openInProcessEventSink(runId, {
      ingest: async (...event) => {
        if (failures-- > 0) throw new Error("connection reset");
        return ingestHostedEvent(...event);
      },
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    await sink.handle(progress(runId, "after a blip"));
    await sink.handle(progress(runId, "next"));

    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(SINK_EVENT_BACKOFF.baseMs);
    expect(delays[0]).toBeLessThanOrEqual(
      SINK_EVENT_BACKOFF.baseMs * (1 + SINK_EVENT_BACKOFF.jitterRatio),
    );
    expect(await progressMessages(runId)).toEqual(["after a blip", "next"]);
    expect((await readRun(runId)).lastEventSequence).toBe(2);
  });

  it("needs the database alone: neither the cache nor the event buffer", async () => {
    const down = async () => {
      throw new Error("Redis is down");
    };
    const [cache, buffer] = [await getCache(), await getEventBuffer()];
    const spies = [
      spyOn(cache, "set").mockImplementation(down),
      spyOn(cache, "del").mockImplementation(down),
      spyOn(buffer, "peekLowest").mockImplementation(down),
      spyOn(buffer, "clear").mockImplementation(down),
    ];
    try {
      const runId = await seedOpenRun(ctx);
      const sink = await openInProcessEventSink(runId, { sleep: () => Promise.resolve() });
      const receipt = await sink.handle(progress(runId, "stored"));
      expect(receipt).toEqual({ entryId: String((await runTranscriptRows(runId))[0]!.id) });
      await sink.finalize(succeeded());
      expect(await progressMessages(runId)).toEqual(["stored"]);
      expect((await readRun(runId)).status).toBe("success");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("stores once an event whose answer was lost, and the ones behind it", async () => {
    const runId = await seedOpenRun(ctx);
    let lost = false;
    const sink = await openInProcessEventSink(runId, {
      ingest: async (...event) => {
        const receipt = await ingestHostedEvent(...event);
        if (lost) return receipt;
        lost = true;
        throw new Error("connection lost after the commit");
      },
      sleep: () => Promise.resolve(),
    });

    await sink.handle(progress(runId, "one"));
    await sink.handle(progress(runId, "two"));

    expect(await progressMessages(runId)).toEqual(["one", "two"]);
    expect((await readRun(runId)).lastEventSequence).toBe(2);
  });

  it("ends the run on its question though the answer to its entry was lost", async () => {
    const runId = await seedOpenRun(ctx);
    let answered = 0;
    const sink = await openInProcessEventSink(runId, {
      ingest: async (...event) => {
        const receipt = await ingestHostedEvent(...event);
        if (++answered > 1) return receipt;
        // The platform's own step may come in between.
        await appendTranscriptEntry(ctx, { runId }, transcriptStep("log", "info", {}));
        throw new Error("connection lost after the commit");
      },
      sleep: () => Promise.resolve(),
    });

    const call = { ...askedCall("call_1", { question: "Which one?" }), message: "m1" };
    const receipt = await sink.handle(transcriptEntryEvent(runId, call as TranscriptEntryBody));
    const [stored, ...others] = await runTranscriptRows(runId);
    expect(others.map(({ kind }) => kind)).toEqual(["step"]);
    expect(receipt).toEqual({ entryId: String(stored!.id) });

    const asked = { entry_id: receipt!.entryId, tool_call_id: "call_1" };
    await sink.finalize({ ...succeeded(), status: "input_required", asked });
    expect(await readRun(runId)).toMatchObject({ status: "input_required", error: null });
    expect((await runTranscript(runId)).at(-1)).toMatchObject({
      type: "question_asked",
      data: asked,
    });
  });

  it("gives no receipt for a message the store refused, whose answer was lost", async () => {
    const runId = await seedOpenRun(ctx);
    let answered = 0;
    const sink = await openInProcessEventSink(runId, {
      ingest: async (...event) => {
        const receipt = await ingestHostedEvent(...event);
        if (++answered !== 2) return receipt;
        throw new Error("connection lost after the commit");
      },
      sleep: () => Promise.resolve(),
    });
    const asking = (message: string, question: string) =>
      sink.handle(
        transcriptEntryEvent(runId, {
          ...askedCall("call_0", { question }),
          message,
        } as TranscriptEntryBody),
      );

    expect(await asking("m1", "Which one?")).toBeDefined();
    await failTranscriptInsert("Canada", "22000");
    try {
      expect(await asking("m2", "Canada?")).toBeUndefined();
    } finally {
      await clearTranscriptFault();
    }
  });

  it("drains the events still queued, without awaiting each handle", async () => {
    const runId = await seedOpenRun(ctx);
    const sink = await openInProcessEventSink(runId, {
      ingest: async (...event) => {
        await Bun.sleep(20);
        return ingestHostedEvent(...event);
      },
    });

    void sink.handle(progress(runId, "first"));
    void sink.handle(progress(runId, "second"));
    expect(await progressMessages(runId)).toEqual([]);
    await sink.drain();

    expect(await progressMessages(runId)).toEqual(["first", "second"]);
  });

  it("gives up after the HttpSink's attempt count", async () => {
    const runId = await seedOpenRun(ctx);
    let calls = 0;
    let sleeps = 0;
    const sink = await openInProcessEventSink(runId, {
      ingest: async () => {
        calls++;
        throw new Error("database down");
      },
      sleep: async () => {
        sleeps++;
      },
    });

    await expect(sink.handle(progress(runId, "refused"))).rejects.toThrow("database down");
    expect(calls).toBe(SINK_EVENT_MAX_ATTEMPTS);
    expect(sleeps).toBe(SINK_EVENT_MAX_ATTEMPTS - 1);
  });

  it("never retries a 410", async () => {
    const runId = await seedOpenRun(ctx);
    let calls = 0;
    let sleeps = 0;
    const sink = await openInProcessEventSink(runId, {
      ingest: async () => {
        calls++;
        throw gone("run_sink_closed", "closed");
      },
      sleep: async () => {
        sleeps++;
      },
    });

    await expect(sink.handle(progress(runId, "closed"))).rejects.toMatchObject({ status: 410 });
    expect(calls).toBe(1);
    expect(sleeps).toBe(0);
  });

  describe("an event refused for good", () => {
    beforeEach(() => failTranscriptInsert("SECRET", "40001"));
    afterEach(clearTranscriptFault);
    const openAtOnce = (runId: string) =>
      openInProcessEventSink(runId, { sleep: () => Promise.resolve() });

    it("holds none of the next ones, before which the transcript counts what is missing", async () => {
      const runId = await seedOpenRun(ctx);
      const sink = await openAtOnce(runId);
      for (const message of ["one", "SECRET", "SECRET", "two", "three"]) {
        sink.emit(progress(runId, message));
      }
      await sink.drain();

      // The run is still open.
      expect(await told(runId)).toEqual(["one", 2, "two", "three"]);
      expect((await readRun(runId)).lastEventSequence).toBe(5);

      await sink.finalize(succeeded());
      expect(await told(runId)).toEqual(["one", 2, "two", "three"]);
      expect((await readRun(runId)).status).toBe("success");
    });

    it("is told as the run ends when nothing comes after it, the status unchanged", async () => {
      const runId = await seedOpenRun(ctx);
      const sink = await openAtOnce(runId);
      sink.emit(progress(runId, "one"));
      sink.emit(progress(runId, "SECRET"));

      await sink.finalize(succeeded());

      expect(await told(runId)).toEqual(["one", 1]);
      expect((await readRun(runId)).status).toBe("success");
    });

    it("is logged once, without its content, whether its emitter waits for it or not", async () => {
      const runId = await seedOpenRun(ctx);
      const sink = await openAtOnce(runId);
      const errors = spyOn(logger, "error");
      try {
        await expect(sink.handle(progress(runId, "SECRET"))).rejects.toThrow();
        sink.emit(progress(runId, "SECRET"));
        await sink.drain();
        expect(errors.mock.calls.map(([, fields]) => fields)).toEqual(
          [1, 2].map((sequence) => ({
            runId,
            eventType: "appstrate.transcript.entry",
            sequence,
            error: "injected transcript fault",
          })),
        );
      } finally {
        errors.mockRestore();
      }
    });
  });

  describe("a run hosted here and closed by the platform", () => {
    let hosted: ReturnType<typeof hostRun>;
    let runId: string;
    beforeEach(async () => {
      runId = await seedOpenRun(ctx);
      hosted = hostRun(runId);
    });
    afterEach(async () => {
      hosted.release();
      await clearTranscriptFault();
    });

    it("tells what was refused, a cancel that waited for the loop's release", async () => {
      await failTranscriptInsert("SECRET", "40001");
      const sink = await openInProcessEventSink(runId, { sleep: () => Promise.resolve() });
      for (const message of ["one", "SECRET", "SECRET"]) sink.emit(progress(runId, message));

      const cancelled = cancelRun(runId, "Cancelled by the user");
      await sink.drain();
      hosted.release();
      expect(await cancelled).toBe(true);

      expect(await told(runId)).toEqual(["one", 2]);
      expect((await readRun(runId)).status).toBe("cancelled");
    });

    it("tells what is still being refused when the time it is given is over", async () => {
      await failTranscriptInsert("SECRET", "40001");
      const held = Promise.withResolvers<void>();
      const sink = await openInProcessEventSink(runId, {
        sleep: () => held.promise,
        settleMs: 20,
      });
      for (const message of ["one", "SECRET", "two"]) sink.emit(progress(runId, message));

      await synthesiseFinalize(runId, { status: "failed", error: { message: "stopped" } });
      held.resolve();
      await sink.drain();

      expect(await told(runId)).toEqual(["one", 2]);
    });

    it("stores what is in flight first, and tells no loss", async () => {
      const held = Promise.withResolvers<void>();
      const sink = await openInProcessEventSink(runId, {
        ingest: async (...event) => {
          await held.promise;
          return ingestHostedEvent(...event);
        },
      });
      sink.emit(progress(runId, "one"));
      sink.emit(progress(runId, "two"));

      const closed = synthesiseFinalize(runId, { status: "cancelled" });
      // Handed over once the run is being closed: it comes after it, and is no loss.
      const late = sink.handle(progress(runId, "late")).catch((err: unknown) => err);
      const first = await Promise.race([closed, Bun.sleep(50).then(() => "still in flight")]);
      held.resolve();
      expect(first).toBe("still in flight");
      expect(await late).toMatchObject({ status: 410 });
      expect(await closed).toBe(true);
      sink.emit(progress(runId, "later"));
      await sink.drain();

      expect(await told(runId)).toEqual(["one", "two"]);
    });
  });
});
