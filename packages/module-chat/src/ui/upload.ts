// SPDX-License-Identifier: Apache-2.0

import type { UploadResolution } from "@appstrate/shared-types/chat/attachments";

/**
 * `upload://` URI → the stored file the server materialized it into, as the send's `202`
 * reports it (`uploads`). The sent message shows its `upload://` parts until its stored entry
 * arrives; this is what lets its chips open the file meanwhile. Kept with the page. Replaced, not
 * mutated, so the map itself is the `useSyncExternalStore` snapshot.
 */
let resolvedUploads: ReadonlyMap<string, UploadResolution["file"]> = new Map();
const resolvedUploadListeners = new Set<() => void>();

/** Records the stored files a send's uploads became and re-renders the chips reading them. */
export function recordUploadResolutions(uploads: readonly UploadResolution[]): void {
  if (uploads.length === 0) return;
  const next = new Map(resolvedUploads);
  for (const { uri, file } of uploads) next.set(uri, file);
  resolvedUploads = next;
  for (const listener of resolvedUploadListeners) listener();
}

/** `useSyncExternalStore` pair over the resolved uploads. */
export function subscribeResolvedUploads(listener: () => void): () => void {
  resolvedUploadListeners.add(listener);
  return () => resolvedUploadListeners.delete(listener);
}
export function resolvedUploadsSnapshot(): ReadonlyMap<string, UploadResolution["file"]> {
  return resolvedUploads;
}
