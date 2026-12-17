// SPDX-License-Identifier: Apache-2.0

/**
 * The change feed: which reads a database announcement re-reads, and when a write that waits for
 * its own echo resolves. A write resolving before the reads it moved answered would re-enable a
 * share editor on the stale `shared_here`, and a second pick would act on the wrong state.
 */

import { describe, it, expect } from "bun:test";
import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { changeEffects, createChangeFeed, writeFrames, BATCH_MS } from "../change-feed";
import { trackReadStarts, type CacheEffect } from "../cache-effects";
import { scheduleKeys } from "../query-keys";

const LIST: QueryKey = ["get", "/api/me/connections", {}];
const AUDIENCE = (connectionId: string): QueryKey => [
  "get",
  "/api/integrations/{packageId}/connections/{connectionId}/audience",
  { params: { path: { packageId: "@s/crm", connectionId } } },
];
const RUNS: QueryKey = ["get", "/api/runs", {}];

const refreshes = (effects: CacheEffect[], key: QueryKey) =>
  effects.some((e) => "refresh" in e && e.refresh(key));

describe("changeEffects", () => {
  it("re-reads the declared reads, the reads naming the id, and the pinned schedule keys", () => {
    const effects = changeEffects(
      [{ type: "connection", orgId: "o1", operation: "UPDATE", ids: ["c1"] }],
      new Set(),
    );
    expect(refreshes(effects, LIST)).toBe(true);
    expect(refreshes(effects, AUDIENCE("c1"))).toBe(true);
    expect(refreshes(effects, AUDIENCE("c2"))).toBe(false);
    expect(refreshes(effects, scheduleKeys.list("o", "s"))).toBe(true);
    expect(refreshes(effects, scheduleKeys.detail("o", "s", "sch"))).toBe(true);
    expect(refreshes(effects, RUNS)).toBe(false);
  });

  it("marks a deleted id gone, and does not re-read it for a cascade's update", () => {
    const deleted = changeEffects(
      [{ type: "connection", orgId: "o1", operation: "DELETE", ids: ["c1"] }],
      new Set(),
    );
    expect(deleted).toContainEqual({ deleted: { connectionId: "c1" } });
    const cascade = changeEffects(
      [{ type: "connection", orgId: "o1", operation: "UPDATE", ids: ["c1"] }],
      new Set(["c1"]),
    );
    expect(refreshes(cascade, AUDIENCE("c1"))).toBe(false);
    expect(refreshes(cascade, LIST)).toBe(true);
  });

  it("re-reads only the declared reads when the ids were too many to list", () => {
    const effects = changeEffects(
      [{ type: "notification", orgId: "o1", operation: "INSERT", ids: null }],
      new Set(),
    );
    expect(refreshes(effects, ["get", "/api/notifications/unread-count", {}])).toBe(true);
    expect(refreshes(effects, LIST)).toBe(false);
  });

  it("re-reads every read of one resource of the type when too many were updated", () => {
    const one: QueryKey = ["get", "/api/notifications/{id}", { params: { path: { id: "n1" } } }];
    const schedule: QueryKey = ["get", "/api/schedules/{id}", { params: { path: { id: "n1" } } }];
    const updated = changeEffects(
      [{ type: "notification", orgId: "o1", operation: "UPDATE", ids: null }],
      new Set(),
    );
    expect(refreshes(updated, one)).toBe(true);
    // A bare `{id}` under another resource's path is not a notification.
    expect(refreshes(updated, schedule)).toBe(false);
    // Deleted: a gone resource's own read has nothing left to read.
    const deleted = changeEffects(
      [{ type: "notification", orgId: "o1", operation: "DELETE", ids: null }],
      new Set(),
    );
    expect(refreshes(deleted, one)).toBe(false);
  });

  it("leaves the reads scoped to another organization alone", () => {
    const scoped = (orgId: string): QueryKey => [
      "get",
      "/api/notifications/unread-count",
      { params: { header: { "X-Org-Id": orgId } } },
    ];
    const effects = changeEffects(
      [{ type: "notification", orgId: "o1", operation: "INSERT", ids: ["n1"] }],
      new Set(),
    );
    expect(refreshes(effects, scoped("o1"))).toBe(true);
    expect(refreshes(effects, scoped("o2"))).toBe(false);
    expect(refreshes(effects, ["get", "/api/notifications/unread-count", {}])).toBe(true);
  });

  it("never re-reads a query that is itself a write", () => {
    const discover: QueryKey = ["post", "/api/integrations", {}];
    const covered = changeEffects(
      [{ type: "connection", orgId: null, operation: "UPDATE", ids: null }],
      new Set(),
    );
    expect(refreshes(covered, discover)).toBe(false);
  });
});

