// SPDX-License-Identifier: Apache-2.0

/**
 * Streaming tar reader for the archives the Docker engine answers `GET /containers/{id}/archive`
 * with (Go's `archive/tar`: USTAR headers, PAX extended headers for long or non-ASCII names, GNU
 * long names from older engines).
 *
 * It never concatenates what the engine sends: received chunks wait in a queue, a 512-byte header
 * is the only thing copied out of them, and an entry's content leaves as views of the chunks it
 * arrived in ({@link TarStreamReader.content}). Memory is the chunk in hand, whatever the entry's
 * size.
 */

const BLOCK = 512;

/**
 * Largest PAX or GNU long-name body the reader holds. A larger one (extended attributes, which
 * the runner can set) is skipped, and the entry it describes comes back as `"other"`.
 */
const EXTENDED_HEADER_MAX = 64 * 1024;

/** Typeflags the gateway distinguishes; anything else is `"other"` (links, devices, fifos). */
export type TarEntryType = "file" | "dir" | "symlink" | "hardlink" | "other";

export interface TarEntryHeader {
  /** Entry path as the archive states it (PAX `path` wins over the USTAR fields). */
  path: string;
  type: TarEntryType;
  size: number;
}

const decoder = new TextDecoder();

function octal(bytes: Uint8Array): number {
  // GNU base-256: the high bit of the first byte marks a binary big-endian number.
  if (bytes.length > 0 && (bytes[0]! & 0x80) !== 0) {
    let value = bytes[0]! & 0x7f;
    for (let i = 1; i < bytes.length; i++) value = value * 256 + bytes[i]!;
    return value;
  }
  const text = decoder.decode(bytes).replace(/\0.*$/s, "").trim();
  return text === "" ? 0 : parseInt(text, 8);
}

function cString(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

function typeOf(flag: string): TarEntryType {
  if (flag === "0" || flag === "\0" || flag === "7") return "file";
  if (flag === "5") return "dir";
  if (flag === "2") return "symlink";
  if (flag === "1") return "hardlink";
  return "other";
}

/**
 * Parse PAX records (`"<len> key=value\n"`). `<len>` counts the record's BYTES, its own digits and
 * the newline included, so the records are cut on the bytes and decoded one by one.
 */
export function paxRecords(bytes: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(0x20, offset);
    if (space === -1) break;
    const length = Number(decoder.decode(bytes.subarray(offset, space)));
    const end = offset + length;
    if (!Number.isSafeInteger(length) || end <= space + 1 || end > bytes.length) break;
    const record = bytes.subarray(space + 1, end - 1);
    const eq = record.indexOf(0x3d);
    if (eq !== -1) {
      records.set(decoder.decode(record.subarray(0, eq)), decoder.decode(record.subarray(eq + 1)));
    }
    offset = end;
  }
  return records;
}

export class TarStreamReader {
  private readonly reader: {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<void>;
  };
  /** Received chunks not yet consumed; `head` is the read offset in the first. */
  private readonly chunks: Uint8Array[] = [];
  private head = 0;
  private ended = false;
  /** Content bytes of the current entry not yet consumed, padding included. */
  private pending = 0;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  /**
   * At most `max` of the next bytes, as a view into the chunk they arrived in (never a copy), or
   * `null` at the end of the stream.
   */
  private async piece(max: number): Promise<Uint8Array | null> {
    while (this.chunks.length === 0) {
      if (this.ended) return null;
      const { value, done } = await this.reader.read();
      if (done || value === undefined) this.ended = true;
      else if (value.length > 0) this.chunks.push(value);
    }
    const first = this.chunks[0]!;
    const n = Math.min(max, first.length - this.head);
    const out = first.subarray(this.head, this.head + n);
    this.head += n;
    if (this.head === first.length) {
      this.chunks.shift();
      this.head = 0;
    }
    return out;
  }

