// SPDX-License-Identifier: Apache-2.0

/**
 * What the host of a turn publishes while a message is being stored (`services/transcript-live.ts`):
 * nothing of the next one, which a subscriber would otherwise see before the entry it follows.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { TranscriptLiveFrame } from "@appstrate/core/transcript";
import {
  openTranscriptLive,
  requestTranscriptSnapshot,
  subscribeTranscriptLive,
} from "../../../src/services/transcript-live.ts";
import { waitUntil } from "../../helpers/run-connection-fixtures.ts";

describe("the live side of a turn", () => {
  let owner: { runId: string };
  beforeEach(() => {
    owner = { runId: `run_${crypto.randomUUID()}` };
  });

  async function subscribe() {
    const frames: TranscriptLiveFrame[] = [];
    const stop = await subscribeTranscriptLive(owner, (frame) => frames.push(frame));
    /** What was published so far: each frame's event, message and `seq`. */
    const published = async (last: string) => {
      await waitUntil(`the end of ${last}`, async () =>
        frames.some(({ event, data }) => event === "settled" && data.message === last),
      );
      return frames.map(({ event, data }) => [event, data.message, "seq" in data ? data.seq : 0]);
    };
    return { frames, published, stop };
  }

  const text = (delta: string) => ({ type: "text" as const, index: 0, delta });

  it("sends the next message once every one before it is settled, what it holds first", async () => {
    const { frames, published, stop } = await subscribe();
    const host = await openTranscriptLive(owner, "turn");

    host.delta(text("one"));
    const first = host.endMessage();
    host.delta(text("two"));
    const second = host.endMessage();
    host.delta(text("th"));
    host.settled(first);
    host.delta(text("re"));
    host.settled(second);
    host.delta(text("e"));
    const third = host.endMessage();
    host.settled(third);

    expect(await published(third)).toEqual([
      ["delta", first, 1],
      ["settled", first, 0],
      ["settled", second, 0],
      ["partial", third, 2],
      ["delta", third, 3],
      ["settled", third, 0],
    ]);
    expect(frames[3]!.data).toMatchObject({ parts: [{ type: "text", content: "thre" }] });
    await host.close();
    await stop();
  });

  it("waits for a message nothing of which streamed as for any other", async () => {
    const { published, stop } = await subscribe();
    const host = await openTranscriptLive(owner, "turn");

    const silent = host.endMessage();
    host.delta(text("next"));
    host.settled(silent);
    const next = host.endMessage();
    host.settled(next);

    expect(await published(next)).toEqual([
      ["settled", silent, 0],
      ["partial", next, 1],
      ["settled", next, 0],
    ]);
    await host.close();
    await stop();
  });

  it("answers no request for the message in progress while the one before it is being stored", async () => {
    const { frames, published, stop } = await subscribe();
    const host = await openTranscriptLive(owner, "turn");
    // Asked after `host`, as its handler was registered after: its answer says `host` was asked.
    const witness = await openTranscriptLive(owner, "witness");
    witness.delta(text("here"));

    const first = host.endMessage();
    host.delta(text("next"));
    await requestTranscriptSnapshot(owner);
    await waitUntil("the witness's answer", async () =>
      frames.some(({ event }) => event === "partial"),
    );
    host.settled(first);
    const next = host.endMessage();
    host.settled(next);

    const ofHost = (await published(next)).filter(([, key]) => key === first || key === next);
    expect(ofHost).toEqual([
      ["settled", first, 0],
      ["partial", next, 1],
      ["settled", next, 0],
    ]);
    await witness.close();
    await host.close();
    await stop();
  });
});
