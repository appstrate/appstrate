// SPDX-License-Identifier: Apache-2.0

/**
 * The change feed (`GET /api/realtime/changes`): the database announces what a commit changed
 * (`resource_change`) to the users it concerns, and the cache re-reads exactly the reads that
 * change can have moved. A write therefore says nothing to the cache itself: it waits for its own
 * echo instead ({@link awaitOwnEcho}), which the server closes with `request_done` once every frame
 * the request caused was sent, so the write resolves when the screen is fresh, from one source,
 * with one read per query.
 *
 * The writer also knows what it named: a write whose path names a resource of the feed
 * ({@link writeFrames}) moves that resource's reads in its own tab, frames or not (a connection
 * someone else owns, a feed down).
 *
 * Frames are applied in batches, one per {@link BATCH_MS}: a statement and its cascades arrive as
 * several frames, the `request_done` of a burst of writes as several closings, and one batch
 * covers them all. Without a feed (not connected yet, the stream dropped, an echo that never
 * came) a write re-reads the feed's own reads ({@link resyncCovered}), never every query: a read
 * that is itself a write would wait for its own echo.
 *
 * A write's wait is bounded: past {@link ECHO_TIMEOUT_MS} it resolves whatever is still reading.
 */

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import {
  RESOURCE_TYPES,
  requestDoneEventSchema,
  resourceChangeEventSchema,
  type ResourceChangeEvent,
  type ResourceType,
} from "@appstrate/shared-types";
import { RESOURCE_READS } from "../api/resource-reads";
import { applyCacheEffects, queryOrg, readsResource, type CacheEffect } from "./cache-effects";
import { scheduleKeys } from "./query-keys";

/** How long frames gather before a batch applies them. */
export const BATCH_MS = 16;
/** The longest a write waits for its echo and the re-reads it caused. */
const ECHO_TIMEOUT_MS = 4_000;
/** How long a `request_done` or a deletion is remembered. */
const MEMORY_MS = 60_000;

/** The pinned positional keys (`lib/query-keys.ts`) and the spec path each one reads. */
const LEGACY_KEY_PATHS: ReadonlyMap<unknown, string> = new Map([
  [scheduleKeys.listAll[0], "/api/schedules"],
  [scheduleKeys.detailAll[0], "/api/schedules/{id}"],
]);

/** The spec path a GET key reads: typed keys carry it second, pinned keys map to it. */
function keyPath(queryKey: QueryKey): string | undefined {
  if (typeof queryKey[1] === "string" && queryKey[1].startsWith("/api/")) {
    return queryKey[0] === "get" ? queryKey[1] : undefined;
  }
  return LEGACY_KEY_PATHS.get(queryKey[0]);
}

const TYPES = Object.keys(RESOURCE_TYPES) as ResourceType[];
const ignore = () => undefined;

/** `{connectionId}`: how a path of the spec names a resource of `type`. */
const marker = (type: ResourceType) => `/{${RESOURCE_TYPES[type].pathParam}}`;

/**
 * Does `path` name ONE resource of `type`? Its parameter follows a read of the type
 * (`/api/me/connections` + `/{connectionId}/audience`): a bare `{id}` names a notification only
 * under a notification read.
 */
function namesOne(path: string, type: ResourceType): boolean {
  const at = path.indexOf(marker(type));
  return at > 0 && RESOURCE_READS[type].includes(path.slice(0, at));
}

/** A frame of the feed, or of the writer's own request; `orgId: null` when it names none. */
export type FeedFrame = Omit<ResourceChangeEvent, "orgId"> & { orgId: string | null };

