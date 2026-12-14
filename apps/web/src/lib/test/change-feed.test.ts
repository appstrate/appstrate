// SPDX-License-Identifier: Apache-2.0

/**
 * The change feed: which reads a database announcement re-reads, and when a write that waits for
 * its own echo resolves. A write resolving before the reads it moved answered would re-enable a
 * share editor on the stale `shared_here`, and a second pick would act on the wrong state.
 */

import { describe, it, expect } from "bun:test";
import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { changeEffects, createChangeFeed, BATCH_MS } from "../change-feed";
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
    const effects = changeEffects([{ type: "connection", op: "update", ids: ["c1"] }], new Set());
    expect(refreshes(effects, LIST)).toBe(true);
    expect(refreshes(effects, AUDIENCE("c1"))).toBe(true);
    expect(refreshes(effects, AUDIENCE("c2"))).toBe(false);
    expect(refreshes(effects, scheduleKeys.list("o", "s"))).toBe(true);
    expect(refreshes(effects, scheduleKeys.detail("o", "s", "sch"))).toBe(true);
    expect(refreshes(effects, RUNS)).toBe(false);
  });

  it("marks a deleted id gone, and does not re-read it for a cascade's update", () => {
    const deleted = changeEffects([{ type: "connection", op: "delete", ids: ["c1"] }], new Set());
    expect(deleted).toContainEqual({ deleted: { connectionId: "c1" } });
    const cascade = changeEffects(
      [{ type: "connection", op: "update", ids: ["c1"] }],
      new Set(["c1"]),
    );
    expect(refreshes(cascade, AUDIENCE("c1"))).toBe(false);
    expect(refreshes(cascade, LIST)).toBe(true);
  });

  it("re-reads only the declared reads when the ids were too many to list", () => {
    const effects = changeEffects([{ type: "notification", op: "insert", ids: null }], new Set());
    expect(refreshes(effects, ["get", "/api/notifications/unread-count", {}])).toBe(true);
    expect(refreshes(effects, LIST)).toBe(false);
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

const frame = (ids: string[], op = "update") => JSON.stringify({ type: "connection", op, ids });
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
    await tick();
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

  it("re-reads what is on screen when the echo never comes", async () => {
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

  it("re-reads what is on screen without a stream, and after a gap", async () => {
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
    feed.receive("resource_change", frame(["c1"], "delete"));
    feed.receive("request_done", JSON.stringify({ requestId: "req_4" }));
    expect(qc.getQueryData(key)).toEqual({ auths: [{ connections: [{ id: "c2" }] }] });
    unsubscribe();
  });
});
