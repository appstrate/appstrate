// SPDX-License-Identifier: Apache-2.0

/**
 * What the host of a turn publishes while a message is being stored (`services/transcript-live.ts`):
 * nothing of the next one, which a subscriber would otherwise see before the entry it follows.
 */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { TranscriptLiveFrame } from "@appstrate/core/transcript";
import { getPubSub } from "../../../src/infra/index.ts";
import { logger } from "../../../src/lib/logger.ts";
import {
  openTranscriptLive,
  requestTranscriptSnapshot,
  subscribeTranscriptLive,
  type TranscriptLiveHost,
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

  const ENTRY = {
    kind: "message" as const,
    role: "assistant" as const,
    parts: [{ type: "text" as const, content: "stored" }],
  };

  /** Hands `host`'s message to a store that answers once `answered`; `key` is the one it got. */
  function hand(host: TranscriptLiveHost) {
    const store = Promise.withResolvers<void>();
    let key: string | undefined;
    const stored = host.storeMessage(ENTRY, (keyed) => {
      key = keyed.message;
      return store.promise;
    });
    const answered = () => {
      store.resolve();
      return stored;
    };
    return { key: key!, answered };
  }

  it("sends the next message once every one before it is settled, what it holds first", async () => {
    const { frames, published, stop } = await subscribe();
    const host = await openTranscriptLive(owner, "turn");

    host.delta(text("one"));
    const first = hand(host);
    host.delta(text("two"));
    const second = hand(host);
    host.delta(text("th"));
    await first.answered();
    host.delta(text("re"));
    await second.answered();
    host.delta(text("e"));
    const third = hand(host);
    await third.answered();

    expect(await published(third.key)).toEqual([
      ["delta", first.key, 1],
      ["settled", first.key, 0],
      ["settled", second.key, 0],
      ["partial", third.key, 2],
      ["delta", third.key, 3],
      ["settled", third.key, 0],
    ]);
    expect(frames[3]!.data).toMatchObject({ parts: [{ type: "text", content: "thre" }] });
    await host.close();
    await stop();
  });

  it("waits for a message nothing of which streamed as for any other", async () => {
    const { published, stop } = await subscribe();
    const host = await openTranscriptLive(owner, "turn");

    const silent = hand(host);
    host.delta(text("next"));
    await silent.answered();
    const next = hand(host);
    await next.answered();

    expect(await published(next.key)).toEqual([
      ["settled", silent.key, 0],
      ["partial", next.key, 1],
      ["settled", next.key, 0],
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

    const first = hand(host);
    host.delta(text("next"));
    await requestTranscriptSnapshot(owner);
    await waitUntil("the witness's answer", async () =>
      frames.some(({ event }) => event === "partial"),
    );
    await first.answered();
    const next = hand(host);
    await next.answered();

    const ofHost = (await published(next.key)).filter(
      ([, key]) => key === first.key || key === next.key,
    );
    expect(ofHost).toEqual([
      ["settled", first.key, 0],
      ["partial", next.key, 1],
      ["settled", next.key, 0],
    ]);
    await witness.close();
    await host.close();
    await stop();
  });

  it("stores the entry under the key its pieces streamed under, and answers as the store does", async () => {
    const { frames, published, stop } = await subscribe();
    const host = await openTranscriptLive(owner, "turn");

    host.delta(text("stored"));
    const keyed = await host.storeMessage(ENTRY, async (entry) => entry);

    expect(await published(keyed.message!)).toEqual([
      ["delta", keyed.message!, 1],
      ["settled", keyed.message!, 0],
    ]);
    expect(frames).toHaveLength(2);
    expect(keyed).toEqual({ ...ENTRY, message: keyed.message! });
    expect(ENTRY).not.toHaveProperty("message");
    await host.close();
    await stop();
  });

  it("settles a message the store refused, whose refusal reaches the caller", async () => {
    const { published, stop } = await subscribe();
    const host = await openTranscriptLive(owner, "turn");
    let refused = "";

    host.delta(text("lost"));
    const stored = host.storeMessage(ENTRY, async (entry) => {
      refused = entry.message!;
      throw new Error("store down");
    });
    host.delta(text("next"));
    await expect(stored).rejects.toThrow("store down");
    const next = hand(host);
    await next.answered();

    expect(await published(next.key)).toEqual([
      ["delta", refused, 1],
      ["settled", refused, 0],
      ["partial", next.key, 1],
      ["settled", next.key, 0],
    ]);
    await host.close();
    await stop();
  });

  it("streams all the same, warning once, when it cannot be asked for its message in progress", async () => {
    const { published, stop } = await subscribe();
    const warn = spyOn(logger, "warn");
    const refused = spyOn(await getPubSub(), "subscribe").mockRejectedValueOnce(new Error("down"));
    try {
      const host = await openTranscriptLive(owner, "turn");
      host.delta(text("one"));
      const only = hand(host);
      await only.answered();

      expect(await published(only.key)).toEqual([
        ["delta", only.key, 1],
        ["settled", only.key, 0],
      ]);
      await host.close();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      refused.mockRestore();
      warn.mockRestore();
      await stop();
    }
  });
});