  /** The next `n` bytes, copied (headers only: `n` is a block or a bounded extended header). */
  private async take(n: number): Promise<Uint8Array | null> {
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const piece = await this.piece(n - filled);
      if (piece === null) return null;
      out.set(piece, filled);
      filled += piece.length;
    }
    return out;
  }

  private async drop(n: number): Promise<boolean> {
    let left = n;
    while (left > 0) {
      const piece = await this.piece(left);
      if (piece === null) return false;
      left -= piece.length;
    }
    return true;
  }

  private static padded(size: number): number {
    return Math.ceil(size / BLOCK) * BLOCK;
  }

  /**
   * The next entry's header, or `null` at the end of the archive. Skips the unread content of the
   * previous entry.
   */
  async next(): Promise<TarEntryHeader | null> {
    if (this.pending > 0) {
      const pending = this.pending;
      this.pending = 0;
      if (!(await this.drop(pending))) return null;
    }
    let overridePath: string | undefined;
    let overrideSize: number | undefined;
    let unreadable = false;
    for (;;) {
      const header = await this.take(BLOCK);
      if (header === null || header.every((byte) => byte === 0)) return null;
      const flag = String.fromCharCode(header[156]!);
      const size = octal(header.subarray(124, 136));
      if (flag === "x" || flag === "L" || flag === "g" || flag === "K") {
        const padded = TarStreamReader.padded(size);
        if (flag === "g" || flag === "K" || size > EXTENDED_HEADER_MAX) {
          if (!(await this.drop(padded))) return null;
          // A path or size this reader did not read: the entry is reported as nothing it serves.
          if (flag !== "g" && flag !== "K") unreadable = true;
          continue;
        }
        const body = await this.take(padded);
        if (body === null) return null;
        if (flag === "x") {
          const records = paxRecords(body.subarray(0, size));
          overridePath = records.get("path") ?? overridePath;
          const paxSize = records.get("size");
          if (paxSize !== undefined) overrideSize = Number(paxSize);
        } else {
          overridePath = cString(body.subarray(0, size));
        }
        continue;
      }
      const name = cString(header.subarray(0, 100));
      const magic = cString(header.subarray(257, 263));
      const prefix = magic.startsWith("ustar") ? cString(header.subarray(345, 500)) : "";
      const entrySize = overrideSize ?? size;
      // Past a size that is not a whole byte count, where the next header starts is unknown.
      if (!Number.isSafeInteger(entrySize) || entrySize < 0)
        throw new Error("tar: invalid entry size");
      const type = typeOf(flag);
      // Content follows a header whatever its type; only a file's is ever read.
      this.pending = type === "file" || type === "other" ? TarStreamReader.padded(entrySize) : 0;
      const served = unreadable ? "other" : type;
      return {
        path: overridePath ?? (prefix ? `${prefix}/${name}` : name),
        type: served,
        size: served === "file" ? entrySize : 0,
      };
    }
  }

  /**
   * Bytes `[start, end]` of the current file entry (`size` bytes, `end` = `start - 1` for none),
   * streamed as they arrive: views of the received chunks, pulled one at a time by the consumer.
   * The stream ends after `end` and stops the archive; it errors if the archive ends first.
   */
  content(start: number, end: number): ReadableStream<Uint8Array> {
    this.pending = 0;
    let skip = start;
    let left = end - start + 1;
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            while (skip > 0) {
              const dropped = await this.piece(skip);
              if (dropped === null) throw new Error("archive ended inside the entry");
              skip -= dropped.length;
            }
            if (left <= 0) {
              controller.close();
              await this.cancel();
              return;
            }
            const piece = await this.piece(left);
            if (piece === null) throw new Error("archive ended inside the entry");
            left -= piece.length;
            controller.enqueue(piece);
          } catch (err) {
            controller.error(err);
            await this.cancel();
          }
        },
        cancel: () => this.cancel(),
      },
      { highWaterMark: 0 },
    );
  }

  /** Stop reading; the rest of the stream is discarded. */
  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => {});
  }
}
