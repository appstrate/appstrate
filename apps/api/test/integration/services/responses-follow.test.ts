// SPDX-License-Identifier: Apache-2.0

/**
 * A streamed response over a live transcript that fails or lags: it loses no text, repeats none, and
 * lists its items as a later read does.
 */

import { toPublicTranscriptEntry, type TranscriptEntryBody } from "@appstrate/core/transcript";
import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import {
  readResponse,
  streamResponse,
  type RunReader,
} from "../../../src/services/responses/follow.ts";
import type { ResponseEvent } from "../../../src/services/responses/schema.ts";
import { getRunFull } from "../../../src/services/state/runs.ts";
import {
  appendTranscriptEntry,
  listTranscriptEntries,
  NOTHING_WITHHELD,
} from "../../../src/services/state/transcript.ts";
import { openTranscriptLive } from "../../../src/services/transcript-live.ts";
import { startTranscriptStream } from "../../../src/services/transcript-stream.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";

const CALL = {
  kind: "message" as const,
  role: "assistant" as const,
  parts: [{ type: "tool_call" as const, id: "c1", name: "note", arguments: {} }],
  finish_reason: "tool_call" as const,
};
const answer = (content: string) => ({
  kind: "message" as const,
  role: "assistant" as const,
  parts: [{ type: "text" as const, content }],
  finish_reason: "stop" as const,
});

describe("a streamed response", () => {
  let ctx: TestContext;
  let runId: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    const packageId = `@${ctx.org.slug}/assistant`;
    await seedAgent({ id: packageId, orgId: ctx.orgId, createdBy: ctx.user.id });
    const run = await seedRun({
      packageId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      startedAt: new Date(),
    });
    runId = run.id;
  });

  const append = (entry: TranscriptEntryBody) =>
    appendTranscriptEntry({ orgId: ctx.orgId }, { runId }, entry);
  const say = (message: string, content: string) => append({ ...answer(content), message });

  const readRun = () =>
    getRunFull(
      ctx.orgId,
      [{ spaceId: ctx.defaultSpaceId, permissions: new Set() }],
      runId,
      { type: "user", id: ctx.user.id },
      undefined,
    );

  const reader = (): RunReader => ({
    runId,
    scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
    readRun,
  });

  const end = () =>
    db.update(runs).set({ status: "success", completedAt: new Date() }).where(eq(runs.id, runId));

  async function stream(openLive: typeof startTranscriptStream): Promise<ResponseEvent[]> {
    const events: ResponseEvent[] = [];
    await streamResponse(reader(), {
      run: (await readRun())!,
      background: false,
      send: (event) => events.push(event),
      drained: () => Promise.resolve(),
      signal: new AbortController().signal,
      openLive,
    });
    return events;
  }

  const deltas = (events: ResponseEvent[]) =>
    events.flatMap((event) => (event.type === "response.output_text.delta" ? [event.delta] : []));

  it("is completed from what is stored when its live transcript never opens", async () => {
    await say("m1", "First.");
    await say("m2", "Second.");
    const events = await stream(async () => {
      await end();
      throw new Error("no broadcast");
    });
    expect(deltas(events)).toEqual(["First.", "Second."]);
    expect(events.at(-1)!.type).toBe("response.completed");
  });

  it("goes on from the last entry it gave when its live transcript breaks half way through a message", async () => {
    await say("m1", "First.");
    const opened: (number | undefined)[] = [];
    const events = await stream(async ({ afterId, send, onFailure }) => {
      opened.push(afterId);
      if (opened.length === 1) {
        const [first] = await listTranscriptEntries(
          { orgId: ctx.orgId },
          { runId },
          { limit: 1 },
          NOTHING_WITHHELD,
        );
        send({ event: "entry", data: toPublicTranscriptEntry(first!) });
        const piece = { turn_id: runId, message: "m2", seq: 1, type: "text" as const, index: 0 };
        send({ event: "delta", data: { ...piece, delta: "Sec" } });
        onFailure!();
      } else {
        await say("m2", "Second.");
        await end();
      }
      return () => Promise.resolve();
    });
    expect(opened).toEqual([undefined, expect.any(Number)]);
    expect(deltas(events)).toEqual(["First.", "Sec", "ond."]);
    expect(events.at(-1)).toMatchObject({
      type: "response.completed",
      response: { output: [{ status: "completed" }, { status: "completed" }] },
    });
  });

  it("lists a call before the text that follows it when its client joins while the call is being stored", async () => {
    const host = await openTranscriptLive({ runId }, runId);
    // Streams nothing: each message it settles says that the frames before it were handled.
    const witness = await openTranscriptLive({ runId }, "witness");
    const probes = new Map<string, () => void>();
    /** Resolves once the subscriber has handled every frame published so far. */
    const handled = async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      await witness.storeMessage(CALL, async ({ message }) => void probes.set(message!, resolve));
      await promise;
    };

    host.delta({ type: "tool_call", index: 0, delta: "{}", id: "c1", name: "note" });
    const store = Promise.withResolvers<void>();
    const stored = host.storeMessage(CALL, async (entry) => {
      await store.promise;
      await append(entry);
    });
    const events = await stream(async (params) => {
      const stop = await startTranscriptStream({
        ...params,
        send: (frame) => {
          params.send(frame);
          if (frame.event === "settled") probes.get(frame.data.message)?.();
        },
      });
      // The model's next answer begins before the store has the call.
      host.delta({ type: "text", index: 0, delta: "Not" });
      await handled();
      store.resolve();
      await stored;
      host.delta({ type: "text", index: 0, delta: "ed." });
      await handled();
      await host.storeMessage(answer("Noted."), append);
      await end();
      return stop;
    });
    await host.close();
    await witness.close();

    const last = events.at(-1)!;
    if (last.type !== "response.completed") throw new Error(last.type);
    expect(last.response.output.map(({ type }) => type)).toEqual(["mcp_call", "message"]);
    expect(last.response.output).toEqual((await readResponse(reader()))!.output);
    // The text was still sent as it was written.
    expect(deltas(events)).toEqual(["Not", "ed."]);
  });
});
