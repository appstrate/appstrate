// SPDX-License-Identifier: Apache-2.0

/**
 * Minimal USTAR writer, used to hand `docker cp -` an archive whose entries
 * carry the ownership WE choose.
 *
 * Why this exists: `docker cp <hostdir> <container>:/` copies each file with
 * the ownership of the host-side source. The sidecar cannot chown a staged
 * file to the runner image's uid (that needs privileges it does not have, and
 * on macOS it is refused outright), so an owner-only `delivery.files` mode —
 * `0400`, the default — landed as `uid=<host user>` and the runner, which runs
 * as `USER runner:runner` (uid 1001) in all four runner images, could not read
 * its own credential.
 *
 * A tar built in-process sidesteps that entirely: uid/gid are just header
 * fields. The strict mode is preserved rather than widened, which is the point
 * — the alternative fix, relaxing `0400` to something world-readable, would
 * have traded a real permission bit for a workaround.
 *
 * Deliberately minimal: regular files, directories and symbolic links. Paths
 * use the USTAR `name` + `prefix` pair, so up to 255 bytes split on a `/`
 * boundary. Beyond that the format itself has no answer without PAX, and
 * {@link buildUstar} throws rather than truncate (nothing upstream bounds a
 * `delivery.files` path, so this limit is real and must be loud), unless the
 * caller asks for a PAX path record. A link target is the USTAR `linkname`
 * field: 100 bytes at most, never extended. Everything this writer emits is
 * reproducible byte-for-byte from its inputs.
 *
 * The sidecar writes the run's files with it; the platform writes the archives
 * of the Docker sandbox backend's engine check with it.
 */

const BLOCK_SIZE = 512;
const NAME_FIELD = 100;
const PREFIX_FIELD = 155;
const LINKNAME_FIELD = 100;

const TYPEFLAGS: Record<UstarEntry["type"], string> = { file: "0", directory: "5", symlink: "2" };

export interface UstarEntry {
  /** Archive-relative path, no leading `/`. Max 255 bytes (UTF-8, see above). */
  path: string;
  /** POSIX mode bits, e.g. 0o400. */
  mode: number;
  uid: number;
  gid: number;
  /** Omitted for directories and symbolic links. */
  content?: Uint8Array;
  type: "file" | "directory" | "symlink";
  /** The target of a symbolic link (required for one, ignored otherwise). Max 100 bytes. */
  linkTarget?: string;
  /** Modification time, seconds since the epoch. Default 0 (see {@link buildHeader}). */
  mtime?: number;
}

/** Octal field, NUL-terminated, left-padded with zeros (USTAR convention). */
function octalField(value: number, width: number): string {
  const digits = width - 1;
  const text = value.toString(8);
  if (text.length > digits) {
    throw new Error(`ustar: value ${value} does not fit in ${digits} octal digits`);
  }
  return text.padStart(digits, "0") + "\0";
}

function writeAscii(block: Uint8Array, offset: number, text: string, width: number): void {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > width) {
    throw new Error(`ustar: field overflows ${width} bytes: ${text}`);
  }
  block.set(bytes, offset);
}

/**
 * Split a path across the USTAR `prefix` + `name` fields.
 *
 * An extractor rebuilds the path as `prefix + "/" + name`, so the split must
 * fall on a `/` boundary, with at most 155 bytes before it and 100 after. We
 * take the LAST boundary that satisfies both, which keeps as much of the path
 * as possible in `prefix` and leaves `name` short.
 */
export function splitUstarPath(path: string): { name: string; prefix: string } {
  const encoder = new TextEncoder();
  if (encoder.encode(path).length <= NAME_FIELD) return { name: path, prefix: "" };

  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (
      encoder.encode(prefix).length <= PREFIX_FIELD &&
      encoder.encode(name).length <= NAME_FIELD &&
      name.length > 0
    ) {
      return { name, prefix };
    }
  }
  throw new Error(
    `ustar: path cannot be split into ${PREFIX_FIELD}-byte prefix + ${NAME_FIELD}-byte name: ${path}`,
  );
}