describe("writeFrames", () => {
  it("stands for the resource the path names, deleted when the path ends on it", () => {
    expect(
      writeFrames("DELETE", "/api/me/connections/{connectionId}", { connectionId: "c1" }, "o1"),
    ).toEqual([{ type: "connection", orgId: "o1", operation: "DELETE", ids: ["c1"] }]);
    expect(
      writeFrames(
        "DELETE",
        "/api/integrations/{packageId}/connections/{connectionId}/shares/{spaceId}",
        { packageId: "@s/crm", connectionId: "c1", spaceId: "spc_1" },
        null,
      ),
    ).toEqual([{ type: "connection", orgId: null, operation: "UPDATE", ids: ["c1"] }]);
    expect(writeFrames("PUT", "/api/notifications/{id}/read", { id: "n1" }, "o1")).toEqual([
      { type: "notification", orgId: "o1", operation: "UPDATE", ids: ["n1"] },
    ]);
  });

  it("stands for nothing when the path names no resource of the feed", () => {
    expect(writeFrames("PATCH", "/api/schedules/{id}", { id: "s1" }, "o1")).toEqual([]);
    expect(writeFrames("POST", "/api/notifications/read-all", undefined, "o1")).toEqual([]);
  });
});

function freshClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  trackReadStarts(qc);
  return qc;
}

/** An active query whose re-reads are counted and resolve only when the test says so. */
function heldList(qc: QueryClient, queryKey: QueryKey) {
  qc.setQueryData(queryKey, { shared: [] });
  const reads = { count: 0, release: [] as (() => void)[] };
  const observer = new QueryObserver(qc, {
    queryKey,
    staleTime: Infinity,
    queryFn: () =>
      new Promise((resolve) => {
        reads.count++;
        reads.release.push(() => resolve({ shared: ["spc_a"] }));
      }),
  });
  const unsubscribe = observer.subscribe(() => {});
  return { reads, unsubscribe, releaseAll: () => reads.release.splice(0).forEach((r) => r()) };
}

const frame = (ids: string[], operation = "UPDATE") =>
  JSON.stringify({ type: "connection", orgId: "o1", operation, ids });
