// SPDX-License-Identifier: Apache-2.0

// A run's `file_published` steps: every surface following a live run re-reads its files on each.

import { useEffect, useEffectEvent, useState } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { TranscriptReading } from "./use-transcript.ts";

export function publishedFileCount(entries: readonly PublicTranscriptEntry[]): number {
  return entries.filter((entry) => entry.kind === "step" && entry.type === "file_published").length;
}

/**
 * Says when the run published a file since it was last asked. The first count seen is news only
 * with `firstReadIsNews` (a reader whose file list was not read with the transcript's first page);
 * every growth after it is news.
 */
export function publishedFilesWatcher(firstReadIsNews = false): (count: number) => boolean {
  let seen: number | null = null;
  return (count) => {
    const news = seen === null ? firstReadIsNews && count > 0 : count > seen;
    if (seen === null || count > seen) seen = count;
    return news;
  };
}

/** Calls `onPublished` each time `transcript` announces a file its reader has not seen yet. */
export function usePublishedFiles(
  transcript: TranscriptReading,
  onPublished: (() => void) | undefined,
  { firstReadIsNews = false }: { firstReadIsNews?: boolean } = {},
): void {
  const [watch] = useState(() => publishedFilesWatcher(firstReadIsNews));
  const count = publishedFileCount(transcript.entries);
  const ready = transcript.status === "ready";
  const announce = useEffectEvent(() => onPublished?.());
  useEffect(() => {
    if (ready && watch(count)) announce();
  }, [count, ready, watch]);
}
