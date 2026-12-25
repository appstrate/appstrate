// SPDX-License-Identifier: Apache-2.0

/**
 * One transcript, as its reader shows it: the stored entries, read page by page, then the live
 * stream (`GET /api/realtime/transcript`) resuming after the last entry held, at every
 * reconnection too, until it ends: a run's stream sends `end` once the run is over, and the
 * transcript is then `complete`, with no connection left open. The same hook serves a run and a
 * conversation; the caller says where its pages and its stream are ({@link TranscriptSource}).
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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

/** Where one transcript is read. */
export interface TranscriptSource {
  /** Changes exactly when another transcript is followed (owner, organization, preview). */
  key: string;
  /**
   * The stored entries after `after` (`null`: from the first), one page; `null` when the caller
   * reads no such transcript (its owner's 404).
   */
  loadPage(after: string | null): Promise<{ data: readonly unknown[]; hasMore: boolean } | null>;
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
}

interface Snapshot extends StoredReading {
  key: string | null;
}

type StoredReading = Omit<TranscriptReading, "retry">;

const IDLE: Snapshot = {
  ...EMPTY_TRANSCRIPT,
  key: null,
  status: "loading",
  error: null,
  retrying: false,
};

function createTranscriptStore() {
  let snapshot = IDLE;
  const listeners = new Set<() => void>();
  const publish = (next: Snapshot) => {
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset: (key: string) => publish({ ...IDLE, key }),
    dispatch(action: TranscriptAction) {
      const next = transcriptReducer(snapshot, action);
      if (next !== snapshot) publish({ ...snapshot, ...next });
    },
    setStatus: (status: TranscriptStatus, error: unknown = null) =>
      publish({ ...snapshot, status, error, retrying: false }),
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
  const sourceRef = useRef(source);
  useEffect(() => {
    sourceRef.current = source;
  });
  const key = source?.key ?? null;

  useEffect(() => {
    if (key === null) return;
    // Another transcript starts afresh; the same one (a retry) resumes after the last entry held.
    if (store.getSnapshot().key !== key) store.reset(key);
    else store.retrying();
    const controller = new AbortController();
    const { signal } = controller;
    // Decided before the first page is read: a run that ends meanwhile may have stored entries that
    // page lacks, which its stream still sends.
    const { streamUrl } = sourceRef.current!;
    const loadPage = (after: string | null) =>
      readPageWithRetry(() => sourceRef.current!.loadPage(after), signal);
    const follow = async () => {
      let after: string | null = store.getSnapshot().lastId;
      for (;;) {
        const page = await loadPage(after);
        if (signal.aborted) return;
        if (page === null) return store.setStatus("missing");
        const entries = parseTranscriptEntries(page.data);
        store.dispatch({ type: "entries", entries });
        if (!page.hasMore || entries.length === 0) break;
        after = store.getSnapshot().lastId;
      }
      store.setStatus("ready");
      if (!streamUrl) return;
      await followSseStream(() => streamUrl(store.getSnapshot().lastId), signal, {
        onOpen: () => store.dispatch({ type: "reopened" }),
        onFrame: (frame) => {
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
  }, [key, store, attempt]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // Until the effect resets the store, it still holds the transcript followed before.
  const held = snapshot.key === key ? snapshot : IDLE;
  return useMemo(() => ({ ...held, retry }), [held, retry]);
}
