// SPDX-License-Identifier: Apache-2.0

/**
 * `startTranscriptStream` (`services/transcript-stream.ts`) while it pages the stored entries: a
 * subscriber that goes away stops it there, and a message that settled meanwhile is not drawn
 * twice.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { createNotifyTriggers } from "@appstrate/db/notify";
import { runs } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";
import type { TranscriptEntryBody, TranscriptStreamFrame } from "@appstrate/core/transcript";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedRun } from "../../helpers/seed.ts";
import { dropNotifyTriggers } from "../../helpers/notify-triggers.ts";
import { activeSubscriberCount, initRealtime } from "../../../src/services/realtime.ts";
import {
  appendTranscriptEntries,
  listTranscriptEntries,
} from "../../../src/services/state/transcript.ts";
import { getPubSub } from "../../../src/infra/index.ts";
import { openTranscriptLive } from "../../../src/services/transcript-live.ts";
import { startTranscriptStream } from "../../../src/services/transcript-stream.ts";

const say = (content: string, message?: string) => ({
  kind: "message" as const,
  role: "assistant" as const,
  parts: [{ type: "text" as const, content }],
  ...(message ? { message } : {}),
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
    // Stored without its key: only its settled frame retires it.
    await host.storeMessage(say("Hello"), () =>
      appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [say("Hello")]),
    );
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

  it("stops forwarding a message once its entry, carrying the key, is sent: no settled frame needed", async () => {
    const frames: TranscriptStreamFrame[] = [];
    const stop = await startTranscriptStream({
      id: "transcript-entry-retires",
      scope: { orgId: ctx.orgId },
      owner: { runId },
      withheld: new Set(),
      afterId: undefined,
      send: (frame) => frames.push(frame),
      drained: () => Promise.resolve(),
    });
    const pubsub = await getPubSub();
    const publish = (frame: unknown) =>
      pubsub.publish(`transcript:live:run:${runId}`, JSON.stringify(frame));
    const delta = (message: string, seq: number) => ({
      event: "delta",
      data: { turn_id: runId, message, seq, type: "text", index: 0, delta: `#${seq}` },
    });
    const partial = (message: string, seq: number) => ({
      event: "partial",
      data: {
        turn_id: runId,
        message,
        seq,
        parts: [{ index: 0, type: "text", content: "Hello" }],
      },
    });
    const waitFor = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20);
      expect(done()).toBe(true);
    };
    const key = "msg-retired";
    const other = "msg-other";

    await publish(delta(key, 1));
    await waitFor(() => frames.some((frame) => frame.event === "delta"));
    // Its entry carries the key: sending it retires the message. No `settled` frame is published.
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [say("Hello", key)]);
    await waitFor(() => frames.some((frame) => frame.event === "entry"));
    // Pieces a stream that had not retired the message would forward.
    await publish(delta(key, 2));
    await publish(partial(key, 3));
    await publish(delta(other, 1));
    await waitFor(() =>
      frames.some((frame) => frame.event === "delta" && frame.data.message === other),
    );
    await Bun.sleep(200);
    await stop();

    const ofKey = frames.filter(
      (frame) =>
        (frame.event === "delta" || frame.event === "partial") && frame.data.message === key,
    );
    expect(ofKey.map((frame) => frame.event)).toEqual(["delta"]);
    expect(frames.map((frame) => frame.event)).not.toContain("partial");
    expect(frames.map((frame) => frame.event)).not.toContain("settled");
  });

  /** The stored-entries read, failing on the calls `failOn` names (1-based) and real otherwise. */
  const failingRead =
    (failOn: Set<number>, emptyOn: Set<number> = new Set()): typeof listTranscriptEntries =>
    async (...args) => {
      calls += 1;
      if (failOn.has(calls)) throw new Error("injected read failure");
      if (emptyOn.has(calls)) return [];
      return listTranscriptEntries(...args);
    };
  let calls = 0;
  beforeEach(() => {
    calls = 0;
  });

  const positions = (frames: TranscriptStreamFrame[]): number[] =>
    frames.flatMap((frame) => (frame.event === "entry" ? [Number(frame.data.id)] : []));

  it("stops without `end` on a failed read, and a resume from the last position misses nothing", async () => {
    const frames: TranscriptStreamFrame[] = [];
    let failures = 0;
    // Call 1 is the start's read (empty store); call 2, the first notification's, fails.
    const stop = await startTranscriptStream({
      id: "transcript-read-fails",
      scope: { orgId: ctx.orgId },
      owner: { runId },
      withheld: new Set(),
      afterId: undefined,
      send: (frame) => frames.push(frame),
      drained: () => Promise.resolve(),
      listEntries: failingRead(new Set([2])),
      onFailure: () => failures++,
    });
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [say("one")]);
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [say("two")]);
    for (let i = 0; i < 100 && failures === 0; i++) await Bun.sleep(20);
    await Bun.sleep(200);

    expect(failures).toBe(1);
    expect(frames.map((frame) => frame.event)).not.toContain("end");
    expect(positions(frames)).toEqual([]);
    expect(activeSubscriberCount()).toBe(0);
    await stop();

    const resumed: TranscriptStreamFrame[] = [];
    const stopResumed = await startTranscriptStream({
      id: "transcript-resumed",
      scope: { orgId: ctx.orgId },
      owner: { runId },
      withheld: new Set(),
      afterId: positions(frames).at(-1),
      send: (frame) => resumed.push(frame),
      drained: () => Promise.resolve(),
    });
    expect(positions(resumed)).toHaveLength(2);
    expect(positions(resumed)[0]!).toBeLessThan(positions(resumed)[1]!);
    await stopResumed();
  });

  it("does not send `end` before every stored entry was sent when a read fails as the run ends", async () => {
    await appendTranscriptEntries({ orgId: ctx.orgId }, { runId }, [say("one"), say("two")]);
    const frames: TranscriptStreamFrame[] = [];
    let failures = 0;
    // Call 1 (the start) reads nothing; call 2, the one the run's end triggers, fails.
    const stop = await startTranscriptStream({
      id: "transcript-run-ended-fails",
      scope: { orgId: ctx.orgId },
      owner: { runId },
      withheld: new Set(),
      afterId: undefined,
      send: (frame) => frames.push(frame),
      drained: () => Promise.resolve(),
      listEntries: failingRead(new Set([2]), new Set([1])),
      onFailure: () => failures++,
    });
    await db.update(runs).set({ status: "success" }).where(eq(runs.id, runId));
    for (let i = 0; i < 100 && failures === 0; i++) await Bun.sleep(20);

    expect(failures).toBe(1);
    expect(frames.map((frame) => frame.event)).not.toContain("end");
    expect(positions(frames)).toEqual([]);
    await stop();
  });
});
