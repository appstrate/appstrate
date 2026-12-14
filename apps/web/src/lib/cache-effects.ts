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
 *   ({@link pruneIds}), and so does any of them answering in the next minute: a read started
 *   before the deletion cannot bring it back.
 * - `refresh`: a family of reads may have moved. Each ends with one read started after the
 *   change. A read in flight is never cancelled: started since the change, it is that read;
 *   started before, it is awaited and followed by one more. Changes landing while a read is in
 *   flight therefore cost one read after it, however many there were.
 *
 * Deletions apply synchronously, so a caller reading the cache right after sees them; a re-read
 * starts synchronously unless it waits for a read in flight.
 */

import type { Query, QueryClient, QueryKey } from "@tanstack/react-query";

/**
 * The path parameters a typed-client key names: the resources it reads. `[method, path, init]`,
 * or `[method, path, "paged", init]` for a keyset-paged read (`pagedQueryKey`).
 */
function queryParams(
  queryKey: QueryKey,
): { path?: Record<string, unknown>; header?: Record<string, unknown> } | undefined {
  const init = (queryKey[2] === "paged" ? queryKey[3] : queryKey[2]) as
    { params?: { path?: Record<string, unknown>; header?: Record<string, unknown> } } | undefined;
  return init?.params;
}

function queryPathParams(queryKey: QueryKey): Readonly<Record<string, unknown>> {
  return queryParams(queryKey)?.path ?? {};
}

/** The organization a typed-client key is scoped to (its `X-Org-Id`), `undefined` when none. */
export function queryOrg(queryKey: QueryKey): unknown {
  return queryParams(queryKey)?.header?.["X-Org-Id"];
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
/** When the read whose answer the query holds started. */
const answerStartedAt = new WeakMap<Query, number>();

/** Deletions remembered: a read answering after one is pruned of it. */
const DELETION_MEMORY_MS = 60_000;
interface Deletion {
  ids: ReadonlySet<string>;
  inFamily: (query: Query) => boolean;
  at: number;
}
let deletions: Deletion[] = [];
let clock: () => number = () => performance.now();

/**
 * Records read starts and answers, and prunes a late answer of the resources deleted meanwhile;
 * call once with the app's client.
 */
export function trackReadStarts(
  qc: QueryClient,
  now: () => number = performance.now.bind(performance),
) {
  clock = now;
  deletions = [];
  return qc.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const { query, action } = event;
    if (action.type === "fetch") readStartedAt.set(query, now());
    if (action.type !== "success" && action.type !== "error") return;
    // A `setQueryData` is no read: it answers nothing.
    if (action.type === "success" && action.manual) return;
    answerStartedAt.set(query, readStartedAt.get(query) ?? -Infinity);
    if (action.type !== "success" || deletions.length === 0) return;
    const t = now();
    deletions = deletions.filter((d) => t - d.at <= DELETION_MEMORY_MS);
    let data: unknown = query.state.data;
    for (const deletion of deletions) {
      if (deletion.inFamily(query)) data = pruneIds(data, deletion.ids);
    }
    if (data !== query.state.data) qc.setQueryData(query.queryKey, data);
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
    taskAt = clock();
    queueMicrotask(() => (taskAt = undefined));
  }
  return taskAt;
}

/** A read in flight can only end or be followed by another: three rounds is the most it takes. */
const MAX_ROUNDS = 3;
const ignore = () => undefined;

/**
 * Settles once `query` answered a read started at or after `at`, or, unmounted, is marked stale
 * for its next mount. Never cancels a read: one in flight since `at` is joined, one started
 * before is awaited, then followed.
 */
async function readSince(qc: QueryClient, query: Query, at: number): Promise<void> {
  const only = { predicate: (q: Query) => q === query };
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const inFlight = query.state.fetchStatus !== "idle" ? query.promise : undefined;
    if (inFlight) {
      const since = readingSince(query, at);
      await inFlight.then(ignore, ignore);
      if (since) return;
      continue;
    }
    if ((answerStartedAt.get(query) ?? -Infinity) >= at) return;
    // Stale for every observer; mounted, read now.
    await qc.invalidateQueries(only, { cancelRefetch: false });
    return;
  }
}

/**
 * Applies `effects` now, as of the instant `at` the change was learnt. Resolves once every
 * refreshed read answered a read started since: a caller awaiting it waits until the screen is
 * fresh.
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
    deletions.push({ ids, inFamily, at: clock() });
    for (const query of qc.getQueryCache().getAll()) {
      if (isDeleted(query) || query.state.data === undefined || !inFamily(query)) continue;
      const next = pruneIds(query.state.data, ids);
      if (next !== query.state.data) qc.setQueryData(query.queryKey, next);
    }
  }

  if (families.length === 0) return Promise.resolve();
  const reads = qc
    .getQueryCache()
    .getAll()
    .filter((query) => !isDeleted(query) && inFamily(query))
    .map((query) => readSince(qc, query, at));
  return Promise.all(reads).then(ignore);
}
