// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Large results of every loop a platform process hosts, one {@link BlobStore}
 * and one {@link TokenBudget} per loop.
 *
 * Tenancy: a scope is keyed by its whole owner (kind, organization, space or
 * user, and id), and a read names the owner it reads for. The URI carries only
 * the owner's id; the scope's {@link BlobStore} refuses any other id, and the
 * key refuses another kind, organization, space or user holding the same id. A
 * refused read and an unknown link are the same `null`.
 *
 * Memory: each scope is bounded and evicts its own least-recently-used blobs
 * (the sidecar's rule); all scopes together are bounded too, and a write that
 * could pass that bound is refused, which the spill turns into a cut text
 * (`spillTextIfOverBudget`), never an error. A scope lives until
 * {@link LargeResultStore.dispose}: its owner disposes it when the loop ends.
 * Each {@link createLargeResultStore} has its own bounds: a surface that must
 * not be crowded out by another gets an instance of its own.
 */

import { BlobStore } from "./blob-store.ts";
import { TokenBudget } from "./token-budget.ts";
import type { ToolOutputBudgetDeps } from "./tool-output-spill.ts";
import type { ResourceText } from "./reader.ts";

/** Who produced a large result, and alone may read it. `id` is the owner segment of its links. */
export type LargeResultOwner =
  | { kind: "run"; orgId: string; spaceId: string; /** The run's id. */ id: string }
  | {
      kind: "chat";
      orgId: string;
      /** A chat turn reaches several spaces: it belongs to its user. */
      userId: string;
      /** The turn's id. */
      id: string;
    };

export type LargeResultBudgetOptions = ConstructorParameters<typeof TokenBudget>[0];

export interface LargeResultStore {
  /** The owner's budget and blobs, created on first use with `budget`. */
  open(owner: LargeResultOwner, budget?: LargeResultBudgetOptions): ToolOutputBudgetDeps;
  /** The text behind `uri` when `owner` produced it, else `null`. */
  read(owner: LargeResultOwner, uri: string): ResourceText | null;
  /** Drop the owner's blobs and budget. */
  dispose(owner: LargeResultOwner): void;
  /** Bytes held by every scope. */
  bytesUsed(): number;
}

export function createLargeResultStore(options: {
  maxBytesPerOwner: number;
  maxTotalBytes: number;
}): LargeResultStore {
  const pool = { used: 0, max: options.maxTotalBytes };
  const scopes = new Map<string, { blobStore: PooledBlobStore; tokenBudget: TokenBudget }>();
  const keyOf = (owner: LargeResultOwner) =>
    JSON.stringify(
      owner.kind === "run"
        ? [owner.kind, owner.orgId, owner.spaceId, owner.id]
        : [owner.kind, owner.orgId, owner.userId, owner.id],
    );
  return {
    open(owner, budget) {
      const key = keyOf(owner);
      let scope = scopes.get(key);
      if (!scope) {
        scope = {
          blobStore: new PooledBlobStore(owner.id, options.maxBytesPerOwner, pool),
          tokenBudget: new TokenBudget(budget),
        };
        scopes.set(key, scope);
      }
      return scope;
    },
    read(owner, uri) {
      const record = scopes.get(keyOf(owner))?.blobStore.read(uri);
      return record
        ? { text: new TextDecoder().decode(record.bytes), mimeType: record.mimeType }
        : null;
    },
    dispose(owner) {
      const key = keyOf(owner);
      scopes.get(key)?.blobStore.clear();
      scopes.delete(key);
    },
    bytesUsed: () => pool.used,
  };
}

/** A {@link BlobStore} whose bytes also count against a bound shared by every scope. */
class PooledBlobStore extends BlobStore {
  constructor(
    ownerId: string,
    private readonly maxOwnBytes: number,
    private readonly pool: { used: number; max: number },
  ) {
    super(ownerId, { maxTotalBytes: maxOwnBytes });
  }

  override put(bytes: Uint8Array, options?: Parameters<BlobStore["put"]>[1]) {
    const before = this.bytesUsed();
    // The store evicts its own blobs to stay under its bound, so this is the most a put can add.
    const growth = Math.max(0, Math.min(bytes.byteLength, this.maxOwnBytes - before));
    if (this.pool.used + growth > this.pool.max) {
      throw new Error(
        `Large-result store: every scope together would exceed ${this.pool.max} bytes ` +
          `(used=${this.pool.used}, incoming=${bytes.byteLength})`,
      );
    }
    const record = super.put(bytes, options);
    this.pool.used += this.bytesUsed() - before;
    return record;
  }

  override clear(): void {
    this.pool.used -= this.bytesUsed();
    super.clear();
  }
}
