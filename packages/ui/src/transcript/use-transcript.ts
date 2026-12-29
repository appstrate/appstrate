// SPDX-License-Identifier: Apache-2.0

/**
 * One transcript, as its reader shows it: the stored entries, read page by page, then the live
 * stream (`GET /api/realtime/transcript`) resuming after the last entry held, at every
 * reconnection too, until it ends: a run's stream sends `end` once the run is over, and the
 * transcript is then `complete`, with no connection left open. One without a stream is once its pages
 * are read. The same hook serves a run and a conversation; the caller says where its pages and its
 * stream are ({@link TranscriptSource}).
 *
 * A conversation that went back to an earlier message, or shows another version of one, follows
 * another path: its stream says so with a last `path_changed` frame, its pages by answering
 * {@link PATH_CHANGED}. The transcript is then read again from its start, and what is held stays on
 * screen until all of it is.
 */

import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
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
  /** The live stream's URL, resuming after `after`. Absent: its owner is over, its pages hold it all. */
  streamUrl?: (after: string | null) => string;
  /** Every response the stream's request got that was not a stream, before it is retried or given up on (the host's: a refused persona). */
  onStreamRejected?: (res: Response) => unknown;
}

/** Page reads failing for a reason that asking again may lift are retried, as the app's queries are. */
const PAGE_RETRY_DELAY_MS = 1000;
const PAGE_RETRIES = 1;

/** The stream answered with a refusal the server would repeat (a 4xx other than 429, 404 aside). */
class TranscriptStreamRefused extends Error {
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

type StoredReading = Omit<TranscriptReading, "retry" | "reload">;

const UNREAD: StoredReading = {
  ...EMPTY_TRANSCRIPT,
  status: "loading",
  error: null,
  retrying: false,
};

/** A whole reading under way: its end, and what tells it. */
interface Rereading {
  ended: Promise<readonly PublicTranscriptEntry[]>;
  end: (held: readonly PublicTranscriptEntry[]) => void;
}

/** One transcript, read and followed while something shows it ({@link TranscriptStore.follow}). */
function createTranscriptStore() {
  let snapshot = UNREAD;
  let source: TranscriptSource | null = null;
  let followers = 0;
  let controller: AbortController | null = null;
  // Read to its end, and its owner is over: nothing more is to come.
  let whole = false;
  // What is held is of another path, until it is read again whole: a failed reading stays stale.
  let stale = false;
  let rereading: Rereading | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: StoredReading) => {
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const dispatch = (action: TranscriptAction) => {
    const next = transcriptReducer(snapshot, action);
    if (next !== snapshot) publish({ ...snapshot, ...next });
    if (snapshot.complete) whole = true;
  };
  /** How a reading ended. */
  const settle = (status: TranscriptStatus, error: unknown = null) => {
    publish({ ...snapshot, status, error, retrying: false });
    rereading?.end(snapshot.entries);
    rereading = null;
  };

  const follow = async ({ streamUrl }: TranscriptSource, signal: AbortSignal) => {
    const loadPage = (after: string | null) =>
      readPageWithRetry(() => source!.loadPage(after), signal);
    let reread: PublicTranscriptEntry[] = [];
    let after = stale ? null : snapshot.lastId;
    for (;;) {
      const page = await loadPage(after);
      if (signal.aborted) return;
      if (page === null) return settle("missing");
      if (page === PATH_CHANGED) {
        stale = true;
        reread = [];
        after = null;
        continue;
      }
      const entries = parseTranscriptEntries(page.data);
      if (stale) reread.push(...entries);
      else dispatch({ type: "entries", entries });
      if (!page.hasMore || entries.length === 0) break;
      after = entries[entries.length - 1]!.id;
    }
    if (stale) {
      stale = false;
      dispatch({ type: "replaced", entries: reread });
    }
    if (!streamUrl) dispatch({ type: "ended" });
    settle("ready");
    if (!streamUrl) return;
    await followSseStream(() => streamUrl(snapshot.lastId), signal, {
      onOpen: () => dispatch({ type: "reopened" }),
      onFrame: (frame) => {
        if (frame.event === PATH_CHANGED) return void reload();
        const action = transcriptFrameAction(frame);
        if (action) dispatch(action);
      },
      onRejected: (res) => source?.onStreamRejected?.(res),
      // Nothing reopens it: what is held was read, what follows will not arrive.
      onRefused: (res) => {
        dispatch({ type: "reopened" });
        // Gone since its pages were read (deleted elsewhere): the owner no longer exists.
        if (res.status === 404) settle("missing");
        else settle("error", new TranscriptStreamRefused(res.status));
      },
    });
  };

  /** Starts afresh, or resumes after the last entry held. */
  const read = () => {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    // A failed reading stays failed (and says so) until it reads again; one of another path stays.
    if (snapshot.status === "error") publish({ ...snapshot, retrying: true });
    else if (!stale && snapshot.status !== "loading") publish({ ...snapshot, status: "loading" });
    // Its stream is decided before the first page is read: a run that ends meanwhile may have stored
    // entries that page lacks, which its stream still sends.
    follow(source!, signal).catch((error: unknown) => {
      if (!signal.aborted) settle("error", error);
    });
  };

  /** One under way serves a later change too: the stream it opens says when it missed it. */
  const reload = () => {
    stale = true;
    if (!rereading) {
      let end: Rereading["end"] = () => {};
      const ended = new Promise<readonly PublicTranscriptEntry[]>((resolve) => (end = resolve));
      rereading = { ended, end };
      read();
    }
    return rereading.ended;
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Where it is read from now on. */
    readFrom(next: TranscriptSource) {
      source = next;
    },
    /** However many follow it, it is read once; what is whole is not read again. */
    follow() {
      followers += 1;
      if (followers === 1 && !whole) read();
      return () => {
        followers -= 1;
        if (followers === 0) controller?.abort();
      };
    },
    retry: read,
    reload,
  };
}

type TranscriptStore = ReturnType<typeof createTranscriptStore>;

/** The transcripts a page holds for as long as it is open, whatever shows them, by source key. */
export function createTranscriptHolder() {
  const stores = new Map<string, TranscriptStore>();
  return {
    of(key: string): TranscriptStore {
      const store = stores.get(key) ?? createTranscriptStore();
      stores.set(key, store);
      return store;
    },
  };
}

/** Below it, a transcript is read once, and not again when it comes back on screen. */
export const TranscriptHolderContext = createContext<ReturnType<
  typeof createTranscriptHolder
> | null>(null);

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
  const holder = useContext(TranscriptHolderContext);
  const key = source?.key ?? null;
  const store = useMemo(
    () => (key !== null && holder ? holder.of(key) : createTranscriptStore()),
    [holder, key],
  );
  useEffect(() => {
    if (source) store.readFrom(source);
  }, [source, store]);
  useEffect(() => (key === null ? undefined : store.follow()), [key, store]);

  const held = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return useMemo(() => ({ ...held, retry: store.retry, reload: store.reload }), [held, store]);
}
