// SPDX-License-Identifier: Apache-2.0

/**
 * How a change moves the query cache, whoever reports it: the change feed (`lib/change-feed.ts`)
 * for the resources the database announces, a write helper for the reads no feed covers yet.
 * Everything goes through {@link applyCacheEffects}, so one change seen twice costs one read,
 * never a cancelled read and a second one.
 *
 * Two kinds of effect:
 * - `deleted`: the resource is gone. Every query that reads it (its key's path parameters name
 *   it) is cancelled and never re-read; the inactive ones leave the cache, the mounted ones leave
 *   it with the screen that shows them. The lists of the refreshed reads drop it at once
 *   ({@link pruneIds}), so it disappears in one frame instead of read by read as each answers.
 * - `refresh`: a family of reads may have moved. Each is re-read once, unless it is already being
 *   read since the change, which is fresh by construction: it is joined, never restarted.
 *
 * Effects apply synchronously, so a caller reading the cache right after sees them.
 */

import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * The path parameters a typed-client key names: the resources it reads. `[method, path, init]`,
 * or `[method, path, "paged", init]` for a keyset-paged read (`pagedQueryKey`).
 */
function queryPathParams(queryKey: QueryKey): Readonly<Record<string, unknown>> {
  const init = (queryKey[2] === "paged" ? queryKey[3] : queryKey[2]) as
    { params?: { path?: Record<string, unknown> } } | undefined;
  return init?.params?.path ?? {};
}

/** A resource, named by the path parameter that carries its id (`{ connectionId }`). */
export type ResourceRef = Readonly<Record<string, string>>;

export function readsResource(queryKey: QueryKey, resource: ResourceRef): boolean {
  const params = queryPathParams(queryKey);
  const entries = Object.entries(resource);
  return entries.length > 0 && entries.every(([name, id]) => params[name] === id);
}

type CacheFamily = (queryKey: QueryKey) => boolean;

export type CacheEffect = { deleted: ResourceRef } | { refresh: CacheFamily };

/**
 * Removes, from every array anywhere in `data`, the objects whose `id` is one of `ids`. The ids
 * are UUIDs, so an object carrying one IS that resource, whatever list holds it. Structural
 * sharing: an untouched branch is returned as is, so an untouched query is not re-rendered.
 */
export function pruneIds(data: unknown, ids: ReadonlySet<string>): unknown {
  if (Array.isArray(data)) {
    let changed = false;
    const next: unknown[] = [];
    for (const item of data) {
      if (item !== null && typeof item === "object" && "id" in item && ids.has(item.id as string)) {
        changed = true;
        continue;
      }
      const pruned = pruneIds(item, ids);
      if (pruned !== item) changed = true;
      next.push(pruned);
    }
    return changed ? next : data;
  }
  if (data === null || typeof data !== "object") return data;
  let next: Record<string, unknown> | null = null;
  for (const [field, value] of Object.entries(data)) {
    const pruned = pruneIds(value, ids);
    if (pruned !== value) (next ??= { ...data })[field] = pruned;
  }
  return next ?? data;
}

/** When each query's current read started: a read started after a change sees it. */
const readStartedAt = new WeakMap<Query, number>();

/** Records read starts; call once with the app's client. */
export function trackReadStarts(
  qc: QueryClient,
  now: () => number = performance.now.bind(performance),
) {
  return qc.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "fetch") {
      readStartedAt.set(event.query, now());
    }
  });
}

function readingSince(query: Query, changedAt: number): boolean {
  const startedAt = readStartedAt.get(query);
  return query.state.fetchStatus !== "idle" && startedAt !== undefined && startedAt >= changedAt;
}

/**
 * Reports in one task share one instant, so a second report of the same task joins the reads the
 * first one started (two hooks reporting one write, a helper called twice) instead of restarting
 * them.
 */
let taskAt: number | undefined;
function taskInstant(): number {
  if (taskAt === undefined) {
    taskAt = performance.now();
    queueMicrotask(() => (taskAt = undefined));
  }
  return taskAt;
}

/**
 * Applies `effects` now, as of the instant `at` the change was learnt. Resolves once every
 * re-read it asked for (or joined) answered: a caller awaiting it waits until the screen is fresh.
 */
export function applyCacheEffects(
  qc: QueryClient,
  effects: readonly CacheEffect[],
  at: number = taskInstant(),
): Promise<void> {
  const deleted = effects.flatMap((e) => ("deleted" in e ? [e.deleted] : []));
  const families = effects.flatMap((e) => ("refresh" in e ? [e.refresh] : []));
  const isDeleted = (query: Query) => deleted.some((ref) => readsResource(query.queryKey, ref));
  const inFamily = (query: Query) => families.some((family) => family(query.queryKey));

  if (deleted.length > 0) {
    // Cancelling is synchronous; its promise only reports the revert.
    void qc.cancelQueries({ predicate: isDeleted });
    qc.removeQueries({ predicate: isDeleted, type: "inactive" });
    // Only a read the change refreshes can list the resource.
    const ids = new Set(deleted.flatMap((ref) => Object.values(ref)));
    for (const query of qc.getQueryCache().getAll()) {
      if (isDeleted(query) || query.state.data === undefined || !inFamily(query)) continue;
      const next = pruneIds(query.state.data, ids);
      if (next !== query.state.data) qc.setQueryData(query.queryKey, next);
    }
  }

  if (families.length === 0) return Promise.resolve();
  const stale = new Set<Query>();
  const fresh = new Set<Query>();
  for (const query of qc.getQueryCache().getAll()) {
    if (isDeleted(query) || !inFamily(query)) continue;
    (readingSince(query, at) ? fresh : stale).add(query);
  }
  return Promise.all([
    // A read started before the change may answer without it: restart it.
    qc.invalidateQueries({ predicate: (q) => stale.has(q) }, { cancelRefetch: true }),
    // A read started since: wait for it, never restart it.
    qc.refetchQueries({ predicate: (q) => fresh.has(q) }, { cancelRefetch: false }),
  ]).then(() => undefined);
}
