// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { BlobStore, parseBlobUri } from "../../src/large-result/blob-store.ts";

const ID = "3f2b8c1e-9d4a-4e6f-8a7b-0c1d2e3f4a5b";

// `maxTotalBytes` is required on the store; cases that are not exercising the
// cap pass one large enough that no eviction can be triggered incidentally.
const NO_EVICTION = { maxTotalBytes: 256 * 1024 * 1024 };

describe("parseBlobUri", () => {
  it("names the owner and the blob of a URI a store mints", () => {
    const { uri } = new BlobStore("run_abc", NO_EVICTION).put(new Uint8Array(1));
    expect(parseBlobUri(uri)).toEqual({ runId: "run_abc", id: uri.split("/").at(-1)! });
  });

  it("refuses everything else", () => {
    for (const uri of [
      `file:///run-1/${ID}`,
      `https://tool-output/run-1/${ID}`,
      `appstrate://tool-output/../${ID}`,
      `appstrate://tool-output/run-1/../${ID}`,
      `appstrate://tool-output//run-1/${ID}`,
      `appstrate://tool-output/run-1%2F${ID}`,
      `appstrate://tool-output/run%2E%2E/${ID}`,
      `appstrate://tool-output/run\\1/${ID}`,
      `appstrate://tool-output/run with spaces/${ID}`,
      `appstrate://tool-output/${"r".repeat(65)}/${ID}`,
      `appstrate://tool-output/run-1/${ID}?x=1`,
      `appstrate://tool-output/run-1/${ID}#frag`,
      `appstrate://tool-output/run-1/${ID}\n`,
      `appstrate://tool-output/run-1/${ID}/more`,
      `appstrate://tool-output/run-1/${ID.toUpperCase()}`,
      "appstrate://tool-output/run-1/01HZX0Q3ABCDEFGHJKMNPQRSTV",
      "appstrate://tool-output/run-1",
      "appstrate://tool-output/",
    ]) {
      expect(parseBlobUri(uri)).toBeNull();
    }
  });
});

describe("BlobStore", () => {
  it("stores bytes and returns the URI in the expected shape", () => {
    const store = new BlobStore("run-1", NO_EVICTION);
    const record = store.put(new TextEncoder().encode("hello"));
    expect(record.uri).toMatch(/^appstrate:\/\/tool-output\/run-1\/[0-9a-f-]{36}$/);
    expect(record.mimeType).toBe("application/octet-stream");
    expect(record.bytes).toEqual(new TextEncoder().encode("hello"));
  });

  it("retrieves stored blobs by URI", () => {
    const store = new BlobStore("run-1", NO_EVICTION);
    const record = store.put(new TextEncoder().encode("hi"), { mimeType: "text/plain" });
    const out = store.read(record.uri);
    expect(out).not.toBeNull();
    expect(out!.bytes).toEqual(new TextEncoder().encode("hi"));
    expect(out!.mimeType).toBe("text/plain");
  });

  it("returns null for cross-run reads (security invariant)", () => {
    const a = new BlobStore("run-a", NO_EVICTION);
    const b = new BlobStore("run-b", NO_EVICTION);
    const record = a.put(new Uint8Array([1, 2, 3]));
    expect(b.read(record.uri)).toBeNull();
  });

  it("returns null for malformed URIs", () => {
    const store = new BlobStore("run-1", NO_EVICTION);
    expect(store.read("file:///etc/passwd")).toBeNull();
    expect(store.read("appstrate://tool-output/run-1/../foo")).toBeNull();
  });

  it("returns null for unknown ids in this run", () => {
    const store = new BlobStore("run-1", NO_EVICTION);
    expect(store.read(`appstrate://tool-output/run-1/${ID}`)).toBeNull();
  });

  it("throws when a single blob alone exceeds the cap", () => {
    const store = new BlobStore("run-1", { maxTotalBytes: 100 });
    expect(() => store.put(new Uint8Array(101))).toThrow(/cumulative size/);
    expect(store.bytesUsed()).toBe(0);
  });

  it("evicts the least-recently-used blob when inserting over the cap", () => {
    const store = new BlobStore("run-1", { maxTotalBytes: 100 });
    const oldest = store.put(new Uint8Array(60));
    const kept = store.put(new Uint8Array(30));
    const incoming = store.put(new Uint8Array(50)); // forces eviction of `oldest`
    expect(store.read(oldest.uri)).toBeNull();
    expect(store.read(kept.uri)).not.toBeNull();
    expect(store.read(incoming.uri)).not.toBeNull();
    expect(store.bytesUsed()).toBe(80);
  });

  it("read() refreshes recency — the eviction victim is the LRU blob, not the oldest insert", () => {
    const store = new BlobStore("run-1", { maxTotalBytes: 100 });
    const first = store.put(new Uint8Array(45));
    const second = store.put(new Uint8Array(45));
    // Touch `first` so `second` becomes the LRU entry.
    expect(store.read(first.uri)).not.toBeNull();
    store.put(new Uint8Array(45)); // evicts `second`
    expect(store.read(second.uri)).toBeNull();
    expect(store.read(first.uri)).not.toBeNull();
  });

  it("evicts multiple LRU blobs until the incoming blob fits", () => {
    const store = new BlobStore("run-1", { maxTotalBytes: 100 });
    const a = store.put(new Uint8Array(40));
    const b = store.put(new Uint8Array(40));
    const c = store.put(new Uint8Array(90)); // evicts both a and b
    expect(store.read(a.uri)).toBeNull();
    expect(store.read(b.uri)).toBeNull();
    expect(store.read(c.uri)).not.toBeNull();
    expect(store.bytesUsed()).toBe(90);
  });

  it("tracks bytesUsed accurately", () => {
    const store = new BlobStore("run-1", NO_EVICTION);
    expect(store.bytesUsed()).toBe(0);
    store.put(new Uint8Array(10));
    store.put(new Uint8Array(20));
    expect(store.bytesUsed()).toBe(30);
  });

  it("enumerates URIs via list()", () => {
    const store = new BlobStore("run-1", NO_EVICTION);
    const r1 = store.put(new Uint8Array(1), { source: "provider:gmail", mimeType: "text/plain" });
    const r2 = store.put(new Uint8Array(2), { source: "provider:notion" });
    const list = store.list();
    expect(list).toHaveLength(2);
    expect(list.map((r) => r.uri).sort()).toEqual([r1.uri, r2.uri].sort());
    expect(list.find((r) => r.name === "provider:gmail")).toBeDefined();
    expect(list.find((r) => r.name === "provider:notion")).toBeDefined();
  });

  it("clear() drops everything", () => {
    const store = new BlobStore("run-1", NO_EVICTION);
    store.put(new Uint8Array(1));
    store.put(new Uint8Array(2));
    store.clear();
    expect(store.list()).toEqual([]);
    expect(store.bytesUsed()).toBe(0);
  });
});
