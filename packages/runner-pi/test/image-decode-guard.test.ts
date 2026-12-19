// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  guardImageBlocks,
  imageDecodeGuardExtension,
  MAX_DECODED_IMAGE_PIXELS,
} from "../src/image-decode-guard.ts";
import { createIsolatedResourceLoader } from "../src/isolated-resource-loader.ts";
import { loadPiCodingAgentSdk } from "../src/pi-sdk.ts";
import type { ExtensionAPI } from "../src/index.ts";

type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

const u32be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16be = (n: number) => [(n >>> 8) & 255, n & 255];
const u16le = (n: number) => [n & 255, (n >>> 8) & 255];
const u24le = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

const png = (w: number, h: number) => [
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...u32be(13),
  ...ascii("IHDR"),
  ...u32be(w),
  ...u32be(h),
  8,
  6,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
];
// An APP0 segment (and a comment) sit before the frame header, as real files do.
const jpeg = (w: number, h: number, marker = 0xc0, padding = 0) => [
  0xff,
  0xd8,
  0xff,
  0xe0,
  ...u16be(16),
  ...ascii("JFIF"),
  0,
  1,
  1,
  0,
  0,
  1,
  0,
  1,
  0,
  0,
  0xff,
  0xfe,
  ...u16be(2 + padding),
  ...new Array<number>(padding).fill(0x61),
  0xff,
  marker,
  ...u16be(17),
  8,
  ...u16be(h),
  ...u16be(w),
  3,
  1,
  0x22,
  0,
  2,
  0x11,
  1,
  3,
  0x11,
  1,
];
// A graphic control extension sits before the first frame, as in real files.
const gif = (w: number, h: number, frame: [number, number] = [w, h]) => [
  ...ascii("GIF89a"),
  ...u16le(w),
  ...u16le(h),
  0,
  0,
  0,
  0x21,
  0xf9,
  4,
  0,
  0,
  0,
  0,
  0,
  0x2c,
  ...u16le(0),
  ...u16le(0),
  ...u16le(frame[0]),
  ...u16le(frame[1]),
  0,
];
const webpX = (w: number, h: number) => [
  ...ascii("RIFF"),
  22,
  0,
  0,
  0,
  ...ascii("WEBP"),
  ...ascii("VP8X"),
  10,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  ...u24le(w - 1),
  ...u24le(h - 1),
];
const bmp = (w: number, h: number) => [
  ...ascii("BM"),
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  54,
  0,
  0,
  0,
  40,
  0,
  0,
  0,
  ...u32be(w),
  ...u32be(h),
];
const tiff = () => [...ascii("II"), 42, 0, 8, 0, 0, 0, 0, 0, 0, 0];

const b64 = (bytes: number[]) => Buffer.from(bytes).toString("base64");
const img = (bytes: number[], mimeType = "image/png"): Block => ({
  type: "image",
  data: b64(bytes),
  mimeType,
});
const text = (t: string): Block => ({ type: "text", text: t });
const isOmitted = (b: Block | undefined) =>
  b?.type === "text" && b.text.startsWith("[image omitted");

// 5000 x 5000 is exactly the bound; one more row is over it.
const SIDE = Math.sqrt(MAX_DECODED_IMAGE_PIXELS);