function buildHeader(
  entry: UstarEntry,
  size: number,
  split: { name: string; prefix: string } = splitUstarPath(fullPath(entry)),
  typeflag?: string,
): Uint8Array {
  const { name, prefix } = split;

  const block = new Uint8Array(BLOCK_SIZE);
  writeAscii(block, 0, name, NAME_FIELD);
  writeAscii(block, 100, octalField(entry.mode & 0o7777, 8), 8);
  writeAscii(block, 108, octalField(entry.uid, 8), 8);
  writeAscii(block, 116, octalField(entry.gid, 8), 8);
  writeAscii(block, 124, octalField(size, 12), 12);
  // mtime 0 (epoch) unless the entry states one: an archive of staged files is
  // a transport, not a backup, and a fixed timestamp keeps the bytes reproducible.
  writeAscii(block, 136, octalField(entry.mtime ?? 0, 12), 12);
  // Checksum is computed over a header whose own checksum field reads as
  // spaces — fill it now, sum, then overwrite.
  block.fill(0x20, 148, 156);
  writeAscii(block, 156, typeflag ?? TYPEFLAGS[entry.type], 1);
  if (typeflag === undefined && entry.type === "symlink") {
    if (!entry.linkTarget) throw new Error(`ustar: symbolic link ${entry.path} has no target`);
    writeAscii(block, 157, entry.linkTarget, LINKNAME_FIELD);
  }
  writeAscii(block, 257, "ustar\0", 6);
  writeAscii(block, 263, "00", 2);
  // `prefix` sits AFTER the checksum field, so it must be written before the
  // checksum is summed — an extractor validates the whole 512-byte block.
  if (prefix !== "") writeAscii(block, 345, prefix, PREFIX_FIELD);

  let checksum = 0;
  for (const byte of block) checksum += byte;
  // Historical format: 6 octal digits, NUL, then a space.
  writeAscii(block, 148, checksum.toString(8).padStart(6, "0") + "\0 ", 8);

  return block;
}

function fullPath(entry: UstarEntry): string {
  return entry.type === "directory" ? entry.path.replace(/\/*$/, "") + "/" : entry.path;
}

/** One PAX record, `"<len> <key>=<value>\n"`, whose length counts its own digits. */
function paxRecord(key: string, value: string): Uint8Array {
  const body = new TextEncoder().encode(` ${key}=${value}\n`);
  let length = body.length + 1;
  while (String(length).length + body.length > length) length += 1;
  return new TextEncoder().encode(`${length} ${key}=${value}\n`);
}

/**
 * The blocks of one entry: a PAX extended header carrying the path first when `longPaths` is
 * `"pax"` and the path does not fit the USTAR fields, then the USTAR header.
 */
function headerBlocks(entry: UstarEntry, size: number, longPaths: "refuse" | "pax"): Uint8Array[] {
  const full = fullPath(entry);
  if (longPaths === "refuse") return [buildHeader(entry, size)];
  try {
    return [buildHeader(entry, size, splitUstarPath(full))];
  } catch {
    const record = paxRecord("path", full);
    const pax: UstarEntry = { path: "PaxHeader", mode: 0o644, uid: 0, gid: 0, type: "file" };
    const padding = (BLOCK_SIZE - (record.length % BLOCK_SIZE)) % BLOCK_SIZE;
    return [
      buildHeader(pax, record.length, { name: "PaxHeader", prefix: "" }, "x"),
      record,
      new Uint8Array(padding),
      // The USTAR name is a placeholder every PAX reader replaces with the record's path.
      buildHeader(entry, size, { name: entry.type === "directory" ? "long/" : "long", prefix: "" }),
    ];
  }
}

/**
 * The header blocks of one entry whose `size` content bytes the caller sends after them, followed
 * by {@link ustarPadding} of `size`. Paths as {@link buildUstar} writes them.
 */
export function ustarHeader(
  entry: Omit<UstarEntry, "content">,
  size: number,
  options: { longPaths?: "refuse" | "pax" } = {},
): Uint8Array {
  const blocks = headerBlocks(entry, size, options.longPaths ?? "refuse");
  const out = new Uint8Array(blocks.reduce((total, block) => total + block.length, 0));
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}

/** Zero bytes completing `size` content bytes to a whole block. */
export function ustarPadding(size: number): Uint8Array {
  return new Uint8Array((BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE);
}

/** The two zero blocks that end an archive. */
export const USTAR_END_OF_ARCHIVE_BYTES = BLOCK_SIZE * 2;

/**
 * Serialize entries into a complete USTAR archive (with the two-block EOF). A path past the USTAR
 * fields throws, unless `options.longPaths` is `"pax"`: then it rides a PAX extended header.
 */
export function buildUstar(
  entries: readonly UstarEntry[],
  options: { longPaths?: "refuse" | "pax" } = {},
): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const push = (chunk: Uint8Array) => {
    chunks.push(chunk);
    total += chunk.length;
  };

  for (const entry of entries) {
    const content =
      entry.type === "file" ? (entry.content ?? new Uint8Array(0)) : new Uint8Array(0);
    push(ustarHeader(entry, content.length, options));
    if (content.length > 0) {
      push(content);
      push(ustarPadding(content.length));
    }
  }
  push(new Uint8Array(USTAR_END_OF_ARCHIVE_BYTES));

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
