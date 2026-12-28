// SPDX-License-Identifier: Apache-2.0

/**
 * One subscriber of a transcript stream (`GET /api/realtime/transcript`, and the MCP
 * `start_run` progress through `followRunTranscript`): the stored entries of one owner after the
 * position the client holds, then the message in progress, then what comes. The caller has decided
 * the subscriber may read the owner; this only orders the frames, and leaves out the messages of a
 * run its reader may not be given (`TranscriptWithheld`).
 *
 * No gap, no duplicate. Positions commit in order per owner (`appendTranscriptEntries` serializes
 * an owner's appends), so reading what is stored after the last position sent can never skip one,
 * and the last position sent is the only cursor. The two live sources are subscribed BEFORE the
 * stored entries are read: the appends (`transcript_entry_insert`, positions only) and the host's
 * frames (pub/sub, see `transcript-live.ts`). What they deliver while the store is paged is held,
 * then handled in arrival order once the page is sent. An append is only a signal that the
 * transcript moved: it reads what is stored after the last position sent (nothing when that
 * position is already past it). A `settled` frame does the same first, so the message's entry
 * always precedes it.
 *
 * A stored assistant entry carries the `message` key its pieces streamed under: sending it retires
 * that message, so no later `partial` or `delta` of it is forwarded, whether or not the `settled`
 * frame ever arrives (pub/sub is best effort). `settled` is for a message that gets no entry (its
 * write failed, or the turn ended with it in progress).
 *
 * A failed read never moves the cursor past an entry it missed, and is never swallowed: the stream
 * stops and tells its caller (`onFailure`), which closes the connection WITHOUT `end`, so the
 * client reconnects and resumes from the last entry it holds.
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
import { ApiError } from "@appstrate/core/api-errors";
import { getErrorMessage } from "@appstrate/core/errors";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { logger } from "../lib/logger.ts";
import type { OrgScope } from "../lib/scope.ts";
import { addTranscriptSubscriber, removeSubscriber } from "./realtime.ts";
import { readRunStatus } from "./state/runs.ts";
import {
  listServedEntries,
  type TranscriptReadOwner,
  type TranscriptWithheld,
} from "./state/transcript.ts";
import { requestTranscriptSnapshot, subscribeTranscriptLive } from "./transcript-live.ts";

/** Entries read per page of the stored transcript. */
const PAGE_SIZE = 200;

/** Deltas held for a message whose snapshot has not arrived yet; past it the oldest are dropped. */
const MAX_HELD_DELTAS = 2_000;

/** Over message keys remembered (retired by an entry, or settled), so a late frame of one is not drawn. */
const MAX_SETTLED_KEYS = 1_000;

type LiveInput =
  | { kind: "insert"; id: number }
  | { kind: "live"; frame: TranscriptLiveFrame }
  /** The conversation changed: maybe its path. */
  | { kind: "conversation_changed" }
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
  /**
   * Called once, after the stream stopped itself, when a read failed: the caller closes the
   * subscriber without `end`, so that it resumes from the last entry it was sent.
   */
  onFailure?: () => void;
  /** The stored-entries read; the database one unless a test injects another. */
  listEntries?: typeof listServedEntries;
}

/** Is `owner` a run that reached a terminal status? */
async function runEnded(scope: OrgScope, owner: TranscriptReadOwner): Promise<boolean> {
  if (!("runId" in owner)) return false;
  const status = await readRunStatus(scope, owner.runId);
  return status !== null && TERMINAL_RUN_STATUSES.has(status);
}

/**
 * Start the stream; resolves with its stop once the stored entries are sent. A run's stream stops
 * itself after `end`, a conversation's after `path_changed`: what its client holds is no longer on
 * the current path. Its stop may still be called, and does nothing more.
 */
export async function startTranscriptStream(
  params: TranscriptStreamParams,
): Promise<() => Promise<void>> {
  const { id, scope, owner, withheld, afterId, send, drained, signal, onFailure } = params;
  const listEntries = params.listEntries ?? listServedEntries;
  // Gone before it started (the route closes a stream whose authorization failed before it
  // starts it): the abort listener below would never fire, and the whole transcript would page.
  if (signal?.aborted) return () => Promise.resolve();
  const floor = afterId ?? 0;
  let lastSent = floor;
  /** Per message key, the last `seq` forwarded. */
  const forwarded = new Map<string, number>();
  /** Per message key, deltas past a gap, waiting for the snapshot that fills it. */
  const held = new Map<string, TranscriptDelta[]>();
  /** Messages that are over (their entry was sent, or `settled` announced), oldest first. */
  const settledKeys = new Set<string>();
  let stopped = false;
  let replaying = true;
  const backlog: LiveInput[] = [];
  let chain: Promise<void> = Promise.resolve();

  /** `key` is over: its pieces are dropped, and none of it is forwarded from now on. */
  const retire = (key: string): void => {
    forwarded.delete(key);
    held.delete(key);
    settledKeys.add(key);
    if (settledKeys.size > MAX_SETTLED_KEYS) settledKeys.delete(settledKeys.values().next().value!);
  };

  const sendEntry = (entry: TranscriptEntry): void => {
    const position = Number(entry.id);
    if (position <= lastSent) return;
    lastSent = position;
    send({ event: "entry", data: toPublicTranscriptEntry(entry) });
    if (entry.kind === "message" && entry.role === "assistant" && entry.message) {
      retire(entry.message);
    }
  };

  /** Send every entry stored after the last one sent. */
  const catchUp = async (): Promise<void> => {
    for (;;) {
      if (stopped || signal?.aborted) return;
      let page: TranscriptEntry[];
      try {
        page = await listEntries(scope, owner, { afterId: lastSent, limit: PAGE_SIZE }, withheld);
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== "chat_head_moved") throw err;
        if (stopped || signal?.aborted) return;
        send({ event: "path_changed", data: "" });
        return stop();
      }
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
        retire(key);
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
    if (input.kind === "insert" && input.id <= lastSent) return;
    await catchUp();
  };

  const enqueue = (input: LiveInput): void => {
    if (stopped) return;
    if (replaying) {
      backlog.push(input);
      return;
    }
    chain = chain.then(() =>
      handle(input).catch(async (err: unknown) => {
        if (stopped) return;
        logger.warn("transcript stream: a read failed, the stream stops", {
          subscriberId: id,
          error: getErrorMessage(err),
        });
        // The caller is told even when releasing the live subscription fails: the connection
        // must close, and the chain must stay usable (a rejection would be unhandled).
        try {
          await stop();
        } catch (stopErr: unknown) {
          logger.warn("transcript stream: stopping after a failed read failed", {
            subscriberId: id,
            error: getErrorMessage(stopErr),
          });
        } finally {
          onFailure?.();
        }
      }),
    );
  };

  addTranscriptSubscriber({
    id,
    orgId: scope.orgId,
    owner,
    onInsert: (entryId) => enqueue({ kind: "insert", id: entryId }),
    ...("runId" in owner
      ? { onRunEnded: () => enqueue({ kind: "run_ended" }) }
      : { onConversationChanged: () => enqueue({ kind: "conversation_changed" }) }),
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
