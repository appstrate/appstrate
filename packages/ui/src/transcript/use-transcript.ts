// SPDX-License-Identifier: Apache-2.0

/**
 * One transcript, as its reader shows it: the stored entries, read page by page, then the live
 * stream (`GET /api/realtime/transcript`) resuming after the last entry held, at every
 * reconnection too, until it ends: a run's stream sends `end` once the run is over, and the
 * transcript is then `complete`, with no connection left open. The same hook serves a run and a
 * conversation; the caller says where its pages and its stream are ({@link TranscriptSource}).
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { followSseStream } from "../sse-reconnect.ts";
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
}

/** `missing`: the owner does not exist for the caller. `error`: a page could not be read. */
export type TranscriptStatus = "loading" | "ready" | "missing" | "error";

export interface TranscriptReading extends TranscriptState {
  status: TranscriptStatus;
  /** The failure behind `error`. */
  error: unknown;
}

interface Snapshot extends TranscriptReading {
  key: string | null;
}

const IDLE: Snapshot = { ...EMPTY_TRANSCRIPT, key: null, status: "loading", error: null };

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
      publish({ ...snapshot, status, error }),
  };
}

/** Follows `source` while mounted; `null` follows nothing. */
export function useTranscript(source: TranscriptSource | null): TranscriptReading {
  const [store] = useState(createTranscriptStore);
  const sourceRef = useRef(source);
  useEffect(() => {
    sourceRef.current = source;
  });
  const key = source?.key ?? null;

  useEffect(() => {
    if (key === null) return;
    store.reset(key);
    const controller = new AbortController();
    const { signal } = controller;
    const follow = async () => {
      let after: string | null = null;
      for (;;) {
        const page = await sourceRef.current!.loadPage(after);
        if (signal.aborted) return;
        if (page === null) return store.setStatus("missing");
        const entries = parseTranscriptEntries(page.data);
        store.dispatch({ type: "entries", entries });
        if (!page.hasMore || entries.length === 0) break;
        after = store.getSnapshot().lastId;
      }
      store.setStatus("ready");
      const streamUrl = sourceRef.current!.streamUrl;
      if (!streamUrl) return;
      await followSseStream(() => streamUrl(store.getSnapshot().lastId), signal, {
        onOpen: () => store.dispatch({ type: "reopened" }),
        onFrame: (frame) => {
          const action = transcriptFrameAction(frame);
          if (action) store.dispatch(action);
        },
      });
    };
    follow().catch((error: unknown) => {
      if (!signal.aborted) store.setStatus("error", error);
    });
    return () => controller.abort();
  }, [key, store]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // Until the effect resets the store, it still holds the transcript followed before.
  return snapshot.key === key ? snapshot : IDLE;
}
