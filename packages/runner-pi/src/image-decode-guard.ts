// SPDX-License-Identifier: Apache-2.0

/**
 * Keep a tool's oversized image away from Pi's decoder.
 *
 * Pi normalises every image block a tool returns (`normalizeToolResultImages`,
 * run in `_afterToolCall` right after the `tool_result` handlers): it decodes
 * the whole image with Photon (WASM) before it looks at the dimensions. A tool
 * is third-party content (a remote MCP server, a local integration) and the
 * loop runs in the platform's API process, so a 470 KB PNG declaring
 * 11000 x 11000 pixels costs about 10 s of CPU and several hundred MiB there,
 * and a few at once exhaust the container every run and chat shares. The
 * decoder refuses only above about 512 MiB of raw pixels. Turning the resize
 * off is no answer for runs: an image over a provider's limits then makes the
 * provider reject the whole conversation.
 *
 * Rule, applied to the `tool_result` event, so before Pi sees the blocks: the
 * dimensions are read from the image HEADER (a bounded prefix of the bytes,
 * never the pixels, never the whole base64 string), and an image block is
 * replaced by a short text block when its bytes are not PNG, JPEG, GIF or WebP,
 * when its header cannot be read, or when width x height exceeds
 * {@link MAX_DECODED_IMAGE_PIXELS}. The format comes from the bytes' signature,
 * never from `mimeType`: the decoder sniffs the bytes too. Text blocks, block
 * order and every image within the bound are left as they are.
 */

import { imageSize } from "@appstrate/core/appearance";
import type { ExtensionFactory } from "./pi-sdk.ts";

/**
 * Most pixels (width x height) of a tool-result image Pi may decode: covers 5K
 * and 6K screenshots and 24 MP photos, about 100 MB of raw pixels.
 */
export const MAX_DECODED_IMAGE_PIXELS = 25_000_000;

/** Bytes of an image read to find its dimensions; a JPEG marker can follow metadata. */
const HEADER_PREFIX_BYTES = 64 * 1024;

/** Base64 characters that decode to {@link HEADER_PREFIX_BYTES} bytes (a multiple of 4). */
const HEADER_PREFIX_BASE64_CHARS = Math.ceil(HEADER_PREFIX_BYTES / 3) * 4;

type ImageBlock = { type: "image"; data: string; mimeType?: string };

function isImageBlock(block: unknown): block is ImageBlock {
  return (
    typeof block === "object" &&
    block !== null &&
    (block as { type?: unknown }).type === "image" &&
    typeof (block as { data?: unknown }).data === "string"
  );
}

interface PixelSize {
  width: number;
  height: number;
}

/**
 * GIF size: the larger, side by side, of the logical screen (`GIF87a` / `GIF89a`, then width and
 * height as little-endian 16-bit integers) and the first frame, which a decoder allocates from
 * its own descriptor. `null` when no frame is described within the bytes.
 */
function gifSize(bytes: Uint8Array): PixelSize | null {
  const signature = String.fromCharCode(...bytes.subarray(0, 6));
  if (signature !== "GIF87a" && signature !== "GIF89a") return null;
  if (bytes.length < 13) return null;
  const u16 = (i: number) => bytes[i]! | (bytes[i + 1]! << 8);
  const packed = bytes[10]!;
  // The global colour table, when the flag is set: 3 bytes for each of its 2^(n+1) entries.
  let i = 13 + (packed & 0x80 ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
  while (i < bytes.length) {
    if (bytes[i] === 0x2c) {
      if (i + 8 >= bytes.length) return null;
      return { width: Math.max(u16(6), u16(i + 5)), height: Math.max(u16(8), u16(i + 7)) };
    }
    // An extension (`21`, its label) is a run of length-prefixed sub-blocks ended by a zero.
    if (bytes[i] !== 0x21) return null;
    i += 2;
    while (i < bytes.length && bytes[i] !== 0) i += 1 + bytes[i]!;
    i += 1;
  }
  return null;
}

/** SOF0 to SOF15, the frame headers; 0xC4 (DHT), 0xC8 (JPG) and 0xCC (DAC) share the range. */
const isFrameMarker = (marker: number) =>
  marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

/**
 * JPEG size: walk the marker segments from the start of image (`FFD8`) to the
 * first frame header, which holds the sample precision, then the height and the
 * width as big-endian 16-bit integers. `null` when the scan data (`FFDA`) or the
 * end of the bytes comes first.
 */
function jpegSize(bytes: Uint8Array): PixelSize | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    while (bytes[i + 1] === 0xff) i++;
    const marker = bytes[i + 1]!;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      // Standalone markers carry no length.
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (isFrameMarker(marker)) {
      if (i + 8 >= bytes.length) return null;
      return {
        height: (bytes[i + 5]! << 8) | bytes[i + 6]!,
        width: (bytes[i + 7]! << 8) | bytes[i + 8]!,
      };
    }
    i += 2 + ((bytes[i + 2]! << 8) | bytes[i + 3]!);
  }
  return null;
}

/**
 * Pixel size of a PNG, JPEG, GIF or WebP image from the start of its base64
 * text, told by signature. `null` for any other bytes or an unreadable header,
 * and for a zero side or a pixel count that is not a safe integer.
 */
function readImageSize(base64: string): PixelSize | null {
  const bytes = Buffer.from(base64.slice(0, HEADER_PREFIX_BASE64_CHARS), "base64");
  const size = imageSize(bytes) ?? gifSize(bytes) ?? jpegSize(bytes);
  if (!size || size.width < 1 || size.height < 1) return null;
  return Number.isSafeInteger(size.width * size.height)
    ? { width: size.width, height: size.height }
    : null;
}

function omittedImageText(size: PixelSize | null): string {
  const found = size ? `its size is ${size.width} x ${size.height} pixels` : "its size is unknown";
  return `[image omitted: it is not a readable PNG, JPEG, GIF or WebP, or it is too large to process (${found}; the limit is ${MAX_DECODED_IMAGE_PIXELS} pixels). If the result names a saved file, process that file instead]`;
}

/**
 * Replace the image blocks Pi must not decode with a text block. Returns
 * `undefined` when nothing is replaced; never mutates `content`.
 */
export function guardImageBlocks<B extends { type: string }>(
  content: readonly B[],
): (B | { type: "text"; text: string })[] | undefined {
  let out: (B | { type: "text"; text: string })[] | undefined;
  for (let i = 0; i < content.length; i++) {
    const block: unknown = content[i];
    if (!isImageBlock(block)) continue;
    const size = readImageSize(block.data);
    if (size && size.width * size.height <= MAX_DECODED_IMAGE_PIXELS) continue;
    out ??= content.slice();
    out[i] = { type: "text", text: omittedImageText(size) };
  }
  return out;
}

/** Pi extension applying {@link guardImageBlocks} to every tool result before Pi normalises it. */
export const imageDecodeGuardExtension: ExtensionFactory = (pi) => {
  pi.on("tool_result", (event) => {
    const content = guardImageBlocks(event.content);
    return content ? { content } : undefined;
  });
};
