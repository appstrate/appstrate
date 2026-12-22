// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

interface BlobRecord {
  /** Stable URI handed back to the agent in `resource_link` blocks. */
  uri: string;
  bytes: Uint8Array;
  mimeType: string;
  source?: string;
}

interface PutOptions {
  mimeType?: string;
  source?: string;
}

const BLOB_URI_PREFIX = "appstrate://tool-output/";
/** An owner id (a run's or a chat turn's), then the unguessable id {@link BlobStore.put} mints. */
const BLOB_URI =
  /^appstrate:\/\/tool-output\/([A-Za-z0-9_-]{1,64})\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** Whether `uri` names a kept result: one this process never minted, or a mistyped one, included. */
export function isBlobUri(uri: string): boolean {
  return uri.startsWith(BLOB_URI_PREFIX);
}

export function parseBlobUri(uri: string): { runId: string; id: string } | null {
  const match = BLOB_URI.exec(uri);
  return match && { runId: match[1]!, id: match[2]! };
}

/**
 * The large results of one loop, in memory. Past `maxTotalBytes` the least recently used are
 * evicted, almost always ones already read, and their URI then reads as an unknown one.
 */
export class BlobStore {
  private readonly blobs = new Map<string, BlobRecord>();
  private readonly maxTotalBytes: number;
  private totalBytes = 0;

  constructor(
    readonly runId: string,
    options: { maxTotalBytes: number },
  ) {
    this.maxTotalBytes = options.maxTotalBytes;
  }

  bytesUsed(): number {
    return this.totalBytes;
  }

  put(bytes: Uint8Array, options: PutOptions = {}): BlobRecord {
    if (bytes.byteLength > this.maxTotalBytes) {
      throw new Error(
        `BlobStore: cumulative size would exceed ${this.maxTotalBytes} bytes ` +
          `(current=${this.totalBytes}, incoming=${bytes.byteLength})`,
      );
    }
    // Reads re-insert, so the Map's first key is always the least-recently-used blob.
    while (this.totalBytes + bytes.byteLength > this.maxTotalBytes) {
      const oldestId = this.blobs.keys().next().value;
      if (oldestId === undefined) break;
      const evicted = this.blobs.get(oldestId);
      this.blobs.delete(oldestId);
      if (evicted) this.totalBytes -= evicted.bytes.byteLength;
    }
    const id = crypto.randomUUID();
    const record: BlobRecord = {
      uri: `${BLOB_URI_PREFIX}${this.runId}/${id}`,
      bytes,
      mimeType: options.mimeType ?? "application/octet-stream",
      ...(options.source !== undefined ? { source: options.source } : {}),
    };
    this.blobs.set(id, record);
    this.totalBytes += bytes.byteLength;
    return record;
  }

  /** `null` for a URI this store does not hold, another owner's included. */
  read(uri: string): BlobRecord | null {
    const parsed = parseBlobUri(uri);
    if (!parsed) return null;
    if (parsed.runId !== this.runId) return null;
    const record = this.blobs.get(parsed.id);
    if (!record) return null;
    this.blobs.delete(parsed.id);
    this.blobs.set(parsed.id, record);
    return record;
  }

  list(): { uri: string; mimeType: string; name?: string }[] {
    return [...this.blobs.values()].map((r) => ({
      uri: r.uri,
      mimeType: r.mimeType,
      ...(r.source !== undefined ? { name: r.source } : {}),
    }));
  }

  clear(): void {
    this.blobs.clear();
    this.totalBytes = 0;
  }
}