describe("guardImageBlocks", () => {
  it("keeps an image within the bound, whatever its format", () => {
    const content = [
      img(png(1920, 1080)),
      img(jpeg(4000, 3000), "image/jpeg"),
      img(gif(640, 480), "image/gif"),
      img(webpX(2000, 2000), "image/webp"),
    ];
    expect(guardImageBlocks(content)).toBeUndefined();
  });

  it("accepts an image of exactly the bound", () => {
    expect(guardImageBlocks([img(png(SIDE, SIDE))])).toBeUndefined();
  });

  it("replaces an image over the bound, whatever its format", () => {
    const content = [
      img(png(11000, 11000)),
      img(jpeg(SIDE + 1, SIDE), "image/jpeg"),
      img(gif(65535, 65535), "image/gif"),
      img(webpX(16384, 16384), "image/webp"),
    ];
    const out = guardImageBlocks(content)!;
    expect(out).toHaveLength(4);
    expect(out.every(isOmitted)).toBe(true);
    expect((out[0] as { text: string }).text).toContain("11000 x 11000");
    expect((out[0] as { text: string }).text).toContain(String(MAX_DECODED_IMAGE_PIXELS));
  });

  it("finds a JPEG frame header after a long metadata segment, any SOF marker", () => {
    for (const marker of [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc9, 0xcd, 0xcf]) {
      expect(
        guardImageBlocks([img(jpeg(9000, 9000, marker), "image/jpeg")])!.every(isOmitted),
      ).toBe(true);
      expect(guardImageBlocks([img(jpeg(100, 100, marker, 30_000), "image/jpeg")])).toBeUndefined();
    }
  });

  it("sizes a GIF by its first frame when that is larger than its screen", () => {
    const out = guardImageBlocks([img(gif(10, 10, [60000, 60000]), "image/gif")])!;
    expect(isOmitted(out[0])).toBe(true);
    expect((out[0] as { text: string }).text).toContain("60000 x 60000");
  });

  it("reads a GIF's first frame past its global colour table", () => {
    const withTable = (frame: [number, number]) => {
      const bytes = gif(10, 10, frame);
      // The packed field: a global colour table of 4 entries follows the screen descriptor.
      bytes[10] = 0x81;
      bytes.splice(13, 0, ...new Array<number>(12).fill(0));
      return img(bytes, "image/gif");
    };
    expect(guardImageBlocks([withTable([10, 10])])).toBeUndefined();
    expect(isOmitted(guardImageBlocks([withTable([60000, 60000])])![0])).toBe(true);
  });

  it("treats a JPEG whose frame header lies beyond the first 64 KiB as unreadable", () => {
    const out = guardImageBlocks([img(jpeg(100, 100, 0xc0, 70_000), "image/jpeg")])!;
    expect(isOmitted(out[0])).toBe(true);
    expect((out[0] as { text: string }).text).toContain("unknown");
  });

  it("replaces a BMP or a TIFF labelled image/png", () => {
    const out = guardImageBlocks([img(bmp(10, 10)), img(tiff())])!;
    expect(out.every(isOmitted)).toBe(true);
  });

  it("tells the format from the bytes, not from mimeType", () => {
    expect(guardImageBlocks([img(png(10, 10), "image/jpeg")])).toBeUndefined();
    expect(guardImageBlocks([img(jpeg(9000, 9000), "image/png")])!.every(isOmitted)).toBe(true);
  });

  it("replaces truncated, empty and garbage data", () => {
    const content: Block[] = [
      img(png(10, 10).slice(0, 20)),
      img(jpeg(10, 10).slice(0, 12), "image/jpeg"),
      img(gif(10, 10).slice(0, 8), "image/gif"),
      { type: "image", data: "", mimeType: "image/png" },
      { type: "image", data: "!!!not base64!!!", mimeType: "image/png" },
    ];
    expect(guardImageBlocks(content)!.every(isOmitted)).toBe(true);
  });

  it("treats a zero side or an overflowing pixel count as unreadable", () => {
    const out = guardImageBlocks([
      img(png(0, 100)),
      img(gif(100, 0), "image/gif"),
      img(png(0xffffffff, 0xffffffff)),
    ])!;
    expect(out.every(isOmitted)).toBe(true);
    expect((out[2] as { text: string }).text).toContain("unknown");
  });

  it("leaves text blocks and the order of blocks alone", () => {
    const keep = img(png(10, 10));
    const content = [text("a"), img(png(11000, 11000)), text("b"), keep, img(bmp(1, 1)), text("c")];
    const out = guardImageBlocks(content)!;
    expect(out).toHaveLength(6);
    expect(out[0]).toBe(content[0]!);
    expect(isOmitted(out[1])).toBe(true);
    expect(out[2]).toBe(content[2]!);
    expect(out[3]).toBe(keep);
    expect(isOmitted(out[4])).toBe(true);
    expect(out[5]).toBe(content[5]!);
  });

  it("returns undefined when there is no image", () => {
    expect(guardImageBlocks([text("hi")])).toBeUndefined();
    expect(guardImageBlocks([])).toBeUndefined();
  });

  it("does not mutate the input", () => {
    const content = [text("a"), img(png(11000, 11000))];
    const snapshot = structuredClone(content);
    const first = content[0]!;
    guardImageBlocks(content);
    expect(content).toEqual(snapshot);
    expect(content[0]).toBe(first);
  });
});

describe("imageDecodeGuardExtension", () => {
  const register = () => {
    const handlers = new Map<string, (event: unknown) => unknown>();
    imageDecodeGuardExtension({
      on: (event: string, handler: (event: unknown) => unknown) => handlers.set(event, handler),
    } as unknown as ExtensionAPI);
    return handlers.get("tool_result")!;
  };

  it("returns only the new content when an image is replaced", () => {
    const handler = register();
    const result = handler({
      type: "tool_result",
      content: [text("a"), img(png(11000, 11000))],
      details: {},
      isError: false,
    }) as Record<string, unknown>;
    expect(Object.keys(result)).toEqual(["content"]);
    expect(isOmitted((result.content as Block[])[1])).toBe(true);
  });

  it("returns undefined when nothing is replaced", () => {
    const handler = register();
    expect(handler({ type: "tool_result", content: [img(png(10, 10))] })).toBeUndefined();
  });

  it("is loaded into every isolated resource loader", async () => {
    const root = await mkdtemp(join(tmpdir(), "image-decode-guard-"));
    try {
      const sdk = await loadPiCodingAgentSdk();
      const loader = await createIsolatedResourceLoader({
        DefaultResourceLoader: sdk.DefaultResourceLoader,
        SettingsManager: sdk.SettingsManager,
        cwd: join(root, "workspace"),
        agentDir: join(root, "agent"),
        systemPrompt: "Platform prompt",
        extensionFactories: [],
        skillPaths: [],
      });
      const guards = loader
        .getExtensions()
        .extensions.filter((ext) => ext.handlers.has("tool_result"));
      expect(guards).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
