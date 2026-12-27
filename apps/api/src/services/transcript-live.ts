// SPDX-License-Identifier: Apache-2.0

/**
 * The live half of a transcript: what the loop hosting a turn streams before its message is
 * stored. Nothing here is stored. It travels over the platform pub/sub (`infra/pubsub`: Redis
 * across replicas, the in-process adapter at tier 0), on two channels per owner:
 *
 * - `transcript:live:<owner>`: the `partial`, `delta` and `settled` frames the host publishes;
 * - `transcript:snapshot:<owner>`: a subscriber's request for the message in progress, which the
 *   host answers with a `partial` on the live channel.
 *
 * The host keeps the snapshot of its message in progress and drops it when the message's entry is
 * handed to the store. A subscriber subscribes to the live channel BEFORE it asks, and the host
 * publishes the answer on the channel its deltas take, after the deltas already in the snapshot,
 * so a late subscriber misses no piece: a delta it holds twice is told apart by its `seq`.
 *
 * A message is published only once every message before it is settled, so a subscriber that joins
 * while one is being stored never sees the next first: that one's entry is readable by then. What
 * the model writes meanwhile goes out as one `partial`. The first message of a turn waits for none.
 */

import {
  applyTranscriptDelta,
  transcriptLiveFrameSchema,
  type TranscriptDelta,
  type TranscriptEntryBody,
  type TranscriptLiveFrame,
  type TranscriptPartial,
} from "@appstrate/core/transcript";
import type { PubSub } from "@appstrate/core/platform-types";
import { getErrorMessage } from "@appstrate/core/errors";
import { getPubSub } from "../infra/index.ts";
import { logger } from "../lib/logger.ts";
import type { TranscriptReadOwner } from "./state/transcript.ts";

/** A live piece as the transcript driver hands it (`@appstrate/runner-pi`'s `TranscriptDelta`). */
type LoopDelta = Pick<TranscriptDelta, "type" | "index" | "delta" | "id" | "name">;

type AssistantEntry = Extract<TranscriptEntryBody, { kind: "message"; role: "assistant" }>;

function ownerKey(owner: TranscriptReadOwner): string {
  return "runId" in owner ? `run:${owner.runId}` : `chat:${owner.chatSessionId}`;
}

const liveChannel = (owner: TranscriptReadOwner) => `transcript:live:${ownerKey(owner)}`;
const snapshotChannel = (owner: TranscriptReadOwner) => `transcript:snapshot:${ownerKey(owner)}`;

/**
 * The adapter allows one handler per channel and process: each channel is subscribed once, and
 * its messages fanned out here to every local handler.
 */
const channels = new Map<
  string,
  { handlers: Set<(message: string) => void>; ready: Promise<void> }
>();

async function listen(
  pubsub: PubSub,
  channel: string,
  handler: (message: string) => void,
): Promise<() => Promise<void>> {
  let entry = channels.get(channel);
  if (!entry) {
    const handlers = new Set<(message: string) => void>();
    const ready = pubsub
      .subscribe(channel, (message) => {
        for (const h of handlers) h(message);
      })
      .catch((err: unknown) => {
        channels.delete(channel);
        throw err;
      });
    entry = { handlers, ready };
    channels.set(channel, entry);
  }
  entry.handlers.add(handler);
  const held = entry;
  try {
    await held.ready;
  } catch (err) {
    held.handlers.delete(handler);
    throw err;
  }
  return async () => {
    held.handlers.delete(handler);
    if (held.handlers.size > 0 || channels.get(channel) !== held) return;
    channels.delete(channel);
    await pubsub.unsubscribe(channel).catch((err: unknown) => {
      logger.warn("transcript live: unsubscribe failed", { channel, error: getErrorMessage(err) });
    });
  };
}

function publish(pubsub: PubSub, channel: string, message: string): void {
  void pubsub.publish(channel, message).catch((err: unknown) => {
    logger.warn("transcript live: publish failed", { channel, error: getErrorMessage(err) });
  });
}