/** One batch's frames as cache effects; `gone` holds the ids deleted lately (a cascade's update). */
export function changeEffects(
  frames: readonly FeedFrame[],
  gone: ReadonlySet<string>,
): CacheEffect[] {
  const effects: CacheEffect[] = [];
  for (const frame of frames) {
    const param = RESOURCE_TYPES[frame.type].pathParam;
    const ids = (frame.ids ?? []).filter((id) => frame.operation === "DELETE" || !gone.has(id));
    const refs = ids.map((id) => ({ [param]: id }));
    if (frame.operation === "DELETE") effects.push(...refs.map((deleted) => ({ deleted })));
    const reads = new Set(RESOURCE_READS[frame.type]);
    // Too many to list: every read of one resource of the type may have moved — but a deleted
    // resource's own reads have nothing left to read.
    const everyOne = frame.ids === null && frame.operation === "UPDATE";
    effects.push({
      refresh: (queryKey) => {
        const path = keyPath(queryKey);
        if (path === undefined) return false;
        // A read scoped to another organization cannot have moved.
        const org = queryOrg(queryKey);
        if (frame.orgId !== null && org !== undefined && org !== frame.orgId) return false;
        return (
          reads.has(path) ||
          refs.some((ref) => readsResource(queryKey, ref)) ||
          (everyOne && namesOne(path, frame.type))
        );
      },
    });
  }
  return effects;
}

/**
 * The frames a successful write stands for in its own tab: the resource its path names
 * ({@link namesOne}), deleted when the path ends on it (`DELETE /api/me/connections/{connectionId}`),
 * updated otherwise. A write naming none stands for nothing here; the feed reports it.
 */
export function writeFrames(
  method: string,
  schemaPath: string,
  pathParams: Readonly<Record<string, unknown>> | undefined,
  orgId: string | null,
): FeedFrame[] {
  const frames: FeedFrame[] = [];
  for (const type of TYPES) {
    const id = pathParams?.[RESOURCE_TYPES[type].pathParam];
    if (typeof id !== "string" || !namesOne(schemaPath, type)) continue;
    const operation =
      method === "DELETE" && schemaPath.endsWith(marker(type)) ? "DELETE" : "UPDATE";
    frames.push({ type, orgId, operation, ids: [id] });
  }
  return frames;
}

/** What a missed frame can have moved: every read of the feed's resources, in every organization. */
const COVERED: readonly FeedFrame[] = TYPES.map((type) => ({
  type,
  orgId: null,
  operation: "UPDATE",
  ids: null,
}));

export interface ChangeFeed {
  /** The stream answered: frames flow. `afterGap`: frames may have been lost since the last one. */
  connected(afterGap: boolean): void;
  disconnected(): void;
  /** One SSE frame of the stream. */
  receive(event: string, data: string): void;
  /**
   * Resolves once the request's echo, and `local` (the frames the writer knows of), are applied
   * and their re-reads answered; or once the wait reached its bound. `requestId: null`: the
   * server promised no echo, `local` is all there is.
   */
  awaitEcho(requestId: string | null, local?: readonly FeedFrame[]): Promise<void>;
  dispose(): void;
}

interface Waiter {
  local: readonly FeedFrame[];
  /** Its echo arrived: wait for the batch carrying it. */
  echoed: () => void;
  /** No echo will come: re-read what it can have moved. */
  lost: () => void;
}

