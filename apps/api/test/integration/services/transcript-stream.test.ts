// SPDX-License-Identifier: Apache-2.0

/**
 * `startTranscriptStream` (`services/transcript-stream.ts`) while it pages the stored entries: a
 * subscriber that goes away stops it there, and a message that settled meanwhile is not drawn
 * twice.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { createNotifyTriggers } from "@appstrate/db/notify";
import type { TranscriptEntryBody, TranscriptStreamFrame } from "@appstrate/core/transcript";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { activeSubscriberCount, initRealtime } from "../../../src/services/realtime.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import { openTranscriptLive } from "../../../src/services/transcript-live.ts";
import { startTranscriptStream } from "../../../src/services/transcript-stream.ts";

const say = (content: string): TranscriptEntryBody => ({
  kind: "message",
  role: "assistant",
  parts: [{ type: "text", content }],
});

const filler = (count: number): TranscriptEntryBody[] =>
  Array.from({ length: count }, (_, i) => ({
    kind: "step",
    type: "log",
    level: "info",
    data: { message: `#${i}` },
  }));

describe("startTranscriptStream", () => {
  let ctx: TestContext;
  let runId: string;

  beforeAll(async () => {
    await initRealtime();
    await createNotifyTriggers(db);
  });

  afterAll(async () => {
    await dropNotifyTriggers();
  });

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "transcript-stream" });
    const agent = await seedAgent({ orgId: ctx.orgId });
    runId = (
      await seedRun({
        packageId: agent.id,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        status: "running",
      })
    ).id;
  });

  it("stops paging the stored entries when its subscriber goes away", async () => {
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, filler(650));
    const abort = new AbortController();
    const frames: TranscriptStreamFrame[] = [];
    // A client that never reads: the next page waits for it until it is gone.
    const drained = () =>
      new Promise<void>((resolve) =>
        abort.signal.addEventListener("abort", () => resolve(), { once: true }),
      );

    const starting = startTranscriptStream({
      id: "transcript-abort",
      scope: { orgId: ctx.orgId },
      owner: { runId },
      withheld: new Set(),
      afterId: undefined,
      send: (frame) => frames.push(frame),
      drained,
      signal: abort.signal,
    });
    for (let i = 0; i < 100 && frames.length < 200; i++) await Bun.sleep(20);
    expect(frames).toHaveLength(200);
    abort.abort();

    const stop = await Promise.race([
      starting,
      Bun.sleep(2_000).then(() => "never finished starting" as const),
    ]);
    expect(stop).toBeFunction();
    expect(frames).toHaveLength(200);
    expect(activeSubscriberCount()).toBe(0);
  });

  it("sends nothing and registers nothing when its subscriber is gone before it starts", async () => {
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, filler(450));
    const abort = new AbortController();
    abort.abort();
    const frames: TranscriptStreamFrame[] = [];

    const stop = await startTranscriptStream({
      id: "transcript-aborted-before",
      scope: { orgId: ctx.orgId },
      owner: { runId },
      withheld: new Set(),
      afterId: undefined,
      send: (frame) => frames.push(frame),
      drained: () => Promise.resolve(),
      signal: abort.signal,
    });
    expect(frames).toHaveLength(0);
    expect(activeSubscriberCount()).toBe(0);
    await stop();
  });

  it("does not send the pieces of a message whose entry it sent while paging", async () => {
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, filler(200));
    const host = await openTranscriptLive({ runId }, runId);
    host.delta({ type: "text", index: 0, delta: "Hel" });
    const frames: TranscriptStreamFrame[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    const starting = startTranscriptStream({
      id: "transcript-settled",
      scope: { orgId: ctx.orgId },
      owner: { runId },
      withheld: new Set(),
      afterId: undefined,
      send: (frame) => frames.push(frame),
      // The first page is full: the stream waits here, the snapshot of the message queued.
      drained: () => gate,
    });
    await Bun.sleep(300);
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [say("Hello")]);
    const key = host.endMessage()!;
    host.settled(key);
    await Bun.sleep(100);
    release();
    const stop = await starting;
    await Bun.sleep(300);
    await stop();
    await host.close();

    const names = frames.map((frame) =>
      frame.event === "entry" && frame.data.kind === "message" ? "entry:message" : frame.event,
    );
    expect(names).not.toContain("partial");
    expect(names).not.toContain("delta");
    expect(names.indexOf("entry:message")).toBeLessThan(names.indexOf("settled"));
  });
});
