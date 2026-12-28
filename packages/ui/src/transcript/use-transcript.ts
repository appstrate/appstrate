// SPDX-License-Identifier: Apache-2.0

/**
 * One transcript, as its reader shows it: the stored entries, read page by page, then the live
 * stream (`GET /api/realtime/transcript`) resuming after the last entry held, at every
 * reconnection too, until it ends: a run's stream sends `end` once the run is over, and the
 * transcript is then `complete`, with no connection left open. The same hook serves a run and a
 * conversation; the caller says where its pages and its stream are ({@link TranscriptSource}).
 *
 * A conversation that went back to an earlier message, or shows another version of one, follows
 * another path: its stream says so with a last `path_changed` frame, its pages by answering
 * {@link PATH_CHANGED}. The transcript is then read again from its start, and what is held stays on
 * screen until all of it is.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { followSseStream, sleepUnlessAborted } from "../sse-reconnect.ts";
import {
  EMPTY_TRANSCRIPT,
  parseTranscriptEntries,
  transcriptFrameAction,
  transcriptReducer,
  type TranscriptAction,
  type TranscriptState,
} from "./transcript-state.ts";

/** Entries read per page, whichever transcript. */
export const TRANSCRIPT_PAGE = 500;

/** What is held is no longer the transcript: the stream's last frame then, and a page's answer. */
export const PATH_CHANGED = "path_changed";

/** Where one transcript is read. */
export interface TranscriptSource {
  /** Changes exactly when another transcript is followed (owner, organization, preview). */
  key: string;
  /**
   * The stored entries after `after` (`null`: from the first), one page; `null` when the caller
   * reads no such transcript (its owner's 404), {@link PATH_CHANGED} when `after` is not part of it
   * any more.
   */
  loadPage(
    after: string | null,
  ): Promise<{ data: readonly unknown[]; hasMore: boolean } | typeof PATH_CHANGED | null>;
  /** The live stream's URL, resuming after `after`. Absent: the stored entries only. */
  streamUrl?: (after: string | null) => string;
  /** Every response the stream's request got that was not a stream, before it is retried or given up on (the host's: a refused persona). */
  onStreamRejected?: (res: Response) => unknown;
}

/** Page reads failing for a reason that asking again may lift are retried, as the app's queries are. */
const PAGE_RETRY_DELAY_MS = 1000;
const PAGE_RETRIES = 1;

/** The stream answered with a refusal the server would repeat (a 4xx other than 429, 404 aside). */
export class TranscriptStreamRefused extends Error {
  constructor(readonly status: number) {
    super(`transcript stream refused (${status})`);
  }
}

/** The status the stream was refused with, when `error` is that refusal; `null` otherwise. */
export function transcriptStreamRefusal(error: unknown): number | null {
  return error instanceof TranscriptStreamRefused ? error.status : null;
}

/** A failure carrying no HTTP answer, or a 5xx, 408 or 429; a refusal comes back unchanged. */
export function isTransientFailure(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status !== "number") return true;
  return status >= 500 || status === 408 || status === 429;
}

/**
 * `missing`: the owner does not exist for the caller (a page or the stream answered 404). `error`:
 * the transcript could not be read in full (a page, or the stream refused): the entries held are a
 * part of it. A retry keeps `error` until it reads again: what is held stays a part meanwhile.
 */
export type TranscriptStatus = "loading" | "ready" | "missing" | "error";

export interface TranscriptReading extends TranscriptState {
  status: TranscriptStatus;
  /** The failure behind `error`. */
  error: unknown;
  /** A retry after an `error` is under way. */
  retrying: boolean;
  /** After an `error`: reads again from the last entry held. */
  retry: () => void;
  /**
   * Reads the transcript again from its start: its path changed. Resolves to what is held once that
   * reading ended, or failed.
   */
  reload: () => Promise<readonly PublicTranscriptEntry[]>;
}

interface Snapshot extends StoredReading {
  key: string | null;
}

type StoredReading = Omit<TranscriptReading, "retry" | "reload">;

const IDLE: Snapshot = {
  ...EMPTY_TRANSCRIPT,
  key: null,
  status: "loading",
  error: null,
  retrying: false,
};

/** A whole reading under way: its end, and what tells it. */
interface Rereading {
  ended: Promise<readonly PublicTranscriptEntry[]>;
  end: (held: readonly PublicTranscriptEntry[]) => void;
}