export function createChangeFeed(
  qc: QueryClient,
  { now = () => performance.now(), timeoutMs = ECHO_TIMEOUT_MS } = {},
): ChangeFeed {
  let live = false;
  let pending: FeedFrame[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Run once the next batch is applied: the waiters whose echo it carries. */
  let afterBatch: (() => void)[] = [];
  const reading = new Set<Promise<void>>();
  const gone = new Map<string, number>();
  const done = new Map<string, number>();
  const waiters = new Map<string, Waiter>();

  const forget = (map: Map<string, number>) => {
    const t = now();
    for (const [key, at] of map) if (t - at > MEMORY_MS) map.delete(key);
  };

  const apply = (frames: readonly FeedFrame[]) => {
    forget(gone);
    const effects = changeEffects(frames, new Set(gone.keys()));
    for (const frame of frames) {
      if (frame.operation === "DELETE") for (const id of frame.ids ?? []) gone.set(id, now());
    }
    const promise = applyCacheEffects(qc, effects, now());
    reading.add(promise);
    void promise.finally(() => reading.delete(promise));
  };

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    const frames = pending;
    pending = [];
    if (frames.length > 0) apply(frames);
    const callbacks = afterBatch;
    afterBatch = [];
    for (const callback of callbacks) callback();
  };

  const schedule = () => {
    timer ??= setTimeout(flush, BATCH_MS);
  };

  /** Without frames to trust: the writers' own frames, and every read of the feed's resources. */
  const resyncCovered = (local: readonly FeedFrame[]) => {
    pending.push(...local, ...COVERED);
    flush();
  };

  /** Every re-read applied so far has answered (a failed one too: the toast is the query's). */
  const settled = () => Promise.allSettled([...reading]).then(ignore);

  const onRequestDone = (requestId: string) => {
    forget(done);
    done.set(requestId, now());
    const waiter = waiters.get(requestId);
    if (waiter) waiter.echoed();
  };

  const loseWaiters = () => {
    const lost = [...waiters.values()];
    waiters.clear();
    if (lost.length === 0) return;
    resyncCovered(lost.flatMap((waiter) => waiter.local));
    for (const waiter of lost) waiter.lost();
  };

  const waitEcho = (requestId: string, local: readonly FeedFrame[]): Promise<void> => {
    if (!live) {
      resyncCovered(local);
      return settled();
    }
    if (done.has(requestId)) {
      // The echo came before the response was read: its frames are applied or about to be.
      pending.push(...local);
      flush();
      return settled();
    }
    return new Promise<void>((resolve) => {
      const waiter: Waiter = {
        local,
        echoed: () => {
          waiters.delete(requestId);
          pending.push(...local);
          afterBatch.push(() => resolve(settled()));
          schedule();
        },
        lost: () => resolve(settled()),
      };
      waiters.set(requestId, waiter);
    });
  };

  return {
    connected(afterGap) {
      live = true;
      if (afterGap) resyncCovered([]);
    },
    disconnected() {
      live = false;
      flush();
      // A write waiting for an echo that will not come re-reads instead.
      loseWaiters();
    },
    receive(event, data) {
      if (event === "resource_change") {
        const frame = resourceChangeEventSchema.safeParse(JSON.parse(data));
        if (!frame.success) return;
        pending.push(frame.data);
        schedule();
      } else if (event === "request_done") {
        const frame = requestDoneEventSchema.safeParse(JSON.parse(data));
        if (frame.success) onRequestDone(frame.data.requestId);
      }
    },
    awaitEcho(requestId, local = []) {
      let bound: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        bound = setTimeout(() => {
          // The echo never came: what the write can have moved is re-read, unawaited.
          const waiter = requestId === null ? undefined : waiters.get(requestId);
          if (waiter && requestId !== null) {
            waiters.delete(requestId);
            resyncCovered(waiter.local);
          }
          resolve();
        }, timeoutMs);
      });
      let wait: Promise<void>;
      if (requestId === null) {
        pending.push(...local);
        flush();
        wait = settled();
      } else {
        wait = waitEcho(requestId, local);
      }
      return Promise.race([wait, deadline]).finally(() => clearTimeout(bound));
    },
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      live = false;
      const callbacks = afterBatch;
      afterBatch = [];
      for (const callback of callbacks) callback();
      const lost = [...waiters.values()];
      waiters.clear();
      for (const waiter of lost) waiter.lost();
    },
  };
}

/** The app's feed, while one is mounted (`useChangeFeed`). */
let current: ChangeFeed | null = null;

export function setCurrentChangeFeed(feed: ChangeFeed | null): void {
  current = feed;
}

/**
 * What a successful write awaits before it resolves (`api/client.ts`): its echo when the server
 * promised one (`requestId`), and the frames its own path stands for ({@link writeFrames}),
 * applied. With no feed mounted (signed out, the hosted connect page) there is no cache to keep
 * fresh by it.
 */
export function awaitOwnEcho(
  requestId: string | null,
  local: readonly FeedFrame[] = [],
): Promise<void> {
  if (!current || (requestId === null && local.length === 0)) return Promise.resolve();
  return current.awaitEcho(requestId, local);
}
