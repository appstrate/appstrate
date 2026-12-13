// SPDX-License-Identifier: Apache-2.0

/**
 * The streaming tar reader on the entries it does not serve: an extended header too large to hold
 * makes its entry `"other"` (never a file under a name the reader did not read), an `"other"`
 * entry's content is skipped so the next header is found where the archive puts it, and a size
 * that is not a whole byte count fails the archive.
 */

import { describe, expect, it } from "bun:test";
import { TarStreamReader } from "../tar-reader.ts";
import { ustarHeader, ustarPadding } from "@appstrate/core/ustar";

const BLOCK = 512;

/** Re-stamp a header block's typeflag, then its checksum. */
function restamp(header: Uint8Array, typeflag: string): Uint8Array {
  header[156] = typeflag.charCodeAt(0);
  header.fill(0x20, 148, 156);
  const sum = header.reduce((acc, byte) => acc + byte, 0);
  header.set(new TextEncoder().encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
  return header;
}

/** One entry: its header (re-stamped to `flag`), `size` content bytes and their padding. */
function entry(path: string, flag: string, content: Uint8Array): Uint8Array[] {
  const head = ustarHeader({ path, type: "file", mode: 0o644, uid: 0, gid: 0 }, content.length);
  return [restamp(head.subarray(0, BLOCK), flag), content, ustarPadding(content.length)];
}

const reader = (parts: Uint8Array[]) =>
  new TarStreamReader(new Blob([...parts, new Uint8Array(2 * BLOCK)]).stream());

describe("TarStreamReader", () => {
  it("reports an entry whose extended header is too large to hold as `other`, then reads on", async () => {
    // 70 KiB of PAX records: past the 64 KiB the reader holds.
    const records = new Uint8Array(70 * 1024).fill(0x61);
    const tar = reader([
      ...entry("PaxHeaders/x", "x", records),
      ...entry("placeholder", "0", new Uint8Array(3)),
      ...entry("after.txt", "0", new Uint8Array(5)),
    ]);
    expect(await tar.next()).toEqual({ path: "placeholder", type: "other", size: 0 });
    expect(await tar.next()).toEqual({ path: "after.txt", type: "file", size: 5 });
    expect(await tar.next()).toBeNull();
  });

  it("skips the content of an `other` entry: the next header is found after it", async () => {
    // A typeflag the reader does not serve, carrying content (as a contiguous file, `7`, would not).
    const tar = reader([
      ...entry("odd", "Z", new Uint8Array(1500).fill(0x41)),
      ...entry("next.txt", "0", new Uint8Array(2)),
    ]);
    expect(await tar.next()).toEqual({ path: "odd", type: "other", size: 0 });
    expect(await tar.next()).toEqual({ path: "next.txt", type: "file", size: 2 });
  });

  it("fails on an entry size that is not a whole byte count", async () => {
    const record = new TextEncoder().encode("12 size=1.5\n");
    const tar = reader([
      ...entry("PaxHeaders/x", "x", record),
      ...entry("a.txt", "0", new Uint8Array(2)),
    ]);
    await expect(tar.next()).rejects.toThrow(/invalid entry size/);
  });
});
