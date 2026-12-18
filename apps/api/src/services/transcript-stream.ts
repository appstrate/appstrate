// SPDX-License-Identifier: Apache-2.0

/**
 * One subscriber of a transcript stream (`GET /api/realtime/transcript`, and the MCP
 * `run_and_wait` progress through `followRunTranscript`): the stored entries of one owner after the
 * position the client holds, then the message in progress, then what comes. The caller has decided
 * the subscriber may read the owner; this only orders the frames, and leaves out the messages of a
 * run its reader may not be given (`TranscriptWithheld`).
 *
 * No gap, no duplicate. Positions commit in order per owner (`appendTranscriptEntries` serializes
 * an owner's appends), so a position past the last one sent never leaves an earlier one to come.
 * The two live sources are subscribed BEFORE the stored entries are read:
 * the appends (`transcript_entry_insert`, positions only) and the host's frames (pub/sub, see
 * `transcript-live.ts`). What they deliver while the store is paged is held, then handled in
 * arrival order once the page is sent; an append is read by its position and skipped when that
 * position was sent already. A `settled` frame first reads what was stored since the last entry
 * sent, so the message's entry always precedes it.
 *
 * A run's transcript is finite: once the run is terminal, the stream sends what was stored since
 * the last entry sent, then `end`, and stops. A run's entries are all stored before its terminal
 * status commits (the ingestion CAS and the finalize CAS lock the same `runs` row; the finalize's
 * own step is written in its transaction), so that last read misses none. The run's status is read
 * once the subscriber is registered, so a run that ends while the stored entries are paged ends
 * the stream after them either way. A conversation never ends.
 */

import {
  toPublicTranscriptEntry,
  type TranscriptDelta,
  type TranscriptEntry,
  type TranscriptLiveFrame,
  type TranscriptStreamFrame,
} from "@appstrate/core/transcript";
import { getErrorMessage } from "@appstrate/core/errors";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { logger } from "../lib/logger.ts";
import type { OrgScope } from "../lib/scope.ts";
import { addTranscriptSubscriber, removeSubscriber } from "./realtime.ts";
import { readRunStatus } from "./state/runs.ts";
import {
  listTranscriptEntries,
  readTranscriptEntry,
  type TranscriptReadOwner,
  type TranscriptWithheld,
} from "./state/transcript.ts";
import { requestTranscriptSnapshot, subscribeTranscriptLive } from "./transcript-live.ts";

/** Entries read per page of the stored transcript. */
const PAGE_SIZE = 200;

/** Deltas held for a message whose snapshot has not arrived yet; past it the oldest are dropped. */
const MAX_HELD_DELTAS = 2_000;

/** Settled message keys remembered, so a frame of one arriving late is not drawn again. */
const MAX_SETTLED_KEYS = 1_000;

type LiveInput =
  | { kind: "insert"; id: number }
  | { kind: "live"; frame: TranscriptLiveFrame }
  | { kind: "run_ended" };

export interface TranscriptStreamParams {
  /** The subscriber id, unique per stream. */
  id: string;
  scope: OrgScope;
  owner: TranscriptReadOwner;
  /** The message roles of a run's transcript its reader is not given; none for a conversation. */
  withheld: TranscriptWithheld;
  /** The last entry the client holds; absent: from the first. */
  afterId: number | undefined;
  send: (frame: TranscriptStreamFrame) => void;
  /** Resolves once what was sent is written: the stored transcript is paged at the client's pace. */
  drained: () => Promise<void>;
  /** Aborted when the subscriber goes away: the start ends, and nothing it opened stays open. */
  signal?: AbortSignal;
}

/** Is `owner` a run that reached a terminal status? */
async function runEnded(scope: OrgScope, owner: TranscriptReadOwner): Promise<boolean> {
  if (!("runId" in owner)) return false;
  const status = await readRunStatus(scope, owner.runId);
  return status !== null && TERMINAL_RUN_STATUSES.has(status);
}

/**
 * Start the stream; resolves with its stop once the stored entries are sent. A run's stream stops
 * itself after `end`; its stop may still be called, and does nothing more.
 */