/**
 * Receive the live frames of `owner` until the returned function is called. Resolves once the
 * subscription is acknowledged: a frame published from then on is received.
 */
export async function subscribeTranscriptLive(
  owner: TranscriptReadOwner,
  onFrame: (frame: TranscriptLiveFrame) => void,
): Promise<() => Promise<void>> {
  const channel = liveChannel(owner);
  return listen(await getPubSub(), channel, (message) => {
    let parsed: ReturnType<typeof transcriptLiveFrameSchema.safeParse>;
    try {
      parsed = transcriptLiveFrameSchema.safeParse(JSON.parse(message));
    } catch {
      parsed = transcriptLiveFrameSchema.safeParse(undefined);
    }
    if (!parsed.success) {
      logger.warn("transcript live: unreadable frame dropped", { channel });
      return;
    }
    onFrame(parsed.data);
  });
}

/** Ask the host of `owner`'s turn, wherever it runs, for its message in progress. */
export async function requestTranscriptSnapshot(owner: TranscriptReadOwner): Promise<void> {
  publish(await getPubSub(), snapshotChannel(owner), "");
}

/** The live side of one turn, held by the process running its loop. */
export interface TranscriptLiveHost {
  /** A piece of the message in progress; the first one starts a message. */
  delta(delta: LoopDelta): void;
  /**
   * The message in progress is over: `store` its `entry`, and answer as it does. The snapshot is
   * dropped at the call, and the entry stamped with the key its pieces streamed under (`message`),
   * one drawn now when nothing of it streamed: the stored entry retires the message in progress.
   * The next message is held until this one is settled, which it is whatever the store answered: a
   * message that failed to store has no entry to retire it, and its bubble must not stay.
   */
  storeMessage<T>(entry: AssistantEntry, store: (keyed: AssistantEntry) => Promise<T>): Promise<T>;
  /** The turn is over: a message left in progress is settled (abandoned), the snapshot channel left. */
  close(): Promise<void>;
}

/**
 * Open the live side of `owner`'s turn `turnId` in this process. Refused its snapshot channel, the
 * turn streams all the same: only the requests for its message in progress go unanswered.
 */
export async function openTranscriptLive(
  owner: TranscriptReadOwner,
  turnId: string,
): Promise<TranscriptLiveHost> {
  const pubsub = await getPubSub();
  const channel = liveChannel(owner);
  let current: TranscriptPartial | null = null;
  /** The messages handed to the store and not settled: while there is one, `current` is held. */
  const storing = new Set<string>();
  const send = (frame: TranscriptLiveFrame) => publish(pubsub, channel, JSON.stringify(frame));
  const sendSnapshot = () => {
    if (current && storing.size === 0) send({ event: "partial", data: current });
  };
  const settled = (key: string) => {
    send({ event: "settled", data: { turn_id: turnId, message: key } });
    if (storing.delete(key)) sendSnapshot();
  };

  const stopAnswering = await listen(pubsub, snapshotChannel(owner), sendSnapshot).catch(
    (err: unknown) => {
      logger.warn("transcript live: no snapshot channel", { turnId, error: getErrorMessage(err) });
    },
  );

  return {
    delta(piece) {
      current ??= { turn_id: turnId, message: crypto.randomUUID(), seq: 0, parts: [] };
      const data = {
        turn_id: turnId,
        message: current.message,
        seq: current.seq + 1,
        type: piece.type,
        index: piece.index,
        delta: piece.delta,
        ...(piece.id ? { id: piece.id } : {}),
        ...(piece.name ? { name: piece.name } : {}),
      };
      current = applyTranscriptDelta(current, data);
      if (storing.size === 0) send({ event: "delta", data });
    },
    // No `await` before `store` is called: a piece that comes next is the next message's.
    async storeMessage(entry, store) {
      const key = current?.message ?? crypto.randomUUID();
      current = null;
      storing.add(key);
      try {
        return await store({ ...entry, message: key });
      } finally {
        settled(key);
      }
    },
    async close() {
      const key = current?.message;
      current = null;
      if (key) settled(key);
      await stopAnswering?.();
    },
  };
}
