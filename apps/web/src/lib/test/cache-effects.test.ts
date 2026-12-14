// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { applyCacheEffects, pruneIds, readsResource, trackReadStarts } from "../cache-effects";

const DETAIL = "/api/integrations/{packageId}";
const AUDIENCE = "/api/integrations/{packageId}/connections/{connectionId}/audience";
const detailKey = (spaceId: string): QueryKey => [
  "get",
  DETAIL,
  { params: { path: { packageId: "@s/crm" }, header: { "X-Space-Id": spaceId } } },
];
const audienceKey = (connectionId: string): QueryKey => [
  "get",
  AUDIENCE,
  { params: { path: { packageId: "@s/crm", connectionId } } },
];
const integrationReads = (key: QueryKey) =>
  typeof key[1] === "string" && key[1].startsWith("/api/integrations");

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A query whose reads are counted and held until `release()`. */
function heldQuery(qc: QueryClient, queryKey: QueryKey, answer: () => unknown) {
  const reads = { count: 0, release: [] as (() => void)[] };
  const observer = new QueryObserver(qc, {
    queryKey,
    staleTime: Infinity,
    queryFn: () =>
      new Promise((resolve) => {
        reads.count++;
        reads.release.push(() => resolve(answer()));
      }),
  });
  const unsubscribe = observer.subscribe(() => {});
  return { reads, unsubscribe };
}

function freshClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let clock = 0;
  trackReadStarts(qc, () => clock);
  return { qc, setClock: (t: number) => (clock = t) };
}

describe("pruneIds", () => {
  it("drops the objects carrying a deleted id from every array and shares untouched branches", () => {
    const untouched = { auth_key: "b", connections: [{ id: "keep" }] };
    const data = {
      auths: [{ auth_key: "a", connections: [{ id: "gone" }, { id: "keep" }] }, untouched],
      shared: [{ id: "gone", label: "x" }],
    };
    const next = pruneIds(data, new Set(["gone"])) as typeof data;
    expect(next.auths[0]!.connections).toEqual([{ id: "keep" }]);
    expect(next.auths[1]).toBe(untouched);
    expect(next.shared).toEqual([]);
    expect(data.auths[0]!.connections).toHaveLength(2);
  });

  it("returns the same reference when nothing matches", () => {
    const data = { data: [{ source_id: "x", connections: [{ id: "a" }] }] };
    expect(pruneIds(data, new Set(["zzz"]))).toBe(data);
  });
});

describe("readsResource", () => {
  it("matches a key whose path parameters name the resource", () => {
    expect(readsResource(audienceKey("c1"), { connectionId: "c1" })).toBe(true);
    expect(readsResource(audienceKey("c2"), { connectionId: "c1" })).toBe(false);
    expect(readsResource(detailKey("s1"), { connectionId: "c1" })).toBe(false);
    expect(readsResource(["schedules", "org"], { connectionId: "c1" })).toBe(false);
  });

  it("reads a keyset-paged key's parameters past its marker", () => {
    const paged: QueryKey = [
      "get",
      AUDIENCE,
      "paged",
      { params: { path: { connectionId: "c1" } } },
    ];
    expect(readsResource(paged, { connectionId: "c1" })).toBe(true);
  });
});

describe("applyCacheEffects", () => {
  it("re-reads a family once when the same task reports it twice", async () => {
    const { qc, setClock } = freshClient();
    qc.setQueryData(detailKey("s1"), { auths: [] });
    const q = heldQuery(qc, detailKey("s1"), () => ({ auths: [] }));
    await tick();
    const before = q.reads.count;
    setClock(10); // the reads the first report starts begin at the change's instant
    void applyCacheEffects(qc, [{ refresh: integrationReads }], 10);
    void applyCacheEffects(qc, [{ refresh: integrationReads }], 10);
    await tick();
    expect(q.reads.count - before).toBe(1);
    q.unsubscribe();
  });

  it("joins a read started since the change instead of restarting it", async () => {
    const { qc, setClock } = freshClient();
    qc.setQueryData(detailKey("s1"), { auths: [] });
    const q = heldQuery(qc, detailKey("s1"), () => ({ auths: [] }));
    setClock(60);
    void qc.refetchQueries({ queryKey: detailKey("s1") }); // started at 60, after the change
    await tick();
    const before = q.reads.count;
    const settled = applyCacheEffects(qc, [{ refresh: integrationReads }], 50);
    await tick();
    expect(q.reads.count).toBe(before);
    let done = false;
    void settled.then(() => (done = true));
    await tick();
    expect(done).toBe(false); // waits for the joined read
    for (const release of q.reads.release) release();
    await settled;
    q.unsubscribe();
  });

  it("restarts a read that started before the change", async () => {
    const { qc, setClock } = freshClient();
    qc.setQueryData(detailKey("s1"), { auths: [] });
    const q = heldQuery(qc, detailKey("s1"), () => ({ auths: [] }));
    setClock(5);
    void qc.refetchQueries({ queryKey: detailKey("s1") }); // started at 5, before the change
    await tick();
    const before = q.reads.count;
    void applyCacheEffects(qc, [{ refresh: integrationReads }], 50);
    await tick();
    expect(q.reads.count).toBe(before + 1);
    q.unsubscribe();
  });

  it("drops a deleted resource from the refreshed lists at once and never re-reads it", async () => {
    const { qc } = freshClient();
    const list = { auths: [{ auth_key: "api", connections: [{ id: "c1" }, { id: "c2" }] }] };
    qc.setQueryData(detailKey("s1"), list);
    qc.setQueryData(detailKey("s2"), list);
    qc.setQueryData(audienceKey("c2"), { spaces: [] }); // inactive: leaves the cache
    const mounted = heldQuery(qc, audienceKey("c1"), () => ({ spaces: [] }));
    qc.setQueryData(audienceKey("c1"), { spaces: [] });
    await tick();
    const audienceReads = mounted.reads.count;

    void applyCacheEffects(
      qc,
      [
        { deleted: { connectionId: "c2" } },
        { deleted: { connectionId: "c1" } },
        { refresh: integrationReads },
      ],
      10,
    );
    await tick();
    await tick();

    for (const space of ["s1", "s2"]) {
      const data = qc.getQueryData<typeof list>(detailKey(space))!;
      expect(data.auths[0]!.connections).toEqual([]);
    }
    expect(qc.getQueryData(audienceKey("c2"))).toBeUndefined();
    expect(mounted.reads.count).toBe(audienceReads);
    mounted.unsubscribe();
  });
});