export async function startTranscriptStream(
  params: TranscriptStreamParams,
): Promise<() => Promise<void>> {
  const { id, scope, owner, withheld, afterId, send, drained, signal } = params;
  // Gone before it started (the route closes a stream whose authorization failed before it
  // starts it): the abort listener below would never fire, and the whole transcript would page.
  if (signal?.aborted) return () => Promise.resolve();
  const floor = afterId ?? 0;
  const sent = new Set<number>();
  let lastSent = floor;
  /** Per message key, the last `seq` forwarded. */
  const forwarded = new Map<string, number>();
  /** Per message key, deltas past a gap, waiting for the snapshot that fills it. */
  const held = new Map<string, TranscriptDelta[]>();
  /** Messages announced `settled`, oldest first. */
  const settledKeys = new Set<string>();
  let stopped = false;
  let replaying = true;
  const backlog: LiveInput[] = [];
  let chain: Promise<void> = Promise.resolve();

  const sendEntry = (entry: TranscriptEntry): void => {
    const position = Number(entry.id);
    if (position <= floor || sent.has(position)) return;
    sent.add(position);
    if (position > lastSent) lastSent = position;
    send({ event: "entry", data: toPublicTranscriptEntry(entry) });
  };

  /** Send every entry stored after the last one sent. */
  const catchUp = async (): Promise<void> => {
    for (;;) {
      if (stopped || signal?.aborted) return;
      const page = await listTranscriptEntries(
        scope,
        owner,
        { afterId: lastSent, limit: PAGE_SIZE },
        withheld,
      );
      if (stopped || signal?.aborted) return;
      for (const entry of page) sendEntry(entry);
      if (page.length < PAGE_SIZE) return;
      await drained();
    }
  };

  /** Forward the held deltas of `key` that now follow without a gap. */
  const flushHeld = (key: string): void => {
    const waiting = held.get(key);
    if (!waiting) return;
    waiting.sort((a, b) => a.seq - b.seq);
    let last = forwarded.get(key) ?? 0;
    const rest: TranscriptDelta[] = [];
    for (const delta of waiting) {
      if (delta.seq <= last) continue;
      if (delta.seq === last + 1) {
        send({ event: "delta", data: delta });
        last = delta.seq;
      } else rest.push(delta);
    }
    forwarded.set(key, last);
    if (rest.length > 0) held.set(key, rest);
    else held.delete(key);
  };

  const handleLive = async (frame: TranscriptLiveFrame): Promise<void> => {
    const key = frame.data.message;
    if (frame.event !== "settled" && settledKeys.has(key)) return;
    switch (frame.event) {
      case "partial": {
        if (frame.data.seq <= (forwarded.get(key) ?? 0)) return;
        send(frame);
        forwarded.set(key, frame.data.seq);
        flushHeld(key);
        return;
      }
      case "delta": {
        const last = forwarded.get(key) ?? 0;
        if (frame.data.seq <= last) return;
        if (frame.data.seq === last + 1) {
          send(frame);
          forwarded.set(key, frame.data.seq);
          flushHeld(key);
          return;
        }
        // Joined mid-message: the snapshot asked for fills the gap.
        const waiting = held.get(key) ?? [];
        waiting.push(frame.data);
        if (waiting.length > MAX_HELD_DELTAS) waiting.shift();
        held.set(key, waiting);
        return;
      }
      case "settled":
        await catchUp();
        if (stopped) return;
        forwarded.delete(key);
        held.delete(key);
        settledKeys.add(key);
        if (settledKeys.size > MAX_SETTLED_KEYS)
          settledKeys.delete(settledKeys.values().next().value!);
        send(frame);
        return;
    }
  };

  const handle = async (input: LiveInput): Promise<void> => {
    if (stopped) return;
    if (input.kind === "live") return handleLive(input.frame);
    if (input.kind === "run_ended") {
      await catchUp();
      if (stopped) return;
      send({ event: "end", data: "" });
      return stop();
    }
    if (input.id <= floor || sent.has(input.id)) return;
    const entry = await readTranscriptEntry(scope, owner, input.id, withheld);
    if (entry && !stopped) sendEntry(entry);
  };

  const enqueue = (input: LiveInput): void => {
    if (stopped) return;
    if (replaying) {
      backlog.push(input);
      return;
    }
    chain = chain.then(() =>
      handle(input).catch((err: unknown) => {
        logger.warn("transcript stream: a live frame failed", {
          subscriberId: id,
          error: getErrorMessage(err),
        });
      }),
    );
  };

  addTranscriptSubscriber({
    id,
    orgId: scope.orgId,
    owner,
    onInsert: (entryId) => enqueue({ kind: "insert", id: entryId }),
    ...("runId" in owner ? { onRunEnded: () => enqueue({ kind: "run_ended" }) } : {}),
  });
  let stopLive: (() => Promise<void>) | undefined;
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopped = true;
    backlog.length = 0;
    removeSubscriber(id);
    stopping ??= Promise.resolve(stopLive?.());
    return stopping;
  };
  signal?.addEventListener("abort", () => void stop(), { once: true });
  try {
    const release = await subscribeTranscriptLive(owner, (frame) =>
      enqueue({ kind: "live", frame }),
    );
    stopLive = release;
    // Aborted while subscribing: `stop` ran before there was a subscription to release.
    if (stopped) await release();
    // An ended run has no message in progress: its stream ends after the stored entries.
    else if (await runEnded(scope, owner)) enqueue({ kind: "run_ended" });
    else await requestTranscriptSnapshot(owner);
    await catchUp();
  } catch (err) {
    await stop();
    throw err;
  }
  if (stopped) return stop;
  replaying = false;
  // A message settled while the stored entries were paged: its entry was sent, so its pieces are not.
  const settledMeanwhile = new Set(
    backlog.flatMap((input) =>
      input.kind === "live" && input.frame.event === "settled" ? [input.frame.data.message] : [],
    ),
  );
  for (const input of backlog.splice(0)) {
    if (
      input.kind === "live" &&
      input.frame.event !== "settled" &&
      settledMeanwhile.has(input.frame.data.message)
    ) {
      continue;
    }
    enqueue(input);
  }
  return stop;
}