function createTranscriptStore() {
  let snapshot = IDLE;
  // What is held is of another path, until it is read again whole: a failed reading stays stale.
  let stale = false;
  let rereading: Rereading | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: Snapshot) => {
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const endReading = () => {
    rereading?.end(snapshot.entries);
    rereading = null;
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset(key: string) {
      stale = false;
      publish({ ...IDLE, key });
      endReading();
    },
    isStale: () => stale,
    markStale() {
      stale = true;
    },
    /** One under way serves a later change too: the stream it opens says when it missed it. */
    reread(start: () => void) {
      stale = true;
      if (!rereading) {
        let end: Rereading["end"] = () => {};
        const ended = new Promise<readonly PublicTranscriptEntry[]>((resolve) => (end = resolve));
        rereading = { ended, end };
        start();
      }
      return rereading.ended;
    },
    replace(entries: readonly PublicTranscriptEntry[]) {
      stale = false;
      publish({ ...snapshot, ...transcriptReducer(snapshot, { type: "replaced", entries }) });
    },
    dispatch(action: TranscriptAction) {
      const next = transcriptReducer(snapshot, action);
      if (next !== snapshot) publish({ ...snapshot, ...next });
    },
    /** How a reading ended. */
    setStatus(status: TranscriptStatus, error: unknown = null) {
      publish({ ...snapshot, status, error, retrying: false });
      endReading();
    },
    /** A retry starts: a failed reading stays failed (and says so) until it reads again. */
    retrying: () =>
      publish(
        snapshot.status === "error"
          ? { ...snapshot, retrying: true }
          : { ...snapshot, status: "loading", error: null, retrying: false },
      ),
  };
}

/** One page read, asked again after a transient failure, as the app's queries are. */
export async function readPageWithRetry<T>(
  read: () => Promise<T>,
  signal: AbortSignal,
  sleep: (ms: number, signal: AbortSignal) => Promise<void> = sleepUnlessAborted,
): Promise<T> {
  for (let failures = 0; ; failures++) {
    try {
      return await read();
    } catch (error) {
      if (signal.aborted || failures >= PAGE_RETRIES || !isTransientFailure(error)) throw error;
      await sleep(PAGE_RETRY_DELAY_MS, signal);
    }
  }
}

/** Follows `source` while mounted; `null` follows nothing. */
export function useTranscript(source: TranscriptSource | null): TranscriptReading {
  const [store] = useState(createTranscriptStore);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const reload = useCallback(() => store.reread(retry), [store, retry]);
  const sourceRef = useRef(source);
  useEffect(() => {
    sourceRef.current = source;
  });
  const key = source?.key ?? null;

  useEffect(() => {
    if (key === null) return;
    // Another transcript starts afresh; the same one (a retry) resumes after the last entry held.
    if (store.getSnapshot().key !== key) store.reset(key);
    else if (!store.isStale() || store.getSnapshot().status === "error") store.retrying();
    const controller = new AbortController();
    const { signal } = controller;
    // Decided before the first page is read: a run that ends meanwhile may have stored entries that
    // page lacks, which its stream still sends.
    const { streamUrl } = sourceRef.current!;
    const loadPage = (after: string | null) =>
      readPageWithRetry(() => sourceRef.current!.loadPage(after), signal);
    const follow = async () => {
      let reread: PublicTranscriptEntry[] = [];
      let after = store.isStale() ? null : store.getSnapshot().lastId;
      for (;;) {
        const page = await loadPage(after);
        if (signal.aborted) return;
        if (page === null) return store.setStatus("missing");
        if (page === PATH_CHANGED) {
          store.markStale();
          reread = [];
          after = null;
          continue;
        }
        const entries = parseTranscriptEntries(page.data);
        if (store.isStale()) reread.push(...entries);
        else store.dispatch({ type: "entries", entries });
        if (!page.hasMore || entries.length === 0) break;
        after = entries[entries.length - 1]!.id;
      }
      if (store.isStale()) store.replace(reread);
      store.setStatus("ready");
      if (!streamUrl) return;
      await followSseStream(() => streamUrl(store.getSnapshot().lastId), signal, {
        onOpen: () => store.dispatch({ type: "reopened" }),
        onFrame: (frame) => {
          if (frame.event === PATH_CHANGED) return void reload();
          const action = transcriptFrameAction(frame);
          if (action) store.dispatch(action);
        },
        onRejected: (res) => sourceRef.current?.onStreamRejected?.(res),
        // Nothing reopens it: what is held was read, what follows will not arrive.
        onRefused: (res) => {
          store.dispatch({ type: "reopened" });
          // Gone since its pages were read (deleted elsewhere): the owner no longer exists.
          if (res.status === 404) store.setStatus("missing");
          else store.setStatus("error", new TranscriptStreamRefused(res.status));
        },
      });
    };
    follow().catch((error: unknown) => {
      if (!signal.aborted) store.setStatus("error", error);
    });
    return () => controller.abort();
  }, [key, store, attempt, reload]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // Until the effect resets the store, it still holds the transcript followed before.
  const held = snapshot.key === key ? snapshot : IDLE;
  return useMemo(() => ({ ...held, retry, reload }), [held, retry, reload]);
}
