// SPDX-License-Identifier: Apache-2.0

/** A streamed response whose live transcript fails: it loses no text and repeats none. */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { runs } from "@appstrate/db/schema";
import { streamResponse } from "../../../src/services/responses/follow.ts";
import type { ResponseEvent } from "../../../src/services/responses/schema.ts";
import { getRunFull } from "../../../src/services/state/runs.ts";
import {
  appendTranscriptEntry,
  listTranscriptEntries,
  NOTHING_WITHHELD,
} from "../../../src/services/state/transcript.ts";
import type { startTranscriptStream } from "../../../src/services/transcript-stream.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";

describe("a streamed response whose live transcript fails", () => {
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

  const say = (message: string, content: string) =>
    appendTranscriptEntry(
      { orgId: ctx.orgId },
      { runId },
      {
        kind: "message",
        role: "assistant",
        message,
        parts: [{ type: "text", content }],
        finish_reason: "stop",
      },
    );

  const readRun = () =>
    getRunFull(
      ctx.orgId,
      [{ spaceId: ctx.defaultSpaceId, permissions: new Set() }],
      runId,
      { type: "user", id: ctx.user.id },
      undefined,
    );

  const end = () =>
    db.update(runs).set({ status: "success", completedAt: new Date() }).where(eq(runs.id, runId));

  async function stream(openLive: typeof startTranscriptStream): Promise<ResponseEvent[]> {
    const events: ResponseEvent[] = [];
    await streamResponse(
      {
        runId,
        scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
        readRun,
        withheld: () => Promise.resolve(NOTHING_WITHHELD),
      },
      {
        run: (await readRun())!,
        background: false,
        send: (event) => events.push(event),
        drained: () => Promise.resolve(),
        signal: new AbortController().signal,
        openLive,
      },
    );
    return events;
  }

  const deltas = (events: ResponseEvent[]) =>
    events.flatMap((event) => (event.type === "response.output_text.delta" ? [event.delta] : []));

  it("is completed from what is stored when it never opens", async () => {
    await say("m1", "First.");
    await say("m2", "Second.");
    const events = await stream(async () => {
      await end();
      throw new Error("no broadcast");
    });
    expect(deltas(events)).toEqual(["First.", "Second."]);
    expect(events.at(-1)!.type).toBe("response.completed");
  });

  it("goes on from the last entry it gave when it breaks half way through a message", async () => {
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
        send({ event: "entry", data: first! });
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
});