const done = (requestId: string) => JSON.stringify({ requestId });
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("createChangeFeed", () => {
  it("resolves a write once its echo is applied and the reads it moved answered", async () => {
    const qc = freshClient();
    const list = heldList(qc, LIST);
    const feed = createChangeFeed(qc);
    feed.connected(false);
    let settled = false;
    const write = feed.awaitEcho("req_1").then(() => (settled = true));

    feed.receive("resource_change", frame(["c1"]));
    feed.receive("request_done", JSON.stringify({ requestId: "req_1" }));
    await tick(BATCH_MS + 5); // a burst's closings share the batch
    expect(list.reads.count).toBe(1);
    expect(settled).toBe(false);

    list.releaseAll();
    await write;
    expect(qc.getQueryData(LIST)).toEqual({ shared: ["spc_a"] });
    list.unsubscribe();
  });

  it("re-reads once for every frame of one batch", async () => {
    const qc = freshClient();
    const list = heldList(qc, LIST);
    const feed = createChangeFeed(qc);
    feed.connected(false);
    feed.receive("resource_change", frame(["c1"]));
    feed.receive("resource_change", frame(["c1"]));
    feed.receive("resource_change", frame(["c2"]));
    await tick(BATCH_MS + 5);
    expect(list.reads.count).toBe(1);
    list.releaseAll();
    list.unsubscribe();
  });

  it("resolves a write whose request_done came before it asked", async () => {
    const qc = freshClient();
    const feed = createChangeFeed(qc);
    feed.connected(false);
    feed.receive("request_done", JSON.stringify({ requestId: "req_2" }));
    await feed.awaitEcho("req_2");
  });

  it("re-reads the feed's reads, and resolves at its bound, when the echo never comes", async () => {
    const qc = freshClient();
    const list = heldList(qc, LIST);
    const feed = createChangeFeed(qc, { timeoutMs: 10 });
    feed.connected(false);
    const write = feed.awaitEcho("req_lost");
    await tick(20);
    expect(list.reads.count).toBe(1);
    list.releaseAll();
    await write;
    list.unsubscribe();
  });

  it("re-reads the feed's reads without a stream, and after a gap", async () => {
    const qc = freshClient();
    const list = heldList(qc, LIST);
    const feed = createChangeFeed(qc);
    const write = feed.awaitEcho("req_3");
    await tick();
    expect(list.reads.count).toBe(1);
    list.releaseAll();
    await write;

    feed.connected(true);
    await tick();
    expect(list.reads.count).toBe(2);
    list.releaseAll();
    list.unsubscribe();
  });

  it("resolves at its bound when a read it waits for never answers", async () => {
    const qc = freshClient();
    const list = heldList(qc, LIST);
    const feed = createChangeFeed(qc, { timeoutMs: 30 });
    feed.connected(false);
    const write = feed.awaitEcho("req_slow");
    feed.receive("resource_change", frame(["c1"]));
    feed.receive("request_done", done("req_slow"));
    await tick(BATCH_MS + 5);
    expect(list.reads.count).toBe(1); // never released
    await write;
    list.unsubscribe();
  });

  it("covers a burst of writes with one read after the one in flight, and cancels none", async () => {
    const qc = freshClient();
    const list = heldList(qc, LIST);
    let cancelled = 0;
    qc.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "error") cancelled++;
    });
    const feed = createChangeFeed(qc);
    feed.connected(false);
    const writes: Promise<void>[] = [];
    for (let i = 0; i < 10; i++) {
      writes.push(feed.awaitEcho(`req_${i}`));
      feed.receive("resource_change", frame([`c${i}`]));
      feed.receive("request_done", done(`req_${i}`));
      await tick(i % 3 === 0 ? BATCH_MS + 2 : 0); // closings in several batches
    }
    // However many batches: the read in flight, then one more.
    for (let round = 0; round < 4; round++) {
      await tick(BATCH_MS + 2);
      list.releaseAll();
    }
    await Promise.all(writes);
    expect(list.reads.count).toBeLessThanOrEqual(2);
    expect(cancelled).toBe(0);
    list.unsubscribe();
  });

  it("applies the frames the writer knows of with its echo, in one batch", async () => {
    const qc = freshClient();
    const audience = heldList(qc, AUDIENCE("c9"));
    const feed = createChangeFeed(qc);
    feed.connected(false);
    // A connection someone else owns: the feed sends the writer nothing, its path names it.
    const write = feed.awaitEcho("req_admin", [
      { type: "connection", orgId: "o1", operation: "UPDATE", ids: ["c9"] },
    ]);
    feed.receive("request_done", done("req_admin"));
    await tick(BATCH_MS + 5);
    expect(audience.reads.count).toBe(1);
    audience.releaseAll();
    await write;
    audience.unsubscribe();
  });

  it("applies a write's own frames when the server promised no echo", async () => {
    const qc = freshClient();
    const audience = heldList(qc, AUDIENCE("c9"));
    const feed = createChangeFeed(qc);
    feed.connected(false);
    const write = feed.awaitEcho(null, [
      { type: "connection", orgId: "o1", operation: "UPDATE", ids: ["c9"] },
    ]);
    await tick();
    expect(audience.reads.count).toBe(1);
    audience.releaseAll();
    await write;
    audience.unsubscribe();
  });

  it("does not wait for a query that is itself a write during a resync", async () => {
    const qc = freshClient();
    // A POST read (`/discover`): its own response would wait for an echo.
    let discoverReads = 0;
    const discover = new QueryObserver(qc, {
      queryKey: ["post", "/api/integrations", {}],
      queryFn: () => (discoverReads++, new Promise(() => {})),
    });
    const unsubscribe = discover.subscribe(() => {});
    await tick();
    const before = discoverReads;
    const feed = createChangeFeed(qc);
    feed.connected(false);
    feed.disconnected();
    feed.connected(true); // a gap: resync
    await feed.awaitEcho(null, []); // nothing to wait for
    const write = feed.awaitEcho("req_patch");
    feed.receive("request_done", done("req_patch"));
    await write; // resolves although the POST read never answers
    expect(discoverReads).toBe(before);
    unsubscribe();
  });

  it("drops a deleted connection from the lists before any read answers", async () => {
    const qc = freshClient();
    const key: QueryKey = ["get", "/api/integrations/{packageId}", { params: { path: {} } }];
    qc.setQueryData(key, { auths: [{ connections: [{ id: "c1" }, { id: "c2" }] }] });
    const observer = new QueryObserver(qc, {
      queryKey: key,
      staleTime: Infinity,
      queryFn: () => new Promise(() => {}),
    });
    const unsubscribe = observer.subscribe(() => {});
    const feed = createChangeFeed(qc);
    feed.connected(false);
    feed.receive("resource_change", frame(["c1"], "DELETE"));
    feed.receive("request_done", JSON.stringify({ requestId: "req_4" }));
    await tick(BATCH_MS + 5); // the re-read is held: nothing answered
    expect(qc.getQueryData(key)).toEqual({ auths: [{ connections: [{ id: "c2" }] }] });
    unsubscribe();
  });
});
