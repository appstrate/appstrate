// SPDX-License-Identifier: Apache-2.0

/**
 * The conversations whose first turn has left and that the server has not answered yet. The
 * server creates a conversation on that turn's POST, and the URL adopts its id as the turn leaves:
 * a reader of the conversation's detail mounted then would ask for a row that does not exist yet
 * (a 404). Readers hold their read while the id is here; the turn's first answer takes it out.
 */

import { useSyncExternalStore } from "react";

const awaited = new Set<string>();
const listeners = new Set<() => void>();

/** Mark `id` as awaiting its creation (`true`), or as answered (`false`). */
export function setSessionAwaitingCreation(id: string, awaiting: boolean): void {
  if (awaited.has(id) === awaiting) return;
  if (awaiting) awaited.add(id);
  else awaited.delete(id);
  for (const listener of listeners) listener();
}

export function isSessionAwaitingCreation(id: string | null): boolean {
  return id !== null && awaited.has(id);
}

/** Settles once the server has answered the first turn of `id`; at once for any other. */
export function sessionAnswered(id: string): Promise<void> {
  if (!awaited.has(id)) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = subscribe(() => {
      if (awaited.has(id)) return;
      unsubscribe();
      resolve();
    });
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether the conversation `id` is still awaiting its creation: its detail is not read yet. */
export function useSessionAwaitingCreation(id: string | null): boolean {
  const read = () => isSessionAwaitingCreation(id);
  return useSyncExternalStore(subscribe, read, read);
}
