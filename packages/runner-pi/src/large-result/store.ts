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
 * Memory: each scope is bounded and evicts its own least-recently-used blobs.
 * All scopes together are bounded too: a write that could pass that bound is
 * refused, and the spill then cuts the text. A scope lives until
 * {@link LargeResultStore.dispose}: its owner disposes it when the loop ends.
 *
 * The process has one store, {@link largeResults}, with a share per surface:
 * neither the chat nor the runs can crowd the other out of it.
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

export interface LargeResultStore {
  /** The owner's budget and blobs, created on first use. */
  open(owner: LargeResultOwner): ToolOutputBudgetDeps;
  /** The text behind `uri` when `owner` produced it, else `null`. */
  read(owner: LargeResultOwner, uri: string): ResourceText | null;
  /** Drop the owner's blobs and budget; a scope still held refuses every later write. */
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
    open(owner) {
      const key = keyOf(owner);
      let scope = scopes.get(key);
      if (!scope) {
        scope = {
          blobStore: new PooledBlobStore(owner.id, options.maxBytesPerOwner, pool),
          tokenBudget: new TokenBudget(),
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
      scopes.get(key)?.blobStore.close();
      scopes.delete(key);
    },
    bytesUsed: () => pool.used,
  };
}

const MIB = 1024 * 1024;

/**
 * What each surface keeps: `run`, one run, and all of them; `chat`, one turn, and every turn. A
 * result of Appstrate's own tools is 2 MiB at most for either (`LOOP_RESULT_MAX_BYTES`): 32 of
 * them for a run, eight for a turn. Past its own bound an owner loses its oldest links, and a
 * result over it, or over its surface's, is cut.
 */
const shares: Record<LargeResultOwner["kind"], LargeResultStore> = {
  run: createLargeResultStore({ maxBytesPerOwner: 64 * MIB, maxTotalBytes: 512 * MIB }),
  chat: createLargeResultStore({ maxBytesPerOwner: 16 * MIB, maxTotalBytes: 256 * MIB }),
};

/** The large results of every loop this process hosts. */
export const largeResults: LargeResultStore = {
  open: (owner) => shares[owner.kind].open(owner),
  read: (owner, uri) => shares[owner.kind].read(owner, uri),
  dispose: (owner) => shares[owner.kind].dispose(owner),
  bytesUsed: () => shares.run.bytesUsed() + shares.chat.bytesUsed(),
};

/** A {@link BlobStore} whose bytes also count against a bound shared by every scope. */
class PooledBlobStore extends BlobStore {
  private closed = false;

  constructor(
    ownerId: string,
    private readonly maxOwnBytes: number,
    private readonly pool: { used: number; max: number },
  ) {
    super(ownerId, { maxTotalBytes: maxOwnBytes });
  }

  override put(bytes: Uint8Array, options?: Parameters<BlobStore["put"]>[1]) {
    if (this.closed) throw new Error("Large-result store: the loop of this scope has ended");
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

  close(): void {
    this.closed = true;
    this.pool.used -= this.bytesUsed();
    this.clear();
  }
}
