// SPDX-License-Identifier: Apache-2.0

/**
 * The change feed (`GET /api/realtime/changes`): the database announces what a commit changed
 * (`resource_change`), and the cache re-reads exactly the reads that change can have moved, in
 * every tab of every member of the organization, the writer's included. A write therefore says
 * nothing to the cache itself: it waits for its own echo instead ({@link awaitOwnEcho}), which the
 * server closes with `request_done` once every frame the request caused was sent, so the write
 * resolves when the screen is fresh, from one source, with one read per query.
 *
 * Frames are applied in batches, one per {@link BATCH_MS}: a statement and its cascades (a
 * connection and its shares) arrive as several frames, and one batch re-reads each query once.
 * Without a feed (not connected yet, or the stream dropped) a write cannot hear its echo: it
 * re-reads every mounted query instead ({@link resync}), as the stream's reconnection does.
 */

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import {
  RESOURCE_TYPES,
  requestDoneEventSchema,
  resourceChangeEventSchema,
  type ResourceChangeEvent,
} from "@appstrate/shared-types";
import { RESOURCE_READS } from "../api/resource-reads";
import { applyCacheEffects, readsResource, type CacheEffect } from "./cache-effects";
import { scheduleKeys } from "./query-keys";

/** How long frames gather before a batch applies them. */
export const BATCH_MS = 16;
/** How long a write waits for its echo before re-reading what is on screen. */
const ECHO_TIMEOUT_MS = 4_000;
/** How long a `request_done` or a deletion is remembered. */
const MEMORY_MS = 60_000;

/** The pinned positional keys (`lib/query-keys.ts`) and the spec path each one reads. */
const LEGACY_KEY_PATHS: ReadonlyMap<unknown, string> = new Map([
  [scheduleKeys.listAll[0], "/api/schedules"],
  [scheduleKeys.detailAll[0], "/api/schedules/{id}"],
]);

/** The spec path a key reads: typed keys carry it second, pinned keys map to it. */
function keyPath(queryKey: QueryKey): unknown {
  return typeof queryKey[1] === "string" && queryKey[1].startsWith("/api/")
    ? queryKey[1]
    : LEGACY_KEY_PATHS.get(queryKey[0]);
}

/** One batch's frames as cache effects; `gone` holds the ids deleted lately (a cascade's update). */
export function changeEffects(
  frames: readonly ResourceChangeEvent[],
  gone: ReadonlySet<string>,
): CacheEffect[] {
  const effects: CacheEffect[] = [];
  for (const frame of frames) {
    const param = RESOURCE_TYPES[frame.type].pathParam;
    const ids = (frame.ids ?? []).filter((id) => frame.op === "delete" || !gone.has(id));
    const refs = ids.map((id) => ({ [param]: id }));
    if (frame.op === "delete") effects.push(...refs.map((deleted) => ({ deleted })));
    const reads = new Set(RESOURCE_READS[frame.type]);
    effects.push({
      refresh: (queryKey) =>
        reads.has(keyPath(queryKey) as string) || refs.some((ref) => readsResource(queryKey, ref)),
    });
  }
  return effects;
}

/** Re-reads every mounted query: what a write does when it cannot hear its echo. */
function resync(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({ refetchType: "active" }, { cancelRefetch: false });
}

export interface ChangeFeed {
  /** The stream answered: frames flow. `afterGap`: frames may have been lost since the last one. */
  connected(afterGap: boolean): void;
  disconnected(): void;
  /** One SSE frame of the stream. */
  receive(event: string, data: string): void;
  /** Resolves once the request's echo is applied and its re-reads answered, or after a resync. */
  awaitEcho(requestId: string): Promise<void>;
  dispose(): void;
}

export function createChangeFeed(
  qc: QueryClient,
  { now = () => performance.now(), timeoutMs = ECHO_TIMEOUT_MS } = {},
): ChangeFeed {
  let live = false;
  let pending: ResourceChangeEvent[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reading = new Set<Promise<void>>();
  const gone = new Map<string, number>();
  const done = new Map<string, number>();
  const waiters = new Map<string, () => void>();

  const forget = (map: Map<string, number>) => {
    const t = now();
    for (const [key, at] of map) if (t - at > MEMORY_MS) map.delete(key);
  };

  const track = (promise: Promise<void>) => {
    reading.add(promise);
    void promise.finally(() => reading.delete(promise));
  };

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (pending.length === 0) return;
    const frames = pending;
    pending = [];
    forget(gone);
    const effects = changeEffects(frames, new Set(gone.keys()));
    for (const frame of frames) {
      if (frame.op === "delete") for (const id of frame.ids ?? []) gone.set(id, now());
    }
    track(applyCacheEffects(qc, effects, now()));
  };

  /** Every re-read applied so far has answered (a failed one too: the toast is the query's). */
  const settled = () => Promise.allSettled([...reading]).then(() => undefined);

  const onRequestDone = (requestId: string) => {
    flush();
    forget(done);
    done.set(requestId, now());
    const waiter = waiters.get(requestId);
    if (waiter) {
      waiters.delete(requestId);
      waiter();
    }
  };

  return {
    connected(afterGap) {
      live = true;
      if (afterGap) track(resync(qc));
    },
    disconnected() {
      live = false;
      flush();
      // A write waiting for an echo that will not come re-reads instead.
      for (const waiter of waiters.values()) waiter();
      waiters.clear();
    },
    receive(event, data) {
      if (event === "resource_change") {
        const frame = resourceChangeEventSchema.safeParse(JSON.parse(data));
        if (!frame.success) return;
        pending.push(frame.data);
        timer ??= setTimeout(flush, BATCH_MS);
      } else if (event === "request_done") {
        const frame = requestDoneEventSchema.safeParse(JSON.parse(data));
        if (frame.success) onRequestDone(frame.data.requestId);
      }
    },
    awaitEcho(requestId) {
      if (!live) return resync(qc);
      if (done.has(requestId)) return settled();
      return new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          waiters.delete(requestId);
          resolve(resync(qc));
        }, timeoutMs);
        waiters.set(requestId, () => {
          clearTimeout(timeout);
          resolve(live ? settled() : resync(qc));
        });
      });
    },
    dispose() {
      clearTimeout(timer);
      live = false;
      for (const waiter of waiters.values()) waiter();
      waiters.clear();
    },
  };
}

/** The app's feed, while one is mounted (`useChangeFeed`). */
let current: ChangeFeed | null = null;

export function setCurrentChangeFeed(feed: ChangeFeed | null): void {
  current = feed;
}

/**
 * What a successful write awaits before it resolves (`api/client.ts`): its echo, applied. With no
 * feed mounted (signed out, the hosted connect page) there is no cache to keep fresh by it.
 */
export function awaitOwnEcho(requestId: string | null): Promise<void> {
  if (!current || !requestId) return Promise.resolve();
  return current.awaitEcho(requestId);
}
