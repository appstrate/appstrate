// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  createLargeResultStore,
  largeResults,
  spillTextIfOverBudget,
  type LargeResultOwner,
} from "../../src/large-result/index.ts";
import { parseBlobUri } from "../../src/large-result/blob-store.ts";
import { INLINE_CAP_TOKENS } from "../../src/large-result/token-budget.ts";

const run: LargeResultOwner = { orgId: "org_a", spaceId: "spc_a", kind: "run", id: "run_1" };
const bytes = (n: number) => new Uint8Array(n);

describe("createLargeResultStore", () => {
  it("spills text over the inline cap to the owner's scope and serves it back to that owner", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 22 });
    const scope = store.open(run);
    const small = "short answer";
    expect(spillTextIfOverBudget(small, scope, { mimeType: "text/plain" })).toBeNull();

    const large = "z".repeat(INLINE_CAP_TOKENS * 4);
    const link = spillTextIfOverBudget(large, scope, {
      mimeType: "application/json",
      source: "@acme/api",
    });
    expect(link).toMatchObject({ type: "resource_link", name: "@acme/api" });
    const uri = (link as { uri: string }).uri;
    expect(parseBlobUri(uri)?.runId).toBe("run_1");
    expect(store.read(run, uri)).toEqual({ text: large, mimeType: "application/json" });
    expect(store.bytesUsed()).toBe(large.length);
  });

  it("returns the same scope, budget included, for the same owner", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1024, maxTotalBytes: 4096 });
    const scope = store.open(run);
    expect(store.open({ ...run })).toBe(scope);
    expect(store.open({ ...run, id: "run_2" })).not.toBe(scope);
  });

  it("refuses a link to any owner but the one that produced it", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 22 });
    const record = store.open(run).blobStore.put(new TextEncoder().encode("secret"));
    const strangers: LargeResultOwner[] = [
      { ...run, id: "run_2" },
      { ...run, spaceId: "spc_b" },
      { ...run, orgId: "org_b" },
      { kind: "chat", orgId: run.orgId, userId: "usr_a", id: run.id },
    ];
    for (const owner of strangers) {
      // Even a stranger that opened its own scope reads nothing of another's.
      store.open(owner);
      expect(store.read(owner, record.uri)).toBeNull();
    }
    // A forged link naming the stranger's id is not in the owner's scope either.
    const forged = record.uri.replace("run_1", "run_2");
    expect(store.read({ ...run, id: "run_2" }, forged)).toBeNull();
    expect(store.read(run, record.uri)?.text).toBe("secret");
  });

  it("refuses a chat turn's link to another user, another turn and a run of the same id", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 22 });
    const turn: LargeResultOwner = { kind: "chat", orgId: "org_a", userId: "usr_a", id: "turn_1" };
    const record = store.open(turn).blobStore.put(new TextEncoder().encode("user A's result"));
    const strangers: LargeResultOwner[] = [
      { ...turn, userId: "usr_b" },
      { ...turn, id: "turn_2" },
      { ...turn, orgId: "org_b" },
      { kind: "run", orgId: "org_a", spaceId: "usr_a", id: "turn_1" },
    ];
    for (const owner of strangers) {
      store.open(owner);
      expect(store.read(owner, record.uri)).toBeNull();
    }
    expect(store.read({ ...turn }, record.uri)?.text).toBe("user A's result");
  });

  it("gives each surface of the process its share: a full one never refuses the other's", () => {
    const MIB = 1024 * 1024;
    const turn: LargeResultOwner = { kind: "chat", orgId: "org_a", userId: "usr_a", id: "turn_1" };
    const turns = Array.from({ length: 16 }, (_, at) => ({ ...turn, id: `turn_${at}` }));
    try {
      for (const each of turns) largeResults.open(each).blobStore.put(bytes(16 * MIB));
      const late = { ...turn, id: "turn_late" };
      turns.push(late);
      expect(() => largeResults.open(late).blobStore.put(bytes(1))).toThrow(/every scope together/);
      largeResults.open(run).blobStore.put(bytes(64 * MIB));
      expect(largeResults.bytesUsed()).toBe((256 + 64) * MIB);
    } finally {
      for (const owner of [...turns, run]) largeResults.dispose(owner);
    }
    expect(largeResults.bytesUsed()).toBe(0);
  });

  it("evicts an owner's least recently used blobs to stay under its own bound", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 100, maxTotalBytes: 1000 });
    const { blobStore } = store.open(run);
    const first = blobStore.put(bytes(40));
    const second = blobStore.put(bytes(40));
    expect(store.read(run, first.uri)).not.toBeNull(); // `first` is now the most recent
    blobStore.put(bytes(40));
    expect(store.read(run, second.uri)).toBeNull();
    expect(store.read(run, first.uri)).not.toBeNull();
    expect(store.bytesUsed()).toBe(80);
  });

  it("refuses a write that could pass the bound of every scope together, until one is disposed", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 100, maxTotalBytes: 150 });
    const other: LargeResultOwner = { ...run, id: "run_2" };
    store.open(run).blobStore.put(bytes(100));
    // At its own bound, the owner evicts its own blobs: no growth, no refusal.
    store.open(run).blobStore.put(bytes(60));
    expect(store.bytesUsed()).toBe(60);
    store.open(other).blobStore.put(bytes(80));
    expect(store.bytesUsed()).toBe(140);
    expect(() => store.open(other).blobStore.put(bytes(20))).toThrow(/every scope together/);

    store.dispose(run);
    expect(store.bytesUsed()).toBe(80);
    store.open(other).blobStore.put(bytes(20));
    expect(store.bytesUsed()).toBe(100);
  });

  it("cuts the text to the inline cap when the store refuses the spill", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 100, maxTotalBytes: 100 });
    const large = "q".repeat(INLINE_CAP_TOKENS * 4);
    const replacement = spillTextIfOverBudget(large, store.open(run), { mimeType: "text/plain" });
    expect(replacement?.type).toBe("text");
    expect((replacement as { text: string }).text).toContain("spill unavailable: blob store full");
    expect(store.bytesUsed()).toBe(0);
  });

  it("drops an owner's blobs on dispose", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 100, maxTotalBytes: 100 });
    const record = store.open(run).blobStore.put(bytes(10));
    store.dispose(run);
    expect(store.read(run, record.uri)).toBeNull();
    expect(store.bytesUsed()).toBe(0);
  });

  it("keeps nothing of a result that comes after dispose, through a scope still held", () => {
    const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
    const held = store.open(run);
    store.dispose(run);
    const late = spillTextIfOverBudget("q".repeat(INLINE_CAP_TOKENS * 4), held, {
      mimeType: "text/plain",
    });
    expect(late?.type).toBe("text");
    expect(store.bytesUsed()).toBe(0);
  });
});
